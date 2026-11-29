// Online (hosted) version extras: plan badge, usage, upgrade, account page.
// Local version: GET /api/me answers 404, so none of this turns on and the app works exactly as before.
// Contract: research_notes/night/api-contract.md
'use strict';
const money = (c) => (c ? '$' + (c / 100).toFixed(c % 100 ? 2 : 0) : 'Free');
// Small inline payment marks (no external images, CSP stays 'self'). Decorative: the button text says it all.
const PAY_MARK = (w, inner, bg = '#fff', stroke = '#d0d5dd') => `<svg width="${w}" height="18" viewBox="0 0 ${w} 18" aria-hidden="true" focusable="false"><rect x=".5" y=".5" width="${w - 1}" height="17" rx="3" fill="${bg}" stroke="${stroke}"/>${inner}</svg>`;
const PAY_TXT = (x, s, fill, extra = '') => `<text x="${x}" y="12.4" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="${s}" font-weight="700" fill="${fill}" ${extra}>`;
const PAY_LOGOS = {
  card: [
    PAY_MARK(30, `${PAY_TXT(15, 8, '#1A1F71', 'font-style="italic"')}VISA</text>`),
    PAY_MARK(26, '<circle cx="10.5" cy="9" r="5" fill="#EB001B"/><circle cx="15.5" cy="9" r="5" fill="#F79E1B" fill-opacity=".9"/>'),
    PAY_MARK(30, `${PAY_TXT(15, 6.5, '#fff')}AMEX</text>`, '#2E77BC', '#2E77BC'),
    PAY_MARK(38, `${PAY_TXT(19, 6.2, '#000')}Apple Pay</text>`),
    PAY_MARK(34, `${PAY_TXT(9.5, 7.5, '#4285F4')}G</text>${PAY_TXT(21.5, 7, '#3c4043')}Pay</text>`),
  ].join(''),
  paypal: PAY_MARK(46, `${PAY_TXT(17, 8, '#003087', 'font-style="italic"')}Pay</text>${PAY_TXT(31, 8, '#009CDE', 'font-style="italic"')}Pal</text>`),
};
const payLogos = (m) => `<span class="pay-logos" style="display:inline-flex;flex-wrap:wrap;gap:3px;vertical-align:middle">${PAY_LOGOS[m] || ''}</span>`;
const Hosted = {
  on: false, me: null, plans: null,

  /** Called with /api/state. Only the online version sends hosted:true (and "me"). */
  enable(state) {
    if (this.on && state?.me) { this.me = state.me; this.renderPlanBox(); this.applyPlan(state); return; } // fresh usage after each refresh
    if (this.on || !state?.hosted) return;
    this.on = true; this.me = state.me || { plan: {}, usage: {}, user: {} };
    document.documentElement.classList.add('hosted');
    $('#nav-account').hidden = false;
    $('#ai-card').hidden = true;
    $('#sched-card .hint').textContent = 'I search every day at this hour in your time zone, even when your computer is off.';
    this.renderPlanBox();
    this.applyPlan(state);
    // Gmail drafts / sending need Google's verification: until the server turns them on, offer only the Gmail button mode.
    if (!this.me.features?.gmailSending) $$('#apply-mode option').forEach((o) => { if (o.value !== 'show') { o.disabled = true; o.textContent += ' (coming soon)'; } });
    const q = new URLSearchParams(location.search);
    if (q.get('gmail') === 'connected') setTimeout(() => toast('Gmail connected. Nice.'), 400);
    // Never echo the URL text (anyone can craft a link): fixed words per known reason code.
    const GMAIL_REASONS = { access_denied: 'you closed the Google window', cancelled: 'you closed the Google window', expired: 'the link was too old' };
    if (q.get('gmail') === 'error') setTimeout(() => toast("Google sign-in didn't finish" + (GMAIL_REASONS[q.get('reason')] ? ` (${GMAIL_REASONS[q.get('reason')]})` : '') + '. You can try again any time.', 7000), 400);
    if (q.get('checkout') === 'success') {
      // Back from PayPal: ask the server to check the subscription with PayPal right away (it verifies everything),
      // then fall back to waiting for the webhook.
      const sid = q.get('provider') === 'paypal' ? q.get('subscription_id') : null;
      setTimeout(() => this.confirmReturn(sid), 300);
    }
    if (q.get('checkout') === 'cancel') setTimeout(() => toast('Checkout closed. Nothing was charged.'), 400);
    if (q.has('gmail') || q.has('checkout')) history.replaceState(null, '', location.pathname + location.hash);
  },
  /** Plan-dependent bits of the app, refreshed with every /api/state: the daily email toggle and the schedule card
   *  (paid perks since 0016), and the paywall once the free searches are used up. */
  applyPlan(state) {
    const rt = $('#report-toggle-text'), rin = $('#report-toggle input');
    const proTag = '<span class="pro-tag">Pro</span>';
    // Online, "email me" is the daily digest (sent by us, not from the user's Gmail).
    if (rt) rt.innerHTML = !state.digest?.available
      ? 'Daily email <small class="hint" style="font-weight:400">(coming soon)</small>'
      : state.digest.allowed === false
        ? `Email me once a day when I find good fits ${proTag} <small class="hint" style="font-weight:400">(comes with Pro, together with the daily search)</small>`
        : 'Email me once a day when I find good fits <small class="hint" style="font-weight:400">(top 5, one click to unsubscribe)</small>';
    if (rin) rin.disabled = !state.digest?.available || state.digest.allowed === false;
    const card = $('#sched-card');
    if (card) {
      const locked = state.schedule?.allowed === false;
      card.classList.toggle('pro-only', locked);
      $$('#sched-time,#sched-on,#sched-off', card).forEach((el) => (el.disabled = locked));
      let up = $('#sched-up', card);
      if (locked && !up) {
        up = document.createElement('p'); up.id = 'sched-up'; up.className = 'note';
        up.innerHTML = 'The daily search (and the daily email with your best fits) comes with Pro. <button type="button" class="link" data-up>See plans</button>';
        card.appendChild(up);
        up.querySelector('[data-up]').onclick = () => this.upgrade('Let me search for you every day.');
      }
      if (up) up.hidden = !locked;
      $('#sched-card .hint').textContent = locked
        ? 'On Pro I search every day at this hour in your time zone, even when your computer is off.'
        : 'I search every day at this hour in your time zone, even when your computer is off.';
      if (locked) $('#sched-status').innerHTML = proTag;
    }
    this.paywall();
  },
  /** Free searches left in total (null = no total limit on this plan). */
  searchesLeft() {
    const p = this.me?.plan || {}, u = this.me?.usage || {};
    return p.totalRuns ? Math.max(0, p.totalRuns - (u.searchesUsed || 0)) : null;
  },
  usedUpMessage() {
    return `You've used your ${this.me?.plan?.totalRuns || 3} free searches. Pro searches for you twice a day.`;
  },
  /** After the last free search: a friendly paywall on Home instead of the "Find jobs now" button. */
  paywall() {
    const out = this.searchesLeft() === 0;
    const run = $('#run-btn'), more = $('#jobs-run');
    let pw = $('#paywall');
    if (out && !pw && run) {
      pw = document.createElement('div'); pw.id = 'paywall'; pw.className = 'paywall';
      pw.innerHTML = `<p><b>${esc(this.usedUpMessage())}</b> Every good fit I found stays right here.</p><button class="btn big" type="button" data-up>See Pro plans</button>`;
      run.after(pw);
      pw.querySelector('[data-up]').onclick = () => this.upgrade(this.usedUpMessage());
    }
    if (pw) pw.hidden = !out;
    if (run) run.hidden = out;
    if (more) more.textContent = out ? 'Get more searches' : 'Look for more';
    document.documentElement.classList.toggle('free-used-up', out);
  },
  signedOut() { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.hash); },
  async reloadMe() { try { this.me = await api('/api/me'); this.renderPlanBox(); } catch {} return this.me; },

  meter(label, used, max) {
    if (!max) return '';
    const pct = Math.min(100, Math.round((used / max) * 100));
    return `<div class="meter"><div class="meter-top"><span>${esc(label)}</span><span class="mono">${used}/${max}</span></div><div class="prog"><span style="width:${pct}%;${pct >= 90 ? 'background:var(--warn)' : ''}"></span></div></div>`;
  },
  renderPlanBox() {
    const m = this.me, p = m.plan || {}, u = m.usage || {};
    const box = $('#plan-box'); box.hidden = false;
    const paid = (p.priceCents || 0) > 0;
    box.innerHTML = `<div class="plan-box"><div class="plan-top"><span class="plan-badge ${paid ? 'paid' : ''}">${esc(p.name || 'Free')}</span>
      ${paid ? '' : '<button class="link" id="plan-up" type="button">Upgrade</button>'}</div>
      ${this.meter('Jobs I read today', u.aiJobs || 0, p.maxAiJobsPerDay)}
      ${p.totalRuns ? this.meter('Free searches', Math.min(u.searchesUsed || 0, p.totalRuns), p.totalRuns) : this.meter('Searches today', u.runs || 0, p.runsPerDay)}</div>`;
    $('#plan-up')?.addEventListener('click', () => this.upgrade());
  },

  async getPlans() {
    if (!this.plans) this.plans = await api('/api/billing/plans');
    return this.plans;
  },
  planList(plans, current) {
    const gm = !!this.me?.features?.gmailSending; // Gmail drafts/sending are only advertised once they are really live
    // Same words as the landing pricing and the Help limits table (site/index.html, site/help.html).
    const perks = (p) => [
      p.totalRuns ? `${p.totalRuns} free searches` : p.runsPerDay ? `${p.runsPerDay} full search${p.runsPerDay === 1 ? '' : 'es'} a day` : '',
      p.resultsPerRun ? `Top ${p.resultsPerRun} matches per search` : 'Every match, no cap',
      p.allowSchedule ? 'Daily automatic search + email' : '',
      p.maxAiJobsPerDay ? `${p.maxAiJobsPerDay} jobs read by AI a day` : '',
      'One-click "Open in Gmail" emails',
      'Tracker for jobs you applied to',
      gm && p.allowGmail ? `Gmail drafts${p.maxSendsPerDay ? ' and sending' : ''}` : '',
      gm && p.maxDraftsPerDay ? `Up to ${p.maxDraftsPerDay} drafts a day` : '',
    ].filter(Boolean);
    // Price line + an unticked consent box BEFORE the pay buttons (California auto-renewal law); the buttons stay
    // disabled until it is ticked. One button per way to pay (server order: card first, then PayPal).
    const buy = (p) => {
      const ms = p.methods?.length ? p.methods : [{ provider: '', method: 'card' }];
      const price = '$' + (p.priceCents / 100).toFixed(2);
      return `<p class="renew-line">${price} today, then ${price} every month until you cancel. Cancel anytime in Account.</p>
        <label class="consent"><input type="checkbox" data-consent="${esc(p.id)}"> <span>I agree to the <a href="/terms.html" target="_blank" rel="noopener">Terms</a> and that my plan renews monthly until I cancel</span></label>
        <div class="pay-btns">${ms.map((m, i) => m.method === 'paypal'
        ? `<button class="btn small${i ? ' ghost' : ''}" data-buy="${esc(p.id)}" data-provider="${esc(m.provider)}" disabled aria-label="Choose ${esc(p.name)}: pay with PayPal">Pay with PayPal ${payLogos('paypal')}</button>`
        : `<button class="btn small${i ? ' ghost' : ''}" data-buy="${esc(p.id)}" data-provider="${esc(m.provider)}" disabled aria-label="Choose ${esc(p.name)}: pay with card, Apple Pay or Google Pay">Card, Apple Pay, Google Pay</button><span style="display:block">${payLogos('card')}</span>`).join('')}</div>
        <small class="renew" data-tick-hint="${esc(p.id)}"><span class="tick">Tick the box to continue.</span>${ms.some((m) => m.method === 'paypal') ? ' With PayPal you approve the monthly payment in PayPal.' : ''} 14-day money-back.</small>`;
    };
    return `<div class="plans">${plans.map((p) => `<div class="plan ${p.id === current ? 'cur' : ''}">
      <h3>${esc(p.name)}</h3><div class="price">${money(p.priceCents)}<small>${p.priceCents ? ' / month' : ''}</small></div>
      <ul>${perks(p).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      ${p.id === current ? '<span class="tag ok">Your plan</span>' : p.purchasable ? buy(p) : ''}
    </div>`).join('')}</div>
    <p class="note">Clear price in USD. Taxes may be added at checkout where the law requires. Cancel any time from Account. 14-day money-back. Seller: Saba Tchitchinadze (Individual Entrepreneur, Georgia).</p>`;
  },
  async upgrade(reason) {
    let plans;
    try { plans = await this.getPlans(); } catch (e) { return toast(e.message); }
    const d = document.createElement('dialog'); d.className = 'modal';
    d.innerHTML = `<button class="link close" aria-label="Close">✕</button><div class="kicker">Plans</div>
      <h2>${reason ? esc(reason) : 'More jobs, more help.'}</h2>
      <p class="hint">Pick what fits. You can change or cancel any time.</p>${this.planList(plans, this.me.plan?.id)}`;
    document.body.appendChild(d); d.showModal();
    d.querySelector('.close').onclick = () => d.close();
    d.addEventListener('close', () => d.remove());
    const sync = (id) => {
      const on = !!d.querySelector(`[data-consent="${CSS.escape(id)}"]`)?.checked;
      $$(`[data-buy="${CSS.escape(id)}"]`, d).forEach((b) => { if (!this.busy) b.disabled = !on; });
      const h = d.querySelector(`[data-tick-hint="${CSS.escape(id)}"]`);
      if (h) h.classList.toggle('done', on);
    };
    $$('[data-consent]', d).forEach((c) => (c.onchange = () => sync(c.dataset.consent)));
    $$('[data-buy]', d).forEach((b) => (b.onclick = () => this.checkout(b.dataset.buy, b, b.dataset.provider)));
  },
  busy: false,
  async checkout(planId, btn, provider) {
    if (this.busy) return; // double-click / second button while one checkout is opening
    this.busy = true;
    const all = $$('[data-buy]');
    all.forEach((b) => (b.disabled = true));
    if (btn) { btn.dataset.label ||= btn.innerHTML; btn.setAttribute('aria-busy', 'true'); btn.textContent = provider === 'paypal' ? 'Opening PayPal…' : 'Opening checkout…'; }
    let leaving = false;
    try {
      const c = await api('/api/billing/checkout', { json: { planId, ...(provider ? { provider } : {}), consent: true } });
      if (c.kind === 'redirect') {
        // Keep the buttons locked while the browser leaves; if the person comes back with Back, pageshow unlocks them.
        leaving = true;
        addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); }, { once: true });
        location.href = c.url;
        return;
      }
      // Paddle.js is fetched only when the server listed Paddle as an enabled way to pay (off when not configured).
      if (c.kind === 'paddle-js' && ((await this.getPlans()) || []).some((pl) => (pl.methods || []).some((m) => m.provider === 'paddle'))) {
        await new Promise((res, rej) => { if (window.Paddle) return res(); const s = document.createElement('script'); s.src = 'https://cdn.paddle.com/paddle/v2/paddle.js'; s.onload = res; s.onerror = () => rej(new Error("The payment window didn't load. Check your connection and try again.")); document.head.appendChild(s); });
        if (c.environment === 'sandbox') Paddle.Environment.set('sandbox');
        Paddle.Initialize({ token: c.clientToken });
        Paddle.Checkout.open({ items: [{ priceId: c.priceId, quantity: 1 }], customer: c.customer, customData: c.customData, settings: { successUrl: c.successUrl } });
        $('dialog.modal')?.close();
        this.waitForPlan();
      }
    } catch (e) { toast(e.message, 7000); }
    finally {
      if (!leaving) {
        this.busy = false;
        if (btn) { btn.removeAttribute('aria-busy'); btn.innerHTML = btn.dataset.label || 'Choose plan'; }
        // Buttons come back only where the consent box is still ticked.
        all.forEach((b) => (b.disabled = !b.closest('.plan')?.querySelector('[data-consent]')?.checked));
      }
    }
  },
  /** Back from PayPal: the server checks the subscription with PayPal (owner, plan, price, status) and switches the plan on. */
  async confirmReturn(subscriptionId) {
    const before = this.me;
    if (subscriptionId) {
      toast('Confirming your payment…', 8000);
      try {
        const r = await api('/api/billing/confirm', { json: { provider: 'paypal', subscriptionId } });
        if (r.status === 'duplicate') { toast(r.message, 12000); await this.reloadMe(); return this.renderAccount(); }
        if (r.status === 'active') {
          const m = await this.reloadMe();
          toast(`You're on ${m?.plan?.name || 'your new plan'} now. Thank you! A receipt is on its way to your inbox.`, 7000);
          this.renderAccount(); refresh().catch(() => {});
          return;
        }
      } catch {} // fall back to waiting for PayPal's confirmation
    }
    return this.waitForPlan(before);
  },
  /** Access is granted by the payment webhook, so poll until the plan changes. */
  async waitForPlan(snapshot) {
    // Plan + subscription state: re-buying the same plan after cancelling changes only the subscription part.
    const key = (m) => `${m?.plan?.id}|${m?.subscription?.status}|${m?.subscription?.cancelAtPeriodEnd}`;
    const before = key(snapshot || this.me);
    toast('Confirming your payment…', 8000);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const m = await this.reloadMe();
      if (m?.plan?.id && (m.plan.priceCents || 0) > 0 && key(m) !== before) { toast(`You're on ${m.plan.name} now. Thank you!`, 6000); this.renderAccount(); refresh().catch(() => {}); return; }
    }
    // The payment provider's confirmation can be slow: say so instead of going quiet.
    toast("Still waiting for the payment confirmation. If you paid, your plan appears here within a few minutes (reload the page). Nothing is charged twice.", 10000);
  },

  /** Cancel with a clear confirm dialog that names the end date. */
  confirmCancel(name, end) {
    const d = document.createElement('dialog'); d.className = 'modal confirm-cancel';
    d.innerHTML = `<button class="link close" aria-label="Close">✕</button><div class="kicker">Cancel plan</div>
      <h2>Cancel ${esc(name)}?</h2>
      <p>You won't be charged again.${end ? ` You keep ${esc(name)} until <b>${esc(end)}</b>, then you're on Free.` : ''} Your jobs and settings stay.</p>
      <div class="btns" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px"><button class="btn" data-keep>Keep my plan</button><button class="btn ghost" data-go>Cancel plan</button></div>`;
    document.body.appendChild(d); d.showModal();
    d.addEventListener('close', () => d.remove());
    d.querySelector('.close').onclick = () => d.close();
    d.querySelector('[data-keep]').onclick = () => d.close();
    const go = d.querySelector('[data-go]');
    go.onclick = async () => {
      if (go.disabled) return;
      go.disabled = true; go.textContent = 'Cancelling…';
      try {
        await api('/api/billing/cancel', { json: {} });
        d.close();
        toast(`Cancelled. No more charges.${end ? ` You keep ${name} until ${end}.` : ''}`, 8000);
        this.renderAccount();
      } catch (e) { go.disabled = false; go.textContent = 'Cancel plan'; toast(e.message, 7000); }
    };
  },

  async renderAccount() {
    const el = $('#account');
    await this.reloadMe();
    const m = this.me, p = m.plan || {}, s = m.subscription || {}, u = m.usage || {};
    const end = s.currentPeriodEnd ? new Date(s.currentPeriodEnd).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : null;
    const disputed = !!s.disputed;
    const paid = (p.priceCents || 0) > 0 || disputed; // disputed: the plan is paused, but it still exists (and can be cancelled)
    const status = disputed
      ? `<b>Paid features are paused</b> while a payment dispute is open. They come back once it's settled. Questions? Write to hello@snidget.online.`
      : !paid ? 'Free forever, no card needed.'
      : s.status === 'past_due'
        ? `${money(p.priceCents)} a month. <b>Your last payment didn't go through.</b> ${s.provider === 'paypal' ? 'PayPal tries again in a few days: check the card or balance in PayPal to keep your plan.' : 'Please update your payment details in the billing page.'}`
      : `${money(p.priceCents)} a month. ${end ? (s.cancelAtPeriodEnd ? `Ends on ${end}. You won't be charged again.` : `Renews on ${end}.`) : ''}`;
    el.innerHTML = `<div class="head"><div><h1>Account</h1><p>Your plan, your data, your call.</p></div></div>
      <div class="grid2">
        <div class="card">
          <h2>Plan <span class="plan-badge ${paid ? 'paid' : ''}">${esc(disputed ? 'Paused' : p.name || 'Free')}</span></h2>
          <p class="hint" style="margin-top:0">${status}</p>
          ${this.meter('Jobs I read today', u.aiJobs || 0, p.maxAiJobsPerDay)}
          ${p.totalRuns ? this.meter('Free searches used', Math.min(u.searchesUsed || 0, p.totalRuns), p.totalRuns) : this.meter('Searches today', u.runs || 0, p.runsPerDay)}
          ${p.totalRuns
            ? `<p class="note" style="margin:0 0 8px">Free comes with ${p.totalRuns} searches in total (one a day), and each shows your top ${p.resultsPerRun || 20} matches. Pro searches twice a day, shows every match and searches for you automatically.</p>`
            : '<p class="note" style="margin:0 0 8px">Daily limits start fresh tomorrow. <button type="button" class="q" data-hint="Your plan sets how many jobs I can read and how many full searches I can do each day. Good fits you already have are never taken away." aria-label="What are daily limits?">?</button></p>'}
          ${u.drafts ? this.meter('Drafts today', u.drafts, p.maxDraftsPerDay) : ''}
          <div class="btns" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
            ${disputed ? '' : `<button class="btn" id="acc-up">${paid ? 'Change plan' : 'See plans'}</button>`}
            ${paid && s.selfCancel ? '<button class="btn ghost" id="acc-cancel">Cancel plan</button>' : ''}
            ${paid ? `<button class="btn ghost" id="acc-portal">${s.provider === 'paypal' ? 'Open PayPal payments' : 'Cancel, pause or manage billing'}</button>` : ''}
          </div>
          ${paid ? (s.provider === 'paypal'
            ? `<p class="note">${s.selfCancel ? 'Cancel here in one click, or in PayPal under automatic payments. ' : ''}After cancelling you are not charged again and keep your plan until the end of the paid month.</p>`
            : '<p class="note">Cancel takes two clicks in the billing page. You keep your plan until the end of the paid month.</p>') : ''}
        </div>
        <div class="card">
          <h2>Signed in</h2>
          <p style="margin:0 0 14px">${esc(m.user?.email || '')}</p>
          <button class="btn ghost" id="acc-out">Sign out</button>
          <h2 style="margin-top:26px">Need a hand?</h2>
          <p class="hint" style="margin-top:0">Quick answers to common questions.</p>
          <a class="btn ghost" id="acc-help" href="/help.html" target="_blank" rel="noopener">Open Help</a>
          <h2 style="margin-top:26px">Your data</h2>
          <p class="hint" style="margin-top:0">Download everything I keep about you as one file: profile, settings, jobs, marks and search history. No passwords or sign-in keys.</p>
          <button class="btn ghost" id="acc-export">Download my data</button>
        </div>
      </div>
      <p class="legal-line"><a href="/help.html" target="_blank" rel="noopener">Help</a> · <a href="/terms.html" target="_blank" rel="noopener">Terms</a> · <a href="/privacy.html" target="_blank" rel="noopener">Privacy</a> · <a href="/refund.html" target="_blank" rel="noopener">Refunds</a> · <a href="/ai.html" target="_blank" rel="noopener">AI</a> · <a href="/security.html" target="_blank" rel="noopener">Security</a><br>Sold by Saba Tchitchinadze (Individual Entrepreneur, Georgia) · Snidget</p>
      <div class="card danger-zone">
        <h2>Delete my account</h2>
        <p class="hint" style="margin-top:0">This deletes your CV, profile, jobs, history and login, and disconnects Gmail. It can't be undone.${paid ? ' Cancel your plan first so you are not charged again.' : ''}</p>
        <label for="del-confirm">Type <b>DELETE</b> to confirm</label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;max-width:520px"><input type="text" id="del-confirm" autocomplete="off" style="flex:1;min-width:160px"><button class="btn danger" id="acc-del" disabled>Delete everything</button></div>
      </div>`;
    $('#acc-up') && ($('#acc-up').onclick = () => this.upgrade());
    $('#acc-portal') && ($('#acc-portal').onclick = async () => {
      // Open the tab inside the click (mobile browsers block pop-ups opened after a wait), then point it at the page.
      const w = window.open('', '_blank');
      const b = $('#acc-portal'); b.disabled = true;
      try { const r = await api('/api/billing/portal', { json: {} }); if (w) { w.opener = null; w.location.href = r.url; } else location.href = r.url; }
      catch (e) { w?.close(); toast(e.message); }
      finally { b.disabled = false; }
    });
    // PayPal has no billing page of ours: cancel here (stops future charges; the paid month is kept).
    $('#acc-cancel') && ($('#acc-cancel').onclick = () => this.confirmCancel(p.name || 'your plan', end));
    $('#acc-out').onclick = async () => { try { await api('/api/auth/logout', { json: {} }); } catch {} location.href = '/login'; };
    $('#acc-export').onclick = async () => {
      try {
        const r = await fetch('/api/account/export', { headers: { 'x-token': window.TOKEN }, credentials: 'same-origin' });
        if (!r.ok) throw new Error("I couldn't prepare the file. Please try again.");
        const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'snidget-my-data.json'; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      } catch (e) { toast(e.message); }
    };
    $('#del-confirm').oninput = (e) => ($('#acc-del').disabled = e.target.value.trim() !== 'DELETE');
    $('#acc-del').onclick = async () => {
      try { await api('/api/account', { method: 'DELETE', json: { confirm: 'DELETE' } }); store.set('onb', null); store.set('onb.step', null); location.href = '/?deleted=1'; }
      catch (e) { toast(e.message); }
    };
  },
};
window.Hosted = Hosted;
