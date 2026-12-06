/**
 * @fileoverview Step row offsets, virtual windows and subpixel row-height calibration.
 */

const VIRTUAL_OVERSCAN_ROWS = 16;
const VIRTUAL_REFILL_MARGIN = 6;

export function buildRowTops(n, single) {
  const tops = new Float64Array(n + 1);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    tops[i] = acc;
    acc += single;
  }
  tops[n] = acc;
  return { rowTops: tops, totalBodyH: acc };
}

export function findRowIndexAtOffset(rowTops, n, offset) {
  if (n <= 0 || offset <= 0) return 0;
  if (offset >= rowTops[n - 1]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (rowTops[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function calculateStepVirtualWindow({ rowTops, totalBodyH, scrollTop, viewportH, theadH, previous, force = false }) {
  const n = rowTops.length - 1;
  const viewTop = Math.max(0, scrollTop - theadH);
  const viewBottom = viewTop + viewportH;
  const firstVis = findRowIndexAtOffset(rowTops, n, viewTop);
  const lastVis = findRowIndexAtOffset(rowTops, n, viewBottom);

  if (
    !force &&
    previous.sliceStart >= 0 &&
    previous.sliceEnd > previous.sliceStart &&
    previous.sliceEnd <= n
  ) {
    const topSafe =
      previous.sliceStart === 0 || firstVis - previous.sliceStart >= VIRTUAL_REFILL_MARGIN;
    const bottomSafe =
      previous.sliceEnd === n || previous.sliceEnd - 1 - lastVis >= VIRTUAL_REFILL_MARGIN;
    if (topSafe && bottomSafe) {
      return null;
    }
  }

  const startIdx = Math.max(0, firstVis - VIRTUAL_OVERSCAN_ROWS);
  const endIdx = Math.min(n, lastVis + 1 + VIRTUAL_OVERSCAN_ROWS);
  const topSpacerH = +rowTops[startIdx].toFixed(2);
  const bottomSpacerH = +Math.max(0, totalBodyH - rowTops[endIdx]).toFixed(2);

  if (
    !force &&
    startIdx === previous.sliceStart &&
    endIdx === previous.sliceEnd &&
    topSpacerH === previous.topSpacerH &&
    bottomSpacerH === previous.bottomSpacerH
  ) {
    return null;
  }
  return { startIdx, endIdx, topSpacerH, bottomSpacerH };
}
export function measureStepRowHeight(rows, scaleY) {
  let measuredSingle = 0;
  // Measure contiguous run of rows to eliminate single-row subpixel/border-collapse drift.
  let runStartTop = 0;
  let runEndBottom = 0;
  let runCount = 0;
  let bestRunStride = 0;
  let bestRunCount = 0;

  const children = rows;
  for (let i = 0; i < children.length; i++) {
    const tr = children[i];
    if (!tr || tr.classList?.contains('step-vspacer') || tr.classList?.contains('step-vsizer')) {
      runCount = 0;
      continue;
    }
    const rect = tr.getBoundingClientRect?.();
    const rawRectH = Number(rect?.height || 0);
    const hVal = rawRectH > 0 ? rawRectH / scaleY : Number(tr.offsetHeight || 0);
    if (hVal >= 14 && hVal <= 120) {
      if (!measuredSingle) measuredSingle = hVal;
      if (rect && Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom > rect.top) {
        if (runCount === 0) {
          runStartTop = rect.top;
        }
        runEndBottom = rect.bottom;
        runCount += 1;
        if (runCount > bestRunCount && runCount >= 2) {
          const stride = (runEndBottom - runStartTop) / (runCount * scaleY);
          if (stride >= 14 && stride <= 120) {
            bestRunCount = runCount;
            bestRunStride = stride;
          }
        }
      }
    }
    if (bestRunCount >= 12) {
      break;
    }
  }

  if (bestRunStride > 0) {
    measuredSingle = bestRunStride;
  }

  return measuredSingle;
}
