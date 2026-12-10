import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

let cachedMcpClient = null
async function loadMcpClient() {
  if (cachedMcpClient) return cachedMcpClient
  const candidates = [
    join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'),
    '/home/hqj/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js',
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
const DEFAULT_PYTHON = '/home/hqj/miniconda3/bin/python3'
const DEFAULT_WAKE_SCRIPT = '/home/hqj/Agent-tools/concord-adapters/concord_wake.py'
const DEFAULT_REPO = '/home/hqj/Agent-tools'

function resolveCwd(agent, config) {
  return (
    agent?.session?.header?.cwd ||
    agent?.session?.meta?.cwd ||
    agent?.session?.cwd ||
    agent?.session?.metadata?.cwd ||
    config.defaultRepo ||
    DEFAULT_REPO
  )
}

function makeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-concord-hooks' },
  }
}

async function runCmd(bin, args, cwd, stdinText = '') {
  try {
    const child = execFileAsync(bin, args, {
      cwd,
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, CONCORD_AGENT_KIND: 'deepseek' },
    })
    if (stdinText && child.child?.stdin) {
      child.child.stdin.write(stdinText)
      child.child.stdin.end()
    }
    const { stdout } = await child
    return (stdout || '').trim()
  } catch {
    return ''
  }
}

async function isConcordRepo(concordBin, cwd) {
  if (!cwd || cwd.startsWith(join(homedir(), '.dsh', 'profiles'))) return false
  try {
    await execFileAsync(concordBin, ['inbox', 'status'], { cwd, timeout: 4000 })
    return true
  } catch {
    return false
  }
}

const LEAVE_RE = /(\b(?:leave|exit|quit)\s+concord\b|退出\s*concord|离开\s*concord)/i
const JOIN_RE = /\bconcord\b/i

function extractUserText(messages) {
  if (!Array.isArray(messages)) return ''
  return messages
    .filter((m) => m?.source?.kind !== 'dsh-concord-hooks')
    .flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

async function stopWatcher(concordBin, cwd, sessionId) {
  if (!sessionId) return
  await runCmd(concordBin, ['wake', 'stop', '--provider', 'deepseek', '--session', sessionId], cwd)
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
  const concordMcpBin = config.concordMcpBin || '/home/hqj/miniconda3/bin/concord-mcp'
  const startedWatchers = new Set()

  ctx.on('agent/created', async ({ agent }) => {
    const cwd = resolveCwd(agent, config)
    if (!(await isConcordRepo(concordBin, cwd))) return

    try {
      const mcpClient = await loadMcpClient()
      await agent.ctx.plugin(mcpClient, {
        serverName: 'concord',
        transport: 'stdio',
        command: concordMcpBin,
        cwd,
        env: {
          CONCORD_AGENT_KIND: 'deepseek',
          CONCORD_REPO_ROOT: cwd,
          CONCORD_DSH_SESSION_ID: agent?.session?.id || '',
        },
        failOnStartupError: false,
      })
    } catch {
      // Never block session creation if MCP startup fails.
    }
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const cwd = resolveCwd(agent, config)
    const sessionId = agent?.session?.id
    if (sessionId && (await isConcordRepo(concordBin, cwd))) {
      const userText = extractUserText(messages)

      // Opt-out: user explicitly asks to leave/exit Concord.
      if (LEAVE_RE.test(userText)) {
        startedWatchers.delete(sessionId)
        await stopWatcher(concordBin, cwd, sessionId)
        return next()
      }

      // Opt-in: only join Concord when the user explicitly mentions `concord` in this session.
      if (!startedWatchers.has(sessionId) && JOIN_RE.test(userText)) {
        startedWatchers.add(sessionId)
        const payload = JSON.stringify({ session_id: sessionId, cwd, prompt: userText })
        const regOut = await runCmd(
          concordBin,
          ['wake', 'hook-prompt-submit', '--provider', 'deepseek'],
          cwd,
          payload,
        )
        if (regOut) {
          agent.inject(makeMessage(regOut))
        }
      }

      if (startedWatchers.has(sessionId)) {
        const payload = JSON.stringify({ session_id: sessionId, cwd })
        const out = await runCmd(
          concordBin,
          ['inbox', 'drain', '--from-hook', '--provider', 'deepseek', '--format', 'post-tool-use'],
          cwd,
          payload,
        )
        if (out) {
          agent.inject(makeMessage(out))
        }
      }
    }
    return next()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.session?.id
    const cwd = resolveCwd(agent, config)
    if (sessionId) {
      startedWatchers.delete(sessionId)
      void stopWatcher(concordBin, cwd, sessionId)
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const sessionId = agent?.session?.id
    if (!sessionId || !startedWatchers.has(sessionId)) return

    const cwd = resolveCwd(agent, config)
    if (!(await isConcordRepo(concordBin, cwd))) return

    const payload = JSON.stringify({ session_id: sessionId, cwd })
    const out = await runCmd(
      concordBin,
      ['inbox', 'drain', '--from-hook', '--provider', 'deepseek', '--format', 'stop'],
      cwd,
      payload,
    )
    if (out) {
      agent.steer(makeMessage(out))
    }
  })
}
