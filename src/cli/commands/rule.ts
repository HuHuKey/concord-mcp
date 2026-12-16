import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { Command } from '@commander-js/extra-typings';
import { z } from 'zod';

import {
  computeEffectiveRule,
  deleteAgentRule,
  deleteRoleRule,
  getAgentRule,
  getRoleRule,
  listAgentRules,
  listRoleRules,
  listSessionRuleInjections,
  setAgentRuleEnabled,
  upsertAgentRule,
  upsertRoleRule,
} from '../../db/rules.js';
import {
  formatRulePushMessage,
  PRE_COMPACT_GUIDANCE,
  resolvePendingRuleInjection,
  type RuleInjectionTrigger,
} from '../../domain/rule-injection.js';
import { handleSendAgentMessage } from '../../tools/agent-messages.js';
import { openContext } from '../context.js';

const hookStdinSchema = z
  .object({
    session_id: z.string().optional(),
    sessionId: z.string().optional(),
    conversation_id: z.string().optional(),
    conversationId: z.string().optional(),
    cwd: z.string().optional(),
    transcript_path: z.string().nullable().optional(),
    transcriptPath: z.string().nullable().optional(),
    source: z.string().optional(),
    agent_id: z.string().optional(),
  })
  .loose();

function readStdinText(): string {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function readContentOption(options: { content?: string | undefined; file?: string | undefined }): string {
  if (options.file !== undefined) {
    return readFileSync(options.file, 'utf8');
  }
  if (options.content !== undefined) {
    return options.content;
  }
  const piped = readStdinText();
  if (piped !== '') return piped;
  throw new Error('Provide rule content via --content, --file, or stdin.');
}

function parseTrigger(raw: string): RuleInjectionTrigger {
  switch (raw.trim()) {
    case 'session_start':
      return 'session_start';
    case 'pre_prompt':
      return 'pre_prompt';
    case 'pre_compact':
      return 'pre_compact';
    case 'mcp_envelope':
      return 'mcp_envelope';
    case 'watch_envelope':
      return 'watch_envelope';
    default:
      throw new Error(
        `Invalid --trigger "${raw}". Expected session_start | pre_prompt | pre_compact.`,
      );
  }
}

function hookEventNameForTrigger(trigger: RuleInjectionTrigger): string {
  switch (trigger) {
    case 'session_start':
      return 'SessionStart';
    case 'pre_compact':
      return 'PreCompact';
    default:
      return 'UserPromptSubmit';
  }
}

export interface RunRuleInjectOptions {
  session?: string | undefined;
  agent?: string | undefined;
  provider?: string | undefined;
  trigger: RuleInjectionTrigger;
  transcript?: string | undefined;
  format: 'hook-json' | 'plain';
  cwd?: string | undefined;
  rawStdin?: string | undefined;
}

/**
 * Pure helper for `concord rule inject` so tests can invoke it without spawning a CLI process.
 */
export function runRuleInject(options: RunRuleInjectOptions): string {
  const rawStdin = options.rawStdin ?? '';
  let parsed: z.infer<typeof hookStdinSchema> = {};
  if (rawStdin.trim() !== '') {
    try {
      parsed = hookStdinSchema.parse(JSON.parse(rawStdin));
    } catch {
      parsed = {};
    }
  }

  // Subagent hooks carry `agent_id` in Claude/Codex payloads; do not pollute subagents unless explicit.
  const sessionId = (
    options.session ??
    parsed.session_id ??
    parsed.sessionId ??
    parsed.conversation_id ??
    parsed.conversationId ??
    ''
  ).trim();
  const transcriptPath =
    options.transcript ?? parsed.transcript_path ?? parsed.transcriptPath ?? undefined;
  const cwd = (options.cwd ?? parsed.cwd ?? process.cwd()).trim() || process.cwd();

  if (options.trigger === 'pre_compact') {
    return formatInjectOutput(PRE_COMPACT_GUIDANCE, 'pre_compact', options.format);
  }

  if (sessionId === '' && (options.agent === undefined || options.agent.trim() === '')) {
    return '';
  }

  let ctx: ReturnType<typeof openContext>;
  try {
    ctx = openContext(cwd);
  } catch {
    return '';
  }
  try {
    const res = resolvePendingRuleInjection(ctx.repos.db, ctx.repos.project, {
      sessionId: sessionId || `agent:${options.agent?.trim() ?? 'unknown'}`,
      agentId: options.agent,
      provider: options.provider,
      trigger: options.trigger,
      transcriptPath,
    });
    if (!res.shouldInject || res.text === '') return '';
    return formatInjectOutput(res.text, options.trigger, options.format);
  } finally {
    ctx.repos.db.close();
  }
}

function formatInjectOutput(
  text: string,
  trigger: RuleInjectionTrigger,
  format: 'hook-json' | 'plain',
): string {
  if (text === '') return '';
  if (format === 'plain') return `${text}\n`;
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: hookEventNameForTrigger(trigger),
      additionalContext: text,
    },
  })}\n`;
}

/** Register `concord rule` subcommands (role templates, per-agent rules, hook injection). */
export function registerRuleCommand(program: Command): void {
  const rule = program
    .command('rule')
    .description('Manage persistent per-role and per-agent rules and hook injections');

  // --- concord rule role ... ---
  const role = rule.command('role').description('Manage reusable role rule templates');

  role
    .command('set <roleKey>')
    .description('Create or update a role rule template')
    .option('--content <text>', 'Rule content text')
    .option('--file <path>', 'Read rule content from file')
    .option('--json', 'Output JSON')
    .action((roleKey, options) => {
      const content = readContentOption(options);
      const ctx = openContext(process.cwd());
      try {
        const { record, warning } = upsertRoleRule(ctx.repos.db, ctx.repos.project, roleKey, content);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ ...record, char_count: record.content.length, warning }, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Saved role rule "${record.roleKey}" (${String(record.content.length)} chars, sha256=${record.sha256.slice(0, 12)}).\n`,
        );
        if (warning !== null) process.stderr.write(`Warning: ${warning}\n`);
      } finally {
        ctx.repos.db.close();
      }
    });

  role
    .command('get <roleKey>')
    .description('Show a role rule template')
    .option('--json', 'Output JSON')
    .action((roleKey, options) => {
      const ctx = openContext(process.cwd());
      try {
        const record = getRoleRule(ctx.repos.db, ctx.repos.project, roleKey);
        if (record === undefined) {
          if (options.json === true) {
            process.stdout.write('null\n');
          } else {
            process.stderr.write(`Role rule "${roleKey}" not found.\n`);
          }
          process.exitCode = 1;
          return;
        }
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ ...record, char_count: record.content.length }, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${record.content}\n`);
      } finally {
        ctx.repos.db.close();
      }
    });

  role
    .command('list')
    .description('List all role rule templates')
    .option('--json', 'Output JSON')
    .action((options) => {
      const ctx = openContext(process.cwd());
      try {
        const items = listRoleRules(ctx.repos.db, ctx.repos.project);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
          return;
        }
        if (items.length === 0) {
          process.stdout.write('No role rules configured.\n');
          return;
        }
        for (const item of items) {
          process.stdout.write(
            `${item.roleKey}\t${String(item.content.length)} chars\tsha=${item.sha256.slice(0, 12)}\t${item.updatedAt}\n`,
          );
        }
      } finally {
        ctx.repos.db.close();
      }
    });

  role
    .command('delete <roleKey>')
    .description('Delete a role rule template')
    .option('--json', 'Output JSON')
    .action((roleKey, options) => {
      const ctx = openContext(process.cwd());
      try {
        const deleted = deleteRoleRule(ctx.repos.db, ctx.repos.project, roleKey);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ roleKey, deleted })}\n`);
          return;
        }
        process.stdout.write(
          deleted ? `Deleted role rule "${roleKey}".\n` : `Role rule "${roleKey}" not found.\n`,
        );
      } finally {
        ctx.repos.db.close();
      }
    });

  // --- concord rule agent ... ---
  const agent = rule.command('agent').description('Manage per-agent persistent rules');

  agent
    .command('set <agentId>')
    .description('Set or update rules bound to a canonical agent_id')
    .option('--role <roleKey>', 'Bind a role rule template (pass "" to unbind)')
    .option('--content <text>', 'Agent-specific supplemental rule content')
    .option('--file <path>', 'Read agent-specific content from file')
    .option('--disabled', 'Save rule in disabled state')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      let content: string | undefined;
      if (options.file !== undefined) {
        content = readFileSync(options.file, 'utf8');
      } else if (options.content !== undefined) {
        content = options.content;
      } else if (!process.stdin.isTTY) {
        const piped = readStdinText();
        if (piped !== '') content = piped;
      }
      if (options.role === undefined && content === undefined && options.disabled !== true) {
        throw new Error('Provide at least one of --role, --content, --file, --disabled, or stdin.');
      }
      const ctx = openContext(process.cwd());
      try {
        const { record, effective } = upsertAgentRule(ctx.repos.db, ctx.repos.project, {
          agentId,
          ...(options.role !== undefined ? { roleKey: options.role } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(options.disabled === true ? { enabled: false } : {}),
        });
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ record, effective }, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Saved rule for ${record.agentId} (enabled=${String(record.enabled)}, role=${record.roleKey ?? '-'}, effective=${String(effective.charCount)} chars, sha=${effective.effectiveSha256.slice(0, 12) || 'empty'}).\n`,
        );
        if (effective.warning !== null) process.stderr.write(`Warning: ${effective.warning}\n`);
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('get <agentId>')
    .description('Show effective merged rule and session sync status for an agent')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const record = getAgentRule(ctx.repos.db, ctx.repos.project, agentId);
        const effective = computeEffectiveRule(ctx.repos.db, ctx.repos.project, agentId);
        const sessions = listSessionRuleInjections(ctx.repos.db, ctx.repos.project, agentId).map(
          (row) => ({
            ...row,
            isSynced: row.lastInjectedSha256 === effective.effectiveSha256,
          }),
        );
        if (options.json === true) {
          process.stdout.write(
            `${JSON.stringify({ record: record ?? null, effective, sessions }, null, 2)}\n`,
          );
          return;
        }
        process.stdout.write(
          `Agent: ${effective.agentId}\nEnabled: ${String(effective.enabled)}\nRole: ${effective.roleKey ?? '-'}\nEffective SHA: ${effective.effectiveSha256 || '(empty)'}\nChars: ${String(effective.charCount)}\n`,
        );
        if (effective.warning !== null) process.stderr.write(`Warning: ${effective.warning}\n`);
        if (effective.effectiveContent !== '') {
          process.stdout.write(`\n${effective.effectiveContent}\n`);
        }
        if (sessions.length > 0) {
          process.stdout.write('\nSession sync:\n');
          for (const s of sessions) {
            process.stdout.write(
              `  - ${s.sessionId} synced=${String(s.isSynced)} trigger=${s.lastTrigger} turns=${String(s.turnsSinceInject)} at=${s.lastInjectedAt}\n`,
            );
          }
        }
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('list')
    .description('List all configured per-agent rules')
    .option('--json', 'Output JSON')
    .action((options) => {
      const ctx = openContext(process.cwd());
      try {
        const records = listAgentRules(ctx.repos.db, ctx.repos.project);
        const enriched = records.map((rec) => ({
          record: rec,
          effective: computeEffectiveRule(ctx.repos.db, ctx.repos.project, rec.agentId),
        }));
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(enriched, null, 2)}\n`);
          return;
        }
        if (enriched.length === 0) {
          process.stdout.write('No per-agent rules configured.\n');
          return;
        }
        for (const item of enriched) {
          process.stdout.write(
            `${item.record.agentId}\tenabled=${String(item.record.enabled)}\trole=${item.record.roleKey ?? '-'}\t${String(item.effective.charCount)} chars\tsha=${item.effective.effectiveSha256.slice(0, 12) || 'empty'}\n`,
          );
        }
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('enable <agentId>')
    .description('Enable persistent rules for an agent')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const res = setAgentRuleEnabled(ctx.repos.db, ctx.repos.project, agentId, true);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          res.updated
            ? `Enabled rule for ${agentId} (sha=${res.effective.effectiveSha256.slice(0, 12) || 'empty'}).\n`
            : `No rule record found for ${agentId}.\n`,
        );
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('disable <agentId>')
    .description('Disable persistent rules for an agent')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const res = setAgentRuleEnabled(ctx.repos.db, ctx.repos.project, agentId, false);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          res.updated ? `Disabled rule for ${agentId}.\n` : `No rule record found for ${agentId}.\n`,
        );
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('delete <agentId>')
    .description('Delete persistent rules for an agent')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const deleted = deleteAgentRule(ctx.repos.db, ctx.repos.project, agentId);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ agentId, deleted })}\n`);
          return;
        }
        process.stdout.write(
          deleted ? `Deleted rule for ${agentId}.\n` : `No rule record found for ${agentId}.\n`,
        );
      } finally {
        ctx.repos.db.close();
      }
    });

  agent
    .command('push <agentId>')
    .description(
      'Push a live steer rule-sync message to a running agent (hash commits only on read receipt)',
    )
    .option('--from <senderId>', 'Sender agent id', 'concord:rule-manager')
    .option('--json', 'Output JSON')
    .action((agentId, options) => {
      const ctx = openContext(process.cwd());
      try {
        const effective = computeEffectiveRule(ctx.repos.db, ctx.repos.project, agentId);
        const content = formatRulePushMessage(effective);
        // Intentionally DO NOT update `session_rule_injections.last_injected_sha256` here:
        // it commits only when the recipient reads/injects the message, preventing silent loss on failure.
        if (ctx.repos.agents.get(options.from) === undefined) {
          ctx.repos.agents.upsert({
            agentId: options.from,
            kind: 'operator',
            cwd: ctx.repoRoot,
            status: 'active',
          });
        }
        const sent = handleSendAgentMessage(ctx.repos, {
          operation: 'prompt',
          agentId: options.from,
          toAgentId: agentId,
          content,
          expectsReply: false,
          idempotencyKey: `rule-push:${agentId}:${effective.effectiveSha256 || 'cleared'}:${randomUUID().slice(0, 8)}`,
        });
        if (options.json === true) {
          process.stdout.write(
            `${JSON.stringify({ message_id: sent.message.messageId, status: sent.message.status, effective_sha256: effective.effectiveSha256 }, null, 2)}\n`,
          );
          return;
        }
        process.stdout.write(
          `Queued rule-sync steer message ${sent.message.messageId} to ${agentId} (status=${sent.message.status}; hash commits upon read receipt).\n`,
        );
      } finally {
        ctx.repos.db.close();
      }
    });

  // --- concord rule inject ... ---
  rule
    .command('inject')
    .description('Resolve and print pending rule injection for a session hook')
    .option('--session <id>', 'Native harness session id (defaults to stdin hook payload)')
    .option('--agent <id>', 'Explicit canonical agent_id (optional)')
    .option('--provider <name>', 'Harness provider name for session binding lookup')
    .requiredOption('--trigger <trigger>', 'session_start | pre_prompt | pre_compact')
    .option('--transcript <path>', 'Session transcript path for silent-compact size detection')
    .option('--format <format>', 'Output format: hook-json | plain', 'hook-json')
    .action((options) => {
      const trigger = parseTrigger(options.trigger);
      const format = options.format === 'plain' ? 'plain' : 'hook-json';
      const rawStdin = readStdinText();
      const output = runRuleInject({
        session: options.session,
        agent: options.agent,
        provider: options.provider,
        trigger,
        transcript: options.transcript,
        format,
        rawStdin,
      });
      if (output !== '') {
        process.stdout.write(output);
      }
    });
}
