import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Command } from '@commander-js/extra-typings';
import Database from 'better-sqlite3';

import { resolveRepoRoot } from '../../config/paths.js';

export interface CleanupOptions {
  readonly repoRoot: string;
  readonly days: number;
  readonly agentId?: string | undefined;
  readonly dryRun: boolean;
  readonly backup: boolean;
}

export interface CleanupReport {
  readonly dbPath: string;
  readonly backupPath: string | null;
  readonly dryRun: boolean;
  readonly mode: 'agent' | 'retention';
  readonly deleted: Record<string, number>;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

function countQuery(db: Database.Database, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

function backupDatabase(dbPath: string, concordDir: string): string {
  const backupDir = join(concordDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const dest = join(backupDir, `concord.db.${stamp}.bak`);
  copyFileSync(dbPath, dest);
  return dest;
}

/**
 * Clean up either a specific agent's records (`agentId`) or stale/archived
 * Concord records older than `days` days.
 */
export function runCleanup(options: CleanupOptions): CleanupReport {
  const concordDir = join(options.repoRoot, '.concord');
  const dbPath = join(concordDir, 'concord.db');
  if (!existsSync(dbPath)) {
    throw new Error(`未找到 Concord 数据库：${dbPath}`);
  }

  let backupPath: string | null = null;
  if (!options.dryRun && options.backup) {
    backupPath = backupDatabase(dbPath, concordDir);
  }

  const db = new Database(dbPath);
  const deleted: Record<string, number> = {};

  try {
    if (options.agentId !== undefined && options.agentId.trim() !== '') {
      const target = options.agentId.trim();
      const runAgentDelete = () => {
        if (tableExists(db, 'agent_message_events') && tableExists(db, 'agent_messages')) {
          const sql =
            'FROM agent_message_events WHERE message_id IN (SELECT message_id FROM agent_messages WHERE sender_agent_id = ? OR recipient_agent_id = ?)';
          deleted['agent_message_events'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target, target)
            : db.prepare(`DELETE ${sql}`).run(target, target).changes;
        }
        if (tableExists(db, 'agent_messages')) {
          const sql = 'FROM agent_messages WHERE sender_agent_id = ? OR recipient_agent_id = ?';
          deleted['agent_messages'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target, target)
            : db.prepare(`DELETE ${sql}`).run(target, target).changes;
        }
        if (tableExists(db, 'agent_endpoints')) {
          const sql = 'FROM agent_endpoints WHERE agent_id = ?';
          deleted['agent_endpoints'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target)
            : db.prepare(`DELETE ${sql}`).run(target).changes;
        }
        if (tableExists(db, 'user_wait_allowances')) {
          const sql = 'FROM user_wait_allowances WHERE agent_id = ?';
          deleted['user_wait_allowances'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target)
            : db.prepare(`DELETE ${sql}`).run(target).changes;
        }
        if (tableExists(db, 'session_bindings')) {
          const sql = 'FROM session_bindings WHERE agent_id = ?';
          deleted['session_bindings'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target)
            : db.prepare(`DELETE ${sql}`).run(target).changes;
        }
        if (tableExists(db, 'agents')) {
          const sql = 'FROM agents WHERE agent_id = ?';
          deleted['agents'] = options.dryRun
            ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, target)
            : db.prepare(`DELETE ${sql}`).run(target).changes;
        }
      };

      if (options.dryRun) {
        runAgentDelete();
      } else {
        db.transaction(runAgentDelete)();
        db.pragma('wal_checkpoint(TRUNCATE)');
      }

      return { dbPath, backupPath, dryRun: options.dryRun, mode: 'agent', deleted };
    }

    const cutoff = new Date(Date.now() - options.days * 86_400_000).toISOString();
    const runRetentionDelete = () => {
      if (tableExists(db, 'agent_message_events') && tableExists(db, 'agent_messages')) {
        const sql =
          'FROM agent_message_events WHERE message_id IN (SELECT message_id FROM agent_messages WHERE created_at < ?)';
        deleted['agent_message_events'] = options.dryRun
          ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, cutoff)
          : db.prepare(`DELETE ${sql}`).run(cutoff).changes;
      }
      if (tableExists(db, 'agent_messages')) {
        const sql = 'FROM agent_messages WHERE created_at < ?';
        deleted['agent_messages'] = options.dryRun
          ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, cutoff)
          : db.prepare(`DELETE ${sql}`).run(cutoff).changes;
      }
      if (tableExists(db, 'events')) {
        const sql = 'FROM events WHERE created_at < ?';
        deleted['events'] = options.dryRun
          ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, cutoff)
          : db.prepare(`DELETE ${sql}`).run(cutoff).changes;
      }
      if (tableExists(db, 'agent_endpoints')) {
        const sql =
          "FROM agent_endpoints WHERE last_seen < ? AND (status = 'disconnected' OR (expires_at IS NOT NULL AND expires_at < ?))";
        deleted['agent_endpoints'] = options.dryRun
          ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, cutoff, cutoff)
          : db.prepare(`DELETE ${sql}`).run(cutoff, cutoff).changes;
      }
      if (tableExists(db, 'agents')) {
        const sql =
          'FROM agents WHERE last_seen < ? AND agent_id NOT IN (SELECT agent_id FROM agent_endpoints WHERE status = \'connected\')';
        deleted['agents'] = options.dryRun
          ? countQuery(db, `SELECT COUNT(*) AS n ${sql}`, cutoff)
          : db.prepare(`DELETE ${sql}`).run(cutoff).changes;
      }
    };

    if (options.dryRun) {
      runRetentionDelete();
    } else {
      db.transaction(runRetentionDelete)();
      db.pragma('wal_checkpoint(TRUNCATE)');
    }

    return { dbPath, backupPath, dryRun: options.dryRun, mode: 'retention', deleted };
  } finally {
    db.close();
  }
}

export function registerCleanupCommand(program: Command): void {
  program
    .command('cleanup')
    .description('清理过期的 Concord 记录或删除指定 agent 的残留记录（默认自动备份）')
    .option('--days <n>', '按保留天数清理过期记录', '25')
    .option('--agent <id>', '仅清理指定 agent_id 的所有记录与端点')
    .option('--dry-run', '仅预览将删除的记录数，不实际修改数据库', false)
    .option('--no-backup', '跳过 .concord/backups/ 自动备份')
    .action((options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const days = Math.max(1, Number.parseInt(options.days, 10) || 25);
      const report = runCleanup({
        repoRoot,
        days,
        agentId: options.agent,
        dryRun: options.dryRun,
        backup: options.backup,
      });
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    });
}
