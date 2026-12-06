/**
 * @fileoverview Non-overlapping telemetry polling and visibility scheduling.
 */

import { isWindowOverlayMode } from '../core/httpClient.js';
import { readInjectedWindowBridge } from '../../shared/window-bridge-protocol.mjs';

export function createTelemetryPolling({ runPoll, getContext, onStop }) {
  let pollTimer = null;
  let pollDueAtMs = 0;
  let loopActive = false;
  let loopIntervalMs = 2000;
  let loopTickFn = null;
  let removePollVisibilityListener = null;

  function resolveTelemetryPollDelay() {
    const { telemetry, consecutivePollFailures } = getContext();
    if (telemetry?.cacheRebuild?.active) {
      return Math.min(loopIntervalMs, 800);
    }
    const hidden = typeof document !== 'undefined' && document.hidden;
    const remote = isWindowOverlayMode() && readInjectedWindowBridge()?.isRemoteEndpoint;
    if (remote && hidden) {
      return Math.max(loopIntervalMs, 10000);
    }
    const active = telemetry?.activeConversation;
    const hasRunning = active?.isRunning || active?.aggregated?.isRunning ||
      active?.status === 'CASCADE_RUN_STATUS_RUNNING' || telemetry?.runningConversations?.length > 0;
    if (!Array.isArray(telemetry?.runningConversations) || hasRunning || consecutivePollFailures > 0) {
      return loopIntervalMs;
    }
    return Math.max(loopIntervalMs, hidden ? 10000 : remote ? 6000 : 6500);
  }

  function scheduleNextTelemetryPoll() {
    if (!loopActive || !loopTickFn || getContext().activeForceCount > 0) return;
    const delay = resolveTelemetryPollDelay();
    const dueAtMs = Date.now() + delay;
    if (pollTimer) {
      if (pollDueAtMs <= dueAtMs) return;
      clearTimeout(pollTimer);
    }
    pollDueAtMs = dueAtMs;
    pollTimer = setTimeout(loopTickFn, delay);
  }

  function startAsyncTelemetryLoop(intervalMs = 2000) {
    stopAsyncTelemetryLoop();
    loopActive = true;
    loopIntervalMs = intervalMs;

    const tick = async () => {
      if (loopTickFn !== tick) return;
      pollTimer = null;
      await runPoll();
      if (loopTickFn === tick) scheduleNextTelemetryPoll();
    };
    loopTickFn = tick;

    if (typeof document !== 'undefined') {
      const ownerDocument = document;
      const onVisibilityChange = () => {
        if (loopTickFn !== tick || ownerDocument.hidden || !pollTimer || getContext().activeForceCount > 0) return;
        clearTimeout(pollTimer);
        void tick();
      };
      ownerDocument.addEventListener?.('visibilitychange', onVisibilityChange);
      removePollVisibilityListener = () => {
        ownerDocument.removeEventListener?.('visibilitychange', onVisibilityChange);
      };
    }

    void tick();
    return () => {
      if (loopTickFn === tick) stopAsyncTelemetryLoop();
    };
  }

  function stopAsyncTelemetryLoop() {
    loopActive = false;
    loopTickFn = null;
    removePollVisibilityListener?.();
    removePollVisibilityListener = null;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    onStop();
  }

  function pause() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }
  return { start: startAsyncTelemetryLoop, stop: stopAsyncTelemetryLoop, pause, resume: scheduleNextTelemetryPoll, isActive: () => loopActive, hasPending: () => Boolean(pollTimer) };

}
