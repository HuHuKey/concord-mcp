import { deriveLiveness, type Liveness } from '../domain/presence.js';
import type {
  HandoffRecord,
  OwnershipEventRecord,
  Repositories,
  ReviewRecord,
  TaskCollaboratorRecord,
  TaskRecord,
  TaskUpdateRecord,
  AgentMessageRecord,
} from '../db/index.js';
import {
  summarizeContributionReviews,
  type ContributionWithReviews,
} from './collaborate-work.js';
import type { GetTaskContextInput } from '../domain/operations.js';
import { detectOverlaps, type OverlapWarning } from '../domain/overlap.js';
import { resolvePathsFromCheckout } from '../workspaces/overlap-paths.js';

export interface TaskContextResult {
  task: TaskRecord;
  ownerLiveness: Liveness | 'unregistered' | null;
  updates: TaskUpdateRecord[];
  latestHandoff: HandoffRecord | undefined;
  latestReview: ReviewRecord | undefined;
  overlaps: OverlapWarning[];
  pendingHandoff: HandoffRecord | undefined;
  ownershipHistory: OwnershipEventRecord[];
  messages: AgentMessageRecord[];
  collaborators: TaskCollaboratorRecord[];
  contributions: ContributionWithReviews[];
}

/** Superseded decisions stay in the log but are hidden unless the caller asks for them. */
function visibleUpdates(
  updates: TaskUpdateRecord[],
  includeSuperseded: boolean,
): TaskUpdateRecord[] {
  return includeSuperseded ? updates : updates.filter((update) => update.supersededBy === null);
}

export function handleGetTaskContext(
  repos: Repositories,
  input: GetTaskContextInput,
): TaskContextResult {
  const task = repos.tasks.get(input.task_id);
  if (!task) {
    throw new Error(`Task "${input.task_id}" is not claimed. Call start_work first.`);
  }

  let overlaps: OverlapWarning[] = [];
  if (task.status === 'active') {
    const activeOthers = repos.tasks
      .list()
      .filter((candidate) => candidate.taskId !== task.taskId && candidate.status === 'active');
    const pathsFromCheckout = resolvePathsFromCheckout(repos.checkoutRoot, [
      task.expectedFiles,
      ...activeOthers.map((candidate) => candidate.expectedFiles),
    ]);
    overlaps = detectOverlaps(task, activeOthers, 0, {
      platform: process.platform,
      pathsFromCheckout,
    });
  }

  return {
    task,
    ownerLiveness:
      task.agentId === null
        ? null
        : (() => {
            const owner = repos.agents.get(task.agentId);
            return owner === undefined
              ? 'unregistered'
              : deriveLiveness(owner.lastSeen, Date.now());
          })(),
    updates: visibleUpdates(
      repos.taskUpdates.listByTask(task.taskId),
      input.include_superseded === true,
    ),
    latestHandoff: repos.handoffs.latestForTask(task.taskId),
    latestReview: repos.reviews.latestForTask(task.taskId),
    overlaps,
    pendingHandoff: repos.handoffs.pendingForTask(task.taskId),
    ownershipHistory: repos.ownershipEvents.listByTask(task.taskId),
    messages: repos.agentMessages.listByTask(task.taskId),
    collaborators: repos.collaborations.listCollaborators(task.taskId),
    contributions: (() => {
      const reviewsByContribution = new Map<number, ReturnType<typeof repos.collaborations.listReviews>>();
      for (const review of repos.collaborations.listReviewsByTask(task.taskId)) {
        const list = reviewsByContribution.get(review.contributionId) ?? [];
        list.push(review);
        reviewsByContribution.set(review.contributionId, list);
      }
      return repos.collaborations.listContributions(task.taskId).map((contribution) => {
        const reviews = reviewsByContribution.get(contribution.id) ?? [];
        return {
          contribution,
          reviews,
          reviewSummary: summarizeContributionReviews(contribution, reviews),
        };
      });
    })(),
  };
}
