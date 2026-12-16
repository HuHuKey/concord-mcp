import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { linkedMachine } from '../../cloud/target.js';
import { databasePath, findRepoRoot } from '../../config/paths.js';
import { openRepositories } from '../../db/index.js';
import {
  bindSessionIdentity,
  rebindSessionIdentity,
  sessionIdentity,
} from '../../db/session-identity.js';
import { resolveStore } from '../../workspaces/store.js';

export const WAKE_PROVIDERS = ['codex', 'codebuddy', 'qoder', 'deepseek', 'zcode'] as const;
export type WakeProvider = (typeof WAKE_PROVIDERS)[number];

export const WAKE_DELIVERY_MODES = ['steer', 'queue'] as const;
export type WakeDeliveryMode = (typeof WAKE_DELIVERY_MODES)[number];

export const WAKE_DELIVERY_PREFERENCES = ['auto', 'steer', 'queue'] as const;
export type WakeDeliveryPreference = (typeof WAKE_DELIVERY_PREFERENCES)[number];

export function isWakeProvider(value: string): value is WakeProvider {
  return z.enum(WAKE_PROVIDERS).safeParse(value).success;
}

export function resolveWakeDeliveryPreference(
  cliOption?: string,
  envValue?: string,
): WakeDeliveryPreference {
  const raw = cliOption !== undefined && cliOption.trim() !== '' ? cliOption : envValue;
  if (raw === undefined || raw.trim() === '') return 'auto';
  const parsed = z.enum(WAKE_DELIVERY_PREFERENCES).safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(
      `Unsupported wake delivery mode "${raw}". Use one of: ${WAKE_DELIVERY_PREFERENCES.join(', ')}`,
    );
  }
  return parsed.data;
}

/** Default per-turn wake execution timeout: 60 minutes (0 disables timeout). */
export const DEFAULT_WAKE_TIMEOUT_MS = 3_600_000;

const ACTIVE_WRITER_CONFLICT_RE = /thread-store conflict|already has an active writer/iu;
const CODEX_SESSION_NOT_FOUND_RE =
  /no (?:recorded )?session|session [^\n]*not found|thread [^\n]*not found|could not find (?:session|thread)|no rollout found/iu;
const TRANSIENT_WAKE_ERROR_RE =
  /ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Connection refused|Connection reset|RemoteDisconnected|timed out|failed to refresh available models|session\/agent-busy|HTTP 50[234]/iu;

const JOIN_PATTERN =
  /(?:^|\s)\/concord\b|(?:加入|接入|连接|启动|开启|注册|打开|启用|使用|借助|调用|发到|发给|同步到|同步给|汇报到|汇报给|去|进)\s*concord|(?:用|通过|在)\s*concord(?:\s|$|[，。！？,.!?:：；;、]|查|看|联系|告诉|问|汇报|回复|领|认领|沟通|通知|同步|发|派|接|协同|协作|工作|任务|消息|收件箱|状态|更新|交接|注册|报到|签收|上线|留言|里|上|中|向|给)|(?:查|看|联系|汇报|回复|领|认领|同步|发|派|接|更新)\s*(?:一下|下)?\s*concord\s*(?:任务|进度|状态|消息|收件箱|协作|协同|成员|频道|协调|交接)|concord\s*(?:协作|协同|加入|接入|上线|监听|唤醒|注册|报到|签收|任务|收件箱|消息|协调|联系|汇报|回复|交接|状态|进度)|\b(?:join|connect|enable|start|use|check)\s+concord\b|\bvia\s+concord\b|\bconcord\s+(?:join|connect|enable|start|watch|wake|inbox|tasks?|status|progress|steer)\b/iu;
const DELEGATED_TASK_PATTERN = /\bCONCORD_AGENT_ID\s*=|^\s*【[^】]*\([a-z0-9_-]+:[a-f0-9]{6,}\)/u;
export const LEAVE_PATTERN =
  /(?:退出|离开|断开|关闭)\s*concord|\b(?:leave|exit|quit|disconnect|stop)\s+concord\b/iu;

const errnoCodeSchema = z.object({ code: z.string().optional() });
const wakeMetaSchema = z.object({
  agentId: z.string().optional(),
  cwd: z.string().optional(),
  codexHome: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type WakeSessionMeta = z.infer<typeof wakeMetaSchema>;

export interface WakeFailureInfo {
  kind: 'timeout' | 'signal' | 'error' | 'exit';
  summary: string;
  recoverable: boolean;
  conflict?: boolean;
  sessionNotFound?: boolean;
}

export interface ResumeCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
}

export interface ResumeCommandOptions {
  /** Pass `--all` to `codex exec resume` so sessions started in worktrees/subdirs can be resumed. */
  allSessions?: boolean;
  /** Feed prompt over stdin (`-`) for `codex exec resume` to avoid argv limits / flag collisions. */
  useStdin?: boolean;
  /** Optional `codex app-server` remote address (`--remote`). */
  remoteUrl?: string;
  /** Prompt submission mode for `dsh-assign` (`queue` | `steer`). */
  mode?: WakeDeliveryMode;
}

/** Services often omit user-installed CLI binaries (and node's bin dir) from PATH. */
export function wakeExecutablePath(path = process.env['PATH'] ?? '', home = homedir()): string {
  const parts = [
    ...path.split(delimiter).filter(Boolean),
    join(home, '.local', 'bin'),
    dirname(process.execPath),
  ];
  return [...new Set(parts)].join(delimiter);
}

export function resolveWakeTimeoutMs(
  cliOption?: string,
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
  const pattern = /^\[concord from [^\]]+\sid=([^\s\]]+)(\sno-reply-needed)?\]/u;
  for (const line of monitorOutput.split(/\r?\n/u)) {
    const match = pattern.exec(line);
    if (match === null || match[2] !== undefined) continue;
    const id = match[1];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** Extract every message id present in monitor output, including no-reply-needed lines. */
export function extractAllMonitorMessageIds(monitorOutput: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const pattern = /^\[concord from [^\]]+\sid=([^\s\]]+)(?:\sno-reply-needed)?\]/u;
  for (const line of monitorOutput.split(/\r?\n/u)) {
    const match = pattern.exec(line);
    if (match === null) continue;
    const id = match[1];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

const DIAGNOSTIC_LINE_RE =
  /\b(?:ERROR|Error|FATAL|Exception)\b|failed|conflict|not found|denied|timed out|refused|ENOENT/iu;
const steerEventDetailSchema = z.object({
  message_id: z.string().optional(),
  mode: z.string().optional(),
});
const eventDetailRowSchema = z.object({ detail: z.string().nullable() });

/**
 * Extract the most diagnostic part of CLI stderr so startup banners (such as
 * Codex's header) never hide the actual error message at the tail.
 */
export function extractErrorSnippet(rawStderr: string, maxLen = 400): string {
  const trimmed = rawStderr.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const diagnosticLines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '' && DIAGNOSTIC_LINE_RE.test(line));
  if (diagnosticLines.length > 0) {
    const joined = diagnosticLines.slice(-4).join('\n');
    if (joined.length <= maxLen) return joined;
    return joined.slice(-maxLen);
  }
  return trimmed.slice(-maxLen);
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
  if (res.error !== undefined) {
    const parsedErr = errnoCodeSchema.safeParse(res.error);
    const errCode = parsedErr.success ? parsedErr.data.code : undefined;
    if (errCode === 'ETIMEDOUT') {
      const minutes = Math.round(timeoutMs / 60_000);
      return {
        kind: 'timeout',
        summary: `ETIMEDOUT（超过 ${String(minutes)} 分钟 / ${String(timeoutMs)}ms 上限）`,
        recoverable: false,
      };
    }
    const summary = `${errCode ?? res.error.name}: ${res.error.message}`;
    return {
      kind: 'error',
      summary,
      recoverable: TRANSIENT_WAKE_ERROR_RE.test(summary),
    };
  }
  if (res.signal !== null) {
    return {
      kind: 'signal',
      summary: `被信号 ${res.signal} 终止`,
      recoverable: false,
    };
  }
  if (res.status !== 0) {
    const rawStderr = (res.stderr ?? '').trim();
    const snippet = extractErrorSnippet(rawStderr);
    const conflict = ACTIVE_WRITER_CONFLICT_RE.test(rawStderr);
    const sessionNotFound = CODEX_SESSION_NOT_FOUND_RE.test(rawStderr);
    return {
      kind: 'exit',
      summary: `非零退出（code=${String(res.status)}）${snippet ? `: ${snippet}` : ''}`,
      recoverable: conflict || TRANSIENT_WAKE_ERROR_RE.test(rawStderr),
      ...(conflict ? { conflict: true } : {}),
      ...(sessionNotFound ? { sessionNotFound: true } : {}),
    };
  }
  return undefined;
}

export function requeueFailedWakeMessages(
  repoRoot: string,
  agentId: string,
  messageIds: readonly string[],
  reason: string,
): number {
  if (messageIds.length === 0) return 0;
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return 0;
  const repos = openRepositories(store.databasePath, store.project);
  try {
    return repos.agentMessages.requeueByIds(agentId, messageIds, reason).length;
  } catch {
    return 0;
  } finally {
    repos.db.close();
  }
}

/** Mark monitor-claimed messages as read after a synchronous resume turn completed cleanly. */
export function markWakeMessagesRead(
  repoRoot: string,
  agentId: string,
  messageIds: readonly string[],
): number {
  if (messageIds.length === 0) return 0;
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return 0;
  const repos = openRepositories(store.databasePath, store.project);
  try {
    return repos.agentMessages.markRead(agentId, null, messageIds, 'prompt').length;
  } catch {
    return 0;
  } finally {
    repos.db.close();
  }
}

/** Keep the watcher's receiver lease alive across backoff sleeps so sweepStale does not flag it unreachable. */
export function heartbeatWakeReceiver(
  repoRoot: string,
  agentId: string,
  ttlMs: number,
): void {
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return;
  const repos = openRepositories(store.databasePath, store.project);
  try {
    const ep = repos.agentEndpoints.getByAgent(agentId);
    if (ep !== undefined) {
      repos.agentEndpoints.heartbeatReceiver(
        ep.endpointId,
        new Date(Date.now() + Math.max(15_000, ttlMs)).toISOString(),
      );
    }
  } catch {
    // non-fatal heartbeat
  } finally {
    repos.db.close();
  }
}

/**
 * Resolve per-message delivery mode (`steer` vs `queue`) from Concord DB events
 * (`cloud_steer`, `dashboard_steer`, `update_work`, `send_message`, `update_task`)
 * for a claimed wake batch, falling back to `defaultMode` when no explicit mode was recorded.
 * If a batch mixes `steer` and `queue` directives, `steer` takes precedence.
 */
export function resolveWakeDeliveryMode(
  repoRoot: string,
  messageIds: readonly string[],
  defaultMode: WakeDeliveryMode = 'steer',
): WakeDeliveryMode {
  if (messageIds.length === 0) return defaultMode;
  const wanted = new Set(messageIds);
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return defaultMode;
  const repos = openRepositories(store.databasePath, store.project);
  try {
    const raw: unknown = repos.db
      .prepare(
        `SELECT detail FROM events
         WHERE project = ?
           AND tool IN ('cloud_steer', 'dashboard_steer', 'update_work', 'send_message', 'update_task')
           AND detail IS NOT NULL
         ORDER BY id DESC LIMIT 100`,
      )
      .all(repos.project);
    const matched = new Map<string, WakeDeliveryMode>();
    for (const row of z.array(eventDetailRowSchema).parse(raw)) {
      if (row.detail === null) continue;
      try {
        const parsed = steerEventDetailSchema.safeParse(JSON.parse(row.detail));
        if (
          parsed.success &&
          parsed.data.message_id !== undefined &&
          wanted.has(parsed.data.message_id) &&
          !matched.has(parsed.data.message_id)
        ) {
          const modeParsed = z.enum(WAKE_DELIVERY_MODES).safeParse(parsed.data.mode);
          if (modeParsed.success) {
            matched.set(parsed.data.message_id, modeParsed.data);
          }
        }
      } catch {
        // ignore non-JSON detail rows
      }
    }
    if (matched.size === 0) return defaultMode;
    for (const mode of matched.values()) {
      if (mode === 'steer') return 'steer';
    }
    return 'queue';
  } catch {
    return defaultMode;
  } finally {
    repos.db.close();
  }
}

/** Backwards-compatible wrapper resolving DSH wake mode (defaults to `steer`). */
export function resolveDeepseekWakeMode(
  repoRoot: string,
  messageIds: readonly string[],
): WakeDeliveryMode {
  return resolveWakeDeliveryMode(repoRoot, messageIds, 'steer');
}

export interface AsyncResumeResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error | undefined;
  stdout: string;
  stderr: string;
}

export function terminateWatcherPid(pid: number): void {
  // Detached watchers are POSIX process-group leaders: terminate the entire group so
  // any running `inbox watch --once` child cannot survive as an orphan eating messages.
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
      return;
    } catch {
      // fall back to direct pid if watcher was not started detached
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already exited
  }
}

function disconnectAgentInDb(repoRoot: string, agentId: string): void {
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return;
  const repos = openRepositories(store.databasePath, store.project);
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
  const metaPath = metaFileFor(repoRoot, provider, sessionId);
  const bound = sessionIdentityBinding(repoRoot, provider, sessionId);
  const markerId = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : '';
  const agentId = bound ?? (markerId !== '' ? markerId : deriveWakeAgentId(provider, sessionId));
  rmSync(markerPath, { force: true });
  rmSync(metaPath, { force: true });
  disconnectAgentInDb(repoRoot, agentId);
  const pid = readLivePid(pidPath);
  if (pid === undefined) {
    rmSync(pidPath, { force: true });
    return false;
  }
  terminateWatcherPid(pid);
  rmSync(pidPath, { force: true });
  return true;
}

/** Stop any local wake watcher(s) belonging to `agentId` under `<repoRoot>/.concord/wake/`. */
export function stopWatchersForAgent(repoRoot: string, agentId: string): number {
  const dir = join(repoRoot, '.concord', 'wake');
  if (!existsSync(dir)) return 0;
  const prefixes = new Set<string>();
  const metaAgentSchema = z.object({ agentId: z.string().optional() });
  for (const name of readdirSync(dir)) {
    try {
      if (name.endsWith('.opted-in')) {
        const storedId = readFileSync(join(dir, name), 'utf8').trim();
        if (storedId === agentId) prefixes.add(name.slice(0, -'.opted-in'.length));
      } else if (name.endsWith('.meta.json')) {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        const validated = metaAgentSchema.safeParse(parsed);
        if (validated.success && validated.data.agentId === agentId) {
          prefixes.add(name.slice(0, -'.meta.json'.length));
        }
      }
    } catch {
      // ignore unreadable marker/meta
    }
  }
  let stopped = 0;
  for (const prefix of prefixes) {
    rmSync(join(dir, `${prefix}.opted-in`), { force: true });
    rmSync(join(dir, `${prefix}.meta.json`), { force: true });
    const pidPath = join(dir, `${prefix}.pid`);
    const pid = readLivePid(pidPath);
    if (pid !== undefined) {
      terminateWatcherPid(pid);
      rmSync(pidPath, { force: true });
      stopped += 1;
    }
  }
  return stopped;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readLivePid(pidPath: string): number | undefined {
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

export function concordBinArgs(): { command: string; prefix: string[] } {
  const entry = process.argv[1];
  if (entry !== undefined && existsSync(entry)) {
    return { command: process.execPath, prefix: [entry] };
  }
  return { command: 'concord', prefix: [] };
}

export function runWatchOnceAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  onChild: (child: ReturnType<typeof spawn> | undefined) => void,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onChild(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', () => {
      onChild(undefined);
      resolveRun({ status: null, stdout, stderr });
    });
    child.once('close', (code) => {
      onChild(undefined);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

export function sleepInterruptible(ms: number, isStopping: () => boolean): Promise<void> {
  return new Promise((resolveSleep) => {
    const deadline = Date.now() + ms;
    const step = (): void => {
      if (isStopping() || Date.now() >= deadline) {
        resolveSleep();
        return;
      }
      setTimeout(step, Math.min(250, deadline - Date.now()));
    };
    step();
  });
}

/** Non-blocking child execution for wake resume commands with timeout & clean SIGTERM handling. */
export function runResumeAsync(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin?: string | undefined;
    timeoutMs: number;
    maxBufferBytes?: number | undefined;
  },
  onChild: (child: ReturnType<typeof spawn> | undefined) => void,
): Promise<AsyncResumeResult> {
  const maxBytes = options.maxBufferBytes ?? 64 * 1024 * 1024;
  return new Promise((resolveRun) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    onChild(child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: AsyncResumeResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      onChild(undefined);
      resolveRun(result);
    };

    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const killFallback = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 5_000);
        killFallback.unref();
      }, options.timeoutMs);
      timer.unref();
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < maxBytes) stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < maxBytes) stderr += chunk;
    });

    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => {
        // ignore EPIPE if child exits before consuming stdin
      });
      child.stdin.end(options.stdin);
    }

    child.once('error', (err) => {
      finish({ status: null, signal: null, error: err, stdout, stderr });
    });
    child.once('close', (code, signal) => {
      if (timedOut) {
        const timeoutErr = Object.assign(
          new Error(`spawn ${command} ETIMEDOUT`),
          { code: 'ETIMEDOUT' },
        );
        finish({ status: code, signal, error: timeoutErr, stdout, stderr });
        return;
      }
      finish({ status: code, signal, stdout, stderr });
    });
  });
}

export function resumeHintFor(provider: WakeProvider, session: string): string {
  switch (provider) {
    case 'codebuddy':
      return `codebuddy -r ${session}`;
    case 'codex':
      return `codex exec resume ${session}`;
    case 'qoder':
      return `qodercli --resume ${session}`;
    case 'zcode':
      return `zcode --resume ${session}`;
    case 'deepseek':
      return `dsh-assign -s ${session}`;
  }
}

export function shouldAutoJoinConcord(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  if (DELEGATED_TASK_PATTERN.test(trimmed)) return false;
  if (/(?:不要|别|勿|无需|不用)\s*(?:加入|接入|新建|开启|启动)\s*concord/iu.test(trimmed)) {
    return false;
  }
  return JOIN_PATTERN.test(trimmed);
}

export function parseWakeProvider(value: string): WakeProvider {
  const parsed = z.enum(WAKE_PROVIDERS).safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Unsupported wake provider "${value}". Use one of: ${WAKE_PROVIDERS.join(', ')}`,
    );
  }
  return parsed.data;
}

function expandDshHome(homeDir: string, env: NodeJS.ProcessEnv): string | undefined {
  const configured = env['DSH_HOME']?.trim();
  if (configured === undefined || configured === '') return undefined;
  if (configured === '~') return resolve(homeDir);
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return resolve(homeDir, configured.slice(2));
  }
  return resolve(configured);
}

function isProfileDir(
  dir: string,
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = resolve(dir);
  const prefixes = [resolve(join(homeDir, '.dsh', 'profiles'))];
  const customHome = expandDshHome(homeDir, env);
  if (customHome !== undefined) {
    prefixes.push(resolve(join(customHome, 'profiles')));
  }
  return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

/**
 * Find the enclosing Concord repository root (must already contain `.concord/concord.db`),
 * following linked git worktrees and stopping before `$HOME` and `~/.dsh/profiles/*`.
 * Honors an explicit `CONCORD_REPO_ROOT` env var (except inside `~/.dsh/profiles/*`).
 */
export function findConcordRepo(
  startDir: string,
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (isProfileDir(startDir, homeDir, env)) return undefined;
  const normalizedHome = resolve(homeDir);
  let current = resolve(startDir);
  for (;;) {
    if (isProfileDir(current, homeDir, env) || current === normalizedHome) break;
    if (existsSync(databasePath(current))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const gitRoot = findRepoRoot(startDir);
  if (
    !isProfileDir(gitRoot, homeDir, env) &&
    resolve(gitRoot) !== normalizedHome &&
    existsSync(databasePath(gitRoot))
  ) {
    return gitRoot;
  }
  const explicitRoot = env['CONCORD_REPO_ROOT']?.trim();
  if (explicitRoot !== undefined && explicitRoot !== '') {
    const resolvedExplicit = resolve(explicitRoot);
    const resolvedStart = resolve(startDir);
    const startInsideExplicit =
      resolvedStart === resolvedExplicit || resolvedStart.startsWith(`${resolvedExplicit}/`);
    if (
      startInsideExplicit &&
      !isProfileDir(resolvedExplicit, homeDir, env) &&
      existsSync(databasePath(resolvedExplicit))
    ) {
      return resolvedExplicit;
    }
  }
  return undefined;
}

export function safeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 80);
}

/** Deterministic Concord agent_id derived from provider + session_id (matches Concord's hash). */
export function deriveWakeAgentId(provider: WakeProvider, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
  return `${provider}:${digest}`;
}

/** Look up or bind a durable (provider, session) -> agent_id identity in the local store. */
export function sessionIdentityBinding(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
  agentId?: string,
  options: { rebind?: boolean } = {},
): string | undefined {
  if (linkedMachine(process.env) !== undefined) {
    return undefined;
  }
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) {
    if (agentId !== undefined)
      throw new Error(`Cannot bind a ${provider} session without an existing Concord workspace.`);
    return undefined;
  }
  const repos = openRepositories(store.databasePath, store.project);
  try {
    if (agentId !== undefined) {
      repos.db
        .transaction(() => {
          if (options.rebind === true) {
            rebindSessionIdentity(repos.db, repos.project, provider, sessionId, agentId);
          } else {
            bindSessionIdentity(repos.db, repos.project, provider, sessionId, agentId);
          }
        })
        .immediate();
    }
    return sessionIdentity(repos.db, repos.project, provider, sessionId);
  } finally {
    repos.db.close();
  }
}

export function wakeDir(repoRoot: string): string {
  const dir = join(repoRoot, '.concord', 'wake');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function pidFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.pid`);
}

export function markerFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.opted-in`);
}

export function optOutFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.opted-out`);
}

export function logFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.log`);
}

export function metaFileFor(repoRoot: string, provider: WakeProvider, sessionId: string): string {
  return join(wakeDir(repoRoot), `${provider}-${safeFilePart(sessionId)}.meta.json`);
}

export function readWakeMeta(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
): WakeSessionMeta {
  const path = metaFileFor(repoRoot, provider, sessionId);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const validated = wakeMetaSchema.safeParse(parsed);
    return validated.success ? validated.data : {};
  } catch {
    return {};
  }
}

export function writeWakeMeta(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
  patch: WakeSessionMeta,
): void {
  try {
    const existing = readWakeMeta(repoRoot, provider, sessionId);
    const merged: WakeSessionMeta = {
      ...existing,
      ...(patch.agentId !== undefined ? { agentId: patch.agentId } : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
      ...(patch.codexHome !== undefined ? { codexHome: patch.codexHome } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(
      metaFileFor(repoRoot, provider, sessionId),
      `${JSON.stringify(merged, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // non-fatal metadata write
  }
}

function codexHomeContainsSession(codexHomeDir: string, sessionId: string): boolean {
  const sessionsDir = join(codexHomeDir, 'sessions');
  if (!existsSync(sessionsDir)) return false;
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 4) return false;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.includes(sessionId)) return true;
      if (entry.isDirectory() && walk(join(dir, entry.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(sessionsDir, 0);
}

/** Locate the CODEX_HOME directory containing `sessionId`'s active writer lock or rollout file across multi-profile setups. */
export function findCodexHomeForSession(
  sessionId: string,
  homeDir: string = homedir(),
  preferredHome?: string,
): string | undefined {
  const candidates = [
    preferredHome?.trim(),
    process.env['CODEX_HOME']?.trim(),
    join(homeDir, '.codex'),
    join(homeDir, '.codex-personal'),
    join(homeDir, '.codex-business'),
  ].filter((value): value is string => value !== undefined && value !== '');
  const resolvedCandidates: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    resolvedCandidates.push(resolved);
    if (existsSync(join(resolved, 'thread-writer-locks', `${sessionId}.lock`))) {
      return resolved;
    }
  }
  for (const resolved of resolvedCandidates) {
    if (codexHomeContainsSession(resolved, sessionId)) return resolved;
  }
  return undefined;
}

/** Build a clean child environment for waking a provider session (scrubbing stale parent session vars). */
export function buildWakeChildEnv(options: {
  provider: WakeProvider;
  agentId: string;
  repoRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  codexHome?: string | undefined;
}): NodeJS.ProcessEnv {
  const base = options.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {
    ...base,
    PATH: wakeExecutablePath(base['PATH'] ?? ''),
    CONCORD_AGENT_ID: options.agentId,
    CONCORD_AGENT_KIND: options.provider,
    CONCORD_REPO_ROOT: options.repoRoot,
    CONCORD_WAKE_TURN: '1',
  };
  if (options.provider === 'codex') {
    delete env['CODEX_THREAD_ID'];
    delete env['CODEX_SESSION_ID'];
    delete env['CODEX_TOOL_CALL_ID'];
    delete env['CODEX_CI'];
    if (options.codexHome !== undefined && options.codexHome.trim() !== '') {
      env['CODEX_HOME'] = options.codexHome;
    }
  }
  return env;
}

export function buildWakePrompt(
  inboxOutput: string,
  options?: { compact?: boolean | undefined },
): string {
  const body = inboxOutput.trim();
  if (options?.compact === true) {
    return body;
  }
  return (
    '你收到来自同一工作区其他智能体的 Concord 实时消息。\n' +
    '请仔细阅读，仅在你被委派的职责范围内处理，并统一使用中文通过 Concord `update_work` 回复' +
    '（若职责明确且尚未设置别名，请先调用 `set_alias` 按委派职责设置简短中文别名）：\n\n' +
    body
  );
}

/** Build the provider-specific resume/dispatch command for waking an idle session. */
export function buildResumeCommand(
  provider: WakeProvider,
  sessionId: string,
  repoRoot: string,
  prompt: string,
  options?: ResumeCommandOptions,
): ResumeCommandSpec {
  switch (provider) {
    case 'codex': {
      const args: string[] = ['exec', 'resume'];
      if (options?.allSessions === true) args.push('--all');
      if (options?.remoteUrl !== undefined && options.remoteUrl.trim() !== '') {
        args.push('--remote', options.remoteUrl.trim());
      }
      args.push(sessionId);
      if (options?.useStdin === true) {
        args.push('-');
        return { command: 'codex', args, stdin: prompt };
      }
      args.push(prompt);
      return { command: 'codex', args };
    }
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
    case 'zcode':
      return {
        command: 'zcode',
        args: ['--resume', sessionId, '-p', prompt],
      };
    case 'deepseek':
      return {
        command: 'dsh-assign',
        args: ['-s', sessionId, '-C', repoRoot, '--mode', options?.mode ?? 'steer', '--no-wait'],
        stdin: prompt,
      };
  }
}
