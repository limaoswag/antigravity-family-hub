/**
 * @fileoverview Step anomalies, safety, compaction and timing diagnostics.
 */

import { t } from '../i18n/index.js';
import { formatTokens, getTtftToneClass } from '../core/formatters.js';
import { resolveModelDisplayInfo } from './modelPresentation.js';

const SPEED_REASON_LABELS = {
  __proto__: null,
  incomplete_or_invalid_timing: 'fmt.speedIncomplete',
  canceled: 'fmt.speedCanceled',
  error: 'fmt.speedError',
  interrupted: 'fmt.speedInterrupted',
  compaction_timing_unavailable: 'fmt.speedCompactionTimingUnavailable',
  invalid_output_tokens: 'fmt.speedInvalidOutput',
  inconsistent_timing: 'fmt.speedInconsistent',
  short_timing: 'fmt.speedShort',
  stream_timing_unavailable: 'fmt.speedStreamUnavailable',
  short_stream_timing: 'fmt.speedStreamShort',
  legacy_cache: 'fmt.speedLegacy',
};

export function speedReasonText(reason) {
  const label = SPEED_REASON_LABELS[reason];
  return label ? t(label) : '';
}

export function formatStreamSpeedHoverTip({
  outputTokens = null,
  thinkingTokens = 0,
  streamSec = null,
  bufferedHint = false,
  reason = null,
} = {}) {
  const sec = finiteNonNegativeSec(streamSec);
  const out = Number(outputTokens);
  if (sec !== null && sec > 0 && Number.isFinite(out) && out >= 0 && !reason) {
    const think = Math.max(0, Number(thinkingTokens) || 0);
    const base =
      think > 0
        ? t('fmt.streamTipWithThink', {
            out: formatTokens(out),
            think: formatTokens(think),
            sec: formatTimingDetailSec(sec),
          })
        : t('fmt.streamTipBasic', {
            out: formatTokens(out),
            sec: formatTimingDetailSec(sec),
          });
    return bufferedHint ? `${base} · ${t('fmt.streamTipBuffered')}` : base;
  }
  return speedReasonText(reason);
}

const ANOMALY_KIND_ORDER = Object.freeze([
  'rate_limit',
  'timeout',
  'capacity',
  'disconnect',
  'upstream',
  'model_output',
  'safety',
  'auth_or_model',
  'error',
]);

export function formatAnomalyKindLabel(kind) {
  const k = String(kind || 'error');
  const key = `steps.anomalyKind.${k}`;
  const text = t(key);
  return text === key ? t('steps.anomalyKind.error') : text;
}

export function formatAnomalyTagText(primaryKind, count = 1) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const k = String(primaryKind || 'error');
  if (k === 'capacity' && n === 1) return t('steps.anomalyTag.capacitySingle');
  if (k === 'upstream' && n === 1) return t('steps.anomalyTag.upstreamSingle');
  const key = `steps.anomalyTag.${k}`;
  const formatted = t(key, { n });
  return formatted === key ? t('steps.anomalyTag.error', { n }) : formatted;
}

export function resolveModelAnomalySummary(m) {
  const count = Math.max(0, Number(m?.anomalyCount || 0));
  const steps = Math.max(0, Number(m?.anomalySteps || 0));
  if (count <= 0 && steps <= 0) return null;
  const byKind = m?.anomalyByKind && typeof m.anomalyByKind === 'object' ? m.anomalyByKind : {};
  const entries = Object.entries(byKind)
    .map(([k, v]) => [k, Math.max(0, Number(v || 0))])
    .filter(([, v]) => v > 0)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const pa = ANOMALY_KIND_ORDER.indexOf(a[0]);
      const pb = ANOMALY_KIND_ORDER.indexOf(b[0]);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
    });
  const totalCount = count || entries.reduce((sum, [, v]) => sum + v, 0) || steps;
  const primaryKind = entries.length === 1 ? entries[0][0] : entries.length > 1 ? 'mixed' : 'error';
  const severity =
    Number(m?.anomalyDangerCount || 0) > 0 ||
    entries.some(([k]) => k === 'rate_limit' || k === 'auth_or_model')
      ? 'danger'
      : 'warn';
  return {
    count: totalCount,
    steps: steps || totalCount,
    totalDelaySec: Math.max(0, Number(m?.anomalyTotalDelaySec || 0)),
    primaryKind,
    severity,
    entries,
    tagText: formatAnomalyTagText(primaryKind, totalCount),
  };
}

export function formatStepAnomalyInlineSummary(anomaly) {
  if (!anomaly || !(Number(anomaly.count) > 0)) return '';
  const tag = formatAnomalyTagText(anomaly.primaryKind, anomaly.count);
  const label = formatAnomalyKindLabel(anomaly.primaryKind);
  const delaySec = Number(anomaly.totalDelaySec || 0);
  const delayPart = delaySec > 0 ? ` · ${t('steps.anomalyDelayPart', { sec: delaySec })}` : '';
  return `${tag} · ${label}${delayPart}`;
}

export function buildStepAnomalyDiagnostic(st) {
  const a = st?.anomaly;
  if (!a || !(Number(a.count) > 0)) return null;
  const title = t('steps.anomalyStepTitle', {
    step: Number(st.stepIndex ?? 0),
    count: Number(a.count),
  });
  const delaySec = Number(a.totalDelaySec || 0);
  const sub = delaySec > 0 ? t('steps.anomalyDelayPart', { sec: delaySec }) : '';
  const events = Array.isArray(a.events) ? a.events : [];
  const rows = events.map((ev, idx) => {
    const label = formatAnomalyKindLabel(ev.kind);
    const parts = [`#${ev.attempt || idx + 1} ${label}`];
    if (Number(ev.delaySec) > 0) {
      parts.push(t('steps.anomalyDelayPart', { sec: ev.delaySec }));
    }
    if (ev.terminal) {
      parts.push(t('steps.anomalyTerminalTag'));
    }
    return {
      text: parts.join(' · '),
      detail: ev.message || '',
      danger: Boolean(ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model'),
    };
  });
  return {
    title,
    sub,
    rows,
    hint: '',
    severity: a.severity === 'danger' ? 'danger' : 'warn',
  };
}

export function buildStepCompactionDiagnostic(st, displaySettings = {}) {
  if (!st || typeof st !== 'object') return null;
  const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
  const promptTok =
    Math.max(0, Number(st.inputTokens || 0)) + Math.max(0, Number(st.cacheReadTokens || 0));
  const outTok = Math.max(0, Number(st.outputTokens || 0));
  const title = t('steps.compactionStepTitle', { step: Number(st.stepIndex ?? 0) });
  const rows =
    promptTok > 0 || outTok > 0
      ? [
          {
            text: t('steps.compactionSummaryRow', {
              input: formatTokens(promptTok),
              output: formatTokens(outTok),
            }),
            detail: t('steps.compactionDetailHint'),
            mono: false,
            danger: false,
          },
        ]
      : [
          {
            text: t('steps.compactionDetailHint'),
            detail: '',
            danger: false,
          },
        ];
  return {
    title,
    sub: disp.baseText || '',
    rows,
    hint: '',
    severity: 'compaction',
  };
}

export function buildStepRevertedDiagnostic(st, displaySettings = {}) {
  if (!st || typeof st !== 'object') return null;
  const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
  return {
    title: t('steps.revertedStepTitle', { step: Number(st.stepIndex ?? 0) }),
    sub: disp.baseText || '',
    rows: [
      {
        text: t('steps.revertedDetailHint'),
        detail: '',
        mono: false,
        danger: false,
      },
    ],
    hint: '',
    severity: 'reverted',
  };
}

function formatStepSafetyDuration(rawMs) {
  const ms = Math.max(0, Number(rawMs) || 0);
  if (ms === 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${Number(totalSec.toFixed(1))}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

function formatStepSafetyTriggerRule(rule) {
  const clean = String(rule || '').trim();
  if (!clean) return '';
  if (clean === 'unquoted_shell_operators') return t('steps.safetyRuleShellOps');
  if (clean === 'unknown_command') return t('steps.safetyRuleUnknownCmd');
  if (clean === 'unallowed_subcommand_flag') return t('steps.safetyRuleUnallowedFlag');
  return clean;
}

function extractInlineSafetySignals(text) {
  const src = String(text || '');
  if (!src) return [];
  const out = [];
  const seen = new Set();
  const re = /\b(?:Risk\s+Signal|Signal)\s+([A-Z])\b/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const tag = `Signal ${m[1].toUpperCase()}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
      if (out.length >= 2) break;
    }
  }
  return out;
}

function formatStepSafetyReasonRow(reason, sr) {
  const text = String(reason?.text || '').trim();
  if (!text) return null;
  const kind = String(reason?.kind || 'cleared');
  const tier = reason?.tier === 'heavy' ? 'heavy' : 'light';
  const sev = Math.max(0, Math.min(10, Math.floor(Number(reason?.severity) || 0)));
  const conf = Math.max(0, Math.min(10, Math.floor(Number(reason?.confidence) || 0)));

  let label = t('steps.safetyReasonClearedLabel');
  let value = t('steps.safetyOutcomeCleared');
  let danger = false;

  if (kind === 'triggered' || kind === 'escalated') {
    label =
      kind === 'triggered'
        ? t('steps.safetyReasonTriggeredLabel')
        : t('steps.safetyReasonEscalatedLabel');
    danger = true;
    const inlineSignals = extractInlineSafetySignals(text);
    const signals =
      inlineSignals.length > 0
        ? inlineSignals
        : Array.isArray(sr?.riskSignals)
          ? sr.riskSignals.slice(0, 2)
          : [];
    const meta = [];
    if (signals.length > 0) meta.push(signals.join('/'));
    if (sev > 0 && conf > 0) meta.push(`S${sev}/C${conf}`);
    else if (sev > 0) meta.push(`S${sev}`);
    value =
      meta.length > 0
        ? meta.join(' · ')
        : kind === 'triggered'
          ? t('steps.safetyOutcomeFlagged')
          : t('steps.safetyOutcomeEscalated');
  } else if (kind === 'failed') {
    label =
      tier === 'heavy'
        ? t('steps.safetyReasonHeavyFailedLabel')
        : t('steps.safetyReasonLightFailedLabel');
    danger = true;
    value = /deadline exceeded|timeout/i.test(text)
      ? t('steps.safetyOutcomeTimeout')
      : t('steps.safetyOutcomeError');
  }

  return {
    text: label,
    value,
    detail: text,
    mono: false,
    expanded: true,
    danger,
  };
}

function formatStepSafetyCountsText(sr) {
  const light = Math.max(0, Number(sr?.lightCalls) || 0);
  const heavy = Math.max(0, Number(sr?.heavyCalls) || 0);
  const parts = [];
  if (heavy > 0) parts.push(t('steps.safetyHeavyCount', { count: heavy }));
  if (light > 0) parts.push(t('steps.safetyLightCount', { count: light }));
  return parts.join(' · ');
}

export function hasStepSafetyReview(st, enabled = true) {
  if (enabled !== true) return false;
  const sr = st?.safetyReview;
  return Boolean(sr && (Number(sr.lightCalls) > 0 || Number(sr.heavyCalls) > 0));
}

export function buildStepSafetyReviewDiagnostic(st) {
  if (!hasStepSafetyReview(st, true)) return null;
  const sr = st.safetyReview;
  const isHeavy = sr.tier === 'heavy' || Number(sr.heavyCalls) > 0;
  const stepNum = Number(st.stepIndex ?? 0);
  const blockedMs = Math.max(0, Number(sr.blockedMs) || 0);
  const rows = [
    {
      text: t('steps.safetyBreakdownLabel'),
      value: formatStepSafetyCountsText(sr),
      danger: isHeavy,
    },
  ];
  const models = Array.isArray(sr.models) ? sr.models.filter(Boolean) : [];
  if (models.length === 1) {
    rows.push({
      text: t('steps.safetyModelsLabel'),
      value: models[0],
    });
  } else if (models.length > 1) {
    rows.push({
      text: t('steps.safetyModelsLabel'),
      value: `×${models.length}`,
      detail: models.join(' · '),
      mono: true,
      expanded: true,
    });
  }
  const lowTok = Math.max(0, Number(sr.estInputTokensLower) || 0);
  const highTok = Math.max(0, Number(sr.estInputTokensUpper) || 0);
  if (isHeavy && highTok > 0) {
    rows.push({
      text: t('steps.safetyEstInputLabel'),
      value: `~${formatTokens(lowTok)}–${formatTokens(highTok)}`,
    });
  }
  const lightLowTok = Math.max(0, Number(sr.estLightInputTokensLower) || 0);
  const lightHighTok = Math.max(0, Number(sr.estLightInputTokensUpper) || 0);
  if (lightHighTok > 0) {
    rows.push({
      text: t('steps.safetyEstLightInputLabel'),
      value: `~${formatTokens(lightLowTok)}–${formatTokens(lightHighTok)}`,
    });
  }
  const outLowTok = Math.max(0, Number(sr.estOutputTokensLower) || 0);
  const outHighTok = Math.max(0, Number(sr.estOutputTokensUpper) || 0);
  if (outHighTok > 0) {
    rows.push({
      text: t('steps.safetyEstOutputLabel'),
      value: `~${formatTokens(outLowTok)}–${formatTokens(outHighTok)}`,
    });
  }
  const rules = Array.isArray(sr.triggerRules)
    ? sr.triggerRules.map(formatStepSafetyTriggerRule).filter(Boolean)
    : [];
  if (rules.length > 0) {
    rows.push({
      text: t('steps.safetyTriggerLabel'),
      value: rules.join(' · '),
    });
  }
  const r429 = Math.max(0, Number(sr.rateLimit429Count) || 0);
  const fb = Math.max(0, Number(sr.fallbackCount) || 0);
  if (r429 > 0 || fb > 0) {
    const statusParts = [];
    if (r429 > 0) statusParts.push(`429 ×${r429}`);
    if (fb > 0) statusParts.push(t('steps.safetyFallbackCount', { count: fb }));
    rows.push({
      text: t('steps.safetyThrottleLabel'),
      value: statusParts.join(' · '),
      danger: r429 > 0,
    });
  }
  const reasonRows = Array.isArray(sr.reasons)
    ? sr.reasons.map((r) => formatStepSafetyReasonRow(r, sr)).filter(Boolean)
    : [];
  for (const rRow of reasonRows) {
    rows.push(rRow);
  }
  const hints = [];
  if (reasonRows.length === 0) {
    hints.push(t('steps.safetyNoDetailHint'));
  }
  if (sr.ambiguous) {
    hints.push(t('steps.safetyAmbiguousHint'));
  }
  return {
    title: isHeavy
      ? t('steps.safetyStepHeavyTitle', { step: stepNum })
      : t('steps.safetyStepLightTitle', { step: stepNum }),
    sub: blockedMs > 0 ? t('steps.safetyBlockedSub', { dur: formatStepSafetyDuration(blockedMs) }) : '',
    rows,
    hint: hints.join(' · '),
    severity: isHeavy ? 'danger' : 'warn',
    rich: reasonRows.length > 0,
  };
}

export function buildStepSafetyReviewInlineRow(st) {
  if (!hasStepSafetyReview(st, true)) return null;
  const sr = st.safetyReview;
  const isHeavy = sr.tier === 'heavy' || Number(sr.heavyCalls) > 0;
  const blockedMs = Math.max(0, Number(sr.blockedMs) || 0);
  const countText = formatStepSafetyCountsText(sr);
  const valParts = [countText];
  if (blockedMs > 0) valParts.push(formatStepSafetyDuration(blockedMs));
  const detailParts = [];
  const lowTok = Math.max(0, Number(sr.estInputTokensLower) || 0);
  const highTok = Math.max(0, Number(sr.estInputTokensUpper) || 0);
  if (isHeavy && highTok > 0) {
    detailParts.push(`~${formatTokens(lowTok)}–${formatTokens(highTok)}`);
  }
  const rules = Array.isArray(sr.triggerRules)
    ? sr.triggerRules.map(formatStepSafetyTriggerRule).filter(Boolean)
    : [];
  if (rules.length > 0) detailParts.push(rules.join(' · '));
  const primaryReason = Array.isArray(sr.reasons) ? String(sr.reasons[0]?.text || '').trim() : '';
  if (primaryReason) detailParts.push(primaryReason);
  if (sr.ambiguous) detailParts.push(t('steps.safetyAmbiguousShort'));
  return {
    text: t('steps.safetyInlineLabel'),
    value: valParts.filter(Boolean).join(' · '),
    detail: detailParts.join(' · '),
    mono: false,
    expanded: Boolean(primaryReason),
    danger: isHeavy,
  };
}

function finiteNonNegativeSec(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function formatTimingDetailSec(sec) {
  const num = finiteNonNegativeSec(sec);
  if (num === null) return '—';
  if (num > 0 && num < 0.01) return '<0.01s';
  if (num >= 10) return `${num.toFixed(1)}s`;
  return `${num.toFixed(2)}s`;
}

export function hasStepTimingData(st) {
  if (!st || typeof st !== 'object') return false;
  return (
    finiteNonNegativeSec(st.nativeTtftSec ?? st.ttftSec) !== null ||
    finiteNonNegativeSec(st.totalDurationSec ?? st.streamDurationSec) !== null ||
    finiteNonNegativeSec(st.nativeStreamSec) !== null ||
    finiteNonNegativeSec(st.thinkingDurationSec) !== null
  );
}

export function buildStepTimingDiagnostic(st) {
  if (!st || typeof st !== 'object') return null;
  const ttft = finiteNonNegativeSec(st.nativeTtftSec ?? st.ttftSec);
  const total = finiteNonNegativeSec(st.totalDurationSec ?? st.streamDurationSec);
  const nativeStream = finiteNonNegativeSec(st.nativeStreamSec);
  const think = finiteNonNegativeSec(st.thinkingDurationSec);
  if (ttft === null && total === null && nativeStream === null && think === null) {
    return null;
  }

  const afterTtft =
    nativeStream === null && total !== null && ttft !== null && total >= ttft
      ? +(total - ttft).toFixed(6)
      : null;

  const rows = [];
  if (ttft !== null) {
    let valText = formatTimingDetailSec(ttft);
    if (total !== null && total > 0 && ttft <= total + 0.01) {
      const pct = Math.min(100, Math.max(0, Math.round((ttft / total) * 100)));
      valText = `${valText} (${pct}%)`;
    }
    rows.push({
      text: t('steps.timingTtftLabel'),
      value: valText,
      toneClass: getTtftToneClass(ttft),
    });
  }
  if (nativeStream !== null) {
    rows.push({
      text: t('steps.timingStreamLabel'),
      value: formatTimingDetailSec(nativeStream),
    });
  } else if (afterTtft !== null) {
    rows.push({
      text: t('steps.timingAfterTtftLabel'),
      value: formatTimingDetailSec(afterTtft),
    });
  }
  if (think !== null) {
    rows.push({
      text: t('steps.timingThinkLabel'),
      value: formatTimingDetailSec(think),
    });
  }

  const showTotalInSub = total !== null && rows.length > 0;
  if (total !== null && !showTotalInSub) {
    rows.push({
      text: t('steps.timingTotalLabel'),
      value: formatTimingDetailSec(total),
    });
  }

  const hints = [];
  const streamForToolCheck = nativeStream ?? afterTtft;
  if (
    st.hasToolCalls &&
    streamForToolCheck !== null &&
    streamForToolCheck < 0.5 &&
    ttft !== null &&
    ttft >= 2
  ) {
    hints.push(t('steps.timingToolBufferedHint'));
  }
  const anomalyCount = Math.max(0, Number(st.anomaly?.count || 0));
  if (anomalyCount > 0) {
    const delaySec = Number(st.anomaly?.totalDelaySec || 0);
    hints.push(
      delaySec > 0
        ? t('steps.timingAnomalyDelayHint', { count: anomalyCount, sec: delaySec })
        : t('steps.timingAnomalyHint', { count: anomalyCount })
    );
  }

  return {
    title: t('steps.timingStepTitle', { step: Number(st.stepIndex ?? 0) }),
    sub: showTotalInSub ? t('steps.timingTotalSub', { sec: formatTimingDetailSec(total) }) : '',
    rows,
    hint: hints.join(' · '),
    severity: 'timing',
  };
}

export function buildModelAnomalyDiagnostic(m) {
  const sum = resolveModelAnomalySummary(m);
  if (!sum) return null;
  const title = t('steps.anomalyModelTitle', {
    model: m?.displayText || m?.shortName || m?.label || '—',
    count: sum.count,
  });
  const subParts = [t('steps.anomalyModelSub', { steps: sum.steps })];
  if (sum.totalDelaySec > 0) {
    subParts.push(t('steps.anomalyDelayPart', { sec: sum.totalDelaySec }));
  }
  const rows = sum.entries.map(([k, v]) => ({
    text: t('steps.anomalyModelKindRow', { kind: formatAnomalyKindLabel(k), count: v }),
    detail: '',
    danger: k === 'rate_limit' || k === 'auth_or_model',
  }));
  return {
    title,
    sub: subParts.join(' · '),
    rows,
    hint: t('steps.anomalyModelClickHint'),
    severity: sum.severity,
  };
}

export function sampleSummary(summary) {
  const valid = summary?.sampleCount || 0;
  const excluded = summary?.excludedCount || 0;
  return t('fmt.sampleSteps', { valid, total: valid + excluded });
}
