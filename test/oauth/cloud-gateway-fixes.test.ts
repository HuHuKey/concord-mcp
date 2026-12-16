import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { openRepositories } from '../../src/db/index.js';
import { bindSessionIdentity } from '../../src/db/session-identity.js';
import { updateWorkInputShape } from '../../src/domain/schemas.js';
import { startCloudGateway } from '../../src/oauth/http-server.js';
import type { AgentMessageDispatcher } from '../../src/tools/agent-messages.js';
import { buildTaskProgressSnapshot } from '../../src/tools/task-progress.js';
import { handleUpdateWork } from '../../src/tools/workflow.js';

const steerResultSchema = z.object({
  ok: z.literal(true),
  message_id: z.string(),
  recipient_agent_id: z.string(),
  mode: z.enum(['steer', 'queue']),
  delivery: z.string(),
  bound_session: z.boolean(),
  receiver_active: z.boolean(),
  watcher_healed: z.boolean(),
  outlook: z.string(),
});

const deliveryModeEventDetailSchema = z.object({
  message_id: z.string(),
  mode: z.enum(['steer', 'queue']),
  sender_agent_id: z.string(),
  recipient_agent_id: z.string(),
});

const jsonRpcSuccessSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]),
  result: z.record(z.string(), z.unknown()),
});

describe('OAuth Cloud Gateway reliability & scoping fixes', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) await fn();
    }
  });

  it('scopes task pending_messages_count strictly to repos.project in global-store mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'concord-progress-project-scope-'));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const dbPath = join(dir, 'global.db');
    const reposA = openRepositories(dbPath, 'project-alpha');
    const reposB = openRepositories(dbPath, 'project-beta');
    cleanups.push(() => {
      reposA.db.close();
      reposB.db.close();
    });

    reposA.agents.upsert({ agentId: 'codex:a', kind: 'codex', status: 'active' });
    reposB.agents.upsert({ agentId: 'codex:b', kind: 'codex', status: 'active' });

    reposA.tasks.create({
      taskId: 'TASK-SHARED',
      title: 'Alpha 任务',
      owner: 'hqj',
      agent: 'codex',
      agentId: 'codex:a',
      branch: 'main',
      worktree: null,
      expectedFiles: [],
      modules: [],
      domains: [],
      riskTags: [],
      notes: null,
      status: 'active',
      parentTaskId: null,
      channelId: 'general',
    });
    reposB.tasks.create({
      taskId: 'TASK-SHARED',
      title: 'Beta 任务',
      owner: 'hqj',
      agent: 'codex',
      agentId: 'codex:b',
      branch: 'main',
      worktree: null,
      expectedFiles: [],
      modules: [],
      domains: [],
      riskTags: [],
      notes: null,
      status: 'active',
      parentTaskId: null,
      channelId: 'general',
    });

    // Enqueue 2 pending messages ONLY for project-beta's TASK-SHARED
    reposB.agentMessages.create({
      messageId: 'beta-msg-1',
      project: 'project-beta',
      senderAgentId: 'codex:a',
      recipientAgentId: 'codex:b',
      taskId: 'TASK-SHARED',
      replyToMessageId: null,
      content: 'Beta 指令 1',
      expectsReply: true,
      idempotencyKey: 'beta-k1',
    });
    reposB.agentMessages.create({
      messageId: 'beta-msg-2',
      project: 'project-beta',
      senderAgentId: 'codex:a',
      recipientAgentId: 'codex:b',
      taskId: 'TASK-SHARED',
      replyToMessageId: null,
      content: 'Beta 指令 2',
      expectsReply: true,
      idempotencyKey: 'beta-k2',
    });

    const snapA = buildTaskProgressSnapshot(reposA);
    const snapB = buildTaskProgressSnapshot(reposB);
    expect(snapA.tasks.find((t) => t.task_id === 'TASK-SHARED')?.pending_messages_count).toBe(0);
    expect(snapB.tasks.find((t) => t.task_id === 'TASK-SHARED')?.pending_messages_count).toBe(2);
  });

  it('normalizes POST /mcp Accept headers for standard cloud JSON clients while preserving 406 for non-JSON Accept', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-mcp-accept-'));
    const concordPath = join(repo, '.concord');
    mkdirSync(concordPath, { recursive: true });
    const repos = openRepositories(join(concordPath, 'concord.db'));
    const gateway = await startCloudGateway({
      repoRoot: repo,
      concordPath,
      repos,
      host: '127.0.0.1',
      port: 0,
      adminToken: 'accept-test-secret',
    });
    cleanups.push(async () => {
      await gateway.close();
      repos.db.close();
      rmSync(repo, { recursive: true, force: true });
    });

    const { tokens } = gateway.store.mintDirectToken({
      clientName: 'cloud-http-client',
      scopes: ['progress:read'],
      allowedAgents: null,
      ttlSeconds: 600,
    });
    const initPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'cloud-http-test', version: '1.0.0' },
      },
    });

    // 1. Accept: application/json only -> must succeed (200), NOT 406!
    const jsonOnlyRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: initPayload,
    });
    expect(jsonOnlyRes.status).toBe(200);
    const jsonOnlyBody = jsonRpcSuccessSchema.parse(await jsonOnlyRes.json());
    expect(jsonOnlyBody.result['serverInfo']).toBeDefined();

    // 2. Accept: */* -> must succeed (200)
    const wildcardRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: '*/*',
      },
      body: initPayload,
    });
    expect(wildcardRes.status).toBe(200);

    // 3. Accept: text/plain (explicitly refusing JSON) -> still 406 Not Acceptable
    const plainRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: 'text/plain',
      },
      body: initPayload,
    });
    expect(plainRes.status).toBe(406);

    // 4. Accept: application/json;q=0, */*;q=0.5 (explicitly rejects JSON despite wildcard) -> 406
    const jsonRejectedRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json;q=0, */*;q=0.5',
      },
      body: initPayload,
    });
    expect(jsonRejectedRes.status).toBe(406);
  });

  it('auto-heals an inactive bound wake watcher when cloud steer_agent targets a sleeping local agent', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-steer-heal-'));
    const concordPath = join(repo, '.concord');
    mkdirSync(concordPath, { recursive: true });
    const repos = openRepositories(join(concordPath, 'concord.db'));

    repos.agents.upsert({
      agentId: 'deepseek:sleeping-worker',
      kind: 'deepseek',
      alias: '休眠实验工位',
      cwd: repo,
      status: 'active',
    });
    bindSessionIdentity(
      repos.db,
      repos.project,
      'deepseek',
      'session-sleep-1',
      'deepseek:sleeping-worker',
    );

    repos.agents.upsert({
      agentId: 'codex:active-worker',
      kind: 'codex',
      alias: '在线评审工位',
      cwd: repo,
      status: 'active',
    });
    bindSessionIdentity(
      repos.db,
      repos.project,
      'codex',
      'session-active-1',
      'codex:active-worker',
    );
    repos.agentEndpoints.upsert({
      endpointId: 'ep-active-codex',
      agentId: 'codex:active-worker',
      provider: 'codex',
      transport: 'pull',
      capabilities: ['pull', 'inject', 'steer', 'busy', 'idle'],
      address: 'pull:codex:active-worker',
      credentialHash: 'hash-active',
      status: 'connected',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    repos.agentEndpoints.heartbeatReceiver(
      'ep-active-codex',
      new Date(Date.now() + 60_000).toISOString(),
    );

    const ensureWatcher = vi.fn(() => ({ ensured: true, pid: 42424 }));
    const gateway = await startCloudGateway({
      repoRoot: repo,
      concordPath,
      repos,
      host: '127.0.0.1',
      port: 0,
      adminToken: 'heal-test-secret',
      ensureWatcher,
    });
    cleanups.push(async () => {
      await gateway.close();
      repos.db.close();
      rmSync(repo, { recursive: true, force: true });
    });

    const { tokens } = gateway.store.mintDirectToken({
      clientName: 'cloud-orchestrator',
      scopes: ['progress:read', 'agent:steer'],
      allowedAgents: null,
      ttlSeconds: 600,
    });

    // 1. REST steer to sleeping bound agent -> auto-heals watcher!
    const restRes = await fetch(
      `${gateway.issuer}/api/v1/agents/${encodeURIComponent('deepseek:sleeping-worker')}/steer`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: '立即唤醒并复核折点实验', mode: 'steer' }),
      },
    );
    expect(restRes.status).toBe(200);
    const restParsed = steerResultSchema.parse(await restRes.json());
    expect(restParsed.delivery).toBe('queued_pull');
    expect(restParsed.bound_session).toBe(true);
    expect(restParsed.receiver_active).toBe(false);
    expect(restParsed.watcher_healed).toBe(true);
    expect(restParsed.outlook).toContain('auto-healed');
    expect(ensureWatcher).toHaveBeenCalledTimes(1);
    expect(ensureWatcher).toHaveBeenCalledWith({
      repoRoot: repo,
      provider: 'deepseek',
      sessionId: 'session-sleep-1',
      agentId: 'deepseek:sleeping-worker',
      cwd: repo,
    });

    // 2. MCP tools/call steer_agent to sleeping bound agent with Accept: application/json -> also auto-heals!
    const mcpSteerRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'steer_agent',
          arguments: {
            to_agent_id: 'deepseek:sleeping-worker',
            content: '通过 MCP 纠偏指令唤醒',
            mode: 'steer',
          },
        },
      }),
    });
    expect(mcpSteerRes.status).toBe(200);
    const mcpBody = jsonRpcSuccessSchema.parse(await mcpSteerRes.json());
    const structured = steerResultSchema.parse(mcpBody.result['structuredContent']);
    expect(structured.watcher_healed).toBe(true);
    expect(ensureWatcher).toHaveBeenCalledTimes(2);

    // 3. REST steer to already-active agent -> does NOT call ensureWatcher!
    const activeRes = await fetch(
      `${gateway.issuer}/api/v1/agents/${encodeURIComponent('codex:active-worker')}/steer`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: '在线工位正常派活', mode: 'steer' }),
      },
    );
    expect(activeRes.status).toBe(200);
    const activeParsed = steerResultSchema.parse(await activeRes.json());
    expect(activeParsed.receiver_active).toBe(true);
    expect(activeParsed.watcher_healed).toBe(false);
    expect(ensureWatcher).toHaveBeenCalledTimes(2);

    // 4. Steer to agent whose `agents.kind` is 'agent' while bound under 'codex' -> still heals bound provider!
    repos.agents.upsert({
      agentId: 'codex:kind-mismatch',
      kind: 'agent',
      cwd: repo,
      status: 'active',
    });
    bindSessionIdentity(
      repos.db,
      repos.project,
      'codex',
      'session-mismatch-1',
      'codex:kind-mismatch',
    );
    const mismatchRes = await fetch(
      `${gateway.issuer}/api/v1/agents/${encodeURIComponent('codex:kind-mismatch')}/steer`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: '跨 kind 绑定唤醒', mode: 'steer' }),
      },
    );
    expect(mismatchRes.status).toBe(200);
    const mismatchParsed = steerResultSchema.parse(await mismatchRes.json());
    expect(mismatchParsed.bound_session).toBe(true);
    expect(mismatchParsed.watcher_healed).toBe(true);
    expect(ensureWatcher).toHaveBeenCalledTimes(3);
    expect(ensureWatcher).toHaveBeenLastCalledWith({
      repoRoot: repo,
      provider: 'codex',
      sessionId: 'session-mismatch-1',
      agentId: 'codex:kind-mismatch',
      cwd: repo,
    });
  });

  it('supports selectable delivery_mode (steer vs queue) on update_work and rejects it on record', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concord-update-delivery-mode-'));
    const repos = openRepositories(join(dir, 'concord.db'));
    cleanups.push(() => {
      repos.db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const updateSchema = z.object(updateWorkInputShape);
    expect(updateSchema.safeParse({ content: 'x', delivery_mode: 'steer' }).success).toBe(true);
    expect(updateSchema.safeParse({ content: 'x', delivery_mode: 'queue' }).success).toBe(true);
    expect(updateSchema.safeParse({ content: 'x', delivery_mode: 'acp' }).success).toBe(false);

    repos.agents.upsert({ agentId: 'codex:sender', kind: 'codex', status: 'active' });
    repos.agents.upsert({ agentId: 'codex:target', kind: 'codex', status: 'active' });
    repos.agentEndpoints.upsert({
      endpointId: 'ep-codex-target',
      agentId: 'codex:target',
      provider: 'codex',
      transport: 'local-ipc',
      capabilities: ['local-ipc', 'steer', 'inject', 'pull', 'busy', 'idle'],
      address: 'unix:///tmp/codex-target.sock',
      credentialHash: 'hash-target',
      status: 'connected',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const deliverSpy = vi.fn<AgentMessageDispatcher['deliver']>(() =>
      Promise.resolve({ provider: 'codex', delivery: 'steer', receipt: 'turn-live-42' }),
    );
    const dispatcher: AgentMessageDispatcher = { deliver: deliverSpy };

    // 1. delivery_mode='queue' skips immediate local-ipc steer and records update_work event with mode='queue'
    const queuedResult = await handleUpdateWork(
      repos,
      {
        operation: 'prompt',
        agent_id: 'codex:sender',
        to_agent_id: 'codex:target',
        content: '等当前轮次结束后再复核',
        delivery_mode: 'queue',
        idempotency_key: 'k-queue-1',
      },
      dispatcher,
    );
    expect('message' in queuedResult).toBe(true);
    if (!('message' in queuedResult)) throw new Error('Expected SendAgentMessageResult');
    expect(queuedResult.delivery).toBe('queued_pull');
    expect(queuedResult.immediateMode).toBeNull();
    expect(deliverSpy).not.toHaveBeenCalled();

    // 2. delivery_mode='steer' attempts immediate IPC delivery and records update_work event with mode='steer'
    const steeredResult = await handleUpdateWork(
      repos,
      {
        operation: 'prompt',
        agent_id: 'codex:sender',
        to_agent_id: 'codex:target',
        content: '立即停止当前修改并切换方案',
        delivery_mode: 'steer',
        idempotency_key: 'k-steer-1',
      },
      dispatcher,
    );
    expect('message' in steeredResult).toBe(true);
    if (!('message' in steeredResult)) throw new Error('Expected SendAgentMessageResult');
    expect(steeredResult.delivery).toBe('delivered');
    expect(steeredResult.immediateMode).toBe('steer');
    expect(deliverSpy).toHaveBeenCalledTimes(1);

    const updateWorkEvents = repos.events.list().filter((ev) => ev.tool === 'update_work');
    expect(updateWorkEvents).toHaveLength(2);
    const parsedDetails = updateWorkEvents.map((ev) =>
      deliveryModeEventDetailSchema.parse(JSON.parse(ev.detail ?? '{}')),
    );
    expect(parsedDetails).toEqual([
      {
        message_id: queuedResult.message.messageId,
        mode: 'queue',
        sender_agent_id: 'codex:sender',
        recipient_agent_id: 'codex:target',
      },
      {
        message_id: steeredResult.message.messageId,
        mode: 'steer',
        sender_agent_id: 'codex:sender',
        recipient_agent_id: 'codex:target',
      },
    ]);

    // 3. operation='record' (explicit or default) cleanly rejects delivery_mode
    expect(() =>
      handleUpdateWork(
        repos,
        {
          operation: 'record',
          agent_id: 'codex:sender',
          task_id: 'TASK-1',
          kind: 'progress',
          content: '普通进展记录',
          delivery_mode: 'queue',
        },
        dispatcher,
      ),
    ).toThrow(/delivery_mode applies only to prompt and reply/u);

    expect(() =>
      handleUpdateWork(
        repos,
        {
          agent_id: 'codex:sender',
          task_id: 'TASK-1',
          kind: 'progress',
          content: '默认 record 进展记录',
          delivery_mode: 'steer',
        },
        dispatcher,
      ),
    ).toThrow(/delivery_mode applies only to prompt and reply/u);
  });

  it('reports accurate Codex steer vs queue active-session outlook on steer_agent (REST & MCP) and rejects invalid REST mode', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-codex-steer-outlook-'));
    const concordPath = join(repo, '.concord');
    mkdirSync(concordPath, { recursive: true });
    const repos = openRepositories(join(concordPath, 'concord.db'));

    repos.agents.upsert({
      agentId: 'codex:live-reviewer',
      kind: 'codex',
      alias: 'Codex评审工位',
      cwd: repo,
      status: 'active',
    });
    bindSessionIdentity(
      repos.db,
      repos.project,
      'codex',
      'codex-session-live-1',
      'codex:live-reviewer',
    );
    repos.agentEndpoints.upsert({
      endpointId: 'ep-codex-live',
      agentId: 'codex:live-reviewer',
      provider: 'codex',
      transport: 'pull',
      capabilities: ['pull', 'inject', 'steer', 'busy', 'idle'],
      address: 'pull:codex:live-reviewer',
      credentialHash: 'hash-live',
      status: 'connected',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    repos.agentEndpoints.heartbeatReceiver(
      'ep-codex-live',
      new Date(Date.now() + 60_000).toISOString(),
    );

    const gateway = await startCloudGateway({
      repoRoot: repo,
      concordPath,
      repos,
      host: '127.0.0.1',
      port: 0,
      adminToken: 'codex-outlook-secret',
    });
    cleanups.push(async () => {
      await gateway.close();
      repos.db.close();
      rmSync(repo, { recursive: true, force: true });
    });

    const { tokens } = gateway.store.mintDirectToken({
      clientName: 'cloud-codex-driver',
      scopes: ['progress:read', 'agent:steer'],
      allowedAgents: ['codex:live-reviewer'],
      ttlSeconds: 600,
    });

    // 1. Codex mode='steer' -> app-server turn/steer outlook
    const steerRes = await fetch(
      `${gateway.issuer}/api/v1/agents/${encodeURIComponent('codex:live-reviewer')}/steer`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: '立即纠偏当前改动', mode: 'steer' }),
      },
    );
    expect(steerRes.status).toBe(200);
    const steerParsed = steerResultSchema.parse(await steerRes.json());
    expect(steerParsed.mode).toBe('steer');
    expect(steerParsed.receiver_active).toBe(true);
    expect(steerParsed.outlook).toContain('Codex app-server `turn/steer`');

    // 2. Codex mode='queue' via MCP steer_agent -> codex queue --thread --resume outlook
    const queueMcpRes = await fetch(`${gateway.issuer}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'steer_agent',
          arguments: {
            to_agent_id: 'codex:live-reviewer',
            content: '当前测试完成后再处理此项',
            mode: 'queue',
          },
        },
      }),
    });
    expect(queueMcpRes.status).toBe(200);
    const queueMcpBody = jsonRpcSuccessSchema.parse(await queueMcpRes.json());
    const queueParsed = steerResultSchema.parse(queueMcpBody.result['structuredContent']);
    expect(queueParsed.mode).toBe('queue');
    expect(queueParsed.delivery).toBe('queued_pull');
    expect(queueParsed.outlook).toContain('`codex queue --thread --resume`');

    // 3. Invalid mode on REST must return 400
    const badModeRes = await fetch(
      `${gateway.issuer}/api/v1/agents/${encodeURIComponent('codex:live-reviewer')}/steer`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: '非法模式', mode: 'acp' }),
      },
    );
    expect(badModeRes.status).toBe(400);
  });

  it('omits CSP form-action on consent page so multi-hop cross-origin OAuth redirects succeed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concord-oauth-csp-'));
    const concordPath = join(dir, '.concord');
    mkdirSync(concordPath, { recursive: true });
    const repos = openRepositories(join(concordPath, 'concord.db'));
    const gateway = await startCloudGateway({
      repoRoot: dir,
      concordPath,
      repos,
      host: '127.0.0.1',
      port: 0,
    });
    cleanups.push(async () => {
      await gateway.close();
      repos.db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/custom-mcp-test';
    const regRes = await fetch(`${gateway.issuer}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Cloud Redirect Client',
        redirect_uris: [redirectUri],
        scope: 'progress:read',
      }),
    });
    expect(regRes.status).toBe(201);
    const client = z.object({ client_id: z.string() }).parse(await regRes.json());

    const authUrl = new URL(`${gateway.issuer}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'progress:read');
    authUrl.searchParams.set('code_challenge', 'o9No_GvP2Gc1ZNU6H0dYVzH9Z5aSZMMLwB805j04CE4');
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'state-123');

    const consentRes = await fetch(authUrl);
    expect(consentRes.status).toBe(200);
    const csp = consentRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('form-action');
  });
});
