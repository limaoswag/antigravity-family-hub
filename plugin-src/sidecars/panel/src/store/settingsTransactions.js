/**
 * @fileoverview Settings revisions, pending optimistic values and per-key rollback bookkeeping.
 */

let settingsRevision = 0;
const pendingSettingsMutations = new Map();
const recentCommittedSettings = new Map();

export function getSettingsRevision() { return settingsRevision; }
export function advanceSettingsRevision() { return ++settingsRevision; }
export function beginSettingsMutation(patch, previous) {
  const revision = ++settingsRevision;
  const keys = Object.keys(patch);
  const previousValues = new Map();
  for (const key of keys) {
    const pending = pendingSettingsMutations.get(key);
    const previousValue = pending ? pending.previousValues.get(key) : previous?.[key];
    previousValues.set(key, previousValue);
    pendingSettingsMutations.set(key, { rev: revision, value: patch[key], previousValues });
  }
  return { revision, keys, previousValues, patch };
}
export function rollbackSettingsMutation(transaction) {
  const keys = [];
  for (const key of transaction.keys) {
    if (pendingSettingsMutations.get(key)?.rev === transaction.revision) {
      pendingSettingsMutations.delete(key);
      keys.push(key);
    }
  }
  return keys;
}
export function commitSettingsMutation(transaction, settings) {
  const revision = ++settingsRevision;
  for (const key of transaction.keys) {
    const value = settings && Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : transaction.patch[key];
    recentCommittedSettings.set(key, { rev: revision, value });
    const pending = pendingSettingsMutations.get(key);
    if (pending?.rev === transaction.revision) {
      pendingSettingsMutations.delete(key);
    } else if (pending) {
      pending.previousValues.set(key, value);
    }
  }
  return revision;
}
export function mergeSettingsTransactionResult(current, returned, revision) {
  const settings = { ...current, ...returned };
  for (const [key, entry] of recentCommittedSettings) if (entry.rev > revision) settings[key] = entry.value;
  for (const [key, entry] of pendingSettingsMutations) settings[key] = entry.value;
  return settings;
}
export function commitContextWindow(revision, value) {
  const committedRevision = ++settingsRevision;
  if (value) recentCommittedSettings.set('modelContextWindows', { rev: Math.max(revision, committedRevision), value });
}
export function commitSettingsReset(revision, settings) {
  const committedRevision = ++settingsRevision;
  if (!settings) return null;
  for (const [key, value] of Object.entries(settings)) {
    const pending = pendingSettingsMutations.get(key);
    if (!pending || pending.rev <= revision) {
      pendingSettingsMutations.delete(key);
      recentCommittedSettings.set(key, { rev: committedRevision, value });
    } else {
      pending.previousValues.set(key, value);
    }
  }
  const merged = { ...settings };
  for (const [key, entry] of pendingSettingsMutations) merged[key] = entry.value;
  return merged;
}

export function reconcileIncomingTelemetrySettings(payload, reqSettingsRev) {
  if (!payload?.settings || typeof payload.settings !== 'object') {
    return payload;
  }
  for (const [k, entry] of [...recentCommittedSettings.entries()]) {
    if (reqSettingsRev >= entry.rev) {
      recentCommittedSettings.delete(k);
    }
  }
  if (pendingSettingsMutations.size === 0 && recentCommittedSettings.size === 0) {
    return payload;
  }
  let merged = null;
  for (const [k, entry] of recentCommittedSettings.entries()) {
    if (reqSettingsRev < entry.rev) {
      merged ??= { ...payload.settings };
      merged[k] = entry.value;
    }
  }
  for (const [k, entry] of pendingSettingsMutations.entries()) {
    merged ??= { ...payload.settings };
    merged[k] = entry.value;
  }
  return merged ? { ...payload, settings: merged } : payload;
}
