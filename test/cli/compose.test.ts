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

  it('supports list, validate, render (including research orgs & dynamic multi-worker), and init', async () => {
    const listed = await invokeCompose(['list', '--kind', 'formations']);
    expect(listed.stdout).toContain('co-scientist');
    expect(listed.stdout).toContain('ai-scientist-v2');
    expect(listed.stdout).toContain('virtual-lab');
    expect(listed.stdout).toContain('dual-review-multi-worker');
    expect(listed.stdout).toContain('worker_*');

    const validated = await invokeCompose(['validate']);
    expect(validated.stdout).toContain('Templates OK');
    expect(validated.stderr).toBe('');

    const singlePrompt = await invokeCompose([
      'render',
      'dual-review-workers-demo',
      '--slot',
      'worker_4=implementer:监控层工位',
      '--slot-files',
      'worker_4=src/module-monitor/index.ts',
      '--bind',
      'worker_4=codex',
      '--only-slot',
      'worker_4',
    ]);
    expect(singlePrompt.stdout).toContain('`alias`: `"监控层工位"`');
    expect(singlePrompt.stdout).toContain('`契约与逻辑一审`');
    expect(singlePrompt.stdout).toContain('`实测与回归二审`');
    expect(singlePrompt.stdout).not.toContain('====================================');

    const outDir = mkdtempSync(join(tmpdir(), 'concord-compose-out-'));
    await invokeCompose(['render', 'co-scientist-demo', '--out-dir', outDir]);
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(outDir, '01-supervisor.md'))).toBe(true);
    expect(existsSync(join(outDir, '04-ranker.md'))).toBe(true);
    const manifestText = readFileSync(join(outDir, 'manifest.json'), 'utf8');
    expect(manifestText).toContain('"formationId": "co-scientist"');

    const initDir = mkdtempSync(join(tmpdir(), 'concord-compose-init-'));
    const initRes = await invokeCompose(['init', '--dir', initDir]);
    expect(initRes.stdout).toContain('Initialized Concord templates');
    expect(existsSync(join(initDir, 'roles', 'domain-specialist.md'))).toBe(true);
    expect(existsSync(join(initDir, 'recipes', 'custom-session.yaml'))).toBe(true);
  });
});
