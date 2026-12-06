/**
 * @fileoverview Existing button variants with one owner for disabled and accessibility props.
 */
import { defineComponent } from '../../core/component.js';
import { h, patchAttr } from '../../core/domPatch.js';

const BUTTON_VARIANT_CLASSES = { ghost: 'btn-ghost-sm', icon: 'icon-btn', confirm: 'btn-ghost-sm btn-danger-confirm' };
export const Button = defineComponent({
  name: 'Button',
  setup({ getProps }) {
    let lastContentRef = getProps().content;
    const el = h('button', {
      type: 'button',
      onClick: (event) => {
        if (!getProps().disabled) return getProps().onClick?.(event);
      },
    }, lastContentRef || []);
    function sync() {
      const { variant, className, disabled, title, ariaLabel, content } = getProps();
      const nextClassName = [BUTTON_VARIANT_CLASSES[variant || 'ghost'], className].filter(Boolean).join(' ');
      if (el.className !== nextClassName) el.className = nextClassName;
      patchAttr(el, 'disabled', Boolean(disabled));
      patchAttr(el, 'title', title || null);
      patchAttr(el, 'aria-label', ariaLabel || null);
      if (content !== lastContentRef && Array.isArray(content)) {
        lastContentRef = content;
        el.textContent = '';
        for (const child of content) {
          if (child != null) el.appendChild(child);
        }
      }
    }
    sync();
    return { el, onPropsChange: sync };
  },
});
