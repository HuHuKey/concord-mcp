import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { observeHookEvent } from '../../src/cli/commands/inbox-observe.js';
import { openRepositories } from '../../src/db/index.js';
import {
  computeEffectiveRule,
  deleteAgentRule,
  getSessionRuleInjection,
  RULE_LENGTH_WARNING_THRESHOLD,
  setAgentRuleEnabled,
  upsertAgentRule,
  upsertRoleRule,
} from '../../src/db/rules.js';
import { bindSessionIdentity } from '../../src/db/session-identity.js';
import {
  commitRulePushReadReceipt,
  formatRulePushMessage,
  PRE_COMPACT_GUIDANCE,
  resolvePendingRuleInjection,
  RULE_CLEARED_NOTICE,
} from '../../src/domain/rule-injection.js';
import { sessionKey } from '../../src/domain/receipts.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';

const tempDirs: string[] = [];

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'concord-rule-test-'));
  tempDirs.push(dir);
  return { dir, dbPath: join(dir, 'concord.db') };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('per-agent rules & resolvePendingRuleInjection', () => {
  it('merges role + agent rules, warns when > 800 chars, and emits revocation notice on disable/clear', () => {
    const { dbPath } = makeTempDb();
    const repos = openRepositories(dbPath, 'local');
    try {
      upsertRoleRule(repos.db, repos.project, 'reviewer', 'Always verify git diff before approving.');
      const longExtra = 'x'.repeat(RULE_LENGTH_WARNING_THRESHOLD);
      const saved = upsertAgentRule(repos.db, repos.project, { agentId: 'claude:rev-1',
        roleKey: 'reviewer',
        content: longExtra,
      });
      expect(saved.effective.effectiveContent).toContain('Always verify git diff');
      expect(saved.effective.effectiveContent).toContain(longExtra);
      expect(saved.effective.warning).not.toBeNull();

      // Replace with concise rule for clean injection tests
      upsertAgentRule(repos.db, repos.project, { agentId: 'claude:rev-1',
        roleKey: 'reviewer',
        content: 'Never merge without green tests.',
      });
      bindSessionIdentity(repos.db, repos.project, 'claude-code', 'sess-1', 'claude:rev-1');

      const first = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-1',
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(first.shouldInject).toBe(true);
      expect(first.reason).toBe('hash_changed');
      expect(first.text).toContain('Always verify git diff');
      expect(first.text).toContain('Never merge without green tests.');

      // Disable rule -> emits revocation notice once, then clears hash
      setAgentRuleEnabled(repos.db, repos.project, 'claude:rev-1', false);
      const revoked = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-1',
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(revoked.shouldInject).toBe(true);
      expect(revoked.reason).toBe('rule_cleared');
      expect(revoked.text).toBe(RULE_CLEARED_NOTICE);

      // Next turn after revocation -> zero output
      const afterRevoke = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-1',
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(afterRevoke.shouldInject).toBe(false);
      expect(afterRevoke.text).toBe('');

      // Re-enable, inject, then delete rule -> also emits revocation notice once
      setAgentRuleEnabled(repos.db, repos.project, 'claude:rev-1', true);
      const reEnabled = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-1',
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(reEnabled.shouldInject).toBe(true);

      deleteAgentRule(repos.db, repos.project, 'claude:rev-1');
      const deleted = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-1',
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(deleted.shouldInject).toBe(true);
      expect(deleted.reason).toBe('rule_cleared');
      expect(deleted.text).toBe(RULE_CLEARED_NOTICE);
    } finally {
      repos.db.close();
    }
  });

  it('forces re-injection on SessionStart (including compact) even when hash is unchanged', () => {
    const { dbPath } = makeTempDb();
    const repos = openRepositories(dbPath, 'local');
    try {
      upsertAgentRule(repos.db, repos.project, { agentId: 'codex:worker-1',
        content: 'Run typecheck before every handoff.',
      });
      bindSessionIdentity(repos.db, repos.project, 'codex', 'sess-compact', 'codex:worker-1');

      const start1 = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-compact',
        provider: 'codex',
        trigger: 'session_start',
      });
      expect(start1.shouldInject).toBe(true);
      expect(start1.reason).toBe('session_start');

      // Normal pre_prompt with same hash -> zero output & increments turns_since_inject
      const prompt1 = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-compact',
        provider: 'codex',
        trigger: 'pre_prompt',
      });
      expect(prompt1.shouldInject).toBe(false);
      expect(prompt1.text).toBe('');
      expect(
        getSessionRuleInjection(repos.db, repos.project, 'sess-compact', 'codex:worker-1')
          ?.turnsSinceInject,
      ).toBe(1);

      // SessionStart (compact) -> forces re-inject despite identical sha256 and resets turns
      const startCompact = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-compact',
        provider: 'codex',
        trigger: 'session_start',
      });
      expect(startCompact.shouldInject).toBe(true);
      expect(startCompact.reason).toBe('session_start');
      expect(startCompact.text).toContain('Run typecheck before every handoff.');
      expect(
        getSessionRuleInjection(repos.db, repos.project, 'sess-compact', 'codex:worker-1')
          ?.turnsSinceInject,
      ).toBe(0);

      // Modify rule -> single incremental injection on pre_prompt, then silence
      upsertAgentRule(repos.db, repos.project, { agentId: 'codex:worker-1',
        content: 'Run typecheck AND vitest before every handoff.',
      });
      const updated = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-compact',
        provider: 'codex',
        trigger: 'pre_prompt',
      });
      expect(updated.shouldInject).toBe(true);
      expect(updated.reason).toBe('hash_changed');
      expect(updated.text).toContain('AND vitest');

      const quiet = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-compact',
        provider: 'codex',
        trigger: 'pre_prompt',
      });
      expect(quiet.shouldInject).toBe(false);
      expect(quiet.text).toBe('');
    } finally {
      repos.db.close();
    }
  });

  it('detects silent auto-compact via transcript byte-shrink and falls back to turn/TTL thresholds without transcript', () => {
    const { dir, dbPath } = makeTempDb();
    const transcriptPath = join(dir, 'transcript.jsonl');
    const repos = openRepositories(dbPath, 'local');
    try {
      upsertAgentRule(repos.db, repos.project, { agentId: 'dsh:worker-2',
        content: 'Keep commits atomic.',
      });
      bindSessionIdentity(repos.db, repos.project, 'deepseek', 'sess-tx', 'dsh:worker-2');

      // Initial transcript size = 500 bytes
      writeFileSync(transcriptPath, 'a'.repeat(500), 'utf8');
      const init = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-tx',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        transcriptPath,
      });
      expect(init.shouldInject).toBe(true);

      // Transcript grows to 900 bytes -> no injection
      writeFileSync(transcriptPath, 'a'.repeat(900), 'utf8');
      const grown = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-tx',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        transcriptPath,
      });
      expect(grown.shouldInject).toBe(false);

      // Transcript shrinks strictly to 200 bytes -> silent compact detected!
      writeFileSync(transcriptPath, 'b'.repeat(200), 'utf8');
      const shrunk = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-tx',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        transcriptPath,
      });
      expect(shrunk.shouldInject).toBe(true);
      expect(shrunk.reason).toBe('silent_compact');
      expect(shrunk.text).toContain('Keep commits atomic.');

      // Subsequent turn at same 200 bytes -> silent
      const stable = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-tx',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        transcriptPath,
      });
      expect(stable.shouldInject).toBe(false);

      // Now test no-transcript turn threshold & TTL fallback
      upsertAgentRule(repos.db, repos.project, {
        agentId: 'dsh:worker-3',
        content: 'Keep commits atomic.',
      });
      bindSessionIdentity(repos.db, repos.project, 'deepseek', 'sess-ttl', 'dsh:worker-3');
      const t0 = 1_700_000_000_000;
      const first = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-ttl',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        nowMs: t0,
        turnThreshold: 3,
        ttlMs: 60_000,
      });
      expect(first.shouldInject).toBe(true);

      // Turns 1 and 2 -> no inject
      expect(
        resolvePendingRuleInjection(repos.db, repos.project, {
          sessionId: 'sess-ttl',
          provider: 'deepseek',
          trigger: 'pre_prompt',
          nowMs: t0 + 1_000,
          turnThreshold: 3,
          ttlMs: 60_000,
        }).shouldInject,
      ).toBe(false);
      expect(
        resolvePendingRuleInjection(repos.db, repos.project, {
          sessionId: 'sess-ttl',
          provider: 'deepseek',
          trigger: 'pre_prompt',
          nowMs: t0 + 2_000,
          turnThreshold: 3,
          ttlMs: 60_000,
        }).shouldInject,
      ).toBe(false);

      // Turn 3 -> hits turnThreshold -> ttl_fallback re-injects and resets counter
      const turnHit = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-ttl',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        nowMs: t0 + 3_000,
        turnThreshold: 3,
        ttlMs: 60_000,
      });
      expect(turnHit.shouldInject).toBe(true);
      expect(turnHit.reason).toBe('ttl_fallback');

      // Time exceeds ttlMs -> triggers ttl_fallback even on turn 1
      const ttlHit = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-ttl',
        provider: 'deepseek',
        trigger: 'pre_prompt',
        nowMs: t0 + 3_000 + 61_000,
        turnThreshold: 20,
        ttlMs: 60_000,
      });
      expect(ttlHit.shouldInject).toBe(true);
      expect(ttlHit.reason).toBe('ttl_fallback');

      // PreCompact returns fixed preservation guidance
      const preCompact = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId: 'sess-ttl',
        trigger: 'pre_compact',
      });
      expect(preCompact.shouldInject).toBe(true);
      expect(preCompact.text).toBe(PRE_COMPACT_GUIDANCE);
    } finally {
      repos.db.close();
    }
  });

  it('does not pollute last_injected_sha256 on failed steer push, and commits hash only on read receipt', () => {
    const { dbPath } = makeTempDb();
    const repos = openRepositories(dbPath, 'local');
    try {
      const agentId = 'claude:push-target';
      const sessionId = 'sess-push';
      repos.agents.upsert({
        agentId: 'concord:rule-manager',
        kind: 'operator',
        cwd: '/tmp/repo',
        status: 'active',
      });
      repos.agents.upsert({
        agentId,
        kind: 'claude-code',
        cwd: '/tmp/repo',
        status: 'active',
      });
      bindSessionIdentity(repos.db, repos.project, 'claude-code', sessionId, agentId);
      upsertAgentRule(repos.db, repos.project, { agentId: agentId,
        content: 'Never force-push main.',
      });

      const effective = computeEffectiveRule(repos.db, repos.project, agentId);
      const pushContent = formatRulePushMessage(effective);
      const sent = handleSendAgentMessage(repos, {
        operation: 'prompt',
        agentId: 'concord:rule-manager',
        toAgentId: agentId,
        content: pushContent,
        expectsReply: false,
        idempotencyKey: 'rule-push-test-1',
      });

      // Steer push queued (or failed before delivery) MUST NOT commit last_injected_sha256 yet
      expect(getSessionRuleInjection(repos.db, repos.project, sessionId, agentId)).toBeUndefined();

      // Simulate delivery + read receipt observed via hook prompt containing rendered message id
      repos.agentMessages.claimPendingForRecipient(agentId, 'claude-code', {
        session: sessionKey(sessionId),
        via: 'hook',
      });
      const hookPayload = JSON.stringify({
        session_id: sessionId,
        hook_event_name: 'UserPromptSubmit',
        prompt: `[concord from concord:rule-manager id=${sent.message.messageId} no-reply-needed]\n${pushContent}`,
      });
      const obs = observeHookEvent(repos, agentId, hookPayload, 'claude-code');
      expect(obs.read).toContain(sent.message.messageId);

      // Now last_injected_sha256 IS committed to the effective sha256!
      const state = getSessionRuleInjection(repos.db, repos.project, sessionId, agentId);
      expect(state?.lastInjectedSha256).toBe(effective.effectiveSha256);

      // Subsequent pre_prompt is silent (zero duplicate injection)
      const next = resolvePendingRuleInjection(repos.db, repos.project, {
        sessionId,
        agentId,
        provider: 'claude-code',
        trigger: 'pre_prompt',
      });
      expect(next.shouldInject).toBe(false);
      expect(next.text).toBe('');

      // Direct non-rule message does not affect hash
      expect(
        commitRulePushReadReceipt(repos.db, repos.project, sessionId, agentId, 'ordinary message'),
      ).toBe(false);
    } finally {
      repos.db.close();
    }
  });

  it('handles multi-process concurrent SQLite WAL reads and writes without lock errors', async () => {
    const { dbPath } = makeTempDb();
    // Initialize DB & tables once before spawning concurrent writers
    const initRepos = openRepositories(dbPath, 'local');
    upsertRoleRule(initRepos.db, initRepos.project, 'worker', 'Base worker discipline.');
    initRepos.db.close();

    const workerScript = `
      import Database from 'better-sqlite3';
      const dbPath = process.argv[1];
      const idx = process.argv[2];
      const db = new Database(dbPath);
      db.pragma('busy_timeout = 10000');
      db.pragma('journal_mode = WAL');
      const now = new Date().toISOString();
      for (let i = 0; i < 25; i++) {
        db.prepare(
          'INSERT INTO agent_rules (project, agent_id, role_key, content, enabled, sha256, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT(project, agent_id) DO UPDATE SET content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at'
        ).run('local', 'agent-' + idx, 'worker', 'rule-' + idx + '-' + i, 'sha-' + idx + '-' + i, now);
        db.prepare(
          'INSERT INTO session_rule_injections (project, session_id, agent_id, last_injected_sha256, last_trigger, last_transcript_bytes, turns_since_inject, last_injected_at) VALUES (?, ?, ?, ?, ?, NULL, 0, ?) ON CONFLICT(project, session_id, agent_id) DO UPDATE SET last_injected_sha256=excluded.last_injected_sha256, turns_since_inject=turns_since_inject+1'
        ).run('local', 'sess-' + idx, 'agent-' + idx, 'sha-' + idx + '-' + i, 'pre_prompt', now);
        db.prepare('SELECT count(*) AS c FROM agent_rules WHERE project = ?').get('local');
      }
      db.close();
    `;

    const workers = Array.from({ length: 6 }, (_, i) => {
      return new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, dbPath, String(i)], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Worker ${String(i)} exited ${String(code)}: ${stderr}`));
        });
      });
    });

    await Promise.all(workers);

    const verify = openRepositories(dbPath, 'local');
    try {
      const countRow = z
        .object({ c: z.number() })
        .parse(
          verify.db.prepare('SELECT count(*) AS c FROM agent_rules WHERE project = ?').get('local'),
        );
      expect(countRow.c).toBe(6);
    } finally {
      verify.db.close();
    }
  });
});
