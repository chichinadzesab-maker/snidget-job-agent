import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { SECRETS_DIR, ensureDir } from './paths.ts';

// Gmail via its REST API with no extra libraries.
// Scope gmail.compose = create drafts and send. Nothing here reads the inbox.
const SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const CLIENT_FILE = path.join(SECRETS_DIR, 'google-oauth-client.json');
const TOKEN_FILE = path.join(SECRETS_DIR, 'gmail-token.json');

export interface Client { client_id: string; client_secret: string }
interface Token { refresh_token: string; email: string }

function loadClient(): Client {
  if (!fs.existsSync(CLIENT_FILE)) {
    throw new Error('Gmail sign-in is not set up in this app yet (app owner: see README "Gmail sign-in for the app").');
  }
  const j = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8'));
  const c = j.installed ?? j.web ?? j;
  return { client_id: c.client_id, client_secret: c.client_secret };
}

export async function tokenRequest(body: Record<string, string>): Promise<any> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`Google token error: ${data.error} ${data.error_description ?? ''}`);
  return data;
}

/** Opens a web link in the default browser. (explorer.exe breaks on long URLs with "&".) */
export function openUrl(url: string) {
  if (process.platform === 'win32') {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

/** One-time browser sign-in. Stores a refresh token in secrets/gmail-token.json.
 *  onUrl receives the sign-in link so a UI can show it as a backup. */
export async function gmailAuth(onUrl?: (url: string) => void, loginHint?: string): Promise<string> {
  const client = loadClient();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');

  const code = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const c = u.searchParams.get('code');
      if (!c) { res.end(); return; }
      const ok = u.searchParams.get('state') === state;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h2>Gmail connected. You can close this tab.</h2>' : '<h2>State mismatch, try again.</h2>');
      server.close();
      ok ? resolve({ code: c, redirect }) : reject(new Error('OAuth state mismatch'));
    });
    let redirect = '';
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as any).port;
      redirect = `http://127.0.0.1:${port}`;
      const url =
        'https://accounts.google.com/o/oauth2/v2/auth?' +
        new URLSearchParams({
          client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
          access_type: 'offline', prompt: 'consent', state, code_challenge: challenge,
          code_challenge_method: 'S256', ...(loginHint ? { login_hint: loginHint } : {}),
        });
      console.log(`\nOpening Google sign-in. If no browser opens, visit:\n${url}\n`);
      onUrl?.(url);
      openUrl(url);
    });
    setTimeout(() => { server.close(); reject(new Error('Timed out waiting for Google sign-in')); }, 300_000);
  });

  const tok = await tokenRequest({
    code: code.code, client_id: client.client_id, client_secret: client.client_secret,
    redirect_uri: code.redirect, grant_type: 'authorization_code', code_verifier: verifier,
  });
  if (!tok.refresh_token) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and retry.');
  const profile: any = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  })).json();
  ensureDir(SECRETS_DIR);
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ refresh_token: tok.refresh_token, email: profile.emailAddress }, null, 2));
  return profile.emailAddress;
}

export interface Attachment { filename: string; mime: string; data: Buffer }
export interface Mail { to: string; subject: string; text?: string; html?: string; attachments?: Attachment[] }

export interface Gmail {
  email: string;
  createDraft(m: Mail): Promise<string>;
  send(m: Mail): Promise<string>;
}

/** Returns null when Gmail is not connected yet. */
export async function getGmail(): Promise<Gmail | null> {
  if (!fs.existsSync(TOKEN_FILE)) return null;
  const token = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')) as Token;
  return gmailClient(loadClient(), token.refresh_token, token.email);
}

/** Gmail sender from an OAuth client + refresh token (the hosted server keeps tokens in its database). */
export async function gmailClient(client: Client, refreshToken: string, email: string): Promise<Gmail> {
  const token = { refresh_token: refreshToken, email };
  const { access_token } = await tokenRequest({
    refresh_token: token.refresh_token, client_id: client.client_id,
    client_secret: client.client_secret, grant_type: 'refresh_token',
  });
  const call = async (endpoint: string, body: object) => {
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data: any = await res.json();
    if (!res.ok) throw new Error(`Gmail ${endpoint}: ${data.error?.message ?? res.status}`);
    return data.id as string;
  };
  return {
    email: token.email,
    createDraft: (m) => call('drafts', { message: { raw: buildRaw(m) } }),
    send: (m) => call('messages/send', { raw: buildRaw(m) }),
  };
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
const wrap = (s: string) => s.replace(/.{1,76}/g, '$&\r\n');
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

function buildRaw(m: Mail): string {
  const boundary = 'ja_' + crypto.randomBytes(12).toString('hex');
  const lines = [
    `To: ${m.to}`,
    `Subject: ${encodeHeader(m.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
  ];
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64', '', wrap(b64(body))].join('\r\n');
  if (m.html) lines.push(part('text/html', m.html));
  else lines.push(part('text/plain', m.text ?? ''));
  for (const a of m.attachments ?? []) {
    lines.push(
      [
        `--${boundary}`,
        `Content-Type: ${a.mime}; name="${a.filename}"`,
        `Content-Disposition: attachment; filename="${a.filename}"`,
        'Content-Transfer-Encoding: base64',
        '',
        wrap(a.data.toString('base64')),
      ].join('\r\n'),
    );
  }
  lines.push(`--${boundary}--`);
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}
