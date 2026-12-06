/**
 * @fileoverview exportApi business requests.
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestLocalFileExport(payload, context) {
  return callSidecarApiWithCompatibility('/api/export-file', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __exportFileAction: 'save', payload },
    context,
    cdpTimeoutMs: 10000,
  });
}
export function requestExportReveal(filePath, context) {
  return callSidecarApiWithCompatibility('/api/reveal-file', {
    method: 'POST',
    body: { filePath },
    compatibilityBody: { __exportFileAction: 'reveal', payload: { filePath } },
    context,
    cdpTimeoutMs: 8000,
  });
}
