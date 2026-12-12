import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { type ClientRequestArgs } from 'node:http';
import { Duplex } from 'node:stream';

import WsWebSocket, { type RawData } from 'ws';
import { z } from 'zod';

import { VERSION } from '../version.js';
import { parseCodexNotification, type CodexNotification } from './codex-notifications.js';

const responseSchema = z
  .object({
    id: z.number(),
    result: z.unknown().optional(),
    error: z.object({ message: z.string() }).loose().optional(),
  })
  .loose();

const DEFAULT_INITIALIZE_TIMEOUT_MS = 10_000;
const ACTIVE_TURN_STATUSES = new Set(['inProgress', 'in_progress', 'running', 'started', 'active']);

const turnEntrySchema = z
  .object({
    id: z.string(),
    status: z.string().optional(),
  })
  .loose();

const turnsPageSchema = z
  .object({
    data: z.array(turnEntrySchema).optional(),
  })
  .loose();

const resumeResultSchema = z
  .object({
    activeTurnId: z.string().optional(),
    active_turn_id: z.string().optional(),
    turn: turnEntrySchema.optional(),
    initialTurnsPage: turnsPageSchema.nullable().optional(),
    data: z.array(turnEntrySchema).optional(),
    thread: z
      .object({
        activeTurnId: z.string().optional(),
        active_turn_id: z.string().optional(),
        turns: z.array(turnEntrySchema).optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

function findActiveTurnInList(
  turns: readonly z.infer<typeof turnEntrySchema>[] | undefined,
): string | undefined {
  if (turns === undefined) return undefined;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn?.status !== undefined && ACTIVE_TURN_STATUSES.has(turn.status)) {
      return turn.id;
    }
  }
  return undefined;
}

function extractActiveTurnIdFromResume(value: unknown): string | undefined {
  const parsed = resumeResultSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const direct =
    data.activeTurnId ??
    data.active_turn_id ??
    data.thread?.activeTurnId ??
    data.thread?.active_turn_id;
  if (direct !== undefined && direct.trim() !== '') return direct;
  if (
    data.turn !== undefined &&
    (data.turn.status === undefined || ACTIVE_TURN_STATUSES.has(data.turn.status))
  ) {
    return data.turn.id;
  }
  return (
    findActiveTurnInList(data.thread?.turns) ??
    findActiveTurnInList(data.initialTurnsPage?.data) ??
    findActiveTurnInList(data.data)
  );
}

export interface CodexDaemonClientOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly sockPath?: string | undefined;
  /** Default per-RPC timeout when `request()` is called without an explicit timeoutMs. */
  readonly requestTimeoutMs?: number | undefined;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

interface RpcSocket {
  send(data: string): void;
  close(): void;
}

function bufferFromChunk(chunk: string | Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  return Buffer.concat(chunk);
}

function rawText(data: RawData): string | undefined {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return undefined;
}

/** Stdio duplex for the WebSocket handshake: reads `child.stdout`, writes `child.stdin`. */
function proxyStdio(child: ChildProcessWithoutNullStreams): Duplex {
  const stream = new Duplex({
    read() {
      child.stdout.resume();
    },
    write(chunk, encoding, callback) {
      if (typeof chunk === 'string') {
        child.stdin.write(chunk, encoding, callback);
        return;
      }
      if (Buffer.isBuffer(chunk) || chunk instanceof ArrayBuffer) {
        child.stdin.write(bufferFromChunk(chunk), callback);
        return;
      }
      if (Array.isArray(chunk)) {
        const parts: Buffer[] = [];
        for (const part of chunk) {
          if (!Buffer.isBuffer(part)) {
            callback(new Error('Unexpected Codex proxy write.'));
            return;
          }
          parts.push(part);
        }
        child.stdin.write(bufferFromChunk(parts), callback);
        return;
      }
      callback(new Error('Unexpected Codex proxy write.'));
    },
  });
  child.stdout.on('data', (chunk) => {
    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) return;
    const buffer = bufferFromChunk(chunk);
    if (!stream.push(buffer)) child.stdout.pause();
  });
  child.stdout.on('end', () => {
    stream.push(null);
  });
  child.stdout.on('error', (error: Error) => {
    stream.destroy(error);
  });
  child.stdin.on('error', (error: Error) => {
    stream.destroy(error);
  });
  return stream;
}

/** WebSocket client for the Codex app-server, over the stdio proxy or a ws:// URL. */
export class CodexDaemonClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private socket: RpcSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private activeTurnId: string | undefined;
  private readonly listeners: ((notification: CodexNotification) => void)[] = [];

  constructor(
    private readonly command = 'codex',
    private readonly args: readonly string[] = ['app-server', 'proxy'],
    private readonly remoteUrl = process.env['CONCORD_CODEX_APP_SERVER_URL'],
    private readonly initializeTimeoutMs = DEFAULT_INITIALIZE_TIMEOUT_MS,
    private readonly options: CodexDaemonClientOptions = {},
  ) {}

  currentTurnId(): string | undefined {
    return this.activeTurnId;
  }

  /** Receive every app-server notification (item and turn events). */
  onNotification(listener: (notification: CodexNotification) => void): void {
    this.listeners.push(listener);
  }

  async connect(): Promise<void> {
    if (this.child !== undefined || this.socket !== undefined) return;
    if (this.remoteUrl !== undefined && this.remoteUrl !== '') {
      await this.connectSocket(this.remoteUrl);
    } else {
      await this.connectProxy();
    }
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'concord', title: 'Concord', version: VERSION },
        capabilities: { experimentalApi: true },
      },
      this.initializeTimeoutMs,
    );
    this.notify('initialized', {});
  }

  async resumeThread(threadId: string, options?: { light?: boolean }): Promise<void> {
    let result: unknown;
    if (options?.light === true) {
      try {
        result = await this.request(
          'thread/resume',
          {
            threadId,
            excludeTurns: true,
            initialTurnsPage: { limit: 4, sortDirection: 'desc' },
          },
          this.initializeTimeoutMs,
        );
      } catch (error) {
        if (this.child === undefined && this.socket === undefined) throw error;
        result = await this.request('thread/resume', { threadId }, this.initializeTimeoutMs);
      }
    } else {
      result = await this.request('thread/resume', { threadId }, this.initializeTimeoutMs);
    }
    const activeTurn = extractActiveTurnIdFromResume(result);
    if (activeTurn !== undefined) {
      this.activeTurnId = activeTurn;
    }
  }

  /** Probe `thread/turns/list` (Codex 0.177+) to refresh `activeTurnId` after a turn race. */
  async refreshActiveTurn(threadId: string): Promise<string | undefined> {
    try {
      const result = await this.request(
        'thread/turns/list',
        { threadId, limit: 4, sortDirection: 'desc' },
        this.options.requestTimeoutMs ?? this.initializeTimeoutMs,
      );
      const activeTurn = extractActiveTurnIdFromResume(result);
      if (activeTurn !== undefined) {
        this.activeTurnId = activeTurn;
      }
      return activeTurn;
    } catch {
      return undefined;
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (this.child === undefined && this.socket === undefined) {
      return Promise.reject(new Error('Codex app-server is not connected.'));
    }
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs;
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (effectiveTimeout !== undefined && effectiveTimeout > 0) {
        pending.timer = setTimeout(() => {
          this.failPending(id, this.timeoutError(method, effectiveTimeout));
        }, effectiveTimeout);
      }
      this.pending.set(id, pending);
      this.send({ id, method, params });
    });
  }

  close(): void {
    this.child?.kill();
    this.socket?.close();
    this.child = undefined;
    this.socket = undefined;
  }

  private effectiveProxyArgs(): string[] {
    const sockPath = this.options.sockPath?.trim();
    if (sockPath !== undefined && sockPath !== '' && !this.args.includes('--sock')) {
      return [...this.args, '--sock', sockPath];
    }
    return [...this.args];
  }

  private timeoutError(method: string, timeoutMs: number): Error {
    const target = [this.command, ...this.effectiveProxyArgs()].join(' ');
    return new Error(
      `Codex app-server ${method} timed out after ${String(timeoutMs)}ms (${target}).`,
    );
  }

  private handshakeTimeoutError(timeoutMs: number): Error {
    const target = [this.command, ...this.effectiveProxyArgs()].join(' ');
    return new Error(
      `Codex app-server WebSocket handshake timed out after ${String(timeoutMs)}ms (${target}).`,
    );
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ method, params });
  }

  private send(message: Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(message));
  }

  private async connectSocket(url: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.close();
        reject(
          new Error(
            `Codex app-server WebSocket handshake timed out after ${String(this.initializeTimeoutMs)}ms (${url}).`,
          ),
        );
      }, this.initializeTimeoutMs);
      const fail = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Unable to connect to Codex app-server at ${url}.`));
      };
      socket.addEventListener(
        'open',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.socket = socket;
          resolve();
        },
        { once: true },
      );
      socket.addEventListener('error', fail, { once: true });
      socket.addEventListener('message', (event) => {
        if (typeof event.data === 'string') this.onFrame(event.data);
      });
      socket.addEventListener('close', () => {
        this.failAll(new Error('Codex app-server WebSocket closed.'));
      });
    });
  }

  private connectProxy(): Promise<void> {
    const proxyArgs = this.effectiveProxyArgs();
    const child = spawn(this.command, proxyArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
    });
    this.child = child;
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });
    child.once('error', (error) => {
      this.failAll(error);
    });
    child.once('exit', (code) => {
      const detail = stderrTail.trim();
      this.failAll(
        new Error(
          `Codex app-server exited (${String(code)})${detail !== '' ? `: ${detail}` : ''}.`,
        ),
      );
    });
    const stream = proxyStdio(child);
    const options: ClientRequestArgs = {
      createConnection: () => stream,
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(this.handshakeTimeoutError(this.initializeTimeoutMs));
        this.close();
      }, this.initializeTimeoutMs);
      const socket = new WsWebSocket('ws://127.0.0.1', {
        ...options,
        perMessageDeflate: false,
      });
      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.once('error', (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
        this.close();
      });
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = rawText(data);
        if (text !== undefined) this.onFrame(text);
      });
      socket.on('close', () => {
        this.failAll(new Error('Codex app-server WebSocket closed.'));
      });
    });
  }

  private onFrame(frame: string): void {
    let value: unknown;
    try {
      value = JSON.parse(frame);
    } catch {
      return;
    }
    const response = responseSchema.safeParse(value);
    if (response.success) {
      const pending = this.pending.get(response.data.id);
      if (pending === undefined) return;
      this.dropPending(response.data.id, pending);
      if (response.data.error !== undefined) pending.reject(new Error(response.data.error.message));
      else pending.resolve(response.data.result);
      return;
    }
    const notification = parseCodexNotification(value);
    if (notification === undefined) return;
    for (const listener of this.listeners) listener(notification);
    if (notification.method === 'turn/started') this.activeTurnId = notification.turn.id;
    if (notification.method === 'turn/completed' && this.activeTurnId === notification.turn.id) {
      this.activeTurnId = undefined;
    }
  }

  private failPending(id: number, error: Error): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.dropPending(id, pending);
    pending.reject(error);
    this.close();
  }

  private dropPending(id: number, pending: PendingRequest): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    this.pending.delete(id);
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.dropPending(id, pending);
      pending.reject(error);
    }
    this.child = undefined;
    this.socket = undefined;
  }
}
