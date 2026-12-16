import { z } from 'zod';

/**
 * The five public MCP workflow contracts. Internal lifecycle operations derive
 * their TypeScript inputs from these shapes in operations.ts; they are not
 * separate externally validated tools.
 */

const taskIdField = z
  .string()
  .min(1)
  .describe(
    '稳定的主任务 ID（如 TASK-12）；同一需求/实验的多角色协作请共用同一个 task_id，勿按角色拆出 -DEV/-AUDIT/-DSH 等新卡',
  );

/**
 * The actor's own identity, on every write tool.
 *
 * Normally omitted: Concord derives who you are from your session, and a
 * resolved session identity overrides anything passed here — otherwise an agent
 * could act, or send messages, as one of its peers. Supplying it matters only
 * for clients whose session Concord cannot see (Codex, which scrubs the
 * environment of the processes it spawns and tells the model its id via a
 * SessionStart hook instead).
 */
const agentIdField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Usually omit — Concord derives your identity from your session. Pass only the id your ' +
      'client told you (Codex); a session Concord can see always wins.',
  );

const taskVersionField = z
  .number({
    error:
      'expected_version 必须是 >= 1 的正整数（请先调用 inspect_work 获取任务当前 version）。' +
      'transfer_work / finish_work 仅适用于已存在的任务，不能传 0 或用于新建任务；' +
      '若要新建任务请先调用 start_work，若要向同伴派活/发消息请用 update_work(operation="prompt")。',
  })
  .int({
    error: 'expected_version 必须是 >= 1 的正整数（请先调用 inspect_work 获取任务当前 version）。',
  })
  .positive({
    error:
      'expected_version 必须 >= 1，不能传 0。transfer_work / finish_work 仅适用于已存在的任务；' +
      '若任务尚未创建，请先调用 start_work 创建任务（创建后 version 为 1），或直接用 update_work(operation="prompt") 向同伴派活；' +
      '若任务已存在，请先调用 inspect_work 读取当前 version。',
  })
  .describe(
    '已存在任务的当前版本号（正整数 >= 1，请先用 inspect_work 获取；不能传 0，新建任务请用 start_work）',
  );

const workspaceIdField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Workspace id returned by a Concord operation. Omit to use the automatically resolved repository workspace.',
  );

const channelIdField = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional()
  .describe('所属协作频道 ID（如 general、arch-exploration）；默认取当前智能体频道或 general');

const serializedToolParameterPattern = /<\/\s*(?:summary|notes)\s*>|<\s*parameter\s+name\s*=/i;

/**
 * Some clients can accidentally serialize later tool arguments into an
 * earlier free-text field. Accepting that payload would create a claim without
 * its real expected_files/modules/domains and silently weaken overlap checks.
 * Reject the recognizable serialization markers so the client retries with
 * each argument in its proper top-level field.
 */
function claimMetadataField(description: string) {
  return z
    .string()
    .refine((value) => !serializedToolParameterPattern.test(value), {
      error:
        'Serialized tool parameter markup is not allowed; pass expected_files, notes, and other arguments as separate top-level fields.',
    })
    .describe(description);
}

const evidenceInputShape = {
  what_changed: z.string().min(1).describe('简明中文变更与交接摘要'),
  changed_files: z.array(z.string()).optional().describe('修改的文件列表'),
  tests_run: z.array(z.string()).optional().describe('已执行的测试命令'),
  known_risks: z.array(z.string()).optional().describe('已知风险（中文）'),
  assumptions: z.array(z.string()).optional().describe('前提假设（中文）'),
  decisions: z.array(z.string()).optional().describe('关键决策及原因（中文）'),
  guardrails_checked: z.array(z.string()).optional().describe('已核对的约束条件（中文）'),
  next_steps: z.array(z.string()).optional().describe('剩余工作或交接后续步骤（中文）'),
} as const;

const provenanceField = z
  .array(z.object({ field: z.string(), source: z.string() }))
  .optional()
  .describe(
    'Evidence source for review claims, as { field, source } pairs. Whenever reported_outcome ' +
      'is supplied, include { field: "reported_outcome", source: "<CI run, PR, or reviewer>" } or ' +
      'one { field: "reported_outcome.<key>", source } per measured value',
  );

export const reportedOutcomeSchema = z
  .object({
    source: z.enum(['agent', 'ci', 'review', 'human']),
    acceptance: z.enum(['accepted', 'rejected', 'not_checked']).default('not_checked'),
    integration: z.enum(['passed', 'failed', 'not_checked']).default('not_checked'),
    human_intervention_ms: z.number().int().min(0).max(604_800_000).optional(),
    rework_ms: z.number().int().min(0).max(604_800_000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.acceptance !== 'not_checked' ||
      value.integration !== 'not_checked' ||
      value.human_intervention_ms !== undefined ||
      value.rework_ms !== undefined,
    { error: 'reported_outcome must contain at least one measured result' },
  );
export type ReportedOutcome = z.infer<typeof reportedOutcomeSchema>;

export const startWorkInputShape = {
  task_id: taskIdField,
  title: claimMetadataField('简短可读的中文任务标题').min(1),
  kind: claimMetadataField(
    '智能体类型或平台，例如 codex、deepseek、antigravity、codebuddy、qoder、zcode',
  ).min(1),
  agent_id: agentIdField,
  alias: claimMetadataField(
    '按当前委派职责设置的简短中文别名（如“回测评审”“前端开发”）；不改变底层调度 agent_id',
  ).optional(),
  role: z
    .enum(['contributor', 'reviewer', 'maintainer'])
    .optional()
    .describe(
      '加入已有主任务时的协作角色（默认 contributor，可写进度/决策/阶段交接；reviewer 仅评审与提阻塞；maintainer 可合并提案）',
    ),
  owner: claimMetadataField('该智能体与任务的人类负责人').optional(),
  model: claimMetadataField('当前使用的模型名称').optional(),
  summary: claimMetadataField('当前工作的一句话中文摘要').optional(),
  branch: claimMetadataField('Git branch, if known').optional(),
  worktree: claimMetadataField('Git worktree path, if used').optional(),
  cwd: claimMetadataField('Agent working directory').optional(),
  pid: z.number().int().optional().describe('Agent process id, if known'),
  parent_task_id: claimMetadataField('Parent task for a smaller claimed unit').optional(),
  expected_files: z.array(z.string()).optional().describe('Files expected to change'),
  modules: z.array(z.string()).optional().describe('Logical modules touched'),
  domains: z.array(z.string()).optional().describe('Product domains touched'),
  risk_tags: z.array(z.string()).optional().describe('Risk tags shared with related work'),
  notes: claimMetadataField('Concise task notes').optional(),
  channel_id: channelIdField,
  workspace_id: workspaceIdField,
} as const;
export type StartWorkInput = z.infer<z.ZodObject<typeof startWorkInputShape>>;

export const inspectWorkInputShape = {
  task_id: taskIdField.optional().describe('Task to inspect; omit for the whole workspace state'),
  agent_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Your own agent id to read your inbox/outbox with receipts (another agent shows presence ' +
        'only). With message_id or task_id, names you as the reader where Concord cannot see ' +
        'your session.',
    ),
  message_id: z.string().min(1).optional().describe('Prompt/reply thread to inspect'),
  inbox_before: z
    .string()
    .min(1)
    .optional()
    .describe(
      'With agent_id, pass the cursor printed by the previous inbox page. Pages show unread messages first, or recent live messages when none are unread.',
    ),
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Search past messages you sent or received, and task findings, decisions and handoffs, ' +
        'for this text. Results name the task_id or message_id to open next.',
    ),
  limit: z.number().int().min(1).max(50).optional().describe('Most search results (default 20)'),
  include_superseded: z
    .boolean()
    .optional()
    .describe('Include superseded decisions in task context (hidden by default)'),
  channel_id: channelIdField,
  include_archived: z
    .boolean()
    .optional()
    .describe('工作区总览时是否包含已归档智能体与频道（默认 false）'),
  workspace_id: workspaceIdField,
} as const;
export type InspectWorkInput = z.infer<z.ZodObject<typeof inspectWorkInputShape>>;

export const updateWorkInputShape = {
  operation: z
    .enum(['record', 'prompt', 'reply'], {
      error:
        'update_work 的 operation 仅支持 "record" | "prompt" | "reply"（record 记任务进展；prompt 给同伴发消息/派活；reply 回复消息；发消息默认 delivery_mode="steer"）。' +
        '若要变更已有任务的归属（assign/accept/decline/release/reassign/offer/reopen/reject），请改用 transfer_work 并传字段 `action`。',
    })
    .optional()
    .describe(
      '操作模式：' +
        '"record" 记录任务进展/决策（需 task_id + kind + content，不发消息）；' +
        '"prompt" 向同伴发消息/派活（需 to_agent_id + content + idempotency_key，默认 delivery_mode="steer"）；' +
        '"reply" 回复同伴消息（需 reply_to_message_id + content + idempotency_key，默认 delivery_mode="steer"）。' +
        '省略时：若传了 reply_to_message_id 自动走 reply，传了 to_agent_id 自动走 prompt，否则走 record。',
    ),
  task_id: taskIdField.optional().describe('Required for record; optional context for prompts'),
  kind: z
    .enum([
      'intent',
      'progress',
      'assumption',
      'decision',
      'question',
      'answer',
      'blocker',
      'finding',
    ])
    .optional()
    .describe('Kind of task-scoped update'),
  content: z.string().min(1).max(16_384).describe('Concise context another agent needs'),
  supersedes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('For kind decision: id of an earlier decision on this task that this one replaces'),
  supersede_reason: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Why the replaced decision no longer holds'),
  agent_id: agentIdField,
  to_agent_id: z.string().min(1).optional().describe('Recipient required for prompt'),
  reply_to_message_id: z.string().min(1).optional().describe('Message being answered for reply'),
  expects_reply: z
    .boolean()
    .optional()
    .describe(
      'For prompt/reply: whether you want an answer. Defaults to true for a prompt and false ' +
        'for a reply; set it on a reply only when you ask something back',
    ),
  idempotency_key: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Required for prompt and reply; makes delivery safe to retry'),
  delivery_mode: z
    .enum(['steer', 'queue'])
    .optional()
    .describe(
      '仅 prompt/reply 生效，默认 "steer"：' +
        '"steer"（默认）实时插话立即送达活动会话（local-ipc / Codex turn/steer / DSH --mode steer），避免排队导致消息过时；' +
        '"queue" 非打断排队，等对方当前轮次结束后顺序接收（Codex queue --resume / DSH --mode queue），仅在明确不想打断对方时传入。',
    ),
  channel_id: channelIdField,
  workspace_id: workspaceIdField,
} as const;
export type UpdateWorkInput = z.infer<z.ZodObject<typeof updateWorkInputShape>>;

const transferWorkActionValues = [
  'assign',
  'accept',
  'decline',
  'release',
  'reassign',
  'offer',
  'reopen',
  'reject',
] as const;

export const transferWorkInputShape = {
  task_id: taskIdField,
  action: z
    .enum(transferWorkActionValues, {
      error:
        'transfer_work 必须传字段 `action`（注意不是 `operation`，`operation` 仅用于 update_work），' +
        '可选值：assign | accept | decline | release | reassign | offer | reopen | reject（审核打回 review_ready 任务给原开发）。' +
        '注意：transfer_work 仅用于流转已存在的任务（需先存在且 expected_version >= 1），不支持新建任务；' +
        '若要新建任务请先调用 start_work，若只是向同伴派活/发消息请用 update_work(operation="prompt")。',
    })
    .describe(
      '任务归属变更动作（字段名为 action，非 operation；reject 用于审核人打回 review_ready 任务并退回原开发；仅适用于已存在任务，新建任务请用 start_work，派活发消息请用 update_work(operation="prompt")）',
    ),
  agent_id: agentIdField,
  expected_version: taskVersionField,
  to_agent_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Required for assign, reassign, and offer; optional for reject (defaults to the author who submitted the task for review)',
    ),
  handoff_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Pending handoff to resolve; inferred from the task when omitted'),
  lease_seconds: z.number().int().positive().optional(),
  expires_seconds: z.number().int().positive().optional(),
  force: z.boolean().optional(),
  reason: z
    .string()
    .min(1)
    .optional()
    .describe('变更或打回原因（decline/reassign/reopen/reject 时必填）'),
  what_changed: evidenceInputShape.what_changed.optional().describe('Required for offer'),
  changed_files: evidenceInputShape.changed_files,
  tests_run: evidenceInputShape.tests_run,
  known_risks: evidenceInputShape.known_risks,
  assumptions: evidenceInputShape.assumptions,
  decisions: evidenceInputShape.decisions,
  guardrails_checked: evidenceInputShape.guardrails_checked,
  next_steps: evidenceInputShape.next_steps,
  workspace_id: workspaceIdField,
} as const;
export type TransferWorkInput = z.infer<z.ZodObject<typeof transferWorkInputShape>>;

export const finishWorkInputShape = {
  task_id: taskIdField,
  agent_id: agentIdField,
  expected_version: taskVersionField,
  outcome: z
    .enum(['handoff', 'review_ready', 'complete', 'closed'])
    .default('complete')
    .describe(
      'Final task state; review_ready requires needs_review_from and automatically transfers ownership to the designated reviewer so they can either finish_work(complete/closed) or transfer_work(action="reject")',
    ),
  ...evidenceInputShape,
  needs_review_from: z
    .array(z.string())
    .optional()
    .describe(
      '审核人列表（传 agent_id 或唯一活跃别名）；当 outcome="review_ready" 时必填，系统会自动将任务归属转交给首位审核人',
    ),
  diff_size: z.string().optional().describe('Rough diff size, e.g. +120 / -30'),
  open_questions: z.array(z.string()).optional().describe('Unresolved review questions'),
  provenance: provenanceField,
  reported_outcome: reportedOutcomeSchema
    .optional()
    .describe(
      'Optional measured acceptance, integration, or intervention result. Requires a provenance ' +
        'entry with field "reported_outcome" (or "reported_outcome.acceptance", ' +
        '"reported_outcome.integration", etc.) naming where the result came from',
    ),
  reason: z
    .string()
    .min(1)
    .optional()
    .describe('Audited terminal reason; defaults to the change summary'),
  workspace_id: workspaceIdField,
} as const;
export type FinishWorkInput = z.infer<z.ZodObject<typeof finishWorkInputShape>>;

export const setAliasInputShape = {
  alias: z
    .string()
    .max(64)
    .nullable()
    .describe(
      '根据当前委派任务或职责设置的简短中文别名（如“回测评审”“前端开发”）。传 null 或空字符串清除别名；不会改变你的规范 agent_id。',
    ),
  summary: claimMetadataField('可选：一句话中文职责说明').optional(),
  channel_id: channelIdField,
  agent_id: agentIdField,
  workspace_id: workspaceIdField,
} as const;
export type SetAliasInput = z.infer<z.ZodObject<typeof setAliasInputShape>>;

export const leaveConcordInputShape = {
  reason: claimMetadataField('可选：退出原因（中文）').optional(),
  force: z
    .boolean()
    .optional()
    .describe('默认 false；若仍有未交接/未关闭的进行中任务，需显式传 true 才强制退出'),
  agent_id: agentIdField,
  workspace_id: workspaceIdField,
} as const;
export type LeaveConcordInput = z.infer<z.ZodObject<typeof leaveConcordInputShape>>;

export const joinChannelInputShape = {
  channel_id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('要加入或切换到的频道 ID（如 arch-exploration、ope-diagnostic；不存在时会自动创建）'),
  name: claimMetadataField('可选：频道显示名称，创建新频道时使用').optional(),
  description: claimMetadataField('可选：频道说明或协作目标').optional(),
  branch_hint: claimMetadataField('可选：关联分支或前缀提示').optional(),
  alias: claimMetadataField('可选：同时设置当前智能体的中文职责别名').optional(),
  summary: claimMetadataField('可选：一句话中文职责说明').optional(),
  kind: claimMetadataField('可选：智能体类型（如 codex、antigravity、claude-code）').optional(),
  make_primary: z
    .boolean()
    .optional()
    .describe('是否将该频道设为当前默认主频道（默认 true）；不会退出此前已加入的其他频道'),
  agent_id: agentIdField,
  workspace_id: workspaceIdField,
} as const;
export type JoinChannelInput = z.infer<z.ZodObject<typeof joinChannelInputShape>>;

export const leaveChannelInputShape = {
  channel_id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('要退出的频道 ID；若退出后无剩余频道会自动回退至 general'),
  agent_id: agentIdField,
  workspace_id: workspaceIdField,
} as const;
export type LeaveChannelInput = z.infer<z.ZodObject<typeof leaveChannelInputShape>>;

export const archiveChannelInputShape = {
  channel_id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('要归档的频道 ID（不可归档默认 general 频道）'),
  archive_agents: z.boolean().optional().describe('是否同时归档该频道下的离线智能体（默认 true）'),
  workspace_id: workspaceIdField,
} as const;
export type ArchiveChannelInput = z.infer<z.ZodObject<typeof archiveChannelInputShape>>;
const collaborateWorkActionValues = [
  'join',
  'leave',
  'propose',
  'update_proposal',
  'review',
  'merge',
  'close_proposal',
] as const;

export const collaborateWorkInputShape = {
  task_id: taskIdField,
  action: z
    .enum(collaborateWorkActionValues)
    .describe(
      '多人协作与类 GitHub PR 操作：join（加入协作）、leave（退出协作）、propose（提交变更提案/PR）、' +
        'update_proposal（推送 PR 新修订版）、review（评审 approve/request_changes/comment）、' +
        'merge（合并 PR 到主任务）、close_proposal（关闭或撤回 PR）',
    ),
  agent_id: agentIdField,
  role: z
    .enum(['contributor', 'reviewer', 'maintainer'])
    .optional()
    .describe('join 时的协作角色（默认 contributor）'),
  pr_number: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('任务内 PR 编号（例如 1、2），用于 update_proposal、review、merge、close_proposal'),
  title: claimMetadataField(
    'PR 提案的简短中文标题（propose 时必填，update_proposal 时可选）',
  ).optional(),
  what_changed: z
    .string()
    .min(1)
    .optional()
    .describe('变更摘要与说明（中文；propose 时必填，update_proposal 时可选）'),
  changed_files: z.array(z.string()).optional().describe('本次提案涉及的文件列表'),
  modules: z.array(z.string()).optional().describe('本次提案涉及的模块列表'),
  domains: z.array(z.string()).optional().describe('本次提案涉及的领域列表'),
  risk_tags: z.array(z.string()).optional().describe('本次提案涉及的风险标签'),
  tests_run: z.array(z.string()).optional().describe('已执行的测试命令'),
  decisions: z.array(z.string()).optional().describe('关键决策（合并后自动写入主任务决策记录）'),
  known_risks: z.array(z.string()).optional().describe('已知风险（中文）'),
  assumptions: z.array(z.string()).optional().describe('前提假设（中文）'),
  next_steps: z.array(z.string()).optional().describe('后续步骤（中文）'),
  branch: claimMetadataField('协作者所在的 Git 分支').optional(),
  worktree: claimMetadataField('协作者所在的 Git worktree 路径').optional(),
  verdict: z
    .enum(['approve', 'request_changes', 'comment'])
    .optional()
    .describe(
      'review 时的评审结论：approve（批准）、request_changes（要求修改）、comment（仅评论）',
    ),
  comment: z.string().min(1).max(16_384).optional().describe('review 时的中文评审意见'),
  expected_version: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('merge 时可选的乐观锁主任务版本号校验'),
  require_approval: z
    .boolean()
    .optional()
    .describe(
      'merge 时是否要求至少 1 条有效 approve（默认 false；未解决的 request_changes 默认阻止合并）',
    ),
  require_tests: z
    .boolean()
    .optional()
    .describe(
      'merge 时是否启用测试通过凭证门禁（要求 PR 的 tests_run 包含通过记录且无失败项，默认 false）',
    ),
  notify_coordinator: z
    .boolean()
    .optional()
    .describe(
      'propose / update_proposal / merge 检测到文件冲突时是否自动提醒主控 Agent（默认 true）',
    ),
  force: z
    .boolean()
    .optional()
    .describe('merge 时是否忽略未解决的 request_changes 或审批门禁强制合并（默认 false）'),
  reason: z.string().min(1).optional().describe('close_proposal 或 merge 时的说明原因（中文）'),
  workspace_id: workspaceIdField,
} as const;
export type CollaborateWorkInput = z.infer<z.ZodObject<typeof collaborateWorkInputShape>>;
