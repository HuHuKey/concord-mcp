import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { writeLaunchBundle } from '../../src/cli/commands/compose.js';
import {
  buildLaunchPlan,
  buildSlotAcpCommand,
  composeSession,
  loadTemplateCatalog,
} from '../../src/templates/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('multi-agent one-click launcher (tmux + git worktree)', () => {
  it('creates isolated git worktrees only for writable slots and injects CONCORD_CHANNEL_ID', () => {
    const catalog = loadTemplateCatalog();
    const composed = composeSession(catalog, {
      recipeIdOrPath: 'dual-review-workers-demo',
    });

    const plan = buildLaunchPlan(composed, {
      channelId: 'alpha-sprint',
      sessionName: 'sprint-01',
      layout: 'windows',
    });

    expect(plan.sessionName).toBe('sprint-01');
    expect(plan.channelId).toBe('alpha-sprint');
    expect(plan.worktreesEnabled).toBe(true);

    const readOnlySlots = plan.slots.filter((s) => s.accessMode === 'read_only');
    const writableSlots = plan.slots.filter((s) => s.accessMode !== 'read_only');
    expect(readOnlySlots.length).toBeGreaterThan(0);
    expect(writableSlots.length).toBeGreaterThan(0);

    for (const slot of readOnlySlots) {
      expect(slot.needsWorktree).toBe(false);
      expect(slot.branchName).toBeNull();
      expect(slot.workdirExpr).toBe('"$REPO_ROOT"');
    }
    for (const slot of writableSlots) {
      expect(slot.needsWorktree).toBe(true);
      expect(slot.branchName).toBe(`concord/sprint-01/${slot.safeSlot}`);
      expect(slot.workdirExpr).toBe(`"$REPO_ROOT/.concord/worktrees/sprint-01/${slot.safeSlot}"`);
    }

    expect(plan.launchScript).toContain("CHANNEL_ID='alpha-sprint'");
    expect(plan.launchScript).toContain("export CONCORD_CHANNEL_ID='alpha-sprint'");
    expect(plan.launchScript).toContain('ensure_worktree');
    expect(plan.launchScript).toContain('tmux new-session -d -s "$SESSION_NAME"');
    expect(plan.launchScript).toContain('tmux new-window -t "$SESSION_NAME"');
    expect(plan.teardownScript).toContain('tmux kill-session -t "$SESSION_NAME"');
    expect(plan.teardownScript).toContain('--prune-worktrees');
  });

  it('supports --no-worktrees and tiled layout', () => {
    const catalog = loadTemplateCatalog();
    const composed = composeSession(catalog, {
      recipeIdOrPath: 'co-scientist-demo',
    });

    const plan = buildLaunchPlan(composed, {
      worktrees: false,
      layout: 'tiled',
    });

    expect(plan.worktreesEnabled).toBe(false);
    expect(plan.slots.every((s) => !s.needsWorktree)).toBe(true);
    expect(plan.launchScript).not.toContain('ensure_worktree');
    expect(plan.launchScript).toContain('tmux split-window -t "$SESSION_NAME:0"');
    expect(plan.launchScript).toContain('tmux select-layout -t "$SESSION_NAME:0" \'tiled\'');
  });

  it('maps ACP runtime ids to non-quoting-fragile prompt-file commands', () => {
    expect(buildSlotAcpCommand('claude-code')).toBe('claude "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('codex')).toBe('codex "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('codebuddy')).toBe('codebuddy -p "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('qoder')).toBe('qodercli -p "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('zcode')).toBe('zcode -p "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('gemini')).toBe('gemini -i "$(cat "$PROMPT_FILE")"');
    expect(buildSlotAcpCommand('deepseek')).toContain('dsh-assign -C "$WORKDIR"');
    expect(buildSlotAcpCommand('generic-acp')).toContain('Prompt file:');
  });

  it('generates bash-syntax-valid launch.sh and teardown.sh bundles with executable permissions', () => {
    const catalog = loadTemplateCatalog();
    const topicTitle = `Quoted $HOME \`cmd\` 'single' "double" 专题\n$(touch /tmp/concord-launch-header-pwn)`;
    const composed = composeSession(catalog, {
      recipeIdOrPath: 'dual-review-workers-demo',
      inlineTopic: { title: topicTitle },
    });
    const coordinatorIndex = composed.slots.findIndex((slot) => slot.isCoordinator);
    expect(coordinatorIndex).toBeGreaterThanOrEqual(0);
    const coordinatorSession = {
      ...composed,
      slots: composed.slots.map((slot, index) =>
        index === coordinatorIndex ? { ...slot, accessMode: 'write_scoped' as const } : slot,
      ),
    };
    const coordinatorPlan = buildLaunchPlan(coordinatorSession);
    expect(coordinatorPlan.slots[coordinatorIndex]?.needsWorktree).toBe(false);

    const writableIndex = composed.slots.findIndex(
      (slot) => slot.accessMode !== 'read_only' && !slot.isCoordinator,
    );
    expect(writableIndex).toBeGreaterThanOrEqual(0);
    const hostileSession = {
      ...composed,
      slots: composed.slots.map((slot, index) =>
        index === writableIndex
          ? {
              ...slot,
              alias: `agent\n__CONCORD_RUN__\n`,
              worktree: '$(touch /tmp/concord-launch-worktree-pwn)',
            }
          : slot,
      ),
    };
    const plan = buildLaunchPlan(hostileSession, {
      channelId: 'research-lab',
    });

    const dir = mkdtempSync(join(tmpdir(), 'concord-launch-test-'));
    tempDirs.push(dir);
    const bundle = writeLaunchBundle(dir, composed, plan);

    expect(existsSync(bundle.launchScriptPath)).toBe(true);
    expect(existsSync(bundle.teardownScriptPath)).toBe(true);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
    expect(statSync(bundle.launchScriptPath).mode & 0o111).not.toBe(0);
    expect(statSync(bundle.teardownScriptPath).mode & 0o111).not.toBe(0);
    const launchText = readFileSync(bundle.launchScriptPath, 'utf8');
    expect(launchText).toContain(
      `# Topic: Quoted $HOME \`cmd\` 'single' "double" 专题 $(touch /tmp/concord-launch-header-pwn)`,
    );
    expect(launchText).toContain("WORKDIR='$(touch /tmp/concord-launch-worktree-pwn)'");
    const headerLines = launchText.split('\n').slice(0, 10);
    expect(headerLines.some((line) => line.startsWith('# Topic:'))).toBe(true);
    expect(headerLines.some((line) => line.startsWith('# Channel:'))).toBe(true);
    const topicIndex = headerLines.findIndex((line) => line.startsWith('# Topic:'));
    expect(headerLines[topicIndex + 1]).toMatch(/^# Channel:/u);

    const lines = launchText.split('\n');
    const runnerBodies: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index]?.match(/^ {2}cat > "\$PROMPTS_DIR\/run-[^"]+" <<'([^']+)'$/u);
      const delimiter = match?.[1];
      if (delimiter === undefined) continue;
      let end = index + 1;
      while (end < lines.length && lines[end] !== delimiter) end += 1;
      expect(lines[end]).toBe(delimiter);
      runnerBodies.push(lines.slice(index + 1, end).join('\n'));
      index = end;
    }
    expect(runnerBodies).toHaveLength(plan.slots.length);
    for (const runnerBody of runnerBodies) {
      const runnerSyntax = spawnSync('bash', ['-n'], { input: runnerBody, encoding: 'utf8' });
      expect(runnerSyntax.status, runnerSyntax.stderr).toBe(0);
    }

    const checkLaunch = spawnSync('bash', ['-n'], { encoding: 'utf8', input: launchText });
    expect(checkLaunch.status, checkLaunch.stderr).toBe(0);

    const checkTeardown = spawnSync('bash', ['-n', bundle.teardownScriptPath], {
      encoding: 'utf8',
    });
    expect(checkTeardown.status, checkTeardown.stderr).toBe(0);
  });
});
