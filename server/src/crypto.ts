import crypto from 'node:crypto';

// AES-256-GCM for Gmail refresh tokens. Stored layout: iv (12 bytes) | tag (16 bytes) | ciphertext.
// The key version lives in gmail_connections.key_version so keys can be rotated.

export function encryptToken(plain: string, key: Buffer, aad = ''): Buffer {
  if (key.length !== 32) throw new Error('AES-256 key must be 32 bytes');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function decryptToken(blob: Buffer, key: Buffer, aad = ''): string {
  if (blob.length < 29) throw new Error('Encrypted token is too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export const hmacHex = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');
export const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
