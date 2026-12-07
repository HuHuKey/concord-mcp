import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { DEFAULT_CHANNEL_ID, type ChannelRecord, type Repositories } from '../db/index.js';

export const CHANNELS_CONFIG_FILENAME = 'channels.json';

const channelMatchRuleSchema = z
  .object({
    agent_ids: z.array(z.string()).optional(),
    aliases: z.array(z.string()).optional(),
    alias_prefixes: z.array(z.string()).optional(),
    branch_prefixes: z.array(z.string()).optional(),
    task_prefixes: z.array(z.string()).optional(),
  })
  .strict();

export type ChannelMatchRule = z.infer<typeof channelMatchRuleSchema>;

const channelDefinitionSchema = z.object({
  channel_id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  branch_hint: z.string().nullable().optional(),
  status: z.enum(['active', 'archived']).default('active'),
  match: channelMatchRuleSchema.optional(),
});

export type ChannelDefinition = z.infer<typeof channelDefinitionSchema>;

const workspaceChannelsConfigSchema = z.object({
  default_channel: z.string().trim().min(1).default(DEFAULT_CHANNEL_ID),
  channels: z.array(channelDefinitionSchema).default([]),
});

export type WorkspaceChannelsConfig = z.infer<typeof workspaceChannelsConfigSchema>;

export function defaultWorkspaceChannelsConfig(): WorkspaceChannelsConfig {
  return {
    default_channel: DEFAULT_CHANNEL_ID,
    channels: [
      {
        channel_id: DEFAULT_CHANNEL_ID,
        name: DEFAULT_CHANNEL_ID,
        description: '默认工作区协作频道',
        status: 'active',
      },
    ],
  };
}

export function channelsConfigPath(concordPath: string): string {
  return join(concordPath, CHANNELS_CONFIG_FILENAME);
}

/** Read `<concordPath>/channels.json` if present; otherwise return defaults. */
export function loadWorkspaceChannelsConfig(concordPath: string): WorkspaceChannelsConfig {
  const filePath = channelsConfigPath(concordPath);
  if (!existsSync(filePath)) {
    return defaultWorkspaceChannelsConfig();
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    const parsed = workspaceChannelsConfigSchema.parse(raw);
    const hasDefault = parsed.channels.some((c) => c.channel_id === DEFAULT_CHANNEL_ID);
    if (!hasDefault) {
      return {
        ...parsed,
        channels: [
          ...parsed.channels,
          ...defaultWorkspaceChannelsConfig().channels,
        ],
      };
    }
    return parsed;
  } catch {
    return defaultWorkspaceChannelsConfig();
  }
}

/** Persist a workspace's channel config to `<concordPath>/channels.json`. */
export function writeWorkspaceChannelsConfig(
  concordPath: string,
  config: WorkspaceChannelsConfig,
): void {
  mkdirSync(concordPath, { recursive: true });
  writeFileSync(channelsConfigPath(concordPath), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/** Create `<concordPath>/channels.json` with default channel if missing on disk. */
export function ensureWorkspaceChannelsConfig(concordPath: string): WorkspaceChannelsConfig {
  const filePath = channelsConfigPath(concordPath);
  if (!existsSync(filePath)) {
    const fallback = defaultWorkspaceChannelsConfig();
    writeWorkspaceChannelsConfig(concordPath, fallback);
    return fallback;
  }
  return loadWorkspaceChannelsConfig(concordPath);
}

/** Sync channel definitions from `<concordPath>/channels.json` into the workspace SQLite DB. */
export function syncWorkspaceChannelsToDb(
  concordPath: string,
  repos: Repositories,
): WorkspaceChannelsConfig {
  const config = existsSync(concordPath)
    ? ensureWorkspaceChannelsConfig(concordPath)
    : loadWorkspaceChannelsConfig(concordPath);
  for (const ch of config.channels) {
    repos.channels.upsert({
      channelId: ch.channel_id,
      name: ch.name,
      description: ch.description ?? null,
      branchHint: ch.branch_hint ?? null,
      status: ch.status,
    });
  }
  return config;
}

/** Keep `<concordPath>/channels.json` updated when a channel is created or archived via MCP. */
export function upsertChannelInConfig(concordPath: string, channel: ChannelRecord): void {
  if (!existsSync(concordPath)) return;
  const config = ensureWorkspaceChannelsConfig(concordPath);
  const idx = config.channels.findIndex((c) => c.channel_id === channel.channelId);
  const existing = idx >= 0 ? config.channels[idx] : undefined;
  const nextEntry: ChannelDefinition = {
    channel_id: channel.channelId,
    name: channel.name,
    description: channel.description,
    branch_hint: channel.branchHint,
    status: channel.status,
    ...(existing?.match !== undefined ? { match: existing.match } : {}),
  };
  const channels =
    idx >= 0
      ? config.channels.map((item, i) => (i === idx ? nextEntry : item))
      : [...config.channels, nextEntry];
  writeWorkspaceChannelsConfig(concordPath, { ...config, channels });
}

export interface ChannelMatchContext {
  agentId?: string | null | undefined;
  alias?: string | null | undefined;
  branch?: string | null | undefined;
  taskId?: string | null | undefined;
}

/** Resolve which configured channel matches an agent/task/branch context. */
export function resolveConfiguredChannel(
  config: WorkspaceChannelsConfig,
  ctx: ChannelMatchContext,
): string {
  const agentId = ctx.agentId?.trim() ?? '';
  const alias = ctx.alias?.trim() ?? '';
  const branch = ctx.branch?.trim() ?? '';
  const taskId = ctx.taskId?.trim() ?? '';

  for (const ch of config.channels) {
    if (ch.status === 'archived') continue;
    const m = ch.match;
    if (m === undefined) continue;
    if (agentId !== '' && m.agent_ids?.includes(agentId) === true) return ch.channel_id;
    if (alias !== '' && m.aliases?.includes(alias) === true) return ch.channel_id;
    if (alias !== '' && m.alias_prefixes?.some((p) => alias.startsWith(p)) === true) {
      return ch.channel_id;
    }
    if (branch !== '' && m.branch_prefixes?.some((p) => branch.startsWith(p)) === true) {
      return ch.channel_id;
    }
    if (taskId !== '' && m.task_prefixes?.some((p) => taskId.startsWith(p)) === true) {
      return ch.channel_id;
    }
  }
  return config.default_channel || DEFAULT_CHANNEL_ID;
}
