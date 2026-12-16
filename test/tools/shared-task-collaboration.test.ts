import { afterEach, describe, expect, it } from 'vitest';

import { createRepositories, openDatabase, type ConcordDatabase } from '../../src/db/index.js';
import { findRelatedActiveTasks, normalizeTaskStem } from '../../src/domain/task-split-guard.js';
import {
  buildSingleTaskProgress,
  buildTaskProgressSnapshot,
} from '../../src/tools/task-progress.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';
import { handleFinishWork, handleStartWork } from '../../src/tools/workflow.js';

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
});
