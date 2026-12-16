import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  buildCodexQueueCommand,
  codexAppServerSocketForHome,
  deliverCodexWake,
  deliverViaCodexAppServer,
  deriveWakeAgentId,
  extractConcordIdentityFromTranscript,
  extractConcordToolIdentity,
  extractPromptAgentIdHint,
  findCodexAppServerSocket,
  hasCodexActiveWriterLock,
  resolveDeepseekWakeMode,
  resolveWakeDeliveryMode,
  resolveWakeDeliveryPreference,
  shouldAutoJoinConcord,
  shouldPreferCodexAppServerWake,
} from '../../src/cli/commands/wake.js';
import { openRepositories } from '../../src/db/index.js';
import { bindSessionIdentity, sessionIdentity } from '../../src/db/session-identity.js';
import { CodexDaemonClient } from '../../src/relay/codex-client.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const rpcSchema = z
  .object({
    id: z.number().optional(),
    method: z.string().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
}

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (payload.length < 126) header[1] = payload.length;
  else {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  return Buffer.concat([header, payload]);
}

function readTexts(buffer: Buffer): { texts: string[]; rest: Buffer } {
  const texts: string[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = (buffer[offset] ?? 0) & 0x0f;
    const lengthByte = buffer[offset + 1] ?? 0;
    const masked = (lengthByte & 0x80) !== 0;
    let length = lengthByte & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) break;
    const maskLength = masked ? 4 : 0;
    if (cursor + maskLength + length > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : undefined;
    cursor += maskLength;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask !== undefined) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    if (opcode === 0x1) texts.push(payload.toString('utf8'));
    offset = cursor + length;
  }
  return { texts, rest: buffer.subarray(offset) };
}

const FAKE_PROXY = `import { writeFileSync } from 'node:fs';
import net from 'node:net';

writeFileSync(
  process.argv[3],
  JSON.stringify({ argv: process.argv.slice(4), codexHome: process.env.CODEX_HOME ?? null }),
);
const socket = net.connect({ host: '127.0.0.1', port: Number(process.argv[2]) });
socket.on('error', () => undefined);
process.stdin.on('error', () => undefined);
process.stdout.on('error', () => undefined);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
`;

describe('Codex split-brain identity & live app-server fallback', () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it('auto-joins everyday Concord collaboration prompts while preserving non-joining & delegated guards', () => {
    expect(shouldAutoJoinConcord('用 concord 查一下任务')).toBe(true);
    expect(shouldAutoJoinConcord('通过 concord 联系协调员')).toBe(true);
    expect(shouldAutoJoinConcord('通过 concord 告诉协调员最新结论')).toBe(true);
    expect(shouldAutoJoinConcord('请使用 concord')).toBe(true);
    expect(shouldAutoJoinConcord('把结果发到 concord')).toBe(true);
    expect(shouldAutoJoinConcord('去 concord 报到')).toBe(true);
    expect(shouldAutoJoinConcord('在 concord 上线')).toBe(true);
    expect(shouldAutoJoinConcord('在 concord 里汇报一下最新进度')).toBe(true);
    expect(shouldAutoJoinConcord('查一下 concord 收件箱消息')).toBe(true);
    expect(shouldAutoJoinConcord('use concord to check tasks')).toBe(true);
    expect(shouldAutoJoinConcord('reply via concord when ready')).toBe(true);
    expect(
      shouldAutoJoinConcord('【顶底架构协调(codex:sp-tp-density-20261212)】用 concord 查一下任务'),
    ).toBe(true);

    // Casual / negative / delegated one-shot cases stay false
    expect(shouldAutoJoinConcord('帮我看下 concord 的日志')).toBe(false);
    expect(shouldAutoJoinConcord('解释 concord 是什么')).toBe(false);
    expect(shouldAutoJoinConcord('不要加入 concord')).toBe(false);
    expect(
      shouldAutoJoinConcord(
        '【Leader → 模块开发 (codebuddy:18fb4399) 任务】\n通过 Concord CLI（CONCORD_AGENT_ID=codebuddy:18fb4399）回报',
      ),
    ).toBe(false);
  });

  it('extracts explicit prompt agent_id hints and leading role headers without confusing to_agent_id', () => {
    expect(
      extractPromptAgentIdHint('请加入 concord，agent_id=codex:sp-tp-density-20261212', 'codex'),
    ).toBe('codex:sp-tp-density-20261212');
    expect(
      extractPromptAgentIdHint(
        '【顶底架构协调(codex:sp-tp-density-20261212)】用 concord 查一下任务',
        'codex',
      ),
    ).toBe('codex:sp-tp-density-20261212');
    expect(
      extractPromptAgentIdHint('用 concord 给 to_agent_id=codex:other 发消息', 'codex'),
    ).toBeUndefined();
    expect(
      extractPromptAgentIdHint('加入 concord，agent_id=deepseek:other', 'codex'),
    ).toBeUndefined();
  });

  it('extracts acting Concord agent_id from PostToolUse payloads, Bash CLI calls, and Codex rollout transcripts', () => {
    // 1. Direct MCP tool_input
    expect(
      extractConcordToolIdentity(
        JSON.stringify({
          tool_name: 'mcp__concord__start_work',
          tool_input: { agent_id: 'codex:sp-tp-density-20261212', title: '诊断折点' },
        }),
      ),
    ).toMatchObject({ agentId: 'codex:sp-tp-density-20261212', source: 'tool_call' });

    // 2. Actor from tool_response, ignoring to_agent_id in tool_input
    expect(
      extractConcordToolIdentity(
        JSON.stringify({
          tool_name: 'concord__update_work',
          tool_input: { to_agent_id: 'deepseek:coord', message: '完成' },
          tool_response: {
            structuredContent: { agent: { agent_id: 'codex:sp-return-plateau-audit-20261212' } },
          },
        }),
      ),
    ).toMatchObject({ agentId: 'codex:sp-return-plateau-audit-20261212', source: 'tool_call' });

    // 3. Shell CLI invocation
    expect(
      extractConcordToolIdentity(
        JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'concord work start --agent codex:cli-custom --json -' },
        }),
      ),
    ).toMatchObject({ agentId: 'codex:cli-custom', source: 'tool_call' });

    // 4. leave_concord explicitly flagged
    expect(
      extractConcordToolIdentity(
        JSON.stringify({
          tool_name: 'mcp__concord__leave_concord',
          tool_input: { agent_id: 'codex:leaving' },
        }),
      ),
    ).toMatchObject({ leftConcord: true, source: 'tool_call' });

    // 5. Codex rollout JSONL transcript tail
    const dir = mkdtempSync(join(tmpdir(), 'codex-transcript-id-'));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const transcript = join(dir, 'rollout.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'sess-1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'McpToolCall',
              server: 'concord',
              tool: 'start_work',
              arguments: { agent_id: 'codex:sp-tp-density-20261212', title: 'test' },
            },
          },
        }),
      ].join('\n') + '\n',
    );
    expect(extractConcordIdentityFromTranscript(transcript)).toMatchObject({
      agentId: 'codex:sp-tp-density-20261212',
      source: 'transcript',
    });

    // 6. Newer leave_concord in transcript supersedes earlier start_work
    writeFileSync(
      transcript,
      readFileSync(transcript, 'utf8') +
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'McpToolCall',
              server: 'concord',
              tool: 'leave_concord',
              arguments: { agent_id: 'codex:sp-tp-density-20261212' },
            },
          },
        }) +
        '\n',
    );
    expect(extractConcordIdentityFromTranscript(transcript)).toMatchObject({
      leftConcord: true,
      source: 'transcript',
    });

    // 7. Skips failed (isError: true) tool calls in both direct payload and transcript
    expect(
      extractConcordToolIdentity(
        JSON.stringify({
          tool_name: 'mcp__concord__start_work',
          tool_input: { agent_id: 'codex:rejected-id' },
          tool_response: { isError: true, content: [{ type: 'text', text: 'already bound' }] },
        }),
      ),
    ).toEqual({});

    // 8. Scans backwards past 512 KB of noise, ignores failed MCP calls, and extracts CommandExecution CLI calls
    const bigTranscript = join(dir, 'big-rollout.jsonl');
    const padLine = `${JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(4096) } })}\n`;
    writeFileSync(
      bigTranscript,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'McpToolCall',
              server: 'concord',
              tool: 'start_work',
              arguments: { agent_id: 'codex:deep-history-id' },
              result: { content: [{ type: 'text', text: 'ok' }] },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'McpToolCall',
              server: 'concord',
              tool: 'start_work',
              arguments: { agent_id: 'codex:failed-later-call' },
              result: { isError: true, content: [{ type: 'text', text: 'rejected' }] },
            },
          },
        }),
      ].join('\n') +
        '\n' +
        padLine.repeat(180), // >740 KB after the Concord call (>512 KB single tail chunk)
    );
    expect(extractConcordIdentityFromTranscript(bigTranscript)).toMatchObject({
      agentId: 'codex:deep-history-id',
      source: 'transcript',
    });

    const cmdTranscript = join(dir, 'cmd-rollout.jsonl');
    writeFileSync(
      cmdTranscript,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'CommandExecution',
              command: ['/bin/bash', '-lc', 'concord work start --agent codex:shell-bound --json -'],
              exit_code: 0,
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'CommandExecution',
              command: ['/bin/bash', '-lc', 'concord work start --agent codex:shell-failed --json -'],
              exit_code: 1,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    expect(extractConcordIdentityFromTranscript(cmdTranscript)).toMatchObject({
      agentId: 'codex:shell-bound',
      source: 'transcript',
    });
  });

  it('auto-binds unmonitored Codex sessions and heals split-brain bindings via built CLI hook-drain', () => {
    const repo = mkdtempSync(join(tmpdir(), 'codex-splitbrain-'));
    cleanups.push(() => {
      rmSync(repo, { recursive: true, force: true });
    });
    const concordDir = join(repo, '.concord');
    mkdirSync(concordDir, { recursive: true });
    const repos = openRepositories(join(concordDir, 'concord.db'));
    repos.agents.upsert({ agentId: 'deepseek:coord', kind: 'deepseek' });
    repos.agents.upsert({ agentId: 'codex:sp-tp-density-20261212', kind: 'codex' });
    repos.agents.upsert({ agentId: 'codex:sp-return-plateau-audit-20261212', kind: 'codex' });
    repos.agentMessages.create({
      messageId: 'msg-unmonitored',
      senderAgentId: 'deepseek:coord',
      recipientAgentId: 'codex:sp-tp-density-20261212',
      taskId: null,
      replyToMessageId: null,
      content: '请核对折点稀疏率',
      expectsReply: true,
      idempotencyKey: 'k-unmonitored',
    });
    repos.agentMessages.create({
      messageId: 'msg-splitbrain',
      senderAgentId: 'deepseek:coord',
      recipientAgentId: 'codex:sp-return-plateau-audit-20261212',
      taskId: null,
      replyToMessageId: null,
      content: '请复核收益平台',
      expectsReply: true,
      idempotencyKey: 'k-splitbrain',
    });
    // Pre-bind session-split to its derived default hash to simulate split-brain!
    const derivedSplit = deriveWakeAgentId('codex', 'session-split');
    bindSessionIdentity(repos.db, repos.project, 'codex', 'session-split', derivedSplit);
    repos.db.close();

    const cli = resolve('dist/cli/index.js');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CONCORD_REPO_ROOT: repo,
      CONCORD_NO_AUTO_WATCH: '1',
      CONCORD_TELEMETRY_DISABLED: '1',
      CONCORD_NO_UPDATE_CHECK: '1',
      HOME: repo,
    };
    delete env['CONCORD_AGENT_ID'];

    // Case A: Unmonitored session calls start_work with custom agent_id -> auto-binds and drains!
    const resA = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-drain', '--provider', 'codex', '--format', 'post-tool-use'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-unmonitored',
          cwd: repo,
          tool_name: 'mcp__concord__start_work',
          tool_input: { agent_id: 'codex:sp-tp-density-20261212', title: '折点分析' },
        }),
        timeout: 15_000,
      },
    );
    expect(resA.status, resA.stderr).toBe(0);
    expect(resA.stdout).toContain('msg-unmonitored');
    expect(
      readFileSync(join(concordDir, 'wake', 'codex-session-unmonitored.opted-in'), 'utf8').trim(),
    ).toBe('codex:sp-tp-density-20261212');

    // Case B: Split-brain session bound to codex:<hash> discovers custom agent_id via Codex transcript -> rebinds & drains!
    const transcriptPath = join(repo, 'split-rollout.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'McpToolCall',
            server: 'concord',
            tool: 'start_work',
            arguments: { agent_id: 'codex:sp-return-plateau-audit-20261212' },
          },
        },
      })}\n`,
    );
    const resB = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-drain', '--provider', 'codex', '--format', 'stop'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-split',
          cwd: repo,
          transcript_path: transcriptPath,
        }),
        timeout: 15_000,
      },
    );
    expect(resB.status, resB.stderr).toBe(0);
    expect(resB.stdout).toContain('msg-splitbrain');

    // Case C: Collision guard — another session mentioning already-owned agent_id must not hijack it
    const resC = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-drain', '--provider', 'codex', '--format', 'post-tool-use'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-intruder',
          cwd: repo,
          tool_name: 'mcp__concord__update_work',
          tool_input: { agent_id: 'codex:sp-tp-density-20261212' },
        }),
        timeout: 15_000,
      },
    );
    expect(resC.status, resC.stderr).toBe(0);

    // Case C2: Subagent hook sharing parent session_id must NOT hijack parent binding
    const resSubagent = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-drain', '--provider', 'codex', '--format', 'post-tool-use'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-unmonitored',
          agent_id: 'subagent-fork-99',
          cwd: repo,
          tool_name: 'mcp__concord__start_work',
          tool_input: { agent_id: 'codex:subagent-hijack' },
        }),
        timeout: 15_000,
      },
    );
    expect(resSubagent.status, resSubagent.stderr).toBe(0);

    // Case C3: Prompt submit hinting an already-owned agent_id must NOT crash the hook
    const resCollidePrompt = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-prompt-submit', '--provider', 'codex'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-prompt-collide',
          cwd: repo,
          prompt: '加入 concord，agent_id=codex:sp-tp-density-20261212',
        }),
        timeout: 15_000,
      },
    );
    expect(resCollidePrompt.status, resCollidePrompt.stderr).toBe(0);

    const check = openRepositories(join(concordDir, 'concord.db'));
    try {
      expect(sessionIdentity(check.db, check.project, 'codex', 'session-unmonitored')).toBe(
        'codex:sp-tp-density-20261212',
      );
      expect(sessionIdentity(check.db, check.project, 'codex', 'session-split')).toBe(
        'codex:sp-return-plateau-audit-20261212',
      );
      expect(sessionIdentity(check.db, check.project, 'codex', 'session-intruder')).toBeUndefined();
    } finally {
      check.db.close();
    }

    // Case D: Explicit opt-out via "退出 concord" prevents stale transcript entries from re-creating .opted-in
    const leaveRes = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-prompt-submit', '--provider', 'codex'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-split',
          cwd: repo,
          prompt: '退出 concord',
        }),
        timeout: 15_000,
      },
    );
    expect(leaveRes.status, leaveRes.stderr).toBe(0);
    expect(() =>
      readFileSync(join(concordDir, 'wake', 'codex-session-split.opted-in'), 'utf8'),
    ).toThrow();

    const postLeaveStop = spawnSync(
      process.execPath,
      [cli, '-C', repo, 'wake', 'hook-drain', '--provider', 'codex', '--format', 'stop'],
      {
        cwd: repo,
        env,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: 'session-split',
          cwd: repo,
          transcript_path: transcriptPath,
        }),
        timeout: 15_000,
      },
    );
    expect(postLeaveStop.status, postLeaveStop.stderr).toBe(0);
    expect(() =>
      readFileSync(join(concordDir, 'wake', 'codex-session-split.opted-in'), 'utf8'),
    ).toThrow();
  });

  it('forwards --sock and env to CodexDaemonClient proxy and detects active turn on thread/resume', async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const server = createServer((socket: Socket) => {
      let buffer: Buffer = Buffer.alloc(0);
      let upgraded = false;
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!upgraded) {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const head = buffer.subarray(0, headerEnd).toString('utf8');
          const key = /sec-websocket-key:\s*(\S+)/iu.exec(head)?.[1];
          if (key === undefined) return;
          socket.write(
            [
              'HTTP/1.1 101 Switching Protocols',
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Accept: ${acceptKey(key)}`,
              '',
              '',
            ].join('\r\n'),
          );
          buffer = buffer.subarray(headerEnd + 4);
          upgraded = true;
        }
        const parsed = readTexts(buffer);
        buffer = parsed.rest;
        for (const text of parsed.texts) {
          let value: unknown;
          try {
            value = JSON.parse(text);
          } catch {
            continue;
          }
          const msg = rpcSchema.safeParse(value);
          if (!msg.success || msg.data.method === undefined) continue;
          calls.push({ method: msg.data.method, params: msg.data.params });
          if (msg.data.id === undefined) continue;
          if (msg.data.method === 'thread/resume') {
            socket.write(
              textFrame(
                JSON.stringify({
                  id: msg.data.id,
                  result: {
                    thread: {
                      id: 'thread-live-1',
                      turns: [
                        { id: 'turn-old', status: 'completed' },
                        { id: 'turn-active-77', status: 'inProgress' },
                      ],
                    },
                  },
                }),
              ),
            );
          } else {
            socket.write(
              textFrame(JSON.stringify({ id: msg.data.id, result: { turn: { id: 'turn-new' } } })),
            );
          }
        }
      });
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => {
        resolveListen();
      });
    });
    const port = z.object({ port: z.number() }).parse(server.address()).port;
    const dir = mkdtempSync(join(tmpdir(), 'codex-sock-proxy-'));
    const script = join(dir, 'proxy.mjs');
    const capturedPath = join(dir, 'captured.json');
    writeFileSync(script, FAKE_PROXY);
    cleanups.push(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = new CodexDaemonClient(
      process.execPath,
      [script, String(port), capturedPath],
      '',
      5_000,
      {
        env: { ...process.env, CODEX_HOME: '/tmp/fake-codex-personal' },
        sockPath: '/tmp/fake-codex-personal/app-server-control/app-server-control.sock',
      },
    );
    cleanups.push(() => {
      client.close();
    });

    const deliveryRes = await deliverViaCodexAppServer({
      sessionId: 'thread-live-1',
      recipientAgentId: 'codex:live-worker',
      prompt: '请立刻优先处理 P0',
      messageId: 'msg-live-steer-1',
      clientFactory: () => client,
    });
    expect(deliveryRes).toEqual({
      delivered: true,
      mode: 'steer',
      receipt: 'turn-active-77',
    });

    const captured = z
      .object({ argv: z.array(z.string()), codexHome: z.string().nullable() })
      .parse(JSON.parse(readFileSync(capturedPath, 'utf8')));
    expect(captured.argv).toEqual([
      '--sock',
      '/tmp/fake-codex-personal/app-server-control/app-server-control.sock',
    ]);
    expect(captured.codexHome).toBe('/tmp/fake-codex-personal');
    expect(calls.map((c) => c.method)).toEqual([
      'initialize',
      'initialized',
      'thread/resume',
      'turn/steer',
    ]);
    expect(calls[3]?.params).toMatchObject({
      threadId: 'thread-live-1',
      expectedTurnId: 'turn-active-77',
      clientUserMessageId: 'msg-live-steer-1',
    });
  });

  it('falls back from turn/steer to turn/start on turn-end race and discovers multi-profile control sockets', async () => {
    const requested: string[] = [];
    let closed = false;
    const raceRes = await deliverViaCodexAppServer({
      sessionId: 'thread-race-1',
      recipientAgentId: 'codex:race-worker',
      prompt: '唤醒指令',
      messageId: 'msg-race-1',
      clientFactory: () => ({
        connect: () => Promise.resolve(),
        resumeThread: () => Promise.resolve(),
        currentTurnId: () => 'turn-just-ended',
        request: (method) => {
          requested.push(method);
          if (method === 'turn/steer') {
            return Promise.reject(new Error('expectedTurnId mismatch: turn already completed'));
          }
          return Promise.resolve({ turn: { id: 'turn-started-2' } });
        },
        close: () => {
          closed = true;
        },
      }),
    });
    expect(raceRes).toEqual({
      delivered: true,
      mode: 'inject',
      receipt: 'turn-started-2',
    });
    expect(requested).toEqual(['turn/steer', 'turn/start']);
    expect(closed).toBe(true);

    // Multi-profile control socket discovery
    const fakeHome = mkdtempSync(join(tmpdir(), 'codex-sock-discover-'));
    cleanups.push(() => {
      rmSync(fakeHome, { recursive: true, force: true });
    });
    const personalHome = join(fakeHome, '.codex-personal');
    mkdirSync(join(personalHome, 'sessions', '2026', '12', '12'), { recursive: true });
    writeFileSync(
      join(personalHome, 'sessions', '2026', '12', '12', 'rollout-sid-multi-1.jsonl'),
      '{}\n',
    );
    mkdirSync(join(personalHome, 'app-server-control'), { recursive: true });
    const sockPath = codexAppServerSocketForHome(personalHome);
    writeFileSync(sockPath, '');
    const found = findCodexAppServerSocket('sid-multi-1', undefined, fakeHome);
    expect(found).toEqual({ codexHome: personalHome, sockPath });

    // O(1) active writer lock detection across multi-profile homes
    expect(hasCodexActiveWriterLock(personalHome, 'sid-locked-1')).toBe(false);
    mkdirSync(join(personalHome, 'thread-writer-locks'), { recursive: true });
    writeFileSync(join(personalHome, 'thread-writer-locks', 'sid-locked-1.lock'), '');
    expect(hasCodexActiveWriterLock(personalHome, 'sid-locked-1')).toBe(true);
    expect(findCodexAppServerSocket('sid-locked-1', undefined, fakeHome)).toEqual({
      codexHome: personalHome,
      sockPath,
    });
    expect(shouldPreferCodexAppServerWake('sid-locked-1', undefined, undefined, fakeHome)).toBe(
      true,
    );
  });

  it('refreshes active turn via thread/turns/list on turn/start race and enforces per-request timeout', async () => {
    let activeTurn: string | undefined;
    const calls: string[] = [];
    const raceSteerRes = await deliverViaCodexAppServer({
      sessionId: 'thread-turns-list-race',
      recipientAgentId: 'codex:race-worker-2',
      prompt: '并发纠偏',
      messageId: 'msg-race-2',
      clientFactory: () => ({
        connect: () => Promise.resolve(),
        resumeThread: () => Promise.resolve(),
        refreshActiveTurn: () => {
          calls.push('thread/turns/list');
          activeTurn = 'turn-discovered-late';
          return Promise.resolve(activeTurn);
        },
        currentTurnId: () => activeTurn,
        request: (method) => {
          calls.push(method);
          if (method === 'turn/start') {
            return Promise.reject(new Error('turn already in progress'));
          }
          return Promise.resolve({ turnId: 'turn-discovered-late' });
        },
        close: () => undefined,
      }),
    });
    expect(raceSteerRes).toEqual({
      delivered: true,
      mode: 'steer',
      receipt: 'turn-discovered-late',
    });
    expect(calls).toEqual(['turn/start', 'thread/turns/list', 'turn/steer']);

    // Verify real CodexDaemonClient requestTimeoutMs prevents hung turn/start from stalling forever
    const server = createServer((socket: Socket) => {
      let buffer: Buffer = Buffer.alloc(0);
      let upgraded = false;
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!upgraded) {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const head = buffer.subarray(0, headerEnd).toString('utf8');
          const key = /sec-websocket-key:\s*(\S+)/iu.exec(head)?.[1];
          if (key === undefined) return;
          socket.write(
            [
              'HTTP/1.1 101 Switching Protocols',
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Accept: ${acceptKey(key)}`,
              '',
              '',
            ].join('\r\n'),
          );
          buffer = buffer.subarray(headerEnd + 4);
          upgraded = true;
        }
        const parsed = readTexts(buffer);
        buffer = parsed.rest;
        for (const text of parsed.texts) {
          let value: unknown;
          try {
            value = JSON.parse(text);
          } catch {
            continue;
          }
          const msg = rpcSchema.safeParse(value);
          if (!msg.success || msg.data.id === undefined || msg.data.method === undefined) continue;
          if (msg.data.method === 'initialize') {
            socket.write(textFrame(JSON.stringify({ id: msg.data.id, result: {} })));
          } else if (msg.data.method === 'thread/resume') {
            // Return Codex 0.177 paginated initialTurnsPage shape (no active turn)
            socket.write(
              textFrame(
                JSON.stringify({
                  id: msg.data.id,
                  result: {
                    thread: { id: 'thread-hang-1', turns: [] },
                    initialTurnsPage: {
                      data: [{ id: 'turn-prev', status: 'completed' }],
                      nextCursor: null,
                      backwardsCursor: null,
                    },
                  },
                }),
              ),
            );
          }
          // Deliberately never respond to turn/start to trigger requestTimeoutMs!
        }
      });
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => {
        resolveListen();
      });
    });
    const port = z.object({ port: z.number() }).parse(server.address()).port;
    const dir = mkdtempSync(join(tmpdir(), 'codex-timeout-proxy-'));
    const script = join(dir, 'proxy.mjs');
    const capturedPath = join(dir, 'captured.json');
    writeFileSync(script, FAKE_PROXY);
    cleanups.push(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const timeoutClient = new CodexDaemonClient(
      process.execPath,
      [script, String(port), capturedPath],
      '',
      500,
      { requestTimeoutMs: 120 },
    );
    await expect(
      deliverViaCodexAppServer({
        sessionId: 'thread-hang-1',
        recipientAgentId: 'codex:hang-worker',
        prompt: '测试超时',
        messageId: 'msg-timeout-1',
        timeoutMs: 120,
        clientFactory: () => timeoutClient,
      }),
    ).rejects.toThrow(/turn\/start timed out after 120ms/u);
  });

  it('builds codex queue commands, parses delivery preferences, and resolves per-message modes from DB events', () => {
    expect(buildCodexQueueCommand('sid-q-1', '/repo/work', '排队消息')).toEqual({
      command: 'codex',
      args: ['queue', '--thread', 'sid-q-1', '--message', '排队消息', '--resume', '-C', '/repo/work'],
    });
    expect(buildCodexQueueCommand('sid-q-2', '/repo/work', '远程排队', { remoteUrl: 'ws://127.0.0.1:4321' })).toEqual({
      command: 'codex',
      args: ['queue', '--thread', 'sid-q-2', '--message', '远程排队', '--resume', '--remote', 'ws://127.0.0.1:4321'],
    });
    expect(resolveWakeDeliveryPreference(undefined, undefined)).toBe('auto');
    expect(resolveWakeDeliveryPreference(undefined, 'queue')).toBe('queue');
    expect(resolveWakeDeliveryPreference('steer', 'queue')).toBe('steer');
    expect(() => resolveWakeDeliveryPreference('bogus')).toThrow(/Unsupported wake delivery mode/u);

    const repo = mkdtempSync(join(tmpdir(), 'codex-delivery-mode-'));
    cleanups.push(() => { rmSync(repo, { recursive: true, force: true }); });
    mkdirSync(join(repo, '.concord'), { recursive: true });
    const repos = openRepositories(join(repo, '.concord', 'concord.db'));
    repos.events.record({ taskId: null, channelId: 'general', tool: 'cloud_steer', status: 'success', detail: JSON.stringify({ message_id: 'm-cloud-steer', mode: 'steer' }) });
    repos.events.record({ taskId: null, channelId: 'general', tool: 'dashboard_steer', status: 'success', detail: JSON.stringify({ message_id: 'm-dash-queue', mode: 'queue' }) });
    const ins = repos.db.prepare(`INSERT INTO events (project, task_id, channel_id, tool, status, detail, created_at) VALUES (?, NULL, 'general', ?, 'success', ?, ?)`);
    const now = new Date().toISOString();
    ins.run(repos.project, 'update_work', JSON.stringify({ message_id: 'm-work-queue', mode: 'queue' }), now);
    ins.run(repos.project, 'update_work', JSON.stringify({ message_id: 'm-work-steer', mode: 'steer' }), now);
    repos.db.close();

    expect(resolveWakeDeliveryMode(repo, ['m-work-queue'], 'steer')).toBe('queue');
    expect(resolveWakeDeliveryMode(repo, ['m-dash-queue'], 'steer')).toBe('queue');
    expect(resolveWakeDeliveryMode(repo, ['m-work-steer'], 'queue')).toBe('steer');
    expect(resolveWakeDeliveryMode(repo, ['m-cloud-steer'], 'queue')).toBe('steer');
    expect(resolveWakeDeliveryMode(repo, ['m-work-queue', 'm-work-steer'], 'queue')).toBe('steer');
    expect(resolveWakeDeliveryMode(repo, ['m-unlisted'], 'steer')).toBe('steer');
    expect(resolveDeepseekWakeMode(repo, ['m-work-steer'])).toBe('steer');
    expect(resolveDeepseekWakeMode(repo, ['m-work-queue'])).toBe('queue');
    expect(resolveDeepseekWakeMode(repo, ['m-unlisted'])).toBe('steer');
  });

  it('selects codex queue vs steer delivery paths, retries CODEX_HOME on sessionNotFound, and falls back cleanly', async () => {
    const okRes = { status: 0, signal: null, stdout: '', stderr: '' };
    const envBuilder = (home: string | undefined) => ({ ...(home ? { CODEX_HOME: home } : {}) });
    const logs: string[] = [];

    // 1. queue mode: codex queue first -> sessionNotFound retries discovered CODEX_HOME -> shouldMarkRead=false
    const qCalls: { args: readonly string[]; home: string | undefined }[] = [];
    const qRes = await deliverCodexWake({
      sessionId: 'sid-q', sessionCwd: '/repo', recipientAgentId: 'codex:w1', prompt: '请排队执行',
      messageId: 'm1', effectiveMode: 'queue', activeCodexHome: '/home/a/.codex', wakeTimeoutMs: 60_000,
      log: (l) => { logs.push(l); }, buildEnv: envBuilder,
      detectLiveState: () => ({ hasActiveLock: true, hasControlSocket: true }),
      discoverCodexHome: () => '/home/a/.codex-personal',
      runCommand: (spec, home) => {
        qCalls.push({ args: spec.args, home });
        return Promise.resolve(qCalls.length === 1 ? { status: 1, signal: null, stdout: '', stderr: 'Error: session sid-q not found' } : okRes);
      },
    });
    expect(qRes).toMatchObject({ delivered: true, transport: 'codex_queue', mode: 'queue', shouldMarkRead: false, activeCodexHome: '/home/a/.codex-personal' });
    expect(qCalls.map((c) => [c.args[0], c.home])).toEqual([['queue', '/home/a/.codex'], ['queue', '/home/a/.codex-personal']]);
    expect(logs.join('')).toContain('mode=queue');

    // 2. queue mode oversized prompt fallback -> live app-server
    const bigRes = await deliverCodexWake({
      sessionId: 'sid-big', sessionCwd: '/repo', recipientAgentId: 'codex:w2', prompt: 'x'.repeat(200),
      messageId: 'm2', effectiveMode: 'queue', wakeTimeoutMs: 60_000, maxQueueMessageBytes: 64,
      log: () => undefined, buildEnv: envBuilder,
      detectLiveState: () => ({ hasActiveLock: true, hasControlSocket: true }),
      runCommand: () => Promise.reject(new Error('should not spawn codex queue for oversized prompt')),
      attemptAppServer: () => Promise.resolve({ delivered: true, mode: 'steer', receipt: 'turn-9' }),
    });
    expect(bigRes).toMatchObject({ delivered: true, transport: 'app_server', mode: 'steer', shouldMarkRead: false });

    // 3. steer mode prefers app-server, then falls back to codex queue when locked
    const steerLogs: string[] = [];
    const steerOk = await deliverCodexWake({
      sessionId: 'sid-s0', sessionCwd: '/repo', recipientAgentId: 'codex:w3', prompt: '立即插话',
      messageId: 'm3a', effectiveMode: 'steer', wakeTimeoutMs: 60_000,
      log: (l) => { steerLogs.push(l); }, buildEnv: envBuilder,
      detectLiveState: () => ({ hasActiveLock: true, hasControlSocket: true }),
      attemptAppServer: () => Promise.resolve({ delivered: true, mode: 'steer', receipt: 'turn-1' }),
      runCommand: () => Promise.reject(new Error('should not invoke CLI when app-server succeeds')),
    });
    expect(steerOk).toMatchObject({ delivered: true, transport: 'app_server', mode: 'steer', shouldMarkRead: false });
    expect(steerLogs.join('')).toContain('mode=steer');

    const steerFallbackCmds: string[] = [];
    const steerRes = await deliverCodexWake({
      sessionId: 'sid-s', sessionCwd: '/repo', recipientAgentId: 'codex:w3', prompt: '立即插话',
      messageId: 'm3', effectiveMode: 'steer', wakeTimeoutMs: 60_000,
      log: () => undefined, buildEnv: envBuilder,
      detectLiveState: () => ({ hasActiveLock: true, hasControlSocket: true }),
      attemptAppServer: () => Promise.resolve({ delivered: false, reason: 'socket timeout' }),
      runCommand: (spec) => { steerFallbackCmds.push(spec.args[0] ?? ''); return Promise.resolve(okRes); },
    });
    expect(steerRes).toMatchObject({ delivered: true, transport: 'codex_queue', mode: 'queue', shouldMarkRead: false });
    expect(steerFallbackCmds).toEqual(['queue']);

    // 4. queue failure with no live channel falls back cleanly to codex exec resume (shouldMarkRead=true)
    const execFallbackCmds: string[] = [];
    const execRes = await deliverCodexWake({
      sessionId: 'sid-e', sessionCwd: '/repo', recipientAgentId: 'codex:w4', prompt: '降级恢复',
      messageId: 'm4', effectiveMode: 'queue', wakeTimeoutMs: 60_000,
      log: () => undefined, buildEnv: envBuilder,
      detectLiveState: () => ({ hasActiveLock: false, hasControlSocket: false }),
      runCommand: (spec) => {
        execFallbackCmds.push(spec.args[0] ?? '');
        return Promise.resolve(spec.args[0] === 'queue' ? { status: 2, signal: null, stdout: '', stderr: "unrecognized subcommand 'queue'" } : okRes);
      },
    });
    expect(execRes).toMatchObject({ delivered: true, transport: 'exec_resume', shouldMarkRead: true });
    expect(execFallbackCmds).toEqual(['queue', 'exec']);
  });
});
