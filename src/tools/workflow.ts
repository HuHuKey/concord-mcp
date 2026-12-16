import { inspectWorkResponse } from './inspect-work-response.js';
import { handleInspectWork } from './inspect-work.js';
import { describeReceipt, toReceipt } from '../domain/receipts.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type {
  AgentRecord,
  CollaboratorRole,
  Repositories,
  TaskCollaboratorRecord,
  TaskRecord,
} from '../db/index.js';
import { bindSessionIdentity, sessionIdentity } from '../db/session-identity.js';
import { resolvePendingRuleInjection } from '../domain/rule-injection.js';
import type { AdapterNotice } from '../adapter-check.js';
import type { AvailableUpdate } from '../update-notifier.js';
import { claimAliasForAgent, formatAgentLabel, resolveTargetAgentId } from '../domain/alias.js';
import { stopWatchersForAgent } from '../cli/commands/wake.js';
import { receiverActive } from '../domain/delivery.js';
import { harnessConfigFor } from '../domain/harness-config.js';
import {
  agentIdForSession,
  parseOpenCodeRequestIdentityMetadata,
  resolveActorId,
  type AgentIdentity,
  type OpenCodeRequestIdentityMetadata,
} from '../domain/identity.js';
import { liveSession } from './live-session.js';
import { recordTaskTransition, taskFlowId } from '../telemetry/task-transitions.js';
import type { TelemetryRecorder } from '../telemetry/events.js';
import type { WorkspaceContext } from '../workspaces/manager.js';
import {
  loadWorkspaceChannelsConfig,
  resolveConfiguredChannel,
  upsertChannelInConfig,
} from '../workspaces/channels-config.js';
import { SocketAgentMessageDispatcher } from '../relay/socket-dispatcher.js';
import {
  archiveChannelInputShape,
  type ArchiveChannelInput,
  collaborateWorkInputShape,
  finishWorkInputShape,
  type FinishWorkInput,
  inspectWorkInputShape,
  joinChannelInputShape,
  type JoinChannelInput,
  leaveChannelInputShape,
  type LeaveChannelInput,
  leaveConcordInputShape,
  type LeaveConcordInput,
  setAliasInputShape,
  type SetAliasInput,
  startWorkInputShape,
  type StartWorkInput,
  transferWorkInputShape,
  type TransferWorkInput,
  updateWorkInputShape,
  type UpdateWorkInput,
} from '../domain/schemas.js';
import type { ChannelRecord } from '../db/rows.js';
import { handleClaimWork, type ClaimWorkResult } from './claim-work.js';
import { handleCollaborateWork, type CollaborateWorkResult } from './collaborate-work.js';
import {
  handleAcceptHandoff,
  handleDeclineHandoff,
  handleOfferHandoff,
  type HandoffLifecycleResult,
} from './handoff-lifecycle.js';
import { handleHandoff, type HandoffResult } from './handoff.js';
import { handleRegisterAgent, type RegisterAgentResult } from './register-agent.js';
import {
  handleAcceptTask,
  handleAssignTask,
  handleCloseTask,
  handleReassignTask,
  handleRejectReview,
  handleReleaseTask,
  handleReopenTask,
  type TaskLifecycleResult,
} from './task-lifecycle.js';
import { handleUpdateTask, type UpdateTaskResult } from './update-task.js';
import {
  AgentMessageDeliveryError,
  handleSendAgentMessage,
  handleSendAgentMessageWithDelivery,
  type AgentMessageDispatcher,
  type SendAgentMessageResult,
} from './agent-messages.js';
import {
  selectToolWorkspace,
  type SelectWorkspace,
  workspaceStructured,
  withWorkspaceText,
} from './workspace-routing.js';

export const PUBLIC_WORKFLOW_TOOLS = [
  'start_work',
  'inspect_work',
  'update_work',
  'transfer_work',
  'collaborate_work',
  'finish_work',
  'set_alias',
  'join_channel',
  'leave_channel',
  'archive_channel',
  'leave_concord',
] as const;

export interface StartWorkResult {
  registration: RegisterAgentResult;
  claim: ClaimWorkResult;
  resumedBy: 'new_claim' | 'claim' | 'assignment' | 'handoff' | 'reopen' | 'collaborate';
  collaborator?: TaskCollaboratorRecord | undefined;
  collaborators?: TaskCollaboratorRecord[] | undefined;
}

/**
 * A tool input whose actor has already been resolved.
 *
 * `agent_id` is optional on the wire and required here: the boundary between
 * "what a model asked for" and "who Concord decided you are" is this type, and
 * the compiler will not let a handler skip it.
 */
type WithActor<T> = T & { agent_id: string };

function taskOrThrow(repos: Repositories, taskId: string): TaskRecord {
  const task = repos.tasks.get(taskId);
  if (task === undefined) {
    throw new Error(`Task ${taskId} does not exist. Call start_work first.`);
  }
  return task;
}

/** Take unowned proposed work: assign it to the caller, then accept it. */
function takeProposedTask(repos: Repositories, task: TaskRecord, agentId: string): void {
  const assigned = handleAssignTask(repos, {
    task_id: task.taskId,
    to_agent_id: agentId,
    agent_id: agentId,
    expected_version: task.version,
    reason: 'Accepted proposed work through start_work',
  });
  handleAcceptTask(repos, {
    task_id: task.taskId,
    agent_id: agentId,
    expected_version: assigned.task.version,
  });
}

/**
 * Register/refresh identity and enter one owned task in a single public
 * operation. Existing assignments, addressed handoffs, proposed tasks, and
 * terminal tasks are resumed through the same proven lifecycle handlers.
 */
function startWork(
  repos: Repositories,
  input: WithActor<StartWorkInput>,
  concordPath?: string,
): StartWorkResult {
  const existingAgent = repos.agents.get(input.agent_id);
  const configuredChannel =
    input.channel_id === undefined &&
    concordPath !== undefined &&
    (existingAgent === undefined || existingAgent.channelId === 'general')
      ? resolveConfiguredChannel(loadWorkspaceChannelsConfig(concordPath), {
          agentId: input.agent_id,
          alias: input.alias ?? existingAgent?.alias,
          branch: input.branch ?? existingAgent?.branch,
          taskId: input.task_id,
        })
      : undefined;
  const channelId = input.channel_id ?? configuredChannel ?? existingAgent?.channelId ?? 'general';
  if (
    input.channel_id !== undefined ||
    (configuredChannel !== undefined && configuredChannel !== 'general')
  ) {
    repos.channels.upsert({ channelId });
  } else {
    repos.channels.ensureDefault();
  }
  const registration = handleRegisterAgent(repos, {
    agent_id: input.agent_id,
    kind: input.kind,
    alias: input.alias,
    owner: input.owner,
    model: input.model,
    summary: input.summary ?? input.title,
    status: 'active',
    branch: input.branch,
    worktree: input.worktree,
    cwd: input.cwd,
    pid: input.pid,
    channel_id: channelId,
    is_ephemeral: false,
  });
  const agentId = registration.agent.agentId;
  const existing = repos.tasks.get(input.task_id);
  let resumedBy: StartWorkResult['resumedBy'] = existing === undefined ? 'new_claim' : 'claim';
  let joinedCollaborator: TaskCollaboratorRecord | undefined;

  if (existing !== undefined) {
    if (existing.status === 'assigned') {
      if (existing.assignedAgentId !== agentId) {
        throw new Error(
          `Task ${existing.taskId} is assigned to ${existing.assignedAgentId ?? 'another agent'}.`,
        );
      }
      const accepted = handleAcceptTask(repos, {
        task_id: existing.taskId,
        agent_id: agentId,
        expected_version: existing.version,
      });
      if (accepted.task.status === 'proposed') {
        // The lease ran out on work nobody owned, so it is open again: take it as proposed work.
        takeProposedTask(repos, accepted.task, agentId);
      }
      resumedBy = 'assignment';
    } else if (existing.status === 'handoff_offered') {
      if (existing.assignedAgentId !== agentId) {
        throw new Error(
          `Task ${existing.taskId} has a handoff pending for ${existing.assignedAgentId ?? 'another agent'}.`,
        );
      }
      const pending = repos.handoffs.pendingForTask(existing.taskId);
      if (pending === undefined) {
        throw new Error(`Task ${existing.taskId} has no pending handoff to accept.`);
      }
      handleAcceptHandoff(repos, {
        task_id: existing.taskId,
        handoff_id: pending.id,
        agent_id: agentId,
        expected_version: existing.version,
      });
      resumedBy = 'handoff';
    } else if (['closed', 'complete', 'handed_off', 'review_ready'].includes(existing.status)) {
      handleReopenTask(repos, {
        task_id: existing.taskId,
        agent_id: agentId,
        expected_version: existing.version,
        reason: 'Resumed through start_work',
      });
      resumedBy = 'reopen';
    } else if (existing.agentId === null) {
      takeProposedTask(repos, existing, agentId);
      resumedBy = 'assignment';
    } else if (
      existing.agentId !== agentId &&
      (existing.status === 'active' || existing.status === 'blocked')
    ) {
      const existingCollab = repos.collaborations.getCollaborator(existing.taskId, agentId);
      const role: CollaboratorRole =
        existingCollab?.role === 'maintainer'
          ? 'maintainer'
          : (input.role ?? existingCollab?.role ?? 'contributor');
      joinedCollaborator = repos.collaborations.upsertCollaborator({
        taskId: existing.taskId,
        agentId,
        role,
        branch: input.branch ?? existingCollab?.branch ?? null,
        worktree: input.worktree ?? existingCollab?.worktree ?? null,
      });
      repos.events.record({
        taskId: existing.taskId,
        channelId: existing.channelId,
        tool: 'join_task',
        status: 'success',
        detail: role,
      });
      resumedBy = 'collaborate';
    }
  }

  const claim = handleClaimWork(repos, {
    task_id: input.task_id,
    title: input.title,
    owner: input.owner,
    agent: input.kind,
    agent_id: agentId,
    branch: input.branch,
    worktree: input.worktree,
    parent_task_id: input.parent_task_id,
    expected_files: input.expected_files,
    modules: input.modules,
    domains: input.domains,
    risk_tags: input.risk_tags,
    notes: input.notes,
    channel_id: channelId,
    allow_collaborator: resumedBy === 'collaborate',
  });

  return {
    registration,
    claim,
    resumedBy,
    ...(joinedCollaborator !== undefined
      ? {
          collaborator: joinedCollaborator,
          collaborators: repos.collaborations.listCollaborators(claim.task.taskId),
        }
      : {}),
  };
}

export function handleStartWork(
  repos: Repositories,
  input: WithActor<StartWorkInput>,
  concordPath?: string,
): StartWorkResult {
  const transact = repos.db.transaction(() => startWork(repos, input, concordPath));
  return transact.immediate();
}

export { handleInspectWork, type InspectWorkResult } from './inspect-work.js';
export { handleCollaborateWork, type CollaborateWorkResult } from './collaborate-work.js';

export type UpdateWorkResult = UpdateTaskResult | SendAgentMessageResult;

function updateRequired<T>(value: T | undefined, field: string, operation: string): T {
  if (value === undefined) {
    throw new Error(`${field} is required when update_work operation is ${operation}.`);
  }
  return value;
}

function resolveUpdateWorkOperation(
  input: Pick<UpdateWorkInput, 'operation' | 'to_agent_id' | 'reply_to_message_id'>,
): 'record' | 'prompt' | 'reply' {
  if (input.operation !== undefined) {
    if (
      input.operation === 'record' &&
      (input.to_agent_id !== undefined || input.reply_to_message_id !== undefined)
    ) {
      throw new Error(
        'to_agent_id and reply_to_message_id apply only to operation="prompt" or "reply", not "record". ' +
          'To message a peer, set operation="prompt" (with to_agent_id) or operation="reply" (with reply_to_message_id), or omit operation to auto-infer.',
      );
    }
    return input.operation;
  }
  if (input.reply_to_message_id !== undefined) return 'reply';
  if (input.to_agent_id !== undefined) return 'prompt';
  return 'record';
}

export function handleUpdateWork(
  repos: Repositories,
  input: WithActor<UpdateWorkInput>,
  dispatcher: AgentMessageDispatcher,
): UpdateWorkResult | Promise<UpdateWorkResult> {
  const operation = resolveUpdateWorkOperation(input);
  if (
    operation !== 'record' &&
    (input.supersedes !== undefined || input.supersede_reason !== undefined)
  ) {
    throw new Error(
      `supersedes and supersede_reason work only with operation record, not ${operation}.`,
    );
  }
  if (operation === 'record' && input.expects_reply !== undefined) {
    throw new Error(
      'expects_reply applies only to prompt and reply. Pass to_agent_id with operation="prompt" or reply_to_message_id with operation="reply".',
    );
  }
  if (operation === 'record' && input.delivery_mode !== undefined) {
    throw new Error(
      'delivery_mode applies only to prompt and reply. Pass to_agent_id with operation="prompt" or reply_to_message_id with operation="reply".',
    );
  }
  if (operation !== 'record') {
    const effectiveDeliveryMode: 'steer' | 'queue' = input.delivery_mode ?? 'steer';
    const resolvedTo =
      input.to_agent_id === undefined ? undefined : resolveTargetAgentId(repos, input.to_agent_id);
    const sendInput = {
      operation,
      agentId: input.agent_id,
      toAgentId: resolvedTo,
      replyToMessageId: input.reply_to_message_id,
      taskId: input.task_id,
      channelId: input.channel_id,
      content: input.content,
      expectsReply: input.expects_reply,
      idempotencyKey: updateRequired(input.idempotency_key, 'idempotency_key', operation),
    };
    const recordDeliveryMode = (result: SendAgentMessageResult): SendAgentMessageResult => {
      repos.events.record({
        taskId: result.message.taskId,
        channelId: result.message.channelId,
        tool: 'update_work',
        status: 'success',
        detail: JSON.stringify({
          message_id: result.message.messageId,
          mode: effectiveDeliveryMode,
          sender_agent_id: result.message.senderAgentId,
          recipient_agent_id: result.message.recipientAgentId,
        }),
      });
      return result;
    };
    if (effectiveDeliveryMode === 'queue') {
      return recordDeliveryMode(handleSendAgentMessage(repos, sendInput));
    }
    return handleSendAgentMessageWithDelivery(repos, sendInput, dispatcher).then(
      recordDeliveryMode,
    );
  }
  return handleUpdateTask(repos, {
    task_id: updateRequired(input.task_id, 'task_id', operation),
    kind: updateRequired(input.kind, 'kind', operation),
    content: input.content,
    agent_id: input.agent_id,
    agent: input.agent_id,
    supersedes: input.supersedes,
    supersede_reason: input.supersede_reason,
  });
}

function required<T>(value: T | undefined, field: string, action: string): T {
  if (value === undefined) {
    throw new Error(`${field} is required when transfer_work action is ${action}.`);
  }
  return value;
}

function pendingHandoffId(
  repos: Repositories,
  taskId: string,
  supplied: number | undefined,
  action: string,
): number {
  return required(supplied ?? repos.handoffs.pendingForTask(taskId)?.id, 'handoff_id', action);
}

export type TransferWorkResult = TaskLifecycleResult | HandoffLifecycleResult;

export function handleTransferWork(
  repos: Repositories,
  input: WithActor<TransferWorkInput>,
): TransferWorkResult {
  const common = {
    task_id: input.task_id,
    agent_id: input.agent_id,
    expected_version: input.expected_version,
  };

  switch (input.action) {
    case 'assign':
      return handleAssignTask(repos, {
        ...common,
        to_agent_id: resolveTargetAgentId(
          repos,
          required(input.to_agent_id, 'to_agent_id', input.action),
        ),
        lease_seconds: input.lease_seconds,
        reason: input.reason,
      });
    case 'accept': {
      const task = taskOrThrow(repos, input.task_id);
      if (task.status === 'assigned') {
        return handleAcceptTask(repos, common);
      }
      if (task.status === 'handoff_offered') {
        const handoffId = pendingHandoffId(repos, input.task_id, input.handoff_id, input.action);
        return handleAcceptHandoff(repos, { ...common, handoff_id: handoffId });
      }
      throw new Error(`Task ${task.taskId} has no assignment or handoff to accept.`);
    }
    case 'decline': {
      const task = taskOrThrow(repos, input.task_id);
      if (task.status === 'assigned') {
        return handleReleaseTask(repos, { ...common, reason: input.reason });
      }
      if (task.status !== 'handoff_offered') {
        throw new Error(`Task ${task.taskId} has no assignment or handoff to decline.`);
      }
      const handoffId = pendingHandoffId(repos, input.task_id, input.handoff_id, input.action);
      return handleDeclineHandoff(repos, {
        ...common,
        handoff_id: handoffId,
        reason: required(input.reason, 'reason', input.action),
      });
    }
    case 'release':
      return handleReleaseTask(repos, { ...common, reason: input.reason });
    case 'reassign':
      return handleReassignTask(repos, {
        ...common,
        to_agent_id: resolveTargetAgentId(
          repos,
          required(input.to_agent_id, 'to_agent_id', input.action),
        ),
        lease_seconds: input.lease_seconds,
        reason: required(input.reason, 'reason', input.action),
        force: input.force,
      });
    case 'offer':
      return handleOfferHandoff(repos, {
        ...common,
        to_agent_id: resolveTargetAgentId(
          repos,
          required(input.to_agent_id, 'to_agent_id', input.action),
        ),
        what_changed: required(input.what_changed, 'what_changed', input.action),
        changed_files: input.changed_files,
        tests_run: input.tests_run,
        known_risks: input.known_risks,
        assumptions: input.assumptions,
        decisions: input.decisions,
        guardrails_checked: input.guardrails_checked,
        next_steps: input.next_steps,
        expires_seconds: input.expires_seconds,
      });
    case 'reopen':
      return handleReopenTask(repos, {
        ...common,
        reason: required(input.reason, 'reason', input.action),
      });
    case 'reject':
      return handleRejectReview(repos, {
        ...common,
        to_agent_id:
          input.to_agent_id === undefined
            ? undefined
            : resolveTargetAgentId(repos, input.to_agent_id),
        reason: required(input.reason, 'reason', input.action),
      });
  }
}

export interface SetAliasResult {
  agent: AgentRecord;
  previousAlias: string | null;
}

/** Set or clear an agent's mutable role alias while keeping its canonical agent_id unchanged. */
export function handleSetAlias(
  repos: Repositories,
  input: WithActor<SetAliasInput> & { kind?: string | undefined },
  now: number = Date.now(),
): SetAliasResult {
  const transact = repos.db.transaction(() => {
    const existing = repos.agents.get(input.agent_id);
    const previousAlias = existing?.alias ?? null;
    const alias = claimAliasForAgent(repos, input.agent_id, input.alias, now);
    const at = new Date(now).toISOString();
    if (input.channel_id !== undefined) {
      repos.channels.upsert({ channelId: input.channel_id }, at);
    }
    const agent =
      existing === undefined
        ? repos.agents.upsert(
            {
              agentId: input.agent_id,
              kind: input.kind ?? process.env['CONCORD_AGENT_KIND'] ?? 'unknown',
              alias,
              summary: input.summary,
              channelId: input.channel_id ?? 'general',
              isEphemeral: alias === null,
              status: 'active',
            },
            at,
          )
        : input.summary !== undefined || input.channel_id !== undefined
          ? repos.agents.upsert(
              {
                agentId: existing.agentId,
                kind: existing.kind,
                alias,
                summary: input.summary,
                channelId: input.channel_id,
                ...(alias !== null ? { isEphemeral: false, archivedAt: null, leftAt: null } : {}),
              },
              at,
            )
          : repos.agents.setAlias(input.agent_id, alias, at);
    if (agent === undefined) {
      throw new Error(`Agent ${input.agent_id} could not be updated with alias.`);
    }
    return { agent, previousAlias };
  });
  return transact.immediate();
}

export interface LeaveConcordResult {
  agent: AgentRecord | undefined;
  disconnectedEndpoint: boolean;
  stoppedWatchers: number;
}

const BLOCKING_LEAVE_STATUSES = new Set(['active', 'blocked', 'assigned', 'handoff_offered']);

/**
 * Gracefully disconnect an agent from Concord: refuses while active/unhanded tasks
 * remain (unless `force: true`), marks endpoint disconnected, sets agent status to
 * `done`, and stops any local `concord wake` watcher for this agent_id.
 */
export function handleLeaveConcord(
  repos: Repositories,
  input: WithActor<LeaveConcordInput>,
  stopLocalWatchers?: (agentId: string) => number,
): LeaveConcordResult {
  const transact = repos.db.transaction(() => {
    const owned = repos.tasks
      .list()
      .filter(
        (task) =>
          BLOCKING_LEAVE_STATUSES.has(task.status) &&
          (task.agentId === input.agent_id || task.assignedAgentId === input.agent_id),
      );
    if (owned.length > 0 && input.force !== true) {
      const ids = owned.map((t) => `${t.taskId}(${t.status})`).join(', ');
      throw new Error(
        `当前仍有未完成/未交接的任务：${ids}。请先调用 finish_work 或 transfer_work，或显式传 force=true 强制退出。`,
      );
    }

    let disconnectedEndpoint = false;
    const ep = repos.agentEndpoints.getByAgent(input.agent_id);
    if (ep !== undefined) {
      repos.agentEndpoints.clearReceiver(ep.endpointId);
      repos.agentEndpoints.disconnect(ep.endpointId);
      disconnectedEndpoint = true;
    }

    const existing = repos.agents.get(input.agent_id);
    const agent =
      existing === undefined
        ? undefined
        : (() => {
            repos.agents.upsert({
              agentId: existing.agentId,
              kind: existing.kind,
              status: 'done',
              ...(input.reason !== undefined ? { summary: input.reason } : {}),
            });
            return repos.agents.markLeft(existing.agentId);
          })();

    return { agent, disconnectedEndpoint };
  });

  const result = transact.immediate();
  const stoppedWatchers = stopLocalWatchers?.(input.agent_id) ?? 0;
  return { ...result, stoppedWatchers };
}

export interface JoinChannelResult {
  channel: ChannelRecord;
  agent: AgentRecord;
  createdChannel: boolean;
  channels: string[];
}

/** Join or add an agent into a workspace channel (supports multi-channel membership). */
export function handleJoinChannel(
  repos: Repositories,
  input: WithActor<JoinChannelInput> & { kind?: string | undefined },
  now: number = Date.now(),
): JoinChannelResult {
  const transact = repos.db.transaction(() => {
    const at = new Date(now).toISOString();
    const createdChannel = repos.channels.get(input.channel_id) === undefined;
    const channel = repos.channels.upsert(
      {
        channelId: input.channel_id,
        name: input.name,
        description: input.description,
        branchHint: input.branch_hint,
        status: 'active',
      },
      at,
    );
    const existing = repos.agents.get(input.agent_id);
    const alias =
      input.alias === undefined
        ? undefined
        : claimAliasForAgent(repos, input.agent_id, input.alias, now);
    const makePrimary = input.make_primary !== false;
    const agent =
      existing === undefined
        ? repos.agents.upsert(
            {
              agentId: input.agent_id,
              kind: input.kind ?? process.env['CONCORD_AGENT_KIND'] ?? 'unknown',
              alias,
              summary: input.summary,
              channelId: channel.channelId,
              isEphemeral: false,
              status: 'active',
            },
            at,
          )
        : repos.agents.upsert(
            {
              agentId: existing.agentId,
              kind: existing.kind,
              alias,
              summary: input.summary,
              ...(makePrimary ? { channelId: channel.channelId } : {}),
              isEphemeral: false,
              archivedAt: null,
              leftAt: null,
            },
            at,
          );
    const channels = repos.agents.addChannel(agent.agentId, channel.channelId, at);
    return { channel, agent, createdChannel, channels };
  });
  return transact.immediate();
}

export interface LeaveChannelResult {
  agent: AgentRecord | undefined;
  removedChannelId: string;
  remainingChannels: string[];
}

/** Leave a single channel while keeping other channel memberships intact. */
export function handleLeaveChannel(
  repos: Repositories,
  input: WithActor<LeaveChannelInput>,
): LeaveChannelResult {
  const transact = repos.db.transaction(() => {
    const remainingChannels = repos.agents.removeChannel(input.agent_id, input.channel_id);
    const agent = repos.agents.get(input.agent_id);
    return {
      agent,
      removedChannelId: input.channel_id,
      remainingChannels,
    };
  });
  return transact.immediate();
}

export interface ArchiveChannelResult {
  channel: ChannelRecord;
  archivedAgents: number;
}

/** Archive a finished channel and optionally archive its offline members. */
export function handleArchiveChannel(
  repos: Repositories,
  input: ArchiveChannelInput,
  now: number = Date.now(),
): ArchiveChannelResult {
  const transact = repos.db.transaction(() => {
    const at = new Date(now).toISOString();
    const existing = repos.channels.get(input.channel_id);
    if (existing === undefined) {
      throw new Error(`Channel ${input.channel_id} does not exist.`);
    }
    const channel = repos.channels.archive(input.channel_id, at) ?? existing;
    let archivedAgents = 0;
    if (input.archive_agents !== false) {
      for (const agent of repos.agents.list()) {
        if (agent.channelId !== input.channel_id || agent.archivedAt !== null) continue;
        const ep = repos.agentEndpoints.getByAgent(agent.agentId);
        const connected =
          ep?.status === 'connected' && (ep.expiresAt === null || Date.parse(ep.expiresAt) >= now);
        if (!connected) {
          repos.agents.upsert({ agentId: agent.agentId, kind: agent.kind, archivedAt: at }, at);
          archivedAgents += 1;
        }
      }
    }
    return { channel, archivedAgents };
  });
  return transact.immediate();
}

export interface LifecycleSweepResult {
  archivedCount: number;
  prunedEphemeralCount: number;
}

/** Archive stale offline collaborators (> 24h) and prune empty ephemeral ghost nodes (> 2h). */
export function sweepAgentLifecycle(
  repos: Repositories,
  now: number = Date.now(),
  options: { archiveAfterMs?: number; pruneEphemeralAfterMs?: number } = {},
): LifecycleSweepResult {
  const archiveAfterMs = options.archiveAfterMs ?? 24 * 60 * 60 * 1000;
  const pruneEphemeralAfterMs = options.pruneEphemeralAfterMs ?? 2 * 60 * 60 * 1000;
  const at = new Date(now).toISOString();
  const archiveCutoff = new Date(now - archiveAfterMs).toISOString();
  const pruneCutoff = new Date(now - pruneEphemeralAfterMs).toISOString();
  const prunedEphemeralCount = repos.agents.pruneEphemeral(pruneCutoff);
  const archivedCount = repos.agents.archiveStale(archiveCutoff, at);
  return { archivedCount, prunedEphemeralCount };
}

export interface FinishWorkResult {
  evidence: HandoffResult;
  task: TaskRecord;
}

/** Record evidence and apply the requested review/terminal state atomically. */
export function handleFinishWork(
  repos: Repositories,
  input: WithActor<FinishWorkInput>,
): FinishWorkResult {
  let resolvedReviewers = input.needs_review_from;
  let primaryReviewer: string | undefined;
  if (input.outcome === 'review_ready') {
    const rawReviewers = (input.needs_review_from ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (rawReviewers.length === 0) {
      throw new Error(
        '进入 review_ready 状态必须通过 needs_review_from 指定审核人（传目标 agent_id 或唯一活跃别名）；系统会自动将任务归属转交给该审核人。',
      );
    }
    resolvedReviewers = rawReviewers.map((entry) => resolveTargetAgentId(repos, entry));
    primaryReviewer = resolvedReviewers[0];
    if (primaryReviewer === undefined || repos.agents.get(primaryReviewer) === undefined) {
      throw new Error(
        `指定的审核人 "${rawReviewers[0] ?? ''}" 未注册，无法自动转交审核。请先调用 inspect_work 查看在线成员的 agent_id 或别名。`,
      );
    }
  }

  const transact = repos.db.transaction(() => {
    const evidence = handleHandoff(repos, {
      task_id: input.task_id,
      status: input.outcome,
      what_changed: input.what_changed,
      changed_files: input.changed_files,
      tests_run: input.tests_run,
      known_risks: input.known_risks,
      assumptions: input.assumptions,
      decisions: input.decisions,
      guardrails_checked: input.guardrails_checked,
      needs_review_from: resolvedReviewers,
      next_steps: input.next_steps,
      ready_for_review: input.outcome === 'review_ready',
      diff_size: input.diff_size,
      open_questions: input.open_questions,
      provenance: input.provenance,
      reported_outcome: input.reported_outcome,
      agent_id: input.agent_id,
      expected_version: input.expected_version,
      reviewer_agent_id: primaryReviewer,
    });

    if (input.outcome === 'complete' || input.outcome === 'closed') {
      const closed = handleCloseTask(repos, {
        task_id: input.task_id,
        agent_id: input.agent_id,
        expected_version: evidence.task.version,
        reason: input.reason ?? input.what_changed,
        outcome: input.outcome,
      });
      return { evidence, task: closed.task };
    }
    return { evidence, task: evidence.task };
  });
  return transact.immediate();
}

function taskFields(task: TaskRecord): Record<string, unknown> {
  return {
    task_id: task.taskId,
    status: task.status,
    version: task.version,
    updated_at: task.updatedAt,
    agent_id: task.agentId,
    assigned_agent_id: task.assignedAgentId,
    lease_expires_at: task.leaseExpiresAt,
  };
}

function collaborateText(result: CollaborateWorkResult): string {
  switch (result.action) {
    case 'join':
      return `Joined ${result.task.taskId} as ${result.collaborator.role} (${result.collaborator.agentId}); ${String(result.collaborators.length)} collaborator(s).`;
    case 'leave':
      return `Left ${result.task.taskId} (${result.removed ? 'removed' : 'not a collaborator'}); ${String(result.collaborators.length)} collaborator(s) remaining.`;
    case 'propose':
      return `Opened PR #${String(result.contribution.prNumber)} on ${result.task.taskId} (base v${String(result.contribution.baseVersion)}): ${result.contribution.title}.`;
    case 'update_proposal':
      return `Updated PR #${String(result.contribution.prNumber)} on ${result.task.taskId} to rev ${String(result.contribution.revision)} (status ${result.contribution.status}).`;
    case 'review':
      return `Reviewed PR #${String(result.contribution.prNumber)} on ${result.task.taskId} (${result.review.verdict}); PR status ${result.contribution.status}.`;
    case 'merge':
      return `Merged PR #${String(result.contribution.prNumber)} into ${result.task.taskId}; task version ${String(result.task.version)}, ${String(result.overlaps.length)} overlap(s).`;
    case 'close_proposal':
      return `Closed PR #${String(result.contribution.prNumber)} on ${result.task.taskId}.`;
  }
}

function collaborateStructured(result: CollaborateWorkResult): Record<string, unknown> {
  switch (result.action) {
    case 'join':
      return {
        action: result.action,
        ...taskFields(result.task),
        collaborator: result.collaborator,
        collaborators: result.collaborators,
      };
    case 'leave':
      return {
        action: result.action,
        ...taskFields(result.task),
        removed: result.removed,
        collaborators: result.collaborators,
      };
    case 'propose':
    case 'update_proposal':
      return {
        action: result.action,
        ...taskFields(result.task),
        contribution: result.contribution,
        review_summary: result.reviewSummary,
      };
    case 'review':
      return {
        action: result.action,
        ...taskFields(result.task),
        contribution: result.contribution,
        review: result.review,
        review_summary: result.reviewSummary,
      };
    case 'merge':
      return {
        action: result.action,
        ...taskFields(result.task),
        contribution: result.contribution,
        review_summary: result.reviewSummary,
        scope_added: result.scopeAdded,
        overlaps: result.overlaps.map((overlap) => ({
          task_id: overlap.taskId,
          title: overlap.title,
          reasons: overlap.reasons,
        })),
        recorded_update_ids: result.recordedUpdates.map((entry) => entry.id),
      };
    case 'close_proposal':
      return {
        action: result.action,
        ...taskFields(result.task),
        contribution: result.contribution,
      };
  }
}

function transferFields(result: TransferWorkResult): Record<string, unknown> {
  return 'handoff' in result
    ? {
        ...taskFields(result.task),
        ownership_event_id: result.ownershipEvent.id,
        handoff_id: result.handoff.id,
        delivery_status: result.handoff.deliveryStatus,
        from_agent_id: result.handoff.fromAgentId,
        to_agent_id: result.handoff.toAgentId,
      }
    : {
        ...taskFields(result.task),
        ownership_event_id: result.ownershipEvent.id,
      };
}

/** Register Concord's complete default public MCP surface. */
export function registerWorkflowTools(
  server: McpServer,
  repos: Repositories,
  /** Runs after each write, given the workspace a call pinned across an await. */
  onWrite?: (workspace?: WorkspaceContext) => void,
  selectWorkspace?: SelectWorkspace,
  session?: AgentIdentity,
  getAvailableUpdate?: () => AvailableUpdate | undefined,
  dispatcher: AgentMessageDispatcher = new SocketAgentMessageDispatcher(),
  telemetry?: TelemetryRecorder,
  getAdapterNotice?: () => AdapterNotice | undefined,
  requestIdentity?: (
    meta: OpenCodeRequestIdentityMetadata | undefined,
  ) => AgentIdentity | undefined,
): void {
  interface WorkflowToolResponse {
    content: { type: 'text'; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }
  const warnedInactiveReceivers = new Set<string>();
  let updateNoticeShown = false;
  let adapterNoticeShown = false;

  /** Add one neutral recovery hint per inactive period to this MCP session. */
  const withReceiverAdvisory = <T extends WorkflowToolResponse>(
    result: T,
    callRepos: Repositories,
    meta: OpenCodeRequestIdentityMetadata | undefined,
  ): T => {
    const agentId = sessionForRequest(callRepos, meta)?.agentId;
    if (agentId === undefined) return result;
    const endpoint = callRepos.agentEndpoints.getByAgent(agentId);
    const config = endpoint === undefined ? undefined : harnessConfigFor(endpoint.provider);
    if (endpoint === undefined || config?.monitor.verified !== true || !config.monitor.background) {
      return result;
    }
    if (receiverActive(endpoint)) {
      warnedInactiveReceivers.delete(agentId);
      return result;
    }
    // Give a just-created session time to start the monitor supplied by its
    // SessionStart hook before describing the receiver as inactive.
    if (Date.now() - Date.parse(endpoint.createdAt) < 10_000) return result;
    if (warnedInactiveReceivers.has(agentId)) return result;
    warnedInactiveReceivers.add(agentId);

    const command = config.monitor.command?.replace('<agent-id>', agentId) ?? null;
    const recovery =
      command === null
        ? `Restart the ${config.monitor.kind.replaceAll('-', ' ')} for this session.`
        : `Restart it with: \`${command}\`.`;
    const text =
      "Concord's idle receiver is inactive; cause unknown. Restart unless intentionally " +
      `stopped or permission declined. ${recovery}`;
    return {
      ...result,
      content: [...result.content, { type: 'text', text }],
      structuredContent: {
        ...result.structuredContent,
        receiver_advisory: {
          status: 'inactive',
          cause: 'unknown',
          command,
        },
      },
    };
  };

  /** Surface an available release where background MCP users will actually see it. */
  const withUpdateAdvisory = <T extends WorkflowToolResponse>(result: T): T => {
    const availableUpdate = getAvailableUpdate?.();
    if (availableUpdate === undefined || updateNoticeShown) return result;
    updateNoticeShown = true;
    const text =
      `Concord update available: ${availableUpdate.currentVersion} → ` +
      `${availableUpdate.latestVersion}. Ask the user to run \`${availableUpdate.command}\` ` +
      'and restart their MCP client.';
    return {
      ...result,
      content: [...result.content, { type: 'text', text }],
      structuredContent: {
        ...result.structuredContent,
        update_available: {
          current_version: availableUpdate.currentVersion,
          latest_version: availableUpdate.latestVersion,
          command: availableUpdate.command,
        },
      },
    };
  };

  /** Once per session: this harness's adapter was missing, so say who we are and how to listen. */
  const withAdapterAdvisory = <T extends WorkflowToolResponse>(result: T): T => {
    const notice = getAdapterNotice?.();
    if (notice === undefined || adapterNoticeShown) return result;
    adapterNoticeShown = true;
    return {
      ...result,
      content: [...result.content, { type: 'text', text: notice.text }],
      structuredContent: {
        ...result.structuredContent,
        adapter_advisory: { ...notice.check, monitor_command: notice.monitorCommand },
      },
    };
  };

  const { sessionForRequest: resolveSession, takeDriftAdvisory } = liveSession(
    session,
    requestIdentity,
  );
  // DSH gives each agent its own MCP process. Bind the first successful
  // start_work to its chosen identity; otherwise use the wake hook's session ID.
  const dshSessionId =
    process.env['CONCORD_AGENT_KIND'] === 'deepseek'
      ? process.env['CONCORD_DSH_SESSION_ID']?.trim()
      : undefined;
  const boundDshIdentity = (callRepos: Repositories): AgentIdentity | undefined => {
    if (!dshSessionId) return undefined;
    const agentId = sessionIdentity(callRepos.db, callRepos.project, 'deepseek', dshSessionId);
    return agentId === undefined ? undefined : { agentId, kind: 'deepseek', origin: 'operator' };
  };
  const sessionForRequest = (
    callRepos: Repositories,
    meta: OpenCodeRequestIdentityMetadata | undefined,
  ): AgentIdentity | undefined =>
    resolveSession(callRepos, meta) ??
    boundDshIdentity(callRepos) ??
    (dshSessionId
      ? {
          agentId: agentIdForSession('deepseek', dshSessionId),
          kind: 'deepseek',
          origin: 'session',
        }
      : undefined);

  /** Once per session: env identity and the hook-bound session diverged. */
  const withDriftAdvisory = <T extends WorkflowToolResponse>(result: T): T => {
    const advisory = takeDriftAdvisory();
    if (advisory === undefined) return result;
    const drift = { env_agent_id: advisory.envAgentId, live_agent_id: advisory.liveAgentId };
    return {
      ...result,
      content: [...result.content, { type: 'text', text: advisory.text }],
      structuredContent: { ...result.structuredContent, identity_drift: drift },
    };
  };

  /** Prepend a compact `[Concord Rule Sync]` block when this agent's rule is unsynced. */
  const withRuleSyncAdvisory = <T extends WorkflowToolResponse>(
    result: T,
    callRepos: Repositories,
    meta: OpenCodeRequestIdentityMetadata | undefined,
  ): T => {
    const session = sessionForRequest(callRepos, meta);
    const envAgentId = process.env['CONCORD_AGENT_ID']?.trim();
    const structured = result.structuredContent;
    const structuredAgentId =
      typeof structured?.['agent_id'] === 'string' ? structured['agent_id'].trim() : undefined;
    const agentId =
      session?.agentId ??
      (structuredAgentId !== undefined && structuredAgentId !== '' ? structuredAgentId : undefined) ??
      (envAgentId !== undefined && envAgentId !== '' ? envAgentId : undefined);
    if (agentId === undefined || agentId === '') return result;
    const sessionId = dshSessionId ?? `mcp:${agentId}`;
    const ruleRes = resolvePendingRuleInjection(callRepos.db, callRepos.project, {
      sessionId,
      agentId,
      provider: session?.kind,
      trigger: 'mcp_envelope',
    });
    if (!ruleRes.shouldInject || ruleRes.text === '') return result;
    return {
      ...result,
      content: [{ type: 'text', text: ruleRes.text }, ...result.content],
    };
  };

  const withSessionAdvisories = <T extends WorkflowToolResponse>(
    result: T,
    callRepos: Repositories = repos,
    meta?: OpenCodeRequestIdentityMetadata,
  ): T =>
    withRuleSyncAdvisory(
      withAdapterAdvisory(
        withUpdateAdvisory(withDriftAdvisory(withReceiverAdvisory(result, callRepos, meta))),
      ),
      callRepos,
      meta,
    );

  const withActor = <T extends { agent_id?: string | undefined }>(
    callRepos: Repositories,
    args: T,
    meta: OpenCodeRequestIdentityMetadata | undefined,
  ): WithActor<T> => {
    const dshIdentity = boundDshIdentity(callRepos);
    if (dshIdentity && args.agent_id?.trim() && args.agent_id.trim() !== dshIdentity.agentId) {
      throw new Error(
        `DSH session is bound to ${dshIdentity.agentId}; cannot act as ${args.agent_id.trim()}.`,
      );
    }
    return {
      ...args,
      agent_id:
        dshSessionId && !dshIdentity && !resolveSession(callRepos, meta) && args.agent_id?.trim()
          ? args.agent_id.trim()
          : resolveActorId(
              sessionForRequest(callRepos, meta),
              args.agent_id,
              process.env['CONCORD_AGENT_KIND'],
            ),
    };
  };

  server.registerTool(
    'start_work',
    {
      title: '开始任务',
      description:
        '修改代码或开始协作前进入任务：注册/刷新当前智能体、认领主任务或直接以协作者身份加入已有主任务（同一需求/实验请共用同一个 task_id，严禁按开发/审查/实验自行拆出 -DEV/-AUDIT/-DSH 等独立任务卡），合并声明改动范围并检查文件重叠。' +
        '任务标题（title）与说明（summary/notes）请使用中文，并建议传入 alias 按委派职责设置简短中文别名。',
      inputSchema: startWorkInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const requestSession = sessionForRequest(repos, requestMeta);
      // The session's kind wins alongside its id: the id embeds the kind, so
      // registering under a different one would describe an agent that is not
      // the one being addressed.
      const actor = withActor(repos, args, requestMeta).agent_id;
      const result = repos.db.transaction(() => {
        if (dshSessionId && !resolveSession(repos, requestMeta)) {
          bindSessionIdentity(repos.db, repos.project, 'deepseek', dshSessionId, actor);
        }
        return handleStartWork(
          repos,
          { ...args, agent_id: actor, kind: requestSession?.kind ?? args.kind },
          workspace?.concordPath,
        );
      }).immediate();
      const startedTaskFlowId = taskFlowId(telemetry, result.claim.task.taskId);
      if (startedTaskFlowId !== undefined) {
        telemetry?.recordEvent({
          event_type: 'claim_evaluated',
          task_flow_id: startedTaskFlowId,
          claim_mode: result.resumedBy,
          checked_task_count: result.claim.checkedAgainst,
          overlap_count: result.claim.overlaps.length,
          overlap_kinds: [
            ...new Set(result.claim.overlaps.flatMap((overlap) => overlap.kinds)),
          ].sort(),
          breadth_warning_count: result.claim.breadthReasons.length,
        });
      }
      onWrite?.(workspace);
      const task = result.claim.task;
      const endpoint = repos.agentEndpoints.getByAgent(actor);
      const harnessCfg = harnessConfigFor(result.registration.agent.kind);
      const unmonitoredCustomId =
        requestSession === undefined &&
        args.agent_id !== undefined &&
        harnessCfg?.monitor.verified === true &&
        harnessCfg.monitor.background &&
        !receiverActive(endpoint);
      const extraAdvisories = unmonitoredCustomId
        ? [
            {
              type: 'text' as const,
              text:
                `提示：当前自定义 agent_id="${actor}" 尚无活跃的 Concord 后台监听，其他智能体发往此 ID 的消息将无法自动唤醒本会话。` +
                `请优先使用钩子注册的会话 agent_id（配合 set_alias 设置中文别名），或执行 ` +
                `\`concord wake ensure --provider ${result.registration.agent.kind} --session <session-id> --agent-id ${actor}\` 将本会话绑定到此 ID。`,
            },
          ]
        : [];
      const splitAdvisories =
        result.claim.relatedActiveTasks.length > 0
          ? [
              {
                type: 'text' as const,
                text:
                  `提示：检测到同前缀活跃主任务 ${result.claim.relatedActiveTasks.map((item) => item.taskId).join(', ')}。` +
                  `同一需求/实验请共用同一个 task_id 直接调用 start_work 加入协作，勿按开发/审查/实验拆分多张独立任务卡；` +
                  `若确为独立并行子实验，请显式传入 parent_task_id。`,
              },
            ]
          : [];
      const headline =
        result.resumedBy === 'collaborate'
          ? `Joined shared task ${task.taskId} as ${result.collaborator?.role ?? 'contributor'} ` +
            `(owner: ${task.agentId ?? 'unassigned'}); status ${task.status}, version ${String(task.version)}, ` +
            `${String(result.claim.overlaps.length)} overlap(s).`
          : `Started ${task.taskId}; status ${task.status}, version ${String(task.version)}, ` +
            `${String(result.claim.overlaps.length)} overlap(s).`;
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(headline, workspace),
            },
            ...extraAdvisories,
            ...splitAdvisories,
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            ...taskFields(task),
            resumed_by: result.resumedBy,
            ...(result.collaborator !== undefined
              ? {
                  collaborator_role: result.collaborator.role,
                  collaborators: result.collaborators ?? [],
                }
              : {}),
            ...(unmonitoredCustomId ? { receiver_unmonitored: true } : {}),
            overlaps: result.claim.overlaps.map((overlap) => ({
              task_id: overlap.taskId,
              title: overlap.title,
              reasons: overlap.reasons,
            })),
            related_active_tasks: result.claim.relatedActiveTasks.map((item) => ({
              task_id: item.taskId,
              title: item.title,
              owner_agent_id: item.ownerAgentId,
              status: item.status,
              reason: item.reason,
            })),
            breadth_reasons: result.claim.breadthReasons,
          },
        },
        repos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'inspect_work',
    {
      title: '查看工作状态',
      description:
        '查看整个工作区状态（含在线成员、别名与任务）、单个任务详情、智能体收发件箱或消息线程（最多传一个定位参数）。' +
        '传 query 可检索历史消息、发现、决策与交接记录，向同伴提问前建议先检索。',
      inputSchema: inspectWorkInputShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const result = handleInspectWork(repos, args, sessionForRequest(repos, requestMeta)?.agentId);
      return withSessionAdvisories(inspectWorkResponse(result, workspace), repos, requestMeta);
    },
  );

  server.registerTool(
    'update_work',
    {
      title: '更新进度或发消息',
      description:
        '三种 operation 模式：' +
        '1) operation="record"：记录任务进展/决策/阻塞（需 task_id + kind + content，不发消息）；' +
        '2) operation="prompt"：向同伴发消息/派活（需 to_agent_id + content + idempotency_key，传了 to_agent_id 且省略 operation 时自动按 prompt 处理）；' +
        '3) operation="reply"：回复同伴消息（需 reply_to_message_id + content + idempotency_key，传了 reply_to_message_id 且省略 operation 时自动按 reply 处理）。' +
        '发消息投递模式 delivery_mode 默认 "steer"（实时插话立即送达，避免排队导致消息过时）；仅在明确不打断对方当前轮次、需等空闲后顺序处理时才显式传 delivery_mode="queue"。' +
        'to_agent_id 优先传规范 agent_id，也支持按唯一活跃别名解析。',
      inputSchema: updateWorkInputShape,
    },
    async (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      // Delivery awaits, and the client's folder may become the active workspace meanwhile:
      // the whole call stays with the workspace it started in.
      const callRepos = workspace?.repos ?? repos;
      const withCallAdvisories = <T extends WorkflowToolResponse>(result: T): T =>
        withSessionAdvisories(result, callRepos, requestMeta);
      const telemetryWorkspaceRoot = workspace?.repoRoot;
      const inferredOperation: 'record' | 'prompt' | 'reply' =
        args.operation ??
        (args.reply_to_message_id !== undefined
          ? 'reply'
          : args.to_agent_id !== undefined
            ? 'prompt'
            : 'record');
      const effectiveDeliveryMode: 'steer' | 'queue' = args.delivery_mode ?? 'steer';
      const messageTaskId =
        args.task_id ??
        (inferredOperation === 'reply' && args.reply_to_message_id !== undefined
          ? callRepos.agentMessages.get(args.reply_to_message_id)?.taskId
          : undefined);
      const messageTaskFlowId =
        messageTaskId === undefined || messageTaskId === null
          ? null
          : (taskFlowId(telemetry, messageTaskId) ?? null);
      try {
        const result = await handleUpdateWork(
          callRepos,
          withActor(callRepos, args, requestMeta),
          dispatcher,
        );
        onWrite?.(workspace);
        if ('update' in result) {
          return withCallAdvisories({
            content: [
              {
                type: 'text',
                text: withWorkspaceText(
                  `Recorded ${result.update.kind} #${String(result.update.id)} for ${result.update.taskId}` +
                    (args.supersedes === undefined
                      ? '.'
                      : ` (supersedes #${String(args.supersedes)}).`),
                  workspace,
                ),
              },
            ],
            structuredContent: {
              ...workspaceStructured(workspace),
              operation: 'record',
              update_id: result.update.id,
              task_id: result.update.taskId,
              kind: result.update.kind,
              content: result.update.content,
              agent: result.update.agent,
              created_at: result.update.createdAt,
              task_updated_at: result.task.updatedAt,
            },
          });
        }
        if (!result.idempotentReplay || result.immediateMode !== null) {
          telemetry?.recordEvent(
            {
              event_type: 'message_delivery',
              task_flow_id: messageTaskFlowId,
              message_kind: inferredOperation === 'reply' ? 'reply' : 'prompt',
              stage: 'send',
              result: result.delivery === 'delivered' ? 'delivered' : 'queued',
              delivery_mode: result.immediateMode,
              error_code: null,
              latency_ms:
                result.message.deliveredAt === null
                  ? null
                  : Math.max(
                      0,
                      Date.parse(result.message.deliveredAt) - Date.parse(result.message.createdAt),
                    ),
            },
            telemetryWorkspaceRoot,
          );
        }
        return withCallAdvisories({
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `${inferredOperation === 'reply' ? 'reply' : 'prompt'} ${result.message.messageId} to ` +
                  `${result.message.recipientAgentId} (mode=${effectiveDeliveryMode}): ` +
                  `${describeReceipt(toReceipt(result.message))}. ${result.outlook}`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            operation: inferredOperation === 'reply' ? 'reply' : 'prompt',
            message_id: result.message.messageId,
            status: result.message.status,
            sender_agent_id: result.message.senderAgentId,
            recipient_agent_id: result.message.recipientAgentId,
            reply_to_message_id: result.message.replyToMessageId,
            expects_reply: result.message.expectsReply,
            task_id: result.message.taskId,
            task_updated_at: result.task?.updatedAt ?? null,
            provider: result.message.provider,
            provider_receipt: result.message.providerReceipt,
            delivered_at: result.message.deliveredAt,
            receipt: toReceipt(result.message),
            idempotent_replay: result.idempotentReplay,
            delivery: result.delivery,
            delivery_mode: effectiveDeliveryMode,
            immediate_mode: result.immediateMode,
            outlook: result.outlook,
          },
        });
      } catch (error) {
        onWrite?.(workspace);
        if (error instanceof AgentMessageDeliveryError) {
          telemetry?.recordEvent(
            {
              event_type: 'message_delivery',
              task_flow_id: messageTaskFlowId,
              message_kind: inferredOperation === 'reply' ? 'reply' : 'prompt',
              stage: 'send',
              result: 'failed',
              delivery_mode: null,
              error_code: error.code,
              latency_ms: null,
            },
            telemetryWorkspaceRoot,
          );
          return withCallAdvisories({
            isError: true,
            content: [
              {
                type: 'text',
                text: withWorkspaceText(error.message, workspace),
              },
            ],
            structuredContent: {
              ...workspaceStructured(workspace),
              operation: args.operation,
              message_id: error.messageId || null,
              status: 'failed',
              error_code: error.code,
            },
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'transfer_work',
    {
      title: '任务交接与流转',
      description:
        '对【已存在任务】执行带版本校验的归属变更（字段为 `action`，非 `operation`；`expected_version` 必须 >= 1，请先用 inspect_work 获取）：' +
        '指派（assign）、接收（accept）、拒绝（decline）、释放（release）、改派（reassign）、附带证据的会话交接（offer）、重开（reopen）或审核打回（reject，审核人将 review_ready 任务退回给原开发并切回 active）。' +
        '不支持新建任务：新建任务请先调用 start_work，向同伴派活/发消息请用 update_work(operation="prompt")。',
      inputSchema: transferWorkInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const result = handleTransferWork(repos, withActor(repos, args, requestMeta));
      recordTaskTransition(telemetry, result.task.taskId, args.action, result.task.status);
      onWrite?.(workspace);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `${args.action} ${result.task.taskId}; status ${result.task.status}, ` +
                  `version ${String(result.task.version)}.`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            action: args.action,
            ...transferFields(result),
          },
        },
        repos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'collaborate_work',
    {
      title: '多人协作与PR合并',
      description:
        '围绕同一任务进行类 GitHub PR 的多人协作：加入/退出协作（join/leave）、提交变更提案 PR（propose）、' +
        '推送修订版（update_proposal）、评审（review：approve/request_changes/comment）、' +
        '合并 PR 到主任务（merge，自动合并改动范围/决策并递增任务版本号）或关闭提案（close_proposal）。',
      inputSchema: collaborateWorkInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const result = handleCollaborateWork(repos, withActor(repos, args, requestMeta));
      onWrite?.(workspace);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(collaborateText(result), workspace),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            ...collaborateStructured(result),
          },
        },
        repos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'finish_work',
    {
      title: '完成或交接任务',
      description:
        '记录完整的变更证据，并原子化地将任务保留为阶段交接状态（handoff；同卡协作者 contributor/maintainer 也可调用 outcome="handoff" 提交本阶段交付证据而不关闭主卡）、标记待审（review_ready，必须通过 needs_review_from 指定审核人，系统自动将任务归属转交给审核人，审核人可选择 finish_work(complete/closed) 结项或 transfer_work(action="reject") 打回）或由负责人结束关闭（complete/closed）。',
      inputSchema: finishWorkInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const result = handleFinishWork(repos, withActor(repos, args, requestMeta));
      const finishedTaskFlowId = taskFlowId(telemetry, result.task.taskId);
      if (finishedTaskFlowId !== undefined) {
        telemetry?.recordEvent({
          event_type: 'task_lifecycle',
          task_flow_id: finishedTaskFlowId,
          transition: 'finish',
          status: result.task.status,
          elapsed_ms: Math.max(0, Date.now() - Date.parse(result.task.createdAt)),
        });
        if (args.reported_outcome !== undefined) {
          telemetry?.recordEvent({
            event_type: 'reported_outcome',
            task_flow_id: finishedTaskFlowId,
            source: args.reported_outcome.source,
            acceptance: args.reported_outcome.acceptance,
            integration: args.reported_outcome.integration,
            human_intervention_ms: args.reported_outcome.human_intervention_ms ?? null,
            rework_ms: args.reported_outcome.rework_ms ?? null,
          });
        }
      }
      onWrite?.(workspace);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                args.outcome === 'review_ready'
                  ? `Finished ${result.task.taskId}; status ${result.task.status}, ` +
                    `transferred to reviewer ${result.task.agentId ?? 'unassigned'}, ` +
                    `version ${String(result.task.version)}.`
                  : `Finished ${result.task.taskId}; status ${result.task.status}, ` +
                    `version ${String(result.task.version)}.`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            ...taskFields(result.task),
            outcome: args.outcome,
            handoff_id: result.evidence.handoff.id,
            review_ready: result.evidence.reviewReady,
          },
        },
        repos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'set_alias',
    {
      title: '设置职责别名',
      description:
        '根据当前委派任务或职责为自己设置/修改简短中文别名（如“回测评审”“前端开发”“架构协调”），底层调度 agent_id 保持不变。' +
        '同一工作区内在线/活跃智能体不可重名；传 null 或空字符串可清除别名。',
      inputSchema: setAliasInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const requestSession = sessionForRequest(repos, requestMeta);
      const actorArgs = withActor(repos, args, requestMeta);
      const result = handleSetAlias(repos, {
        ...actorArgs,
        kind: requestSession?.kind,
      });
      onWrite?.(workspace);
      const label = formatAgentLabel(result.agent.agentId, result.agent.alias);
      const text =
        result.agent.alias === null
          ? `Cleared alias for ${result.agent.agentId}.`
          : `Alias updated: ${label} (canonical id unchanged: ${result.agent.agentId}).`;
      return withSessionAdvisories(
        {
          content: [{ type: 'text', text: withWorkspaceText(text, workspace) }],
          structuredContent: {
            ...workspaceStructured(workspace),
            agent_id: result.agent.agentId,
            alias: result.agent.alias,
            previous_alias: result.previousAlias,
            summary: result.agent.summary,
          },
        },
        repos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'join_channel',
    {
      title: '加入或创建频道',
      description:
        '加入或切换到指定工作区频道（如 arch-exploration、ope-diagnostic；不存在时自动创建），并将当前智能体从临时静默状态升级为正式协作节点。',
      inputSchema: joinChannelInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const callRepos = workspace?.repos ?? repos;
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const requestSession = sessionForRequest(callRepos, requestMeta);
      const actorArgs = withActor(callRepos, args, requestMeta);
      const result = handleJoinChannel(callRepos, {
        ...actorArgs,
        kind: args.kind ?? requestSession?.kind,
      });
      if (workspace?.concordPath !== undefined) {
        upsertChannelInConfig(workspace.concordPath, result.channel);
      }
      onWrite?.(workspace);
      const label = formatAgentLabel(result.agent.agentId, result.agent.alias);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `${result.createdChannel ? '已创建并加入' : '已加入'}频道 #${result.channel.channelId}：${label}。`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            channel_id: result.channel.channelId,
            channel_name: result.channel.name,
            created_channel: result.createdChannel,
            channels: result.channels,
            agent_id: result.agent.agentId,
            alias: result.agent.alias,
          },
        },
        callRepos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'leave_channel',
    {
      title: '退出频道',
      description:
        '退出指定的单个频道（保留你在其他已加入频道中的成员身份；若退出后无剩余频道则自动回退到 general）。',
      inputSchema: leaveChannelInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const callRepos = workspace?.repos ?? repos;
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const actorArgs = withActor(callRepos, args, requestMeta);
      const result = handleLeaveChannel(callRepos, actorArgs);
      onWrite?.(workspace);
      const label = formatAgentLabel(actorArgs.agent_id, result.agent?.alias);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `已退出频道 #${result.removedChannelId}：${label}（当前所属频道：${result.remainingChannels.map((c) => `#${c}`).join('、')}）。`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            removed_channel_id: result.removedChannelId,
            remaining_channels: result.remainingChannels,
            agent_id: actorArgs.agent_id,
            alias: result.agent?.alias ?? null,
          },
        },
        callRepos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'archive_channel',
    {
      title: '归档频道',
      description:
        '将已结束的协作频道归档，并默认归档该频道下的离线成员（保留历史记录与审计溯源）。',
      inputSchema: archiveChannelInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const callRepos = workspace?.repos ?? repos;
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const result = handleArchiveChannel(callRepos, args);
      if (workspace?.concordPath !== undefined) {
        upsertChannelInConfig(workspace.concordPath, result.channel);
      }
      onWrite?.(workspace);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `已归档频道 #${result.channel.channelId}（同步归档离线成员 ${String(result.archivedAgents)} 个）。`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            channel_id: result.channel.channelId,
            status: result.channel.status,
            archived_agents: result.archivedAgents,
          },
        },
        callRepos,
        requestMeta,
      );
    },
  );

  server.registerTool(
    'leave_concord',
    {
      title: '退出 Concord',
      description:
        '优雅退出 Concord 协作：立即断开在线端点、将智能体状态置为 done，并停止本地后台唤醒监听。' +
        '若名下仍有未交接/未关闭的进行中任务，默认拒绝退出并提示先 finish_work 或 transfer_work（可传 force=true 强制退出）。',
      inputSchema: leaveConcordInputShape,
    },
    (args, extra) => {
      const workspace = selectToolWorkspace(selectWorkspace, args.workspace_id);
      const requestMeta = parseOpenCodeRequestIdentityMetadata(extra._meta);
      const actorArgs = withActor(repos, args, requestMeta);
      const stopLocal = (agentId: string) =>
        workspace?.repoRoot === undefined ? 0 : stopWatchersForAgent(workspace.repoRoot, agentId);
      const result = handleLeaveConcord(repos, actorArgs, stopLocal);
      onWrite?.(workspace);
      const label = formatAgentLabel(actorArgs.agent_id, result.agent?.alias);
      return withSessionAdvisories(
        {
          content: [
            {
              type: 'text',
              text: withWorkspaceText(
                `已退出 Concord：${label}（端点已断开=${String(result.disconnectedEndpoint)}，已停止后台监听=${String(result.stoppedWatchers)}）。`,
                workspace,
              ),
            },
          ],
          structuredContent: {
            ...workspaceStructured(workspace),
            agent_id: actorArgs.agent_id,
            alias: result.agent?.alias ?? null,
            disconnected_endpoint: result.disconnectedEndpoint,
            stopped_watchers: result.stoppedWatchers,
          },
        },
        repos,
        requestMeta,
      );
    },
  );
}
