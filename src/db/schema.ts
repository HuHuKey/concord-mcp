import { MESSAGING_V2_MIGRATION } from './messaging-v2-migration.js';
import { PROJECT_SCOPE_MIGRATION } from './project-scope-migration.js';

/**
 * Ordered, append-only list of SQL migrations. The migration runner in
 * `connection.ts` uses `PRAGMA user_version` to track how many have been
 * applied. Never edit or reorder an existing entry — only append new ones.
 */
export const migrations: readonly string[] = [
  // 001 — v0 core tables: tasks, handoffs, events.
  `
  CREATE TABLE tasks (
    task_id        TEXT PRIMARY KEY,
    title          TEXT NOT NULL,
    owner          TEXT,
    agent          TEXT,
    branch         TEXT,
    worktree       TEXT,
    expected_files TEXT NOT NULL DEFAULT '[]',
    modules        TEXT NOT NULL DEFAULT '[]',
    domains        TEXT NOT NULL DEFAULT '[]',
    risk_tags      TEXT NOT NULL DEFAULT '[]',
    notes          TEXT,
    status         TEXT NOT NULL DEFAULT 'active',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE TABLE handoffs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id            TEXT NOT NULL REFERENCES tasks(task_id),
    status             TEXT NOT NULL,
    changed_files      TEXT NOT NULL DEFAULT '[]',
    what_changed       TEXT NOT NULL,
    tests_run          TEXT NOT NULL DEFAULT '[]',
    known_risks        TEXT NOT NULL DEFAULT '[]',
    assumptions        TEXT NOT NULL DEFAULT '[]',
    decisions          TEXT NOT NULL DEFAULT '[]',
    guardrails_checked TEXT NOT NULL DEFAULT '[]',
    needs_review_from  TEXT NOT NULL DEFAULT '[]',
    next_steps         TEXT NOT NULL DEFAULT '[]',
    created_at         TEXT NOT NULL
  );

  CREATE INDEX idx_handoffs_task_id ON handoffs(task_id);

  CREATE TABLE events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT,
    tool       TEXT NOT NULL,
    status     TEXT NOT NULL,
    detail     TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX idx_events_task_id ON events(task_id);
  `,
  // 002 — review packets produced by review_ready.
  `
  CREATE TABLE reviews (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id            TEXT NOT NULL REFERENCES tasks(task_id),
    plan_summary       TEXT NOT NULL,
    tests_run          TEXT NOT NULL DEFAULT '[]',
    diff_size          TEXT,
    guardrails_checked TEXT NOT NULL DEFAULT '[]',
    assumptions        TEXT NOT NULL DEFAULT '[]',
    open_questions     TEXT NOT NULL DEFAULT '[]',
    provenance         TEXT NOT NULL DEFAULT '[]',
    created_at         TEXT NOT NULL
  );

  CREATE INDEX idx_reviews_task_id ON reviews(task_id);
  `,
  // 003 — parent/child task decomposition. A soft reference (no FK): a subtask
  // may be claimed before or without its parent existing.
  `
  ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
  `,
  // 004 — append-only, task-scoped memory shared between agent sessions.
  `
  CREATE TABLE task_updates (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL REFERENCES tasks(task_id),
    kind       TEXT NOT NULL,
    content    TEXT NOT NULL,
    agent      TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX idx_task_updates_task_id ON task_updates(task_id);
  `,
  // 005 — agent presence registry. Each running agent registers a distinct
  // instance identity (agent_id) so concurrent agents are distinguishable and
  // can see who else is active. Liveness is derived from last_seen, not stored.
  `
  CREATE TABLE agents (
    agent_id   TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    owner      TEXT,
    model      TEXT,
    pid        INTEGER,
    cwd        TEXT,
    worktree   TEXT,
    branch     TEXT,
    summary    TEXT,
    status     TEXT NOT NULL DEFAULT 'active',
    first_seen TEXT NOT NULL,
    last_seen  TEXT NOT NULL
  );

  CREATE INDEX idx_agents_last_seen ON agents(last_seen);
  `,
  // 006 — link a claim to the agent instance that made it, so stale claims
  // (an active task whose owning agent has gone away) can be detected. A soft
  // reference (no FK): the agent may register after, or not at all.
  `
  ALTER TABLE tasks ADD COLUMN agent_id TEXT;
  `,
  // 007 — versioned ownership lifecycle and acknowledged handoff delivery.
  // Existing task/handoff rows retain their legacy status and are upgraded with
  // safe defaults; all ownership changes are recorded append-only.
  `
  ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE tasks ADD COLUMN assigned_agent_id TEXT;
  ALTER TABLE tasks ADD COLUMN lease_expires_at TEXT;

  ALTER TABLE handoffs ADD COLUMN from_agent_id TEXT;
  ALTER TABLE handoffs ADD COLUMN to_agent_id TEXT;
  ALTER TABLE handoffs ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'recorded';
  ALTER TABLE handoffs ADD COLUMN expires_at TEXT;
  ALTER TABLE handoffs ADD COLUMN resolved_at TEXT;
  ALTER TABLE handoffs ADD COLUMN task_version INTEGER;
  ALTER TABLE handoffs ADD COLUMN resolution_reason TEXT;

  CREATE TABLE task_ownership_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id         TEXT NOT NULL REFERENCES tasks(task_id),
    transition      TEXT NOT NULL,
    actor_agent_id  TEXT NOT NULL,
    from_agent_id   TEXT,
    to_agent_id     TEXT,
    from_status     TEXT NOT NULL,
    to_status       TEXT NOT NULL,
    from_version    INTEGER NOT NULL,
    to_version      INTEGER NOT NULL,
    reason          TEXT,
    created_at      TEXT NOT NULL
  );

  CREATE INDEX idx_ownership_events_task_id
    ON task_ownership_events(task_id, id);
  CREATE INDEX idx_handoffs_pending_recipient
    ON handoffs(to_agent_id, delivery_status);
  `,
  // 008 — addressable agent sessions and durable inter-agent messages.
  // Endpoint credentials and provider addresses remain local to the ignored
  // Concord database; generated artifacts expose only promptability/status.
  `
  CREATE TABLE agent_endpoints (
    endpoint_id      TEXT PRIMARY KEY,
    agent_id         TEXT NOT NULL REFERENCES agents(agent_id),
    provider         TEXT NOT NULL,
    transport        TEXT NOT NULL,
    capabilities     TEXT NOT NULL DEFAULT '[]',
    address          TEXT NOT NULL,
    credential_hash  TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'connected',
    last_seen        TEXT NOT NULL,
    expires_at       TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    CHECK (status IN ('connected', 'disconnected'))
  );
  CREATE UNIQUE INDEX idx_agent_endpoints_agent
    ON agent_endpoints(agent_id);
  CREATE INDEX idx_agent_endpoints_status
    ON agent_endpoints(status, last_seen);

  CREATE TABLE agent_messages (
    message_id          TEXT PRIMARY KEY,
    task_id             TEXT REFERENCES tasks(task_id),
    sender_agent_id     TEXT NOT NULL REFERENCES agents(agent_id),
    recipient_agent_id  TEXT NOT NULL REFERENCES agents(agent_id),
    reply_to_message_id TEXT REFERENCES agent_messages(message_id),
    content             TEXT NOT NULL,
    delivery_mode       TEXT NOT NULL DEFAULT 'steer',
    status              TEXT NOT NULL DEFAULT 'pending',
    provider            TEXT,
    provider_receipt    TEXT,
    error_code          TEXT,
    error_detail        TEXT,
    idempotency_key     TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    delivered_at        TEXT,
    replied_at          TEXT,
    failed_at           TEXT,
    CHECK (delivery_mode = 'steer'),
    CHECK (status IN ('pending', 'delivered', 'replied', 'failed')),
    UNIQUE (sender_agent_id, idempotency_key)
  );
  CREATE INDEX idx_agent_messages_recipient
    ON agent_messages(recipient_agent_id, created_at, message_id);
  CREATE INDEX idx_agent_messages_sender
    ON agent_messages(sender_agent_id, created_at, message_id);
  CREATE INDEX idx_agent_messages_task
    ON agent_messages(task_id, created_at, message_id);

  CREATE TABLE agent_message_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  TEXT NOT NULL REFERENCES agent_messages(message_id),
    event       TEXT NOT NULL,
    detail      TEXT,
    created_at  TEXT NOT NULL,
    CHECK (event IN ('accepted', 'delivered', 'replied', 'failed'))
  );
  CREATE INDEX idx_agent_message_events_message
    ON agent_message_events(message_id, id);
  `,
  // 009 — short lease owned by the process that can wake an idle harness.
  // This is deliberately separate from the session endpoint lease: hooks can
  // prove that a session is alive, but cannot prove its background receiver is.
  `
  ALTER TABLE agent_endpoints ADD COLUMN receiver_expires_at TEXT;
  `,
  // 010 — optional, structured outcome evidence attached to a finish/handoff.
  `
  ALTER TABLE handoffs ADD COLUMN reported_outcome TEXT;
  `,
  // 011 — drain pending agent messages by recipient/status without scanning
  // the recipient's delivered/replied/failed history. The trailing ordering
  // columns also satisfy the pending-drain ORDER BY from the same index.
  `
  CREATE INDEX idx_agent_messages_pending_recipient
    ON agent_messages(recipient_agent_id, status, created_at, message_id);
  `,
  // 012 — tasks are unique per project, so one store can hold several.
  PROJECT_SCOPE_MIGRATION,
  // 013 — `delivered` means handed to the recipient's harness; `seen_at` means
  // the agent was actually shown it. A harness monitor can drain a message
  // while the session is blocked on its user, so the two can differ. Messages
  // delivered before this migration were counted as seen on delivery. The
  // events table is rebuilt because SQLite cannot widen a CHECK in place.
  `
  ALTER TABLE agent_messages ADD COLUMN seen_at TEXT;
  UPDATE agent_messages SET seen_at = delivered_at WHERE delivered_at IS NOT NULL;

  CREATE TABLE agent_message_events_013 (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  TEXT NOT NULL REFERENCES agent_messages(message_id),
    event       TEXT NOT NULL,
    detail      TEXT,
    created_at  TEXT NOT NULL,
    CHECK (event IN ('accepted', 'delivered', 'seen', 'requeued', 'replied', 'failed'))
  );
  INSERT INTO agent_message_events_013 SELECT * FROM agent_message_events;
  DROP TABLE agent_message_events;
  ALTER TABLE agent_message_events_013 RENAME TO agent_message_events;
  CREATE INDEX idx_agent_message_events_message
    ON agent_message_events(message_id, id);
  `,
  // 014 — when the session behind an endpoint last stopped to wait on its user
  // (a question or permission prompt), as reported by its own hooks. Shown to
  // senders; never used to hold delivery, since dismissing a prompt fires no
  // hook and a stale flag must not cost the agent its messages.
  `
  ALTER TABLE agent_endpoints ADD COLUMN awaiting_user_since TEXT;
  `,
  // 015 — messaging v2: sent/delivered/read/replied receipts, per-session
  // delivery attribution, and expiry for messages nobody ever took.
  MESSAGING_V2_MIGRATION,
  // 016 — decision supersession: a decision update can name an earlier decision
  // on the same task that it replaces. The replaced row records what replaced it.
  `
  ALTER TABLE task_updates ADD COLUMN superseded_by INTEGER REFERENCES task_updates(id);
  ALTER TABLE task_updates ADD COLUMN supersede_reason TEXT;
  ALTER TABLE task_updates ADD COLUMN superseded_at TEXT;
  `,
  // 017 — split presence out of last_seen into heartbeat, activity, summary
  // change time, and execution status. last_seen stays as the freshest signal.
  `
  ALTER TABLE agents ADD COLUMN heartbeat_at TEXT;
  ALTER TABLE agents ADD COLUMN activity_at TEXT;
  ALTER TABLE agents ADD COLUMN summary_updated_at TEXT;
  ALTER TABLE agents ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'not_executing';

  UPDATE agents SET
    heartbeat_at = last_seen,
    activity_at = last_seen,
    summary_updated_at = CASE WHEN summary IS NULL THEN NULL ELSE last_seen END,
    execution_status = CASE WHEN status = 'active' THEN 'executing' ELSE 'not_executing' END;
  `,
  // 018 — whether the sender wants an answer. Replies default to no, so two
  // agents stop acknowledging each other's acknowledgements.
  `
  ALTER TABLE agent_messages ADD COLUMN expects_reply INTEGER NOT NULL DEFAULT 1;
  `,
  // 019 — which agent a client process currently hosts. Session-start hooks
  // record it per ancestor pid so an MCP server spawned before a /resume can
  // resolve the session that is live now, not the one it was launched with.
  `
  CREATE TABLE session_bindings (
    client_pid INTEGER PRIMARY KEY,
    agent_id   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 020 — a session whose question a hook denied, to show it messages first,
  // has its next question let through, so a held message or a chatty peer can
  // never keep the user from being asked. One row per session, so one
  // session's deny never replaces another's allowance. A session the hook
  // cannot name is stored as ''.
  `
  CREATE TABLE user_wait_allowances (
    agent_id    TEXT NOT NULL,
    session     TEXT NOT NULL,
    granted_at  TEXT NOT NULL,
    PRIMARY KEY (agent_id, session)
  );
  `,
  // 021 — parent link: the agent that launched this one, when one did. A soft
  // reference (no FK), like tasks.agent_id, so a child row survives its parent.
  `
  ALTER TABLE agents ADD COLUMN parent_agent_id TEXT;
  `,
  // 022 — human-readable role alias for an agent. Unlike agent_id, alias is
  // mutable and never changes the underlying scheduling/routing identity.
  `
  ALTER TABLE agents ADD COLUMN alias TEXT;
  `,
  // 023 — workspace channels and agent lifecycle fields (ephemeral/archived/left).
  // Existing rows default into the 'general' channel so legacy stores upgrade cleanly.
  `
  CREATE TABLE channels (
    project      TEXT NOT NULL DEFAULT '',
    channel_id   TEXT NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT,
    branch_hint  TEXT,
    status       TEXT NOT NULL DEFAULT 'active',
    created_at   TEXT NOT NULL,
    archived_at  TEXT,
    PRIMARY KEY (project, channel_id),
    CHECK (status IN ('active', 'archived'))
  );

  INSERT OR IGNORE INTO channels (project, channel_id, name, description, status, created_at)
  VALUES ('', 'general', 'general', '默认工作区协作频道', 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

  ALTER TABLE agents ADD COLUMN channel_id TEXT NOT NULL DEFAULT 'general';
  ALTER TABLE agents ADD COLUMN is_ephemeral INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agents ADD COLUMN archived_at TEXT;
  ALTER TABLE agents ADD COLUMN left_at TEXT;

  ALTER TABLE tasks ADD COLUMN channel_id TEXT NOT NULL DEFAULT 'general';
  ALTER TABLE agent_messages ADD COLUMN channel_id TEXT NOT NULL DEFAULT 'general';
  ALTER TABLE events ADD COLUMN channel_id TEXT NOT NULL DEFAULT 'general';

  CREATE INDEX idx_agents_channel ON agents(channel_id, last_seen);
  CREATE INDEX idx_tasks_channel ON tasks(project, channel_id, updated_at);
  CREATE INDEX idx_agent_messages_channel ON agent_messages(project, channel_id, created_at, message_id);
  CREATE INDEX idx_events_channel ON events(project, channel_id, created_at);
  `,
  // 024 — many-to-many agent channel memberships so one agent can collaborate
  // across multiple channels simultaneously while keeping agents.channel_id as
  // its current primary channel.
  `
  CREATE TABLE agent_channels (
    agent_id   TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL,
    joined_at  TEXT NOT NULL,
    PRIMARY KEY (agent_id, channel_id)
  );

  CREATE INDEX idx_agent_channels_channel ON agent_channels(channel_id, agent_id);

  INSERT OR IGNORE INTO agent_channels (agent_id, channel_id, joined_at)
  SELECT agent_id, COALESCE(NULLIF(TRIM(channel_id), ''), 'general'), first_seen FROM agents;
  `,
  // 025 — GitHub PR-style multi-agent task collaboration: collaborators,
  // contributions (proposals/PRs), and structured contribution reviews.
  // (Renumbered from 023: workspace channels/lifecycle already occupy
  // 023/024 in existing stores, so collaboration migrates last.)
  `
  CREATE TABLE task_collaborators (
    project     TEXT NOT NULL DEFAULT '',
    task_id     TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'contributor',
    branch      TEXT,
    worktree    TEXT,
    joined_at   TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (project, task_id, agent_id),
    CHECK (role IN ('contributor', 'reviewer', 'maintainer')),
    FOREIGN KEY (project, task_id) REFERENCES tasks(project, task_id)
  );
  CREATE INDEX idx_task_collaborators_agent
    ON task_collaborators(project, agent_id);

  CREATE TABLE task_contributions (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    project              TEXT NOT NULL DEFAULT '',
    task_id              TEXT NOT NULL,
    pr_number            INTEGER NOT NULL,
    author_agent_id      TEXT NOT NULL,
    title                TEXT NOT NULL,
    what_changed         TEXT NOT NULL,
    status               TEXT NOT NULL DEFAULT 'open',
    base_version         INTEGER NOT NULL,
    revision             INTEGER NOT NULL DEFAULT 1,
    changed_files        TEXT NOT NULL DEFAULT '[]',
    modules              TEXT NOT NULL DEFAULT '[]',
    domains              TEXT NOT NULL DEFAULT '[]',
    risk_tags            TEXT NOT NULL DEFAULT '[]',
    tests_run            TEXT NOT NULL DEFAULT '[]',
    decisions            TEXT NOT NULL DEFAULT '[]',
    known_risks          TEXT NOT NULL DEFAULT '[]',
    assumptions          TEXT NOT NULL DEFAULT '[]',
    next_steps           TEXT NOT NULL DEFAULT '[]',
    branch               TEXT,
    worktree             TEXT,
    merged_by_agent_id   TEXT,
    merged_at            TEXT,
    merge_commit_version INTEGER,
    closed_by_agent_id   TEXT,
    closed_at            TEXT,
    close_reason         TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    CHECK (status IN ('open', 'changes_requested', 'approved', 'merged', 'closed')),
    UNIQUE (project, task_id, pr_number),
    FOREIGN KEY (project, task_id) REFERENCES tasks(project, task_id)
  );
  CREATE INDEX idx_task_contributions_task
    ON task_contributions(project, task_id, pr_number);
  CREATE INDEX idx_task_contributions_status
    ON task_contributions(project, task_id, status);

  CREATE TABLE task_contribution_reviews (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    project           TEXT NOT NULL DEFAULT '',
    contribution_id   INTEGER NOT NULL REFERENCES task_contributions(id),
    task_id           TEXT NOT NULL,
    pr_number         INTEGER NOT NULL,
    reviewer_agent_id TEXT NOT NULL,
    verdict           TEXT NOT NULL,
    comment           TEXT NOT NULL,
    revision          INTEGER NOT NULL,
    created_at        TEXT NOT NULL,
    CHECK (verdict IN ('approve', 'request_changes', 'comment')),
    FOREIGN KEY (project, task_id) REFERENCES tasks(project, task_id)
  );
  CREATE INDEX idx_task_contribution_reviews_contribution
    ON task_contribution_reviews(contribution_id, id);
  CREATE INDEX idx_task_contribution_reviews_task
    ON task_contribution_reviews(project, task_id, pr_number);
  `,
];
