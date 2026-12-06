/**
 * @fileoverview 步骤 CSV、Excel 与 Markdown 诊断报告。
 */

import { tForLocale } from '../i18n/index.js';
import { formatCompactDateTime, formatMetric, formatPctNumber, formatSpeedMetric, formatTokensPrecise, formatUsd } from '../core/formatters.js';
import { resolveModelDisplayInfo } from '../domain/modelPresentation.js';
import { buildXlsxWorkbookBytes } from '../core/xlsxBuilder.js';
import { resolveExportLocale, formatExportDateTime, computeCacheHitRatio, csvRow, escapeMdCell } from './exportCommon.js';

function formatLocalizedAnomalyKind(kind, exportLocale) {
  const k = String(kind || 'error').trim();
  const key = `steps.anomalyKind.${k}`;
  const translated = tForLocale(exportLocale, key);
  return translated !== key ? translated : tForLocale(exportLocale, 'steps.anomalyKind.error');
}

function formatStepAnomaliesText(st, exportLocale) {
  const anom = st?.anomaly;
  const count = Number(anom?.count || 0);
  if (!(count > 0)) return '';
  const sep = tForLocale(exportLocale, 'report.anomSep');
  const kinds = anom?.kinds && typeof anom.kinds === 'object' ? Object.entries(anom.kinds) : [];
  if (kinds.length > 0) {
    return kinds
      .filter(([, v]) => Number(v || 0) > 0)
      .map(([k, v]) => `${formatLocalizedAnomalyKind(k, exportLocale)} ×${Number(v)}`)
      .join(sep);
  }
  return formatLocalizedAnomalyKind(anom?.primaryKind || 'error', exportLocale);
}

function formatStepAgentLabel(st, exportLocale) {
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const kind = String(st?.agentKind || '').trim();
  const explicit = String(st?.agentLabel || st?.agentBadge || '').trim();
  const customRole = String(st?.agentCustomRole || '').trim();

  if (
    kind === 'main' ||
    (!kind && !st?.isSubagent && (!explicit || /^(?:主代理|主|Main Agent|Main)$/i.test(explicit)))
  ) {
    return tr('report.agentMain');
  }

  const ord = Number(
    st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0)
  );
  if (kind === 'side_question' || st?.isSideQuestion) {
    const base = ord > 0 ? `${tr('fmt.sideQuestion')} #${ord}` : tr('fmt.sideQuestion');
    return customRole ? `${base} · ${customRole}` : base;
  }
  if (kind === 'swarm_worker') {
    const base = ord > 0 ? `${tr('fmt.swarmAgent')} #${ord}` : tr('fmt.swarmAgent');
    return customRole ? `${base} · ${customRole}` : base;
  }

  if (explicit) {
    const subPrefixMatch = explicit.match(/^(?:子代理|Subagent)(?:\s*#(\d+))?(?:\s*·\s*(.+))?$/i);
    if (subPrefixMatch) {
      const idx = subPrefixMatch[1] || (ord > 0 ? String(ord) : '');
      const rest = String(subPrefixMatch[2] || '').trim();
      const base = idx ? `${tr('fmt.subAgent')} #${idx}` : tr('fmt.subAgent');
      return rest ? `${base} · ${rest}` : base;
    }
    const swarmPrefixMatch = explicit.match(/^(?:蜂群|Swarm)(?:\s*#(\d+))?(?:\s*·\s*(.+))?$/i);
    if (swarmPrefixMatch) {
      const idx = swarmPrefixMatch[1] || (ord > 0 ? String(ord) : '');
      const rest = String(swarmPrefixMatch[2] || '').trim();
      const base = idx ? `${tr('fmt.swarmAgent')} #${idx}` : tr('fmt.swarmAgent');
      return rest ? `${base} · ${rest}` : base;
    }
    const sidePrefixMatch = explicit.match(
      /^(?:旁路提问|Side Question)(?:\s*#(\d+))?(?:\s*·\s*(.+))?$/i
    );
    if (sidePrefixMatch) {
      const idx = sidePrefixMatch[1] || (ord > 0 ? String(ord) : '');
      const rest = String(sidePrefixMatch[2] || '').trim();
      const base = idx ? `${tr('fmt.sideQuestion')} #${idx}` : tr('fmt.sideQuestion');
      return rest ? `${base} · ${rest}` : base;
    }
    const shortBadgeMatch = explicit.match(/^(子|蜂|旁)(\d+)$/);
    if (shortBadgeMatch) {
      const idx = shortBadgeMatch[2];
      if (shortBadgeMatch[1] === '蜂') return `${tr('fmt.swarmAgent')} #${idx}`;
      if (shortBadgeMatch[1] === '旁') return `${tr('fmt.sideQuestion')} #${idx}`;
      return `${tr('fmt.subAgent')} #${idx}`;
    }
    return explicit;
  }

  if (st?.isSubagent) {
    if (ord > 0) return `${tr('fmt.subAgent')} #${ord}`;
    return st?.agentId ? String(st.agentId) : tr('fmt.subAgent');
  }
  return tr('report.agentMain');
}

function summarizeStepsForExport(list, displaySettings, exportLocale) {
  let sumIn = 0;
  let sumCache = 0;
  let sumOut = 0;
  let sumThink = 0;
  let sumReply = 0;
  let sumCost = 0;
  let sumDuration = 0;
  let maxContext = 0;
  let tpsTokSum = 0;
  let tpsSecSum = 0;
  let tpsCnt = 0;
  let ttftSum = 0;
  let ttftCnt = 0;
  let anomSteps = 0;
  let anomTotal = 0;
  let compactionCount = 0;
  const byModel = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    if (!st) continue;
    const inTok = Math.max(0, Number(st.inputTokens || 0));
    const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(st.outputTokens || 0));
    const thinkTok = Math.max(0, Number(st.thinkingTokens || 0));
    const replyTok =
      st.responseTokens != null
        ? Math.max(0, Number(st.responseTokens))
        : Math.max(0, outTok - thinkTok);
    const ctxTok = Math.max(0, Number(st.contextTokens || inTok + cacheTok + outTok));
    const cost = Number(st.costUsd || 0);
    const rawDur = st.totalDurationSec ?? st.durationSec;
    const dur = rawDur != null && Number.isFinite(Number(rawDur)) ? Number(rawDur) : 0;

    sumIn += inTok;
    sumCache += cacheTok;
    sumOut += outTok;
    sumThink += thinkTok;
    sumReply += replyTok;
    if (ctxTok > maxContext) maxContext = ctxTok;
    if (Number.isFinite(cost) && cost > 0) sumCost += cost;
    if (Number.isFinite(dur) && dur > 0) sumDuration += dur;

    const validTps =
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isFailedAttemptStep &&
      outTok >= 50 &&
      !st.selectedSpeedReason &&
      Number.isFinite(Number(st.tokPerSec)) &&
      Number(st.tokPerSec) > 0;
    const stepSpeedSec = validTps
      ? st.totalDurationSec != null && Number(st.totalDurationSec) >= 0.5
        ? Number(st.totalDurationSec)
        : outTok / Number(st.tokPerSec)
      : 0;
    const validTtft =
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isFailedAttemptStep &&
      st.ttftSec != null &&
      Number.isFinite(Number(st.ttftSec)) &&
      Number(st.ttftSec) >= 0;
    if (validTps && stepSpeedSec > 0) {
      tpsTokSum += outTok;
      tpsSecSum += stepSpeedSec;
      tpsCnt += 1;
    }
    if (validTtft) {
      ttftSum += Number(st.ttftSec);
      ttftCnt += 1;
    }
    if (st.isCompactionStep) compactionCount += 1;
    const ac = Number(st.anomaly?.count || 0);
    if (ac > 0) {
      anomSteps += 1;
      anomTotal += ac;
    }

    const mInfo = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
    const mKey = mInfo.text || tForLocale(exportLocale, 'fmt.unknownModel');
    let mAcc = byModel.get(mKey);
    if (!mAcc) {
      mAcc = {
        label: mKey,
        calls: 0,
        inTok: 0,
        cacheTok: 0,
        outTok: 0,
        cost: 0,
        tpsTokSum: 0,
        tpsSecSum: 0,
        tpsCnt: 0,
        ttftSum: 0,
        ttftCnt: 0,
      };
      byModel.set(mKey, mAcc);
    }
    if (!st.isFailedAttemptStep) {
      mAcc.calls += 1;
    }
    mAcc.inTok += inTok;
    mAcc.cacheTok += cacheTok;
    mAcc.outTok += outTok;
    if (Number.isFinite(cost) && cost > 0) mAcc.cost += cost;
    if (validTps && stepSpeedSec > 0) {
      mAcc.tpsTokSum += outTok;
      mAcc.tpsSecSum += stepSpeedSec;
      mAcc.tpsCnt += 1;
    }
    if (validTtft) {
      mAcc.ttftSum += Number(st.ttftSec);
      mAcc.ttftCnt += 1;
    }
  }

  const sortedModels = Array.from(byModel.values()).sort(
    (a, b) =>
      b.cost - a.cost ||
      b.inTok + b.cacheTok + b.outTok - (a.inTok + a.cacheTok + a.outTok)
  );

  return {
    sumIn,
    sumCache,
    sumOut,
    sumThink,
    sumReply,
    sumCost,
    sumDuration,
    maxContext,
    tpsTokSum,
    tpsSecSum,
    tpsCnt,
    ttftSum,
    ttftCnt,
    anomSteps,
    anomTotal,
    compactionCount,
    sortedModels,
  };
}

/**
 * 生成按当前界面语言本地化的调用明细导出文件前缀。
 *
 * @param {string} [title='']
 * @param {string} [cascadeId='']
 * @param {{ locale?: string }} [opts]
 * @returns {string}
 */
export function buildStepsExportBaseName(title = '', cascadeId = '', { locale } = {}) {
  const exportLocale = resolveExportLocale(locale);
  const name = String(title || cascadeId || '').trim();
  return tForLocale(exportLocale, 'report.fileSteps', {
    name: name || tForLocale(exportLocale, 'report.currentSession'),
  });
}

/**
 * 将当前步骤列表导出为带 UTF-8 BOM 的 RFC-4180 安全 CSV 字符串（向后兼容保留）。
 *
 * @param {Array<object>} steps
 * @param {{ displaySettings?: object, includeBom?: boolean, locale?: string }} [opts]
 * @returns {string}
 */
export function buildStepsCsv(steps, { displaySettings = {}, includeBom = true, locale } = {}) {
  const exportLocale = resolveExportLocale(locale);
  const list = Array.isArray(steps) ? steps : [];
  const header = csvRow([
    'step',
    'timestamp',
    'agent',
    'model',
    'raw_model_id',
    'tok_per_sec',
    'ttft_sec',
    'duration_sec',
    'input_tokens',
    'cache_read_tokens',
    'output_tokens',
    'thinking_tokens',
    'response_tokens',
    'context_tokens',
    'cache_hit_pct',
    'cost_usd',
    'compaction',
    'anomaly_count',
    'anomalies',
    'prompt',
  ]);

  const rows = [header];
  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    if (!st) continue;
    const mInfo = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
    const inTok = Number(st.inputTokens || 0);
    const cacheTok = Number(st.cacheReadTokens || 0);
    const outTok = Number(st.outputTokens || 0);
    const thinkTok = Number(st.thinkingTokens || 0);
    const replyTok =
      st.responseTokens != null ? Number(st.responseTokens) : Math.max(0, outTok - thinkTok);
    const promptTok = inTok + cacheTok;
    const cachePct =
      st.cacheHitPct != null && Number.isFinite(Number(st.cacheHitPct))
        ? formatPctNumber(st.cacheHitPct)
        : promptTok > 0
          ? formatPctNumber((cacheTok / promptTok) * 100)
          : '0';
    const ctxTok = Number(st.contextTokens || promptTok + outTok);
    const anomCount = Number(st.anomaly?.count || 0);
    const anomDesc =
      anomCount > 0
        ? Object.entries(st.anomaly?.kinds || {})
            .map(([k, v]) => `${k}:${v}`)
            .join(';') || String(st.anomaly?.primaryKind || 'error')
        : '';
    rows.push(
      csvRow([
        st.stepIndex ?? '',
        st.createdAtMs ? new Date(st.createdAtMs).toISOString() : '',
        formatStepAgentLabel(st, exportLocale),
        mInfo.text,
        st.rawModelId || st.modelKey || '',
        st.tokPerSec != null && Number.isFinite(Number(st.tokPerSec))
          ? Number(st.tokPerSec).toFixed(2)
          : '',
        st.ttftSec != null && Number.isFinite(Number(st.ttftSec))
          ? Number(st.ttftSec).toFixed(3)
          : '',
        (st.totalDurationSec ?? st.durationSec) != null &&
        Number.isFinite(Number(st.totalDurationSec ?? st.durationSec))
          ? Number(st.totalDurationSec ?? st.durationSec).toFixed(3)
          : '',
        inTok,
        cacheTok,
        outTok,
        thinkTok,
        replyTok,
        ctxTok,
        cachePct,
        st.costUsd != null && Number.isFinite(Number(st.costUsd))
          ? Number(st.costUsd).toFixed(6)
          : '',
        st.isCompactionStep ? 'true' : 'false',
        anomCount,
        anomDesc,
        String(st.turnPrompt || st.rootTurnPrompt || '').replace(/\r?\n/g, ' ').trim(),
      ])
    );
  }
  return `${includeBom ? '\uFEFF' : ''}${rows.join('\r\n')}\r\n`;
}

/**
 * 将当前步骤列表导出为精排版、多工作表、多语言原生 Excel (`.xlsx`) 二进制工作簿。
 *
 * @param {Array<object>} steps
 * @param {{ title?: string, cascadeId?: string, displaySettings?: object, locale?: string }} [opts]
 * @returns {Uint8Array}
 */
export function buildStepsXlsx(steps, { displaySettings = {}, locale } = {}) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const list = Array.isArray(steps) ? steps.filter(Boolean) : [];
  const agg = summarizeStepsForExport(list, displaySettings, exportLocale);

  const stepRows = [];
  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    const mInfo = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
    const inTok = Math.max(0, Number(st.inputTokens || 0));
    const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(st.outputTokens || 0));
    const thinkTok = Math.max(0, Number(st.thinkingTokens || 0));
    const replyTok =
      st.responseTokens != null
        ? Math.max(0, Number(st.responseTokens))
        : Math.max(0, outTok - thinkTok);
    const ctxTok = Math.max(0, Number(st.contextTokens || inTok + cacheTok + outTok));
    const cacheRatio = computeCacheHitRatio(inTok, cacheTok, st.cacheHitPct);
    const anomCount = Number(st.anomaly?.count || 0);
    const anomText = formatStepAnomaliesText(st, exportLocale);
    const promptText = String(st.turnPrompt || st.rootTurnPrompt || '')
      .replace(/\r?\n/g, ' ')
      .trim();
    const stepNum = Number.isFinite(Number(st.stepIndex)) ? Number(st.stepIndex) : i + 1;
    const tpsVal =
      !st.isCompactionStep && st.tokPerSec != null && Number.isFinite(Number(st.tokPerSec))
        ? Number(st.tokPerSec)
        : null;
    const ttftVal =
      !st.isCompactionStep && st.ttftSec != null && Number.isFinite(Number(st.ttftSec))
        ? Number(st.ttftSec)
        : null;
    const rawDurVal = st.totalDurationSec ?? st.durationSec;
    const durVal =
      rawDurVal != null && Number.isFinite(Number(rawDurVal))
        ? Number(rawDurVal)
        : null;
    const costVal =
      st.costUsd != null && Number.isFinite(Number(st.costUsd)) ? Number(st.costUsd) : null;
    const typeLabel = st.isCompactionStep
      ? tr('report.stepTypeCompaction')
      : st.isImageGenStep
        ? tr('report.stepTypeImage')
        : tr('report.stepTypeNormal');
    const tone = anomCount > 0 ? 'danger' : st.isCompactionStep ? 'info' : '';

    stepRows.push({
      tone,
      values: [
        stepNum,
        formatExportDateTime(st.createdAtMs, true),
        formatStepAgentLabel(st, exportLocale),
        mInfo.text || '—',
        typeLabel,
        tpsVal,
        ttftVal,
        durVal,
        inTok,
        cacheTok,
        thinkTok,
        replyTok,
        outTok,
        ctxTok,
        cacheRatio,
        costVal,
        anomText,
        promptText,
      ],
    });
  }

  if (list.length > 0) {
    const overallCacheRatio = computeCacheHitRatio(agg.sumIn, agg.sumCache);
    stepRows.push({
      tone: 'summary',
      values: [
        '',
        '',
        '',
        tr('report.totalSteps', { count: list.length }),
        agg.compactionCount > 0 ? tr('report.compactCount', { count: agg.compactionCount }) : '',
        agg.tpsSecSum > 0 ? +(agg.tpsTokSum / agg.tpsSecSum).toFixed(1) : null,
        agg.ttftCnt > 0 ? +(agg.ttftSum / agg.ttftCnt).toFixed(2) : null,
        agg.sumDuration > 0 ? +agg.sumDuration.toFixed(2) : null,
        agg.sumIn,
        agg.sumCache,
        agg.sumThink,
        agg.sumReply,
        agg.sumOut,
        agg.maxContext,
        overallCacheRatio,
        agg.sumCost,
        agg.anomTotal > 0 ? tr('report.anomCount', { total: agg.anomTotal, steps: agg.anomSteps }) : '',
        '',
      ],
    });
  }

  const sheets = [
    {
      name: tr('report.sheetSteps'),
      columns: [
        { header: tr('report.colStep'), type: 'int', minWidth: 9 },
        { header: tr('report.colTime'), type: 'center', minWidth: 21 },
        { header: tr('report.colAgent'), type: 'center', minWidth: 11 },
        { header: tr('report.colModel'), type: 'text', minWidth: 18, maxWidth: 38 },
        { header: tr('report.colType'), type: 'center', minWidth: 11 },
        { header: tr('report.colSpeed'), type: 'dec1', minWidth: 14 },
        { header: tr('report.colTtft'), type: 'dec2', minWidth: 13 },
        { header: tr('report.colDuration'), type: 'dec2', minWidth: 13 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 13 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 14 },
        { header: tr('report.colThinking'), type: 'int', minWidth: 11 },
        { header: tr('report.colReply'), type: 'int', minWidth: 11 },
        { header: tr('report.colOutput'), type: 'int', minWidth: 12 },
        { header: tr('report.colContext'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colCostUsd'), type: 'usd4', minWidth: 14 },
        { header: tr('report.colAnomalies'), type: 'text', minWidth: 14, maxWidth: 38 },
        { header: tr('report.colTurnPrompt'), type: 'text', minWidth: 24, maxWidth: 52 },
      ],
      rows: stepRows,
    },
  ];

  if (agg.sortedModels.length > 0) {
    const modelRows = agg.sortedModels.map((m) => {
      const mTotal = m.inTok + m.cacheTok + m.outTok;
      return [
        m.label,
        m.calls,
        m.inTok,
        m.cacheTok,
        m.outTok,
        mTotal,
        computeCacheHitRatio(m.inTok, m.cacheTok),
        m.tpsSecSum > 0 ? +(m.tpsTokSum / m.tpsSecSum).toFixed(1) : null,
        m.ttftCnt > 0 ? +(m.ttftSum / m.ttftCnt).toFixed(2) : null,
        m.cost,
      ];
    });
    modelRows.push({
      tone: 'summary',
      values: [
        tr('report.total'),
        list.length,
        agg.sumIn,
        agg.sumCache,
        agg.sumOut,
        agg.sumIn + agg.sumCache + agg.sumOut,
        computeCacheHitRatio(agg.sumIn, agg.sumCache),
        agg.tpsSecSum > 0 ? +(agg.tpsTokSum / agg.tpsSecSum).toFixed(1) : null,
        agg.ttftCnt > 0 ? +(agg.ttftSum / agg.ttftCnt).toFixed(2) : null,
        agg.sumCost,
      ],
    });
    sheets.push({
      name: tr('report.sheetModelSummary'),
      columns: [
        { header: tr('report.colModel'), type: 'text', minWidth: 20, maxWidth: 42 },
        { header: tr('report.colSteps'), type: 'int', minWidth: 10 },
        { header: tr('report.colFreshInput'), type: 'int', minWidth: 14 },
        { header: tr('report.colCacheRead'), type: 'int', minWidth: 15 },
        { header: tr('report.colOutput'), type: 'int', minWidth: 13 },
        { header: tr('report.colTotalTokens'), type: 'int', minWidth: 15 },
        { header: tr('report.colCacheHitPct'), type: 'pct', minWidth: 13 },
        { header: tr('report.colAvgSpeed'), type: 'dec1', minWidth: 16 },
        { header: tr('report.colAvgTtft'), type: 'dec2', minWidth: 14 },
        { header: tr('report.colEstCostUsd'), type: 'usd4', minWidth: 16 },
      ],
      rows: modelRows,
    });
  }

  return buildXlsxWorkbookBytes(sheets);
}

/**
 * 生成当前会话（或筛选后步骤子集）的可分享多语言 Markdown 诊断报告。
 *
 * @param {Array<object>} steps
 * @param {{ title?: string, cascadeId?: string, displaySettings?: object, filterNote?: string, locale?: string }} [opts]
 * @returns {string}
 */
export function buildStepsMarkdownReport(
  steps,
  { title = '', cascadeId = '', displaySettings = {}, filterNote = '', locale } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const list = Array.isArray(steps) ? steps.filter(Boolean) : [];
  const agg = summarizeStepsForExport(list, displaySettings, exportLocale);

  const totalTok = agg.sumIn + agg.sumCache + agg.sumOut;
  const cacheHitPct = formatPctNumber(computeCacheHitRatio(agg.sumIn, agg.sumCache) * 100);
  const avgTps =
    agg.tpsSecSum > 0 ? formatSpeedMetric(agg.tpsTokSum / agg.tpsSecSum, ' tok/s') : '—';
  const avgTtft = agg.ttftCnt > 0 ? formatMetric(agg.ttftSum / agg.ttftCnt, 's') : '—';
  const heading = title ? `# ${title}` : tr('report.mdStepsTitle');

  const lines = [
    heading,
    '',
    ...(cascadeId ? [tr('report.mdSessionId', { id: cascadeId })] : []),
    ...(filterNote ? [tr('report.mdScope', { scope: filterNote })] : []),
    tr('report.mdStepsLine', {
      count: list.length,
      compactPart:
        agg.compactionCount > 0 ? tr('report.mdCompactPart', { count: agg.compactionCount }) : '',
      anomPart:
        agg.anomTotal > 0
          ? tr('report.mdAnomPart', { total: agg.anomTotal, steps: agg.anomSteps })
          : '',
    }),
    tr('report.mdTokensLine', {
      total: formatTokensPrecise(totalTok),
      inTok: formatTokensPrecise(agg.sumIn),
      cacheTok: formatTokensPrecise(agg.sumCache),
      cachePct: cacheHitPct,
      outTok: formatTokensPrecise(agg.sumOut),
    }),
    tr('report.mdCostSpeedLine', {
      cost: formatUsd(agg.sumCost, { precise: agg.sumCost > 0 && agg.sumCost < 0.1 }),
      speed: avgTps,
      ttft: avgTtft,
    }),
  ];

  if (agg.sortedModels.length > 0) {
    lines.push(
      '',
      tr('report.mdModelBreakdown'),
      '',
      tr('report.mdHeaderModel'),
      '| --- | ---: | ---: | ---: | ---: | ---: |'
    );
    for (const m of agg.sortedModels) {
      const mTotal = m.inTok + m.cacheTok + m.outTok;
      const mCache = formatPctNumber(computeCacheHitRatio(m.inTok, m.cacheTok) * 100, {
        withSymbol: true,
      });
      const mTps =
        m.tpsSecSum > 0 ? formatSpeedMetric(m.tpsTokSum / m.tpsSecSum, ' tok/s') : '—';
      lines.push(
        `| ${escapeMdCell(m.label)} | ${m.calls} | ${formatTokensPrecise(mTotal)} | ${mCache} | ${mTps} | ${formatUsd(m.cost, { precise: m.cost > 0 && m.cost < 0.1 })} |`
      );
    }
  }

  const topCostly = list
    .filter((st) => Number(st?.costUsd || 0) > 0)
    .slice()
    .sort((a, b) => Number(b.costUsd || 0) - Number(a.costUsd || 0))
    .slice(0, 5);
  if (topCostly.length > 0) {
    lines.push(
      '',
      tr('report.mdTopCostly'),
      '',
      tr('report.mdHeaderTopSteps'),
      '| ---: | --- | --- | ---: | ---: | ---: | ---: |'
    );
    for (const st of topCostly) {
      const mInfo = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
      const timeStr = st.createdAtMs ? formatCompactDateTime(st.createdAtMs) : '—';
      const ctxTok = Number(
        st.contextTokens ||
          Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0) + Number(st.outputTokens || 0)
      );
      lines.push(
        `| #${st.stepIndex ?? '—'} | ${timeStr} | ${escapeMdCell(mInfo.text)} | ${formatSpeedMetric(st.tokPerSec, ' tok/s')} | ${formatMetric(st.ttftSec, 's')} | ${formatTokensPrecise(ctxTok)} | ${formatUsd(st.costUsd, { precise: true })} |`
      );
    }
  }

  if (agg.anomTotal > 0) {
    const anomKindTotals = new Map();
    for (const st of list) {
      if (!st?.anomaly?.kinds) continue;
      for (const [k, v] of Object.entries(st.anomaly.kinds)) {
        const n = Number(v || 0);
        if (n > 0) anomKindTotals.set(k, (anomKindTotals.get(k) || 0) + n);
      }
    }
    if (anomKindTotals.size > 0) {
      const summary = Array.from(anomKindTotals.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${formatLocalizedAnomalyKind(k, exportLocale)} ×${v}`)
        .join(tr('select.listSep'));
      lines.push('', tr('report.mdAnomSummary', { summary }));
    }
  }

  return `${lines.join('\n')}\n`;
}
