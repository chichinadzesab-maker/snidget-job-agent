import crypto from 'node:crypto';
import { safeEqual } from './crypto.ts';

// Verifies Supabase access tokens (JWT). Supabase projects sign either with the legacy shared
// secret (HS256) or with asymmetric signing keys (ES256 / RS256) published as JWKS at
// <SUPABASE_URL>/auth/v1/.well-known/jwks.json. mode: 'hs256' | 'jwks' | 'auto' (decide by the token's alg).

export interface JwtClaims { sub: string; email?: string; role?: string; aud?: string | string[]; exp: number; iss?: string; [k: string]: unknown }
export interface JwtOptions {
  mode: 'hs256' | 'jwks' | 'auto';
  secret?: string;
  jwksUrl?: string;
  issuer?: string;
  audience?: string;
  /** For tests: a fixed key set instead of fetching jwksUrl. */
  jwks?: { keys: any[] };
  now?: () => number; // seconds
  fetchImpl?: typeof fetch;
}

const ASYM: Record<string, { hash: string; ec?: boolean }> = {
  RS256: { hash: 'sha256' }, ES256: { hash: 'sha256', ec: true },
};

let jwksCache: { url: string; at: number; keys: any[] } | null = null;

async function getJwks(o: JwtOptions, forceRefresh = false): Promise<any[]> {
  if (o.jwks) return o.jwks.keys;
  if (!o.jwksUrl) throw new Error('JWKS URL not configured');
  if (!forceRefresh && jwksCache && jwksCache.url === o.jwksUrl && Date.now() - jwksCache.at < 10 * 60_000) return jwksCache.keys;
  const res = await (o.fetchImpl ?? fetch)(o.jwksUrl, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
  const keys = ((await res.json()) as any).keys ?? [];
  jwksCache = { url: o.jwksUrl, at: Date.now(), keys };
  return keys;
}

export class JwtError extends Error {}

export async function verifyJwt(token: string, o: JwtOptions): Promise<JwtClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new JwtError('malformed token');
  let header: any, claims: any;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { throw new JwtError('malformed token'); }
  const signed = `${parts[0]}.${parts[1]}`;
  const sig = Buffer.from(parts[2], 'base64url');
  const alg = header.alg;

  if (alg === 'HS256') {
    if (o.mode === 'jwks') throw new JwtError('HS256 not allowed');
    if (!o.secret) throw new JwtError('no HS256 secret configured');
    const expect = crypto.createHmac('sha256', o.secret).update(signed).digest('base64url');
    if (!safeEqual(expect, parts[2])) throw new JwtError('bad signature');
  } else if (ASYM[alg]) {
    if (o.mode === 'hs256') throw new JwtError(`${alg} not allowed`);
    let keys = await getJwks(o);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk && !o.jwks) { keys = await getJwks(o, true); jwk = keys.find((k) => k.kid === header.kid); } // key rotation
    if (!jwk) throw new JwtError('unknown key id');
    if (jwk.alg && jwk.alg !== alg) throw new JwtError('alg mismatch');
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const ok = crypto.verify(ASYM[alg].hash, Buffer.from(signed), ASYM[alg].ec ? { key, dsaEncoding: 'ieee-p1363' } : key, sig);
    if (!ok) throw new JwtError('bad signature');
  } else {
    throw new JwtError(`unsupported alg ${alg}`); // includes "none"
  }

  const now = o.now?.() ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp < now - 30) throw new JwtError('token expired');
  if (typeof claims.nbf === 'number' && claims.nbf > now + 30) throw new JwtError('token not yet valid');
  if (o.audience) {
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(o.audience)) throw new JwtError('wrong audience');
  }
  if (o.issuer && claims.iss !== o.issuer) throw new JwtError('wrong issuer');
  if (typeof claims.sub !== 'string' || !/^[0-9a-f-]{36}$/i.test(claims.sub)) throw new JwtError('no user id');
  if (claims.role && claims.role !== 'authenticated') throw new JwtError('not a user token');
  return claims as JwtClaims;
}

/** HS256 signer (preview login + tests). */
export function signHs256(claims: Record<string, unknown>, secret: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
