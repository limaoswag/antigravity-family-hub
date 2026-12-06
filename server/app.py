#!/usr/bin/env python3
"""
Antigravity 家庭组用量集中监控服务端（Python 3.12 标准库，零外部依赖，SQLite WAL 存储）。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
WEB_INDEX_PATH = BASE_DIR / "web" / "index.html"
DEFAULT_CONFIG_PATH = BASE_DIR / "config.json"

MAX_BODY_BYTES = 512 * 1024
SESSION_TTL_SEC = 7 * 24 * 3600
COOKIE_NAME = "agy_family_session"
DB_LOCK = threading.Lock()


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_utc(val: Any) -> datetime | None:
    s = str(val or "").strip()
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).astimezone(timezone.utc)
    except Exception:
        return None


def infer_pool_key(family: str, model: str) -> str:
    txt = f"{family} {model}".lower()
    if any(k in txt for k in ("claude", "sonnet", "opus", "haiku", "gpt", "openai", "o1", "o3", "o4")):
        return "Claude & GPT"
    if "gemini" in txt or "neon" in txt or "carbon" in txt or "hydrogen" in txt or "argon" in txt:
        return "Gemini"
    return "Gemini"


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def safe_num(v: Any, default: float = 0.0) -> float:
    try:
        n = float(v)
        return n if n == n and n not in (float("inf"), float("-inf")) else default
    except (TypeError, ValueError):
        return default


def safe_int(v: Any, default: int = 0) -> int:
    return int(round(safe_num(v, float(default))))


def load_config(config_path: Path) -> dict[str, Any]:
    if not config_path.exists():
        raise FileNotFoundError(f"配置文件不存在: {config_path}")
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    cfg.setdefault("host", "127.0.0.1")
    cfg.setdefault("port", 7870)
    cfg.setdefault("dbPath", str(BASE_DIR / "data" / "family-monitor.db"))
    cfg.setdefault("startDate", "2026-12-06")
    cfg.setdefault("startHour", "06:00")
    cfg.setdefault("dashboardPassword", "")
    cfg.setdefault("sessionSecret", "")
    cfg.setdefault("members", [])
    if not cfg["sessionSecret"]:
        cfg["sessionSecret"] = sha256_hex(f"agy-family-{cfg['dashboardPassword']}-{config_path}")
    return cfg


class Store:
    def __init__(
        self,
        db_path: str,
        members_cfg: list[dict[str, Any]],
        start_date: str = "2026-12-06",
        start_hour: str = "06:00",
    ):
        path = Path(db_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db_path = str(path)
        self.start_date = str(start_date or "2026-12-06")[:10]
        self.start_hour = str(start_hour or "06:00")[:5]
        self._init_db()
        self.sync_members(members_cfg)
        self.recalculate_start_date_history()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_db(self) -> None:
        with DB_LOCK, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS members (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    token_hash TEXT NOT NULL UNIQUE,
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS device_snapshots (
                    member_id TEXT NOT NULL,
                    device_id TEXT NOT NULL,
                    platform TEXT NOT NULL DEFAULT '',
                    device_label TEXT NOT NULL DEFAULT '',
                    plugin_version TEXT NOT NULL DEFAULT '',
                    report_date TEXT NOT NULL DEFAULT '',
                    last_seen_at TEXT NOT NULL,
                    last_seen_ms INTEGER NOT NULL,
                    today_json TEXT NOT NULL DEFAULT '{}',
                    week_json TEXT NOT NULL DEFAULT '{}',
                    month_json TEXT NOT NULL DEFAULT '{}',
                    models_today_json TEXT NOT NULL DEFAULT '[]',
                    models_week_json TEXT NOT NULL DEFAULT '[]',
                    models_month_json TEXT NOT NULL DEFAULT '[]',
                    quota_pools_json TEXT NOT NULL DEFAULT '[]',
                    hourly_today_json TEXT NOT NULL DEFAULT '[]',
                    PRIMARY KEY (member_id, device_id)
                );

                CREATE TABLE IF NOT EXISTS daily_history (
                    report_date TEXT NOT NULL,
                    member_id TEXT NOT NULL,
                    device_id TEXT NOT NULL,
                    calls INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                    thinking_tokens INTEGER NOT NULL DEFAULT 0,
                    total_tokens INTEGER NOT NULL DEFAULT 0,
                    cost_usd REAL NOT NULL DEFAULT 0,
                    saved_cost_usd REAL NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (report_date, member_id, device_id)
                );

                CREATE INDEX IF NOT EXISTS idx_daily_history_date
                    ON daily_history(report_date);

                CREATE TABLE IF NOT EXISTS quota_latest (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    member_id TEXT NOT NULL,
                    member_name TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_ms INTEGER NOT NULL,
                    pools_json TEXT NOT NULL DEFAULT '[]'
                );
                """
            )
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(device_snapshots)").fetchall()}
            if "hourly_today_json" not in cols:
                conn.execute(
                    "ALTER TABLE device_snapshots ADD COLUMN hourly_today_json TEXT NOT NULL DEFAULT '[]'"
                )
            dh_cols = {r["name"] for r in conn.execute("PRAGMA table_info(daily_history)").fetchall()}
            if "models_json" not in dh_cols:
                conn.execute(
                    "ALTER TABLE daily_history ADD COLUMN models_json TEXT NOT NULL DEFAULT '[]'"
                )
            conn.execute("DELETE FROM daily_history WHERE report_date < ?", (self.start_date,))

    def sync_members(self, members_cfg: list[dict[str, Any]]) -> None:
        now = utc_now_iso()
        seen_ids: set[str] = set()
        with DB_LOCK, self._connect() as conn:
            for item in members_cfg:
                mid = str(item.get("id") or "").strip()
                name = str(item.get("name") or mid).strip()
                token = str(item.get("token") or "").strip()
                if not mid or not token:
                    continue
                seen_ids.add(mid)
                t_hash = sha256_hex(token)
                conn.execute(
                    """
                    INSERT INTO members(id, name, token_hash, active, created_at)
                    VALUES (?, ?, ?, 1, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        name = excluded.name,
                        token_hash = excluded.token_hash,
                        active = 1
                    """,
                    (mid, name, t_hash, now),
                )
            if seen_ids:
                placeholders = ",".join("?" for _ in seen_ids)
                conn.execute(
                    f"UPDATE members SET active = 0 WHERE id NOT IN ({placeholders})",
                    tuple(seen_ids),
                )

    def auth_member(self, raw_token: str) -> dict[str, Any] | None:
        if not raw_token:
            return None
        t_hash = sha256_hex(raw_token)
        with DB_LOCK, self._connect() as conn:
            row = conn.execute(
                "SELECT id, name FROM members WHERE token_hash = ? AND active = 1",
                (t_hash,),
            ).fetchone()
            return dict(row) if row else None

    def _calc_effective_today(
        self, report_date: str, today: dict[str, Any], m_today: list[dict[str, Any]], hourly_today: list[dict[str, Any]]
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """对起始日(重置当天)剔除 start_hour 之前的旧周期小时用量。"""
        if report_date != self.start_date or not self.start_hour or not hourly_today:
            return today, m_today
        post_hours = [h for h in hourly_today if str(h.get("hour") or "") >= self.start_hour]
        post_calls = sum(safe_int(h.get("calls")) for h in post_hours)
        post_tokens = sum(safe_int(h.get("tokens")) for h in post_hours)
        post_cost = round(sum(safe_num(h.get("costUsd")) for h in post_hours), 4)
        orig_tokens = safe_int(today.get("totalTokens"))
        orig_cost = safe_num(today.get("costUsd"))
        tok_ratio = max(0.0, min(1.0, (post_tokens / orig_tokens) if orig_tokens > 0 else 0.0))
        cost_ratio = max(0.0, min(1.0, (post_cost / orig_cost) if orig_cost > 0 else tok_ratio))
        eff_today = {
            "calls": post_calls,
            "inputTokens": int(round(safe_int(today.get("inputTokens")) * tok_ratio)),
            "outputTokens": int(round(safe_int(today.get("outputTokens")) * tok_ratio)),
            "cacheReadTokens": int(round(safe_int(today.get("cacheReadTokens")) * tok_ratio)),
            "cacheWriteTokens": int(round(safe_int(today.get("cacheWriteTokens")) * tok_ratio)),
            "thinkingTokens": int(round(safe_int(today.get("thinkingTokens")) * tok_ratio)),
            "totalTokens": post_tokens,
            "costUsd": post_cost,
            "savedCostUsd": round(safe_num(today.get("savedCostUsd")) * cost_ratio, 4),
        }
        eff_models = []
        for mod in m_today:
            if tok_ratio <= 0 and cost_ratio <= 0:
                continue
            eff_models.append(
                {
                    **mod,
                    "calls": int(round(safe_int(mod.get("calls")) * tok_ratio)),
                    "inputTokens": int(round(safe_int(mod.get("inputTokens")) * tok_ratio)),
                    "outputTokens": int(round(safe_int(mod.get("outputTokens")) * tok_ratio)),
                    "cacheReadTokens": int(round(safe_int(mod.get("cacheReadTokens")) * tok_ratio)),
                    "thinkingTokens": int(round(safe_int(mod.get("thinkingTokens")) * tok_ratio)),
                    "totalTokens": int(round(safe_int(mod.get("totalTokens")) * tok_ratio)),
                    "costUsd": round(safe_num(mod.get("costUsd")) * cost_ratio, 4),
                }
            )
        return eff_today, eff_models

    def recalculate_start_date_history(self) -> None:
        with DB_LOCK, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM device_snapshots WHERE report_date = ?", (self.start_date,)
            ).fetchall()
            for r in rows:
                today = json.loads(r["today_json"] or "{}")
                m_today = json.loads(r["models_today_json"] or "[]")
                hourly_today = json.loads(r["hourly_today_json"] or "[]")
                eff_today, eff_models = self._calc_effective_today(
                    self.start_date, today, m_today, hourly_today
                )
                conn.execute(
                    """
                    INSERT INTO daily_history(
                        report_date, member_id, device_id,
                        calls, input_tokens, output_tokens, cache_read_tokens,
                        cache_write_tokens, thinking_tokens, total_tokens,
                        cost_usd, saved_cost_usd, models_json, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(report_date, member_id, device_id) DO UPDATE SET
                        calls = excluded.calls,
                        input_tokens = excluded.input_tokens,
                        output_tokens = excluded.output_tokens,
                        cache_read_tokens = excluded.cache_read_tokens,
                        cache_write_tokens = excluded.cache_write_tokens,
                        thinking_tokens = excluded.thinking_tokens,
                        total_tokens = excluded.total_tokens,
                        cost_usd = excluded.cost_usd,
                        saved_cost_usd = excluded.saved_cost_usd,
                        models_json = excluded.models_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        self.start_date,
                        r["member_id"],
                        r["device_id"],
                        safe_int(eff_today.get("calls")),
                        safe_int(eff_today.get("inputTokens")),
                        safe_int(eff_today.get("outputTokens")),
                        safe_int(eff_today.get("cacheReadTokens")),
                        safe_int(eff_today.get("cacheWriteTokens")),
                        safe_int(eff_today.get("thinkingTokens")),
                        safe_int(eff_today.get("totalTokens")),
                        round(safe_num(eff_today.get("costUsd")), 4),
                        round(safe_num(eff_today.get("savedCostUsd")), 4),
                        json.dumps(eff_models, ensure_ascii=False),
                        r["last_seen_at"],
                    ),
                )

    def save_report(self, member: dict[str, Any], payload: dict[str, Any]) -> None:
        now_iso = utc_now_iso()
        now_ms = int(time.time() * 1000)
        device_id = str(payload.get("deviceId") or "default")[:64]
        platform = str(payload.get("platform") or "")[:32]
        device_label = str(payload.get("deviceLabel") or "")[:64]
        plugin_version = str(payload.get("pluginVersion") or "")[:64]
        report_date = str(payload.get("reportDate") or now_iso[:10])[:10]

        windows = payload.get("windows") if isinstance(payload.get("windows"), dict) else {}
        today = windows.get("today") if isinstance(windows.get("today"), dict) else {}
        week = windows.get("week") if isinstance(windows.get("week"), dict) else {}
        month = windows.get("month") if isinstance(windows.get("month"), dict) else {}

        models_by_window = (
            payload.get("modelsByWindow") if isinstance(payload.get("modelsByWindow"), dict) else {}
        )
        m_today = models_by_window.get("today") if isinstance(models_by_window.get("today"), list) else []
        m_week = models_by_window.get("week") if isinstance(models_by_window.get("week"), list) else []
        m_month = models_by_window.get("month") if isinstance(models_by_window.get("month"), list) else []

        quota_pools = payload.get("quotaPools") if isinstance(payload.get("quotaPools"), list) else []
        hourly_today = payload.get("hourlyToday") if isinstance(payload.get("hourlyToday"), list) else []

        with DB_LOCK, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO device_snapshots(
                    member_id, device_id, platform, device_label, plugin_version,
                    report_date, last_seen_at, last_seen_ms,
                    today_json, week_json, month_json,
                    models_today_json, models_week_json, models_month_json,
                    quota_pools_json, hourly_today_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(member_id, device_id) DO UPDATE SET
                    platform = excluded.platform,
                    device_label = excluded.device_label,
                    plugin_version = excluded.plugin_version,
                    report_date = excluded.report_date,
                    last_seen_at = excluded.last_seen_at,
                    last_seen_ms = excluded.last_seen_ms,
                    today_json = excluded.today_json,
                    week_json = excluded.week_json,
                    month_json = excluded.month_json,
                    models_today_json = excluded.models_today_json,
                    models_week_json = excluded.models_week_json,
                    models_month_json = excluded.models_month_json,
                    quota_pools_json = excluded.quota_pools_json,
                    hourly_today_json = excluded.hourly_today_json
                """,
                (
                    member["id"],
                    device_id,
                    platform,
                    device_label,
                    plugin_version,
                    report_date,
                    now_iso,
                    now_ms,
                    json.dumps(today, ensure_ascii=False),
                    json.dumps(week, ensure_ascii=False),
                    json.dumps(month, ensure_ascii=False),
                    json.dumps(m_today, ensure_ascii=False),
                    json.dumps(m_week, ensure_ascii=False),
                    json.dumps(m_month, ensure_ascii=False),
                    json.dumps(quota_pools, ensure_ascii=False),
                    json.dumps(hourly_today, ensure_ascii=False),
                ),
            )

            if report_date >= self.start_date:
                eff_today, eff_models = self._calc_effective_today(
                    report_date, today, m_today, hourly_today
                )
                conn.execute(
                    """
                    INSERT INTO daily_history(
                        report_date, member_id, device_id,
                        calls, input_tokens, output_tokens, cache_read_tokens,
                        cache_write_tokens, thinking_tokens, total_tokens,
                        cost_usd, saved_cost_usd, models_json, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(report_date, member_id, device_id) DO UPDATE SET
                        calls = excluded.calls,
                        input_tokens = excluded.input_tokens,
                        output_tokens = excluded.output_tokens,
                        cache_read_tokens = excluded.cache_read_tokens,
                        cache_write_tokens = excluded.cache_write_tokens,
                        thinking_tokens = excluded.thinking_tokens,
                        total_tokens = excluded.total_tokens,
                        cost_usd = excluded.cost_usd,
                        saved_cost_usd = excluded.saved_cost_usd,
                        models_json = excluded.models_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        report_date,
                        member["id"],
                        device_id,
                        safe_int(eff_today.get("calls")),
                        safe_int(eff_today.get("inputTokens")),
                        safe_int(eff_today.get("outputTokens")),
                        safe_int(eff_today.get("cacheReadTokens")),
                        safe_int(eff_today.get("cacheWriteTokens")),
                        safe_int(eff_today.get("thinkingTokens")),
                        safe_int(eff_today.get("totalTokens")),
                        round(safe_num(eff_today.get("costUsd")), 4),
                        round(safe_num(eff_today.get("savedCostUsd")), 4),
                        json.dumps(eff_models, ensure_ascii=False),
                        now_iso,
                    ),
                )

            if quota_pools:
                conn.execute(
                    """
                    INSERT INTO quota_latest(id, member_id, member_name, updated_at, updated_ms, pools_json)
                    VALUES (1, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        member_id = excluded.member_id,
                        member_name = excluded.member_name,
                        updated_at = excluded.updated_at,
                        updated_ms = excluded.updated_ms,
                        pools_json = excluded.pools_json
                    """,
                    (
                        member["id"],
                        member["name"],
                        now_iso,
                        now_ms,
                        json.dumps(quota_pools, ensure_ascii=False),
                    ),
                )

    def get_dashboard(self, window: str) -> dict[str, Any]:
        if window not in ("today", "week", "month"):
            window = "today"
        now_ms = int(time.time() * 1000)

        with DB_LOCK, self._connect() as conn:
            members_rows = conn.execute(
                "SELECT id, name FROM members WHERE active = 1 ORDER BY created_at ASC"
            ).fetchall()
            snaps_rows = conn.execute("SELECT * FROM device_snapshots").fetchall()
            quota_row = conn.execute("SELECT * FROM quota_latest WHERE id = 1").fetchone()
            latest_report_date = max(
                (str(r["report_date"] or "") for r in snaps_rows if str(r["report_date"] or "") >= self.start_date),
                default=self.start_date,
            )
            try:
                base_dt = datetime.strptime(latest_report_date, "%Y-%m-%d").date()
            except ValueError:
                base_dt = datetime.now(timezone.utc).date()
            days_back = 0 if window == "today" else (6 if window == "week" else 29)
            win_start_date = max(self.start_date, (base_dt - timedelta(days=days_back)).strftime("%Y-%m-%d"))

            window_history_rows = conn.execute(
                """
                SELECT * FROM daily_history
                WHERE report_date >= ? AND report_date <= ?
                """,
                (win_start_date, latest_report_date),
            ).fetchall()

            week_cycle_start = max(self.start_date, (base_dt - timedelta(days=6)).strftime("%Y-%m-%d"))
            week_history_rows = conn.execute(
                """
                SELECT * FROM daily_history
                WHERE report_date >= ? AND report_date <= ?
                """,
                (week_cycle_start, latest_report_date),
            ).fetchall()

            daily_rows = conn.execute(
                """
                SELECT report_date,
                       SUM(calls) AS calls,
                       SUM(total_tokens) AS total_tokens,
                       ROUND(SUM(cost_usd), 4) AS cost_usd
                FROM daily_history
                WHERE report_date >= ?
                GROUP BY report_date
                ORDER BY report_date DESC
                LIMIT 14
                """,
                (self.start_date,),
            ).fetchall()

            daily_member_rows = conn.execute(
                """
                SELECT report_date,
                       member_id,
                       SUM(calls) AS calls,
                       SUM(total_tokens) AS total_tokens,
                       ROUND(SUM(cost_usd), 4) AS cost_usd
                FROM daily_history
                WHERE report_date >= ?
                GROUP BY report_date, member_id
                ORDER BY report_date ASC
                """,
                (self.start_date,),
            ).fetchall()

        snaps_by_member: dict[str, list[sqlite3.Row]] = {}
        for r in snaps_rows:
            snaps_by_member.setdefault(r["member_id"], []).append(r)

        history_by_member: dict[str, list[sqlite3.Row]] = {}
        for r in window_history_rows:
            history_by_member.setdefault(r["member_id"], []).append(r)

        family_totals = {
            "calls": 0,
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "thinkingTokens": 0,
            "totalTokens": 0,
            "costUsd": 0.0,
            "savedCostUsd": 0.0,
        }
        global_models: dict[str, dict[str, Any]] = {}
        member_items: list[dict[str, Any]] = []
        pool_5h_cost_sum: dict[str, float] = {}
        pool_weekly_cost_sum: dict[str, float] = {}
        pool_member_cycles: dict[str, dict[str, dict[str, Any]]] = {}
        hourly_buckets: dict[str, dict[str, Any]] = {}

        for m in members_rows:
            mid = m["id"]
            m_snaps = snaps_by_member.get(mid, [])
            m_hist = history_by_member.get(mid, [])
            agg = {
                "calls": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "thinkingTokens": 0,
                "totalTokens": 0,
                "costUsd": 0.0,
                "savedCostUsd": 0.0,
            }
            m_models: dict[str, dict[str, Any]] = {}
            devices: list[dict[str, Any]] = []
            latest_seen_ms = 0
            latest_seen_at = None

            for h in m_hist:
                agg["calls"] += safe_int(h["calls"])
                agg["inputTokens"] += safe_int(h["input_tokens"])
                agg["outputTokens"] += safe_int(h["output_tokens"])
                agg["cacheReadTokens"] += safe_int(h["cache_read_tokens"])
                agg["cacheWriteTokens"] += safe_int(h["cache_write_tokens"])
                agg["thinkingTokens"] += safe_int(h["thinking_tokens"])
                agg["totalTokens"] += safe_int(h["total_tokens"])
                agg["costUsd"] += safe_num(h["cost_usd"])
                agg["savedCostUsd"] += safe_num(h["saved_cost_usd"])

                raw_models = h["models_json"] if "models_json" in h.keys() else "[]"
                for mod in json.loads(raw_models or "[]"):
                    mname = str(mod.get("model") or "unknown")
                    for target in (m_models, global_models):
                        entry = target.setdefault(
                            mname,
                            {
                                "model": mname,
                                "family": str(mod.get("family") or "Other"),
                                "calls": 0,
                                "inputTokens": 0,
                                "outputTokens": 0,
                                "cacheReadTokens": 0,
                                "thinkingTokens": 0,
                                "totalTokens": 0,
                                "costUsd": 0.0,
                            },
                        )
                        entry["calls"] += safe_int(mod.get("calls"))
                        entry["inputTokens"] += safe_int(mod.get("inputTokens"))
                        entry["outputTokens"] += safe_int(mod.get("outputTokens"))
                        entry["cacheReadTokens"] += safe_int(mod.get("cacheReadTokens"))
                        entry["thinkingTokens"] += safe_int(mod.get("thinkingTokens"))
                        entry["totalTokens"] += safe_int(mod.get("totalTokens"))
                        entry["costUsd"] += safe_num(mod.get("costUsd"))

            for s in m_snaps:
                seen_ms = int(s["last_seen_ms"] or 0)
                if seen_ms > latest_seen_ms:
                    latest_seen_ms = seen_ms
                    latest_seen_at = s["last_seen_at"]

                for qp in json.loads(s["quota_pools_json"] or "[]"):
                    pk = str(qp.get("poolKey") or "")
                    if pk:
                        c5_cost = safe_num(qp.get("cycle5hCostUsd"))
                        cw_cost = safe_num(qp.get("cycleWeeklyCostUsd"))
                        c5_tok = safe_int(qp.get("cycle5hTokens"))
                        cw_tok = safe_int(qp.get("cycleWeeklyTokens"))
                        c5_calls = safe_int(qp.get("cycle5hCalls"))
                        cw_calls = safe_int(qp.get("cycleWeeklyCalls"))
                        pool_5h_cost_sum[pk] = pool_5h_cost_sum.get(pk, 0.0) + c5_cost
                        pool_weekly_cost_sum[pk] = pool_weekly_cost_sum.get(pk, 0.0) + cw_cost
                        pm = pool_member_cycles.setdefault(pk, {}).setdefault(
                            mid,
                            {
                                "memberId": mid,
                                "memberName": m["name"],
                                "cycle5hCalls": 0,
                                "cycle5hTokens": 0,
                                "cycle5hCostUsd": 0.0,
                                "cycleWeeklyCalls": 0,
                                "cycleWeeklyTokens": 0,
                                "cycleWeeklyCostUsd": 0.0,
                            },
                        )
                        pm["cycle5hCalls"] += c5_calls
                        pm["cycle5hTokens"] += c5_tok
                        pm["cycle5hCostUsd"] += c5_cost
                        pm["cycleWeeklyCalls"] += cw_calls
                        pm["cycleWeeklyTokens"] += cw_tok
                        pm["cycleWeeklyCostUsd"] += cw_cost

                if latest_report_date and str(s["report_date"] or "") == latest_report_date:
                    raw_hourly = s["hourly_today_json"] if "hourly_today_json" in s.keys() else "[]"
                    for hb in json.loads(raw_hourly or "[]"):
                        hr = str(hb.get("hour") or "")
                        if not hr:
                            continue
                        if latest_report_date == self.start_date and self.start_hour and hr < self.start_hour:
                            continue
                        bucket = hourly_buckets.setdefault(
                            hr,
                            {"hour": hr, "calls": 0, "tokens": 0, "costUsd": 0.0, "members": {}},
                        )
                        h_calls = safe_int(hb.get("calls"))
                        h_tok = safe_int(hb.get("tokens"))
                        h_cost = safe_num(hb.get("costUsd"))
                        bucket["calls"] += h_calls
                        bucket["tokens"] += h_tok
                        bucket["costUsd"] += h_cost
                        mb = bucket["members"].setdefault(
                            mid,
                            {"memberId": mid, "memberName": m["name"], "calls": 0, "tokens": 0, "costUsd": 0.0},
                        )
                        mb["calls"] += h_calls
                        mb["tokens"] += h_tok
                        mb["costUsd"] += h_cost

                devices.append(
                    {
                        "deviceId": s["device_id"],
                        "platform": s["platform"],
                        "deviceLabel": s["device_label"],
                        "pluginVersion": s["plugin_version"],
                        "lastSeenAt": s["last_seen_at"],
                        "ageSec": max(0, int((now_ms - seen_ms) / 1000)) if seen_ms else None,
                    }
                )

            agg["costUsd"] = round(agg["costUsd"], 4)
            agg["savedCostUsd"] = round(agg["savedCostUsd"], 4)
            for k in ("calls", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "thinkingTokens", "totalTokens"):
                family_totals[k] += agg[k]
            family_totals["costUsd"] += agg["costUsd"]
            family_totals["savedCostUsd"] += agg["savedCostUsd"]

            age_sec = max(0, int((now_ms - latest_seen_ms) / 1000)) if latest_seen_ms else None
            if age_sec is None:
                status = "never"
            elif age_sec <= 660:
                status = "online"
            elif age_sec <= 3600:
                status = "idle"
            else:
                status = "offline"

            sorted_m_models = sorted(
                (
                    {**v, "costUsd": round(v["costUsd"], 4)}
                    for v in m_models.values()
                ),
                key=lambda x: (x["costUsd"], x["totalTokens"]),
                reverse=True,
            )

            member_items.append(
                {
                    "id": mid,
                    "name": m["name"],
                    "status": status,
                    "lastSeenAt": latest_seen_at,
                    "ageSec": age_sec,
                    "devices": devices,
                    "metrics": agg,
                    "models": sorted_m_models,
                }
            )

        family_totals["costUsd"] = round(family_totals["costUsd"], 4)
        family_totals["savedCostUsd"] = round(family_totals["savedCostUsd"], 4)

        member_items.sort(key=lambda x: (x["metrics"]["costUsd"], x["metrics"]["totalTokens"]), reverse=True)
        sorted_global_models = sorted(
            ({**v, "costUsd": round(v["costUsd"], 4)} for v in global_models.values()),
            key=lambda x: (x["costUsd"], x["totalTokens"]),
            reverse=True,
        )

        quota_info = None
        member_quota_usage: dict[str, list[dict[str, Any]]] = {}
        if quota_row:
            pools = json.loads(quota_row["pools_json"] or "[]")
            member_name_map = {m["id"]: m["name"] for m in members_rows}

            # 按成员从近 7 天 (>= start_date) 历史模型统计兜底每个池子的周费用（补全未自带 quotaPools 的客户端如 agy acp）
            fallback_week_by_pool: dict[str, dict[str, float]] = {}
            fallback_today_pool_ratio: dict[str, dict[str, float]] = {}
            for r in week_history_rows:
                mid_r = r["member_id"]
                raw_mods = r["models_json"] if "models_json" in r.keys() else "[]"
                for mod in json.loads(raw_mods or "[]"):
                    pk_inf = infer_pool_key(str(mod.get("family") or ""), str(mod.get("model") or ""))
                    c_val = safe_num(mod.get("costUsd"))
                    if c_val <= 0:
                        continue
                    fallback_week_by_pool.setdefault(pk_inf, {})
                    fallback_week_by_pool[pk_inf][mid_r] = fallback_week_by_pool[pk_inf].get(mid_r, 0.0) + c_val
                    if str(r["report_date"] or "") == latest_report_date:
                        fallback_today_pool_ratio.setdefault(mid_r, {})
                        fallback_today_pool_ratio[mid_r][pk_inf] = fallback_today_pool_ratio[mid_r].get(pk_inf, 0.0) + c_val

            # 动态估算客户端本地时区相对 UTC 的小时偏移（优先根据有分小时数据的最近一次上报推算，默认 +8）
            tz_offset_hours = 8
            for s in snaps_rows:
                if str(s["report_date"] or "") == latest_report_date:
                    hs = json.loads((s["hourly_today_json"] if "hourly_today_json" in s.keys() else "[]") or "[]")
                    seen_dt = parse_iso_utc(s["last_seen_at"])
                    if hs and seen_dt:
                        max_hr = max(int(str(x.get("hour", "00"))[:2]) for x in hs if str(x.get("hour", ""))[:2].isdigit())
                        diff = (max_hr - seen_dt.hour) % 24
                        if diff > 12:
                            diff -= 24
                        tz_offset_hours = diff
                        break

            # 按成员统计今日各小时的费用，用于兜底 5h 窗口消耗
            member_hourly_today: dict[str, dict[str, float]] = {}
            for s in snaps_rows:
                if str(s["report_date"] or "") != latest_report_date:
                    continue
                mid_s = s["member_id"]
                raw_h = s["hourly_today_json"] if "hourly_today_json" in s.keys() else "[]"
                for hb in json.loads(raw_h or "[]"):
                    hr = str(hb.get("hour") or "")
                    if not hr or (latest_report_date == self.start_date and self.start_hour and hr < self.start_hour):
                        continue
                    member_hourly_today.setdefault(mid_s, {})
                    member_hourly_today[mid_s][hr] = member_hourly_today[mid_s].get(hr, 0.0) + safe_num(hb.get("costUsd"))

            # 合并每个活跃成员在该池子的 5h / 周费用（优先客户端原生上报，缺失时自动用服务端记录兜底；跨 5h 重置自动忽略离线旧缓存）
            for p in pools:
                pk = str(p.get("poolKey") or "")
                plabel = str(p.get("poolLabel") or pk)
                used_5h_pct = max(0.0, min(100.0, safe_num(p.get("usedPct"), 100.0 - safe_num(p.get("remainingPct"), 100.0))))
                used_week_pct = max(0.0, min(100.0, safe_num(p.get("weeklyUsedPct"), 100.0 - safe_num(p.get("weeklyRemainingPct"), 100.0))))

                # 推算该池当前 5h 窗口起点（UTC 与本地小时字符串）
                reset_dt = parse_iso_utc(p.get("resetTime"))
                c5_start_utc = (reset_dt - timedelta(hours=5)) if reset_dt else None
                c5_start_hour_str = None
                if reset_dt:
                    start_local = reset_dt - timedelta(hours=5) + timedelta(hours=tz_offset_hours)
                    if start_local.strftime("%Y-%m-%d") == latest_report_date:
                        c5_start_hour_str = f"{start_local.hour:02d}:00"
                    elif start_local.strftime("%Y-%m-%d") < latest_report_date:
                        c5_start_hour_str = "00:00"

                pool_entries = dict(pool_member_cycles.get(pk, {}))
                for m_row in members_rows:
                    mid_m = m_row["id"]
                    existing = pool_entries.get(mid_m)
                    cur_5h = safe_num(existing.get("cycle5hCostUsd")) if existing else 0.0
                    cur_wk = safe_num(existing.get("cycleWeeklyCostUsd")) if existing else 0.0

                    # 若成员最后上报时间早于当前 5h 窗口起点，说明其 5h 缓存已过期（上一轮周期），本轮 5h 归零
                    m_last_seen_dt = None
                    for s_m in snaps_by_member.get(mid_m, []):
                        dt_s = parse_iso_utc(s_m["last_seen_at"])
                        if dt_s and (m_last_seen_dt is None or dt_s > m_last_seen_dt):
                            m_last_seen_dt = dt_s
                    stale_5h = bool(c5_start_utc and m_last_seen_dt and m_last_seen_dt < c5_start_utc)
                    if stale_5h:
                        cur_5h = 0.0

                    fb_wk = fallback_week_by_pool.get(pk, {}).get(mid_m, 0.0)
                    fb_5h = 0.0
                    if not stale_5h and cur_5h <= 0 and c5_start_hour_str is not None and mid_m in member_hourly_today:
                        today_pool_costs = fallback_today_pool_ratio.get(mid_m, {})
                        today_sum = sum(today_pool_costs.values())
                        pool_share_today = (today_pool_costs.get(pk, 0.0) / today_sum) if today_sum > 0 else 0.0
                        if pool_share_today > 0:
                            hr_sum = sum(v for h_k, v in member_hourly_today[mid_m].items() if h_k >= c5_start_hour_str)
                            fb_5h = hr_sum * pool_share_today

                    eff_5h = 0.0 if stale_5h else (cur_5h if cur_5h > 0 else fb_5h)
                    eff_wk = cur_wk if cur_wk > 0 else fb_wk
                    if eff_5h > 0 or eff_wk > 0:
                        if not existing:
                            existing = {
                                "memberId": mid_m,
                                "memberName": member_name_map.get(mid_m, mid_m),
                                "cycle5hCalls": 0,
                                "cycle5hTokens": 0,
                                "cycle5hCostUsd": 0.0,
                                "cycleWeeklyCalls": 0,
                                "cycleWeeklyTokens": 0,
                                "cycleWeeklyCostUsd": 0.0,
                                "estimated": True,
                            }
                            pool_entries[mid_m] = existing
                        else:
                            existing = {**existing}
                            pool_entries[mid_m] = existing
                        if stale_5h:
                            existing["cycle5hCostUsd"] = 0.0
                            existing["cycle5hCalls"] = 0
                            existing["cycle5hTokens"] = 0
                        elif cur_5h <= 0 and fb_5h > 0:
                            existing["cycle5hCostUsd"] = fb_5h
                            existing["estimated5h"] = True
                        if cur_wk <= 0 and fb_wk > 0:
                            existing["cycleWeeklyCostUsd"] = fb_wk
                            existing["estimatedWeekly"] = True
                    elif existing and stale_5h:
                        existing = {**existing, "cycle5hCostUsd": 0.0, "cycle5hCalls": 0, "cycle5hTokens": 0}
                        pool_entries[mid_m] = existing

                sum_5h = sum(safe_num(x.get("cycle5hCostUsd")) for x in pool_entries.values())
                sum_wk = sum(safe_num(x.get("cycleWeeklyCostUsd")) for x in pool_entries.values())
                p["familyReported5hCostUsd"] = round(sum_5h, 4)
                p["familyReportedWeeklyCostUsd"] = round(sum_wk, 4)

                m_list = []
                for x in pool_entries.values():
                    c5 = safe_num(x.get("cycle5hCostUsd"))
                    cw = safe_num(x.get("cycleWeeklyCostUsd"))
                    if c5 <= 0 and cw <= 0:
                        continue
                    share_5h = (c5 / sum_5h) if sum_5h > 0 else 0.0
                    share_wk = (cw / sum_wk) if sum_wk > 0 else 0.0
                    pct_5h = round(used_5h_pct * share_5h, 1) if p.get("has5h") else 0.0
                    pct_wk = round(used_week_pct * share_wk, 1) if p.get("hasWeekly") else 0.0
                    item_out = {
                        **x,
                        "cycle5hCostUsd": round(c5, 4),
                        "cycleWeeklyCostUsd": round(cw, 4),
                        "cycle5hPoolPct": pct_5h,
                        "cycleWeeklyPoolPct": pct_wk,
                        "cycle5hSharePct": round(share_5h * 100.0, 1),
                        "cycleWeeklySharePct": round(share_wk * 100.0, 1),
                    }
                    m_list.append(item_out)
                    member_quota_usage.setdefault(x["memberId"], []).append(
                        {
                            "poolKey": pk,
                            "poolLabel": plabel,
                            "pct5h": pct_5h,
                            "pctWeekly": pct_wk,
                            "cost5h": round(c5, 4),
                            "costWeekly": round(cw, 4),
                        }
                    )

                m_list.sort(key=lambda x: (x["cycleWeeklyPoolPct"], x["cycle5hPoolPct"], x["cycleWeeklyCostUsd"]), reverse=True)
                p["memberBreakdown"] = m_list
            quota_info = {
                "reportedBy": quota_row["member_name"],
                "updatedAt": quota_row["updated_at"],
                "ageSec": max(0, int((now_ms - int(quota_row["updated_ms"] or 0)) / 1000)),
                "pools": pools,
            }

        for m_item in member_items:
            m_item["quotaUsage"] = member_quota_usage.get(m_item["id"], [])

        unreported_members = [m["name"] for m in member_items if m["status"] == "never"]
        hourly_today_list = []
        for hr in sorted(hourly_buckets.keys()):
            b = hourly_buckets[hr]
            m_entries = sorted(
                (
                    {**x, "costUsd": round(x["costUsd"], 4)}
                    for x in b["members"].values()
                    if x["calls"] > 0 or x["tokens"] > 0 or x["costUsd"] > 0
                ),
                key=lambda x: (x["costUsd"], x["tokens"]),
                reverse=True,
            )
            hourly_today_list.append(
                {
                    "hour": hr,
                    "calls": b["calls"],
                    "tokens": b["tokens"],
                    "costUsd": round(b["costUsd"], 4),
                    "members": m_entries,
                }
            )

        daily_trend = [dict(r) for r in reversed(daily_rows)]
        allowed_dates = {r["report_date"] for r in daily_trend}
        daily_by_member: dict[str, list[dict[str, Any]]] = {}
        for r in daily_member_rows:
            if r["report_date"] not in allowed_dates:
                continue
            daily_by_member.setdefault(r["member_id"], []).append(
                {
                    "report_date": r["report_date"],
                    "calls": r["calls"],
                    "total_tokens": r["total_tokens"],
                    "cost_usd": r["cost_usd"],
                }
            )

        return {
            "window": window,
            "startDate": self.start_date,
            "startHour": self.start_hour,
            "generatedAt": utc_now_iso(),
            "totals": family_totals,
            "onlineCount": sum(1 for x in member_items if x["status"] == "online"),
            "memberCount": len(member_items),
            "unreportedMembers": unreported_members,
            "members": member_items,
            "models": sorted_global_models,
            "quota": quota_info,
            "hourlyDate": latest_report_date,
            "hourlyToday": hourly_today_list,
            "dailyTrend": daily_trend,
            "dailyTrendByMember": daily_by_member,
        }


def make_session_token(secret: str) -> str:
    exp = int(time.time()) + SESSION_TTL_SEC
    nonce = secrets.token_hex(8)
    body = f"{exp}.{nonce}"
    sig = hmac.new(secret.encode("utf-8"), body.encode("utf-8"), hashlib.sha256).hexdigest()
    raw = f"{body}.{sig}".encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def verify_session_token(token: str, secret: str) -> bool:
    if not token:
        return False
    try:
        raw = base64.urlsafe_b64decode(token.encode("ascii")).decode("utf-8")
        exp_s, nonce, sig = raw.split(".", 2)
        if int(exp_s) < int(time.time()):
            return False
        body = f"{exp_s}.{nonce}"
        expected = hmac.new(secret.encode("utf-8"), body.encode("utf-8"), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expected)
    except Exception:
        return False


def create_handler(store: Store, cfg: dict[str, Any]):
    dashboard_pw = str(cfg.get("dashboardPassword") or "")
    session_secret = str(cfg.get("sessionSecret") or "")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stdout.write(f"[{utc_now_iso()}] {self.address_string()} {fmt % args}\n")
            sys.stdout.flush()

        def _send_json(self, code: int, data: Any, extra_headers: dict[str, str] | None = None) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any] | None:
            length = safe_int(self.headers.get("Content-Length"), 0)
            if length <= 0 or length > MAX_BODY_BYTES:
                return None
            raw = self.rfile.read(length)
            try:
                obj = json.loads(raw.decode("utf-8"))
                return obj if isinstance(obj, dict) else None
            except Exception:
                return None

        def _is_authenticated(self) -> bool:
            if not dashboard_pw:
                return True
            cookie_header = self.headers.get("Cookie", "")
            if not cookie_header:
                return False
            jar = cookies.SimpleCookie()
            try:
                jar.load(cookie_header)
            except Exception:
                return False
            morsel = jar.get(COOKIE_NAME)
            return bool(morsel and verify_session_token(morsel.value, session_secret))

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/health":
                self._send_json(200, {"status": "ok", "service": "agy-family-hub", "time": utc_now_iso()})
                return

            if path == "/api/auth/status":
                self._send_json(
                    200,
                    {"authenticated": self._is_authenticated(), "passwordRequired": bool(dashboard_pw)},
                )
                return

            if path == "/api/dashboard":
                if not self._is_authenticated():
                    self._send_json(401, {"error": "unauthorized"})
                    return
                qs = parse_qs(parsed.query)
                window = (qs.get("window") or ["today"])[0]
                self._send_json(200, store.get_dashboard(window))
                return

            if path in ("/", "/index.html"):
                if not WEB_INDEX_PATH.exists():
                    self._send_json(500, {"error": "web_index_missing"})
                    return
                body = WEB_INDEX_PATH.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return

            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/report":
                auth = self.headers.get("Authorization", "")
                token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                member = store.auth_member(token)
                if not member:
                    self.close_connection = True
                    self._send_json(401, {"error": "invalid_member_token"})
                    return
                payload = self._read_json()
                if payload is None:
                    self._send_json(400, {"error": "invalid_json_body"})
                    return
                store.save_report(member, payload)
                self._send_json(200, {"ok": True, "memberId": member["id"], "receivedAt": utc_now_iso()})
                return

            if path == "/api/login":
                payload = self._read_json() or {}
                pw = str(payload.get("password") or "")
                if not dashboard_pw or hmac.compare_digest(pw, dashboard_pw):
                    tok = make_session_token(session_secret)
                    is_https = self.headers.get("X-Forwarded-Proto", "").lower() == "https"
                    secure_flag = "; Secure" if is_https else ""
                    cookie_val = (
                        f"{COOKIE_NAME}={tok}; Path=/; HttpOnly; SameSite=Lax; "
                        f"Max-Age={SESSION_TTL_SEC}{secure_flag}"
                    )
                    self._send_json(200, {"ok": True}, {"Set-Cookie": cookie_val})
                    return
                self._send_json(401, {"error": "invalid_password"})
                return

            if path == "/api/logout":
                self._send_json(
                    200,
                    {"ok": True},
                    {"Set-Cookie": f"{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"},
                )
                return

            self._send_json(404, {"error": "not_found"})

    return Handler


def main() -> None:
    config_path = Path(os.environ.get("FAMILY_HUB_CONFIG") or DEFAULT_CONFIG_PATH)
    cfg = load_config(config_path)
    store = Store(
        cfg["dbPath"],
        cfg.get("members") or [],
        cfg.get("startDate") or "2026-12-06",
        cfg.get("startHour") or "06:00",
    )
    host = str(cfg["host"])
    port = int(cfg["port"])
    server = ThreadingHTTPServer((host, port), create_handler(store, cfg))
    print(f"[agy-family-hub] listening on http://{host}:{port} (members={len(cfg.get('members') or [])})")
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
