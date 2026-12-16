import { existsSync, statSync } from 'node:fs';

import type { ConcordDatabase } from '../db/connection.js';
import {
  computeEffectiveRule,
  getSessionRuleInjection,
  recordSessionTurnWithoutInject,
  resolveBoundAgentForSession,
  upsertSessionRuleInjection,
  type EffectiveRule,
} from '../db/rules.js';
import { sessionBindingForAgent } from '../db/session-identity.js';

export type RuleInjectionTrigger =
  | 'session_start'
  | 'pre_prompt'
  | 'pre_compact'
  | 'mcp_envelope'
  | 'watch_envelope';

export type RuleInjectionReason =
  | 'pre_compact'
  | 'session_start'
  | 'rule_cleared'
  | 'silent_compact'
  | 'hash_changed'
  | 'ttl_fallback'
  | 'unresolved_agent'
  | 'empty'
  | 'already_synced';

export interface ResolveRuleInjectionInput {
  sessionId: string;
  agentId?: string | undefined;
  provider?: string | undefined;
  trigger: RuleInjectionTrigger;
  transcriptPath?: string | null | undefined;
  /** Override clock for deterministic tests. */
  nowMs?: number | undefined;
  /** Fallback re-sync turn count when no transcript path is available (default: 20). */
  turnThreshold?: number | undefined;
  /** Fallback re-sync TTL in ms when no transcript path is available (default: 2h). */
  ttlMs?: number | undefined;
  /** Persist updated injection state when true (default: true). */
  commit?: boolean | undefined;
}

export interface ResolveRuleInjectionResult {
  shouldInject: boolean;
  reason: RuleInjectionReason;
  agentId: string | undefined;
  effectiveSha256: string;
  text: string;
  warning: string | null;
}

export const DEFAULT_RULE_FALLBACK_TURNS = 20;
export const DEFAULT_RULE_FALLBACK_TTL_MS = 2 * 60 * 60 * 1000;

export const RULE_CLEARED_NOTICE =
  '[Concord Rule Cleared] 原 Agent 专属规则已停用或清空，恢复仅遵循 AGENTS.md。';

export const PRE_COMPACT_GUIDANCE = [
  '[Concord PreCompact Preservation Guidance]',
  '压缩上下文时请优先保留以下高价值信息，丢弃探索性旧日志与重复输出：',
  '1. 当前角色边界与 Agent 专属纪律；',
  '2. 当前活跃任务卡 ID（task_id）与协作分工；',
  '3. 最新干净提交 SHA、分支/worktree 路径与已验证结论；',
  '4. 未闭环阻塞项、待办检查点与显式约束红线。',
].join('\n');

const RULE_PUSH_TAG_RE = /\[concord-rule-sync\s+sha256=([a-f0-9]{0,64})\]/iu;

/** Format a steer push message carrying a verifiable sha256 marker for receipt-gated commit. */
export function formatRulePushMessage(effective: EffectiveRule): string {
  if (effective.effectiveSha256 === '') {
    return `[concord-rule-sync sha256=]\n${RULE_CLEARED_NOTICE}`;
  }
  const roleTag = effective.roleKey !== null ? ` role=${effective.roleKey}` : '';
  return (
    `[concord-rule-sync sha256=${effective.effectiveSha256}]\n` +
    `[Concord Rule Sync agent=${effective.agentId}${roleTag}]\n` +
    effective.effectiveContent
  );
}

/** Extract the rule sha256 tag from a pushed rule-sync message, if present. */
export function extractRulePushSha(content: string): string | undefined {
  const match = RULE_PUSH_TAG_RE.exec(content);
  return match?.[1];
}

/**
 * Commit `last_injected_sha256` ONLY after a rule-push steer message is confirmed read.
 * Prevents failed/undelivered pushes from poisoning future incremental injections.
 */
export function commitRulePushReadReceipt(
  db: ConcordDatabase,
  project: string,
  sessionId: string,
  agentId: string,
  messageContent: string,
  now = new Date().toISOString(),
): boolean {
  const sha = extractRulePushSha(messageContent);
  if (sha === undefined) return false;
  upsertSessionRuleInjection(db, project, {
    sessionId,
    agentId,
    lastInjectedSha256: sha,
    lastTrigger: 'steer_read_receipt',
    turnsSinceInject: 0,
    lastInjectedAt: now,
  });
  return true;
}

function readTranscriptBytes(transcriptPath: string | null | undefined): number | null {
  if (transcriptPath === undefined || transcriptPath === null || transcriptPath.trim() === '') {
    return null;
  }
  try {
    if (!existsSync(transcriptPath)) return null;
    return statSync(transcriptPath).size;
  } catch {
    return null;
  }
}

function renderRuleBlock(
  effective: EffectiveRule,
  compact: boolean,
  silentCompact: boolean,
): string {
  const roleTag = effective.roleKey !== null ? ` role=${effective.roleKey}` : '';
  const shaShort = effective.effectiveSha256.slice(0, 12);
  if (compact) {
    return `[Concord Rule Sync agent=${effective.agentId}${roleTag} sha=${shaShort}]\n${effective.effectiveContent}`;
  }
  const header = silentCompact
    ? `[Concord Agent Rules (re-synced after compact) agent=${effective.agentId}${roleTag} sha=${shaShort}]`
    : `[Concord Agent Rules agent=${effective.agentId}${roleTag} sha=${shaShort}]`;
  return `${header}\n${effective.effectiveContent}`;
}

/**
 * Unified per-agent rule injection state machine shared by hooks, MCP envelopes,
 * and `concord inbox watch`.
 */
export function resolvePendingRuleInjection(
  db: ConcordDatabase,
  project: string,
  input: ResolveRuleInjectionInput,
): ResolveRuleInjectionResult {
  const commit = input.commit ?? true;
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (input.trigger === 'pre_compact') {
    return {
      shouldInject: true,
      reason: 'pre_compact',
      agentId: input.agentId,
      effectiveSha256: '',
      text: PRE_COMPACT_GUIDANCE,
      warning: null,
    };
  }

  const explicitAgent = input.agentId?.trim();
  const envAgent = process.env['CONCORD_AGENT_ID']?.trim();
  const agentId =
    explicitAgent !== undefined && explicitAgent !== ''
      ? explicitAgent
      : envAgent !== undefined && envAgent !== ''
        ? envAgent
        : resolveBoundAgentForSession(db, project, input.sessionId, input.provider);

  if (agentId === undefined || agentId === '') {
    return {
      shouldInject: false,
      reason: 'unresolved_agent',
      agentId: undefined,
      effectiveSha256: '',
      text: '',
      warning: null,
    };
  }

  const rawSessionId = input.sessionId.trim();
  const isSyntheticSession = rawSessionId.startsWith('mcp:') || rawSessionId.startsWith('agent:');
  const resolvedSessionId = isSyntheticSession
    ? (sessionBindingForAgent(db, project, agentId, input.provider)?.sessionId ??
      `agent:${agentId}`)
    : rawSessionId;

  const effective = computeEffectiveRule(db, project, agentId);
  const prev = getSessionRuleInjection(db, project, resolvedSessionId, agentId);
  const transcriptBytes = readTranscriptBytes(input.transcriptPath);
  const silentCompactDetected =
    transcriptBytes !== null &&
    prev !== undefined &&
    prev.lastTranscriptBytes !== null &&
    transcriptBytes < prev.lastTranscriptBytes;

  // 1. Rule cleared/disabled awareness: previously had a non-empty rule, now empty.
  if (prev !== undefined && prev.lastInjectedSha256 !== '' && effective.effectiveSha256 === '') {
    if (commit) {
      upsertSessionRuleInjection(db, project, {
        sessionId: resolvedSessionId,
        agentId,
        lastInjectedSha256: '',
        lastTrigger: input.trigger,
        lastTranscriptBytes: transcriptBytes,
        turnsSinceInject: 0,
        lastInjectedAt: nowIso,
      });
    }
    return {
      shouldInject: true,
      reason: 'rule_cleared',
      agentId,
      effectiveSha256: '',
      text: RULE_CLEARED_NOTICE,
      warning: null,
    };
  }

  // 2. No active rule and nothing to clear.
  if (effective.effectiveSha256 === '') {
    return {
      shouldInject: false,
      reason: 'empty',
      agentId,
      effectiveSha256: '',
      text: '',
      warning: null,
    };
  }

  const isCompactEnvelope =
    input.trigger === 'mcp_envelope' || input.trigger === 'watch_envelope';

  // 3. Force-inject on SessionStart (startup / resume / clear / compact).
  if (input.trigger === 'session_start') {
    if (commit) {
      upsertSessionRuleInjection(db, project, {
        sessionId: resolvedSessionId,
        agentId,
        lastInjectedSha256: effective.effectiveSha256,
        lastTrigger: input.trigger,
        lastTranscriptBytes: transcriptBytes,
        turnsSinceInject: 0,
        lastInjectedAt: nowIso,
      });
    }
    return {
      shouldInject: true,
      reason: 'session_start',
      agentId,
      effectiveSha256: effective.effectiveSha256,
      text: renderRuleBlock(effective, false, false),
      warning: effective.warning,
    };
  }

  // 4. Silent auto-compact detected via shrinking transcript byte size.
  if (silentCompactDetected) {
    if (commit) {
      upsertSessionRuleInjection(db, project, {
        sessionId: resolvedSessionId,
        agentId,
        lastInjectedSha256: effective.effectiveSha256,
        lastTrigger: `${input.trigger}:silent_compact`,
        lastTranscriptBytes: transcriptBytes,
        turnsSinceInject: 0,
        lastInjectedAt: nowIso,
      });
    }
    return {
      shouldInject: true,
      reason: 'silent_compact',
      agentId,
      effectiveSha256: effective.effectiveSha256,
      text: renderRuleBlock(effective, isCompactEnvelope, true),
      warning: effective.warning,
    };
  }

  // 5. Incremental injection on first bind or rule update (hash changed).
  if (prev?.lastInjectedSha256 !== effective.effectiveSha256) {
    if (commit) {
      upsertSessionRuleInjection(db, project, {
        sessionId: resolvedSessionId,
        agentId,
        lastInjectedSha256: effective.effectiveSha256,
        lastTrigger: input.trigger,
        lastTranscriptBytes: transcriptBytes,
        turnsSinceInject: 0,
        lastInjectedAt: nowIso,
      });
    }
    return {
      shouldInject: true,
      reason: 'hash_changed',
      agentId,
      effectiveSha256: effective.effectiveSha256,
      text: renderRuleBlock(effective, isCompactEnvelope, false),
      warning: effective.warning,
    };
  }

  // 6. Conservative turn/TTL fallback when transcript path is unavailable.
  if (transcriptBytes === null && input.trigger === 'pre_prompt') {
    const turnThreshold = input.turnThreshold ?? DEFAULT_RULE_FALLBACK_TURNS;
    const ttlMs = input.ttlMs ?? DEFAULT_RULE_FALLBACK_TTL_MS;
    const nextTurns = prev.turnsSinceInject + 1;
    const lastInjectedMs = Date.parse(prev.lastInjectedAt);
    const elapsedMs = Number.isFinite(lastInjectedMs) ? Math.max(0, nowMs - lastInjectedMs) : 0;
    if (nextTurns >= turnThreshold || elapsedMs >= ttlMs) {
      if (commit) {
        upsertSessionRuleInjection(db, project, {
          sessionId: resolvedSessionId,
          agentId,
          lastInjectedSha256: effective.effectiveSha256,
          lastTrigger: `${input.trigger}:ttl_fallback`,
          lastTranscriptBytes: null,
          turnsSinceInject: 0,
          lastInjectedAt: nowIso,
        });
      }
      return {
        shouldInject: true,
        reason: 'ttl_fallback',
        agentId,
        effectiveSha256: effective.effectiveSha256,
        text: renderRuleBlock(effective, true, false),
        warning: effective.warning,
      };
    }
  }

  // 7. Already synced: zero output, increment turn counter.
  if (commit) {
    recordSessionTurnWithoutInject(db, project, resolvedSessionId, agentId, transcriptBytes);
  }
  return {
    shouldInject: false,
    reason: 'already_synced',
    agentId,
    effectiveSha256: effective.effectiveSha256,
    text: '',
    warning: effective.warning,
  };
}
