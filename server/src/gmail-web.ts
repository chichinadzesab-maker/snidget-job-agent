import crypto from 'node:crypto';
import { gmailClient, tokenRequest, type Gmail } from '../../src/gmail.ts';
import type { Config } from './config.ts';
import { decryptToken, encryptToken } from './crypto.ts';
import { tx, type Pool, type Q } from './db.ts';

// Gmail connection for the web: "Web application" OAuth client, state + PKCE, refresh token stored
// encrypted (AES-256-GCM, key in the server's secrets, user id as associated data). Scope gmail.compose only.

const SCOPE = 'https://www.googleapis.com/auth/gmail.compose';

export async function startGmailAuth(pool: Pool, cfg: Config, uid: string, loginHint?: string): Promise<string> {
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  await pool.query(`delete from public.oauth_states where user_id = $1 or expires_at < now()`, [uid]);
  await pool.query('insert into public.oauth_states (state, user_id, verifier) values ($1,$2,$3)', [state, uid, verifier]);
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: cfg.gmail.clientId, redirect_uri: cfg.gmail.redirectUri, response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
    include_granted_scopes: 'false', ...(loginHint ? { login_hint: loginHint } : {}),
  });
}

/** Google redirect -> stored connection. The state row is single use and expires after 10 minutes.
 *  sessionUid = the user logged in in THIS browser: the state must belong to them. Otherwise someone could start a
 *  Gmail connection on their own account, send the Google consent link to a victim, and get the victim's Gmail
 *  token stored on the attacker's account (OAuth login CSRF). */
export async function finishGmailAuth(pool: Pool, cfg: Config, code: string, state: string, sessionUid: string | null): Promise<{ uid: string; email: string }> {
  if (!sessionUid) throw new Error('Please log in first, then connect Gmail again.');
  const row = (await pool.query('delete from public.oauth_states where state = $1 and user_id = $2 returning user_id, verifier, expires_at', [state, sessionUid])).rows[0];
  if (!row) throw new Error('This sign-in link is not valid any more. Please try again.');
  if (new Date(row.expires_at).getTime() < Date.now()) throw new Error('The sign-in took too long. Please try again.');
  const tok = await tokenRequest({
    code, client_id: cfg.gmail.clientId, client_secret: cfg.gmail.clientSecret, redirect_uri: cfg.gmail.redirectUri,
    grant_type: 'authorization_code', code_verifier: row.verifier,
  });
  if (!tok.refresh_token) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and retry.');
  if (!String(tok.scope ?? SCOPE).includes(SCOPE)) throw new Error('Please allow "Manage drafts and send emails" to connect Gmail.');
  const prof: any = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: `Bearer ${tok.access_token}` } })).json();
  if (!prof.emailAddress) throw new Error('Could not read the Gmail address.');
  await saveGmailConnection(pool, cfg, row.user_id, prof.emailAddress, tok.refresh_token);
  return { uid: row.user_id, email: prof.emailAddress };
}

export async function saveGmailConnection(q: Q, cfg: Config, uid: string, email: string, refreshToken: string) {
  const key = cfg.gmail.keys.get(cfg.gmail.keyVersion);
  if (!key) throw new Error('GMAIL_TOKEN_KEY is not set');
  const enc = encryptToken(refreshToken, key, uid);
  await q.query(
    `insert into public.gmail_connections (user_id, google_email, refresh_token_enc, key_version, connected_at, revoked_at)
     values ($1,$2,$3,$4, now(), null)
     on conflict (user_id) do update set google_email = excluded.google_email, refresh_token_enc = excluded.refresh_token_enc,
       key_version = excluded.key_version, connected_at = now(), revoked_at = null`,
    [uid, email, enc, cfg.gmail.keyVersion]);
}

export async function loadRefreshToken(q: Q, cfg: Config, uid: string): Promise<{ email: string; token: string } | null> {
  const r = (await q.query('select google_email, refresh_token_enc, key_version from public.gmail_connections where user_id = $1 and revoked_at is null', [uid])).rows[0];
  if (!r) return null;
  const key = cfg.gmail.keys.get(r.key_version);
  if (!key) throw new Error(`Gmail token key version ${r.key_version} is missing`);
  return { email: r.google_email, token: decryptToken(r.refresh_token_enc, key, uid) };
}

export async function userGmail(pool: Pool, cfg: Config, uid: string): Promise<Gmail | null> {
  const t = await loadRefreshToken(pool, cfg, uid);
  if (!t) return null;
  const g = await gmailClient({ client_id: cfg.gmail.clientId, client_secret: cfg.gmail.clientSecret }, t.token, t.email);
  await pool.query('update public.gmail_connections set last_used_at = now() where user_id = $1', [uid]);
  return g;
}

/** Revokes the token at Google (best effort) and deletes the row. */
export async function disconnectGmail(pool: Pool, cfg: Config, uid: string, fetchImpl: typeof fetch = fetch) {
  let t: { token: string } | null = null;
  try { t = await loadRefreshToken(pool, cfg, uid); } catch { /* key missing: still delete */ }
  if (t) {
    try {
      await fetchImpl('https://oauth2.googleapis.com/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.token }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* Google unreachable: the row is deleted anyway */ }
  }
  await tx(pool, async (c) => { await c.query('delete from public.gmail_connections where user_id = $1', [uid]); });
}
