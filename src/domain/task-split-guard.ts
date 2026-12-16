import type { TaskRecord } from '../db/index.js';
import { CLAIMED_STATUSES } from './overlap.js';

export interface RelatedTaskWarning {
  taskId: string;
  title: string;
  ownerAgentId: string | null;
  status: TaskRecord['status'];
  reason: string;
}

const ROLE_OR_STAGE_SUFFIX_RE =
  /(?:[-_](?:audit|dev|dsh|cpu|gpu|run|exp|eval|test|review|rev|verify|check|impl|code|train|smoke|summary|exec|spec|plan|coord|v\d+))+$/iu;

const OPEN_SHARED_STATUSES = new Set<TaskRecord['status']>([
  ...CLAIMED_STATUSES,
  'review_ready',
]);

/** Strip trailing role/stage suffixes (e.g. `-DEV`, `-AUDIT`, `-DSH`) to compare task stems. */
export function normalizeTaskStem(taskId: string): string {
  const trimmed = taskId.trim();
  const stripped = trimmed.replace(ROLE_OR_STAGE_SUFFIX_RE, '');
  return (stripped.length >= 4 ? stripped : trimmed).toUpperCase();
}

function isSegmentPrefix(shorter: string, longer: string): boolean {
  if (shorter.length < 6 || longer.length <= shorter.length) return false;
  if (!longer.startsWith(shorter)) return false;
  const boundary = longer[shorter.length];
  return boundary === '-' || boundary === '_';
}

/**
 * Detect existing open tasks that look like the same logical task being split
 * into separate role/stage cards (e.g. `FOO-20261216-DEV` alongside
 * `FOO-20261216` or `FOO-20261216-AUDIT`).
 *
 * Pure advisory check: callers with an explicit `parent_task_id` are treated
 * as intentional subtasks and are not flagged.
 */
export function findRelatedActiveTasks(
  candidateTaskId: string,
  parentTaskId: string | null,
  existingTasks: readonly TaskRecord[],
): RelatedTaskWarning[] {
  if (parentTaskId !== null) return [];
  const candidateUpper = candidateTaskId.trim().toUpperCase();
  const candidateStem = normalizeTaskStem(candidateTaskId);
  const warnings: RelatedTaskWarning[] = [];

  for (const task of existingTasks) {
    if (task.taskId === candidateTaskId) continue;
    if (!OPEN_SHARED_STATUSES.has(task.status)) continue;

    const existingUpper = task.taskId.trim().toUpperCase();
    const existingStem = normalizeTaskStem(task.taskId);

    let reason: string | undefined;
    if (candidateStem === existingStem) {
      reason = `same base stem "${candidateStem}"`;
    } else if (isSegmentPrefix(existingUpper, candidateUpper)) {
      reason = `suffixed variant of active task "${task.taskId}"`;
    } else if (isSegmentPrefix(candidateUpper, existingUpper)) {
      reason = `base task of active variant "${task.taskId}"`;
    }

    if (reason !== undefined) {
      warnings.push({
        taskId: task.taskId,
        title: task.title,
        ownerAgentId: task.agentId,
        status: task.status,
        reason,
      });
    }
  }

  return warnings;
}
