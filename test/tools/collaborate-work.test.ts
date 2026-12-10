import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildStatus } from '../../src/artifacts/work-state-view.js';
import { createRepositories, openDatabase, type ConcordDatabase } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';
import { evaluatePrTestGate, handleCollaborateWork } from '../../src/tools/collaborate-work.js';
import { handleGetTaskContext } from '../../src/tools/get-task-context.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';
import { handleStartWork, PUBLIC_WORKFLOW_TOOLS } from '../../src/tools/workflow.js';

const openDbs: ConcordDatabase[] = [];

function setupRepos() {
  const db = openDatabase(':memory:');
  openDbs.push(db);
  return createRepositories(db);
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('collaborate_work (GitHub PR-style multi-agent task flow)', () => {
  it('allows collaborators to join, update the shared task, and leave while preserving non-collaborator guards', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-100',
      title: '多智能体协作核心任务',
      kind: 'codex',
      agent_id: 'codex:owner',
      expected_files: ['src/core.ts'],
    });
    handleRegisterAgent(repos, { agent_id: 'claude:contrib', kind: 'claude-code' });
    handleRegisterAgent(repos, { agent_id: 'gemini:reviewer', kind: 'gemini' });

    // Non-collaborator still blocked from recording progress (backward-compatible)
    expect(() =>
      handleUpdateTask(repos, {
        task_id: 'TASK-100',
        kind: 'progress',
        content: '未加入协作前的进度更新',
        agent_id: 'claude:contrib',
      }),
    ).toThrow(/cannot record progress/);

    // Join as contributor
    const joined = handleCollaborateWork(repos, {
      task_id: 'TASK-100',
      action: 'join',
      agent_id: 'claude:contrib',
      role: 'contributor',
      branch: 'feat/contrib-part',
    });
    expect(joined.action).toBe('join');
    if (joined.action === 'join') {
      expect(joined.collaborator.role).toBe('contributor');
      expect(joined.collaborator.branch).toBe('feat/contrib-part');
      expect(joined.collaborators).toHaveLength(1);
    }

    // Contributor can now record progress & decision on the shared task
    const progress = handleUpdateTask(repos, {
      task_id: 'TASK-100',
      kind: 'progress',
      content: '已完成协作者分支的核心实现',
      agent_id: 'claude:contrib',
    });
    expect(progress.update.kind).toBe('progress');
    expect(progress.update.agent).toBe('claude:contrib');

    // Join as reviewer: can record blocker/answer, but not progress
    handleCollaborateWork(repos, {
      task_id: 'TASK-100',
      action: 'join',
      agent_id: 'gemini:reviewer',
      role: 'reviewer',
    });
    const blocker = handleUpdateTask(repos, {
      task_id: 'TASK-100',
      kind: 'blocker',
      content: '边界条件尚未覆盖空数组',
      agent_id: 'gemini:reviewer',
    });
    expect(blocker.update.kind).toBe('blocker');
    expect(() =>
      handleUpdateTask(repos, {
        task_id: 'TASK-100',
        kind: 'progress',
        content: '评审者不应直接写进度',
        agent_id: 'gemini:reviewer',
      }),
    ).toThrow(/cannot record progress/);

    // Leave collaboration -> blocked again
    const left = handleCollaborateWork(repos, {
      task_id: 'TASK-100',
      action: 'leave',
      agent_id: 'claude:contrib',
    });
    expect(left.action).toBe('leave');
    if (left.action === 'leave') {
      expect(left.removed).toBe(true);
    }
    expect(() =>
      handleUpdateTask(repos, {
        task_id: 'TASK-100',
        kind: 'progress',
        content: '退出后再次尝试更新',
        agent_id: 'claude:contrib',
      }),
    ).toThrow(/cannot record progress/);
  });

  it('supports full PR lifecycle: propose -> request_changes -> update_proposal -> approve -> merge', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-PR-1',
      title: '构建特征工程与回测模块',
      kind: 'codex',
      agent_id: 'codex:owner',
      expected_files: ['src/pipeline.ts'],
      modules: ['pipeline'],
    });
    handleRegisterAgent(repos, { agent_id: 'claude:worker', kind: 'claude-code' });
    handleRegisterAgent(repos, { agent_id: 'gemini:reviewer', kind: 'gemini' });

    // 1. Worker opens PR #1
    const proposed = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: '新增截面标准化算子',
      what_changed: '实现截面去极值与 Z-score 标准化模块',
      changed_files: ['src/factors/norm.ts'],
      modules: ['factors'],
      tests_run: ['npm test -- factors'],
      decisions: ['使用 MAD 3-sigma 截断替代固定分位数'],
      branch: 'feat/norm-factor',
    });
    expect(proposed.action).toBe('propose');
    if (proposed.action !== 'propose') throw new Error('expected propose');
    expect(proposed.contribution.prNumber).toBe(1);
    expect(proposed.contribution.status).toBe('open');
    expect(proposed.contribution.baseVersion).toBe(1);
    expect(proposed.contribution.revision).toBe(1);

    // Worker cannot self-approve
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-PR-1',
        action: 'review',
        agent_id: 'claude:worker',
        pr_number: 1,
        verdict: 'approve',
        comment: '自己批准自己',
      }),
    ).toThrow(/cannot submit 'approve' on their own PR/);

    // Self-comment is allowed
    const selfComment = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'review',
      agent_id: 'claude:worker',
      pr_number: 1,
      verdict: 'comment',
      comment: '已补充基准测试数据，欢迎评审',
    });
    expect(selfComment.action).toBe('review');

    // 2. Reviewer requests changes
    const reqChanges = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'review',
      agent_id: 'gemini:reviewer',
      pr_number: 1,
      verdict: 'request_changes',
      comment: '缺少全 NaN 截面场景的单元测试',
    });
    expect(reqChanges.action).toBe('review');
    if (reqChanges.action !== 'review') throw new Error('expected review');
    expect(reqChanges.contribution.status).toBe('changes_requested');
    expect(reqChanges.reviewSummary.mergeable).toBe(false);
    expect(reqChanges.reviewSummary.changesRequestedBy).toEqual(['gemini:reviewer']);

    // Owner cannot merge while request_changes is unresolved (unless force: true)
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-PR-1',
        action: 'merge',
        agent_id: 'codex:owner',
        pr_number: 1,
        expected_version: 1,
      }),
    ).toThrow(/unresolved changes requested by gemini:reviewer/);

    // 3. Worker pushes revision 2
    const updated = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'update_proposal',
      agent_id: 'claude:worker',
      pr_number: 1,
      what_changed: '补充全 NaN 与单样本截面边界单元测试',
      changed_files: ['test/factors/norm.test.ts'],
      tests_run: ['npm test -- norm.test.ts'],
    });
    expect(updated.action).toBe('update_proposal');
    if (updated.action !== 'update_proposal') throw new Error('expected update_proposal');
    expect(updated.contribution.revision).toBe(2);
    expect(updated.contribution.status).toBe('open');
    expect(updated.contribution.changedFiles).toEqual([
      'src/factors/norm.ts',
      'test/factors/norm.test.ts',
    ]);

    // 4. Reviewer approves rev 2
    const approved = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'review',
      agent_id: 'gemini:reviewer',
      pr_number: 1,
      verdict: 'approve',
      comment: '边界用例完备，LGTM',
    });
    expect(approved.action).toBe('review');
    if (approved.action !== 'review') throw new Error('expected review');
    expect(approved.contribution.status).toBe('approved');
    expect(approved.reviewSummary.mergeable).toBe(true);
    expect(approved.reviewSummary.approvedBy).toEqual(['gemini:reviewer']);
    expect(approved.reviewSummary.changesRequestedBy).toEqual([]);

    // Non-maintainer worker cannot merge
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-PR-1',
        action: 'merge',
        agent_id: 'claude:worker',
        pr_number: 1,
      }),
    ).toThrow(/only task owner .* or a maintainer collaborator can merge/);

    // Stale expected_version is rejected
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-PR-1',
        action: 'merge',
        agent_id: 'codex:owner',
        pr_number: 1,
        expected_version: 99,
      }),
    ).toThrow(/version conflict/);

    // 5. Owner merges PR #1
    const merged = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-1',
      action: 'merge',
      agent_id: 'codex:owner',
      pr_number: 1,
      expected_version: 1,
      require_approval: true,
      reason: '双审通过，合并入主任务',
    });
    expect(merged.action).toBe('merge');
    if (merged.action !== 'merge') throw new Error('expected merge');
    expect(merged.task.version).toBe(2);
    expect(merged.task.expectedFiles).toEqual([
      'src/pipeline.ts',
      'src/factors/norm.ts',
      'test/factors/norm.test.ts',
    ]);
    expect(merged.task.modules).toEqual(['pipeline', 'factors']);
    expect(merged.contribution.status).toBe('merged');
    expect(merged.contribution.mergedByAgentId).toBe('codex:owner');
    expect(merged.contribution.mergeCommitVersion).toBe(2);
    expect(merged.recordedUpdates).toHaveLength(2);
    expect(merged.recordedUpdates[0]?.kind).toBe('progress');
    expect(merged.recordedUpdates[1]?.kind).toBe('decision');

    // Inspect task context shows collaborators, merged PR, and reviews
    const ctx = handleGetTaskContext(repos, { task_id: 'TASK-PR-1' });
    expect(ctx.collaborators.map((c) => c.agentId)).toEqual(['claude:worker', 'gemini:reviewer']);
    expect(ctx.contributions).toHaveLength(1);
    expect(ctx.contributions[0]?.contribution.status).toBe('merged');
    expect(ctx.contributions[0]?.reviews).toHaveLength(3);
  });

  it('allows maintainer collaborator to merge, enforces require_approval, and supports close_proposal', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-PR-2',
      title: '接口联调任务',
      kind: 'codex',
      agent_id: 'codex:owner',
    });
    handleRegisterAgent(repos, { agent_id: 'claude:maint', kind: 'claude-code' });
    handleRegisterAgent(repos, { agent_id: 'qoder:worker', kind: 'qoder' });

    handleCollaborateWork(repos, {
      task_id: 'TASK-PR-2',
      action: 'join',
      agent_id: 'claude:maint',
      role: 'maintainer',
    });

    handleCollaborateWork(repos, {
      task_id: 'TASK-PR-2',
      action: 'propose',
      agent_id: 'qoder:worker',
      title: '补充错误码映射',
      what_changed: '统一 HTTP 409 版本冲突返回体',
      changed_files: ['src/api/errors.ts'],
    });

    // Status view shows collaborator and 1 open PR
    const statusBefore = buildStatus(repos);
    expect(statusBefore.active[0]?.collaborators).toEqual(['claude:maint', 'qoder:worker']);
    expect(statusBefore.active[0]?.openContributions).toBe(1);

    // require_approval blocks merge without approval
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-PR-2',
        action: 'merge',
        agent_id: 'claude:maint',
        pr_number: 1,
        require_approval: true,
      }),
    ).toThrow(/require_approval is enabled/);

    // Maintainer can merge with force: true (or after approval)
    const merged = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-2',
      action: 'merge',
      agent_id: 'claude:maint',
      pr_number: 1,
      require_approval: true,
      force: true,
    });
    expect(merged.action).toBe('merge');

    // Open PR #2 and close it without merging
    handleCollaborateWork(repos, {
      task_id: 'TASK-PR-2',
      action: 'propose',
      agent_id: 'qoder:worker',
      title: '废弃实验方案',
      what_changed: '尝试备选缓存策略',
    });
    const closed = handleCollaborateWork(repos, {
      task_id: 'TASK-PR-2',
      action: 'close_proposal',
      agent_id: 'qoder:worker',
      pr_number: 2,
      reason: '已被主方案替代，主动撤回',
    });
    expect(closed.action).toBe('close_proposal');
    if (closed.action === 'close_proposal') {
      expect(closed.contribution.status).toBe('closed');
      expect(closed.contribution.closeReason).toBe('已被主方案替代，主动撤回');
    }

    const statusAfter = buildStatus(repos);
    expect(statusAfter.active[0]?.openContributions).toBe(0);
  });

  it('exposes collaborate_work over MCP server and surfaces PRs in inspect_work', async () => {
    const repos = setupRepos();
    const server = createServer(repos);
    const client = new Client({ name: 'test-client', version: '0.0.1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([...PUBLIC_WORKFLOW_TOOLS]);
      expect(PUBLIC_WORKFLOW_TOOLS).toContain('collaborate_work');

      await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-MCP-PR',
          title: 'MCP 端到端协作测试',
          kind: 'codex',
          agent_id: 'codex:a',
        },
      });
      handleRegisterAgent(repos, { agent_id: 'claude:b', kind: 'claude-code' });

      const proposeRes = await client.callTool({
        name: 'collaborate_work',
        arguments: {
          task_id: 'TASK-MCP-PR',
          action: 'propose',
          agent_id: 'claude:b',
          title: '新增协作测试',
          what_changed: '补齐端到端 PR 提案验证',
          changed_files: ['test/collab.test.ts'],
        },
      });
      expect(proposeRes.isError).not.toBe(true);

      const inspectRes = await client.callTool({
        name: 'inspect_work',
        arguments: { task_id: 'TASK-MCP-PR' },
      });
      const mcpContentSchema = z.array(z.object({ text: z.string().optional() }));
      const parsedContent = mcpContentSchema.safeParse(inspectRes.content);
      const text = parsedContent.success ? (parsedContent.data[0]?.text ?? '') : '';
      expect(text).toContain('1 collaborator(s)');
      expect(text).toContain('1 PR(s)');
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it('evaluates PR test gate status accurately including zero-failure summaries', () => {
    expect(evaluatePrTestGate([]).status).toBe('missing');
    expect(evaluatePrTestGate(['vitest run: 24 passed, 0 failed']).status).toBe('passed');
    expect(evaluatePrTestGate(['pytest tests/ -q (0 errors)']).status).toBe('passed');
    expect(evaluatePrTestGate(['Ran 20 tests: 0 errors, 0 failed']).status).toBe('passed');
    expect(
      evaluatePrTestGate(['vitest run test/error-handling.test.ts: 12 passed, failed=0']).status,
    ).toBe('passed');
    expect(
      evaluatePrTestGate(['pytest tests/error/test_timeout.py -> 1 failed, 5 passed']).status,
    ).toBe('failed');
    const failed = evaluatePrTestGate(['vitest: 12 passed, 2 failed']);
    expect(failed.status).toBe('failed');
    expect(failed.failingEntries).toHaveLength(1);
    expect(evaluatePrTestGate(['pytest: 3 failures']).status).toBe('failed');
    expect(evaluatePrTestGate(['vitest: failing tests: 2']).status).toBe('failed');
    expect(evaluatePrTestGate(['command exited with code 1']).status).toBe('failed');
    expect(evaluatePrTestGate(['error-handling hooks: 3 passed']).status).toBe('passed');
  });

  it('enforces require_tests merge gate and allows override with force: true', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-GATE-1',
      title: 'Merge Gate 测试任务',
      kind: 'codex',
      agent_id: 'codex:lead',
      expected_files: ['src/auth.ts'],
    });
    handleRegisterAgent(repos, { agent_id: 'claude:worker', kind: 'claude-code' });

    // Propose PR without tests_run
    const proposed = handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: '增加令牌校验',
      what_changed: '添加 Bearer Token 验证逻辑',
      changed_files: ['src/auth.ts'],
    });
    expect(proposed.action).toBe('propose');
    if (proposed.action !== 'propose') throw new Error('expected propose');
    expect(proposed.reviewSummary.testGate.status).toBe('missing');
    expect(proposed.reviewSummary.mergeGateReady).toBe(false);

    // require_tests blocks merge when tests_run is missing
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-GATE-1',
        action: 'merge',
        agent_id: 'codex:lead',
        pr_number: 1,
        require_tests: true,
      }),
    ).toThrow(/tests_run|测试/);

    // Update proposal with failing test -> still blocked
    handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'update_proposal',
      agent_id: 'claude:worker',
      pr_number: 1,
      tests_run: ['vitest: 5 passed, 1 failed'],
    });
    expect(() =>
      handleCollaborateWork(repos, {
        task_id: 'TASK-GATE-1',
        action: 'merge',
        agent_id: 'codex:lead',
        pr_number: 1,
        require_tests: true,
      }),
    ).toThrow(/tests_run|测试/);

    // Latest revision's tests_run replaces prior evidence; a passing rerun clears the gate.
    const updated = handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'update_proposal',
      agent_id: 'claude:worker',
      pr_number: 1,
      tests_run: ['vitest: 6 passed, 0 failed'],
    });
    if (updated.action !== 'update_proposal') throw new Error('expected update_proposal');
    expect(updated.reviewSummary.testGate.status).toBe('passed');
    expect(updated.reviewSummary.mergeGateReady).toBe(true);

    const merged = handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'merge',
      agent_id: 'codex:lead',
      pr_number: 1,
      require_tests: true,
    });
    expect(merged.action).toBe('merge');

    // PR #2 with missing tests can still be force-merged
    handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: '文档微调',
      what_changed: '更新注释',
      changed_files: ['README.md'],
    });
    const forceMerged = handleCollaborateWork(repos, {
      task_id: 'TASK-GATE-1',
      action: 'merge',
      agent_id: 'codex:lead',
      pr_number: 2,
      require_tests: true,
      force: true,
    });
    expect(forceMerged.action).toBe('merge');
  });

  it('detects parallel file overlaps on propose and notifies the coordinator agent once per revision', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-OV-1',
      title: '核心引擎重构',
      kind: 'codex',
      agent_id: 'codex:lead',
      expected_files: ['src/engine/core.ts'],
    });
    handleStartWork(repos, {
      task_id: 'TASK-OV-2',
      title: '并行风控模块',
      kind: 'gemini',
      agent_id: 'gemini:worker',
      expected_files: ['src/engine/core.ts', 'src/risk.ts'],
    });
    handleRegisterAgent(repos, { agent_id: 'claude:worker', kind: 'claude-code' });

    const proposed = handleCollaborateWork(repos, {
      task_id: 'TASK-OV-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: '调整核心撮合状态机',
      what_changed: '修改核心状态转换逻辑',
      changed_files: ['src/engine/core.ts'],
      tests_run: ['vitest: 10 passed'],
    });
    if (proposed.action !== 'propose') throw new Error('expected propose');
    expect(proposed.overlaps.length).toBeGreaterThanOrEqual(1);
    expect(proposed.overlaps[0]?.taskId).toBe('TASK-OV-2');
    expect(proposed.coordinatorNotified).toBe('codex:lead');

    const pending = repos.agentMessages.listPendingForRecipient('codex:lead');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toContain('[文件冲突预警]');
    expect(pending[0]?.content).toContain('TASK-OV-2');
  });

  it('propagates task.channelId to all collaboration event records', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'TASK-CH-1',
      title: '独立频道协作事件归属验证',
      kind: 'codex',
      agent_id: 'codex:owner',
      channel_id: 'research-lab',
    });
    handleRegisterAgent(repos, {
      agent_id: 'claude:worker',
      kind: 'claude-code',
      channel_id: 'research-lab',
    });
    handleRegisterAgent(repos, {
      agent_id: 'gemini:reviewer',
      kind: 'gemini',
      channel_id: 'research-lab',
    });

    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'join',
      agent_id: 'claude:worker',
      role: 'contributor',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: 'PR #1',
      what_changed: 'initial draft',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'update_proposal',
      agent_id: 'claude:worker',
      pr_number: 1,
      what_changed: 'rev 2',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'review',
      agent_id: 'gemini:reviewer',
      pr_number: 1,
      verdict: 'approve',
      comment: 'LGTM',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'merge',
      agent_id: 'codex:owner',
      pr_number: 1,
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'propose',
      agent_id: 'claude:worker',
      title: 'PR #2',
      what_changed: 'to close',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'close_proposal',
      agent_id: 'claude:worker',
      pr_number: 2,
      reason: 'superseded',
    });
    handleCollaborateWork(repos, {
      task_id: 'TASK-CH-1',
      action: 'leave',
      agent_id: 'claude:worker',
    });

    const collabTools = new Set([
      'join_task',
      'propose_contribution',
      'update_contribution',
      'review_contribution',
      'merge_contribution',
      'close_contribution',
      'leave_task',
    ]);
    const collabEvents = repos.events
      .listByTask('TASK-CH-1')
      .filter((event) => collabTools.has(event.tool));

    expect(collabEvents.map((event) => event.tool)).toEqual([
      'join_task',
      'propose_contribution',
      'update_contribution',
      'review_contribution',
      'merge_contribution',
      'propose_contribution',
      'close_contribution',
      'leave_task',
    ]);
    for (const event of collabEvents) {
      expect(event.channelId).toBe('research-lab');
    }
  });
});
