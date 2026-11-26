// Small built-in pages: fallback login, and the PREVIEW-only fake checkout / billing portal.
// They use the landing site's stylesheet (/style.css) so they look like the product.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const shell = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="stylesheet" href="/style.css"><script src="/brand.js"></script>
<style>.box{max-width:440px;margin:8vh auto;padding:28px}.box input{width:100%;padding:12px;margin:10px 0;font-size:1rem;box-sizing:border-box}
.note{background:#fff7e0;border:1px solid #f0d58a;padding:10px 12px;border-radius:8px;font-size:.92rem;margin:12px 0}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px} button.btn{cursor:pointer}</style></head>
<body><div class="card box">${body}</div></body></html>`;

/** Works in both modes: preview shows the magic link on screen; supabase mode uses supabase-js. */
export function loginPage(): string {
  return shell('Log in', `
<h2>Log in or sign up</h2>
<p>Enter your email. We send you a sign-in link (no password).</p>
<form id="f"><input id="email" type="email" required placeholder="you@example.com" autocomplete="email">
<button class="btn" type="submit">Send me a link</button></form>
<div id="msg"></div>
<div id="google" style="display:none;margin-top:14px"><button class="btn ghost" id="g">Continue with Google</button></div>
<script type="module">
const cfg = await (await fetch('/api/auth/config')).json();
const msg = (h) => (document.getElementById('msg').innerHTML = h);
let sb = null;
if (cfg.mode === 'supabase') {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm');
  sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  const { data } = await sb.auth.getSession();
  if (data.session) {
    const r = await fetch('/api/auth/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: data.session.access_token }) });
    if (r.ok) location.href = '/app'; else msg('<p>Login failed, please try again.</p>');
  }
  if (cfg.googleLogin) { document.getElementById('google').style.display = ''; document.getElementById('g').onclick = () => sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + '/login' } }); }
}
document.getElementById('f').onsubmit = async (e) => {
  e.preventDefault();
  const email = document.getElementById('email').value.trim();
  if (sb) {
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + '/login' } });
    msg(error ? '<p>' + error.message + '</p>' : '<p>Check your email and click the link.</p>');
    return;
  }
  const r = await fetch('/api/auth/magic-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
  const j = await r.json();
  if (!r.ok) return msg('<p>' + (j.error || 'Error') + '</p>');
  msg('<div class="note"><b>Preview mode:</b> no email is sent. This is your sign-in link:</div><p><a class="btn" href="' + j.previewLink + '">Open my sign-in link</a></p>');
};
</script>`);
}

export function previewCheckoutPage(plan: { id: string; name: string; price_cents: number }, email: string, csrf: string): string {
  return shell('Checkout (preview)', `
<h2>Checkout — ${esc(plan.name)}</h2>
<div class="note"><b>Preview mode.</b> This is a fake checkout. No card, no money. It sends the same signed webhooks Paddle would send, so your plan really changes.</div>
<p>Account: <b>${esc(email)}</b><br>Price: <b>$${(plan.price_cents / 100).toFixed(2)} / month</b></p>
<form method="post" action="/preview/checkout"><input type="hidden" name="plan" value="${esc(plan.id)}"><input type="hidden" name="csrf" value="${esc(csrf)}">
<div class="row"><button class="btn" name="result" value="paid">Pay (test card)</button><button class="btn ghost" name="result" value="declined">Card declined</button>
<a class="btn ghost" href="/app">Cancel</a></div></form>`);
}

export function previewPortalPage(sub: any, csrf: string): string {
  const btn = (action: string, label: string) => `<button class="btn ghost" name="action" value="${action}">${label}</button>`;
  return shell('Billing (preview)', `
<h2>Manage billing</h2>
<div class="note"><b>Preview mode.</b> A fake customer portal. Each button sends a signed webhook like Paddle.</div>
<p>Plan: <b>${esc(sub.plan_id)}</b> · status <b>${esc(sub.status)}</b>${sub.current_period_end ? ` · paid until ${esc(new Date(sub.current_period_end).toDateString())}` : ''}${sub.cancel_at_period_end ? ' · <b>cancels at period end</b>' : ''}</p>
<form method="post" action="/preview/portal"><input type="hidden" name="csrf" value="${esc(csrf)}"><div class="row">
${btn('cancel_at_end', 'Cancel at period end')}${btn('resume', 'Keep my plan (undo cancel)')}${btn('past_due', 'Simulate failed renewal')}
${btn('renew', 'Simulate renewal paid')}${btn('cancel_now', 'Cancel now')}${btn('switch', sub.plan_id === 'pro' ? 'Switch to Pro' : 'Switch to Max')}</div></form>
<p><a href="/app">Back to the app</a></p>`);
}

/** Daily-email unsubscribe: 'ask' (confirm button), 'done', or 'bad' (link broken). */
export function unsubscribePage(state: 'ask' | 'done' | 'bad', uid: string, token: string): string {
  if (state === 'bad') return shell('Unsubscribe', `<h2>This link doesn't work</h2><p>It may be cut off. Open the app and turn off the daily email in Settings instead.</p><p><a class="btn" href="/app#settings">Open settings</a></p>`);
  if (state === 'done') return shell('Unsubscribed', `<h2>Done. No more daily emails.</h2><p>Your account and jobs stay as they are, and I keep searching for you. You can turn the daily email back on any time in Settings.</p><p><a class="btn ghost" href="/app#jobs">Open my jobs</a></p>`);
  const action = `/unsubscribe?u=${encodeURIComponent(uid)}&t=${encodeURIComponent(token)}`;
  return shell('Unsubscribe', `<h2>Stop the daily email?</h2><p>You won't get the "I found N good fits today" email anymore. Your account and jobs stay.</p>
<form method="post" action="${esc(action)}"><input type="hidden" name="List-Unsubscribe" value="One-Click"><div class="row"><button class="btn" type="submit">Yes, unsubscribe</button><a class="btn ghost" href="/app">Keep it</a></div></form>`);
}

/** Magic-link landing page: opening the link only shows this (email scanners open links); the button POSTs the token to sign in. */
export function signInConfirmPage(token: string): string {
  return shell('Sign in to Snidget', `<h2>Ready to sign in?</h2><p>One tap and you're in. This finishes signing in to Snidget on this device.</p>
<form method="post" action="/api/auth/callback"><input type="hidden" name="token" value="${esc(token)}"><div class="row"><button class="btn" type="submit">Sign in to Snidget</button></div></form>`);
}

/** PREVIEW ONLY: list of every email the server would have sent. */
export function outboxPage(rows: Array<{ id: number; kind: string; to_email: string; subject: string; status: string; error: string | null; headers: any; text_body: string | null; created_at: Date }>): string {
  const items = rows.map((r) => `<tr><td>${esc(new Date(r.created_at).toLocaleString())}</td><td>${esc(r.kind)}</td><td>${esc(r.to_email)}</td>
<td><a href="/dev/outbox/${r.id}" target="_blank">${esc(r.subject)}</a>${r.error ? `<div class="note">${esc(r.error)}</div>` : ''}
${r.headers?.['List-Unsubscribe'] ? `<div style="font-size:.8rem;opacity:.7">List-Unsubscribe: ${esc(r.headers['List-Unsubscribe'])}</div>` : ''}</td><td>${esc(r.status)}</td></tr>`).join('');
  return shell('Outbox (preview)', `<h2>Outbox</h2>
<div class="note"><b>Preview mode.</b> No email leaves this PC. Every email the server would send (sign-in links, daily digests) is listed here. Click a subject to see the email.</div>
<table style="width:100%;border-collapse:collapse;font-size:.92rem" cellpadding="6"><tr style="text-align:left"><th>When</th><th>Kind</th><th>To</th><th>Subject</th><th>Status</th></tr>${items || '<tr><td colspan="5">Nothing yet.</td></tr>'}</table>
<p><a href="/app">Back to the app</a></p>`).replace('max-width:440px', 'max-width:980px');
}

export const escapeHtml = esc;
