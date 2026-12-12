import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import { AGENT_KIND_ENV, CONCORD_SERVER_COMMAND } from './mcp-config.js';
import { isRecord, readJsonObject } from './cursor-hooks.js';

/**
 * ZCode reads its user settings from `setting.json`. `ZCODE_CLI_SETTINGS_FILE`
 * is ZCode's documented override for hosts that isolate a per-agent settings
 * file, so Concord honors it both because ZCode itself does and because it
 * lets tests target a temp directory.
 */
export function zcodeSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['ZCODE_CLI_SETTINGS_FILE'];
  return configured !== undefined && configured.trim() !== ''
    ? configured.trim()
    : join(userHome(env), '.zcode', 'cli', 'setting.json');
}

/** Concord's MCP server entry, as ZCode's `mcp.servers` stdio shape. */
function concordServerEntry(): Record<string, unknown> {
  return {
    type: 'stdio',
    command: CONCORD_SERVER_COMMAND,
    args: [],
    env: { [AGENT_KIND_ENV]: 'zcode' },
  };
}

/** Whether an entry is Concord's own server row (the one this module wrote). */
function isConcordServerEntry(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    entry['type'] === 'stdio' &&
    entry['command'] === CONCORD_SERVER_COMMAND &&
    isRecord(entry['env']) &&
    entry['env'][AGENT_KIND_ENV] === 'zcode'
  );
}

/** The three hooks Concord needs, one per lifecycle event ZCode shares with Claude Code. */
const CONCORD_HOOKS = [
  { event: 'UserPromptSubmit', command: 'concord wake hook-prompt-submit --provider zcode' },
  { event: 'PostToolUse', command: 'concord wake hook-drain --provider zcode --format post-tool-use' },
  { event: 'Stop', command: 'concord wake hook-drain --provider zcode --format stop' },
] as const;

/**
 * Remove only the entries whose command belongs to this module, leaving any
 * user hook entries in the same event untouched.
 */
function prunedHookGroup(entries: unknown, event: string): unknown {
  if (!Array.isArray(entries)) return entries;
  const eventCommands: string[] = CONCORD_HOOKS.filter(({ event: own }) => own === event).map(
    ({ command }) => command,
  );
  const kept = entries.filter((group) => {
    if (!isRecord(group) || !Array.isArray(group['hooks'])) return true;
    return !group['hooks'].some(
      (hook) => isRecord(hook) && eventCommands.includes(hook['command'] as string),
    );
  });
  return kept;
}

/** Whether the settings file already carries both the server entry and every hook. */
export function hasZcodeConfig(existing: Record<string, unknown>): boolean {
  const mcp = existing['mcp'];
  const servers = isRecord(mcp) ? mcp['servers'] : undefined;
  const serverInstalled =
    isRecord(servers) && isRecord(servers['concord']) && isConcordServerEntry(servers['concord']);
  if (!serverInstalled) return false;

  const hooks = existing['hooks'];
  if (!isRecord(hooks) || hooks['enabled'] !== true) return false;
  const events = isRecord(hooks['events']) ? hooks['events'] : undefined;
  if (events === undefined) return false;
  return CONCORD_HOOKS.every(({ event, command }) => {
    const groups = events[event];
    return (
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          isRecord(group) &&
          Array.isArray(group['hooks']) &&
          group['hooks'].some((hook) => isRecord(hook) && hook['command'] === command),
      )
    );
  });
}

/**
 * Idempotently merge Concord's MCP server and lifecycle hooks into ZCode's
 * user settings, enabling the hooks feature and preserving everything else.
 */
export function upsertZcodeConfig(existing: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };

  const mcp = isRecord(next['mcp']) ? next['mcp'] : {};
  const servers = isRecord(mcp['servers']) ? mcp['servers'] : {};
  next['mcp'] = { ...mcp, servers: { ...servers, concord: concordServerEntry() } };

  const hooks = isRecord(next['hooks']) ? next['hooks'] : {};
  const events = isRecord(hooks['events']) ? hooks['events'] : {};
  const mergedEvents: Record<string, unknown> = { ...events };
  for (const { event, command } of CONCORD_HOOKS) {
    const groups = Array.isArray(mergedEvents[event]) ? [...(mergedEvents[event] as unknown[])] : [];
    const alreadyListed = groups.some(
      (group) =>
        isRecord(group) &&
        Array.isArray(group['hooks']) &&
        group['hooks'].some((hook) => isRecord(hook) && hook['command'] === command),
    );
    if (!alreadyListed) {
      groups.push({ hooks: [{ type: 'command', command }] });
    }
    mergedEvents[event] = groups;
  }
  next['hooks'] = { ...hooks, enabled: true, events: mergedEvents };
  return next;
}

/** Remove Concord's server entry and hook entries while preserving the rest. */
export function removeZcodeConfig(existing: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };

  const mcp = isRecord(next['mcp']) ? next['mcp'] : undefined;
  if (mcp !== undefined) {
    const servers = isRecord(mcp['servers']) ? mcp['servers'] : undefined;
    if (servers !== undefined && isConcordServerEntry(servers['concord'])) {
      const { concord: _removed, ...rest } = servers;
      next['mcp'] = { ...mcp, servers: rest };
    }
  }

  const hooks = isRecord(next['hooks']) ? next['hooks'] : undefined;
  if (hooks !== undefined) {
    const events = isRecord(hooks['events']) ? hooks['events'] : undefined;
    if (events !== undefined) {
      const pruned: Record<string, unknown> = {};
      for (const [event, entries] of Object.entries(events)) {
        pruned[event] = prunedHookGroup(entries, event);
      }
      next['hooks'] = { ...hooks, events: pruned };
    }
  }
  return next;
}

/** Write Concord's entries into ZCode's settings file. Returns the path written. */
export function installZcodeConfig(env: NodeJS.ProcessEnv = process.env): string {
  const fullPath = zcodeSettingsFile(env);
  const existing = readJsonObject(fullPath);
  if (hasZcodeConfig(existing)) return fullPath;
  const updated = upsertZcodeConfig(existing);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `${JSON.stringify(updated, null, 2)}\n`);
  return fullPath;
}

/** Remove only Concord-owned entries; a file without any stays untouched. */
export function uninstallZcodeConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fullPath = zcodeSettingsFile(env);
  if (!existsSync(fullPath)) return undefined;
  const existing = readJsonObject(fullPath);
  const updated = removeZcodeConfig(existing);
  if (JSON.stringify(updated) === JSON.stringify(existing)) return undefined;
  writeFileSync(fullPath, `${JSON.stringify(updated, null, 2)}\n`);
  return fullPath;
}
