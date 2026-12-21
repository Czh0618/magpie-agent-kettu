#!/usr/bin/env python3

from __future__ import annotations

import argparse
import collections
import fcntl
import json
import math
import os
import re
import sqlite3
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

LOCK_PATH = "/tmp/magpie-kettu-usage-sync.lock"
DEFAULT_DB_PATH = Path.home() / "Library" / "Application Support" / "Kettu" / "state" / "usage.db"
DEFAULT_STATE_PATH = Path.home() / ".kettu" / "magpie-agy-usage-state.json"
DEFAULT_KETTU_AGENTS_DIR = Path.home() / ".kettu" / "agents"
DEFAULT_URL = "http://127.0.0.1:3425/v1/magpie/usage/requests"
DEFAULT_AGENT_LIKE = "antigravity~%"
DEFAULT_BATCH_SIZE = 100
HTTP_TIMEOUT_SEC = 15
CONV_DB_TIMEOUT_SEC = 3.0
CONVERSATION_APP_DIRS = ("antigravity-cli", "antigravity", "antigravity-ide", "antigravity-idea")

EFFORT_SUFFIX_RE = re.compile(
    r"^(.*?)-(xhigh|high|medium|low|minimal|max|ultra)$",
    re.IGNORECASE,
)

USAGE_QUERY = (
    "SELECT key, agent_id, session_id, model, at, input, output, reasoning, "
    "cache_read, cache_write, cache_write_1h, cost "
    "FROM usage "
    "WHERE source = 'log' AND agent_id LIKE ? "
    "ORDER BY at ASC, key ASC"
)


def now_local_stamp() -> str:
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")


def format_rfc3339_ms(at_ms: int | float) -> str:
    ms_total = int(at_ms)
    sec, rem_ms = divmod(ms_total, 1000)
    dt = datetime.fromtimestamp(sec, tz=timezone.utc)
    return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}.{rem_ms:03d}Z"


def split_model_effort(model: str) -> tuple[str, str | None]:
    raw = model.strip()
    m = EFFORT_SUFFIX_RE.match(raw)
    if m and m.group(1):
        return m.group(1), m.group(2).lower()
    return raw, None


def to_non_negative_int(value: object) -> int:
    if value is None:
        return 0
    return max(0, int(value))


def read_varint(buf: bytes, pos: int) -> tuple[int, int] | None:
    result = 0
    shift = 0
    n = len(buf)
    while pos < n:
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return result, pos
        shift += 7
        if shift > 70:
            return None
    return None


def iter_proto_fields(buf: bytes):
    pos = 0
    n = len(buf)
    while pos < n:
        tag_res = read_varint(buf, pos)
        if tag_res is None:
            return
        tag, pos = tag_res
        fn = tag >> 3
        wt = tag & 0x07
        if fn == 0:
            return
        if wt == 0:
            val_res = read_varint(buf, pos)
            if val_res is None:
                return
            val, pos = val_res
            yield fn, wt, val
        elif wt == 1:
            if pos + 8 > n:
                return
            yield fn, wt, buf[pos : pos + 8]
            pos += 8
        elif wt == 2:
            len_res = read_varint(buf, pos)
            if len_res is None:
                return
            length, pos = len_res
            if length < 0 or pos + length > n:
                return
            yield fn, wt, buf[pos : pos + length]
            pos += length
        elif wt == 5:
            if pos + 4 > n:
                return
            yield fn, wt, buf[pos : pos + 4]
            pos += 4
        else:
            return


def to_signed_64(val: int) -> int:
    val &= 0xFFFFFFFFFFFFFFFF
    if val >= 0x8000000000000000:
        val -= 0x10000000000000000
    return val


def to_signed_32(val: int) -> int:
    val &= 0xFFFFFFFF
    if val >= 0x80000000:
        val -= 0x100000000
    return val


def decode_duration_ms(buf: bytes) -> int | None:
    seconds = 0
    nanos = 0
    saw_field = False
    for fn, wt, val in iter_proto_fields(buf):
        if fn == 1 and wt == 0:
            seconds = to_signed_64(val)
            saw_field = True
        elif fn == 2 and wt == 0:
            nanos = to_signed_32(val)
            saw_field = True
    if not saw_field:
        return None
    ms = seconds * 1000 + round(nanos / 1_000_000)
    return ms if ms >= 0 else None


def decode_model_usage(buf: bytes) -> dict[str, object]:
    input_tokens = 0
    output_tokens = 0
    cache_read_tokens = 0
    request_id = ""
    for fn, wt, val in iter_proto_fields(buf):
        if fn == 2 and wt == 0:
            input_tokens = val
        elif fn == 3 and wt == 0:
            output_tokens = val
        elif fn == 5 and wt == 0:
            cache_read_tokens = val
        elif fn in (7, 11) and wt == 2:
            decoded = val.decode("utf-8", errors="ignore").strip()
            if decoded:
                request_id = decoded
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read_tokens,
        "requestId": request_id,
    }


def decode_step_metadata(buf: bytes) -> tuple[dict[str, object] | None, int | None]:
    step_usage: dict[str, object] | None = None
    gen_metadata_idx: int | None = None
    for fn, wt, val in iter_proto_fields(buf):
        if fn == 9 and wt == 2:
            step_usage = decode_model_usage(val)
        elif fn == 20 and wt == 2:
            for sfn, swt, sval in iter_proto_fields(val):
                if sfn == 3 and swt == 0:
                    gen_metadata_idx = sval
    return step_usage, gen_metadata_idx


def decode_gen_metadata(buf: bytes) -> tuple[dict[str, object] | None, int | None, int | None]:
    gm_usage: dict[str, object] | None = None
    ttft_ms: int | None = None
    stream_ms: int | None = None
    for fn, wt, val in iter_proto_fields(buf):
        if fn == 1 and wt == 2:
            for cfn, cwt, cval in iter_proto_fields(val):
                if cfn == 4 and cwt == 2:
                    gm_usage = decode_model_usage(cval)
                elif cfn == 11 and cwt == 2:
                    ttft_ms = decode_duration_ms(cval)
                elif cfn == 12 and cwt == 2:
                    stream_ms = decode_duration_ms(cval)
    return gm_usage, ttft_ms, stream_ms


def matches_agy_step_gen_metadata(
    step_usage: dict[str, object] | None,
    gm_usage: dict[str, object] | None,
) -> bool:
    if step_usage is None or gm_usage is None:
        return False
    s_req = str(step_usage.get("requestId") or "")
    g_req = str(gm_usage.get("requestId") or "")
    if s_req and g_req:
        return s_req == g_req
    s_tokens = (
        int(step_usage["inputTokens"]),
        int(step_usage["outputTokens"]),
        int(step_usage["cacheReadTokens"]),
    )
    g_tokens = (
        int(gm_usage["inputTokens"]),
        int(gm_usage["outputTokens"]),
        int(gm_usage["cacheReadTokens"]),
    )
    return any(t > 0 for t in s_tokens) and any(t > 0 for t in g_tokens) and s_tokens == g_tokens


def parse_step_idx(key: str) -> int | None:
    parts = key.rsplit(":", 1)
    if len(parts) != 2 or not parts[1].isdigit():
        return None
    return int(parts[1])


def apply_timing(
    payload: dict[str, object],
    ttft_ms: int | None,
    stream_ms: int | None,
) -> None:
    if ttft_ms is not None and ttft_ms > 0:
        s_ms = int(stream_ms) if (stream_ms is not None and stream_ms >= 0) else 0
        t_ms = int(ttft_ms)
        payload["ttft_ms"] = t_ms
        payload["ms"] = t_ms + s_ms
        if s_ms > 0:
            payload["flow_ms"] = s_ms
    elif stream_ms is not None and stream_ms > 0:
        s_ms = int(stream_ms)
        payload["ms"] = s_ms
        payload["flow_ms"] = s_ms


class ConversationTimingReader:
    def __init__(self, kettu_agents_dir: Path) -> None:
        self._agents_dir = kettu_agents_dir
        self._conns: dict[tuple[str, str], sqlite3.Connection | None] = {}
        self._step_cache: dict[tuple[str, str, int], tuple[int | None, int | None] | None] = {}

    def _find_db_path(self, agent_id: str, session_id: str) -> Path | None:
        for app_dir in CONVERSATION_APP_DIRS:
            candidate = self._agents_dir / agent_id / ".gemini" / app_dir / "conversations" / f"{session_id}.db"
            if candidate.is_file():
                return candidate
        return None

    def _get_conn(self, agent_id: str, session_id: str) -> sqlite3.Connection | None:
        cache_key = (agent_id, session_id)
        if cache_key in self._conns:
            return self._conns[cache_key]
        db_path = self._find_db_path(agent_id, session_id)
        conn: sqlite3.Connection | None = None
        if db_path is not None:
            encoded = urllib.parse.quote(str(db_path), safe="/")
            try:
                candidate = sqlite3.connect(f"file:{encoded}?mode=ro", uri=True, timeout=CONV_DB_TIMEOUT_SEC)
                try:
                    candidate.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
                    conn = candidate
                except Exception:
                    try:
                        candidate.close()
                    except Exception:
                        pass
                    raise
            except sqlite3.OperationalError:
                try:
                    wal_path = Path(f"{db_path}-wal")
                    wal_empty_or_missing = (not wal_path.exists()) or wal_path.stat().st_size == 0
                except OSError:
                    wal_empty_or_missing = False
                if wal_empty_or_missing:
                    fallback: sqlite3.Connection | None = None
                    try:
                        fallback = sqlite3.connect(
                            f"file:{encoded}?mode=ro&immutable=1",
                            uri=True,
                            timeout=CONV_DB_TIMEOUT_SEC,
                        )
                        fallback.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
                        conn = fallback
                    except Exception:
                        if fallback is not None:
                            try:
                                fallback.close()
                            except Exception:
                                pass
                        conn = None
            except Exception:
                conn = None
        self._conns[cache_key] = conn
        return conn

    def get(self, agent_id: str, session_id: str, key: str) -> tuple[int | None, int | None] | None:
        if not agent_id or not session_id:
            return None
        step_idx = parse_step_idx(key)
        if step_idx is None:
            return None
        step_key = (agent_id, session_id, step_idx)
        if step_key in self._step_cache:
            return self._step_cache[step_key]

        result: tuple[int | None, int | None] | None = None
        conn = self._get_conn(agent_id, session_id)
        if conn is not None:
            try:
                step_row = conn.execute("SELECT metadata FROM steps WHERE idx = ?", (step_idx,)).fetchone()
                if step_row and step_row[0] is not None and not isinstance(step_row[0], str):
                    step_meta = bytes(step_row[0])
                    step_usage, gm_idx_opt = decode_step_metadata(step_meta)
                    gm_idx = gm_idx_opt if gm_idx_opt is not None else 0
                    gm_row = conn.execute("SELECT data FROM gen_metadata WHERE idx = ?", (gm_idx,)).fetchone()
                    if gm_row and gm_row[0] is not None and not isinstance(gm_row[0], str):
                        gm_data = bytes(gm_row[0])
                        gm_usage, ttft_ms, stream_ms = decode_gen_metadata(gm_data)
                        if matches_agy_step_gen_metadata(step_usage, gm_usage):
                            result = (ttft_ms, stream_ms)
            except Exception:
                result = None

        self._step_cache[step_key] = result
        return result

    def close(self) -> None:
        for conn in self._conns.values():
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        self._conns.clear()


def build_payload(row: tuple, timing: tuple[int | None, int | None] | None = None) -> dict:
    (
        key,
        agent_id,
        session_id,
        raw_model,
        at_ms,
        inp,
        out,
        reasoning,
        cache_read,
        cache_write,
        cache_write_1h,
        cost,
    ) = row

    model_name = raw_model if isinstance(raw_model, str) else str(raw_model or "")
    raw_model_clean = model_name.strip()
    base_model, effort = split_model_effort(raw_model_clean)

    in_tokens = to_non_negative_int(inp)
    out_tokens = to_non_negative_int(out)
    cache_read_tokens = to_non_negative_int(cache_read)
    cache_write_tokens = to_non_negative_int(cache_write)

    payload: dict[str, object] = {
        "t": format_rfc3339_ms(at_ms),
        "agent": "kettu",
        "provider": "antigravity",
        "providerAccount": str(agent_id or ""),
        "model": base_model,
        "req": raw_model_clean,
        "served": base_model,
        "in": in_tokens,
        "out": out_tokens,
        "cache_read": cache_read_tokens,
        "cache_write": cache_write_tokens,
        "status": 200,
        "rid": f"kettu-agy:{key}",
    }

    if effort is not None:
        payload["effort"] = effort

    if cache_write_1h is not None:
        cw_1h = int(cache_write_1h)
        if 0 < cw_1h <= cache_write_tokens:
            payload["cache_write_1h"] = cw_1h

    if reasoning is not None:
        r_tokens = int(reasoning)
        if r_tokens > 0:
            payload["reasoning"] = r_tokens

    if cost is not None:
        cost_val = float(cost)
        if math.isfinite(cost_val) and cost_val >= 0:
            payload["cost"] = cost_val

    if isinstance(session_id, str) and session_id.strip():
        payload["session"] = session_id

    if timing is not None:
        apply_timing(payload, timing[0], timing[1])

    return payload


def sanitize_sample(payload: dict) -> dict:
    sample = dict(payload)
    if "session" in sample:
        sample["session"] = "<redacted>"
    sample["rid"] = "kettu-agy:<redacted>"
    return sample


def atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        finally:
            raise


def load_reported_keys(state_path: Path) -> set[str]:
    if not state_path.is_file():
        return set()
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[{now_local_stamp()}] warn: failed to read state file, starting fresh ({exc})", file=sys.stderr)
        return set()
    keys = data.get("reported_keys") if isinstance(data, dict) else None
    if not isinstance(keys, list):
        return set()
    return {str(k) for k in keys if isinstance(k, str)}


def read_usage_rows(db_path: Path, agent_like: str) -> list[tuple]:
    uri = f"file:{urllib.parse.quote(str(db_path), safe='/')}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=5.0)
    try:
        cur = conn.execute(USAGE_QUERY, (agent_like,))
        return cur.fetchall()
    finally:
        conn.close()


def post_batch(url: str, batch: list[dict]) -> int:
    body = json.dumps(batch, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
        resp.read()
        return resp.status


def print_dry_run_summary(items: list[tuple[str, dict]]) -> None:
    print(f"[{now_local_stamp()}] dry-run: {len(items)} pending record(s)")
    if not items:
        return
    with_timing = sum(1 for _, p in items if "ttft_ms" in p or "ms" in p)
    print(f"with timing (ttft_ms/ms): {with_timing}/{len(items)}")
    by_agent: collections.Counter[str] = collections.Counter()
    by_model: collections.Counter[str] = collections.Counter()
    for _, payload in items:
        by_agent[str(payload["providerAccount"])] += 1
        effort = payload.get("effort")
        model_label = f"{payload['model']} (effort={effort})" if effort else str(payload["model"])
        by_model[model_label] += 1

    print("by agent_id:")
    for agent_id, count in sorted(by_agent.items()):
        print(f"  {agent_id}: {count}")
    print("by model:")
    for model_label, count in sorted(by_model.items()):
        print(f"  {model_label}: {count}")
    print("sample payload:")
    print(json.dumps(sanitize_sample(items[0][1]), ensure_ascii=False, indent=2))


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Incrementally report Kettu standalone Antigravity usage.db rows to Magpie."
    )
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH, help="Path to Kettu usage.db.")
    parser.add_argument("--state", type=Path, default=DEFAULT_STATE_PATH, help="Path to incremental state JSON.")
    parser.add_argument(
        "--kettu-agents-dir",
        type=Path,
        default=DEFAULT_KETTU_AGENTS_DIR,
        help="Path to Kettu agents directory containing per-instance conversation DBs.",
    )
    parser.add_argument("--url", default=DEFAULT_URL, help="Magpie usage reporting endpoint URL.")
    parser.add_argument("--agent-like", default=DEFAULT_AGENT_LIKE, help="SQL LIKE pattern for agent_id.")
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE, help="Records per POST batch.")
    parser.add_argument("--dry-run", action="store_true", help="Print pending summary and sample payload only.")
    parser.add_argument("--reset-state", action="store_true", help="Ignore local state and resubmit all matches.")
    parser.add_argument("--verbose", action="store_true", help="Print summary even when there are no new records.")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero when Magpie is unreachable.")
    args = parser.parse_args()

    if args.batch_size < 1:
        print(f"[{now_local_stamp()}] error: --batch-size must be >= 1", file=sys.stderr)
        return 2

    lock_fd = os.open(LOCK_PATH, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if args.verbose:
                print(f"[{now_local_stamp()}] skipped: another sync instance is running")
            return 0

        if not args.db.is_file():
            if args.verbose:
                print(f"[{now_local_stamp()}] skipped: usage.db not found")
            return 0

        reported_keys = set() if args.reset_state else load_reported_keys(args.state)
        persisted_keys = load_reported_keys(args.state) if args.reset_state else set(reported_keys)

        rows = read_usage_rows(args.db, args.agent_like)
        pending_rows: list[tuple[str, tuple]] = []
        for row in rows:
            key = str(row[0])
            if key in reported_keys:
                continue
            pending_rows.append((key, row))

        pending: list[tuple[str, dict]] = []
        if pending_rows:
            timing_reader = ConversationTimingReader(args.kettu_agents_dir)
            try:
                for key, row in pending_rows:
                    agent_id = str(row[1] or "")
                    session_id = str(row[2] or "").strip()
                    timing = timing_reader.get(agent_id, session_id, key)
                    pending.append((key, build_payload(row, timing=timing)))
            finally:
                timing_reader.close()

        if args.dry_run:
            print_dry_run_summary(pending)
            return 0

        if not pending:
            if args.verbose:
                print(f"[{now_local_stamp()}] up to date: 0 new records")
            return 0

        total_reported = 0
        for start in range(0, len(pending), args.batch_size):
            chunk = pending[start : start + args.batch_size]
            batch_payloads = [payload for _, payload in chunk]
            try:
                status = post_batch(args.url, batch_payloads)
            except urllib.error.HTTPError as exc:
                print(
                    f"[{now_local_stamp()}] error: HTTP {exc.code} after reporting {total_reported} record(s)",
                    file=sys.stderr,
                )
                return 1
            except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as exc:
                if args.strict:
                    print(
                        f"[{now_local_stamp()}] error: endpoint unreachable ({exc.reason if isinstance(exc, urllib.error.URLError) else exc})",
                        file=sys.stderr,
                    )
                    return 1
                if args.verbose or total_reported > 0:
                    print(
                        f"[{now_local_stamp()}] deferred: endpoint unreachable after {total_reported} record(s)"
                    )
                return 0

            if not (200 <= status < 300):
                print(
                    f"[{now_local_stamp()}] error: unexpected HTTP {status} after reporting {total_reported} record(s)",
                    file=sys.stderr,
                )
                return 1

            for key, _ in chunk:
                persisted_keys.add(key)
            atomic_write_json(args.state, {"reported_keys": sorted(persisted_keys)})
            total_reported += len(chunk)

        print(f"[{now_local_stamp()}] reported {total_reported} records (agent=kettu, provider=antigravity)")
        return 0
    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    sys.exit(main())
