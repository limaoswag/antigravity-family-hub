/**
 * @fileoverview Reusable Section Card (`CollapsibleSection.js`)
 * for `SettingsStructureTab` — supports both accordion mode (`collapsible: true`)
 * and static 3rd-level pane card mode (`collapsible: false`).
 */

import { Panel } from '../ui/Panel.js';
import { Button } from '../ui/Button.js';
import { InlineFeedback } from '../ui/InlineFeedback.js';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';

export const CollapsibleSection = defineComponent({
  name: 'CollapsibleSection',
  setup({ props, onCleanup }) {
    const isCollapsible = props.collapsible !== false;
    let expanded = isCollapsible ? Boolean(props.defaultExpanded) : true;

    const chevronIcon = isCollapsible
      ? createSvgIcon('chevron-right', {
          size: 12,
          className: 'collapsible-chevron',
        })
      : null;
    const sectionIcon = props.icon ? createSvgIcon(props.icon, { size: 13 }) : null;
    const titleTextEl = h('span', {
      className: 'collapsible-title-text',
      text: props.title || '',
    });

    const triggerChildren = [];
    if (chevronIcon) triggerChildren.push(chevronIcon);
    if (sectionIcon) triggerChildren.push(sectionIcon);
    triggerChildren.push(titleTextEl);

    const triggerBtn = isCollapsible
      ? h(
          'button',
          {
            type: 'button',
            className: 'collapsible-trigger',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: () => {
              setExpanded(!expanded);
              if (typeof props.onToggle === 'function') {
                props.onToggle(expanded);
              }
            },
          },
          triggerChildren
        )
      : h('div', { className: 'collapsible-title-static' }, triggerChildren);

    const statusTextEl = h('span', { className: 'collapsible-status', text: '' });
    const badgeEl = h('span', {
      className: 'collapsible-badge text-mono',
      hidden: !props.badgeText,
      text: props.badgeText || '',
    });

    const resetBtnText = h('span', { text: props.resetLabel || t('settings.resetBtn') });
    const resetButton = typeof props.onReset === 'function' ? Button({
      variant: 'ghost', disabled: props.resetDisabled !== false, content: [resetBtnText],
      onClick: (event) => { event.stopPropagation(); props.onReset(); },
    }) : null;
    const resetBtn = resetButton?.el || null;
    onCleanup(() => resetButton?.destroy());

    const rightChildren = [statusTextEl, badgeEl];
    if (resetBtn) rightChildren.push(resetBtn);

    const headerRow = h('div', { className: 'collapsible-header-row' }, [
      triggerBtn,
      h('span', { className: 'collapsible-right' }, rightChildren),
    ]);

    const bodyEl = h(
      'div',
      {
        className: 'collapsible-body',
        hidden: !expanded,
      },
      Array.isArray(props.children) ? props.children : []
    );

    const sectionEl = Panel({
      className: `collapsible-section${expanded ? ' is-expanded' : ''}${isCollapsible ? '' : ' is-static-pane'}`,
      header: headerRow, content: [bodyEl],
    }).el;

    function setExpanded(next) {
      if (!isCollapsible) return;
      expanded = Boolean(next);
      patchClasses(sectionEl, { 'is-expanded': expanded });
      patchAttr(triggerBtn, 'aria-expanded', expanded ? 'true' : 'false');
      patchAttr(bodyEl, 'hidden', !expanded);
    }

    function setTitle(text) {
      patchText(titleTextEl, text || '');
    }

    function setBadge(text) {
      patchAttr(badgeEl, 'hidden', !text);
      patchText(badgeEl, text || '');
    }

    function setResetLabel(text) {
      if (resetBtn) {
        patchText(resetBtnText, text || t('settings.resetBtn'));
      }
    }

    function setResetDisabled(disabled) {
      if (resetBtn) {
        resetButton.setProps({ disabled: Boolean(disabled) });
      }
    }

    const showStatus = InlineFeedback({ node: statusTextEl, onCleanup }).show;

    return {
      el: sectionEl,
      refs: {
        triggerBtn,
        bodyEl,
        resetBtn,
        badgeEl,
        statusTextEl,
        setExpanded,
        setTitle,
        setBadge,
        setResetLabel,
        setResetDisabled,
        showStatus,
        isExpanded: () => expanded,
      },
    };
  },
});
