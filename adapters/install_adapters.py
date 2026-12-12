#!/usr/bin/env python3
"""Reusable Concord adapter installer for CodeBuddy CLI, Qoder CLI and ZCode CLI.

Configures user-level (or repo-level) MCP server registration and lifecycle hooks
without modifying the upstream @concord-ai/concord-mcp npm package.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any


WAKE_SCRIPT = Path(__file__).resolve().parent / "concord_wake.py"


def _concord_bin(name: str) -> str:
    return shutil.which(name) or name


def _prompt_submit_cmd(provider: str) -> str:
    return f"{_concord_bin('concord')} wake hook-prompt-submit --provider {provider}"


def _drain_cmd(provider: str, fmt: str) -> str:
    return f"{_concord_bin('concord')} wake hook-drain --provider {provider} --format {fmt}"


def _upsert_claude_style_hooks(settings_path: Path, provider: str) -> None:
    data: dict[str, Any] = {}
    if settings_path.exists():
        raw = settings_path.read_text(encoding="utf-8").strip()
        if raw:
            data = json.loads(raw)

    hooks = data.setdefault("hooks", {})
    desired = {
        "UserPromptSubmit": _prompt_submit_cmd(provider),
        "PostToolUse": _drain_cmd(provider, "post-tool-use"),
        "Stop": _drain_cmd(provider, "stop"),
    }

    marker = f"--provider {provider}"
    # Remove any legacy SessionStart Concord hook entries so sessions stay opt-in.
    if isinstance(hooks.get("SessionStart"), list):
        cleaned = [
            item
            for item in hooks["SessionStart"]
            if ("concord inbox" not in json.dumps(item) and "concord_wake.py" not in json.dumps(item))
            or marker not in json.dumps(item)
        ]
        if cleaned:
            hooks["SessionStart"] = cleaned
        else:
            hooks.pop("SessionStart", None)

    for event, cmd in desired.items():
        entries = hooks.get(event)
        if not isinstance(entries, list):
            entries = []
        filtered = [
            item
            for item in entries
            if ("concord inbox" not in json.dumps(item) and "concord_wake.py" not in json.dumps(item))
            or marker not in json.dumps(item)
        ]
        filtered.append({"hooks": [{"type": "command", "command": cmd}]})
        hooks[event] = filtered

    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _register_mcp_cli(binary: str, scope: str, kind: str, repo: Path | None) -> str:
    exe = shutil.which(binary)
    if not exe:
        return f"{binary}: not found on PATH"

    node_bin = _concord_bin("node")
    mcp_bin = _concord_bin("concord-mcp")
    payload: dict[str, Any] = {
        "command": node_bin,
        "args": [mcp_bin],
        "env": {"CONCORD_AGENT_KIND": kind},
    }
    if repo is not None:
        payload["env"]["CONCORD_REPO_ROOT"] = str(repo)

    # Remove stale entry if present, then add cleanly.
    subprocess.run(
        [exe, "mcp", "remove", "-s", scope, "concord"],
        cwd=str(repo) if repo else None,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    res = subprocess.run(
        [exe, "mcp", "add-json", "-s", scope, "concord", json.dumps(payload)],
        cwd=str(repo) if repo else None,
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return f"{binary}: mcp add-json failed ({res.stderr.strip() or res.stdout.strip()})"
    return f"{binary}: registered concord MCP (scope={scope}, kind={kind})"


def _upsert_zcode_settings(settings_path: Path) -> None:
    """ZCode's setting.json differs from the Claude-style CLIs: hooks live under
    hooks.events.<Event> groups and must be enabled, and MCP servers live under
    mcp.servers."""
    data: dict[str, Any] = {}
    if settings_path.exists():
        raw = settings_path.read_text(encoding="utf-8").strip()
        if raw:
            data = json.loads(raw)

    concord_bin = _concord_bin("concord")
    mcp_bin = _concord_bin("concord-mcp")
    node_bin = _concord_bin("node")

    mcp = data.setdefault("mcp", {})
    servers = mcp.setdefault("servers", {})
    servers["concord"] = {
        "type": "stdio",
        "command": node_bin,
        "args": [mcp_bin],
        "env": {"CONCORD_AGENT_KIND": "zcode"},
    }

    hooks = data.setdefault("hooks", {})
    hooks["enabled"] = True
    events = hooks.setdefault("events", {})
    desired = {
        "UserPromptSubmit": f"{concord_bin} wake hook-prompt-submit --provider zcode",
        "PostToolUse": f"{concord_bin} wake hook-drain --provider zcode --format post-tool-use",
        "Stop": f"{concord_bin} wake hook-drain --provider zcode --format stop",
    }
    marker = "--provider zcode"
    for event, cmd in desired.items():
        entries = events.get(event)
        if not isinstance(entries, list):
            entries = []
        entries = [
            item
            for item in entries
            if marker not in json.dumps(item)
            or "concord wake" not in json.dumps(item)
        ]
        entries.append({"hooks": [{"type": "command", "command": cmd}]})
        events[event] = entries

    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Install Concord adapters for CodeBuddy, Qoder & ZCode CLIs")
    parser.add_argument("--scope", choices=["user", "project"], default="user", help="Config scope (default: user)")
    parser.add_argument("--repo", type=Path, default=None, help="Repository path when using --scope project")
    args = parser.parse_args()

    repo = args.repo.expanduser().resolve() if args.repo else None
    if args.scope == "project" and repo is None:
        parser.error("--repo is required when --scope project")

    cb_settings = (repo / ".codebuddy" / "settings.json") if repo and args.scope == "project" else (Path.home() / ".codebuddy" / "settings.json")
    qd_settings = (repo / ".qoder" / "settings.json") if repo and args.scope == "project" else (Path.home() / ".qoder" / "settings.json")
    zc_settings = (repo / ".zcode" / "cli" / "setting.json") if repo and args.scope == "project" else (Path.home() / ".zcode" / "cli" / "setting.json")

    print(_register_mcp_cli("codebuddy", args.scope, "codebuddy", repo))
    _upsert_claude_style_hooks(cb_settings, "codebuddy")
    print(f"codebuddy: updated hooks in {cb_settings}")

    print(_register_mcp_cli("qodercli", args.scope, "qoder", repo))
    _upsert_claude_style_hooks(qd_settings, "qoder")
    print(f"qodercli: updated hooks in {qd_settings}")

    _upsert_zcode_settings(zc_settings)
    print(f"zcode: updated MCP & hooks in {zc_settings}")


if __name__ == "__main__":
    main()
