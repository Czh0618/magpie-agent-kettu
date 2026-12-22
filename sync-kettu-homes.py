#!/usr/bin/env python3

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DEFAULT_GATEWAY_ROOT = "http://127.0.0.1:3425"
AGENT_PREFIX = "/agent/kettu"

CLAUDE_SHARED_ASSETS = [
    "CLAUDE.md",
    "agent-memory",
    "agents",
    "claude-hud.json",
    "commands",
    "hooks",
    "keybindings.json",
    "plugins",
    "ponytail-modes",
    "projects",
    "rm-guard",
    "rules",
    "skills",
    "subagents",
    "themes",
]

CLAUDE_MODEL_ENV_KEYS = (
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
)

CODEX_SHARED_ASSETS = [
    "AGENTS.md",
    "agent-rules",
    "agents",
    "auth.json",
    "computer-use",
    "hooks.json",
    "magpie-models.json",
    "memories",
    "node_repl",
    "plugins",
    "prompts",
    "rules",
    "skills",
    "vendor_imports",
]


def is_link_or_junction(path: Path) -> bool:
    if path.is_symlink():
        return True
    if os.name == "nt":
        isjunction = getattr(os.path, "isjunction", None)
        if isjunction is not None and isjunction(path):
            return True
        try:
            st = os.lstat(path)
            reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
            return bool(getattr(st, "st_file_attributes", 0) & reparse_flag)
        except OSError:
            return False
    return False


def resolve_link_target(link_path: Path) -> Path:
    try:
        return link_path.resolve(strict=False)
    except OSError:
        raw = os.readlink(link_path)
        target = Path(raw)
        if not target.is_absolute():
            target = link_path.parent / target
        return target.resolve(strict=False)


def create_link(src: Path, dst: Path) -> str:
    if os.name != "nt":
        dst.symlink_to(src)
        return "symlink"
    is_dir = src.is_dir()
    try:
        dst.symlink_to(src, target_is_directory=is_dir)
        return "symlink"
    except OSError:
        if is_dir:
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
                check=True,
                capture_output=True,
                text=True,
            )
            return "junction"
        try:
            os.link(src, dst)
            return "hardlink"
        except OSError:
            shutil.copy2(src, dst)
            print(f"[info] copied (no symlink privilege; rerun script to refresh): {dst}")
            return "copied"


def format_link_stats(stats: dict[str, int]) -> str:
    base = (
        f"symlinks: created={stats['created']}, ok={stats['ok']}, "
        f"skipped_missing={stats['missing_src']}, conflicts={stats['conflict']}"
    )
    extras = [
        f"{kind}={stats[kind]}"
        for kind in ("junction", "hardlink", "copied")
        if stats.get(kind, 0) > 0
    ]
    return f"{base}, {', '.join(extras)}" if extras else base


def sync_symlinks(
    src_root: Path,
    dst_root: Path,
    names: list[str],
    dry_run: bool,
) -> dict[str, int]:
    stats = {
        "created": 0,
        "ok": 0,
        "missing_src": 0,
        "conflict": 0,
        "junction": 0,
        "hardlink": 0,
        "copied": 0,
    }
    for name in names:
        src = src_root / name
        dst = dst_root / name
        if not src.exists():
            stats["missing_src"] += 1
            continue
        if is_link_or_junction(dst):
            if resolve_link_target(dst) == src.resolve(strict=False):
                stats["ok"] += 1
            else:
                stats["conflict"] += 1
                print(f"[warn] symlink target differs, skipped: {dst}")
            continue
        if dst.exists():
            stats["conflict"] += 1
            print(f"[warn] existing non-symlink entry, skipped: {dst}")
            continue
        stats["created"] += 1
        if dry_run:
            print(f"[dry-run] symlink {dst} -> {src}")
        else:
            kind = create_link(src, dst)
            if kind in ("junction", "hardlink", "copied"):
                stats[kind] += 1
    return stats


def atomic_write_text(target: Path, content: str, mode: int = 0o600) -> None:
    fd, tmp_name = tempfile.mkstemp(
        dir=target.parent,
        prefix=f".{target.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        if os.name != "nt":
            os.chmod(tmp_path, mode)
        delays = (0.05, 0.15, 0.3)
        for attempt in range(len(delays) + 1):
            try:
                os.replace(tmp_path, target)
                break
            except PermissionError:
                if attempt >= len(delays):
                    raise
                time.sleep(delays[attempt])
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        finally:
            raise


def rewrite_anthropic_base_url(current: object) -> str:
    if isinstance(current, str) and current.strip():
        base = current.strip().rstrip("/")
        base = re.sub(r"/agent/[^/]+$", "", base).rstrip("/")
        if base:
            return f"{base}{AGENT_PREFIX}"
    return f"{DEFAULT_GATEWAY_ROOT}{AGENT_PREFIX}"


def load_json_object(path: Path) -> dict | None:
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return data


def sync_claude(home: Path, dry_run: bool) -> None:
    src_dir = home / ".claude"
    dst_dir = home / ".kettu" / "claude-config"
    print(f"== Claude Code: {dst_dir} ==")

    if dry_run:
        print(f"[dry-run] mkdir -p {dst_dir}")
    else:
        dst_dir.mkdir(parents=True, exist_ok=True)

    stats = sync_symlinks(src_dir, dst_dir, CLAUDE_SHARED_ASSETS, dry_run)
    print(format_link_stats(stats))

    src_claude_json = home / ".claude.json"
    dst_claude_json = dst_dir / ".claude.json"
    if src_claude_json.is_file() and not dst_claude_json.exists() and not dst_claude_json.is_symlink():
        if dry_run:
            print(f"[dry-run] copy {src_claude_json} -> {dst_claude_json}")
        else:
            shutil.copy2(src_claude_json, dst_claude_json)
            print(f"copied: {dst_claude_json}")

    src_settings_path = src_dir / "settings.json"
    dst_settings_path = dst_dir / "settings.json"
    if not src_settings_path.is_file():
        print(f"[warn] source settings missing, skipped: {src_settings_path}")
        return

    src_settings = load_json_object(src_settings_path)
    dst_settings = load_json_object(dst_settings_path) if dst_settings_path.is_file() else None
    merged = dict(src_settings)

    removed_top_model = merged.pop("model", None) is not None
    env_raw = merged.get("env")
    env = dict(env_raw) if isinstance(env_raw, dict) else {}

    removed_bad_model_env = []
    for key in CLAUDE_MODEL_ENV_KEYS:
        if key in env and not isinstance(env[key], str):
            del env[key]
            removed_bad_model_env.append(key)

    env["ANTHROPIC_BASE_URL"] = rewrite_anthropic_base_url(env.get("ANTHROPIC_BASE_URL"))

    dst_env = dst_settings.get("env") if isinstance(dst_settings, dict) else None
    if isinstance(dst_env, dict):
        for key, val in dst_env.items():
            if key in CLAUDE_MODEL_ENV_KEYS:
                continue
            if not (isinstance(val, str) and val.strip()):
                continue
            cur = env.get(key)
            if cur is None or (isinstance(cur, str) and not cur.strip()):
                env[key] = val

    merged["env"] = env
    serialized = json.dumps(merged, ensure_ascii=False, indent=2) + "\n"

    summary_parts = []
    if removed_top_model:
        summary_parts.append("removed top-level model")
    if removed_bad_model_env:
        summary_parts.append(f"removed non-string env keys={len(removed_bad_model_env)}")
    summary = f" ({', '.join(summary_parts)})" if summary_parts else ""

    if dry_run:
        print(f"[dry-run] write {dst_settings_path}{summary}")
    else:
        atomic_write_text(dst_settings_path, serialized, mode=0o600)
        print(f"wrote: {dst_settings_path}{summary}")


def rewrite_codex_urls(content: str) -> tuple[str, int]:
    content, n1 = re.subn(
        r'(?<![A-Za-z0-9_])(openai_base_url\s*=\s*"https?://[^"/]+)(?:/agent/[^/]+)?(/backend-api/codex/?")',
        rf"\1{AGENT_PREFIX}\2",
        content,
    )
    content, n2 = re.subn(
        r'(?<![A-Za-z0-9_])(base_url\s*=\s*"https?://[^"/]+)(?:/agent/[^/]+)?(/v1/?")',
        rf"\1{AGENT_PREFIX}\2",
        content,
    )
    return content, n1 + n2


def split_toml_sections(content: str) -> list[tuple[str | None, list[str]]]:
    sections: list[tuple[str | None, list[str]]] = []
    current_header: str | None = None
    current_lines: list[str] = []
    header_re = re.compile(r"^\s*\[(.+)\]\s*$")

    for line in content.splitlines(keepends=True):
        m = header_re.match(line)
        if m:
            if current_header is not None or current_lines:
                sections.append((current_header, current_lines))
            current_header = m.group(1).strip()
            current_lines = [line]
        else:
            current_lines.append(line)

    if current_header is not None or current_lines:
        sections.append((current_header, current_lines))
    return sections


def escape_toml_basic_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def append_codex_hooks_state(
    content: str,
    home: Path | None = None,
    *,
    src_hooks_path: str | None = None,
    dst_hooks_path: str | None = None,
) -> tuple[str, int]:
    if src_hooks_path is None:
        if home is None:
            raise ValueError("home or src_hooks_path must be provided")
        src_hooks_path = str(home / ".codex" / "hooks.json")
    if dst_hooks_path is None:
        if home is None:
            raise ValueError("home or dst_hooks_path must be provided")
        dst_hooks_path = str(home / ".kettu" / "codex-home" / "hooks.json")

    patterns = (
        (
            f'hooks.state."{escape_toml_basic_string(src_hooks_path)}:',
            f'hooks.state."{escape_toml_basic_string(dst_hooks_path)}:',
            '"',
        ),
        (
            f"hooks.state.'{src_hooks_path}:",
            f"hooks.state.'{dst_hooks_path}:",
            "'",
        ),
    )

    sections = split_toml_sections(content)
    existing_headers = {h for h, _ in sections if h is not None}

    additions: list[str] = []
    for header, lines in sections:
        if header is None:
            continue
        target_header: str | None = None
        for src_prefix, dst_prefix, quote in patterns:
            if header.startswith(src_prefix) and header.endswith(quote):
                suffix = header[len(src_prefix):]
                target_header = f"{dst_prefix}{suffix}"
                break
        if target_header is None or target_header in existing_headers:
            continue
        body_lines = list(lines[1:])
        while body_lines and not body_lines[-1].strip():
            body_lines.pop()
        block = f"[{target_header}]\n" + "".join(
            line if line.endswith("\n") else line + "\n" for line in body_lines
        )
        additions.append(block)
        existing_headers.add(target_header)

    if not additions:
        return content, 0

    base = content.rstrip()
    joined = "\n\n".join(additions)
    updated = f"{base}\n\n{joined}" if base else joined
    if not updated.endswith("\n"):
        updated += "\n"
    return updated, len(additions)


def sync_codex(home: Path, dry_run: bool) -> None:
    src_dir = home / ".codex"
    dst_dir = home / ".kettu" / "codex-home"
    print(f"== Codex: {dst_dir} ==")

    if dry_run:
        print(f"[dry-run] mkdir -p {dst_dir}")
    else:
        dst_dir.mkdir(parents=True, exist_ok=True)

    stats = sync_symlinks(src_dir, dst_dir, CODEX_SHARED_ASSETS, dry_run)
    print(format_link_stats(stats))

    src_config_path = src_dir / "config.toml"
    dst_config_path = dst_dir / "config.toml"
    if not src_config_path.is_file():
        print(f"[warn] source config missing, skipped: {src_config_path}")
        return

    content = src_config_path.read_text(encoding="utf-8")
    content, rewritten_urls = rewrite_codex_urls(content)
    content, added_hook_states = append_codex_hooks_state(content, home)
    summary = f" (rewritten_urls={rewritten_urls}, added_hooks_state={added_hook_states})"

    if dry_run:
        print(f"[dry-run] write {dst_config_path}{summary}")
    else:
        atomic_write_text(dst_config_path, content, mode=0o600)
        print(f"wrote: {dst_config_path}{summary}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Initialize or resync isolated Kettu home dirs for Claude Code and Codex."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned actions without writing to disk.",
    )
    args = parser.parse_args()

    home = Path.home()
    sync_claude(home, args.dry_run)
    sync_codex(home, args.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
