/**
 * @fileoverview Single reactive telemetry state and initial conversation/range selection.
 */

import { createReactiveStore } from "../core/reactive.js";
import { extractHostRouteCascadeId } from '../core/hostRoute.js';
const initialConversationId =
  (typeof window !== 'undefined' && window.sidecar?.conversationId) || '';

export const telemetryStore = createReactiveStore({
  endpointEpoch: 0,
  selectedConversationId: initialConversationId,
  hostRouteConversationId: extractHostRouteCascadeId(),
  selectedTimeRange: 'today',
  selectedCyclePool: 'all',
  customStartMs: Date.now() - 24 * 3600 * 1000,
  customEndMs: Date.now(),
  syncState: 'idle', // 'idle' | 'syncing' | 'synced' | 'error'
  minuteTick: 0,
  telemetry: null,
});
