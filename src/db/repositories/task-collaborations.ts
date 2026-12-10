import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { LOCAL_PROJECT } from '../project-scope-migration.js';
import {
  parseTaskCollaboratorRow,
  parseTaskContributionReviewRow,
  parseTaskContributionRow,
  serializeStringArray,
  type CollaboratorRole,
  type ContributionReviewVerdict,
  type ContributionStatus,
  type TaskCollaboratorRecord,
  type TaskContributionRecord,
  type TaskContributionReviewRecord,
} from '../rows.js';

export interface UpsertCollaborator {
  taskId: string;
  agentId: string;
  role: CollaboratorRole;
  branch?: string | null | undefined;
  worktree?: string | null | undefined;
}

export interface NewTaskContribution {
  taskId: string;
  authorAgentId: string;
  title: string;
  whatChanged: string;
  baseVersion: number;
  changedFiles: readonly string[];
  modules: readonly string[];
  domains: readonly string[];
  riskTags: readonly string[];
  testsRun: readonly string[];
  decisions: readonly string[];
  knownRisks: readonly string[];
  assumptions: readonly string[];
  nextSteps: readonly string[];
  branch: string | null;
  worktree: string | null;
}

export interface UpdateContributionRevision {
  id: number;
  title: string;
  whatChanged: string;
  status: ContributionStatus;
  changedFiles: readonly string[];
  modules: readonly string[];
  domains: readonly string[];
  riskTags: readonly string[];
  testsRun: readonly string[];
  decisions: readonly string[];
  knownRisks: readonly string[];
  assumptions: readonly string[];
  nextSteps: readonly string[];
  branch: string | null;
  worktree: string | null;
}

export interface NewContributionReview {
  contributionId: number;
  taskId: string;
  prNumber: number;
  reviewerAgentId: string;
  verdict: ContributionReviewVerdict;
  comment: string;
  revision: number;
}

export interface TaskCollaborationRepository {
  upsertCollaborator(input: UpsertCollaborator): TaskCollaboratorRecord;
  removeCollaborator(taskId: string, agentId: string): boolean;
  getCollaborator(taskId: string, agentId: string): TaskCollaboratorRecord | undefined;
  listCollaborators(taskId: string): TaskCollaboratorRecord[];
  listCollaboratorsForTasks(taskIds: readonly string[]): TaskCollaboratorRecord[];

  createContribution(input: NewTaskContribution): TaskContributionRecord;
  getContributionById(id: number): TaskContributionRecord | undefined;
  getContribution(taskId: string, prNumber: number): TaskContributionRecord | undefined;
  listContributions(taskId: string): TaskContributionRecord[];
  listOpenContributionsForTasks(taskIds: readonly string[]): TaskContributionRecord[];
  updateContributionRevision(input: UpdateContributionRevision): TaskContributionRecord | undefined;
  setContributionStatus(id: number, status: ContributionStatus): TaskContributionRecord | undefined;
  markContributionMerged(
    id: number,
    mergedByAgentId: string,
    mergeCommitVersion: number,
  ): TaskContributionRecord | undefined;
  markContributionClosed(
    id: number,
    closedByAgentId: string,
    reason: string | null,
  ): TaskContributionRecord | undefined;

  createReview(input: NewContributionReview): TaskContributionReviewRecord;
  listReviews(contributionId: number): TaskContributionReviewRecord[];
  listReviewsByTask(taskId: string): TaskContributionReviewRecord[];
}

const rawListSchema = z.array(z.unknown());
const maxPrRowSchema = z.object({ max_pr: z.number().int().nullable() });

export function createTaskCollaborationRepository(
  db: ConcordDatabase,
  project: string = LOCAL_PROJECT,
): TaskCollaborationRepository {
  const upsertCollaboratorStmt = db.prepare(`
    INSERT INTO task_collaborators (
      project, task_id, agent_id, role, branch, worktree, joined_at, updated_at
    ) VALUES (
      @project, @task_id, @agent_id, @role, @branch, @worktree, @now, @now
    )
    ON CONFLICT(project, task_id, agent_id) DO UPDATE SET
      role = excluded.role,
      branch = COALESCE(excluded.branch, task_collaborators.branch),
      worktree = COALESCE(excluded.worktree, task_collaborators.worktree),
      updated_at = excluded.updated_at
  `);
  const removeCollaboratorStmt = db.prepare(
    'DELETE FROM task_collaborators WHERE project = ? AND task_id = ? AND agent_id = ?',
  );
  const getCollaboratorStmt = db.prepare(
    'SELECT * FROM task_collaborators WHERE project = ? AND task_id = ? AND agent_id = ?',
  );
  const listCollaboratorsStmt = db.prepare(
    'SELECT * FROM task_collaborators WHERE project = ? AND task_id = ? ORDER BY joined_at ASC, agent_id ASC',
  );

  const maxPrNumberStmt = db.prepare(
    'SELECT MAX(pr_number) AS max_pr FROM task_contributions WHERE project = ? AND task_id = ?',
  );
  const insertContributionStmt = db.prepare(`
    INSERT INTO task_contributions (
      project, task_id, pr_number, author_agent_id, title, what_changed,
      status, base_version, revision, changed_files, modules, domains,
      risk_tags, tests_run, decisions, known_risks, assumptions, next_steps,
      branch, worktree, created_at, updated_at
    ) VALUES (
      @project, @task_id, @pr_number, @author_agent_id, @title, @what_changed,
      'open', @base_version, 1, @changed_files, @modules, @domains,
      @risk_tags, @tests_run, @decisions, @known_risks, @assumptions, @next_steps,
      @branch, @worktree, @now, @now
    )
  `);
  const getContributionByIdStmt = db.prepare(
    'SELECT * FROM task_contributions WHERE project = ? AND id = ?',
  );
  const getContributionByNumberStmt = db.prepare(
    'SELECT * FROM task_contributions WHERE project = ? AND task_id = ? AND pr_number = ?',
  );
  const listContributionsStmt = db.prepare(
    'SELECT * FROM task_contributions WHERE project = ? AND task_id = ? ORDER BY pr_number ASC',
  );
  const updateContributionRevisionStmt = db.prepare(`
    UPDATE task_contributions
    SET title = @title,
        what_changed = @what_changed,
        status = @status,
        revision = revision + 1,
        changed_files = @changed_files,
        modules = @modules,
        domains = @domains,
        risk_tags = @risk_tags,
        tests_run = @tests_run,
        decisions = @decisions,
        known_risks = @known_risks,
        assumptions = @assumptions,
        next_steps = @next_steps,
        branch = @branch,
        worktree = @worktree,
        updated_at = @updated_at
    WHERE project = @project AND id = @id
  `);
  const setContributionStatusStmt = db.prepare(`
    UPDATE task_contributions
    SET status = @status, updated_at = @updated_at
    WHERE project = @project AND id = @id
  `);
  const markMergedStmt = db.prepare(`
    UPDATE task_contributions
    SET status = 'merged',
        merged_by_agent_id = @merged_by_agent_id,
        merged_at = @merged_at,
        merge_commit_version = @merge_commit_version,
        updated_at = @merged_at
    WHERE project = @project AND id = @id
  `);
  const markClosedStmt = db.prepare(`
    UPDATE task_contributions
    SET status = 'closed',
        closed_by_agent_id = @closed_by_agent_id,
        closed_at = @closed_at,
        close_reason = @close_reason,
        updated_at = @closed_at
    WHERE project = @project AND id = @id
  `);

  const insertReviewStmt = db.prepare(`
    INSERT INTO task_contribution_reviews (
      project, contribution_id, task_id, pr_number, reviewer_agent_id,
      verdict, comment, revision, created_at
    ) VALUES (
      @project, @contribution_id, @task_id, @pr_number, @reviewer_agent_id,
      @verdict, @comment, @revision, @created_at
    )
  `);
  const getReviewByIdStmt = db.prepare(
    'SELECT * FROM task_contribution_reviews WHERE project = ? AND id = ?',
  );
  const listReviewsStmt = db.prepare(
    'SELECT * FROM task_contribution_reviews WHERE project = ? AND contribution_id = ? ORDER BY id ASC',
  );
  const listReviewsByTaskStmt = db.prepare(
    'SELECT * FROM task_contribution_reviews WHERE project = ? AND task_id = ? ORDER BY id ASC',
  );

  function getCollaborator(taskId: string, agentId: string): TaskCollaboratorRecord | undefined {
    const raw: unknown = getCollaboratorStmt.get(project, taskId, agentId);
    return raw === undefined ? undefined : parseTaskCollaboratorRow(raw);
  }

  function getContributionById(id: number): TaskContributionRecord | undefined {
    const raw: unknown = getContributionByIdStmt.get(project, id);
    return raw === undefined ? undefined : parseTaskContributionRow(raw);
  }

  return {
    upsertCollaborator(input) {
      const now = new Date().toISOString();
      upsertCollaboratorStmt.run({
        project,
        task_id: input.taskId,
        agent_id: input.agentId,
        role: input.role,
        branch: input.branch ?? null,
        worktree: input.worktree ?? null,
        now,
      });
      const record = getCollaborator(input.taskId, input.agentId);
      if (record === undefined) {
        throw new Error(
          `Collaborator ${input.agentId} on ${input.taskId} could not be read back after upsert`,
        );
      }
      return record;
    },
    removeCollaborator(taskId, agentId) {
      const info = removeCollaboratorStmt.run(project, taskId, agentId);
      return info.changes > 0;
    },
    getCollaborator,
    listCollaborators(taskId) {
      const raw: unknown = listCollaboratorsStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseTaskCollaboratorRow);
    },
    listCollaboratorsForTasks(taskIds) {
      if (taskIds.length === 0) return [];
      const placeholders = taskIds.map(() => '?').join(', ');
      const raw: unknown = db
        .prepare(
          `SELECT * FROM task_collaborators
           WHERE project = ? AND task_id IN (${placeholders})
           ORDER BY joined_at ASC, agent_id ASC`,
        )
        .all(project, ...taskIds);
      return rawListSchema.parse(raw).map(parseTaskCollaboratorRow);
    },

    createContribution(input) {
      const now = new Date().toISOString();
      const maxRow = maxPrRowSchema.parse(maxPrNumberStmt.get(project, input.taskId));
      const nextPrNumber = (maxRow.max_pr ?? 0) + 1;
      const info = insertContributionStmt.run({
        project,
        task_id: input.taskId,
        pr_number: nextPrNumber,
        author_agent_id: input.authorAgentId,
        title: input.title,
        what_changed: input.whatChanged,
        base_version: input.baseVersion,
        changed_files: serializeStringArray(input.changedFiles),
        modules: serializeStringArray(input.modules),
        domains: serializeStringArray(input.domains),
        risk_tags: serializeStringArray(input.riskTags),
        tests_run: serializeStringArray(input.testsRun),
        decisions: serializeStringArray(input.decisions),
        known_risks: serializeStringArray(input.knownRisks),
        assumptions: serializeStringArray(input.assumptions),
        next_steps: serializeStringArray(input.nextSteps),
        branch: input.branch,
        worktree: input.worktree,
        now,
      });
      const created = getContributionById(Number(info.lastInsertRowid));
      if (created === undefined) {
        throw new Error(`Contribution for ${input.taskId} could not be read back after insert`);
      }
      return created;
    },
    getContributionById,
    getContribution(taskId, prNumber) {
      const raw: unknown = getContributionByNumberStmt.get(project, taskId, prNumber);
      return raw === undefined ? undefined : parseTaskContributionRow(raw);
    },
    listContributions(taskId) {
      const raw: unknown = listContributionsStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseTaskContributionRow);
    },
    listOpenContributionsForTasks(taskIds) {
      if (taskIds.length === 0) return [];
      const placeholders = taskIds.map(() => '?').join(', ');
      const raw: unknown = db
        .prepare(
          `SELECT * FROM task_contributions
           WHERE project = ? AND task_id IN (${placeholders})
             AND status IN ('open', 'changes_requested', 'approved')
           ORDER BY pr_number ASC`,
        )
        .all(project, ...taskIds);
      return rawListSchema.parse(raw).map(parseTaskContributionRow);
    },
    updateContributionRevision(input) {
      const info = updateContributionRevisionStmt.run({
        project,
        id: input.id,
        title: input.title,
        what_changed: input.whatChanged,
        status: input.status,
        changed_files: serializeStringArray(input.changedFiles),
        modules: serializeStringArray(input.modules),
        domains: serializeStringArray(input.domains),
        risk_tags: serializeStringArray(input.riskTags),
        tests_run: serializeStringArray(input.testsRun),
        decisions: serializeStringArray(input.decisions),
        known_risks: serializeStringArray(input.knownRisks),
        assumptions: serializeStringArray(input.assumptions),
        next_steps: serializeStringArray(input.nextSteps),
        branch: input.branch,
        worktree: input.worktree,
        updated_at: new Date().toISOString(),
      });
      return info.changes === 0 ? undefined : getContributionById(input.id);
    },
    setContributionStatus(id, status) {
      const info = setContributionStatusStmt.run({
        project,
        id,
        status,
        updated_at: new Date().toISOString(),
      });
      return info.changes === 0 ? undefined : getContributionById(id);
    },
    markContributionMerged(id, mergedByAgentId, mergeCommitVersion) {
      const info = markMergedStmt.run({
        project,
        id,
        merged_by_agent_id: mergedByAgentId,
        merged_at: new Date().toISOString(),
        merge_commit_version: mergeCommitVersion,
      });
      return info.changes === 0 ? undefined : getContributionById(id);
    },
    markContributionClosed(id, closedByAgentId, reason) {
      const info = markClosedStmt.run({
        project,
        id,
        closed_by_agent_id: closedByAgentId,
        closed_at: new Date().toISOString(),
        close_reason: reason,
      });
      return info.changes === 0 ? undefined : getContributionById(id);
    },

    createReview(input) {
      const info = insertReviewStmt.run({
        project,
        contribution_id: input.contributionId,
        task_id: input.taskId,
        pr_number: input.prNumber,
        reviewer_agent_id: input.reviewerAgentId,
        verdict: input.verdict,
        comment: input.comment,
        revision: input.revision,
        created_at: new Date().toISOString(),
      });
      const raw: unknown = getReviewByIdStmt.get(project, Number(info.lastInsertRowid));
      if (raw === undefined) {
        throw new Error(
          `Review for contribution #${String(input.contributionId)} could not be read back`,
        );
      }
      return parseTaskContributionReviewRow(raw);
    },
    listReviews(contributionId) {
      const raw: unknown = listReviewsStmt.all(project, contributionId);
      return rawListSchema.parse(raw).map(parseTaskContributionReviewRow);
    },
    listReviewsByTask(taskId) {
      const raw: unknown = listReviewsByTaskStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseTaskContributionReviewRow);
    },
  };
}
