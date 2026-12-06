/**
 * @fileoverview Local session actions and refresh coordination.
 */

import {
  requestMigrationCatalog,
  requestSessionMigration,
  requestLocalSessionsList,
  requestSessionCleanupPreview,
  requestLocalSessionsDelete,
  requestLocalLedgerRedaction,
} from '../api/sessionApi.js';
import { requestQuotaReservationLog } from '../api/maintenanceApi.js';
import { captureEndpointContext, fetchTelemetry } from './telemetryActions.js';
export function fetchSessionMigrationCatalog(context = captureEndpointContext()) {
  return requestMigrationCatalog(context);
}

export function fetchQuotaReservationLog(context = captureEndpointContext()) {
  return requestQuotaReservationLog(context);
}

export async function executeSessionMigration(payload, context = captureEndpointContext()) {
  const res = await requestSessionMigration(payload || {}, context);
  if (context.isValid() && res?.migratedCount > 0) void fetchTelemetry({ force: true });
  return res;
}

export function fetchLocalSessionsList(context = captureEndpointContext()) {
  return requestLocalSessionsList(context);
}

export function fetchSessionCleanupPreview(payload, context = captureEndpointContext()) {
  return requestSessionCleanupPreview(payload || {}, context);
}

export async function deleteLocalSessionsAction(payload, context = captureEndpointContext()) {
  const res = await requestLocalSessionsDelete(payload || {}, context);
  if (context.isValid() && (res?.deletedCount > 0 || (res?.ledgerRedaction?.redactedConversations || 0) > 0)) {
    void fetchTelemetry({ force: true });
  }
  return res;
}

export async function redactLocalLedgerPrivacy(context = captureEndpointContext()) {
  const res = await requestLocalLedgerRedaction(context);
  if (context.isValid() && ((res?.redactedConversations || 0) > 0 || (res?.redactedSteps || 0) > 0)) {
    void fetchTelemetry({ force: true });
  }
  return res;
}
