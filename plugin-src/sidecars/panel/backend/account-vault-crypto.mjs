/**
 * @fileoverview Inner envelope encryption (scrypt + AES-256-GCM) for saved account
 * credentials, in-memory session unlock lifecycle, unlock rate-limiting, and
 * HMAC action nonces against local CSRF / blind mutation requests.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';

export const VAULT_CIPHER_PREFIX = 'agv1:';
export const VAULT_MASTER_CIPHER_PREFIX = 'agmk1:';
const VAULT_VERIFIER_CHALLENGE = 'ag-vault-v1:ok';
const VAULT_VERIFIER_AAD = 'ag-vault-verifier:v1';
const VAULT_ENTRY_AAD_PREFIX = 'ag-vault-entry:v1:';
const VAULT_MASTER_AAD_PREFIX = 'ag-vault-mk:v1:';

const VAULT_SCRYPT_N = 16384;
const VAULT_SCRYPT_R = 8;
const VAULT_SCRYPT_P = 1;
const VAULT_KEY_LEN = 32;
const VAULT_SCRYPT_MAXMEM = 64 * 1024 * 1024;

export const VAULT_PASSWORD_MIN_LEN = 4;
export const VAULT_PASSWORD_MAX_LEN = 128;

const ACTION_NONCE_SECRET = randomBytes(32);
const ACTION_NONCE_BUCKET_MS = 10 * 60 * 1000;

let activeVaultKeyState = null;
let unlockFailureCount = 0;
let unlockCooldownUntilMs = 0;

export function normalizeVaultPassword(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length < VAULT_PASSWORD_MIN_LEN || raw.length > VAULT_PASSWORD_MAX_LEN) return null;
  if (!raw.trim()) return null;
  return raw;
}

export function isEncryptedVaultCredential(raw) {
  return typeof raw === 'string' && raw.startsWith(VAULT_CIPHER_PREFIX);
}

export function isMasterEncryptedVaultCredential(raw) {
  return typeof raw === 'string' && raw.startsWith(VAULT_MASTER_CIPHER_PREFIX);
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n >= 1024 && n <= 65536 && (n & (n - 1)) === 0;
}

function deriveVaultKey(password, saltBuf, params = {}) {
  const { N = VAULT_SCRYPT_N, r = VAULT_SCRYPT_R, p = VAULT_SCRYPT_P } = params;
  if (!isPowerOfTwo(N) || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) {
    throw new TypeError('Invalid vault scrypt parameters');
  }
  const passwordBuf = Buffer.from(password, 'utf8');
  return new Promise((resolve, reject) => {
    scrypt(
      passwordBuf,
      saltBuf,
      VAULT_KEY_LEN,
      { N, r, p, maxmem: VAULT_SCRYPT_MAXMEM },
      (err, derivedKey) => {
        passwordBuf.fill(0);
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

function aeadSeal(plaintextUtf8, keyBuf, aadUtf8) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintextUtf8, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decodeVaultBase64(value, minLength) {
  if (typeof value !== 'string') throw new TypeError('Invalid vault Base64 value');
  const raw = Buffer.from(value, 'base64');
  if (raw.length < minLength || raw.toString('base64') !== value) {
    throw new Error('vaultDecryptFailed', { cause: new TypeError('Invalid vault Base64 encoding or length') });
  }
  return raw;
}

function aeadOpen(b64Payload, keyBuf, aadUtf8) {
  const raw = decodeVaultBase64(b64Payload, 28);
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  decipher.setAuthTag(tag);
  const opened = decipher.update(enc);
  let tail;
  try {
    tail = decipher.final();
  } catch (error) {
    opened.fill(0);
    if (error.message === 'Unsupported state or unable to authenticate data') {
      throw Object.assign(new Error('vaultDecryptFailed', { cause: error }), { code: 'ERR_VAULT_AUTHENTICATION' });
    }
    throw error;
  }
  const plaintext = Buffer.concat([opened, tail]);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } finally {
    opened.fill(0);
    tail.fill(0);
    plaintext.fill(0);
  }
}

export async function createVaultSecurityMetadata(password) {
  const validPassword = normalizeVaultPassword(password);
  if (!validPassword) {
    throw new Error('invalidPassword');
  }
  const saltBuf = randomBytes(16);
  const salt = saltBuf.toString('base64');
  const keyBuf = await deriveVaultKey(validPassword, saltBuf);
  const verifier = aeadSeal(VAULT_VERIFIER_CHALLENGE, keyBuf, VAULT_VERIFIER_AAD);
  return {
    security: {
      enabled: true,
      version: 1,
      kdf: 'scrypt',
      salt,
      N: VAULT_SCRYPT_N,
      r: VAULT_SCRYPT_R,
      p: VAULT_SCRYPT_P,
      verifier,
    },
    keyBuf,
  };
}

export async function verifyVaultPassword(password, security) {
  if (security?.enabled !== true || typeof security.salt !== 'string' || typeof security.verifier !== 'string') {
    throw new Error('storeFailed');
  }
  if ((security.version !== undefined && security.version !== 1) || (security.kdf !== undefined && security.kdf !== 'scrypt')) {
    throw new Error('storeFailed');
  }
  let saltBuf;
  try {
    saltBuf = decodeVaultBase64(security.salt, 16);
    decodeVaultBase64(security.verifier, 28);
  } catch {
    throw new Error('storeFailed');
  }
  const validPassword = normalizeVaultPassword(password);
  if (!validPassword) {
    throw new Error('wrongPassword');
  }
  const keyBuf = await deriveVaultKey(validPassword, saltBuf, security);
  try {
    const opened = aeadOpen(security.verifier, keyBuf, VAULT_VERIFIER_AAD);
    if (opened !== VAULT_VERIFIER_CHALLENGE) {
      keyBuf.fill(0);
      throw new Error('vaultDecryptFailed');
    }
    return keyBuf;
  } catch (error) {
    keyBuf.fill(0);
    if (error?.code === 'ERR_VAULT_AUTHENTICATION') throw new Error('wrongPassword', { cause: error });
    throw error;
  }
}

export function encryptVaultEntryCredential(plainJson, keyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('storeFailed');
  }
  return `${VAULT_CIPHER_PREFIX}${aeadSeal(plainJson, keyBuf, `${VAULT_ENTRY_AAD_PREFIX}${normalizedEmail}`)}`;
}

export function decryptVaultEntryCredential(storedText, keyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isEncryptedVaultCredential(storedText) || !normalizedEmail) {
    throw new Error('vaultDecryptFailed');
  }
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('vaultLocked');
  }
  const payload = storedText.slice(VAULT_CIPHER_PREFIX.length);
  try {
    return aeadOpen(payload, keyBuf, `${VAULT_ENTRY_AAD_PREFIX}${normalizedEmail}`);
  } catch {
    throw new Error('vaultDecryptFailed');
  }
}

export function encryptVaultMasterCredential(innerText, masterKeyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (
    typeof innerText !== 'string' ||
    !innerText ||
    !normalizedEmail ||
    !Buffer.isBuffer(masterKeyBuf) ||
    masterKeyBuf.length !== VAULT_KEY_LEN
  ) {
    throw new Error('storeFailed');
  }
  return `${VAULT_MASTER_CIPHER_PREFIX}${aeadSeal(
    innerText,
    masterKeyBuf,
    `${VAULT_MASTER_AAD_PREFIX}${normalizedEmail}`
  )}`;
}

export function decryptVaultMasterCredential(storedText, masterKeyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isMasterEncryptedVaultCredential(storedText) || !normalizedEmail) {
    throw new Error('storeFailed');
  }
  if (!Buffer.isBuffer(masterKeyBuf) || masterKeyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('credentialAccessDenied');
  }
  const payload = storedText.slice(VAULT_MASTER_CIPHER_PREFIX.length);
  try {
    return aeadOpen(payload, masterKeyBuf, `${VAULT_MASTER_AAD_PREFIX}${normalizedEmail}`);
  } catch {
    throw new Error('vaultDecryptFailed');
  }
}

export function setUnlockedVaultSessionKey(salt, keyBuf) {
  if (!salt || !Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('storeFailed');
  }
  const nextCopy = Buffer.from(keyBuf);
  if (activeVaultKeyState?.keyBuf) {
    activeVaultKeyState.keyBuf.fill(0);
  }
  activeVaultKeyState = { salt: String(salt), keyBuf: nextCopy };
}

export function lockVaultSession() {
  if (activeVaultKeyState?.keyBuf) {
    activeVaultKeyState.keyBuf.fill(0);
  }
  activeVaultKeyState = null;
}

export function getUnlockedVaultSessionKey(expectedSalt = '') {
  if (!activeVaultKeyState?.keyBuf) return null;
  if (expectedSalt && activeVaultKeyState.salt !== String(expectedSalt)) {
    lockVaultSession();
    return null;
  }
  return activeVaultKeyState.keyBuf;
}

export function isVaultSessionUnlocked(security) {
  if (!security?.enabled) return true;
  return Boolean(getUnlockedVaultSessionKey(security.salt));
}

export function checkVaultUnlockCooldown(nowMs = Date.now()) {
  if (unlockCooldownUntilMs <= nowMs) return 0;
  return Math.max(1, Math.ceil((unlockCooldownUntilMs - nowMs) / 1000));
}

export function recordVaultUnlockFailure(nowMs = Date.now()) {
  unlockFailureCount += 1;
  if (unlockFailureCount >= 5) {
    const delayMs = Math.min(60_000, 5_000 * 2 ** Math.min(4, unlockFailureCount - 5));
    unlockCooldownUntilMs = nowMs + delayMs;
  }
  return checkVaultUnlockCooldown(nowMs);
}

export function resetVaultUnlockFailures() {
  unlockFailureCount = 0;
  unlockCooldownUntilMs = 0;
}

function computeBucketNonceMac(bucket) {
  return createHmac('sha256', ACTION_NONCE_SECRET)
    .update(`ag-acct-nonce:${bucket}`)
    .digest('base64url')
    .slice(0, 32);
}

export function issueAccountActionNonce(nowMs = Date.now()) {
  const bucket = Math.floor(nowMs / ACTION_NONCE_BUCKET_MS).toString(36);
  return `${bucket}.${computeBucketNonceMac(bucket)}`;
}

export function verifyAccountActionNonce(token, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 96) return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const bucketStr = token.slice(0, dotIdx);
  const macStr = token.slice(dotIdx + 1);
  const bucketNum = Number.parseInt(bucketStr, 36);
  if (!Number.isSafeInteger(bucketNum) || bucketNum <= 0) return false;
  const curBucket = Math.floor(nowMs / ACTION_NONCE_BUCKET_MS);
  if (Math.abs(curBucket - bucketNum) > 1) return false;
  const expectedMac = computeBucketNonceMac(bucketNum.toString(36));
  const a = Buffer.from(macStr, 'utf8');
  const b = Buffer.from(expectedMac, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
