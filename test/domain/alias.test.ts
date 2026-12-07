import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openRepositories, type Repositories } from '../../src/db/index.js';
import { formatAgentLabel, resolveTargetAgentId } from '../../src/domain/alias.js';
import { buildRoster } from '../../src/domain/presence.js';
import { renderRosterLines } from '../../src/domain/presence-render.js';
import {
  handleInspectWork,
  handleSetAlias,
  handleStartWork,
  handleTransferWork,
} from '../../src/tools/workflow.js';

const tempDirs: string[] = [];

function openTempRepos(): Repositories {
  const dir = mkdtempSync(join(tmpdir(), 'concord-alias-test-'));
  tempDirs.push(dir);
  return openRepositories(join(dir, 'concord.db'));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('agent alias mechanism', () => {
  it('lets an agent set, update, and clear its alias without changing canonical agent_id', () => {
    const repos = openTempRepos();
    const now = Date.parse('2026-12-04T12:00:00Z');
    try {
      const first = handleSetAlias(
        repos,
        { agent_id: 'deepseek:cab9c177', alias: '回测评审', summary: '核对 A2 回放指标' },
        now,
      );
      expect(first.agent.agentId).toBe('deepseek:cab9c177');
      expect(first.agent.alias).toBe('回测评审');
      expect(first.agent.summary).toBe('核对 A2 回放指标');
      expect(first.previousAlias).toBeNull();

      const updated = handleSetAlias(
        repos,
        { agent_id: 'deepseek:cab9c177', alias: '策略审核员' },
        now + 1000,
      );
      expect(updated.agent.agentId).toBe('deepseek:cab9c177');
      expect(updated.agent.alias).toBe('策略审核员');
      expect(updated.previousAlias).toBe('回测评审');

      const cleared = handleSetAlias(
        repos,
        { agent_id: 'deepseek:cab9c177', alias: '' },
        now + 2000,
      );
      expect(cleared.agent.agentId).toBe('deepseek:cab9c177');
      expect(cleared.agent.alias).toBeNull();
      expect(cleared.previousAlias).toBe('策略审核员');
    } finally {
      repos.db.close();
    }
  });

  it('rejects duplicate alias held by another active agent, but allows takeover from away/offline agent', () => {
    const repos = openTempRepos();
    const t0 = Date.parse('2026-12-04T12:00:00Z');
    try {
      handleSetAlias(repos, { agent_id: 'deepseek:a1', alias: '架构师' }, t0);

      // Active conflict 5 minutes later -> rejected
      expect(() =>
        handleSetAlias(repos, { agent_id: 'codex:b2', alias: '架构师' }, t0 + 5 * 60 * 1000),
      ).toThrow(/already in use by active agent deepseek:a1/);

      // 45 minutes later deepseek:a1 is away -> codex:b2 can take over the alias
      const tAway = t0 + 45 * 60 * 1000;
      const takeover = handleSetAlias(repos, { agent_id: 'codex:b2', alias: '架构师' }, tAway);
      expect(takeover.agent.alias).toBe('架构师');
      expect(repos.agents.get('deepseek:a1')?.alias).toBeNull();
    } finally {
      repos.db.close();
    }
  });

  it('resolves exact agent_id first, then falls back to unique alias for routing and transfer_work', () => {
    const repos = openTempRepos();
    const now = Date.parse('2026-12-04T12:00:00Z');
    try {
      handleStartWork(repos, {
        task_id: 'TASK-1',
        title: 'Build feature',
        kind: 'codex',
        agent_id: 'codex:lead01',
        alias: '主程',
      });
      handleSetAlias(repos, { agent_id: 'deepseek:rev02', alias: '代码评审' }, now);

      expect(resolveTargetAgentId(repos, 'deepseek:rev02', now)).toBe('deepseek:rev02');
      expect(resolveTargetAgentId(repos, '代码评审', now)).toBe('deepseek:rev02');

      const task = repos.tasks.get('TASK-1')!;
      const transferred = handleTransferWork(repos, {
        task_id: 'TASK-1',
        action: 'offer',
        expected_version: task.version,
        agent_id: 'codex:lead01',
        to_agent_id: '代码评审',
        what_changed: 'Ready for review',
      });
      expect('handoff' in transferred && transferred.handoff.toAgentId).toBe('deepseek:rev02');
      expect(transferred.task.assignedAgentId).toBe('deepseek:rev02');
    } finally {
      repos.db.close();
    }
  });

  it('exposes alias in inspect_work presence and roster rendering without hiding canonical id', () => {
    const repos = openTempRepos();
    const now = Date.now();
    try {
      handleSetAlias(
        repos,
        { agent_id: 'deepseek:cab9c177', alias: '回测评审', summary: '核对指标' },
        now,
      );
      const state = handleInspectWork(repos, {});
      expect(state.scope).toBe('workspace');
      if (state.scope === 'workspace') {
        expect(state.state.presence[0]?.alias).toBe('回测评审');
        expect(state.state.presence[0]?.agentId).toBe('deepseek:cab9c177');
      }

      const roster = buildRoster(repos.agents.list(), now);
      const lines = renderRosterLines(roster);
      expect(lines[0]).toContain(formatAgentLabel('deepseek:cab9c177', '回测评审'));
    } finally {
      repos.db.close();
    }
  });
});
