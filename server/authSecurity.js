import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { generate, generateSecret, generateURI, verify } from 'otplib';

export function parseTotpEncryptionKey(value) {
  if (Buffer.isBuffer(value)) return value.length === 32 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const encoded = value.trim();
  const key = Buffer.from(encoded, 'base64');
  return key.length === 32 && key.toString('base64').replace(/=+$/, '') === encoded.replace(/=+$/, '')
    ? key
    : null;
}

export function encryptTotpSecret(secret, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('TOTP encryption key must be 32 bytes.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    secret_ciphertext: ciphertext.toString('base64'),
    secret_iv: iv.toString('base64'),
    secret_tag: cipher.getAuthTag().toString('base64')
  };
}

export function decryptTotpSecret(record, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('TOTP encryption key must be 32 bytes.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.secret_iv, 'base64'));
  decipher.setAuthTag(Buffer.from(record.secret_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(record.secret_ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

export function hashSecret(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createResetToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashSecret(token) };
}

export function createRecoveryCodes(count = 10) {
  const codes = Array.from({ length: count }, () => {
    const raw = randomBytes(16).toString('hex').toUpperCase();
    return raw.match(/.{1,4}/g).join('-');
  });
  return {
    codes,
    hashes: codes.map(code => hashSecret(normalizeRecoveryCode(code)))
  };
}

export function normalizeRecoveryCode(code) {
  return typeof code === 'string' ? code.replace(/[\s-]/g, '').toUpperCase() : '';
}

export function generateTotpSecret() {
  return generateSecret({ length: 20 });
}

export function createTotpUri(secret, username) {
  return generateURI({
    issuer: 'Banana Quest',
    label: username,
    secret,
    algorithm: 'sha1',
    digits: 6,
    period: 30
  });
}

export async function makeTotp(secret, now) {
  return generate({ secret, digits: 6, period: 30, epoch: Math.floor(now / 1000) });
}

export async function verifyTotp(secret, token, { now = Date.now(), afterTimeStep = null } = {}) {
  if (typeof token !== 'string' || !/^\d{6}$/.test(token)) return null;
  const result = await verify({
    secret,
    token,
    digits: 6,
    period: 30,
    epoch: Math.floor(now / 1000),
    epochTolerance: 30,
    ...(Number.isInteger(afterTimeStep) && afterTimeStep >= 0 ? { afterTimeStep } : {})
  });
  return result.valid ? result.timeStep : null;
}
