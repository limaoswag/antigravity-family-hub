/**
 * @fileoverview Pointer drag sessions, reorder geometry and interaction cleanup.
 */

import { patchClasses } from './domPatch.js';

/**
 * Clamp `value` to `[minVal, maxVal]` with damped rubber-band overshoot at the ends.
 */
export function applyRubberBand(value, minVal, maxVal, maxOvershoot = 24, factor = 0.25) {
  if (value < minVal) {
    const excess = minVal - value;
    return minVal - Math.min(maxOvershoot, excess * factor);
  }
  if (value > maxVal) {
    const excess = value - maxVal;
    return maxVal + Math.min(maxOvershoot, excess * factor);
  }
  return value;
}

/**
 * Return a shallow copy of `sourceItems` with the element at `fromIdx` moved to `toIdx`.
 */
export function buildReorderedItems(sourceItems, fromIdx, toIdx) {
  const next = [...sourceItems];
  if (fromIdx === toIdx) return next;
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

/**
 * Compare two flat slot-key arrays for exact element-by-element equality.
 */
export function areSlotListsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Measure 1D bounding geometry & average gap along 'x' or 'y'.
export function measureLinearMetrics(els, axis = 'x', fallbackSize = 60, fallbackGap = 8) {
  const isX = axis === 'x';
  const metrics = [];
  for (let i = 0; i < els.length; i += 1) {
    const r = els[i]?.getBoundingClientRect?.();
    const sizeVal = isX ? r?.width : r?.height;
    const ok = Boolean(r && Number.isFinite(sizeVal) && sizeVal > 0);
    const size = ok ? sizeVal : fallbackSize;
    const start = ok ? (isX ? r.left : r.top) : i * (fallbackSize + fallbackGap);
    metrics.push({ start, size, end: start + size, center: start + size * 0.5 });
  }
  let gapSum = 0;
  let gapN = 0;
  for (let i = 0; i < metrics.length - 1; i += 1) {
    const g = metrics[i + 1].start - metrics[i].end;
    if (Number.isFinite(g) && g >= 0) {
      gapSum += g;
      gapN += 1;
    }
  }
  return { metrics, gap: gapN > 0 ? gapSum / gapN : fallbackGap };
}

export function setTranslate3d(el, x = 0, y = 0, extra = '') {
  if (!el?.style) return;
  const tx = Math.abs(x) > 0.05 ? x.toFixed(2) : '0';
  const ty = Math.abs(y) > 0.05 ? y.toFixed(2) : '0';
  el.style.transform = `translate3d(${tx}px, ${ty}px, 0)${extra}`;
}

export function computeLinearPermutationLayout(metrics, gap, startIdx, targetIdx) {
  const count = metrics.length;
  const origIndices = Array.from({ length: count }, (_, idx) => idx);
  const perm = buildReorderedItems(origIndices, startIdx, targetIdx);
  let cursor = count > 0 ? metrics[0].start : 0;
  const targetStartByOrig = new Array(count);
  for (let pos = 0; pos < count; pos += 1) {
    const orig = perm[pos];
    targetStartByOrig[orig] = cursor;
    cursor += metrics[orig].size + gap;
  }
  return { perm, targetStartByOrig };
}

export function hitTestLinearCenter(metrics, startIdx, rawDelta) {
  const count = metrics.length;
  if (count <= 1 || !metrics[startIdx]) return startIdx;
  const draggedCenter = metrics[startIdx].center + rawDelta;
  if (rawDelta < 0) {
    for (let i = 0; i < startIdx; i += 1) {
      if (draggedCenter < metrics[i].center) return i;
    }
  } else if (rawDelta > 0) {
    for (let i = count - 1; i > startIdx; i -= 1) {
      if (draggedCenter > metrics[i].center) return i;
    }
  }
  return startIdx;
}

export function findScrollableAncestor(el) {
  let cur = el?.parentNode || null;
  while (cur) {
    if (
      typeof cur.scrollHeight === 'number' &&
      typeof cur.clientHeight === 'number' &&
      cur.scrollHeight > cur.clientHeight + 4
    ) {
      return cur;
    }
    cur = cur.parentNode || null;
  }
  return null;
}

const INTERACTIVE_DRAG_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'LABEL']);
const INTERACTIVE_DRAG_ROLES = new Set(['button', 'combobox', 'listbox', 'option', 'separator', 'switch', 'tab']);

export function isInteractiveDragTarget(target, boundaryEl = null) {
  let cur = target;
  while (cur && cur !== boundaryEl) {
    const tag = String(cur.tagName || '').toUpperCase();
    if (INTERACTIVE_DRAG_TAGS.has(tag)) return true;
    const role = String(cur.getAttribute?.('role') || '').trim().toLowerCase();
    if (INTERACTIVE_DRAG_ROLES.has(role)) return true;
    if (
      cur.classList?.contains?.('custom-select') ||
      cur.classList?.contains?.('select-menu') ||
      cur.classList?.contains?.('select-trigger')
    ) {
      return true;
    }
    cur = cur.parentNode || null;
  }
  return false;
}

export function createDropSettleAnimator(settleClass = 'is-settling', scaleExpr = '') {
  let timer = null;
  let activeEls = [];

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeEls.length > 0) {
      for (const el of activeEls) {
        patchClasses(el, { [settleClass]: false });
        if (el?.style) {
          el.style.transition = '';
          el.style.transform = '';
        }
      }
      activeEls = [];
    }
  }

  function trigger(targetOrList, residualX = 0, residualY = 0) {
    const els = Array.isArray(targetOrList)
      ? targetOrList.filter((el) => el?.style)
      : targetOrList?.style
        ? [targetOrList]
        : [];
    if (els.length === 0) return;
    if (Math.abs(residualX) < 0.5 && Math.abs(residualY) < 0.5) return;
    if (typeof requestAnimationFrame !== 'function') return;
    clear();
    activeEls = els;
    const initialTf = `translate3d(${residualX.toFixed(2)}px, ${residualY.toFixed(2)}px, 0)${scaleExpr}`;
    for (const el of activeEls) {
      el.style.transition = 'none';
      el.style.transform = initialTf;
      patchClasses(el, { [settleClass]: true });
    }
    void activeEls[0].offsetWidth;
    requestAnimationFrame(() => {
      if (activeEls !== els) return;
      for (const el of activeEls) {
        el.style.transition = '';
        el.style.transform = 'translate3d(0px, 0px, 0)';
      }
    });
    timer = setTimeout(() => {
      if (activeEls === els) clear();
    }, 220);
  }

  return { clear, trigger };
}

/**
 * Short-lived post-pointer click suppressor so pointerdown+pointerup tap/drag handlers
 * never double-fire with the browser's trailing synthetic `click` event, while still
 * allowing direct keyboard / synthetic `click` triggers to work cleanly.
 */
export function createClickSuppressor(windowMs = 140) {
  let suppressed = false;
  let timer = null;

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    suppressed = false;
  }

  function arm() {
    clear();
    suppressed = true;
    timer = setTimeout(() => {
      timer = null;
      suppressed = false;
    }, windowMs);
  }

  function consume() {
    if (!suppressed) return false;
    clear();
    return true;
  }

  return { arm, consume, clear };
}

export function startPointerDragSession(
  e,
  {
    threshold = 3,
    immediate = false,
    initialClientX = null,
    initialClientY = null,
    getAutoScrollContainer = null,
    edgeZone = 34,
    onStart = null,
    onMove = null,
    onEnd = null,
  } = {}
) {
  const startX = Number(e?.clientX ?? initialClientX ?? 0);
  const startY = Number(e?.clientY ?? initialClientY ?? 0);
  let lastClientX = Number(initialClientX ?? startX);
  let lastClientY = Number(initialClientY ?? startY);
  let hasMoved = false;
  let finished = false;
  let autoScrollRaf = null;

  function stopAutoScroll() {
    if (autoScrollRaf != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(autoScrollRaf);
    }
    autoScrollRaf = null;
  }

  const docTarget =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function'
      ? document
      : null;
  const winTarget =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : null;

  function cleanupListeners() {
    stopAutoScroll();
    if (docTarget && typeof docTarget.removeEventListener === 'function') {
      docTarget.removeEventListener('pointermove', onPointerMove);
      docTarget.removeEventListener('pointerup', onPointerUp);
      docTarget.removeEventListener('pointercancel', onPointerCancel);
      docTarget.removeEventListener('keydown', onKeyDown);
    }
    if (winTarget && typeof winTarget.removeEventListener === 'function') {
      winTarget.removeEventListener('blur', onPointerCancel);
    }
  }

  function finish(cancelled, silent = false) {
    if (finished) return;
    finished = true;
    cleanupListeners();
    if (!silent) {
      onEnd?.({ moved: hasMoved, cancelled, clientX: lastClientX, clientY: lastClientY });
    }
  }

  function tickAutoScroll() {
    autoScrollRaf = null;
    if (finished || !hasMoved || typeof getAutoScrollContainer !== 'function') return;
    const sc = getAutoScrollContainer();
    const r = sc?.getBoundingClientRect?.();
    if (!r || r.height <= 0) return;
    let step = 0;
    if (lastClientY < r.top + edgeZone) {
      step = -Math.ceil(3 + Math.min(1, (r.top + edgeZone - lastClientY) / edgeZone) * 7);
    } else if (lastClientY > r.bottom - edgeZone) {
      step = Math.ceil(3 + Math.min(1, (lastClientY - (r.bottom - edgeZone)) / edgeZone) * 7);
    }
    if (step !== 0) {
      const prev = sc.scrollTop;
      sc.scrollTop = prev + step;
      if (sc.scrollTop !== prev) {
        onMove?.({ clientX: lastClientX, clientY: lastClientY, startX, startY });
        if (typeof requestAnimationFrame === 'function') {
          autoScrollRaf = requestAnimationFrame(tickAutoScroll);
        }
      }
    }
  }

  function scheduleAutoScrollCheck() {
    if (
      finished ||
      autoScrollRaf != null ||
      typeof getAutoScrollContainer !== 'function' ||
      typeof requestAnimationFrame !== 'function'
    ) {
      return;
    }
    const r = getAutoScrollContainer()?.getBoundingClientRect?.();
    if (!r || r.height <= 0) return;
    if (lastClientY < r.top + edgeZone || lastClientY > r.bottom - edgeZone) {
      autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    }
  }

  function activate(cx, cy) {
    if (onStart?.({ startX, startY, clientX: cx, clientY: cy }) === false) {
      finish(true, true);
      return false;
    }
    hasMoved = true;
    return true;
  }

  function onPointerMove(ev) {
    if (finished) return;
    const cx = Number(ev?.clientX ?? startX);
    const cy = Number(ev?.clientY ?? startY);
    lastClientX = cx;
    lastClientY = cy;
    if (!hasMoved) {
      if (Math.hypot(cx - startX, cy - startY) < threshold) return;
      if (!activate(cx, cy)) return;
    }
    ev?.preventDefault?.();
    onMove?.({ clientX: cx, clientY: cy, startX, startY });
    scheduleAutoScrollCheck();
  }

  function onPointerUp(ev) {
    if (ev?.clientX != null) lastClientX = Number(ev.clientX);
    if (ev?.clientY != null) lastClientY = Number(ev.clientY);
    finish(false);
  }

  function onPointerCancel() {
    finish(true);
  }

  function onKeyDown(ev) {
    if (ev?.key === 'Escape') finish(true);
  }

  if (docTarget) {
    docTarget.addEventListener('pointermove', onPointerMove);
    docTarget.addEventListener('pointerup', onPointerUp);
    docTarget.addEventListener('pointercancel', onPointerCancel);
    docTarget.addEventListener('keydown', onKeyDown);
  }
  if (winTarget) {
    winTarget.addEventListener('blur', onPointerCancel);
  }

  if (immediate) {
    if (activate(lastClientX, lastClientY)) {
      onMove?.({ clientX: lastClientX, clientY: lastClientY, startX, startY });
      scheduleAutoScrollCheck();
    }
  }

  return {
    cancel: (silent = false) => finish(true, silent),
    isMoved: () => hasMoved,
  };
}

export function startLinearDragReorder(
  e,
  {
    axis = 'x',
    items = [],
    startIdx = 0,
    itemEls = [],
    getTargetEls = null,
    containerEl = null,
    fallbackSize = 60,
    fallbackGap = 8,
    fixedGap = null,
    threshold = 3,
    immediate = false,
    initialClientX = null,
    initialClientY = null,
    autoScroll = false,
    edgeZone = 34,
    rubberBandMax = 24,
    rubberBandRatio = 0.25,
    crossMax = 0,
    crossRatio = 0,
    dragScale = '',
    onStart = null,
    onLayout = null,
    onPreview = null,
    onCancel = null,
    onFinish = null,
  } = {}
) {
  const isX = axis === 'x';
  const startItems = [...items];
  const count = startItems.length;
  let targetIdx = startIdx;
  let workingItems = [...startItems];
  let metrics = [];
  let gap = fixedGap ?? fallbackGap;
  let startContainerPos = 0;
  let hasContainerRect = false;
  let lastMain = 0;
  let lastCross = 0;
  let scrollContainer = null;

  function applyTransform(origIdx, main, cross, extra = '') {
    const targets = getTargetEls ? getTargetEls(origIdx) : [itemEls[origIdx]];
    for (const el of targets) {
      setTranslate3d(el, isX ? main : cross, isX ? cross : main, extra);
    }
  }

  function updateSiblings(nextTargetIdx) {
    const layout = computeLinearPermutationLayout(metrics, gap, startIdx, nextTargetIdx);
    for (let orig = 0; orig < count; orig += 1) {
      if (orig !== startIdx) {
        applyTransform(orig, layout.targetStartByOrig[orig] - metrics[orig].start, 0);
      }
    }
    onLayout?.({ ...layout, targetIdx: nextTargetIdx, metrics, gap });
  }

  const session = startPointerDragSession(e, {
    threshold,
    immediate,
    initialClientX,
    initialClientY,
    getAutoScrollContainer: autoScroll ? () => scrollContainer : null,
    edgeZone,
    onStart: () => {
      const measured = measureLinearMetrics(itemEls, axis, fallbackSize, fallbackGap);
      metrics = measured.metrics;
      gap = fixedGap != null ? fixedGap : measured.gap;
      const cr = containerEl?.getBoundingClientRect?.();
      const cSize = isX ? cr?.width : cr?.height;
      hasContainerRect = Boolean(cr && Number.isFinite(cSize) && cSize > 0);
      startContainerPos = hasContainerRect ? (isX ? cr.left : cr.top) : 0;
      if (autoScroll) scrollContainer = findScrollableAncestor(containerEl);
      onStart?.({ metrics, gap });
      updateSiblings(targetIdx);
    },
    onMove: ({ clientX, clientY, startX, startY }) => {
      const cr = hasContainerRect ? containerEl?.getBoundingClientRect?.() : null;
      const cSize = isX ? cr?.width : cr?.height;
      const containerShift = cr && cSize > 0 ? (isX ? cr.left : cr.top) - startContainerPos : 0;
      const rawMain = (isX ? clientX - startX : clientY - startY) - containerShift;
      const rawCross = isX ? clientY - startY : clientX - startX;

      lastMain = applyRubberBand(
        rawMain,
        metrics[0].start - metrics[startIdx].start,
        metrics[count - 1].end - metrics[startIdx].end,
        rubberBandMax,
        rubberBandRatio
      );
      lastCross =
        crossMax > 0 && rawCross !== 0
          ? Math.sign(rawCross) * Math.min(crossMax, Math.abs(rawCross) * crossRatio)
          : 0;
      applyTransform(startIdx, lastMain, lastCross, dragScale);

      const nextTarget = hitTestLinearCenter(metrics, startIdx, rawMain);
      if (nextTarget !== targetIdx) {
        targetIdx = nextTarget;
        workingItems = buildReorderedItems(startItems, startIdx, targetIdx);
        updateSiblings(targetIdx);
        onPreview?.([...workingItems], targetIdx);
      }
    },
    onEnd: ({ moved, cancelled }) => {
      if (cancelled) {
        onCancel?.({ moved, startItems });
        return;
      }
      const targetOffsetMain =
        moved && metrics.length === count
          ? computeLinearPermutationLayout(metrics, gap, startIdx, targetIdx).targetStartByOrig[startIdx] -
            metrics[startIdx].start
          : 0;
      const residualMain = moved ? lastMain - targetOffsetMain : 0;
      const residualCross = moved ? lastCross : 0;
      const finalItems = [...workingItems];
      const changed = moved && !areSlotListsEqual(startItems, finalItems);
      onFinish?.({
        moved,
        changed,
        targetIdx,
        finalItems,
        residualX: isX ? residualMain : residualCross,
        residualY: isX ? residualCross : residualMain,
      });
    },
  });

  return {
    startItems,
    getWorkingItems: () => workingItems,
    isMoved: session.isMoved,
    cancel: session.cancel,
  };
}
