import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import {
  buildResumeCommand,
  buildWakePrompt,
  classifyWakeFailure,
  DEFAULT_WAKE_TIMEOUT_MS,
  deriveWakeAgentId,
  extractMonitorMessageIds,
  findConcordRepo,
  resolveWakeTimeoutMs,
  shouldEmitJoinAdditionalContext,
  wakeExecutablePath,
  shouldAutoJoinConcord,
} from '../../src/cli/commands/wake.js';
import { HARNESS_CONFIGS } from '../../src/domain/harness-config.js';
import { CONCORD_SERVER_INSTRUCTIONS } from '../../src/install/instructions.js';

describe('concord wake & multi-harness adapters', () => {
  it('finds user-installed CLI executables even with a restricted service PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'concord-wake-path-'));
    try {
      const bin = join(dir, '.local', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'dsh-assign'), '#!/bin/sh\nprintf ok', { mode: 0o755 });
      const result = spawnSync('dsh-assign', [], { env: { PATH: wakeExecutablePath('/usr/bin', dir) }, encoding: 'utf8' });
      expect(result.stdout).toBe('ok');
      expect(result.status).toBe(0);
      expect(wakeExecutablePath('/usr/bin', dir).split(delimiter)[0]).toBe('/usr/bin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('builds provider-specific resume commands for codex, codebuddy, qoder, zcode, and deepseek', () => {
    const codex = buildResumeCommand('codex', 'sid-123', '/repo', '你好');
    expect(codex).toEqual({
      command: 'codex',
      args: ['exec', 'resume', 'sid-123', '你好'],
    });

    const cb = buildResumeCommand('codebuddy', 'sid-cb', '/repo', '你好');
    expect(cb).toEqual({
      command: 'codebuddy',
      args: ['-r', 'sid-cb', '-p', '你好', '--port', '0', '--output-format', 'text'],
    });

    const qoder = buildResumeCommand('qoder', 'sid-q', '/repo', '你好');
    expect(qoder).toEqual({
      command: 'qodercli',
      args: ['--resume', 'sid-q', '-p', '你好', '--output-format', 'text'],
    });

    const zcode = buildResumeCommand('zcode', 'sess-abc123', '/repo', '你好');
    expect(zcode).toEqual({
      command: 'zcode',
      args: ['--resume', 'sess-abc123', '-p', '你好'],
    });

    const dsh = buildResumeCommand('deepseek', 'sid-dsh', '/repo', '你好');
    expect(dsh).toEqual({
      command: 'dsh-assign',
      args: ['-s', 'sid-dsh', '-C', '/repo', '--mode', 'steer', '--no-wait'],
      stdin: '你好',
    });

    const dshQueue = buildResumeCommand('deepseek', 'sid-dsh', '/repo', '你好', { mode: 'queue' });
    expect(dshQueue).toEqual({
      command: 'dsh-assign',
      args: ['-s', 'sid-dsh', '-C', '/repo', '--mode', 'queue', '--no-wait'],
      stdin: '你好',
    });
  });

  it('derives stable agent_id per provider and session, and ignores ~/.dsh/profiles/*', () => {
    const id1 = deriveWakeAgentId('codex', 'session-abc');
    const id2 = deriveWakeAgentId('codex', 'session-abc');
    expect(id1).toBe(id2);
    expect(id1.startsWith('codex:')).toBe(true);

    expect(findConcordRepo(join(homedir(), '.dsh', 'profiles', 'web'))).toBeUndefined();
  });

  it('uses Chinese prompts with set_alias guidance and registers codebuddy/qoder/deepseek/codex', () => {
    const prompt = buildWakePrompt('[concord from codex:1234] 请评审');
    expect(prompt).toContain('中文');
    expect(prompt).toContain('set_alias');

    expect(CONCORD_SERVER_INSTRUCTIONS).toContain('中文');
    expect(CONCORD_SERVER_INSTRUCTIONS).toContain('set_alias');
    expect(CONCORD_SERVER_INSTRUCTIONS).toContain('会话交接');

    expect(HARNESS_CONFIGS.codex.monitor.verified).toBe(true);
    expect(HARNESS_CONFIGS.codebuddy.monitor.verified).toBe(true);
    expect(HARNESS_CONFIGS.qoder.monitor.verified).toBe(true);
    expect(HARNESS_CONFIGS.deepseek.monitor.verified).toBe(true);
    expect(HARNESS_CONFIGS.zcode.monitor.verified).toBe(true);
    expect(HARNESS_CONFIGS.zcode.monitor.command).toContain('--provider zcode');
  });

  it('only auto-joins on explicit opt-in and rejects delegated one-shot tasks', () => {
    expect(shouldAutoJoinConcord('加入 concord')).toBe(true);
    expect(shouldAutoJoinConcord('请帮我接入 Concord 协作')).toBe(true);
    expect(shouldAutoJoinConcord('join concord')).toBe(true);
    expect(shouldAutoJoinConcord('/concord')).toBe(true);

    // Casual mention or delegated one-shot prompt must NOT spawn a zombie watcher
    expect(shouldAutoJoinConcord('帮我看下 concord 的日志')).toBe(false);
    expect(shouldAutoJoinConcord('不要加入 concord')).toBe(false);
    expect(
      shouldAutoJoinConcord(
        '【Leader → 模块开发 (codebuddy:18fb4399) 任务】\n通过 Concord CLI（CONCORD_AGENT_ID=codebuddy:18fb4399）回报',
      ),
    ).toBe(false);
    expect(
      shouldAutoJoinConcord('请接入 concord 后通过 CONCORD_AGENT_ID=codebuddy:18fb4399 回报'),
    ).toBe(false);
  });

  it('resolves wake timeout from CLI, env, or 60-minute default and allows 0 (unlimited)', () => {
    expect(DEFAULT_WAKE_TIMEOUT_MS).toBe(3_600_000);
    expect(resolveWakeTimeoutMs(undefined, undefined)).toBe(3_600_000);
    expect(resolveWakeTimeoutMs(undefined, '1800000')).toBe(1_800_000);
    expect(resolveWakeTimeoutMs('900000', '1800000')).toBe(900_000);
    expect(resolveWakeTimeoutMs('0', '1800000')).toBe(0);
    expect(resolveWakeTimeoutMs('-5', undefined)).toBe(3_600_000);
    expect(resolveWakeTimeoutMs('not-a-number', undefined)).toBe(3_600_000);
  });

  it('extracts reply-expecting message IDs from monitor output and skips no-reply-needed lines', () => {
    const output = [
      '[concord from leader (antigravity:c4105fa5) id=msg-1] 请跑回归测试',
      '[concord from codex:a5732f81 id=msg-2 no-reply-needed] 【系统通知：后台执行超时中断】',
      '[concord from leader (antigravity:c4105fa5) id=msg-1] duplicate id',
      '[concord from 辅助评审家 (codex:a5732f81) id=msg-3] 补充细节',
    ].join('\n');
    expect(extractMonitorMessageIds(output)).toEqual(['msg-1', 'msg-3']);
  });

  it('detects ETIMEDOUT even when child catches SIGTERM and exits with status 0', () => {
    const timedOut = Object.assign(new Error('spawnSync codebuddy ETIMEDOUT'), {
      code: 'ETIMEDOUT',
    });
    expect(
      classifyWakeFailure({ status: 0, signal: null, error: timedOut, stderr: '' }, 3_600_000),
    ).toMatchObject({ kind: 'timeout' });

    expect(
      classifyWakeFailure({ status: null, signal: 'SIGTERM', stderr: '' }, 3_600_000),
    ).toMatchObject({ kind: 'signal' });

    expect(
      classifyWakeFailure({ status: 1, signal: null, stderr: 'boom' }, 3_600_000),
    ).toMatchObject({ kind: 'exit' });

    expect(classifyWakeFailure({ status: 0, signal: null, stderr: '' }, 3_600_000)).toBeUndefined();
  });

  it('emits UserPromptSubmit join additionalContext only on first join or identity change', () => {
    // First join (not opted in yet)
    expect(shouldEmitJoinAdditionalContext(true, false, '', 'codex:abc')).toBe(true);
    // Already opted in with the same agent_id -> suppress duplicate banner
    expect(shouldEmitJoinAdditionalContext(true, true, 'codex:abc', 'codex:abc')).toBe(false);
    // Rebound to a different agent_id -> emit updated identity
    expect(shouldEmitJoinAdditionalContext(true, true, 'codex:old', 'codex:new')).toBe(true);
    // Prompt did not trigger join -> silent
    expect(shouldEmitJoinAdditionalContext(false, false, '', 'codex:abc')).toBe(false);
    expect(shouldEmitJoinAdditionalContext(false, true, 'codex:abc', 'codex:abc')).toBe(false);
  });
});
