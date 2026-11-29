// First-run onboarding: a short chat that fills the REAL profile and settings through the normal API,
// then starts the first real run and shows it live. Shown while the profile is empty (state.isExample).
'use strict';
const REDUCE = matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, REDUCE ? 0 : ms));
const ONB = { P: null, step: 0, total: 9, answers: {} };

const FIELDS = [
  ['cv', 'CV'], ['roles', 'Looking for'], ['modes', 'Work style'], ['where', 'Where'], ['types', 'Contract'],
  ['salary', 'Salary wish'], ['avoid', 'Hide titles with'], ['apply', 'With good matches'], ['time', 'Daily search'], ['gmail', 'Gmail'],
];
function drawPanel(flash) {
  $('#panel').innerHTML = FIELDS.map(([k, label]) => {
    const v = ONB.answers[k];
    return `<div class="f ${v ? 'on' : ''} ${flash === k ? 'flash' : ''}"><span class="ic"><svg viewBox="0 0 24 24"><use href="${v ? '#i-check' : '#i-dot'}"/></svg></span>
      <span class="tx">${esc(label)}: <b>${v ? esc(v) : '<span class="hint">…</span>'}</b></span></div>`;
  }).join('');
}
function answer(k, v) { ONB.answers[k] = Array.isArray(v) ? v.join(', ') : v; drawPanel(k); }
function progress(n) { ONB.step = Math.max(ONB.step, n); $('#onb-bar').style.width = Math.round((ONB.step / ONB.total) * 100) + '%'; store.set('onb.step', String(ONB.step)); }

const chat = () => $('#chat');
function bubble(text, me) {
  const m = document.createElement('div');
  m.className = 'msg' + (me ? ' me' : '');
  m.innerHTML = (me ? '' : '<i class="orb av"></i>') + '<div class="bub"></div>';
  m.querySelector('.bub').textContent = text;
  chat().appendChild(m);
  m.scrollIntoView({ block: 'end', behavior: REDUCE ? 'auto' : 'smooth' });
  return m;
}
/** The agent "types" then says each line. */
async function say(...lines) {
  for (const text of lines) {
    const t = document.createElement('div');
    t.className = 'msg typing'; t.innerHTML = '<i class="orb av"></i><div class="bub"><i></i><i></i><i></i></div>';
    chat().appendChild(t); t.scrollIntoView({ block: 'end' });
    await wait(Math.min(1300, 350 + text.length * 12));
    t.remove(); bubble(text);
  }
}
const me = (text) => bubble(text, true);
function ctl() {
  $$('#chat .ctl').forEach((c) => c.remove());
  const c = document.createElement('div'); c.className = 'ctl'; chat().appendChild(c);
  setTimeout(() => c.scrollIntoView({ block: 'end', behavior: REDUCE ? 'auto' : 'smooth' }), 30);
  return c;
}
const clearCtl = () => $$('#chat .ctl').forEach((c) => c.remove());

/** Chip picker. opts: [{v, l, d?}] */
function chips(c, opts, multi, preset = []) {
  let sel = [...preset];
  const w = document.createElement('div'); w.className = 'opts';
  const draw = () => $$('.opt', w).forEach((b) => b.setAttribute('aria-pressed', sel.includes(b.dataset.v)));
  for (const o of opts) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'opt' + (o.d ? ' wide' : ''); b.dataset.v = o.v;
    b.innerHTML = esc(o.l) + (o.d ? `<small>${esc(o.d)}</small>` : '');
    b.onclick = () => { sel = multi ? (sel.includes(o.v) ? sel.filter((x) => x !== o.v) : [...sel, o.v]) : [o.v]; draw(); };
    w.appendChild(b);
  }
  c.appendChild(w); draw();
  return { get: () => sel, add(o) { opts.push(o); const b = document.createElement('button'); b.type = 'button'; b.className = 'opt'; b.dataset.v = o.v; b.textContent = o.l; b.onclick = () => { sel = sel.includes(o.v) ? sel.filter((x) => x !== o.v) : [...sel, o.v]; draw(); }; w.appendChild(b); sel.push(o.v); draw(); } };
}
function buttons(c, { ok = 'Next', skip, extra } = {}) {
  const r = document.createElement('div'); r.className = 'btns';
  const b = document.createElement('button'); b.type = 'button'; b.className = 'btn'; b.textContent = ok; r.appendChild(b);
  let s;
  if (extra) { s = document.createElement('button'); s.type = 'button'; s.className = 'btn ghost'; s.textContent = extra; r.appendChild(s); }
  if (skip) { s = document.createElement('button'); s.type = 'button'; s.className = 'link'; s.textContent = skip; r.appendChild(s); }
  c.appendChild(r);
  return { ok: b, skip: s };
}
function textInput(c, placeholder, value = '', label = placeholder) {
  const i = document.createElement('input'); i.type = 'text'; i.placeholder = placeholder; i.value = value; i.setAttribute('aria-label', label);
  c.appendChild(i); setTimeout(() => i.focus({ preventScroll: true }), 60);
  return i;
}
function hint(c, text) { const p = document.createElement('p'); p.className = 'note'; p.textContent = text; c.appendChild(p); }
const short = (arr, n = 5) => arr.slice(0, n).join(', ') + (arr.length > n ? ` and ${arr.length - n} more` : '');
const nice = (arr) => (arr.length <= 1 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr.at(-1));

async function saveProfile() {
  try { await api('/api/profile', { json: withZone(ONB.P) }); }
  catch (e) { await say(`Hmm, I couldn't save that: ${String(e.message).replace(/\.?$/, '.')} I'll keep going, and you can fix it later in My profile.`); }
}

// ---------- flow
async function startOnboarding(again = false) {
  showView('onb');
  $('#chat').innerHTML = ''; $('#onb-intro').hidden = false; $('#onb-skip').textContent = 'Skip setup, show me the app'; ONB.answers = {}; ONB.step = 0;
  store.set('onb', 'active');
  if (again) store.set('onb.step', null);
  const resumeAt = Number(store.get('onb.step') || 0);
  ONB.P = structuredClone(S.profile);
  ONB.P.preferences ??= {}; ONB.P.location ??= { country: '', city: '', utcOffset: 0 };
  drawPanel();
  if (resumeAt >= 99) return hunt();
  if (S.cv && !S.isExample) {
    answer('cv', 'uploaded');
    if (again || resumeAt) {
      await say(again ? `Hey${firstName() ? ' ' + firstName() : ''}. Let's tune your search again. Your CV and details stay as they are.`
        : `Welcome back${firstName() ? ', ' + firstName() : ''}. Let's pick up right where we left off.`);
      progress(1);
      return questions();
    }
  }
  await say("Hi, I'm Snidget. I fly across about 2,700 job sites every day, so you don't have to scroll them.",
    "Let's start with your CV. Drop it here and I'll read it in about 20 seconds. No retyping it into a form, promise.");
  cvStep();
}

function cvStep() {
  const c = ctl();
  const f = document.createElement('input'); f.type = 'file'; f.accept = 'application/pdf,.pdf'; f.hidden = true;
  const z = document.createElement('div'); z.className = 'drop'; z.tabIndex = 0; z.setAttribute('role', 'button');
  z.setAttribute('aria-label', 'Upload your CV: drop a PDF here or press Enter to choose a file');
  z.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-up"/></svg><b>Drop your CV here, or click to choose</b><small>PDF, up to 15 MB. It stays on this computer.</small>';
  if (window.Hosted?.on) z.querySelector('small').textContent = 'PDF, up to 10 MB. Stored privately in your account.';
  c.append(f, z);
  if (window.Hosted?.on) { const n = document.createElement('p'); n.className = 'hint'; n.innerHTML = 'An AI service reads your CV to match jobs. See <a href="/privacy.html" target="_blank" rel="noopener">Privacy</a>.'; c.append(n); }
  const b = buttons(c, { ok: '', skip: "I don't have a CV handy" });
  b.ok.remove();
  b.skip.onclick = async () => { clearCtl(); me("I don't have a CV handy"); answer('cv', 'later');
    await say("No problem. I can still look around. I match much better with a CV though, so add it in My profile when you can."); progress(1); questions(); };
  const go = (file) => { if (file) cvUpload(file); };
  z.onclick = () => f.click();
  z.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); f.click(); } };
  ['dragover', 'dragenter'].forEach((n) => z.addEventListener(n, (e) => { e.preventDefault(); z.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((n) => z.addEventListener(n, (e) => { e.preventDefault(); z.classList.remove('over'); }));
  z.addEventListener('drop', (e) => go(e.dataTransfer.files[0]));
  f.onchange = () => go(f.files[0]);
}

async function cvUpload(file) {
  clearCtl(); me('📄 ' + file.name);
  const c = ctl();
  c.innerHTML = '<div class="scan"><div class="doc"></div><div><b>Reading your CV…</b><div class="hint" id="scan-line">Opening the file</div></div></div>';
  const lines = ['Opening the file', 'Finding your experience', 'Spotting your skills', 'Reading it properly, unlike some hiring software', 'Working out which jobs fit you', 'Almost there'];
  let i = 0; const tick = setInterval(() => { const el = $('#scan-line'); if (el) el.textContent = lines[Math.min(++i, lines.length - 1)]; }, 4000);
  let r;
  try { r = await uploadCv(file); }
  catch (e) {
    clearInterval(tick); clearCtl();
    await say(e.message, 'Want to try another file?');
    return cvStep();
  }
  clearInterval(tick);
  return cvResult(r, file.name);
}

// Shows what the CV reading gave. If the AI was busy, offers "Try again" (reads the saved CV again, no new upload).
async function cvResult(r, fileName) {
  clearCtl();
  await refresh();
  ONB.P = structuredClone(S.profile); ONB.P.preferences ??= {}; ONB.P.location ??= { country: '', city: '', utcOffset: 0 };
  answer('cv', fileName);
  const p = ONB.P, skills = p.skills || [], roles = (p.experience || []).length;
  if (r.filled && p.name) {
    const n = p.name.trim().split(/\s+/)[0];
    const out = [`Got it. Nice to meet you, ${n}.`];
    if (skills.length) out.push(`I see ${nice(skills.slice(0, 3))}${skills.length > 3 ? `, plus ${skills.length - 3} more skill${skills.length - 3 === 1 ? '' : 's'}` : ''}.`);
    if (roles) out.push(`${roles} role${roles === 1 ? '' : 's'} on there${p.education ? ', and your education too' : ''}.`);
    out.push('Looks alright… I think I can get you a job.', "Okay, nobody can honestly promise that. But I can bring you a lot of good shots. A few quick questions first, then I'm off.");
    await say(...out);
  } else if (r.retry) {
    await say(r.warning || "I saved your CV, but I couldn't read it just now. Try again in a minute, or fill in your details by hand.");
    const c = ctl();
    const b = buttons(c, { ok: 'Try again', skip: "Fill in by hand, let's set up the search" });
    b.ok.onclick = async () => {
      clearCtl(); me('Try again');
      const c2 = ctl();
      c2.innerHTML = '<div class="scan"><div class="doc"></div><div><b>Reading your CV…</b></div></div>';
      let r2;
      try { r2 = await api('/api/cv/retry', { json: {} }); } catch (e) { r2 = { ok: true, filled: false, retry: true, warning: e.message }; }
      return cvResult(r2, fileName);
    };
    b.skip.onclick = async () => { clearCtl(); me('Fill in by hand'); await say("No stress. You can fill in your details in My profile later. Let's set up the search."); progress(1); questions(); };
    return;
  } else {
    await say(r.warning || "I saved your CV, but I couldn't read it properly. A normal text PDF works best (not a scan or photo).", "No stress. You can fill in your details in My profile later. Let's set up the search.");
  }
  progress(1);
  questions();
}

async function questions() {
  const p = ONB.P, prefs = p.preferences;
  const from = Number(store.get('onb.step') || 1);

  // 1. roles
  if (from <= 1) {
    await say((p.targetRoles || []).length ? 'From your CV, these jobs look like a match. Keep the ones you want and add any I missed.'
      : 'What kind of job would make you happy on a Monday? (Yes, those exist.)');
    const c = ctl();
    const pick = chips(c, (p.targetRoles || []).map((r) => ({ v: r, l: r })), true, p.targetRoles || []);
    const i = textInput(c, 'Add a job title, e.g. data analyst', '', 'Add a job title');
    hint(c, "Press Enter to add. I also try similar titles, because no two companies name a job the same way.");
    const add = () => { list(i.value).forEach((v) => !pick.get().includes(v) && pick.add({ v, l: v })); i.value = ''; };
    i.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
    const b = buttons(c, { ok: 'Looks good' });
    await new Promise((res) => (b.ok.onclick = () => { add(); if (!pick.get().length) return toast('Add at least one job title, so I know what to look for.'); res(); }));
    const roles = pick.get(); clearCtl(); me(short(roles));
    p.targetRoles = roles; if (!(p.searchTerms || []).length) p.searchTerms = roles.slice(0, 12);
    answer('roles', short(roles, 4)); await saveProfile(); progress(2);
    await say(roles.length > 2 ? "Nice range. I'll look for those and their cousins." : "Got it. I'll look for those and similar titles.");
  } else answer('roles', short(p.targetRoles || [], 4));

  // 2. work mode
  if (from <= 2) {
    await say('Where do you want to work from? Pick all that work for you.');
    const c = ctl();
    const pick = chips(c, [{ v: 'remote', l: 'Remote' }, { v: 'hybrid', l: 'Hybrid' }, { v: 'onsite', l: 'In the office' }], true, prefs.workModes?.length ? prefs.workModes : ['remote']);
    const b = buttons(c);
    await new Promise((res) => (b.ok.onclick = () => (pick.get().length ? res() : toast('Pick at least one.'))));
    const m = pick.get(); clearCtl();
    const L = { remote: 'Remote', hybrid: 'Hybrid', onsite: 'Office' };
    me(m.map((x) => L[x]).join(', ')); prefs.workModes = m; delete prefs.remoteOnly;
    answer('modes', m.map((x) => L[x])); await saveProfile(); progress(3);
    await say(m.length === 3 ? 'Open to everything. More options for you, more flying for me.' : m.length === 1 && m[0] === 'remote' ? 'Remote it is. Commute: zero steps.' : 'Got it.');
  } else answer('modes', prefs.workModes || []);

  // 3. where
  if (from <= 3) {
    await say(p.location?.country ? `Your CV says ${p.location.country}. Is that home? And can you legally work in any other countries?` : 'Which country do you live in? And can you legally work in any others?');
    const c = ctl();
    const lab = document.createElement('label'); lab.textContent = 'Home country'; c.appendChild(lab);
    const home = textInput(c, 'e.g. United States', p.location?.country || '', 'Home country'); home.setAttribute('list', 'country-list');
    const lab2 = document.createElement('label'); lab2.textContent = 'Also open to (only if you can legally work there)'; c.appendChild(lab2);
    const sugg = ['United States', 'Canada', 'United Kingdom', 'Germany', 'Netherlands', 'Ireland', 'Australia'];
    const extra = [...new Set([...(prefs.countries || []), ...sugg])].filter((v) => v !== p.location?.country).map((v) => ({ v, l: v }));
    const pick = chips(c, extra, true, prefs.countries || []);
    const more = textInput(c, 'Another country… then Enter', '', 'Add another country'); more.setAttribute('list', 'country-list');
    more.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); const n = matchCountry(more.value); if (!n) return toast("I don't know that one. Pick a country from the list."); if (!pick.get().includes(n)) pick.add({ v: n, l: n }); more.value = ''; } };
    if ((prefs.workModes || []).includes('remote')) hint(c, 'Remote jobs open to the whole world are always included.');
    const b = buttons(c);
    await new Promise((res) => (b.ok.onclick = () => {
      const h = home.value.trim();
      if (!h) return toast("Tell me your home country, so I skip jobs you couldn't take.");
      if (!matchCountry(h)) return toast("I don't know that country. Pick one from the list.");
      res();
    }));
    const h = matchCountry(home.value), others = pick.get().filter((x) => x !== h);
    clearCtl(); me(h + (others.length ? ' + ' + others.join(', ') : ''));
    p.location.country = h; prefs.countries = others;
    answer('where', [h, ...others]); await saveProfile(); progress(4);
    await say("Noted. I'll skip anything you couldn't legally take, no matter how shiny.");
  } else answer('where', [p.location?.country, ...(prefs.countries || [])].filter(Boolean));

  // 4. employment types
  if (from <= 4) {
    await say('What kind of work are you open to? Pick all that are fine.');
    const c = ctl();
    const pick = chips(c, TYPES.map((t) => ({ v: t, l: t[0].toUpperCase() + t.slice(1) })), true, prefs.employmentTypes?.length ? prefs.employmentTypes : ['full-time']);
    const b = buttons(c);
    await new Promise((res) => (b.ok.onclick = () => (pick.get().length ? res() : toast('Pick at least one.'))));
    const t = pick.get(); clearCtl(); me(t.join(', '));
    prefs.employmentTypes = t; answer('types', t); await saveProfile(); progress(5);
    await say(t.length === 1 && t[0] === 'internship' ? 'Internships it is. Real ones, I hope, not "unpaid, 5 years of experience".' : 'Got it.');
  } else answer('types', prefs.employmentTypes || []);

  // 5. salary (goes into the notes the AI reads)
  if (from <= 5) {
    await say("Any salary wish? Totally optional. I won't hide good jobs just because they say \"competitive salary\" and nothing else.");
    const c = ctl();
    const old = (prefs.notes || '').match(/^Salary wish: (.*)$/m)?.[1] || '';
    const i = textInput(c, 'e.g. $80k+ a year, or $30/hour', old, 'Salary wish');
    const b = buttons(c, { skip: 'Skip' });
    const v = await new Promise((res) => { b.ok.onclick = () => res(i.value.trim()); b.skip.onclick = () => res(''); i.onkeydown = (e) => e.key === 'Enter' && res(i.value.trim()); });
    clearCtl(); me(v || 'Skip');
    const rest = (prefs.notes || '').split('\n').filter((l) => !/^Salary wish: /.test(l)).join('\n').trim();
    prefs.notes = (v ? `Salary wish: ${v}\n` : '') + rest;
    answer('salary', v || 'not set'); await saveProfile(); progress(6);
    await say(v ? "Noted. I'll keep it in mind when I score jobs." : 'Fair enough. No filter on pay.');
  } else answer('salary', (prefs.notes || '').match(/^Salary wish: (.*)$/m)?.[1] || 'not set');

  // 6. words to hide
  if (from <= 6) {
    await say('Any words you never want to see in a job title? Optional. Leave it empty and you see every option.');
    const c = ctl();
    const i = textInput(c, 'e.g. sales, night shift, driver', (prefs.avoidInTitle || []).join(', '), 'Words to hide');
    hint(c, 'Separate with commas.');
    const b = buttons(c, { skip: 'Show me everything' });
    const v = await new Promise((res) => { b.ok.onclick = () => res(list(i.value)); b.skip.onclick = () => res([]); i.onkeydown = (e) => e.key === 'Enter' && res(list(i.value)); });
    clearCtl(); me(v.length ? v.join(', ') : 'Show me everything');
    prefs.avoidInTitle = v; answer('avoid', v.length ? v : 'nothing'); await saveProfile(); progress(7);
    await say(v.length ? "Blocked. Those won't get past me." : 'Everything it is. More options, and you decide.');
  } else answer('avoid', (prefs.avoidInTitle || []).length ? prefs.avoidInTitle : 'nothing');

  // 7. apply mode (a setting)
  let mode = S.settings.applyMode || 'show';
  if (from <= 7) {
    await say('Some jobs take applications by email. When I find a good one, what should I do?');
    const c = ctl();
    // Online without Gmail sending (needs Google's verification): only the "Open in Gmail" button mode.
    const gmailOk = !window.Hosted?.on || !!window.Hosted.me?.features?.gmailSending;
    const pick = chips(c, [
      { v: 'show', l: 'Just show me', d: 'You apply yourself. For email jobs I write the email: one click opens it in Gmail, you press Send.' },
      { v: 'draft', l: 'Prepare Gmail drafts', d: 'I write them, you check and press Send.' },
      { v: 'send', l: 'Send them for me', d: 'Fully automatic from your Gmail.' },
    ].filter((o) => gmailOk || o.v === 'show'), false, [gmailOk ? mode : 'show']);
    const b = buttons(c);
    await new Promise((res) => (b.ok.onclick = res));
    mode = pick.get()[0] || 'show';
    const L = { show: 'Just show me', draft: 'Prepare Gmail drafts', send: 'Send them for me' };
    clearCtl(); me(L[mode]);
    try { await api('/api/settings', { json: { ...structuredClone(S.settings), applyMode: mode } }); S.settings.applyMode = mode; }
    catch (e) { await say(`I couldn't save that (${e.message}). You can set it later in Settings.`); }
    answer('apply', L[mode]); progress(8);
    await say(mode === 'show' ? 'Good call. You stay in full control, and nothing goes out without you.'
      : mode === 'draft' ? "Good choice. Nothing leaves your Gmail until you press Send."
      : `Bold. I'll send at most ${S.settings.limits?.maxEmailsPerRun ?? 20} a run, and you'll see each one in My applications.`);
  } else answer('apply', { show: 'Just show me', draft: 'Prepare Gmail drafts', send: 'Send them for me' }[mode]);

  // 8. daily time (local version: Windows Task Scheduler via /api/schedule)
  if (from <= 8) {
    if (S.schedule?.on) { answer('time', 'already on'); }
    else if (S.schedule?.allowed === false) {
      // Free (online): the daily automatic search + email is a Pro perk, so no time picker here.
      answer('time', 'Pro');
      await say('On Free you get 3 searches, and each one shows your top 20 matches.', 'On Pro I also search by myself every day and email you the best fits. No rush, you can upgrade any time on the Account tab.');
    } else {
      await say(window.Hosted?.on ? 'Want me to search by myself every day? Pick a time. I work in the cloud, so your computer can stay off.'
        : 'Want me to search by myself every day? Pick a time. I search when your PC is on, or as soon as it wakes up.');
      const c = ctl();
      const t = document.createElement('input'); t.type = 'time'; t.value = '09:00'; t.setAttribute('aria-label', 'Daily search time'); c.appendChild(t);
      const b = buttons(c, { ok: 'Run every day', skip: 'Not now' });
      const v = await new Promise((res) => { b.ok.onclick = () => res(t.value); b.skip.onclick = () => res(''); });
      clearCtl(); me(v ? `Every day at ${v}` : 'Not now');
      if (v) {
        try { await api('/api/schedule', { json: { time: v, timezone: TZ } }); answer('time', v); await say(`Done. Your shortlist will be waiting after ${v}. Like a newspaper, but with jobs.`); }
        catch (e) { answer('time', 'not set'); await say(`I couldn't set the daily search: ${e.message}`, 'You can try again later in Gmail & schedule.'); }
      } else { answer('time', 'not now'); await say('Sure. You can turn it on any time in Gmail & schedule.'); }
    }
    progress(9);
  }

  // 9. Gmail (only needed for drafts / sending)
  if (mode !== 'show' && !S.gmail.email) {
    await say("For that I need your Gmail. I only create and send those application emails. I never read your inbox.");
    const c = ctl();
    const b = buttons(c, { ok: 'Connect Gmail', extra: 'Later' });
    const link = document.createElement('p'); link.className = 'callout auth-link'; link.hidden = true; link.innerHTML = 'No Google tab opened? <a target="_blank" rel="noopener">Click here to sign in</a>.'; c.appendChild(link);
    const email = await new Promise((res) => { b.ok.onclick = async () => res(await connectGmail(b.ok)); b.skip.onclick = () => res(''); });
    clearCtl();
    if (email) { me('Connected'); answer('gmail', email); await say(`Connected as ${email}. Nice.`); }
    else { me('Later'); answer('gmail', 'later'); await say("No problem. Until you connect, I'll just show those jobs to you. Connect any time in Gmail & schedule."); }
  } else answer('gmail', S.gmail.email || 'not needed');

  // ready
  ONB.step = ONB.total; progress(ONB.total);
  await say("That's everything. Shorter than most application forms, right?", 'The first hunt checks about 2,700 sites and takes a few minutes. Ready when you are.');
  const c = ctl();
  const b = buttons(c, { ok: 'Start the hunt', extra: 'Not now, show me the app' });
  b.ok.classList.add('big');
  b.ok.onclick = () => hunt(true);
  b.skip.onclick = () => finishOnboarding('home');
}

function finishOnboarding(tab) {
  store.set('onb', 'done'); store.set('onb.step', null);
  $('#hunt-bg')?.remove();
  refresh().catch(() => {}).then(() => showApp(tab));
}

async function hunt(start) {
  store.set('onb.step', '99'); if (start) ONB.startErr = null;
  $('#onb-bar').style.width = '100%';
  if (start) {
    try { await api('/api/run', { json: {} }); }
    catch (e) { ONB.startErr = e.status === 409 ? null : e.message; }
  }
  $('#onb-intro').hidden = true;
  if (!$('#hunt-bg')) { const bg = document.createElement('div'); bg.id = 'hunt-bg'; bg.className = 'hunt-bg'; document.body.appendChild(bg); }
  $('#chat').innerHTML = `<div class="hunt">
    <div class="radar big" id="h-radar"></div>
    <div class="kicker" id="h-kick">Snidget is hunting</div>
    <h2 id="h-title" role="status">Stretching my wings…</h2>
    <p class="mut" id="h-sub" style="margin:0"></p>
    <div class="counter">
      <div><b id="h-sites">0</b><span id="h-sites-l">sites to search</span></div>
      <div><b id="h-jobs">0</b><span>jobs seen</span></div>
      <div><b id="h-ai">0</b><span>read by AI</span></div>
      <div><b id="h-fits" class="grad">0</b><span>good fits</span></div>
    </div>
    <div style="display:flex;gap:12px;align-items:center;max-width:560px;margin:0 auto"><div class="prog"><span id="h-prog"></span></div><span class="mono mut" id="h-pct">0%</span></div>
    <div class="phases" id="h-phases" style="justify-content:center"></div>
    <p class="hint" id="h-tip" style="margin-top:16px">You can leave this page. I keep working while the Snidget window is open.</p>
    <div id="h-done" style="margin-top:14px"></div>
    <details style="max-width:640px;margin:10px auto 0"><summary class="hint">Show details of what I did</summary><pre class="log mono" id="h-log"></pre></details>
  </div>`;
  $('#onb-orb').classList.add('live');
  $('#onb-skip').textContent = 'Go to the app';
  ONB.tip = window.Hosted?.on ? 'You can close this page. I keep working in the cloud.' : $('#h-tip').textContent;
  $('#h-tip').textContent = ONB.tip;
  pollHunt();
}
async function pollHunt() {
  let r;
  try { r = await api('/api/run'); } catch { return setTimeout(pollHunt, 3000); }
  if (!$('#h-title')) return; // left the screen
  const st = parseRun(r.lines);
  $('#h-sites').textContent = st.sites.toLocaleString();
  $('#h-jobs').textContent = st.jobs.toLocaleString();
  $('#h-ai').textContent = (st.aiRead ?? (st.aiTotal ? Math.min(st.toAi, st.aiDone * (S.settings.llm?.batchSize || 10)) : 0)).toLocaleString();
  $('#h-fits').textContent = st.fits;
  const pct = r.running ? Math.round(st.pct) : 100;
  $('#h-prog').style.width = pct + '%'; $('#h-pct').textContent = pct + '%';
  $('#h-phases').innerHTML = phaseChips(st, !r.running && r.exitCode === 0);
  const log = $('#h-log'); log.innerHTML = colorLog(r.lines); log.scrollTop = log.scrollHeight;
  const waiting = r.running || (r.exitCode === null && !r.lines.length && !ONB.startErr);
  document.dispatchEvent(new CustomEvent('snidget:run', { detail: { running: waiting, pct, exitCode: r.exitCode, st, live: true } })); // the Scout (flight.js)
  if (r.running || (r.exitCode === null && !r.lines.length && !ONB.startErr)) {
    $('#h-title').textContent = r.waitingForAi ? 'The AI is still reading your jobs' : r.status === 'queued' ? "You're next in line" : st.phase >= 1 ? PHASES[st.phase - 1] + '…' : 'Stretching my wings…';
    $('#h-sub').textContent = r.waitingForAi ? 'This can take up to an hour. You can close this page; your jobs will be waiting.' : r.status === 'queued' ? "I'll start in a moment." : statusLine(st);
    // While waiting: the useful tip, then a light "while I search" line, taking turns every few seconds.
    $('#h-tip').textContent = Math.floor(Date.now() / 7000) % 2 ? waitLine() : ONB.tip || '';
    return setTimeout(pollHunt, 1500);
  }
  $('#h-sub').textContent = '';
  $('#h-radar').classList.add('idle'); $('#onb-orb').classList.remove('live');
  $('#h-kick').textContent = r.exitCode === 0 ? 'Back from the hunt' : 'Hunt stopped'; $('#h-sites-l').textContent = 'sites searched';
  if (r.exitCode === 0) {
    await refresh();
    const f = st.fits, m = st.maybes; // this run only (totals include older runs)
    $('#h-title').textContent = f ? `I found ${f} good fit${f === 1 ? '' : 's'}${m ? ` and ${m} maybe${m === 1 ? '' : 's'}` : ''}.` : m ? `No perfect fits yet, but ${m} maybe${m === 1 ? '' : 's'} worth a look.` : 'Nothing worth bringing back yet. It happens, and I check again on every search.';
    $('#h-tip').textContent = f || m ? "Have a look. Mark the ones you apply to and I'll keep track." : 'Tip: add more job titles or countries in My profile to widen the search.';
    const nm = !f && !m && typeof noMatchExplain === 'function' ? noMatchExplain() : null;
    if (nm) $('#h-tip').textContent = nm.p;
    $('#h-done').innerHTML = (nm ? '<button class="btn big" id="h-edit">Edit my search</button> ' : '') + `<button class="btn ${nm ? 'ghost ' : ''}big" id="h-go">Show me the jobs</button>`;
    $('#h-go').onclick = () => finishOnboarding('jobs');
    if (nm) $('#h-edit').onclick = () => finishOnboarding('profile');
  } else {
    $('#h-title').textContent = ONB.startErr ? "I couldn't start the search." : 'That search hit a problem.';
    $('#h-tip').textContent = ONB.startErr ? ONB.startErr + ' Your setup is saved.' : 'The details below say what happened. Your setup is saved, so you can just try again.';
    $('#h-done').innerHTML = '<button class="btn" id="h-retry">Try again</button> <button class="btn ghost" id="h-app">Go to the app</button>';
    $('#h-retry').onclick = () => hunt(true);
    $('#h-app').onclick = () => finishOnboarding('home');
    $('#h-log').closest('details').open = true;
  }
}

$('#onb-skip').onclick = () => {
  store.set('onb', S?.isExample ? 'skipped' : 'done'); store.set('onb.step', null);
  $('#hunt-bg')?.remove();
  showApp(S?.isExample ? 'profile' : 'home');
  if (S?.isExample) toast('No problem. Start by uploading your CV here, or fill in the form yourself.', 6000);
};
