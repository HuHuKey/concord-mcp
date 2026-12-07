import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { Command } from '@commander-js/extra-typings';

import { findRepoRoot } from '../../config/paths.js';
import { openRepositories } from '../../db/index.js';

export const WAKE_PROVIDERS = ['codex', 'codebuddy', 'qoder', 'deepseek'] as const;
export type WakeProvider = (typeof WAKE_PROVIDERS)[number];

/** Default per-turn wake execution timeout: 60 minutes (0 disables timeout). */
export const DEFAULT_WAKE_TIMEOUT_MS = 3_600_000;
/** Generous stdout/stderr buffer so long coding/test runs don't fail with ENOBUFS. */
const WAKE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const WAKE_FAILURE_NOTICE_PREFIX = '【系统通知：后台执行';

export function resolveWakeTimeoutMs(
  cliOption?: string | undefined,
  envValue: string | undefined = process.env['CONCORD_WAKE_TIMEOUT_MS'],
): number {
  const raw = cliOption !== undefined && cliOption.trim() !== '' ? cliOption : envValue;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WAKE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_WAKE_TIMEOUT_MS;
  return parsed;
}

export function extractMonitorMessageIds(monitorOutput: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of monitorOutput.split(/\r?\n/u)) {
    const match = line.match(/^\[concord from [^\]]+\sid=([^\s\]]+)(\sno-reply-needed)?\]/u);
    if (match === null) continue;
    if (match[2] !== undefined) continue;
    const id = match[1];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export interface WakeFailureInfo {
  kind: 'timeout' | 'signal' | 'error' | 'exit';
  summary: string;
}

export function classifyWakeFailure(
  res: {
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: Error | undefined;
    stderr?: string | null | undefined;
  },
  timeoutMs: number,
): WakeFailureInfo | undefined {
  const err = res.error as (NodeJS.ErrnoException & Error) | undefined;
  if (err !== undefined) {
    if (err.code === 'ETIMEDOUT') {
      const minutes = Math.round(timeoutMs / 60_000);
      return {
        kind: 'timeout',
        summary: `ETIMEDOUT（超过 ${String(minutes)} 分钟 / ${String(timeoutMs)}ms 上限）`,
      };
    }
    return {
      kind: 'error',
      summary: `${err.code ?? err.name}: ${err.message}`,
    };
  }
  if (res.signal !== null) {
    return {
      kind: 'signal',
      summary: `被信号 ${res.signal} 终止`,
    };
  }
  if (res.status !== 0) {
    const snippet = (res.stderr ?? '').trim().slice(0, 300);
    return {
      kind: 'exit',
      summary: `非零退出（code=${String(res.status)}）${snippet ? `: ${snippet}` : ''}`,
    };
  }
  return undefined;
}

function resumeHintFor(provider: WakeProvider, session: string): string {
  switch (provider) {
    case 'codebuddy':
      return `codebuddy -r ${session}`;
    case 'codex':
      return `codex exec resume ${session}`;
    case 'qoder':
      return `qodercli --resume ${session}`;
    case 'deepseek':
      return `dsh-assign -s ${session}`;
  }
}

function notifyWakeFailure(options: {
  repoRoot: string;
  agentId: string;
  provider: WakeProvider;
  session: string;
  monitorOutput: string;
  failure: WakeFailureInfo;
  elapsedMs: number;
}): void {
  const { repoRoot, agentId, provider, session, monitorOutput, failure, elapsedMs } = options;
  const dbPath = join(repoRoot, '.concord', 'concord.db');
  if (!existsSync(dbPath)) return;

  const messageIds = extractMonitorMessageIds(monitorOutput);
  if (messageIds.length === 0) return;

  const repos = openRepositories(dbPath);
  try {
    const targets = new Map<
      string,
      { messageId: string; taskId: string | null; project: string }
    >();
    for (const id of messageIds) {
      const msg = repos.agentMessages.get(id);
      if (msg === undefined) continue;
      if (!msg.expectsReply) continue;
      if (msg.senderAgentId === agentId) continue;
      if (msg.content.startsWith(WAKE_FAILURE_NOTICE_PREFIX)) continue;
      targets.set(msg.senderAgentId, {
        messageId: msg.messageId,
        taskId: msg.taskId,
        project: msg.project,
      });
    }

    const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
    const title =
      failure.kind === 'timeout'
        ? `${WAKE_FAILURE_NOTICE_PREFIX}超时中断】`
        : `${WAKE_FAILURE_NOTICE_PREFIX}异常中断】`;

    for (const [recipientAgentId, meta] of targets) {
      const content = [
        title,
        `智能体 ${agentId} 本轮后台唤醒执行中断（已运行 ${String(elapsedSec)}s，原因：${failure.summary}）。`,
        `触发消息：${meta.messageId} | 会话：${session}`,
        `建议：请先检查工作区/分支进度，再决定是否拆分步骤重发任务，或人工在终端执行 \`${resumeHintFor(provider, session)}\` 接管继续。`,
      ].join('\n');

      repos.agentMessages.create({
        messageId: randomUUID(),
        project: meta.project,
        taskId: meta.taskId,
        senderAgentId: agentId,
        recipientAgentId,
        replyToMessageId: meta.messageId,
        content,
        expectsReply: false,
        idempotencyKey: `wake-failure:${agentId}:${meta.messageId}:${String(Date.now())}`,
      });
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[concord-wake] Failed to send failure notice: ${detail}\n`);
  } finally {
    repos.db.close();
  }
}

const JOIN_PATTERN =
  /(?:^|\s)\/concord\b|(?:加入|接入|连接|启动|开启|注册|打开|启用)\s*concord|concord\s*(?:协作|协同|加入|接入|上线|监听|唤醒|注册)|\b(?:join|connect|enable|start)\s+concord\b|\bconcord\s+(?:join|connect|enable|start|watch|wake)\b/iu;
const DELEGATED_TASK_PATTERN = /\bCONCORD_AGENT_ID\s*=|^\s*【[^】]*\([a-z0-9_-]+:[a-f0-9]{6,}\)/u;
const LEAVE_PATTERN =
  /(?:退出|离开|断开|关闭)\s*concord|\b(?:leave|exit|quit|disconnect|stop)\s+concord\b/iu;

export function shouldAutoJoinConcord(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  if (DELEGATED_TASK_PATTERN.test(trimmed)) return false;
  if (/(?:不要|别|勿|无需|不用)\s*(?:加入|接入|新建|开启|启动)\s*concord/iu.test(trimmed)) {
    return false;
  }
  return JOIN_PATTERN.test(trimmed);
}

function isWakeProvider(value: string): value is WakeProvider {
  return (WAKE_PROVIDERS as readonly string[]).includes(value);
}

function parseProvider(value: string): WakeProvider {
  if (!isWakeProvider(value)) {
    throw new Error(`Unsupported wake provider "${value}". Use one of: ${WAKE_PROVIDERS.join(', ')}`);
  }
  return value;
}

/** Avoid treating ~/.dsh/profiles/* as a real project workspace. */
function isProfileDir(dir: string): boolean {
  const normalized = resolve(dir);
  const profilesPrefix = resolve(join(homedir(), '.dsh', 'profiles'));
  return normalized === profilesPrefix || normalized.startsWith(`${profilesPrefix}/`);
}

/** Find the enclosing Concord repository root (must already contain `.concord/`). */
export function findConcordRepo(startDir: string): string | undefined {
  if (isProfileDir(startDir)) return undefined;
  let current = resolve(startDir);
  while (true) {
    if (isProfileDir(current)) return undefined;
    if (existsSync(join(current, '.concord'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const gitRoot = findRepoRoot(startDir);
  if (gitRoot !== undefined && !isProfileDir(gitRoot) && existsSync(join(gitRoot, '.concord'))) {
    return gitRoot;
  }
  return undefined;
}

function safeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 80);
}

/** Deterministic Concord agent_id derived from provider + session_id (matches Concord's hash). */
export function deriveWakeAgentId(provider: WakeProvider, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
  return `${provider}:${digest}`;
}

function wakeDir(repoRoot: string): string {
  const dir = join(repoRoot, '.concord', 'wake');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function pidFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.pid`);
}

function markerFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.opted-in`);
}

function logFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.log`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLivePid(pidPath: string): number | undefined {
  if (!existsSync(pidPath)) return undefined;
  try {
    const raw = readFileSync(pidPath, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (isPidAlive(pid)) return pid;
  } catch {
    // ignore stale/unreadable pid file
  }
  rmSync(pidPath, { force: true });
  return undefined;
}

export function buildWakePrompt(inboxOutput: string): string {
  return (
    '你收到来自同一工作区其他智能体的 Concord 实时消息。\n' +
    '请仔细阅读，仅在你被委派的职责范围内处理，并统一使用中文通过 Concord `update_work` 回复' +
    '（若职责明确且尚未设置别名，请先调用 `set_alias` 按委派职责设置简短中文别名）：\n\n' +
    inboxOutput.trim()
  );
}

export interface ResumeCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
}

/** Build the provider-specific resume/dispatch command for waking an idle session. */
export function buildResumeCommand(
  provider: WakeProvider,
  sessionId: string,
  repoRoot: string,
  prompt: string,
): ResumeCommandSpec {
  switch (provider) {
    case 'codex':
      return {
        command: 'codex',
        args: ['exec', 'resume', sessionId, prompt],
      };
    case 'codebuddy':
      return {
        command: 'codebuddy',
        args: ['-r', sessionId, '-p', prompt, '--port', '0', '--output-format', 'text'],
      };
    case 'qoder':
      return {
        command: 'qodercli',
        args: ['--resume', sessionId, '-p', prompt, '--output-format', 'text'],
      };
    case 'deepseek':
      return {
        command: 'dsh-assign',
        args: ['-s', sessionId, '-C', repoRoot, '--mode', 'queue', '--no-wait'],
        stdin: prompt,
      };
  }
}

function concordBinArgs(): { command: string; prefix: string[] } {
  const entry = process.argv[1];
  if (entry !== undefined && existsSync(entry)) {
    return { command: process.execPath, prefix: [entry] };
  }
  return { command: 'concord', prefix: [] };
}

function registerSessionWithConcord(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
  agentId: string,
): string {
  const { command, prefix } = concordBinArgs();
  const payload = JSON.stringify({ session_id: sessionId, cwd: repoRoot });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONCORD_AGENT_ID: agentId,
    CONCORD_AGENT_KIND: provider,
    CONCORD_REPO_ROOT: repoRoot,
  };
  const result = spawnSync(
    command,
    [...prefix, '-C', repoRoot, 'inbox', 'register', '--from-hook', '--provider', provider],
    {
      cwd: repoRoot,
      env,
      input: payload,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const match = combined.match(new RegExp(`${provider}:[a-zA-Z0-9_-]+`, 'u'));
  return match?.[0] ?? agentId;
}

function spawnDetachedWatcher(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
  agentId: string,
): number | undefined {
  const pidPath = pidFileFor(repoRoot, provider, sessionId);
  const existingPid = readLivePid(pidPath);
  if (existingPid !== undefined) {
    return existingPid;
  }
  const logPath = logFileFor(repoRoot, provider, sessionId);
  const logFd = openSync(logPath, 'a');
  const { command, prefix } = concordBinArgs();
  const child = spawn(
    command,
    [
      ...prefix,
      '-C',
      repoRoot,
      'wake',
      'watch',
      '--provider',
      provider,
      '--session',
      sessionId,
      '--agent-id',
      agentId,
    ],
    {
      cwd: repoRoot,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        CONCORD_AGENT_ID: agentId,
        CONCORD_AGENT_KIND: provider,
        CONCORD_REPO_ROOT: repoRoot,
      },
    },
  );
  child.unref();
  return child.pid;
}

function disconnectAgentInDb(repoRoot: string, agentId: string): void {
  const dbPath = join(repoRoot, '.concord', 'concord.db');
  if (!existsSync(dbPath)) return;
  const repos = openRepositories(dbPath);
  try {
    const ep = repos.agentEndpoints.getByAgent(agentId);
    if (ep !== undefined) {
      repos.agentEndpoints.clearReceiver(ep.endpointId);
      repos.agentEndpoints.disconnect(ep.endpointId);
    }
    const existing = repos.agents.get(agentId);
    if (existing !== undefined) {
      repos.agents.upsert({
        agentId: existing.agentId,
        kind: existing.kind,
        status: 'done',
      });
    }
  } catch {
    // Never fail watcher teardown if DB is locked or unavailable
  } finally {
    repos.db.close();
  }
}

export function stopWatcher(repoRoot: string, provider: WakeProvider, sessionId: string): boolean {
  const pidPath = pidFileFor(repoRoot, provider, sessionId);
  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const agentId = existsSync(markerPath)
    ? readFileSync(markerPath, 'utf8').trim() || deriveWakeAgentId(provider, sessionId)
    : deriveWakeAgentId(provider, sessionId);
  rmSync(markerPath, { force: true });
  disconnectAgentInDb(repoRoot, agentId);
  const pid = readLivePid(pidPath);
  if (pid === undefined) {
    rmSync(pidPath, { force: true });
    return false;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already exited
  }
  rmSync(pidPath, { force: true });
  return true;
}

/** Stop any local wake watcher(s) belonging to `agentId` under `<repoRoot>/.concord/wake/`. */
export function stopWatchersForAgent(repoRoot: string, agentId: string): number {
  const dir = join(repoRoot, '.concord', 'wake');
  if (!existsSync(dir)) return 0;
  let stopped = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.opted-in')) continue;
    const markerPath = join(dir, name);
    try {
      const storedId = readFileSync(markerPath, 'utf8').trim();
      if (storedId !== agentId) continue;
      rmSync(markerPath, { force: true });
      const pidPath = join(dir, `${name.slice(0, -'.opted-in'.length)}.pid`);
      const pid = readLivePid(pidPath);
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
        rmSync(pidPath, { force: true });
        stopped += 1;
      }
    } catch {
      // ignore unreadable marker
    }
  }
  return stopped;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

async function runWakeWatch(options: {
  provider: WakeProvider;
  session: string;
  repoRoot: string;
  agentId?: string | undefined;
  intervalMs: number;
  maxIdleSeconds: number;
  wakeTimeoutMs: number;
}): Promise<void> {
  const { provider, session, repoRoot, intervalMs, maxIdleSeconds, wakeTimeoutMs } = options;
  const pidPath = pidFileFor(repoRoot, provider, session);
  const existingPid = readLivePid(pidPath);
  if (existingPid !== undefined && existingPid !== process.pid) {
    process.stderr.write(
      `[concord-wake] Watcher already running for ${provider}:${session} (pid=${String(existingPid)})\n`,
    );
    return;
  }

  writeFileSync(pidPath, `${String(process.pid)}\n`, 'utf8');
  let stopping = false;
  const cleanup = () => {
    stopping = true;
    try {
      if (existsSync(pidPath) && readFileSync(pidPath, 'utf8').trim() === String(process.pid)) {
        rmSync(pidPath, { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  };
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });

  const resolvedAgentId =
    options.agentId ??
    registerSessionWithConcord(repoRoot, provider, session, deriveWakeAgentId(provider, session));

  process.stderr.write(
    `[concord-wake] Watching ${resolvedAgentId} (session=${session}, repo=${repoRoot}, pid=${String(process.pid)}, wakeTimeoutMs=${String(wakeTimeoutMs)})\n`,
  );

  const { command, prefix } = concordBinArgs();
  let lastActivityAt = Date.now();

  try {
    while (!stopping) {
      if (maxIdleSeconds > 0 && Date.now() - lastActivityAt > maxIdleSeconds * 1000) {
        process.stderr.write(
          `[concord-wake] Idle timeout (${String(maxIdleSeconds)}s) reached for ${resolvedAgentId}; exiting.\n`,
        );
        break;
      }

      const watchResult = spawnSync(
        command,
        [
          ...prefix,
          '-C',
          repoRoot,
          'inbox',
          'watch',
          '--agent',
          resolvedAgentId,
          '--provider',
          provider,
          '--once',
          '--interval',
          String(intervalMs),
        ],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            CONCORD_AGENT_ID: resolvedAgentId,
            CONCORD_AGENT_KIND: provider,
            CONCORD_REPO_ROOT: repoRoot,
          },
        },
      );

      if (stopping) break;

      const output = (watchResult.stdout ?? '').trim();
      if (watchResult.status === 0 && output.length > 0) {
        lastActivityAt = Date.now();
        const prompt = buildWakePrompt(output);
        const spec = buildResumeCommand(provider, session, repoRoot, prompt);
        process.stderr.write(
          `[concord-wake] Waking ${resolvedAgentId} via ${spec.command} (${output.length} chars)\n`,
        );
        const wakeStartedAt = Date.now();
        const wakeRes = spawnSync(spec.command, [...spec.args], {
          cwd: repoRoot,
          encoding: 'utf8',
          maxBuffer: WAKE_MAX_BUFFER_BYTES,
          ...(spec.stdin === undefined ? {} : { input: spec.stdin }),
          ...(wakeTimeoutMs > 0 ? { timeout: wakeTimeoutMs } : {}),
          env: {
            ...process.env,
            CONCORD_AGENT_ID: resolvedAgentId,
            CONCORD_AGENT_KIND: provider,
            CONCORD_REPO_ROOT: repoRoot,
            CONCORD_WAKE_TURN: '1',
          },
        });
        const elapsedMs = Date.now() - wakeStartedAt;
        const failure = classifyWakeFailure(wakeRes, wakeTimeoutMs);
        if (failure !== undefined) {
          process.stderr.write(
            `[concord-wake] Wake command failed (${failure.kind}, elapsed=${String(elapsedMs)}ms): ${failure.summary}\n`,
          );
          notifyWakeFailure({
            repoRoot,
            agentId: resolvedAgentId,
            provider,
            session,
            monitorOutput: output,
            failure,
            elapsedMs,
          });
        }
      } else {
        await sleep(Math.max(1000, intervalMs));
      }
    }
  } finally {
    cleanup();
  }
}

interface HookPayload {
  session_id?: string;
  sessionId?: string;
  cwd?: string;
  prompt?: string;
  user_prompt?: string;
  message?: string;
}

function readHookStdin(): { raw: string; parsed: HookPayload } {
  const raw = readFileSync(0, 'utf8');
  if (raw.trim() === '') return { raw, parsed: {} };
  try {
    const parsed = JSON.parse(raw) as HookPayload;
    return { raw, parsed };
  } catch {
    return { raw, parsed: {} };
  }
}

function runHookPromptSubmit(provider: WakeProvider): void {
  if (process.env['CONCORD_WAKE_TURN'] === '1') return;
  if ((process.env['CONCORD_AGENT_ID'] ?? '').trim() !== '') return;
  const { parsed } = readHookStdin();
  const sessionId = (parsed.session_id ?? parsed.sessionId ?? '').trim();
  const cwd = (parsed.cwd ?? process.cwd()).trim() || process.cwd();
  const prompt = (parsed.prompt ?? parsed.user_prompt ?? parsed.message ?? '').trim();
  if (!sessionId) return;

  const repoRoot = findConcordRepo(cwd);
  if (repoRoot === undefined) return;

  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const optedIn = existsSync(markerPath);

  if (LEAVE_PATTERN.test(prompt)) {
    stopWatcher(repoRoot, provider, sessionId);
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            '当前会话已退出 Concord 后台监听（不会再被其他智能体唤醒）。如需重新加入，后续提示词中再次提及 concord 即可。',
        },
      }),
    );
    return;
  }

  const wantsJoin = shouldAutoJoinConcord(prompt);
  if (!wantsJoin && !optedIn) {
    return;
  }

  const defaultId = deriveWakeAgentId(provider, sessionId);
  const agentId = registerSessionWithConcord(repoRoot, provider, sessionId, defaultId);
  writeFileSync(markerPath, `${agentId}\n`, 'utf8');
  spawnDetachedWatcher(repoRoot, provider, sessionId, agentId);

  if (wantsJoin) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            `当前会话已加入 Concord（agent_id=${agentId}，已开启空闲自动唤醒）。` +
            '请统一使用中文进行任务设定、进度汇报与会话交接；明确委派职责后请立即调用 set_alias 设置简短中文职责别名（调度 agent_id 保持不变）。' +
            '若需停止监听，用户发送“退出 concord”即可。',
        },
      }),
    );
  }
}

function runHookDrain(provider: WakeProvider, format: 'post-tool-use' | 'stop'): void {
  const { raw, parsed } = readHookStdin();
  const sessionId = (parsed.session_id ?? parsed.sessionId ?? '').trim();
  const cwd = (parsed.cwd ?? process.cwd()).trim() || process.cwd();
  if (!sessionId) return;

  const repoRoot = findConcordRepo(cwd);
  if (repoRoot === undefined) return;

  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  if (!existsSync(markerPath)) return;

  const agentId = readFileSync(markerPath, 'utf8').trim() || deriveWakeAgentId(provider, sessionId);
  const { command, prefix } = concordBinArgs();
  const res = spawnSync(
    command,
    [
      ...prefix,
      '-C',
      repoRoot,
      'inbox',
      'drain',
      '--from-hook',
      '--provider',
      provider,
      '--format',
      format,
    ],
    {
      cwd: repoRoot,
      input: raw,
      encoding: 'utf8',
      env: {
        ...process.env,
        CONCORD_AGENT_ID: agentId,
        CONCORD_AGENT_KIND: provider,
        CONCORD_REPO_ROOT: repoRoot,
      },
      timeout: 15_000,
    },
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
}

export function registerWakeCommand(program: Command): void {
  const wake = program
    .command('wake')
    .description('背景空闲唤醒与主动加入钩子（支持 codex / codebuddy / qoder / deepseek）');

  wake
    .command('watch')
    .description('监听 Concord 收件箱并在空闲时自动恢复/唤醒对应 CLI 会话')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek）')
    .requiredOption('--session <id>', '目标会话 id')
    .option('--agent-id <id>', '显式指定 Concord agent_id（默认按 session 推导）')
    .option('--interval <ms>', '轮询间隔毫秒数', '2000')
    .option('--max-idle <seconds>', '最大空闲自动退出秒数（0 表示不超时）', '28800')
    .option(
      '--wake-timeout <ms>',
      `单轮唤醒执行超时毫秒数（0 表示不限制，默认 ${String(DEFAULT_WAKE_TIMEOUT_MS)}，亦可用 CONCORD_WAKE_TIMEOUT_MS）`,
    )
    .action(async (options) => {
      const provider = parseProvider(options.provider);
      const repoRoot = findConcordRepo(process.cwd()) ?? resolve(process.cwd());
      const intervalMs = Math.max(500, Number.parseInt(options.interval, 10) || 2000);
      const maxIdleSeconds = Math.max(0, Number.parseInt(options.maxIdle, 10) || 0);
      const wakeTimeoutMs = resolveWakeTimeoutMs(options.wakeTimeout);
      await runWakeWatch({
        provider,
        session: options.session,
        repoRoot,
        agentId: options.agentId,
        intervalMs,
        maxIdleSeconds,
        wakeTimeoutMs,
      });
    });

  wake
    .command('stop')
    .description('停止指定会话的后台唤醒监听并清除加入标记')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek）')
    .requiredOption('--session <id>', '目标会话 id')
    .action((options) => {
      const provider = parseProvider(options.provider);
      const repoRoot = findConcordRepo(process.cwd()) ?? resolve(process.cwd());
      const stopped = stopWatcher(repoRoot, provider, options.session);
      process.stdout.write(
        `${JSON.stringify({ stopped, provider, session: options.session, repo: repoRoot })}\n`,
      );
    });

  wake
    .command('hook-prompt-submit')
    .description('UserPromptSubmit 钩子：提及 concord 时主动加入并启动唤醒监听，说“退出 concord”时停止')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder）')
    .action((options) => {
      runHookPromptSubmit(parseProvider(options.provider));
    });

  wake
    .command('hook-drain')
    .description('PostToolUse/Stop 钩子：仅对已主动加入 Concord 的会话拉取消息')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder）')
    .requiredOption('--format <format>', '输出格式（post-tool-use | stop）')
    .action((options) => {
      const fmt = options.format === 'stop' ? 'stop' : 'post-tool-use';
      runHookDrain(parseProvider(options.provider), fmt);
    });
}
