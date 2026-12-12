import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { installDeepseekAdapter, statusDeepseek } from '../../src/install/adapters/deepseek.js';
import {
  DEEPSEEK_PROFILE_DIR_GUARD,
  deepseekConfigPath,
  hasDeepseekConfig,
  hasDeepseekHooksPlugin,
  hasUnguardedLegacyDeepseekConfig,
  upsertDeepseekConfig,
} from '../../src/install/deepseek-config.js';
import { isDshProfileDir } from '../../src/workspaces/store.js';

function evalGuard(cwd: string, env: Record<string, string | undefined> = {}): boolean {
  return Boolean(runInNewContext(DEEPSEEK_PROFILE_DIR_GUARD, { process: { cwd: () => cwd, env } }));
}

describe('DeepSeek profile-directory MCP injection guard', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('disables home-level root concord-mcp inside ~/.dsh/profiles/* and $DSH_HOME/profiles/* while keeping project dirs active', () => {
    const installed = upsertDeepseekConfig('');
    expect(installed).toContain('disabled: !!js');
    expect(hasDeepseekConfig(installed)).toBe(true);

    expect(evalGuard('/home/hqj/.dsh/profiles/web')).toBe(true);
    expect(evalGuard('/home/hqj/.dsh/profiles')).toBe(true);
    expect(evalGuard('C:\\Users\\dev\\.dsh\\profiles\\web')).toBe(true);
    expect(evalGuard('/opt/custom-dsh/profiles/prod', { DSH_HOME: '/opt/custom-dsh' })).toBe(true);
    expect(
      evalGuard('/home/hqj/custom-dsh/profiles/web', {
        DSH_HOME: '~/custom-dsh',
        HOME: '/home/hqj',
      }),
    ).toBe(true);
    expect(
      isDshProfileDir('/opt/custom-dsh/profiles/prod', '/home/hqj', { DSH_HOME: '/opt/custom-dsh' }),
    ).toBe(true);

    expect(evalGuard('/home/hqj/StockPrediction')).toBe(false);
    expect(evalGuard('/home/hqj/Agent-tools')).toBe(false);
    expect(evalGuard('/opt/custom-dsh/projects/app', { DSH_HOME: '/opt/custom-dsh' })).toBe(false);
  });

  it('upgrades a legacy unguarded ~/.dsh/cordis.patch.yml managed row in place', () => {
    const legacy = `- insert:
    - id: concord-mcp # Managed by Concord MCP.
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: concord
        transport: stdio
        command: concord-mcp
        cwd: !!js process.cwd()
        env:
          CONCORD_AGENT_KIND: deepseek
          CONCORD_REPO_ROOT: !!js process.cwd()
`;
    const upgraded = upsertDeepseekConfig(legacy);
    expect(upgraded).not.toBe(legacy);
    expect(upgraded).toContain('disabled: !!js');
    expect(hasDeepseekConfig(upgraded)).toBe(true);
    // Second run is idempotent
    expect(upsertDeepseekConfig(upgraded)).toBe(upgraded);
  });

  it('recognizes per-session dsh-concord-hooks in profiles and avoids injecting a root concord-mcp', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-hooks-profile-'));
    dirs.push(home);
    const env = { HOME: home };
    const webProfileDir = join(home, '.dsh', 'profiles', 'web');
    mkdirSync(webProfileDir, { recursive: true });
    writeFileSync(
      join(webProfileDir, 'cordis.patch.yml'),
      `- insert:\n    - id: dsh-concord-hooks\n      name: dsh-concord-hooks\n      config:\n        concordBin: /usr/bin/concord\n`,
    );

    expect(hasDeepseekHooksPlugin(env)).toBe(true);
    expect(statusDeepseek('/bin/dsh', env)).toMatchObject({
      harness: 'deepseek',
      status: 'installed',
      capabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    });

    // Installing adapter must NOT create a new home-level root concord-mcp when hooks plugin exists
    installDeepseekAdapter(env);
    expect(existsSync(deepseekConfigPath(env))).toBe(false);

    // If a legacy unguarded home-level cordis.patch.yml ALREADY existed, installDeepseekAdapter guards it
    const legacy = `- insert:
    - id: concord-mcp # Managed by Concord MCP.
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: concord
        transport: stdio
        command: concord-mcp
        cwd: !!js process.cwd()
        env:
          CONCORD_AGENT_KIND: deepseek
          CONCORD_REPO_ROOT: !!js process.cwd()
`;
    writeFileSync(deepseekConfigPath(env), legacy);
    expect(hasUnguardedLegacyDeepseekConfig(legacy)).toBe(true);
    expect(statusDeepseek('/bin/dsh', env)).toMatchObject({
      harness: 'deepseek',
      status: 'action_required',
    });
    installDeepseekAdapter(env);
    const afterUpgrade = readFileSync(deepseekConfigPath(env), 'utf8');
    expect(afterUpgrade).toContain('disabled: !!js');
    expect(hasUnguardedLegacyDeepseekConfig(afterUpgrade)).toBe(false);
    expect(statusDeepseek('/bin/dsh', env)).toMatchObject({
      harness: 'deepseek',
      status: 'installed',
      capabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    });
  });

  it('validates generated cordis.patch.yml against the real installed @deepseek-ai/dsh-app-boot loader when present', async () => {
    const bootPath = join(
      homedir(),
      '.dsh',
      'profiles',
      'web',
      'node_modules',
      '@deepseek-ai',
      'dsh-app-boot',
      'lib',
      'index.js',
    );
    if (!existsSync(bootPath)) return;

    const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-validate-'));
    dirs.push(dir);
    const patchFile = join(dir, 'cordis.patch.yml');
    writeFileSync(patchFile, upsertDeepseekConfig(''), 'utf8');

    const bootModule: unknown = await import(pathToFileURL(bootPath).href);
    const loader = z
      .object({
        loadOptionalPatches: z.function({
          input: [z.string(), z.string()],
          output: z.unknown(),
        }),
      })
      .parse(bootModule);
    const parsed = z
      .array(
        z.object({
          insert: z.array(
            z.object({
              id: z.string(),
              disabled: z.object({ __jsExpr: z.string() }),
            }),
          ),
        }),
      )
      .parse(loader.loadOptionalPatches('dsh', patchFile));
    expect(parsed[0]?.insert[0]?.id).toBe('concord-mcp');
    const expr = parsed[0]?.insert[0]?.disabled.__jsExpr ?? '';
    expect(expr).toContain('profiles');
  });
});
