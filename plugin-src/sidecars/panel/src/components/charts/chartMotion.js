/**
 * @fileoverview Shared interactive chart motion & 2D mouse-following tooltip primitives (`chartMotion.js`).
 *
 * Reused across:
 * 1. `TrendAreaChart.js` (ConsumptionView usage trend & heatmap);
 * 2. `SessionLineChart.js` / `ModelFitChart.js` (step line chart & LOESS model fit chart);
 * 3. `AccountQuotaTrendCard.js` (SettingsAccountTab per-account quota trajectory chart).
 *
 * Provides:
 * - GPU-composited 2D pointer-following floating tooltip (`translate3d`) with 4-way collision
 *   avoidance, viewport clipping, cached layout rects, and `150ms` `.is-tracking` arming
 *   synchronized with SVG focus dots (`.trend-hover-dot` / `.sstep-hover-raw-dot`);
 * - Exact CSS `cubic-bezier` solver (`evalCubicBezier`) and `240ms` normalized cubic-Bezier
 *   chain subdivision morphing for single-series and multi-series curves + area fills;
 * - Smooth `240ms` LOESS curve, `95% CI` confidence band, and OLS line morphing;
 * - Next-frame `.is-ready` transition arming for sliding peak badges (`.trend-peak-pill`).
 */

import { patchAttr, patchClasses } from '../../core/domPatch.js';

export const CHART_CURVE_MORPH_MS = 240;

/**
 * Checks whether smooth `requestAnimationFrame` chart animations should run in the current
 * environment (browser runtime with `prefers-reduced-motion` not enabled).
 */
export function canAnimateChartInBrowser() {
  if (
    typeof window === 'undefined' ||
    typeof window.requestAnimationFrame !== 'function' ||
    typeof window.getComputedStyle !== 'function' ||
    typeof performance === 'undefined' ||
    typeof performance.now !== 'function'
  ) {
    return false;
  }
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    return false;
  }
  return true;
}

/**
 * Solves standard CSS `cubic-bezier(x1, y1, x2, y2)` at progress `t` (`0..1`)
 * so JS path morphing, peak-pill gliding, and CSS bar transitions stay in lockstep.
 */
export function evalCubicBezier(x1, y1, x2, y2, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const s = (lo + hi) * 0.5;
    const inv = 1 - s;
    const bx = 3 * inv * inv * s * x1 + 3 * inv * s * s * x2 + s * s * s;
    if (bx < t) lo = s;
    else hi = s;
  }
  const s = (lo + hi) * 0.5;
  const inv = 1 - s;
  return 3 * inv * inv * s * y1 + 3 * inv * s * s * y2 + s * s * s;
}

/**
 * Arms a CSS transition readiness class (e.g. `.is-ready` on `.trend-peak-pill`) on the next
 * animation frame so initial placement snaps cleanly without sliding in from `50%`.
 */
export function createReadyClassArmer(el, readyClass = 'is-ready') {
  let armed = false;
  let rafId = 0;

  function cancel() {
    if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }

  function arm() {
    if (armed) return;
    armed = true;
    if (canAnimateChartInBrowser()) {
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        patchClasses(el, { [readyClass]: true });
      });
    } else {
      patchClasses(el, { [readyClass]: true });
    }
  }

  return { arm, cancel };
}

/**
 * Converts 2D SVG points into a normalized horizontal (`u` in `0..1`) cubic-Bezier chain
 * with horizontal endpoint tangents (`0.42` tension by default, zero vertical overshoot).
 * Supports both uniform slot spacing and arbitrary timestamp/x coordinates via `leftX` + `spanX`.
 *
 * @param {Array<{ x?: number, y: number }>} pts
 * @param {number} bottomY
 * @param {{ leftX?: number, spanX?: number, tension?: number }} [opts]
 */
export function pointsToNormalizedCubicSegs(
  pts,
  bottomY,
  { leftX = 0, spanX = 0, tension = 0.42 } = {}
) {
  const n = Array.isArray(pts) ? pts.length : 0;
  const invT = 1 - tension;
  if (n === 0) {
    return [
      {
        u0: 0,
        y0: bottomY,
        cu1: tension,
        cy1: bottomY,
        cu2: invT,
        cy2: bottomY,
        u3: 1,
        y3: bottomY,
      },
    ];
  }
  if (n === 1) {
    const py = pts[0].y;
    const uMid =
      spanX > 0 && Number.isFinite(pts[0].x)
        ? Math.max(0, Math.min(1, (pts[0].x - leftX) / spanX))
        : 0.5;
    if (Math.abs(py - bottomY) < 0.01) {
      return [
        {
          u0: 0,
          y0: bottomY,
          cu1: tension,
          cy1: bottomY,
          cu2: invT,
          cy2: bottomY,
          u3: 1,
          y3: bottomY,
        },
      ];
    }
    return [
      {
        u0: 0,
        y0: bottomY,
        cu1: uMid * tension,
        cy1: bottomY,
        cu2: uMid * invT,
        cy2: py,
        u3: uMid,
        y3: py,
      },
      {
        u0: uMid,
        y0: py,
        cu1: uMid + (1 - uMid) * tension,
        cy1: py,
        cu2: uMid + (1 - uMid) * invT,
        cy2: bottomY,
        u3: 1,
        y3: bottomY,
      },
    ];
  }

  const useCoordU = spanX > 0 && Number.isFinite(pts[0].x);
  const segs = [];
  let prevU = useCoordU ? Math.max(0, Math.min(1, (pts[0].x - leftX) / spanX)) : 0;
  let prevY = pts[0].y;

  for (let i = 1; i < n; i++) {
    const rawU = useCoordU
      ? Math.max(0, Math.min(1, (pts[i].x - leftX) / spanX))
      : i / (n - 1);
    const u3 = Math.max(prevU, rawU);
    const y3 = pts[i].y;
    if (u3 - prevU <= 1e-6 && i < n - 1 && Math.abs(y3 - prevY) < 0.05) {
      continue;
    }
    const safeU3 = u3 - prevU <= 1e-6 ? Math.min(1, prevU + 1e-5) : u3;
    const du = safeU3 - prevU;
    segs.push({
      u0: prevU,
      y0: prevY,
      cu1: prevU + du * tension,
      cy1: prevY,
      cu2: safeU3 - du * tension,
      cy2: y3,
      u3: safeU3,
      y3,
    });
    prevU = safeU3;
    prevY = y3;
  }

  if (segs.length === 0) {
    return [
      {
        u0: prevU,
        y0: prevY,
        cu1: prevU,
        cy1: prevY,
        cu2: prevU,
        cy2: prevY,
        u3: prevU,
        y3: prevY,
      },
    ];
  }
  return segs;
}

function solveCubicParamForU(seg, targetU) {
  if (targetU <= seg.u0) return 0;
  if (targetU >= seg.u3) return 1;
  let lo = 0;
  let hi = 1;
  for (let it = 0; it < 20; it++) {
    const s = (lo + hi) * 0.5;
    const inv = 1 - s;
    const u =
      inv * inv * inv * seg.u0 +
      3 * inv * inv * s * seg.cu1 +
      3 * inv * s * s * seg.cu2 +
      s * s * s * seg.u3;
    if (u < targetU) lo = s;
    else hi = s;
  }
  return (lo + hi) * 0.5;
}

function splitCubicAt(seg, s) {
  const u01 = seg.u0 + (seg.cu1 - seg.u0) * s;
  const y01 = seg.y0 + (seg.cy1 - seg.y0) * s;
  const u12 = seg.cu1 + (seg.cu2 - seg.cu1) * s;
  const y12 = seg.cy1 + (seg.cy2 - seg.cy1) * s;
  const u23 = seg.cu2 + (seg.u3 - seg.cu2) * s;
  const y23 = seg.cy2 + (seg.y3 - seg.cy2) * s;

  const u012 = u01 + (u12 - u01) * s;
  const y012 = y01 + (y12 - y01) * s;
  const u123 = u12 + (u23 - u12) * s;
  const y123 = y12 + (y23 - y12) * s;

  const u0123 = u012 + (u123 - u012) * s;
  const y0123 = y012 + (y123 - y012) * s;

  return [
    { u0: seg.u0, y0: seg.y0, cu1: u01, cy1: y01, cu2: u012, cy2: y012, u3: u0123, y3: y0123 },
    { u0: u0123, y0: y0123, cu1: u123, cy1: y123, cu2: u23, cy2: y23, u3: seg.u3, y3: seg.y3 },
  ];
}

function extractCubicSubsegment(seg, uStart, uEnd) {
  const s0 = solveCubicParamForU(seg, uStart);
  const s1 = solveCubicParamForU(seg, uEnd);
  if (s0 <= 1e-7 && s1 >= 1 - 1e-7) return { ...seg };
  const [, right] = s0 <= 1e-7 ? [null, seg] : splitCubicAt(seg, s0);
  const remSpan = 1 - s0;
  const localS1 = remSpan > 1e-9 ? Math.min(1, Math.max(0, (s1 - s0) / remSpan)) : 1;
  const [sub] = localS1 >= 1 - 1e-7 ? [right] : splitCubicAt(right, localS1);
  sub.u0 = uStart;
  sub.u3 = uEnd;
  return sub;
}

/**
 * Aligns two cubic-Bezier chains (`fromSegs` and `toSegs`, even when their horizontal `[uStart, uEnd]`
 * spans differ) onto a shared normalized `[0..1]` knot partition so every segment pair interpolates
 * smoothly without endpoint snapping.
 */
function alignCubicChainsForMorph(fromSegs, toSegs) {
  const fStart = fromSegs[0].u0;
  const fEnd = fromSegs[fromSegs.length - 1].u3;
  const fSpan = fEnd - fStart;

  const tStart = toSegs[0].u0;
  const tEnd = toSegs[toSegs.length - 1].u3;
  const tSpan = tEnd - tStart;

  const rawTau = [0, 1];
  const pushChainKnots = (segs, start, span) => {
    if (!(span > 1e-6)) return;
    for (let i = 0; i < segs.length; i++) {
      rawTau.push(Math.max(0, Math.min(1, (segs[i].u0 - start) / span)));
      rawTau.push(Math.max(0, Math.min(1, (segs[i].u3 - start) / span)));
    }
  };
  pushChainKnots(toSegs, tStart, tSpan);
  pushChainKnots(fromSegs, fStart, fSpan);

  rawTau.sort((a, b) => a - b);
  const tauKnots = [0];
  for (let i = 1; i < rawTau.length; i++) {
    if (rawTau[i] - tauKnots[tauKnots.length - 1] > 1e-5) {
      tauKnots.push(rawTau[i]);
    }
  }
  if (tauKnots.length === 1) tauKnots.push(1);
  else tauKnots[tauKnots.length - 1] = 1;

  const subdivideOnTau = (segs, start, span) => {
    const out = new Array(tauKnots.length - 1);
    let j = 0;
    for (let k = 0; k < tauKnots.length - 1; k++) {
      const ta = tauKnots[k];
      const tb = tauKnots[k + 1];
      if (!(span > 1e-6)) {
        const s0 = segs[0];
        out[k] = {
          u0: start,
          y0: s0.y0,
          cu1: start,
          cy1: s0.y0,
          cu2: start,
          cy2: s0.y3,
          u3: start,
          y3: s0.y3,
        };
        continue;
      }
      const ua = start + ta * span;
      const ub = start + tb * span;
      const umid = (ua + ub) * 0.5;
      while (j < segs.length - 1 && segs[j].u3 < umid) j++;
      out[k] = extractCubicSubsegment(segs[j], ua, ub);
    }
    return out;
  };

  return {
    alignedFrom: subdivideOnTau(fromSegs, fStart, fSpan),
    alignedTo: subdivideOnTau(toSegs, tStart, tSpan),
  };
}

export function buildPathFromNormalizedSegs(segs, leftX, spanX) {
  const xAt = (u) => (leftX + u * spanX).toFixed(1);
  let d = `M ${xAt(segs[0].u0)} ${segs[0].y0.toFixed(1)}`;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    d += ` C ${xAt(s.cu1)} ${s.cy1.toFixed(1)}, ${xAt(s.cu2)} ${s.cy2.toFixed(1)}, ${xAt(s.u3)} ${s.y3.toFixed(1)}`;
  }
  return d;
}

/**
 * Single-series cubic-Bezier curve + area fill morph controller (used by `TrendAreaChart` and
 * single-series `SessionStepCharts`).
 */
export function createCubicCurveMorphController({ durationMs = CHART_CURVE_MORPH_MS } = {}) {
  let morphRafId = 0;
  let committedSegs = [];
  let liveMorphSegs = null;
  let hasRenderedOnce = false;

  function cancel() {
    if (
      morphRafId &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(morphRafId);
    }
    morphRafId = 0;
  }

  function reset() {
    cancel();
    committedSegs = [];
    liveMorphSegs = null;
    hasRenderedOnce = false;
  }

  function getCurrentSegs() {
    const src = liveMorphSegs || committedSegs;
    return hasRenderedOnce && src.length > 0 ? src.map((s) => ({ ...s })) : [];
  }

  function seedSegs(segs) {
    cancel();
    if (Array.isArray(segs) && segs.length > 0) {
      committedSegs = segs.map((s) => ({ ...s }));
      liveMorphSegs = null;
      hasRenderedOnce = true;
    }
  }

  function morphTo({
    nextSegs,
    leftX,
    spanX,
    bottomY,
    linePath,
    areaPath = null,
    finalLineD,
    finalAreaD = '',
    skipMorph = false,
  }) {
    const prevSegs = liveMorphSegs || committedSegs;
    committedSegs = nextSegs;

    if (
      skipMorph ||
      !hasRenderedOnce ||
      !canAnimateChartInBrowser() ||
      prevSegs.length === 0 ||
      nextSegs.length === 0
    ) {
      hasRenderedOnce = true;
      cancel();
      liveMorphSegs = null;
      patchAttr(linePath, 'd', finalLineD);
      if (areaPath) patchAttr(areaPath, 'd', finalAreaD);
      return;
    }
    hasRenderedOnce = true;
    cancel();

    const { alignedFrom, alignedTo } = alignCubicChainsForMorph(prevSegs, nextSegs);
    const segCount = alignedTo.length;
    let maxDelta = 0;
    for (let i = 0; i < segCount; i++) {
      const a = alignedFrom[i];
      const b = alignedTo[i];
      maxDelta = Math.max(
        maxDelta,
        Math.abs(b.y0 - a.y0),
        Math.abs(b.cy1 - a.cy1),
        Math.abs(b.cy2 - a.cy2),
        Math.abs(b.y3 - a.y3),
        Math.abs(b.u0 - a.u0) * spanX,
        Math.abs(b.u3 - a.u3) * spanX
      );
    }

    if (maxDelta < 0.25) {
      liveMorphSegs = null;
      patchAttr(linePath, 'd', finalLineD);
      if (areaPath) patchAttr(areaPath, 'd', finalAreaD);
      return;
    }

    const activeLive = alignedFrom.map((s) => ({ ...s }));
    liveMorphSegs = activeLive;
    const initialLineD = buildPathFromNormalizedSegs(activeLive, leftX, spanX);
    patchAttr(linePath, 'd', initialLineD);
    if (areaPath) {
      if (finalAreaD) {
        const firstX = (leftX + activeLive[0].u0 * spanX).toFixed(1);
        const lastX = (leftX + activeLive[segCount - 1].u3 * spanX).toFixed(1);
        patchAttr(areaPath, 'd', `${initialLineD} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`);
      } else {
        patchAttr(areaPath, 'd', '');
      }
    }
    const startTs = performance.now();

    const step = (nowTs) => {
      const elapsed = Math.max(0, nowTs - startTs);
      const rawT = Math.min(1, elapsed / durationMs);
      if (rawT >= 1) {
        morphRafId = 0;
        liveMorphSegs = null;
        patchAttr(linePath, 'd', finalLineD);
        if (areaPath) patchAttr(areaPath, 'd', finalAreaD);
        return;
      }
      const ease = evalCubicBezier(0.22, 1, 0.36, 1, rawT);
      for (let i = 0; i < segCount; i++) {
        const a = alignedFrom[i];
        const b = alignedTo[i];
        const cur = activeLive[i];
        cur.u0 = a.u0 + (b.u0 - a.u0) * ease;
        cur.y0 = a.y0 + (b.y0 - a.y0) * ease;
        cur.cu1 = a.cu1 + (b.cu1 - a.cu1) * ease;
        cur.cy1 = a.cy1 + (b.cy1 - a.cy1) * ease;
        cur.cu2 = a.cu2 + (b.cu2 - a.cu2) * ease;
        cur.cy2 = a.cy2 + (b.cy2 - a.cy2) * ease;
        cur.u3 = a.u3 + (b.u3 - a.u3) * ease;
        cur.y3 = a.y3 + (b.y3 - a.y3) * ease;
      }
      const morphLineD = buildPathFromNormalizedSegs(activeLive, leftX, spanX);
      patchAttr(linePath, 'd', morphLineD);
      if (areaPath) {
        const firstX = (leftX + activeLive[0].u0 * spanX).toFixed(1);
        const lastX = (leftX + activeLive[segCount - 1].u3 * spanX).toFixed(1);
        patchAttr(areaPath, 'd', `${morphLineD} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`);
      }
      morphRafId = window.requestAnimationFrame(step);
    };

    morphRafId = window.requestAnimationFrame(step);
  }

  return { morphTo, cancel, reset, getCurrentSegs, seedSegs };
}

/**
 * Coalesced multi-series cubic-Bezier curve, area fill, and endpoint dot morph controller
 * (used by `AccountQuotaTrendCard` and multi-model `SessionStepCharts`).
 */
export function createMultiSeriesCurveMorphController({ durationMs = CHART_CURVE_MORPH_MS } = {}) {
  let morphRafId = 0;
  let hasRenderedOnce = false;
  const stateByKey = new Map();

  function cancel() {
    if (
      morphRafId &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(morphRafId);
    }
    morphRafId = 0;
  }

  function reset() {
    cancel();
    hasRenderedOnce = false;
    stateByKey.clear();
  }

  function getSeriesSegs(key) {
    const rec = stateByKey.get(key);
    const src = rec ? rec.liveSegs || rec.committedSegs : null;
    return src && src.length > 0 ? src.map((s) => ({ ...s })) : null;
  }

  function getFirstSegs() {
    for (const rec of stateByKey.values()) {
      const src = rec.liveSegs || rec.committedSegs;
      if (src && src.length > 0) return src.map((s) => ({ ...s }));
    }
    return null;
  }

  function seedSeries(key, segs) {
    if (!key || !Array.isArray(segs) || segs.length === 0) return;
    stateByKey.set(key, {
      committedSegs: segs.map((s) => ({ ...s })),
      liveSegs: null,
      endX: NaN,
      endY: NaN,
    });
    hasRenderedOnce = true;
  }

  function morphSeries({
    items,
    leftX,
    spanX,
    bottomY,
    skipMorph = false,
    allowBaselineEntry = false,
  }) {
    cancel();
    const canAnim = !skipMorph && canAnimateChartInBrowser();
    const wasRenderedBefore = hasRenderedOnce;
    hasRenderedOnce = items.length > 0;
    const activeSet = new Set();
    const jobs = [];

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      activeSet.add(it.key);
      const prevEntry = stateByKey.get(it.key);
      let prevSegs = prevEntry ? prevEntry.liveSegs || prevEntry.committedSegs : null;
      if (
        (!prevSegs || prevSegs.length === 0) &&
        canAnim &&
        allowBaselineEntry &&
        wasRenderedBefore &&
        it.nextSegs.length > 0 &&
        Number.isFinite(bottomY)
      ) {
        prevSegs = it.nextSegs.map((s) => ({
          u0: s.u0,
          y0: bottomY,
          cu1: s.cu1,
          cy1: bottomY,
          cu2: s.cu2,
          cy2: bottomY,
          u3: s.u3,
          y3: bottomY,
        }));
      }

      if (!canAnim || !prevSegs || prevSegs.length === 0 || it.nextSegs.length === 0) {
        stateByKey.set(it.key, {
          committedSegs: it.nextSegs,
          liveSegs: null,
          endX: it.endX,
          endY: it.endY,
        });
        patchAttr(it.lineEl, 'd', it.finalLineD);
        if (it.areaEl) patchAttr(it.areaEl, 'd', it.finalAreaD || '');
        if (it.endDotEl && Number.isFinite(it.endX) && Number.isFinite(it.endY)) {
          patchAttr(it.endDotEl, 'cx', it.endX.toFixed(1));
          patchAttr(it.endDotEl, 'cy', it.endY.toFixed(1));
        }
        continue;
      }

      const { alignedFrom, alignedTo } = alignCubicChainsForMorph(prevSegs, it.nextSegs);
      const segCount = alignedTo.length;
      let maxDelta = 0;
      for (let i = 0; i < segCount; i++) {
        const a = alignedFrom[i];
        const b = alignedTo[i];
        maxDelta = Math.max(
          maxDelta,
          Math.abs(b.y0 - a.y0),
          Math.abs(b.cy1 - a.cy1),
          Math.abs(b.cy2 - a.cy2),
          Math.abs(b.y3 - a.y3),
          Math.abs(b.u0 - a.u0) * spanX,
          Math.abs(b.u3 - a.u3) * spanX
        );
      }

      if (maxDelta < 0.25) {
        stateByKey.set(it.key, {
          committedSegs: it.nextSegs,
          liveSegs: null,
          endX: it.endX,
          endY: it.endY,
        });
        patchAttr(it.lineEl, 'd', it.finalLineD);
        if (it.areaEl) patchAttr(it.areaEl, 'd', it.finalAreaD || '');
        if (it.endDotEl && Number.isFinite(it.endX) && Number.isFinite(it.endY)) {
          patchAttr(it.endDotEl, 'cx', it.endX.toFixed(1));
          patchAttr(it.endDotEl, 'cy', it.endY.toFixed(1));
        }
        continue;
      }

      const activeLive = alignedFrom.map((s) => ({ ...s }));
      const fromEndX = Number.isFinite(prevEntry?.endX)
        ? prevEntry.endX
        : leftX + alignedFrom[segCount - 1].u3 * spanX;
      const fromEndY = Number.isFinite(prevEntry?.endY)
        ? prevEntry.endY
        : alignedFrom[segCount - 1].y3;
      const stateRec = {
        committedSegs: it.nextSegs,
        liveSegs: activeLive,
        endX: fromEndX,
        endY: fromEndY,
      };
      stateByKey.set(it.key, stateRec);
      const initLineD = buildPathFromNormalizedSegs(activeLive, leftX, spanX);
      patchAttr(it.lineEl, 'd', initLineD);
      if (it.areaEl) {
        if (it.finalAreaD) {
          const firstX = (leftX + activeLive[0].u0 * spanX).toFixed(1);
          const lastX = (leftX + activeLive[segCount - 1].u3 * spanX).toFixed(1);
          patchAttr(it.areaEl, 'd', `${initLineD} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`);
        } else {
          patchAttr(it.areaEl, 'd', '');
        }
      }
      jobs.push({
        it,
        alignedFrom,
        alignedTo,
        activeLive,
        segCount,
        fromEndX,
        fromEndY,
        stateRec,
      });
    }

    for (const k of Array.from(stateByKey.keys())) {
      if (!activeSet.has(k)) stateByKey.delete(k);
    }

    if (jobs.length === 0) return;

    const startTs = performance.now();
    const step = (nowTs) => {
      const elapsed = Math.max(0, nowTs - startTs);
      const rawT = Math.min(1, elapsed / durationMs);
      if (rawT >= 1) {
        morphRafId = 0;
        for (let j = 0; j < jobs.length; j++) {
          const jb = jobs[j];
          jb.stateRec.liveSegs = null;
          jb.stateRec.endX = jb.it.endX;
          jb.stateRec.endY = jb.it.endY;
          patchAttr(jb.it.lineEl, 'd', jb.it.finalLineD);
          if (jb.it.areaEl) patchAttr(jb.it.areaEl, 'd', jb.it.finalAreaD || '');
          if (jb.it.endDotEl && Number.isFinite(jb.it.endX) && Number.isFinite(jb.it.endY)) {
            patchAttr(jb.it.endDotEl, 'cx', jb.it.endX.toFixed(1));
            patchAttr(jb.it.endDotEl, 'cy', jb.it.endY.toFixed(1));
          }
        }
        return;
      }

      const ease = evalCubicBezier(0.22, 1, 0.36, 1, rawT);
      for (let j = 0; j < jobs.length; j++) {
        const jb = jobs[j];
        const { alignedFrom, alignedTo, activeLive, segCount, it } = jb;
        for (let i = 0; i < segCount; i++) {
          const a = alignedFrom[i];
          const b = alignedTo[i];
          const cur = activeLive[i];
          cur.u0 = a.u0 + (b.u0 - a.u0) * ease;
          cur.y0 = a.y0 + (b.y0 - a.y0) * ease;
          cur.cu1 = a.cu1 + (b.cu1 - a.cu1) * ease;
          cur.cy1 = a.cy1 + (b.cy1 - a.cy1) * ease;
          cur.cu2 = a.cu2 + (b.cu2 - a.cu2) * ease;
          cur.cy2 = a.cy2 + (b.cy2 - a.cy2) * ease;
          cur.u3 = a.u3 + (b.u3 - a.u3) * ease;
          cur.y3 = a.y3 + (b.y3 - a.y3) * ease;
        }
        const morphLineD = buildPathFromNormalizedSegs(activeLive, leftX, spanX);
        patchAttr(it.lineEl, 'd', morphLineD);
        if (it.areaEl && it.finalAreaD) {
          const firstX = (leftX + activeLive[0].u0 * spanX).toFixed(1);
          const lastX = (leftX + activeLive[segCount - 1].u3 * spanX).toFixed(1);
          patchAttr(it.areaEl, 'd', `${morphLineD} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`);
        }
        if (it.endDotEl && Number.isFinite(it.endX) && Number.isFinite(it.endY)) {
          const cx = jb.fromEndX + (it.endX - jb.fromEndX) * ease;
          const cy = jb.fromEndY + (it.endY - jb.fromEndY) * ease;
          jb.stateRec.endX = cx;
          jb.stateRec.endY = cy;
          patchAttr(it.endDotEl, 'cx', cx.toFixed(1));
          patchAttr(it.endDotEl, 'cy', cy.toFixed(1));
        }
      }
      morphRafId = window.requestAnimationFrame(step);
    };

    morphRafId = window.requestAnimationFrame(step);
  }

  return { morphSeries, cancel, reset, getSeriesSegs, getFirstSegs, seedSeries };
}

function buildGridFitPolylineD(grid) {
  if (!grid.length) return '';
  let d = `M ${grid[0].x.toFixed(1)} ${grid[0].fitY.toFixed(1)}`;
  for (let i = 1; i < grid.length; i++) {
    d += ` L ${grid[i].x.toFixed(1)} ${grid[i].fitY.toFixed(1)}`;
  }
  return d;
}

function buildGridCiBandD(grid) {
  if (grid.length < 2) return '';
  let d = `M ${grid[0].x.toFixed(1)} ${grid[0].highY.toFixed(1)}`;
  for (let i = 1; i < grid.length; i++) {
    d += ` L ${grid[i].x.toFixed(1)} ${grid[i].highY.toFixed(1)}`;
  }
  for (let i = grid.length - 1; i >= 0; i--) {
    d += ` L ${grid[i].x.toFixed(1)} ${grid[i].lowY.toFixed(1)}`;
  }
  return `${d} Z`;
}

function resampleFitGridToTargetXs(sourceGrid, targetGrid) {
  if (!Array.isArray(sourceGrid) || sourceGrid.length === 0) return null;
  const sLen = sourceGrid.length;
  const sFirst = sourceGrid[0];
  const sLast = sourceGrid[sLen - 1];
  let j = 0;
  return targetGrid.map((tg) => {
    const x = tg.x;
    if (sLen === 1 || x <= sFirst.x) {
      return { x, fitY: sFirst.fitY, lowY: sFirst.lowY, highY: sFirst.highY };
    }
    if (x >= sLast.x) {
      return { x, fitY: sLast.fitY, lowY: sLast.lowY, highY: sLast.highY };
    }
    while (j < sLen - 2 && sourceGrid[j + 1].x < x) j += 1;
    const a = sourceGrid[j];
    const b = sourceGrid[j + 1];
    const span = b.x - a.x;
    const r = span > 1e-6 ? Math.max(0, Math.min(1, (x - a.x) / span)) : 0;
    return {
      x,
      fitY: a.fitY + (b.fitY - a.fitY) * r,
      lowY: a.lowY + (b.lowY - a.lowY) * r,
      highY: a.highY + (b.highY - a.highY) * r,
    };
  });
}

/**
 * Smoothly morphs LOESS fit polylines, `95% CI` confidence bands, and optional OLS lines
 * across metric/model switches in `createModelFitChart`.
 */
export function createFitGridMorphController({ durationMs = CHART_CURVE_MORPH_MS } = {}) {
  let morphRafId = 0;
  let hasRenderedOnce = false;
  const stateByKey = new Map();

  function cancel() {
    if (
      morphRafId &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(morphRafId);
    }
    morphRafId = 0;
  }

  function reset() {
    cancel();
    hasRenderedOnce = false;
    stateByKey.clear();
  }

  function getGrid(key) {
    const rec = stateByKey.get(key);
    const src = rec ? rec.liveGrid || rec.committedGrid : null;
    return src && src.length > 0 ? src.map((g) => ({ ...g })) : null;
  }

  function getFirstGrid() {
    for (const rec of stateByKey.values()) {
      const src = rec.liveGrid || rec.committedGrid;
      if (src && src.length > 0) return src.map((g) => ({ ...g }));
    }
    return null;
  }

  function seedGrid(key, gridPts) {
    if (!key || !Array.isArray(gridPts) || gridPts.length === 0) return;
    stateByKey.set(key, {
      committedGrid: gridPts.map((g) => ({ ...g })),
      liveGrid: null,
      ols: null,
    });
    hasRenderedOnce = true;
  }

  function morphFits({ items, skipMorph = false, allowBaselineEntry = false, bottomY = NaN }) {
    cancel();
    const canAnim = !skipMorph && canAnimateChartInBrowser();
    const wasRenderedBefore = hasRenderedOnce;
    hasRenderedOnce = items.length > 0;
    const activeSet = new Set();
    const jobs = [];

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      activeSet.add(it.key);
      const prevEntry = stateByKey.get(it.key);
      const rawPrevGrid = prevEntry ? prevEntry.liveGrid || prevEntry.committedGrid : null;
      let prevGrid =
        rawPrevGrid && rawPrevGrid.length > 0 && it.gridPts.length >= 2
          ? rawPrevGrid.length === it.gridPts.length &&
            Math.abs(rawPrevGrid[0].x - it.gridPts[0].x) < 0.5 &&
            Math.abs(
              rawPrevGrid[rawPrevGrid.length - 1].x - it.gridPts[it.gridPts.length - 1].x
            ) < 0.5
            ? rawPrevGrid
            : resampleFitGridToTargetXs(rawPrevGrid, it.gridPts)
          : null;
      if (
        !prevGrid &&
        canAnim &&
        allowBaselineEntry &&
        wasRenderedBefore &&
        it.gridPts.length >= 2 &&
        Number.isFinite(bottomY)
      ) {
        prevGrid = it.gridPts.map((g) => ({
          x: g.x,
          fitY: bottomY,
          lowY: bottomY,
          highY: bottomY,
        }));
      }

      if (
        !canAnim ||
        !prevGrid ||
        prevGrid.length !== it.gridPts.length ||
        it.gridPts.length < 2
      ) {
        stateByKey.set(it.key, {
          committedGrid: it.gridPts,
          liveGrid: null,
          ols: it.olsCoords || null,
        });
        patchAttr(it.curveEl, 'd', it.finalCurveD);
        if (it.bandEl) patchAttr(it.bandEl, 'd', it.finalBandD || '');
        if (it.olsEl && it.olsCoords) {
          patchAttr(it.olsEl, 'x1', it.olsCoords.x1.toFixed(1));
          patchAttr(it.olsEl, 'y1', it.olsCoords.y1.toFixed(1));
          patchAttr(it.olsEl, 'x2', it.olsCoords.x2.toFixed(1));
          patchAttr(it.olsEl, 'y2', it.olsCoords.y2.toFixed(1));
        }
        continue;
      }

      let maxDelta = 0;
      for (let i = 0; i < it.gridPts.length; i++) {
        const a = prevGrid[i];
        const b = it.gridPts[i];
        maxDelta = Math.max(
          maxDelta,
          Math.abs(b.fitY - a.fitY),
          Math.abs(b.highY - a.highY),
          Math.abs(b.lowY - a.lowY),
          Math.abs(b.x - a.x)
        );
      }
      if (maxDelta < 0.25) {
        stateByKey.set(it.key, {
          committedGrid: it.gridPts,
          liveGrid: null,
          ols: it.olsCoords || null,
        });
        patchAttr(it.curveEl, 'd', it.finalCurveD);
        if (it.bandEl) patchAttr(it.bandEl, 'd', it.finalBandD || '');
        if (it.olsEl && it.olsCoords) {
          patchAttr(it.olsEl, 'x1', it.olsCoords.x1.toFixed(1));
          patchAttr(it.olsEl, 'y1', it.olsCoords.y1.toFixed(1));
          patchAttr(it.olsEl, 'x2', it.olsCoords.x2.toFixed(1));
          patchAttr(it.olsEl, 'y2', it.olsCoords.y2.toFixed(1));
        }
        continue;
      }

      const activeLive = prevGrid.map((g) => ({ ...g }));
      const fromOls = prevEntry?.ols || it.olsCoords || null;
      const stateRec = {
        committedGrid: it.gridPts,
        liveGrid: activeLive,
        ols: fromOls ? { ...fromOls } : null,
      };
      stateByKey.set(it.key, stateRec);
      patchAttr(it.curveEl, 'd', buildGridFitPolylineD(activeLive));
      if (it.bandEl) {
        patchAttr(it.bandEl, 'd', it.finalBandD ? buildGridCiBandD(activeLive) : '');
      }
      if (it.olsEl && fromOls) {
        patchAttr(it.olsEl, 'x1', fromOls.x1.toFixed(1));
        patchAttr(it.olsEl, 'y1', fromOls.y1.toFixed(1));
        patchAttr(it.olsEl, 'x2', fromOls.x2.toFixed(1));
        patchAttr(it.olsEl, 'y2', fromOls.y2.toFixed(1));
      }
      jobs.push({ it, fromGrid: prevGrid, activeLive, fromOls, stateRec });
    }

    for (const k of Array.from(stateByKey.keys())) {
      if (!activeSet.has(k)) stateByKey.delete(k);
    }

    if (jobs.length === 0) return;

    const startTs = performance.now();
    const step = (nowTs) => {
      const elapsed = Math.max(0, nowTs - startTs);
      const rawT = Math.min(1, elapsed / durationMs);
      if (rawT >= 1) {
        morphRafId = 0;
        for (let j = 0; j < jobs.length; j++) {
          const jb = jobs[j];
          jb.stateRec.liveGrid = null;
          jb.stateRec.ols = jb.it.olsCoords || null;
          patchAttr(jb.it.curveEl, 'd', jb.it.finalCurveD);
          if (jb.it.bandEl) patchAttr(jb.it.bandEl, 'd', jb.it.finalBandD || '');
          if (jb.it.olsEl && jb.it.olsCoords) {
            patchAttr(jb.it.olsEl, 'x1', jb.it.olsCoords.x1.toFixed(1));
            patchAttr(jb.it.olsEl, 'y1', jb.it.olsCoords.y1.toFixed(1));
            patchAttr(jb.it.olsEl, 'x2', jb.it.olsCoords.x2.toFixed(1));
            patchAttr(jb.it.olsEl, 'y2', jb.it.olsCoords.y2.toFixed(1));
          }
        }
        return;
      }

      const ease = evalCubicBezier(0.22, 1, 0.36, 1, rawT);
      for (let j = 0; j < jobs.length; j++) {
        const jb = jobs[j];
        const { fromGrid, activeLive, it } = jb;
        for (let i = 0; i < activeLive.length; i++) {
          const a = fromGrid[i];
          const b = it.gridPts[i];
          const cur = activeLive[i];
          cur.x = a.x + (b.x - a.x) * ease;
          cur.fitY = a.fitY + (b.fitY - a.fitY) * ease;
          cur.highY = a.highY + (b.highY - a.highY) * ease;
          cur.lowY = a.lowY + (b.lowY - a.lowY) * ease;
        }
        patchAttr(it.curveEl, 'd', buildGridFitPolylineD(activeLive));
        if (it.bandEl && it.finalBandD) {
          patchAttr(it.bandEl, 'd', buildGridCiBandD(activeLive));
        }
        if (it.olsEl && it.olsCoords && jb.fromOls) {
          const ox1 = jb.fromOls.x1 + (it.olsCoords.x1 - jb.fromOls.x1) * ease;
          const oy1 = jb.fromOls.y1 + (it.olsCoords.y1 - jb.fromOls.y1) * ease;
          const ox2 = jb.fromOls.x2 + (it.olsCoords.x2 - jb.fromOls.x2) * ease;
          const oy2 = jb.fromOls.y2 + (it.olsCoords.y2 - jb.fromOls.y2) * ease;
          jb.stateRec.ols = { x1: ox1, y1: oy1, x2: ox2, y2: oy2 };
          patchAttr(it.olsEl, 'x1', ox1.toFixed(1));
          patchAttr(it.olsEl, 'y1', oy1.toFixed(1));
          patchAttr(it.olsEl, 'x2', ox2.toFixed(1));
          patchAttr(it.olsEl, 'y2', oy2.toFixed(1));
        }
      }
      morphRafId = window.requestAnimationFrame(step);
    };

    morphRafId = window.requestAnimationFrame(step);
  }

  return { morphFits, cancel, reset, getGrid, getFirstGrid, seedGrid };
}
