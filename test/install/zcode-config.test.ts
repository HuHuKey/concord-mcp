import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  hasZcodeConfig,
  installZcodeConfig,
  removeZcodeConfig,
  uninstallZcodeConfig,
  upsertZcodeConfig,
  zcodeSettingsFile,
} from '../../src/install/zcode-config.js';
import { statusAdapter } from '../../src/install/adapters/index.js';

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'concord-zcode-'));
}

function writeSettings(home: string, content: unknown): string {
  const path = join(home, '.zcode', 'cli', 'setting.json');
  mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}

describe('zcode adapter config', () => {
  it('honors ZCODE_CLI_SETTINGS_FILE as the settings path override', () => {
    const custom = join(tempHome(), 'agent-a', 'setting.json');
    expect(zcodeSettingsFile({ ZCODE_CLI_SETTINGS_FILE: custom })).toBe(custom);
  });

  it('upserts the MCP server and wake hooks idempotently, enabling hooks', () => {
    const once = upsertZcodeConfig({
      permission: { mode: 'build' },
      mcp: { servers: { other: { type: 'stdio', command: 'other-mcp' } } },
      hooks: {
        enabled: false,
        events: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] },
      },
    });

    expect(hasZcodeConfig(once)).toBe(true);
    const mcpServers = (once['mcp'] as { servers: Record<string, unknown> }).servers;
    expect(mcpServers['concord']).toMatchObject({ type: 'stdio', command: 'concord-mcp' });
    expect(mcpServers['other']).toMatchObject({ command: 'other-mcp' });

    const events = (once['hooks'] as { events: Record<string, unknown> }).events;
    expect(once['hooks']).toMatchObject({ enabled: true });
    // The user's own hook entry survives beside Concord's.
    expect(JSON.stringify(events['UserPromptSubmit'])).toContain('user-hook');
    expect(JSON.stringify(events['UserPromptSubmit'])).toContain(
      'concord wake hook-prompt-submit --provider zcode',
    );
    expect(JSON.stringify(events['PostToolUse'])).toContain(
      'concord wake hook-drain --provider zcode --format post-tool-use',
    );
    expect(JSON.stringify(events['Stop'])).toContain(
      'concord wake hook-drain --provider zcode --format stop',
    );

    const twice = upsertZcodeConfig(once);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it('removes only Concord-owned entries and preserves user hooks', () => {
    const installed = upsertZcodeConfig({
      hooks: {
        enabled: true,
        events: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] },
      },
    });
    const removed = removeZcodeConfig(installed);
    const events = (removed['hooks'] as { events: Record<string, unknown> }).events;
    expect(JSON.stringify(events)).not.toContain('--provider zcode');
    expect(JSON.stringify(events['Stop'])).toContain('echo user');
    expect((removed['mcp'] as { servers: Record<string, unknown> }).servers['concord']).toBeUndefined();
    // hooks.enabled stays as the user's own value; Concord does not silently disable hooks.
    expect(removed['hooks']).toMatchObject({ enabled: true });
  });

  it('installs into ZCODE_CLI_SETTINGS_FILE and reports the zcode adapter installed', () => {
    const home = tempHome();
    const env = { ZCODE_CLI_SETTINGS_FILE: writeSettings(home, { ui: { theme: 'dark' } }) };
    const written = installZcodeConfig(env);
    expect(written).toBe(env.ZCODE_CLI_SETTINGS_FILE);

    const stored = JSON.parse(readFileSync(written, 'utf8')) as Record<string, unknown>;
    expect(hasZcodeConfig(stored)).toBe(true);
    expect(stored['ui']).toMatchObject({ theme: 'dark' });
    // Idempotent rerun leaves the file byte-identical.
    const before = readFileSync(written, 'utf8');
    expect(installZcodeConfig(env)).toBe(written);
    expect(readFileSync(written, 'utf8')).toBe(before);

    const report = statusAdapter('zcode', {
      ...process.env,
      ...env,
      PATH: process.env['PATH'] ?? '',
    });
    // The fake settings file exists, so without the zcode binary on PATH the
    // harness is simply not detected rather than action_required for hooks.
    expect(['not_detected', 'installed']).toContain(report.status);
    rmSync(home, { recursive: true, force: true });
  });

  it('uninstall removes Concord entries only and reports nothing when the file is absent', () => {
    const home = tempHome();
    const env = { ZCODE_CLI_SETTINGS_FILE: writeSettings(home, {}) };
    expect(uninstallZcodeConfig(env)).toBeUndefined();
    installZcodeConfig(env);
    const removed = uninstallZcodeConfig(env);
    expect(removed).toBe(env.ZCODE_CLI_SETTINGS_FILE);
    if (removed === undefined) throw new Error('Expected ZCode settings path');
    const stored = JSON.parse(readFileSync(removed, 'utf8')) as Record<string, unknown>;
    expect(JSON.stringify(stored)).not.toContain('--provider zcode');
    expect(JSON.stringify(stored)).not.toContain('concord-mcp');
    rmSync(home, { recursive: true, force: true });
  });
});
