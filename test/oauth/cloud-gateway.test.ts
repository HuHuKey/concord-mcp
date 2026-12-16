import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { openRepositories, type Repositories } from '../../src/db/index.js';
import { startCloudGateway, type RunningCloudGateway } from '../../src/oauth/http-server.js';
import { OAuthStore } from '../../src/oauth/store.js';
import type { AgentMessageDispatcher } from '../../src/tools/agent-messages.js';

const recordSchema = z.record(z.string(), z.unknown());
const clientRegSchema = z.object({ client_id: z.string() });
const tokenRespSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  scope: z.string(),
});
const textContentSchema = z.array(z.object({ type: z.string(), text: z.string() }));
const progressRespSchema = z.object({
  summary: z.object({
    active_tasks: z.number(),
    stuck_sent_messages: z.number(),
    bottleneck_count: z.number(),
  }),
  tasks: z.array(
    z.object({
      task_id: z.string(),
      updates: z.array(z.object({ content: z.string() })),
      latest_handoff: z.object({ what_changed: z.string() }).nullable(),
    }),
  ),
  bottlenecks: z.array(z.object({ kind: z.string(), target_id: z.string() })),
});
const taskTimelineSchema = z.object({
  all_updates: z.array(z.unknown()),
  handoffs: z.array(z.unknown()),
});
const steerRespSchema = z.object({
  ok: z.boolean(),
  recipient_agent_id: z.string(),
  delivery: z.string(),
  immediate_mode: z.string().nullable(),
  message_id: z.string(),
});
const errorRespSchema = z.object({ error: z.string() });
const cliMintSchema = z.object({
  client_id: z.string(),
  access_token: z.string(),
  scope: z.string(),
  allowed_agents: z.array(z.string()),
});
const cliTokensSchema = z.array(
  z.object({ clientId: z.string(), allowedAgents: z.array(z.string()).nullable() }),
);

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

describe('OAuth 2.1 Cloud Gateway (read-only task progress + targeted agent steer)', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) await fn();
    }
  });

  async function setupFixture(dispatcher?: AgentMessageDispatcher): Promise<{
    repo: string;
    repos: Repositories;
    gateway: RunningCloudGateway;
  }> {
    const repo = mkdtempSync(join(tmpdir(), 'concord-oauth-gw-'));
    const concordPath = join(repo, '.concord');
    mkdirSync(concordPath, { recursive: true });
    const repos = openRepositories(join(concordPath, 'concord.db'));

    repos.agents.upsert({
      agentId: 'deepseek:worker-1',
      kind: 'deepseek',
      alias: '开发工位1',
      status: 'active',
      summary: '负责核心模块实现',
    });
    repos.agents.upsert({
      agentId: 'codex:worker-2',
      kind: 'codex',
      alias: '架构评审',
      status: 'active',
      summary: '负责代码审查',
    });
    repos.agentEndpoints.upsert({
      endpointId: 'ep-worker-1',
      agentId: 'deepseek:worker-1',
      provider: 'deepseek',
      transport: 'local-ipc',
      capabilities: ['local-ipc', 'steer', 'inject', 'busy', 'idle'],
      address: 'unix:///tmp/fake.sock',
      credentialHash: 'abc',
      status: 'connected',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    repos.tasks.create({
      taskId: 'TASK-001',
      title: '修复 DSH 与 Codex 通信稳定性',
      owner: 'hqj',
      agent: 'deepseek',
      agentId: 'deepseek:worker-1',
      branch: 'main',
      worktree: null,
      expectedFiles: ['src/cli/commands/wake.ts'],
      modules: ['wake'],
      domains: ['messaging'],
      riskTags: ['stability'],
      notes: '重点解决会话续不上与漏监听',
      status: 'active',
      parentTaskId: null,
      channelId: 'general',
    });
    repos.taskUpdates.create({
      taskId: 'TASK-001',
      kind: 'progress',
      content: '已完成 Codex thread-store conflict 失败回退重排队机制',
      agent: 'deepseek:worker-1',
    });
    repos.handoffs.create({
      taskId: 'TASK-001',
      status: 'active',
      whatChanged: '统一会话身份绑定并补齐读回执',
      changedFiles: ['src/cli/commands/wake.ts'],
      testsRun: ['pnpm test'],
      knownRisks: [],
      assumptions: [],
      decisions: ['使用独立 oauth.db 隔离凭据'],
      guardrailsChecked: [],
      needsReviewFrom: [],
      nextSteps: ['完成云端 OAuth 网关验证'],
      fromAgentId: 'deepseek:worker-1',
      toAgentId: null,
      deliveryStatus: 'recorded',
      expiresAt: null,
    });
    const stuckMsg = repos.agentMessages.create({
      messageId: 'stuck-msg-1',
      senderAgentId: 'deepseek:worker-1',
      recipientAgentId: 'codex:worker-2',
      taskId: 'TASK-001',
      replyToMessageId: null,
      content: '请评审最新提交',
      expectsReply: true,
      idempotencyKey: 'stuck-k1',
    });
    repos.db
      .prepare('UPDATE agent_messages SET created_at = ? WHERE message_id = ?')
      .run(new Date(Date.now() - 180_000).toISOString(), stuckMsg.messageId);

    const gateway = await startCloudGateway({
      repoRoot: repo,
      concordPath,
      repos,
      host: '127.0.0.1',
      port: 0,
      adminToken: 'test-operator-secret-123',
      dispatcher,
    });

    cleanups.push(async () => {
      await gateway.close();
      repos.db.close();
      rmSync(repo, { recursive: true, force: true });
    });

    return { repo, repos, gateway };
  }

  it('completes OAuth 2.1 discovery, DCR, PKCE S256 consent, token rotation, replay protection, and revocation', async () => {
    const { gateway } = await setupFixture();
    const base = gateway.issuer;

    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(prm.status).toBe(200);
    const prmJson = recordSchema.parse(await prm.json());
    expect(prmJson['resource']).toBe(`${base}/mcp`);
    expect(prmJson['authorization_servers']).toEqual([base]);
    expect(prmJson['scopes_supported']).toEqual(['progress:read', 'agent:steer', 'workflow:write']);

    const asm = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(asm.status).toBe(200);
    const asmJson = recordSchema.parse(await asm.json());
    expect(asmJson['code_challenge_methods_supported']).toEqual(['S256']);

    const unauth = await fetch(`${base}/api/v1/progress`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=');

    const badReg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bad Client',
        redirect_uris: ['http://evil.example.com/cb'],
      }),
    });
    expect(badReg.status).toBe(400);

    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Cloud Planner',
        redirect_uris: ['http://127.0.0.1:9999/callback'],
        scope: 'progress:read agent:steer',
      }),
    });
    expect(regRes.status).toBe(201);
    const client = clientRegSchema.parse(await regRes.json());
    expect(client.client_id).toMatch(/^cc_/u);

    const { verifier, challenge } = pkcePair();
    const plainRes = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=plain&scope=progress:read`,
    );
    expect(plainRes.status).toBe(400);

    const consentRes = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&scope=progress:read+agent:steer&state=xyz123`,
    );
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get('x-frame-options')).toBe('DENY');
    expect(consentRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(consentRes.headers.get('access-control-allow-origin')).toBeNull();
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain('Cloud Planner');
    expect(consentHtml).toContain('deepseek:worker-1');

    const wrongAdmin = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: ['progress:read'],
        admin_token: 'wrong-secret',
        decision: 'approve',
      }),
      redirect: 'manual',
    });
    expect(wrongAdmin.status).toBe(403);

    const approveRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'progress:read',
        state: 'xyz123',
        admin_token: 'test-operator-secret-123',
        decision: 'approve',
      }),
      redirect: 'manual',
    });
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get('location') ?? '');
    expect(loc.searchParams.get('state')).toBe('xyz123');
    const code = loc.searchParams.get('code') ?? '';
    expect(code).toMatch(/^cac_/u);

    const badVerifier = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_verifier: randomBytes(32).toString('base64url'),
      }),
    });
    expect(badVerifier.status).toBe(400);

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tok1 = tokenRespSchema.parse(await tokenRes.json());
    expect(tok1.scope).toBe('progress:read');

    // OAuth 2.1 §4.1.2: replaying an authorization code must revoke all tokens issued from it!
    const replayCode = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_verifier: verifier,
      }),
    });
    expect(replayCode.status).toBe(400);
    const tok1AfterCodeReplay = await fetch(`${base}/api/v1/progress`, {
      headers: { authorization: `Bearer ${tok1.access_token}` },
    });
    expect(tok1AfterCodeReplay.status).toBe(401);

    // Issue a fresh non-replayed grant to verify refresh rotation & refresh-token reuse revocation.
    const pkce2 = pkcePair();
    const approve2 = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_challenge: pkce2.challenge,
        code_challenge_method: 'S256',
        scope: 'progress:read',
        admin_token: 'test-operator-secret-123',
        decision: 'approve',
      }),
      redirect: 'manual',
    });
    const code2 = new URL(approve2.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokenRes2 = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_verifier: pkce2.verifier,
      }),
    });
    expect(tokenRes2.status).toBe(200);
    const freshTok = tokenRespSchema.parse(await tokenRes2.json());

    const refreshRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: freshTok.refresh_token,
        client_id: client.client_id,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const tok2 = tokenRespSchema.parse(await refreshRes.json());
    expect(tok2.access_token).not.toBe(freshTok.access_token);

    const replayRefresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: freshTok.refresh_token,
        client_id: client.client_id,
      }),
    });
    expect(replayRefresh.status).toBe(400);
    const afterReplay = await fetch(`${base}/api/v1/progress`, {
      headers: { authorization: `Bearer ${tok2.access_token}` },
    });
    expect(afterReplay.status).toBe(401);
  });

  it('enforces read-only progress scope and targeted agent steer allowlist over MCP Streamable HTTP and REST', async () => {
    const deliverSpy = vi.fn().mockResolvedValue({
      provider: 'deepseek',
      delivery: 'steer',
      receipt: 'turn-live-1',
    });
    const { gateway, repos } = await setupFixture({ deliver: deliverSpy });
    const base = gateway.issuer;

    const ro = gateway.store.mintDirectToken({
      clientName: 'Cloud Analyst',
      scopes: ['progress:read'],
    });

    const roClient = new Client({ name: 'cloud-analyst-test', version: '1.0.0' });
    const roTransport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${ro.tokens.accessToken}` } },
    });
    await roClient.connect(roTransport);
    cleanups.push(async () => {
      await roClient.close();
    });

    const roTools = await roClient.listTools();
    expect(roTools.tools.map((t) => t.name).sort()).toEqual(['get_task_progress', 'inspect_work']);

    const progressResult = await roClient.callTool({ name: 'get_task_progress', arguments: {} });
    const progressText = textContentSchema.parse(progressResult.content)[0]?.text ?? '{}';
    const progressJson = progressRespSchema.parse(JSON.parse(progressText));
    expect(progressJson.summary.active_tasks).toBe(1);
    expect(progressJson.summary.stuck_sent_messages).toBe(1);
    expect(progressJson.tasks[0]?.task_id).toBe('TASK-001');
    expect(progressJson.tasks[0]?.updates[0]?.content).toContain('thread-store conflict');
    expect(progressJson.tasks[0]?.latest_handoff?.what_changed).toContain('统一会话身份绑定');
    expect(
      progressJson.bottlenecks.some(
        (b) => b.kind === 'stuck_sent_messages' && b.target_id === 'codex:worker-2',
      ),
    ).toBe(true);

    const taskRest = await fetch(`${base}/api/v1/tasks/TASK-001/progress`, {
      headers: { authorization: `Bearer ${ro.tokens.accessToken}` },
    });
    expect(taskRest.status).toBe(200);
    const taskRestJson = taskTimelineSchema.parse(await taskRest.json());
    expect(taskRestJson.all_updates).toHaveLength(1);
    expect(taskRestJson.handoffs).toHaveLength(1);

    const roSteerRest = await fetch(`${base}/api/v1/agents/deepseek:worker-1/steer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ro.tokens.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: '越权尝试' }),
    });
    expect(roSteerRest.status).toBe(403);

    const steerer = gateway.store.mintDirectToken({
      clientName: 'Cloud Dispatcher',
      scopes: ['progress:read', 'agent:steer'],
      allowedAgents: ['deepseek:worker-1'],
    });

    const steerClient = new Client({ name: 'cloud-dispatcher-test', version: '1.0.0' });
    const steerTransport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${steerer.tokens.accessToken}` } },
    });
    await steerClient.connect(steerTransport);
    cleanups.push(async () => {
      await steerClient.close();
    });

    expect((await steerClient.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'get_task_progress',
      'inspect_work',
      'steer_agent',
    ]);

    const okSteer = await steerClient.callTool({
      name: 'steer_agent',
      arguments: {
        to_agent_id: '开发工位1',
        task_id: 'TASK-001',
        content: '请优先验证 OAuth 网关测试并回报结果',
        mode: 'steer',
      },
    });
    expect(okSteer.isError).not.toBe(true);
    const okSteerText = textContentSchema.parse(okSteer.content)[0]?.text ?? '{}';
    const okSteerJson = steerRespSchema.parse(JSON.parse(okSteerText));
    expect(okSteerJson.ok).toBe(true);
    expect(okSteerJson.recipient_agent_id).toBe('deepseek:worker-1');
    expect(okSteerJson.delivery).toBe('delivered');
    expect(okSteerJson.immediate_mode).toBe('steer');
    expect(deliverSpy).toHaveBeenCalledOnce();
    expect(repos.events.list().some((ev) => ev.tool === 'cloud_steer')).toBe(true);

    const deniedMcp = await steerClient.callTool({
      name: 'steer_agent',
      arguments: {
        to_agent_id: 'codex:worker-2',
        content: '未授权目标',
      },
    });
    expect(deniedMcp.isError).toBe(true);

    const deniedRest = await fetch(`${base}/api/v1/agents/codex:worker-2/steer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${steerer.tokens.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: '未授权目标' }),
    });
    expect(deniedRest.status).toBe(403);
    expect(errorRespSchema.parse(await deniedRest.json()).error).toBe('agent_not_allowed');

    const revRes = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: steerer.tokens.accessToken }),
    });
    expect(revRes.status).toBe(200);
    const afterRev = await fetch(`${base}/api/v1/agents`, {
      headers: { authorization: `Bearer ${steerer.tokens.accessToken}` },
    });
    expect(afterRev.status).toBe(401);
  });

  it('supports headless CLI token minting, listing, and revocation via `concord serve` subcommands', () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-serve-cli-'));
    try {
      mkdirSync(join(repo, '.concord'), { recursive: true });
      const repos = openRepositories(join(repo, '.concord', 'concord.db'));
      repos.db.close();

      const cli = resolve('dist/cli/index.js');
      const env = {
        ...process.env,
        CONCORD_REPO_ROOT: repo,
        CONCORD_TELEMETRY_DISABLED: '1',
        CONCORD_NO_UPDATE_CHECK: '1',
      };

      const mint = spawnSync(
        process.execPath,
        [
          cli,
          '-C',
          repo,
          'serve',
          'mint-token',
          '--name',
          'ci-bot',
          '--scope',
          'progress:read agent:steer',
          '--allow-agent',
          'deepseek:worker-1,codex:worker-2',
        ],
        { cwd: repo, env, encoding: 'utf8', timeout: 15_000 },
      );
      expect(mint.status, mint.stderr).toBe(0);
      const minted = cliMintSchema.parse(JSON.parse(mint.stdout));
      expect(minted.access_token).toMatch(/^cat_/u);
      expect(minted.scope).toBe('progress:read agent:steer');
      expect(minted.allowed_agents).toEqual(['deepseek:worker-1', 'codex:worker-2']);

      const list = spawnSync(process.execPath, [cli, '-C', repo, 'serve', 'tokens'], {
        cwd: repo,
        env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(list.status, list.stderr).toBe(0);
      const active = cliTokensSchema.parse(JSON.parse(list.stdout));
      expect(active).toHaveLength(1);
      expect(active[0]?.clientId).toBe(minted.client_id);

      const rev = spawnSync(
        process.execPath,
        [cli, '-C', repo, 'serve', 'revoke', minted.access_token],
        { cwd: repo, env, encoding: 'utf8', timeout: 15_000 },
      );
      expect(rev.status, rev.stderr).toBe(0);

      const store = new OAuthStore(join(repo, '.concord', 'oauth.db'));
      try {
        expect(store.verifyAccessToken(minted.access_token)).toBeUndefined();
      } finally {
        store.close();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('handles edge cases: queue mode skips IPC steer, rejects blank/malformed inputs, and blocks scope escalation', async () => {
    const deliverSpy = vi.fn<AgentMessageDispatcher['deliver']>(() =>
      Promise.resolve({ provider: 'deepseek', delivery: 'steer', receipt: 'ok' }),
    );
    const { gateway } = await setupFixture({ deliver: deliverSpy });
    const base = gateway.issuer;

    const grant = gateway.store.mintDirectToken({
      clientName: 'edge-tester',
      scopes: ['progress:read', 'agent:steer'],
      allowedAgents: ['deepseek:worker-1'],
    });
    const authHeaders = {
      authorization: `Bearer ${grant.tokens.accessToken}`,
      'content-type': 'application/json',
    };

    // mode=queue must persist to queue without triggering immediate IPC steer.
    const queueRes = await fetch(`${base}/api/v1/agents/deepseek:worker-1/steer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ content: '排队指令', mode: 'queue' }),
    });
    expect(queueRes.status).toBe(200);
    const queueJson = steerRespSchema.parse(await queueRes.json());
    expect(queueJson.delivery).toBe('queued_pull');
    expect(queueJson.immediate_mode).toBeNull();
    expect(deliverSpy).not.toHaveBeenCalled();

    // Blank content must return 400.
    const blankRes = await fetch(`${base}/api/v1/agents/deepseek:worker-1/steer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ content: '   ' }),
    });
    expect(blankRes.status).toBe(400);

    // Malformed percent-encoding in path must return 400, not 500.
    const badPathRes = await fetch(`${base}/api/v1/tasks/%E0%A4%A/progress`, {
      headers: { authorization: `Bearer ${grant.tokens.accessToken}` },
    });
    expect(badPathRes.status).toBe(400);

    // Non-numeric limit must not poison slice(0, NaN).
    const badLimitRes = await fetch(`${base}/api/v1/progress?limit=notanumber&updates_per_task=x`, {
      headers: { authorization: `Bearer ${grant.tokens.accessToken}` },
    });
    expect(badLimitRes.status).toBe(200);
    const badLimitJson = progressRespSchema.parse(await badLimitRes.json());
    expect(badLimitJson.tasks).toHaveLength(1);

    // Client registered only for progress:read cannot escalate to agent:steer at /oauth/authorize.
    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'readonly-only-client',
        redirect_uris: ['https://cloud.example.com/cb'],
        scope: 'progress:read',
      }),
    });
    expect(regRes.status).toBe(201);
    const regClient = clientRegSchema.parse(await regRes.json());
    const pkce = pkcePair();
    const escRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: regClient.client_id,
        redirect_uri: 'https://cloud.example.com/cb',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        scope: 'progress:read agent:steer',
        admin_token: gateway.adminToken,
        decision: 'approve',
      }),
    });
    expect(escRes.status).toBe(400);
    expect(errorRespSchema.parse(await escRes.json()).error).toBe('invalid_scope');
  });

  it('hardens security and scale: prevents public client_id HTTP revocation, enforces resource audience, rate-limits admin_token, keeps inspect_work read-only, and aggregates >300 messages accurately', async () => {
    const { gateway, repos } = await setupFixture();
    const base = gateway.issuer;

    // 1. Seed 350 historical messages (exceeding the old 300-row cap) with early failures & requeues.
    const oldTs = new Date(Date.now() - 300_000).toISOString();
    const expiredTs = new Date(Date.now() - 60_000).toISOString();
    for (let i = 0; i < 340; i += 1) {
      const msg = repos.agentMessages.create({
        messageId: `bulk-msg-${String(i)}`,
        senderAgentId: 'deepseek:worker-1',
        recipientAgentId: 'codex:worker-2',
        taskId: 'TASK-001',
        replyToMessageId: null,
        content: `批量消息 ${String(i)}`,
        expectsReply: false,
        idempotencyKey: `bulk-k-${String(i)}`,
      });
      if (i < 12) {
        repos.agentMessages.markFailed(msg.messageId, 'expired', 'old expiry');
      } else if (i < 22) {
        repos.agentMessages.markDelivered(msg.messageId, 'codex', 'r', { via: 'monitor' });
        repos.agentMessages.recordEvent(msg.messageId, 'requeued', 'unreachable');
      } else {
        repos.agentMessages.markDelivered(msg.messageId, 'codex', 'r', { via: 'hook' });
        repos.agentMessages.markRead('codex:worker-2', null, [msg.messageId], 'prompt');
      }
      repos.db
        .prepare('UPDATE agent_messages SET created_at = ? WHERE message_id = ?')
        .run(oldTs, msg.messageId);
    }
    // Insert one already-past-expiry 'sent' message to prove read-only inspect_work does NOT mutate it!
    const unExpiredSent = repos.agentMessages.create({
      messageId: 'ro-sentinel-expired',
      senderAgentId: 'deepseek:worker-1',
      recipientAgentId: 'codex:worker-2',
      taskId: 'TASK-001',
      replyToMessageId: null,
      content: '只读哨兵消息',
      expectsReply: true,
      idempotencyKey: 'ro-sentinel-k',
    });
    repos.db
      .prepare('UPDATE agent_messages SET expires_at = ? WHERE message_id = ?')
      .run(expiredTs, unExpiredSent.messageId);

    const roGrant = gateway.store.mintDirectToken({
      clientName: 'Scale Analyst',
      scopes: ['progress:read'],
    });

    // 2. Full-history SQL aggregates must count ALL 12 failed, ALL 10 unread delivered, and ALL 10 requeued events!
    const progressRes = await fetch(`${base}/api/v1/progress`, {
      headers: { authorization: `Bearer ${roGrant.tokens.accessToken}` },
    });
    expect(progressRes.status).toBe(200);
    const fullSnap = z
      .object({
        summary: z.object({
          total_messages: z.number(),
          failed_messages: z.number(),
          unread_delivered_messages: z.number(),
          requeued_events_count: z.number(),
          delivery_latency: z.object({
            sample_count: z.number(),
            p50_ms: z.number().nullable(),
          }),
        }),
        bottlenecks: z.array(z.object({ kind: z.string(), target_id: z.string() })),
      })
      .parse(await progressRes.json());
    expect(fullSnap.summary.total_messages).toBeGreaterThanOrEqual(342);
    expect(fullSnap.summary.failed_messages).toBe(12);
    expect(fullSnap.summary.unread_delivered_messages).toBe(10);
    expect(fullSnap.summary.requeued_events_count).toBe(10);
    expect(fullSnap.summary.delivery_latency.sample_count).toBeGreaterThanOrEqual(328);
    expect(
      fullSnap.bottlenecks.some(
        (b) => b.kind === 'requeue_storm' && b.target_id === 'codex:worker-2',
      ),
    ).toBe(true);

    // 3. OAuth read-only MCP inspect_work must NOT run sweepStale() (zero DB writes!).
    const roClient = new Client({ name: 'ro-zero-write-test', version: '1.0.0' });
    const roTransport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${roGrant.tokens.accessToken}` } },
    });
    await roClient.connect(roTransport);
    cleanups.push(async () => {
      await roClient.close();
    });
    await roClient.callTool({ name: 'inspect_work', arguments: {} });
    expect(repos.agentMessages.get('ro-sentinel-expired')?.status).toBe('sent');

    // 4. Unauthenticated POST /oauth/revoke with public client_id must NOT revoke the victim's token!
    const fakeRevoke = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: roGrant.client.clientId }),
    });
    expect(fakeRevoke.status).toBe(200);
    const stillValid = await fetch(`${base}/api/v1/agents`, {
      headers: { authorization: `Bearer ${roGrant.tokens.accessToken}` },
    });
    expect(stillValid.status).toBe(200);

    // 5. Token bound to a different RFC 8707 resource audience must be rejected with 401!
    const wrongAud = gateway.store.mintDirectToken({
      clientName: 'Wrong Audience',
      scopes: ['progress:read'],
      resource: 'https://other-gateway.example.com/mcp',
    });
    const wrongAudRes = await fetch(`${base}/api/v1/progress`, {
      headers: { authorization: `Bearer ${wrongAud.tokens.accessToken}` },
    });
    expect(wrongAudRes.status).toBe(401);

    // 6. Archived target agents must be rejected cleanly by steer_agent.
    repos.agents.upsert({
      agentId: 'deepseek:archived-one',
      kind: 'deepseek',
      alias: 'Model Reviewer',
      archivedAt: new Date().toISOString(),
    });
    const steerAll = gateway.store.mintDirectToken({
      clientName: 'Steerer',
      scopes: ['progress:read', 'agent:steer'],
    });
    const archivedSteer = await fetch(`${base}/api/v1/agents/deepseek:archived-one/steer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${steerAll.tokens.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: '尝试向已归档成员发消息' }),
    });
    expect(archivedSteer.status).toBe(400);

    // 7. Rate-limit brute-force failed admin_token attempts on POST /oauth/authorize -> 429!
    const reg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Brute Test',
        redirect_uris: ['http://127.0.0.1:9998/cb'],
      }),
    });
    const regClient = clientRegSchema.parse(await reg.json());
    const pkce = pkcePair();
    let lastStatus = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_id: regClient.client_id,
          redirect_uri: 'http://127.0.0.1:9998/cb',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          scope: ['progress:read'],
          admin_token: `wrong-${String(attempt)}`,
          decision: 'approve',
        }),
      });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });
});
