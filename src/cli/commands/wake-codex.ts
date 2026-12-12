import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { z } from 'zod';

import { CodexAppServerAdapter } from '../../relay/adapters.js';
import { CodexDaemonClient } from '../../relay/codex-client.js';
import {
  deriveWakeAgentId,
  findCodexHomeForSession,
  markerFileFor,
  optOutFileFor,
  sessionIdentityBinding,
  type WakeProvider,
} from './wake-helpers.js';

const TRANSCRIPT_CHUNK_BYTES = 512 * 1024;
const TRANSCRIPT_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const VALID_AGENT_ID_RE = /^[a-zA-Z0-9._:@/-]{2,128}$/u;

const CONCORD_WORKFLOW_TOOLS = new Set([
  'start_work',
  'update_work',
  'set_alias',
  'join_channel',
  'transfer_work',
  'collaborate_work',
  'finish_work',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'exec',
  'exec_command',
  'run_command',
  'terminal',
]);

const recordSchema = z.record(z.string(), z.unknown());

const hookIdentityPayloadSchema = z
  .object({
    tool_name: z.string().optional(),
    toolName: z.string().optional(),
    tool_input: z.unknown().optional(),
    toolInput: z.unknown().optional(),
    input: z.unknown().optional(),
    tool_response: z.unknown().optional(),
    toolResponse: z.unknown().optional(),
    tool_output: z.unknown().optional(),
    output: z.unknown().optional(),
    transcript_path: z.string().nullable().optional(),
    transcriptPath: z.string().nullable().optional(),
  })
  .loose();

const textBlockSchema = z.object({ type: z.string().optional(), text: z.string().optional() }).loose();

const mcpTranscriptLineSchema = z
  .object({
    type: z.string().optional(),
    payload: z
      .object({
        type: z.string().optional(),
        item: z
          .object({
            type: z.string().optional(),
            server: z.string().optional(),
            tool: z.string().optional(),
            arguments: z.unknown().optional(),
            result: z.unknown().optional(),
            command: z.unknown().optional(),
            exit_code: z.number().nullable().optional(),
            exitCode: z.number().nullable().optional(),
          })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

export interface DiscoveredConcordIdentity {
  readonly agentId?: string | undefined;
  readonly source?: 'tool_call' | 'transcript' | undefined;
  readonly leftConcord?: boolean | undefined;
  readonly toolName?: string | undefined;
}

export function isValidConcordAgentId(value: string | undefined): value is string {
  if (value === undefined) return false;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'undefined' || trimmed === 'null') return false;
  return VALID_AGENT_ID_RE.test(trimmed);
}

/**
 * Extract an explicit `agent_id` hint for `provider` from a user prompt
 * (e.g. `agent_id=codex:sp-tp-density-20261212` or leading `【角色(codex:slug)】`),
 * ignoring `to_agent_id` / `from_agent_id`.
 */
export function extractPromptAgentIdHint(prompt: string, provider: WakeProvider): string | undefined {
  const explicitPattern =
    /(?<![a-z0-9_])(?:agent_id|CONCORD_AGENT_ID)\s*[:=]\s*["'`]?([a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+)["'`]?/iu;
  const explicitMatch = explicitPattern.exec(prompt);
  const explicitCandidate = explicitMatch?.[1]?.trim();
  if (isValidConcordAgentId(explicitCandidate) && explicitCandidate.startsWith(`${provider}:`)) {
    return explicitCandidate;
  }
  const roleHeaderPattern = /^\s*【[^】]*[（(]([a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+)[)）]\s*】/u;
  const headerMatch = roleHeaderPattern.exec(prompt);
  const headerCandidate = headerMatch?.[1]?.trim();
  if (isValidConcordAgentId(headerCandidate) && headerCandidate.startsWith(`${provider}:`)) {
    return headerCandidate;
  }
  return undefined;
}

function normalizeConcordToolName(rawName: string | undefined): string | undefined {
  if (rawName === undefined) return undefined;
  const trimmed = rawName.trim();
  if (trimmed === '') return undefined;
  const stripped = trimmed
    .replace(/^mcp__concord__/iu, '')
    .replace(/^concord__/iu, '')
    .replace(/^concord[:.]/iu, '');
  const lower = stripped.toLowerCase();
  if (lower === 'leave_concord' || lower === 'inspect_work' || CONCORD_WORKFLOW_TOOLS.has(lower)) {
    return lower;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function isToolErrorResult(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isToolErrorResult(parsed);
    } catch {
      return false;
    }
  }
  const obj = asRecord(value);
  if (obj === undefined) return false;
  return obj['isError'] === true || obj['is_error'] === true;
}

function extractAgentIdFromValue(value: unknown, depth = 0): string | undefined {
  if (depth > 2 || value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return extractAgentIdFromValue(parsed, depth + 1);
    } catch {
      return undefined;
    }
  }
  const obj = asRecord(value);
  if (obj === undefined) return undefined;

  const direct = obj['agent_id'];
  if (typeof direct === 'string' && isValidConcordAgentId(direct)) {
    return direct.trim();
  }
  const structured = asRecord(obj['structuredContent']);
  if (structured !== undefined) {
    const fromStructured = extractAgentIdFromValue(structured, depth + 1);
    if (fromStructured !== undefined) return fromStructured;
  }
  const registration = asRecord(obj['registration']);
  if (registration !== undefined) {
    const regAgent = asRecord(registration['agent']);
    const regId = regAgent?.['agent_id'];
    if (typeof regId === 'string' && isValidConcordAgentId(regId)) {
      return regId.trim();
    }
  }
  const agent = asRecord(obj['agent']);
  if (agent !== undefined) {
    const agentId = agent['agent_id'];
    if (typeof agentId === 'string' && isValidConcordAgentId(agentId)) {
      return agentId.trim();
    }
  }
  const content = obj['content'];
  if (Array.isArray(content)) {
    for (const item of content) {
      const block = textBlockSchema.safeParse(item);
      if (block.success && block.data.text !== undefined) {
        const fromText = extractAgentIdFromValue(block.data.text, depth + 1);
        if (fromText !== undefined) return fromText;
      }
    }
  }
  return undefined;
}

function extractShellCommandText(toolInput: unknown): string | undefined {
  if (typeof toolInput === 'string') return toolInput;
  const obj = asRecord(toolInput);
  if (obj === undefined) return undefined;
  for (const key of ['command', 'cmd', 'input']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (Array.isArray(value)) {
      const parts = value.filter((item): item is string => typeof item === 'string');
      if (parts.length > 0) return parts.join(' ');
    }
  }
  return undefined;
}

function extractAgentIdFromShellCommand(commandText: string): string | undefined {
  if (!/\bconcord\s+work\s+(?:start|update|transfer|finish|alias)\b/u.test(commandText)) {
    return undefined;
  }
  const flagMatch = /--agent(?:\s+|=)["']?([^\s"'`]+)["']?/u.exec(commandText);
  if (isValidConcordAgentId(flagMatch?.[1])) return flagMatch[1].trim();
  const envMatch = /(?<![a-z0-9_])CONCORD_AGENT_ID=["']?([^\s"'`]+)["']?/u.exec(commandText);
  if (isValidConcordAgentId(envMatch?.[1])) return envMatch[1].trim();
  return undefined;
}

function parseTranscriptLineIdentity(line: string): DiscoveredConcordIdentity | undefined {
  if (!line.toLowerCase().includes('concord')) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(line);
  } catch {
    return undefined;
  }
  const mcpLine = mcpTranscriptLineSchema.safeParse(parsedJson);
  if (!mcpLine.success) return undefined;
  if (mcpLine.data.type !== 'event_msg' || mcpLine.data.payload?.type !== 'item_completed') {
    return undefined;
  }
  const item = mcpLine.data.payload.item;
  if (item === undefined) return undefined;

  if (item.type === 'McpToolCall' && item.server?.toLowerCase() === 'concord') {
    if (isToolErrorResult(item.result)) return undefined;
    const tool = normalizeConcordToolName(item.tool);
    if (tool === 'leave_concord') {
      return { leftConcord: true, source: 'transcript', toolName: tool };
    }
    if (tool !== undefined) {
      const fromArgs = extractAgentIdFromValue(item.arguments);
      const fromResult =
        tool === 'inspect_work' ? undefined : extractAgentIdFromValue(item.result);
      const agentId = fromArgs ?? fromResult;
      if (agentId !== undefined) {
        return { agentId, source: 'transcript', toolName: tool };
      }
    }
    return undefined;
  }

  if (item.type === 'CommandExecution') {
    const exitCode = item.exit_code ?? item.exitCode;
    if (typeof exitCode === 'number' && exitCode !== 0) return undefined;
    const cmdText = extractShellCommandText({ command: item.command });
    if (cmdText !== undefined) {
      const fromCmd = extractAgentIdFromShellCommand(cmdText);
      if (fromCmd !== undefined) {
        return { agentId: fromCmd, source: 'transcript', toolName: 'CommandExecution' };
      }
    }
  }
  return undefined;
}

/**
 * Scan a Codex rollout JSONL transcript backwards from EOF in 512 KB chunks
 * (newest entries first) for the most recent successful Concord MCP workflow
 * or `concord work` CLI call and return its `agent_id`.
 */
export function extractConcordIdentityFromTranscript(
  transcriptPath: string,
  options: { maxScanBytes?: number } = {},
): DiscoveredConcordIdentity {
  if (!existsSync(transcriptPath)) return {};
  const maxBytes = Math.max(
    TRANSCRIPT_CHUNK_BYTES,
    options.maxScanBytes ?? TRANSCRIPT_MAX_SCAN_BYTES,
  );
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0) return {};

    let endOffset = fileSize;
    const floorOffset = Math.max(0, fileSize - maxBytes);
    let carry = '';

    while (endOffset > floorOffset) {
      const startOffset = Math.max(floorOffset, endOffset - TRANSCRIPT_CHUNK_BYTES);
      const length = endOffset - startOffset;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, startOffset);
      const chunkText = buffer.toString('utf8') + carry;
      const lines = chunkText.split(/\r?\n/u);
      // Keep the leading fragment (potentially split mid-line) for the next earlier chunk.
      carry = startOffset > 0 ? (lines.shift() ?? '') : '';
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (line === undefined || line === '') continue;
        const found = parseTranscriptLineIdentity(line);
        if (found !== undefined) return found;
      }
      endOffset = startOffset;
    }

    if (floorOffset === 0 && carry !== '') {
      const found = parseTranscriptLineIdentity(carry);
      if (found !== undefined) return found;
    }
    return {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Extract the acting Concord `agent_id` from a `PostToolUse` or `Stop` hook
 * payload (direct Concord MCP tool calls, `concord work` CLI commands, and
 * optionally Codex rollout `transcript_path`).
 */
export function extractConcordToolIdentity(
  rawPayload: string,
  options: { allowTranscript?: boolean; maxTranscriptScanBytes?: number } = {},
): DiscoveredConcordIdentity {
  if (rawPayload.trim() === '') return {};
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawPayload);
  } catch {
    return {};
  }
  const parsed = hookIdentityPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return {};
  const data = parsed.data;
  const rawToolName = data.tool_name ?? data.toolName;
  const toolInput = data.tool_input ?? data.toolInput ?? data.input;
  const toolResponse = data.tool_response ?? data.toolResponse ?? data.tool_output ?? data.output;

  const concordTool = normalizeConcordToolName(rawToolName);
  if (concordTool !== undefined && !isToolErrorResult(toolResponse)) {
    if (concordTool === 'leave_concord') {
      return { leftConcord: true, source: 'tool_call', toolName: concordTool };
    }
    const fromInput = extractAgentIdFromValue(toolInput);
    const fromResponse =
      concordTool === 'inspect_work' ? undefined : extractAgentIdFromValue(toolResponse);
    const agentId = fromInput ?? fromResponse;
    if (agentId !== undefined) {
      return { agentId, source: 'tool_call', toolName: concordTool };
    }
  }

  if (
    rawToolName !== undefined &&
    SHELL_TOOL_NAMES.has(rawToolName.trim().toLowerCase()) &&
    !isToolErrorResult(toolResponse)
  ) {
    const cmdText = extractShellCommandText(toolInput);
    if (cmdText !== undefined) {
      const fromCmd = extractAgentIdFromShellCommand(cmdText);
      if (fromCmd !== undefined) {
        return { agentId: fromCmd, source: 'tool_call', toolName: rawToolName.trim() };
      }
    }
  }

  if (options.allowTranscript !== false) {
    const transcriptPath = (data.transcript_path ?? data.transcriptPath ?? '').trim();
    if (transcriptPath !== '') {
      return extractConcordIdentityFromTranscript(transcriptPath, {
        ...(options.maxTranscriptScanBytes === undefined
          ? {}
          : { maxScanBytes: options.maxTranscriptScanBytes }),
      });
    }
  }

  return {};
}

export function codexAppServerSocketForHome(codexHome: string): string {
  return join(resolve(codexHome), 'app-server-control', 'app-server-control.sock');
}

export function hasCodexActiveWriterLock(codexHome: string, sessionId: string): boolean {
  return existsSync(join(resolve(codexHome), 'thread-writer-locks', `${sessionId}.lock`));
}

export function findCodexAppServerSocket(
  sessionId: string,
  preferredHome?: string,
  homeDir: string = homedir(),
): { codexHome: string; sockPath: string } | undefined {
  const discoveredHome = findCodexHomeForSession(sessionId, homeDir, preferredHome);
  const candidates = [
    discoveredHome,
    preferredHome?.trim(),
    process.env['CODEX_HOME']?.trim(),
    join(homeDir, '.codex'),
    join(homeDir, '.codex-personal'),
    join(homeDir, '.codex-business'),
  ].filter((value): value is string => value !== undefined && value !== '');

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolvedHome = resolve(candidate);
    if (seen.has(resolvedHome)) continue;
    seen.add(resolvedHome);
    const sockPath = codexAppServerSocketForHome(resolvedHome);
    if (existsSync(sockPath)) {
      return { codexHome: resolvedHome, sockPath };
    }
  }
  return undefined;
}

/** Whether a live Codex app-server control socket already owns an active writer lock for `sessionId`. */
export function shouldPreferCodexAppServerWake(
  sessionId: string,
  preferredHome?: string,
  remoteUrl?: string,
  homeDir: string = homedir(),
): boolean {
  if (remoteUrl !== undefined && remoteUrl.trim() !== '') return true;
  const sock = findCodexAppServerSocket(sessionId, preferredHome, homeDir);
  return sock !== undefined && hasCodexActiveWriterLock(sock.codexHome, sessionId);
}

export interface CodexAppServerDeliveryClient {
  connect(): Promise<void>;
  resumeThread(threadId: string, options?: { light?: boolean }): Promise<void>;
  refreshActiveTurn?(threadId: string): Promise<string | undefined>;
  currentTurnId(): string | undefined;
  request(method: 'turn/steer' | 'turn/start', params: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export interface CodexAppServerDeliveryResult {
  readonly delivered: true;
  readonly mode: 'steer' | 'inject';
  readonly receipt: string | undefined;
}

export interface DeliverViaCodexAppServerOptions {
  readonly sessionId: string;
  readonly recipientAgentId: string;
  readonly senderAgentId?: string | undefined;
  readonly prompt: string;
  readonly messageId: string;
  readonly sockPath?: string | undefined;
  readonly remoteUrl?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly clientFactory?: (() => CodexAppServerDeliveryClient) | undefined;
}

/**
 * Deliver a wake prompt directly to a live Codex thread managed by the Codex
 * app-server daemon (`thread/resume` + `turn/steer` when busy or `turn/start`
 * when idle), bypassing `codex exec resume`'s `thread-store conflict` lock.
 */
export async function deliverViaCodexAppServer(
  options: DeliverViaCodexAppServerOptions,
): Promise<CodexAppServerDeliveryResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const client: CodexAppServerDeliveryClient =
    options.clientFactory !== undefined
      ? options.clientFactory()
      : new CodexDaemonClient(
          'codex',
          ['app-server', 'proxy'],
          options.remoteUrl ?? '',
          timeoutMs,
          {
            env: options.env,
            sockPath: options.sockPath,
            requestTimeoutMs: timeoutMs,
          },
        );

  try {
    await client.connect();
    await client.resumeThread(options.sessionId, { light: true });
    const adapter = new CodexAppServerAdapter(client, options.sessionId, () =>
      client.currentTurnId(),
    );
    const delivery = {
      version: 1 as const,
      type: 'deliver' as const,
      messageId: options.messageId,
      recipientAgentId: options.recipientAgentId,
      senderAgentId: options.senderAgentId ?? 'concord-wake',
      content: options.prompt,
      expectsReply: true,
    };

    if (adapter.isBusy()) {
      try {
        const receipt = await adapter.steer(delivery);
        return { delivered: true, mode: 'steer', receipt };
      } catch (steerError) {
        // Active turn may have finished between `thread/resume` and `turn/steer`.
        try {
          const receipt = await adapter.inject(delivery);
          return { delivered: true, mode: 'inject', receipt };
        } catch {
          throw steerError;
        }
      }
    }

    try {
      const receipt = await adapter.inject(delivery);
      return { delivered: true, mode: 'inject', receipt };
    } catch (injectError) {
      // A turn may have started concurrently right before `turn/start` (possibly without a prior notification).
      if (!adapter.isBusy() && client.refreshActiveTurn !== undefined) {
        await client.refreshActiveTurn(options.sessionId);
      }
      if (adapter.isBusy()) {
        const receipt = await adapter.steer(delivery);
        return { delivered: true, mode: 'steer', receipt };
      }
      throw injectError;
    }
  } finally {
    client.close();
  }
}

export type CodexAppServerWakeAttempt =
  | {
      readonly delivered: true;
      readonly mode: 'steer' | 'inject';
      readonly receipt: string | undefined;
      readonly codexHome?: string | undefined;
    }
  | { readonly delivered: false; readonly reason: string };

/**
 * Attempt live delivery through Codex's managed app-server (`remoteUrl` or
 * `$CODEX_HOME/app-server-control/app-server-control.sock`) when
 * `codex exec resume` hits an active-writer conflict.
 */
export async function attemptCodexAppServerWake(options: {
  readonly sessionId: string;
  readonly recipientAgentId: string;
  readonly prompt: string;
  readonly messageId: string;
  readonly remoteUrl?: string | undefined;
  readonly activeCodexHome?: string | undefined;
  readonly buildEnv: (codexHome: string | undefined) => NodeJS.ProcessEnv;
  readonly homeDir?: string | undefined;
}): Promise<CodexAppServerWakeAttempt> {
  const remoteUrl = options.remoteUrl?.trim();
  const hasRemote = remoteUrl !== undefined && remoteUrl !== '';
  const discovered = hasRemote
    ? undefined
    : findCodexAppServerSocket(options.sessionId, options.activeCodexHome, options.homeDir);
  if (!hasRemote && discovered === undefined) {
    return { delivered: false, reason: 'no_control_socket' };
  }
  const codexHome = discovered?.codexHome ?? options.activeCodexHome;
  try {
    const result = await deliverViaCodexAppServer({
      sessionId: options.sessionId,
      recipientAgentId: options.recipientAgentId,
      prompt: options.prompt,
      messageId: options.messageId,
      remoteUrl: hasRemote ? remoteUrl : undefined,
      sockPath: discovered?.sockPath,
      env: options.buildEnv(codexHome),
    });
    return { delivered: true, mode: result.mode, receipt: result.receipt, codexHome };
  } catch (error) {
    return {
      delivered: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Extract Concord `agent_id` from a `PostToolUse` / `Stop` hook payload (and
 * optionally Codex rollout transcript), binding or rebinding `(provider, sessionId)`
 * so custom-named sessions never fall into split-brain identity.
 */
export function reconcileHookToolIdentity(options: {
  readonly repoRoot: string;
  readonly provider: WakeProvider;
  readonly sessionId: string;
  readonly rawPayload: string;
  readonly registerAgent: (agentId: string) => void;
}): { readonly binding: string | undefined; readonly skipDrain: boolean } {
  const { repoRoot, provider, sessionId, rawPayload, registerAgent } = options;
  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const optOutPath = optOutFileFor(repoRoot, provider, sessionId);
  const isOptedOut = existsSync(optOutPath);
  let binding = sessionIdentityBinding(repoRoot, provider, sessionId);

  const discovered = extractConcordToolIdentity(rawPayload, {
    allowTranscript: !isOptedOut,
    maxTranscriptScanBytes:
      binding === undefined ? TRANSCRIPT_MAX_SCAN_BYTES : TRANSCRIPT_CHUNK_BYTES,
  });
  if (discovered.leftConcord === true) {
    if (discovered.source === 'tool_call') {
      writeFileSync(optOutPath, `${new Date().toISOString()}\n`, 'utf8');
    }
    return { binding, skipDrain: true };
  }
  if (discovered.agentId !== undefined && (!isOptedOut || discovered.source === 'tool_call')) {
    if (discovered.source === 'tool_call' && isOptedOut) {
      rmSync(optOutPath, { force: true });
    }
    const derivedDefault = deriveWakeAgentId(provider, sessionId);
    const shouldRebind =
      binding !== undefined &&
      binding !== discovered.agentId &&
      (binding === derivedDefault || provider !== 'deepseek');
    if (binding === undefined || shouldRebind) {
      try {
        const nextBound = sessionIdentityBinding(repoRoot, provider, sessionId, discovered.agentId, {
          rebind: shouldRebind,
        });
        if (nextBound !== undefined) {
          binding = nextBound;
          writeFileSync(markerPath, `${binding}\n`, 'utf8');
          registerAgent(binding);
        }
      } catch {
        // Another session already owns this agent_id; keep existing binding untouched.
      }
    }
  }
  return { binding, skipDrain: false };
}
