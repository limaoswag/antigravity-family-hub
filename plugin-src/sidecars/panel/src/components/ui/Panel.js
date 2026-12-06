/**
 * @fileoverview Shared panel structure preserving existing header and content nodes.
 */
import { h } from '../../core/domPatch.js';

export function Panel({ title = [], actions = null, header = null, content = [], className = '', headerClass = '', hidden = false }) {
  const titleEl = header ? null : h('span', { className: 'panel-title' }, title);
  const headerEl = header || h('div', { className: ('panel-header ' + headerClass).trim() }, [titleEl, actions]);
  const el = h('section', { className: ('panel ' + className).trim(), hidden }, [headerEl, ...content]);
  return { el, headerEl, titleEl };
}
