import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildAgentBrief, MAX_BRIEF_LINES } from '../../src/cli/commands/brief.js';
import { writeMessages } from '../../src/cli/commands/inbox.js';
import { runRuleInject } from '../../src/cli/commands/rule.js';
import { openRepositories } from '../../src/db/index.js';
import { upsertAgentRule, upsertRoleRule } from '../../src/db/rules.js';
import { bindSessionIdentity } from '../../src/db/session-identity.js';
import {
  PRE_COMPACT_GUIDANCE,
  resolvePendingRuleInjection,
} from '../../src/domain/rule-injection.js';
import {
  PRE_COMPACT_HOOK_COMMAND,
  upsertClaudeHooks,
} from '../../src/install/claude-hooks.js';
import { createServer } from '../../src/server.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-brief-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('concord brief, hook inject CLI, watch/MCP envelopes & installer', () => {
  it('builds a deterministic cold-start briefing strictly <= 30 lines', () => {
    const dir = makeTempDir();
    const repos = openRepositories(join(dir, 'concord.db'), 'local');
    try {
      const agentId = 'codex:coord-1';
      repos.agents.upsert({
        agentId,
        kind: 'codex',
        cwd: dir,
        status: 'active',
      });
      upsertRoleRule(repos.db, repos.project, 'coordinator', 'Own orchestration; never edit production code directly.');
      upsertAgentRule(repos.db, repos.project, { agentId: agentId,
        roleKey: 'coordinator',
        content: 'Keep handoffs under 10 bullets and record clean SHAs.',
      });

      // Create multiple active/blocked tasks and handoffs to test line-cap enforcement
      for (let i = 1; i <= 6; i += 1) {
        repos.tasks.create({
          taskId: `TASK-${String(i)}`,
          title: `Feature wave ${String(i)} with a very long title describing multiple subsystems`,
          agentId,
          status: i === 2 ? 'blocked' : 'active',
          notes: `Working on wave ${String(i)}`,
          expectedFiles: [`src/mod${String(i)}.ts`],
          modules: [],
          domains: [],
          riskTags: [],
          branch: 'feat/per-agent-rules',
          owner: null,
          agent: null,
          worktree: null,
          parentTaskId: null,
        });
      }
      repos.handoffs.create({
        taskId: 'TASK-1',
        status: 'done',
        changedFiles: ['src/db/rules.ts'],
        whatChanged: 'Implemented per-agent rules in commit a1b2c3d4e5f6',
        testsRun: ['vitest run'],
        knownRisks: ['Needs dashboard follow-up PR'],
        assumptions: [],
        decisions: ['Use lazy table creation'],
        guardrailsChecked: ['No new MCP tools'],
        needsReviewFrom: ['reviewer'],
        nextSteps: ['Open PR on HuHuKey/concord-mcp', 'Wire dashboard API'],
        fromAgentId: agentId,
        toAgentId: 'claude:rev-1',
      });

      for (let i = 1; i <= 5; i += 1) {
        repos.agents.upsert({
          agentId: `worker-${String(i)}`,
          kind: 'codex',
          cwd: dir,
          status: 'active',
        });
        handleSendAgentMessage(repos, {
          operation: 'prompt',
          agentId: `worker-${String(i)}`,
          toAgentId: agentId,
          content: `Status ping #${String(i)} awaiting review`,
          expectsReply: true,
          idempotencyKey: `brief-msg-${String(i)}`,
        });
      }

      const brief1 = buildAgentBrief(repos, agentId);
      const brief2 = buildAgentBrief(repos, agentId);
      const text1 = brief1.lines.join('\n');
      const text2 = brief2.lines.join('\n');
      expect(text1).toBe(text2);

      expect(brief1.lines.length).toBeLessThanOrEqual(MAX_BRIEF_LINES);
      expect(text1).toContain('Concord Cold-Start Brief: codex:coord-1');
      expect(text1).toContain('Role: coordinator');
      expect(text1).toContain('TASK-1');
      expect(text1).toContain('sha=a1b2c3d4e5f6');
      expect(text1).toContain('BLOCKED TASK-2');
      expect(text1).toContain('unread=5');
    } finally {
      repos.db.close();
    }
  });

  it('emits PreCompact guidance without touching DB and deduplicates inbox watch/drain envelopes', () => {
    const preCompactJson = runRuleInject({
      trigger: 'pre_compact',
      format: 'hook-json',
    });
    const parsed = z
      .object({
        hookSpecificOutput: z.object({
          hookEventName: z.string(),
          additionalContext: z.string(),
        }),
      })
      .parse(JSON.parse(preCompactJson));
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreCompact');
    expect(parsed.hookSpecificOutput.additionalContext).toBe(PRE_COMPACT_GUIDANCE);

    // Watch envelope dedup + monitor rendering
    const dir = makeTempDir();
    const repos = openRepositories(join(dir, 'concord.db'), 'local');
    try {
      upsertAgentRule(repos.db, repos.project, { agentId: 'grok:watch-1',
        content: 'Always quote file paths in replies.',
      });
      const sync1 = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'watch-sess',
        agentId: 'grok:watch-1',
        provider: 'grok',
        trigger: 'watch_envelope',
      });
      expect(sync1.shouldInject).toBe(true);
      expect(sync1.text).toContain('[Concord Rule Sync');

      const writes: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
      try {
        writeMessages(
          'monitor',
          [
            {
              messageId: 'msg-1',
              senderAgentId: 'coord',
              taskId: null,
              content: 'Hello from coordinator',
              messageKind: 'prompt',
              expectsReply: false,
              deliveryLatencyMs: 5,
            },
          ],
          sync1.text,
        );
      } finally {
        spy.mockRestore();
      }
      expect(writes[0]).toContain('[Concord Rule Sync');
      expect(writes[1]).toContain('Hello from coordinator');

      // Second watch envelope with unchanged hash -> zero rule sync
      const sync2 = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'watch-sess',
        agentId: 'grok:watch-1',
        provider: 'grok',
        trigger: 'watch_envelope',
      });
      expect(sync2.shouldInject).toBe(false);
    } finally {
      repos.db.close();
    }
  });

  it('injects [Concord Rule Sync] once into MCP start_work/update_work envelope without adding new MCP tools', async () => {
    const dir = makeTempDir();
    const repos = openRepositories(join(dir, 'concord.db'), 'local');
    const prevEnv = process.env['CONCORD_AGENT_ID'];
    process.env['CONCORD_AGENT_ID'] = 'claude:mcp-1';
    try {
      upsertAgentRule(repos.db, repos.project, { agentId: 'claude:mcp-1',
        content: 'Verify unit tests before marking done.',
      });
      const server = createServer(repos);
      const client = new Client({ name: 'rule-test', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        // Strict Non-Goal: NO rule-management MCP tools exposed to agents
        const listed = await client.listTools();
        expect(listed.tools.some((t) => t.name.includes('rule'))).toBe(false);

        const contentSchema = z.object({
          content: z.array(z.object({ type: z.string(), text: z.string() })),
        });
        const firstCall = contentSchema.parse(
          await client.callTool({
            name: 'start_work',
            arguments: {
              task_id: 'T-MCP-1',
              title: 'Test rule sync',
              agent_id: 'claude:mcp-1',
              kind: 'claude-code',
            },
          }),
        );
        expect(firstCall.content[0]?.text).toContain('[Concord Rule Sync');
        expect(firstCall.content[0]?.text).toContain('Verify unit tests before marking done.');

        // Second MCP tool call with unchanged rule -> deduped (no duplicate [Concord Rule Sync])
        const secondCall = contentSchema.parse(
          await client.callTool({
            name: 'update_work',
            arguments: {
              operation: 'record',
              task_id: 'T-MCP-1',
              kind: 'progress',
              content: 'Still working',
              agent_id: 'claude:mcp-1',
            },
          }),
        );
        expect(secondCall.content.some((c) => c.text.includes('[Concord Rule Sync'))).toBe(false);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env['CONCORD_AGENT_ID'];
      else process.env['CONCORD_AGENT_ID'] = prevEnv;
      repos.db.close();
    }
  });

  it('idempotently installs PreCompact rule hook in Claude settings', () => {
    const once = upsertClaudeHooks(undefined);
    expect(once).toContain(PRE_COMPACT_HOOK_COMMAND);
    const twice = upsertClaudeHooks(once);
    expect(twice).toBe(once);
    expect(twice.split(PRE_COMPACT_HOOK_COMMAND).length - 1).toBe(1);
  });

  it('skips unbound sessions silently in runRuleInject', () => {
    const dir = makeTempDir();
    const repos = openRepositories(join(dir, 'concord.db'), 'local');
    bindSessionIdentity(repos.db, repos.project, 'codex', 'bound-s', 'codex:a1');
    repos.db.close();

    const out = runRuleInject({
      session: 'unbound-session',
      provider: 'codex',
      trigger: 'session_start',
      format: 'hook-json',
      cwd: dir,
    });
    expect(out).toBe('');
  });
});
