import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { workspaceIdForRoot } from '../config/paths.js';
import type { Repositories } from '../db/index.js';
import { taskStatusValues } from '../db/rows.js';
import { inspectWorkInputShape } from '../domain/schemas.js';
import type { AgentMessageDispatcher } from '../tools/agent-messages.js';
import { handleGetWorkState, WORK_STATE_URI } from '../tools/get-work-state.js';
import { inspectWorkResponse } from '../tools/inspect-work-response.js';
import { handleInspectWork } from '../tools/inspect-work.js';
import { handleSteerAgent, type SteerWatcherEnsurer } from '../tools/steer-agent.js';
import { registerWorkflowTools } from '../tools/workflow.js';
import {
  buildSingleTaskProgress,
  buildTaskProgressSnapshot,
  TASK_PROGRESS_URI,
} from '../tools/task-progress.js';
import { VERSION } from '../version.js';
import { OAUTH_SCOPES, type OAuthScope, type OAuthTokenPrincipal } from './store.js';

const recordSchema = z.record(z.string(), z.unknown());

function toStructured(value: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  return recordSchema.parse(parsed);
}

const getTaskProgressInputShape = {
  task_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('指定任务 ID 时返回该任务的完整进度时间线、更新记录、交接与关联消息。'),
  channel_id: z.string().trim().min(1).optional().describe('按频道过滤任务、成员与消息。'),
  statuses: z
    .array(z.enum(taskStatusValues))
    .optional()
    .describe('仅返回指定状态的任务（如 active、assigned、blocked、review_ready）。'),
  include_completed: z
    .boolean()
    .optional()
    .describe('是否包含 complete / closed 历史任务（默认 false）。'),
  include_messages: z
    .boolean()
    .optional()
    .describe('是否附带近期智能体消息摘要（默认 true）。'),
  updates_per_task: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe('每个任务附带的最近更新条数（默认 8）。'),
  since: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('ISO 时间戳，仅返回此时间之后有更新的任务与消息，便于云端增量轮询。'),
  limit: z.number().int().min(1).max(200).optional().describe('最多返回任务条数（默认 50）。'),
};

const steerAgentInputShape = {
  to_agent_id: z
    .string()
    .trim()
    .min(1)
    .describe('目标智能体规范 agent_id 或唯一活跃中文别名（须在当前 OAuth 授权允许范围内）。'),
  content: z
    .string()
    .trim()
    .min(1)
    .describe('发送给目标智能体的中文纠偏/派活指令内容。'),
  task_id: z.string().trim().min(1).optional().describe('可选关联的任务 ID。'),
  channel_id: z.string().trim().min(1).optional().describe('可选目标频道 ID。'),
  expects_reply: z
    .boolean()
    .optional()
    .describe('是否期望目标智能体回复确认（默认 true）。'),
  mode: z
    .enum(['steer', 'queue'])
    .optional()
    .describe(
      '投递模式（默认 steer）：steer 优先实时插话立即送达（local-ipc、Codex app-server `turn/steer` 或 DSH `dsh-assign --mode steer`），推荐用于纠偏、状态同步与常规协作以避免消息过时；' +
        '仅当明确不希望打断对方当前轮次、需等本轮结束后按顺序处理时才传 queue（Codex `codex queue --thread --resume` 或 DSH `dsh-assign --mode queue`）。',
    ),
  idempotency_key: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('可选幂等键，重复发送时防止产生重复指令。'),
};

/**
 * Create a scoped MCP server for one verified OAuth principal.
 *
 * Strictly enforces least privilege:
 * - `progress:read` exposes ONLY read-only progress/inspection tools & resources.
 * - `agent:steer` adds `steer_agent`, bound to `principal.subject` and
 *   restricted by `principal.allowedAgents`.
 * - `workflow:write` (explicitly opt-in) registers the full Concord workflow toolset
 *   (`start_work`, `update_work`, `transfer_work`, `collaborate_work`, `finish_work`,
 *   `set_alias`, channel tools, etc.) bound to `principal.subject` as operator identity.
 */
export function createScopedCloudMcpServer(
  principal: OAuthTokenPrincipal,
  deps: {
    repoRoot: string;
    repos: Repositories;
    dispatcher: AgentMessageDispatcher;
    ensureWatcher?: SteerWatcherEnsurer | undefined;
    onWrite?: (() => void) | undefined;
  },
): McpServer {
  const workspaceId = workspaceIdForRoot(deps.repoRoot);
  const canRead = principal.scopes.includes('progress:read');
  const canSteer = principal.scopes.includes('agent:steer');
  const canWriteWorkflow = principal.scopes.includes('workflow:write');

  const server = new McpServer(
    { name: 'concord-mcp-cloud-gateway', version: VERSION },
    {
      instructions:
        'Concord OAuth Cloud Gateway: strictly scoped read-only task progress analysis and ' +
        'targeted agent steering. Use get_task_progress / inspect_work to analyze status and ' +
        'bottlenecks, and steer_agent (when granted agent:steer) to dispatch or steer specific agents.',
    },
  );

  if (canRead) {
    server.registerResource(
      'task-progress',
      TASK_PROGRESS_URI,
      {
        title: 'Concord Read-Only Task Progress',
        description:
          'Structured read-only snapshot of tasks, updates, handoffs, agent reachability, and bottlenecks.',
        mimeType: 'application/json',
      },
      (uri) => {
        const snapshot = buildTaskProgressSnapshot(
          deps.repos,
          {},
          { workspaceId, repoRoot: deps.repoRoot },
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: `${JSON.stringify(snapshot, null, 2)}\n`,
            },
          ],
        };
      },
    );

    server.registerResource(
      'work-state',
      WORK_STATE_URI,
      {
        title: 'Concord Read-Only Work State',
        description: 'Active claims, live overlaps, presence, and communications.',
        mimeType: 'application/json',
      },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: `${JSON.stringify(
              { workspace_id: workspaceId, ...handleGetWorkState(deps.repos) },
              null,
              2,
            )}\n`,
          },
        ],
      }),
    );

    server.registerTool(
      'get_task_progress',
      {
        title: '只读查询任务进度记录',
        description:
          '只读获取工作区任务进度快照、进展更新时间线、交接证据、智能体在线/可达状态与沟通瓶颈告警；' +
          '传入 task_id 可查看单个任务的完整历史记录。不会修改任何工作区状态。',
        inputSchema: getTaskProgressInputShape,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => {
        if (args.task_id !== undefined) {
          const single = buildSingleTaskProgress(deps.repos, args.task_id);
          return {
            content: [{ type: 'text', text: JSON.stringify(single, null, 2) }],
            structuredContent: toStructured(single),
          };
        }
        const snapshot = buildTaskProgressSnapshot(
          deps.repos,
          {
            channelId: args.channel_id,
            statuses: args.statuses,
            includeCompleted: args.include_completed,
            includeMessages: args.include_messages,
            updatesPerTask: args.updates_per_task,
            since: args.since,
            limit: args.limit,
          },
          { workspaceId, repoRoot: deps.repoRoot },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }],
          structuredContent: toStructured(snapshot),
        };
      },
    );

    if (!canWriteWorkflow) {
      server.registerTool(
      'inspect_work',
      {
        title: '只读查看工作状态',
        description:
          '只读查看工作区状态、单个任务详情、消息线程或全文检索历史决策与交接。',
        inputSchema: inspectWorkInputShape,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => {
        const result = handleInspectWork(deps.repos, args, principal.subject, { readOnly: true });
        return inspectWorkResponse(result, undefined);
      },
    );
    }
  }

  if (canSteer) {
    server.registerTool(
      'steer_agent',
      {
        title: '向指定智能体发送 Steer 指令',
        description:
          '向指定的本地智能体发送纠偏或派活指令（自动校验当前 OAuth 授权允许的目标智能体范围）。' +
          '默认采用 mode="steer" 实时插话立即送达（local-ipc、Codex app-server `turn/steer` 或 DSH `dsh-assign --mode steer`），避免排队导致消息过时；' +
          '仅在明确不打断对方当前轮次、需等空闲后顺序处理时才传 mode="queue"（Codex `codex queue --thread --resume` 或 DSH `dsh-assign --mode queue`），目标休眠时自动拉起唤醒器投递。',
        inputSchema: steerAgentInputShape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (args) => {
        const result = await handleSteerAgent(
          deps.repos,
          {
            toAgentId: args.to_agent_id,
            content: args.content,
            senderAgentId: principal.subject,
            senderAlias: principal.clientName,
            taskId: args.task_id,
            channelId: args.channel_id,
            expectsReply: args.expects_reply,
            mode: args.mode,
            idempotencyKey: args.idempotency_key,
            allowedAgents: principal.allowedAgents,
          },
          deps.dispatcher,
          { repoRoot: deps.repoRoot, ensureWatcher: deps.ensureWatcher },
        );
        deps.onWrite?.();
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: toStructured(result),
        };
      },
    );
  }

  if (canWriteWorkflow) {
    registerWorkflowTools(
      server,
      deps.repos,
      () => {
        deps.onWrite?.();
      },
      undefined,
      {
        agentId: principal.subject,
        kind: 'remote-oauth',
        origin: 'operator',
      },
      undefined,
      deps.dispatcher,
    );
  }

  return server;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderConsentPage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  requestedScopes: readonly OAuthScope[];
  clientScopes?: readonly OAuthScope[] | undefined;
  agents: readonly { agentId: string; alias: string | null; kind: string; status: string }[];
  errorMessage?: string | undefined;
}): string {
  const availableScopes =
    params.clientScopes !== undefined && params.clientScopes.length > 0
      ? params.clientScopes
      : OAUTH_SCOPES;
  const scopeRows = availableScopes.map((scope) => {
    const checked = params.requestedScopes.includes(scope) ? 'checked' : '';
    const desc =
      scope === 'progress:read'
        ? '只读访问任务进度、更新日志、交接记录、成员状态与瓶颈诊断'
        : scope === 'agent:steer'
          ? '向指定本地智能体发送 Steer 纠偏/派活指令'
          : '完整工作流读写权限（认领/更新/移交/完成任务、文件锁与频道协作）';
    return `<label class="row"><input type="checkbox" name="scope" value="${escapeHtml(scope)}" ${checked} /><span><strong>${escapeHtml(scope)}</strong> — ${escapeHtml(desc)}</span></label>`;
  }).join('\n');

  const agentRows =
    params.agents.length === 0
      ? '<p class="muted">当前工作区尚无已注册智能体（留空表示不限制目标）。</p>'
      : params.agents
          .map((agent) => {
            const label = agent.alias ? `${agent.alias} (${agent.agentId})` : agent.agentId;
            return `<label class="row"><input type="checkbox" name="allowed_agents" value="${escapeHtml(agent.agentId)}" /><span>${escapeHtml(label)} · ${escapeHtml(agent.kind)} [${escapeHtml(agent.status)}]</span></label>`;
          })
          .join('\n');

  const errorBlock = params.errorMessage
    ? `<div class="err" role="alert">${escapeHtml(params.errorMessage)}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Concord OAuth 授权确认</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; display: grid; place-items: center; min-height: 100vh; }
    .card { width: 100%; max-width: 540px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p, .muted { color: #94a3b8; font-size: 13px; line-height: 1.5; }
    fieldset { border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; margin: 14px 0; }
    legend { padding: 0 6px; font-size: 12px; color: #cbd5e1; font-weight: 600; }
    .row { display: flex; gap: 8px; align-items: flex-start; margin: 8px 0; font-size: 13px; cursor: pointer; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-top: 6px; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { flex: 1; padding: 11px 14px; border: 0; border-radius: 8px; font-weight: 600; cursor: pointer; }
    .approve { background: #38bdf8; color: #0f172a; }
    .deny { background: #334155; color: #e2e8f0; }
    .err { background: rgba(239,68,68,0.18); border: 1px solid rgba(248,113,113,0.45); color: #fecaca; padding: 10px 12px; border-radius: 8px; margin: 12px 0; font-size: 13px; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>授权云端 Agent 访问 Concord</h1>
    <p>客户端 <strong>${escapeHtml(params.clientName)}</strong> (<code>${escapeHtml(params.clientId)}</code>) 请求接入本工作区。回调地址：<code>${escapeHtml(params.redirectUri)}</code></p>
    ${errorBlock}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />

      <fieldset>
        <legend>授权范围（OAuth Scopes）</legend>
        ${scopeRows}
      </fieldset>

      <fieldset>
        <legend>允许 Steer 的指定智能体（不勾选则允许全部）</legend>
        ${agentRows}
      </fieldset>

      <fieldset>
        <legend>本地操作员审批密钥（Admin Token）</legend>
        <p class="muted">请输入启动 <code>concord serve</code> 时打印的 Admin Token（或 <code>CONCORD_OAUTH_ADMIN_TOKEN</code>）。</p>
        <input type="password" name="admin_token" required autocomplete="current-password" placeholder="输入 Admin Token 以确认授权" />
      </fieldset>

      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">批准授权</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}
