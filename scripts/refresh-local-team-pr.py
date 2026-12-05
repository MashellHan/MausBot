#!/usr/bin/env python3
"""Collect local Team PR benchmark metrics from a configured Power BI semantic model.

Configuration is read from a local-only file outside version control
(default: ~/.config/agent-town/team-pr.json) so organization identifiers and report
IDs never enter the repository.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

POWERBI_RESOURCE = "https://analysis.windows.net/powerbi/api"
DEFAULT_CONFIG_PATH = Path.home() / ".config" / "agent-town" / "team-pr.json"
DEFAULT_OUTPUT_PATH = Path.home() / ".local" / "share" / "mymausbot" / "usage" / "team-pr-latest.json"
CHINA_TZ = ZoneInfo("Asia/Shanghai")
LEVEL_FIELD_RE = re.compile(r"^[A-Za-z0-9_ ]{1,64}$")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:/ -]{1,128}$")
WINDOW_ORDER = ("7d", "14d", "30d", "60d", "90d", "mtd")
WINDOW_FIXED_DAYS = {"7d": 7, "14d": 14, "30d": 30, "60d": 60, "90d": 90}
MAX_QUERY_ROWS = 25_000


class CollectorError(Exception):
    """Sanitized failure safe to surface without leaking tokens or secrets."""


@dataclass(frozen=True)
class ScopeConfig:
    id: str
    label: str
    level_field: str
    level_value: str


@dataclass(frozen=True)
class TeamPrConfig:
    endpoint: str
    report_id: str | None
    dataset_id: str
    model_id: int
    self_alias: str
    vendor_prefix: str
    time_zone: str
    lookback_days: int
    default_scope_id: str | None
    default_cohort: str
    scopes: tuple[ScopeConfig, ...]


@dataclass(frozen=True)
class MemberRecord:
    alias: str
    display_name: str
    job_title: str | None
    is_vendor: bool


def _require_non_empty_str(raw: object, field: str, max_len: int = 256) -> str:
    if not isinstance(raw, str) or not raw.strip() or len(raw.strip()) > max_len:
        raise CollectorError(f"Invalid config field: {field}")
    value = raw.strip()
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise CollectorError(f"Invalid control character in field: {field}")
    return value


def load_config(path: Path) -> TeamPrConfig:
    if not path.exists():
        raise CollectorError("team_pr_config_missing")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CollectorError(f"Unable to read team-pr config: {type(exc).__name__}") from exc
    if not isinstance(raw, dict):
        raise CollectorError("Invalid team-pr config object")

    endpoint = _require_non_empty_str(raw.get("endpoint"), "endpoint", 512)
    if not endpoint.startswith("https://"):
        raise CollectorError("Config endpoint must use https")

    raw_report = raw.get("reportId")
    report_id = _require_non_empty_str(raw_report, "reportId", 128) if raw_report not in (None, "") else None
    dataset_id = _require_non_empty_str(raw.get("datasetId"), "datasetId", 128)
    raw_model_id = raw.get("modelId")
    try:
        model_id = int(raw_model_id)
    except (TypeError, ValueError) as exc:
        raise CollectorError("Invalid config field: modelId") from exc
    if model_id <= 0:
        raise CollectorError("Invalid config field: modelId")

    self_alias = _require_non_empty_str(raw.get("selfAlias"), "selfAlias", 128)
    vendor_prefix = str(raw.get("vendorPrefix") or "v-").strip() or "v-"
    raw_tz = raw.get("timeZone")
    time_zone = _require_non_empty_str(raw_tz, "timeZone", 64) if raw_tz not in (None, "") else "Asia/Shanghai"
    try:
        ZoneInfo(time_zone)
    except Exception as exc:
        raise CollectorError("Invalid config field: timeZone") from exc
    raw_lookback = raw.get("lookbackDays", 90)
    try:
        lookback_days = int(raw_lookback)
    except (TypeError, ValueError) as exc:
        raise CollectorError("Invalid config field: lookbackDays") from exc
    lookback_days = max(31, min(180, lookback_days))

    default_cohort = raw.get("defaultCohort", "fte")
    if default_cohort not in ("fte", "all"):
        default_cohort = "fte"

    raw_scopes = raw.get("scopes")
    if not isinstance(raw_scopes, list) or not raw_scopes:
        raise CollectorError("Config scopes must be a non-empty list")

    scopes: list[ScopeConfig] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(raw_scopes):
        if not isinstance(item, dict):
            raise CollectorError(f"Invalid scope entry at index {index}")
        scope_id = _require_non_empty_str(item.get("id"), f"scopes[{index}].id", 64)
        if not SAFE_ID_RE.fullmatch(scope_id) or scope_id in seen_ids:
            raise CollectorError(f"Invalid or duplicate scope id: {scope_id}")
        seen_ids.add(scope_id)
        label = _require_non_empty_str(item.get("label"), f"scopes[{index}].label", 128)
        level_field = _require_non_empty_str(item.get("levelField"), f"scopes[{index}].levelField", 64)
        if not LEVEL_FIELD_RE.fullmatch(level_field):
            raise CollectorError(f"Invalid levelField format in scope: {scope_id}")
        level_value = _require_non_empty_str(item.get("levelValue"), f"scopes[{index}].levelValue", 256)
        scopes.append(ScopeConfig(id=scope_id, label=label, level_field=level_field, level_value=level_value))

    raw_default_scope = raw.get("defaultScopeId")
    default_scope_id = raw_default_scope.strip() if isinstance(raw_default_scope, str) and raw_default_scope.strip() in seen_ids else scopes[0].id
    return TeamPrConfig(
        endpoint=endpoint,
        report_id=report_id,
        dataset_id=dataset_id,
        model_id=model_id,
        self_alias=self_alias,
        vendor_prefix=vendor_prefix,
        time_zone=time_zone,
        lookback_days=lookback_days,
        default_scope_id=default_scope_id,
        default_cohort=default_cohort,
        scopes=tuple(scopes),
    )


def _resolve_az_executable() -> str:
    if os.name == "nt":
        for candidate in ("az.cmd", "az.exe", "az"):
            found = shutil.which(candidate)
            if found:
                return found
    return shutil.which("az") or "az"


def acquire_powerbi_token() -> str:
    az_bin = _resolve_az_executable()
    try:
        completed = subprocess.run(
            [az_bin, "account", "get-access-token", "--resource", POWERBI_RESOURCE, "--query", "accessToken", "-o", "tsv"],
            capture_output=True,
            text=True,
            timeout=45,
            check=False,
        )
    except OSError as exc:
        raise CollectorError(f"Azure CLI unavailable: {type(exc).__name__}") from exc
    except subprocess.TimeoutExpired as exc:
        raise CollectorError("Azure CLI token request timed out") from exc
    if completed.returncode != 0:
        raise CollectorError("Azure CLI authentication required (az login)")
    token = completed.stdout.strip()
    if not token:
        raise CollectorError("Azure CLI returned an empty access token")
    return token


def _pbi_literal(value: str) -> str:
    escaped = value.replace("'", "''")
    return f"'{escaped}'"


def build_org_query(scope: ScopeConfig, *, top: int = 2000) -> dict[str, object]:
    return {
        "From": [{"Name": "o", "Entity": "Total ORG data", "Type": 0}],
        "Select": [
            {"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": "Name"}, "Name": "Name"},
            {"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": "DisplayName"}, "Name": "DisplayName"},
            {"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": "JobTitle"}, "Name": "JobTitle"},
            {"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": scope.level_field}, "Name": scope.level_field},
        ],
        "Where": [
            {
                "Condition": {
                    "In": {
                        "Expressions": [{"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": scope.level_field}}],
                        "Values": [[{"Literal": {"Value": _pbi_literal(scope.level_value)}}]],
                    }
                }
            }
        ],
        "_top": top,
    }


def build_pr_query(scope: ScopeConfig, since_day: str, *, top: int = MAX_QUERY_ROWS) -> dict[str, object]:
    return {
        "From": [
            {"Name": "o", "Entity": "Total ORG data", "Type": 0},
            {"Name": "p", "Entity": "GetPRStats", "Type": 0},
        ],
        "Select": [
            {"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": "Name"}, "Name": "Name"},
            {"Column": {"Expression": {"SourceRef": {"Source": "p"}}, "Property": "CompletionDate"}, "Name": "CompletionDate"},
            {"Aggregation": {"Expression": {"Column": {"Expression": {"SourceRef": {"Source": "p"}}, "Property": "Count"}}, "Function": 0}, "Name": "PRCount"},
        ],
        "Where": [
            {
                "Condition": {
                    "In": {
                        "Expressions": [{"Column": {"Expression": {"SourceRef": {"Source": "o"}}, "Property": scope.level_field}}],
                        "Values": [[{"Literal": {"Value": _pbi_literal(scope.level_value)}}]],
                    }
                }
            },
            {
                "Condition": {
                    "Comparison": {
                        "ComparisonKind": 2,
                        "Left": {"Column": {"Expression": {"SourceRef": {"Source": "p"}}, "Property": "CompletionDate"}},
                        "Right": {"Literal": {"Value": f"datetime'{since_day}T00:00:00'"}},
                    }
                }
            },
        ],
        "_top": top,
    }


def _build_request_body(config: TeamPrConfig, query_spec: dict[str, object]) -> bytes:
    spec = dict(query_spec)
    top = int(spec.pop("_top", 5000))
    groupings = [{"Projections": list(range(len(spec["Select"])))}]  # type: ignore[arg-type]
    source_entry = {"VisualId": "teamPrCollector"}
    if config.report_id:
        source_entry["ReportId"] = config.report_id
    payload = {
        "version": "1.0.0",
        "queries": [
            {
                "Query": {
                    "Commands": [
                        {
                            "SemanticQueryDataShapeCommand": {
                                "Query": {"Version": 2, **spec},
                                "Binding": {
                                    "Primary": {"Groupings": groupings},
                                    "DataReduction": {"DataVolume": 4, "Primary": {"Top": {"Count": top}}},
                                    "Version": 1,
                                },
                            }
                        }
                    ]
                },
                "QueryId": "",
                "ApplicationContext": {
                    "DatasetId": config.dataset_id,
                    "Sources": [source_entry],
                },
            }
        ],
        "cancelQueries": [],
        "modelId": config.model_id,
    }
    return json.dumps(payload).encode("utf-8")


def execute_powerbi_query(config: TeamPrConfig, token: str, query_spec: dict[str, object]) -> dict[str, object]:
    body = _build_request_body(config, query_spec)
    request = urllib.request.Request(
        config.endpoint,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json;charset=UTF-8",
            "Accept": "application/json, text/plain, */*",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read().decode("utf-8-sig")
    except urllib.error.HTTPError as exc:
        raise CollectorError(f"Power BI query failed with HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise CollectorError(f"Power BI request error: {type(exc).__name__}") from exc
    try:
        decoded = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CollectorError("Power BI response was not valid JSON") from exc
    if not isinstance(decoded, dict):
        raise CollectorError("Power BI response had unexpected shape")
    return decoded


def decode_dsr_rows(payload: dict[str, object]) -> list[dict[str, object]]:
    results = payload.get("results")
    if not isinstance(results, list) or not results:
        raise CollectorError("Power BI response missing results")
    first = results[0]
    if not isinstance(first, dict):
        raise CollectorError("Power BI result entry invalid")
    result_obj = first.get("result")
    if not isinstance(result_obj, dict):
        error_obj = first.get("error")
        if isinstance(error_obj, dict) and error_obj.get("code"):
            raise CollectorError(f"Power BI query error: {error_obj['code']}")
        raise CollectorError("Power BI response missing result payload")
    data = result_obj.get("data")
    if not isinstance(data, dict):
        raise CollectorError("Power BI response missing data")
    descriptor = data.get("descriptor") or {}
    selects = descriptor.get("Select") if isinstance(descriptor, dict) else None
    select_names: list[str] = []
    if isinstance(selects, list):
        for item in selects:
            if isinstance(item, dict) and isinstance(item.get("Value"), str):
                select_names.append(item["Value"])
            elif isinstance(item, dict) and isinstance(item.get("Name"), str):
                select_names.append(item["Name"])

    dsr = data.get("dsr")
    if not isinstance(dsr, dict):
        return []
    datasets = dsr.get("DS")
    if not isinstance(datasets, list) or not datasets:
        return []
    ds = datasets[0]
    if not isinstance(ds, dict):
        return []
    if ds.get("IC") is False:
        raise CollectorError("Power BI dataset response was incomplete (IC=false)")

    value_dicts = ds.get("ValueDicts") or {}
    if not isinstance(value_dicts, dict):
        value_dicts = {}
    ph = ds.get("PH")
    if not isinstance(ph, list) or not ph:
        return []
    dm0 = ph[0].get("DM0") if isinstance(ph[0], dict) else None
    if not isinstance(dm0, list):
        return []

    rows: list[dict[str, object]] = []
    schema: list[dict[str, object]] = []
    prev_values: list[object] = []

    for entry in dm0:
        if not isinstance(entry, dict):
            continue
        if isinstance(entry.get("S"), list):
            schema = [col for col in entry["S"] if isinstance(col, dict)]
            prev_values = [None] * len(schema)

        # Compact DSR array encoding uses C/R/O masks against schema columns.
        if isinstance(entry.get("C"), list):
            col_count = len(schema)
            repeat_mask = int(entry.get("R", 0)) if isinstance(entry.get("R"), int) else 0
            null_mask = int(entry.get("\u00d8", 0)) if isinstance(entry.get("\u00d8"), int) else 0
            c_iter = iter(entry["C"])
            current: list[object] = []
            for idx in range(col_count):
                bit = 1 << idx
                if null_mask & bit:
                    val: object = None
                elif repeat_mask & bit:
                    val = prev_values[idx] if idx < len(prev_values) else None
                else:
                    val = next(c_iter, None)
                    dn = schema[idx].get("DN") if idx < len(schema) else None
                    if isinstance(dn, str) and isinstance(val, int) and isinstance(value_dicts.get(dn), list):
                        dictionary = value_dicts[dn]
                        if 0 <= val < len(dictionary):
                            val = dictionary[val]
                current.append(val)
            prev_values = current
            row: dict[str, object] = {}
            for idx, val in enumerate(current):
                col = schema[idx] if idx < len(schema) else {}
                name = col.get("N")
                if not isinstance(name, str):
                    name = select_names[idx] if idx < len(select_names) else f"col_{idx}"
                if idx < len(select_names) and name.startswith("G") and name[1:].isdigit():
                    # Preserve DSR schema alias while also exposing Select name when G0/G1 is used.
                    row[select_names[idx]] = val
                row[name] = val
                if idx < len(select_names):
                    row.setdefault(select_names[idx], val)
            rows.append(row)
        else:
            rows.append(entry)

    return rows


def _extract_col(row: dict[str, object], names: tuple[str, ...]) -> object:
    for name in names:
        if name in row:
            return row[name]
    lowered = {k.lower(): v for k, v in row.items()}
    for name in names:
        if name.lower() in lowered:
            return lowered[name.lower()]
    return None


def _is_vendor_alias(alias: str, vendor_prefix: str) -> bool:
    return alias.strip().lower().startswith(vendor_prefix.strip().lower())


def parse_members(rows: list[dict[str, object]], vendor_prefix: str) -> list[MemberRecord]:
    by_alias: dict[str, MemberRecord] = {}
    for row in rows:
        raw_name = _extract_col(row, ("Name", "o.Name", "G0"))
        if not isinstance(raw_name, str) or not raw_name.strip():
            continue
        alias = raw_name.strip()
        raw_display = _extract_col(row, ("DisplayName", "o.DisplayName", "G1"))
        display_name = raw_display.strip() if isinstance(raw_display, str) and raw_display.strip() else alias
        raw_title = _extract_col(row, ("JobTitle", "o.JobTitle", "G2"))
        job_title = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else None
        key = alias.lower()
        existing = by_alias.get(key)
        if existing is None:
            by_alias[key] = MemberRecord(
                alias=alias,
                display_name=display_name,
                job_title=job_title,
                is_vendor=_is_vendor_alias(alias, vendor_prefix),
            )
    return sorted(by_alias.values(), key=lambda member: member.alias.lower())


def _decode_completion_day(raw_date: object) -> str | None:
    if isinstance(raw_date, (int, float)) and not isinstance(raw_date, bool):
        dt = datetime.fromtimestamp(float(raw_date) / 1000.0, tz=timezone.utc)
        return dt.strftime("%Y-%m-%d")
    if isinstance(raw_date, str):
        text = raw_date.strip()
        if len(text) >= 10 and re.match(r"^\d{4}-\d{2}-\d{2}", text):
            return text[:10]
    return None


def parse_pr_rows(rows: list[dict[str, object]]) -> dict[tuple[str, str], int]:
    """Return {(alias_lower, YYYY-MM-DD): pr_count}."""
    counts: dict[tuple[str, str], int] = {}
    for row in rows:
        raw_name = _extract_col(row, ("Name", "o.Name", "G0"))
        raw_date = _extract_col(row, ("CompletionDate", "p.CompletionDate", "G1"))
        raw_count = _extract_col(row, ("PRCount", "Count", "M0"))
        if not isinstance(raw_name, str) or not raw_name.strip():
            continue
        day = _decode_completion_day(raw_date)
        if not day:
            continue
        try:
            pr_count = int(raw_count)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            continue
        if pr_count <= 0:
            continue
        key = (raw_name.strip().lower(), day)
        counts[key] = counts.get(key, 0) + pr_count
    return counts


def _distribution(values: list[int]) -> dict[str, object]:
    if not values:
        return {
            "memberCount": 0,
            "activeMemberCount": 0,
            "totalPrs": 0,
            "median": 0.0,
            "mean": 0.0,
            "max": 0,
            "min": 0,
        }
    total = sum(values)
    active = sum(1 for val in values if val > 0)
    return {
        "memberCount": len(values),
        "activeMemberCount": active,
        "totalPrs": total,
        "median": round(float(statistics.median(values)), 1),
        "mean": round(total / len(values), 1),
        "max": max(values),
        "min": min(values),
    }


def _date_range(start_day: str, end_day: str) -> list[str]:
    start = datetime.strptime(start_day, "%Y-%m-%d").date()
    end = datetime.strptime(end_day, "%Y-%m-%d").date()
    days: list[str] = []
    cur = start
    while cur <= end:
        days.append(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    return days


def _window_bounds(end_day: str, key: str) -> tuple[str, int]:
    end_date = datetime.strptime(end_day, "%Y-%m-%d").date()
    if key == "mtd":
        start_date = end_date.replace(day=1)
        return start_date.strftime("%Y-%m-%d"), (end_date - start_date).days + 1
    days = WINDOW_FIXED_DAYS[key]
    start_date = end_date - timedelta(days=days - 1)
    return start_date.strftime("%Y-%m-%d"), days


def compute_cohort_data(
    *,
    members: list[MemberRecord],
    pr_counts: dict[tuple[str, str], int],
    self_alias: str,
    end_day: str,
    lookback_days: int,
) -> dict[str, object]:
    self_key = self_alias.strip().lower()
    self_member = next((m for m in members if m.alias.lower() == self_key), None)
    start_daily = (datetime.strptime(end_day, "%Y-%m-%d").date() - timedelta(days=lookback_days - 1)).strftime("%Y-%m-%d")
    all_days = _date_range(start_daily, end_day)

    daily: list[dict[str, object]] = []
    for day in all_days:
        per_member = [pr_counts.get((member.alias.lower(), day), 0) for member in members]
        dist = _distribution(per_member)
        self_prs = pr_counts.get((self_key, day), 0) if self_member else 0
        daily.append(
            {
                "day": day,
                "selfPrs": self_prs,
                "totalPrs": dist["totalPrs"],
                "activeMemberCount": dist["activeMemberCount"],
                "median": dist["median"],
                "mean": dist["mean"],
                "max": dist["max"],
                "min": dist["min"],
            }
        )

    windows: list[dict[str, object]] = []
    for key in WINDOW_ORDER:
        win_start, win_days = _window_bounds(end_day, key)
        win_dates = _date_range(win_start, end_day)
        member_rows: list[dict[str, object]] = []
        values: list[int] = []
        for member in members:
            m_key = member.alias.lower()
            total_prs = 0
            active_days = 0
            for d in win_dates:
                cnt = pr_counts.get((m_key, d), 0)
                if cnt > 0:
                    total_prs += cnt
                    active_days += 1
            values.append(total_prs)
            member_rows.append(
                {
                    "alias": member.alias,
                    "displayName": member.display_name,
                    "jobTitle": member.job_title,
                    "isVendor": member.is_vendor,
                    "prs": total_prs,
                    "activeDays": active_days,
                }
            )
        member_rows.sort(key=lambda row: (-int(row["prs"]), str(row["alias"]).lower()))  # type: ignore[arg-type]
        dist = _distribution(values)

        if self_member is not None and len(values) > 0:
            self_prs = sum(pr_counts.get((self_key, d), 0) for d in win_dates)
            strictly_higher = sum(1 for val in values if val > self_prs)
            rank = strictly_higher + 1
            percentile = round(100.0 * (len(values) - strictly_higher) / len(values), 1)
            self_summary = {
                "alias": self_member.alias,
                "displayName": self_member.display_name,
                "prs": self_prs,
                "rank": rank,
                "percentile": percentile,
            }
        else:
            self_summary = {
                "alias": self_alias,
                "displayName": self_alias,
                "prs": 0,
                "rank": None,
                "percentile": None,
            }

        windows.append(
            {
                "key": key,
                "days": win_days,
                "startDay": win_start,
                "endDay": end_day,
                "distribution": dist,
                "self": self_summary,
                "members": member_rows,
            }
        )

    return {"daily": daily, "windows": windows}


def build_snapshot(
    *,
    config: TeamPrConfig,
    scope_inputs: list[tuple[ScopeConfig, list[MemberRecord], dict[tuple[str, str], int]]],
    now: datetime,
) -> dict[str, object]:
    tz = ZoneInfo(config.time_zone)
    now_local = now.astimezone(tz)
    end_day = now_local.strftime("%Y-%m-%d")
    as_of_ms = int(now.timestamp() * 1000)

    scopes_out: list[dict[str, object]] = []
    for scope, all_members, pr_counts in scope_inputs:
        fte_members = [m for m in all_members if not m.is_vendor]
        cohorts = {
            "fte": compute_cohort_data(
                members=fte_members,
                pr_counts=pr_counts,
                self_alias=config.self_alias,
                end_day=end_day,
                lookback_days=config.lookback_days,
            ),
            "all": compute_cohort_data(
                members=all_members,
                pr_counts=pr_counts,
                self_alias=config.self_alias,
                end_day=end_day,
                lookback_days=config.lookback_days,
            ),
        }
        scopes_out.append(
            {
                "id": scope.id,
                "label": scope.label,
                "levelField": scope.level_field,
                "cohorts": cohorts,
            }
        )

    return {
        "status": "ready",
        "asOf": as_of_ms,
        "timeZone": config.time_zone,
        "defaultScopeId": config.default_scope_id,
        "defaultCohort": config.default_cohort,
        "scopes": scopes_out,
        "unavailableReason": None,
        "error": None,
    }


def write_snapshot_atomic(path: Path, snapshot: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".team-pr-", suffix=".tmp", dir=str(path.parent))
    try:
        if os.name != "nt":
            os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        if os.name != "nt":
            os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def collect(config_path: Path, output_path: Path, *, now: datetime | None = None) -> dict[str, object]:
    config = load_config(config_path)
    current = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_local = current.astimezone(ZoneInfo(config.time_zone))
    # Include the oldest day across 90d/lookback/MTD with 1-day margin.
    fetch_days = max(config.lookback_days, 90) + 1
    since_day = (now_local.date() - timedelta(days=fetch_days)).strftime("%Y-%m-%d")

    token = acquire_powerbi_token()
    scope_inputs: list[tuple[ScopeConfig, list[MemberRecord], dict[tuple[str, str], int]]] = []
    for scope in config.scopes:
        org_payload = execute_powerbi_query(config, token, build_org_query(scope))
        org_rows = decode_dsr_rows(org_payload)
        members = parse_members(org_rows, config.vendor_prefix)

        pr_payload = execute_powerbi_query(config, token, build_pr_query(scope, since_day))
        pr_rows = decode_dsr_rows(pr_payload)
        if len(pr_rows) >= MAX_QUERY_ROWS:
            raise CollectorError(f"Power BI PR query hit max row cap ({MAX_QUERY_ROWS}) for scope {scope.id}")
        pr_counts = parse_pr_rows(pr_rows)
        scope_inputs.append((scope, members, pr_counts))

    snapshot = build_snapshot(config=config, scope_inputs=scope_inputs, now=current)
    write_snapshot_atomic(output_path, snapshot)
    return snapshot


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Refresh local Team PR analytics snapshot.")
    parser.add_argument(
        "--config",
        type=Path,
        default=Path(os.environ.get("OMB_TEAM_PR_CONFIG") or DEFAULT_CONFIG_PATH).expanduser(),
        help="Path to local team-pr.json configuration file.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(os.environ.get("OMB_TEAM_PR_OUTPUT") or DEFAULT_OUTPUT_PATH).expanduser(),
        help="Output path for team-pr-latest.json snapshot.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        snapshot = collect(args.config, args.output)
    except CollectorError as exc:
        print(str(exc), file=sys.stderr)
        return 2 if str(exc) == "team_pr_config_missing" else 1
    except Exception as exc:
        print(f"Unexpected collector failure: {type(exc).__name__}", file=sys.stderr)
        return 1
    scope_count = len(snapshot.get("scopes", []))  # type: ignore[arg-type]
    print(json.dumps({"ok": True, "scopes": scope_count, "asOf": snapshot.get("asOf")}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
