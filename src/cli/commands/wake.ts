import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Command } from '@commander-js/extra-typings';
import { z } from 'zod';

import { openRepositories } from '../../db/index.js';
import { runRuleInject } from './rule.js';
import { resolveStore } from '../../workspaces/store.js';
import { isSubagentHook, observeHookEvent, parseObservedHook } from './inbox-observe.js';
import {
  deliverCodexWake,
  extractPromptAgentIdHint,
  reconcileHookToolIdentity,
} from './wake-codex.js';
import {
  buildResumeCommand,
  buildWakeChildEnv,
  buildWakePrompt,
  classifyWakeFailure,
  concordBinArgs,
  DEFAULT_WAKE_TIMEOUT_MS,
  deriveWakeAgentId,
  extractAllMonitorMessageIds,
  extractMonitorMessageIds,
  findCodexHomeForSession,
  findConcordRepo,
  heartbeatWakeReceiver,
  LEAVE_PATTERN,
  logFileFor,
  markerFileFor,
  markWakeMessagesRead,
  optOutFileFor,
  parseWakeProvider,
  pidFileFor,
  readLivePid,
  readWakeMeta,
  requeueFailedWakeMessages,
  resolveWakeDeliveryMode,
  resolveWakeDeliveryPreference,
  resolveWakeTimeoutMs,
  resumeHintFor,
  runResumeAsync,
  runWatchOnceAsync,
  sessionIdentityBinding,
  shouldAutoJoinConcord,
  sleepInterruptible,
  stopWatcher,
  terminateWatcherPid,
  wakeExecutablePath,
  writeWakeMeta,
  type WakeDeliveryMode,
  type WakeDeliveryPreference,
  type WakeFailureInfo,
  type WakeProvider,
} from './wake-helpers.js';

export {
  attemptCodexAppServerWake,
  buildCodexQueueCommand,
  CODEX_QUEUE_MAX_MESSAGE_BYTES,
  codexAppServerSocketForHome,
  deliverCodexWake,
  deliverViaCodexAppServer,
  extractConcordIdentityFromTranscript,
  extractConcordToolIdentity,
  extractPromptAgentIdHint,
  findCodexAppServerSocket,
  hasCodexActiveWriterLock,
  isCodexQueuePromptTooLarge,
  reconcileHookToolIdentity,
  shouldPreferCodexAppServerWake,
  type CodexWakeDeliveryOptions,
  type CodexWakeDeliveryResult,
} from './wake-codex.js';
export {
  buildResumeCommand,
  buildWakeChildEnv,
  buildWakePrompt,
  classifyWakeFailure,
  DEFAULT_WAKE_TIMEOUT_MS,
  deriveWakeAgentId,
  extractAllMonitorMessageIds,
  extractErrorSnippet,
  extractMonitorMessageIds,
  findCodexHomeForSession,
  findConcordRepo,
  heartbeatWakeReceiver,
  markWakeMessagesRead,
  requeueFailedWakeMessages,
  resolveDeepseekWakeMode,
  resolveWakeDeliveryMode,
  resolveWakeDeliveryPreference,
  resolveWakeTimeoutMs,
  sessionIdentityBinding,
  shouldAutoJoinConcord,
  stopWatcher,
  stopWatchersForAgent,
  WAKE_DELIVERY_MODES,
  WAKE_DELIVERY_PREFERENCES,
  WAKE_PROVIDERS,
  wakeExecutablePath,
  type ResumeCommandOptions,
  type ResumeCommandSpec,
  type WakeDeliveryMode,
  type WakeDeliveryPreference,
  type WakeFailureInfo,
  type WakeProvider,
  type WakeSessionMeta,
} from './wake-helpers.js';

/** Generous stdout/stderr buffer so long coding/test runs don't fail with ENOBUFS. */
const WAKE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const WAKE_FAILURE_NOTICE_PREFIX = '【系统通知：后台执行';

const hookPayloadSchema = z
  .object({
    session_id: z.string().optional(),
    sessionId: z.string().optional(),
    cwd: z.string().optional(),
    prompt: z.string().optional(),
    user_prompt: z.string().optional(),
    message: z.string().optional(),
  })
  .loose();

type HookPayload = z.infer<typeof hookPayloadSchema>;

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
  const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
  if (!existsSync(store.databasePath)) return;

  const messageIds = extractMonitorMessageIds(monitorOutput);
  if (messageIds.length === 0) return;

  const repos = openRepositories(store.databasePath, store.project);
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
    PATH: wakeExecutablePath(),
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
  const combined = `${result.stdout}\n${result.stderr}`;
  const exactMatch = /agent `([^`]+)`/u.exec(combined);
  if (exactMatch?.[1] !== undefined && exactMatch[1].trim() !== '') {
    return exactMatch[1].trim();
  }
  const fallbackMatch = new RegExp(`${provider}:[a-zA-Z0-9._-]+`, 'u').exec(combined);
  return fallbackMatch?.[0] ?? agentId;
}

function spawnDetachedWatcher(
  repoRoot: string,
  provider: WakeProvider,
  sessionId: string,
  agentId: string,
  sessionCwd?: string,
): number | undefined {
  const pidPath = pidFileFor(repoRoot, provider, sessionId);
  const meta = readWakeMeta(repoRoot, provider, sessionId);
  const existingPid = readLivePid(pidPath);
  if (existingPid !== undefined) {
    if (meta.agentId === undefined || meta.agentId === agentId) {
      return existingPid;
    }
    terminateWatcherPid(existingPid);
    rmSync(pidPath, { force: true });
  }
  const envCodexHome = process.env['CODEX_HOME']?.trim();
  const codexHome =
    provider === 'codex'
      ? envCodexHome !== undefined && envCodexHome !== ''
        ? envCodexHome
        : meta.codexHome
      : undefined;
  writeWakeMeta(repoRoot, provider, sessionId, {
    agentId,
    ...(sessionCwd !== undefined && sessionCwd !== '' ? { cwd: sessionCwd } : {}),
    ...(codexHome !== undefined && codexHome !== '' ? { codexHome } : {}),
  });
  const logPath = logFileFor(repoRoot, provider, sessionId);
  const logFd = openSync(logPath, 'a');
  const { command, prefix } = concordBinArgs();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: wakeExecutablePath(),
    CONCORD_AGENT_ID: agentId,
    CONCORD_AGENT_KIND: provider,
    CONCORD_REPO_ROOT: repoRoot,
  };
  if (provider === 'codex') {
    delete childEnv['CODEX_THREAD_ID'];
    delete childEnv['CODEX_SESSION_ID'];
    delete childEnv['CODEX_TOOL_CALL_ID'];
    delete childEnv['CODEX_CI'];
    if (codexHome !== undefined && codexHome !== '') childEnv['CODEX_HOME'] = codexHome;
  }
  try {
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
        env: childEnv,
      },
    );
    if (child.pid !== undefined) {
      writeFileSync(pidPath, `${String(child.pid)}\n`, 'utf8');
    }
    child.unref();
    return child.pid;
  } finally {
    closeSync(logFd);
  }
}

async function runWakeWatch(options: {
  provider: WakeProvider;
  session: string;
  repoRoot: string;
  agentId?: string | undefined;
  intervalMs: number;
  maxIdleSeconds: number;
  wakeTimeoutMs: number;
  deliveryPreference: WakeDeliveryPreference;
}): Promise<void> {
  const {
    provider,
    session,
    repoRoot,
    intervalMs,
    maxIdleSeconds,
    wakeTimeoutMs,
    deliveryPreference,
  } = options;
  const storePath = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot })
    .databasePath;
  if (!existsSync(storePath)) {
    process.stderr.write(`[concord-wake] Concord store missing at ${storePath}; exiting.\n`);
    return;
  }
  const pidPath = pidFileFor(repoRoot, provider, session);
  const meta = readWakeMeta(repoRoot, provider, session);
  const existingPid = readLivePid(pidPath);
  if (existingPid !== undefined && existingPid !== process.pid) {
    if (
      options.agentId !== undefined &&
      meta.agentId !== undefined &&
      meta.agentId !== options.agentId
    ) {
      terminateWatcherPid(existingPid);
      rmSync(pidPath, { force: true });
    } else {
      process.stderr.write(
        `[concord-wake] Watcher already running for ${provider}:${session} (pid=${String(existingPid)})\n`,
      );
      return;
    }
  }

  const existingBinding = sessionIdentityBinding(repoRoot, provider, session);
  const selectedAgent = options.agentId ?? existingBinding ?? deriveWakeAgentId(provider, session);
  sessionIdentityBinding(repoRoot, provider, session, selectedAgent, {
    rebind:
      options.agentId !== undefined &&
      existingBinding !== undefined &&
      existingBinding !== options.agentId,
  });

  writeFileSync(pidPath, `${String(process.pid)}\n`, 'utf8');
  const watchState: {
    stopping: boolean;
    activeWatchChild: ReturnType<typeof spawn> | undefined;
    activeResumeChild: ReturnType<typeof spawn> | undefined;
  } = {
    stopping: false,
    activeWatchChild: undefined,
    activeResumeChild: undefined,
  };
  const cleanup = () => {
    watchState.stopping = true;
    for (const child of [watchState.activeWatchChild, watchState.activeResumeChild]) {
      try {
        child?.kill('SIGTERM');
      } catch {
        // ignore child cleanup error
      }
    }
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
    options.agentId ?? registerSessionWithConcord(repoRoot, provider, session, selectedAgent);

  let activeCodexHome =
    provider === 'codex'
      ? (meta.codexHome ?? process.env['CODEX_HOME']?.trim() ?? findCodexHomeForSession(session))
      : undefined;
  writeWakeMeta(repoRoot, provider, session, {
    agentId: resolvedAgentId,
    ...(activeCodexHome !== undefined && activeCodexHome !== '' ? { codexHome: activeCodexHome } : {}),
  });

  process.stderr.write(
    `[concord-wake] Watching ${resolvedAgentId} (session=${session}, repo=${repoRoot}, pid=${String(process.pid)}, wakeTimeoutMs=${String(wakeTimeoutMs)}, deliveryMode=${deliveryPreference})\n`,
  );

  const { command, prefix } = concordBinArgs();
  let lastActivityAt = Date.now();
  let consecutiveRecoverableFailures = 0;
  let wakeTurnCount = 0;

  const isStopping = (): boolean => watchState.stopping;
  try {
    while (!isStopping()) {
      if (!existsSync(storePath)) {
        process.stderr.write(`[concord-wake] Store removed at ${storePath}; exiting.\n`);
        break;
      }
      if (maxIdleSeconds > 0 && Date.now() - lastActivityAt > maxIdleSeconds * 1000) {
        process.stderr.write(
          `[concord-wake] Idle timeout (${String(maxIdleSeconds)}s) reached for ${resolvedAgentId}; exiting.\n`,
        );
        break;
      }

      const watchResult = await runWatchOnceAsync(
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
          env: {
            ...process.env,
            PATH: wakeExecutablePath(),
            CONCORD_AGENT_ID: resolvedAgentId,
            CONCORD_AGENT_KIND: provider,
            CONCORD_REPO_ROOT: repoRoot,
          },
        },
        (child) => {
          watchState.activeWatchChild = child;
        },
      );

      if (isStopping()) break;

      const output = watchResult.stdout.trim();
      if (watchResult.status === 0 && output.length > 0) {
        lastActivityAt = Date.now();
        const prompt = buildWakePrompt(output, { compact: wakeTurnCount > 0 });
        wakeTurnCount += 1;
        const claimedIds = extractAllMonitorMessageIds(output);
        const latestMeta = readWakeMeta(repoRoot, provider, session);
        const sessionCwd =
          latestMeta.cwd !== undefined &&
          latestMeta.cwd.trim() !== '' &&
          existsSync(latestMeta.cwd)
            ? latestMeta.cwd
            : repoRoot;
        const remoteUrl =
          provider === 'codex' ? process.env['CONCORD_CODEX_APP_SERVER_URL']?.trim() : undefined;
        const effectiveMode: WakeDeliveryMode | undefined =
          provider === 'codex' || provider === 'deepseek'
            ? deliveryPreference === 'auto'
              ? resolveWakeDeliveryMode(repoRoot, claimedIds, 'steer')
              : deliveryPreference
            : undefined;

        const wakeStartedAt = Date.now();
        let shouldMarkRead = false;
        let failure: WakeFailureInfo | undefined;

        if (provider === 'codex') {
          const codexMode: WakeDeliveryMode = effectiveMode ?? 'steer';
          process.stderr.write(
            `[concord-wake] Waking ${resolvedAgentId} via codex (mode=${codexMode}) in ${sessionCwd} (${String(output.length)} chars)\n`,
          );
          const codexResult = await deliverCodexWake({
            sessionId: session,
            sessionCwd,
            recipientAgentId: resolvedAgentId,
            prompt,
            messageId: claimedIds[0] ?? randomUUID(),
            effectiveMode: codexMode,
            explicitQueueRequested: codexMode === 'queue',
            remoteUrl,
            activeCodexHome,
            wakeTimeoutMs,
            isStopping,
            buildEnv: (codexHome) =>
              buildWakeChildEnv({ provider, agentId: resolvedAgentId, repoRoot, codexHome }),
            runCommand: (cmdSpec, codexHomeOverride, timeoutMs) =>
              runResumeAsync(
                cmdSpec.command,
                cmdSpec.args,
                {
                  cwd: sessionCwd,
                  stdin: cmdSpec.stdin,
                  timeoutMs,
                  maxBufferBytes: WAKE_MAX_BUFFER_BYTES,
                  env: buildWakeChildEnv({
                    provider,
                    agentId: resolvedAgentId,
                    repoRoot,
                    codexHome: codexHomeOverride,
                  }),
                },
                (child) => {
                  watchState.activeResumeChild = child;
                },
              ),
          });
          if (isStopping()) break;
          if (
            codexResult.activeCodexHome !== undefined &&
            codexResult.activeCodexHome !== activeCodexHome
          ) {
            activeCodexHome = codexResult.activeCodexHome;
            writeWakeMeta(repoRoot, provider, session, { codexHome: codexResult.activeCodexHome });
          }
          if (codexResult.delivered && codexResult.transport !== 'exec_resume') {
            heartbeatWakeReceiver(repoRoot, resolvedAgentId, Math.max(30_000, intervalMs * 4));
          }
          shouldMarkRead = codexResult.shouldMarkRead;
          failure = codexResult.failure;
        } else {
          const spec = buildResumeCommand(provider, session, sessionCwd, prompt, {
            ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
          });
          process.stderr.write(
            `[concord-wake] Waking ${resolvedAgentId} via ${spec.command}${effectiveMode ? ` (mode=${effectiveMode})` : ''} in ${sessionCwd} (${String(output.length)} chars)\n`,
          );
          const wakeRes = await runResumeAsync(
            spec.command,
            spec.args,
            {
              cwd: sessionCwd,
              stdin: spec.stdin,
              timeoutMs: wakeTimeoutMs,
              maxBufferBytes: WAKE_MAX_BUFFER_BYTES,
              env: buildWakeChildEnv({ provider, agentId: resolvedAgentId, repoRoot }),
            },
            (child) => {
              watchState.activeResumeChild = child;
            },
          );
          if (isStopping()) break;
          failure = classifyWakeFailure(wakeRes, wakeTimeoutMs);
          shouldMarkRead = failure === undefined && provider !== 'deepseek';
        }

        const elapsedMs = Date.now() - wakeStartedAt;
        if (failure !== undefined) {
          process.stderr.write(
            `[concord-wake] Wake command failed (${failure.kind}, elapsed=${String(elapsedMs)}ms): ${failure.summary}\n`,
          );
          if (failure.recoverable) {
            consecutiveRecoverableFailures += 1;
            const requeued = requeueFailedWakeMessages(
              repoRoot,
              resolvedAgentId,
              claimedIds,
              failure.conflict === true ? 'codex_active_writer' : 'wake_transient_failure',
            );
            const backoffMs = Math.min(
              60_000,
              5_000 * 2 ** Math.min(consecutiveRecoverableFailures - 1, 4),
            );
            heartbeatWakeReceiver(repoRoot, resolvedAgentId, backoffMs + 15_000);
            process.stderr.write(
              `[concord-wake] Requeued ${String(requeued)} message(s) after recoverable failure (#${String(consecutiveRecoverableFailures)}); backing off ${String(backoffMs)}ms\n`,
            );
            if (consecutiveRecoverableFailures === 3) {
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
            await sleepInterruptible(backoffMs, isStopping);
          } else {
            consecutiveRecoverableFailures = 0;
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
          consecutiveRecoverableFailures = 0;
          // Synchronous CLIs finish the resumed turn before exiting 0, so record read receipts
          // for any monitor-delivered messages that weren't already marked read by hooks.
          if (shouldMarkRead) {
            markWakeMessagesRead(repoRoot, resolvedAgentId, claimedIds);
          }
        }
      } else {
        await sleepInterruptible(Math.max(1000, intervalMs), isStopping);
      }
    }
  } finally {
    cleanup();
  }
}

function readHookStdin(): { raw: string; parsed: HookPayload } {
  const raw = readFileSync(0, 'utf8');
  if (raw.trim() === '') return { raw, parsed: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    const validated = hookPayloadSchema.safeParse(parsed);
    return { raw, parsed: validated.success ? validated.data : {} };
  } catch {
    return { raw, parsed: {} };
  }
}

function runHookPromptSubmit(provider: WakeProvider): void {
  const { raw, parsed } = readHookStdin();
  if (isSubagentHook(parseObservedHook(raw))) return;
  const sessionId = (parsed.session_id ?? parsed.sessionId ?? '').trim();
  const cwd = (parsed.cwd ?? process.cwd()).trim() || process.cwd();
  const prompt = (parsed.prompt ?? parsed.user_prompt ?? parsed.message ?? '').trim();
  if (!sessionId) return;

  const repoRoot = findConcordRepo(cwd);
  if (repoRoot === undefined) return;

  if (process.env['CONCORD_WAKE_TURN'] === '1') {
    // Still record prompt read receipts during wake turns so monitor-delivered messages turn read immediately.
    const bound = sessionIdentityBinding(repoRoot, provider, sessionId);
    const envWakeAgent = process.env['CONCORD_AGENT_ID']?.trim();
    const wakeAgent =
      envWakeAgent !== undefined && envWakeAgent !== ''
        ? envWakeAgent
        : (bound ?? deriveWakeAgentId(provider, sessionId));
    const store = resolveStore(repoRoot, { ...process.env, CONCORD_REPO_ROOT: repoRoot });
    if (existsSync(store.databasePath) && raw.trim() !== '') {
      const repos = openRepositories(store.databasePath, store.project);
      try {
        observeHookEvent(repos, wakeAgent, raw, provider);
      } catch {
        // non-fatal read receipt observation
      } finally {
        repos.db.close();
      }
    }
    return;
  }

  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const optedIn = existsSync(markerPath);

  if (LEAVE_PATTERN.test(prompt)) {
    stopWatcher(repoRoot, provider, sessionId);
    writeFileSync(
      optOutFileFor(repoRoot, provider, sessionId),
      `${new Date().toISOString()}\n`,
      'utf8',
    );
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

  const existingBinding = sessionIdentityBinding(repoRoot, provider, sessionId);
  const wantsJoin = shouldAutoJoinConcord(prompt);
  if (!wantsJoin && !optedIn && existingBinding === undefined) {
    return;
  }

  const previousIdentity = optedIn ? readFileSync(markerPath, 'utf8').trim() : '';
  const explicitEnvTrimmed = process.env['CONCORD_AGENT_ID']?.trim();
  const explicitEnvId =
    explicitEnvTrimmed !== undefined && explicitEnvTrimmed !== '' ? explicitEnvTrimmed : undefined;
  if (
    provider === 'deepseek' &&
    existingBinding === undefined &&
    previousIdentity === '' &&
    explicitEnvId === undefined &&
    readLivePid(pidFileFor(repoRoot, provider, sessionId)) !== undefined
  ) {
    process.stderr.write(
      'Concord: an existing DSH watcher has no session identity binding; bind its existing agent identity before joining.\n',
    );
    return;
  }
  if (wantsJoin) {
    rmSync(optOutFileFor(repoRoot, provider, sessionId), { force: true });
  }
  const promptHintId = extractPromptAgentIdHint(prompt, provider);
  const derivedDefault = deriveWakeAgentId(provider, sessionId);
  const wantsPromptRebind =
    promptHintId !== undefined &&
    existingBinding === derivedDefault &&
    promptHintId !== existingBinding;
  const candidateId = wantsPromptRebind
    ? promptHintId
    : (existingBinding ??
      explicitEnvId ??
      promptHintId ??
      (previousIdentity !== '' ? previousIdentity : derivedDefault));
  let boundId: string;
  try {
    boundId =
      sessionIdentityBinding(repoRoot, provider, sessionId, candidateId, {
        rebind: wantsPromptRebind,
      }) ?? candidateId;
  } catch {
    const fallbackId = existingBinding ?? derivedDefault;
    boundId = sessionIdentityBinding(repoRoot, provider, sessionId, fallbackId) ?? fallbackId;
  }
  const agentId = registerSessionWithConcord(repoRoot, provider, sessionId, boundId);
  writeFileSync(markerPath, `${agentId}\n`, 'utf8');
  spawnDetachedWatcher(repoRoot, provider, sessionId, agentId, cwd);

  const contextParts: string[] = [];
  if (shouldEmitJoinAdditionalContext(wantsJoin, optedIn, previousIdentity, agentId)) {
    contextParts.push(
      `当前会话已加入 Concord（agent_id=${agentId}，已开启空闲自动唤醒）。` +
        '请统一使用中文进行任务设定、进度汇报与会话交接；明确委派职责后请立即调用 set_alias 设置简短中文职责别名（调度 agent_id 保持不变）。' +
        '若需停止监听，用户发送“退出 concord”即可。',
    );
  }

  const ruleText = runRuleInject({ session: sessionId, agent: agentId, provider, trigger: 'pre_prompt', format: 'plain', cwd: repoRoot, rawStdin: raw }).trim();
  if (ruleText !== '') contextParts.push(ruleText);
  if (contextParts.length > 0) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: contextParts.join('\n\n') } }));
  }
}

export function shouldEmitJoinAdditionalContext(
  wantsJoin: boolean,
  optedIn: boolean,
  previousIdentity: string,
  agentId: string,
): boolean {
  return wantsJoin && !(optedIn && previousIdentity === agentId);
}

function runHookDrain(provider: WakeProvider, format: 'post-tool-use' | 'stop'): void {
  const { raw, parsed } = readHookStdin();
  if (isSubagentHook(parseObservedHook(raw))) return;
  const sessionId = (parsed.session_id ?? parsed.sessionId ?? '').trim();
  const cwd = (parsed.cwd ?? process.cwd()).trim() || process.cwd();
  if (!sessionId) return;

  const repoRoot = findConcordRepo(cwd);
  if (repoRoot === undefined) return;

  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const optOutPath = optOutFileFor(repoRoot, provider, sessionId);
  const { binding, skipDrain } = reconcileHookToolIdentity({
    repoRoot,
    provider,
    sessionId,
    rawPayload: raw,
    registerAgent: (id) => {
      registerSessionWithConcord(repoRoot, provider, sessionId, id);
    },
  });
  if (skipDrain) return;

  if (!existsSync(markerPath) && binding === undefined) return;

  const markerId = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : '';
  const agentId = binding ?? (markerId !== '' ? markerId : deriveWakeAgentId(provider, sessionId));

  // Drain FIRST so any waiting messages reach this active turn cleanly before
  // a freshly spawned background watcher can race to claim them.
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
        PATH: wakeExecutablePath(),
        CONCORD_AGENT_ID: agentId,
        CONCORD_AGENT_KIND: provider,
        CONCORD_REPO_ROOT: repoRoot,
      },
      timeout: 15_000,
    },
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);

  // Auto-heal missing or split-brain watcher for ANY opted-in OR durably bound session AFTER draining.
  const livePid = readLivePid(pidFileFor(repoRoot, provider, sessionId));
  const metaAgentId = readWakeMeta(repoRoot, provider, sessionId).agentId;
  const needsWatcher = livePid === undefined || (metaAgentId !== undefined && metaAgentId !== agentId);
  if (
    process.env['CONCORD_WAKE_TURN'] !== '1' &&
    process.env['CONCORD_NO_AUTO_WATCH'] !== '1' &&
    !existsSync(optOutPath) &&
    (existsSync(markerPath) || binding !== undefined) &&
    needsWatcher
  ) {
    spawnDetachedWatcher(repoRoot, provider, sessionId, agentId, cwd);
  }
}

/** Ensure a bound/opted-in session has a live wake watcher and durable identity binding. */
export function ensureSessionWatcher(options: {
  repoRoot: string;
  provider: WakeProvider;
  sessionId: string;
  agentId?: string | undefined;
  cwd?: string | undefined;
  onlyIfBound?: boolean | undefined;
}): { ensured: boolean; agentId?: string; pid?: number } {
  const { repoRoot, provider, sessionId } = options;
  const markerPath = markerFileFor(repoRoot, provider, sessionId);
  const existingBinding = sessionIdentityBinding(repoRoot, provider, sessionId);
  const markerId = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : '';

  if (options.onlyIfBound === true && existingBinding === undefined && markerId === '') {
    return { ensured: false };
  }

  const resolvedAgentId =
    options.agentId ??
    existingBinding ??
    (markerId !== '' ? markerId : deriveWakeAgentId(provider, sessionId));
  sessionIdentityBinding(repoRoot, provider, sessionId, resolvedAgentId, {
    rebind:
      options.agentId !== undefined &&
      existingBinding !== undefined &&
      existingBinding !== options.agentId,
  });
  rmSync(optOutFileFor(repoRoot, provider, sessionId), { force: true });
  const registeredId = registerSessionWithConcord(repoRoot, provider, sessionId, resolvedAgentId);
  writeFileSync(markerPath, `${registeredId}\n`, 'utf8');
  const pid = spawnDetachedWatcher(repoRoot, provider, sessionId, registeredId, options.cwd);
  return { ensured: pid !== undefined, agentId: registeredId, ...(pid === undefined ? {} : { pid }) };
}

export function registerWakeCommand(program: Command): void {
  const wake = program
    .command('wake')
    .description('背景空闲唤醒与主动加入钩子（支持 codex / codebuddy / qoder / deepseek / zcode）');

  wake
    .command('watch')
    .description('监听 Concord 收件箱并在空闲时自动恢复/唤醒对应 CLI 会话')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek | zcode）')
    .requiredOption('--session <id>', '目标会话 id')
    .option('--agent-id <id>', '显式指定 Concord agent_id（默认按 session 推导）')
    .option('--interval <ms>', '轮询间隔毫秒数', '2000')
    .option('--max-idle <seconds>', '最大空闲自动退出秒数（0 表示不超时）', '28800')
    .option(
      '--wake-timeout <ms>',
      `单轮唤醒执行超时毫秒数（0 表示不限制，默认 ${String(DEFAULT_WAKE_TIMEOUT_MS)}，亦可用 CONCORD_WAKE_TIMEOUT_MS）`,
    )
    .option(
      '--delivery-mode <mode>',
      '活动会话投递模式（auto | steer | queue，默认 auto；Codex 亦可用 CONCORD_CODEX_DELIVERY_MODE）',
    )
    .action(async (options) => {
      const provider = parseWakeProvider(options.provider);
      const repoRoot = findConcordRepo(process.cwd()) ?? resolve(process.cwd());
      const intervalMs = Math.max(500, Number.parseInt(options.interval, 10) || 2000);
      const maxIdleSeconds = Math.max(0, Number.parseInt(options.maxIdle, 10) || 0);
      const wakeTimeoutMs = resolveWakeTimeoutMs(options.wakeTimeout);
      const deliveryPreference = resolveWakeDeliveryPreference(
        options.deliveryMode,
        provider === 'codex' ? process.env['CONCORD_CODEX_DELIVERY_MODE'] : undefined,
      );
      await runWakeWatch({
        provider,
        session: options.session,
        repoRoot,
        agentId: options.agentId,
        intervalMs,
        maxIdleSeconds,
        wakeTimeoutMs,
        deliveryPreference,
      });
    });

  wake
    .command('stop')
    .description('停止指定会话的后台唤醒监听并清除加入标记')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek | zcode）')
    .requiredOption('--session <id>', '目标会话 id')
    .action((options) => {
      const provider = parseWakeProvider(options.provider);
      const repoRoot = findConcordRepo(process.cwd()) ?? resolve(process.cwd());
      const stopped = stopWatcher(repoRoot, provider, options.session);
      process.stdout.write(
        `${JSON.stringify({ stopped, provider, session: options.session, repo: repoRoot })}\n`,
      );
    });

  wake
    .command('ensure')
    .description('幂等确保指定会话已绑定身份且后台唤醒监听正在运行')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek | zcode）')
    .requiredOption('--session <id>', '目标会话 id')
    .option('--agent-id <id>', '显式指定或重绑 Concord agent_id')
    .option('--cwd <dir>', '记录会话真实工作目录（如 git worktree 路径）')
    .option('--only-if-bound', '仅当该会话已绑定身份或已加入时才自愈拉起监听')
    .action((options) => {
      const provider = parseWakeProvider(options.provider);
      const repoRoot = findConcordRepo(process.cwd()) ?? resolve(process.cwd());
      const res = ensureSessionWatcher({
        repoRoot,
        provider,
        sessionId: options.session,
        agentId: options.agentId,
        cwd: options.cwd ?? process.cwd(),
        onlyIfBound: options.onlyIfBound === true,
      });
      process.stdout.write(
        `${JSON.stringify({ ...res, provider, session: options.session, repo: repoRoot })}\n`,
      );
    });

  wake
    .command('hook-prompt-submit')
    .description(
      'UserPromptSubmit 钩子：提及 concord 时主动加入并启动唤醒监听，说“退出 concord”时停止',
    )
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek | zcode）')
    .action((options) => {
      runHookPromptSubmit(parseWakeProvider(options.provider));
    });

  wake
    .command('hook-drain')
    .description('PostToolUse/Stop 钩子：仅对已主动加入 Concord 的会话拉取消息')
    .requiredOption('--provider <name>', '智能体平台（codex | codebuddy | qoder | deepseek | zcode）')
    .requiredOption('--format <format>', '输出格式（post-tool-use | stop）')
    .action((options) => {
      const fmt = options.format === 'stop' ? 'stop' : 'post-tool-use';
      runHookDrain(parseWakeProvider(options.provider), fmt);
    });
}
