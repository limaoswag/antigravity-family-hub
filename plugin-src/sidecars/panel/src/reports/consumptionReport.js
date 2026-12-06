/**
 * @fileoverview 用量 CSV、Excel 与 Markdown 汇总报告。
 */

import { tForLocale } from '../i18n/index.js';
import { formatPctNumber, formatSpeedMetric, formatTokensPrecise, formatTrendSlotFullLabel, formatUsd } from '../core/formatters.js';
import { mergeModelsByDisplayName } from '../domain/modelPresentation.js';
import { buildXlsxWorkbookBytes } from '../core/xlsxBuilder.js';
import { resolveExportLocale, formatExportDateTime, formatExportDate, resolveLocalizedRangeLabel, resolveRangeSpanNote, computeCacheHitRatio, csvRow, escapeMdCell } from './exportCommon.js';

function formatTrendWindowLabel(slot, isHourly) {
  if (Number(slot?.startMs) > 0) {
    return isHourly
      ? formatExportDateTime(slot.startMs, false)
      : formatExportDate(slot.startMs);
  }
  return String(slot?.fullLabel || slot?.label || '');
}

/**
 * 生成按当前界面语言本地化的用量统计导出文件前缀。
 *
 * @param {object} consumption
 * @param {string} [fallbackRange='all']
 * @param {{ locale?: string }} [opts]
 * @returns {string}
 */
export function buildConsumptionExportBaseName(
  consumption,
  fallbackRange = 'all',
  { locale } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const range = consumption?.selectedRange || { key: fallbackRange };
  const rKey = range.key || fallbackRange || 'all';
  if (exportLocale === 'en-US') {
    return `usage-${rKey}`;
  }
  const rangeLabel = resolveLocalizedRangeLabel(range, exportLocale);
  return tForLocale(exportLocale, 'report.fileUsage', { range: rangeLabel });
}

/**
 * 将历史用量统计视图当前区间数据导出为结构化 CSV（向后兼容保留）。
 *
 * @param {object} consumption
 * @param {Array<object>} modelBreakdown
 * @param {{ displaySettings?: object, includeBom?: boolean, locale?: string }} [opts]
 * @returns {string}
 */
export function buildConsumptionCsv(
  consumption,
  modelBreakdown = [],
  { displaySettings = {}, includeBom = true, locale } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const cons = consumption || {};
  const acc = cons.account || {};
  const range = cons.selectedRange || {};
  const models = mergeModelsByDisplayName(modelBreakdown || [], displaySettings, {
    preferLabelInShort: true,
    locale: exportLocale,
  });
  const workspaces = Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [];
  const sessions = Array.isArray(cons.topConversations) ? cons.topConversations : [];
  const trend = Array.isArray(cons.trendSeries) ? cons.trendSeries : [];

  const rows = [
    csvRow([
      'section',
      'name',
      'calls',
      'input_tokens',
      'cache_read_tokens',
      'output_tokens',
      'total_tokens',
      'cache_hit_pct',
      'cost_usd',
      'extra',
    ]),
    csvRow([
      'summary',
      resolveLocalizedRangeLabel(range, exportLocale),
      Number(acc.calls || 0),
      Number(acc.inputTokens || 0),
      Number(acc.cacheReadTokens || 0),
      Number(acc.outputTokens || 0),
      Number(acc.totalTokens || 0),
      formatPctNumber(acc.cacheHitPct || 0),
      Number(acc.costUsd || 0).toFixed(4),
      `saved_usd=${Number(acc.savedCostUsd || 0).toFixed(4)}`,
    ]),
  ];

  for (const m of models) {
    const isEst = Boolean(m.isSafetyMonitor || m.isEstimated);
    rows.push(
      csvRow([
        'model',
        m.displayText || m.label || m.shortName || '—',
        Number(m.calls || 0),
        Number(m.inputTokens || 0),
        Number(m.cacheReadTokens || 0),
        Number(m.outputTokens || 0),
        Number(m.totalTokens || 0),
        isEst ? '' : formatPctNumber(m.cacheHitPct || 0),
        Number(m.costUsd || 0).toFixed(4),
        isEst
          ? 'estimated=true;safety_monitor=true'
          : m.avgTokPerSec != null
            ? `avg_tps=${Number(m.avgTokPerSec).toFixed(1)}`
            : '',
      ])
    );
  }

  for (const w of workspaces) {
    rows.push(
      csvRow([
        'project',
        w.label || w.workspacePath || 'unbound',
        Number(w.calls || 0),
        Number(w.inputTokens || 0),
        Number(w.cacheReadTokens || 0),
        Number(w.responseTokens || 0) + Number(w.thinkingTokens || 0),
        Number(w.totalTokens || 0),
        formatPctNumber(w.cacheHitPct || 0),
        Number(w.costUsd || 0).toFixed(4),
        `sessions=${Number(w.sessionCount || 0)}`,
      ])
    );
  }

  for (const c of sessions) {
    rows.push(
      csvRow([
        'session',
        c.title || c.cascadeId || '—',
        Number(c.calls || 0),
        Number(c.inputTokens || 0),
        Number(c.cacheReadTokens || 0),
        Number(c.responseTokens || 0) + Number(c.thinkingTokens || 0),
        Number(c.totalTokens || 0),
        formatPctNumber(c.cacheHitPct || 0),
        Number(c.costUsd || 0).toFixed(4),
        c.sourceName || c.appSource || '',
      ])
    );
  }

  for (const slot of trend) {
    if (!slot || !(Number(slot.tokens || 0) > 0 || Number(slot.calls || 0) > 0)) continue;
    rows.push(
      csvRow([
        'trend',
        formatTrendSlotFullLabel(slot, { locale: exportLocale }) || slot.label || '',
        Number(slot.calls || 0),
        Number(slot.inputTokens || 0),
        Number(slot.cacheReadTokens || 0),
        Number(slot.outputTokens || 0),
        Number(slot.tokens || 0),
        '',
        Number(slot.costUsd || 0).toFixed(4),
        slot.granularity || '',
      ])
    );
  }

  return `${includeBom ? '\uFEFF' : ''}${rows.join('\r\n')}\r\n`;
}

/**
 * 将历史用量统计视图当前区间数据导出为多工作表、全自动列宽及多语言原生 Excel (`.xlsx`) 工作簿。
 *
 * @param {object} consumption
 * @param {Array<object>} modelBreakdown
 * @param {{ displaySettings?: object, locale?: string, nowMs?: number }} [opts]
 * @returns {Uint8Array}
 */
export function buildConsumptionXlsx(
  consumption,
  modelBreakdown = [],
  { displaySettings = {}, locale, nowMs = Date.now() } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const cons = consumption || {};
  const acc = cons.account || {};
  const range = cons.selectedRange || {};
  const models = mergeModelsByDisplayName(modelBreakdown || [], displaySettings, {
    preferLabelInShort: true,
    locale: exportLocale,
  });
  const workspaces = Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [];
  const sessions = Array.isArray(cons.topConversations) ? cons.topConversations : [];
  const sources = Array.isArray(cons.sourcesBreakdown) ? cons.sourcesBreakdown : [];
  const trend = (Array.isArray(cons.trendSeries) ? cons.trendSeries : []).filter(
    (slot) => slot && (Number(slot.tokens || 0) > 0 || Number(slot.calls || 0) > 0)
  );

  const rangeLabel = resolveLocalizedRangeLabel(range, exportLocale);
  const spanNote = resolveRangeSpanNote(range);
  const accIn = Math.max(0, Number(acc.inputTokens || 0));
  const accCache = Math.max(0, Number(acc.cacheReadTokens || 0));
  const accOut = Math.max(0, Number(acc.outputTokens || 0));
  const accThink = Math.max(0, Number(acc.thinkingTokens || 0));
  const accReply =
    acc.responseTokens != null
      ? Math.max(0, Number(acc.responseTokens))
      : Math.max(0, accOut - accThink);
  const accTotal = Math.max(0, Number(acc.totalTokens ?? accIn + accCache + accOut));
  const accCalls = Math.max(0, Number(acc.calls || 0));
  const accCacheRatio = computeCacheHitRatio(accIn, accCache, acc.cacheHitPct);
  const accCost = Math.max(0, Number(acc.costUsd || 0));
  const accSaved = Math.max(0, Number(acc.savedCostUsd || 0));

  const overviewRows = [
    [tr('report.ovTimeRange'), { value: rangeLabel, type: 'text_right' }, spanNote],
    [tr('report.ovExportedAt'), { value: formatExportDateTime(nowMs, true), type: 'text_right' }, ''],
    [tr('report.ovTotalCalls'), { value: accCalls, type: 'int' }, tr('report.ovTotalCallsNote')],
    [tr('report.colTotalTokens'), { value: accTotal, type: 'int' }, tr('report.ovTotalTokensNote')],
    [tr('report.ovFreshInputTokens'), { value: accIn, type: 'int' }, tr('report.ovFreshInputNote')],
    [tr('report.ovCacheReadTokens'), { value: accCache, type: 'int' }, tr('report.ovCacheReadNote')],
    [
      tr('report.ovTotalOutputTokens'),
      { value: accOut, type: 'int' },
      accThink > 0
        ? tr('report.ovOutputSplitNote', {
            think: accThink.toLocaleString('en-US'),
            reply: accReply.toLocaleString('en-US'),
          })
        : tr('report.ovOutputNote'),
    ],
  ];

  if (accThink > 0 || accReply > 0) {
    overviewRows.push(
      [tr('report.ovThinkingTokens'), { value: accThink, type: 'int' }, tr('report.ovThinkingNote')],
      [tr('report.ovReplyTokens'), { value: accReply, type: 'int' }, tr('report.ovReplyNote')]
    );
  }

  overviewRows.push(
    [tr('report.ovCacheHitRate'), { value: accCacheRatio, type: 'pct' }, tr('report.ovCacheHitNote')],
    [tr('report.ovCacheSaved'), { value: accSaved, type: 'usd2' }, tr('report.ovCacheSavedNote')],
    {
      tone: 'summary',
      values: [
        tr('report.colEstCostUsd'),
        { value: accCost, type: 'usd2' },
        tr('report.ovEstCostNote'),
      ],
    }
  );

  const sheets = [
    {
      name: tr('report.sheetOverview'),
      autoFilter: false,
      columns: [
        { header: tr('report.colMetric'), type: 'text', minWidth: 20 },
        { header: tr('report.colValue'), type: 'text_right', align: 'right', minWidth: 22 },
        { header: tr('report.colNotes'), type: 'text', minWidth: 32, maxWidth: 56 },
      ],
      rows: overviewRows,
    },
  ];

  // Sheet 2: Models
  if (models.length > 0) {
    let mCalls = 0;
    let mIn = 0;
    let mCache = 0;
    let mOut = 0;
    let mTot = 0;
    let mCost = 0;
    let tpsTokSum = 0;
    let tpsSecSum = 0;
    const modelRows = models.map((m, idx) => {
      const calls = Math.max(0, Number(m.calls || 0));
      const inTok = Math.max(0, Number(m.inputTokens || 0));
      const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(m.outputTokens || 0));
      const totTok = Math.max(0, Number(m.totalTokens ?? inTok + cacheTok + outTok));
      const cost = Math.max(0, Number(m.costUsd || 0));
      const tps =
        m.avgTokPerSec != null && Number.isFinite(Number(m.avgTokPerSec)) && Number(m.avgTokPerSec) > 0
          ? Number(m.avgTokPerSec)
          : null;
      mCalls += calls;
      mIn += inTok;
      mCache += cacheTok;
      mOut += outTok;
      mTot += totTok;
      mCost += cost;
      const rawSpeedTok = Number(m.speedSummary?.tokens);
      const rawSpeedSec = Number(m.speedSummary?.seconds);
      if (
        Number.isFinite(rawSpeedTok) &&
        Number.isFinite(rawSpeedSec) &&
        rawSpeedSec > 0 &&
        rawSpeedTok >= 0
      ) {
        tpsTokSum += rawSpeedTok;
        tpsSecSum += rawSpeedSec;
      } else if (tps != null) {
        const fallbackTok = outTok > 0 ? outTok : Math.max(1, calls);
        tpsTokSum += fallbackTok;
        tpsSecSum += fallbackTok / tps;
      }
      return [
        idx + 1,
        m.displayText || m.label || m.shortName || '—',
        calls,
        inTok,
        cacheTok,
        outTok,
        totTok,
        computeCacheHitRatio(inTok, cacheTok, m.cacheHitPct),
        tps,
        cost,
      ];
    });
    modelRows.push({
      tone: 'summary',
      values: [
        '',
        tr('report.total'),
        mCalls,
        mIn,
        mCache,
        mOut,
        mTot,
        computeCacheHitRatio(mIn, mCache),
        tpsSecSum > 0 ? +(tpsTokSum / tpsSecSum).toFixed(1) : null,
        mCost,
      ],
    });
    sheets.push({
      name: tr('report.sheetModels'),
      columns: [
        { header: tr('report.colRank'), type: 'center', minWidth: 8 },
        { header: tr('report.colModel'), type: 'text', minWidth: 20, maxWidth: 42 },
        { header: tr('report.colCalls'), type: 'int', minWidth: 11 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutputShort'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colAvgSpeed'), type: 'dec1', minWidth: 17 },
        { header: tr('report.colEstCostUsd'), type: 'usd2', minWidth: 16 },
      ],
      rows: modelRows,
    });
  }

  // Sheet 3: Projects
  if (workspaces.length > 0) {
    let wSess = 0;
    let wCalls = 0;
    let wIn = 0;
    let wCache = 0;
    let wOut = 0;
    let wTot = 0;
    let wCost = 0;
    const wsRows = workspaces.map((w, idx) => {
      const sess = Math.max(0, Number(w.sessionCount || 0));
      const calls = Math.max(0, Number(w.calls || 0));
      const inTok = Math.max(0, Number(w.inputTokens || 0));
      const cacheTok = Math.max(0, Number(w.cacheReadTokens || 0));
      const outTok =
        w.outputTokens != null
          ? Math.max(0, Number(w.outputTokens))
          : Math.max(0, Number(w.responseTokens || 0)) + Math.max(0, Number(w.thinkingTokens || 0));
      const totTok = Math.max(0, Number(w.totalTokens ?? inTok + cacheTok + outTok));
      const cost = Math.max(0, Number(w.costUsd || 0));
      wSess += sess;
      wCalls += calls;
      wIn += inTok;
      wCache += cacheTok;
      wOut += outTok;
      wTot += totTok;
      wCost += cost;
      return [
        idx + 1,
        w.label || w.workspacePath || tr('report.unbound'),
        w.workspacePath || '',
        sess,
        calls,
        inTok,
        cacheTok,
        outTok,
        totTok,
        computeCacheHitRatio(inTok, cacheTok, w.cacheHitPct),
        cost,
      ];
    });
    wsRows.push({
      tone: 'summary',
      values: [
        '',
        tr('report.total'),
        '',
        wSess,
        wCalls,
        wIn,
        wCache,
        wOut,
        wTot,
        computeCacheHitRatio(wIn, wCache),
        wCost,
      ],
    });
    sheets.push({
      name: tr('report.sheetProjects'),
      columns: [
        { header: tr('report.colRank'), type: 'center', minWidth: 8 },
        { header: tr('report.colProject'), type: 'text', minWidth: 18, maxWidth: 36 },
        { header: tr('report.colWorkspacePath'), type: 'text', minWidth: 22, maxWidth: 52 },
        { header: tr('report.colSessions'), type: 'int', minWidth: 10 },
        { header: tr('report.colCalls'), type: 'int', minWidth: 11 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutputShort'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colEstCostUsd'), type: 'usd2', minWidth: 16 },
      ],
      rows: wsRows,
    });
  }

  // Sheet 4: Sessions
  if (sessions.length > 0) {
    let sCalls = 0;
    let sIn = 0;
    let sCache = 0;
    let sOut = 0;
    let sTot = 0;
    let sCost = 0;
    const sessRows = sessions.map((c, idx) => {
      const calls = Math.max(0, Number(c.calls || 0));
      const inTok = Math.max(0, Number(c.inputTokens || 0));
      const cacheTok = Math.max(0, Number(c.cacheReadTokens || 0));
      const outTok =
        c.outputTokens != null
          ? Math.max(0, Number(c.outputTokens))
          : Math.max(0, Number(c.responseTokens || 0)) + Math.max(0, Number(c.thinkingTokens || 0));
      const totTok = Math.max(0, Number(c.totalTokens ?? inTok + cacheTok + outTok));
      const cost = Math.max(0, Number(c.costUsd || 0));
      sCalls += calls;
      sIn += inTok;
      sCache += cacheTok;
      sOut += outTok;
      sTot += totTok;
      sCost += cost;
      return [
        idx + 1,
        c.title || c.cascadeId || '—',
        c.sourceName || c.appSource || '',
        calls,
        inTok,
        cacheTok,
        outTok,
        totTok,
        computeCacheHitRatio(inTok, cacheTok, c.cacheHitPct),
        cost,
      ];
    });
    sessRows.push({
      tone: 'summary',
      values: [
        '',
        tr('report.total'),
        '',
        sCalls,
        sIn,
        sCache,
        sOut,
        sTot,
        computeCacheHitRatio(sIn, sCache),
        sCost,
      ],
    });
    sheets.push({
      name: tr('report.sheetSessions'),
      columns: [
        { header: tr('report.colRank'), type: 'center', minWidth: 8 },
        { header: tr('report.colSessionTitle'), type: 'text', minWidth: 24, maxWidth: 48 },
        { header: tr('report.colClientSource'), type: 'text', minWidth: 16 },
        { header: tr('report.colCalls'), type: 'int', minWidth: 11 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutputShort'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colEstCostUsd'), type: 'usd2', minWidth: 16 },
      ],
      rows: sessRows,
    });
  }

  // Sheet 5: Trend
  if (trend.length > 0) {
    let tCalls = 0;
    let tIn = 0;
    let tCache = 0;
    let tOut = 0;
    let tTot = 0;
    let tCost = 0;
    const trendRows = trend.map((slot) => {
      const isMinute = slot.granularity === 'minute';
      const isHourly =
        isMinute ||
        slot.granularity === 'hour' ||
        String(slot.label || '').includes(':');
      const calls = Math.max(0, Number(slot.calls || 0));
      const inTok = Math.max(0, Number(slot.inputTokens || 0));
      const cacheTok = Math.max(0, Number(slot.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(slot.outputTokens || 0));
      const totTok = Math.max(0, Number(slot.tokens ?? inTok + cacheTok + outTok));
      const cost = Math.max(0, Number(slot.costUsd || 0));
      tCalls += calls;
      tIn += inTok;
      tCache += cacheTok;
      tOut += outTok;
      tTot += totTok;
      tCost += cost;
      const stepMins = Math.max(1, Number(slot.stepMinutes) || 5);
      const granLabel = isMinute
        ? tr('report.granMinute', { mins: stepMins })
        : isHourly
          ? tr('report.granHourly')
          : tr('report.granDaily');
      return [
        formatTrendWindowLabel(slot, isHourly),
        granLabel,
        calls,
        inTok,
        cacheTok,
        outTok,
        totTok,
        cost,
      ];
    });
    trendRows.push({
      tone: 'summary',
      values: [tr('report.total'), '', tCalls, tIn, tCache, tOut, tTot, tCost],
    });
    sheets.push({
      name: tr('report.sheetTrend'),
      columns: [
        { header: tr('report.colTimeWindow'), type: 'text', minWidth: 19 },
        { header: tr('report.colGranularity'), type: 'center', minWidth: 11 },
        { header: tr('report.colCalls'), type: 'int', minWidth: 11 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutputShort'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colEstCostUsd'), type: 'usd2', minWidth: 16 },
      ],
      rows: trendRows,
    });
  }

  // Sheet 6: Client Sources
  if (sources.length > 0) {
    let srcCalls = 0;
    let srcIn = 0;
    let srcCache = 0;
    let srcOut = 0;
    let srcTot = 0;
    let srcCost = 0;
    const srcRows = sources.map((s) => {
      const calls = Math.max(0, Number(s.calls || 0));
      const inTok = Math.max(0, Number(s.inputTokens || 0));
      const cacheTok = Math.max(0, Number(s.cacheReadTokens || 0));
      const outTok =
        s.outputTokens != null
          ? Math.max(0, Number(s.outputTokens))
          : Math.max(0, Number(s.responseTokens || 0)) + Math.max(0, Number(s.thinkingTokens || 0));
      const totTok = Math.max(0, Number(s.totalTokens ?? inTok + cacheTok + outTok));
      const cost = Math.max(0, Number(s.costUsd || 0));
      srcCalls += calls;
      srcIn += inTok;
      srcCache += cacheTok;
      srcOut += outTok;
      srcTot += totTok;
      srcCost += cost;
      return [
        s.name || '—',
        calls,
        inTok,
        cacheTok,
        outTok,
        totTok,
        computeCacheHitRatio(inTok, cacheTok, s.cacheHitPct),
        cost,
      ];
    });
    srcRows.push({
      tone: 'summary',
      values: [
        tr('report.total'),
        srcCalls,
        srcIn,
        srcCache,
        srcOut,
        srcTot,
        computeCacheHitRatio(srcIn, srcCache),
        srcCost,
      ],
    });
    sheets.push({
      name: tr('report.sheetSources'),
      columns: [
        { header: tr('report.colClientSource'), type: 'text', minWidth: 18 },
        { header: tr('report.colCalls'), type: 'int', minWidth: 11 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutputShort'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colEstCostUsd'), type: 'usd2', minWidth: 16 },
      ],
      rows: srcRows,
    });
  }

  return buildXlsxWorkbookBytes(sheets);
}

/**
 * 生成历史用量统计当前区间的多语言 Markdown 汇总报告。
 *
 * @param {object} consumption
 * @param {Array<object>} modelBreakdown
 * @param {{ displaySettings?: object, locale?: string }} [opts]
 * @returns {string}
 */
export function buildConsumptionMarkdownReport(
  consumption,
  modelBreakdown = [],
  { displaySettings = {}, locale } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const cons = consumption || {};
  const acc = cons.account || {};
  const range = cons.selectedRange || {};
  const models = mergeModelsByDisplayName(modelBreakdown || [], displaySettings, {
    preferLabelInShort: true,
    locale: exportLocale,
  });
  const workspaces = Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [];
  const sessions = Array.isArray(cons.topConversations) ? cons.topConversations : [];

  const rangeLabel = resolveLocalizedRangeLabel(range, exportLocale);
  const lines = [
    tr('report.mdUsageTitle', { range: rangeLabel }),
    '',
    tr('report.mdUsageTokensLine', {
      total: formatTokensPrecise(acc.totalTokens || 0),
      calls: Number(acc.calls || 0),
    }),
    tr('report.mdUsageCostLine', {
      cost: formatUsd(acc.costUsd || 0),
      saved: formatUsd(acc.savedCostUsd || 0),
    }),
    tr('report.mdUsageCacheLine', {
      pct: formatPctNumber(acc.cacheHitPct || 0, { withSymbol: true }),
      inTok: formatTokensPrecise(acc.inputTokens || 0),
      cacheTok: formatTokensPrecise(acc.cacheReadTokens || 0),
      outTok: formatTokensPrecise(acc.outputTokens || 0),
    }),
  ];

  if (models.length > 0) {
    lines.push(
      '',
      tr('report.mdModelsTitle'),
      '',
      tr('report.mdHeaderUsageModel'),
      '| --- | ---: | ---: | ---: | ---: | ---: |'
    );
    for (const m of models) {
      lines.push(
        `| ${escapeMdCell(m.displayText || m.label || m.shortName)} | ${Number(m.calls || 0)} | ${formatTokensPrecise(m.totalTokens || 0)} | ${formatPctNumber(m.cacheHitPct || 0, { withSymbol: true })} | ${m.avgTokPerSec != null ? formatSpeedMetric(m.avgTokPerSec, ' tok/s') : '—'} | ${formatUsd(m.costUsd || 0)} |`
      );
    }
  }

  if (workspaces.length > 0) {
    lines.push(
      '',
      tr('report.mdProjectsTitle'),
      '',
      tr('report.mdHeaderProjects'),
      '| --- | ---: | ---: | ---: | ---: | ---: |'
    );
    for (const w of workspaces) {
      lines.push(
        `| ${escapeMdCell(w.label || w.workspacePath || tr('report.unbound'))} | ${Number(w.sessionCount || 0)} | ${Number(w.calls || 0)} | ${formatTokensPrecise(w.totalTokens || 0)} | ${formatPctNumber(w.cacheHitPct || 0, { withSymbol: true })} | ${formatUsd(w.costUsd || 0)} |`
      );
    }
  }

  if (sessions.length > 0) {
    lines.push(
      '',
      tr('report.mdTopSessionsTitle'),
      '',
      tr('report.mdHeaderSessions'),
      '| --- | ---: | ---: | ---: | ---: |'
    );
    for (const c of sessions.slice(0, 8)) {
      lines.push(
        `| ${escapeMdCell(c.title || c.cascadeId)} | ${Number(c.calls || 0)} | ${formatTokensPrecise(c.totalTokens || 0)} | ${formatPctNumber(c.cacheHitPct || 0, { withSymbol: true })} | ${formatUsd(c.costUsd || 0)} |`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
