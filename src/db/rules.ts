import { createHash } from 'node:crypto';

import { z } from 'zod';

import type { ConcordDatabase } from './connection.js';

/** Soft character-count threshold above which CLI/API warn about context overhead. */
export const RULE_LENGTH_WARNING_THRESHOLD = 800;

export interface RoleRuleRecord {
  roleKey: string;
  content: string;
  sha256: string;
  updatedAt: string;
}

export interface AgentRuleRecord {
  agentId: string;
  roleKey: string | null;
  content: string;
  enabled: boolean;
  sha256: string;
  updatedAt: string;
}

export interface SessionRuleInjectionRecord {
  sessionId: string;
  agentId: string;
  lastInjectedSha256: string;
  lastTrigger: string;
  lastTranscriptBytes: number | null;
  turnsSinceInject: number;
  lastInjectedAt: string;
}

export interface EffectiveRule {
  agentId: string;
  roleKey: string | null;
  roleContent: string;
  agentContent: string;
  enabled: boolean;
  effectiveContent: string;
  effectiveSha256: string;
  charCount: number;
  warning: string | null;
}

const roleRuleRowSchema = z.object({
  role_key: z.string(),
  content: z.string(),
  sha256: z.string(),
  updated_at: z.string(),
});

const agentRuleRowSchema = z.object({
  agent_id: z.string(),
  role_key: z.string().nullable(),
  content: z.string(),
  enabled: z.number(),
  sha256: z.string(),
  updated_at: z.string(),
});

const sessionRuleInjectionRowSchema = z.object({
  session_id: z.string(),
  agent_id: z.string(),
  last_injected_sha256: z.string(),
  last_trigger: z.string(),
  last_transcript_bytes: z.number().nullable(),
  turns_since_inject: z.number(),
  last_injected_at: z.string(),
});

const agentIdRowSchema = z.object({
  agent_id: z.string(),
});

const RULES_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS role_rules (
  project    TEXT NOT NULL DEFAULT 'local',
  role_key   TEXT NOT NULL,
  content    TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, role_key)
);

CREATE TABLE IF NOT EXISTS agent_rules (
  project    TEXT NOT NULL DEFAULT 'local',
  agent_id   TEXT NOT NULL,
  role_key   TEXT,
  content    TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  sha256     TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, agent_id)
);

CREATE TABLE IF NOT EXISTS session_rule_injections (
  project               TEXT NOT NULL DEFAULT 'local',
  session_id            TEXT NOT NULL,
  agent_id              TEXT NOT NULL,
  last_injected_sha256  TEXT NOT NULL DEFAULT '',
  last_trigger          TEXT NOT NULL,
  last_transcript_bytes INTEGER,
  turns_since_inject    INTEGER NOT NULL DEFAULT 0,
  last_injected_at      TEXT NOT NULL,
  PRIMARY KEY (project, session_id, agent_id)
);
`;

/**
 * Lazily ensure per-agent rule tables exist without bumping `PRAGMA user_version`,
 * keeping compatibility with already-running older Concord processes (same pattern
 * as `session_identity_bindings`).
 */
export function ensureRulesTables(db: ConcordDatabase): void {
  db.exec(RULES_TABLES_SQL);
}

function hasTable(db: ConcordDatabase, tableName: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) !== undefined
  );
}

/** Normalize line endings and outer whitespace for deterministic hashing and merging. */
export function normalizeRuleContent(raw: string): string {
  return raw.replace(/\r\n?/gu, '\n').trim();
}

/** SHA-256 hex digest of normalized rule content, or empty string when empty. */
export function hashRuleContent(normalized: string): string {
  if (normalized === '') return '';
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Build a soft context-length warning when merged rules exceed the recommended budget. */
export function ruleLengthWarning(charCount: number): string | null {
  if (charCount <= RULE_LENGTH_WARNING_THRESHOLD) return null;
  return (
    `Merged rule length is ${String(charCount)} chars (recommended <= ${String(RULE_LENGTH_WARNING_THRESHOLD)}). ` +
    'Overlong persistent rules consume extra context budget on compact/resume.'
  );
}

export function upsertRoleRule(
  db: ConcordDatabase,
  project: string,
  roleKey: string,
  rawContent: string,
  now = new Date().toISOString(),
): { record: RoleRuleRecord; warning: string | null } {
  const key = roleKey.trim();
  if (key === '') throw new Error('role_key must be non-empty.');
  ensureRulesTables(db);
  const content = normalizeRuleContent(rawContent);
  const sha256 = hashRuleContent(content);
  db.prepare(
    `INSERT INTO role_rules (project, role_key, content, sha256, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project, role_key) DO UPDATE SET
       content = excluded.content,
       sha256 = excluded.sha256,
       updated_at = excluded.updated_at`,
  ).run(project, key, content, sha256, now);
  return {
    record: { roleKey: key, content, sha256, updatedAt: now },
    warning: ruleLengthWarning(content.length),
  };
}

export function getRoleRule(
  db: ConcordDatabase,
  project: string,
  roleKey: string,
): RoleRuleRecord | undefined {
  if (!hasTable(db, 'role_rules')) return undefined;
  const raw: unknown = db
    .prepare(
      'SELECT role_key, content, sha256, updated_at FROM role_rules WHERE project = ? AND role_key = ?',
    )
    .get(project, roleKey.trim());
  if (raw === undefined) return undefined;
  const row = roleRuleRowSchema.parse(raw);
  return {
    roleKey: row.role_key,
    content: row.content,
    sha256: row.sha256,
    updatedAt: row.updated_at,
  };
}

export function listRoleRules(db: ConcordDatabase, project: string): RoleRuleRecord[] {
  if (!hasTable(db, 'role_rules')) return [];
  const rows: unknown[] = db
    .prepare(
      'SELECT role_key, content, sha256, updated_at FROM role_rules WHERE project = ? ORDER BY role_key ASC',
    )
    .all(project);
  return rows.map((raw) => {
    const row = roleRuleRowSchema.parse(raw);
    return {
      roleKey: row.role_key,
      content: row.content,
      sha256: row.sha256,
      updatedAt: row.updated_at,
    };
  });
}

export function deleteRoleRule(db: ConcordDatabase, project: string, roleKey: string): boolean {
  if (!hasTable(db, 'role_rules')) return false;
  const res = db
    .prepare('DELETE FROM role_rules WHERE project = ? AND role_key = ?')
    .run(project, roleKey.trim());
  return res.changes > 0;
}

export interface UpsertAgentRuleInput {
  agentId: string;
  roleKey?: string | null | undefined;
  content?: string | undefined;
  enabled?: boolean | undefined;
}

export function upsertAgentRule(
  db: ConcordDatabase,
  project: string,
  input: UpsertAgentRuleInput,
  now = new Date().toISOString(),
): { record: AgentRuleRecord; effective: EffectiveRule } {
  const agentId = input.agentId.trim();
  if (agentId === '') throw new Error('agent_id must be non-empty.');
  ensureRulesTables(db);
  const existing = getAgentRule(db, project, agentId);
  const roleKey =
    input.roleKey === undefined
      ? (existing?.roleKey ?? null)
      : input.roleKey === null || input.roleKey.trim() === ''
        ? null
        : input.roleKey.trim();
  const content =
    input.content === undefined
      ? (existing?.content ?? '')
      : normalizeRuleContent(input.content);
  const enabled = input.enabled ?? existing?.enabled ?? true;
  const sha256 = hashRuleContent(content);
  db.prepare(
    `INSERT INTO agent_rules (project, agent_id, role_key, content, enabled, sha256, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project, agent_id) DO UPDATE SET
       role_key = excluded.role_key,
       content = excluded.content,
       enabled = excluded.enabled,
       sha256 = excluded.sha256,
       updated_at = excluded.updated_at`,
  ).run(project, agentId, roleKey, content, enabled ? 1 : 0, sha256, now);

  const record: AgentRuleRecord = {
    agentId,
    roleKey,
    content,
    enabled,
    sha256,
    updatedAt: now,
  };
  return {
    record,
    effective: computeEffectiveRule(db, project, agentId),
  };
}

export function getAgentRule(
  db: ConcordDatabase,
  project: string,
  agentId: string,
): AgentRuleRecord | undefined {
  if (!hasTable(db, 'agent_rules')) return undefined;
  const raw: unknown = db
    .prepare(
      'SELECT agent_id, role_key, content, enabled, sha256, updated_at FROM agent_rules WHERE project = ? AND agent_id = ?',
    )
    .get(project, agentId.trim());
  if (raw === undefined) return undefined;
  const row = agentRuleRowSchema.parse(raw);
  return {
    agentId: row.agent_id,
    roleKey: row.role_key,
    content: row.content,
    enabled: row.enabled !== 0,
    sha256: row.sha256,
    updatedAt: row.updated_at,
  };
}

export function listAgentRules(db: ConcordDatabase, project: string): AgentRuleRecord[] {
  if (!hasTable(db, 'agent_rules')) return [];
  const rows: unknown[] = db
    .prepare(
      'SELECT agent_id, role_key, content, enabled, sha256, updated_at FROM agent_rules WHERE project = ? ORDER BY agent_id ASC',
    )
    .all(project);
  return rows.map((raw) => {
    const row = agentRuleRowSchema.parse(raw);
    return {
      agentId: row.agent_id,
      roleKey: row.role_key,
      content: row.content,
      enabled: row.enabled !== 0,
      sha256: row.sha256,
      updatedAt: row.updated_at,
    };
  });
}

export function setAgentRuleEnabled(
  db: ConcordDatabase,
  project: string,
  agentId: string,
  enabled: boolean,
  now = new Date().toISOString(),
): { updated: boolean; effective: EffectiveRule } {
  if (!hasTable(db, 'agent_rules')) {
    return { updated: false, effective: computeEffectiveRule(db, project, agentId) };
  }
  const res = db
    .prepare(
      'UPDATE agent_rules SET enabled = ?, updated_at = ? WHERE project = ? AND agent_id = ?',
    )
    .run(enabled ? 1 : 0, now, project, agentId.trim());
  return {
    updated: res.changes > 0,
    effective: computeEffectiveRule(db, project, agentId),
  };
}

export function deleteAgentRule(db: ConcordDatabase, project: string, agentId: string): boolean {
  if (!hasTable(db, 'agent_rules')) return false;
  const res = db
    .prepare('DELETE FROM agent_rules WHERE project = ? AND agent_id = ?')
    .run(project, agentId.trim());
  return res.changes > 0;
}

/**
 * Compute the effective merged rule for `agentId`:
 * - When `enabled = false` or both role and agent contents are empty -> empty string & empty sha256.
 * - Otherwise canonically joins `role_rules.content` and `agent_rules.content` and computes SHA-256.
 */
export function computeEffectiveRule(
  db: ConcordDatabase,
  project: string,
  agentId: string,
): EffectiveRule {
  const trimmedId = agentId.trim();
  const agentRule = getAgentRule(db, project, trimmedId);
  if (agentRule === undefined) {
    return {
      agentId: trimmedId,
      roleKey: null,
      roleContent: '',
      agentContent: '',
      enabled: false,
      effectiveContent: '',
      effectiveSha256: '',
      charCount: 0,
      warning: null,
    };
  }
  const roleRule =
    agentRule.roleKey !== null ? getRoleRule(db, project, agentRule.roleKey) : undefined;
  const roleContent = roleRule?.content ?? '';
  const agentContent = agentRule.content;
  if (!agentRule.enabled) {
    return {
      agentId: trimmedId,
      roleKey: agentRule.roleKey,
      roleContent,
      agentContent,
      enabled: false,
      effectiveContent: '',
      effectiveSha256: '',
      charCount: 0,
      warning: null,
    };
  }
  const parts = [roleContent, agentContent].filter((part) => part !== '');
  const effectiveContent = normalizeRuleContent(parts.join('\n\n'));
  const effectiveSha256 = hashRuleContent(effectiveContent);
  const charCount = effectiveContent.length;
  return {
    agentId: trimmedId,
    roleKey: agentRule.roleKey,
    roleContent,
    agentContent,
    enabled: true,
    effectiveContent,
    effectiveSha256,
    charCount,
    warning: ruleLengthWarning(charCount),
  };
}

export function getSessionRuleInjection(
  db: ConcordDatabase,
  project: string,
  sessionId: string,
  agentId: string,
): SessionRuleInjectionRecord | undefined {
  if (!hasTable(db, 'session_rule_injections')) return undefined;
  const raw: unknown = db
    .prepare(
      `SELECT session_id, agent_id, last_injected_sha256, last_trigger,
              last_transcript_bytes, turns_since_inject, last_injected_at
         FROM session_rule_injections
        WHERE project = ? AND session_id = ? AND agent_id = ?`,
    )
    .get(project, sessionId, agentId);
  if (raw === undefined) return undefined;
  const row = sessionRuleInjectionRowSchema.parse(raw);
  return {
    sessionId: row.session_id,
    agentId: row.agent_id,
    lastInjectedSha256: row.last_injected_sha256,
    lastTrigger: row.last_trigger,
    lastTranscriptBytes: row.last_transcript_bytes,
    turnsSinceInject: row.turns_since_inject,
    lastInjectedAt: row.last_injected_at,
  };
}

export function listSessionRuleInjections(
  db: ConcordDatabase,
  project: string,
  agentId?: string,
): SessionRuleInjectionRecord[] {
  if (!hasTable(db, 'session_rule_injections')) return [];
  const rows: unknown[] =
    agentId !== undefined
      ? db
          .prepare(
            `SELECT session_id, agent_id, last_injected_sha256, last_trigger,
                    last_transcript_bytes, turns_since_inject, last_injected_at
               FROM session_rule_injections
              WHERE project = ? AND agent_id = ?
              ORDER BY last_injected_at DESC`,
          )
          .all(project, agentId.trim())
      : db
          .prepare(
            `SELECT session_id, agent_id, last_injected_sha256, last_trigger,
                    last_transcript_bytes, turns_since_inject, last_injected_at
               FROM session_rule_injections
              WHERE project = ?
              ORDER BY last_injected_at DESC`,
          )
          .all(project);
  return rows.map((raw) => {
    const row = sessionRuleInjectionRowSchema.parse(raw);
    return {
      sessionId: row.session_id,
      agentId: row.agent_id,
      lastInjectedSha256: row.last_injected_sha256,
      lastTrigger: row.last_trigger,
      lastTranscriptBytes: row.last_transcript_bytes,
      turnsSinceInject: row.turns_since_inject,
      lastInjectedAt: row.last_injected_at,
    };
  });
}

export interface UpsertSessionRuleInjectionInput {
  sessionId: string;
  agentId: string;
  lastInjectedSha256: string;
  lastTrigger: string;
  lastTranscriptBytes?: number | null | undefined;
  turnsSinceInject?: number | undefined;
  lastInjectedAt?: string | undefined;
}

export function upsertSessionRuleInjection(
  db: ConcordDatabase,
  project: string,
  input: UpsertSessionRuleInjectionInput,
): SessionRuleInjectionRecord {
  ensureRulesTables(db);
  const now = input.lastInjectedAt ?? new Date().toISOString();
  const transcriptBytes = input.lastTranscriptBytes ?? null;
  const turns = input.turnsSinceInject ?? 0;
  db.prepare(
    `INSERT INTO session_rule_injections (
       project, session_id, agent_id, last_injected_sha256, last_trigger,
       last_transcript_bytes, turns_since_inject, last_injected_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project, session_id, agent_id) DO UPDATE SET
       last_injected_sha256 = excluded.last_injected_sha256,
       last_trigger = excluded.last_trigger,
       last_transcript_bytes = COALESCE(excluded.last_transcript_bytes, session_rule_injections.last_transcript_bytes),
       turns_since_inject = excluded.turns_since_inject,
       last_injected_at = excluded.last_injected_at`,
  ).run(
    project,
    input.sessionId,
    input.agentId,
    input.lastInjectedSha256,
    input.lastTrigger,
    transcriptBytes,
    turns,
    now,
  );
  return {
    sessionId: input.sessionId,
    agentId: input.agentId,
    lastInjectedSha256: input.lastInjectedSha256,
    lastTrigger: input.lastTrigger,
    lastTranscriptBytes: transcriptBytes,
    turnsSinceInject: turns,
    lastInjectedAt: now,
  };
}

export function recordSessionTurnWithoutInject(
  db: ConcordDatabase,
  project: string,
  sessionId: string,
  agentId: string,
  transcriptBytes?: number | null,
): void {
  if (!hasTable(db, 'session_rule_injections')) return;
  if (transcriptBytes !== undefined && transcriptBytes !== null) {
    db.prepare(
      `UPDATE session_rule_injections
          SET turns_since_inject = turns_since_inject + 1,
              last_transcript_bytes = ?
        WHERE project = ? AND session_id = ? AND agent_id = ?`,
    ).run(transcriptBytes, project, sessionId, agentId);
    return;
  }
  db.prepare(
    `UPDATE session_rule_injections
        SET turns_since_inject = turns_since_inject + 1
      WHERE project = ? AND session_id = ? AND agent_id = ?`,
  ).run(project, sessionId, agentId);
}

/**
 * Look up the bound `agent_id` for a native harness `session_id` in `session_identity_bindings`.
 * Prefers `provider` when supplied, otherwise returns the most recently updated binding.
 */
export function resolveBoundAgentForSession(
  db: ConcordDatabase,
  project: string,
  sessionId: string,
  provider?: string,
): string | undefined {
  if (sessionId.trim() === '' || !hasTable(db, 'session_identity_bindings')) {
    return undefined;
  }
  if (provider !== undefined && provider.trim() !== '') {
    const raw: unknown = db
      .prepare(
        `SELECT agent_id FROM session_identity_bindings
          WHERE project = ? AND provider = ? AND session_id = ?`,
      )
      .get(project, provider.trim(), sessionId.trim());
    const parsed = agentIdRowSchema.safeParse(raw);
    if (parsed.success) return parsed.data.agent_id;
  }
  const raw: unknown = db
    .prepare(
      `SELECT agent_id FROM session_identity_bindings
        WHERE project = ? AND session_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
    )
    .get(project, sessionId.trim());
  const parsed = agentIdRowSchema.safeParse(raw);
  return parsed.success ? parsed.data.agent_id : undefined;
}
