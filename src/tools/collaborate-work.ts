import { randomUUID } from 'node:crypto';

import type {
  CollaboratorRole,
  ContributionStatus,
  Repositories,
  TaskCollaboratorRecord,
  TaskContributionRecord,
  TaskContributionReviewRecord,
  TaskRecord,
  TaskUpdateRecord,
} from '../db/index.js';
import { CLAIMED_STATUSES, detectOverlaps, type OverlapWarning } from '../domain/overlap.js';
import type { CollaborateWorkInput } from '../domain/schemas.js';
import { resolvePathsFromCheckout } from '../workspaces/overlap-paths.js';

export type PrTestGateStatus = 'passed' | 'missing' | 'failed';

export interface PrTestGateSummary {
  status: PrTestGateStatus;
  testCount: number;
  passingCount: number;
  failingEntries: string[];
  reason: string | null;
}

export interface ContributionReviewSummary {
  approvedBy: string[];
  changesRequestedBy: string[];
  commentedBy: string[];
  reviewCount: number;
  mergeable: boolean;
  mergeGateReady: boolean;
  testGate: PrTestGateSummary;
  blockingReasons: string[];
}

export interface ContributionWithReviews {
  contribution: TaskContributionRecord;
  reviews: TaskContributionReviewRecord[];
  reviewSummary: ContributionReviewSummary;
}

export type CollaborateWorkResult =
  | {
      action: 'join';
      task: TaskRecord;
      collaborator: TaskCollaboratorRecord;
      collaborators: TaskCollaboratorRecord[];
    }
  | {
      action: 'leave';
      task: TaskRecord;
      removed: boolean;
      collaborators: TaskCollaboratorRecord[];
    }
  | {
      action: 'propose' | 'update_proposal';
      task: TaskRecord;
      contribution: TaskContributionRecord;
      reviewSummary: ContributionReviewSummary;
      overlaps: OverlapWarning[];
      coordinatorNotified: string | null;
    }
  | {
      action: 'review';
      task: TaskRecord;
      contribution: TaskContributionRecord;
      review: TaskContributionReviewRecord;
      reviewSummary: ContributionReviewSummary;
    }
  | {
      action: 'merge';
      task: TaskRecord;
      contribution: TaskContributionRecord;
      reviewSummary: ContributionReviewSummary;
      scopeAdded: string[];
      overlaps: OverlapWarning[];
      coordinatorNotified: string | null;
      recordedUpdates: TaskUpdateRecord[];
    }
  | {
      action: 'close_proposal';
      task: TaskRecord;
      contribution: TaskContributionRecord;
    };

type WithActor<T> = T & { agent_id: string };

const TERMINAL_TASK_STATUSES = new Set(['closed', 'complete']);
const TERMINAL_CONTRIBUTION_STATUSES = new Set<ContributionStatus>(['merged', 'closed']);

function mergeUnique(existing: readonly string[], incoming: readonly string[]): string[] {
  return [...new Set([...existing, ...incoming])];
}

function addedEntries(existing: readonly string[], incoming: readonly string[]): string[] {
  const have = new Set(existing);
  return [...new Set(incoming.filter((value) => !have.has(value)))];
}

function requiredField<T>(value: T | undefined, field: string, action: string): T {
  if (value === undefined) {
    throw new Error(`${field} is required when collaborate_work action is ${action}.`);
  }
  return value;
}

function requireRegisteredAgent(repos: Repositories, agentId: string): void {
  if (repos.agents.get(agentId) === undefined) {
    throw new Error(`Agent ${agentId} is not registered. Call start_work first.`);
  }
}

function requireTask(repos: Repositories, taskId: string): TaskRecord {
  const task = repos.tasks.get(taskId);
  if (task === undefined) {
    throw new Error(`Task ${taskId} does not exist. Call start_work first.`);
  }
  return task;
}

function requireOpenTask(task: TaskRecord, action: string): void {
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    throw new Error(
      `Task ${task.taskId} is ${task.status}; reopen it before running collaborate_work (${action}).`,
    );
  }
}

function requireContribution(
  repos: Repositories,
  taskId: string,
  prNumber: number,
): TaskContributionRecord {
  const contribution = repos.collaborations.getContribution(taskId, prNumber);
  if (contribution === undefined) {
    throw new Error(`Contribution PR #${String(prNumber)} does not exist on task ${taskId}.`);
  }
  return contribution;
}

function isTaskMaintainer(repos: Repositories, task: TaskRecord, agentId: string): boolean {
  if (task.agentId === null || task.agentId === agentId) return true;
  const collab = repos.collaborations.getCollaborator(task.taskId, agentId);
  return collab?.role === 'maintainer';
}

function ensureCollaboratorRole(
  repos: Repositories,
  taskId: string,
  agentId: string,
  fallbackRole: CollaboratorRole,
  branch?: string | null,
  worktree?: string | null,
): TaskCollaboratorRecord {
  const existing = repos.collaborations.getCollaborator(taskId, agentId);
  const role: CollaboratorRole =
    existing?.role === 'maintainer'
      ? 'maintainer'
      : existing?.role === 'contributor' && fallbackRole === 'reviewer'
        ? 'contributor'
        : fallbackRole;
  return repos.collaborations.upsertCollaborator({
    taskId,
    agentId,
    role,
    branch: branch ?? existing?.branch ?? null,
    worktree: worktree ?? existing?.worktree ?? null,
  });
}

/**
 * Derive GitHub PR-style review summary from chronological review records.
 * Each reviewer's latest decisive verdict (`approve` or `request_changes`)
 * determines their current stance.
 */
const ZERO_FAIL_RE =
  /\b(?:0\s+(?:failed|failures?|errors?|err)|(?:failed|failures?|errors?)\s*[:=]\s*0)\b|0\s*(?:个)?(?:失败|报错|异常)|(?:失败|报错|异常)\s*已?(?:修复|解决|清零)|\b(?:failures?|failing)\s+(?:were\s+)?(?:all\s+)?(?:fixed|resolved|cleared)\b/gi;
const FILE_PATH_RE =
  /(?:[\w.@~-]+\/[\w./@-]+|\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|cpp|cc|c|h|hpp)\b)/gi;
const TEST_FAIL_RE =
  /\b(?:fails?|failed|failures?|failing|error|errored|broken|crashed|timeout|timed\s+out|panic)\b|exit(?:ed)?(?:\s+(?:with\s+)?code)?\s*[1-9]\d*|\bnon-zero\b|[✗✘✖]|(?:失败|未通过|报错|异常|超时)/i;
const HYPHEN_NOISE_RE = /\b(?:error|timeout|failure|fail)-[\w-]+\b/gi;

/**
 * Evaluate whether a PR's `tests_run` entries satisfy the Merge Gate.
 * Rejects empty lists (`missing`) or entries containing failure signals (`failed`),
 * while tolerating summary lines such as "42 passed, 0 failed, 0 errors" and
 * file paths containing words like `error-handling.test.ts` or `timeout.py`.
 */
export function evaluatePrTestGate(testsRun: readonly string[]): PrTestGateSummary {
  const cleaned = testsRun.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (cleaned.length === 0) {
    return {
      status: 'missing',
      testCount: 0,
      passingCount: 0,
      failingEntries: [],
      reason: 'PR 尚未附带 tests_run 测试通过凭证。',
    };
  }
  const failingEntries: string[] = [];
  for (const entry of cleaned) {
    const scrubbed = entry
      .replace(FILE_PATH_RE, ' ')
      .replace(HYPHEN_NOISE_RE, ' ')
      .replace(ZERO_FAIL_RE, ' ');
    if (TEST_FAIL_RE.test(scrubbed)) {
      failingEntries.push(entry);
    }
  }
  const passingCount = cleaned.length - failingEntries.length;
  if (failingEntries.length > 0) {
    return {
      status: 'failed',
      testCount: cleaned.length,
      passingCount,
      failingEntries,
      reason: `PR 测试记录包含失败项：${failingEntries.slice(0, 2).join('；')}`,
    };
  }
  return {
    status: 'passed',
    testCount: cleaned.length,
    passingCount,
    failingEntries: [],
    reason: null,
  };
}

function detectFileOverlapsForTask(
  repos: Repositories,
  task: TaskRecord,
  candidateFiles: readonly string[],
): OverlapWarning[] {
  if (candidateFiles.length === 0) return [];
  const activeOthers = repos.tasks
    .list()
    .filter((other) => other.taskId !== task.taskId && CLAIMED_STATUSES.has(other.status));
  if (activeOthers.length === 0) return [];
  const enrichedOthers = activeOthers.map((other) => {
    const openPrFiles = repos.collaborations
      .listContributions(other.taskId)
      .filter((contribution) => !TERMINAL_CONTRIBUTION_STATUSES.has(contribution.status))
      .flatMap((contribution) => contribution.changedFiles);
    return openPrFiles.length === 0
      ? other
      : { ...other, expectedFiles: mergeUnique(other.expectedFiles, openPrFiles) };
  });
  const syntheticTask: TaskRecord = {
    ...task,
    expectedFiles: mergeUnique(task.expectedFiles, candidateFiles),
  };
  const pathsFromCheckout = resolvePathsFromCheckout(repos.checkoutRoot, [
    syntheticTask.expectedFiles,
    ...enrichedOthers.map((other) => other.expectedFiles),
  ]);
  return detectOverlaps(syntheticTask, enrichedOthers, 0, {
    platform: process.platform,
    pathsFromCheckout,
  });
}

function notifyCoordinatorOfOverlaps(
  repos: Repositories,
  opts: {
    actorAgentId: string;
    task: TaskRecord;
    prNumber: number;
    revision: number;
    stage: 'propose' | 'update_proposal' | 'merge';
    overlaps: readonly OverlapWarning[];
  },
): string | null {
  if (opts.overlaps.length === 0) return null;
  const overlapOwnerIds = opts.overlaps.flatMap((o) => {
    const otherTask = repos.tasks.get(o.taskId);
    return [otherTask?.assignedAgentId, otherTask?.agentId];
  });
  const candidateTargets = [
    opts.task.assignedAgentId,
    opts.task.agentId,
    ...overlapOwnerIds,
  ].filter((id): id is string => Boolean(id && id !== opts.actorAgentId));
  const recipient = candidateTargets.find((id) => repos.agents.get(id) !== undefined);
  if (!recipient) return null;

  const idempotencyKey = `overlap:${opts.task.taskId}:pr${String(opts.prNumber)}:rev${String(opts.revision)}:${opts.stage}`;
  const existing = repos.agentMessages.getByIdempotency(opts.actorAgentId, idempotencyKey);
  if (existing !== undefined) return recipient;

  const conflictLines = opts.overlaps
    .slice(0, 5)
    .map((o) => `- ${o.taskId} (${o.title}): ${o.reasons.join('; ')}`);
  const content = [
    `[文件冲突预警] 任务 ${opts.task.taskId} 的 PR #${String(opts.prNumber)} (${opts.stage}) 触碰了并行任务正在修改的文件：`,
    ...conflictLines,
    '请主控 Agent 协调修改顺序或拆分接口边界，避免多人改崩同一模块。',
  ].join('\n');

  try {
    repos.agentMessages.create({
      messageId: `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      channelId: opts.task.channelId,
      taskId: opts.task.taskId,
      senderAgentId: opts.actorAgentId,
      recipientAgentId: recipient,
      replyToMessageId: null,
      content,
      expectsReply: false,
      idempotencyKey,
    });
  } catch {
    return null;
  }
  try {
    repos.events.record({
      taskId: opts.task.taskId,
      channelId: opts.task.channelId,
      tool: 'overlap_coordinator_alert',
      status: 'success',
      detail: `PR #${String(opts.prNumber)} -> ${recipient} (${String(opts.overlaps.length)} overlaps)`,
    });
  } catch {
    // Alert already delivered; the audit event is best-effort.
  }
  return recipient;
}

function notifyCoordinatorOfOverlapsBestEffort(
  repos: Repositories,
  opts: Parameters<typeof notifyCoordinatorOfOverlaps>[1],
): string | null {
  try {
    return notifyCoordinatorOfOverlaps(repos, opts);
  } catch {
    return null;
  }
}

export function summarizeContributionReviews(
  contribution: TaskContributionRecord,
  reviews: readonly TaskContributionReviewRecord[],
): ContributionReviewSummary {
  const latestDecision = new Map<string, 'approve' | 'request_changes'>();
  const commenters = new Set<string>();

  for (const review of reviews) {
    if (review.verdict === 'comment') {
      commenters.add(review.reviewerAgentId);
    } else {
      latestDecision.set(review.reviewerAgentId, review.verdict);
    }
  }

  const approvedBy: string[] = [];
  const changesRequestedBy: string[] = [];
  for (const [reviewer, verdict] of latestDecision.entries()) {
    if (verdict === 'approve') approvedBy.push(reviewer);
    else changesRequestedBy.push(reviewer);
  }

  const blockingReasons: string[] = [];
  if (contribution.status === 'merged') {
    blockingReasons.push('PR is already merged.');
  } else if (contribution.status === 'closed') {
    blockingReasons.push('PR is closed.');
  }
  if (changesRequestedBy.length > 0) {
    blockingReasons.push(`Changes requested by: ${changesRequestedBy.join(', ')}.`);
  }

  const testGate = evaluatePrTestGate(contribution.testsRun);
  const mergeable =
    !TERMINAL_CONTRIBUTION_STATUSES.has(contribution.status) && changesRequestedBy.length === 0;
  return {
    approvedBy,
    changesRequestedBy,
    commentedBy: [...commenters],
    reviewCount: reviews.length,
    mergeable,
    mergeGateReady: mergeable && testGate.status === 'passed',
    testGate,
    blockingReasons,
  };
}

function statusFromReviewSummary(summary: ContributionReviewSummary): ContributionStatus {
  if (summary.changesRequestedBy.length > 0) return 'changes_requested';
  if (summary.approvedBy.length > 0) return 'approved';
  return 'open';
}

export function handleCollaborateWork(
  repos: Repositories,
  input: WithActor<CollaborateWorkInput>,
): CollaborateWorkResult {
  const transact = repos.db.transaction((): CollaborateWorkResult => {
    requireRegisteredAgent(repos, input.agent_id);
    const task = requireTask(repos, input.task_id);

    switch (input.action) {
      case 'join': {
        requireOpenTask(task, input.action);
        const role: CollaboratorRole = input.role ?? 'contributor';
        const collaborator = repos.collaborations.upsertCollaborator({
          taskId: task.taskId,
          agentId: input.agent_id,
          role,
          branch: input.branch ?? null,
          worktree: input.worktree ?? null,
        });
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'join_task',
          status: 'success',
          detail: `${input.agent_id} (${role})`,
        });
        repos.agents.recordActivity(input.agent_id);
        return {
          action: 'join',
          task: updatedTask,
          collaborator,
          collaborators: repos.collaborations.listCollaborators(task.taskId),
        };
      }

      case 'leave': {
        const removed = repos.collaborations.removeCollaborator(task.taskId, input.agent_id);
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'leave_task',
          status: 'success',
          detail: input.agent_id,
        });
        repos.agents.recordActivity(input.agent_id);
        return {
          action: 'leave',
          task: updatedTask,
          removed,
          collaborators: repos.collaborations.listCollaborators(task.taskId),
        };
      }

      case 'propose': {
        requireOpenTask(task, input.action);
        const title = requiredField(input.title, 'title', input.action);
        const whatChanged = requiredField(input.what_changed, 'what_changed', input.action);
        const contribution = repos.collaborations.createContribution({
          taskId: task.taskId,
          authorAgentId: input.agent_id,
          title,
          whatChanged,
          baseVersion: task.version,
          changedFiles: input.changed_files ?? [],
          modules: input.modules ?? [],
          domains: input.domains ?? [],
          riskTags: input.risk_tags ?? [],
          testsRun: input.tests_run ?? [],
          decisions: input.decisions ?? [],
          knownRisks: input.known_risks ?? [],
          assumptions: input.assumptions ?? [],
          nextSteps: input.next_steps ?? [],
          branch: input.branch ?? null,
          worktree: input.worktree ?? null,
        });
        ensureCollaboratorRole(
          repos,
          task.taskId,
          input.agent_id,
          'contributor',
          input.branch ?? null,
          input.worktree ?? null,
        );
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'propose_contribution',
          status: 'success',
          detail: `PR #${String(contribution.prNumber)} by ${input.agent_id}`,
        });
        repos.agents.recordActivity(input.agent_id);
        const overlaps = detectFileOverlapsForTask(repos, updatedTask, contribution.changedFiles);
        const coordinatorNotified =
          input.notify_coordinator === false
            ? null
            : notifyCoordinatorOfOverlapsBestEffort(repos, {
                actorAgentId: input.agent_id,
                task: updatedTask,
                prNumber: contribution.prNumber,
                revision: contribution.revision,
                stage: 'propose',
                overlaps,
              });
        return {
          action: 'propose',
          task: updatedTask,
          contribution,
          reviewSummary: summarizeContributionReviews(contribution, []),
          overlaps,
          coordinatorNotified,
        };
      }

      case 'update_proposal': {
        requireOpenTask(task, input.action);
        const prNumber = requiredField(input.pr_number, 'pr_number', input.action);
        const existing = requireContribution(repos, task.taskId, prNumber);
        if (TERMINAL_CONTRIBUTION_STATUSES.has(existing.status)) {
          throw new Error(
            `Contribution PR #${String(prNumber)} on ${task.taskId} is already ${existing.status}.`,
          );
        }
        if (
          existing.authorAgentId !== input.agent_id &&
          !isTaskMaintainer(repos, task, input.agent_id)
        ) {
          throw new Error(
            `Only PR author (${existing.authorAgentId}), task owner, or a maintainer can update PR #${String(prNumber)}.`,
          );
        }
        const updated = repos.collaborations.updateContributionRevision({
          id: existing.id,
          title: input.title ?? existing.title,
          whatChanged: input.what_changed ?? existing.whatChanged,
          status: 'open',
          changedFiles:
            input.changed_files === undefined
              ? existing.changedFiles
              : mergeUnique(existing.changedFiles, input.changed_files),
          modules:
            input.modules === undefined
              ? existing.modules
              : mergeUnique(existing.modules, input.modules),
          domains:
            input.domains === undefined
              ? existing.domains
              : mergeUnique(existing.domains, input.domains),
          riskTags:
            input.risk_tags === undefined
              ? existing.riskTags
              : mergeUnique(existing.riskTags, input.risk_tags),
          testsRun:
            input.tests_run === undefined ? existing.testsRun : mergeUnique([], input.tests_run),
          decisions:
            input.decisions === undefined
              ? existing.decisions
              : mergeUnique(existing.decisions, input.decisions),
          knownRisks:
            input.known_risks === undefined
              ? existing.knownRisks
              : mergeUnique(existing.knownRisks, input.known_risks),
          assumptions:
            input.assumptions === undefined
              ? existing.assumptions
              : mergeUnique(existing.assumptions, input.assumptions),
          nextSteps: input.next_steps ?? existing.nextSteps,
          branch: input.branch ?? existing.branch,
          worktree: input.worktree ?? existing.worktree,
        });
        if (updated === undefined) {
          throw new Error(`Contribution PR #${String(prNumber)} could not be updated.`);
        }
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'update_contribution',
          status: 'success',
          detail: `PR #${String(prNumber)} rev ${String(updated.revision)}`,
        });
        repos.agents.recordActivity(input.agent_id);
        const reviews = repos.collaborations.listReviews(updated.id);
        const overlaps = detectFileOverlapsForTask(repos, updatedTask, updated.changedFiles);
        const coordinatorNotified =
          input.notify_coordinator === false
            ? null
            : notifyCoordinatorOfOverlapsBestEffort(repos, {
                actorAgentId: input.agent_id,
                task: updatedTask,
                prNumber: updated.prNumber,
                revision: updated.revision,
                stage: 'update_proposal',
                overlaps,
              });
        return {
          action: 'update_proposal',
          task: updatedTask,
          contribution: updated,
          reviewSummary: summarizeContributionReviews(updated, reviews),
          overlaps,
          coordinatorNotified,
        };
      }

      case 'review': {
        requireOpenTask(task, input.action);
        const prNumber = requiredField(input.pr_number, 'pr_number', input.action);
        const verdict = requiredField(input.verdict, 'verdict', input.action);
        const comment = requiredField(input.comment, 'comment', input.action);
        const existing = requireContribution(repos, task.taskId, prNumber);
        if (TERMINAL_CONTRIBUTION_STATUSES.has(existing.status)) {
          throw new Error(
            `Contribution PR #${String(prNumber)} on ${task.taskId} is already ${existing.status}.`,
          );
        }
        if (existing.authorAgentId === input.agent_id && verdict !== 'comment') {
          throw new Error(
            `PR author (${input.agent_id}) cannot submit '${verdict}' on their own PR #${String(prNumber)}; use verdict 'comment' or ask another agent to review.`,
          );
        }
        const review = repos.collaborations.createReview({
          contributionId: existing.id,
          taskId: task.taskId,
          prNumber: existing.prNumber,
          reviewerAgentId: input.agent_id,
          verdict,
          comment,
          revision: existing.revision,
        });
        ensureCollaboratorRole(repos, task.taskId, input.agent_id, 'reviewer');
        const reviews = repos.collaborations.listReviews(existing.id);
        const provisionalSummary = summarizeContributionReviews(existing, reviews);
        const nextStatus = statusFromReviewSummary(provisionalSummary);
        const updatedContribution =
          repos.collaborations.setContributionStatus(existing.id, nextStatus) ?? existing;
        const reviewSummary = summarizeContributionReviews(updatedContribution, reviews);
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'review_contribution',
          status: 'success',
          detail: `PR #${String(prNumber)} ${verdict} by ${input.agent_id}`,
        });
        repos.agents.recordActivity(input.agent_id);
        return {
          action: 'review',
          task: updatedTask,
          contribution: updatedContribution,
          review,
          reviewSummary,
        };
      }

      case 'merge': {
        requireOpenTask(task, input.action);
        const prNumber = requiredField(input.pr_number, 'pr_number', input.action);
        if (!isTaskMaintainer(repos, task, input.agent_id)) {
          throw new Error(
            `Agent ${input.agent_id} cannot merge PR #${String(prNumber)} into ${task.taskId}; only task owner (${task.agentId ?? 'unassigned'}) or a maintainer collaborator can merge.`,
          );
        }
        if (input.expected_version !== undefined && task.version !== input.expected_version) {
          throw new Error(
            `Task ${task.taskId} version conflict: expected ${String(input.expected_version)}, current ${String(task.version)}.`,
          );
        }
        const existing = requireContribution(repos, task.taskId, prNumber);
        if (TERMINAL_CONTRIBUTION_STATUSES.has(existing.status)) {
          throw new Error(
            `Contribution PR #${String(prNumber)} on ${task.taskId} is already ${existing.status}.`,
          );
        }
        const reviews = repos.collaborations.listReviews(existing.id);
        const reviewSummary = summarizeContributionReviews(existing, reviews);
        if (input.force !== true) {
          if (reviewSummary.changesRequestedBy.length > 0) {
            throw new Error(
              `Cannot merge PR #${String(prNumber)}: unresolved changes requested by ${reviewSummary.changesRequestedBy.join(', ')}. Have them approve after updates, or pass force: true.`,
            );
          }
          if (input.require_approval === true && reviewSummary.approvedBy.length === 0) {
            throw new Error(
              `Cannot merge PR #${String(prNumber)}: require_approval is enabled and no reviewer has approved yet.`,
            );
          }
          if (input.require_tests === true && reviewSummary.testGate.status !== 'passed') {
            throw new Error(
              `Cannot merge PR #${String(prNumber)}: ${reviewSummary.testGate.reason ?? 'missing passing test evidence'} Attach passing tests_run via update_proposal, or pass force: true.`,
            );
          }
        }

        const mergedScope = {
          expectedFiles: mergeUnique(task.expectedFiles, existing.changedFiles),
          modules: mergeUnique(task.modules, existing.modules),
          domains: mergeUnique(task.domains, existing.domains),
          riskTags: mergeUnique(task.riskTags, existing.riskTags),
        };
        const scopeAdded = [
          ...addedEntries(task.expectedFiles, existing.changedFiles).map((v) => `file: ${v}`),
          ...addedEntries(task.modules, existing.modules).map((v) => `module: ${v}`),
          ...addedEntries(task.domains, existing.domains).map((v) => `domain: ${v}`),
          ...addedEntries(task.riskTags, existing.riskTags).map((v) => `risk tag: ${v}`),
        ];

        const updatedTask = repos.tasks.mergeScope(task.taskId, task.version, mergedScope);
        if (updatedTask === undefined) {
          throw new Error(
            `Task ${task.taskId} changed concurrently while merging PR #${String(prNumber)}.`,
          );
        }

        const mergedContribution = repos.collaborations.markContributionMerged(
          existing.id,
          input.agent_id,
          updatedTask.version,
        );
        if (mergedContribution === undefined) {
          throw new Error(`Contribution PR #${String(prNumber)} could not be marked merged.`);
        }

        ensureCollaboratorRole(
          repos,
          task.taskId,
          existing.authorAgentId,
          'contributor',
          existing.branch,
          existing.worktree,
        );

        const recordedUpdates: TaskUpdateRecord[] = [];
        const mergeSummaryParts = [
          `[合并 PR #${String(existing.prNumber)} · ${existing.authorAgentId}] ${existing.title}：${existing.whatChanged}`,
        ];
        if (input.reason !== undefined) {
          mergeSummaryParts.push(`合并说明：${input.reason}`);
        }
        recordedUpdates.push(
          repos.taskUpdates.create({
            taskId: task.taskId,
            kind: 'progress',
            content: mergeSummaryParts.join(' '),
            agent: input.agent_id,
          }),
        );
        for (const decision of existing.decisions) {
          recordedUpdates.push(
            repos.taskUpdates.create({
              taskId: task.taskId,
              kind: 'decision',
              content: `[PR #${String(existing.prNumber)}] ${decision}`,
              agent: existing.authorAgentId,
            }),
          );
        }

        repos.ownershipEvents.record({
          taskId: task.taskId,
          transition: 'merge_contribution',
          actorAgentId: input.agent_id,
          fromAgentId: existing.authorAgentId,
          toAgentId: updatedTask.agentId,
          fromStatus: task.status,
          toStatus: updatedTask.status,
          fromVersion: task.version,
          toVersion: updatedTask.version,
          reason:
            input.reason ??
            `Merged PR #${String(existing.prNumber)} (${existing.title}) by ${existing.authorAgentId}`,
        });
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'merge_contribution',
          status: 'success',
          detail: `PR #${String(existing.prNumber)} -> v${String(updatedTask.version)}`,
        });
        repos.agents.recordActivity(input.agent_id);

        const activeOthers = repos.tasks
          .list()
          .filter((other) => other.taskId !== task.taskId && CLAIMED_STATUSES.has(other.status));
        const pathsFromCheckout = resolvePathsFromCheckout(repos.checkoutRoot, [
          updatedTask.expectedFiles,
          ...activeOthers.map((other) => other.expectedFiles),
        ]);
        const overlaps = detectOverlaps(updatedTask, activeOthers, 0, {
          platform: process.platform,
          pathsFromCheckout,
        });

        const coordinatorNotified =
          input.notify_coordinator === false
            ? null
            : notifyCoordinatorOfOverlapsBestEffort(repos, {
                actorAgentId: input.agent_id,
                task: updatedTask,
                prNumber: mergedContribution.prNumber,
                revision: mergedContribution.revision,
                stage: 'merge',
                overlaps,
              });

        return {
          action: 'merge',
          task: updatedTask,
          contribution: mergedContribution,
          reviewSummary: summarizeContributionReviews(mergedContribution, reviews),
          scopeAdded,
          overlaps,
          coordinatorNotified,
          recordedUpdates,
        };
      }

      case 'close_proposal': {
        const prNumber = requiredField(input.pr_number, 'pr_number', input.action);
        const existing = requireContribution(repos, task.taskId, prNumber);
        if (TERMINAL_CONTRIBUTION_STATUSES.has(existing.status)) {
          throw new Error(
            `Contribution PR #${String(prNumber)} on ${task.taskId} is already ${existing.status}.`,
          );
        }
        if (
          existing.authorAgentId !== input.agent_id &&
          !isTaskMaintainer(repos, task, input.agent_id)
        ) {
          throw new Error(
            `Only PR author (${existing.authorAgentId}), task owner, or a maintainer can close PR #${String(prNumber)}.`,
          );
        }
        const closed = repos.collaborations.markContributionClosed(
          existing.id,
          input.agent_id,
          input.reason ?? null,
        );
        if (closed === undefined) {
          throw new Error(`Contribution PR #${String(prNumber)} could not be closed.`);
        }
        const updatedTask = repos.tasks.touchActivity(task.taskId) ?? task;
        repos.events.record({
          taskId: task.taskId,
          channelId: task.channelId,
          tool: 'close_contribution',
          status: 'success',
          detail: `PR #${String(prNumber)} closed by ${input.agent_id}`,
        });
        repos.agents.recordActivity(input.agent_id);
        return {
          action: 'close_proposal',
          task: updatedTask,
          contribution: closed,
        };
      }
    }
  });
  return transact.immediate();
}
