/**
 * @fileoverview 报告公用转义、文件名、日期和导出语言。
 */

import { getEffectiveLocale, tForLocale } from '../i18n/index.js';
import { resolveLocaleFromLanguageTag } from '../../shared/settings-normalization.mjs';
import { formatQuotaPoolLabel } from '../core/formatters.js';

const PLAIN_SIGNED_NUMBER_RE = /^[+-]?\d+(\.\d+)?$/;

const RANGE_KEY_SET = new Set([
  '5h',
  'today',
  '24h',
  'week',
  '7d',
  '14d',
  '30d',
  'all',
  'cycle',
  'custom',
]);

export function resolveExportLocale(locale) {
  if (typeof locale === 'string' && locale.trim()) {
    return resolveLocaleFromLanguageTag(locale, getEffectiveLocale());
  }
  return getEffectiveLocale();
}

export function formatExportDateTime(ms, includeSeconds = true) {
  const n = Number(ms);
  if (!(n > 0) || !Number.isFinite(n)) return '';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return includeSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export function formatExportDate(ms) {
  const n = Number(ms);
  if (!(n > 0) || !Number.isFinite(n)) return '';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function resolveLocalizedRangeLabel(range, exportLocale) {
  const r = range || {};
  const key = String(r.key || '').trim().toLowerCase();
  const poolSuffix =
    key === 'cycle' && r.pool && r.pool !== 'all'
      ? ` · ${formatQuotaPoolLabel(r.poolLabel || r.pool, { locale: exportLocale })}`
      : '';
  if (exportLocale === 'zh-CN' && r.label) {
    return r.label;
  }
  if (key === 'cycle' && r.isFallbackWeek) {
    return `${tForLocale(exportLocale, 'report.range.week')}${poolSuffix}`;
  }
  const base = RANGE_KEY_SET.has(key)
    ? tForLocale(exportLocale, `report.range.${key}`)
    : r.label || key || tForLocale(exportLocale, 'report.range.all');
  return `${base}${poolSuffix}`;
}

export function resolveRangeSpanNote(range) {
  const startMs = Number(range?.startMs || 0);
  const endMs = Number(range?.endMs || 0);
  if (startMs > 0 && endMs > 0) {
    return `${formatExportDate(startMs)} ~ ${formatExportDate(endMs)}`;
  }
  return '';
}

export function computeCacheHitRatio(inTok, cacheTok, fallbackPct = null) {
  const safeIn = Math.max(0, Number(inTok || 0));
  const safeCache = Math.max(0, Number(cacheTok || 0));
  const promptTok = safeIn + safeCache;
  if (promptTok > 0) {
    return Math.max(0, Math.min(1, safeCache / promptTok));
  }
  if (fallbackPct != null && Number.isFinite(Number(fallbackPct))) {
    return Math.max(0, Math.min(1, Number(fallbackPct) / 100));
  }
  return 0;
}

/**
 * RFC-4180 安全转义单个 CSV 单元格，并防御电子表格公式注入（`=`, `+`, `-`, `@`, `\t`, `\r`）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (str.length > 0) {
    const first = str[0];
    if (
      first === '=' ||
      first === '@' ||
      first === '\t' ||
      first === '\r' ||
      ((first === '+' || first === '-') && !PLAIN_SIGNED_NUMBER_RE.test(str.trim()))
    ) {
      str = `'${str}`;
    }
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function csvRow(cells) {
  return cells.map(escapeCsvCell).join(',');
}

/**
 * 生成安全跨平台导出文件名（剔除非法路径字符并附加 `YYYYMMDD-HHmm` 时间戳）。
 *
 * @param {string} baseName
 * @param {string} ext
 * @param {number} [nowMs]
 * @returns {string}
 */
export function sanitizeExportFilename(baseName, ext = 'xlsx', nowMs = Date.now()) {
  const cleanBase =
    String(baseName || 'usage-report')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'usage-report';
  const d = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const cleanExt = String(ext || 'xlsx').replace(/^\.+/, '');
  return `${cleanBase}-${stamp}.${cleanExt}`;
}

export function escapeMdCell(value) {
  return String(value ?? '—')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}
