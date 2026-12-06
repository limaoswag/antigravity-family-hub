/**
 * @fileoverview Shared Shadow DOM-safe floating hover popover primitive (`HoverPopover.js`).
 * Supports both lightweight pointer-tracking bar tooltips (`interactive: false`)
 * and hover-persistent scrollable detail popovers (`interactive: true`),
 * with smooth enter/retract CSS transitions and deterministic cleanup.
 */

import { h, patchAttr, patchClasses } from '../../core/domPatch.js';
import { positionFloatingPopup } from '../../core/geometry.js';

const RETRACT_FALLBACK_MS = 200;

/**
 * 创建归属于某个 `position: relative` 面板容器的自定义悬浮提示浮层控制器。
 *
 * @param {{
 *   getHostEl: () => HTMLElement|null,
 *   className?: string,
 *   onCleanup?: (fn: () => void) => void,
 *   onHide?: () => void,
 * }} options
 */
export function createHoverPopover({
  getHostEl,
  className = '',
  onCleanup = null,
  onHide = null,
} = {}) {
  const baseClass = className ? `ui-hover-popover ${className}` : 'ui-hover-popover';
  const el = h('div', {
    className: baseClass,
    role: 'tooltip',
    hidden: true,
  });
  el.hidden = true;

  let open = false;
  let interactiveMode = false;
  let closeTimer = null;
  let retractTimer = null;
  let openRaf = 0;
  let trackRaf = 0;
  let activeAnchorEl = null;
  let activeOpts = null;
  let disposed = false;

  const canAnimateTransitions = () =>
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.getComputedStyle === 'function' &&
    typeof el.getBoundingClientRect === 'function';

  const cancelFrameTimers = () => {
    if (
      openRaf &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(openRaf);
    }
    openRaf = 0;
    if (
      trackRaf &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(trackRaf);
    }
    trackRaf = 0;
  };

  const cancelClose = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const cancelRetract = () => {
    if (retractTimer) {
      clearTimeout(retractTimer);
      retractTimer = null;
    }
  };

  const finalizeHidden = () => {
    cancelRetract();
    if (open) return;
    el.hidden = true;
    patchAttr(el, 'hidden', true);
    patchClasses(el, { 'is-above': false });
  };

  function hide({ immediate = false } = {}) {
    cancelClose();
    cancelFrameTimers();
    const wasHidden = el.hasAttribute?.('hidden');
    if (!open && wasHidden) return;
    const shouldNotify = open;
    open = false;
    interactiveMode = false;
    activeAnchorEl = null;
    activeOpts = null;
    patchClasses(el, {
      'is-open': false,
      'is-interactive': false,
      'is-tracking': false,
    });
    if (shouldNotify) {
      onHide?.();
    }
    if (immediate || !canAnimateTransitions() || wasHidden) {
      finalizeHidden();
      return;
    }
    cancelRetract();
    retractTimer = setTimeout(finalizeHidden, RETRACT_FALLBACK_MS);
  }

  function scheduleHide(delayMs = 120) {
    if (disposed) return;
    cancelClose();
    if (!interactiveMode || delayMs <= 0) {
      hide();
      return;
    }
    closeTimer = setTimeout(() => {
      closeTimer = null;
      hide();
    }, delayMs);
  }

  function reposition(pointerX = null) {
    if (disposed || !open || !activeAnchorEl) return;
    const hostEl = typeof getHostEl === 'function' ? getHostEl() : null;
    if (!hostEl) return;
    const opts = activeOpts || {};
    positionFloatingPopup(hostEl, activeAnchorEl, el, {
      margin: opts.margin ?? 6,
      gap: opts.gap ?? 6,
      maxHeight: opts.maxHeight ?? 0,
      minFlipSpace: opts.minFlipSpace ?? 90,
      align: opts.align ?? 'center',
      pointerX: pointerX !== null ? pointerX : opts.pointerX ?? null,
      preferAbove: opts.preferAbove !== false,
    });
  }

  function show({
    anchorEl,
    contentNodes = [],
    interactive = false,
    pointerX = null,
    preferAbove = true,
    align = 'center',
    gap = 6,
    margin = 6,
    maxHeight = 0,
    minFlipSpace = 90,
    extraClasses = null,
  } = {}) {
    if (disposed || !anchorEl) {
      hide();
      return;
    }
    cancelClose();
    cancelRetract();
    cancelFrameTimers();

    const wasAlreadyOpen = open && !el.hasAttribute?.('hidden');
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
    for (const node of contentNodes) {
      if (node) el.appendChild(node);
    }
    interactiveMode = Boolean(interactive);
    activeAnchorEl = anchorEl;
    activeOpts = {
      pointerX,
      preferAbove,
      align,
      gap,
      margin,
      maxHeight,
      minFlipSpace,
    };
    const extraPatch = extraClasses && typeof extraClasses === 'object' ? extraClasses : {};

    open = true;
    el.hidden = false;
    patchAttr(el, 'hidden', false);

    if (wasAlreadyOpen) {
      patchClasses(el, {
        ...extraPatch,
        'is-open': true,
        'is-interactive': interactiveMode,
      });
      reposition(pointerX);
      return;
    }

    if (!canAnimateTransitions()) {
      patchClasses(el, {
        ...extraPatch,
        'is-open': true,
        'is-interactive': interactiveMode,
        'is-tracking': false,
      });
      reposition(pointerX);
      return;
    }

    // 首次出现或从回缩态重新展开：先提交静止起态再在下一帧切入 `.is-open`，确保淡入与微幅位移动画稳定播放
    patchClasses(el, {
      ...extraPatch,
      'is-open': false,
      'is-interactive': interactiveMode,
      'is-tracking': false,
    });
    reposition(pointerX);
    void el.offsetWidth;
    openRaf = window.requestAnimationFrame(() => {
      openRaf = 0;
      if (disposed || !open) return;
      patchClasses(el, { 'is-open': true, 'is-interactive': interactiveMode });
      trackRaf = window.requestAnimationFrame(() => {
        trackRaf = 0;
        if (disposed || !open) return;
        patchClasses(el, { 'is-tracking': true });
      });
    });
  }

  const onPopoverEnter = () => {
    if (interactiveMode) cancelClose();
  };
  const onPopoverLeave = () => {
    if (interactiveMode) scheduleHide(110);
  };
  const onTransitionEnd = (ev) => {
    if (ev?.target !== el || open) return;
    if (ev.propertyName === 'opacity' || ev.propertyName === 'transform') {
      finalizeHidden();
    }
  };
  el.addEventListener?.('mouseenter', onPopoverEnter);
  el.addEventListener?.('mouseleave', onPopoverLeave);
  el.addEventListener?.('transitionend', onTransitionEnd);

  function destroy() {
    if (disposed) return;
    disposed = true;
    cancelClose();
    cancelRetract();
    cancelFrameTimers();
    el.removeEventListener?.('mouseenter', onPopoverEnter);
    el.removeEventListener?.('mouseleave', onPopoverLeave);
    el.removeEventListener?.('transitionend', onTransitionEnd);
    hide({ immediate: true });
  }

  if (typeof onCleanup === 'function') {
    onCleanup(destroy);
  }

  return {
    el,
    show,
    reposition,
    scheduleHide,
    cancelClose,
    hide,
    isOpen: () => open,
    getAnchorEl: () => activeAnchorEl,
    destroy,
  };
}
