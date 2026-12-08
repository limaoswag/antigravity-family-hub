/**
 * @fileoverview 家庭组脱敏用量定时上报模块（零外部依赖，跨 Windows / macOS）。
 *
 * 隐私与安全边界：
 * - 仅调用本地已缓存/计算的遥测汇总（不向 Google 发额外请求，不做 API 反代）；
 * - 绝不读取或上传任何对话内容、Prompt、工作区路径、Google 邮箱或登录凭据；
 * - 仅上传按日/周/月聚合的 Token 统计、模型分布、等效费用及共享配额池水位。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// sidecars/panel/backend/family-reporter.mjs -> 插件根目录 (向上 3 层)
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');
const PLUGIN_CONFIG_PATH = path.join(PLUGIN_ROOT, 'family-report.json');
const USER_OVERRIDE_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'family-report.json');
const STATUS_LOG_PATH = path.join(PLUGIN_ROOT, '.family-report-status.json');

const MIN_INTERVAL_SEC = 60;
const DEFAULT_INTERVAL_SEC = 300;
const INITIAL_DELAY_MS = 15_000;
const REQUEST_TIMEOUT_MS = 15_000;

function safeNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeStatusSafe(status) {
  try {
    fs.writeFileSync(STATUS_LOG_PATH, JSON.stringify(status, null, 2), 'utf8');
  } catch {
    // 忽略只读目录等本地写日志异常
  }
}

export function loadFamilyReportConfig() {
  const pluginCfg = readJsonSafe(PLUGIN_CONFIG_PATH) || {};
  const userCfg = readJsonSafe(USER_OVERRIDE_CONFIG_PATH) || {};
  const merged = { ...pluginCfg, ...userCfg };

  const enabled = merged.enabled === true;
  const serverUrl = String(merged.serverUrl || '').trim().replace(/\/+$/, '');
  const memberName = String(merged.memberName || '').trim();
  const memberToken = String(merged.memberToken || '').trim();
  const intervalSec = Math.max(
    MIN_INTERVAL_SEC,
    Math.floor(safeNumber(merged.intervalSec) || DEFAULT_INTERVAL_SEC)
  );
  const customDeviceLabel = String(merged.deviceLabel || '').trim();

  return {
    enabled,
    serverUrl,
    memberName,
    memberToken,
    intervalSec,
    deviceLabel: customDeviceLabel,
  };
}

function computeDeviceId(deviceLabel) {
  const raw = `${os.hostname()}|${process.platform}|${process.arch}|${deviceLabel || ''}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

function getLocalDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function pickWindowMetrics(accountBucket) {
  const b = accountBucket && typeof accountBucket === 'object' ? accountBucket : {};
  return {
    calls: Math.round(safeNumber(b.calls)),
    inputTokens: Math.round(safeNumber(b.inputTokens)),
    outputTokens: Math.round(safeNumber(b.outputTokens)),
    cacheReadTokens: Math.round(safeNumber(b.cacheReadTokens)),
    cacheWriteTokens: Math.round(safeNumber(b.cacheWriteTokens ?? b.cacheCreationTokens)),
    thinkingTokens: Math.round(safeNumber(b.thinkingTokens)),
    totalTokens: Math.round(safeNumber(b.totalTokens)),
    costUsd: Number(safeNumber(b.costUsd).toFixed(4)),
    savedCostUsd: Number(safeNumber(b.savedCostUsd).toFixed(4)),
    cacheHitPct: Number(safeNumber(b.cacheHitPct).toFixed(1)),
  };
}

function pickModelBreakdown(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item === 'object' && safeNumber(item.totalTokens) > 0)
    .map((item) => ({
      model: String(item.label || item.shortName || item.upstreamName || 'unknown'),
      shortName: String(item.shortName || ''),
      family: String(item.family || 'Other'),
      calls: Math.round(safeNumber(item.calls)),
      inputTokens: Math.round(safeNumber(item.inputTokens)),
      outputTokens: Math.round(safeNumber(item.outputTokens)),
      cacheReadTokens: Math.round(safeNumber(item.cacheReadTokens)),
      cacheWriteTokens: Math.round(safeNumber(item.cacheWriteTokens ?? item.cacheCreationTokens)),
      thinkingTokens: Math.round(safeNumber(item.thinkingTokens)),
      totalTokens: Math.round(safeNumber(item.totalTokens)),
      costUsd: Number(safeNumber(item.costUsd).toFixed(4)),
    }));
}

function pickQuotaPools(pools) {
  if (!Array.isArray(pools)) return [];
  return pools
    .filter((p) => p && typeof p === 'object' && p.isAvailable !== false)
    .map((p) => ({
      poolKey: String(p.poolKey || p.poolLabel || 'unknown'),
      poolLabel: String(p.poolLabel || p.poolName || p.poolKey || 'unknown'),
      has5h: Boolean(p.has5h),
      hasWeekly: Boolean(p.hasWeekly),
      remainingPct: p.remainingPct != null ? Number(safeNumber(p.remainingPct).toFixed(1)) : null,
      usedPct: p.usedPct != null ? Number(safeNumber(p.usedPct).toFixed(1)) : null,
      resetTime: p.resetTime ? String(p.resetTime) : null,
      weeklyRemainingPct:
        p.weeklyRemainingPct != null ? Number(safeNumber(p.weeklyRemainingPct).toFixed(1)) : null,
      weeklyUsedPct:
        p.weeklyUsedPct != null ? Number(safeNumber(p.weeklyUsedPct).toFixed(1)) : null,
      weeklyResetTime: p.weeklyResetTime ? String(p.weeklyResetTime) : null,
      externalUsedPct: Number(safeNumber(p.externalUsedPct).toFixed(1)),
      weeklyExternalUsedPct: Number(safeNumber(p.weeklyExternalUsedPct).toFixed(1)),
      cycle5hCalls: Math.round(safeNumber(p.cycle5h?.calls)),
      cycle5hTokens: Math.round(safeNumber(p.cycle5h?.tokens)),
      cycle5hCostUsd: Number(safeNumber(p.cycle5h?.costUsd).toFixed(4)),
      cycleWeeklyCalls: Math.round(safeNumber(p.cycleWeekly?.calls)),
      cycleWeeklyTokens: Math.round(safeNumber(p.cycleWeekly?.tokens)),
      cycleWeeklyCostUsd: Number(safeNumber(p.cycleWeekly?.costUsd).toFixed(4)),
      ...(p.rateEstimate && typeof p.rateEstimate === 'object'
        ? {
            rateEstimate: {
              eqFull5hUsd: p.rateEstimate.eqFull5hUsd != null ? Number(safeNumber(p.rateEstimate.eqFull5hUsd).toFixed(2)) : null,
              eqFullWeeklyUsd: p.rateEstimate.eqFullWeeklyUsd != null ? Number(safeNumber(p.rateEstimate.eqFullWeeklyUsd).toFixed(2)) : null,
              samples5h: Math.round(safeNumber(p.rateEstimate.samples5h)),
              samplesWeekly: Math.round(safeNumber(p.rateEstimate.samplesWeekly)),
              source5h: p.rateEstimate.source5h ? String(p.rateEstimate.source5h) : null,
              sourceWeekly: p.rateEstimate.sourceWeekly ? String(p.rateEstimate.sourceWeekly) : null,
              models: Array.isArray(p.rateEstimate.models)
                ? p.rateEstimate.models
                    .filter((m) => m && typeof m === 'object' && m.model && safeNumber(m.multiplier) > 0)
                    .map((m) => ({
                      model: String(m.model),
                      multiplier: Number(safeNumber(m.multiplier).toFixed(2)),
                      samples: Math.round(safeNumber(m.samples)),
                    }))
                : [],
            },
          }
        : {}),
    }));
}

function pickHourlyToday(trendSeries) {
  if (!Array.isArray(trendSeries)) return [];
  return trendSeries
    .filter((b) => b && typeof b === 'object' && b.granularity === 'hour')
    .map((b) => ({
      hour: String(b.label || ''),
      calls: Math.round(safeNumber(b.calls)),
      tokens: Math.round(safeNumber(b.tokens ?? b.totalTokens)),
      costUsd: Number(safeNumber(b.costUsd).toFixed(4)),
    }))
    .filter((b) => b.hour && (b.calls > 0 || b.tokens > 0 || b.costUsd > 0));
}

async function fetchLocalTelemetry(dispatchBridgeApiRequest, range) {
  const res = await dispatchBridgeApiRequest('/api/telemetry', 'GET', { range });
  const raw = res?.body;
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

export async function collectSanitizedReport(dispatchBridgeApiRequest, cfg, pluginVersion = '') {
  const todayData = await fetchLocalTelemetry(dispatchBridgeApiRequest, 'today');
  const weekData = await fetchLocalTelemetry(dispatchBridgeApiRequest, 'week');
  const monthData = await fetchLocalTelemetry(dispatchBridgeApiRequest, '30d');

  const presets = todayData?.consumption?.presets || {};
  const now = new Date();

  return {
    schemaVersion: 1,
    reportedAt: now.toISOString(),
    reportDate: getLocalDateStr(now),
    memberName: cfg.memberName,
    deviceId: computeDeviceId(cfg.deviceLabel),
    deviceLabel: cfg.deviceLabel || `${process.platform}-${process.arch}`,
    platform: process.platform,
    pluginVersion: String(pluginVersion || todayData?.uiBundleVersion || 'family'),
    windows: {
      today: pickWindowMetrics(presets.today?.account),
      week: pickWindowMetrics(presets.week?.account || weekData?.consumption?.account),
      month: pickWindowMetrics(presets['30d']?.account || monthData?.consumption?.account),
    },
    modelsByWindow: {
      today: pickModelBreakdown(todayData?.modelBreakdown),
      week: pickModelBreakdown(weekData?.modelBreakdown),
      month: pickModelBreakdown(monthData?.modelBreakdown),
    },
    quotaPools: pickQuotaPools(todayData?.quotas?.pools),
    quotaIsStale: Boolean(todayData?.quotas?.meta?.isStale),
    hourlyToday: pickHourlyToday(todayData?.consumption?.trendSeries),
  };
}

export async function sendFamilyReportOnce(dispatchBridgeApiRequest, pluginVersion = '', opts = {}) {
  const cfg = loadFamilyReportConfig();
  if (!cfg.enabled || !cfg.serverUrl || !cfg.memberToken) {
    return { skipped: true, reason: 'disabled_or_incomplete_config' };
  }

  // 多进程防重（sidecar-worker 与 bridge-daemon 共存时避免重复上报）
  if (!opts.force) {
    const prev = readJsonSafe(STATUS_LOG_PATH);
    const prevMs = prev?.ok && prev?.at ? Date.parse(prev.at) : 0;
    const minGapMs = Math.max(30_000, Math.min(45_000, (cfg.intervalSec - 10) * 1000));
    if (prevMs && Date.now() - prevMs < minGapMs) {
      return { skipped: true, reason: 'recently_reported_by_peer_process' };
    }
  }

  const payload = await collectSanitizedReport(dispatchBridgeApiRequest, cfg, pluginVersion);
  const endpoint = `${cfg.serverUrl}/api/report`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.memberToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await resp.text().catch(() => '');
    const result = {
      ok: resp.ok,
      status: resp.status,
      at: new Date().toISOString(),
      endpoint,
      memberName: cfg.memberName,
      deviceId: payload.deviceId,
      todayTokens: payload.windows.today.totalTokens,
      todayCostUsd: payload.windows.today.costUsd,
      error: resp.ok ? null : text.slice(0, 200),
    };
    writeStatusSafe(result);
    return result;
  } catch (err) {
    const result = {
      ok: false,
      status: 0,
      at: new Date().toISOString(),
      endpoint,
      memberName: cfg.memberName,
      error: String(err?.message || err || 'network_error').slice(0, 200),
    };
    writeStatusSafe(result);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export function startFamilyReporter({ dispatchBridgeApiRequest, pluginVersion = '' }) {
  let stopped = false;
  let inFlight = false;
  let initialTimer = null;
  let loopTimer = null;

  const runTick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await sendFamilyReportOnce(dispatchBridgeApiRequest, pluginVersion);
    } catch {
      // 绝不影响主插件运行
    } finally {
      inFlight = false;
    }
  };

  const cfg = loadFamilyReportConfig();
  const intervalMs = cfg.intervalSec * 1000;

  initialTimer = setTimeout(() => {
    void runTick();
    loopTimer = setInterval(() => {
      void runTick();
    }, intervalMs);
    loopTimer.unref?.();
  }, INITIAL_DELAY_MS);
  initialTimer.unref?.();

  return {
    stop() {
      stopped = true;
      if (initialTimer) clearTimeout(initialTimer);
      if (loopTimer) clearInterval(loopTimer);
      initialTimer = null;
      loopTimer = null;
    },
    triggerNow: runTick,
  };
}
