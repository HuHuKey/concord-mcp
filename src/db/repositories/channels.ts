import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { LOCAL_PROJECT } from '../project-scope-migration.js';
import { type ChannelRecord, type ChannelStatus, parseChannelRow } from '../rows.js';

export const DEFAULT_CHANNEL_ID = 'general';

export interface UpsertChannelInput {
  channelId: string;
  name?: string | undefined;
  description?: string | null | undefined;
  branchHint?: string | null | undefined;
  status?: ChannelStatus | undefined;
}

export interface ChannelRepository {
  ensureDefault(at?: string): ChannelRecord;
  upsert(input: UpsertChannelInput, at?: string): ChannelRecord;
  get(channelId: string): ChannelRecord | undefined;
  list(includeArchived?: boolean): ChannelRecord[];
  archive(channelId: string, at?: string): ChannelRecord | undefined;
}

const rawListSchema = z.array(z.unknown());

/** Workspace-scoped collaboration channels. */
export function createChannelRepository(
  db: ConcordDatabase,
  project: string = LOCAL_PROJECT,
): ChannelRepository {
  const getStmt = db.prepare('SELECT * FROM channels WHERE project = ? AND channel_id = ?');
  const listActiveStmt = db.prepare(
    "SELECT * FROM channels WHERE project = ? AND status = 'active' ORDER BY CASE WHEN channel_id = 'general' THEN 0 ELSE 1 END, created_at ASC, channel_id ASC",
  );
  const listAllStmt = db.prepare(
    "SELECT * FROM channels WHERE project = ? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, CASE WHEN channel_id = 'general' THEN 0 ELSE 1 END, created_at ASC, channel_id ASC",
  );
  const upsertStmt = db.prepare(`
    INSERT INTO channels (
      project, channel_id, name, description, branch_hint, status, created_at, archived_at
    ) VALUES (
      @project, @channel_id, @name, @description, @branch_hint, @status, @now,
      CASE WHEN @status = 'archived' THEN @now ELSE NULL END
    )
    ON CONFLICT(project, channel_id) DO UPDATE SET
      name = CASE WHEN @name_set = 1 THEN @name ELSE channels.name END,
      description = CASE WHEN @description_set = 1 THEN @description ELSE channels.description END,
      branch_hint = CASE WHEN @branch_hint_set = 1 THEN @branch_hint ELSE channels.branch_hint END,
      status = CASE WHEN @status_set = 1 THEN @status ELSE channels.status END,
      archived_at = CASE
        WHEN @status_set = 1 AND @status = 'archived' THEN COALESCE(channels.archived_at, @now)
        WHEN @status_set = 1 AND @status = 'active' THEN NULL
        ELSE channels.archived_at
      END
  `);
  const archiveStmt = db.prepare(`
    UPDATE channels
    SET status = 'archived', archived_at = COALESCE(archived_at, @now)
    WHERE project = @project AND channel_id = @channel_id
  `);

  function get(channelId: string): ChannelRecord | undefined {
    const raw: unknown = getStmt.get(project, channelId);
    return raw === undefined ? undefined : parseChannelRow(raw);
  }

  function upsert(input: UpsertChannelInput, at = new Date().toISOString()): ChannelRecord {
    const channelId = input.channelId.trim();
    if (channelId === '') {
      throw new Error('channel_id cannot be empty');
    }
    upsertStmt.run({
      project,
      channel_id: channelId,
      name: input.name ?? channelId,
      name_set: input.name === undefined ? 0 : 1,
      description: input.description ?? null,
      description_set: input.description === undefined ? 0 : 1,
      branch_hint: input.branchHint ?? null,
      branch_hint_set: input.branchHint === undefined ? 0 : 1,
      status: input.status ?? 'active',
      status_set: input.status === undefined ? 0 : 1,
      now: at,
    });
    const stored = get(channelId);
    if (stored === undefined) {
      throw new Error(`Channel ${channelId} could not be read back after upsert`);
    }
    return stored;
  }

  return {
    ensureDefault(at = new Date().toISOString()) {
      return (
        get(DEFAULT_CHANNEL_ID) ??
        upsert(
          {
            channelId: DEFAULT_CHANNEL_ID,
            name: DEFAULT_CHANNEL_ID,
            description: '默认工作区协作频道',
            status: 'active',
          },
          at,
        )
      );
    },
    upsert,
    get,
    list(includeArchived = false) {
      const raw: unknown = includeArchived ? listAllStmt.all(project) : listActiveStmt.all(project);
      return rawListSchema.parse(raw).map(parseChannelRow);
    },
    archive(channelId, at = new Date().toISOString()) {
      if (channelId === DEFAULT_CHANNEL_ID) {
        throw new Error('Cannot archive the default general channel.');
      }
      archiveStmt.run({ project, channel_id: channelId, now: at });
      return get(channelId);
    },
  };
}
