import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import {
  channelsConfigPath,
  loadWorkspaceChannelsConfig,
  syncWorkspaceChannelsToDb,
  writeWorkspaceChannelsConfig,
} from '../../src/workspaces/channels-config.js';
import { WorkspaceManager } from '../../src/workspaces/manager.js';
import { ensureAgentRegistered } from '../../src/tools/register-agent.js';
import {
  handleArchiveChannel,
  handleInspectWork,
  handleJoinChannel,
  handleLeaveChannel,
  handleLeaveConcord,
  handleSetAlias,
  handleStartWork,
  handleUpdateWork,
  sweepAgentLifecycle,
} from '../../src/tools/workflow.js';
import type { AgentMessageDispatcher } from '../../src/tools/agent-messages.js';

const noopDispatcher: AgentMessageDispatcher = {
  deliver: () => Promise.resolve({ provider: 'noop', delivery: 'inject' }),
};

describe('channels and agent lifecycle', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('seeds general channel and marks passive registrations as ephemeral until promoted', () => {
    const channels = repos.channels.list();
    expect(channels.map((c) => c.channelId)).toEqual(['general']);

    const ghost = ensureAgentRegistered(
      repos,
      { agentId: 'antigravity:32e2886b', kind: 'antigravity' },
      '/home/hqj/StockPrediction',
      { parentAgentId: 'antigravity:main0001' },
    );
    expect(ghost.isEphemeral).toBe(true);
    expect(ghost.parentAgentId).toBe('antigravity:main0001');
    expect(ghost.channelId).toBe('general');

    const promoted = handleSetAlias(repos, {
      agent_id: 'antigravity:32e2886b',
      alias: '架构辅助评审',
    });
    expect(promoted.agent.isEphemeral).toBe(false);
    expect(promoted.agent.alias).toBe('架构辅助评审');
  });

  it('creates and switches channels via join_channel and isolates inspect_work views', async () => {
    const joined = handleJoinChannel(repos, {
      channel_id: 'arch-exploration',
      name: '架构探索',
      description: 'F3 模型架构对比实验',
      alias: '架构总控',
      kind: 'antigravity',
      agent_id: 'antigravity:6a3aac46',
    });
    expect(joined.createdChannel).toBe(true);
    expect(joined.agent.channelId).toBe('arch-exploration');
    expect(joined.agent.isEphemeral).toBe(false);

    handleStartWork(repos, {
      task_id: 'TASK-ARCH-1',
      title: '实现 VSN 主干',
      kind: 'codex',
      agent_id: 'codex:m1builder',
      alias: '架构构建师-M1',
      channel_id: 'arch-exploration',
    });

    handleStartWork(repos, {
      task_id: 'TASK-OPE-1',
      title: '复核 OPE 诊断',
      kind: 'codex',
      agent_id: 'codex:opediag1',
      alias: 'OPE诊断员',
      channel_id: 'ope-diagnostic',
    });

    await handleUpdateWork(
      repos,
      {
        operation: 'prompt',
        agent_id: 'antigravity:6a3aac46',
        to_agent_id: 'codex:m1builder',
        task_id: 'TASK-ARCH-1',
        content: '请开始 M1 构建',
        idempotency_key: 'msg-1',
      },
      noopDispatcher,
    );

    const messages = repos.agentMessages.listRecent(10);
    expect(messages[0]?.channelId).toBe('arch-exploration');

    const archView = handleInspectWork(repos, { channel_id: 'arch-exploration' });
    expect(archView.scope).toBe('workspace');
    if (archView.scope === 'workspace') {
      expect(archView.state.active.map((t) => t.taskId)).toEqual(['TASK-ARCH-1']);
      expect(archView.state.presence.map((p) => p.agentId).sort()).toEqual([
        'antigravity:6a3aac46',
        'codex:m1builder',
      ]);
      expect(archView.state.channels?.map((c) => c.channelId)).toEqual([
        'general',
        'arch-exploration',
        'ope-diagnostic',
      ]);
    }
  });

  it('archives agents on leave_concord and archives channel + offline members', () => {
    handleJoinChannel(repos, {
      channel_id: 'exp-line',
      alias: '实验执行员',
      kind: 'codex',
      agent_id: 'codex:exp1',
    });
    handleJoinChannel(repos, {
      channel_id: 'exp-line',
      alias: '实验观察员',
      kind: 'antigravity',
      agent_id: 'antigravity:obs1',
    });

    const left = handleLeaveConcord(repos, { agent_id: 'codex:exp1', reason: '完成退出' });
    expect(left.agent?.leftAt).not.toBeNull();
    expect(left.agent?.archivedAt).not.toBeNull();

    const archived = handleArchiveChannel(repos, { channel_id: 'exp-line' });
    expect(archived.channel.status).toBe('archived');
    expect(archived.archivedAgents).toBe(1);

    const view = handleInspectWork(repos, { channel_id: 'exp-line' });
    if (view.scope === 'workspace') {
      expect(view.state.presence).toHaveLength(0);
    }
    const withArchived = handleInspectWork(repos, {
      channel_id: 'exp-line',
      include_archived: true,
    });
    if (withArchived.scope === 'workspace') {
      expect(withArchived.state.presence.map((p) => p.liveness)).toEqual(['archived', 'archived']);
    }
  });

  it('auto-prunes empty ephemeral ghost nodes and auto-archives stale collaborators', () => {
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000).toISOString();
    const thirtyHoursAgo = new Date(now - 30 * 60 * 60 * 1000).toISOString();

    repos.agents.upsert(
      {
        agentId: 'antigravity:ghost01',
        kind: 'antigravity',
        isEphemeral: true,
      },
      threeHoursAgo,
    );
    repos.agents.upsert(
      {
        agentId: 'codex:stale01',
        kind: 'codex',
        alias: '旧实验员',
        isEphemeral: false,
      },
      thirtyHoursAgo,
    );
    repos.agents.upsert(
      {
        agentId: 'codex:fresh01',
        kind: 'codex',
        alias: '当前活跃员',
        isEphemeral: false,
      },
      new Date(now - 5 * 60 * 1000).toISOString(),
    );

    const swept = sweepAgentLifecycle(repos, now);
    expect(swept.prunedEphemeralCount).toBe(1);
    expect(swept.archivedCount).toBe(1);

    expect(repos.agents.get('antigravity:ghost01')).toBeUndefined();
    expect(repos.agents.get('codex:stale01')?.archivedAt).not.toBeNull();
    expect(repos.agents.get('codex:fresh01')?.archivedAt).toBeNull();
  });

  it('loads per-workspace channels.json, syncs to DB, and routes start_work automatically', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'concord-ws-channels-'));
    try {
      const concordPath = join(tmp, '.concord');
      writeWorkspaceChannelsConfig(concordPath, {
        default_channel: 'general',
        channels: [
          {
            channel_id: 'arch-exploration',
            name: '架构探索组',
            description: 'F3 架构实验',
            status: 'active',
            match: {
              alias_prefixes: ['架构'],
              branch_prefixes: ['research/model-arch-'],
              task_prefixes: ['TASK-ARCH-'],
            },
          },
          {
            channel_id: 'core-dev',
            name: '工程研发组',
            status: 'active',
            match: {
              task_prefixes: ['PHASE2-'],
            },
          },
        ],
      });

      const manager = new WorkspaceManager(tmp);
      const ctx = manager.current();
      expect(ctx.repos.channels.list().map((c) => c.channelId)).toEqual([
        'general',
        'arch-exploration',
        'core-dev',
      ]);

      const started = handleStartWork(
        ctx.repos,
        {
          task_id: 'TASK-ARCH-M1',
          title: '实现 VSN',
          kind: 'deepseek',
          agent_id: 'deepseek:m1',
          alias: '架构构建师-M1',
          branch: 'research/model-arch-m1-vsn',
        },
        ctx.concordPath,
      );
      expect(started.registration.agent.channelId).toBe('arch-exploration');
      expect(started.claim.task.channelId).toBe('arch-exploration');

      const config = loadWorkspaceChannelsConfig(concordPath);
      expect(config.channels.some((c) => c.channel_id === 'general')).toBe(true);
      expect(syncWorkspaceChannelsToDb(concordPath, ctx.repos).channels.length).toBeGreaterThanOrEqual(
        3,
      );
      expect(channelsConfigPath(concordPath)).toContain('channels.json');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports joining multiple channels simultaneously and leaving one via leave_channel', () => {
    const first = handleJoinChannel(repos, {
      channel_id: 'arch-exploration',
      alias: '跨组协调员',
      kind: 'antigravity',
      agent_id: 'antigravity:multi01',
    });
    expect(first.channels).toEqual(['arch-exploration']);

    const second = handleJoinChannel(repos, {
      channel_id: 'core-dev',
      agent_id: 'antigravity:multi01',
    });
    expect(second.channels).toEqual(['arch-exploration', 'core-dev']);

    const archView = handleInspectWork(repos, { channel_id: 'arch-exploration' });
    const coreView = handleInspectWork(repos, { channel_id: 'core-dev' });
    if (archView.scope === 'workspace' && coreView.scope === 'workspace') {
      expect(archView.state.presence.map((p) => p.agentId)).toContain('antigravity:multi01');
      expect(coreView.state.presence.map((p) => p.agentId)).toContain('antigravity:multi01');
      expect(coreView.state.presence.find((p) => p.agentId === 'antigravity:multi01')?.channelIds).toEqual([
        'arch-exploration',
        'core-dev',
      ]);
    }

    const leftOne = handleLeaveChannel(repos, {
      channel_id: 'arch-exploration',
      agent_id: 'antigravity:multi01',
    });
    expect(leftOne.remainingChannels).toEqual(['core-dev']);
    expect(leftOne.agent?.channelId).toBe('core-dev');

    const leftLast = handleLeaveChannel(repos, {
      channel_id: 'core-dev',
      agent_id: 'antigravity:multi01',
    });
    expect(leftLast.remainingChannels).toEqual(['general']);
    expect(leftLast.agent?.channelId).toBe('general');
  });
});
