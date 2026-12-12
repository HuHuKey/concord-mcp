import { z } from 'zod';

import type { ConcordDatabase } from './connection.js';

const agentIdRowSchema = z.object({ agent_id: z.string() });
const sessionIdRowSchema = z.object({ session_id: z.string() });
const providerSessionRowSchema = z.object({ provider: z.string(), session_id: z.string() });

/** Read without migrating stores used by already running older Concord processes. */
export function sessionIdentity(
  db: ConcordDatabase,
  project: string,
  provider: string,
  session: string,
): string | undefined {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_identity_bindings'",
      )
      .get()
  )
    return undefined;
  const raw: unknown = db
    .prepare(
      'SELECT agent_id FROM session_identity_bindings WHERE project = ? AND provider = ? AND session_id = ?',
    )
    .get(project, provider, session);
  const parsed = agentIdRowSchema.safeParse(raw);
  return parsed.success ? parsed.data.agent_id : undefined;
}

/** Reverse lookup: find the bound native session id for a given agent, if any. */
export function sessionForAgent(
  db: ConcordDatabase,
  project: string,
  provider: string,
  agentId: string,
): string | undefined {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_identity_bindings'",
      )
      .get()
  )
    return undefined;
  const raw: unknown = db
    .prepare(
      'SELECT session_id FROM session_identity_bindings WHERE project = ? AND provider = ? AND agent_id = ?',
    )
    .get(project, provider, agentId);
  const parsed = sessionIdRowSchema.safeParse(raw);
  return parsed.success ? parsed.data.session_id : undefined;
}

/**
 * Reverse lookup returning both provider and session id for `agentId`,
 * preferring `preferredProvider` when present and falling back to any bound provider.
 */
export function sessionBindingForAgent(
  db: ConcordDatabase,
  project: string,
  agentId: string,
  preferredProvider?: string,
): { provider: string; sessionId: string } | undefined {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_identity_bindings'",
      )
      .get()
  )
    return undefined;
  if (preferredProvider !== undefined && preferredProvider.trim() !== '') {
    const preferred = sessionForAgent(db, project, preferredProvider, agentId);
    if (preferred !== undefined) {
      return { provider: preferredProvider, sessionId: preferred };
    }
  }
  const raw: unknown = db
    .prepare(
      'SELECT provider, session_id FROM session_identity_bindings WHERE project = ? AND agent_id = ? LIMIT 1',
    )
    .get(project, agentId);
  const parsed = providerSessionRowSchema.safeParse(raw);
  return parsed.success
    ? { provider: parsed.data.provider, sessionId: parsed.data.session_id }
    : undefined;
}

/** Caller holds the transaction covering both binding and the work registration. */
export function bindSessionIdentity(
  db: ConcordDatabase,
  project: string,
  provider: string,
  session: string,
  agentId: string,
): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_identity_bindings (project TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, PRIMARY KEY(project, provider, session_id))',
  );
  const existing = sessionIdentity(db, project, provider, session);
  if (existing !== undefined && existing !== agentId)
    throw new Error(`Session is already bound to ${existing}; cannot bind ${agentId}.`);
  const ownerRaw: unknown = db
    .prepare(
      'SELECT session_id FROM session_identity_bindings WHERE project = ? AND provider = ? AND agent_id = ? AND session_id <> ?',
    )
    .get(project, provider, agentId, session);
  if (sessionIdRowSchema.safeParse(ownerRaw).success) {
    throw new Error(`Agent ${agentId} is already bound to another session.`);
  }
  db.prepare(
    'INSERT OR IGNORE INTO session_identity_bindings(project, provider, session_id, agent_id) VALUES(?, ?, ?, ?)',
  ).run(project, provider, session, agentId);
}

/** Explicitly move a session's binding to a new canonical agent_id (e.g. operator --agent-id override). */
export function rebindSessionIdentity(
  db: ConcordDatabase,
  project: string,
  provider: string,
  session: string,
  agentId: string,
): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_identity_bindings (project TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, PRIMARY KEY(project, provider, session_id))',
  );
  const ownerRaw: unknown = db
    .prepare(
      'SELECT session_id FROM session_identity_bindings WHERE project = ? AND provider = ? AND agent_id = ? AND session_id <> ?',
    )
    .get(project, provider, agentId, session);
  if (sessionIdRowSchema.safeParse(ownerRaw).success) {
    throw new Error(`Agent ${agentId} is already bound to another session.`);
  }
  db.prepare(
    'INSERT INTO session_identity_bindings(project, provider, session_id, agent_id) VALUES(?, ?, ?, ?) ON CONFLICT(project, provider, session_id) DO UPDATE SET agent_id = excluded.agent_id',
  ).run(project, provider, session, agentId);
}
