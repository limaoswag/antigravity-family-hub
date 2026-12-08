#!/usr/bin/env python3
"""
Antigravity 家庭组用量集中监控服务端（Python 3.12 标准库，零外部依赖，SQLite WAL 存储）。

核心对账能力（借鉴 agy-family-monitor 开源校准思想）：
1. 持久化 hourly_history 小时表：跨零点、跨 5h/周重置无缝精准按时间区间汇总；
2. 多成员配额观测防污染与冲突检测：过滤过期缓存，不同成员同期读数差 >10% 时告警；
3. 自动中位数整池容量校准：用连续窗口官方掉血与同期全组真实费用校准满池 USD；
4. 独立「未归因/未上报缺口」核算与异常预警：不再将未上报消耗强行摊派到在线成员头上。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import statistics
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

# 默认整池基准估值（USD，按同池 1.0x 基准模型如 Gemini 4 Neon 折算）；
# 可通过 config.json 的 poolEstimates 覆盖，并随客户端官方实测 / 服务端校准样本动态收敛
DEFAULT_POOL_ESTIMATES: dict[str, dict[str, float]] = {
    "Gemini": {"5h": 600.0, "weekly": 2400.0},
    "Claude & GPT": {"5h": 40.0, "weekly": 80.0},
}

# 默认分模型配额扣减倍率（相对同池 1.0x 基准模型）
# 依据 Antigravity 官方 API 连续单步实测：Neon=1.0x($600/$2400), Carbon≈3.3x($731/wk), Hydrogen≈7.0x($340/wk)
DEFAULT_MODEL_MULTIPLIERS: dict[str, list[tuple[str, float]]] = {
    "Gemini": [
        ("hydrogen", 7.0),
        ("carbon", 3.3),
        ("neon", 1.0),
    ],
    "Claude & GPT": [],
}

CONFLICT_WINDOW_MS = 15 * 60 * 1000
CONFLICT_DIFF_PCT = 10.0
GAP_MIN_USD = 5.0
GAP_MIN_RATIO = 0.30
MAX_CALIBRATION_SAMPLES = 30
MIN_CALIBRATION_SAMPLES = 3
CALIBRATION_SCHEMA_VER = 2
CLIENT_CAL_MAX_AGE_MS = 7 * 24 * 3600 * 1000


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
    if any(k in txt for k in ("gemini", "neon", "carbon", "hydrogen", "argon")):
        return "Gemini"
    return "Gemini"


def normalize_model_key(model: str) -> str:
    return " ".join(str(model or "").strip().lower().split())


def resolve_model_multiplier(
    pool_key: str,
    model_name: str,
    learned: dict[str, dict[str, float]] | None = None,
    overrides: dict[str, dict[str, float]] | None = None,
) -> float:
    """解析单个模型在所属配额池中的扣减倍率（相对同池 1.0x 基准模型）。"""
    mk = normalize_model_key(model_name)
    if not mk:
        return 1.0
    if overrides and pool_key in overrides:
        for k, v in overrides[pool_key].items():
            if k == mk or (k and k in mk):
                return max(0.2, min(20.0, safe_num(v, 1.0)))
    if learned and pool_key in learned:
        pm = learned[pool_key]
        if mk in pm:
            return max(0.2, min(20.0, safe_num(pm[mk], 1.0)))
        for k, v in pm.items():
            if k and k in mk:
                return max(0.2, min(20.0, safe_num(v, 1.0)))
    for keyword, mult in DEFAULT_MODEL_MULTIPLIERS.get(pool_key, []):
        if keyword in mk:
            return mult
    return 1.0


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
    cfg.setdefault("poolEstimates", {})
    cfg.setdefault("modelMultipliers", {})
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
        pool_estimates: dict[str, Any] | None = None,
        model_multipliers: dict[str, Any] | None = None,
    ):
        path = Path(db_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db_path = str(path)
        self.start_date = str(start_date or "2026-12-06")[:10]
        self.start_hour = str(start_hour or "00:00")[:5]
        self.pool_estimates: dict[str, dict[str, float]] = {
            k: dict(v) for k, v in DEFAULT_POOL_ESTIMATES.items()
        }
        if isinstance(pool_estimates, dict):
            for pk, vals in pool_estimates.items():
                if isinstance(vals, dict):
                    cur = self.pool_estimates.setdefault(pk, {"5h": 100.0, "weekly": 400.0})
                    if "5h" in vals and safe_num(vals["5h"]) > 0:
                        cur["5h"] = safe_num(vals["5h"])
                    if "weekly" in vals and safe_num(vals["weekly"]) > 0:
                        cur["weekly"] = safe_num(vals["weekly"])
        self.model_multiplier_overrides: dict[str, dict[str, float]] = {}
        if isinstance(model_multipliers, dict):
            for pk, mmap in model_multipliers.items():
                if isinstance(mmap, dict):
                    cleaned = {
                        normalize_model_key(mk): safe_num(mv, 1.0)
                        for mk, mv in mmap.items()
                        if normalize_model_key(mk) and safe_num(mv) > 0
                    }
                    if cleaned:
                        self.model_multiplier_overrides[pk] = cleaned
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
                    models_json TEXT NOT NULL DEFAULT '[]',
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (report_date, member_id, device_id)
                );

                CREATE INDEX IF NOT EXISTS idx_daily_history_date
                    ON daily_history(report_date);

                CREATE TABLE IF NOT EXISTS hourly_history (
                    report_date TEXT NOT NULL,
                    hour TEXT NOT NULL,
                    member_id TEXT NOT NULL,
                    device_id TEXT NOT NULL,
                    calls INTEGER NOT NULL DEFAULT 0,
                    tokens INTEGER NOT NULL DEFAULT 0,
                    cost_usd REAL NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (report_date, hour, member_id, device_id)
                );

                CREATE INDEX IF NOT EXISTS idx_hourly_history_date_hour
                    ON hourly_history(report_date, hour);

                CREATE TABLE IF NOT EXISTS quota_latest (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    member_id TEXT NOT NULL,
                    member_name TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_ms INTEGER NOT NULL,
                    pools_json TEXT NOT NULL DEFAULT '[]'
                );

                CREATE TABLE IF NOT EXISTS quota_observations (
                    member_id TEXT NOT NULL,
                    device_id TEXT NOT NULL,
                    member_name TEXT NOT NULL,
                    is_stale INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    updated_ms INTEGER NOT NULL,
                    pools_json TEXT NOT NULL DEFAULT '[]',
                    PRIMARY KEY (member_id, device_id)
                );

                CREATE TABLE IF NOT EXISTS pool_baselines (
                    pool_key TEXT NOT NULL,
                    bucket TEXT NOT NULL,
                    used_pct REAL NOT NULL,
                    reset_time TEXT NOT NULL DEFAULT '',
                    family_usd REAL NOT NULL DEFAULT 0,
                    observed_ms INTEGER NOT NULL,
                    PRIMARY KEY (pool_key, bucket)
                );

                CREATE TABLE IF NOT EXISTS calibration_samples (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    pool_key TEXT NOT NULL,
                    bucket TEXT NOT NULL,
                    observed_at TEXT NOT NULL,
                    observed_ms INTEGER NOT NULL,
                    delta_used_pct REAL NOT NULL,
                    delta_family_usd REAL NOT NULL,
                    implied_full_usd REAL NOT NULL,
                    schema_ver INTEGER NOT NULL DEFAULT 2
                );

                CREATE INDEX IF NOT EXISTS idx_cal_pool_bucket
                    ON calibration_samples(pool_key, bucket, id DESC);

                CREATE TABLE IF NOT EXISTS pool_model_rates (
                    pool_key TEXT NOT NULL,
                    model_key TEXT NOT NULL,
                    model_label TEXT NOT NULL DEFAULT '',
                    multiplier REAL NOT NULL,
                    samples INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    updated_ms INTEGER NOT NULL,
                    PRIMARY KEY (pool_key, model_key)
                );

                CREATE TABLE IF NOT EXISTS pool_client_calibrations (
                    pool_key TEXT NOT NULL,
                    bucket TEXT NOT NULL,
                    eq_full_usd REAL NOT NULL,
                    samples INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    updated_ms INTEGER NOT NULL,
                    PRIMARY KEY (pool_key, bucket)
                );
                """
            )
            cal_cols = {r["name"] for r in conn.execute("PRAGMA table_info(calibration_samples)").fetchall()}
            if "schema_ver" not in cal_cols:
                conn.execute(
                    "ALTER TABLE calibration_samples ADD COLUMN schema_ver INTEGER NOT NULL DEFAULT 1"
                )
                # 清理旧版未加权混杂基线，避免 v1->v2 迁移初期产生跳变样本
                conn.execute("DELETE FROM pool_baselines")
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
            conn.execute("DELETE FROM hourly_history WHERE report_date < ?", (self.start_date,))

            # 首次升级时从 device_snapshots 回填 hourly_history 与 quota_observations
            snaps = conn.execute("SELECT * FROM device_snapshots").fetchall()
            name_rows = conn.execute("SELECT id, name FROM members").fetchall()
            name_map = {r["id"]: r["name"] for r in name_rows}
            for s in snaps:
                rdate = str(s["report_date"] or "")
                if rdate >= self.start_date:
                    raw_h = s["hourly_today_json"] if "hourly_today_json" in s.keys() else "[]"
                    for hb in json.loads(raw_h or "[]"):
                        hr = str(hb.get("hour") or "")[:5]
                        if not hr or (rdate == self.start_date and self.start_hour and hr < self.start_hour):
                            continue
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO hourly_history(
                                report_date, hour, member_id, device_id,
                                calls, tokens, cost_usd, updated_at
                            )
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                rdate,
                                hr,
                                s["member_id"],
                                s["device_id"],
                                safe_int(hb.get("calls")),
                                safe_int(hb.get("tokens")),
                                round(safe_num(hb.get("costUsd")), 4),
                                s["last_seen_at"],
                            ),
                        )
                q_raw = s["quota_pools_json"] or "[]"
                if json.loads(q_raw):
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO quota_observations(
                            member_id, device_id, member_name, is_stale,
                            updated_at, updated_ms, pools_json
                        )
                        VALUES (?, ?, ?, 0, ?, ?, ?)
                        """,
                        (
                            s["member_id"],
                            s["device_id"],
                            name_map.get(s["member_id"], s["member_id"]),
                            s["last_seen_at"],
                            int(s["last_seen_ms"] or 0),
                            q_raw,
                        ),
                    )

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
        self,
        report_date: str,
        today: dict[str, Any],
        m_today: list[dict[str, Any]],
        hourly_today: list[dict[str, Any]],
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """对起始日(重置当天)剔除 start_hour 之前的旧周期小时用量。"""
        if report_date != self.start_date or not self.start_hour or self.start_hour <= "00:00" or not hourly_today:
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

    def _load_learned_multipliers(self, conn: sqlite3.Connection, now_ms: int | None = None) -> tuple[dict[str, dict[str, float]], dict[str, list[dict[str, Any]]]]:
        """加载客户端官方实测并持久化的分模型倍率（仅采纳 7 天内样本 >=3 的记录）。"""
        cutoff = (now_ms or int(time.time() * 1000)) - CLIENT_CAL_MAX_AGE_MS
        rows = conn.execute(
            """
            SELECT pool_key, model_key, model_label, multiplier, samples
            FROM pool_model_rates
            WHERE samples >= ? AND updated_ms >= ?
            """,
            (MIN_CALIBRATION_SAMPLES, cutoff),
        ).fetchall()
        learned: dict[str, dict[str, float]] = {}
        display: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            pk = str(r["pool_key"])
            mk = str(r["model_key"])
            mult = max(0.2, min(20.0, safe_num(r["multiplier"], 1.0)))
            learned.setdefault(pk, {})[mk] = mult
            display.setdefault(pk, []).append(
                {
                    "model": str(r["model_label"] or mk),
                    "multiplier": round(mult, 2),
                    "samples": safe_int(r["samples"]),
                    "source": "calibrated",
                }
            )
        return learned, display

    def _ingest_client_rate_estimates(
        self,
        conn: sqlite3.Connection,
        now_iso: str,
        now_ms: int,
        quota_pools: list[dict[str, Any]],
        conflicted_pools: set[str],
    ) -> None:
        """吸收 v1.6.1+ 客户端上报的官方单步实测满池估值与分模型扣减倍率。"""
        for p in quota_pools:
            pk = str(p.get("poolKey") or "")
            if not pk or pk in conflicted_pools:
                continue
            re_obj = p.get("rateEstimate")
            if not isinstance(re_obj, dict):
                continue
            for bucket, eq_key, samp_key, src_key in (
                ("5h", "eqFull5hUsd", "samples5h", "source5h"),
                ("weekly", "eqFullWeeklyUsd", "samplesWeekly", "sourceWeekly"),
            ):
                eq_usd = safe_num(re_obj.get(eq_key))
                samples = safe_int(re_obj.get(samp_key))
                src = str(re_obj.get(src_key) or "")
                if src == "calibrated" and samples >= MIN_CALIBRATION_SAMPLES and 5.0 <= eq_usd <= 20000.0:
                    prev = conn.execute(
                        "SELECT samples, updated_ms FROM pool_client_calibrations WHERE pool_key = ? AND bucket = ?",
                        (pk, bucket),
                    ).fetchone()
                    # 优先保留样本更多或更新鲜的官方实测校准
                    if (
                        prev is None
                        or samples >= safe_int(prev["samples"])
                        or now_ms - int(prev["updated_ms"] or 0) > 6 * 3600 * 1000
                    ):
                        conn.execute(
                            """
                            INSERT INTO pool_client_calibrations(pool_key, bucket, eq_full_usd, samples, updated_at, updated_ms)
                            VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(pool_key, bucket) DO UPDATE SET
                                eq_full_usd = excluded.eq_full_usd,
                                samples = excluded.samples,
                                updated_at = excluded.updated_at,
                                updated_ms = excluded.updated_ms
                            """,
                            (pk, bucket, round(eq_usd, 2), samples, now_iso, now_ms),
                        )

            for m_item in re_obj.get("models") or []:
                if not isinstance(m_item, dict):
                    continue
                mlabel = str(m_item.get("model") or "").strip()
                mk = normalize_model_key(mlabel)
                mult = safe_num(m_item.get("multiplier"))
                msamp = safe_int(m_item.get("samples"))
                if not mk or msamp < MIN_CALIBRATION_SAMPLES or not (0.2 <= mult <= 20.0):
                    continue
                prev_m = conn.execute(
                    "SELECT samples, updated_ms FROM pool_model_rates WHERE pool_key = ? AND model_key = ?",
                    (pk, mk),
                ).fetchone()
                if (
                    prev_m is None
                    or msamp >= safe_int(prev_m["samples"])
                    or now_ms - int(prev_m["updated_ms"] or 0) > 6 * 3600 * 1000
                ):
                    conn.execute(
                        """
                        INSERT INTO pool_model_rates(pool_key, model_key, model_label, multiplier, samples, updated_at, updated_ms)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(pool_key, model_key) DO UPDATE SET
                            model_label = excluded.model_label,
                            multiplier = excluded.multiplier,
                            samples = excluded.samples,
                            updated_at = excluded.updated_at,
                            updated_ms = excluded.updated_ms
                        """,
                        (pk, mk, mlabel, round(mult, 2), msamp, now_iso, now_ms),
                    )

    def _get_calibrated_full_usd(
        self, conn: sqlite3.Connection, pool_key: str, bucket: str, now_ms: int | None = None
    ) -> tuple[float, int, str]:
        """返回 (整池基准估值USD, 校准样本数, 来源 'calibrated'|'client_calibrated'|'reference')。"""
        base_default = self.pool_estimates.get(pool_key, {"5h": 100.0, "weekly": 400.0}).get(bucket, 100.0)
        rows = conn.execute(
            """
            SELECT implied_full_usd FROM calibration_samples
            WHERE pool_key = ? AND bucket = ? AND schema_ver = ?
            ORDER BY id DESC
            LIMIT ?
            """,
            (pool_key, bucket, CALIBRATION_SCHEMA_VER, MAX_CALIBRATION_SAMPLES),
        ).fetchall()
        vals = [safe_num(r["implied_full_usd"]) for r in rows if safe_num(r["implied_full_usd"]) > 0]
        if len(vals) >= MIN_CALIBRATION_SAMPLES:
            return round(float(statistics.median(vals)), 2), len(vals), "calibrated"

        cutoff = (now_ms or int(time.time() * 1000)) - CLIENT_CAL_MAX_AGE_MS
        crow = conn.execute(
            """
            SELECT eq_full_usd, samples FROM pool_client_calibrations
            WHERE pool_key = ? AND bucket = ? AND samples >= ? AND updated_ms >= ?
            """,
            (pool_key, bucket, MIN_CALIBRATION_SAMPLES, cutoff),
        ).fetchone()
        if crow and safe_num(crow["eq_full_usd"]) > 0:
            return round(safe_num(crow["eq_full_usd"]), 2), safe_int(crow["samples"]), "client_calibrated"

        return round(float(base_default), 2), len(vals), "reference"

    def _detect_conflicts_in_conn(
        self, conn: sqlite3.Connection, now_ms: int
    ) -> tuple[list[dict[str, Any]], set[str]]:
        """检测 15 分钟内不同成员上报的非过期配额读数是否冲突（差值 >10%）。"""
        cutoff = now_ms - CONFLICT_WINDOW_MS
        obs_rows = conn.execute(
            """
            SELECT member_id, member_name, updated_at, updated_ms, pools_json
            FROM quota_observations
            WHERE is_stale = 0 AND updated_ms >= ?
            ORDER BY updated_ms DESC
            """,
            (cutoff,),
        ).fetchall()

        # 按 (pool_key, member_id) 保留最新观测
        by_pool_member: dict[str, dict[str, dict[str, Any]]] = {}
        for r in obs_rows:
            mid = r["member_id"]
            for p in json.loads(r["pools_json"] or "[]"):
                pk = str(p.get("poolKey") or "")
                if not pk:
                    continue
                pmap = by_pool_member.setdefault(pk, {})
                if mid in pmap:
                    continue
                pmap[mid] = {
                    "memberId": mid,
                    "memberName": r["member_name"],
                    "poolLabel": str(p.get("poolLabel") or pk),
                    "rem5h": p.get("remainingPct"),
                    "remWk": p.get("weeklyRemainingPct"),
                    "updatedAt": r["updated_at"],
                }

        conflicts: list[dict[str, Any]] = []
        conflicted_pools: set[str] = set()
        for pk, pmap in by_pool_member.items():
            items = list(pmap.values())
            if len(items) < 2:
                continue
            for field, label in (("rem5h", "5小时剩余"), ("remWk", "本周剩余")):
                valid = [x for x in items if x.get(field) is not None]
                if len(valid) < 2:
                    continue
                lo = min(valid, key=lambda x: safe_num(x[field]))
                hi = max(valid, key=lambda x: safe_num(x[field]))
                diff = round(safe_num(hi[field]) - safe_num(lo[field]), 1)
                if diff > CONFLICT_DIFF_PCT:
                    conflicted_pools.add(pk)
                    conflicts.append(
                        {
                            "poolKey": pk,
                            "poolLabel": hi["poolLabel"],
                            "bucket": "5h" if field == "rem5h" else "weekly",
                            "diffPct": diff,
                            "summary": f"{hi['poolLabel']} {label}读数冲突：{lo['memberName']}({lo[field]}%) vs {hi['memberName']}({hi[field]}%)，相差 {diff}%（可能切错了账号）",
                        }
                    )
        return conflicts, conflicted_pools

    def _update_calibration_baselines(
        self,
        conn: sqlite3.Connection,
        now_iso: str,
        now_ms: int,
        quota_pools: list[dict[str, Any]],
        conflicted_pools: set[str],
    ) -> None:
        """基于连续官方水位下降与同期全组【分模型加权基准费用】增量，采集整池校准样本。"""
        snaps = conn.execute("SELECT member_id, last_seen_ms, quota_pools_json FROM device_snapshots").fetchall()
        active_members = {r["id"] for r in conn.execute("SELECT id FROM members WHERE active = 1").fetchall()}
        reported_members = {s["member_id"] for s in snaps if s["member_id"] in active_members}
        fresh_cutoff = now_ms - 15 * 60 * 1000
        fresh_members = {
            s["member_id"]
            for s in snaps
            if s["member_id"] in active_members and int(s["last_seen_ms"] or 0) >= fresh_cutoff
        }
        enough_fresh = bool(reported_members) and (
            len(fresh_members) >= 2 or reported_members.issubset(fresh_members)
        )

        learned_mults, _ = self._load_learned_multipliers(conn, now_ms)
        # 从清洗后的近 7 天 daily_history 汇总加权周费用与成员近 2 天平均倍率
        today_utc = datetime.now(timezone.utc).date()
        wk_start = max(self.start_date, (today_utc - timedelta(days=7)).strftime("%Y-%m-%d"))
        recent_start = max(self.start_date, (today_utc - timedelta(days=2)).strftime("%Y-%m-%d"))
        dh_rows = conn.execute(
            "SELECT report_date, member_id, models_json FROM daily_history WHERE report_date >= ?",
            (wk_start,),
        ).fetchall()
        fam_wk_weighted: dict[str, float] = {}
        member_recent_raw: dict[tuple[str, str], float] = {}
        member_recent_w: dict[tuple[str, str], float] = {}
        for r in dh_rows:
            mid_r = str(r["member_id"])
            rdate = str(r["report_date"] or "")
            for mod in json.loads(r["models_json"] or "[]"):
                c_val = safe_num(mod.get("costUsd"))
                if c_val <= 0:
                    continue
                pk_inf = infer_pool_key(str(mod.get("family") or ""), str(mod.get("model") or ""))
                mult = resolve_model_multiplier(
                    pk_inf, str(mod.get("model") or ""), learned_mults, self.model_multiplier_overrides
                )
                w_val = c_val * mult
                fam_wk_weighted[pk_inf] = fam_wk_weighted.get(pk_inf, 0.0) + w_val
                if rdate >= recent_start:
                    key_mr = (pk_inf, mid_r)
                    member_recent_raw[key_mr] = member_recent_raw.get(key_mr, 0.0) + c_val
                    member_recent_w[key_mr] = member_recent_w.get(key_mr, 0.0) + w_val

        fam_5h_weighted: dict[str, float] = {}
        for s in snaps:
            if int(s["last_seen_ms"] or 0) < fresh_cutoff:
                continue
            mid_s = str(s["member_id"])
            for qp in json.loads(s["quota_pools_json"] or "[]"):
                pk = str(qp.get("poolKey") or "")
                if not pk:
                    continue
                c5 = safe_num(qp.get("cycle5hCostUsd"))
                if c5 <= 0:
                    continue
                r_raw = member_recent_raw.get((pk, mid_s), 0.0)
                r_w = member_recent_w.get((pk, mid_s), 0.0)
                m_avg = max(0.5, min(10.0, (r_w / r_raw))) if r_raw > 0 else 1.0
                fam_5h_weighted[pk] = fam_5h_weighted.get(pk, 0.0) + c5 * m_avg

        for p in quota_pools:
            pk = str(p.get("poolKey") or "")
            if not pk or pk in conflicted_pools:
                continue
            for bucket, has_flag, used_val, reset_val, fam_usd, min_dpct in (
                (
                    "5h",
                    bool(p.get("has5h")),
                    max(0.0, min(100.0, safe_num(p.get("usedPct"), 100.0 - safe_num(p.get("remainingPct"), 100.0)))),
                    str(p.get("resetTime") or ""),
                    fam_5h_weighted.get(pk, 0.0),
                    1.0,
                ),
                (
                    "weekly",
                    bool(p.get("hasWeekly")),
                    max(0.0, min(100.0, safe_num(p.get("weeklyUsedPct"), 100.0 - safe_num(p.get("weeklyRemainingPct"), 100.0)))),
                    str(p.get("weeklyResetTime") or ""),
                    fam_wk_weighted.get(pk, 0.0),
                    0.5,
                ),
            ):
                if not has_flag:
                    continue
                prev = conn.execute(
                    "SELECT * FROM pool_baselines WHERE pool_key = ? AND bucket = ?",
                    (pk, bucket),
                ).fetchone()
                if prev is None:
                    conn.execute(
                        "INSERT INTO pool_baselines(pool_key, bucket, used_pct, reset_time, family_usd, observed_ms) VALUES (?, ?, ?, ?, ?, ?)",
                        (pk, bucket, used_val, reset_val, fam_usd, now_ms),
                    )
                    continue

                prev_used = safe_num(prev["used_pct"])
                prev_reset = str(prev["reset_time"] or "")
                prev_usd = safe_num(prev["family_usd"])
                prev_ms = int(prev["observed_ms"] or 0)
                elapsed_ms = now_ms - prev_ms

                # 发生重置、额度回升、费用回退或采样间隔超过 90 分钟 → 重建基线
                if (
                    (reset_val and prev_reset and reset_val != prev_reset)
                    or used_val < prev_used - 0.5
                    or fam_usd < prev_usd - 0.1
                    or elapsed_ms > 90 * 60 * 1000
                ):
                    conn.execute(
                        "UPDATE pool_baselines SET used_pct=?, reset_time=?, family_usd=?, observed_ms=? WHERE pool_key=? AND bucket=?",
                        (used_val, reset_val, fam_usd, now_ms, pk, bucket),
                    )
                    continue

                delta_pct = round(used_val - prev_used, 2)
                delta_usd = round(fam_usd - prev_usd, 4)
                if delta_pct >= min_dpct and delta_usd >= 1.0 and elapsed_ms >= 3 * 60 * 1000:
                    implied = delta_usd / (delta_pct / 100.0)
                    cur_est, sample_cnt, _ = self._get_calibrated_full_usd(conn, pk, bucket, now_ms)
                    within_bounds = (
                        (0.40 * cur_est <= implied <= 2.0 * cur_est)
                        if sample_cnt < MIN_CALIBRATION_SAMPLES
                        else (0.55 * cur_est <= implied <= 1.65 * cur_est)
                    )
                    if enough_fresh and within_bounds:
                        conn.execute(
                            """
                            INSERT INTO calibration_samples(
                                pool_key, bucket, observed_at, observed_ms,
                                delta_used_pct, delta_family_usd, implied_full_usd, schema_ver
                            )
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                pk,
                                bucket,
                                now_iso,
                                now_ms,
                                delta_pct,
                                delta_usd,
                                round(implied, 2),
                                CALIBRATION_SCHEMA_VER,
                            ),
                        )
                    conn.execute(
                        "UPDATE pool_baselines SET used_pct=?, reset_time=?, family_usd=?, observed_ms=? WHERE pool_key=? AND bucket=?",
                        (used_val, reset_val, fam_usd, now_ms, pk, bucket),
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
        quota_is_stale = bool(payload.get("quotaIsStale"))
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

                # 持久化小时级记录到 hourly_history，跨零点与跨 5h 窗口永不丢失
                for hb in hourly_today:
                    hr = str(hb.get("hour") or "")[:5]
                    if not hr or (report_date == self.start_date and self.start_hour and hr < self.start_hour):
                        continue
                    conn.execute(
                        """
                        INSERT INTO hourly_history(
                            report_date, hour, member_id, device_id,
                            calls, tokens, cost_usd, updated_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(report_date, hour, member_id, device_id) DO UPDATE SET
                            calls = excluded.calls,
                            tokens = excluded.tokens,
                            cost_usd = excluded.cost_usd,
                            updated_at = excluded.updated_at
                        """,
                        (
                            report_date,
                            hr,
                            member["id"],
                            device_id,
                            safe_int(hb.get("calls")),
                            safe_int(hb.get("tokens")),
                            round(safe_num(hb.get("costUsd")), 4),
                            now_iso,
                        ),
                    )

            if quota_pools:
                pools_str = json.dumps(quota_pools, ensure_ascii=False)
                conn.execute(
                    """
                    INSERT INTO quota_observations(
                        member_id, device_id, member_name, is_stale,
                        updated_at, updated_ms, pools_json
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(member_id, device_id) DO UPDATE SET
                        member_name = excluded.member_name,
                        is_stale = excluded.is_stale,
                        updated_at = excluded.updated_at,
                        updated_ms = excluded.updated_ms,
                        pools_json = excluded.pools_json
                    """,
                    (
                        member["id"],
                        device_id,
                        member["name"],
                        1 if quota_is_stale else 0,
                        now_iso,
                        now_ms,
                        pools_str,
                    ),
                )

                # 非过期读数优先更新主水位（仅当尚无主水位时才接受过期读数兜底）
                has_latest = conn.execute("SELECT 1 FROM quota_latest WHERE id = 1").fetchone()
                if (not quota_is_stale) or (not has_latest):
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
                        (member["id"], member["name"], now_iso, now_ms, pools_str),
                    )

                if not quota_is_stale:
                    _, conflicted_pools = self._detect_conflicts_in_conn(conn, now_ms)
                    self._ingest_client_rate_estimates(conn, now_iso, now_ms, quota_pools, conflicted_pools)
                    self._update_calibration_baselines(conn, now_iso, now_ms, quota_pools, conflicted_pools)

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
            quota_conflicts, conflicted_pools = self._detect_conflicts_in_conn(conn, now_ms)

            # 推算客户端本地时区相对 UTC 的小时偏移（优先根据有分小时数据的最近上报推算，默认 +8）
            tz_offset_hours = 8
            for s in sorted(snaps_rows, key=lambda r: int(r["last_seen_ms"] or 0), reverse=True):
                hs = json.loads((s["hourly_today_json"] if "hourly_today_json" in s.keys() else "[]") or "[]")
                seen_dt = parse_iso_utc(s["last_seen_at"])
                if hs and seen_dt:
                    valid_hrs = [int(str(x.get("hour", ""))[:2]) for x in hs if str(x.get("hour", ""))[:2].isdigit()]
                    if valid_hrs:
                        max_hr = max(valid_hrs)
                        diff = (max_hr - seen_dt.hour) % 24
                        if diff > 12:
                            diff -= 24
                        tz_offset_hours = diff
                        break

            local_today_str = (datetime.now(timezone.utc) + timedelta(hours=tz_offset_hours)).strftime("%Y-%m-%d")
            latest_report_date = max(
                [
                    str(r["report_date"] or "")
                    for r in snaps_rows
                    if str(r["report_date"] or "") >= self.start_date
                ]
                + ([local_today_str] if local_today_str >= self.start_date else []),
                default=self.start_date,
            )

            try:
                base_dt = datetime.strptime(latest_report_date, "%Y-%m-%d").date()
            except ValueError:
                base_dt = datetime.now(timezone.utc).date()
            days_back = 0 if window == "today" else (6 if window == "week" else 29)
            win_start_date = max(self.start_date, (base_dt - timedelta(days=days_back)).strftime("%Y-%m-%d"))

            window_history_rows = conn.execute(
                "SELECT * FROM daily_history WHERE report_date >= ? AND report_date <= ?",
                (win_start_date, latest_report_date),
            ).fetchall()

            week_cycle_start = max(self.start_date, (base_dt - timedelta(days=6)).strftime("%Y-%m-%d"))
            week_history_rows = conn.execute(
                "SELECT * FROM daily_history WHERE report_date >= ? AND report_date <= ?",
                (week_cycle_start, latest_report_date),
            ).fetchall()

            # 读取最近 48 小时持久化的 hourly_history（同时供跨零点 5h 精确切割 + 今日分小时图表使用）
            two_days_ago = max(self.start_date, (base_dt - timedelta(days=1)).strftime("%Y-%m-%d"))
            recent_hourly_rows = conn.execute(
                """
                SELECT report_date, hour, member_id,
                       SUM(calls) AS calls,
                       SUM(tokens) AS tokens,
                       ROUND(SUM(cost_usd), 4) AS cost_usd
                FROM hourly_history
                WHERE report_date >= ? AND report_date <= ?
                GROUP BY report_date, hour, member_id
                ORDER BY report_date ASC, hour ASC
                """,
                (two_days_ago, latest_report_date),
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

            # 预读取每个池子的校准整池估值与已实测分模型倍率
            learned_mults, learned_mult_display = self._load_learned_multipliers(conn, now_ms)
            calibrated_cache: dict[tuple[str, str], tuple[float, int, str]] = {}
            if quota_row:
                for p_raw in json.loads(quota_row["pools_json"] or "[]"):
                    pk_c = str(p_raw.get("poolKey") or "")
                    if pk_c:
                        calibrated_cache[(pk_c, "5h")] = self._get_calibrated_full_usd(conn, pk_c, "5h", now_ms)
                        calibrated_cache[(pk_c, "weekly")] = self._get_calibrated_full_usd(conn, pk_c, "weekly", now_ms)

        snaps_by_member: dict[str, list[sqlite3.Row]] = {}
        for r in snaps_rows:
            snaps_by_member.setdefault(r["member_id"], []).append(r)

        history_by_member: dict[str, list[sqlite3.Row]] = {}
        for r in window_history_rows:
            history_by_member.setdefault(r["member_id"], []).append(r)

        member_name_map = {m["id"]: m["name"] for m in members_rows}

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
        pool_member_cycles: dict[str, dict[str, dict[str, Any]]] = {}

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
                        pm["cycle5hCalls"] += safe_int(qp.get("cycle5hCalls"))
                        pm["cycle5hTokens"] += safe_int(qp.get("cycle5hTokens"))
                        pm["cycle5hCostUsd"] += safe_num(qp.get("cycle5hCostUsd"))
                        pm["cycleWeeklyCalls"] += safe_int(qp.get("cycleWeeklyCalls"))
                        pm["cycleWeeklyTokens"] += safe_int(qp.get("cycleWeeklyTokens"))
                        pm["cycleWeeklyCostUsd"] += safe_num(qp.get("cycleWeeklyCostUsd"))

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
                ({**v, "costUsd": round(v["costUsd"], 4)} for v in m_models.values()),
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

        # 构建分小时视图（优先取最新有记录的一天；刚过零点暂无今日小时时也平滑展示今日）
        hourly_dates_with_data = sorted({str(r["report_date"]) for r in recent_hourly_rows})
        display_hourly_date = latest_report_date if latest_report_date in hourly_dates_with_data else (
            hourly_dates_with_data[-1] if hourly_dates_with_data else latest_report_date
        )
        hourly_buckets: dict[str, dict[str, Any]] = {}
        for r in recent_hourly_rows:
            if str(r["report_date"]) != display_hourly_date:
                continue
            hr = str(r["hour"])
            mid_r = str(r["member_id"])
            bucket = hourly_buckets.setdefault(
                hr, {"hour": hr, "calls": 0, "tokens": 0, "costUsd": 0.0, "members": {}}
            )
            h_calls = safe_int(r["calls"])
            h_tok = safe_int(r["tokens"])
            h_cost = safe_num(r["cost_usd"])
            bucket["calls"] += h_calls
            bucket["tokens"] += h_tok
            bucket["costUsd"] += h_cost
            mb = bucket["members"].setdefault(
                mid_r, {"memberId": mid_r, "memberName": member_name_map.get(mid_r, mid_r), "calls": 0, "tokens": 0, "costUsd": 0.0}
            )
            mb["calls"] += h_calls
            mb["tokens"] += h_tok
            mb["costUsd"] += h_cost

        # 构建每个池子的成员真实占比 + 未归因缺口核算 + 异常告警
        quota_info = None
        member_quota_usage: dict[str, list[dict[str, Any]]] = {}
        anomalies: list[dict[str, Any]] = []

        for cf in quota_conflicts:
            anomalies.append(
                {
                    "type": "quota_conflict",
                    "severity": "danger",
                    "poolKey": cf["poolKey"],
                    "title": f"{cf['poolLabel']} 读数冲突（差 {cf['diffPct']}%）",
                    "detail": cf["summary"],
                }
            )

        unreported_members = [m["name"] for m in member_items if m["status"] == "never"]
        offline_members = [m["name"] for m in member_items if m["status"] == "offline"]

        if quota_row:
            pools = json.loads(quota_row["pools_json"] or "[]")

            # 按成员从已按 startDate/startHour 清洗的近 7 天 daily_history 汇总各池「原始费用 + 分模型加权基准费用」
            fallback_recent_pool_ratio: dict[str, dict[str, float]] = {}
            member_today_raw: dict[tuple[str, str], float] = {}
            member_today_w: dict[tuple[str, str], float] = {}
            member_recent_raw: dict[tuple[str, str], float] = {}
            member_recent_w: dict[tuple[str, str], float] = {}
            for r in week_history_rows:
                mid_r = r["member_id"]
                rdate_r = str(r["report_date"] or "")
                raw_mods = r["models_json"] if "models_json" in r.keys() else "[]"
                for mod in json.loads(raw_mods or "[]"):
                    mname_r = str(mod.get("model") or "")
                    pk_inf = infer_pool_key(str(mod.get("family") or ""), mname_r)
                    c_val = safe_num(mod.get("costUsd"))
                    if c_val <= 0:
                        continue
                    mult = resolve_model_multiplier(
                        pk_inf, mname_r, learned_mults, self.model_multiplier_overrides
                    )
                    w_val = c_val * mult
                    if rdate_r == latest_report_date:
                        member_today_raw[(pk_inf, mid_r)] = member_today_raw.get((pk_inf, mid_r), 0.0) + c_val
                        member_today_w[(pk_inf, mid_r)] = member_today_w.get((pk_inf, mid_r), 0.0) + w_val
                    if rdate_r >= two_days_ago:
                        fallback_recent_pool_ratio.setdefault(mid_r, {})
                        fallback_recent_pool_ratio[mid_r][pk_inf] = fallback_recent_pool_ratio[mid_r].get(pk_inf, 0.0) + c_val
                        member_recent_raw[(pk_inf, mid_r)] = member_recent_raw.get((pk_inf, mid_r), 0.0) + c_val
                        member_recent_w[(pk_inf, mid_r)] = member_recent_w.get((pk_inf, mid_r), 0.0) + w_val

            for p in pools:
                pk = str(p.get("poolKey") or "")
                plabel = str(p.get("poolLabel") or pk)
                used_5h_pct = max(0.0, min(100.0, safe_num(p.get("usedPct"), 100.0 - safe_num(p.get("remainingPct"), 100.0))))
                used_week_pct = max(0.0, min(100.0, safe_num(p.get("weeklyUsedPct"), 100.0 - safe_num(p.get("weeklyRemainingPct"), 100.0))))

                # 精确推算当前 5h 窗口起点 (UTC 与本地 (date, hour) 元组，支持跨零点！)
                reset_dt = parse_iso_utc(p.get("resetTime"))
                c5_start_utc = (reset_dt - timedelta(hours=5)) if reset_dt else None
                c5_start_key: tuple[str, str] | None = None
                if reset_dt:
                    start_local = reset_dt - timedelta(hours=5) + timedelta(hours=tz_offset_hours)
                    c5_start_key = (start_local.strftime("%Y-%m-%d"), f"{start_local.hour:02d}:00")

                # 对齐官方周周期起点日期（与 startDate 取较晚值，防跨周后旧周账混入）
                wk_reset_dt = parse_iso_utc(p.get("weeklyResetTime"))
                wk_start_date = self.start_date
                if wk_reset_dt:
                    wk_start_local = wk_reset_dt - timedelta(days=7) + timedelta(hours=tz_offset_hours)
                    wk_start_date = max(self.start_date, wk_start_local.strftime("%Y-%m-%d"))

                # 按该池实际周周期从清洗后的 daily_history 汇总每位成员的原始 & 分模型加权周费用
                clean_wk_raw: dict[str, float] = {}
                clean_wk_weighted: dict[str, float] = {}
                for r in week_history_rows:
                    if str(r["report_date"] or "") < wk_start_date:
                        continue
                    mid_r = r["member_id"]
                    raw_mods = r["models_json"] if "models_json" in r.keys() else "[]"
                    for mod in json.loads(raw_mods or "[]"):
                        mname_r = str(mod.get("model") or "")
                        if infer_pool_key(str(mod.get("family") or ""), mname_r) != pk:
                            continue
                        c_val = safe_num(mod.get("costUsd"))
                        if c_val <= 0:
                            continue
                        mult = resolve_model_multiplier(
                            pk, mname_r, learned_mults, self.model_multiplier_overrides
                        )
                        clean_wk_raw[mid_r] = clean_wk_raw.get(mid_r, 0.0) + c_val
                        clean_wk_weighted[mid_r] = clean_wk_weighted.get(mid_r, 0.0) + c_val * mult

                # 从持久化 hourly_history 精确切出当前跨零点 5h 窗口内每位成员的费用
                hourly_5h_by_member: dict[str, float] = {}
                if c5_start_key:
                    for hr_row in recent_hourly_rows:
                        rk = (str(hr_row["report_date"]), str(hr_row["hour"]))
                        if rk >= c5_start_key:
                            mid_h = str(hr_row["member_id"])
                            hourly_5h_by_member[mid_h] = hourly_5h_by_member.get(mid_h, 0.0) + safe_num(hr_row["cost_usd"])

                pool_entries = dict(pool_member_cycles.get(pk, {}))
                for m_row in members_rows:
                    mid_m = m_row["id"]
                    existing = pool_entries.get(mid_m)
                    cur_5h = safe_num(existing.get("cycle5hCostUsd")) if existing else 0.0
                    cur_wk = safe_num(existing.get("cycleWeeklyCostUsd")) if existing else 0.0

                    m_last_seen_dt = None
                    for s_m in snaps_by_member.get(mid_m, []):
                        dt_s = parse_iso_utc(s_m["last_seen_at"])
                        if dt_s and (m_last_seen_dt is None or dt_s > m_last_seen_dt):
                            m_last_seen_dt = dt_s
                    stale_5h = bool(c5_start_utc and m_last_seen_dt and m_last_seen_dt < c5_start_utc)
                    if stale_5h:
                        cur_5h = 0.0

                    # 用持久化 hourly_history 补全跨零点 / 无 quotaPools 成员（如 m3、跨午夜 m5）
                    fb_5h = 0.0
                    if not stale_5h and mid_m in hourly_5h_by_member:
                        recent_pools = fallback_recent_pool_ratio.get(mid_m, {})
                        recent_sum = sum(recent_pools.values())
                        share_p = (recent_pools.get(pk, 0.0) / recent_sum) if recent_sum > 0 else (1.0 if pk == "Gemini" else 0.0)
                        fb_5h = hourly_5h_by_member[mid_m] * share_p

                    # 周池优先采用按 startDate/startHour 与官方周起点清洗后的 daily_history 分模型累计，
                    # 彻底杜绝客户端把 startDate 之前的旧账混入周池费用
                    c_wk_raw = clean_wk_raw.get(mid_m, 0.0)
                    c_wk_w = clean_wk_weighted.get(mid_m, 0.0)
                    if c_wk_raw > 0:
                        eff_wk = c_wk_raw
                        eff_wk_weighted = c_wk_w
                        wk_mult = max(0.5, min(10.0, c_wk_w / c_wk_raw))
                    else:
                        eff_wk = cur_wk
                        eff_wk_weighted = cur_wk
                        wk_mult = 1.0

                    # 成员 5h 模型倍率：优先取今日模型均值，其次近 2 天，再次本周
                    t_raw = member_today_raw.get((pk, mid_m), 0.0)
                    t_w = member_today_w.get((pk, mid_m), 0.0)
                    r_raw = member_recent_raw.get((pk, mid_m), 0.0)
                    r_w = member_recent_w.get((pk, mid_m), 0.0)
                    if t_raw > 0:
                        m_5h_mult = max(0.5, min(10.0, t_w / t_raw))
                    elif r_raw > 0:
                        m_5h_mult = max(0.5, min(10.0, r_w / r_raw))
                    else:
                        m_5h_mult = wk_mult

                    eff_5h = 0.0 if stale_5h else (cur_5h if cur_5h > 0 else fb_5h)
                    eff_5h_weighted = eff_5h * m_5h_mult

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
                            }
                            pool_entries[mid_m] = existing
                        else:
                            existing = {**existing}
                            pool_entries[mid_m] = existing
                        existing["cycle5hCostUsd"] = eff_5h
                        existing["cycleWeeklyCostUsd"] = eff_wk
                        existing["weighted5hCostUsd"] = eff_5h_weighted
                        existing["weightedWeeklyCostUsd"] = eff_wk_weighted
                        existing["avgMultiplier"] = round(wk_mult, 2)
                        existing["avg5hMultiplier"] = round(m_5h_mult, 2)
                        if stale_5h:
                            existing["cycle5hCalls"] = 0
                            existing["cycle5hTokens"] = 0
                    elif existing and stale_5h:
                        pool_entries[mid_m] = {
                            **existing,
                            "cycle5hCostUsd": 0.0,
                            "weighted5hCostUsd": 0.0,
                            "cycle5hCalls": 0,
                            "cycle5hTokens": 0,
                        }

                sum_5h = sum(safe_num(x.get("cycle5hCostUsd")) for x in pool_entries.values())
                sum_wk = sum(safe_num(x.get("cycleWeeklyCostUsd")) for x in pool_entries.values())
                sum_5h_w = sum(safe_num(x.get("weighted5hCostUsd"), safe_num(x.get("cycle5hCostUsd"))) for x in pool_entries.values())
                sum_wk_w = sum(safe_num(x.get("weightedWeeklyCostUsd"), safe_num(x.get("cycleWeeklyCostUsd"))) for x in pool_entries.values())
                p["familyReported5hCostUsd"] = round(sum_5h, 4)
                p["familyReportedWeeklyCostUsd"] = round(sum_wk, 4)
                p["familyWeighted5hCostUsd"] = round(sum_5h_w, 4)
                p["familyWeightedWeeklyCostUsd"] = round(sum_wk_w, 4)

                full_5h_usd, cal_5h_n, cal_5h_src = calibrated_cache.get(
                    (pk, "5h"), (self.pool_estimates.get(pk, {}).get("5h", 600.0), 0, "reference")
                )
                full_wk_usd, cal_wk_n, cal_wk_src = calibrated_cache.get(
                    (pk, "weekly"), (self.pool_estimates.get(pk, {}).get("weekly", 2400.0), 0, "reference")
                )
                # 构造当前池生效的分模型倍率摘要供前端透明展示
                eff_mult_summary: list[dict[str, Any]] = []
                if pk == "Gemini":
                    for label_m, key_m in (("Neon", "gemini 4 neon"), ("Carbon", "gemini 4 carbon"), ("Hydrogen", "gemini 4 hydrogen")):
                        mv = resolve_model_multiplier(pk, key_m, learned_mults, self.model_multiplier_overrides)
                        is_learned = key_m in learned_mults.get(pk, {})
                        eff_mult_summary.append(
                            {"label": label_m, "multiplier": round(mv, 1), "calibrated": is_learned}
                        )
                elif pk in learned_mult_display:
                    for item_lm in learned_mult_display[pk]:
                        eff_mult_summary.append(
                            {"label": item_lm["model"], "multiplier": round(item_lm["multiplier"], 1), "calibrated": True}
                        )
                p["modelMultipliers"] = eff_mult_summary

                p["calibration"] = {
                    "full5hUsd": full_5h_usd,
                    "samples5h": cal_5h_n,
                    "source5h": cal_5h_src,
                    "fullWeeklyUsd": full_wk_usd,
                    "samplesWeekly": cal_wk_n,
                    "sourceWeekly": cal_wk_src,
                    "hasConflict": pk in conflicted_pools,
                    "weightedMode": bool(eff_mult_summary),
                }

                # 按「分模型加权基准费用 / 基准整池容量」计算每位成员的真实占比：只向下收敛至官方已用%，绝不向上甩锅！
                raw_sum_5h_pct = (sum_5h_w / full_5h_usd * 100.0) if full_5h_usd > 0 else 0.0
                raw_sum_wk_pct = (sum_wk_w / full_wk_usd * 100.0) if full_wk_usd > 0 else 0.0
                scale_5h = min(1.0, (used_5h_pct / raw_sum_5h_pct)) if raw_sum_5h_pct > 0 else 1.0
                scale_wk = min(1.0, (used_week_pct / raw_sum_wk_pct)) if raw_sum_wk_pct > 0 else 1.0

                m_list = []
                attributed_5h_pct = 0.0
                attributed_wk_pct = 0.0
                for x in pool_entries.values():
                    c5 = safe_num(x.get("cycle5hCostUsd"))
                    cw = safe_num(x.get("cycleWeeklyCostUsd"))
                    w5 = safe_num(x.get("weighted5hCostUsd"), c5)
                    ww = safe_num(x.get("weightedWeeklyCostUsd"), cw)
                    if c5 <= 0 and cw <= 0:
                        continue
                    pct_5h = round((w5 / full_5h_usd * 100.0) * scale_5h, 1) if (p.get("has5h") and full_5h_usd > 0) else 0.0
                    pct_wk = round((ww / full_wk_usd * 100.0) * scale_wk, 1) if (p.get("hasWeekly") and full_wk_usd > 0) else 0.0
                    attributed_5h_pct += pct_5h
                    attributed_wk_pct += pct_wk
                    item_out = {
                        **x,
                        "cycle5hCostUsd": round(c5, 4),
                        "cycleWeeklyCostUsd": round(cw, 4),
                        "weighted5hCostUsd": round(w5, 4),
                        "weightedWeeklyCostUsd": round(ww, 4),
                        "cycle5hPoolPct": pct_5h,
                        "cycleWeeklyPoolPct": pct_wk,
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
                            "weightedCostWeekly": round(ww, 4),
                            "avgMultiplier": round(safe_num(x.get("avgMultiplier"), 1.0), 2),
                        }
                    )

                unattr_5h_pct = round(max(0.0, used_5h_pct - attributed_5h_pct), 1) if p.get("has5h") else 0.0
                unattr_wk_pct = round(max(0.0, used_week_pct - attributed_wk_pct), 1) if p.get("hasWeekly") else 0.0
                gap_5h_usd = round(full_5h_usd * (unattr_5h_pct / 100.0), 2)
                gap_wk_usd = round(full_wk_usd * (unattr_wk_pct / 100.0), 2)
                p["unattributed5hPct"] = unattr_5h_pct
                p["unattributedWeeklyPct"] = unattr_wk_pct
                p["gap5hUsd"] = gap_5h_usd
                p["gapWeeklyUsd"] = gap_wk_usd

                # 缺口异常预警评估（门控：缺口 >= $5 且占已用比例 >= 30%，或官方掉血 >= 3% 但零上报）
                suspects = []
                if unreported_members:
                    suspects.append("未接入：" + "、".join(unreported_members))
                if offline_members:
                    suspects.append("长时间离线：" + "、".join(offline_members))
                suspect_hint = f"（重点排查：{'；'.join(suspects)}）" if suspects else ""

                # 若周限已打满且官方未给出 5h resetTime，说明 5h 归零是由周限锁定引起的，不误报 5h 池缺口
                is_5h_locked_by_weekly = bool(used_week_pct >= 99.5 and not p.get("resetTime"))
                for b_name, has_b, u_pct, un_pct, g_usd, rep_usd in (
                    ("5小时池", bool(p.get("has5h")) and not is_5h_locked_by_weekly, used_5h_pct, unattr_5h_pct, gap_5h_usd, sum_5h),
                    ("周池", bool(p.get("hasWeekly")), used_week_pct, unattr_wk_pct, gap_wk_usd, sum_wk),
                ):
                    if not has_b or u_pct <= 0:
                        continue
                    gap_ratio = un_pct / u_pct
                    if (g_usd >= GAP_MIN_USD and gap_ratio >= GAP_MIN_RATIO) or (u_pct >= 3.0 and rep_usd <= 0.01):
                        anomalies.append(
                            {
                                "type": "unattributed_gap",
                                "severity": "warn" if gap_ratio < 0.6 else "danger",
                                "poolKey": pk,
                                "title": f"{plabel} {b_name}存在 {un_pct:.1f}% 未归因消耗（折合基准约 ${g_usd:.1f}）",
                                "detail": f"官方已用 {u_pct:.1f}%，已接入成员按分模型倍率核算共占 {max(0.0, u_pct - un_pct):.1f}%（原始 ${rep_usd:.2f}），存在未上报缺口{suspect_hint}",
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

        hourly_today_list = []
        for hr in sorted(hourly_buckets.keys()):
            b = hourly_buckets[hr]
            m_entries = sorted(
                ({**x, "costUsd": round(x["costUsd"], 4)} for x in b["members"].values() if x["calls"] > 0 or x["tokens"] > 0 or x["costUsd"] > 0),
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
            "anomalies": anomalies,
            "quotaConflicts": quota_conflicts,
            "members": member_items,
            "models": sorted_global_models,
            "quota": quota_info,
            "hourlyDate": display_hourly_date,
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
                    self.close_connection = True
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
        cfg.get("startHour") or "00:00",
        cfg.get("poolEstimates") or {},
        cfg.get("modelMultipliers") or {},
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
