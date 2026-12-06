/**
 * @fileoverview Decoupled HTTP/CDP client for `/api/host-i18n`.
 * Host language-pack protocol adapter, independent from telemetry state.
 */

import {
  HOST_I18N_API_PATH,
  normalizeHostI18nDepth,
  normalizeHostI18nLocale,
} from '../../shared/host-i18n-protocol.mjs';
import { callSidecarApi } from './httpClient.js';

export async function fetchHostI18nStatus(context) {
  return callSidecarApi(HOST_I18N_API_PATH, {
    method: 'GET',
    abortKey: 'host-i18n-get',
    cdpTimeoutMs: 12000,
    context,
  });
}

async function postHostI18nAction(body, cdpTimeoutMs, context) {
  try {
    return await callSidecarApi(HOST_I18N_API_PATH, {
      method: 'POST',
      body,
      cdpTimeoutMs,
      context,
    });
  } catch (error) {
    if (error?.data && typeof error.data === 'object' && error.data.ok === false) {
      return error.data;
    }
    throw error;
  }
}

export async function refreshHostI18nManifest(context) {
  return postHostI18nAction({ action: 'refresh_manifest' }, 18000, context);
}

export async function selectHostI18nLanguage(locale, depth, context) {
  return postHostI18nAction(
    {
      action: 'select',
      locale: normalizeHostI18nLocale(locale),
      ...(depth !== undefined ? { depth: normalizeHostI18nDepth(depth) } : {}),
    },
    22000,
    context
  );
}

export async function updateHostI18nDepth(depth, context) {
  return postHostI18nAction(
    {
      action: 'set_depth',
      depth: normalizeHostI18nDepth(depth),
    },
    10000,
    context
  );
}

export async function installOrUpdateHostI18nPack(locale, context) {
  return postHostI18nAction(
    {
      action: 'update',
      locale: normalizeHostI18nLocale(locale),
    },
    22000,
    context
  );
}

export async function removeHostI18nPack(locale, context) {
  return postHostI18nAction(
    {
      action: 'remove',
      locale: normalizeHostI18nLocale(locale),
    },
    10000,
    context
  );
}

export async function collectHostI18nUntranslated(context) {
  return postHostI18nAction({ action: 'collect_untranslated' }, 15000, context);
}
