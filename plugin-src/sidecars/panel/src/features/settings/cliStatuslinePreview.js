/**
 * @fileoverview CLI slot preview labels, percentages and semantic tones.
 */
import { formatMetric, formatTokens, formatUsd } from '../../core/formatters.js';
import { resolveSpecificQuotaSlotSummary } from '../../registries/metricRegistry.js';
import { t } from '../../i18n/index.js';

export function formatCliPreviewSlot(slotKey, slotCtx) {
  const safeCtx = slotCtx || {};
  const quotas = safeCtx.quotas || {};
  const wkCompact = t('fmt.weekCompact');
  const quotaPct = (key, fallback) => {
    const summary = resolveSpecificQuotaSlotSummary(quotas, key);
    return summary && Number.isFinite(summary.roundedPct) ? summary.roundedPct : fallback;
  };
  switch (slotKey) {
    case 'tps': {
      const val = Number.isFinite(Number(safeCtx.tps)) ? Number(safeCtx.tps).toFixed(1) : '68.4';
      return { prefix: '', text: `${val} t/s`, tone: 'good', pillPct: null };
    }
    case 'stream_tps': {
      const val = Number.isFinite(Number(safeCtx.streamTps))
        ? Number(safeCtx.streamTps).toFixed(1)
        : '124.0';
      return {
        prefix: '',
        text: t('fmt.cliStream', { val }),
        tone: 'good',
        pillPct: null,
      };
    }
    case 'avg_tps': {
      const val = Number.isFinite(Number(safeCtx.avgTps)) ? Number(safeCtx.avgTps).toFixed(1) : '59.6';
      return {
        prefix: '',
        text: t('fmt.cliAvg', { val }),
        tone: 'info',
        pillPct: null,
      };
    }
    case 'ttft': {
      const val = Number.isFinite(Number(safeCtx.ttft)) ? formatMetric(Number(safeCtx.ttft), 's') : '1.1s';
      return { prefix: '', text: val, tone: 'good', pillPct: null };
    }
    case 'cost': {
      const num = Number.isFinite(Number(safeCtx.stepCost)) ? Number(safeCtx.stepCost) : 0.042;
      return { prefix: '', text: `$${num.toFixed(3)}`, tone: 'normal', pillPct: null };
    }
    case 'session_cost': {
      const num = Number.isFinite(Number(safeCtx.sessionCost)) ? Number(safeCtx.sessionCost) : 1.28;
      return { prefix: '', text: formatUsd(num), tone: 'normal', pillPct: null };
    }
    case 'cache_hit': {
      const pct = Number.isFinite(Number(safeCtx.cacheHitPct))
        ? Math.round(Number(safeCtx.cacheHitPct))
        : 95;
      return {
        prefix: '',
        text: t('fmt.cliCache', { pct }),
        tone: 'good',
        pillPct: null,
      };
    }
    case 'session_tokens': {
      const tokStr = Number.isFinite(Number(safeCtx.sessionTokens))
        ? formatTokens(Number(safeCtx.sessionTokens))
        : '1.8M';
      return { prefix: '', text: `${tokStr} tok`, tone: 'muted', pillPct: null };
    }
    case 'quota_auto': {
      const pct = quotaPct('quota_auto', 64);
      return {
        prefix: t('fmt.cliQuotaAuto'),
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_5h': {
      const pct = quotaPct('gemini_5h', 64);
      return {
        prefix: 'G5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_weekly': {
      const pct = quotaPct('gemini_weekly', 52);
      return {
        prefix: `G${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'argon_weekly': {
      const pct = quotaPct('argon_weekly', 42);
      return {
        prefix: `A${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_5h': {
      const pct = quotaPct('claude_5h', 32);
      return {
        prefix: 'C5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_weekly': {
      const pct = quotaPct('claude_weekly', 59);
      return {
        prefix: `C${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'context':
    default: {
      const pct = Number.isFinite(Number(safeCtx.usedPct))
        ? Math.round(Number(safeCtx.usedPct))
        : 56;
      return {
        prefix: t('fmt.cliCtx'),
        text: `${pct}%`,
        tone: 'accent',
        pillPct: pct,
      };
    }
  }
}

