"""Private China-day model and agent totals from the existing activity collector's events."""

from collections import defaultdict
from contextlib import closing
import datetime as dt
import hashlib
import json
import math
import os
from pathlib import Path
import pwd
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import time
import types
import urllib.parse

FIELDS = ("input", "output", "cacheRead")
MAX_DAILY_MODELS = 24
MAX_DAILY_AGENTS = 64
MAX_LABEL_LENGTH = 120
MAX_CODEX_FILES = 4096
MAX_CODEX_FILE_BYTES = 64 * 1024 * 1024
MAX_CODEX_SCAN_BYTES = 256 * 1024 * 1024
MAX_OPENCODE_ROWS = 100_000
MAX_OPENCODE_MESSAGE_BYTES = 1024 * 1024
MAX_OPENCODE_READ_SECONDS = 12
MAX_AGY_FILES = 1024
MAX_AGY_FILE_BYTES = 256 * 1024 * 1024
MAX_AGY_SCAN_BYTES = 512 * 1024 * 1024
MAX_AGY_LINE_BYTES = 2 * 1024 * 1024
MAX_AGY_READ_SECONDS = 25
MAX_AGY_AGENT_READ_SECONDS = 12
MAX_AGY_METADATA_BYTES = 16 * 1024 * 1024
MAX_FREEHAND_FILES = 1024
MAX_FREEHAND_FILE_BYTES = 64 * 1024 * 1024
MAX_FREEHAND_SCAN_BYTES = 256 * 1024 * 1024
MAX_FREEHAND_LINE_BYTES = 2 * 1024 * 1024
MAX_FREEHAND_READ_SECONDS = 12
MAX_HEADER_BYTES = 256 * 1024
MAX_CONTINUITY_BYTES = 2 * 1024 * 1024
MAX_CLOSED_INTERVALS = 2048
CONTINUITY_RETENTION_DAYS = 65
WRITER_CADENCE_SECONDS = 300
MAX_CONTINUITY_GAP_SECONDS = 450
MAX_SAMPLE_SPAN_SECONDS = 450
PROVIDERS = {"agy", "claude", "codex", "copilot", "freehand", "hermes", "opencode", "pi"}
AGY_BYOM_MODEL = "MODEL_GOOGLE_GEMINI_INTERNAL_BYOM"
AGY_EFFORT_SUFFIX = re.compile(r"-(?:low|medium|high|xhigh|max)$", re.I)
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.+-]*(?:/[A-Za-z0-9][A-Za-z0-9_.+-]*)?")
TOKEN_LIKE_MODEL = re.compile(
    r"(?i)\b(?:om[dg]_|sk[-_]|rk_(?:live|test)_|xai-|gsk_|csk-|hf_|gh[pousr]_|github_pat_|"
    r"gl(?:pat|dt|rtr?)-|xox[abposr]-|xapp-|akia|asia|aiza|npm_|ntn_|pplx-|whsec_|bak_)[A-Za-z0-9_-]{16,}"
    r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
)
WORKSPACE_ID_RE = re.compile(r"^w[0-9A-Za-z]+$")
PANE_ID_RE = re.compile(r"^w[0-9A-Za-z]+:p[0-9A-Za-z]+$")
UUID_RE = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
UUID_FILE_RE = re.compile(r"-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$", re.I)
MAX_COUNT = 2**53 - 1


def eligible_machines(collector, machines, at):
    if at is None:
        return machines
    return [{**machine, "tokens": [row for row in machine.get("tokens", [])
              if (timestamp := collector.instant(row.get("at"))) is not None and timestamp < at]}
            for machine in machines]


def model_label(provider, model):
    return (isinstance(provider, str) and provider in PROVIDERS and isinstance(model, str)
            and len(model) <= 120 and model.lower() != "unknown" and MODEL.fullmatch(model))


def daily_models(collector, machines, snapshot):
    days = {row["day"] for source in (snapshot.get("localHistory", {}).get("daily", []), snapshot["daily"])
            for row in source if "day" in row and row.get("tokenStatus") != "unavailable"}
    if not days:
        return {}
    groups = defaultdict(dict)
    seen = set()
    for machine in machines:
        for record in machine.get("tokens", []):
            key = record["key"]
            if key in seen:
                continue
            seen.add(key)
            day = collector.day(collector.instant(record["at"]))
            model, provider = record.get("model"), record.get("provider")
            counts = {field: collector.count(record.get(field)) for field in FIELDS}
            if day not in days or not model_label(provider, model) or not any(counts.values()):
                continue
            row = groups[day].setdefault((provider, model), {"provider": provider, "model": model, **dict.fromkeys(FIELDS, 0)})
            for field in FIELDS:
                row[field] += counts[field]
    return {day: sorted(rows.values(), key=lambda row: (
        -sum(row[field] for field in FIELDS), row["model"], row["provider"]))[:MAX_DAILY_MODELS]
        for day, rows in groups.items()}


def validate_models(rows, totals):
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_DAILY_MODELS:
        return None
    seen, amounts, result = set(), dict.fromkeys(FIELDS, 0), []
    for row in rows:
        try:
            provider, model = row["provider"], row["model"]
            values = {field: row[field] for field in FIELDS}
        except (KeyError, TypeError):
            return None
        if not model_label(provider, model) or (provider, model) in seen or not any(values.values()) or any(
                type(value) is not int or not 0 <= value <= MAX_COUNT for value in values.values()):
            return None
        seen.add((provider, model))
        for field in FIELDS:
            amounts[field] += values[field]
        result.append({"provider": provider, "model": model, **values})
    if any(amounts[field] > totals[field] for field in FIELDS):
        return None
    return result


def _clean_label(value):
    if not isinstance(value, str) or not value or len(value) > MAX_LABEL_LENGTH:
        return None
    if value.strip() != value or any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    return value


def _utc_instant(value):
    if isinstance(value, dt.datetime):
        return value.replace(tzinfo=dt.timezone.utc) if value.tzinfo is None else value.astimezone(dt.timezone.utc)
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.replace(tzinfo=dt.timezone.utc) if parsed.tzinfo is None else parsed.astimezone(dt.timezone.utc)


def _iso_utc(value):
    return _utc_instant(value).isoformat().replace("+00:00", "Z")


def _opencode_event(message_id, session_id, started, payload, current, classify, start_ms, end_ms):
    if not isinstance(payload, dict):
        raise ValueError
    if not current and payload.get("role") != "assistant":
        return None
    timing = payload.get("time")
    if not isinstance(timing, dict):
        raise ValueError
    completed = timing.get("completed")
    if completed is None:
        return None
    if type(completed) is not int:
        raise ValueError
    if not start_ms <= completed < end_ms:
        return None
    if type(started) is not int or started > completed or not _clean_label(message_id) or not _clean_label(session_id):
        raise ValueError
    tokens = payload.get("tokens")
    if tokens is None and "tokens" not in payload:
        return None
    if not isinstance(tokens, dict) or not isinstance(cache := tokens.get("cache"), dict):
        raise ValueError
    incoming, outgoing, reasoning, cached, cache_write = (
        tokens.get("input"), tokens.get("output"), tokens.get("reasoning"), cache.get("read"), cache.get("write")
    )
    counts = (incoming, outgoing, reasoning, cached, cache_write)
    if any(type(value) is not int or value < 0 for value in counts) or sum(counts) > MAX_COUNT:
        raise ValueError
    if not any(counts):
        return None
    model = payload.get("model")
    model = (model.get("id") if isinstance(model, dict) else None) if current else payload.get("modelID")
    path = payload.get("path")
    cwd = path.get("cwd") if isinstance(path, dict) else None
    if not isinstance(cwd, str) or not cwd.startswith("/") or len(cwd) > 4096 or "\0" in cwd:
        cwd = None
    category = classify(cwd)
    key = hashlib.sha256(f"opencode\0{session_id}\0{message_id}".encode()).hexdigest()
    return {
        "key": key, "at": _iso_utc(dt.datetime.fromtimestamp(completed / 1000, dt.timezone.utc)),
        "provider": "opencode", "category": category if category in ("personal", "work", "unclassified") else "unclassified",
        "model": model if model_label("opencode", model) and not TOKEN_LIKE_MODEL.search(model) else "unknown",
        "input": incoming + cache_write, "output": outgoing + reasoning,
        "cacheRead": cached, "cacheWrite": cache_write, "reasoning": reasoning,
    }


def _opencode_db_files(home, env):
    selected = env.get("OPENCODE_DB")
    if selected == ":memory:":
        return [], None
    data_home = Path(env.get("XDG_DATA_HOME") or "")
    if not data_home.is_absolute():
        data_home = Path(home) / ".local/share"
    primary = data_home / "opencode" / (selected or "opencode.db")
    files = []
    discovery_error = None
    try:
        if not stat.S_ISREG(primary.lstat().st_mode):
            return [], "InvalidDatabase"
        files.append(primary)
    except FileNotFoundError:
        if selected:
            return [], "MissingDatabase"
    except OSError:
        return [], "DatabaseReadError"
    if not selected:
        isolated_dir = primary.parent / "isolated"
        try:
            isolated_stat = isolated_dir.lstat()
        except FileNotFoundError:
            isolated_stat = None
        except OSError:
            isolated_stat = None
            discovery_error = "DatabaseReadError"
        if isolated_stat is not None and stat.S_ISDIR(isolated_stat.st_mode):
            try:
                regular_dbs = []
                for entry in sorted(isolated_dir.iterdir(), key=lambda p: p.name):
                    if entry.suffix != ".db":
                        continue
                    try:
                        if stat.S_ISREG(entry.lstat().st_mode):
                            regular_dbs.append(entry)
                    except OSError:
                        discovery_error = discovery_error or "DatabaseReadError"
                if len(regular_dbs) > 64:
                    discovery_error = discovery_error or "ReadLimit"
                files.extend(regular_dbs[:64])
            except OSError:
                discovery_error = discovery_error or "DatabaseReadError"
    return files, discovery_error


def opencode_events(home, classify, start, end, *, env=None):
    """Return sanitized machine events and a coverage error code, if any."""
    env = os.environ if env is None else env
    files, discovery_error = _opencode_db_files(home, env)
    if not files:
        return [], discovery_error

    start_ms, end_ms = start.timestamp() * 1000, end.timestamp() * 1000
    deadline = time.monotonic() + MAX_OPENCODE_READ_SECONDS
    events, seen, error, scanned = [], set(), discovery_error, 0
    payload = "CASE WHEN typeof(msg.data) = 'text' AND length(CAST(msg.data AS BLOB)) <= :max_bytes THEN msg.data END"
    for file in files:
        if scanned >= MAX_OPENCODE_ROWS or time.monotonic() >= deadline:
            return events, "ReadLimit"
        try:
            with closing(sqlite3.connect(file.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
                db.execute("PRAGMA query_only = ON")
                db.execute("PRAGMA trusted_schema = OFF")
                db.set_progress_handler(lambda: int(time.monotonic() >= deadline), 10_000)
                db.execute("BEGIN")
                tables = {name for name, in db.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_message', 'message')"
                )}
                if not tables:
                    error = error or "UnsupportedSchema"
                    continue
                for table in ("session_message", "message"):
                    if table not in tables:
                        continue
                    current = table == "session_message"
                    if current:
                        predicate = "AND msg.type = 'assistant'"
                    elif "session_message" in tables:
                        predicate = ("AND NOT EXISTS (SELECT 1 FROM session_message AS migrated "
                                     "WHERE migrated.session_id = msg.session_id AND migrated.id = msg.id)")
                    else:
                        predicate = ""
                    try:
                        rows = db.execute(f"""
                            SELECT msg.id, msg.session_id, msg.time_created, CAST({payload} AS BLOB)
                            FROM {table} AS msg
                            WHERE msg.time_created < :end {predicate}
                              AND (msg.time_created >= :start OR CASE WHEN json_valid({payload})
                                   THEN json_extract({payload}, '$.time.completed') >= :start END)
                            ORDER BY msg.time_created DESC, msg.id
                            LIMIT :limit
                        """, {"start": start_ms, "end": end_ms, "max_bytes": MAX_OPENCODE_MESSAGE_BYTES,
                              "limit": MAX_OPENCODE_ROWS - scanned + 1})
                        for message_id, session_id, started, data in rows:
                            if scanned >= MAX_OPENCODE_ROWS or time.monotonic() >= deadline:
                                return events, "ReadLimit"
                            scanned += 1
                            try:
                                event = _opencode_event(message_id, session_id, started, json.loads(data),
                                                        current, classify, start_ms, end_ms)
                            except (TypeError, ValueError, RecursionError):
                                error = error or "MalformedUsage"
                                continue
                            if event and event["key"] not in seen:
                                seen.add(event["key"])
                                events.append(event)
                    except sqlite3.Error:
                        if time.monotonic() >= deadline:
                            return events, "ReadLimit"
                        error = "DatabaseReadError"
        except (OSError, sqlite3.Error, ValueError):
            if time.monotonic() >= deadline:
                return events, "ReadLimit"
            error = "DatabaseReadError"
    return events, error


def _agy_file_uri_path(uri):
    if not isinstance(uri, str) or not uri.startswith("file://"):
        return None
    parsed = urllib.parse.urlsplit(uri)
    if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
        return None
    path = urllib.parse.unquote(parsed.path)
    if not os.path.isabs(path) or len(path) > 4096 or "\0" in path:
        return None
    return path


def _agy_open_regular(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    stream = os.fdopen(fd, "rb")
    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
        stream.close()
        raise ValueError("Non-regular Antigravity file")
    return stream


def _agy_first_workspace(uris):
    if not isinstance(uris, list):
        return None
    for uri in uris:
        path = _agy_file_uri_path(uri)
        if path is not None:
            return path
    return None


def _agy_workspaces(agy_home):
    workspaces = {}
    meta_file = agy_home / "cache" / "conversation_metadata.json"
    try:
        if not meta_file.parent.is_symlink() and not meta_file.is_symlink():
            with _agy_open_regular(meta_file) as stream:
                raw = stream.read(MAX_AGY_METADATA_BYTES + 1)
            if len(raw) <= MAX_AGY_METADATA_BYTES:
                data = json.loads(raw)
                conversations = data.get("conversations") if isinstance(data, dict) else None
                if isinstance(conversations, dict):
                    for sid, entry in conversations.items():
                        if not isinstance(sid, str) or not UUID_RE.fullmatch(sid) or not isinstance(entry, dict):
                            continue
                        summary = entry.get("summary")
                        workspace = _agy_first_workspace(summary.get("WorkspaceURIs") if isinstance(summary, dict) else None)
                        if workspace is not None:
                            workspaces[sid.lower()] = workspace
    except (OSError, ValueError):
        pass

    db_file = agy_home / "conversation_summaries.db"
    try:
        info = db_file.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_AGY_METADATA_BYTES:
            return workspaces
    except OSError:
        return workspaces

    def load_db(target, *, uri=False):
        connect_target = target.resolve().as_uri() + "?mode=ro" if uri else str(target)
        with closing(sqlite3.connect(connect_target, uri=uri, timeout=1)) as db:
            db.execute("PRAGMA query_only = ON")
            db.execute("PRAGMA trusted_schema = OFF")
            for sid, raw_uris in db.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries"):
                if not isinstance(sid, str) or not UUID_RE.fullmatch(sid) or not isinstance(raw_uris, str):
                    continue
                key = sid.lower()
                if key in workspaces:
                    continue
                try:
                    workspace = _agy_first_workspace(json.loads(raw_uris))
                except ValueError:
                    continue
                if workspace is not None:
                    workspaces[key] = workspace

    try:
        load_db(db_file, uri=True)
    except sqlite3.Error:
        try:
            with tempfile.TemporaryDirectory(prefix="agy-summaries-") as temporary:
                tmp_dir = Path(temporary)
                for suffix in ("", "-wal", "-shm"):
                    source = agy_home / f"conversation_summaries.db{suffix}"
                    try:
                        src_info = source.lstat()
                    except OSError:
                        continue
                    if not stat.S_ISREG(src_info.st_mode) or src_info.st_size > MAX_AGY_METADATA_BYTES:
                        continue
                    with _agy_open_regular(source) as src, open(tmp_dir / source.name, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                load_db(tmp_dir / "conversation_summaries.db", uri=False)
        except (OSError, sqlite3.Error, ValueError):
            pass
    return workspaces


def _agy_model_name(raw):
    cleaned = _clean_label(raw)
    if cleaned is None or cleaned == AGY_BYOM_MODEL:
        return "unknown"
    normalized = AGY_EFFORT_SUFFIX.sub("", cleaned)
    return normalized if model_label("agy", normalized) and not TOKEN_LIKE_MODEL.search(normalized) else "unknown"


def _agy_event(session_id, line_no, payload, workspace, classify, start, end, fallback_model="unknown"):
    if not isinstance(payload, dict):
        raise ValueError
    row_type = payload.get("type")
    if row_type not in ("PLANNER_RESPONSE", "CHECKPOINT"):
        return None
    raw_at = payload.get("created_at")
    if raw_at is None:
        return None
    at = _utc_instant(raw_at)
    if at is None:
        raise ValueError
    if not start <= at < end:
        return None
    incoming = payload.get("input_tokens")
    outgoing = payload.get("output_tokens")
    if incoming is None and outgoing is None:
        return None
    cached = payload.get("cache_read_tokens", 0)
    if cached is None:
        cached = 0
    counts = (incoming, outgoing, cached)
    if any(type(value) is not int or value < 0 for value in counts) or sum(counts) > MAX_COUNT:
        raise ValueError
    if not any(counts):
        return None
    step_index = payload.get("step_index")
    step_token = f"step:{step_index}" if type(step_index) is int and step_index >= 0 else f"line:{line_no}"
    category = classify(workspace)
    key = hashlib.sha256(f"agy\0{session_id}\0{step_token}".encode()).hexdigest()
    model = _agy_model_name(payload.get("model"))
    if row_type == "CHECKPOINT" and model == "unknown":
        model = _agy_model_name(fallback_model)
    return {
        "key": key,
        "at": _iso_utc(at),
        "provider": "agy",
        "category": category if category in ("personal", "work", "unclassified") else "unclassified",
        "model": model,
        "input": incoming,
        "output": outgoing,
        "cacheRead": cached,
        "cacheWrite": 0,
        "reasoning": 0,
    }


def agy_events(home, classify, start, end):
    """Return sanitized Antigravity CLI (agy) token events and a coverage error code, if any."""
    gemini_dir = Path(home) / ".gemini"
    agy_home = gemini_dir / "antigravity-cli"
    brain = agy_home / "brain"
    try:
        if gemini_dir.is_symlink():
            return [], "InvalidLogPath"
        if agy_home.is_symlink():
            return [], "InvalidLogPath"
        if not agy_home.exists():
            return [], None
        if not agy_home.is_dir():
            return [], "InvalidLogPath"
        if brain.is_symlink():
            return [], "InvalidLogPath"
        if not brain.exists():
            return [], None
        if not brain.is_dir():
            return [], "InvalidLogPath"
    except OSError:
        return [], "LogReadError"

    candidates = []
    error = None
    try:
        entries = list(brain.iterdir())
    except OSError:
        return [], "LogReadError"

    for entry in entries:
        if not UUID_RE.fullmatch(entry.name):
            continue
        try:
            if entry.is_symlink() or not entry.is_dir():
                continue
            sys_dir = entry / ".system_generated"
            logs_dir = sys_dir / "logs"
            transcript = logs_dir / "transcript.jsonl"
            if sys_dir.is_symlink() or logs_dir.is_symlink() or transcript.is_symlink():
                error = error or "InvalidLogPath"
                continue
            if not transcript.exists():
                continue
            info = transcript.lstat()
            if not stat.S_ISREG(info.st_mode):
                error = error or "InvalidLogPath"
                continue
            if info.st_size > MAX_AGY_FILE_BYTES:
                error = error or "FileBudget"
                continue
            candidates.append((info.st_mtime_ns, entry.name.lower(), transcript))
        except OSError:
            error = error or "LogReadError"

    if not candidates:
        return [], error

    candidates.sort(key=lambda item: (-item[0], item[1]))
    if len(candidates) > MAX_AGY_FILES:
        candidates = candidates[:MAX_AGY_FILES]
        error = error or "ReadLimit"

    workspaces = _agy_workspaces(agy_home)
    deadline = time.monotonic() + MAX_AGY_READ_SECONDS
    events, seen, scanned_bytes = [], set(), 0
    for _, sid, transcript in candidates:
        if time.monotonic() >= deadline or scanned_bytes >= MAX_AGY_SCAN_BYTES:
            return events, error or "ReadLimit"
        workspace = workspaces.get(sid)
        try:
            with _agy_open_regular(transcript) as stream:
                size = os.fstat(stream.fileno()).st_size
                if size > MAX_AGY_FILE_BYTES:
                    error = error or "FileBudget"
                    continue
                if scanned_bytes + size > MAX_AGY_SCAN_BYTES:
                    return events, error or "ReadLimit"
                scanned_bytes += size
                line_no = 0
                last_known_model = "unknown"
                while True:
                    if time.monotonic() >= deadline:
                        return events, error or "ReadLimit"
                    raw_line = stream.readline(MAX_AGY_LINE_BYTES + 1)
                    if not raw_line:
                        break
                    line_no += 1
                    if len(raw_line) > MAX_AGY_LINE_BYTES:
                        error = error or "MalformedUsage"
                        break
                    text = raw_line.decode("utf-8", errors="strict").strip()
                    if not text:
                        continue
                    try:
                        row = json.loads(text)
                        if isinstance(row, dict) and row.get("type") == "PLANNER_RESPONSE":
                            last_known_model = _agy_model_name(row.get("model"))
                        event = _agy_event(sid, line_no, row, workspace, classify, start, end, last_known_model)
                    except (TypeError, ValueError, RecursionError):
                        error = error or "MalformedUsage"
                        continue
                    if event and event["key"] not in seen:
                        seen.add(event["key"])
                        events.append(event)
        except (OSError, UnicodeError, ValueError):
            error = error or "LogReadError"
    return events, error


def _freehand_session_cwd(session_dir):
    session_file = session_dir / "session.json"
    try:
        if session_file.is_symlink() or not session_file.exists():
            return None
        with _agy_open_regular(session_file) as stream:
            raw = stream.read(MAX_HEADER_BYTES + 1)
        if len(raw) > MAX_HEADER_BYTES:
            return None
        data = json.loads(raw.decode("utf-8", errors="strict"))
    except (OSError, UnicodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    cwd = data.get("cwd")
    if isinstance(cwd, str) and cwd.startswith("/") and len(cwd) <= 4096 and "\0" not in cwd:
        return cwd
    return None


def _freehand_model_name(raw):
    cleaned = _clean_label(raw)
    if cleaned is None:
        return "unknown"
    return cleaned if model_label("freehand", cleaned) and not TOKEN_LIKE_MODEL.search(cleaned) else "unknown"


def _freehand_event(session_dir, line_no, payload, session_cwd, classify, start, end):
    if not isinstance(payload, dict):
        raise ValueError
    if payload.get("kind") != "model_call":
        return None
    ts = payload.get("ts")
    if ts is None or isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
        raise ValueError
    try:
        event_at = dt.datetime.fromtimestamp(ts, dt.timezone.utc)
    except (OSError, OverflowError, ValueError):
        raise ValueError from None
    if not start <= event_at < end:
        return None
    raw_in = payload.get("input_tokens")
    raw_out = payload.get("output_tokens")
    if raw_in is None and raw_out is None:
        return None
    incoming_total = 0 if raw_in is None else raw_in
    outgoing = 0 if raw_out is None else raw_out
    cached = 0 if payload.get("cached_tokens") is None else payload.get("cached_tokens")
    cache_write = 0 if payload.get("cache_write_tokens") is None else payload.get("cache_write_tokens")
    reasoning = 0 if payload.get("reasoning_tokens") is None else payload.get("reasoning_tokens")
    raw_counts = (incoming_total, outgoing, cached, cache_write, reasoning)
    if any(type(value) is not int or value < 0 or value > MAX_COUNT for value in raw_counts):
        raise ValueError
    # Freehand journal input_tokens includes cached_tokens and cache_write_tokens; output_tokens includes reasoning_tokens.
    plain_input = max(incoming_total - cached - cache_write, 0)
    fresh_input = plain_input + cache_write
    if fresh_input + outgoing + cached > MAX_COUNT:
        raise ValueError
    if not any((fresh_input, outgoing, cached)):
        return None
    row_cwd = payload.get("cwd")
    if isinstance(row_cwd, str) and row_cwd.startswith("/") and len(row_cwd) <= 4096 and "\0" not in row_cwd:
        cwd = row_cwd
    else:
        cwd = session_cwd
    category = classify(cwd)
    turn = payload.get("turn")
    key = hashlib.sha256(f"freehand\0{session_dir}\0{line_no}\0{turn}\0{ts}".encode()).hexdigest()
    model = _freehand_model_name(payload.get("model") or payload.get("request_model"))
    return {
        "key": key,
        "at": _iso_utc(event_at),
        "provider": "freehand",
        "category": category if category in ("personal", "work", "unclassified") else "unclassified",
        "model": model,
        "input": fresh_input,
        "output": outgoing,
        "cacheRead": cached,
        "cacheWrite": cache_write,
        "reasoning": min(reasoning, outgoing),
    }


def freehand_events(home, classify, start, end):
    """Return sanitized Freehand token events and a coverage error code, if any."""
    freehand_dir = Path(home) / ".freehand"
    sessions_dir = freehand_dir / "sessions"
    try:
        if freehand_dir.is_symlink():
            return [], "InvalidLogPath"
        if not freehand_dir.exists():
            return [], None
        if not freehand_dir.is_dir():
            return [], "InvalidLogPath"
        if sessions_dir.is_symlink():
            return [], "InvalidLogPath"
        if not sessions_dir.exists():
            return [], None
        if not sessions_dir.is_dir():
            return [], "InvalidLogPath"
    except OSError:
        return [], "LogReadError"

    candidates = []
    error = None
    try:
        entries = list(sessions_dir.iterdir())
    except OSError:
        return [], "LogReadError"

    for entry in entries:
        try:
            if entry.is_symlink() or not entry.is_dir():
                continue
            log_dir = entry / "log"
            journal = log_dir / "journal.jsonl"
            if log_dir.is_symlink() or journal.is_symlink():
                error = error or "InvalidLogPath"
                continue
            if not journal.exists():
                continue
            info = journal.lstat()
            if not stat.S_ISREG(info.st_mode):
                error = error or "InvalidLogPath"
                continue
            if info.st_size > MAX_FREEHAND_FILE_BYTES:
                error = error or "FileBudget"
                continue
            candidates.append((info.st_mtime_ns, entry.name, entry, journal))
        except OSError:
            error = error or "LogReadError"

    if not candidates:
        return [], error

    candidates.sort(key=lambda item: (-item[0], item[1]))
    if len(candidates) > MAX_FREEHAND_FILES:
        candidates = candidates[:MAX_FREEHAND_FILES]
        error = error or "ReadLimit"

    deadline = time.monotonic() + MAX_FREEHAND_READ_SECONDS
    events, seen, scanned_bytes = [], set(), 0
    for _, session_name, session_dir, journal in candidates:
        if time.monotonic() >= deadline or scanned_bytes >= MAX_FREEHAND_SCAN_BYTES:
            return events, error or "ReadLimit"
        session_cwd = _freehand_session_cwd(session_dir)
        try:
            with _agy_open_regular(journal) as stream:
                size = os.fstat(stream.fileno()).st_size
                if size > MAX_FREEHAND_FILE_BYTES:
                    error = error or "FileBudget"
                    continue
                if scanned_bytes + size > MAX_FREEHAND_SCAN_BYTES:
                    return events, error or "ReadLimit"
                scanned_bytes += size
                line_no = 0
                while True:
                    if time.monotonic() >= deadline:
                        return events, error or "ReadLimit"
                    raw_line = stream.readline(MAX_FREEHAND_LINE_BYTES + 1)
                    if not raw_line:
                        break
                    line_no += 1
                    if len(raw_line) > MAX_FREEHAND_LINE_BYTES:
                        error = error or "MalformedUsage"
                        break
                    text = raw_line.decode("utf-8", errors="strict").strip()
                    if not text:
                        continue
                    try:
                        row = json.loads(text)
                        event = _freehand_event(session_name, line_no, row, session_cwd, classify, start, end)
                    except (TypeError, ValueError, RecursionError):
                        error = error or "MalformedUsage"
                        continue
                    if event and event["key"] not in seen:
                        seen.add(event["key"])
                        events.append(event)
        except (OSError, UnicodeError, ValueError):
            error = error or "LogReadError"
    return events, error


def _occupant_id(pane_id, name, source, value):
    raw = f"{pane_id}\0{name}\0{source}\0{value}".encode("utf-8")
    return "o" + hashlib.sha256(raw).hexdigest()[:16]


def _root_of(sid, parents):
    cur = sid
    visited = set()
    while cur in parents and cur not in visited:
        visited.add(cur)
        cur = parents[cur]
    return cur


def _herdr_binary(home):
    found = shutil.which("herdr")
    if found:
        return found
    for candidate in (home / ".local/bin/herdr", Path("/opt/homebrew/bin/herdr"), Path("/usr/local/bin/herdr")):
        if candidate.is_file() and not candidate.is_symlink() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _run_herdr(home, args, herdr_runner=None):
    if herdr_runner is not None:
        return herdr_runner(args)
    try:
        real_home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
    except KeyError:
        return None
    if os.environ.get("OMB_SEALED_FIXTURE") or home.resolve() != real_home or Path.home().resolve() != real_home:
        return None
    binary = _herdr_binary(home)
    if not binary:
        return None
    try:
        return subprocess.check_output(
            [binary, *args], text=True, timeout=4, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _herdr_sock_generation(home):
    sock = home / ".config/herdr/herdr.sock"
    try:
        st = os.stat(sock, follow_symlinks=False)
    except OSError:
        return None
    if not stat.S_ISSOCK(st.st_mode):
        return None
    return f"sock:{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}"


def sample_herdr(config=None, *, at=None, herdr_runner=None):
    home_value = config.get("home") if isinstance(config, dict) else None
    home = Path(home_value).expanduser() if isinstance(home_value, str) and home_value else Path.home()
    sampled_at = _utc_instant(at) if at is not None else dt.datetime.now(dt.timezone.utc)
    if sampled_at is None:
        return None
    sock_before = _herdr_sock_generation(home) if herdr_runner is None else None
    ws_raw = _run_herdr(home, ["--session", "default", "workspace", "list"], herdr_runner)
    ag_raw = _run_herdr(home, ["--session", "default", "agent", "list"], herdr_runner)
    sock_after = _herdr_sock_generation(home) if herdr_runner is None else None
    if not isinstance(ws_raw, str) or not isinstance(ag_raw, str) or not ws_raw or not ag_raw:
        return None
    try:
        ws_doc = json.loads(ws_raw)
        ag_doc = json.loads(ag_raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(ws_doc, dict) or not isinstance(ag_doc, dict):
        return None
    ws_result = ws_doc.get("result")
    ag_result = ag_doc.get("result")
    if not isinstance(ws_result, dict) or not isinstance(ag_result, dict):
        return None
    workspaces = ws_result.get("workspaces")
    agents = ag_result.get("agents")
    if not isinstance(workspaces, list) or not isinstance(agents, list) or len(workspaces) > 100 or len(agents) > 200:
        return None

    if herdr_runner is None and sock_before != sock_after:
        return None
    ws_raw_gen = ws_doc.get("server_generation")
    ag_raw_gen = ag_doc.get("server_generation")
    if ws_raw_gen is not None or ag_raw_gen is not None:
        ws_gen = _clean_label(ws_raw_gen)
        ag_gen = _clean_label(ag_raw_gen)
        if ws_gen is None or ag_gen is None or ws_gen != ag_gen:
            return None
        if herdr_runner is None:
            if sock_before is None:
                generation = None
            else:
                digest = hashlib.sha256(f"{ws_gen}\x00{sock_before}".encode("utf-8")).hexdigest()[:32]
                generation = f"gen:{digest}"
        else:
            generation = ws_gen
    elif herdr_runner is None:
        generation = sock_before
    else:
        generation = None

    team_names = {}
    for workspace in workspaces:
        if not isinstance(workspace, dict):
            return None
        wid = _clean_label(workspace.get("workspace_id"))
        if not wid or wid in team_names:
            return None
        team_names[wid] = _clean_label(workspace.get("label")) or wid

    seen_panes = set()
    name_counts = defaultdict(int)
    key_counts = defaultdict(int)
    session_claims = defaultdict(set)
    parsed_agents = []
    for agent in agents:
        if not isinstance(agent, dict):
            return None
        pane_id = _clean_label(agent.get("pane_id"))
        wid = _clean_label(agent.get("workspace_id"))
        if not pane_id or pane_id in seen_panes or not wid or wid not in team_names:
            return None
        seen_panes.add(pane_id)

        raw_name = agent.get("name")
        if isinstance(raw_name, str):
            name_counts[raw_name] += 1

        session = agent.get("agent_session")
        if isinstance(session, dict):
            sess_source = session.get("source") if isinstance(session.get("source"), str) else None
            raw_val = session.get("value")
            is_codex = (
                agent.get("agent") == "codex"
                and session.get("agent") == "codex"
                and session.get("kind") == "id"
                and sess_source == "herdr:codex"
            )
            is_agy = (
                agent.get("agent") == "agy"
                and session.get("agent") == "agy"
                and session.get("kind") == "id"
                and sess_source in ("herdr:antigravity_cli", "herdr:agy")
            )
            norm_sid = (
                raw_val.lower()
                if (is_codex or is_agy) and isinstance(raw_val, str) and UUID_RE.fullmatch(raw_val)
                else None
            )
            key_val = norm_sid if norm_sid is not None else (raw_val if isinstance(raw_val, str) else None)
            if sess_source is not None or key_val is not None:
                key_counts[(sess_source, key_val)] += 1
            if isinstance(raw_val, str) and UUID_RE.fullmatch(raw_val):
                session_claims[raw_val.lower()].add(pane_id)
        else:
            key_counts[(None, None)] += 1

        parsed_agents.append((agent, pane_id, wid, raw_name, session))

    panes = {}
    for agent, pane_id, wid, raw_name, session in parsed_agents:
        if not WORKSPACE_ID_RE.fullmatch(wid) or not PANE_ID_RE.fullmatch(pane_id) or not pane_id.startswith(f"{wid}:"):
            continue
        if not isinstance(session, dict):
            continue
        agent_kind = agent.get("agent")
        sess_source = session.get("source")
        if agent_kind == "codex":
            if session.get("agent") != "codex" or session.get("kind") != "id" or sess_source != "herdr:codex":
                continue
        elif agent_kind == "agy":
            if session.get("agent") != "agy" or session.get("kind") != "id" or sess_source not in ("herdr:antigravity_cli", "herdr:agy"):
                continue
        else:
            continue
        raw_val = session.get("value")
        named = isinstance(raw_name, str) and bool(raw_name.strip())
        if named and name_counts[raw_name] != 1:
            continue
        name = _clean_label(raw_name) or pane_id
        seat_key = raw_name if isinstance(raw_name, str) and raw_name else pane_id
        if not isinstance(raw_val, str) or not UUID_RE.fullmatch(raw_val):
            continue
        sid_lower = raw_val.lower()
        if key_counts[(sess_source, sid_lower)] != 1:
            continue
        raw_terminal = agent.get("terminal_id")
        terminal_id = None
        if raw_terminal is not None:
            terminal_id = _clean_label(raw_terminal)
            if terminal_id is None:
                continue
        entry = {
            "paneId": pane_id,
            "occupantId": _occupant_id(pane_id, seat_key, sess_source, raw_val),
            "sessionId": sid_lower,
            "name": name,
            "teamId": wid,
            "teamName": team_names[wid],
        }
        if terminal_id is not None:
            entry["terminalId"] = terminal_id
        panes[pane_id] = entry

    conflicted = {sid for sid, holders in session_claims.items() if len(holders) > 1}
    clean_panes = {pane_id: entry for pane_id, entry in panes.items() if entry["sessionId"] not in conflicted}
    return {
        "sampledAt": sampled_at,
        "generation": generation,
        "panes": clean_panes,
        "conflictedSessions": conflicted,
        "allSessions": set(session_claims.keys()),
    }


def _valid_interval_entry(raw, *, closed):
    if not isinstance(raw, dict):
        return None
    pane_id = _clean_label(raw.get("paneId"))
    occupant_id = _clean_label(raw.get("occupantId"))
    session_id = raw.get("sessionId")
    name = _clean_label(raw.get("name"))
    team_id = _clean_label(raw.get("teamId"))
    team_name = _clean_label(raw.get("teamName"))
    if (
        not pane_id
        or not occupant_id
        or not isinstance(session_id, str)
        or not UUID_RE.fullmatch(session_id)
        or not name
        or not team_id
        or not team_name
        or not WORKSPACE_ID_RE.fullmatch(team_id)
        or not PANE_ID_RE.fullmatch(pane_id)
        or not pane_id.startswith(f"{team_id}:")
    ):
        return None
    raw_terminal = raw.get("terminalId")
    terminal_id = None
    if raw_terminal is not None:
        terminal_id = _clean_label(raw_terminal)
        if terminal_id is None:
            return None
    start_raw = raw.get("startAt" if closed else "observedSince")
    end_raw = raw.get("endAt" if closed else "lastVerifiedAt")
    start_at = _utc_instant(start_raw)
    end_at = _utc_instant(end_raw)
    if start_at is None or end_at is None or end_at < start_at:
        return None
    entry = {
        "paneId": pane_id,
        "occupantId": occupant_id,
        "sessionId": session_id.lower(),
        "name": name,
        "teamId": team_id,
        "teamName": team_name,
        "startAt" if closed else "observedSince": _iso_utc(start_at),
        "endAt" if closed else "lastVerifiedAt": _iso_utc(end_at),
    }
    if terminal_id is not None:
        entry["terminalId"] = terminal_id
    return entry


def load_continuity(path):
    if path is None:
        return None
    try:
        target = Path(path)
        if target.is_symlink() or not target.is_file() or target.stat().st_size > MAX_CONTINUITY_BYTES:
            return None
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("healthy"), bool):
        return None
    last_sample = _utc_instant(data.get("lastSampleAt"))
    if last_sample is None:
        return None
    raw_gen = data.get("generation")
    generation = None
    if raw_gen is not None:
        generation = _clean_label(raw_gen)
        if generation is None:
            return None
    raw_active = data.get("active")
    raw_closed = data.get("closed")
    if not isinstance(raw_active, dict) or not isinstance(raw_closed, list) or len(raw_closed) > MAX_CLOSED_INTERVALS:
        return None
    active = {}
    for pane_id, entry in raw_active.items():
        if not isinstance(pane_id, str):
            return None
        clean = _valid_interval_entry(entry, closed=False)
        if clean is None or clean["paneId"] != pane_id:
            return None
        active[pane_id] = clean
    closed = []
    for entry in raw_closed:
        clean = _valid_interval_entry(entry, closed=True)
        if clean is None:
            return None
        closed.append(clean)
    return {
        "version": 1,
        "healthy": data["healthy"],
        "lastSampleAt": _iso_utc(last_sample),
        "generation": generation,
        "active": active,
        "closed": closed,
    }


def _same_binding(left, right):
    return (
        left["paneId"] == right["paneId"]
        and left["occupantId"] == right["occupantId"]
        and left["sessionId"] == right["sessionId"]
        and left["name"] == right["name"]
        and left["teamId"] == right["teamId"]
        and left["teamName"] == right["teamName"]
        and left.get("terminalId") == right.get("terminalId")
    )


def _to_closed(entry, start_iso, end_iso):
    closed_entry = {
        "paneId": entry["paneId"],
        "occupantId": entry["occupantId"],
        "sessionId": entry["sessionId"],
        "name": entry["name"],
        "teamId": entry["teamId"],
        "teamName": entry["teamName"],
        "startAt": start_iso,
        "endAt": end_iso,
    }
    if entry.get("terminalId") is not None:
        closed_entry["terminalId"] = entry["terminalId"]
    return closed_entry


def _parsed_interval(entry, *, closed):
    start_at = _utc_instant(entry["startAt" if closed else "observedSince"])
    end_at = _utc_instant(entry["endAt" if closed else "lastVerifiedAt"])
    return {
        "paneId": entry["paneId"],
        "occupantId": entry["occupantId"],
        "sessionId": entry["sessionId"],
        "name": entry["name"],
        "teamId": entry["teamId"],
        "teamName": entry["teamName"],
        "startAt": start_at,
        "endAt": end_at,
    }


def _sample_generation(sample):
    if not isinstance(sample, dict):
        return None, False
    clean = _clean_label(sample.get("generation"))
    return clean, clean is not None


def reconcile_continuity(prior, pre_sample, post_sample, *, now=None):
    prior_active = prior["active"] if isinstance(prior, dict) and isinstance(prior.get("active"), dict) else {}
    prior_closed = list(prior["closed"]) if isinstance(prior, dict) and isinstance(prior.get("closed"), list) else []
    prior_healthy = bool(prior.get("healthy")) if isinstance(prior, dict) else False
    prior_last = _utc_instant(prior.get("lastSampleAt")) if isinstance(prior, dict) else None
    prior_gen, prior_gen_ok = _sample_generation(prior)

    ref_now = _utc_instant(now) or dt.datetime.now(dt.timezone.utc)
    pre_at = _utc_instant(pre_sample.get("sampledAt")) if isinstance(pre_sample, dict) else None
    post_at = _utc_instant(post_sample.get("sampledAt")) if isinstance(post_sample, dict) else None
    pre_gen, pre_gen_ok = _sample_generation(pre_sample)
    post_gen, post_gen_ok = _sample_generation(post_sample)
    cutoff = ref_now - dt.timedelta(days=CONTINUITY_RETENTION_DAYS)

    closed = [
        entry
        for entry in prior_closed
        if (end_at := _utc_instant(entry.get("endAt"))) is not None and end_at >= cutoff
    ]

    if (
        not isinstance(pre_sample, dict)
        or not isinstance(post_sample, dict)
        or pre_at is None
        or post_at is None
        or post_at < pre_at
        or (post_at - pre_at).total_seconds() > MAX_SAMPLE_SPAN_SECONDS
        or not pre_gen_ok
        or not post_gen_ok
        or pre_gen != post_gen
    ):
        for entry in prior_active.values():
            obs = _utc_instant(entry.get("observedSince"))
            last = _utc_instant(entry.get("lastVerifiedAt"))
            if obs is not None and last is not None and obs < last and last >= cutoff:
                closed.append(_to_closed(entry, entry["observedSince"], entry["lastVerifiedAt"]))
        closed = closed[-MAX_CLOSED_INTERVALS:]
        last_at = post_at or pre_at or prior_last or ref_now
        next_gen = post_gen if post_gen_ok and post_gen is not None else (
            pre_gen if pre_gen_ok and pre_gen is not None else (prior_gen if prior_gen_ok else None)
        )
        next_state = {
            "version": 1,
            "healthy": False,
            "lastSampleAt": _iso_utc(last_at),
            "generation": next_gen,
            "active": {},
            "closed": closed,
        }
        intervals = [_parsed_interval(entry, closed=True) for entry in closed]
        return next_state, intervals

    pre_panes = pre_sample.get("panes") if isinstance(pre_sample.get("panes"), dict) else {}
    post_panes = post_sample.get("panes") if isinstance(post_sample.get("panes"), dict) else {}
    pre_conflicted = set(pre_sample.get("conflictedSessions") or ())
    post_conflicted = set(post_sample.get("conflictedSessions") or ())

    pre_iso = _iso_utc(pre_at)
    post_iso = _iso_utc(post_at)
    gap_seconds = (pre_at - prior_last).total_seconds() if prior_last is not None else None
    continuous_from_prior = (
        prior_healthy
        and prior_gen_ok
        and prior_gen == pre_gen
        and gap_seconds is not None
        and 0 <= gap_seconds <= MAX_CONTINUITY_GAP_SECONDS
    )

    carried_since = {}
    for pane_id, entry in prior_active.items():
        obs = _utc_instant(entry.get("observedSince"))
        last = _utc_instant(entry.get("lastVerifiedAt"))
        if obs is None or last is None or obs > last:
            continue
        pre_match = pre_panes.get(pane_id)
        sid = entry["sessionId"]
        matches_pre = (
            continuous_from_prior
            and pre_match is not None
            and _same_binding(entry, pre_match)
            and sid not in pre_conflicted
        )
        post_match = post_panes.get(pane_id)
        matches_post = (
            matches_pre
            and post_match is not None
            and _same_binding(entry, post_match)
            and sid not in post_conflicted
        )
        if matches_post:
            carried_since[pane_id] = entry["observedSince"]
        elif matches_pre:
            if obs < pre_at and pre_at >= cutoff:
                closed.append(_to_closed(entry, entry["observedSince"], pre_iso))
        else:
            if obs < last and last >= cutoff:
                closed.append(_to_closed(entry, entry["observedSince"], entry["lastVerifiedAt"]))

    next_active = {}
    provable_active = []
    for pane_id, post_entry in post_panes.items():
        sid = post_entry["sessionId"]
        if sid in pre_conflicted or sid in post_conflicted:
            continue
        pre_entry = pre_panes.get(pane_id)
        if pre_entry is not None and _same_binding(pre_entry, post_entry):
            obs_iso = carried_since.get(pane_id, pre_iso)
            active_entry = {**post_entry, "observedSince": obs_iso, "lastVerifiedAt": post_iso}
            next_active[pane_id] = active_entry
            provable_active.append(_parsed_interval(active_entry, closed=False))
        else:
            # Newly observed, moved, or rebound during [pre_at, post_at]; seed from post_at for future runs only.
            next_active[pane_id] = {**post_entry, "observedSince": post_iso, "lastVerifiedAt": post_iso}

    closed = closed[-MAX_CLOSED_INTERVALS:]
    next_state = {
        "version": 1,
        "healthy": True,
        "lastSampleAt": post_iso,
        "generation": post_gen,
        "active": next_active,
        "closed": closed,
    }
    intervals = [_parsed_interval(entry, closed=True) for entry in closed] + provable_active
    return next_state, intervals


def _codex_files(home):
    codex_dir = home / ".codex"
    if not codex_dir.is_dir() or codex_dir.is_symlink():
        return []
    files = []
    for sub in ("sessions", "archived_sessions"):
        base = codex_dir / sub
        if not base.is_dir() or base.is_symlink():
            continue
        for path in sorted(base.glob("**/*.jsonl")):
            try:
                if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_CODEX_FILE_BYTES:
                    continue
            except OSError:
                continue
            files.append(path)
            if len(files) >= MAX_CODEX_FILES:
                return files
    return files


def _read_codex_header(path, *, only_if_forked=False):
    try:
        with path.open(encoding="utf-8", errors="replace") as stream:
            first = stream.readline(MAX_HEADER_BYTES + 1)
    except OSError:
        return None
    if not first or len(first) > MAX_HEADER_BYTES:
        return None
    if only_if_forked and '"forked_from_id"' not in first:
        return None
    try:
        meta = json.loads(first)
    except ValueError:
        return None
    if not isinstance(meta, dict) or meta.get("type") != "session_meta":
        return None
    payload = meta.get("payload")
    if not isinstance(payload, dict):
        return None
    sid = payload.get("id")
    if not isinstance(sid, str) or not sid:
        return None
    fk = payload.get("forked_from_id")
    return sid, fk if isinstance(fk, str) and fk else None


def _checked_codex_lines(stream, expected_sid, conflict_flag):
    first_seen = False
    for line in stream:
        if '"session_meta"' in line or any(marker in line[:1024] for marker in ('"turn_context"', '"token_count"')):
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            payload = entry.get("payload")
            if entry.get("type") == "session_meta":
                entry_id = payload.get("id") if isinstance(payload, dict) else None
                if not isinstance(entry_id, str) or entry_id.lower() != expected_sid or first_seen:
                    conflict_flag[0] = True
                    return
                first_seen = True
            elif payload is not None and not isinstance(payload, dict):
                continue
            elif entry.get("type") == "event_msg" and isinstance(payload, dict) and payload.get("type") == "token_count":
                info = payload.get("info")
                if info is not None and not isinstance(info, dict):
                    continue
        yield line


def daily_agents(collector, machines, snapshot, config=None, intervals=None, *, pre_sample=None, post_sample=None, continuity=None):
    if not callable(getattr(collector, "codex_events", None)) or not isinstance(snapshot, dict) or not isinstance(machines, list):
        return {}
    local_history = snapshot.get("localHistory") if isinstance(snapshot.get("localHistory"), dict) else {}
    raw_sources = (
        local_history.get("daily") if isinstance(local_history.get("daily"), list) else [],
        snapshot.get("daily") if isinstance(snapshot.get("daily"), list) else [],
    )
    days = {
        row["day"]
        for source in raw_sources
        for row in source
        if isinstance(row, dict) and isinstance(row.get("day"), str) and row.get("tokenStatus") != "unavailable"
    }
    if not days:
        return {}

    if intervals is None:
        if pre_sample is None or post_sample is None:
            return {}
        _, intervals = reconcile_continuity(continuity, pre_sample, post_sample)
    if not intervals:
        return {}

    events = {}
    seen = set()
    min_at = None
    max_at = None
    for machine in machines:
        if not isinstance(machine, dict):
            continue
        tokens = machine.get("tokens")
        if not isinstance(tokens, list):
            continue
        for record in tokens:
            if not isinstance(record, dict):
                continue
            key = record.get("key")
            if not isinstance(key, str) or not key or key in seen:
                continue
            seen.add(key)
            if record.get("provider") not in ("codex", "agy"):
                continue
            timestamp = collector.instant(record.get("at"))
            if timestamp is None:
                continue
            day = collector.day(timestamp)
            if day not in days:
                continue
            counts = {field: collector.count(record.get(field)) for field in FIELDS}
            total = sum(counts.values())
            if total > 0:
                model = record.get("model")
                provider = record.get("provider")
                events[key] = (
                    day,
                    total,
                    _utc_instant(timestamp),
                    provider,
                    model if model_label(provider, model) else None,
                    counts,
                )
                min_at = timestamp if min_at is None or timestamp < min_at else min_at
                max_at = timestamp if max_at is None or timestamp > max_at else max_at
    if not events or min_at is None or max_at is None:
        return {}

    by_sid = defaultdict(list)
    all_intervals = []
    for item in intervals:
        if not isinstance(item, dict):
            continue
        sid = item.get("sessionId")
        start_at = _utc_instant(item.get("startAt"))
        end_at = _utc_instant(item.get("endAt"))
        if not isinstance(sid, str) or start_at is None or end_at is None or end_at < start_at:
            continue
        owner = (item["paneId"], item["name"], item["teamId"], item["teamName"])
        by_sid[sid.lower()].append((start_at, end_at, owner))
        all_intervals.append((start_at, end_at))
    if not by_sid:
        return {}

    if not any(
        start_iv <= ev_at <= end_iv
        for _, _, ev_at, _, _, _ in events.values()
        for start_iv, end_iv in all_intervals
    ):
        return {}

    home_value = config.get("home") if isinstance(config, dict) else None
    home = Path(home_value).expanduser() if isinstance(home_value, str) and home_value else Path.home()
    if not home.is_dir():
        return {}

    key_owners = defaultdict(set)
    has_codex = any(prov == "codex" for _, _, _, prov, _, _ in events.values())
    has_agy = any(prov == "agy" for _, _, _, prov, _, _ in events.values())
    codex_files = _codex_files(home) if has_codex else []

    parents_raw = {}
    parents_lower = {}
    file_sids = []
    for path in codex_files:
        match = UUID_FILE_RE.search(path.name)
        only_if_forked = bool(match and match.group(1).lower() not in by_sid)
        header = _read_codex_header(path, only_if_forked=only_if_forked)
        if header is None:
            continue
        sid, fk = header
        if fk:
            parents_raw[sid] = fk
            parents_lower[sid.lower()] = fk.lower()
        file_sids.append((path, sid.lower()))

    def _nearest_sid(sid_lower):
        cur = sid_lower
        visited = set()
        depth = 0
        while cur and cur not in visited and depth < 16:
            if cur in by_sid:
                return cur
            visited.add(cur)
            cur = parents_lower.get(cur)
            depth += 1
        return None

    matched_files = []
    for path, sid_lower in file_sids:
        target_sid = _nearest_sid(sid_lower)
        if target_sid is None:
            continue
        try:
            mtime_ns = path.stat().st_mtime_ns
        except OSError:
            continue
        matched_files.append((mtime_ns, path, sid_lower, target_sid))

    matched_files.sort(key=lambda item: -item[0])

    by_root = defaultdict(list)
    for sid_lower, sid_intervals in by_sid.items():
        root = _root_of(sid_lower, parents_lower)
        by_root[root].extend(sid_intervals)

    classify = types.SimpleNamespace(classify=lambda _cwd, _context=None: "unclassified")
    end_at = max_at + dt.timedelta(microseconds=1)
    scan_bytes = 0
    for _, path, sid_lower, target_sid in matched_files:
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if size > MAX_CODEX_FILE_BYTES or scan_bytes + size > MAX_CODEX_SCAN_BYTES:
            continue
        scan_bytes += size
        file_events = []
        conflict_flag = [False]
        try:
            with path.open(encoding="utf-8", errors="replace") as stream:
                for event in collector.codex_events(
                    _checked_codex_lines(stream, sid_lower, conflict_flag),
                    classify,
                    min_at,
                    end_at,
                    parents_raw,
                ):
                    if not isinstance(event, dict):
                        continue
                    key = event.get("key")
                    if key in events and events[key][3] == "codex":
                        event_at = collector.instant(event.get("at")) if event.get("at") is not None else events[key][2]
                        event_at = _utc_instant(event_at)
                        if event_at is not None and event_at == events[key][2]:
                            file_events.append((key, event_at))
        except (OSError, TypeError, ValueError):
            continue
        if conflict_flag[0]:
            continue
        sid_intervals = by_sid[target_sid]
        root_intervals = by_root[_root_of(sid_lower, parents_lower)]
        for key, event_at in file_events:
            matched_owners = {owner for start_iv, end_iv, owner in sid_intervals if start_iv <= event_at <= end_iv}
            root_matched = {owner for start_iv, end_iv, owner in root_intervals if start_iv <= event_at <= end_iv}
            if len(matched_owners) == 1 and root_matched == matched_owners:
                key_owners[key].update(matched_owners)
            elif len(matched_owners) > 1 or len(root_matched) > 1:
                key_owners[key].update(matched_owners | root_matched)

    if has_agy:
        gemini_dir = home / ".gemini"
        agy_home = gemini_dir / "antigravity-cli"
        agy_brain = agy_home / "brain"
        agy_events_times = [ev_at for _, _, ev_at, prov, _, _ in events.values() if prov == "agy"]
        try:
            agy_paths_ok = (
                not gemini_dir.is_symlink()
                and gemini_dir.is_dir()
                and not agy_home.is_symlink()
                and agy_home.is_dir()
                and not agy_brain.is_symlink()
                and agy_brain.is_dir()
            )
        except OSError:
            agy_paths_ok = False
        if agy_paths_ok:
            agy_candidates = []
            for sid_lower, sid_intervals in by_sid.items():
                if not UUID_RE.fullmatch(sid_lower):
                    continue
                if not any(
                    start_iv <= ev_at <= end_iv
                    for start_iv, end_iv, _ in sid_intervals
                    for ev_at in agy_events_times
                ):
                    continue
                transcript = agy_brain / sid_lower / ".system_generated" / "logs" / "transcript.jsonl"
                try:
                    if (
                        (agy_brain / sid_lower).is_symlink()
                        or (agy_brain / sid_lower / ".system_generated").is_symlink()
                        or (agy_brain / sid_lower / ".system_generated" / "logs").is_symlink()
                        or transcript.is_symlink()
                        or not transcript.is_file()
                    ):
                        continue
                    info = transcript.lstat()
                except OSError:
                    continue
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_AGY_FILE_BYTES:
                    continue
                agy_candidates.append((info.st_mtime_ns, sid_lower, sid_intervals, transcript))
            agy_candidates.sort(key=lambda item: (-item[0], item[1]))
            agy_deadline = time.monotonic() + MAX_AGY_AGENT_READ_SECONDS
            agy_scan_bytes = 0
            for _, sid_lower, sid_intervals, transcript in agy_candidates[:MAX_AGY_FILES]:
                if time.monotonic() >= agy_deadline or agy_scan_bytes >= MAX_AGY_SCAN_BYTES:
                    break
                try:
                    with _agy_open_regular(transcript) as stream:
                        size = os.fstat(stream.fileno()).st_size
                        if size > MAX_AGY_FILE_BYTES:
                            continue
                        if agy_scan_bytes + size > MAX_AGY_SCAN_BYTES:
                            break
                        agy_scan_bytes += size
                        line_no = 0
                        while True:
                            if time.monotonic() >= agy_deadline:
                                break
                            raw_line = stream.readline(MAX_AGY_LINE_BYTES + 1)
                            if not raw_line:
                                break
                            line_no += 1
                            if len(raw_line) > MAX_AGY_LINE_BYTES:
                                break
                            if b'"PLANNER_RESPONSE"' not in raw_line and b'"CHECKPOINT"' not in raw_line:
                                continue
                            try:
                                row = json.loads(raw_line.decode("utf-8", errors="strict"))
                                ev = _agy_event(sid_lower, line_no, row, None, lambda _cwd: "unclassified", min_at, end_at)
                            except (UnicodeError, TypeError, ValueError, RecursionError):
                                continue
                            if not ev:
                                continue
                            key = ev["key"]
                            if key not in events or events[key][3] != "agy":
                                continue
                            event_at = _utc_instant(ev["at"])
                            if event_at is None or event_at != events[key][2]:
                                continue
                            matched_owners = {
                                owner for start_iv, end_iv, owner in sid_intervals if start_iv <= event_at <= end_iv
                            }
                            if matched_owners:
                                key_owners[key].update(matched_owners)
                except (OSError, UnicodeError, ValueError):
                    continue
                if time.monotonic() >= agy_deadline:
                    break

    day_totals = defaultdict(dict)
    for key, (day, total, _, provider, model, counts) in events.items():
        owners = key_owners.get(key)
        if not owners or len(owners) != 1:
            continue
        owner = next(iter(owners))
        bucket = day_totals[day].get(owner)
        if bucket is None:
            bucket = {"total": 0, "splits": dict.fromkeys(FIELDS, 0), "models": {}}
            day_totals[day][owner] = bucket
        bucket["total"] += total
        for field in FIELDS:
            bucket["splits"][field] += counts[field]
        if model is not None:
            mrow = bucket["models"].setdefault(
                (provider, model),
                {"provider": provider, "model": model, **dict.fromkeys(FIELDS, 0)},
            )
            for field in FIELDS:
                mrow[field] += counts[field]

    def _build_agent_row(owner, bucket):
        row = {
            "id": owner[0],
            "name": owner[1],
            "teamId": owner[2],
            "teamName": owner[3],
            "totalTokens": bucket["total"],
            "input": bucket["splits"]["input"],
            "output": bucket["splits"]["output"],
            "cacheRead": bucket["splits"]["cacheRead"],
        }
        if bucket["models"]:
            row["models"] = sorted(
                bucket["models"].values(),
                key=lambda item: (-sum(item[field] for field in FIELDS), item["model"], item["provider"]),
            )[:MAX_DAILY_MODELS]
        return row

    return {
        day: sorted(
            (_build_agent_row(owner, bucket) for owner, bucket in members.items() if bucket["total"] > 0),
            key=lambda row: (-row["totalTokens"], row["teamId"], row["id"], row["name"]),
        )[:MAX_DAILY_AGENTS]
        for day, members in day_totals.items()
        if any(bucket["total"] > 0 for bucket in members.values())
    }


def validate_agents(rows, total_tokens, day_totals=None):
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_DAILY_AGENTS:
        return None
    if type(total_tokens) is not int or not 0 <= total_tokens <= MAX_COUNT:
        return None
    if day_totals is not None:
        if not isinstance(day_totals, dict) or any(
            type(day_totals.get(field)) is not int or not 0 <= day_totals[field] <= MAX_COUNT
            for field in FIELDS
        ):
            return None
    seen = set()
    total = 0
    split_sums = dict.fromkeys(FIELDS, 0)
    result = []
    for row in rows:
        if not isinstance(row, dict):
            return None
        row_id = _clean_label(row.get("id"))
        name = _clean_label(row.get("name"))
        team_id = _clean_label(row.get("teamId"))
        team_name = _clean_label(row.get("teamName"))
        tokens = row.get("totalTokens")
        if not row_id or not name or not team_id or not team_name or type(tokens) is not int or not 0 <= tokens <= MAX_COUNT:
            return None
        key = (team_id, row_id, name)
        if key in seen:
            return None
        seen.add(key)
        total += tokens
        if total > total_tokens:
            return None
        clean = {"id": row_id, "name": name, "teamId": team_id, "teamName": team_name, "totalTokens": tokens}
        has_split = any(field in row for field in FIELDS)
        if has_split:
            if not all(field in row for field in FIELDS):
                return None
            splits = {}
            for field in FIELDS:
                val = row.get(field)
                if type(val) is not int or not 0 <= val <= MAX_COUNT:
                    return None
                splits[field] = val
            if sum(splits.values()) != tokens:
                return None
            for field in FIELDS:
                split_sums[field] += splits[field]
                if day_totals is not None and split_sums[field] > day_totals[field]:
                    return None
            clean.update(splits)
            if "models" in row and row["models"] is not None:
                validated_models = validate_models(row["models"], splits)
                if validated_models is None:
                    return None
                clean["models"] = validated_models
        elif "models" in row and row["models"] is not None:
            return None
        result.append(clean)
    return result
