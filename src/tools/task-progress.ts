import { z } from 'zod';

import type {
  AgentMessageRecord,
  HandoffRecord,
  Repositories,
  TaskCollaboratorRecord,
  TaskRecord,
  TaskStatus,
  TaskUpdateRecord,
} from '../db/index.js';
import { parseHandoffRow, parseTaskUpdateRow } from '../db/rows.js';
import {
  effectiveEndpointCapabilities,
  endpointPromptable,
  receiverActive,
} from '../domain/delivery.js';
import { buildRoster } from '../domain/presence.js';

export const TASK_PROGRESS_URI = 'concord://task-progress';

export interface TaskProgressQueryOptions {
  channelId?: string | undefined;
  statuses?: readonly TaskStatus[] | undefined;
  includeCompleted?: boolean | undefined;
  includeMessages?: boolean | undefined;
  includeTasks?: boolean | undefined;
  updatesPerTask?: number | undefined;
  messageLimit?: number | undefined;
  since?: string | undefined;
  limit?: number | undefined;
}

export interface AgentProgressEntry {
  agent_id: string;
  kind: string;
  alias: string | null;
  status: string;
  execution_status: string;
  liveness: string;
  channel_id: string;
  summary: string | null;
  last_seen: string;
  active_task_ids: string[];
  reachability: {
    promptable: boolean;
    receiver_active: boolean;
    transport: string | null;
    provider: string | null;
    capabilities: string[];
    awaiting_user_since: string | null;
    pending_sent_count: number;
    unread_delivered_count: number;
    recent_failed_count: number;
    requeued_events_count: number;
  };
}

export interface TaskProgressUpdateItem {
  id: number;
  kind: string;
  content: string;
  agent: string | null;
  created_at: string;
}

export interface TaskProgressHandoffSummary {
  id: number;
  what_changed: string;
  changed_files: string[];
  tests_run: string[];
  known_risks: string[];
  next_steps: string[];
  created_at: string;
}

export interface TaskProgressCollaborator {
  agent_id: string;
  alias: string | null;
  role: string;
  branch: string | null;
  worktree: string | null;
}

export interface TaskProgressEntry {
  task_id: string;
  title: string;
  status: TaskStatus;
  version: number;
  channel_id: string;
  agent_id: string | null;
  agent_alias: string | null;
  collaborators: TaskProgressCollaborator[];
  assigned_agent_id: string | null;
  parent_task_id: string | null;
  branch: string | null;
  worktree: string | null;
  expected_files: string[];
  modules: string[];
  domains: string[];
  risk_tags: string[];
  notes: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
  updates: TaskProgressUpdateItem[];
  latest_handoff: TaskProgressHandoffSummary | null;
  pending_messages_count: number;
}

export interface ProgressMessageSummary {
  message_id: string;
  task_id: string | null;
  channel_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  reply_to_message_id: string | null;
  status: string;
  expects_reply: boolean;
  delivered_via: string | null;
  error_code: string | null;
  error_detail: string | null;
  content_preview: string;
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
  replied_at: string | null;
}

export interface ProgressBottleneckAlert {
  severity: 'warning' | 'critical';
  kind:
    | 'stuck_sent_messages'
    | 'failed_messages'
    | 'unread_delivered_backlog'
    | 'requeue_storm'
    | 'unmonitored_active_owner'
    | 'expired_task_lease';
  target_id: string;
  count?: number;
  detail: string;
}

export interface DeliveryLatencySummary {
  sample_count: number;
  p50_ms: number | null;
  p90_ms: number | null;
  max_ms: number | null;
}

export interface TaskProgressSnapshot {
  generated_at: string;
  workspace_id?: string;
  repo_root?: string;
  summary: {
    total_tasks: number;
    active_tasks: number;
    assigned_tasks: number;
    blocked_tasks: number;
    review_ready_tasks: number;
    completed_tasks: number;
    online_agents: number;
    promptable_agents: number;
    total_messages: number;
    stuck_sent_messages: number;
    unread_delivered_messages: number;
    failed_messages: number;
    requeued_events_count: number;
    delivery_latency: DeliveryLatencySummary;
    bottleneck_count: number;
  };
  channels: { channel_id: string; status: string; task_count: number }[];
  agents: AgentProgressEntry[];
  tasks: TaskProgressEntry[];
  recent_messages?: ProgressMessageSummary[];
  bottlenecks: ProgressBottleneckAlert[];
}

export interface SingleTaskProgressRecord {
  generated_at: string;
  task: TaskProgressEntry;
  all_updates: TaskProgressUpdateItem[];
  handoffs: TaskProgressHandoffSummary[];
  messages: ProgressMessageSummary[];
}

const DEFAULT_ACTIVE_STATUSES: readonly TaskStatus[] = [
  'proposed',
  'assigned',
  'active',
  'blocked',
  'handoff_offered',
  'review_ready',
];

const ALL_STATUSES: readonly TaskStatus[] = [
  ...DEFAULT_ACTIVE_STATUSES,
  'handed_off',
  'complete',
  'closed',
];

const STUCK_SENT_THRESHOLD_MS = 60_000;
const UNREAD_BACKLOG_WARNING_THRESHOLD = 5;
const REQUEUE_STORM_THRESHOLD = 5;

const rawListSchema = z.array(z.unknown());
const countRowSchema = z.object({ c: z.number().int().nonnegative() });
const recipientCountRowSchema = z.object({
  recipient_agent_id: z.string(),
  c: z.number().int().nonnegative(),
});
const taskCountRowSchema = z.object({
  task_id: z.string(),
  c: z.number().int().nonnegative(),
});
const deliveryPairRowSchema = z.object({
  created_at: z.string(),
  delivered_at: z.string(),
});

function formatUpdate(update: TaskUpdateRecord): TaskProgressUpdateItem {
  return {
    id: update.id,
    kind: update.kind,
    content: update.content,
    agent: update.agent,
    created_at: update.createdAt,
  };
}

function formatHandoff(handoff: HandoffRecord): TaskProgressHandoffSummary {
  return {
    id: handoff.id,
    what_changed: handoff.whatChanged,
    changed_files: handoff.changedFiles,
    tests_run: handoff.testsRun,
    known_risks: handoff.knownRisks,
    next_steps: handoff.nextSteps,
    created_at: handoff.createdAt,
  };
}

function formatMessage(msg: AgentMessageRecord): ProgressMessageSummary {
  const clean = msg.content.replace(/\s+/gu, ' ').trim();
  return {
    message_id: msg.messageId,
    task_id: msg.taskId,
    channel_id: msg.channelId,
    sender_agent_id: msg.senderAgentId,
    recipient_agent_id: msg.recipientAgentId,
    reply_to_message_id: msg.replyToMessageId,
    status: msg.status,
    expects_reply: msg.expectsReply,
    delivered_via: msg.deliveredVia,
    error_code: msg.errorCode,
    error_detail: msg.errorDetail,
    content_preview: clean.length > 280 ? `${clean.slice(0, 277)}...` : clean,
    created_at: msg.createdAt,
    delivered_at: msg.deliveredAt,
    read_at: msg.readAt,
    replied_at: msg.repliedAt,
  };
}

function batchLoadTaskUpdates(
  repos: Repositories,
  taskIds: readonly string[],
): Map<string, TaskUpdateRecord[]> {
  const byTask = new Map<string, TaskUpdateRecord[]>();
  if (taskIds.length === 0) return byTask;
  const placeholders = taskIds.map(() => '?').join(', ');
  const raw: unknown = repos.db
    .prepare(
      `SELECT * FROM task_updates
       WHERE project = ? AND superseded_by IS NULL AND task_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC`,
    )
    .all(repos.project, ...taskIds);
  for (const row of rawListSchema.parse(raw).map(parseTaskUpdateRow)) {
    const list = byTask.get(row.taskId) ?? [];
    list.push(row);
    byTask.set(row.taskId, list);
  }
  return byTask;
}

function batchLoadLatestHandoffs(
  repos: Repositories,
  taskIds: readonly string[],
): Map<string, HandoffRecord> {
  const latestByTask = new Map<string, HandoffRecord>();
  if (taskIds.length === 0) return latestByTask;
  const placeholders = taskIds.map(() => '?').join(', ');
  const raw: unknown = repos.db
    .prepare(
      `SELECT * FROM handoffs
       WHERE project = ? AND task_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC`,
    )
    .all(repos.project, ...taskIds);
  for (const row of rawListSchema.parse(raw).map(parseHandoffRow)) {
    latestByTask.set(row.taskId, row);
  }
  return latestByTask;
}

function toTaskEntryFromBatch(
  task: TaskRecord,
  aliasByAgent: ReadonlyMap<string, string | null>,
  updatesPerTask: number,
  pendingByTask: ReadonlyMap<string, number>,
  updatesByTask: ReadonlyMap<string, TaskUpdateRecord[]>,
  latestHandoffByTask: ReadonlyMap<string, HandoffRecord>,
  collaboratorsByTask: ReadonlyMap<string, TaskCollaboratorRecord[]>,
): TaskProgressEntry {
  const updates = updatesByTask.get(task.taskId) ?? [];
  const recentUpdates =
    updatesPerTask > 0 ? updates.slice(-updatesPerTask).map(formatUpdate) : [];
  const latestHandoff = latestHandoffByTask.get(task.taskId);
  const collaborators: TaskProgressCollaborator[] = (
    collaboratorsByTask.get(task.taskId) ?? []
  ).map((collab) => ({
    agent_id: collab.agentId,
    alias: aliasByAgent.get(collab.agentId) ?? null,
    role: collab.role,
    branch: collab.branch,
    worktree: collab.worktree,
  }));
  return {
    task_id: task.taskId,
    title: task.title,
    status: task.status,
    version: task.version,
    channel_id: task.channelId,
    agent_id: task.agentId,
    agent_alias: task.agentId === null ? null : (aliasByAgent.get(task.agentId) ?? null),
    collaborators,
    assigned_agent_id: task.assignedAgentId,
    parent_task_id: task.parentTaskId,
    branch: task.branch,
    worktree: task.worktree,
    expected_files: task.expectedFiles,
    modules: task.modules,
    domains: task.domains,
    risk_tags: task.riskTags,
    notes: task.notes,
    lease_expires_at: task.leaseExpiresAt,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    updates: recentUpdates,
    latest_handoff: latestHandoff === undefined ? null : formatHandoff(latestHandoff),
    pending_messages_count: pendingByTask.get(task.taskId) ?? 0,
  };
}

interface MessageAggregateStats {
  totalMessages: number;
  pendingSentByAgent: Map<string, number>;
  stuckSentByAgent: Map<string, number>;
  unreadDeliveredByAgent: Map<string, number>;
  failedByAgent: Map<string, number>;
  requeuedByAgent: Map<string, number>;
  requeuedTotal: number;
  pendingByTask: Map<string, number>;
  deliveryLatency: DeliveryLatencySummary;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? null;
}

/**
 * Full-history read-only SQL aggregates so large workspaces (>300 messages) never
 * drop older stuck, unread, failed, or requeued bottlenecks.
 */
function aggregateMessageHealth(
  repos: Repositories,
  channelId: string | undefined,
  now: number,
): MessageAggregateStats {
  const stuckCutoff = new Date(now - STUCK_SENT_THRESHOLD_MS).toISOString();
  const channelClause = channelId === undefined ? '' : ' AND channel_id = ?';
  const channelArgs = channelId === undefined ? [] : [channelId];

  const totalRaw: unknown = repos.db
    .prepare(
      `SELECT COUNT(*) AS c FROM agent_messages WHERE 1 = 1${channelClause}`,
    )
    .get(...channelArgs);
  const totalMessages = countRowSchema.parse(totalRaw).c;

  const queryRecipientCounts = (sql: string, params: readonly unknown[]): Map<string, number> => {
    const raw: unknown = repos.db.prepare(sql).all(...params);
    const map = new Map<string, number>();
    for (const row of z.array(recipientCountRowSchema).parse(raw)) {
      map.set(row.recipient_agent_id, row.c);
    }
    return map;
  };

  const pendingSentByAgent = queryRecipientCounts(
    `SELECT recipient_agent_id, COUNT(*) AS c FROM agent_messages
     WHERE status = 'sent'${channelClause}
     GROUP BY recipient_agent_id`,
    channelArgs,
  );
  const stuckSentByAgent = queryRecipientCounts(
    `SELECT recipient_agent_id, COUNT(*) AS c FROM agent_messages
     WHERE status = 'sent' AND created_at <= ?${channelClause}
     GROUP BY recipient_agent_id`,
    [stuckCutoff, ...channelArgs],
  );
  const unreadDeliveredByAgent = queryRecipientCounts(
    `SELECT recipient_agent_id, COUNT(*) AS c FROM agent_messages
     WHERE status = 'delivered'${channelClause}
     GROUP BY recipient_agent_id`,
    channelArgs,
  );
  const failedByAgent = queryRecipientCounts(
    `SELECT recipient_agent_id, COUNT(*) AS c FROM agent_messages
     WHERE status = 'failed'${channelClause}
     GROUP BY recipient_agent_id`,
    channelArgs,
  );
  const requeuedByAgent = queryRecipientCounts(
    `SELECT m.recipient_agent_id, COUNT(*) AS c
     FROM agent_message_events e
     JOIN agent_messages m ON m.message_id = e.message_id
     WHERE e.event = 'requeued'${channelId === undefined ? '' : ' AND m.channel_id = ?'}
     GROUP BY m.recipient_agent_id`,
    channelArgs,
  );
  const requeuedTotal = [...requeuedByAgent.values()].reduce((sum, n) => sum + n, 0);

  const taskPendingRaw: unknown = repos.db
    .prepare(
      `SELECT task_id, COUNT(*) AS c FROM agent_messages
       WHERE project = ? AND status = 'sent' AND task_id IS NOT NULL${channelClause}
       GROUP BY task_id`,
    )
    .all(repos.project, ...channelArgs);
  const pendingByTask = new Map<string, number>();
  for (const row of z.array(taskCountRowSchema).parse(taskPendingRaw)) {
    pendingByTask.set(row.task_id, row.c);
  }

  const deliveredRaw: unknown = repos.db
    .prepare(
      `SELECT created_at, delivered_at FROM agent_messages
       WHERE delivered_at IS NOT NULL${channelClause}`,
    )
    .all(...channelArgs);
  const latencies = z
    .array(deliveryPairRowSchema)
    .parse(deliveredRaw)
    .map((row) => Math.max(0, Date.parse(row.delivered_at) - Date.parse(row.created_at)))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);

  return {
    totalMessages,
    pendingSentByAgent,
    stuckSentByAgent,
    unreadDeliveredByAgent,
    failedByAgent,
    requeuedByAgent,
    requeuedTotal,
    pendingByTask,
    deliveryLatency: {
      sample_count: latencies.length,
      p50_ms: percentile(latencies, 0.5),
      p90_ms: percentile(latencies, 0.9),
      max_ms: latencies.length > 0 ? (latencies.at(-1) ?? null) : null,
    },
  };
}

/**
 * Strictly read-only workspace task progress snapshot designed for cloud
 * orchestrators / analysts. Never mutates tasks, claims, or message state.
 */
export function buildTaskProgressSnapshot(
  repos: Repositories,
  options: TaskProgressQueryOptions = {},
  meta?: { workspaceId?: string; repoRoot?: string },
  now: number = Date.now(),
): TaskProgressSnapshot {
  const statuses =
    options.statuses !== undefined && options.statuses.length > 0
      ? options.statuses
      : options.includeCompleted === true
        ? ALL_STATUSES
        : DEFAULT_ACTIVE_STATUSES;
  const updatesPerTask = Math.min(50, Math.max(0, options.updatesPerTask ?? 8));
  const messageLimit = Math.min(100, Math.max(1, options.messageLimit ?? 30));
  const includeTasks = options.includeTasks !== false;
  const taskLimit = Math.min(200, Math.max(1, options.limit ?? 50));
  const sinceMs = options.since !== undefined ? Date.parse(options.since) : Number.NaN;

  const allTasks = repos.tasks.listByStatuses(ALL_STATUSES);
  const channelFilteredAll =
    options.channelId === undefined
      ? allTasks
      : allTasks.filter((t) => t.channelId === options.channelId);

  const allAgents = repos.agents.list().filter((a) => a.archivedAt === null);
  const aliasByAgent = new Map(allAgents.map((a) => [a.agentId, a.alias]));
  const roster = buildRoster(allAgents, now);
  const livenessByAgent = new Map(roster.map((p) => [p.agentId, p.liveness]));
  const endpointsByAgent = new Map(repos.agentEndpoints.list().map((ep) => [ep.agentId, ep]));

  const msgStats = aggregateMessageHealth(repos, options.channelId, now);

  const activeTasksByAgent = new Map<string, string[]>();
  for (const task of channelFilteredAll) {
    if (
      task.agentId !== null &&
      ['active', 'assigned', 'blocked', 'handoff_offered', 'review_ready'].includes(task.status)
    ) {
      const list = activeTasksByAgent.get(task.agentId) ?? [];
      list.push(task.taskId);
      activeTasksByAgent.set(task.agentId, list);
    }
  }

  const agentEntries: AgentProgressEntry[] = allAgents
    .filter((a) => options.channelId === undefined || a.channelId === options.channelId)
    .map((agent) => {
      const endpoint = endpointsByAgent.get(agent.agentId);
      const capabilities = effectiveEndpointCapabilities(endpoint, now);
      return {
        agent_id: agent.agentId,
        kind: agent.kind,
        alias: agent.alias,
        status: agent.status,
        execution_status: agent.executionStatus,
        liveness: livenessByAgent.get(agent.agentId) ?? 'offline',
        channel_id: agent.channelId,
        summary: agent.summary,
        last_seen: agent.lastSeen,
        active_task_ids: activeTasksByAgent.get(agent.agentId) ?? [],
        reachability: {
          promptable: endpointPromptable(endpoint, now),
          receiver_active: receiverActive(endpoint, now),
          transport: endpoint?.transport ?? null,
          provider: endpoint?.provider ?? null,
          capabilities,
          awaiting_user_since: endpoint?.awaitingUserSince ?? null,
          pending_sent_count: msgStats.pendingSentByAgent.get(agent.agentId) ?? 0,
          unread_delivered_count: msgStats.unreadDeliveredByAgent.get(agent.agentId) ?? 0,
          recent_failed_count: msgStats.failedByAgent.get(agent.agentId) ?? 0,
          requeued_events_count: msgStats.requeuedByAgent.get(agent.agentId) ?? 0,
        },
      };
    });

  const agentEntryMap = new Map(agentEntries.map((entry) => [entry.agent_id, entry]));

  let selectedTasks: TaskProgressEntry[] = [];
  if (includeTasks) {
    const filteredTasks = channelFilteredAll
      .filter((task) => statuses.includes(task.status))
      .filter((task) => Number.isNaN(sinceMs) || Date.parse(task.updatedAt) >= sinceMs)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, taskLimit);
    const selectedIds = filteredTasks.map((t) => t.taskId);
    const updatesByTask = batchLoadTaskUpdates(repos, selectedIds);
    const latestHandoffByTask = batchLoadLatestHandoffs(repos, selectedIds);
    const collaboratorsByTask = new Map<string, TaskCollaboratorRecord[]>();
    for (const collab of repos.collaborations.listCollaboratorsForTasks(selectedIds)) {
      const list = collaboratorsByTask.get(collab.taskId);
      if (list === undefined) {
        collaboratorsByTask.set(collab.taskId, [collab]);
      } else {
        list.push(collab);
      }
    }
    selectedTasks = filteredTasks.map((task) =>
      toTaskEntryFromBatch(
        task,
        aliasByAgent,
        updatesPerTask,
        msgStats.pendingByTask,
        updatesByTask,
        latestHandoffByTask,
        collaboratorsByTask,
      ),
    );
  }

  // Automated full-history bottleneck analysis for cloud orchestrators.
  const bottlenecks: ProgressBottleneckAlert[] = [];
  for (const [agentId, count] of msgStats.stuckSentByAgent) {
    const agent = agentEntryMap.get(agentId);
    const hasReceiver = agent?.reachability.receiver_active === true;
    bottlenecks.push({
      severity: hasReceiver ? 'warning' : 'critical',
      kind: 'stuck_sent_messages',
      target_id: agentId,
      count,
      detail: hasReceiver
        ? `${agentId} has ${String(count)} message(s) waiting in sent >60s despite an active receiver.`
        : `${agentId} has ${String(count)} undelivered message(s) waiting >60s with NO active listener/receiver.`,
    });
  }
  for (const [agentId, count] of msgStats.failedByAgent) {
    bottlenecks.push({
      severity: count >= 5 ? 'critical' : 'warning',
      kind: 'failed_messages',
      target_id: agentId,
      count,
      detail: `${agentId} has ${String(count)} failed/expired message(s) in workspace history.`,
    });
  }
  for (const [agentId, count] of msgStats.unreadDeliveredByAgent) {
    if (count >= UNREAD_BACKLOG_WARNING_THRESHOLD) {
      bottlenecks.push({
        severity: 'warning',
        kind: 'unread_delivered_backlog',
        target_id: agentId,
        count,
        detail: `${agentId} has ${String(count)} delivered messages without read receipts (risk of requeue storm on disconnect).`,
      });
    }
  }
  for (const [agentId, count] of msgStats.requeuedByAgent) {
    if (count >= REQUEUE_STORM_THRESHOLD) {
      bottlenecks.push({
        severity: count >= 20 ? 'critical' : 'warning',
        kind: 'requeue_storm',
        target_id: agentId,
        count,
        detail: `${agentId} experienced ${String(count)} message requeue event(s) (unreachable listener or active-writer conflict churn).`,
      });
    }
  }
  for (const task of channelFilteredAll) {
    if (task.status === 'active' && task.agentId !== null) {
      const owner = agentEntryMap.get(task.agentId);
      if (owner !== undefined && !owner.reachability.promptable && !owner.reachability.receiver_active) {
        bottlenecks.push({
          severity: 'warning',
          kind: 'unmonitored_active_owner',
          target_id: task.taskId,
          detail: `Active task ${task.taskId} owner ${task.agentId} has no live promptable endpoint or wake watcher.`,
        });
      }
    }
    if (
      (task.status === 'assigned' || task.status === 'handoff_offered') &&
      task.leaseExpiresAt !== null &&
      Date.parse(task.leaseExpiresAt) < now
    ) {
      bottlenecks.push({
        severity: 'warning',
        kind: 'expired_task_lease',
        target_id: task.taskId,
        detail: `Task ${task.taskId} (${task.status}) lease expired at ${task.leaseExpiresAt}.`,
      });
    }
  }

  const taskCountsByChannel = new Map<string, number>();
  for (const task of allTasks) {
    taskCountsByChannel.set(task.channelId, (taskCountsByChannel.get(task.channelId) ?? 0) + 1);
  }
  const channels = repos.channels.list().map((ch) => ({
    channel_id: ch.channelId,
    status: ch.status,
    task_count: taskCountsByChannel.get(ch.channelId) ?? 0,
  }));

  let recentMessagesFiltered: ProgressMessageSummary[] | undefined;
  if (options.includeMessages !== false) {
    const recentRaw = repos.agentMessages.listRecent(Math.max(messageLimit * 3, 100));
    const recentChannel =
      options.channelId === undefined
        ? recentRaw
        : recentRaw.filter((m) => m.channelId === options.channelId);
    recentMessagesFiltered = recentChannel
      .filter((m) => Number.isNaN(sinceMs) || Date.parse(m.createdAt) >= sinceMs)
      .slice(-messageLimit)
      .map(formatMessage);
  }

  return {
    generated_at: new Date(now).toISOString(),
    ...(meta?.workspaceId !== undefined ? { workspace_id: meta.workspaceId } : {}),
    ...(meta?.repoRoot !== undefined ? { repo_root: meta.repoRoot } : {}),
    summary: {
      total_tasks: channelFilteredAll.length,
      active_tasks: channelFilteredAll.filter((t) => t.status === 'active').length,
      assigned_tasks: channelFilteredAll.filter((t) => t.status === 'assigned').length,
      blocked_tasks: channelFilteredAll.filter((t) => t.status === 'blocked').length,
      review_ready_tasks: channelFilteredAll.filter((t) => t.status === 'review_ready').length,
      completed_tasks: channelFilteredAll.filter(
        (t) => t.status === 'complete' || t.status === 'closed',
      ).length,
      online_agents: agentEntries.filter((a) => a.liveness === 'live').length,
      promptable_agents: agentEntries.filter((a) => a.reachability.promptable).length,
      total_messages: msgStats.totalMessages,
      stuck_sent_messages: [...msgStats.stuckSentByAgent.values()].reduce((sum, n) => sum + n, 0),
      unread_delivered_messages: [...msgStats.unreadDeliveredByAgent.values()].reduce(
        (sum, n) => sum + n,
        0,
      ),
      failed_messages: [...msgStats.failedByAgent.values()].reduce((sum, n) => sum + n, 0),
      requeued_events_count: msgStats.requeuedTotal,
      delivery_latency: msgStats.deliveryLatency,
      bottleneck_count: bottlenecks.length,
    },
    channels,
    agents: agentEntries,
    tasks: selectedTasks,
    ...(recentMessagesFiltered === undefined ? {} : { recent_messages: recentMessagesFiltered }),
    bottlenecks,
  };
}

/** Strictly read-only detailed progress timeline for one task. */
export function buildSingleTaskProgress(
  repos: Repositories,
  taskId: string,
  now: number = Date.now(),
): SingleTaskProgressRecord {
  const task = repos.tasks.get(taskId);
  if (task === undefined) {
    throw new Error(`Task ${taskId} does not exist.`);
  }
  const allAgents = repos.agents.list();
  const aliasByAgent = new Map(allAgents.map((a) => [a.agentId, a.alias]));
  const taskMessages = repos.agentMessages.listByTask(taskId);
  const pendingCount = taskMessages.filter((m) => m.status === 'sent').length;
  const activeUpdates = repos.taskUpdates
    .listByTask(taskId)
    .filter((u) => u.supersededBy === null);
  const allUpdates = activeUpdates.map(formatUpdate);
  const handoffRecords = repos.handoffs.listByTask(taskId);
  const handoffs = handoffRecords.map(formatHandoff);
  const latest = handoffRecords.at(-1);
  const collaborators = repos.collaborations.listCollaborators(taskId);
  return {
    generated_at: new Date(now).toISOString(),
    task: toTaskEntryFromBatch(
      task,
      aliasByAgent,
      Math.max(10, allUpdates.length),
      new Map([[taskId, pendingCount]]),
      new Map([[taskId, activeUpdates]]),
      latest === undefined ? new Map() : new Map([[taskId, latest]]),
      new Map([[taskId, collaborators]]),
    ),
    all_updates: allUpdates,
    handoffs,
    messages: taskMessages.map(formatMessage),
  };
}
