#!/usr/bin/env python3

from __future__ import annotations

import argparse
import hashlib
import json
import ntpath
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

try:
    import tomllib
except ModuleNotFoundError:
    try:
        import tomli as tomllib
    except ModuleNotFoundError:
        tomllib = None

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


def file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_sync_state(dst_root: Path) -> dict[str, dict[str, str]]:
    path = dst_root / ".kettu-sync-state.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    entries = data.get("entries") if isinstance(data, dict) else None
    return entries if isinstance(entries, dict) else {}


def save_sync_state(dst_root: Path, state: dict[str, dict[str, str]]) -> None:
    atomic_write_text(
        dst_root / ".kettu-sync-state.json",
        json.dumps({"entries": state}, ensure_ascii=False, indent=2) + "\n",
        mode=0o600,
    )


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


def legacy_file_kind(src: Path, dst: Path) -> str | None:
    if src.samefile(dst):
        return "hardlink"
    if sys.platform != "win32":
        return None
    original, copy = src.stat(), dst.stat()
    if original.st_size != copy.st_size or original.st_mtime_ns != copy.st_mtime_ns:
        return None
    return "copied" if file_digest(src) == file_digest(dst) else None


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
    sync_state = load_sync_state(dst_root)
    state_changed = False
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
            entry = sync_state.get(name)
            if name not in sync_state and src.is_file() and dst.is_file():
                kind = legacy_file_kind(src, dst)
                if kind:
                    stats["ok"] += 1
                    if dry_run:
                        print(f"[dry-run] track {kind}: {dst}")
                    else:
                        sync_state[name] = {"kind": kind, "digest": file_digest(dst)}
                        state_changed = True
                    continue
            if not isinstance(entry, dict) or not dst.is_file() or not src.is_file():
                stats["conflict"] += 1
                print(f"[warn] existing non-symlink entry, skipped: {dst}")
                continue
            digest = file_digest(dst)
            same_link = entry.get("kind") == "hardlink" and src.samefile(dst)
            same_copy = entry.get("kind") == "copied" and digest == file_digest(src)
            if same_link or same_copy:
                if digest != entry.get("digest"):
                    entry["digest"] = digest
                    state_changed = True
                stats["ok"] += 1
                continue
            if entry.get("kind") not in ("copied", "hardlink") or digest != entry.get("digest"):
                stats["conflict"] += 1
                print(f"[warn] modified or unverified file, skipped: {dst}")
                continue
            if dry_run:
                print(f"[dry-run] refresh {dst}")
                continue
            with tempfile.TemporaryDirectory(dir=dst_root) as staging:
                staged = Path(staging) / name
                kind = create_link(src, staged)
                if file_digest(dst) != entry["digest"] or is_link_or_junction(dst):
                    stats["conflict"] += 1
                    continue
                os.replace(staged, dst)
            stats["ok"] += 1
        else:
            if dry_run:
                stats["created"] += 1
                print(f"[dry-run] symlink {dst} -> {src}")
                continue
            kind = create_link(src, dst)
            stats["created"] += 1
        if kind in ("junction", "hardlink", "copied"):
            stats[kind] += 1
        if kind in ("hardlink", "copied"):
            sync_state[name] = {"kind": kind, "digest": file_digest(dst)}
            state_changed = True
        elif name in sync_state:
            del sync_state[name]
            state_changed = True
    if state_changed and not dry_run:
        save_sync_state(dst_root, sync_state)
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


def local_origin(value: object) -> str | None:
    if not isinstance(value, str) or any(char in value for char in "?#@\r\n\t"):
        return None
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return None
    if not port or parsed.netloc.lower() not in {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}:
        return None
    return f"http://{parsed.netloc.lower()}"


def gateway_origin(value: str) -> str:
    origin = local_origin(value)
    if not origin or value.rstrip("/").lower() != origin:
        raise ValueError("Expected an HTTP loopback gateway origin with an explicit port")
    return origin


def merge_settings(source: dict, target: dict) -> dict:
    merged = dict(source)
    for key, value in target.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            value = merge_settings(merged[key], value)
        merged[key] = value
    return merged


def claude_env(settings: dict) -> dict:
    env = settings.get("env")
    return env if isinstance(env, dict) else {}


def merge_claude_env(source: dict, target: dict, gateway_root: str | None) -> dict:
    gateway = gateway_origin(gateway_root) if gateway_root is not None else DEFAULT_GATEWAY_ROOT
    url_key = "ANTHROPIC_BASE_URL"
    target_url = target.get(url_key, "")
    target_origin = local_origin(target_url)
    if target_origin and target_url.rstrip("/") == target_origin + AGENT_PREFIX:
        gateway = target_origin
    elif gateway_root is None and (not isinstance(target_url, str) or not target_url.strip()):
        source_url = source.get(url_key)
        source_origin = local_origin(source_url)
        if source_origin and urlsplit(source_url).path.rstrip("/") in {
            "/agent/claude", "/agent/claude-code", "/agent/claude_code", AGENT_PREFIX
        }:
            gateway = source_origin
    env = {**source, **target, url_key: gateway + AGENT_PREFIX}
    for key in ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"):
        owner = target if key in target else source
        url = owner.get(url_key, "")
        if local_origin(url) != gateway or not re.fullmatch(r"(?:/agent/[^/]+)?/?", urlsplit(url).path):
            env.pop(key, None)
    return env


def load_json_object(path: Path) -> dict | None:
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return data


def sync_claude(home: Path, dry_run: bool, gateway_root: str | None = None) -> None:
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
    dst_settings = load_json_object(dst_settings_path) or {}
    removed_top_model = src_settings.pop("model", None) is not None
    merged = merge_settings(src_settings, dst_settings)
    env = merge_claude_env(claude_env(src_settings), claude_env(dst_settings), gateway_root)

    removed_bad_model_env = []
    for key in CLAUDE_MODEL_ENV_KEYS:
        if key in env and not isinstance(env[key], str):
            del env[key]
            removed_bad_model_env.append(key)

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


def parse_toml(content: str) -> dict:
    if tomllib is None:
        raise RuntimeError("Codex sync requires Python 3.11+ or tomli (python -m pip install tomli)")
    return tomllib.loads(content)


def toml_key(key: str) -> str:
    if re.fullmatch(r"[A-Za-z0-9_-]+", key):
        return key
    return json.dumps(key, ensure_ascii=False).replace("\x7f", "\\u007f")


def toml_value(value) -> str:
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False).replace("\x7f", "\\u007f")
    if isinstance(value, dict):
        pairs = [f"{toml_key(k)} = {toml_value(v)}" for k, v in value.items()]
        return "{ " + ", ".join(pairs) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(toml_value(item) for item in value) + "]"
    if isinstance(value, (bool, int, float)):
        return str(value).lower()
    return value.isoformat()


def toml_tables(data: dict, prefix: str = "") -> list[str]:
    lines = [f"[{prefix}]"] if prefix else []
    for key, value in data.items():
        if not isinstance(value, dict):
            lines.append(f"{toml_key(key)} = {toml_value(value)}")
    for key, value in data.items():
        if isinstance(value, dict):
            path = f"{prefix}.{toml_key(key)}" if prefix else toml_key(key)
            if lines:
                lines.append("")
            lines.extend(toml_tables(value, path))
    return lines


def render_toml(data: dict) -> str:
    result = "\n".join(toml_tables(data)) + "\n"
    parse_toml(result)
    return result


def rewrite_codex_urls(content: str, gateway_root: str = DEFAULT_GATEWAY_ROOT) -> tuple[str, int]:
    origin = gateway_origin(gateway_root)
    data = parse_toml(content)
    provider = data.get("model_providers", {}).get("magpie", {})
    changes = []
    for table, key, suffix in (
        (data, "openai_base_url", "/backend-api/codex"),
        (provider, "base_url", "/v1"),
    ):
        url = table.get(key)
        if local_origin(url) != origin:
            continue
        path = urlsplit(url).path
        if not re.fullmatch(r"(?:/agent/[^/]+)*" + suffix + "/?", path):
            continue
        updated = origin + AGENT_PREFIX + suffix + ("/" if path.endswith("/") else "")
        if url != updated:
            table[key] = updated
            changes.append((key, url, updated))
    if not changes:
        return content, 0
    candidate = content
    for key, old, new in changes:
        pattern = rf"""(?m)^([ \t]*{key}[ \t]*=[ \t]*["']){re.escape(old)}(?=["'])"""
        candidate = re.sub(pattern, lambda match: match[1] + new, candidate, count=1)
    if parse_toml(candidate) == data:
        return candidate, len(changes)
    return render_toml(data), len(changes)


def hook_suffix(key: str, path: str) -> str | None:
    length = len(path)
    if not key.startswith(":", length):
        return None
    prefix = key[:length]
    if ntpath.splitdrive(path)[0]:
        prefix = ntpath.normcase(prefix)
        path = ntpath.normcase(path)
    return key[length + 1:] if prefix == path else None


def append_codex_hooks_state(
    content: str,
    home: Path | None = None,
    *,
    src_hooks_path: str | None = None,
    dst_hooks_path: str | None = None,
) -> tuple[str, int]:
    if src_hooks_path is None or dst_hooks_path is None:
        if home is None:
            raise ValueError("home or both hooks paths must be provided")
        src_hooks_path = src_hooks_path or str(home / ".codex" / "hooks.json")
        dst_hooks_path = dst_hooks_path or str(home / ".kettu" / "codex-home" / "hooks.json")
    data = parse_toml(content)
    states = data.get("hooks", {}).get("state", {})
    existing = {hook_suffix(key, dst_hooks_path) for key in states}
    additions = {}
    for key, value in states.items():
        suffix = hook_suffix(key, src_hooks_path)
        if suffix is None or suffix in existing or not isinstance(value, dict):
            continue
        additions.setdefault(f"{dst_hooks_path}:{suffix}", value)
    if not additions:
        return content, 0
    states.update(additions)
    return render_toml(data), len(additions)


def merge_toml_documents(source: str, destination: str | None) -> str:
    defaults = parse_toml(source)
    if not destination:
        return source
    existing = parse_toml(destination)
    merged = merge_settings(defaults, existing)
    if merged == existing:
        return destination
    return render_toml(merged)


def sync_codex(home: Path, dry_run: bool, gateway_root: str = DEFAULT_GATEWAY_ROOT) -> None:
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

    source = src_config_path.read_text(encoding="utf-8")
    existing = dst_config_path.read_text(encoding="utf-8") if dst_config_path.is_file() else None
    content = merge_toml_documents(source, existing)
    content, rewritten_urls = rewrite_codex_urls(content, gateway_root)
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
    parser.add_argument(
        "--gateway-url",
        help="Magpie loopback gateway origin, for example http://127.0.0.1:3425.",
    )
    args = parser.parse_args()

    home = Path.home()
    try:
        if args.gateway_url is not None:
            gateway_origin(args.gateway_url)
        if (home / ".codex/config.toml").is_file():
            parse_toml("")
    except (RuntimeError, ValueError) as exc:
        parser.error(str(exc))
    sync_claude(home, args.dry_run, args.gateway_url)
    sync_codex(home, args.dry_run, args.gateway_url or DEFAULT_GATEWAY_ROOT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
