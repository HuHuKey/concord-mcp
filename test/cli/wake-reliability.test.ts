import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildResumeCommand,
  buildWakeChildEnv,
  classifyWakeFailure,
  extractAllMonitorMessageIds,
  extractErrorSnippet,
  findCodexHomeForSession,
  findConcordRepo,
  heartbeatWakeReceiver,
  markWakeMessagesRead,
  requeueFailedWakeMessages,
  resolveDeepseekWakeMode,
  sessionIdentityBinding,
  stopWatchersForAgent,
} from '../../src/cli/commands/wake.js';
import { openRepositories } from '../../src/db/index.js';
import { sessionForAgent, sessionIdentity } from '../../src/db/session-identity.js';
import { assertCanCreateLocalStore } from '../../src/workspaces/store.js';

describe('wake reliability fixes (Codex & DSH resume, conflict requeue, durable binding)', () => {
  it('supports codex --all + stdin + --remote and deepseek --mode steer without breaking defaults', () => {
    const codexOpt = buildResumeCommand('codex', 'sid-1', '/repo', '请处理任务', {
      allSessions: true,
      useStdin: true,
      remoteUrl: 'ws://127.0.0.1:4321',
    });
    expect(codexOpt).toEqual({
      command: 'codex',
      args: ['exec', 'resume', '--all', '--remote', 'ws://127.0.0.1:4321', 'sid-1', '-'],
      stdin: '请处理任务',
    });

    const dshSteer = buildResumeCommand('deepseek', 'session-1', '/repo', '立即纠偏', {
      mode: 'steer',
    });
    expect(dshSteer).toEqual({
      command: 'dsh-assign',
      args: ['-s', 'session-1', '-C', '/repo', '--mode', 'steer', '--no-wait'],
      stdin: '立即纠偏',
    });
  });

  it('scrubs stale parent Codex session env vars and preserves explicit CODEX_HOME', () => {
    const env = buildWakeChildEnv({
      provider: 'codex',
      agentId: 'codex:target1',
      repoRoot: '/repo',
      codexHome: '/home/test/.codex-personal',
      baseEnv: {
        PATH: '/usr/bin',
        CODEX_THREAD_ID: 'stale-parent-thread',
        CODEX_SESSION_ID: 'stale-parent-session',
        CODEX_TOOL_CALL_ID: 'exec-stale',
        CODEX_CI: '1',
      },
    });
    expect(env['CODEX_THREAD_ID']).toBeUndefined();
    expect(env['CODEX_SESSION_ID']).toBeUndefined();
    expect(env['CODEX_TOOL_CALL_ID']).toBeUndefined();
    expect(env['CODEX_CI']).toBeUndefined();
    expect(env['CODEX_HOME']).toBe('/home/test/.codex-personal');
    expect(env['CONCORD_WAKE_TURN']).toBe('1');
    expect(env['CONCORD_AGENT_ID']).toBe('codex:target1');
  });

  it('discovers session rollouts across multi-profile CODEX_HOME directories', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'codex-home-probe-'));
    try {
      const targetDir = join(fakeHome, '.codex-personal', 'sessions', '2026', '12', '12');
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(
        join(targetDir, 'rollout-2026-12-12-01a25ff7-0c38-7e73-b99b-458f2b943949.jsonl'),
        '{}\n',
      );
      const found = findCodexHomeForSession('01a25ff7-0c38-7e73-b99b-458f2b943949', fakeHome);
      expect(found).toBe(join(fakeHome, '.codex-personal'));
      expect(findCodexHomeForSession('does-not-exist-uuid', fakeHome)).toBeUndefined();
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('classifies Codex active-writer conflicts, session-not-found, and transient errors accurately', () => {
    const conflict = classifyWakeFailure(
      {
        status: 1,
        signal: null,
        stderr:
          '2026-12-10T12:42:28Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread 01a25ff7 already has an active writer',
      },
      3_600_000,
    );
    expect(conflict).toMatchObject({ kind: 'exit', recoverable: true, conflict: true });

    const missing = classifyWakeFailure(
      { status: 1, signal: null, stderr: 'Error: no recorded session found for 01a25ff7' },
      3_600_000,
    );
    expect(missing).toMatchObject({ kind: 'exit', sessionNotFound: true, recoverable: false });

    const enoent = classifyWakeFailure(
      {
        status: null,
        signal: null,
        error: Object.assign(new Error('spawnSync dsh-assign ENOENT'), { code: 'ENOENT' }),
      },
      3_600_000,
    );
    expect(enoent).toMatchObject({ kind: 'error', recoverable: true });

    const modelTimeout = classifyWakeFailure(
      {
        status: 1,
        signal: null,
        stderr: 'ERROR codex_models_manager::manager: failed to refresh available models: request timed out',
      },
      3_600_000,
    );
    expect(modelTimeout).toMatchObject({ kind: 'exit', recoverable: true });
  });

  it('extracts all monitor message ids and requeues failed wake deliveries back to sent', () => {
    const output = [
      '[concord from leader (deepseek:coord) id=msg-1] 请检查',
      '[concord from leader (deepseek:coord) id=msg-2 no-reply-needed] 通知',
    ].join('\n');
    expect(extractAllMonitorMessageIds(output)).toEqual(['msg-1', 'msg-2']);

    const repo = mkdtempSync(join(tmpdir(), 'wake-requeue-'));
    try {
      mkdirSync(join(repo, '.concord'), { recursive: true });
      const repos = openRepositories(join(repo, '.concord', 'concord.db'));
      repos.agents.upsert({ agentId: 'deepseek:coord', kind: 'deepseek' });
      repos.agents.upsert({ agentId: 'codex:worker', kind: 'codex' });
      repos.agentMessages.create({
        messageId: 'msg-1',
        senderAgentId: 'deepseek:coord',
        recipientAgentId: 'codex:worker',
        content: '请检查',
        taskId: null,
        replyToMessageId: null,
        expectsReply: true,
        idempotencyKey: 'k1',
      });
      repos.agentMessages.create({
        messageId: 'msg-2',
        senderAgentId: 'deepseek:coord',
        recipientAgentId: 'codex:worker',
        content: '通知',
        taskId: null,
        replyToMessageId: null,
        expectsReply: false,
        idempotencyKey: 'k2',
      });
      // Simulate `inbox watch --once` claiming both messages before wake command failed.
      repos.agentMessages.claimPendingForRecipient('codex:worker', 'codex', { via: 'monitor' });
      // Mark msg-2 read already — requeue must NOT undo read messages.
      repos.agentMessages.markRead('codex:worker', null, ['msg-2'], 'prompt');
      repos.db.close();

      const count = requeueFailedWakeMessages(
        repo,
        'codex:worker',
        ['msg-1', 'msg-2'],
        'codex_active_writer',
      );
      expect(count).toBe(1);

      const after = openRepositories(join(repo, '.concord', 'concord.db'));
      try {
        expect(after.agentMessages.get('msg-1')?.status).toBe('sent');
        expect(after.agentMessages.get('msg-2')?.status).toBe('read');
        const events = after.agentMessages.listEvents('msg-1');
        expect(events.at(-1)).toMatchObject({ event: 'requeued', detail: 'codex_active_writer' });
      } finally {
        after.db.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('binds custom CONCORD_AGENT_ID for Codex sessions via hooks and supports reverse lookup + rebind', () => {
    const repo = mkdtempSync(join(tmpdir(), 'codex-binding-'));
    try {
      mkdirSync(join(repo, '.concord'), { recursive: true });
      const repos = openRepositories(join(repo, '.concord', 'concord.db'));
      repos.agents.upsert({ agentId: 'deepseek:coord', kind: 'deepseek' });
      repos.agents.upsert({ agentId: 'codex:sp-tp-density', kind: 'codex' });
      repos.agentMessages.create({
        messageId: 'codex-custom-msg',
        senderAgentId: 'deepseek:coord',
        recipientAgentId: 'codex:sp-tp-density',
        content: '给自定义 Codex ID 的消息',
        taskId: null,
        replyToMessageId: null,
        expectsReply: true,
        idempotencyKey: 'ck1',
      });
      repos.db.close();

      const cli = resolve('dist/cli/index.js');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CONCORD_REPO_ROOT: repo,
        CONCORD_AGENT_ID: 'codex:sp-tp-density',
        CONCORD_NO_AUTO_WATCH: '1',
        CONCORD_TELEMETRY_DISABLED: '1',
        CONCORD_NO_UPDATE_CHECK: '1',
        HOME: repo,
      };

      // hook-prompt-submit MUST NOT bail out when CONCORD_AGENT_ID is set!
      const submitRes = spawnSync(
        process.execPath,
        [cli, '-C', repo, 'wake', 'hook-prompt-submit', '--provider', 'codex'],
        {
          cwd: repo,
          env,
          encoding: 'utf8',
          input: JSON.stringify({
            session_id: '01a265da-test-session',
            cwd: repo,
            prompt: '加入 concord',
          }),
          timeout: 15_000,
        },
      );
      expect(submitRes.status, submitRes.stderr).toBe(0);
      expect(submitRes.stdout).toContain('codex:sp-tp-density');
      expect(
        readFileSync(join(repo, '.concord', 'wake', 'codex-01a265da-test-session.opted-in'), 'utf8').trim(),
      ).toBe('codex:sp-tp-density');

      // Stop the spawned watcher cleanly, then enqueue a message to verify --if-session-bound drain.
      spawnSync(
        process.execPath,
        [cli, '-C', repo, 'wake', 'stop', '--provider', 'codex', '--session', '01a265da-test-session'],
        { cwd: repo, env, encoding: 'utf8', timeout: 15_000 },
      );

      // Verify durable binding in DB persists even after marker removal & drains via --if-session-bound.
      const dbCheck = openRepositories(join(repo, '.concord', 'concord.db'));
      try {
        expect(sessionIdentity(dbCheck.db, dbCheck.project, 'codex', '01a265da-test-session')).toBe(
          'codex:sp-tp-density',
        );
        expect(sessionForAgent(dbCheck.db, dbCheck.project, 'codex', 'codex:sp-tp-density')).toBe(
          '01a265da-test-session',
        );
        dbCheck.agentMessages.create({
          messageId: 'codex-custom-msg-after-stop',
          senderAgentId: 'deepseek:coord',
          recipientAgentId: 'codex:sp-tp-density',
          content: '停止监听后通过持久绑定拉取的消息',
          taskId: null,
          replyToMessageId: null,
          expectsReply: true,
          idempotencyKey: 'ck2',
        });
      } finally {
        dbCheck.db.close();
      }

      const envNoAgent = { ...env };
      delete envNoAgent['CONCORD_AGENT_ID'];
      const drainRes = spawnSync(
        process.execPath,
        [
          cli,
          '-C',
          repo,
          'inbox',
          'drain',
          '--from-hook',
          '--if-session-bound',
          '--provider',
          'codex',
          '--format',
          'post-tool-use',
        ],
        {
          cwd: repo,
          env: envNoAgent,
          encoding: 'utf8',
          input: JSON.stringify({ session_id: '01a265da-test-session', cwd: repo }),
          timeout: 15_000,
        },
      );
      expect(drainRes.status, drainRes.stderr).toBe(0);
      expect(drainRes.stdout).toContain('codex-custom-msg-after-stop');

      // Rebind to another identity cleanly via sessionIdentityBinding({ rebind: true })
      expect(
        sessionIdentityBinding(repo, 'codex', '01a265da-test-session', 'codex:rebound-id', {
          rebind: true,
        }),
      ).toBe('codex:rebound-id');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('resolves DSH steer vs queue wake mode from cloud_steer events, marks wake read receipts, and extends receiver lease', () => {
    const repo = mkdtempSync(join(tmpdir(), 'wake-steer-mode-'));
    try {
      mkdirSync(join(repo, '.concord'), { recursive: true });
      const repos = openRepositories(join(repo, '.concord', 'concord.db'));
      repos.agents.upsert({ agentId: 'cloud:planner', kind: 'cloud' });
      repos.agents.upsert({ agentId: 'deepseek:worker', kind: 'deepseek' });
      repos.agentEndpoints.upsert({
        endpointId: 'ep-dsh',
        agentId: 'deepseek:worker',
        provider: 'deepseek',
        transport: 'pull',
        capabilities: ['pull', 'steer', 'busy', 'idle'],
        address: 'pull:deepseek:worker',
        credentialHash: 'hash',
        status: 'connected',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      repos.agentMessages.create({
        messageId: 'm-steer',
        senderAgentId: 'cloud:planner',
        recipientAgentId: 'deepseek:worker',
        taskId: null,
        replyToMessageId: null,
        content: '立刻切换方案',
        expectsReply: true,
        idempotencyKey: 'k-steer',
      });
      repos.agentMessages.create({
        messageId: 'm-queue',
        senderAgentId: 'cloud:planner',
        recipientAgentId: 'deepseek:worker',
        taskId: null,
        replyToMessageId: null,
        content: '排队指令',
        expectsReply: true,
        idempotencyKey: 'k-queue',
      });
      repos.events.record({
        taskId: null,
        channelId: 'general',
        tool: 'cloud_steer',
        status: 'success',
        detail: JSON.stringify({ message_id: 'm-steer', mode: 'steer' }),
      });
      repos.events.record({
        taskId: null,
        channelId: 'general',
        tool: 'cloud_steer',
        status: 'success',
        detail: JSON.stringify({ message_id: 'm-queue', mode: 'queue' }),
      });
      repos.agentMessages.claimPendingForRecipient('deepseek:worker', 'deepseek', {
        via: 'monitor',
      });
      repos.db.close();

      expect(resolveDeepseekWakeMode(repo, ['m-steer'])).toBe('steer');
      expect(resolveDeepseekWakeMode(repo, ['m-queue'])).toBe('queue');
      expect(resolveDeepseekWakeMode(repo, ['m-queue', 'm-steer'])).toBe('steer');
      expect(resolveDeepseekWakeMode(repo, ['m-other'])).toBe('queue');

      expect(markWakeMessagesRead(repo, 'deepseek:worker', ['m-steer'])).toBe(1);
      heartbeatWakeReceiver(repo, 'deepseek:worker', 45_000);

      const after = openRepositories(join(repo, '.concord', 'concord.db'));
      try {
        expect(after.agentMessages.get('m-steer')?.status).toBe('read');
        expect(after.agentMessages.get('m-queue')?.status).toBe('delivered');
        const ep = after.agentEndpoints.getByAgent('deepseek:worker');
        expect(ep?.receiverExpiresAt).not.toBeNull();
        expect(Date.parse(ep?.receiverExpiresAt ?? '0')).toBeGreaterThan(Date.now() + 30_000);
      } finally {
        after.db.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('extracts tail diagnostic errors past Codex banners, stops findConcordRepo before $HOME, and guards DSH profile store creation', () => {
    const longBannerWithError = [
      'OpenAI Codex v0.174.0',
      '--------',
      'workdir: /home/hqj/StockPrediction',
      'model: gpt-6.2-sol',
      'provider: openai',
      'approval: never',
      'sandbox: danger-full-access',
      'x'.repeat(350),
      '2026-12-12T10:00:00Z ERROR codex_core::session: thread-store conflict: thread abc already has an active writer',
    ].join('\n');
    const snippet = extractErrorSnippet(longBannerWithError, 200);
    expect(snippet).toContain('thread-store conflict');

    const fakeHome = mkdtempSync(join(tmpdir(), 'concord-home-guard-'));
    try {
      mkdirSync(join(fakeHome, '.concord'), { recursive: true });
      writeFileSync(join(fakeHome, '.concord', 'concord.db'), '');
      const unrelated = join(fakeHome, 'unrelated-project');
      mkdirSync(unrelated, { recursive: true });
      // Must NOT walk up into $HOME/.concord!
      expect(findConcordRepo(unrelated, fakeHome)).toBeUndefined();

      // Empty .concord/ without concord.db must NOT be mistaken for an initialized repo.
      const emptyDir = join(fakeHome, 'empty-concord');
      mkdirSync(join(emptyDir, '.concord'), { recursive: true });
      expect(findConcordRepo(emptyDir, fakeHome)).toBeUndefined();

      // stopWatchersForAgent must also clean up watchers tracked only in .meta.json (no .opted-in).
      const realRepo = join(fakeHome, 'real-repo');
      mkdirSync(join(realRepo, '.concord', 'wake'), { recursive: true });
      writeFileSync(join(realRepo, '.concord', 'concord.db'), '');
      writeFileSync(
        join(realRepo, '.concord', 'wake', 'codex-sid-meta.meta.json'),
        JSON.stringify({ agentId: 'codex:meta-only' }),
      );
      expect(stopWatchersForAgent(realRepo, 'codex:meta-only')).toBe(0);
      expect(() =>
        readFileSync(join(realRepo, '.concord', 'wake', 'codex-sid-meta.meta.json')),
      ).toThrow();

      // assertCanCreateLocalStore must refuse implicit store creation inside ~/.dsh/profiles/*
      const profileDir = join(process.env['HOME'] ?? fakeHome, '.dsh', 'profiles', 'unit-test-nonexistent');
      expect(() => {
        assertCanCreateLocalStore(profileDir);
      }).toThrow(/DeepSeek Harness profile directory/u);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
