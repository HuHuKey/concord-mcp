import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from '@commander-js/extra-typings';
import { describe, expect, it } from 'vitest';

import {
  parseAcpBindings,
  parseSlotAssignments,
  parseSlotFileAssignments,
  registerComposeCommand,
} from '../../src/cli/commands/compose.js';
import type { RecipeSlotBinding } from '../../src/templates/index.js';

async function invokeCompose(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };

  try {
    const program = new Command();
    registerComposeCommand(program);
    await program.parseAsync(['compose', ...args], { from: 'user' });
  } finally {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  }

  return {
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
  };
}

describe('concord compose CLI', () => {
  it('parses --slot, --bind, and --slot-files flags into structured slot overrides', () => {
    const map: Record<string, RecipeSlotBinding> = {};
    parseSlotAssignments(['critic=skeptic:严格审稿', 'proposer=proposer'], map);
    parseAcpBindings(['critic=deepseek', 'proposer=codex'], map);
    parseSlotFileAssignments(['worker_a=src/a.ts, test/a.test.ts'], map);

    expect(map['critic']).toEqual({
      role: 'skeptic',
      alias: '严格审稿',
      acp: 'deepseek',
    });
    expect(map['proposer']).toEqual({
      role: 'proposer',
      acp: 'codex',
    });
    expect(map['worker_a']).toEqual({
      expected_files: ['src/a.ts', 'test/a.test.ts'],
    });
  });

  it('supports list, validate, render (--only-slot & --out-dir), and init subcommands', async () => {
    const listed = await invokeCompose(['list', '--kind', 'formations']);
    expect(listed.stdout).toContain('panel-debate');
    expect(listed.stdout).toContain('hub-spoke');
    expect(listed.stdout).toContain('relay-pipeline');
    expect(listed.stdout).toContain('peer-council');

    const validated = await invokeCompose(['validate']);
    expect(validated.stdout).toContain('Templates OK');
    expect(validated.stderr).toBe('');

    const singlePrompt = await invokeCompose([
      'render',
      'debate-demo',
      '--topic-title',
      '强化学习奖励函数整形研讨',
      '--bind',
      'critic=qoder',
      '--only-slot',
      'critic',
    ]);
    expect(singlePrompt.stdout).toContain('强化学习奖励函数整形研讨');
    expect(singlePrompt.stdout).toContain('`alias`: `"红队挑刺"`');
    expect(singlePrompt.stdout).not.toContain('====================================');

    const outDir = mkdtempSync(join(tmpdir(), 'concord-compose-out-'));
    await invokeCompose(['render', 'delivery-demo', '--out-dir', outDir]);
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(outDir, '01-lead.md'))).toBe(true);
    expect(existsSync(join(outDir, '02-worker_a.md'))).toBe(true);
    const manifestText = readFileSync(join(outDir, 'manifest.json'), 'utf8');
    expect(manifestText).toContain('"formationId": "hub-spoke"');

    const initDir = mkdtempSync(join(tmpdir(), 'concord-compose-init-'));
    const initRes = await invokeCompose(['init', '--dir', initDir]);
    expect(initRes.stdout).toContain('Initialized Concord templates');
    expect(existsSync(join(initDir, 'roles', 'domain-specialist.md'))).toBe(true);
    expect(existsSync(join(initDir, 'recipes', 'custom-session.yaml'))).toBe(true);
  });
});
