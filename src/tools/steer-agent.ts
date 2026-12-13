import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

import { ensureSessionWatcher } from '../cli/commands/wake.js';
import { isWakeProvider, type WakeProvider } from '../cli/commands/wake-helpers.js';
import type { Repositories } from '../db/index.js';
import { sessionBindingForAgent } from '../db/session-identity.js';
import { resolveTargetAgentId } from '../domain/alias.js';
import { endpointPromptable, receiverActive } from '../domain/delivery.js';
import { SocketAgentMessageDispatcher } from '../relay/socket-dispatcher.js';
import {
  handleSendAgentMessage,
  handleSendAgentMessageWithDelivery,
  type AgentMessageDispatcher,
  type SendAgentMessageInput,
} from './agent-messages.js';

export class SteerAuthorizationError extends Error {
  constructor(
    readonly code: 'insufficient_scope' | 'agent_not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'SteerAuthorizationError';
  }
}

export interface SteerAgentInput {
  toAgentId: string;
  content: string;
  senderAgentId: string;
  senderAlias?: string | undefined;
  taskId?: string | undefined;
  channelId?: string | undefined;
  expectsReply?: boolean | undefined;
  mode?: 'steer' | 'queue' | undefined;
  idempotencyKey?: string | undefined;
  /** Optional allowlist of canonical agent_ids or aliases authorized by the OAuth grant. */
  allowedAgents?: readonly string[] | null | undefined;
}

export interface SteerAgentResult {
  ok: true;
  message_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  recipient_alias: string | null;
  channel_id: string;
  task_id: string | null;
  mode: 'steer' | 'queue';
  status: string;
  delivery: 'delivered' | 'queued_pull';
  immediate_mode: 'inject' | 'steer' | null;
  recipient_promptable: boolean;
  receiver_active: boolean;
  bound_session: boolean;
  watcher_healed: boolean;
  outlook: string;
  idempotent_replay: boolean;
  created_at: string;
}

export type SteerWatcherEnsurer = (params: {
  readonly repoRoot: string;
  readonly provider: WakeProvider;
  readonly sessionId: string;
  readonly agentId: string;
  readonly cwd?: string | undefined;
}) => { readonly ensured: boolean; readonly pid?: number | undefined };

export interface SteerAgentOptions {
  readonly repoRoot?: string | undefined;
  readonly ensureWatcher?: SteerWatcherEnsurer | undefined;
}

function ensureCloudSender(
  repos: Repositories,
  senderAgentId: string,
  senderAlias: string | undefined,
  channelId: string,
): void {
  const existing = repos.agents.get(senderAgentId);
  repos.channels.upsert({ channelId });
  repos.agents.upsert({
    agentId: senderAgentId,
    kind: existing?.kind ?? 'cloud',
    alias: existing?.alias ?? senderAlias ?? null,
    owner: 'cloud-oauth',
    status: 'done',
    channelId: existing?.channelId ?? channelId,
    isEphemeral: false,
  });
}

function assertAgentAllowed(
  canonicalId: string,
  alias: string | null,
  allowedAgents: readonly string[] | null | undefined,
): void {
  if (allowedAgents === undefined || allowedAgents === null) {
    return;
  }
  const normalized = new Set(allowedAgents.map((entry) => entry.trim()).filter(Boolean));
  if (normalized.has('*')) return;
  if (normalized.has(canonicalId)) return;
  if (alias !== null && normalized.has(alias)) return;
  const allowedList = normalized.size === 0 ? '(none)' : [...normalized].join(', ');
  throw new SteerAuthorizationError(
    'agent_not_allowed',
    `OAuth grant does not permit steering agent "${canonicalId}". Allowed targets: ${allowedList}.`,
  );
}

/**
 * Send a targeted steer directive from an OAuth-authorized cloud agent to a
 * specific local agent, enforcing per-grant target allowlists, recording an
 * audit trail, and dispatching immediately over live local-ipc when available.
 */
export async function handleSteerAgent(
  repos: Repositories,
  input: SteerAgentInput,
  dispatcher: AgentMessageDispatcher = new SocketAgentMessageDispatcher(),
  steerOptions?: SteerAgentOptions,
): Promise<SteerAgentResult> {
  const trimmedContent = input.content.trim();
  if (trimmedContent === '') {
    throw new Error('Steer content must not be blank.');
  }
  const trimmedTarget = input.toAgentId.trim();
  if (trimmedTarget === '') {
    throw new Error('Target agent_id must not be blank.');
  }
  const resolvedRecipient = resolveTargetAgentId(repos, trimmedTarget);
  const target = repos.agents.get(resolvedRecipient);
  if (target === undefined) {
    throw new Error(`Target agent ${resolvedRecipient} is not registered in this workspace.`);
  }
  if (target.archivedAt !== null) {
    throw new Error(`Target agent ${target.agentId} is archived and cannot be steered.`);
  }
  assertAgentAllowed(target.agentId, target.alias, input.allowedAgents);

  const channelTrimmed = input.channelId?.trim();
  const resolvedChannel =
    channelTrimmed !== undefined && channelTrimmed !== ''
      ? channelTrimmed
      : target.channelId !== ''
        ? target.channelId
        : 'general';
  ensureCloudSender(repos, input.senderAgentId, input.senderAlias, resolvedChannel);

  const mode = input.mode ?? 'steer';
  const keyTrimmed = input.idempotencyKey?.trim();
  const idempotencyKey =
    keyTrimmed !== undefined && keyTrimmed !== '' ? keyTrimmed : `cloud-steer:${randomUUID()}`;
  const taskIdTrimmed = input.taskId?.trim();
  const sendInput: SendAgentMessageInput = {
    operation: 'prompt',
    agentId: input.senderAgentId,
    toAgentId: target.agentId,
    taskId: taskIdTrimmed !== undefined && taskIdTrimmed !== '' ? taskIdTrimmed : undefined,
    channelId: resolvedChannel,
    content: trimmedContent,
    expectsReply: input.expectsReply ?? true,
    idempotencyKey,
  };
  const sendResult =
    mode === 'queue'
      ? handleSendAgentMessage(repos, sendInput)
      : await handleSendAgentMessageWithDelivery(repos, sendInput, dispatcher);

  repos.events.record({
    taskId: sendResult.message.taskId,
    channelId: resolvedChannel,
    tool: 'cloud_steer',
    status: 'success',
    detail: JSON.stringify({
      sender_agent_id: input.senderAgentId,
      recipient_agent_id: target.agentId,
      message_id: sendResult.message.messageId,
      mode,
      delivery: sendResult.delivery,
      immediate_mode: sendResult.immediateMode,
    }),
  });

  const endpoint = repos.agentEndpoints.getByAgent(target.agentId);
  const isReceiverActive = receiverActive(endpoint);
  const isPromptable = endpointPromptable(endpoint);
  const binding = sessionBindingForAgent(repos.db, repos.project, target.agentId, target.kind);
  const boundSessionId = binding?.sessionId;
  const boundProvider = binding?.provider;
  const boundSession = boundSessionId !== undefined;

  let watcherHealed = false;
  if (
    sendResult.delivery === 'queued_pull' &&
    !isReceiverActive &&
    boundSessionId !== undefined &&
    boundProvider !== undefined &&
    isWakeProvider(boundProvider) &&
    steerOptions?.repoRoot !== undefined
  ) {
    const ensureFn: SteerWatcherEnsurer | undefined =
      steerOptions.ensureWatcher ??
      (process.env['CONCORD_NO_AUTO_WATCH'] === '1'
        ? undefined
        : (params) => ensureSessionWatcher({ ...params, onlyIfBound: false }));
    if (ensureFn !== undefined) {
      const candidateCwd =
        target.worktree !== null && target.worktree.trim() !== '' && existsSync(target.worktree)
          ? target.worktree
          : target.cwd !== null && target.cwd.trim() !== '' && existsSync(target.cwd)
            ? target.cwd
            : steerOptions.repoRoot;
      try {
        const ensured = ensureFn({
          repoRoot: steerOptions.repoRoot,
          provider: boundProvider,
          sessionId: boundSessionId,
          agentId: target.agentId,
          cwd: candidateCwd,
        });
        watcherHealed = ensured.ensured;
      } catch {
        // Non-fatal: the directive is already durably queued in SQLite.
      }
    }
  }

  const effectiveProvider = boundProvider ?? target.kind;
  const activeMechanism =
    effectiveProvider === 'codex'
      ? mode === 'steer'
        ? 'Codex app-server `turn/steer` (or `turn/start` if idle)'
        : '`codex queue --thread --resume`'
      : effectiveProvider === 'deepseek'
        ? mode === 'steer'
          ? '`dsh-assign --mode steer`'
          : '`dsh-assign --mode queue`'
        : undefined;
  const outlook =
    watcherHealed && boundSessionId !== undefined
      ? `Target wake watcher was inactive; auto-healed bound ${effectiveProvider} wake watcher (session=${boundSessionId}) so the queued ${mode} directive will be delivered shortly${activeMechanism === undefined ? '' : ` via ${activeMechanism}`}.`
    : sendResult.delivery === 'queued_pull' && isReceiverActive && effectiveProvider === 'codex'
      ? mode === 'steer'
        ? 'Steer directive queued for active Codex wake watcher; it will be injected into the active session via Codex app-server `turn/steer` (or `turn/start` if idle) on the next poll.'
        : 'Queue directive queued for active Codex wake watcher; it will be enqueued without interrupting the current turn via `codex queue --thread --resume` on the next poll.'
    : sendResult.delivery === 'queued_pull' && isReceiverActive && effectiveProvider === 'deepseek'
      ? mode === 'steer'
        ? 'Steer directive queued for active DSH wake watcher; it will be injected into the active session via `dsh-assign --mode steer` on the next poll.'
        : 'Queue directive queued for active DSH wake watcher; it will be enqueued without interrupting the current turn via `dsh-assign --mode queue` on the next poll.'
      : sendResult.outlook;

  return {
    ok: true,
    message_id: sendResult.message.messageId,
    sender_agent_id: input.senderAgentId,
    recipient_agent_id: target.agentId,
    recipient_alias: target.alias,
    channel_id: sendResult.message.channelId,
    task_id: sendResult.message.taskId,
    mode,
    status: sendResult.message.status,
    delivery: sendResult.delivery,
    immediate_mode: sendResult.immediateMode,
    recipient_promptable: isPromptable,
    receiver_active: isReceiverActive,
    bound_session: boundSession,
    watcher_healed: watcherHealed,
    outlook,
    idempotent_replay: sendResult.idempotentReplay,
    created_at: sendResult.message.createdAt,
  };
}
