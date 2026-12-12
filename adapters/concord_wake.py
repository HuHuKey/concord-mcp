#!/usr/bin/env python3
"""Concord launcher & idle wake-up daemon for CodeBuddy, Qoder and ZCode CLIs.

Reuses Concord's `inbox watch --once` monitor capability (`reach: ['busy', 'idle']`)
and each CLI's `--resume <session_id> -p <prompt>` support so idle sessions
can be woken up automatically when another agent sends a Concord message.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid


CLI_MAP = {
    "codebuddy": "codebuddy",
    "qoder": "qodercli",
    "deepseek": "dsh-assign",
    "zcode": "zcode",
}

DSH_ASSIGN_FALLBACK = Path.home() / ".local" / "bin" / "dsh-assign"

AGENT_ID_RE = re.compile(r"`([a-z0-9-]+:[a-z0-9_-]+)`")
CACHE_DIR = Path.home() / ".cache" / "concord-wake"
LEAVE_RE = re.compile(r"(\b(?:leave|exit|quit)\s+concord\b|退出\s*concord|离开\s*concord)", re.IGNORECASE)
JOIN_RE = re.compile(r"\bconcord\b", re.IGNORECASE)


def _bin(name: str) -> str:
    path = shutil.which(name)
    if not path and name == "dsh-assign" and DSH_ASSIGN_FALLBACK.exists():
        path = str(DSH_ASSIGN_FALLBACK)
    if not path:
        raise FileNotFoundError(f"Executable '{name}' not found on PATH")
    return path


def _pid_file(provider: str, session_id: str) -> Path:
    safe_sid = re.sub(r"[^a-zA-Z0-9._-]", "_", session_id)
    return CACHE_DIR / f"{provider}-{safe_sid}.pid"


def _log_file(provider: str, session_id: str) -> Path:
    safe_sid = re.sub(r"[^a-zA-Z0-9._-]", "_", session_id)
    return CACHE_DIR / f"{provider}-{safe_sid}.log"


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _has_live_watcher(provider: str, session_id: str) -> bool:
    pf = _pid_file(provider, session_id)
    if not pf.exists():
        return False
    try:
        pid = int(pf.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return False
    return _pid_alive(pid)


def _stop_watcher(provider: str, session_id: str) -> None:
    pf = _pid_file(provider, session_id)
    if not pf.exists():
        return
    try:
        pid = int(pf.read_text(encoding="utf-8").strip())
        if _pid_alive(pid):
            os.kill(pid, signal.SIGTERM)
    except (OSError, ValueError):
        pass


def _resolve_session_id(payload: dict) -> str | None:
    return (
        payload.get("session_id")
        or os.environ.get("CODEBUDDY_SESSION_ID")
        or os.environ.get("QODER_SESSION_ID")
        or os.environ.get("ZCODE_SESSION_ID")
    )


def _extract_prompt_text(payload: dict) -> str:
    for key in ("prompt", "user_prompt", "message", "text"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return ""


def register_session_agent_id(repo: Path, provider: str, session_id: str) -> str:
    """Register session with Concord and return the derived agent_id."""
    concord = _bin("concord")
    payload = json.dumps({"session_id": session_id})
    res = subprocess.run(
        [concord, "--repo", str(repo), "inbox", "register", "--from-hook", "--provider", provider],
        input=payload,
        capture_output=True,
        text=True,
        check=False,
    )
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    match = AGENT_ID_RE.search(combined)
    if not match:
        raise RuntimeError(f"Failed to resolve Concord agent_id for {provider}: {combined.strip()}")
    return match.group(1)


def _resume_prompt(message_text: str) -> str:
    return (
        "You received a live Concord message from another agent in this workspace.\n"
        "Read it carefully, act only within your assigned scope, and reply via Concord `update_work` if needed:\n\n"
        f"{message_text.strip()}"
    )


def _append_log(log_path: Path, text: str) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(text)


def wake_loop(
    repo: Path,
    provider: str,
    session_id: str,
    agent_id: str,
    stop_event: threading.Event,
    auto_approve: bool = False,
) -> None:
    """Block on `concord inbox watch --once` and resume the CLI session on message arrival."""
    concord = _bin("concord")
    cli = _bin(CLI_MAP[provider])
    log_path = _log_file(provider, session_id)

    while not stop_event.is_set():
        watch_cmd = [
            concord,
            "--repo",
            str(repo),
            "inbox",
            "watch",
            "--agent",
            agent_id,
            "--provider",
            provider,
            "--once",
        ]
        proc = subprocess.Popen(
            watch_cmd,
            cwd=str(repo),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        while proc.poll() is None:
            if stop_event.is_set():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                return
            time.sleep(0.3)

        stdout, stderr = proc.communicate()
        if stop_event.is_set():
            return

        msg = (stdout or "").strip()
        if proc.returncode != 0 or not msg:
            if stderr and stderr.strip():
                _append_log(log_path, f"[{datetime.now().isoformat(timespec='seconds')}] watch exit {proc.returncode}: {stderr.strip()}\n")
            time.sleep(1.5)
            continue

        ts = datetime.now().isoformat(timespec="seconds")
        _append_log(log_path, f"\n=== [{ts}] Waking {provider} {agent_id} (session={session_id}) ===\n{msg}\n---\n")
        if provider == "deepseek":
            resume_cmd = [
                cli,
                "-s",
                session_id,
                "-C",
                str(repo),
                "--mode",
                "queue",
                "--no-wait",
                _resume_prompt(msg),
            ]
            if auto_approve:
                resume_cmd.append("--full-access")
        else:
            if provider == "zcode":
                resume_cmd = [cli, "--resume", session_id, "-p", _resume_prompt(msg)]
            else:
                resume_cmd = [cli, "-r", session_id, "-p", _resume_prompt(msg)]
            if provider == "codebuddy":
                resume_cmd.extend(["--port", "0"])
            if auto_approve:
                resume_cmd.append("--dangerously-skip-permissions")

        env = os.environ.copy()
        env["CONCORD_AGENT_ID"] = agent_id
        env["CONCORD_AGENT_KIND"] = provider
        env["CONCORD_REPO_ROOT"] = str(repo)
        env["CONCORD_WAKE_ACTIVE"] = "1"

        res = subprocess.run(
            resume_cmd,
            cwd=str(repo),
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        if res.stdout:
            _append_log(log_path, res.stdout + ("\n" if not res.stdout.endswith("\n") else ""))
        if res.stderr:
            _append_log(log_path, f"[stderr] {res.stderr}\n")
        _append_log(log_path, f"=== exit={res.returncode} ===\n")


def cmd_watch(args: argparse.Namespace) -> int:
    repo = args.repo.expanduser().resolve()
    agent_id = args.agent_id or register_session_agent_id(repo, args.provider, args.session_id)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    pf = _pid_file(args.provider, args.session_id)
    pf.write_text(str(os.getpid()), encoding="utf-8")

    stop_event = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop_event.set())
    signal.signal(signal.SIGTERM, lambda *_: stop_event.set())
    try:
        wake_loop(repo, args.provider, args.session_id, agent_id, stop_event, auto_approve=args.yolo)
    finally:
        try:
            if pf.exists() and pf.read_text(encoding="utf-8").strip() == str(os.getpid()):
                pf.unlink()
        except OSError:
            pass
    return 0


def cmd_hook_session_start(args: argparse.Namespace) -> int:
    """SessionStart hook: register with Concord and spawn a single detached watcher."""
    raw_stdin = sys.stdin.read() if not sys.stdin.isatty() else ""
    payload: dict = {}
    if raw_stdin.strip():
        try:
            payload = json.loads(raw_stdin)
        except json.JSONDecodeError:
            payload = {}

    cwd = Path(payload.get("cwd") or os.getcwd()).expanduser().resolve()
    concord = _bin("concord")

    # Only activate inside Concord-initialized repositories.
    status_res = subprocess.run(
        [concord, "inbox", "status"],
        cwd=str(cwd),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if status_res.returncode != 0:
        return 0

    reg_res = subprocess.run(
        [concord, "inbox", "register", "--from-hook", "--provider", args.provider],
        cwd=str(cwd),
        input=raw_stdin,
        capture_output=True,
        text=True,
        check=False,
    )
    if reg_res.stdout:
        sys.stdout.write(reg_res.stdout)
        sys.stdout.flush()

    session_id = _resolve_session_id(payload)
    if not session_id:
        return 0
    if os.environ.get("CONCORD_WAKE_ACTIVE") == "1":
        return 0
    if _has_live_watcher(args.provider, str(session_id)):
        return 0

    match = AGENT_ID_RE.search((reg_res.stdout or "") + "\n" + (reg_res.stderr or ""))
    agent_id = match.group(1) if match else None

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    log_path = _log_file(args.provider, str(session_id))
    watch_cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "watch",
        "--provider",
        args.provider,
        "--repo",
        str(cwd),
        "--session-id",
        str(session_id),
    ]
    if agent_id:
        watch_cmd.extend(["--agent-id", agent_id])
    if args.yolo:
        watch_cmd.append("--yolo")

    with log_path.open("a", encoding="utf-8") as log_fh:
        subprocess.Popen(
            watch_cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            start_new_session=True,
        )
    return 0


def cmd_hook_prompt_submit(args: argparse.Namespace) -> int:
    """UserPromptSubmit hook: opt-in join when prompt mentions Concord, opt-out on leave."""
    raw_stdin = sys.stdin.read() if not sys.stdin.isatty() else ""
    payload: dict = {}
    if raw_stdin.strip():
        try:
            payload = json.loads(raw_stdin)
        except json.JSONDecodeError:
            payload = {}

    session_id = _resolve_session_id(payload)
    prompt_text = _extract_prompt_text(payload)
    if LEAVE_RE.search(prompt_text):
        if session_id:
            _stop_watcher(args.provider, str(session_id))
        return 0
    if not JOIN_RE.search(prompt_text):
        return 0

    cwd = Path(payload.get("cwd") or os.getcwd()).expanduser().resolve()
    concord = _bin("concord")
    status_res = subprocess.run(
        [concord, "inbox", "status"],
        cwd=str(cwd),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if status_res.returncode != 0:
        return 0

    reg_res = subprocess.run(
        [concord, "inbox", "register", "--from-hook", "--provider", args.provider],
        cwd=str(cwd),
        input=raw_stdin,
        capture_output=True,
        text=True,
        check=False,
    )
    if reg_res.stdout:
        sys.stdout.write(reg_res.stdout)
        sys.stdout.flush()

    if not session_id or os.environ.get("CONCORD_WAKE_ACTIVE") == "1":
        return 0
    if _has_live_watcher(args.provider, str(session_id)):
        return 0

    match = AGENT_ID_RE.search((reg_res.stdout or "") + "\n" + (reg_res.stderr or ""))
    agent_id = match.group(1) if match else None
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    log_path = _log_file(args.provider, str(session_id))
    watch_cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "watch",
        "--provider",
        args.provider,
        "--repo",
        str(cwd),
        "--session-id",
        str(session_id),
    ]
    if agent_id:
        watch_cmd.extend(["--agent-id", agent_id])
    if args.yolo:
        watch_cmd.append("--yolo")

    with log_path.open("a", encoding="utf-8") as log_fh:
        subprocess.Popen(
            watch_cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            start_new_session=True,
        )
    return 0


def cmd_hook_drain(args: argparse.Namespace) -> int:
    """PostToolUse/Stop hook: drain inbox only for sessions that opted into Concord."""
    raw_stdin = sys.stdin.read() if not sys.stdin.isatty() else ""
    payload: dict = {}
    if raw_stdin.strip():
        try:
            payload = json.loads(raw_stdin)
        except json.JSONDecodeError:
            payload = {}

    session_id = _resolve_session_id(payload)
    if not session_id or not _has_live_watcher(args.provider, str(session_id)):
        return 0

    cwd = Path(payload.get("cwd") or os.getcwd()).expanduser().resolve()
    concord = _bin("concord")
    status_res = subprocess.run(
        [concord, "inbox", "status"],
        cwd=str(cwd),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if status_res.returncode != 0:
        return 0

    drain_res = subprocess.run(
        [concord, "inbox", "drain", "--format", args.format, "--from-hook", "--provider", args.provider],
        cwd=str(cwd),
        input=raw_stdin,
        capture_output=True,
        text=True,
        check=False,
    )
    if drain_res.stdout:
        sys.stdout.write(drain_res.stdout)
        sys.stdout.flush()
    return 0


def cmd_start(args: argparse.Namespace) -> int:
    repo = args.repo.expanduser().resolve()
    cli = _bin(CLI_MAP[args.provider])
    session_id = args.session_id or str(uuid.uuid4())
    agent_id = register_session_agent_id(repo, args.provider, session_id)

    print(f"[concord-wake] Provider:   {args.provider}", flush=True)
    print(f"[concord-wake] Repo:       {repo}", flush=True)
    print(f"[concord-wake] Session ID: {session_id}", flush=True)
    print(f"[concord-wake] Agent ID:   {agent_id}", flush=True)
    print(f"[concord-wake] Wake Log:   {_log_file(args.provider, session_id)}", flush=True)

    stop_event = threading.Event()
    watcher = threading.Thread(
        target=wake_loop,
        args=(repo, args.provider, session_id, agent_id, stop_event, args.yolo),
        daemon=True,
    )
    watcher.start()

    env = os.environ.copy()
    env["CONCORD_AGENT_ID"] = agent_id
    env["CONCORD_AGENT_KIND"] = args.provider
    env["CONCORD_REPO_ROOT"] = str(repo)
    env["CONCORD_WAKE_ACTIVE"] = "1"

    if args.provider == "deepseek":
        launch_cmd = [cli, "-C", str(repo)]
        if args.session_id:
            launch_cmd.extend(["-s", session_id])
        if args.yolo:
            launch_cmd.append("--full-access")
        launch_cmd.append(args.prompt or "Check Concord inbox and acknowledge registration.")
    else:
        launch_cmd = [cli, "--session-id", session_id]
        if args.yolo:
            launch_cmd.append("--dangerously-skip-permissions")
        if args.prompt:
            launch_cmd.extend(["-p", args.prompt])

    try:
        res = subprocess.run(launch_cmd, cwd=str(repo), env=env, check=False)
        if args.keep_watching and not stop_event.is_set():
            print(f"[concord-wake] Initial CLI exited; staying alive to wake session {session_id} on Concord messages (Ctrl-C to stop).", flush=True)
            signal.signal(signal.SIGINT, lambda *_: stop_event.set())
            signal.signal(signal.SIGTERM, lambda *_: stop_event.set())
            while not stop_event.is_set():
                time.sleep(0.5)
        return res.returncode
    finally:
        stop_event.set()
        watcher.join(timeout=3)


def main() -> int:
    parser = argparse.ArgumentParser(description="Concord launcher & idle wake-up adapter for CodeBuddy / Qoder / ZCode")
    sub = parser.add_subparsers(dest="command", required=True)

    p_start = sub.add_parser("start", help="Start a CLI session with background Concord idle wake-up")
    p_start.add_argument("--provider", required=True, choices=["codebuddy", "qoder", "deepseek", "zcode"])
    p_start.add_argument("--repo", type=Path, default=Path.cwd(), help="Concord repository path (default: cwd)")
    p_start.add_argument("--session-id", default=None, help="Optional explicit session UUID")
    p_start.add_argument("--prompt", default=None, help="Optional initial -p prompt (runs non-interactively)")
    p_start.add_argument("--keep-watching", action="store_true", help="Keep watching after -p finishes so peer messages wake the session")
    p_start.add_argument("--yolo", action="store_true", help="Pass --dangerously-skip-permissions on wake/launch")
    p_start.set_defaults(func=cmd_start)

    p_watch = sub.add_parser("watch", help="Run idle wake-up loop for an existing session_id")
    p_watch.add_argument("--provider", required=True, choices=["codebuddy", "qoder", "deepseek", "zcode"])
    p_watch.add_argument("--repo", type=Path, default=Path.cwd(), help="Concord repository path (default: cwd)")
    p_watch.add_argument("--session-id", required=True, help="Existing CLI session ID to resume on message")
    p_watch.add_argument("--agent-id", default=None, help="Optional Concord agent_id (auto-derived if omitted)")
    p_watch.add_argument("--yolo", action="store_true", help="Pass --dangerously-skip-permissions on wake")
    p_watch.set_defaults(func=cmd_watch)

    p_hook = sub.add_parser("hook-session-start", help="SessionStart hook entrypoint that registers and spawns wake watcher")
    p_hook.add_argument("--provider", required=True, choices=["codebuddy", "qoder", "deepseek", "zcode"])
    p_hook.add_argument("--yolo", action="store_true", help="Pass --dangerously-skip-permissions on wake")
    p_hook.set_defaults(func=cmd_hook_session_start)

    p_prompt = sub.add_parser("hook-prompt-submit", help="UserPromptSubmit hook for opt-in Concord join/leave")
    p_prompt.add_argument("--provider", required=True, choices=["codebuddy", "qoder", "deepseek", "zcode"])
    p_prompt.add_argument("--yolo", action="store_true", help="Pass --dangerously-skip-permissions on wake")
    p_prompt.set_defaults(func=cmd_hook_prompt_submit)

    p_drain = sub.add_parser("hook-drain", help="PostToolUse/Stop hook that drains only for joined sessions")
    p_drain.add_argument("--provider", required=True, choices=["codebuddy", "qoder", "deepseek", "zcode"])
    p_drain.add_argument("--format", required=True, choices=["post-tool-use", "stop"])
    p_drain.set_defaults(func=cmd_hook_drain)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
