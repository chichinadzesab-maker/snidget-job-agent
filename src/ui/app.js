// Snidget control panel: dashboard, jobs, profile, settings, Gmail & schedule.
// Talks to the local API in src/ui/server.ts (or the same endpoints in the hosted version).
'use strict';
const BRAND = 'Snidget';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Job links come from untrusted sites: only http(s)/mailto, never javascript: or data:.
const safeUrl = (u) => (/^(https?:|mailto:)/i.test(String(u ?? '').trim()) ? String(u).trim() : '#');
const srcLabel = (name) => S?.sources?.find((x) => x.name === name)?.label ?? name;
const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
const set = (o, path, v) => { const ks = path.split('.'); let a = o; ks.slice(0, -1).forEach((k) => (a = a[k] ??= {})); a[ks.at(-1)] = v; };
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const store = {
  get(k) { try { return localStorage.getItem('scoutly.' + k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem('scoutly.' + k) : localStorage.setItem('scoutly.' + k, v); } catch {} },
};
let S = null, JOBS = [], FILTER = 'fits';
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
// Hours from UTC right now, from the browser (e.g. -6 for Austin in winter).
const utcHours = () => { const h = -new Date().getTimezoneOffset() / 60; return Number.isFinite(h) ? h : 0; };
const withZone = (p) => ({ ...p, timezone: TZ, location: { ...(p.location || {}), utcOffset: utcHours() } });
// "New since your last visit" and "viewed" marks are only for this browser.
const LAST_VISIT = Number(store.get('lastVisit') || 0);
store.set('lastVisit', String(Date.now()));
let SEEN = new Set(); try { SEEN = new Set(JSON.parse(store.get('seen') || '[]')); } catch {}
function markSeen(id) { SEEN.add(id); store.set('seen', JSON.stringify([...SEEN].slice(-3000))); }
// The server says "daily at 07:00 (UTC)"; show it in the person's own time zone.
function localTime(txt) {
  return String(txt || "").replace(/(\d{1,2}):(\d{2}) \(UTC\)/, (_, h, m) => {
    const d = new Date(); d.setUTCHours(+h, +m, 0, 0);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  });
}
function ago(iso) {
  const d = (Date.now() - new Date(iso).getTime()) / 864e5;
  return !isFinite(d) ? '' : d < 1 ? 'found today' : d < 2 ? 'found yesterday' : `found ${Math.floor(d)} days ago`;
}

// Calm "waking up" notice: the free server sleeps when nobody visits, so the first request can take ~50 seconds.
const wake = {
  n: 0, timer: 0,
  start() {
    if (this.n++) return;
    this.timer = setTimeout(() => {
      let el = document.getElementById('wake');
      if (!el) { el = document.createElement('div'); el.id = 'wake'; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite');
        el.innerHTML = '<i class="orb live"></i><span><b>Waking up Snidget…</b> I nap when nobody is around. This can take up to a minute. No need to reload.</span>';
        document.body.appendChild(el); }
      el.classList.add('on');
    }, 4000);
  },
  stop() {
    if (--this.n > 0) return;
    this.n = 0; clearTimeout(this.timer); document.getElementById('wake')?.classList.remove('on');
  },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Short technical messages from the server, rewritten in plain words.
const LIMIT_NAMES = { 'limits.maxCandidatesPerRun': 'how many jobs I read per run', 'limits.maxEmailsPerRun': 'how many emails I prepare per run', applyMode: 'what I do with good matches' };
const FRIENDLY = [
  [/^Bad (JSON|job|mark)$|^Unknown (action|plan)$/, "That didn't work. Please reload the page and try again."],
  [/^Bad token/, 'Your page was open for a while. Please reload it and try again.'],
  [/^Time like/, 'Please pick a time, for example 10:00.'],
  [/^Unknown time zone/, "I couldn't read your time zone. Please reload the page and try again."],
  [/^Job not found$|^Not found$/, "I can't find that anymore. Please reload the page."],
  [/^Too large/, 'That file is too big. Please use a PDF under 10 MB.'],
  [/^Already running/, "I'm already on it. Watch the progress on Home."],
];
const friendlyMsg = (m) => (FRIENDLY.find(([re]) => re.test(m)) || [])[1] || m;

async function api(path, { method, json, body } = {}) {
  const headers = { 'x-token': window.TOKEN };
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const m = method || (json !== undefined || body ? 'POST' : 'GET');
  let r, t;
  wake.start();
  try {
    // Reads are retried while the server wakes up (network error or 502/503/504); writes only when the connection never opened.
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 90000);
      try {
        r = await fetch(path, { method: m, headers, body: json !== undefined ? JSON.stringify(json) : body, credentials: 'same-origin', signal: ctl.signal });
        t = await r.text(); clearTimeout(to);
        if (m === 'GET' && [502, 503, 504].includes(r.status) && attempt < 8) { await sleep(3000 + attempt * 1500); continue; }
        break;
      } catch {
        clearTimeout(to);
        if (m === 'GET' && attempt < 8) { await sleep(3000 + attempt * 1500); continue; }
        throw new Error("I can't reach the server right now. Check your internet connection, then try again in a moment.");
      }
    }
  } finally { wake.stop(); }
  let d; try { d = JSON.parse(t); } catch { d = t; }
  if (r.status === 401 && (window.Hosted?.on || d?.login)) { window.Hosted?.signedOut(); throw new Error('Please sign in again.'); }
  if (!r.ok) {
    const friendly = r.status >= 500 ? 'Something broke on my side, not yours. Please try again in a minute.' : "That didn't work. Please try again.";
    const e = new Error(friendlyMsg((d && typeof d === 'object' && typeof d.error === 'string' && d.error) || friendly)); e.status = r.status; e.data = d; throw e;
  }
  return d;
}
function toast(msg, ms = 3800) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), ms);
}
const firstName = () => (S && !S.isExample && S.profile.name ? S.profile.name.trim().split(/\s+/)[0] : '');

// ---------- theme
function setTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  store.set('theme', t || null);
}
$('#theme-btn').onclick = () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');

// ---------- views
function showView(v) {
  $('#app-view').hidden = v !== 'app';
  $('#onb-view').hidden = v !== 'onb';
  $('#auth-view').hidden = v !== 'auth';
  scrollTo(0, 0);
}
function showTab(name) {
  $$('nav.tabs button').forEach((b) => { b.classList.toggle('on', b.dataset.tab === name); if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $$('main section.tab').forEach((s) => s.classList.toggle('on', s.id === name));
  if (name === 'jobs') loadJobs();
  if (name === 'account') window.Hosted?.renderAccount();
  history.replaceState(null, '', '#' + name);
  scrollTo(0, 0);
}
$$('nav.tabs button').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

// ---------- state + home
async function refresh() {
  S = await api('/api/state');
  window.Hosted?.enable(S);
  renderHome(); fillProfile(); fillSettings(); fillSetup();
  return S;
}
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}
function renderHome() {
  const n = firstName(), T = S.totals;
  const hello = $('#hello'); hello.textContent = greeting() + (n ? ', ' : '.');
  if (n) { const m = document.createElement('span'); m.className = 'mark-name'; m.textContent = n + '.'; hello.appendChild(m); }
  $('#hello-sub').textContent = !S.lastRun
    ? "I search about 2,700 job sites, read every posting, and keep only the ones that fit you. Press the button and I'll go hunting."
    : T.fits ? `You have ${T.fits} good fit${T.fits === 1 ? '' : 's'} and ${T.maybes} maybe${T.maybes === 1 ? '' : 's'} waiting. Want me to look for more?`
    : noMatchExplain()?.p || "No great fits yet. New jobs appear every day, so let's try again, or widen your search in My profile.";
  $('#hello-kicker').textContent = S.schedule.on ? `Daily search on · next ${localTime(S.schedule.nextRun) || 'soon'}` : 'Your job scout';
  // Online, Gmail drafts are not available yet: don't show steps or numbers for them (local app: always shown).
  const gmailOn = !S.hosted || !!S.me?.features?.gmailSending;
  const steps = [
    { done: S.cv, t: 'Upload your CV', d: 'I fill in your profile from it. No retyping.', tab: 'profile', b: 'Upload CV' },
    { done: !S.isExample, t: 'Check your profile', d: 'The jobs you want, your country, how you want to work.', tab: 'profile', b: 'Open profile' },
    gmailOn && { done: !!S.gmail.email, t: 'Connect Gmail (optional)', d: S.gmail.email ? 'Connected: ' + S.gmail.email : 'Only if you want email applications prepared for you.', tab: 'setup', b: 'Connect' },
    { done: !!S.lastRun, t: 'Find jobs', d: 'The first search takes a few minutes. Good time for a coffee.', run: true, b: 'Start' },
    S.schedule.allowed === false
      ? { done: false, t: 'Search every day', d: 'A Pro perk: I search by myself each day and email you the best fits.', up: true, b: 'See Pro' }
      : { done: S.schedule.on, t: 'Search every day', d: S.schedule.on ? 'Next search: ' + (localTime(S.schedule.nextRun) || 'scheduled') : 'Optional: I search by myself each day.', tab: 'setup', b: 'Set time' },
  ].filter(Boolean);
  $('#steps').innerHTML = steps.map((s, i) => `<li><div class="num ${s.done ? 'done' : ''}">${s.done ? '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6"><use href="#i-check"/></svg>' : i + 1}</div>
    <div class="t">${esc(s.t)}<small>${esc(s.d)}</small></div>${s.done ? '' : s.up ? `<button class="btn ghost small" data-up>${esc(s.b)}</button>` : s.tab ? `<button class="btn ghost small" data-go="${s.tab}">${esc(s.b)}</button>` : `<button class="btn ghost small" data-run>${esc(s.b)}</button>`}</li>`).join('');
  $$('#steps [data-up]').forEach((b) => (b.onclick = () => window.Hosted?.upgrade('Let me search for you every day.')));
  $$('#steps [data-go]').forEach((b) => (b.onclick = () => showTab(b.dataset.go)));
  $$('#steps [data-run]').forEach((b) => (b.onclick = startRun));
  $('#stats').innerHTML = [
    [T.fits, 'good fits', 'hi'], [T.maybes, 'maybe', 'mid'], gmailOn && [T.drafted, 'email drafts made', ''], [T.evaluated, 'read by the AI', ''], [T.jobsInDb, 'jobs seen', ''],
  ].filter(Boolean).map(([n, l, c]) => `<div class="stat ${c}"><b>${Number(n || 0).toLocaleString()}</b><span>${l}</span></div>`).join('');
  $('#last-run').textContent = S.lastRun?.finishedAt ? 'Last search: ' + new Date(S.lastRun.finishedAt).toLocaleString() : 'No searches yet. The button above is ready when you are.';
  $('#report-link').hidden = !S.hasReport;
  const fits = T.fits || 0;
  $('#nav-count').hidden = !fits; $('#nav-count').textContent = fits;
  renderWeek();
}

// ---------- gentle weekly progress (online version; docs/FEATURES-FEEDBACK-BADGES.md)
// Only good news: hidden until the first application, never "you broke your streak", no nagging.
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
function weekCopy(p) {
  const n = p.thisWeek;
  const line = n === 0 ? 'New week, clean slate.'
    : n === 1 ? '1 application this week. Nice start.'
    : n < 5 ? `${n} applications this week, nice.`
    : n < 10 ? `${n} applications this week. That's real momentum.`
    : `${n} applications this week. Impressive. Rest counts too.`;
  const sub = n === 0
    ? (p.streak >= 2 ? `You applied ${p.streak} weeks in a row before this one. Good rhythm.` : `${plural(p.total, 'application')} tracked so far. Every one is a real shot.`)
    : p.streak >= 2 ? `${p.streak} weeks in a row with at least one application.`
    : p.lastWeek ? `Last week: ${p.lastWeek}. Every one is a real shot.` : 'Every one is a real shot. The market decides, you keep showing up.';
  return { line, sub };
}
async function renderWeek() {
  const card = $('#week-card');
  if (!card || !S?.hosted) return;
  let p;
  try { p = await api('/api/progress'); } catch { card.hidden = true; return; }
  if (!p || !p.total) { card.hidden = true; return; }
  const { line, sub } = weekCopy(p);
  $('#week-line').innerHTML = esc(line) + (p.streak >= 2 ? ` <span class="streak" title="Weeks in a row with at least one application">${p.streak} weeks in a row</span>` : '');
  $('#week-sub').textContent = sub;
  const max = Math.max(1, ...p.weeks);
  $('#week-bars').setAttribute('role', 'img');
  $('#week-bars').setAttribute('aria-label', 'Applications in the last 8 weeks, oldest first: ' + p.weeks.join(', '));
  $('#week-bars').innerHTML = p.weeks.map((w, i) => `<span class="${i === p.weeks.length - 1 ? 'now' : ''} ${w ? '' : 'zero'}" style="--h:${Math.round((w / max) * 100)}%" title="${i === p.weeks.length - 1 ? 'This week' : plural(p.weeks.length - 1 - i, 'week') + ' ago'}: ${w}"><i></i></span>`).join('') +
    '<small>8 weeks</small><small>now</small>';
  card.hidden = false;
}

// ---------- run (shared with onboarding)
const PHASES = ['Searching job sites', 'Quick filter', 'Reading jobs with AI', 'Preparing emails', 'Your shortlist'];
// Light "while I search" lines for waiting screens (docs/VOICE.md: jokes are on the job market, never on the user).
const WAIT_LINES = [
  'Spotting the "entry level, 5+ years required" ones.',
  'Reading the fine print so you don\'t have to.',
  'Doing the scrolling. You do the deciding.',
  'Recruiters ghost. I don\'t. Still here, still searching.',
  'Looking past every "competitive salary" for an actual number.',
  'Skipping the obvious scams. You\'re welcome.',
  'Reading postings like a person would, not just matching keywords.',
  'No cover letters were harmed in this search.',
  'Checking which "fast-paced environments" are actually a good fit.',
  'Flying past the duplicates so you see each job once.',
];
const waitLine = () => WAIT_LINES[Math.floor(Date.now() / 14000) % WAIT_LINES.length];
function parseRun(lines) {
  const st = { phase: 0, srcTotal: 0, srcDone: 0, sites: 0, jobs: 0, fresh: 0, aiDone: 0, aiTotal: 0, fits: 0, maybes: 0, toAi: 0 };
  for (const l of lines) {
    let m;
    if ((m = l.match(/^(\d)\. /))) st.phase = +m[1];
    else if ((m = l.match(/Searching (\d+) job sites \((\d+) sources\)/))) { st.sites = +m[1]; st.srcTotal = +m[2]; }
    else if ((m = l.match(/^\s+\S.*?\s+(\d+) jobs, (\d+) new/)) && st.phase === 1) { st.srcDone++; st.jobs += +m[1]; st.fresh += +m[2]; }
    else if (st.phase === 1 && /^\s+\S.*\sfailed: /.test(l)) st.srcDone++;
    else if ((m = l.match(/(\d+) to AI/))) st.toAi = +m[1];
    else if ((m = l.match(/AI batch (\d+)\/(\d+)/))) { st.aiDone = +m[1]; st.aiTotal = +m[2]; }
    else if ((m = l.match(/(\d+) scored: (\d+) apply, (\d+) maybe/))) { st.fits = +m[2]; st.maybes = +m[3]; st.aiDone = st.aiTotal; st.aiRead = +m[1]; }
    // Online version log lines (server/src/worker.ts): the job sites are searched once a day for everyone.
    else if ((m = l.match(/^(\d+) new jobs checked: (\d+) filtered out by free rules, (\d+) sent to the AI/))) { st.phase = Math.max(st.phase, 2); st.jobs = +m[1]; st.toAi = +m[3]; st.hosted = true; }
    else if (/^AI is checking your matches/.test(l)) st.phase = 3;
    // Final headline (both versions): counts use the user's minimum score, so they match the Jobs tab.
    if ((m = l.match(/^\s*Found (\d+) jobs that fit you \(\+(\d+) maybe\)/))) { st.fits = +m[1]; st.maybes = +m[2]; st.phase = 5; }
  }
  if (st.hosted) {
    st.sites = (S?.sources || []).filter((x) => S.settings?.sources?.[x.name] !== false && !x.needsKey).reduce((n, x) => n + x.sites, 0);
    if (st.phase >= 5 || st.fits || st.maybes) st.aiRead = st.toAi;
  }
  const f = st.srcTotal ? st.srcDone / st.srcTotal : 0;
  st.pct = st.phase <= 1 ? 3 + 52 * f : st.phase === 2 ? 58 : st.phase === 3 ? 62 + 26 * (st.aiTotal ? st.aiDone / st.aiTotal : 0) : st.phase === 4 ? 92 : 97;
  return st;
}
function phaseChips(st, finished) {
  // Online without Gmail drafts the "Preparing emails" step does nothing, so it isn't shown (indexes stay the same).
  const emailsOn = !S?.hosted || !!S?.me?.features?.gmailSending;
  return PHASES.map((p, i) => (i === 3 && !emailsOn ? '' : `<span class="phase ${finished || st.phase > i + 1 ? 'done' : st.phase === i + 1 ? 'now' : ''}">${p}</span>`)).join('');
}
function statusLine(st) {
  if (st.phase <= 1) return st.srcTotal ? `Searching ${st.sites.toLocaleString()} job sites… ${st.srcDone} of ${st.srcTotal} groups done, ${st.jobs.toLocaleString()} jobs seen` : 'Stretching my wings…';
  if (st.phase === 2) return 'Tossing out the obvious no-gos…';
  if (st.phase === 3) return st.aiTotal ? `Reading postings with AI: part ${st.aiDone} of ${st.aiTotal}` : `Reading the ${st.toAi ? st.toAi.toLocaleString() + ' most promising' : 'most promising'} postings with AI…`;
  if (st.phase === 4) return 'Writing your application emails…';
  return 'Putting your shortlist together…';
}
// Online, raw server errors ("relation … does not exist") mean nothing to customers: show one friendly line instead.
// (The technical text stays in the server log for us.)
const TECH = /^(Error:|s*at |relation |TypeError|ReferenceError|SyntaxError|ECONN|fetch failed)/;
function colorLog(lines) {
  if (window.Hosted?.on) {
    let said = false;
    lines = lines.flatMap((l) => (TECH.test(l) ? (said ? [] : (said = true, ['! Something broke on my side, not yours. It is logged and I am on it.'])) : [l]));
  }
  return lines.map((l) => {
    const e = esc(l);
    if (/^\d\. /.test(l)) return `<span class="h">${e}</span>`;
    if (/failed|^\s*!|Error/i.test(l)) return `<span class="warn">${e}</span>`;
    if (/\b\d+ new\b|apply|✉/.test(l)) return `<span class="ok">${e}</span>`;
    return e;
  }).join('\n');
}
async function startRun() {
  // Free searches used up (online Free plan): the plans instead of a search that would only be refused.
  if (window.Hosted?.on && Hosted.searchesLeft() === 0) return Hosted.upgrade(Hosted.usedUpMessage());
  // No CV yet: go straight to the CV step instead of a search with nothing to look for.
  if (S?.isExample && typeof startOnboarding === 'function') { toast('Upload your CV first, so I know which jobs to look for.'); return startOnboarding(true); }
  try { await api('/api/run', { json: {} }); showTab('home'); pollRun(); }
  catch (e) {
    if (e.data?.need === 'cv') { toast(e.message); return typeof startOnboarding === 'function' ? startOnboarding(true) : showTab('profile'); }
    if (e.status === 429 && window.Hosted?.on && (e.data?.limit === 'total' || e.data?.limit === 'daily' || /(runs?|search(es)?) for today|today's (run|search)/.test(e.message))) {
      if (e.data?.limit === 'total') Hosted.reloadMe().then(() => refresh()).catch(() => {});
      return Hosted.upgrade(e.message);
    }
    toast(e.status === 409 ? "I'm already on it. Watch the progress on Home." : e.message); if (e.status === 409) pollRun();
  }
}
$('#run-btn').onclick = startRun;
$('#jobs-run').onclick = startRun;
function setAgent(on) {
  $('#agent-dot').classList.toggle('on', on); $('#orb').classList.toggle('live', on);
  $('#agent-text').textContent = on ? 'Snidget is hunting…' : 'Snidget is resting';
}
async function pollRun() {
  let r;
  try { r = await api('/api/run'); } catch (e) { return setTimeout(pollRun, 3000); }
  if (r.running) pollRun.live = true;
  const st = parseRun(r.lines), card = $('#run-card');
  card.classList.add('on'); setAgent(r.running);
  const log = $('#log'); log.innerHTML = colorLog(r.lines) || 'Starting…'; log.scrollTop = log.scrollHeight;
  $('#run-radar').classList.toggle('idle', !r.running);
  const pct = r.running ? Math.round(st.pct) : 100;
  $('#run-prog').style.width = pct + '%'; $('#run-pct').textContent = pct + '%';
  $('#run-phases').innerHTML = phaseChips(st, !r.running && r.exitCode === 0);
  $('#run-btn').disabled = r.running; $('#jobs-run').disabled = r.running;
  $('#run-btn').textContent = r.running ? 'Hunting… (a few minutes)' : 'Find jobs now';
  // the Scout on Home (flight.js) follows the real progress
  document.dispatchEvent(new CustomEvent('snidget:run', { detail: { running: r.running, pct, exitCode: r.exitCode, st, live: !!pollRun.live } }));
  if (r.running) {
    $('#run-title').textContent = r.waitingForAi ? 'The AI is reading your jobs (this can take up to an hour). You can close this page. I keep going without you.' : r.status === 'queued' ? "You're next in line. I'll start in a moment." : statusLine(st);
    $('#last-run').textContent = waitLine();
    return setTimeout(pollRun, 1500);
  }
  if (r.exitCode === 0) {
    $('#run-title').textContent = st.fits || st.maybes ? `Back from the hunt: ${st.fits} good fit${st.fits === 1 ? '' : 's'} and ${st.maybes} maybe${st.maybes === 1 ? '' : 's'} this round.` : "Back from the hunt. Nothing new worth bringing back this time. I'll keep checking.";
    if (pollRun.live) toast(st.fits || st.maybes ? 'Done! Your jobs are in the Jobs tab.' : "Done. Nothing new this time, but I'll keep looking.");
  } else if (r.exitCode !== null) {
    // A reason the user can act on (no CV, plan limits) is shown as it is; only real failures get the generic line.
    const why = (r.lines || []).at(-1) || '';
    const actionable = /Upload your CV|add job titles|comes with Pro|search(es)? (for today|left|in total)|free searches/i.test(why);
    $('#run-title').textContent = actionable ? why : window.Hosted?.on
      ? "That search didn't finish. It's a problem on my side, not yours. Press Find jobs now to try again (it won't use up today's search)."
      : 'That search hit a problem. The details below say what happened.';
    if (!window.Hosted?.on) card.querySelector('details').open = true;
    if (pollRun.live) toast('The search stopped with an error. The details are on Home.');
  }
  pollRun.live = false;
  refresh().catch(() => {});
}

// ---------- jobs
const STAGES = { applied: 'Applied', interviewing: 'Interviewing', offer: 'Offer', rejected: 'Rejected' };
const CH = { email: ['Email: I can prepare it', 'ok'], public_form: ['Public form', 'ok'], account: ['Needs your account', 'warn'], unknown: ['Open the link to apply', ''] };
async function loadJobs() {
  try { JOBS = await api('/api/jobs'); renderJobs(); }
  catch (e) { $('#job-list').innerHTML = `<div class="card empty"><h3>I couldn't load your jobs.</h3><p>${esc(e.message)}</p><button class="btn ghost" onclick="loadJobs()">Try again</button></div>`; }
}
const EMPTY = {
  fits: ['No good fits yet', "Press the button and I'll search about 2,700 sites for you. The first search takes a few minutes.", true],
  maybe: ['No maybes right now', 'Maybes are jobs that could work but have a catch, like one missing skill. None at the moment.'],
  drafts: ['No drafts', 'When you pick "Prepare emails in my Gmail Drafts" in Settings, the ready emails show up here.'],
  applied: ['Nothing tracked yet', 'Press "I applied" on any job and it moves here, so you can follow every stage. No spreadsheet needed.'],
  hidden: ['Nothing hidden', 'Jobs you hide land here, in case you change your mind. Bring them back any time.'],
};
// Friendly reason when the last run found no job to read (never a silent empty page).
function noMatchExplain() {
  const st = S?.lastRun?.stats;
  if (!st || st.candidates || !st.pending || (S?.totals?.evaluated || 0) > 0) return null;
  const w = st.why || {}, n = Number(st.pending).toLocaleString();
  const roles = (S.profile?.targetRoles || []).slice(0, 2).map((r) => '"' + r + '"').join(' and ');
  const modes = S.profile?.preferences?.workModes || [];
  const place = [modes.includes('remote') ? 'remote' : '', S.profile?.location?.country || ''].filter(Boolean).join(' or ') || 'your places';
  const p = w.title > 0
    ? 'I checked ' + n + ' jobs. ' + Number(w.title).toLocaleString() + ' were open to you (' + place + '), but none had a title like ' + (roles || 'your roles') + '. Try adding job titles that employers really use, for example "Data Scientist" or "ML Engineer", or allow more countries.'
    : 'I checked ' + n + ' jobs, but almost none can be done from ' + place + '. Try allowing more countries or other ways of working (hybrid, on-site), and add a few more job titles.';
  return { h: 'No jobs matched your search yet', p };
}
// Free plan (online): each search shows its top 20; the server keeps the rest locked and only sends their count.
function lockedTeaser() {
  const L = S?.totals?.locked;
  if (!L || !window.Hosted?.on) return '';
  const n = FILTER === 'fits' ? L.fits : FILTER === 'maybe' ? L.maybes : 0;
  if (!n) return '';
  const what = FILTER === 'fits' ? (n === 1 ? 'good fit' : 'good fits') : (n === 1 ? 'maybe' : 'maybes');
  const per = S?.me?.plan?.resultsPerRun || 20;
  return `<div class="card locked-teaser" role="note"><div class="lt-txt"><b>+${n.toLocaleString()} more ${what} found</b>
    <p>Free shows the top ${per} of each search. The rest are waiting for you. Unlock them with Pro.</p></div>
    <button class="btn" type="button" data-unlock>Unlock with Pro</button></div>`;
}
function renderJobs() {
  // Good fit = AI said "apply" AND the score reaches the user's own minimum (Strict/Balanced/Wide).
  // Bold mode lets the AI say "apply" from 40, so lower ones go to Maybe. (The servers already do this; kept here too.)
  const min = Number(S?.settings?.limits?.minScore ?? 60);
  const good = (j) => j.verdict === 'apply' && (Number(j.score) || 0) >= min;
  const groups = {
    fits: JOBS.filter((j) => good(j) && !j.mark),
    maybe: JOBS.filter((j) => (j.verdict === 'maybe' || (j.verdict === 'apply' && !good(j))) && !j.mark),
    drafts: JOBS.filter((j) => j.status === 'drafted' && !j.mark),
    applied: JOBS.filter((j) => STAGES[j.mark] || (j.status === 'sent' && !j.mark)),
    hidden: JOBS.filter((j) => j.mark === 'hidden'),
  };
  const names = { fits: 'Good fits', maybe: 'Maybe', drafts: 'Drafts in Gmail', applied: 'My applications', hidden: 'Hidden' };
  // Gmail drafts are not available online yet: show the tab only when drafts exist.
  if (!groups.drafts.length && FILTER !== 'drafts') delete names.drafts;
  $('#filters').innerHTML = Object.keys(names).map((k) => `<button role="tab" aria-selected="${k === FILTER}" data-f="${k}" class="${k === FILTER ? 'on' : ''}">${names[k]}<i>${groups[k].length}</i></button>`).join('');
  $$('#filters button').forEach((b) => (b.onclick = () => { FILTER = b.dataset.f; renderJobs(); }));
  const items = groups[FILTER];
  const T = S?.totals || {};
  $('#coverage').textContent = T.jobsInDb ? `So far I've seen ${Number(T.jobsInDb).toLocaleString()} jobs, read ${Number(T.evaluated || 0).toLocaleString()} with AI, and kept ${T.fits || 0} good fit${T.fits === 1 ? "" : "s"} for you.` : '';
  const [h, p, cta] = EMPTY[FILTER];
  const why = FILTER === 'fits' && !items.length ? noMatchExplain() : null;
  $('#job-list').innerHTML = items.length ? items.map(jobCard).join('') + lockedTeaser()
    : why ? `<div class="card empty"><h3>${esc(why.h)}</h3><p>${esc(why.p)}</p><button class="btn" data-empty-edit>Edit my search</button></div>`
    : `<div class="card empty">${FILTER === 'fits' ? '<div class="art" role="img" aria-label="A calm desk by a window"></div>' : ''}<h3>${h}</h3><p>${p}</p>${cta && !S?.lastRun ? '<button class="btn" data-empty-run>Find jobs now</button>' : ''}</div>`;
  $$('[data-empty-run]').forEach((b) => (b.onclick = startRun));
  $$('[data-unlock]').forEach((b) => (b.onclick = () => window.Hosted?.upgrade('Unlock every good fit I find.')));
  $$('[data-empty-edit]').forEach((b) => (b.onclick = () => showTab('profile')));
  $$('#job-list [data-open]').forEach((a) => a.addEventListener('click', () => { markSeen(a.dataset.open); a.closest('.job')?.classList.add('seen'); }));
  $$('#job-list [data-mark]').forEach((b) => (b.onclick = async () => {
    try {
      await api('/api/jobs/mark', { json: { jobId: b.dataset.id, mark: b.dataset.mark || null } });
      toast(b.dataset.mark === 'applied' ? 'Nice one. Moved to My applications. Fingers crossed they actually reply.' : b.dataset.mark === 'hidden' ? "Hidden. I won't show it again." : 'Moved back.');
      loadJobs(); refresh();
    } catch (e) { toast(e.message); }
  }));
  $$('#job-list [data-stage]').forEach((sel) => (sel.onchange = async () => {
    try { await api('/api/jobs/mark', { json: { jobId: sel.dataset.stage, mark: sel.value } }); toast({ offer: 'An offer! Congratulations, you earned this.', interviewing: "An interview! You've got this.", rejected: 'Their loss. Marked as Rejected. On to the next one.' }[sel.value] || 'Stage: ' + STAGES[sel.value]); loadJobs(); }
    catch (e) { toast(e.message); }
  }));
  $$('#job-list [data-vote]').forEach((b) => (b.onclick = () => {
    const j = JOBS.find((x) => x.id === b.dataset.id);
    sendVote(b.dataset.id, j?.vote === b.dataset.vote ? null : b.dataset.vote); // tap again = take it back
  }));
  $$('#job-list [data-reason]').forEach((b) => (b.onclick = () => {
    if (!b.dataset.reason) { REASON_OPEN.delete(b.dataset.id); renderJobs(); return; }
    sendVote(b.dataset.id, 'down', b.dataset.reason);
  }));
  $$('#job-list [data-report]').forEach((b) => (b.onclick = () => reportJob(b.dataset.report)));
}
// ---------- job badges + thumbs up/down (docs/FEATURES-FEEDBACK-BADGES.md)
// Badges come from the server (free text rules in src/pipeline/badges.ts), most valuable first, max 3.
// The first one gets the quiet metal finish; the others stay plain so the card never looks busy.
const BADGE_ICON = { salary: 'i-coin', visa: 'i-pass', remote: 'i-globe', fresh: 'i-spark', email: 'i-mail', fit: 'i-star' };
function badgeRow(badges) {
  if (!badges.length) return '';
  return `<ul class="lux" aria-label="Highlights">${badges.map((b, i) => `<li class="lux-badge k-${esc(b.kind)}${i === 0 ? ' top' : ''}" title="${esc(b.title)}">
    <svg aria-hidden="true" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><use href="#${BADGE_ICON[b.kind] || 'i-dot'}"/></svg><span>${esc(b.label)}</span><span class="sr">: ${esc(b.title)}</span></li>`).join('')}</ul>`;
}
// Thumbs show only where the server stores them (online). The local app sends no "vote" field.
const REASON_OPEN = new Set();
const REASONS = [['level', 'Not my level'], ['field', 'Wrong field'], ['location', 'Location'], ['company', 'Company']];
function thumbs(j) {
  if (!('vote' in j)) return '';
  const b = (v, label) => `<button type="button" class="thumb ${v}" data-vote="${v}" data-id="${esc(j.id)}" aria-pressed="${j.vote === v}" aria-label="${label}" title="${label}">
    <svg aria-hidden="true" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><use href="#i-thumb"/></svg></button>`;
  return `<span class="thumbs" role="group" aria-label="Teach Snidget your taste">${b('up', 'More like this')}${b('down', 'Fewer like this')}</span>`;
}
function reasonRow(j) {
  return `<div class="why-not" role="group" aria-label="What was off? Optional">
    <span>What was off? <small>Optional, one tap.</small></span>
    ${REASONS.map(([k, l]) => `<button type="button" class="chip-btn" data-reason="${k}" data-id="${esc(j.id)}" aria-pressed="${j.voteReason === k}">${l}</button>`).join('')}
    <button type="button" class="link" data-reason="" data-id="${esc(j.id)}">Skip</button></div>`;
}
// Report this job (online only, like the thumbs): gone from this user's list at once, for everyone after a few reports.
function reportBtn(j) {
  if (!('vote' in j)) return '';
  return `<button type="button" class="link report-job" data-report="${esc(j.id)}" title="Report this job">Report</button>`;
}
async function reportJob(id) {
  if (!confirm('Report this job? It will be removed from your list.')) return;
  try {
    await api('/api/jobs/report', { json: { jobId: id } });
    JOBS = JOBS.filter((x) => x.id !== id);
    renderJobs();
    toast("Thanks for telling me. It won't show up again.");
    refresh();
  } catch (e) { toast(e.message); }
}
async function sendVote(id, vote, reason = null) {
  const j = JOBS.find((x) => x.id === id);
  if (!j) return;
  const before = { vote: j.vote, voteReason: j.voteReason };
  j.vote = vote; j.voteReason = vote === 'down' ? reason : null;
  if (vote === 'down' && reason == null) REASON_OPEN.add(id); else REASON_OPEN.delete(id);
  renderJobs();
  try {
    await api('/api/jobs/feedback', { json: { jobId: id, vote, reason } });
    toast(reason ? "Thanks. I'll aim better on the next search." : vote === 'up' ? 'Noted. More like this.' : vote === 'down' ? 'Got it. Fewer of these.' : "Okay, I'll forget that one.");
  } catch (e) { Object.assign(j, before); REASON_OPEN.delete(id); renderJobs(); toast(e.message); }
  // keep keyboard focus where it was (the list was drawn again)
  const sel = reason != null ? `[data-reason="${reason}"][data-id="${CSS.escape(id)}"]` : `[data-vote="${vote || 'up'}"][data-id="${CSS.escape(id)}"]`;
  ($(sel) || $(`[data-vote][data-id="${CSS.escape(id)}"]`))?.focus();
}

/** Some boards list 100+ countries: show the first few and a count, full list on hover. */
function shortLoc(loc) {
  if (!loc) return 'location not stated';
  const parts = String(loc).split(/,\s*/);
  if (parts.length <= 4 && loc.length <= 90) return esc(loc);
  return `<span title="${esc(loc)}">${esc(parts.slice(0, 3).join(', '))} and ${parts.length - 3} more</span>`;
}
function jobCard(j) {
  const [chLabel, chCls] = j.channel === 'email' && j.status === 'listed' ? ['Apply by email: ' + j.target, 'ok'] : CH[j.channel || 'unknown'] || CH.unknown;
  const listedEmail = j.channel === 'email' && j.status === 'listed';
  // Email jobs: a ready email in Gmail (no Google connection needed), the user attaches the CV and presses Send.
  const mail = listedEmail && window.Compose ? Compose.links(j, S?.profile) : null;
  const applyHref = listedEmail ? (mail ? mail.mailto : j.url)
    : j.channel && j.channel !== 'email' && j.target ? j.target : j.url;
  const badges = Array.isArray(j.badges) ? j.badges.slice(0, 3) : [];
  const has = (k) => badges.some((b) => b.kind === k);
  const tags = [
    // The "Easy apply" badge already says it; the address is in its description.
    j.channel && j.channel !== 'unknown' && !(listedEmail && has('email')) ? `<span class="tag ${chCls}">${esc(chLabel)}</span>` : '',
    j.status === 'drafted' ? '<span class="tag ok">Draft ready in Gmail</span>' : '',
    j.status === 'sent' ? '<span class="tag ok">Sent</span>' : '',
    j.workMode && !has('remote') ? `<span class="tag">${j.workMode === 'remote' && j.remoteRegion ? 'Remote · ' + esc(j.remoteRegion) + ' only' : { remote: 'Remote', hybrid: 'Hybrid', onsite: 'Office' }[j.workMode] || 'Work type unclear'}</span>` : '',
    j.eligibility === 'maybe' ? '<span class="tag warn">Check it is open to your country</span>' : '',
    j.salary && !has('salary') ? `<span class="tag">${esc(j.salary)}</span>` : '',
    SEEN.has(j.id) ? '<span class="tag">Viewed</span>' : '',
  ].join('');
  const isNew = LAST_VISIT && j.foundAt && new Date(j.foundAt).getTime() > LAST_VISIT;
  const tracked = STAGES[j.mark] || (j.status === 'sent' && !j.mark);
  const markBtns = tracked
    ? `<select class="stage" aria-label="Stage" data-stage="${esc(j.id)}">${Object.entries(STAGES).map(([k, l]) => `<option value="${k}" ${(j.mark || 'applied') === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
       <button class="btn ghost small" data-id="${esc(j.id)}" data-mark="">Undo</button>`
    : j.mark ? `<button class="btn ghost small" data-id="${esc(j.id)}" data-mark="">Bring back</button>`
    : `<button class="btn ghost small" data-id="${esc(j.id)}" data-mark="applied">I applied</button>
       <button class="link" data-id="${esc(j.id)}" data-mark="hidden">Hide</button>`;
  const sc = Math.max(0, Math.min(100, Number(j.score) || 0));
  return `<article class="card job ${SEEN.has(j.id) ? 'seen' : ''}">
    <div class="ring ${sc >= 70 ? 'hi' : sc >= 50 ? 'mid' : ''}" style="--p:${sc}" role="img" aria-label="Match score ${sc} of 100" title="Match score ${sc} of 100"><b>${sc}</b></div>
    <div class="body">
      ${isNew ? '<span class="new">New</span>' : ''}<a class="title" data-open="${esc(j.id)}" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener noreferrer">${esc(j.title)}</a>
      <div class="meta">${esc(j.company)} · ${shortLoc(j.location)} · via ${esc(srcLabel(j.source))}${j.foundAt ? ' · ' + esc(ago(j.foundAt)) : ''}</div>
      ${j.reasons ? `<div class="why"><b>Why it fits:</b> ${esc(j.reasons)}</div>` : ''}
      ${j.missing ? `<div class="meta">Might be missing: ${esc(j.missing)}</div>` : ''}
      ${badgeRow(badges)}
      <div class="tags">${tags}</div>
      <div class="actions">
        ${j.status === 'drafted' ? '<a class="btn small" href="https://mail.google.com/mail/u/0/#drafts" target="_blank" rel="noopener noreferrer">Open Gmail drafts</a>'
          : mail ? `<a class="btn small" data-open="${esc(j.id)}" href="${esc(mail.gmail)}" target="_blank" rel="noopener noreferrer" title="Opens a new Gmail message to ${esc(mail.to)} with your application text">Open in Gmail</a>
             <a class="btn ghost small" data-open="${esc(j.id)}" href="${esc(mail.mailto)}" title="Opens your computer's email app instead">Other email app</a>
             <a class="link" data-open="${esc(j.id)}" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener noreferrer">See the job</a>`
          : `<a class="btn small" data-open="${esc(j.id)}" href="${esc(safeUrl(applyHref))}" target="_blank" rel="noopener noreferrer">Open &amp; apply</a>`}
        ${markBtns}
        ${thumbs(j)}
        ${reportBtn(j)}
      </div>
      ${j.vote === 'down' && REASON_OPEN.has(j.id) ? reasonRow(j) : ''}
      ${mail ? `<div class="meta mail-note">Check the text, <b>attach your CV</b>, then press Send.${mail.shortened ? ' The message was shortened to fit the link; paste the rest from My profile → Application email.' : ''}</div>` : ''}
    </div></article>`;
}

// ---------- profile form
const TYPES = ['full-time', 'part-time', 'contract', 'freelance', 'internship'];
const MODES = [['remote', 'Remote (from home)'], ['hybrid', 'Hybrid (some days in office)'], ['onsite', 'In the office']];
// All country names, generated by the browser (no list to maintain).
const COUNTRY_NAMES = (() => {
  const dn = new Intl.DisplayNames(['en'], { type: 'region' }), out = new Set();
  const skip = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ', 'AC', 'CP', 'DG', 'EA', 'IC', 'TA', 'XK']);
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    if (skip.has(code)) continue;
    try { const n = dn.of(code); if (n && n !== code) out.add(n); } catch {}
  }
  return [...out].sort();
})();
const matchCountry = (v) => COUNTRY_NAMES.find((n) => n.toLowerCase() === String(v).trim().toLowerCase());
$('#country-list').innerHTML = COUNTRY_NAMES.map((n) => `<option value="${esc(n)}">`).join('');
let COUNTRIES = [];
function renderCountries() {
  const home = $('[data-k="location.country"]').value.trim();
  $('#country-chips').innerHTML = (home ? `<span class="chip home">${esc(home)} (home)</span>` : '') +
    COUNTRIES.filter((c) => c.toLowerCase() !== home.toLowerCase())
      .map((c) => `<span class="chip">${esc(c)}<button type="button" data-rm="${esc(c)}" aria-label="Remove ${esc(c)}">×</button></span>`).join('');
  $$('#country-chips [data-rm]').forEach((b) => (b.onclick = () => { COUNTRIES = COUNTRIES.filter((c) => c !== b.dataset.rm); renderCountries(); }));
  const modes = $$('#modes input:checked').map((i) => i.value);
  const where = [home, ...COUNTRIES.filter((c) => c.toLowerCase() !== home.toLowerCase())].filter(Boolean).join(', ');
  const parts = [];
  if (modes.includes('remote')) parts.push(`remote jobs open worldwide or to ${where || 'your countries'}`);
  const office = modes.filter((m) => m !== 'remote').map((m) => (m === 'onsite' ? 'office' : m));
  if (office.length) parts.push(`${office.join(' and ')} jobs in ${where || 'your countries'}`);
  $('#where-summary').textContent = parts.length ? 'I will look for: ' + parts.join('; ') + '.' : 'Pick at least one way of working.';
}
function addCountry(v) {
  const name = matchCountry(v);
  if (!name) return toast("I don't know that country. Pick one from the list.");
  if (!COUNTRIES.includes(name)) COUNTRIES.push(name);
  $('#country-input').value = ''; renderCountries();
}
$('#country-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (e.target.value.trim()) addCountry(e.target.value); } });
$('#country-input').addEventListener('change', (e) => { if (matchCountry(e.target.value)) addCountry(e.target.value); });
$('[data-k="location.country"]').addEventListener('input', renderCountries);

// Unsaved edits win over background refreshes: when a run finishes, the app reloads its state and would otherwise
// refill these forms under the user's fingers. A form becomes "dirty" on typing and clean again after Save.
const DIRTY = new Set();
for (const id of ['#profile-form', '#settings-form']) {
  const mark = (e) => { if (e.target?.type !== 'file') DIRTY.add(id); };
  $(id).addEventListener('input', mark); $(id).addEventListener('change', mark);
}
function fillProfile() {
  if (DIRTY.has('#profile-form')) return;
  const p = S.profile, f = $('#profile-form');
  const prefs = p.preferences || {};
  const modes = prefs.workModes?.length ? prefs.workModes : prefs.remoteOnly === false ? ['remote', 'hybrid', 'onsite'] : ['remote'];
  $('#modes').innerHTML = MODES.map(([v, l]) => `<label><input type="checkbox" value="${v}" ${modes.includes(v) ? 'checked' : ''}> ${l}</label>`).join('');
  $$('#modes input').forEach((i) => (i.onchange = renderCountries));
  COUNTRIES = [...(prefs.countries || [])];
  $$('[data-k]', f).forEach((el) => (el.value = get(p, el.dataset.k) ?? ''));
  $$('[data-list]', f).forEach((el) => (el.value = (get(p, el.dataset.list) || []).join(', ')));
  $$('[data-lines]', f).forEach((el) => (el.value = (get(p, el.dataset.lines) || []).join('\n')));
  const types = prefs.employmentTypes || [];
  $('#types').innerHTML = TYPES.map((t) => `<label><input type="checkbox" value="${t}" ${types.includes(t) ? 'checked' : ''}> ${t}</label>`).join('');
  renderCountries();
  $('#cv-status').innerHTML = S.cv ? '<span class="ok-text">✓ CV uploaded.</span> Upload a new one any time and I refresh your details from it.'
    : 'Start here: upload your CV and I fill in the form below. Anything not in your CV stays empty for you to add.';
  $('#cv-btn span').textContent = S.cv ? 'Upload a new CV' : 'Upload CV';
}
function readProfileForm() {
  const f = $('#profile-form'), p = structuredClone(S.profile);
  $$('[data-k]', f).forEach((el) => set(p, el.dataset.k, el.value.trim()));
  $$('[data-list]', f).forEach((el) => set(p, el.dataset.list, list(el.value)));
  $$('[data-lines]', f).forEach((el) => set(p, el.dataset.lines, el.value.split('\n').map((s) => s.trim()).filter(Boolean)));
  set(p, 'preferences.employmentTypes', $$('#types input:checked').map((i) => i.value));
  set(p, 'preferences.workModes', $$('#modes input:checked').map((i) => i.value));
  set(p, 'preferences.countries', COUNTRIES);
  delete p.preferences.remoteOnly;
  return p;
}
$('#profile-form').onsubmit = async (e) => {
  e.preventDefault();
  const p = readProfileForm();
  if (!p.preferences.workModes.length) return toast('Pick at least one way of working: remote, hybrid or office.');
  try { await api('/api/profile', { json: withZone(p) }); DIRTY.delete('#profile-form'); toast('Saved. Your next search uses this.'); refresh(); } catch (err) { toast(err.message); }
};
$('#redo-onb').onclick = () => startOnboarding(true);
$('#cv-file').onchange = async (e) => {
  const file = e.target.files[0]; if (!file) return;
  if (S.cv && !S.isExample && !confirm('Refresh your profile from this CV? Details from the CV replace the ones below. Your job search choices stay.')) { e.target.value = ''; return; }
  $('#cv-busy').hidden = false; $('#cv-btn').classList.add('disabled');
  try {
    const r = await uploadCv(file);
    toast(r.filled ? 'Done. I filled in your profile from your CV. Have a look and fix anything I got wrong.' : r.warning, 6000);
    DIRTY.delete('#profile-form'); await refresh();
  } catch (err) { toast(err.message, 6000); }
  finally { $('#cv-busy').hidden = true; $('#cv-btn').classList.remove('disabled'); e.target.value = ''; }
};
async function uploadCv(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error("That file is over 10 MB. Try a smaller PDF (export it again from Word or Google Docs).");
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) throw new Error("I can only read PDF files for now. In Word or Google Docs: File → Download → PDF.");
  return api('/api/cv', { body: await file.arrayBuffer() });
}

// ---------- settings form
function fillSettings() {
  if (DIRTY.has('#settings-form')) return;
  const s = S.settings, f = $('#settings-form');
  $$('[data-s]', f).forEach((el) => (el.value = get(s, el.dataset.s) ?? ''));
  $$('[data-sb]', f).forEach((el) => (el.checked = !!get(s, el.dataset.sb)));
  // Every source is on unless turned off. Grouped, with the number of sites each one searches.
  const groups = {};
  for (const src of S.sources) (groups[src.group] ??= []).push(src);
  const on = (src) => s.sources?.[src.name] !== false;
  const total = S.sources.filter((x) => on(x) && !x.needsKey).reduce((n, x) => n + x.sites, 0);
  $('#sites-total').textContent = `(${total.toLocaleString()} sites on)`;
  $('#sources').innerHTML = Object.entries(groups).map(([g, items]) => {
    const n = items.reduce((a, x) => a + x.sites, 0);
    return `<div class="src-group">${esc(g)} <span>· ${n.toLocaleString()} site${n === 1 ? '' : 's'}</span></div>
    <div class="checks">${items.map((x) => `<label title="${esc(x.homepage || '')}"><input type="checkbox" value="${esc(x.name)}" ${on(x) ? 'checked' : ''}>
      ${esc(x.label)}${x.sites > 1 ? ' <span class="hint">' + x.sites + '</span>' : ''}${x.needsKey ? ' <small class="hint needs-key">needs key</small>' : ''}</label>`).join('')}</div>`;
  }).join('');
  $$('#sources input').forEach((i) => (i.onchange = () => {
    const cnt = $$('#sources input:checked').reduce((n, el) => { const x = S.sources.find((y) => y.name === el.value); return n + (x && !x.needsKey ? x.sites : 0); }, 0);
    $('#sites-total').textContent = `(${cnt.toLocaleString()} sites on)`;
  }));
  drawTune();
  updateApplyNote();
  $('#ai-key-status').innerHTML = S.ai?.anthropicKey ? '<span class="ok-text">✓ key saved</span>' : '<span class="warn-text">no key yet</span>';
  $('#ai-key-row').hidden = $('#ai-provider').value !== 'anthropic';
}
$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, s = structuredClone(S.settings);
  $$('[data-s]', f).forEach((el) => set(s, el.dataset.s, el.type === 'number' ? Number(el.value) : el.value));
  $$('[data-sb]', f).forEach((el) => set(s, el.dataset.sb, el.checked));
  s.sources ??= {};
  $$('#sources input').forEach((i) => (s.sources[i.value] = i.checked));
  if (s.applyMode === 'send' && S.settings.applyMode !== 'send' && !confirm('Applications will be SENT to employers automatically from your Gmail. Continue?')) return;
  try {
    const r = await api('/api/settings', { json: s });
    DIRTY.delete('#settings-form');
    toast((r.reopened ? `Saved. I'll take a second look at ${r.reopened} jobs I skipped before, in bold mode.` : 'Settings saved.') + (r.clamped?.length ? ` I lowered ${nice(r.clamped.map((k) => LIMIT_NAMES[k] || 'a limit'))} to fit your plan.` : ''), 6000);
    refresh();
  } catch (err) { toast(err.message); }
};
function updateApplyNote() {
  const mode = $('#apply-mode').value, el = $('#gmail-need');
  el.hidden = mode === 'show';
  el.innerHTML = S.gmail.email ? `<span class="ok-text">✓ Gmail connected: ${esc(S.gmail.email)}</span>`
    : '<span class="warn-text">Gmail isn\'t connected yet,</span> so emails wait until you connect it. <button type="button" class="btn small" data-go-gmail>Connect Gmail</button>';
  $$('[data-go-gmail]', el).forEach((b) => (b.onclick = () => connectGmail()));
}
$('#apply-mode').onchange = updateApplyNote;
// Strict / Balanced / Wide = the minimum match score, in plain words.
const TUNE = [['Strict', 75, 'Only strong matches'], ['Balanced', 60, 'Recommended'], ['Wide', 45, 'More options, more maybes']];
function drawTune() {
  const v = Number($('[data-s="limits.minScore"]').value);
  $('#tune').innerHTML = TUNE.map(([l, n, d]) => `<button type="button" class="opt wide" aria-pressed="${v === n}" data-tune="${n}">${l}<small>${d}</small></button>`).join('');
  $$('#tune [data-tune]').forEach((b) => (b.onclick = () => { $('[data-s="limits.minScore"]').value = b.dataset.tune; drawTune(); }));
}
$('[data-s="limits.minScore"]').addEventListener('input', drawTune);
$('#ai-provider').onchange = () => ($('#ai-key-row').hidden = $('#ai-provider').value !== 'anthropic');
$('#ai-key-save').onclick = async () => {
  try { await api('/api/anthropic-key', { json: { key: $('#ai-key').value } }); $('#ai-key').value = ''; toast('Key saved. It stays on this PC.'); refresh(); } catch (err) { toast(err.message); }
};

// ---------- Gmail + schedule
function fillSetup() {
  $('#gmail-status').innerHTML = S.gmail.email ? `<span class="ok-text">✓ ${esc(S.gmail.email)}</span>` : '';
  $('#client-status').innerHTML = S.gmail.clientFile ? '<span class="ok-text">✓ file saved</span>' : '';
  $('#gmail-btn').textContent = S.gmail.email ? 'Reconnect' : 'Connect Gmail';
  $('#gmail-off').hidden = !S.gmail.email;
  if (!S.gmail.clientFile && !window.Hosted?.on) $('#owner-setup').open = true;
  $('#owner-setup').hidden = !!window.Hosted?.on;
  $('#sched-status').innerHTML = S.schedule?.on ? `<span class="ok-text">✓ on${S.schedule.nextRun ? ' · next ' + esc(localTime(S.schedule.nextRun)) : ''}</span>` : '';
}
$('#client-file').onchange = async (e) => {
  const file = e.target.files[0]; if (!file) return;
  try { await api('/api/google-client', { body: await file.text() }); toast('Google file saved.'); refresh(); } catch (err) { toast(err.message); }
  e.target.value = '';
};
$('#gmail-off').onclick = async () => {
  if (!confirm('Disconnect Gmail? Drafts and the report email stop until you connect again.')) return;
  try { await api('/api/gmail', { method: 'DELETE' }); toast('Gmail disconnected.'); refresh(); } catch (e) { toast(e.message); }
};
$('#gmail-btn').onclick = () => connectGmail();
/** Opens Google sign-in. Resolves with the email, or null if it did not work. */
async function connectGmail(btn = $('#gmail-btn')) {
  if (!S.gmail.clientFile && !window.Hosted?.on) {
    showView('app'); showTab('setup');
    toast("Gmail sign-in isn't set up in this app yet (see the app owner step below).", 6000);
    return null;
  }
  toast('A Google sign-in tab is opening…');
  const old = btn.textContent; btn.disabled = true; btn.textContent = 'Waiting for Google…';
  let waiting = true;
  const showLink = async () => {
    const { url } = await api('/api/gmail-auth-url').catch(() => ({}));
    if (url) { $$('.auth-link a').concat($$('#auth-link a')).forEach((a) => (a.href = url)); $$('#auth-link,.auth-link').forEach((x) => (x.hidden = false)); }
    else if (waiting) setTimeout(showLink, 700);
  };
  showLink();
  try {
    const r = await api('/api/gmail-auth', { json: {} });
    if (r.redirect) { location.href = r.redirect; await new Promise(() => {}); } // online version: Google page, then back to /app
    toast('Gmail connected: ' + r.email); return r.email;
  }
  catch (err) { toast(err.message || "Google sign-in didn't finish. Try again when you're ready.", 6000); return null; }
  finally { waiting = false; btn.disabled = false; btn.textContent = old; $$('#auth-link,.auth-link').forEach((x) => (x.hidden = true)); refresh().catch(() => {}); }
}
$('#sched-on').onclick = async () => {
  try { await api('/api/schedule', { json: { time: $('#sched-time').value, timezone: TZ } }); toast(`Daily search on. See you at ${$('#sched-time').value}.`); refresh(); } catch (err) { toast(err.message); }
};
$('#sched-off').onclick = async () => {
  try { await api('/api/schedule', { method: 'DELETE' }); toast('Daily search turned off. Turn it back on any time.'); refresh(); } catch (e) { toast(e.message); }
};

// ---------- accessibility + small "?" hints
// Tie every label to the field next to it (the page markup has plain sibling labels).
(function linkLabels() {
  let n = 0;
  $$('main label, #onb-view label').forEach((l) => {
    if (l.htmlFor || l.querySelector('input,select,textarea')) return;
    const c = l.nextElementSibling;
    if (!c) return;
    l.id ||= 'lbl' + ++n;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(c.tagName)) { c.id ||= 'fld' + n; l.htmlFor = c.id; }
    else if (c.classList.contains('checks') || c.classList.contains('chips')) { c.setAttribute('role', 'group'); c.setAttribute('aria-labelledby', l.id); }
  });
})();
document.addEventListener('click', (e) => {
  const q = e.target.closest?.('.q[data-hint]');
  if (q) { e.preventDefault(); toast(q.dataset.hint, 9000); }
});
$('#skip-link').onclick = (e) => { e.preventDefault(); $('#main').focus(); };

// ---------- start
function showApp(tab) {
  showView('app');
  const want = tab || location.hash.slice(1);
  showTab($$('nav.tabs button').some((b) => b.dataset.tab === want && !b.hidden) ? want : 'home');
}
async function boot() {
  try {
    await refresh();
    const flag = store.get('onb');
    const force = new URLSearchParams(location.search).has('setup');
    if (force || flag === 'active' || (S.isExample && flag !== 'skipped')) return startOnboarding();
    showApp();
    const r = await api('/api/run');
    if (r.running || r.lines.length) pollRun();
  } catch (e) {
    if (e.status === 401) return; // going to the sign-in page
    showView('app');
    toast(e.message, 8000);
  }
}
// Back/forward buttons and links like #jobs switch tabs.
addEventListener('hashchange', () => {
  const t = location.hash.slice(1);
  if (!$('#app-view').hidden && $$('nav.tabs button').some((b) => b.dataset.tab === t && !b.hidden)) showTab(t);
});
