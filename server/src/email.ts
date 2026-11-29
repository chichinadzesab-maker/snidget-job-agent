import type { Q } from './db.ts';
import { hmacHex, safeEqual } from './crypto.ts';

// Outgoing email. One small interface, two implementations:
//  - Resend (production): REST API, env RESEND_API_KEY + EMAIL_FROM.
//  - Outbox (preview/tests): nothing leaves the PC; messages are stored in public.email_log and shown at /dev/outbox.
// Every message (both providers) is logged in public.email_log; the full HTML is kept only for the outbox.

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export interface Mailer {
  name: 'resend' | 'outbox';
  send(m: EmailMessage): Promise<{ id: string }>;
}

export function resendMailer(apiKey: string, from: string, fetchImpl: typeof fetch = fetch): Mailer {
  return {
    name: 'resend',
    async send(m) {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, html: m.html, text: m.text, headers: m.headers }),
      });
      const body = await res.json().catch(() => ({})) as { id?: string; message?: string };
      if (!res.ok || !body.id) throw new Error(`Resend answered HTTP ${res.status}: ${body.message ?? 'no id'}`);
      return { id: body.id };
    },
  };
}

/** Preview/test mailer: the message is only stored (sendEmail writes it to email_log with its HTML). */
export function outboxMailer(): Mailer {
  let n = 0;
  return { name: 'outbox', async send() { return { id: `outbox_${Date.now().toString(36)}_${++n}` }; } };
}

/** Sends and logs. Never throws for provider errors: returns ok=false and logs the error (callers decide). */
export async function sendEmail(q: Q, mailer: Mailer, kind: 'login' | 'digest' | 'billing' | 'alert', uid: string | null, m: EmailMessage): Promise<{ ok: boolean; id?: string; error?: string }> {
  let id: string | undefined, error: string | undefined;
  try { id = (await mailer.send(m)).id; } catch (e) { error = (e as Error).message.slice(0, 500); }
  const keepBody = mailer.name === 'outbox';
  await q.query(
    `insert into public.email_log (user_id, kind, to_email, subject, provider, provider_id, status, error, html, text_body, headers)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [uid, kind, m.to, m.subject.slice(0, 300), mailer.name, id ?? null, error ? 'failed' : mailer.name === 'outbox' ? 'outbox' : 'sent', error ?? null,
      keepBody ? m.html : null, keepBody ? m.text : null, JSON.stringify(m.headers ?? {})]);
  return error ? { ok: false, error } : { ok: true, id };
}

// ---------------------------------------------------------------- unsubscribe tokens (no login needed, cannot be guessed)
export const unsubscribeToken = (secret: string, uid: string) => hmacHex(secret, 'unsub:' + uid).slice(0, 32);
export const checkUnsubscribe = (secret: string, uid: string, token: string) =>
  /^[0-9a-f-]{36}$/i.test(uid) && safeEqual(token, unsubscribeToken(secret, uid));
export const unsubscribeUrl = (appUrl: string, secret: string, uid: string) =>
  `${appUrl}/unsubscribe?u=${encodeURIComponent(uid)}&t=${unsubscribeToken(secret, uid)}`;

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const safeUrl = (u: string | null | undefined) => (/^https?:\/\//i.test((u ?? '').trim()) ? (u ?? '').trim() : '#');

export function layout(brand: string, inner: string, footer: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f4f5fb;font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;color:#1d1d2b">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<div style="font-weight:800;font-size:18px;margin-bottom:14px;color:#5b47e0">${esc(brand)}</div>
<div style="background:#fff;border-radius:14px;padding:24px;border:1px solid #e4e4ef">${inner}</div>
<div style="font-size:12px;color:#5f5f73;line-height:1.5;margin-top:16px">${footer}</div>
</div></body></html>`;
}

export interface EmailBrand { brand: string; postalAddress: string; appUrl: string }
/** Footer: brand, plus the postal address once one is set (MAIL_POSTAL_ADDRESS). Our emails are service emails
 *  (sign-in links, the user's own job matches, no ads), so the address is added when available, never a placeholder. */
export const footerLine = (b: EmailBrand) => (b.postalAddress.trim() ? `${b.brand} · ${b.postalAddress.trim()}` : b.brand);

export function loginEmail(b: EmailBrand, to: string, link: string): EmailMessage {
  const html = layout(b.brand, `<h2 style="margin:0 0 10px;font-size:20px">Your sign-in link</h2>
<p style="margin:0 0 18px;line-height:1.5">Press the button to sign in to ${esc(b.brand)}. The link works once and expires in 15 minutes.</p>
<p><a href="${esc(link)}" style="display:inline-block;background:#6d5cff;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700">Sign in</a></p>
<p style="font-size:13px;color:#5f5f73;line-height:1.5">Didn't ask for this? You can safely ignore this email. Nobody can sign in without the link.</p>`,
    `${esc(footerLine(b))}`);
  const text = `Your ${b.brand} sign-in link (works once, expires in 15 minutes):\n${link}\n\nDidn't ask for this? You can safely ignore this email.\n\n${footerLine(b)}`;
  return { to, subject: `Your ${b.brand} sign-in link`, html, text };
}

export interface DigestJob { title: string; company: string; location: string; score: number; reasons: string; url: string; salary?: string | null }

export function digestEmail(b: EmailBrand, to: string, firstName: string, fits: number, maybes: number, top: DigestJob[], unsubUrl: string): EmailMessage {
  const subject = fits === 1 ? 'I found 1 good fit today' : `I found ${fits} good fits today`;
  const hi = firstName ? `Hi ${esc(firstName)},` : 'Hi,';
  const rows = top.map((j) => `<tr><td style="padding:12px 0;border-top:1px solid #eee;vertical-align:top;width:44px">
<div style="font-weight:800;font-size:16px;color:${j.score >= 70 ? '#14935a' : '#b07800'}">${Number(j.score) || 0}</div></td>
<td style="padding:12px 0;border-top:1px solid #eee"><a href="${esc(safeUrl(j.url))}" style="color:#3b2fc9;font-weight:700;text-decoration:none">${esc(j.title)}</a>
<div style="font-size:13px;color:#5f5f73">${esc(j.company)}${j.location ? ' · ' + esc(j.location.length > 80 ? j.location.slice(0, 77) + '…' : j.location) : ''}${j.salary ? ' · ' + esc(j.salary) : ''}</div>
${j.reasons ? `<div style="font-size:14px;line-height:1.45;margin-top:4px">${esc(j.reasons)}</div>` : ''}</td></tr>`).join('');
  const html = layout(b.brand, `<p style="margin:0 0 6px">${hi}</p>
<h2 style="margin:0 0 12px;font-size:21px">${esc(subject)}${maybes ? ` <span style="font-weight:400;color:#5f5f73;font-size:15px">(+${maybes} maybe)</span>` : ''}</h2>
<p style="margin:0 0 8px;line-height:1.5">${top.length < fits ? `Here are the best ${top.length}.` : 'Here they are.'} Each one comes with a short reason why it fits you.</p>
<table style="width:100%;border-collapse:collapse;font-size:15px">${rows}</table>
<p style="margin:20px 0 0"><a href="${esc(b.appUrl)}/app#jobs" style="display:inline-block;background:#6d5cff;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700">See all my jobs</a></p>`,
    `You get this because the daily email is on in your ${esc(b.brand)} settings.
<a href="${esc(unsubUrl)}" style="color:#5f5f73">Unsubscribe from daily emails</a> (one click, you keep your account).<br>${esc(footerLine(b))}`);
  const text = `${firstName ? `Hi ${firstName},` : 'Hi,'}\n\n${subject}${maybes ? ` (+${maybes} maybe)` : ''}.\n\n` +
    top.map((j) => `${j.score}  ${j.title} — ${j.company}\n    ${j.reasons}\n    ${j.url}`).join('\n\n') +
    `\n\nSee all your jobs: ${b.appUrl}/app#jobs\n\nUnsubscribe from daily emails: ${unsubUrl}\n${footerLine(b)}`;
  return {
    to, subject, html, text,
    // RFC 8058 one-click unsubscribe (Gmail / Yahoo bulk sender rules); the https link does it at once, the mailto is
    // the RFC 2369 fallback for mail apps without one-click (it reaches the owner's inbox and is handled by hand).
    headers: { 'List-Unsubscribe': `<${unsubUrl}>, <mailto:hello@snidget.online?subject=unsubscribe>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
