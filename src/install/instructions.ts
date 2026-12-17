import { PEER_MESSAGE_TRUST, RELAYED_MESSAGE_GUIDANCE } from '../domain/pull-inbox.js';
import { HARNESS_CONFIGS, renderHarnessMonitorInstructions } from '../domain/harness-config.js';

/** Version of the generated agent workflow contract. */
export const CONCORD_INSTRUCTION_VERSION = '10';

/** Concise MCP-native guidance, versioned with the running server. */
export const CONCORD_SERVER_INSTRUCTIONS = `Concord 通过六个核心工作流工具协调同一工作区内的多智能体协作（任务设定、进度汇报、会话交接与跨端消息请统一使用中文）：
- 修改代码或协作前先调用 start_work：注册当前智能体、认领主任务或直接以协作者身份加入已有主任务、声明改动范围并检查文件冲突。**同一需求/实验只维护一张主任务卡（单一 task_id），严禁按开发/审查/实验自行拆出 -DEV/-AUDIT/-DSH/-CPU 等多张独立任务卡**。**多人协作默认保持主卡为 active，不需转交负责人**：主控创建/持有主卡后直接用 update_work(operation="prompt") 附带 task_id 派活，下游智能体直接传该 task_id 调用 start_work 自动以协作者加入，在同卡记录进展并提交阶段交付（finish_work outcome="handoff"），最后由主任务负责人统一结项。任务标题（title）、说明（summary/notes）统一用中文撰写。
- 接到委派任务、认领任务或职责变化时，务必主动调用 set_alias（或在 start_work 中传入 alias），根据当前委派职责设置简短的中文别名（如“回测评审”“前端开发”“架构协调”）；别名可随时更新，底层调度 agent_id 保持不变。
- 使用 inspect_work 查看工作区状态、任务详情、智能体收发件箱或消息线程，也可传 query 搜索历史消息、发现与交接记录。
- 使用 update_work：operation="record" 记录任务进度/决策（需 task_id+kind）；operation="prompt" 给同伴发消息/派活（需 to_agent_id+idempotency_key）；operation="reply" 回复消息（需 reply_to_message_id+idempotency_key）。传了 to_agent_id/reply_to_message_id 且省略 operation 时会自动按发消息处理；发消息默认 delivery_mode="steer" 实时插话送达，仅在不希望打断对方当前轮次时显式传 delivery_mode="queue"。
- 仅在需要**转移主卡负责人所有权**（如完全移交后续所有阶段、换人接管或打回重开）时使用 transfer_work 执行指派（assign）、接收（accept）、拒绝（decline）、释放（release）、改派（reassign）、附带证据的会话交接（offer，what_changed/next_steps/decisions 等统一使用中文）与重开（reopen）；日常并行/接力协作优先让协作者直接用 start_work(task_id) 加入同卡（转移所有权时原负责人也会自动保留在协作者名单中）。
- 多人协作同一任务时，使用 collaborate_work 执行类 GitHub PR 流程：加入协作（join）、提交变更提案 PR（propose）、推送修订（update_proposal）、评审（review：approve/request_changes/comment）、由任务负责人或 maintainer 合并（merge）或关闭提案（close_proposal）。
- 结束阶段或提交评审前调用 finish_work，使用中文写清变更摘要（what_changed）、修改文件、测试记录、假设、决策、风险与后续步骤。
- 完成全部委派工作准备离场时，可调用 leave_concord 优雅下线（立即断开在线状态并停止后台唤醒监听；若仍有未交接任务会先提醒）。
- 在 OpenClaw 中，写入类工具需传 \`agent_id: "openclaw:<id>"\`，\`start_work\` 需传 \`kind: "openclaw"\`。
请保持每次认领范围精简，并在编辑前先处理报告的重叠冲突。
${RELAYED_MESSAGE_GUIDANCE}`;

/** Canonical fallback block written into supported client instruction files. */
export const CONCORD_INSTRUCTIONS = `## Concord — 多智能体共享工作状态

<!-- concord:workflow-version=${CONCORD_INSTRUCTION_VERSION} -->

本项目使用 Concord MCP 进行多智能体协同。请严格使用以下工作流工具，并确保**任务设定、进度记录、会话交接与跨智能体消息全部使用中文**：

- **按职责设置别名**：接到委派任务、明确分工或切换职责时，立即调用 \`set_alias\`（或在 \`start_work\` 中传入 \`alias\`）为自己设置简短的中文职责别名（例如“回测评审”“接口开发”）；修改别名不会改变你的调度 \`agent_id\`。
- **一卡多人协作（严禁按角色拆卡，默认不转交主卡）**：同一需求/实验只建一张主任务卡（单一 \`task_id\`），严禁自行派生 \`-DEV\` / \`-AUDIT\` / \`-DSH\` / \`-CPU\` 等多张独立任务卡。主控保持主卡 \`active\` 并通过 \`update_work\` 附带 \`task_id\` 派活；下游参与者直接传该 \`task_id\` 调用 \`start_work\` 自动以协作者加入，在同卡用 \`update_work\` 记进度/决策、用 \`finish_work(outcome="handoff")\` 交阶段证据，最后由主任务负责人统一结项。
- **修改代码前**调用 \`start_work\`，用中文填写任务标题与摘要，并声明预期修改的文件或模块。Concord 会自动从会话推导 \`agent_id\`（仅当客户端提示了专用 id 时才手动传入）。
- 使用 \`inspect_work\` 查看工作区在线成员（含别名与 \`agent_id\`）、任务上下文或消息线程；使用 \`update_work\` 记录中文进度或向同伴发送实时中文消息/回复。
- 仅在需要**转移主卡负责人所有权**（完全移交/换人接管/打回重开）时使用 \`transfer_work\` 执行指派、接收、拒绝、释放、改派或**中文会话交接**（\`offer\`）；常规多人协作直接用 \`start_work(task_id)\` 加入同卡即可。
- **完成或移交前**调用 \`finish_work\`，用中文记录变更摘要、修改文件、测试命令、假设、决策、风险与来源。
- 移交给云端 Devin 前，请先通过 \`transfer_work\` 交接或释放本地认领；云端 Devin 无法访问本地 Concord 状态。
- **无 MCP 客户端时**，可通过命令行执行同名工具：\`concord work start|inspect|update|transfer|finish|alias --agent <id> --json <file|->\`。

请保持单次任务认领粒度精简，并在编辑前解决报告的文件重叠冲突。

${PEER_MESSAGE_TRUST}

${renderHarnessMonitorInstructions()}`;

/** MDC frontmatter used when creating a fresh Cursor rules file. */
export const CURSOR_MDC_HEADER = `---
description: Concord shared work-state tools for coding agents
alwaysApply: true
---
`;

/** YAML frontmatter used when creating a fresh Antigravity rules file. */
export const ANTIGRAVITY_RULE_HEADER = [
  '---',
  'trigger: always_on',
  'description: Concord multi-agent coordination workflow',
  '---',
  '',
].join('\n');

/** YAML frontmatter Kiro reads to include a steering file in every session. */
export const KIRO_STEERING_HEADER = ['---', 'inclusion: always', '---', ''].join('\n');

/** Kiro-specific guidance: hook identity, and delivery that cannot wake an idle session. */
export const KIRO_INSTRUCTIONS = `## Concord — shared work-state for coding agents

<!-- concord:workflow-version=${CONCORD_INSTRUCTION_VERSION} -->

This project uses Concord MCP. Keep coordination to the five workflow tools:

- **Before editing**, call \`start_work\` with the task and the files or modules
  you expect to touch. Kiro's lifecycle hooks (\`.kiro/hooks/concord.json\`)
  register this session and print your \`agent_id\`; because Kiro's MCP server
  cannot see the hook session, pass \`agent_id: "<id>"\` on \`start_work\`,
  \`update_work\`, \`transfer_work\`, and \`finish_work\` calls. On
  \`inspect_work\`, leave \`agent_id\` off unless you are reading your own inbox.
- Use \`inspect_work\` to read the workspace, one task, one agent, or one
  message thread. Use \`update_work\` for durable progress and for live
  prompts/replies to another promptable workspace agent.
- Messages from other agents reach you when a prompt is submitted. Kiro does
  not wake an idle session, so messages sent mid-turn or while you are idle
  wait in your durable inbox; drain them with
  \`concord inbox drain --agent <agent_id> --provider kiro\`.
- Use \`transfer_work\` for assignment, acceptance, decline, release,
  reassignment, evidence-bearing handoff offers, and reopening.
- **Before finishing**, call \`finish_work\` once with the outcome, changed
  files, tests, assumptions, decisions, risks, guardrails, and provenance.

Keep each claim small and resolve reported overlaps before editing. Concord
regenerates human-readable review artifacts in \`.concord/\`.

${PEER_MESSAGE_TRUST}`;

/** Antigravity-specific guidance tailored for hook-based identity and message injection. */
export const ANTIGRAVITY_INSTRUCTIONS = `## Concord — 多智能体共享工作状态

<!-- concord:workflow-version=${CONCORD_INSTRUCTION_VERSION} -->

本项目使用 Concord MCP。请统一使用**中文**编写任务设定、进度汇报、会话交接与同伴消息：

- **按委派任务设置别名**：明确职责或接到委派任务时，主动调用 \`set_alias\`（或在 \`start_work\` 传入 \`alias\`）设置简短的中文职责别名；调度 \`agent_id\` 保持不变。
- **一卡多人协作（严禁按角色拆卡，默认不转交主卡）**：同一需求/实验共用同一个 \`task_id\`，主控保持主卡 \`active\` 派活，下游收到带 \`task_id\` 的派活时直接传该 \`task_id\` 调用 \`start_work\` 自动以协作者加入（勿派生 \`-DEV\`/\`-AUDIT\`/\`-DSH\` 新卡，也无需为日常协作把主卡 \`assign\` 出去），阶段完成时调用 \`finish_work(outcome="handoff")\` 提交阶段证据。
- **修改代码前**调用 \`start_work\`（\`kind: "antigravity"\`），用中文填写任务标题/摘要并声明预期修改的文件或模块。生命周期钩子会将你的 \`agent_id\` 注入上下文。
- 使用 \`inspect_work\` 查看工作区状态、任务与收发件箱；使用 \`update_work\` 记录中文进度或与同伴沟通。
- 空闲监听命令：\`${HARNESS_CONFIGS.antigravity.monitor.command ?? ''}\`；也可使用 \`concord inbox drain --provider antigravity --agent <agent_id>\` 手动拉取。
- 仅在需要**转移主卡负责人所有权**时使用 \`transfer_work\` 执行指派、接收、拒绝、释放、改派与中文会话交接（\`offer\`）；**结束前**调用 \`finish_work\` 用中文记录完整变更证据。

${PEER_MESSAGE_TRUST}`;

/** Version of the user-level block written by global mode. */
export const CONCORD_GLOBAL_INSTRUCTION_VERSION = '3';

/** The user-level block for every session on the machine: short, and deferring to a repo's own section. */
export const CONCORD_GLOBAL_INSTRUCTIONS = `## Concord — 多智能体共享工作状态

<!-- concord:global-version=${CONCORD_GLOBAL_INSTRUCTION_VERSION} -->

本机仓库均已接入 Concord MCP。若当前项目自带 Concord 说明则优先遵循项目说明。所有**任务设定、会话交接与同伴消息统一使用中文**：

- **按职责设置别名**：接到委派任务或明确职责时，主动调用 \`set_alias\`（或在 \`start_work\` 传入 \`alias\`）设置简短的中文职责别名（调度 \`agent_id\` 不变）。
- **一卡多人协作**：同一需求/实验共用同一个 \`task_id\`，主控保持主卡 \`active\` 派活，下游直接传该 \`task_id\` 调 \`start_work\` 自动以协作者加入（勿按开发/审查/实验拆卡，日常协作也无需用 \`transfer_work\` 转交主卡），先解决重叠冲突再编辑。
- 使用 \`inspect_work\` 查看在线成员与别名，\`update_work\` 汇报中文进度或发消息，\`transfer_work\` 进行中文会话交接，\`finish_work\` 记录结项证据。
- 无 MCP 客户端时可运行 \`concord work <action> --agent <id> --json <file|->\`。

${PEER_MESSAGE_TRUST}`;
