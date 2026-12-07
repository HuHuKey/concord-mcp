#!/usr/bin/env python3
"""Safe, retention-based cleanup tool for Concord SQLite workspaces (.concord/concord.db).

Removes expired endpoints, old completed/expired messages, and stale offline agents
that have no active/review_ready tasks or remaining messages, with automatic SQLite
backup and WAL checkpointing.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import sys


ACTIVE_TASK_STATUSES = ("active", "review_ready")
TERMINAL_MSG_STATUSES = ("read", "replied", "failed", "expired")


def _iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _backup_db(src_conn: sqlite3.Connection, db_path: Path) -> Path:
    backup_dir = db_path.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    dst_path = backup_dir / f"concord.db.{ts}.bak"
    dst_conn = sqlite3.connect(dst_path)
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
    return dst_path


def cleanup_repo(repo: Path, retention_days: int, dry_run: bool, no_backup: bool, checkpoint: bool) -> int:
    db_path = repo.expanduser().resolve() / ".concord" / "concord.db"
    if not db_path.exists():
        print(f"[skip] {repo}: {db_path} not found")
        return 0

    now = datetime.now(timezone.utc)
    now_iso = _iso_utc(now)
    cutoff_iso = _iso_utc(now - timedelta(days=retention_days))

    conn = sqlite3.connect(db_path, timeout=10.0)
    conn.row_factory = sqlite3.Row
    try:
        # 1. Expired or stale endpoints
        stale_endpoints = [
            r["endpoint_id"]
            for r in conn.execute(
                """
                SELECT endpoint_id FROM agent_endpoints
                WHERE (expires_at IS NOT NULL AND expires_at < ?)
                   OR (status != 'connected' AND COALESCE(last_seen, updated_at, created_at) < ?)
                """,
                (cutoff_iso, cutoff_iso),
            )
        ]

        # 2. Old terminal/expired messages
        stale_messages = [
            r["message_id"]
            for r in conn.execute(
                """
                SELECT message_id FROM agent_messages
                WHERE created_at < ?
                  AND (status IN (?, ?, ?, ?) OR (expires_at IS NOT NULL AND expires_at < ?))
                """,
                (cutoff_iso, *TERMINAL_MSG_STATUSES, now_iso),
            )
        ]

        # 3. Stale offline agents not tied to active/review_ready tasks, live endpoints, or remaining messages
        stale_msg_set = set(stale_messages)
        stale_ep_set = set(stale_endpoints)

        protected_agents: set[str] = set()
        for row in conn.execute(
            "SELECT owner, agent, agent_id, assigned_agent_id FROM tasks WHERE status IN (?, ?)",
            ACTIVE_TASK_STATUSES,
        ):
            for col in ("owner", "agent", "agent_id", "assigned_agent_id"):
                if row[col]:
                    protected_agents.add(row[col])

        for row in conn.execute("SELECT endpoint_id, agent_id, status, expires_at FROM agent_endpoints"):
            if row["endpoint_id"] in stale_ep_set:
                continue
            if row["status"] == "connected" and (row["expires_at"] is None or row["expires_at"] >= now_iso):
                protected_agents.add(row["agent_id"])

        for row in conn.execute("SELECT message_id, sender_agent_id, recipient_agent_id FROM agent_messages"):
            if row["message_id"] in stale_msg_set:
                continue
            if row["sender_agent_id"]:
                protected_agents.add(row["sender_agent_id"])
            if row["recipient_agent_id"]:
                protected_agents.add(row["recipient_agent_id"])

        stale_agents = [
            r["agent_id"]
            for r in conn.execute(
                "SELECT agent_id FROM agents WHERE COALESCE(heartbeat_at, last_seen, first_seen) < ?",
                (cutoff_iso,),
            )
            if r["agent_id"] not in protected_agents
        ]

        print(f"=== {repo} (retention={retention_days}d, cutoff={cutoff_iso}, dry_run={dry_run}) ===")
        print(f"  endpoints to delete: {len(stale_endpoints)}")
        print(f"  messages to delete:  {len(stale_messages)}")
        print(f"  agents to delete:    {len(stale_agents)}")

        if dry_run:
            return 0

        if not (stale_endpoints or stale_messages or stale_agents):
            if checkpoint:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            print("  nothing to delete.")
            return 0

        if not no_backup:
            bak = _backup_db(conn, db_path)
            print(f"  backup created: {bak}")

        with conn:
            if stale_endpoints:
                placeholders = ",".join("?" for _ in stale_endpoints)
                conn.execute(f"DELETE FROM agent_endpoints WHERE endpoint_id IN ({placeholders})", stale_endpoints)
            if stale_messages:
                placeholders = ",".join("?" for _ in stale_messages)
                conn.execute(f"DELETE FROM agent_message_events WHERE message_id IN ({placeholders})", stale_messages)
                conn.execute(f"DELETE FROM agent_messages WHERE message_id IN ({placeholders})", stale_messages)
            if stale_agents:
                placeholders = ",".join("?" for _ in stale_agents)
                conn.execute(f"DELETE FROM session_bindings WHERE agent_id IN ({placeholders})", stale_agents)
                conn.execute(f"DELETE FROM agents WHERE agent_id IN ({placeholders})", stale_agents)

        if checkpoint:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        print("  cleanup complete.")
        return 0
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Retention-based cleanup for Concord workspace databases")
    parser.add_argument(
        "--repo",
        type=Path,
        action="append",
        required=True,
        help="Repository path containing .concord/concord.db (repeatable)",
    )
    parser.add_argument("--retention-days", type=int, default=25, help="Retention window in days (default: 25)")
    parser.add_argument("--dry-run", action="store_true", help="Preview counts without modifying the database")
    parser.add_argument("--no-backup", action="store_true", help="Skip SQLite backup before deleting")
    parser.add_argument("--no-checkpoint", action="store_true", help="Skip WAL checkpoint after cleanup")
    args = parser.parse_args()

    if args.retention_days < 1:
        parser.error("--retention-days must be >= 1")

    rc = 0
    for repo in args.repo:
        rc |= cleanup_repo(
            repo=repo,
            retention_days=args.retention_days,
            dry_run=args.dry_run,
            no_backup=args.no_backup,
            checkpoint=not args.no_checkpoint,
        )
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
