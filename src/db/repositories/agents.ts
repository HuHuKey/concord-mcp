import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { type AgentRecord, type AgentStatus, parseAgentRow } from '../rows.js';

/** A registration patch: `undefined` keeps the stored value, `null` clears it. */
export interface NewAgent {
  agentId: string;
  kind: string;
  alias?: string | null | undefined;
  owner?: string | null | undefined;
  model?: string | null | undefined;
  pid?: number | null | undefined;
  cwd?: string | null | undefined;
  worktree?: string | null | undefined;
  branch?: string | null | undefined;
  summary?: string | null | undefined;
  status?: AgentStatus | undefined;
  parentAgentId?: string | null | undefined;
  channelId?: string | undefined;
  isEphemeral?: boolean | undefined;
  archivedAt?: string | null | undefined;
  leftAt?: string | null | undefined;
}

export interface AgentRepository {
  upsert(agent: NewAgent, at?: string): AgentRecord;
  get(agentId: string): AgentRecord | undefined;
  list(): AgentRecord[];
  findByAlias(alias: string): AgentRecord[];
  setAlias(agentId: string, alias: string | null, at?: string): AgentRecord | undefined;
  clearAlias(agentId: string): AgentRecord | undefined;
  setChannel(agentId: string, channelId: string, at?: string): AgentRecord | undefined;
  addChannel(agentId: string, channelId: string, at?: string): string[];
  removeChannel(agentId: string, channelId: string): string[];
  listChannels(agentId: string): string[];
  listChannelMemberships(): ReadonlyMap<string, string[]>;
  markLeft(agentId: string, at?: string): AgentRecord | undefined;
  /** Mark non-ephemeral offline agents older than `cutoffIso` as archived. Returns updated count. */
  archiveStale(cutoffIso: string, at?: string): number;
  /** Delete unnamed ephemeral agents with zero messages and zero tasks older than `cutoffIso`. Returns deleted count. */
  pruneEphemeral(cutoffIso: string): number;
  heartbeat(agentId: string, at?: string): AgentRecord | undefined;
  /** Never changes the reported status, so a `done` agent that keeps writing stays `done`. */
  recordActivity(agentId: string, at?: string): AgentRecord | undefined;
}

const rawListSchema = z.array(z.unknown());

const PATCH_FIELDS = [
  'alias',
  'owner',
  'model',
  'pid',
  'cwd',
  'worktree',
  'branch',
  'parent_agent_id',
  'channel_id',
  'is_ephemeral',
  'archived_at',
  'left_at',
] as const;

function isSet(value: string | number | boolean | null | undefined): number {
  return value === undefined ? 0 : 1;
}

function executionFor(status: AgentStatus): 'executing' | 'not_executing' {
  return status === 'active' ? 'executing' : 'not_executing';
}

function buildUpsertSql(): string {
  const columns = PATCH_FIELDS.join(', ');
  const values = PATCH_FIELDS.map((field) => `@${field}`).join(', ');
  const patches = PATCH_FIELDS.map(
    (field) => `${field} = CASE WHEN @${field}_set = 1 THEN @${field} ELSE agents.${field} END`,
  ).join(',\n      ');
  return `
    INSERT INTO agents (
      agent_id, kind, ${columns}, summary, summary_updated_at, status, execution_status,
      first_seen, last_seen, heartbeat_at
    ) VALUES (
      @agent_id, @kind, ${values}, @summary,
      CASE WHEN @summary IS NULL THEN NULL ELSE @now END, @status, @execution_status,
      @now, @now, @now
    )
    ON CONFLICT(agent_id) DO UPDATE SET
      kind = excluded.kind,
      ${patches},
      summary_updated_at = CASE
        WHEN @summary_set = 1 AND @summary IS NULL THEN NULL
        WHEN @summary_set = 1 AND agents.summary IS NOT @summary THEN @now
        ELSE agents.summary_updated_at
      END,
      summary = CASE WHEN @summary_set = 1 THEN @summary ELSE agents.summary END,
      status = CASE WHEN @status_set = 1 THEN @status ELSE agents.status END,
      execution_status = CASE
        WHEN @status_set = 1 THEN @execution_status ELSE agents.execution_status
      END,
      last_seen = @now,
      heartbeat_at = @now
  `;
}

export function createAgentRepository(db: ConcordDatabase): AgentRepository {
  const upsertStmt = db.prepare(buildUpsertSql());
  const getStmt = db.prepare('SELECT * FROM agents WHERE agent_id = ?');
  const listStmt = db.prepare('SELECT * FROM agents ORDER BY first_seen ASC, agent_id ASC');
  const findByAliasStmt = db.prepare(
    'SELECT * FROM agents WHERE alias IS NOT NULL AND LOWER(TRIM(alias)) = LOWER(TRIM(?)) ORDER BY last_seen DESC, agent_id ASC',
  );
  const setAliasStmt = db.prepare(
    'UPDATE agents SET alias = @alias, is_ephemeral = CASE WHEN @alias IS NOT NULL THEN 0 ELSE is_ephemeral END, archived_at = NULL, left_at = NULL, last_seen = @now, heartbeat_at = @now WHERE agent_id = @agent_id',
  );
  const clearAliasStmt = db.prepare('UPDATE agents SET alias = NULL WHERE agent_id = ?');
  const setChannelStmt = db.prepare(
    'UPDATE agents SET channel_id = @channel_id, is_ephemeral = 0, archived_at = NULL, left_at = NULL, last_seen = @now, heartbeat_at = @now WHERE agent_id = @agent_id',
  );
  const addChannelStmt = db.prepare(
    'INSERT OR IGNORE INTO agent_channels (agent_id, channel_id, joined_at) VALUES (@agent_id, @channel_id, @now)',
  );
  const removeChannelStmt = db.prepare(
    'DELETE FROM agent_channels WHERE agent_id = ? AND channel_id = ?',
  );
  const listChannelsStmt = db.prepare(
    'SELECT channel_id FROM agent_channels WHERE agent_id = ? ORDER BY joined_at ASC, channel_id ASC',
  );
  const listAllChannelMembershipsStmt = db.prepare(
    'SELECT agent_id, channel_id FROM agent_channels ORDER BY joined_at ASC, channel_id ASC',
  );
  const updatePrimaryChannelStmt = db.prepare(
    'UPDATE agents SET channel_id = @channel_id WHERE agent_id = @agent_id',
  );
  const markLeftStmt = db.prepare(
    'UPDATE agents SET left_at = @now, archived_at = COALESCE(archived_at, @now), last_seen = @now WHERE agent_id = @agent_id',
  );
  const archiveStaleStmt = db.prepare(`
    UPDATE agents
    SET archived_at = @now
    WHERE archived_at IS NULL
      AND (
        left_at IS NOT NULL
        OR (
          last_seen < @cutoff
          AND NOT EXISTS (
            SELECT 1 FROM agent_endpoints ep
            WHERE ep.agent_id = agents.agent_id AND ep.status = 'connected'
              AND (ep.expires_at IS NULL OR ep.expires_at >= @now)
          )
        )
      )
  `);
  const pruneEphemeralStmt = db.prepare(`
    DELETE FROM agents
    WHERE is_ephemeral = 1
      AND (alias IS NULL OR TRIM(alias) = '')
      AND last_seen < @cutoff
      AND NOT EXISTS (
        SELECT 1 FROM agent_messages m
        WHERE m.sender_agent_id = agents.agent_id OR m.recipient_agent_id = agents.agent_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.agent_id = agents.agent_id OR t.assigned_agent_id = agents.agent_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_endpoints ep
        WHERE ep.agent_id = agents.agent_id AND ep.status = 'connected'
          AND (ep.expires_at IS NULL OR ep.expires_at >= @now)
      )
  `);
  const cleanPrunedEndpointsStmt = db.prepare(
    'DELETE FROM agent_endpoints WHERE agent_id NOT IN (SELECT agent_id FROM agents)',
  );
  const cleanPrunedBindingsStmt = db.prepare(
    'DELETE FROM session_bindings WHERE agent_id NOT IN (SELECT agent_id FROM agents)',
  );
  const cleanPrunedWaitStmt = db.prepare(
    'DELETE FROM user_wait_allowances WHERE agent_id NOT IN (SELECT agent_id FROM agents)',
  );
  const heartbeatStmt = db.prepare(
    'UPDATE agents SET heartbeat_at = @now, last_seen = @now WHERE agent_id = @agent_id',
  );
  const activityStmt = db.prepare(
    'UPDATE agents SET activity_at = @now, last_seen = @now WHERE agent_id = @agent_id',
  );

  function get(agentId: string): AgentRecord | undefined {
    const raw: unknown = getStmt.get(agentId);
    if (raw === undefined) {
      return undefined;
    }
    return parseAgentRow(raw);
  }

  return {
    upsert(agent, at = new Date().toISOString()) {
      const status = agent.status ?? 'active';
      upsertStmt.run({
        agent_id: agent.agentId,
        kind: agent.kind,
        alias: agent.alias ?? null,
        alias_set: isSet(agent.alias),
        owner: agent.owner ?? null,
        owner_set: isSet(agent.owner),
        model: agent.model ?? null,
        model_set: isSet(agent.model),
        pid: agent.pid ?? null,
        pid_set: isSet(agent.pid),
        cwd: agent.cwd ?? null,
        cwd_set: isSet(agent.cwd),
        worktree: agent.worktree ?? null,
        worktree_set: isSet(agent.worktree),
        branch: agent.branch ?? null,
        branch_set: isSet(agent.branch),
        parent_agent_id: agent.parentAgentId ?? null,
        parent_agent_id_set: isSet(agent.parentAgentId),
        channel_id: agent.channelId ?? 'general',
        channel_id_set: isSet(agent.channelId),
        is_ephemeral: agent.isEphemeral === true ? 1 : 0,
        is_ephemeral_set: isSet(agent.isEphemeral),
        archived_at: agent.archivedAt ?? null,
        archived_at_set: isSet(agent.archivedAt),
        left_at: agent.leftAt ?? null,
        left_at_set: isSet(agent.leftAt),
        summary: agent.summary ?? null,
        summary_set: isSet(agent.summary),
        status,
        status_set: isSet(agent.status),
        execution_status: executionFor(status),
        now: at,
      });
      const stored = get(agent.agentId);
      if (stored === undefined) {
        throw new Error(`Agent ${agent.agentId} could not be read back after upsert`);
      }
      addChannelStmt.run({
        agent_id: stored.agentId,
        channel_id: stored.channelId || 'general',
        now: at,
      });
      return stored;
    },
    get,
    list() {
      const raw: unknown = listStmt.all();
      return rawListSchema.parse(raw).map(parseAgentRow);
    },
    findByAlias(alias) {
      const raw: unknown = findByAliasStmt.all(alias);
      return rawListSchema.parse(raw).map(parseAgentRow);
    },
    setAlias(agentId, alias, at = new Date().toISOString()) {
      setAliasStmt.run({ agent_id: agentId, alias, now: at });
      return get(agentId);
    },
    clearAlias(agentId) {
      clearAliasStmt.run(agentId);
      return get(agentId);
    },
    setChannel(agentId, channelId, at = new Date().toISOString()) {
      setChannelStmt.run({ agent_id: agentId, channel_id: channelId, now: at });
      addChannelStmt.run({ agent_id: agentId, channel_id: channelId, now: at });
      return get(agentId);
    },
    addChannel(agentId, channelId, at = new Date().toISOString()) {
      addChannelStmt.run({ agent_id: agentId, channel_id: channelId, now: at });
      return (listChannelsStmt.all(agentId) as { channel_id: string }[]).map((r) => r.channel_id);
    },
    removeChannel(agentId, channelId) {
      const transact = db.transaction(() => {
        removeChannelStmt.run(agentId, channelId);
        let remaining = (listChannelsStmt.all(agentId) as { channel_id: string }[]).map(
          (r) => r.channel_id,
        );
        const current = get(agentId);
        if (current !== undefined) {
          if (remaining.length === 0) {
            addChannelStmt.run({
              agent_id: agentId,
              channel_id: 'general',
              now: new Date().toISOString(),
            });
            remaining = ['general'];
          }
          if (current.channelId === channelId) {
            updatePrimaryChannelStmt.run({
              agent_id: agentId,
              channel_id: remaining[0] ?? 'general',
            });
          }
        }
        return remaining;
      });
      return transact.immediate();
    },
    listChannels(agentId) {
      return (listChannelsStmt.all(agentId) as { channel_id: string }[]).map((r) => r.channel_id);
    },
    listChannelMemberships() {
      const map = new Map<string, string[]>();
      for (const row of listAllChannelMembershipsStmt.all() as {
        agent_id: string;
        channel_id: string;
      }[]) {
        const list = map.get(row.agent_id);
        if (list === undefined) {
          map.set(row.agent_id, [row.channel_id]);
        } else {
          list.push(row.channel_id);
        }
      }
      return map;
    },
    markLeft(agentId, at = new Date().toISOString()) {
      markLeftStmt.run({ agent_id: agentId, now: at });
      return get(agentId);
    },
    archiveStale(cutoffIso, at = new Date().toISOString()) {
      return archiveStaleStmt.run({ cutoff: cutoffIso, now: at }).changes;
    },
    pruneEphemeral(cutoffIso) {
      const transact = db.transaction(() => {
        const now = new Date().toISOString();
        const info = pruneEphemeralStmt.run({ cutoff: cutoffIso, now });
        if (info.changes > 0) {
          cleanPrunedEndpointsStmt.run();
          cleanPrunedBindingsStmt.run();
          cleanPrunedWaitStmt.run();
        }
        return info.changes;
      });
      return transact.immediate();
    },
    heartbeat(agentId, at = new Date().toISOString()) {
      heartbeatStmt.run({ agent_id: agentId, now: at });
      return get(agentId);
    },
    recordActivity(agentId, at = new Date().toISOString()) {
      activityStmt.run({ agent_id: agentId, now: at });
      return get(agentId);
    },
  };
}
