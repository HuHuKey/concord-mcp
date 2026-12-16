import type { Command } from '@commander-js/extra-typings';

import type { Repositories } from '../../db/index.js';
import { computeEffectiveRule } from '../../db/rules.js';
import { openContext } from '../context.js';

/** Hard line budget for deterministic cold-start briefings. */
export const MAX_BRIEF_LINES = 30;

const SHA_RE = /\b[0-9a-f]{7,40}\b/u;

function oneLine(text: string, maxLen = 120): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function extractCommitSha(parts: readonly string[]): string | null {
  for (const part of parts) {
    const match = SHA_RE.exec(part);
    if (match?.[0] !== undefined) return match[0];
  }
  return null;
}

export interface AgentBriefData {
  agentId: string;
  alias: string | null;
  status: string | null;
  roleKey: string | null;
  effectiveSha256: string;
  ruleSummary: string[];
  activeTasks: {
    taskId: string;
    title: string;
    status: string;
    branch: string | null;
    worktree: string | null;
  }[];
  latestHandoff: {
    taskId: string;
    createdAt: string;
    sha: string | null;
    whatChanged: string;
    nextSteps: string[];
    knownRisks: string[];
  } | null;
  unreadCount: number;
  unreadPreviews: { messageId: string; sender: string; preview: string }[];
  blockers: string[];
  lines: string[];
}

/**
 * Deterministically build a <= 30 line cold-start briefing for `agentId` directly
 * from SQLite, replacing endless `/compact` cycles across long-running phases.
 */
export function buildAgentBrief(repos: Repositories, rawAgentId: string): AgentBriefData {
  const agentId = rawAgentId.trim();
  const agent = repos.agents.get(agentId);
  const effective = computeEffectiveRule(repos.db, repos.project, agentId);

  const allTasks = repos.tasks.list();
  const activeTasks = allTasks
    .filter(
      (task) =>
        (task.status === 'active' ||
          task.status === 'assigned' ||
          task.status === 'blocked' ||
          task.status === 'handoff_offered') &&
        (task.agentId === agentId || task.assignedAgentId === agentId),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Find latest handoff across the agent's tasks (active or recent).
  const agentTaskIds = allTasks
    .filter((t) => t.agentId === agentId || t.assignedAgentId === agentId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 10)
    .map((t) => t.taskId);

  let latestHandoff: AgentBriefData['latestHandoff'] = null;
  for (const taskId of agentTaskIds) {
    const handoffs = repos.handoffs.listByTask(taskId);
    const top = handoffs[0];
    if (
      top !== undefined &&
      (latestHandoff === null || top.createdAt.localeCompare(latestHandoff.createdAt) > 0)
    ) {
      const sha = extractCommitSha([
        top.whatChanged,
        ...top.testsRun,
        ...top.nextSteps,
        ...top.decisions,
      ]);
      latestHandoff = {
        taskId: top.taskId,
        createdAt: top.createdAt,
        sha,
        whatChanged: oneLine(top.whatChanged, 110),
        nextSteps: top.nextSteps.slice(0, 2).map((s) => oneLine(s, 90)),
        knownRisks: top.knownRisks.slice(0, 2).map((r) => oneLine(r, 90)),
      };
    }
  }

  // Unread inbox messages (sent or delivered, not yet read/replied).
  const inbox = repos.agentMessages.listByAgent(agentId);
  const unread = inbox.filter(
    (msg) =>
      msg.recipientAgentId === agentId &&
      (msg.status === 'sent' || msg.status === 'delivered') &&
      msg.readAt === null &&
      msg.repliedAt === null,
  );
  const unreadPreviews = unread.slice(0, 3).map((msg) => ({
    messageId: msg.messageId.slice(0, 8),
    sender: msg.senderAgentId,
    preview: oneLine(msg.content, 80),
  }));

  const blockers: string[] = [];
  for (const task of activeTasks) {
    if (task.status === 'blocked') {
      blockers.push(`BLOCKED ${task.taskId}: ${oneLine(task.title, 70)}`);
    }
  }
  if (latestHandoff !== null) {
    for (const risk of latestHandoff.knownRisks) {
      blockers.push(`Risk(${latestHandoff.taskId}): ${risk}`);
    }
  }

  const ruleSummary =
    effective.effectiveContent === ''
      ? []
      : effective.effectiveContent
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .slice(0, 6)
          .map((line) => oneLine(line, 100));

  const lines: string[] = [];
  const label = agent?.alias ? `${agentId} (${agent.alias})` : agentId;
  lines.push(`# Concord Cold-Start Brief: ${label}`);
  lines.push(
    `Status: ${agent?.status ?? 'unregistered'} | Role: ${effective.roleKey ?? '-'} | Rule SHA: ${effective.effectiveSha256.slice(0, 12) || 'none'}`,
  );

  lines.push('## Active Rules');
  if (ruleSummary.length === 0) {
    lines.push('- (none; follow AGENTS.md)');
  } else {
    for (const r of ruleSummary) lines.push(`- ${r}`);
  }

  lines.push(`## Active Tasks (${String(activeTasks.length)})`);
  if (activeTasks.length === 0) {
    lines.push('- (none)');
  } else {
    for (const t of activeTasks.slice(0, 5)) {
      const loc = t.branch ? ` [${t.branch}]` : '';
      lines.push(`- ${t.taskId} (${t.status})${loc}: ${oneLine(t.title, 70)}`);
    }
  }

  lines.push('## Latest Handoff / SHA');
  if (latestHandoff === null) {
    lines.push('- (none)');
  } else {
    const shaPart = latestHandoff.sha !== null ? ` sha=${latestHandoff.sha}` : '';
    lines.push(`- ${latestHandoff.taskId}${shaPart}: ${latestHandoff.whatChanged}`);
    for (const next of latestHandoff.nextSteps) {
      lines.push(`  next: ${next}`);
    }
  }

  lines.push(`## Unread & Blockers (unread=${String(unread.length)}, blockers=${String(blockers.length)})`);
  if (unreadPreviews.length === 0 && blockers.length === 0) {
    lines.push('- (clean)');
  } else {
    for (const u of unreadPreviews) {
      lines.push(`- [unread ${u.messageId} from ${u.sender}] ${u.preview}`);
    }
    for (const b of blockers.slice(0, 3)) {
      lines.push(`- ${b}`);
    }
  }

  const capped = lines.slice(0, MAX_BRIEF_LINES);
  return {
    agentId,
    alias: agent?.alias ?? null,
    status: agent?.status ?? null,
    roleKey: effective.roleKey,
    effectiveSha256: effective.effectiveSha256,
    ruleSummary,
    activeTasks: activeTasks.map((t) => ({
      taskId: t.taskId,
      title: t.title,
      status: t.status,
      branch: t.branch,
      worktree: t.worktree,
    })),
    latestHandoff,
    unreadCount: unread.length,
    unreadPreviews,
    blockers,
    lines: capped,
  };
}

/** Register `concord brief <agentId>` command. */
export function registerBriefCommand(program: Command): void {
  program
    .command('brief <agentId>')
    .description('Print a deterministic <= 30-line cold-start briefing for an agent')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const brief = buildAgentBrief(ctx.repos, agentId);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${brief.lines.join('\n')}\n`);
      } finally {
        ctx.repos.db.close();
      }
    });
}
