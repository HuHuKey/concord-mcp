import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { openRepositories } from '../../src/db/index.js';
import { bindSessionIdentity } from '../../src/db/session-identity.js';

describe('DSH bound-session inbox hook (built CLI)', () => {
  it.each([
    { mode: 'wake', marker: false, bound: true },
    { mode: 'wake', marker: true, bound: true },
    { mode: 'direct', marker: false, bound: true },
    { mode: 'direct', marker: true, bound: true },
    { mode: 'direct', marker: false, bound: false },
    { mode: 'direct', marker: true, bound: false },
  ])('$mode drain with marker=$marker and binding=$bound', ({ mode, marker, bound }) => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-bound-hook-'));
    try {
      const concordDir = join(repo, '.concord');
      mkdirSync(concordDir);
      const repos = openRepositories(join(concordDir, 'concord.db'));
      repos.agents.upsert({ agentId: 'deepseek:custom', kind: 'deepseek' });
      repos.agents.upsert({ agentId: 'deepseek:other', kind: 'deepseek' });
      repos.agents.upsert({ agentId: 'codex:sender', kind: 'codex' });
      if (bound)
        bindSessionIdentity(repos.db, repos.project, 'deepseek', 'session-a', 'deepseek:custom');
      repos.agentMessages.create({
        messageId: 'bound-message',
        senderAgentId: 'codex:sender',
        recipientAgentId: 'deepseek:custom',
        content: 'bound payload',
        taskId: null,
        replyToMessageId: null,
        expectsReply: true,
        idempotencyKey: 'bound-key',
      });
      repos.agentMessages.create({
        messageId: 'other-message',
        senderAgentId: 'codex:sender',
        recipientAgentId: 'deepseek:other',
        content: 'other payload',
        taskId: null,
        replyToMessageId: null,
        expectsReply: true,
        idempotencyKey: 'other-key',
      });
      repos.db.close();
      if (marker) {
        mkdirSync(join(concordDir, 'wake'));
        // An older/stale marker must not override the durable session binding.
        writeFileSync(join(concordDir, 'wake', 'deepseek-session-a.opted-in'), 'deepseek:other\n');
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CONCORD_REPO_ROOT: repo,
        CONCORD_TELEMETRY_DISABLED: '1',
        CONCORD_NO_UPDATE_CHECK: '1',
        HOME: repo,
      };
      delete env['CONCORD_AGENT_ID'];
      const command =
        mode === 'wake'
          ? ['wake', 'hook-drain', '--provider', 'deepseek', '--format', 'post-tool-use']
          : [
              'inbox',
              'drain',
              '--from-hook',
              '--if-session-bound',
              '--provider',
              'deepseek',
              '--format',
              'post-tool-use',
            ];
      const result = spawnSync(process.execPath, [resolve('dist/cli/index.js'), ...command], {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({ session_id: 'session-a', cwd: repo }),
        timeout: 20000,
      });
      expect(result.status, result.stderr).toBe(0);
      if (bound) expect(result.stdout).toContain('bound-message');
      else expect(result.stdout).toBe('');
      expect(result.stdout).not.toContain('other-message');
      const after = openRepositories(join(concordDir, 'concord.db'));
      try {
        expect(after.agentMessages.get('bound-message')?.status).toBe(bound ? 'delivered' : 'sent');
        expect(after.agentMessages.get('other-message')?.status).toBe('sent');
      } finally {
        after.db.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
