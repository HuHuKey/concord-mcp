import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

let cachedMcpClient = null
async function loadMcpClient() {
  if (cachedMcpClient) return cachedMcpClient
  const dshProfileDir = process.env.DSH_PROFILE_DIR?.trim()
  const candidates = [
    ...(dshProfileDir
      ? [join(dshProfileDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js')]
      : []),
    join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'),
    join(homedir(), '.dsh', 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedMcpClient = await import(pathToFileURL(p).href)
      return cachedMcpClient
    }
  }
  const req = createRequire(join(process.cwd(), 'package.json'))
  cachedMcpClient = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-mcp-client')).href)
  return cachedMcpClient
}

const execFileAsync = promisify(execFile)

export const name = 'dsh-concord-hooks'

const DEFAULT_CONCORD = '/home/hqj/miniconda3/bin/concord'
const DEFAULT_CONCORD_MCP = '/home/hqj/miniconda3/bin/concord-mcp'

export function buildMcpClientConfig({
  concordBin = DEFAULT_CONCORD,
  concordMcpBin = DEFAULT_CONCORD_MCP,
  cwd,
  repoRoot,
  mcpRepoRootEnv,
  sessionId,
}) {
  return {
    serverName: 'concord',
    transport: 'stdio',
    command: concordMcpBin,
    args: [],
    cwd: cwd || repoRoot,
    env: {
      CONCORD_AGENT_KIND: 'deepseek',
      CONCORD_REPO_ROOT: mcpRepoRootEnv || repoRoot,
      CONCORD_DSH_SESSION_ID: sessionId,
      PATH: enrichedPath(process.env.PATH, concordBin),
    },
    startupTimeoutMs: 15_000,
    failOnStartupError: false,
    reconnect: {
      enabled: true,
      initialDelayMs: 500,
      maxDelayMs: 30_000,
      maxAttempts: 10,
    },
  }
}

function canonicalDir(dir) {
  const abs = resolve(dir)
  try {
    return existsSync(abs) ? realpathSync(abs) : abs
  } catch {
    return abs
  }
}

export function isProfileDir(dir, home = homedir(), env = process.env) {
  if (!dir) return true
  const normalized = canonicalDir(dir)
  const prefixes = [canonicalDir(join(home, '.dsh', 'profiles'))]
  const dshHome = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (dshHome) {
    const expanded =
      dshHome === '~'
        ? resolve(home)
        : dshHome.startsWith('~/') || dshHome.startsWith('~\\')
          ? resolve(home, dshHome.slice(2))
          : resolve(dshHome)
    prefixes.push(canonicalDir(join(expanded, 'profiles')))
  }
  return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

export function enrichedPath(basePath = process.env.PATH || '', concordBin = DEFAULT_CONCORD, home = homedir()) {
  const extra = [
    join(home, '.local', 'bin'),
    dirname(concordBin),
    dirname(process.execPath),
  ].filter(Boolean)
  const parts = [...String(basePath).split(delimiter).filter(Boolean), ...extra]
  return [...new Set(parts)].join(delimiter)
}

export function resolveCwd(agent, config = {}) {
  const raw =
    agent?.session?.projections?.values?.workingDirectory ||
    agent?.session?.header?.cwd ||
    agent?.session?.meta?.cwd ||
    agent?.session?.cwd ||
    agent?.session?.metadata?.cwd ||
    agent?.cwd ||
    agent?.workingDirectory ||
    agent?.workspace?.path ||
    ''
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed) return canonicalDir(trimmed)
  // Only fall back to an explicitly configured defaultRepo if the session truly has no cwd.
  const fallback = typeof config.defaultRepo === 'string' ? config.defaultRepo.trim() : ''
  return fallback && !isProfileDir(fallback) ? canonicalDir(fallback) : ''
}

function linkedWorktreePrimaryRoot(checkoutRoot) {
  const gitEntry = join(checkoutRoot, '.git')
  try {
    if (!existsSync(gitEntry) || !statSync(gitEntry).isFile()) return null
    const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(gitEntry, 'utf8').trim())
    const gitDirValue = pointer?.[1]?.trim()
    if (!gitDirValue) return null
    const gitDir = resolve(checkoutRoot, gitDirValue)
    const commonDirFile = join(gitDir, 'commondir')
    if (!existsSync(commonDirFile)) return null
    const commonDirValue = readFileSync(commonDirFile, 'utf8').trim()
    if (!commonDirValue) return null
    const commonDir = resolve(gitDir, commonDirValue)
    if (basename(commonDir) === '.git') {
      return canonicalDir(dirname(commonDir))
    }
  } catch {
    // ignore malformed worktree metadata
  }
  return null
}

/**
 * If `startDir` is inside a linked git worktree whose primary repo is `repoRoot`,
 * return that worktree's checkout root so `concord-mcp` resolves the primary store
 * while preserving the worktree checkout path for relative paths and branch checks.
 */
export function resolveMcpRepoRootEnv(startDir, repoRoot, home = homedir()) {
  if (!startDir || !repoRoot) return repoRoot
  const normalizedHome = canonicalDir(home)
  let dir = canonicalDir(startDir)
  for (;;) {
    if (isProfileDir(dir, home) || dir === normalizedHome) break
    if (existsSync(join(dir, '.git'))) {
      const primary = linkedWorktreePrimaryRoot(dir)
      if (primary && primary === canonicalDir(repoRoot)) {
        return dir
      }
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return repoRoot
}

/**
 * Synchronously locate the owning Concord store root for `startDir`:
 * 1. Check `startDir` itself for `.concord/concord.db`
 * 2. Follow linked git worktree `.git` -> `commondir` -> primary repo `.concord/concord.db`
 * 3. Walk ancestors up to (but excluding) `$HOME` and `/`
 */
export function findLocalConcordRoot(startDir, home = homedir()) {
  if (!startDir || isProfileDir(startDir, home)) return null
  const normalizedHome = canonicalDir(home)
  let dir = canonicalDir(startDir)
  for (;;) {
    if (isProfileDir(dir, home) || dir === normalizedHome) return null
    if (existsSync(join(dir, '.concord', 'concord.db'))) {
      return dir
    }
    if (existsSync(join(dir, '.git'))) {
      const primary = linkedWorktreePrimaryRoot(dir)
      if (primary && !isProfileDir(primary, home) && existsSync(join(primary, '.concord', 'concord.db'))) {
        return primary
      }
    }
    const parent = dirname(dir)
    if (parent === dir || parent === normalizedHome) break
    dir = parent
  }
  return null
}

function safeFilePart(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
}

/** Fast local check (<0.1ms) for whether this session's detached wake watcher PID is alive. */
export function isLocalWatcherAlive(repoRoot, sessionId, provider = 'deepseek') {
  if (!repoRoot || !sessionId) return false
  const pidPath = join(repoRoot, '.concord', 'wake', `${provider}-${safeFilePart(sessionId)}.pid`)
  if (!existsSync(pidPath)) return false
  try {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function makeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-concord-hooks' },
  }
}

async function runCmd(bin, args, cwd, stdinText = '', extraEnv = {}, logger = null) {
  try {
    const env = {
      ...process.env,
      PATH: enrichedPath(process.env.PATH, bin),
      CONCORD_AGENT_KIND: 'deepseek',
      ...extraEnv,
    }
    if (!extraEnv.CONCORD_REPO_ROOT) {
      delete env.CONCORD_REPO_ROOT
    }
    const child = execFileAsync(bin, args, {
      cwd,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
      env,
    })
    if (child.child?.stdin) {
      if (stdinText) child.child.stdin.write(stdinText)
      child.child.stdin.end()
    }
    const { stdout } = await child
    return (stdout || '').trim()
  } catch (err) {
    logger?.warn?.(`[dsh-concord-hooks] ${bin} ${args.join(' ')} failed in ${cwd}: ${err?.message || String(err)}`)
    return ''
  }
}

export async function resolveConcordRepoRoot(concordBin, cwd) {
  if (!cwd || isProfileDir(cwd)) return null
  const localRoot = findLocalConcordRoot(cwd)
  if (localRoot) return localRoot
  // Fallback to `concord inbox status` for global-mode / cloud-linked workspaces.
  // Strip any inherited CONCORD_REPO_ROOT so status strictly inspects `cwd`.
  try {
    const env = { ...process.env, PATH: enrichedPath(process.env.PATH, concordBin) }
    delete env.CONCORD_REPO_ROOT
    await execFileAsync(concordBin, ['inbox', 'status'], { cwd, timeout: 8000, env })
    return cwd
  } catch {
    return null
  }
}

const LEAVE_RE = /(\b(?:leave|exit|quit)\s+concord\b|退出\s*concord|离开\s*concord)/i
const JOIN_RE = /\bconcord\b/i

function extractTextFromMessages(messages, { includeHookMessages = false } = {}) {
  if (!Array.isArray(messages)) return ''
  return messages
    .filter((m) => includeHookMessages || m?.source?.kind !== 'dsh-concord-hooks')
    .flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

async function stopWatcher(concordBin, repoRoot, sessionId, logger = null) {
  if (!sessionId || !repoRoot) return
  await runCmd(
    concordBin,
    ['-C', repoRoot, 'wake', 'stop', '--provider', 'deepseek', '--session', sessionId],
    repoRoot,
    '',
    { CONCORD_REPO_ROOT: repoRoot },
    logger,
  )
  const safeSid = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_')
  const legacyPidFile = join(homedir(), '.cache', 'concord-wake', `deepseek-${safeSid}.pid`)
  if (!existsSync(legacyPidFile)) return
  try {
    const pid = Number.parseInt(readFileSync(legacyPidFile, 'utf8').trim(), 10)
    if (Number.isFinite(pid) && pid > 0) {
      process.kill(pid, 'SIGTERM')
    }
  } catch {
    // Ignore already-exited watcher processes.
  }
}

export function apply(ctx, config = {}) {
  const concordBin = config.concordBin || DEFAULT_CONCORD
  const concordMcpBin = config.concordMcpBin || DEFAULT_CONCORD_MCP
  const logger = ctx?.logger ?? null
  const startedWatchers = new Set()
  const mountedMcpSessions = new Map()
  const mountingMcpSessions = new Map()
  const restrictedToolsBySession = new Map()
  const pendingInjectedPrompts = new Map()

  /**
   * Prevent a non-Concord session from accidentally invoking a leaked global
   * root `mcp__concord__*` tool (e.g. from `~/.dsh/cordis.patch.yml` bound to
   * `~/.dsh/profiles/web`). Deduplicated per session + tool name so late-loaded
   * global tools are caught on `agent/pre-step` without stacking filters.
   */
  function restrictLeakedGlobalConcordTools(agent, sessionId) {
    try {
      const tools = agent?.ctx?.tools
      if (!tools || typeof tools.restrict !== 'function' || typeof tools.view !== 'function') return
      const view = tools.view(agent)
      const restrictable = view?.restrictableNames
      if (!restrictable) return
      const alreadyDenied = restrictedToolsBySession.get(sessionId) ?? new Set()
      const leaked = [...restrictable].filter(
        (toolName) => String(toolName).startsWith('mcp__concord__') && !alreadyDenied.has(toolName),
      )
      if (leaked.length > 0) {
        tools.restrict({ deny: leaked })
        for (const t of leaked) alreadyDenied.add(t)
        restrictedToolsBySession.set(sessionId, alreadyDenied)
      }
    } catch (err) {
      logger?.warn?.(`[dsh-concord-hooks] failed to restrict global concord tools: ${err?.message || String(err)}`)
    }
  }

  function recordInjectedPrompt(sessionId, text) {
    if (!sessionId || !text) return
    const list = pendingInjectedPrompts.get(sessionId) ?? []
    list.push(text)
    pendingInjectedPrompts.set(sessionId, list)
  }

  function consumePendingInjectedPrompts(sessionId) {
    const list = pendingInjectedPrompts.get(sessionId)
    if (!list || list.length === 0) return ''
    pendingInjectedPrompts.delete(sessionId)
    return list.join('\n')
  }

  async function ensureConcordMcp(agent, knownRepoRoot = undefined) {
    const sessionId = agent?.session?.id
    if (!sessionId || !agent?.ctx?.plugin) return null
    const cwd = resolveCwd(agent, config)
    const repoRoot =
      knownRepoRoot !== undefined ? knownRepoRoot : await resolveConcordRepoRoot(concordBin, cwd, logger)
    if (!repoRoot) {
      restrictLeakedGlobalConcordTools(agent, sessionId)
      return null
    }
    const existing = mountedMcpSessions.get(sessionId)
    if (existing && existing.repoRoot === repoRoot) return repoRoot
    // Deduplicate concurrent mounts between `agent/created`, `apply()`, and `agent/pre-step`.
    const inFlight = mountingMcpSessions.get(sessionId)
    if (inFlight) return inFlight

    const mcpRepoRootEnv = resolveMcpRepoRootEnv(cwd, repoRoot)
    const mountPromise = (async () => {
      try {
        const mcpClient = await loadMcpClient()
        await agent.ctx.plugin(
          mcpClient,
          buildMcpClientConfig({
            concordBin,
            concordMcpBin,
            cwd,
            repoRoot,
            mcpRepoRootEnv,
            sessionId,
          }),
        )
        mountedMcpSessions.set(sessionId, { repoRoot, cwd: cwd || repoRoot })
        return repoRoot
      } catch (err) {
        logger?.warn?.(
          `[dsh-concord-hooks] failed to mount per-session concord-mcp for ${sessionId} (cwd=${cwd}, repo=${repoRoot}): ${err?.message || String(err)}`,
        )
        return null
      } finally {
        mountingMcpSessions.delete(sessionId)
      }
    })()

    mountingMcpSessions.set(sessionId, mountPromise)
    return mountPromise
  }

  /** Ensure a bound/opted-in session has a live wake watcher; zero subprocess cost when PID is alive. */
  async function ensureBoundWatcher(repoRoot, cwd, sessionId) {
    if (!repoRoot || !sessionId) return
    if (isLocalWatcherAlive(repoRoot, sessionId)) {
      startedWatchers.add(sessionId)
      return
    }
    const out = await runCmd(
      concordBin,
      [
        '-C',
        repoRoot,
        'wake',
        'ensure',
        '--provider',
        'deepseek',
        '--session',
        sessionId,
        '--cwd',
        cwd || repoRoot,
        '--only-if-bound',
      ],
      repoRoot,
      '',
      { CONCORD_REPO_ROOT: repoRoot },
      logger,
    )
    if (out) {
      try {
        const parsed = JSON.parse(out)
        if (parsed?.ensured === true) {
          startedWatchers.add(sessionId)
        }
      } catch {
        // ignore non-JSON output from older/mocked concord binaries
      }
    }
  }

  // Adopt already-live agents when this plugin hot-reloads so they never fall back to root MCP.
  try {
    const liveAgents = typeof ctx?.agents?.values === 'function'
      ? [...ctx.agents.values()]
      : typeof ctx?.agents?.list === 'function'
        ? ctx.agents.list()
        : []
    for (const agent of liveAgents) {
      void ensureConcordMcp(agent)
    }
  } catch {
    // ignore if ctx.agents is not enumerable in this DSH version
  }

  ctx.on('agent/created', async ({ agent }) => {
    await ensureConcordMcp(agent)
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const cwd = resolveCwd(agent, config)
    const sessionId = agent?.session?.id
    const repoRoot = sessionId ? await resolveConcordRepoRoot(concordBin, cwd, logger) : null
    if (!sessionId || !repoRoot) {
      if (sessionId) restrictLeakedGlobalConcordTools(agent, sessionId)
      return next()
    }

    if (!mountedMcpSessions.has(sessionId)) {
      await ensureConcordMcp(agent, repoRoot)
    }

    const userText = extractTextFromMessages(messages, { includeHookMessages: false })
    const stepPromptText = extractTextFromMessages(messages, { includeHookMessages: true })
    const prevInjected = consumePendingInjectedPrompts(sessionId)
    const promptEvidence = [prevInjected, stepPromptText].filter(Boolean).join('\n')
    const repoEnv = { CONCORD_REPO_ROOT: repoRoot }
    const injectedMessages = []

    // Opt-out: user explicitly asks to leave/exit Concord.
    if (LEAVE_RE.test(userText)) {
      startedWatchers.delete(sessionId)
      pendingInjectedPrompts.delete(sessionId)
      await stopWatcher(concordBin, repoRoot, sessionId, logger)
      return next()
    }

    // Opt-in: join Concord when the user mentions `concord` in this session.
    if (!startedWatchers.has(sessionId) && JOIN_RE.test(userText)) {
      const payload = JSON.stringify({ session_id: sessionId, cwd: cwd || repoRoot, prompt: userText })
      const regOut = await runCmd(
        concordBin,
        ['wake', 'hook-prompt-submit', '--provider', 'deepseek'],
        repoRoot,
        payload,
        repoEnv,
        logger,
      )
      if (regOut) {
        startedWatchers.add(sessionId)
        injectedMessages.push(makeMessage(regOut))
      }
    }

    // Per-agent persistent rule sync (zero output when already synced or unbound).
    const rulePayload = JSON.stringify({ session_id: sessionId, cwd: cwd || repoRoot })
    const ruleOut = await runCmd(
      concordBin,
      ['rule', 'inject', '--provider', 'deepseek', '--trigger', 'pre_prompt', '--format', 'plain'],
      repoRoot,
      rulePayload,
      repoEnv,
      logger,
    )
    if (ruleOut) {
      injectedMessages.push(makeMessage(ruleOut))
    }

    // Drain FIRST (with read-receipt evidence) so any pending messages enter this active step
    // before a freshly spawned wake watcher can race to claim them.
    const drainPayload = JSON.stringify({
      session_id: sessionId,
      cwd: cwd || repoRoot,
      ...(promptEvidence ? { prompt: promptEvidence } : {}),
    })
    const out = await runCmd(
      concordBin,
      [
        'inbox',
        'drain',
        '--from-hook',
        '--provider',
        'deepseek',
        '--format',
        'post-tool-use',
        ...(!startedWatchers.has(sessionId) ? ['--if-session-bound'] : []),
      ],
      repoRoot,
      drainPayload,
      repoEnv,
      logger,
    )
    if (out) {
      recordInjectedPrompt(sessionId, out)
      injectedMessages.push(makeMessage(out))
    }

    // Self-heal wake watcher AFTER draining if PID is dead or session just bound via start_work.
    await ensureBoundWatcher(repoRoot, cwd, sessionId)

    const decision = await next()
    if (injectedMessages.length > 0) {
      if (decision && decision.kind === 'enter' && Array.isArray(decision.messages)) {
        return {
          ...decision,
          messages: [...decision.messages, ...injectedMessages],
        }
      }
      for (const msg of injectedMessages) {
        agent.inject(msg)
      }
    }
    return decision
  })

  ctx.on('agent/disposed', ({ agent }) => {
    // Do NOT kill the background wake watcher on `agent/disposed`: DSH emits
    // `agent/disposed` during idle memory eviction and hot reloads, which is
    // precisely when the wake watcher must stay alive to wake the session back up!
    // Explicit opt-out via LEAVE_RE ("退出 concord") still stops the watcher.
    const sessionId = agent?.session?.id
    if (sessionId) {
      startedWatchers.delete(sessionId)
      mountedMcpSessions.delete(sessionId)
      mountingMcpSessions.delete(sessionId)
      restrictedToolsBySession.delete(sessionId)
      pendingInjectedPrompts.delete(sessionId)
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const sessionId = agent?.session?.id
    if (!sessionId) return

    const cwd = resolveCwd(agent, config)
    const repoRoot = await resolveConcordRepoRoot(concordBin, cwd, logger)
    if (!repoRoot) return

    const prevInjected = consumePendingInjectedPrompts(sessionId)
    const payload = JSON.stringify({
      session_id: sessionId,
      cwd: cwd || repoRoot,
      ...(prevInjected ? { prompt: prevInjected } : {}),
    })
    const out = await runCmd(
      concordBin,
      [
        'inbox',
        'drain',
        '--from-hook',
        '--provider',
        'deepseek',
        '--format',
        'stop',
        ...(!startedWatchers.has(sessionId) ? ['--if-session-bound'] : []),
      ],
      repoRoot,
      payload,
      { CONCORD_REPO_ROOT: repoRoot },
      logger,
    )
    if (out) {
      recordInjectedPrompt(sessionId, out)
      agent.steer(makeMessage(out))
    }

    // Guarantee any session that bound via `start_work` during this turn (even on its
    // final step!) or lost its watcher mid-turn leaves with a live wake watcher.
    await ensureBoundWatcher(repoRoot, cwd, sessionId)
  })
}
