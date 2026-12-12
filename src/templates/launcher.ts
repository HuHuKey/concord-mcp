import type { ComposedSession, RenderedSlotPrompt } from './renderer.js';

export type LaunchLayout = 'windows' | 'tiled' | 'main-vertical';

export interface LaunchScriptOptions {
  readonly sessionName?: string | undefined;
  readonly channelId?: string | undefined;
  readonly worktrees?: boolean | undefined;
  readonly worktreeRoot?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly layout?: LaunchLayout | undefined;
  readonly promptsDir?: string | undefined;
  readonly embedPrompts?: boolean | undefined;
}

export interface SlotLaunchPlan {
  readonly index: number;
  readonly slot: string;
  readonly safeSlot: string;
  readonly alias: string;
  readonly roleId: string;
  readonly acpId: string;
  readonly taskId: string;
  readonly accessMode: RenderedSlotPrompt['accessMode'];
  readonly needsWorktree: boolean;
  readonly branchName: string | null;
  readonly workdirExpr: string;
  readonly promptFileName: string;
  readonly acpCommand: string;
}

export interface LaunchPlan {
  readonly sessionName: string;
  readonly channelId: string;
  readonly layout: LaunchLayout;
  readonly worktreesEnabled: boolean;
  readonly baseRef: string;
  readonly promptsDir: string;
  readonly worktreeRoot: string;
  readonly slots: readonly SlotLaunchPlan[];
  readonly launchScript: string;
  readonly teardownScript: string;
}

export function sanitizeShellSlug(raw: string, fallback = 'session'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function uniqueHeredocDelimiter(slotSlug: string, content: string): string {
  const base = `__CONCORD_PROMPT_${slotSlug.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')}__`;
  let delimiter = base;
  let counter = 1;
  while (content.includes(delimiter)) {
    delimiter = `${base}_${String(counter)}`;
    counter += 1;
  }
  return delimiter;
}

function uniqueRunnerDelimiter(content: string): string {
  const base = '__CONCORD_RUN__';
  let delimiter = base;
  let counter = 1;
  while (content.includes(delimiter)) {
    delimiter = `${base}_${String(counter)}`;
    counter += 1;
  }
  return delimiter;
}

/** Collapse line breaks so a title/name can never escape a `#` comment line. */
function singleLine(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ');
}

/**
 * Map a bound ACP runtime ID to a concrete shell command that reads its
 * compiled prompt from `$PROMPT_FILE` and runs inside `$WORKDIR`.
 */
export function buildSlotAcpCommand(acpId: string): string {
  switch (acpId) {
    case 'claude-code':
      return 'claude "$(cat "$PROMPT_FILE")"';
    case 'codex':
      return 'codex "$(cat "$PROMPT_FILE")"';
    case 'codebuddy':
      return 'codebuddy -p "$(cat "$PROMPT_FILE")"';
    case 'qoder':
      return 'qodercli -p "$(cat "$PROMPT_FILE")"';
    case 'zcode':
      return 'zcode -p "$(cat "$PROMPT_FILE")"';
    case 'deepseek':
      return 'dsh-assign -C "$WORKDIR" --mode queue "$(cat "$PROMPT_FILE")"';
    case 'gemini':
      return 'gemini -i "$(cat "$PROMPT_FILE")"';
    case 'opencode':
      return 'opencode --prompt "$(cat "$PROMPT_FILE")"';
    default:
      return (
        'printf "\\n[Concord] Slot %s (%s) ready.\\nPrompt file: %s\\nRun your ACP client with this prompt.\\n\\n" ' +
        '"$CONCORD_SLOT" "$CONCORD_ALIAS" "$PROMPT_FILE"; exec "${SHELL:-/bin/bash}"'
      );
  }
}

export function buildLaunchPlan(
  composed: ComposedSession,
  options: LaunchScriptOptions = {},
): LaunchPlan {
  const channelId = sanitizeShellSlug(options.channelId ?? composed.topic.id, 'general');
  const defaultSession = `concord-${sanitizeShellSlug(composed.formationId, 'team')}-${channelId}`;
  const sessionName = sanitizeShellSlug(options.sessionName ?? defaultSession, 'concord-team');
  const layout: LaunchLayout = options.layout ?? 'windows';
  const worktreesEnabled = options.worktrees ?? true;
  const baseRef = options.baseRef ?? 'HEAD';
  const promptsDir = options.promptsDir ?? `.concord/sessions/${sessionName}/prompts`;
  const worktreeRoot = options.worktreeRoot ?? `.concord/worktrees/${sessionName}`;
  const embedPrompts = options.embedPrompts ?? true;

  const slots: SlotLaunchPlan[] = composed.slots.map((item, idx) => {
    const safeSlot = sanitizeShellSlug(item.slot, `slot-${String(idx + 1)}`);
    const num = String(idx + 1).padStart(2, '0');
    const promptFileName = `${num}-${safeSlot}.md`;
    const needsWorktree =
      worktreesEnabled && item.accessMode !== 'read_only' && !item.isCoordinator;
    const branchName = needsWorktree ? (item.branch ?? `concord/${sessionName}/${safeSlot}`) : null;
    const workdirExpr = !needsWorktree
      ? '"$REPO_ROOT"'
      : item.worktree !== undefined
        ? shellQuote(item.worktree)
        : `"$REPO_ROOT/${worktreeRoot}/${safeSlot}"`;

    return {
      index: idx,
      slot: item.slot,
      safeSlot,
      alias: item.alias,
      roleId: item.roleId,
      acpId: item.acpId,
      taskId: item.taskId,
      accessMode: item.accessMode,
      needsWorktree,
      branchName,
      workdirExpr,
      promptFileName,
      acpCommand: buildSlotAcpCommand(item.acpId),
    };
  });

  const launchScript = renderLaunchScript(composed, {
    sessionName,
    channelId,
    layout,
    worktreesEnabled,
    baseRef,
    promptsDir,
    worktreeRoot,
    embedPrompts,
    slots,
  });

  const teardownScript = renderTeardownScript({
    sessionName,
    worktreesEnabled,
    worktreeRoot,
    slots,
  });

  return {
    sessionName,
    channelId,
    layout,
    worktreesEnabled,
    baseRef,
    promptsDir,
    worktreeRoot,
    slots,
    launchScript,
    teardownScript,
  };
}

function renderLaunchScript(
  composed: ComposedSession,
  ctx: {
    readonly sessionName: string;
    readonly channelId: string;
    readonly layout: LaunchLayout;
    readonly worktreesEnabled: boolean;
    readonly baseRef: string;
    readonly promptsDir: string;
    readonly worktreeRoot: string;
    readonly embedPrompts: boolean;
    readonly slots: readonly SlotLaunchPlan[];
  },
): string {
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    `# Concord One-Click Multi-Agent Launcher`,
    `# Formation: ${singleLine(composed.formationName)} (${singleLine(composed.formationId)})`,
    `# Topic: ${singleLine(composed.topic.title)}`,
    `# Channel: ${ctx.channelId} | Session: ${ctx.sessionName} | Layout: ${ctx.layout}`,
    '',
    'command -v tmux >/dev/null 2>&1 || { echo "Error: tmux is required to launch the formation." >&2; exit 1; }',
    'REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"',
    `SESSION_NAME=${shellQuote(ctx.sessionName)}`,
    `CHANNEL_ID=${shellQuote(ctx.channelId)}`,
    `BASE_REF=${shellQuote(ctx.baseRef)}`,
    `PROMPTS_DIR="$REPO_ROOT/${ctx.promptsDir}"`,
    'mkdir -p "$PROMPTS_DIR"',
    '',
  ];

  if (ctx.embedPrompts) {
    lines.push('# --- 1. Materialize per-slot prompts ---');
    for (const [idx, slot] of ctx.slots.entries()) {
      const promptBody = composed.slots[idx]?.prompt ?? '';
      const delim = uniqueHeredocDelimiter(slot.safeSlot, promptBody);
      lines.push(`cat > "$PROMPTS_DIR/${slot.promptFileName}" <<'${delim}'`);
      lines.push(promptBody);
      lines.push(delim);
      lines.push('');
    }
  }

  const worktreeSlots = ctx.slots.filter((slot) => slot.needsWorktree);
  if (worktreeSlots.length > 0) {
    lines.push('# --- 2. Prepare isolated git worktrees for writable slots ---');
    lines.push(
      'command -v git >/dev/null 2>&1 || { echo "Error: git is required for worktree isolation." >&2; exit 1; }',
    );
    lines.push(`mkdir -p "$REPO_ROOT/${ctx.worktreeRoot}"`);
    lines.push('ensure_worktree() {');
    lines.push('  local wt_path="$1"');
    lines.push('  local branch_name="$2"');
    lines.push('  if [ -d "$wt_path/.git" ] || [ -f "$wt_path/.git" ]; then');
    lines.push('    echo "[worktree] reusing $wt_path ($branch_name)"');
    lines.push('    return 0');
    lines.push('  fi');
    lines.push(
      '  if git -C "$REPO_ROOT" show-ref --verify --quiet "refs/heads/$branch_name"; then',
    );
    lines.push('    git -C "$REPO_ROOT" worktree add "$wt_path" "$branch_name"');
    lines.push('  else');
    lines.push('    git -C "$REPO_ROOT" worktree add -b "$branch_name" "$wt_path" "$BASE_REF"');
    lines.push('  fi');
    lines.push('}');
    lines.push('');
    for (const slot of worktreeSlots) {
      if (slot.branchName !== null) {
        lines.push(`ensure_worktree ${slot.workdirExpr} ${shellQuote(slot.branchName)}`);
      }
    }
    lines.push('');
  }

  lines.push('# --- 3. Launch tmux session with per-slot environment & ACP runtime ---');
  lines.push('if tmux has-session -t "$SESSION_NAME" 2>/dev/null; then');
  lines.push('  echo "[tmux] session $SESSION_NAME already exists; attaching..."');
  lines.push('else');

  for (const [idx, slot] of ctx.slots.entries()) {
    const runnerFileName = `run-${slot.promptFileName.replace(/\.md$/u, '.sh')}`;
    const runnerScriptPath = `"$PROMPTS_DIR/${runnerFileName}"`;
    const runnerBody = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `export CONCORD_CHANNEL_ID=${shellQuote(ctx.channelId)}`,
      `export CONCORD_SLOT=${shellQuote(slot.slot)}`,
      `export CONCORD_ALIAS=${shellQuote(slot.alias)}`,
      `export CONCORD_TASK_ID=${shellQuote(slot.taskId)}`,
      `WORKDIR=${slot.workdirExpr}`,
      `PROMPT_FILE="$PROMPTS_DIR/${slot.promptFileName}"`,
      'cd "$WORKDIR"',
      slot.acpCommand,
    ].join('\n');
    const runDelim = uniqueRunnerDelimiter(runnerBody);
    lines.push(`  cat > ${runnerScriptPath} <<'${runDelim}'`);
    lines.push(runnerBody);
    lines.push(runDelim);
    lines.push(`  chmod +x ${runnerScriptPath}`);
    const paneCmd = `"REPO_ROOT=$(printf '%q' "$REPO_ROOT") PROMPTS_DIR=$(printf '%q' "$PROMPTS_DIR") bash $(printf '%q' "$PROMPTS_DIR/${runnerFileName}")"`;
    if (idx === 0) {
      lines.push(
        `  tmux new-session -d -s "$SESSION_NAME" -n ${shellQuote(slot.safeSlot)} -c ${slot.workdirExpr} ${paneCmd}`,
      );
    } else if (ctx.layout === 'windows') {
      lines.push(
        `  tmux new-window -t "$SESSION_NAME" -n ${shellQuote(slot.safeSlot)} -c ${slot.workdirExpr} ${paneCmd}`,
      );
    } else {
      lines.push(`  tmux split-window -t "$SESSION_NAME:0" -c ${slot.workdirExpr} ${paneCmd}`);
      lines.push(`  tmux select-layout -t "$SESSION_NAME:0" ${shellQuote(ctx.layout)}`);
    }
  }

  lines.push('  tmux set-option -t "$SESSION_NAME" remain-on-exit on >/dev/null 2>&1 || true');
  lines.push('fi');
  lines.push('');
  lines.push('if [ -n "${TMUX:-}" ]; then');
  lines.push('  exec tmux switch-client -t "$SESSION_NAME"');
  lines.push('else');
  lines.push('  exec tmux attach-session -t "$SESSION_NAME"');
  lines.push('fi');
  lines.push('');

  return lines.join('\n');
}

function renderTeardownScript(ctx: {
  readonly sessionName: string;
  readonly worktreesEnabled: boolean;
  readonly worktreeRoot: string;
  readonly slots: readonly SlotLaunchPlan[];
}): string {
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    `# Concord Session Teardown (${ctx.sessionName})`,
    'REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"',
    `SESSION_NAME=${shellQuote(ctx.sessionName)}`,
    '',
    'if tmux has-session -t "$SESSION_NAME" 2>/dev/null; then',
    '  tmux kill-session -t "$SESSION_NAME"',
    '  echo "[tmux] killed session $SESSION_NAME"',
    'else',
    '  echo "[tmux] session $SESSION_NAME is not running"',
    'fi',
    '',
  ];

  const worktreeSlots = ctx.slots.filter((slot) => slot.needsWorktree);
  if (ctx.worktreesEnabled && worktreeSlots.length > 0) {
    lines.push('if [ "${1:-}" = "--prune-worktrees" ]; then');
    for (const slot of worktreeSlots) {
      lines.push(`  if [ -d ${slot.workdirExpr} ]; then`);
      lines.push(
        `    git -C "$REPO_ROOT" worktree remove ${slot.workdirExpr} || echo "[warn] skipped dirty worktree: ${slot.safeSlot}"`,
      );
      lines.push('  fi');
    }
    lines.push('  git -C "$REPO_ROOT" worktree prune');
    lines.push('else');
    lines.push(
      `  echo "[worktree] kept worktrees under $REPO_ROOT/${ctx.worktreeRoot} (pass --prune-worktrees to remove clean worktrees)"`,
    );
    lines.push('fi');
    lines.push('');
  }

  return lines.join('\n');
}
