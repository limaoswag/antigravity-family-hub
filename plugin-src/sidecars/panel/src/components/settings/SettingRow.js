/**
 * @fileoverview Shared settings row preserving label, control and optional description order.
 */
import { h } from '../../core/domPatch.js';

export function SettingRow({ label, control, description = null, className = '' }) {
  return { el: h('div', { className: ('form-row ' + className).trim() }, [label, control, description]) };
}
