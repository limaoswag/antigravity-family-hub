/**
 * @fileoverview Shared structure-preview add slots, overflow chips and draft comparisons.
 */
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';

export function isSameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isSameSizeMap(a, b) {
  const left = a && typeof a === 'object' ? a : {};
  const right = b && typeof b === 'object' ? b : {};
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const k of keys) {
    if (left[k] !== right[k]) return false;
  }
  return true;
}

export function hasUnusedOption(items, options) {
  const used = new Set(Array.isArray(items) ? items : []);
  return (Array.isArray(options) ? options : []).some((opt) => !opt.disabled && !used.has(opt.value));
}

export function createCanvasAddSlot({ dataTarget = '', className = '', onClick }) {
  const iconEl = createSvgIcon('plus', { size: 13, className: 'canvas-add-plus' });
  const labelEl = h('span', { className: 'canvas-add-label', hidden: true, text: '' });
  const btn = h(
    'button',
    {
      type: 'button',
      className: `canvas-add-slot${className ? ` ${className}` : ''}`,
      'data-canvas-add': dataTarget,
      hidden: true,
      onClick: (e) => {
        e?.stopPropagation?.();
        onClick?.(btn);
      },
    },
    [iconEl, labelEl]
  );
  return {
    el: btn,
    setState({ visible = false, ariaLabel = '', label = '', emptyState = false } = {}) {
      patchAttr(btn, 'hidden', !visible);
      patchAttr(btn, 'aria-label', ariaLabel || label || null);
      patchAttr(btn, 'title', ariaLabel || label || null);
      patchText(labelEl, label || '');
      patchAttr(labelEl, 'hidden', !label);
      patchClasses(btn, {
        'has-label': Boolean(label),
        'is-empty-state': Boolean(emptyState),
      });
    },
  };
}

export function createMetricOverflowStrip({ dataTarget = '', onClickChip }) {
  const tagEl = h('span', {
    className: 'canvas-overflow-tag',
    text: t('settings.str.metricOverflowTag'),
  });
  const chipsWrapEl = h('div', { className: 'canvas-overflow-chips' });
  const stripEl = h(
    'div',
    {
      className: 'canvas-overflow-strip',
      'data-overflow-strip': dataTarget,
      hidden: true,
    },
    [tagEl, chipsWrapEl]
  );

  function update({ visible = false, overflowKeys = [], options = [] } = {}) {
    const keys = visible && Array.isArray(overflowKeys) ? overflowKeys : [];
    patchAttr(stripEl, 'hidden', keys.length === 0);
    if (keys.length === 0) return;
    patchText(tagEl, t('settings.str.metricOverflowTag'));
    const labelByKey = new Map((options || []).map((opt) => [opt.value, opt.label]));
    const chipHint = t('settings.str.canvasOverflowChipHint');
    patchKeyedList(chipsWrapEl, keys, {
      keyFn: (k) => k,
      sigFn: (k) => `${k}:${labelByKey.get(k) || k}:${chipHint}`,
      createRow: (k) => {
        const textSpan = h('span', { text: labelByKey.get(k) || k });
        const chipBtn = h(
          'button',
          {
            type: 'button',
            className: 'canvas-overflow-chip',
            'data-metric-key': k,
            onClick: (e) => {
              e?.stopPropagation?.();
              const curKey = chipBtn.getAttribute('data-metric-key') || k;
              onClickChip?.(curKey, chipBtn);
            },
          },
          [textSpan]
        );
        return { el: chipBtn, refs: { chipBtn, textSpan } };
      },
      updateRow: (refs, k) => {
        patchAttr(refs.chipBtn, 'data-metric-key', k);
        patchAttr(refs.chipBtn, 'title', chipHint);
        patchText(refs.textSpan, labelByKey.get(k) || k);
      },
    });
  }

  return { el: stripEl, update };
}

export function getMetricRowsOptions() {
  return [
    { value: '1', label: t('settings.str.metricRows1') },
    { value: '2', label: t('settings.str.metricRows2') },
  ];
}

export function getMetricTextModeOptions() {
  return [
    { value: 'both', label: t('settings.str.metricTextBoth') },
    { value: 'title', label: t('settings.str.metricTextTitle') },
    { value: 'sub', label: t('settings.str.metricTextSub') },
    { value: 'none', label: t('settings.str.metricTextNone') },
  ];
}

export function getQuotaDisplayModeOptions() {
  return [
    { value: 'used', label: t('settings.str.quotaDisplayUsed') },
    { value: 'remaining', label: t('settings.str.quotaDisplayRemaining') },
  ];
}

export function getQuotaResetTimeFormatOptions() {
  return [
    { value: 'relative', label: t('settings.str.quotaResetTimeRelative') },
    { value: 'exact', label: t('settings.str.quotaResetTimeExact') },
  ];
}

export function getQuotaPaceMarkerOptions() {
  return [
    { value: 'off', label: t('settings.str.quotaPaceOff') },
    { value: 'overpace', label: t('settings.str.quotaPaceOverpace') },
    { value: 'weekly', label: t('settings.str.quotaPaceWeekly') },
    { value: 'all', label: t('settings.str.quotaPaceAll') },
  ];
}

