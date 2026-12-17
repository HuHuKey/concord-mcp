import { afterEach, describe, expect, it } from 'vitest';

import { createRepositories, openDatabase, type ConcordDatabase } from '../../src/db/index.js';
import { findRelatedActiveTasks, normalizeTaskStem } from '../../src/domain/task-split-guard.js';
import {
  buildSingleTaskProgress,
  buildTaskProgressSnapshot,
} from '../../src/tools/task-progress.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';
import { handleFinishWork, handleStartWork, handleTransferWork } from '../../src/tools/workflow.js';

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

describe('shared-task multi-role collaboration (single card across coordinator/dev/runner)', () => {
  it('auto-joins existing active task via start_work, merges scope, allows stage handoffs, and exposes collaborators in progress', () => {
    const repos = setupRepos();

    // 1. Coordinator creates the single master task
    const created = handleStartWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      title: 'K1-Lean 瘦身闭环终审',
      kind: 'codex',
      agent_id: 'codex:coordinator',
      alias: '顶底架构协调',
      expected_files: ['notes/k1-spec.md'],
      modules: ['k1-spec'],
    });
    expect(created.resumedBy).toBe('new_claim');
    expect(created.claim.relatedActiveTasks).toEqual([]);

    // 2. Developer calls start_work with the SAME task_id -> joins as contributor instead of failing
    const devJoined = handleStartWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      title: 'K1-Lean 瘦身闭环终审',
      kind: 'antigravity',
      agent_id: 'antigravity:dev2',
      alias: '码农2号',
      branch: 'feat/k1-lean',
      expected_files: ['scripts/run_k1_lean.py'],
      modules: ['k1-dev'],
    });
    expect(devJoined.resumedBy).toBe('collaborate');
    expect(devJoined.collaborator?.role).toBe('contributor');
    expect(devJoined.claim.task.agentId).toBe('codex:coordinator');
    expect(devJoined.claim.task.expectedFiles).toEqual([
      'notes/k1-spec.md',
      'scripts/run_k1_lean.py',
    ]);

    // 3. Runner calls start_work with the SAME task_id -> also joins as contributor
    const runnerJoined = handleStartWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      title: 'K1-Lean 瘦身闭环终审',
      kind: 'deepseek',
      agent_id: 'deepseek:runner1',
      alias: '实验调度员',
      expected_files: ['sandbox/k1_pilot'],
    });
    expect(runnerJoined.resumedBy).toBe('collaborate');
    expect(runnerJoined.collaborators).toHaveLength(2);

    // 4. Both collaborators can record progress/decisions on the shared task
    const devUpdate = handleUpdateTask(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      kind: 'progress',
      content: '已完成开发与 2021 单折 CPU 冒烟验证',
      agent_id: 'antigravity:dev2',
    });
    expect(devUpdate.update.agent).toBe('antigravity:dev2');

    // 5. Collaborator can record stage evidence via finish_work(outcome="handoff") without closing the master task
    const devStageHandoff = handleFinishWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      agent_id: 'antigravity:dev2',
      expected_version: runnerJoined.claim.task.version,
      outcome: 'handoff',
      what_changed: '开发阶段完成，提交干净 SHA 并通过冒烟测试',
      changed_files: ['scripts/run_k1_lean.py'],
      tests_run: ['pytest tests/test_k1_lean.py (8 passed)'],
    });
    expect(devStageHandoff.task.status).toBe('active');
    expect(devStageHandoff.task.agentId).toBe('codex:coordinator');
    expect(devStageHandoff.evidence.handoff.fromAgentId).toBe('antigravity:dev2');

    // 6. Collaborator still cannot close the owner's master task
    expect(() =>
      handleFinishWork(repos, {
        task_id: 'SP-TP-K1-LEAN-20261216',
        agent_id: 'antigravity:dev2',
        expected_version: devStageHandoff.task.version,
        outcome: 'complete',
        what_changed: '试图直接结项',
      }),
    ).toThrow(/current owner/);

    // 7. Task progress snapshot & single-task progress expose collaborators with aliases
    const snapshot = buildTaskProgressSnapshot(repos, {}, { workspaceId: 'ws', repoRoot: '/repo' });
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.collaborators).toEqual([
      expect.objectContaining({
        agent_id: 'antigravity:dev2',
        alias: '码农2号',
        role: 'contributor',
        branch: 'feat/k1-lean',
      }),
      expect.objectContaining({
        agent_id: 'deepseek:runner1',
        alias: '实验调度员',
        role: 'contributor',
      }),
    ]);

    const single = buildSingleTaskProgress(repos, 'SP-TP-K1-LEAN-20261216');
    expect(single.task.collaborators).toHaveLength(2);

    // 8. Owner closes the master task once all stages are done
    const completed = handleFinishWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216',
      agent_id: 'codex:coordinator',
      expected_version: devStageHandoff.task.version,
      outcome: 'complete',
      what_changed: '终审验收完成并封板',
    });
    expect(completed.task.status).toBe('complete');
  });

  it('flags role/stage task splitting while staying silent for explicit parent_task_id subtasks', () => {
    const repos = setupRepos();

    handleStartWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216-AUDIT',
      title: 'K1 瘦身终审',
      kind: 'codex',
      agent_id: 'codex:coordinator',
    });

    expect(normalizeTaskStem('SP-TP-K1-LEAN-20261216-DEV')).toBe('SP-TP-K1-LEAN-20261216');
    expect(normalizeTaskStem('SP-TP-K1-LEAN-20261216-DSH')).toBe('SP-TP-K1-LEAN-20261216');

    const splitAttempt = handleStartWork(repos, {
      task_id: 'SP-TP-K1-LEAN-20261216-DEV',
      title: 'K1 开发',
      kind: 'antigravity',
      agent_id: 'antigravity:dev2',
    });
    expect(splitAttempt.claim.relatedActiveTasks).toHaveLength(1);
    expect(splitAttempt.claim.relatedActiveTasks[0]?.taskId).toBe('SP-TP-K1-LEAN-20261216-AUDIT');

    const explicitSubtask = findRelatedActiveTasks(
      'SP-TP-K1-LEAN-20261216-DSH',
      'SP-TP-K1-LEAN-20261216-AUDIT',
      repos.tasks.list(),
    );
    expect(explicitSubtask).toEqual([]);
  });

  it('preserves previous owner as collaborator when ownership transfers via assign -> accept', () => {
    const repos = setupRepos();

    const created = handleStartWork(repos, {
      task_id: 'SP-ASSIGN-COLLAB-20261217',
      title: '收益实验统筹与码农交接',
      kind: 'codex',
      agent_id: 'codex:coordinator',
      alias: '收益实验统筹',
      branch: 'codex/coord-branch',
    });

    // Register assignee so resolveTargetAgentId can find them
    repos.agents.upsert({
      agentId: 'antigravity:dev1',
      kind: 'antigravity',
      alias: '码农1号',
    });

    const assigned = handleTransferWork(repos, {
      action: 'assign',
      task_id: 'SP-ASSIGN-COLLAB-20261217',
      agent_id: 'codex:coordinator',
      to_agent_id: 'antigravity:dev1',
      expected_version: created.claim.task.version,
      reason: '委派开发实现与单元测试',
    });
    expect(assigned.task.status).toBe('assigned');
    expect(assigned.task.agentId).toBe('codex:coordinator');
    expect(assigned.task.assignedAgentId).toBe('antigravity:dev1');
    expect(repos.collaborations.listCollaborators('SP-ASSIGN-COLLAB-20261217')).toEqual([]);

    // Original owner is preserved as contributor when the assignee accepts ownership
    const accepted = handleTransferWork(repos, {
      action: 'accept',
      task_id: 'SP-ASSIGN-COLLAB-20261217',
      agent_id: 'antigravity:dev1',
      expected_version: assigned.task.version,
    });
    expect(accepted.task.status).toBe('active');
    expect(accepted.task.agentId).toBe('antigravity:dev1');

    const snapshot = buildTaskProgressSnapshot(repos, {}, { workspaceId: 'ws', repoRoot: '/repo' });
    expect(snapshot.tasks[0]?.collaborators).toEqual([
      expect.objectContaining({
        agent_id: 'codex:coordinator',
        alias: '收益实验统筹',
        role: 'contributor',
        branch: 'codex/coord-branch',
      }),
    ]);

    const single = buildSingleTaskProgress(repos, 'SP-ASSIGN-COLLAB-20261217');
    expect(single.task.collaborators).toHaveLength(1);
    expect(single.task.collaborators[0]?.agent_id).toBe('codex:coordinator');
  });

  it('preserves sender as collaborator on offer -> accept_handoff, but not on decline', () => {
    const repos = setupRepos();

    const created = handleStartWork(repos, {
      task_id: 'SP-OFFER-COLLAB-20261217',
      title: '会话交接协作者保留验证',
      kind: 'codex',
      agent_id: 'codex:owner-a',
      alias: '主控A',
    });

    repos.agents.upsert({
      agentId: 'antigravity:owner-b',
      kind: 'antigravity',
      alias: '码农B',
    });

    // 1. Offer then decline -> should NOT add anyone to collaborators
    const offered1 = handleTransferWork(repos, {
      action: 'offer',
      task_id: 'SP-OFFER-COLLAB-20261217',
      agent_id: 'codex:owner-a',
      to_agent_id: 'antigravity:owner-b',
      expected_version: created.claim.task.version,
      what_changed: '第一轮尝试交接',
    });
    const declined = handleTransferWork(repos, {
      action: 'decline',
      task_id: 'SP-OFFER-COLLAB-20261217',
      agent_id: 'antigravity:owner-b',
      expected_version: offered1.task.version,
      reason: '当前手头有其他任务',
    });
    expect(declined.task.agentId).toBe('codex:owner-a');
    expect(repos.collaborations.listCollaborators('SP-OFFER-COLLAB-20261217')).toEqual([]);

    // 2. Offer again then accept -> owner-a is preserved in task_collaborators
    const offered2 = handleTransferWork(repos, {
      action: 'offer',
      task_id: 'SP-OFFER-COLLAB-20261217',
      agent_id: 'codex:owner-a',
      to_agent_id: 'antigravity:owner-b',
      expected_version: declined.task.version,
      what_changed: '第二轮交接给码农B继续推进',
    });
    const accepted = handleTransferWork(repos, {
      action: 'accept',
      task_id: 'SP-OFFER-COLLAB-20261217',
      agent_id: 'antigravity:owner-b',
      expected_version: offered2.task.version,
    });
    expect(accepted.task.status).toBe('active');
    expect(accepted.task.agentId).toBe('antigravity:owner-b');

    const collabs = repos.collaborations.listCollaborators('SP-OFFER-COLLAB-20261217');
    expect(collabs).toHaveLength(1);
    expect(collabs[0]?.agentId).toBe('codex:owner-a');
    expect(collabs[0]?.role).toBe('contributor');
  });

  it('preserves author on review_ready and reviewer on review_reject', () => {
    const repos = setupRepos();

    const created = handleStartWork(repos, {
      task_id: 'SP-REVIEW-COLLAB-20261217',
      title: '代码评审与打回协作者保留',
      kind: 'antigravity',
      agent_id: 'antigravity:author',
      alias: '开发者',
    });

    repos.agents.upsert({
      agentId: 'codex:reviewer',
      kind: 'codex',
      alias: '审查员',
    });

    // Author submits for review -> ownership moves to reviewer, author preserved as contributor
    const reviewReady = handleFinishWork(repos, {
      task_id: 'SP-REVIEW-COLLAB-20261217',
      agent_id: 'antigravity:author',
      expected_version: created.claim.task.version,
      outcome: 'review_ready',
      needs_review_from: ['codex:reviewer'],
      what_changed: '实现完成，请求评审',
    });
    expect(reviewReady.task.status).toBe('review_ready');
    expect(reviewReady.task.agentId).toBe('codex:reviewer');

    let collabs = repos.collaborations.listCollaborators('SP-REVIEW-COLLAB-20261217');
    expect(collabs).toEqual([
      expect.objectContaining({
        agentId: 'antigravity:author',
        role: 'contributor',
      }),
    ]);

    // Reviewer rejects -> ownership returns to author, reviewer preserved as reviewer
    const rejected = handleTransferWork(repos, {
      action: 'reject',
      task_id: 'SP-REVIEW-COLLAB-20261217',
      agent_id: 'codex:reviewer',
      expected_version: reviewReady.task.version,
      reason: '补充边界条件单测后再提交',
    });
    expect(rejected.task.status).toBe('active');
    expect(rejected.task.agentId).toBe('antigravity:author');

    collabs = repos.collaborations.listCollaborators('SP-REVIEW-COLLAB-20261217');
    expect(collabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentId: 'antigravity:author', role: 'contributor' }),
        expect.objectContaining({ agentId: 'codex:reviewer', role: 'reviewer' }),
      ]),
    );
  });
});
