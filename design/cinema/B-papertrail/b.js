/* Prototype B · Paper Trail
   One idea: your CV folds itself into the scout, then flies over a paper landscape of job sites,
   leaving a pencil trail and picking up three tickets. GSAP + ScrollTrigger drive the scroll. */
(function () {
  'use strict';
  gsap.registerPlugin(ScrollTrigger);
  const C = window.SnidgetCharacter, D = window.SnidgetData;
  const $ = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = t => 1 - Math.pow(1 - t, 3);
  const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

  document.querySelectorAll('[data-char]').forEach(el => { el.innerHTML = C.markup(); C.alive(el); });
  const scoutEl = $('#scout'), scoutIn = scoutEl.querySelector('.scout-in'), wing = scoutIn.querySelector('.ch-wing');

  $('#plans').innerHTML = D.plans.map(p => `<div class="plan${p.pop ? ' pop' : ''}">${p.pop ? '<span class="tag">most picked</span>' : ''}
    <div class="pn">${p.name}</div><div class="amt">${p.amt}<small>${p.per}</small></div><div class="note">${p.note}</div>
    <ul>${p.items.map(i => `<li>${i}</li>`).join('')}</ul><button class="btn${p.pop ? '' : ' ghost'}" data-upload>${p.name === 'Free' ? 'Start free' : 'Choose ' + p.name}</button></div>`).join('');

  // ---------- theme
  const root = document.documentElement, themeBtn = $('#themeBtn');
  themeBtn.addEventListener('click', () => {
    const dark = root.dataset.theme !== 'dark'; root.dataset.theme = dark ? 'dark' : 'light';
    themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  });

  // ---------- the paper landscape
  let W = innerWidth, H = innerHeight;
  const layersEl = $('#layers');
  const LAYERS = [
    { cls: 'l1', k: 1.7, speed: 0, h: 0.5, amp: 0.07, fill: 'var(--h1)', gap: 230, seed: 1 },
    { cls: 'l2', k: 2.6, speed: 0, h: 0.36, amp: 0.06, fill: 'var(--h2)', gap: 190, seed: 2 },
    { cls: 'l3', k: 4.2, speed: 0, h: 0.22, amp: 0.05, fill: 'var(--h3)', gap: 150, seed: 3 }
  ];
  function hillY(L, x) { // y from the top of the stage
    const s = L.seed, top = H * (1 - L.h);
    return top + H * L.amp * (Math.sin(x / 260 + s) * 0.6 + Math.sin(x / 113 + s * 2.1) * 0.25 + Math.sin(x / 47 + s * 4.3) * 0.08);
  }
  const tickets = [];
  function buildLandscape() {
    W = innerWidth; H = innerHeight; layersEl.innerHTML = '';
    let n = 0;
    LAYERS.forEach((L, li) => {
      L.w = Math.round(W * L.k);
      const el = document.createElement('div'); el.className = 'layer ' + L.cls; el.style.width = L.w + 'px';
      let d = `M0 ${H}`; for (let x = 0; x <= L.w; x += 24) d += ` L${x} ${hillY(L, x).toFixed(1)}`; d += ` L${L.w} ${H} Z`;
      let d2 = `M0 ${H}`; for (let x = 0; x <= L.w; x += 24) d2 += ` L${x} ${(hillY(L, x) - 5).toFixed(1)}`; d2 += ` L${L.w} ${H} Z`;
      el.innerHTML = `<svg width="${L.w}" height="${H}" viewBox="0 0 ${L.w} ${H}"><path d="${d2}" style="fill:var(--shade)"/><path d="${d}" style="fill:${L.fill}"/></svg>`;
      L.tabs = [];
      for (let x = 60 + (li * 37) % 90; x < L.w - 80; x += L.gap * (0.75 + ((x * 7) % 50) / 100)) {
        const t = document.createElement('span'); t.className = 'tab'; t.textContent = D.sites[n++ % D.sites.length];
        const y = hillY(L, x) - 26 - ((x * 13) % 60);
        t.style.left = x + 'px'; t.style.top = y + 'px'; el.appendChild(t); L.tabs.push({ el: t, x, read: false });
      }
      L.el = el; layersEl.appendChild(el);
    });
    // tickets sit on the front layer
    const F = LAYERS[2];
    tickets.forEach(t => t.el.remove()); tickets.length = 0;
    D.jobs.slice(0, 3).forEach((j, k) => {
      const el = document.createElement('div'); el.className = 'ticket';
      el.innerHTML = `<div class="fit">${j.fit}% fit</div><div class="t">${j.title}</div><div class="m">${j.co} · ${j.where}</div><div class="w">${j.why}</div><div class="ex">Example match</div>`;
      $('#tray').appendChild(el);
      const x = W * (1.15 + k * 0.85);
      tickets.push({ el, x, y: hillY(F, x + 145) - 150, rot: [-4, 3, -2][k] });
    });
  }

  // ---------- scroll machinery (rebuilt when motion is paused / resumed)
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  let still = mq.matches, ctx = null, heroP = 0, flightP = 0, sHero = 0, sFlight = 0;
  const sheet = $('#sheet');
  function build() {
    if (ctx) ctx.revert();
    root.classList.toggle('still', still);
    buildLandscape();
    ctx = gsap.context(() => {
      if (still) { gsap.set(tickets.map(t => t.el), { clearProps: 'transform' }); return; }
      const tl = gsap.timeline({
        defaults: { ease: 'none' },
        scrollTrigger: { trigger: '#hero', start: 'top top', end: '+=140%', pin: true, scrub: 0.6, onUpdate: s => { heroP = s.progress; } }
      });
      tl.to('.sheet-body', { opacity: 0, y: -8, duration: 0.2 }, 0)
        .to('.ear', { opacity: 1, duration: 0.06 }, 0.1)
        .fromTo('.ear', { scale: 0.2 }, { scale: 1, duration: 0.12 }, 0.1)
        .to('.sheet-tint', { opacity: 1, duration: 0.18 }, 0.2)
        .to(sheet, { scale: () => 46 / sheet.offsetWidth, rotation: -8, borderRadius: '24% / 16%', duration: 0.3, ease: 'power2.inOut' }, 0.18)
        .to('.sheet-note', { opacity: 0, duration: 0.1 }, 0.1)
        .to(sheet, { opacity: 0, duration: 0.03 }, 0.5)
        .to('.hero-copy', { opacity: 0, y: -40, duration: 0.3 }, 0.62)
        .fromTo('#foldCap', { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.08 }, 0.34)
        .to('#foldCap', { opacity: 0, duration: 0.08 }, 0.86)
        .to({}, { duration: 0.06 }, 0.94);
      ScrollTrigger.create({ trigger: '#flight', start: 'top top', end: () => '+=' + Math.round(H * 3.4), pin: '#stage', scrub: true, onUpdate: s => { flightP = s.progress; } });
      gsap.from('.steps li', { opacity: 0, y: 24, stagger: 0.12, duration: 0.9, ease: 'power3.out', scrollTrigger: { trigger: '.steps', start: 'top 75%' } });
      gsap.from('.plan', { opacity: 0, y: 40, rotation: (i) => [-1.5, 0, 1.5][i], stagger: 0.1, duration: 1, ease: 'power3.out', scrollTrigger: { trigger: '.plans', start: 'top 80%' } });
    });
    $('#foldCap').textContent = 'Folding…';
    if (still) placeStill();
  }
  function placeStill() {
    const r = sheet.getBoundingClientRect();
    sc.x = r.right - 10; sc.y = r.top + 30 + scrollY; // scrolls with the sheet: use absolute
    scoutEl.style.position = 'absolute';
    scoutEl.style.transform = `translate3d(${sc.x}px,${sc.y}px,0) scale(.9)`;
    LAYERS.forEach(L => L.tabs.forEach(t => t.el.classList.add('read')));
    $('#count').textContent = '2,700'; $('#flightCap').textContent = 'Three fit. Here they are.';
  }
  $('#motionBtn').addEventListener('click', () => { still = !still; $('#motionBtn').setAttribute('aria-pressed', String(still)); scoutEl.style.position = ''; build(); ScrollTrigger.refresh(); if (!still) start(); });
  mq.addEventListener && mq.addEventListener('change', e => { still = e.matches; scoutEl.style.position = ''; build(); start(); });
  let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { build(); ScrollTrigger.refresh(); }, 200); });

  // ---------- pointer, sheet tilt, scout
  const mouse = { x: innerWidth / 2, y: innerHeight / 2 };
  addEventListener('pointermove', e => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });
  const tiltX = gsap.quickTo('#sheetWrap', 'rotationX', { duration: 0.8, ease: 'power3' });
  const tiltY = gsap.quickTo('#sheetWrap', 'rotationY', { duration: 0.8, ease: 'power3' });

  const sc = { x: 0, y: 0, vx: 0, vy: 0, s: 1, rot: 0, flap: 0, op: 0, spin: 0 };
  let loopT = -1, grab = null, trip = null;
  scoutEl.addEventListener('click', () => { loopT = 0; C.mood(scoutIn, 'proud'); setTimeout(() => C.mood(scoutIn, 'happy'), 1100); });

  function frontOffset(p) { const F = LAYERS[2]; return -p * (F.w - W); }
  function scoutScreen(p) { return { x: W * (W < 720 ? 0.4 : 0.34) + Math.sin(p * 9) * W * 0.03, y: H * 0.36 + Math.sin(p * 17) * H * 0.05 }; }

  let raf = 0, last = 0, time = 0, visible = true;
  document.addEventListener('visibilitychange', () => { visible = !document.hidden; if (visible) start(); });
  function frame(now) {
    raf = 0; if (!visible || still) return;
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016); last = now; time += dt;
    raf = requestAnimationFrame(frame);
    sHero += (heroP - sHero) * Math.min(1, dt * 8);
    sFlight += (flightP - sFlight) * Math.min(1, dt * 7);

    // sheet tilt follows the pointer, fades as it folds
    const tk = 1 - sstep(0.05, 0.3, sHero);
    const fc = sHero < 0.5 ? 'Folding…' : 'One wing. Ready.', fcEl = $('#foldCap'); if (fcEl.textContent !== fc) fcEl.textContent = fc;
    tiltY((mouse.x / W - 0.5) * 16 * tk); tiltX(-(mouse.y / H - 0.5) * 12 * tk);

    // landscape
    LAYERS.forEach((L, i) => {
      const off = -sFlight * (L.w - W);
      L.el.style.transform = `translate3d(${off.toFixed(1)}px,0,0)`;
      const sx = scoutScreen(sFlight).x - off;
      L.tabs.forEach(t => { const r = t.x < sx; if (r !== t.read) { t.read = r; t.el.classList.toggle('read', r); } });
    });
    $('#count').textContent = Math.round(2700 * sstep(0.02, 0.97, sFlight)).toLocaleString('en-US');
    const cap = sFlight < 0.3 ? 'Over the sites it goes…' : sFlight < 0.75 ? 'Reading every new posting.' : 'Three fit. Heading home.';
    const capEl = $('#flightCap'); if (capEl.textContent !== cap) capEl.textContent = cap;

    // trail: where the scout has been, drawn in landscape space
    const offNow = frontOffset(sFlight); let d = '';
    for (let i = 0; i <= 48; i++) {
      const p = Math.max(0, sFlight - 0.4) + (Math.min(sFlight, 0.4)) * i / 48;
      const s = scoutScreen(p), wx = s.x - frontOffset(p);
      d += (i ? ' L' : 'M') + (wx + offNow - 26).toFixed(1) + ' ' + (s.y + 14).toFixed(1);
    }
    $('#trailPath').setAttribute('d', sFlight > 0.002 ? d : '');

    // scout target
    let tx, ty, ts = 1, op = 1, look = { x: mouse.x, y: mouse.y }, wingK = 1;
    const sr = sheet.getBoundingClientRect(), stageR = $('#stage').getBoundingClientRect();
    const inFlight = stageR.top < H * 0.5 && stageR.bottom > H * 0.5;
    if (trip && !grab) {
      const k = (now - trip.t0) / 1000, br = trip.btn.getBoundingClientRect(), out = $('#tryOut').getBoundingClientRect();
      if (k < 0.45) { tx = br.left + br.width / 2; ty = br.top - 46; look = { x: W, y: br.top }; }
      else if (k < 1.5) { const f = ease((k - 0.45) / 1.05); tx = lerp(br.left, W + 160, f); ty = br.top - 46 - Math.sin(f * Math.PI) * 120; ts = 0.9; }
      else if (k < 2.3) { const f = ease((k - 1.5) / 0.8); if (!trip.back) { trip.back = true; sc.x = -160; sc.vx = 0; } tx = lerp(-160, out.left + out.width / 2, f); ty = out.top - 40 - Math.sin(f * Math.PI) * 60; look = { x: out.left + out.width / 2, y: out.top + 100 }; }
      else { tx = out.right - 30; ty = out.top - 46 + Math.sin(time * 1.6) * 4; ts = 0.8; if (!trip.shown) { trip.shown = true; showTrip(); } if (k > 6) trip = null; }
    } else if (grab) {
      const k = (now - grab.t0) / 1000;
      if (k < 0.7) { tx = grab.x; ty = grab.y - 50; look = grab; }
      else { $('#carry').style.opacity = 1; tx = lerp(grab.x, W * 0.5, ease(clamp(k - 0.7, 0, 1))); ty = lerp(grab.y - 50, -160, ease(clamp((k - 0.9) / 1.1, 0, 1))); look = { x: tx, y: -300 }; }
      if (k > 2.2 && !grab.done) { grab.done = true; toast(`Got it: ${grab.name}. In the real app your first search starts now, and the catch lands in a few minutes. (Prototype: nothing was uploaded.)`); }
      if (k > 4.2) { grab = null; $('#carry').style.opacity = 0; C.mood(scoutIn, 'happy'); }
    } else if (document.body.classList.contains('dragging')) {
      tx = mouse.x + 60; ty = mouse.y - 60; ts = 1.1;
    } else if (sHero < 0.5 && scrollY < H * 2) {
      tx = sr.left + sr.width / 2 - 2; ty = sr.top + sr.height / 2 - 2; op = 0; ts = 1;
      sc.x = tx; sc.y = ty; sc.vx = sc.vy = 0;
    } else if (!inFlight && stageR.top > 0) {
      // born from the sheet, then lifts off
      const k = sstep(0.5, 0.56, sHero); wingK = k;
      const f = sstep(0.56, 1, sHero), s0 = scoutScreen(0);
      const x0 = sr.left + sr.width / 2, y0 = sr.top + sr.height / 2;
      tx = lerp(x0, s0.x, ease(f)) + Math.sin(f * Math.PI) * W * 0.08; ty = lerp(y0, s0.y, f) - Math.sin(f * Math.PI) * H * 0.22;
      ts = lerp(1, 1.15, f);
      if (f === 0) { sc.x = tx; sc.y = ty; sc.vx = sc.vy = 0; }
    } else if (inFlight) {
      const s = scoutScreen(sFlight); tx = s.x; ty = s.y; ts = W < 720 ? 0.9 : 1.15;
      tickets.forEach((t, k) => {
        const wx = s.x - offNow; const g = (wx - t.x) / 160;
        if (g > -1 && g < 0.6) { const w = 1 - Math.abs(g + 0.2) / 0.8; tx = lerp(tx, t.x + offNow + 120, clamp(w, 0, 1) * 0.6); ty = lerp(ty, t.y - 30, clamp(w, 0, 1) * 0.8); look = { x: t.x + offNow + 145, y: t.y + 40 }; }
      });
    } else {
      const dz = $('#dropzone').getBoundingClientRect();
      if (dz.top < H * 0.85 && dz.bottom > 0) { tx = dz.left + dz.width / 2; ty = dz.top + 40 + Math.sin(time * 1.6) * 5; ts = 0.95; }
      else { tx = W - (W < 720 ? 52 : 84); ty = H - (W < 720 ? 64 : 92) + Math.sin(time * 1.6) * 4; ts = 0.65; }
    }
    const kk = 42, cc = 10;
    sc.vx += ((tx - sc.x) * kk - sc.vx * cc) * dt; sc.vy += ((ty - sc.y) * kk - sc.vy * cc) * dt;
    sc.x += sc.vx * dt; sc.y += sc.vy * dt; sc.s += (ts - sc.s) * Math.min(1, dt * 6);
    sc.op += (op - sc.op) * (op ? 0.35 : 1);
    sc.rot += (clamp(sc.vx * 0.03, -20, 20) - sc.rot) * Math.min(1, dt * 8);
    let spin = 0, hop = 0;
    if (loopT >= 0) { loopT += dt / 0.9; const e = ease(Math.min(1, loopT)); spin = -360 * e; hop = -Math.sin(e * Math.PI) * 60; if (loopT >= 1) loopT = -1; }
    const speed = Math.hypot(sc.vx, sc.vy);
    sc.flap += dt * (7 + Math.min(12, speed * 0.02));
    wing.setAttribute('transform', `rotate(${(Math.sin(sc.flap) * (11 + Math.min(7, speed * 0.01)) * wingK).toFixed(1)} 19.5 33) scale(${wingK.toFixed(3)})`);
    wing.style.transformOrigin = '19.5px 33px';
    scoutEl.style.opacity = sc.op.toFixed(3);
    scoutEl.style.pointerEvents = sc.op > 0.5 ? 'auto' : 'none';
    scoutEl.style.transform = `translate3d(${sc.x.toFixed(1)}px,${(sc.y + hop).toFixed(1)}px,0) scale(${sc.s.toFixed(3)}) rotate(${(sc.rot + spin).toFixed(1)}deg)`;
    C.look(scoutIn, (look.x - sc.x) / 240, (look.y - sc.y) / 240);

    // tickets: rest on the hills, get lifted, then pile up top-right
    tickets.forEach((t, k) => {
      const wx = scoutScreen(sFlight).x - offNow;
      const h = clamp((wx - t.x - 40) / (W * 0.3), 0, 1), e = ease(h);
      const slotX = W < 720 ? 16 : W - 330 - clamp(W * 0.05, 16, 96), slotY = W < 720 ? H * 0.6 + k * 10 : 96 + k * 14;
      const rx = t.x + offNow, ry = t.y;
      const x = lerp(rx, slotX, e), y = lerp(ry, slotY, e) - Math.sin(h * Math.PI) * 90;
      const r = lerp(t.rot, [-2.5, 1.5, -0.5][k], e);
      t.el.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) rotate(${r.toFixed(2)}deg) scale(${lerp(0.92, 1, e).toFixed(3)})`;
      t.el.style.zIndex = 4 + k;
      t.el.style.opacity = rx > W + 40 && h === 0 ? 0 : 1;
    });
  }
  function start() { if (!raf && !still) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  // ---------- drop a CV anywhere
  const fileIn = $('#file'); let depth = 0;
  document.querySelectorAll('[data-upload]').forEach(b => b.addEventListener('click', e => { e.preventDefault(); fileIn.click(); }));
  fileIn.addEventListener('change', () => { const f = fileIn.files[0]; if (f) take(f.name, W / 2, H * 0.6); fileIn.value = ''; });
  addEventListener('dragenter', e => { e.preventDefault(); depth++; document.body.classList.add('dragging'); C.mood(scoutIn, 'wow'); });
  addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); C.mood(scoutIn, 'happy'); } });
  addEventListener('dragover', e => { e.preventDefault(); mouse.x = e.clientX; mouse.y = e.clientY; });
  addEventListener('drop', e => { e.preventDefault(); depth = 0; document.body.classList.remove('dragging'); const f = e.dataTransfer && e.dataTransfer.files[0]; take(f ? f.name : 'your-cv.pdf', e.clientX, e.clientY); });
  function take(name, x, y) {
    const safe = String(name).replace(/[<>&"]/g, '').slice(0, 40);
    $('#carry').innerHTML = `<div>${safe}</div>`; C.mood(scoutIn, 'wow');
    if (still) { toast(`Got it: ${safe}. In the real app your first search starts now. (Prototype: nothing was uploaded.)`); return; }
    grab = { x, y, t0: performance.now(), name: safe };
  }
  let tt; function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 5200); }

  // ---------- try it: the scout flies out and returns with EXAMPLE matches (static demo data, no AI)
  const tryForm = $('#tryForm');
  tryForm.addEventListener('submit', e => {
    e.preventDefault();
    const raw = ($('#tryTitle').value || $('#tryTitle').placeholder).replace(/[<>&"]/g, '').trim().slice(0, 40) || 'product designer';
    $('#tryOut').innerHTML = ''; $('#tryFine').hidden = true;
    trip = { t0: performance.now(), title: raw, where: $('#tryWhere').value, btn: tryForm.querySelector('.btn') };
    C.mood(scoutIn, 'wow');
    if (still) showTrip();
  });
  const cap = s => s.replace(/\b\w/g, m => m.toUpperCase());
  function showTrip() {
    const t = cap(trip.title), w = trip.where;
    const loc = /remote/.test(w) ? 'Remote · US' : /New York/.test(w) ? 'New York, NY' : /Austin/.test(w) ? 'Austin, TX' : 'Remote or hybrid · US';
    const demo = [
      { title: 'Senior ' + t, co: 'Northwind Labs', fit: 93, why: 'Asks for the level and tools a strong ' + trip.title + ' CV usually leads with.' },
      { title: t, co: 'Lumen Health', fit: 89, why: 'Small team, real ownership, and the salary range is posted up front.' },
      { title: t + ', Platform', co: 'Orbital Freight', fit: 85, why: 'Posted 2 days ago. The must-haves line up; one nice-to-have is a stretch.' }
    ];
    $('#tryOut').innerHTML = demo.map(j => '<div class="ticket"><div class="fit">' + j.fit + '% fit</div><div class="t">' + j.title + '</div><div class="m">' + j.co + ' · ' + loc + '</div><div class="w">' + j.why + '</div><div class="ex">Example match · demo data</div></div>').join('');
    $('#tryFine').hidden = false;
    if (!still) gsap.from('#tryOut .ticket', { y: -70, x: i => (1 - i) * 140, rotation: i => [-8, 4, 9][i], opacity: 0, scale: 0.6, stagger: 0.12, duration: 0.9, ease: 'back.out(1.4)' });
    C.mood(scoutIn, 'proud'); setTimeout(() => C.mood(scoutIn, 'happy'), 1600);
  }

  window.__B = { trip: t => { $('#tryTitle').value = t || 'data analyst'; tryForm.requestSubmit(); }, grab: () => take('alex-morgan-cv.pdf', innerWidth / 2, innerHeight * 0.6) };
  build(); start();
})();
