import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  apply,
  buildMcpClientConfig,
  findLocalConcordRoot,
  isLocalWatcherAlive,
  isProfileDir,
  resolveCwd,
  resolveMcpRepoRootEnv,
} from './index.js'

const noop = () => undefined

test('a non-joining mention does not prevent a later explicit Concord join', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-concord-hook-'))
  try {
    const bin = join(dir, 'concord')
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$*" >> calls\n[ "$1 $2" = "inbox status" ] && exit 0\ncat >/dev/null\n', { mode: 0o755 })
    const hooks = {}
    apply({ on: (name, handler) => { hooks[name] = handler } }, { concordBin: bin })
    const agent = { session: { id: 'session-test', header: { cwd: dir } }, inject: noop, steer: noop }
    const step = text => hooks['agent/pre-step']({ agent, messages: [{ content: [{ type: 'text', text }] }] }, noop)
    await step('解释 concord 是什么')
    await step('加入 concord')
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
    assert.equal(calls.split('\n').filter(line => line === 'wake hook-prompt-submit --provider deepseek').length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolves Concord repo root for subdirectories and linked git worktrees, and rejects ~/.dsh/profiles/*', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-concord-worktree-'))
  try {
    const primary = join(base, 'primary-repo')
    const subdir = join(primary, 'packages', 'sub')
    const gitCommon = join(primary, '.git')
    const wtGitDir = join(gitCommon, 'worktrees', 'feat-1')
    const worktree = join(base, 'wt-feat-1')

    mkdirSync(join(primary, '.concord'), { recursive: true })
    writeFileSync(join(primary, '.concord', 'concord.db'), '')
    mkdirSync(subdir, { recursive: true })
    mkdirSync(wtGitDir, { recursive: true })
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, '.git'), `gitdir: ${wtGitDir}\n`)

    assert.equal(findLocalConcordRoot(subdir, '/nonexistent-home'), primary)
    assert.equal(findLocalConcordRoot(worktree, '/nonexistent-home'), primary)

    const profilePath = join(homedir(), '.dsh', 'profiles', 'web')
    assert.equal(isProfileDir(profilePath), true)
    assert.equal(findLocalConcordRoot(profilePath), null)
    assert.equal(isProfileDir('/opt/custom-dsh/profiles/web', '/home/u', { DSH_HOME: '/opt/custom-dsh' }), true)

    // resolveCwd must NOT silently fall back to Agent-tools when session has no cwd and no explicit defaultRepo
    assert.equal(resolveCwd({ session: {} }, {}), '')
    assert.equal(resolveCwd({ session: { header: { cwd: worktree } } }, { defaultRepo: primary }), worktree)
    assert.equal(
      resolveCwd(
        { session: { header: { cwd: primary }, projections: { values: { workingDirectory: worktree } } } },
        {},
      ),
      worktree,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('restricts leaked global mcp__concord__* tools on non-Concord sessions instead of using profile dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-non-concord-'))
  try {
    const bin = join(dir, 'concord')
    writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const hooks = {}
    apply({ on: (name, handler) => { hooks[name] = handler } }, { concordBin: bin })

    let restricted = null
    let pluginCalled = false
    const agent = {
      session: { id: 'session-non-concord', header: { cwd: dir } },
      ctx: {
        async plugin() {
          pluginCalled = true
        },
        tools: {
          view() {
            return {
              restrictableNames: new Set([
                'bash',
                'mcp__concord__start_work',
                'mcp__concord__inspect_work',
              ]),
            }
          },
          restrict(filter) {
            restricted = filter
          },
        },
      },
    }

    await hooks['agent/created']({ agent })
    assert.equal(pluginCalled, false)
    assert.deepEqual(restricted, {
      deny: ['mcp__concord__start_work', 'mcp__concord__inspect_work'],
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent/disposed does NOT kill wake watcher, while pre-step forwards prompt read-receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-concord-lifecycle-'))
  try {
    mkdirSync(join(dir, '.concord'), { recursive: true })
    writeFileSync(join(dir, '.concord', 'concord.db'), '')
    const bin = join(dir, 'concord')
    const logPath = join(dir, 'invocations.log')
    const stdinLog = join(dir, 'stdin.log')
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf "%s\\n" "$*" >> "${logPath}"\ncat >> "${stdinLog}"\nprintf "\\n---\\n" >> "${stdinLog}"\n`,
      { mode: 0o755 },
    )
    const hooks = {}
    apply({ on: (name, handler) => { hooks[name] = handler } }, { concordBin: bin })
    const agent = { session: { id: 'session-idle', header: { cwd: dir } }, inject: noop, steer: noop }

    await hooks['agent/pre-step'](
      {
        agent,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: '[concord from codex:a1 id=msg-read-1] 请继续' }],
          },
        ],
      },
      noop,
    )
    hooks['agent/disposed']({ agent })

    const calls = readFileSync(logPath, 'utf8')
    assert.equal(calls.includes('wake stop'), false, 'agent/disposed must not kill wake watcher')
    assert.equal(calls.includes('wake ensure'), true, 'pre-step should auto-heal bound watcher')
    const stdinCaptured = readFileSync(stdinLog, 'utf8')
    assert.equal(stdinCaptured.includes('msg-read-1'), true, 'drain payload must carry prompt text for read receipts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('re-checks wake ensure after start_work binding, skips subprocess once PID is live, and forwards hook-delivered read receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-concord-selfheal-'))
  try {
    mkdirSync(join(dir, '.concord', 'wake'), { recursive: true })
    writeFileSync(join(dir, '.concord', 'concord.db'), '')
    const bin = join(dir, 'concord')
    const logPath = join(dir, 'calls.log')
    const stdinLog = join(dir, 'stdin.log')
    const stateFile = join(dir, 'bound.flag')
    const drainFlag = join(dir, 'drain-once.flag')
    writeFileSync(
      bin,
      `#!/bin/sh
printf "%s\\n" "$*" >> "${logPath}"
cat >> "${stdinLog}"
printf "\\n---\\n" >> "${stdinLog}"
case "$*" in
  *"wake ensure"*)
    if [ -f "${stateFile}" ]; then
      printf '{"ensured":true,"pid":%d}\\n' "$$"
    else
      printf '{"ensured":false}\\n'
    fi
    ;;
  *"inbox drain"*)
    if [ ! -f "${drainFlag}" ]; then
      touch "${drainFlag}"
      printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"[concord from codex:a1 id=msg-hook-read-1]\\n请处理"}}\\n'
    fi
    ;;
esac
`,
      { mode: 0o755 },
    )
    const hooks = {}
    apply({ on: (name, handler) => { hooks[name] = handler } }, { concordBin: bin })
    const injected = []
    const agent = {
      session: { id: 'session-bound-late', header: { cwd: dir } },
      inject(m) { injected.push(m) },
      steer: noop,
    }

    // Step 1: session not bound yet; inbox drain delivers msg-hook-read-1 into decision.messages immediately.
    const step1Decision = await hooks['agent/pre-step'](
      { agent, messages: [{ role: 'user', content: [{ type: 'text', text: '普通任务' }] }] },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(step1Decision.messages.length, 1, 'drained message should enter current step immediately')
    assert.equal(injected.length, 0, 'should not redundantly call agent.inject when decision.messages is available')

    // Simulate start_work binding the session during step 1 tool execution.
    writeFileSync(stateFile, '1')

    // Turn stopping: must forward msg-hook-read-1 as read receipt AND re-run wake ensure now that session is bound!
    await hooks['agent/turn-stopping']({ agent })

    const callsAfterBind = readFileSync(logPath, 'utf8')
    const ensureCalls = callsAfterBind.split('\n').filter((line) => line.includes('wake ensure'))
    assert.equal(ensureCalls.length, 2, 'must re-check wake ensure after initial ensured=false')
    const drainIdx = callsAfterBind.indexOf('inbox drain')
    const ensureIdx = callsAfterBind.indexOf('wake ensure')
    assert.equal(drainIdx < ensureIdx, true, 'inbox drain must run BEFORE wake ensure to prevent watcher race')
    const stdinCaptured = readFileSync(stdinLog, 'utf8')
    assert.equal(
      stdinCaptured.includes('msg-hook-read-1'),
      true,
      'turn-stopping drain must forward previously hook-injected message ID as read receipt',
    )

    // Once a live PID file exists, isLocalWatcherAlive skips spawning wake ensure completely!
    writeFileSync(join(dir, '.concord', 'wake', 'deepseek-session-bound-late.pid'), `${process.pid}\n`)
    assert.equal(isLocalWatcherAlive(dir, 'session-bound-late'), true)
    await hooks['agent/turn-stopping']({ agent })
    const ensureCallsAfterPid = readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('wake ensure'))
    assert.equal(ensureCallsAfterPid.length, 2, 'live PID file should skip wake ensure subprocess')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deduplicates concurrent ensureConcordMcp mounts, restricts late global tools on pre-step, and preserves linked worktree env', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-concord-race-'))
  try {
    const primary = join(base, 'primary')
    const wtGitDir = join(primary, '.git', 'worktrees', 'wt1')
    const worktree = join(base, 'wt1')
    const worktreeSub = join(worktree, 'src')
    mkdirSync(join(primary, '.concord'), { recursive: true })
    writeFileSync(join(primary, '.concord', 'concord.db'), '')
    mkdirSync(wtGitDir, { recursive: true })
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    mkdirSync(worktreeSub, { recursive: true })
    writeFileSync(join(worktree, '.git'), `gitdir: ${wtGitDir}\n`)

    assert.equal(resolveMcpRepoRootEnv(worktreeSub, primary, '/nonexistent'), worktree)
    assert.equal(resolveMcpRepoRootEnv(primary, primary, '/nonexistent'), primary)

    // Concurrent agent/created + agent/pre-step MUST NOT double-mount concord-mcp!
    const okBin = join(base, 'concord-ok')
    writeFileSync(okBin, '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 })
    const raceHooks = {}
    apply({ on: (name, handler) => { raceHooks[name] = handler } }, { concordBin: okBin })
    let pluginCalls = 0
    let seenRepoEnv = ''
    const raceAgent = {
      session: { id: 'race-session-1', header: { cwd: worktreeSub } },
      inject: noop,
      steer: noop,
      ctx: {
        async plugin(_mod, opts) {
          pluginCalls += 1
          seenRepoEnv = opts?.env?.CONCORD_REPO_ROOT ?? ''
          await new Promise((r) => setTimeout(r, 40))
        },
      },
    }
    await Promise.all([
      raceHooks['agent/created']({ agent: raceAgent }),
      raceHooks['agent/pre-step']({ agent: raceAgent, messages: [] }, async () => ({ kind: 'enter', messages: [] })),
    ])
    assert.equal(pluginCalls, 1, 'concurrent agent/created and agent/pre-step must mount concord-mcp only once')
    assert.equal(seenRepoEnv, worktree, 'linked worktree session must pass worktree checkout as CONCORD_REPO_ROOT')

    // Non-Concord pre-step catches global concord tools that registered AFTER agent/created
    const nonConcordDir = join(base, 'unrelated')
    mkdirSync(nonConcordDir, { recursive: true })
    const failBin = join(base, 'concord-fail')
    writeFileSync(failBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const hooks = {}
    apply({ on: (name, handler) => { hooks[name] = handler } }, { concordBin: failBin })

    let globalLoaded = false
    const restrictCalls = []
    const agent = {
      session: { id: 'late-global-session', header: { cwd: nonConcordDir } },
      ctx: {
        plugin: async () => undefined,
        tools: {
          view() {
            return {
              restrictableNames: new Set(
                globalLoaded ? ['bash', 'mcp__concord__start_work'] : ['bash'],
              ),
            }
          },
          restrict(filter) {
            restrictCalls.push(filter)
          },
        },
      },
    }

    await hooks['agent/created']({ agent })
    assert.equal(restrictCalls.length, 0)
    globalLoaded = true
    await hooks['agent/pre-step']({ agent, messages: [] }, noop)
    await hooks['agent/pre-step']({ agent, messages: [] }, noop)
    assert.deepEqual(restrictCalls, [{ deny: ['mcp__concord__start_work'] }])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('buildMcpClientConfig satisfies real @deepseek-ai/dsh-mcp-client Config schema and reconnect policy', async () => {
  const cfg = buildMcpClientConfig({
    concordBin: '/usr/bin/concord',
    concordMcpBin: '/usr/bin/concord-mcp',
    cwd: '/tmp/my-repo',
    repoRoot: '/tmp/my-repo',
    mcpRepoRootEnv: '/tmp/my-repo',
    sessionId: 'session-schema-1',
  })
  assert.equal(cfg.transport, 'stdio')
  assert.equal(cfg.serverName, 'concord')
  assert.deepEqual(cfg.args, [])
  assert.equal(cfg.startupTimeoutMs, 15_000)
  assert.equal(cfg.failOnStartupError, false)
  assert.equal(cfg.reconnect.enabled, true)

  const installedClientPath = join(
    homedir(),
    '.dsh',
    'profiles',
    'web',
    'node_modules',
    '@deepseek-ai',
    'dsh-mcp-client',
    'lib',
    'index.js',
  )
  if (!existsSync(installedClientPath)) return
  const mcpClient = await import(pathToFileURL(installedClientPath).href)
  const validated = mcpClient.Config(cfg)
  assert.equal(validated.transport, 'stdio')
  assert.equal(validated.serverName, 'concord')
  assert.equal(validated.startupTimeoutMs, 15_000)
  assert.equal(validated.reconnect.enabled, true)
  const policy = mcpClient.resolveReconnectPolicy(validated.reconnect, 'test')
  assert.equal(policy.maxAttempts, 10)
})
