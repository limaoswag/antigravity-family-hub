/**
 * @fileoverview Active host conversation route discovery and host platform identification.
 */

import { isWindowOverlayMode } from "./httpClient.js";
import { WINDOW_BRIDGE_ROUTE_KEY, readInjectedWindowBridge } from "../../shared/window-bridge-protocol.mjs";

const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 在主窗口双栖模式下，提取当前正在浏览的会话 ID：
 * 1. 优先解析 Antigravity 2.0 路由路径 `/c/<uuid>`；
 * 2. 在 Antigravity IDE (`workbench.html`) 无路径路由时，回退读取活跃对话视图
 *    `[data-testid="conversation-view"][data-cascade-id]` 或侧栏选中项。
 *
 * @returns {string}
 */
export function extractHostRouteCascadeId() {
  if (typeof window === 'undefined' || !isWindowOverlayMode()) return '';
  const bridge = readInjectedWindowBridge();
  let search = '';
  let pathname = '';
  try {
    search = String(window.location?.search || '');
    pathname = String(window.location?.pathname || '');
  } catch {
    search = '';
    pathname = '';
  }
  const isExtView =
    bridge?.isIdeChatFrame === true ||
    /[?&]extension(?:View|Variant)=/i.test(search);
  const m = pathname.match(/^\/c\/([a-f0-9-]{36})(?:\/|$)/i);
  const pathId = m && CASCADE_UUID_RE.test(m[1]) ? m[1] : '';
  if (!isExtView && pathId) {
    return pathId;
  }
  const extBridgeRouteId = String(bridge?.[WINDOW_BRIDGE_ROUTE_KEY] || '').trim();
  if (!isExtView && extBridgeRouteId && CASCADE_UUID_RE.test(extBridgeRouteId)) {
    return extBridgeRouteId;
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const selectedRow = document.querySelector(
      '[data-testid^="conversation-row-"][data-selected="true"][data-cascade-id]'
    );
    const selectedRowId = String(selectedRow?.getAttribute?.('data-cascade-id') || '').trim();

    if (typeof document.querySelectorAll === 'function') {
      const views = document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]');
      const visibleIds = [];
      let focusedId = '';
      const activeEl = document.activeElement || null;
      for (const viewEl of views) {
        const cid = String(viewEl?.getAttribute?.('data-cascade-id') || '').trim();
        if (!CASCADE_UUID_RE.test(cid)) continue;
        if (viewEl.hasAttribute?.('hidden')) continue;
        if (viewEl.getBoundingClientRect) {
          const r = viewEl.getBoundingClientRect();
          if (r.width <= 0 && r.height <= 0) continue;
        }
        visibleIds.push(cid);
        if (activeEl && viewEl.contains?.(activeEl)) {
          focusedId = cid;
        }
      }
      if (focusedId) return focusedId;
      if (
        selectedRowId &&
        CASCADE_UUID_RE.test(selectedRowId) &&
        visibleIds.some((id) => id.toLowerCase() === selectedRowId.toLowerCase())
      ) {
        return selectedRowId;
      }
      if (visibleIds.length > 0) return visibleIds[0];
    }

    const singleView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
    const singleViewId = String(singleView?.getAttribute?.('data-cascade-id') || '').trim();
    if (CASCADE_UUID_RE.test(singleViewId)) {
      return singleViewId;
    }
    if (CASCADE_UUID_RE.test(selectedRowId)) {
      return selectedRowId;
    }
  }
  if (pathId) return pathId;
  if (extBridgeRouteId && CASCADE_UUID_RE.test(extBridgeRouteId)) {
    return extBridgeRouteId;
  }
  return '';
}
/**
 * 判断宿主系统是否为 macOS (`darwin`)：优先读取后端遥测或双栖桥接注入的 `platform`，首帧缺省时回退 UA/平台标识。
 *
 * @param {Record<string, any>|null|undefined} telemetry
 * @returns {boolean}
 */
export function isMacHostPlatform(telemetry) {
  const p = String(telemetry?.hostPlatform || readInjectedWindowBridge()?.platform || '')
    .trim()
    .toLowerCase();
  if (p) return p === 'darwin';
  if (typeof navigator !== 'undefined') {
    const ua = String(navigator.platform || navigator.userAgent || '');
    return /\b(?:mac|darwin)\b|macintosh|mac\s*os/i.test(ua);
  }
  return false;
}
