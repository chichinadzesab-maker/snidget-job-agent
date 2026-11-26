/* Prototype C · Signal
   One idea: a single field of light that becomes whatever matters right now:
   the scout → the job title you type → a burst out to the sites → your shortlist.
   Raw WebGL points (no library), CPU springs, DPR capped at 1.5, paused when hidden. */
(function () {
  'use strict';
  const C = window.SnidgetCharacter, D = window.SnidgetData;
  const $ = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const rnd = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();

  document.querySelectorAll('[data-char]').forEach(el => { el.innerHTML = C.markup(); C.alive(el); });
  $('#plans').innerHTML = D.plans.map(p => `<div class="plan${p.pop ? ' pop' : ''}">${p.pop ? '<span class="tag mono">Most picked</span>' : ''}
    <div class="pn">${p.name}</div><div class="amt">${p.amt}<small>${p.per}</small></div><div class="note">${p.note}</div>
    <ul>${p.items.map(i => `<li>${i}</li>`).join('')}</ul><button class="btn${p.pop ? '' : ' ghost'}" data-upload>${p.name === 'Free' ? 'Start free' : 'Choose ' + p.name}</button></div>`).join('');

  // ---------- motion
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  let still = mq.matches;
  const motionBtn = $('#motionBtn');
  function setStill(v) {
    still = v; document.documentElement.classList.toggle('still', v);
    motionBtn.textContent = v ? 'Play motion' : 'Pause motion'; motionBtn.setAttribute('aria-pressed', String(v));
    if (v) { snap(); draw(); } else start();
  }
  motionBtn.addEventListener('click', () => setStill(!still));
  mq.addEventListener && mq.addEventListener('change', e => setStill(e.matches));

  // ---------- WebGL
  const cv = $('#field');
  const gl = cv.getContext('webgl', { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: 'high-performance' });
  const PR = Math.min(window.devicePixelRatio || 1, 1.5);
  let W = innerWidth, H = innerHeight, N = W < 720 ? 3600 : 7600;
  const STRIDE = 5; // x, y, speed, seed, alpha
  let buf = new Float32Array(N * STRIDE), vel = new Float32Array(N * 2), tgt = new Float32Array(N * 2), tAlpha = new Float32Array(N), wingF = new Uint8Array(N), uPer = new Float32Array(N);
  function sh(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, `
    attribute vec4 a; attribute float b; uniform vec2 uRes; uniform float uPR, uTime;
    varying vec3 vC; varying float vA;
    void main(){
      vec2 p = a.xy;
      gl_Position = vec4(p.x/uRes.x*2.-1., 1.-p.y/uRes.y*2., 0., 1.);
      float sp = clamp(a.z/1100., 0., 1.);
      float tw = .78 + .22*sin(uTime*2.2 + a.w*60.);
      gl_PointSize = (2.1 + a.w*1.9 + sp*1.2) * uPR;
      float g = clamp((p.x/uRes.x - .45)*1.3 + (1. - p.y/uRes.y)*.75 - .2 + (a.w-.5)*.25, 0., 1.);
      vec3 c = mix(vec3(.55,.42,1.), vec3(.2,.86,.96), g);
      vC = mix(c, vec3(.92,.96,1.), sp*.55 + step(.985, a.w)*.5);
      vA = b * tw;
    }`));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `
    precision mediump float; varying vec3 vC; varying float vA;
    void main(){ float d = length(gl_PointCoord-.5); float k = smoothstep(.5,.05,d); gl_FragColor = vec4(vC*k*vA*1.35, k*vA); }`));
  gl.linkProgram(prog); gl.useProgram(prog);
  const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  const aLoc = gl.getAttribLocation(prog, 'a'), bLoc = gl.getAttribLocation(prog, 'b');
  gl.enableVertexAttribArray(aLoc); gl.enableVertexAttribArray(bLoc);
  gl.vertexAttribPointer(aLoc, 4, gl.FLOAT, false, STRIDE * 4, 0);
  gl.vertexAttribPointer(bLoc, 1, gl.FLOAT, false, STRIDE * 4, 16);
  const uRes = gl.getUniformLocation(prog, 'uRes'), uPR = gl.getUniformLocation(prog, 'uPR'), uTime = gl.getUniformLocation(prog, 'uTime');
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
  gl.bufferData(gl.ARRAY_BUFFER, buf.byteLength, gl.DYNAMIC_DRAW);

  function initParticles() {
    buf = new Float32Array(N * STRIDE); vel = new Float32Array(N * 2); tgt = new Float32Array(N * 2); tAlpha = new Float32Array(N); wingF = new Uint8Array(N); uPer = new Float32Array(N);
    for (let i = 0; i < N; i++) { const o = i * STRIDE; buf[o] = rnd() * W; buf[o + 1] = rnd() * H; buf[o + 3] = rnd(); buf[o + 4] = 0; uPer[i] = rnd(); }
    gl.bufferData(gl.ARRAY_BUFFER, buf.byteLength, gl.DYNAMIC_DRAW);
  }
  function resizeGL() {
    W = innerWidth; H = innerHeight; cv.width = Math.round(W * PR); cv.height = Math.round(H * PR);
    gl.viewport(0, 0, cv.width, cv.height); gl.uniform2f(uRes, W, H); gl.uniform1f(uPR, PR);
  }

  // ---------- shapes (sampled from an offscreen canvas; coordinates relative to an anchor section)
  const off = document.createElement('canvas'), ox = off.getContext('2d', { willReadFrequently: true });
  let scoutImg = null; const cache = new Map();
  function region(kind) {
    const m = W < 820;
    if (kind === 'hero') return m ? { x: 16, y: 70, w: W - 32, h: H * 0.34 } : { x: W * 0.5, y: H * 0.14, w: W * 0.44, h: H * 0.72 };
    if (kind === 'final') return m ? { x: 16, y: 40, w: W - 32, h: H * 0.3 } : { x: W * 0.52, y: H * 0.14, w: W * 0.42, h: H * 0.72 };
    const how = $('#how'), note = $('#how .how-note');
    const top = note.getBoundingClientRect().top - how.getBoundingClientRect().top;
    return { x: W * 0.5, y: top - 40, w: W * 0.44, h: Math.min(H * 0.3, 260) };
  }
  function sample(key, r, paint, wingTest) {
    if (cache.has(key)) return cache.get(key);
    const s = 0.5, cw = Math.max(8, Math.round(r.w * s)), ch = Math.max(8, Math.round(r.h * s));
    off.width = cw; off.height = ch; ox.clearRect(0, 0, cw, ch); paint(ox, cw, ch);
    const d = ox.getImageData(0, 0, cw, ch).data, pts = [];
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const i = (y * cw + x) * 4; if (d[i + 3] < 140) continue;
      if (d[i] > 225 && d[i + 1] > 225 && d[i + 2] > 225) continue; // white = holes (the eyes)
      pts.push(x / s + r.x, y / s + r.y, wingTest ? wingTest(x / cw, y / ch) : 0);
    }
    const out = { p: new Float32Array(N * 2), wing: new Uint8Array(N), n: pts.length / 3 };
    const M = pts.length / 3;
    for (let i = 0; i < N; i++) {
      const j = M ? (rnd() * M) | 0 : 0;
      out.p[i * 2] = (pts[j * 3] || W / 2) + (i >= M ? (rnd() - 0.5) * 1.6 : 0);
      out.p[i * 2 + 1] = (pts[j * 3 + 1] || H / 2) + (i >= M ? (rnd() - 0.5) * 1.6 : 0);
      out.wing[i] = pts[j * 3 + 2] || 0;
    }
    cache.set(key, out); return out;
  }
  function scoutShape(kind) {
    const r = region(kind), sz = Math.min(r.w, r.h) * 0.92;
    const rr = { x: r.x + (r.w - sz) / 2, y: r.y + (r.h - sz) / 2, w: sz, h: sz };
    return sample('scout|' + kind + W + 'x' + H, rr, (x, w, h) => { if (scoutImg) x.drawImage(scoutImg, 0, 0, w, h); },
      (u, v) => (u < 0.33 && v > 0.22 && v < 0.66 ? 1 : 0));
  }
  function textShape(str, kind) {
    const r = region(kind);
    return sample('text|' + str + kind + W + 'x' + H, r, (x, w, h) => {
      let fs = h * 0.8; x.font = `800 ${fs}px ${getComputedStyle(document.body).fontFamily}`;
      const words = str.split(' '); let lines = [str];
      if (x.measureText(str).width > w * 0.96 && words.length > 1) { const k = Math.ceil(words.length / 2); lines = [words.slice(0, k).join(' '), words.slice(k).join(' ')]; }
      const widest = () => Math.max(...lines.map(l => x.measureText(l).width));
      while (widest() > w * 0.96 && fs > 10) { fs *= 0.92; x.font = `800 ${fs}px ${getComputedStyle(document.body).fontFamily}`; }
      fs = Math.min(fs, h / (lines.length * 1.05)); x.font = `800 ${fs}px ${getComputedStyle(document.body).fontFamily}`;
      x.fillStyle = '#7c5cff'; x.textAlign = 'center'; x.textBaseline = 'middle';
      lines.forEach((l, i) => x.fillText(l, w / 2, h / 2 + (i - (lines.length - 1) / 2) * fs * 1.02));
    });
  }
  function dustShape() {
    const key = 'dust' + W + 'x' + H; if (cache.has(key)) return cache.get(key);
    const out = { p: new Float32Array(N * 2), wing: new Uint8Array(N) };
    for (let i = 0; i < N; i++) { out.p[i * 2] = rnd() * W; out.p[i * 2 + 1] = rnd() * H; }
    cache.set(key, out); return out;
  }

  // ---------- states
  let mode = 'scout', query = '', anchor = $('#hero'), shape = null, alphaAll = 1, burstT = 0, section = 'hero', anchorTop0 = 0, wingOn = false;
  const SECTIONS = ['hero', 'how', 'pricing', 'final'].map(id => ({ id, el: document.getElementById(id) }));
  function apply(newShape, anchorEl, alpha, wing) {
    shape = newShape; anchor = anchorEl; anchorTop0 = 0; alphaAll = alpha; wingOn = !!wing;
    for (let i = 0; i < N; i++) tAlpha[i] = alpha * (0.55 + 0.45 * buf[i * STRIDE + 3]);
    if (still) { snap(); draw(); }
  }
  function retarget() {
    if (section === 'hero') {
      if (mode === 'text' && query) apply(textShape(query, 'hero'), $('#hero'), 1);
      else if (mode === 'cards') apply(dustShape(), null, 0.22);
      else if (mode === 'burst') { /* targets set in burst() */ }
      else apply(scoutShape('hero'), $('#hero'), 1, true);
    } else if (section === 'how') apply(W < 820 ? dustShape() : textShape('2,700', 'how'), W < 820 ? null : $('#how'), W < 820 ? 0.3 : 0.9);
    else if (section === 'pricing') apply(dustShape(), null, 0.3);
    else apply(scoutShape('final'), $('#final'), 1, true);
  }
  function whichSection() {
    const mid = H * 0.5; let best = 'hero';
    for (const s of SECTIONS) { const r = s.el.getBoundingClientRect(); if (r.top <= mid && r.bottom > mid) best = s.id; }
    return best;
  }

  // ---------- try it: type → letters, send → burst → shortlist (demo data)
  const q = $('#q'), hud = $('#hud'), results = $('#results'), again = $('#again');
  let qt; q.addEventListener('input', () => {
    clearTimeout(qt); qt = setTimeout(() => {
      query = q.value.replace(/[<>&"]/g, '').trim().slice(0, 28);
      if (mode === 'burst') return;
      mode = query ? 'text' : 'scout'; if (mode !== 'cards') clearResults();
      if (section === 'hero') retarget();
    }, 70);
  });
  $('#ask').addEventListener('submit', e => {
    e.preventDefault(); clearTimeout(qt); query = q.value.replace(/[<>&"]/g, '').trim().slice(0, 28); if (!query) { query = (q.value || q.placeholder).trim().slice(0, 28); q.value = query; }
    clearResults(); burst();
  });
  again.addEventListener('click', () => { clearResults(); query = ''; q.value = ''; mode = 'scout'; retarget(); q.focus(); });
  function clearResults() { results.innerHTML = ''; hud.innerHTML = ''; again.hidden = true; }
  let hudTimer = 0;
  function burst() {
    mode = 'burst'; burstT = performance.now();
    if (still) { showCards(); return; }
    const cx = W < 820 ? W / 2 : W * 0.72, cy = W < 820 ? H * 0.26 : H * 0.5;
    shape = { p: new Float32Array(N * 2), wing: new Uint8Array(N) }; anchor = null; wingOn = false;
    for (let i = 0; i < N; i++) {
      const o = i * STRIDE, dx = buf[o] - cx, dy = buf[o + 1] - cy, a = Math.atan2(dy, dx) + (rnd() - 0.5) * 0.3, R = Math.max(W, H) * (0.75 + rnd() * 0.6);
      shape.p[i * 2] = cx + Math.cos(a) * R; shape.p[i * 2 + 1] = cy + Math.sin(a) * R;
      const sp = 500 + rnd() * 1300; vel[i * 2] = Math.cos(a) * sp; vel[i * 2 + 1] = Math.sin(a) * sp; tAlpha[i] = 1;
    }
    let n = 0; clearInterval(hudTimer);
    hudTimer = setInterval(() => {
      const k = clamp((performance.now() - burstT) / 2000, 0, 1);
      n = Math.round(2700 * (1 - Math.pow(1 - k, 2)));
      hud.innerHTML = `Checking sites… <b>${n.toLocaleString('en-US')}</b> / 2,700<br>→ ${D.sites[(Math.random() * D.sites.length) | 0]}`;
      if (k >= 1) { clearInterval(hudTimer); showCards(); }
    }, 70);
  }
  const cap = s => s.replace(/\b\w/g, m => m.toUpperCase());
  function showCards() {
    mode = 'cards';
    const t = cap(query || 'Product designer');
    const demo = [
      { title: 'Senior ' + t, co: 'Northwind Labs', where: 'Remote · US', fit: 93, why: 'Asks for the level and tools a strong ' + (query || 'product designer').toLowerCase() + ' CV usually leads with.' },
      { title: t, co: 'Lumen Health', where: 'Austin, TX · Hybrid', fit: 89, why: 'Small team, real ownership, and the salary range is posted up front.' },
      { title: t + ', Platform', co: 'Orbital Freight', where: 'Chicago, IL', fit: 85, why: 'Posted 2 days ago. The must-haves line up; one nice-to-have is a stretch.' }
    ];
    results.innerHTML = demo.map(j => `<div class="jc"><div class="fit">${j.fit}% fit</div><div class="t">${j.title}</div><div class="m">${j.co} · ${j.where}</div><div class="w">${j.why}</div><div class="ex">Example match · demo data</div></div>`).join('');
    hud.innerHTML = `3 example matches for “${query || 'product designer'}”<br><span style="color:#7d82a3">Demo data. No AI was called and nothing was searched.</span>`;
    again.hidden = false;
    [...results.children].forEach((c, i) => setTimeout(() => c.classList.add('on'), still ? 0 : 350 + i * 160));
    if (W < 820) setTimeout(() => results.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' }), still ? 0 : 200);
    anchor = null; shape = { p: new Float32Array(N * 2), wing: new Uint8Array(N), live: true }; wingOn = false;
    for (let i = 0; i < N; i++) tAlpha[i] = uPer[i] < 0.5 ? 1 : 0.18;
    if (still) { cardTargets(); snap(); draw(); }
  }
  // card outlines are computed live from the DOM, so they follow scrolling exactly
  function cardTargets() {
    const cards = results.children; if (!cards.length) return;
    const rs = [...cards].map(c => c.getBoundingClientRect()), ds = dustShape();
    for (let i = 0; i < N; i++) {
      if (uPer[i] >= 0.5) { shape.p[i * 2] = ds.p[i * 2]; shape.p[i * 2 + 1] = ds.p[i * 2 + 1]; continue; }
      const r = rs[i % rs.length], u = (uPer[i] * 2 * 7.13) % 1, per = 2 * (r.width + r.height); let d = u * per, x, y;
      if (d < r.width) { x = r.left + d; y = r.top; } else if ((d -= r.width) < r.height) { x = r.right; y = r.top + d; }
      else if ((d -= r.height) < r.width) { x = r.right - d; y = r.bottom; } else { d -= r.width; x = r.left; y = r.bottom - d; }
      shape.p[i * 2] = x; shape.p[i * 2 + 1] = y;
    }
  }

  // ---------- pointer
  const mouse = { x: -9999, y: -9999, on: false };
  addEventListener('pointermove', e => { mouse.x = e.clientX; mouse.y = e.clientY; mouse.on = true; }, { passive: true });
  document.addEventListener('pointerleave', () => { mouse.on = false; });

  // ---------- simulation
  function snap() {
    if (!shape) return; const dy = anchor ? anchor.getBoundingClientRect().top - anchorTop0 : 0;
    if (shape.live) cardTargets();
    for (let i = 0; i < N; i++) { const o = i * STRIDE; buf[o] = shape.p[i * 2]; buf[o + 1] = shape.p[i * 2 + 1] + dy; buf[o + 2] = 0; buf[o + 4] = tAlpha[i]; }
  }
  let time = 0;
  function step(dt) {
    const dy = anchor ? anchor.getBoundingClientRect().top - anchorTop0 : 0;
    if (shape && shape.live) cardTargets();
    const K = mode === 'burst' ? 1.4 : 30, damp = Math.exp(-dt * (mode === 'burst' ? 1.2 : 7.5));
    const R = W < 720 ? 70 : 100, R2 = R * R, F = 5200;
    const flap = Math.sin(time * 7.5) * 0.3, wx0 = shape ? 0 : 0;
    // wing root: left-middle of the scout's sampled box (approximate)
    let rootX = 0, rootY = 0;
    if (wingOn && shape) { const r = region(section === 'final' ? 'final' : 'hero'), sz = Math.min(r.w, r.h) * 0.92; rootX = r.x + (r.w - sz) / 2 + sz * 0.32; rootY = r.y + (r.h - sz) / 2 + sz * 0.5 + dy; }
    const cs = Math.cos(flap), sn = Math.sin(flap);
    for (let i = 0; i < N; i++) {
      const o = i * STRIDE; let x = buf[o], y = buf[o + 1];
      let tx = shape ? shape.p[i * 2] : x, ty = shape ? shape.p[i * 2 + 1] + dy : y;
      if (wingOn && shape.wing[i]) { const ax = tx - rootX, ay = ty - rootY; tx = rootX + ax * cs - ay * sn; ty = rootY + ax * sn + ay * cs; }
      const k = K * (0.7 + buf[o + 3] * 0.6);
      let ax = (tx - x) * k, ay = (ty - y) * k;
      if (mouse.on) { const dx = x - mouse.x, dyy = y - mouse.y, d2 = dx * dx + dyy * dyy; if (d2 < R2 && d2 > 1) { const d = Math.sqrt(d2), f = (1 - d / R) * F; ax += dx / d * f; ay += dyy / d * f; } }
      let vx = (vel[i * 2] + ax * dt) * damp, vy = (vel[i * 2 + 1] + ay * dt) * damp;
      vel[i * 2] = vx; vel[i * 2 + 1] = vy;
      buf[o] = x + vx * dt; buf[o + 1] = y + vy * dt; buf[o + 2] = Math.sqrt(vx * vx + vy * vy);
      buf[o + 4] += (tAlpha[i] - buf[o + 4]) * Math.min(1, dt * 3);
    }
  }
  function draw() {
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uTime, time);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf); gl.drawArrays(gl.POINTS, 0, N);
  }
  let raf = 0, last = 0, visible = true;
  document.addEventListener('visibilitychange', () => { visible = !document.hidden; if (visible) start(); });
  function frame(now) {
    raf = 0; if (!visible || still) return;
    const dt = Math.min(0.033, (now - last) / 1000 || 0.016); last = now; time += dt;
    raf = requestAnimationFrame(frame);
    const s = whichSection(); if (s !== section) { section = s; if (!(s === 'hero' && (mode === 'burst' || mode === 'cards'))) retarget(); else if (mode === 'cards') { anchor = null; } }
    step(dt); draw();
  }
  function start() { if (!raf && !still) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  // ---------- reveals
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: 0.2 });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));

  // ---------- drop a CV anywhere
  const fileIn = $('#file'); let depth = 0;
  document.querySelectorAll('[data-upload]').forEach(b => b.addEventListener('click', e => { e.preventDefault(); fileIn.click(); }));
  fileIn.addEventListener('change', () => { const f = fileIn.files[0]; if (f) take(f.name, W / 2, H / 2); fileIn.value = ''; });
  addEventListener('dragenter', e => { e.preventDefault(); depth++; document.body.classList.add('dragging'); });
  addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); } });
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => { e.preventDefault(); depth = 0; document.body.classList.remove('dragging'); const f = e.dataTransfer && e.dataTransfer.files[0]; take(f ? f.name : 'your-cv.pdf', e.clientX, e.clientY); });
  function take(name, x, y) {
    const safe = String(name).replace(/[<>&"]/g, '').slice(0, 40);
    if (!still) { // swarm into the drop point, then re-form
      const sp = { p: new Float32Array(N * 2), wing: new Uint8Array(N) };
      for (let i = 0; i < N; i++) { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * 46; sp.p[i * 2] = x + Math.cos(a) * r; sp.p[i * 2 + 1] = y + Math.sin(a) * r; }
      shape = sp; anchor = null; wingOn = false; for (let i = 0; i < N; i++) tAlpha[i] = 1;
      setTimeout(retarget, 1100);
    }
    toast(`Got it: ${safe}. In the real app your first search starts now, and the catch lands in a few minutes. (Prototype: nothing was uploaded.)`);
  }
  let tt; function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 5200); }

  // ---------- boot
  let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { const n2 = innerWidth < 720 ? 3600 : 7600; resizeGL(); cache.clear(); if (n2 !== N) { N = n2; initParticles(); } retarget(); }, 150); });
  resizeGL(); initParticles();
  C.toImage({}, 512).then(img => { scoutImg = img; section = whichSection(); retarget(); setStill(still); });
  window.__C = { type: s => { q.value = s; q.dispatchEvent(new Event('input')); }, send: () => $('#ask').requestSubmit(), drop: () => take('alex-morgan-cv.pdf', W * 0.6, H * 0.5) };
})();
