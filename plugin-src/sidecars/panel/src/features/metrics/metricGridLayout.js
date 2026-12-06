/**
 * @fileoverview Grid gaps, placement rectangles and metric presentation sizing.
 */

import { t } from '../../i18n/index.js';
import { METRIC_GRID_COLS as CLIENT_METRIC_GRID_COLS } from '../../../shared/settings-normalization.mjs';

export function extractToneClass(valueClass = '') {
  const m = String(valueClass || '').match(/\b(tone-(?:good|info|warn|danger|muted)|accent-(?:speed|ok))\b/);
  return m ? m[1] : '';
}

export function formatMetricSizeBadge(size) {
  if (size === 'tall') return `${t('settings.str.metricSizeTall')} 2×2`;
  if (size === 'narrow') return `${t('settings.str.metricSizeNarrow')} 1×2`;
  if (size === 'wide') return `${t('settings.str.metricSizeWide')} 2×1`;
  if (size === 'third') return `${t('settings.str.metricSizeThird')} 1/3`;
  return `${t('settings.str.metricSizeSm')} 1×1`;
}

export function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function readMatrixGridGaps(matrixEl, cellEls) {
  let colGap = NaN;
  let rowGap = NaN;
  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : typeof getComputedStyle === 'function'
        ? getComputedStyle
        : null;
  if (getStyle && matrixEl) {
    const cs = getStyle(matrixEl);
    const cg = Number.parseFloat(cs?.columnGap);
    const rg = Number.parseFloat(cs?.rowGap);
    const g = Number.parseFloat(cs?.gap);
    if (Number.isFinite(cg) && cg > 0) colGap = cg;
    else if (Number.isFinite(g) && g > 0) colGap = g;
    if (Number.isFinite(rg) && rg > 0) rowGap = rg;
    else if (Number.isFinite(g) && g > 0) rowGap = g;
  }
  if ((!Number.isFinite(colGap) || !Number.isFinite(rowGap)) && Array.isArray(cellEls) && cellEls.length > 1) {
    const rects = cellEls
      .map((el) => el?.getBoundingClientRect?.())
      .filter((r) => r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0);
    let minHorizGap = Infinity;
    let minVertGap = Infinity;
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = 0; j < rects.length; j += 1) {
        if (i === j) continue;
        const a = rects[i];
        const b = rects[j];
        if (Math.abs(a.top - b.top) < 8 && b.left >= a.right - 0.5) {
          const dg = b.left - a.right;
          if (dg >= 0 && dg < minHorizGap) minHorizGap = dg;
        }
        if (Math.abs(a.left - b.left) < 8 && b.top >= a.bottom - 0.5) {
          const dg = b.top - a.bottom;
          if (dg >= 0 && dg < minVertGap) minVertGap = dg;
        }
      }
    }
    if (!Number.isFinite(colGap) && Number.isFinite(minHorizGap) && minHorizGap < 40) {
      colGap = minHorizGap;
    }
    if (!Number.isFinite(rowGap) && Number.isFinite(minVertGap) && minVertGap < 40) {
      rowGap = minVertGap;
    }
  }
  return {
    colGap: Number.isFinite(colGap) && colGap >= 0 ? colGap : 1,
    rowGap: Number.isFinite(rowGap) && rowGap >= 0 ? rowGap : 1,
  };
}

export function computePlacementPixelRect(placement, layout, matrixRect, colGap, rowGap) {
  const cols = Math.max(1, Number(layout?.gridCols || CLIENT_METRIC_GRID_COLS));
  const rows = Math.max(1, Number(layout?.effectiveRows || 1));
  const colW = Math.max(4, (matrixRect.width - colGap * (cols - 1)) / cols);
  const rowH = Math.max(16, (matrixRect.height - rowGap * (rows - 1)) / rows);
  const left = matrixRect.left + (placement.colStart - 1) * (colW + colGap);
  const top = matrixRect.top + (placement.rowStart - 1) * (rowH + rowGap);
  const width = placement.colSpan * colW + (placement.colSpan - 1) * colGap;
  const height = placement.rowSpan * rowH + (placement.rowSpan - 1) * rowGap;
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    centerX: left + width * 0.5,
    centerY: top + height * 0.5,
  };
}
