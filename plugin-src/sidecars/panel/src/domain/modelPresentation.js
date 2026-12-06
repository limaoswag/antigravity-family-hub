/**
 * @fileoverview Model identifiers, display grouping and deterministic colors.
 */

import { getEffectiveLocale, t, tForLocale } from '../i18n/index.js';
import { normalizeModelDisplayMode } from '../../shared/settings-normalization.mjs';
import { resolveFormatterLocale } from '../core/formatters.js';

/**
 * 隐藏原始模型 ID 开头的 `gemini-`、`claude-`、`gpt-` 厂商前缀以节省单行表格空间（确保剥离后非空）。
 *
 * @param {string} rawText
 * @returns {string}
 */
export function stripVendorModelPrefix(rawText) {
  return String(rawText || '')
    .trim()
    .replace(/^(?:gemini|claude|gpt)-(?=.+)/i, '');
}

function stripCompactionMarker(rawText) {
  return String(rawText || '')
    .replace(/(?:·(?:压缩|compact)|\[自动压缩\]|\[auto[- ]?compact\])\s*$/iu, '')
    .trim();
}

function normalizeOrchVariantToken(raw = '') {
  let s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s || /^worker(?:$|-)/.test(s)) return '';
  s = s.replace(/([a-z]-)(\d+)-(\d+)(?=$|-)/g, '$1$2.$3');
  s = s
    .replace(/^(?:claude|anthropic|openai)-(?=.+)/, '')
    .replace(/^gemini-(?:4-)?(?=(?:carbon|argon|neon|hydrogen|helix)(?:$|-))/, '');
  return s;
}

function extractOrchWorkerVariant(fields = [], combinedText = '') {
  for (const rawField of fields) {
    const field = String(rawField || '').trim();
    if (!field) continue;
    const parenMatch = field.match(/\bOrchestrator\s+Worker\s*\(\s*([^)]+?)\s*\)/i);
    if (parenMatch) {
      const v = normalizeOrchVariantToken(parenMatch[1]);
      if (v) return v;
    }
    const compactMatch = field.match(/\bworker-agy-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i);
    if (compactMatch) {
      const v = normalizeOrchVariantToken(compactMatch[1]);
      if (v) return v;
    }
  }
  if (/\bMODEL_PLACEHOLDER_M669\b|\bgemini-flash-worker-agy\b/i.test(combinedText)) {
    return 'hydrogen';
  }
  const upstreamMatch = combinedText.match(/\b([a-z0-9][a-z0-9.-]*?)-worker-agy\b/i);
  if (upstreamMatch) {
    const rawPrefix = upstreamMatch[1].toLowerCase();
    if (rawPrefix === 'gemini-flash') return 'hydrogen';
    if (/^gemini-(?:4-)?neon$/i.test(rawPrefix)) return 'neon';
    if (/^gemini-(?:4-)?argon$/i.test(rawPrefix)) return 'argon';
    if (/^gemini-(?:4-)?carbon$/i.test(rawPrefix)) return 'carbon';
    const v = normalizeOrchVariantToken(rawPrefix);
    if (v && v !== 'gemini-pro') return v;
  }
  if (/\bneon\b/i.test(combinedText)) return 'neon';
  if (/\bhydrogen\b/i.test(combinedText)) return 'hydrogen';
  if (/\bargon\b/i.test(combinedText)) return 'argon';
  if (/\bcarbon\b/i.test(combinedText)) return 'carbon';
  return '';
}

function extractDynamicOrchVariant(fields = []) {
  for (const rawField of fields) {
    const field = String(rawField || '').trim();
    if (!field) continue;
    const parenAfter = field.match(/\bOrchestrator\s*\(\s*([^)]+?)\s*\)/i);
    if (parenAfter) {
      const v = normalizeOrchVariantToken(parenAfter[1]);
      if (v) return v;
    }
    const parenBefore = field.match(
      /^([a-z0-9][a-z0-9.\s-]{0,40}?)\s*\(\s*Orchestrator\s*\)(?:\s*\[[^\]]+\])?$/i
    );
    if (parenBefore) {
      const v = normalizeOrchVariantToken(parenBefore[1]);
      if (v) return v;
    }
    const geminiProSlug = field.match(
      /\bgemini-pro-orchestrator-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (geminiProSlug) {
      const v = normalizeOrchVariantToken(geminiProSlug[1]);
      if (v) return v;
    }
    const prefixSlug = field.match(
      /\b(?:orchestrator|orch)-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (prefixSlug) {
      const v = normalizeOrchVariantToken(prefixSlug[1]);
      if (v) return v;
    }
    const suffixSlug = field.match(/\b([a-z0-9]+(?:[.-][a-z0-9]+)*)-orchestrator(?=·|\s|$)/i);
    if (suffixSlug && !/^gemini-pro$/i.test(suffixSlug[1])) {
      const v = normalizeOrchVariantToken(suffixSlug[1]);
      if (v) return v;
    }
  }
  return '';
}

/**
 * 统一解析步骤、会话摘要或模型汇总行面向用户的模型显示文本及悬停提示。
 *
 * 规则：
 * - 统一遵循 `modelDisplayMode`（`'short'` | `'upstream_compact'` | `'upstream'`，兼容旧版布尔 `showUpstreamModel`）：
 *   - Orchestrator 系列（如 `Orchestrator (Carbon / Argon / Neon / Opus 5.5)`、`Orchestrator Worker (Hydrogen / Neon / ...)`）
 *     在 `'short'` / `'upstream_compact'` 下显示紧凑代号 `orchestrator-<variant>` / `worker-agy-<variant>`，
 *     在 `'upstream'` 下显示带底层模型标注的完整上游 ID；
 *   - 其余普通模型按所选模式显示精简代号、去前缀上游 ID 或原始上游 ID；
 * - 独立拆分 `baseText` 及 `compactionSuffix`（`·压缩`），供步骤表单独保护压缩尾标永不截断。
 *
 * @param {object|null|undefined} target
 * @param {{ modelDisplayMode?: string, showUpstreamModel?: boolean }|boolean} [settings]
 * @param {{ preferLabelInShort?: boolean, fallback?: string }} [options]
 * @returns {{ text: string, baseText: string, compactionSuffix: string, isCompaction: boolean, title: string, isOrchestratorSeries: boolean }}
 */
export function resolveModelDisplayInfo(target, settings = {}, options = {}) {
  const modelDisplayMode =
    typeof settings === 'boolean'
      ? settings
        ? 'upstream'
        : 'short'
      : normalizeModelDisplayMode(settings?.modelDisplayMode, settings?.showUpstreamModel);
  const showUpstream = modelDisplayMode !== 'short';
  const preferLabelInShort = Boolean(options?.preferLabelInShort);
  const explicitLocale = typeof options?.locale === 'string' && options.locale.trim().length > 0;
  const resolvedLocale = explicitLocale
    ? resolveFormatterLocale(options.locale)
    : getEffectiveLocale();
  const fallback =
    options?.fallback ??
    (explicitLocale ? tForLocale(resolvedLocale, 'fmt.unknownModel') : t('fmt.unknownModel'));

  if (!target || typeof target !== 'object') {
    return {
      text: fallback,
      baseText: fallback,
      compactionSuffix: '',
      isCompaction: false,
      title: fallback,
      isOrchestratorSeries: false,
    };
  }

  const shortText = String(
    target.activeBaseModelShort ??
      target.baseModelShort ??
      target.activeModelShort ??
      target.modelShort ??
      target.shortName ??
      ''
  ).trim();
  const labelText = String(
    target.activeBaseModelLabel ??
      target.baseModelLabel ??
      target.activeModelLabel ??
      target.modelLabel ??
      target.label ??
      ''
  ).trim();
  const upstreamText = String(
    target.baseModelUpstream ??
      target.activeModelUpstream ??
      target.modelUpstream ??
      target.upstreamModel ??
      target.upstreamName ??
      ''
  ).trim();
  const rawCompactionText = `${target.activeModelShort ?? target.modelShort ?? ''} ${target.activeModelLabel ?? target.modelLabel ?? ''} ${target.activeModelUpstream ?? target.modelUpstream ?? ''}`;
  const responseText = String(target.responseModel ?? '').trim();
  const modelKeyText = String(target.modelKey ?? '').trim();

  const isCompaction =
    Boolean(target.isCompactionStep) ||
    /·(?:压缩|壓縮|圧縮|압축|compact|komp\.?|comp\.?)(?=\s|$)|\[自动压缩\]/iu.test(rawCompactionText);

  const compactionSuffix = isCompaction
    ? explicitLocale
      ? tForLocale(resolvedLocale, 'fmt.compactionSuffix')
      : t('fmt.compactionSuffix')
    : '';

  const fields = [labelText, shortText, upstreamText, responseText, modelKeyText];
  const combined = `${modelKeyText} ${shortText} ${labelText} ${upstreamText} ${responseText}`;
  const isOrchWorker =
    /\bMODEL_PLACEHOLDER_M669\b|\b[a-z0-9.-]*worker-agy\b|\bworker-agy-[a-z0-9.-]+\b|\bOrchestrator\s+Worker\b/i.test(
      combined
    );
  const isKnownOrchCarbonPh = /\bMODEL_PLACEHOLDER_M667\b/i.test(combined);
  const isKnownOrchArgonPh = /\bMODEL_PLACEHOLDER_M681\b/i.test(combined);
  const isKnownOrchNeonPh = /\bMODEL_PLACEHOLDER_M537\b/i.test(combined);
  const dynamicOrchVariant = isOrchWorker ? '' : extractDynamicOrchVariant(fields);
  const hasBareProOrch = /\bgemini-pro-orchestrator\b(?![-_][a-z0-9])/i.test(combined);
  const isOrchSeries =
    isOrchWorker ||
    Boolean(dynamicOrchVariant) ||
    isKnownOrchNeonPh ||
    isKnownOrchArgonPh ||
    isKnownOrchCarbonPh ||
    hasBareProOrch;

  if (isOrchSeries) {
    let compactId = '';
    let fullId = '';
    if (isOrchWorker) {
      const workerVariant = extractOrchWorkerVariant(fields, combined);
      const cleanUpstream = stripCompactionMarker(upstreamText || responseText || '').trim();
      if (workerVariant === 'hydrogen') {
        compactId = 'worker-agy-hydrogen';
        fullId = 'gemini-flash-worker-agy (hydrogen-4)';
      } else if (workerVariant === 'neon') {
        compactId = 'worker-agy-neon';
        if (cleanUpstream) {
          if (/\([^)]+\)\s*$/.test(cleanUpstream)) {
            fullId = cleanUpstream;
          } else if (/(?:worker-agy)/i.test(cleanUpstream)) {
            fullId = `${cleanUpstream} (neon-4)`;
          } else if (/\bneon\b/i.test(cleanUpstream)) {
            fullId = cleanUpstream;
          } else {
            fullId = `${cleanUpstream} (neon-4)`;
          }
        } else {
          fullId = 'gemini-neon-worker-agy (neon-4)';
        }
      } else if (workerVariant) {
        compactId = `worker-agy-${workerVariant}`;
        const variantDashed = workerVariant.replace(/\./g, '-');
        const upstreamLower = cleanUpstream.toLowerCase();
        const mentionsVariant =
          upstreamLower.includes(workerVariant) || upstreamLower.includes(variantDashed);
        fullId = cleanUpstream
          ? mentionsVariant || /\([^)]+\)\s*$/.test(cleanUpstream)
            ? cleanUpstream
            : `${cleanUpstream} (${workerVariant})`
          : `worker-agy-${workerVariant}`;
      } else {
        compactId = 'worker-agy';
        fullId = cleanUpstream || 'worker-agy';
      }
    } else if (isKnownOrchNeonPh || dynamicOrchVariant === 'neon') {
      compactId = 'orchestrator-neon';
      fullId = 'gemini-pro-orchestrator-neon (neon-4)';
    } else if (isKnownOrchArgonPh || dynamicOrchVariant === 'argon') {
      compactId = 'orchestrator-argon';
      fullId = 'gemini-pro-orchestrator-argon (argon-4)';
    } else if (
      isKnownOrchCarbonPh ||
      dynamicOrchVariant === 'carbon' ||
      (hasBareProOrch && !dynamicOrchVariant)
    ) {
      compactId = 'orchestrator-carbon';
      fullId = 'gemini-pro-orchestrator (carbon-4)';
    } else if (dynamicOrchVariant) {
      compactId = `orchestrator-${dynamicOrchVariant}`;
      const cleanUpstream = stripCompactionMarker(upstreamText || responseText || '').trim();
      const variantDashed = dynamicOrchVariant.replace(/\./g, '-');
      const upstreamLower = cleanUpstream.toLowerCase();
      const mentionsVariant =
        upstreamLower.includes(dynamicOrchVariant) || upstreamLower.includes(variantDashed);
      if (cleanUpstream) {
        fullId =
          mentionsVariant || /\([^)]+\)\s*$/.test(cleanUpstream)
            ? cleanUpstream
            : `${cleanUpstream} (${dynamicOrchVariant})`;
      } else {
        const isNonGeminiOrch = /\b(?:claude|anthropic|opus|sonnet|haiku|fable|gpt|openai)\b/i.test(
          `${combined} ${dynamicOrchVariant}`
        );
        fullId = isNonGeminiOrch
          ? `orchestrator-${dynamicOrchVariant}`
          : `gemini-pro-orchestrator-${dynamicOrchVariant}`;
      }
    }
    if (compactId) {
      const baseText = modelDisplayMode === 'upstream' ? fullId : compactId;
      const text = `${baseText}${compactionSuffix}`;
      const multiUpstream =
        Array.isArray(target.upstreamModels) && target.upstreamModels.length > 1
          ? target.upstreamModels.join(' / ')
          : '';
      const title = multiUpstream || `${fullId}${compactionSuffix}`;
      return {
        text,
        baseText,
        compactionSuffix,
        isCompaction,
        title,
        isOrchestratorSeries: true,
      };
    }
  }

  const rawSelected =
    (showUpstream
      ? upstreamText || responseText || shortText || labelText
      : preferLabelInShort
        ? labelText || shortText
        : shortText || labelText) || fallback;
  const cleanRawBase = stripCompactionMarker(rawSelected) || fallback;
  const baseText =
    modelDisplayMode === 'upstream_compact'
      ? stripVendorModelPrefix(cleanRawBase) || cleanRawBase
      : cleanRawBase;
  const text = `${baseText}${compactionSuffix}`;
  const fullUpstreamWithSuffix = `${cleanRawBase}${compactionSuffix}`;
  const standardTitle =
    showUpstream && Array.isArray(target.upstreamModels) && target.upstreamModels.length > 1
      ? target.upstreamModels.join(' / ')
      : showUpstream
        ? fullUpstreamWithSuffix
        : text;
  return {
    text,
    baseText,
    compactionSuffix,
    isCompaction,
    title: standardTitle,
    isOrchestratorSeries: false,
  };
}

/**
 * 按当前显示策略 (`resolveModelDisplayInfo`) 解析出的最终展示名称对模型统计列表执行二次去重归并，
 * 确保当多个外层模型槽位映射到同一展示名（例如切换至“原始模型 ID”后共享同一 `upstreamName`）时，
 * 不会在排行榜或总览中出现重复同名行，同时完整累加 Token、调用次数、未定价计数与速度/首字加权均值。
 *
 * @param {object[]} [models=[]]
 * @param {object|boolean} [settings={}]
 * @param {{ preferLabelInShort?: boolean, fallback?: string }} [options={}]
 * @returns {object[]}
 */
export function mergeModelsByDisplayName(models = [], settings = {}, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const showUpstream =
    typeof settings === 'boolean'
      ? settings
      : normalizeModelDisplayMode(settings?.modelDisplayMode, settings?.showUpstreamModel) !== 'short';
  const byDisplay = new Map();

  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const disp = resolveModelDisplayInfo(m, settings, options);
    const key = String(disp.text || options?.fallback || '—').trim() || '—';

    const calls = Math.max(0, Number(m.calls || 0));
    const inTok = Math.max(0, Number(m.inputTokens || 0));
    const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(m.outputTokens || 0));
    const thinkTok = Math.max(0, Number(m.thinkingTokens || 0));
    const respTok =
      m.responseTokens != null
        ? Math.max(0, Number(m.responseTokens))
        : Math.max(0, outTok - thinkTok);
    const totTok = Math.max(0, Number(m.totalTokens ?? inTok + cacheTok + outTok));
    const costUsd = Number.isFinite(Number(m.costUsd)) ? Math.max(0, Number(m.costUsd)) : 0;
    const unpricedCalls = Math.max(0, Number(m.unpricedCalls || 0));

    const speedSampleCount = Math.max(0, Number(m.speedSummary?.sampleCount || 0));
    const speedExcludedCount = Math.max(0, Number(m.speedSummary?.excludedCount || 0));
    const speedWeight = speedSampleCount > 0 ? speedSampleCount : Math.max(1, outTok || calls || 1);
    const hasSpeed =
      m.avgTokPerSec != null && Number.isFinite(Number(m.avgTokPerSec)) && Number(m.avgTokPerSec) > 0;
    const rawSpeedTokens = Number(m.speedSummary?.tokens);
    const rawSpeedSeconds = Number(m.speedSummary?.seconds);
    const hasExactSpeedSummary =
      Number.isFinite(rawSpeedTokens) &&
      Number.isFinite(rawSpeedSeconds) &&
      rawSpeedSeconds > 0 &&
      rawSpeedTokens >= 0;

    const ttftSampleCount = Math.max(0, Number(m.ttftSampleCount || 0));
    const ttftWeight = ttftSampleCount > 0 ? ttftSampleCount : Math.max(1, calls || 1);
    const hasTtft =
      m.avgTtftSec != null && Number.isFinite(Number(m.avgTtftSec)) && Number(m.avgTtftSec) >= 0;

    let acc = byDisplay.get(key);
    if (!acc) {
      const initExcludedReasons = {};
      if (m.speedSummary?.excludedReasons && typeof m.speedSummary.excludedReasons === 'object') {
        for (const [rk, rv] of Object.entries(m.speedSummary.excludedReasons)) {
          const cnt = Math.max(0, Number(rv || 0));
          if (cnt > 0) initExcludedReasons[rk] = cnt;
        }
      }
      acc = {
        baseItem: m,
        mergedCount: 1,
        displayText: key,
        firstTitle: disp.title || key,
        titleSet: new Set(disp.title ? [disp.title] : []),
        upstreamSet: new Set(
          Array.isArray(m.upstreamModels) ? m.upstreamModels.filter(Boolean) : []
        ),
        sourceLabels: m.label ? [m.label] : [],
        calls,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        thinkingTokens: thinkTok,
        responseTokens: respTok,
        totalTokens: totTok,
        costUsd,
        unpricedCalls,
        hasAnySpeedSummary: Boolean(m.speedSummary),
        allSpeedExact: !hasSpeed || hasExactSpeedSummary,
        speedTokens: hasExactSpeedSummary ? rawSpeedTokens : 0,
        speedSeconds: hasExactSpeedSummary ? rawSpeedSeconds : 0,
        speedWeightedSum: hasSpeed ? Number(m.avgTokPerSec) * speedWeight : 0,
        speedWeight: hasSpeed ? speedWeight : 0,
        speedSampleCount,
        speedExcludedCount,
        speedExcludedReasons: initExcludedReasons,
        ttftWeightedSum: hasTtft ? Number(m.avgTtftSec) * ttftWeight : 0,
        ttftWeight: hasTtft ? ttftWeight : 0,
        ttftSampleCount,
        anomalySteps: Math.max(0, Number(m.anomalySteps || 0)),
        anomalyCount: Math.max(0, Number(m.anomalyCount || 0)),
        anomalyDangerCount: Math.max(0, Number(m.anomalyDangerCount || 0)),
        anomalyTotalDelaySec: Math.max(0, Number(m.anomalyTotalDelaySec || 0)),
        anomalyByKind:
          m.anomalyByKind && typeof m.anomalyByKind === 'object' ? { ...m.anomalyByKind } : {},
        isSafetyMonitor: Boolean(m.isSafetyMonitor),
        isEstimated: Boolean(m.isEstimated || m.isSafetyMonitor),
        safetyBlockedMs: Math.max(0, Number(m.safetyBlockedMs || 0)),
        estInputTokensLower: Math.max(0, Number(m.estInputTokensLower || 0)),
        estInputTokensUpper: Math.max(0, Number(m.estInputTokensUpper || 0)),
        estOutputTokensLower: Math.max(0, Number(m.estOutputTokensLower || 0)),
        estOutputTokensUpper: Math.max(0, Number(m.estOutputTokensUpper || 0)),
      };
      if (m.upstreamName) acc.upstreamSet.add(m.upstreamName);
      byDisplay.set(key, acc);
      continue;
    }

    acc.mergedCount += 1;
    if (disp.title) acc.titleSet.add(disp.title);
    if (Array.isArray(m.upstreamModels)) {
      for (const u of m.upstreamModels) {
        if (u) acc.upstreamSet.add(u);
      }
    }
    if (m.upstreamName) acc.upstreamSet.add(m.upstreamName);
    if (m.label && !acc.sourceLabels.includes(m.label)) {
      acc.sourceLabels.push(m.label);
    }

    acc.calls += calls;
    acc.inputTokens += inTok;
    acc.cacheReadTokens += cacheTok;
    acc.outputTokens += outTok;
    acc.thinkingTokens += thinkTok;
    acc.responseTokens += respTok;
    acc.totalTokens += totTok;
    acc.costUsd += costUsd;
    acc.unpricedCalls += unpricedCalls;
    acc.isSafetyMonitor = acc.isSafetyMonitor && Boolean(m.isSafetyMonitor);
    acc.isEstimated = acc.isEstimated || Boolean(m.isEstimated || m.isSafetyMonitor);
    acc.safetyBlockedMs += Math.max(0, Number(m.safetyBlockedMs || 0));
    acc.estInputTokensLower += Math.max(0, Number(m.estInputTokensLower || 0));
    acc.estInputTokensUpper += Math.max(0, Number(m.estInputTokensUpper || 0));
    acc.estOutputTokensLower += Math.max(0, Number(m.estOutputTokensLower || 0));
    acc.estOutputTokensUpper += Math.max(0, Number(m.estOutputTokensUpper || 0));

    acc.anomalySteps += Math.max(0, Number(m.anomalySteps || 0));
    acc.anomalyCount += Math.max(0, Number(m.anomalyCount || 0));
    acc.anomalyDangerCount += Math.max(0, Number(m.anomalyDangerCount || 0));
    acc.anomalyTotalDelaySec += Math.max(0, Number(m.anomalyTotalDelaySec || 0));
    if (m.anomalyByKind && typeof m.anomalyByKind === 'object') {
      for (const [ak, av] of Object.entries(m.anomalyByKind)) {
        const cnt = Math.max(0, Number(av || 0));
        if (cnt > 0) acc.anomalyByKind[ak] = (acc.anomalyByKind[ak] || 0) + cnt;
      }
    }

    if (m.speedSummary) acc.hasAnySpeedSummary = true;
    if (hasSpeed && !hasExactSpeedSummary) acc.allSpeedExact = false;
    if (hasExactSpeedSummary) {
      acc.speedTokens += rawSpeedTokens;
      acc.speedSeconds += rawSpeedSeconds;
    }
    if (hasSpeed) {
      acc.speedWeightedSum += Number(m.avgTokPerSec) * speedWeight;
      acc.speedWeight += speedWeight;
    }
    acc.speedSampleCount += speedSampleCount;
    acc.speedExcludedCount += speedExcludedCount;
    if (m.speedSummary?.excludedReasons && typeof m.speedSummary.excludedReasons === 'object') {
      for (const [rk, rv] of Object.entries(m.speedSummary.excludedReasons)) {
        const cnt = Math.max(0, Number(rv || 0));
        if (cnt > 0) acc.speedExcludedReasons[rk] = (acc.speedExcludedReasons[rk] || 0) + cnt;
      }
    }

    if (hasTtft) {
      acc.ttftWeightedSum += Number(m.avgTtftSec) * ttftWeight;
      acc.ttftWeight += ttftWeight;
    }
    acc.ttftSampleCount += ttftSampleCount;
  }

  return Array.from(byDisplay.values()).map((acc) => {
    if (acc.mergedCount === 1) {
      return {
        ...acc.baseItem,
        displayText: acc.displayText,
        displayTitle: acc.firstTitle,
        sourceLabels: acc.sourceLabels,
      };
    }
    const promptTok = acc.inputTokens + acc.cacheReadTokens;
    const cacheHitPct = acc.isEstimated
      ? null
      : promptTok > 0
        ? +((acc.cacheReadTokens / promptTok) * 100).toFixed(1)
        : 0;
    const rawAvgTps =
      acc.allSpeedExact && acc.speedSeconds > 0
        ? acc.speedTokens / acc.speedSeconds
        : acc.speedWeight > 0
          ? acc.speedWeightedSum / acc.speedWeight
          : null;
    const avgTokPerSec = rawAvgTps !== null ? +rawAvgTps.toFixed(1) : null;
    const avgTtftSec =
      acc.ttftWeight > 0 ? +(acc.ttftWeightedSum / acc.ttftWeight).toFixed(1) : null;
    const upstreamModels = Array.from(acc.upstreamSet);
    const displayTitle =
      showUpstream && upstreamModels.length > 1
        ? upstreamModels.join(' / ')
        : Array.from(acc.titleSet).join(' / ') || acc.displayText;

    return {
      ...acc.baseItem,
      calls: acc.calls,
      inputTokens: acc.inputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      outputTokens: acc.outputTokens,
      thinkingTokens: acc.thinkingTokens,
      responseTokens: acc.responseTokens,
      totalTokens: acc.totalTokens,
      costUsd: +acc.costUsd.toFixed(6),
      unpricedCalls: acc.unpricedCalls,
      cacheHitPct,
      avgTokPerSec,
      avgTtftSec,
      ttftSampleCount: acc.ttftSampleCount,
      ...(acc.isEstimated
        ? {
            isSafetyMonitor: acc.isSafetyMonitor,
            isEstimated: true,
            safetyBlockedMs: acc.safetyBlockedMs,
            safetyAvgMs: acc.calls > 0 ? Math.round(acc.safetyBlockedMs / acc.calls) : 0,
            estInputTokensLower: acc.estInputTokensLower,
            estInputTokensUpper: acc.estInputTokensUpper,
            estOutputTokensLower: acc.estOutputTokensLower,
            estOutputTokensUpper: acc.estOutputTokensUpper,
          }
        : {}),
      ...(acc.anomalyCount > 0
        ? {
            anomalySteps: acc.anomalySteps,
            anomalyCount: acc.anomalyCount,
            anomalyDangerCount: acc.anomalyDangerCount,
            anomalyTotalDelaySec: +acc.anomalyTotalDelaySec.toFixed(1),
            anomalyByKind: acc.anomalyByKind,
          }
        : {}),
      speedSummary: acc.hasAnySpeedSummary
        ? {
            ...(acc.baseItem.speedSummary || {}),
            tokens: acc.speedTokens,
            seconds: +acc.speedSeconds.toFixed(6),
            sampleCount: acc.speedSampleCount,
            excludedCount: acc.speedExcludedCount,
            excludedReasons: acc.speedExcludedReasons,
            avgTokPerSec: rawAvgTps,
          }
        : undefined,
      upstreamModels,
      displayText: acc.displayText,
      displayTitle,
      sourceLabels: acc.sourceLabels,
    };
  });
}

/**
 * 20 色感知均匀色环（无特定模型绑定，兼顾亮/暗背景可读性，彻底消除标准 HSL 绿色/暗红区过度聚集撞色）。
 * 每项为 `[hue, saturationPct, lightnessPct]`。
 */
const PERCEPTUAL_MODEL_COLOR_RING = [
  [217, 82, 53], // Royal Blue
  [14, 80, 52], // Coral / Vermilion
  [162, 74, 41], // Teal / Jade
  [272, 74, 58], // Vivid Violet
  [36, 88, 47], // Rich Amber
  [336, 78, 53], // Rose / Raspberry
  [193, 84, 43], // Cerulean / Cyan
  [138, 66, 41], // Emerald Green
  [246, 74, 60], // Indigo
  [25, 86, 50], // Tangerine Orange
  [306, 70, 52], // Magenta / Orchid
  [177, 76, 39], // Deep Seafoam
  [355, 76, 54], // Crimson Red
  [205, 80, 48], // Ocean Blue
  [45, 88, 44], // Warm Gold
  [288, 68, 55], // Amethyst Purple
  [102, 60, 42], // Leaf Green
  [230, 76, 57], // Cobalt Blue
  [322, 74, 51], // Berry Pink
  [185, 72, 46], // Turquoise
];

/**
 * 提取跨平台、跨语言、同屏三栏（模型排行 / 客户端来源 / 月度统计）严格一致的模型颜色种子字符串。
 *
 * 优先取单模型稳定 `sourceLabels[0]`；若多个外层槽位已在当前显示策略下合并（如 `4-argon`），
 * 则以规范化 `displayText` 为种子，确保跨客户端与跨月份聚合子集不同时依然映射至完全相同的颜色。
 *
 * @param {object|string|null|undefined} model
 * @returns {string}
 */
export function getCanonicalModelColorSeed(model) {
  if (typeof model === 'string') {
    return model.trim().toLowerCase().replace(/\s+/g, ' ');
  }
  if (!model || typeof model !== 'object') return '';
  if (
    Number(model.mergedCount || 0) <= 1 &&
    Array.isArray(model.sourceLabels) &&
    model.sourceLabels.length === 1 &&
    model.sourceLabels[0]
  ) {
    return String(model.sourceLabels[0]).trim().toLowerCase().replace(/\s+/g, ' ');
  }
  const raw =
    model.displayText ||
    model.label ||
    model.modelId ||
    model.baseItem?.modelId ||
    model.shortName ||
    model.name ||
    '';
  return String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
}

function hashModelSeed32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function formatRingSlotHsl(slotIdx, shiftLight = 0) {
  const [hue, sat, light] = PERCEPTUAL_MODEL_COLOR_RING[slotIdx % PERCEPTUAL_MODEL_COLOR_RING.length];
  const clampedLight = Math.min(66, Math.max(34, light + shiftLight));
  return `hsl(${hue} ${sat}% ${clampedLight}%)`;
}

/**
 * 基于模型标识通过 32 位雪崩哈希映射至 20 色感知均匀色环，确保跨电脑同模型同色且无需硬编码颜色表。
 *
 * @param {object|string|null|undefined} seedOrModel
 * @returns {string}
 */
export function resolveDeterministicModelColor(seedOrModel) {
  const seed = getCanonicalModelColorSeed(seedOrModel);
  if (!seed) return 'var(--accent-primary)';
  const h = hashModelSeed32(seed);
  return formatRingSlotHsl(h % PERCEPTUAL_MODEL_COLOR_RING.length);
}

/**
 * 为一组模型构建确定性颜色映射表（双遍固有槽位保护）：
 * 1. 所有无槽位冲突的模型 100% 保持其纯哈希固有色，不受长尾模型增减影响；
 * 2. 仅当同屏两个模型恰好落入同一色环槽位时，按严格字典序以互质步长 `+7` 优先探查未被任何模型占用的空闲槽位。
 *
 * @param {Array<object|string>} [models=[]]
 * @returns {Map<string, string>} `canonicalSeed -> hsl(...)`
 */
export function buildDeterministicModelColorMap(models = []) {
  const ringLen = PERCEPTUAL_MODEL_COLOR_RING.length;
  const uniqueSeeds = Array.from(
    new Set(
      (Array.isArray(models) ? models : [])
        .map((m) => getCanonicalModelColorSeed(m))
        .filter(Boolean)
    )
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const naturalSlotCounts = new Map();
  for (const seed of uniqueSeeds) {
    const nat = hashModelSeed32(seed) % ringLen;
    naturalSlotCounts.set(nat, (naturalSlotCounts.get(nat) || 0) + 1);
  }

  const usedSlots = new Set();
  const colorMap = new Map();

  for (const seed of uniqueSeeds) {
    const h = hashModelSeed32(seed);
    const nat = h % ringLen;
    if (!usedSlots.has(nat)) {
      usedSlots.add(nat);
      colorMap.set(seed, formatRingSlotHsl(nat));
      continue;
    }

    let picked = -1;
    for (let k = 1; k < ringLen; k++) {
      const cand = (nat + k * 7) % ringLen;
      if (!usedSlots.has(cand) && !naturalSlotCounts.has(cand)) {
        picked = cand;
        break;
      }
    }
    if (picked < 0) {
      for (let k = 1; k < ringLen; k++) {
        const cand = (nat + k * 7) % ringLen;
        if (!usedSlots.has(cand)) {
          picked = cand;
          break;
        }
      }
    }

    if (picked >= 0) {
      usedSlots.add(picked);
      colorMap.set(seed, formatRingSlotHsl(picked));
    } else {
      const shift = (h >>> 8) & 1 ? 9 : -8;
      colorMap.set(seed, formatRingSlotHsl(nat, shift));
    }
  }

  return colorMap;
}
