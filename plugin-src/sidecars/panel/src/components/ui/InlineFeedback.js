/**
 * @fileoverview Inline feedback and copied-state timing with explicit cleanup ownership.
 */
import { h, patchText } from '../../core/domPatch.js';

function createFeedbackState(onChange, onCleanup) {
  let timer = null;
  let activeValue = null;
  let disposed = false;
  function cancelTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function clear() {
    cancelTimer();
    if (activeValue !== null) {
      activeValue = null;
      if (!disposed) onChange?.(null);
    }
  }
  function replace(value, delay = null) {
    if (disposed) return;
    cancelTimer();
    activeValue = value;
    onChange?.(value);
    if (delay !== null) {
      timer = setTimeout(() => {
        timer = null;
        activeValue = null;
        if (!disposed) onChange?.(null);
      }, delay);
      timer?.unref?.();
    }
  }
  function destroy() {
    disposed = true;
    cancelTimer();
    activeValue = null;
  }
  onCleanup?.(destroy);
  return { replace, clear, destroy, isPending: () => timer !== null, getValue: () => activeValue };
}

export function InlineFeedback({ node = null, onChange = null, durationMs = 1500, onCleanup } = {}) {
  const el = node || (onChange ? null : h('span'));
  const state = createFeedbackState(onChange || ((value) => patchText(el, value)), onCleanup);
  return {
    el,
    show: (value, delay = durationMs) => state.replace(value, value && delay > 0 ? delay : null),
    clear: state.clear,
    destroy: state.destroy,
    isPending: state.isPending,
  };
}

/**
 * 统一的「已复制」临时反馈计时器控制器（自动重置定时器并在组件销毁时清理）。
 *
 * @param {{
 *   durationMs?: number,
 *   onChange?: (copiedKey: any) => void,
 *   onCleanup?: (cleanupFn: () => void) => void,
 * }} [options={}]
 */
export function createCopiedFeedbackController({ durationMs = 1800, onChange = null, onCleanup = null } = {}) {
  const state = createFeedbackState(onChange, onCleanup);
  return {
    trigger: (key = true) => state.replace(key, durationMs),
    clear: state.clear,
    isCopied: (key = true) => state.getValue() === key,
    getActiveKey: state.getValue,
  };
}
