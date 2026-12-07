import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCleanup } from '../../src/cli/commands/cleanup.js';
import { openRepositories } from '../../src/db/index.js';
import { resolveActorId } from '../../src/domain/identity.js';
import {
  renderedMessageIds,
  renderMonitorLines,
  renderPeerMessage,
} from '../../src/domain/pull-inbox.js';
import { handleLeaveConcord, handleSetAlias, handleStartWork } from '../../src/tools/workflow.js';

const tempDirs: string[] = [];

function createTempRepo(): { repoRoot: string; dbPath: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), 'concord-lifecycle-test-'));
  tempDirs.push(repoRoot);
  mkdirSync(join(repoRoot, '.concord'), { recursive: true });
  return { repoRoot, dbPath: join(repoRoot, '.concord', 'concord.db') };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('lifecycle improvements', () => {
  it('blocks leave_concord when active tasks exist unless force=true, and disconnects endpoint immediately', () => {
    const { dbPath } = createTempRepo();
    const repos = openRepositories(dbPath);
    try {
      handleStartWork(repos, {
        task_id: 'TASK-99',
        title: '核心模块重构',
        kind: 'codex',
        agent_id: 'codex:a1b2c3d4',
        alias: '主程',
      });
      repos.agentEndpoints.upsert({
        endpointId: 'ep-1',
        agentId: 'codex:a1b2c3d4',
        provider: 'codex',
        transport: 'pull',
        capabilities: ['pull', 'idle'],
        address: 'pull:codex:a1b2c3d4',
        credentialHash: 'hash',
        status: 'connected',
      });

      // Active task blocks non-forced leave
      expect(() => handleLeaveConcord(repos, { agent_id: 'codex:a1b2c3d4' })).toThrow(/TASK-99/);

      // Forced leave disconnects endpoint and marks agent done
      const res = handleLeaveConcord(
        repos,
        { agent_id: 'codex:a1b2c3d4', force: true, reason: '阶段完成退场' },
        () => 1,
      );
      expect(res.disconnectedEndpoint).toBe(true);
      expect(res.stoppedWatchers).toBe(1);
      expect(res.agent?.status).toBe('done');
      expect(repos.agentEndpoints.getByAgent('codex:a1b2c3d4')?.status).toBe('disconnected');
    } finally {
      repos.db.close();
    }
  });

  it('throws a clear conflict error when supplied agent_id platform conflicts with session env platform', () => {
    const envSession = {
      agentId: 'antigravity:d3efab70',
      kind: 'antigravity',
      origin: 'session' as const,
    };
    expect(() => resolveActorId(envSession, 'codex:f04927ed')).toThrow(/身份冲突/);
    // Same-platform supplied id still resolves to session id (no regression)
    expect(resolveActorId(envSession, 'antigravity:99999999')).toBe('antigravity:d3efab70');
  });

  it('includes sender alias in peer/monitor messages while keeping renderedMessageIds parsing intact', () => {
    const rendered = renderPeerMessage({
      messageId: 'msg-123',
      senderAgentId: 'codex:f04927ed',
      senderAlias: '架构师',
      taskId: 'TASK-1',
      content: '请核对回测结果',
      expectsReply: true,
    });
    expect(rendered).toContain('[concord from 架构师 (codex:f04927ed) id=msg-123 task=TASK-1]');
    expect(renderedMessageIds(rendered)).toEqual(['msg-123']);

    const lines = renderMonitorLines([
      {
        messageId: 'msg-456',
        senderAgentId: 'deepseek:768876c5',
        senderAlias: '回测评审',
        taskId: null,
        content: '已确认',
        messageKind: 'reply',
        expectsReply: false,
        deliveryLatencyMs: 12,
      },
    ]);
    expect(lines[0]).toContain('[concord from 回测评审 (deepseek:768876c5) id=msg-456 no-reply-needed]');
    expect(renderedMessageIds(lines[0]!)).toEqual(['msg-456']);
  });

  it('cleans up a specific agent via runCleanup with backup and dry-run support', () => {
    const { repoRoot, dbPath } = createTempRepo();
    const repos = openRepositories(dbPath);
    handleSetAlias(repos, { agent_id: 'antigravity:d3efab70', alias: '误注入' });
    handleSetAlias(repos, { agent_id: 'codex:f04927ed', alias: '主程' });
    repos.db.close();

    const dry = runCleanup({
      repoRoot,
      days: 25,
      agentId: 'antigravity:d3efab70',
      dryRun: true,
      backup: true,
    });
    expect(dry.deleted['agents']).toBe(1);
    expect(dry.backupPath).toBeNull();

    const real = runCleanup({
      repoRoot,
      days: 25,
      agentId: 'antigravity:d3efab70',
      dryRun: false,
      backup: true,
    });
    expect(real.deleted['agents']).toBe(1);
    expect(real.backupPath).not.toBeNull();

    const verify = openRepositories(dbPath);
    try {
      expect(verify.agents.get('antigravity:d3efab70')).toBeUndefined();
      expect(verify.agents.get('codex:f04927ed')?.alias).toBe('主程');
    } finally {
      verify.db.close();
    }
  });
});
