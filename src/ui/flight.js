// The Scout in the app: a small night sky of job sites with the Scout living in it. Replaces scout.js.
// No libraries; 2D canvas (light on phones, works in light and dark theme). Same character as the landing (site/landing.js).
//
// Where it appears (nothing else needs to call it):
//   [data-flight="follow"]  app Home hero: rests; "Find jobs" = takeoff; flies while a search runs (real progress);
//                           returns with the catch when it ends.
//   .radar.big              onboarding first hunt (onboarding.js): same flight, bigger.
//   [data-flight="demo"]    login page: a calm loop through the sky.
//   [data-flight="rest"]    onboarding sidebar: the Scout resting.
// Progress comes from the 'snidget:run' event that app.js (pollRun) and onboarding.js (pollHunt) send:
//   detail = { running, pct (0..100), exitCode, st: { phase, sites, srcDone, srcTotal, jobs, fits, maybes, aiDone, aiTotal } }
// After a finished search with good fits, the first real matches in the Jobs tab get a one-time light trace (.job.caught).
// Motion: honours prefers-reduced-motion and the landing's "Pause motion" choice (localStorage 'sn-motion' = 'off').
'use strict';
(function () {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const REDUCE = matchMedia('(prefers-reduced-motion: reduce)');
  const still = () => { if (REDUCE.matches) return true; try { return localStorage.getItem('sn-motion') === 'off'; } catch { return false; } };
  const dark = () => { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : !(document.documentElement.classList.contains('auto-theme') && matchMedia('(prefers-color-scheme: light)').matches); };

  // ---------- the Scout (concept 3). Swap the character here; keep the .ch-* hooks.
  let chN = 0;
  function charSVG() {
    const id = 'flc' + (++chN);
    return `<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><defs>
<linearGradient id="${id}" x1="10" y1="58" x2="54" y2="8" gradientUnits="userSpaceOnUse"><stop stop-color="#7c5cff"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>
<linearGradient id="${id}w" x1="0" y1="20" x2="20" y2="38" gradientUnits="userSpaceOnUse"><stop stop-color="#22d3ee"/><stop offset="1" stop-color="#7c5cff"/></linearGradient></defs>
<g transform="rotate(-8 32 34)"><g class="ch-wing"><path fill="url(#${id}w)" d="M19.5 28C13 22 8 19.5 1 19.5c1.5 3.5 3.5 6 6 7.5-2 .3-3.5.8-5 1.8 4.5 6 10 9.4 17.5 10.2Z"/></g>
<path fill="url(#${id})" d="M27 12h8.5v10a2.5 2.5 0 0 0 2.5 2.5h10V47a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7V19a7 7 0 0 1 7-7Z"/>
<path fill="#22d3ee" opacity=".85" d="M38.5 12 48 21.5h-7.5a2 2 0 0 1-2-2Z"/>
<g stroke="#fff" stroke-opacity=".38" stroke-width="1.6" stroke-linecap="round"><path d="M25 46.5h9"/><path d="M25 50h14"/><path d="M25 17.5h6"/></g>
<g class="ch-eyes" style="transform-origin:36.5px 30px"><circle cx="31.5" cy="30" r="4" fill="#fff"/><circle cx="41.5" cy="30" r="4" fill="#fff"/>
<circle class="ch-pupil" cx="31.5" cy="30" r="2.1" fill="#0b0d1a"/><circle class="ch-pupil" cx="41.5" cy="30" r="2.1" fill="#0b0d1a"/></g>
<path class="ch-mouth" fill="#0b0d1a" d="M31 38.5q5.5 6 11 0q-5.5 3-11 0Z"/></g></svg>`;
  }
  const MOUTH = { happy: 'M31 38.5q5.5 6 11 0q-5.5 3-11 0Z', wow: 'M34.6 39.6a2 2.4 0 1 0 4 0a2 2.4 0 1 0 -4 0Z', proud: 'M30 37.8q6.5 8 13 0q-6.5 2.6-13 0Z', calm: 'M32 39.6q4.5 2.2 9 0q-4.5 1.2-9 0Z' };

  // ---------- shared pointer
  const mouse = { x: -1e4, y: -1e4 };
  addEventListener('pointermove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });

  // ---------- glow sprites (drawn once per colour)
  const sprites = {};
  function sprite(rgb) {
    if (sprites[rgb]) return sprites[rgb];
    const c = document.createElement('canvas'); c.width = c.height = 32; const x = c.getContext('2d');
    const g = x.createRadialGradient(16, 16, 0, 16, 16, 16);
    g.addColorStop(0, `rgba(${rgb},1)`); g.addColorStop(0.18, `rgba(${rgb},.9)`); g.addColorStop(0.42, `rgba(${rgb},.22)`); g.addColorStop(1, `rgba(${rgb},0)`);
    x.fillStyle = g; x.fillRect(0, 0, 32, 32); return (sprites[rgb] = c);
  }
  const PAL = () => dark()
    ? { idle: '150,160,220', seen: '34,211,238', read: '124,92,255', fit: '52,211,153', maybe: '251,191,36', line: 'rgba(160,170,230,.07)', trailA: 'rgba(124,92,255,', trailB: 'rgba(34,211,238,', op: 'lighter' }
    : { idle: '90,96,140', seen: '14,116,144', read: '91,63,224', fit: '4,120,87', maybe: '161,74,7', line: 'rgba(20,24,60,.08)', trailA: 'rgba(91,63,224,', trailB: 'rgba(14,116,144,', op: 'source-over' };

  // ---------- one sky
  const skies = [];
  function mount(host, mode) {
    if (host._sky) return; host._sky = true;
    host.classList.add('sky-host');
    const cv = document.createElement('canvas'); cv.className = 'sky-cv'; cv.setAttribute('aria-hidden', 'true');
    const sc = document.createElement('div'); sc.className = 'sky-scout'; sc.setAttribute('aria-hidden', 'true'); sc.innerHTML = charSVG();
    const hud = document.createElement('div'); hud.className = 'sky-hud mono'; hud.setAttribute('aria-hidden', 'true');
    host.prepend(cv); host.appendChild(sc); if (mode === 'follow' || mode === 'hunt') host.appendChild(hud);
    const s = {
      host, mode, cv, ctx: cv.getContext('2d'), sc, hud, wing: sc.querySelector('.ch-wing'), eyes: sc.querySelector('.ch-eyes'), mouth: sc.querySelector('.ch-mouth'),
      pupils: [...sc.querySelectorAll('.ch-pupil')], W: 0, H: 0, stars: [], links: [], sparks: [], trail: [],
      x: 0, y: 0, vx: 0, vy: 0, scale: 1, rot: 0, flap: 0, t: 0, state: mode === 'demo' ? 'fly' : 'rest', st: null, pct: 0, running: false, ts: 0, fits: 0, catches: [], visible: true,
    };
    skies.push(s);
    layout(s);
    if (window.ResizeObserver) new ResizeObserver(() => { layout(s); if (still()) drawStill(s); }).observe(host);
    if (window.IntersectionObserver) new IntersectionObserver((es) => { s.visible = es[0].isIntersecting; if (s.visible) start(); }).observe(host);
    (function blink() { setTimeout(() => { if (!still() && s.eyes.animate) s.eyes.animate([{ transform: 'scaleY(1)' }, { transform: 'scaleY(.1)' }, { transform: 'scaleY(1)' }], { duration: 160 }); blink(); }, 2400 + Math.random() * 3400); })();
    if (s.mode === 'hunt') { s.state = 'takeoff'; s.ts = performance.now(); s.running = true; } // the first hunt starts with a takeoff
    if (still()) drawStill(s); else start();
    return s;
  }

  function layout(s) {
    const r = s.host.getBoundingClientRect(), PR = Math.min(devicePixelRatio || 1, 1.5);
    const W = Math.max(120, Math.round(r.width)), H = Math.max(90, Math.round(r.height));
    if (W === s.W && H === s.H && s.stars.length) return;
    s.W = W; s.H = H; s.cv.width = Math.round(W * PR); s.cv.height = Math.round(H * PR); s.ctx.setTransform(PR, 0, 0, PR, 0, 0);
    // stars: loose clusters, depth for parallax; "seen" order follows the flight path (left → right)
    let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const n = s.mode === 'rest' ? 46 : Math.round(clamp(W * H / 900, 70, 190));
    const clusters = Array.from({ length: 7 }, () => [0.12 + rnd() * 0.82, 0.14 + rnd() * 0.7]);
    s.stars = [];
    for (let i = 0; i < n; i++) {
      const c = clusters[i % clusters.length], z = 0.35 + rnd() * 0.65;
      const x = clamp(c[0] + (rnd() - 0.5) * 0.24, 0.04, 0.97), y = clamp(c[1] + (rnd() - 0.5) * 0.3, 0.08, 0.92);
      s.stars.push({ x, y, z, tw: rnd() * 6.28, seen: 0, at: clamp(x * 0.9 + rnd() * 0.1, 0, 1), cand: rnd() < 0.17, fit: 0, ping: 0 });
    }
    s.stars.sort((a, b) => a.at - b.at);
    s.links = [];
    s.stars.forEach((a, i) => { let best = 1e9, bj = -1; s.stars.forEach((b, j) => { if (j <= i) return; const d = (a.x - b.x) ** 2 * W * W + (a.y - b.y) ** 2 * H * H; if (d < best) { best = d; bj = j; } }); if (bj >= 0 && best < (W * 0.11) ** 2) s.links.push([i, bj]); });
    const p = perch(s); if (!s.x) { s.x = p.x; s.y = p.y; }
    s.sc.style.setProperty('--sz', (s.mode === 'rest' ? 40 : s.mode === 'hunt' ? 68 : s.mode === 'demo' ? 58 : clamp(Math.min(W, H) * 0.26, 46, 64)) + 'px');
  }
  const perch = (s) => s.mode === 'rest' ? { x: s.W * 0.5, y: s.H * 0.52 } : { x: s.W * 0.16, y: s.H * 0.56 };
  // a calm figure-of-eight through the sky
  function path(s, u) { const a = u * Math.PI * 2; return { x: s.W * (0.52 + 0.36 * Math.sin(a)), y: s.H * (0.5 + 0.26 * Math.sin(a * 2)) }; }

  // ---------- progress from the app
  document.addEventListener('snidget:run', (e) => {
    const d = e.detail || {};
    skies.forEach((s) => {
      if (s.mode !== 'follow' && s.mode !== 'hunt') return;
      const was = s.running; s.st = d.st || s.st; s.pct = clamp((d.pct || 0) / 100, 0, 1); s.running = !!d.running;
      if (s.running && !was && s.state !== 'takeoff' && s.state !== 'fly') { s.state = d.first ? 'fly' : 'takeoff'; s.ts = performance.now(); s.catches = []; s.stars.forEach((x) => { x.fit = 0; x.seen = 0; }); }
      if (!s.running && (s.state === 'fly' || s.state === 'takeoff' || (s.mode === 'hunt' && s.state !== 'return' && s.state !== 'done'))) {
        s.state = 'return'; s.ts = performance.now(); s.fits = d.exitCode === 0 ? (s.st?.fits || 0) : 0; s.maybes = d.exitCode === 0 ? (s.st?.maybes || 0) : 0; pickCatches(s);
        if ((s.fits || s.maybes) && d.live) { try { sessionStorage.setItem('sn-caught', String(Date.now())); } catch { /* ignore */ } }
      }
      hudText(s, d);
      if (still()) { if (s.state === 'takeoff') s.state = 'fly'; if (s.state === 'return') s.state = 'done'; drawStill(s); } else start();
    });
  });
  function pickCatches(s) {
    const c = s.stars.filter((x) => x.cand); s.catches = [];
    const take = (n, kind) => { for (let i = 0; i < n && c.length; i++) { const x = c.splice(Math.floor(((i + 1) * 0.37 % 1) * c.length), 1)[0]; x.kind = kind; s.catches.push(x); } };
    take(Math.min(s.fits || 0, 5), 'fit'); take(Math.min(s.maybes || 0, 3), 'maybe');
  }
  function hudText(s, d) {
    if (!s.hud) return;
    const st = s.st; const nf = (n) => Number(n || 0).toLocaleString('en-US');
    if (s.running && st) {
      s.hud.textContent = st.phase <= 1 && st.srcTotal ? `${nf(st.jobs)} jobs seen · ${st.srcDone} of ${st.srcTotal} groups`
        : st.phase === 3 ? `Reading the best ${st.toAi ? nf(st.toAi) + ' ' : ''}postings` : st.phase >= 4 ? 'Writing your shortlist' : st.jobs ? `${nf(st.jobs)} jobs seen` : 'Taking off';
    } else if (s.state === 'return' || s.state === 'done') s.hud.textContent = s.fits ? `Back with ${s.fits} good fit${s.fits === 1 ? '' : 's'}` : s.maybes ? `Back with ${s.maybes} maybe${s.maybes === 1 ? '' : 's'}` : '';
    else s.hud.textContent = '';
    s.hud.classList.toggle('on', !!s.hud.textContent);
  }

  // ---------- frame
  function step(s, dt, now) {
    const W = s.W, H = s.H; s.t += dt;
    const lit = s.mode === 'demo' ? (s.t % 14) / 12 : s.state === 'fly' ? (s.st && s.st.phase <= 1 && s.st.srcTotal ? s.st.srcDone / s.st.srcTotal : s.pct > 0.55 ? 1 : s.pct / 0.55) : s.state === 'rest' ? 0 : 1;
    const reading = s.state === 'fly' && s.st && s.st.phase === 3;
    // scout target
    let tx, ty, ts = 1, look = { x: mouse.x, y: mouse.y }, abs = false;
    const p0 = perch(s), r = s.host.getBoundingClientRect();
    const k = (now - s.ts) / 1000;
    if (s.state === 'rest' || s.state === 'done') {
      tx = p0.x + Math.sin(s.t * 0.9) * 4; ty = p0.y + Math.sin(s.t * 1.6) * 5; abs = true;
      if (s.state === 'done' && s.catches.length) look = { x: r.left + W * 0.6, y: r.top + H * 0.4 };
    } else if (s.state === 'takeoff') {
      if (k < 0.35) { tx = p0.x - 6; ty = p0.y + 8; ts = 0.9; mood(s, 'wow'); }
      else { if (!s.burst) { s.burst = true; burst(s, s.x, s.y, 46); mood(s, 'happy'); } const q = ease(clamp((k - 0.35) / 0.8, 0, 1)), p = path(s, 0.75); tx = lerp(p0.x, p.x, q); ty = lerp(p0.y, p.y, q) - Math.sin(q * Math.PI) * H * 0.3; ts = 1.08; }
      if (k > 1.2) { s.state = 'fly'; s.burst = false; s.u = 0.75; }
    } else if (s.state === 'fly') {
      s.u = ((s.u ?? 0.75) + dt / (reading ? 16 : 10)) % 1; const p = path(s, s.u); tx = p.x; ty = p.y;
      const nx = path(s, s.u + 0.02); look = { x: r.left + nx.x + (nx.x - p.x) * 20, y: r.top + nx.y + (nx.y - p.y) * 20 };
      if (reading) { const c = s.stars.find((x) => x.cand && Math.abs(x.x * W - p.x) < W * 0.1); if (c) look = { x: r.left + c.x * W, y: r.top + c.y * H }; }
    } else if (s.state === 'return') {
      const q = ease(clamp(k / 1.4, 0, 1)); tx = lerp(s.x, p0.x, q * 0.35); ty = lerp(s.y, p0.y, q * 0.35);
      if (k > 0.5 && !s.streaked) { s.streaked = true; s.catches.forEach((c) => streak(s, c, c.kind === 'maybe' ? 'maybe' : 'fit')); if (s.catches.length) mood(s, 'proud'); }
      if (k > 1.6 && !s.popped) { s.popped = true; if (s.catches.length) burst(s, p0.x, p0.y, 28); }
      if (k > 3.2) { s.state = 'done'; s.streaked = s.popped = false; mood(s, 'happy'); }
    }
    const K = s.state === 'fly' ? 30 : 38, D = s.state === 'fly' ? 8 : 9.5;
    s.vx += ((tx - s.x) * K - s.vx * D) * dt; s.vy += ((ty - s.y) * K - s.vy * D) * dt;
    s.x += s.vx * dt; s.y += s.vy * dt; s.scale += (ts - s.scale) * Math.min(1, dt * 6);
    s.rot += (clamp(s.vx * 0.05, -22, 22) - s.rot) * Math.min(1, dt * 8);
    const speed = Math.hypot(s.vx, s.vy);
    s.flap += dt * (7 + Math.min(14, speed * 0.04));
    s.wing.setAttribute('transform', `rotate(${(Math.sin(s.flap) * (11 + Math.min(8, speed * 0.03))).toFixed(1)} 19.5 33)`);
    s.sc.style.transform = `translate(${s.x.toFixed(1)}px,${s.y.toFixed(1)}px) translate(-50%,-50%) scale(${s.scale.toFixed(3)}) rotate(${s.rot.toFixed(1)}deg)`;
    const lx = (look.x - (r.left + s.x)) / 200, ly = (look.y - (r.top + s.y)) / 200;
    s.pupils.forEach((pp) => pp.setAttribute('transform', `translate(${(clamp(lx, -1, 1) * 1.5).toFixed(2)} ${(clamp(ly, -1, 1) * 1.4).toFixed(2)})`));
    // stars light up as real progress grows; a ping when each one is checked
    s.stars.forEach((x) => { const on = x.at <= lit ? 1 : 0; if (on && !x.seen) x.ping = 1; x.seen = on; x.ping = Math.max(0, x.ping - dt * 1.6); });
    s.catches.forEach((c) => { c.fit = Math.min(1, c.fit + dt * (s.state === 'return' && k > 0.4 ? 1.4 : s.state === 'done' ? 3 : 0)); });
    // trail + sparks
    if (s.state === 'fly' || s.state === 'takeoff' || s.state === 'return' || speed > 60) { s.trail.push(s.x - 10 * Math.cos(s.rot * Math.PI / 180), s.y + 4); if (s.trail.length > 70) s.trail.splice(0, 2); }
    else if (s.trail.length) s.trail.splice(0, 2);
    if (speed > 80 && Math.random() < 0.6) s.sparks.push({ x: s.x - 14, y: s.y + 4, vx: (Math.random() - 0.5) * 30 - s.vx * 0.1, vy: (Math.random() - 0.5) * 30 - s.vy * 0.1, life: 1, c: Math.random() < 0.5 ? 'seen' : 'read' });
    s.sparks.forEach((p) => { if (p.to) { const q = ease(clamp((now - p.t0) / 900, 0, 1)); p.x = lerp(p.sx, s.x, q); p.y = lerp(p.sy, s.y, q) - Math.sin(q * Math.PI) * 30; if (q >= 1) p.life = 0; } else { p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.96; p.vy *= 0.96; p.life -= dt * (p.slow ? 0.8 : 1.4); } });
    s.sparks = s.sparks.filter((p) => p.life > 0); if (s.sparks.length > 220) s.sparks.splice(0, s.sparks.length - 220);
    s.reading = reading;
  }
  function burst(s, x, y, n) { for (let i = 0; i < n; i++) { const a = (i / n) * 6.283 + Math.random() * 0.2, v = 60 + Math.random() * 120; s.sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, slow: true, c: i % 3 ? 'seen' : 'read' }); } }
  function streak(s, c, col) { for (let i = 0; i < 9; i++) s.sparks.push({ to: true, sx: c.x * s.W + (Math.random() - 0.5) * 8, sy: c.y * s.H + (Math.random() - 0.5) * 8, x: 0, y: 0, t0: performance.now() + i * 40, life: 1, c: col || 'fit' }); }
  function mood(s, m) { if (s.mood !== m) { s.mood = m; s.mouth.setAttribute('d', MOUTH[m] || MOUTH.happy); } }

  function draw(s) {
    const x = s.ctx, W = s.W, H = s.H, P = PAL(), r = s.host.getBoundingClientRect();
    x.clearRect(0, 0, W, H);
    const mx = clamp((mouse.x - r.left) / W - 0.5, -0.6, 0.6), my = clamp((mouse.y - r.top) / H - 0.5, -0.6, 0.6);
    const pos = (st) => ({ x: st.x * W - mx * 10 * st.z, y: st.y * H - my * 7 * st.z });
    x.globalCompositeOperation = 'source-over'; x.strokeStyle = P.line; x.lineWidth = 1; x.beginPath();
    s.links.forEach(([i, j]) => { const a = pos(s.stars[i]), b = pos(s.stars[j]); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); }); x.stroke();
    x.globalCompositeOperation = P.op;
    // trail: a ribbon of light that fades toward its tail
    for (let i = 2; i < s.trail.length; i += 2) {
      const f = i / s.trail.length; x.strokeStyle = (f > 0.5 ? P.trailB : P.trailA) + (f * 0.55).toFixed(3) + ')'; x.lineWidth = 0.6 + f * 2.4; x.lineCap = 'round';
      x.beginPath(); x.moveTo(s.trail[i - 2], s.trail[i - 1]); x.lineTo(s.trail[i], s.trail[i + 1]); x.stroke();
    }
    s.stars.forEach((st) => {
      const p = pos(st), tw = 0.75 + 0.25 * Math.sin(s.t * 1.3 + st.tw);
      let c = P.idle, size = (2.2 + st.z * 3.2) * tw, a = 0.45 + st.z * 0.35;
      if (st.seen) { c = P.seen; a = 0.75; size *= 1.1; }
      if (s.reading && st.cand) { c = P.read; size *= 1.3 + 0.3 * Math.sin(s.t * 3 + st.tw); a = 1; }
      if (st.fit) { c = st.kind === 'maybe' ? P.maybe : P.fit; size *= 1 + st.fit * 1.2; a = 1; }
      x.globalAlpha = a; x.drawImage(sprite(c), p.x - size * 2, p.y - size * 2, size * 4, size * 4);
      if (st.ping > 0) { x.globalAlpha = st.ping * 0.8; x.drawImage(sprite(P.seen), p.x - size * 4, p.y - size * 4, size * 8, size * 8); }
      if (st.fit > 0.6) { x.globalAlpha = (st.fit - 0.6) * (0.5 + 0.2 * Math.sin(s.t * 2)); x.strokeStyle = `rgba(${st.kind === 'maybe' ? P.maybe : P.fit},.9)`; x.lineWidth = 1; x.beginPath(); x.arc(p.x, p.y, 7 + st.fit * 4, 0, 6.283); x.stroke(); }
    });
    s.sparks.forEach((p) => { const sz = p.to ? 7 : 5 * p.life + 1; x.globalAlpha = clamp(p.life, 0, 1); x.drawImage(sprite(P[p.c]), p.x - sz, p.y - sz, sz * 2, sz * 2); });
    x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
  }
  function drawStill(s) {
    // one calm frame: progress, catches and the resting Scout; no movement
    layout(s);
    const lit = s.state === 'fly' ? s.pct : s.state === 'rest' ? 0 : 1;
    s.stars.forEach((x) => { x.seen = x.at <= lit ? 1 : 0; x.ping = 0; });
    if (s.state === 'done' && !s.catches.length) pickCatches(s);
    s.catches.forEach((c) => { c.fit = 1; });
    s.trail = []; s.sparks = [];
    const p = s.state === 'fly' ? path(s, 0.18 + s.pct * 0.6) : perch(s);
    s.x = p.x; s.y = p.y;
    s.sc.style.transform = `translate(${p.x}px,${p.y}px) translate(-50%,-50%)`;
    draw(s);
  }

  let raf = 0, last = 0;
  function frame(now) {
    raf = 0; if (still() || document.hidden) return;
    const dt = Math.min(0.033, (now - last) / 1000 || 0.016); last = now;
    let any = false;
    skies.forEach((s) => {
      if (!s.visible || !s.host.isConnected || !s.host.offsetParent) return;
      any = true; if (!s.W) layout(s); step(s, dt, now); draw(s);
    });
    if (any) raf = requestAnimationFrame(frame);
  }
  function start() { if (!raf && !still() && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); } }
  document.addEventListener('visibilitychange', start);
  REDUCE.addEventListener?.('change', () => (still() ? skies.forEach(drawStill) : start()));
  // tabs: Home becomes visible again → resume
  document.addEventListener('click', () => setTimeout(start, 50), true);

  // ---------- mount everywhere it belongs (also the onboarding hunt, which is created later)
  function scan() {
    document.querySelectorAll('[data-flight="follow"],[data-flight="demo"],[data-flight="rest"]').forEach((h) => mount(h, h.dataset.flight));
    document.querySelectorAll('.radar.big').forEach((h) => mount(h, 'hunt'));
  }
  scan();
  new MutationObserver((ms) => { if (ms.some((m) => m.addedNodes.length)) scan(); }).observe(document.body, { childList: true, subtree: true });

  // ---------- the catch, seen again: a one-time light trace around the first real good fits in the Jobs tab
  function trace() {
    let t = 0; try { t = +sessionStorage.getItem('sn-caught') || 0; } catch { return; }
    if (!t || Date.now() - t > 30 * 60_000) return;
    const cards = [...document.querySelectorAll('#job-list article.job')].filter((c) => c.offsetParent).slice(0, 3);
    if (!cards.length) return;
    try { sessionStorage.removeItem('sn-caught'); } catch { /* ignore */ }
    cards.forEach((c, i) => { const l = document.createElement('i'); l.className = 'trace'; l.setAttribute('aria-hidden', 'true'); l.style.animationDelay = i * 180 + 'ms'; c.classList.add('caught'); c.appendChild(l); setTimeout(() => { l.remove(); c.classList.remove('caught'); }, 4200 + i * 180); });
  }
  const list = document.getElementById('job-list');
  if (list) new MutationObserver(() => setTimeout(trace, 120)).observe(list, { childList: true });
  window.SnidgetFlight = { mount, trace };
})();
