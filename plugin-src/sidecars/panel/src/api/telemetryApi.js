/**
 * @fileoverview telemetryApi business requests.
 */

import { callSidecarApi } from '../core/httpClient.js';

/** @param {URLSearchParams} params */
export function queryTelemetry(params, abortKey, context, { cdpTimeoutMs } = {}) {
  return callSidecarApi('/api/telemetry?' + params, {
    method: 'GET',
    abortKey,
    context,
    ...(cdpTimeoutMs !== undefined ? { cdpTimeoutMs } : {}),
  });
}
