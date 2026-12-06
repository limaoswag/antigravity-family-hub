/**
 * @fileoverview accountApi business requests.
 */

import { assertRequestContext, callSidecarApi } from '../core/httpClient.js';

function isStandaloneUnsupportedAccountError(error) {
  return (
    Number(error?.httpStatus) === 403 &&
    Boolean(error?.data) &&
    error.data.supported === false &&
    error.data.error === 'unsupported'
  );
}

export async function requestAccounts(context) {
  try {
    return await callSidecarApi('/api/accounts', { context });
  } catch (error) {
    if (isStandaloneUnsupportedAccountError(error)) return error.data;
    throw error;
  }
}
export async function requestAccountAction(action, fields, actionNonce, context, cdpTimeoutMs = 40000) {
  try {
    return await callSidecarApi('/api/accounts/update', {
      method: 'POST', body: { action, ...fields, ...(actionNonce ? { actionNonce } : {}) }, cdpTimeoutMs, context,
    });
  } catch (error) {
    if (isStandaloneUnsupportedAccountError(error)) return error.data;
    throw error;
  }
}
export async function submitAccountAction(action, fields, actionNonce, context) {
  let result = await requestAccountAction(action, fields, actionNonce, context);
  let nonce = result?.actionNonce || actionNonce;
  if (result?.error === 'invalidActionNonce' && result.actionNonce) {
    assertRequestContext(context);
    result = await requestAccountAction(action, fields, nonce, context);
    nonce = result?.actionNonce || nonce;
  }
  return { result, nonce };
}
