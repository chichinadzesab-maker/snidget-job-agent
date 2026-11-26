/* Prototype A · Night Flight
   One idea: the job internet is a night sky of 2,700 lights, and the scout flies through it.
   three.js r160 (UMD) for the sky; the scout is DOM (crisp, swappable: shared/character.js). */
(function () {
  'use strict';
  let ready = false;
  const C = window.SnidgetCharacter, D = window.SnidgetData;
  const $ = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const ease = t => 1 - Math.pow(1 - t, 3);

  // ---------- character mounts
  document.querySelectorAll('[data-char]').forEach(el => { el.innerHTML = C.markup(); C.alive(el); });
  const scoutEl = $('#scout'), scoutIn = scoutEl.querySelector('.scout-in');
  const wing = scoutIn.querySelector('.ch-wing');

  // ---------- pricing
  $('#plans').innerHTML = D.plans.map(p => `<div class="plan${p.pop ? ' pop' : ''}">${p.pop ? '<span class="tag mono">Most picked</span>' : ''}
    <div class="pn">${p.name}</div><div class="amt">${p.amt}<small>${p.per}</small></div><div class="note">${p.note}</div>
    <ul>${p.items.map(i => `<li>${i}</li>`).join('')}</ul><button class="btn${p.pop ? '' : ' ghost'}" data-upload>${p.name === 'Free' ? 'Start free' : 'Choose ' + p.name}</button></div>`).join('');

  // ---------- motion preference
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  let still = mq.matches;
  const motionBtn = $('#motionBtn');
  function setStill(v) {
    still = v; document.documentElement.classList.toggle('still', v);
    motionBtn.textContent = v ? 'Play motion' : 'Pause motion'; motionBtn.setAttribute('aria-pressed', String(v));
    if (v) { layoutStillCards(); renderOnce(); } else { clearStillCards(); start(); }
  }
  motionBtn.addEventListener('click', () => setStill(!still));
  mq.addEventListener && mq.addEventListener('change', e => setStill(e.matches));

  // ---------- three.js world
  const canvas = $('#world');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  const PR = Math.min(window.devicePixelRatio || 1, 1.5);
  renderer.setPixelRatio(PR);
  renderer.setClearColor(0x05060b, 1);
  const scene = new THREE.Scene();
  scene.fog = null;
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 800);
  const galaxy = new THREE.Group(); scene.add(galaxy);
  galaxy.rotation.x = 0.0;

  // seeded random so the sky (and the screenshots) are the same every load
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => { let u = 0; for (let i = 0; i < 4; i++) u += rnd(); return (u - 2) / 2; };

  const N = 2700;
  const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), size = new Float32Array(N), phase = new Float32Array(N), seenT = new Float32Array(N), match = new Float32Array(N);
  const cV = new THREE.Color(0x7c5cff), cC = new THREE.Color(0x22d3ee), cW = new THREE.Color(0xdfe4ff), tmpC = new THREE.Color();
  for (let i = 0; i < N; i++) {
    const arm = i % 3, r = 3 + Math.pow(rnd(), 0.75) * 44;
    const a = arm * Math.PI * 2 / 3 + r * 0.16 + gauss() * (0.22 + 6 / (r + 4));
    const thick = 1.6 * (1 - r / 60) + 0.25;
    pos[i * 3] = Math.cos(a) * r + gauss() * 1.4;
    pos[i * 3 + 1] = gauss() * thick;
    pos[i * 3 + 2] = Math.sin(a) * r + gauss() * 1.4;
    tmpC.copy(cV).lerp(cC, clamp(r / 40 + gauss() * 0.25, 0, 1));
    if (rnd() < 0.12) tmpC.lerp(cW, 0.7);
    col[i * 3] = tmpC.r; col[i * 3 + 1] = tmpC.g; col[i * 3 + 2] = tmpC.b;
    size[i] = 0.7 + Math.pow(rnd(), 3) * 2.6;
    phase[i] = rnd();
  }

  // the flight path (galaxy-local space)
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 22, 64), new THREE.Vector3(14, 9, 36), new THREE.Vector3(24, 2.5, 10),
    new THREE.Vector3(10, 1.2, -14), new THREE.Vector3(-14, 1.8, -22), new THREE.Vector3(-27, 3, 2),
    new THREE.Vector3(-12, 6, 26), new THREE.Vector3(0, 34, 74)
  ], false, 'catmullrom', 0.5);
  const SAMPLES = 240, samp = curve.getSpacedPoints(SAMPLES);
  const P = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    P.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    let best = 1e9, bt = 0;
    for (let s = 0; s <= SAMPLES; s++) { const d = P.distanceToSquared(samp[s]); if (d < best) { best = d; bt = s / SAMPLES; } }
    // map nearest approach into the "sweep" window of the scroll (0.12 → 0.74)
    seenT[i] = lerp(0.1, 0.6, bt) + rnd() * 0.04;
  }
  // three matches: stars near the path during "the catch"
  const catchT = [0.45, 0.53, 0.61], matchIdx = [];
  // matches are chosen live, among stars the visitor can actually see at that moment
  const ct0 = k => catchT[k];
  function chooseMatch(k) {
    if (matchIdx[k] !== undefined) return;
    const gx = W < 720 ? W * 0.5 : W * 0.62, gy = H * 0.52; let best = 1e12, bi = -1;
    for (let i = 0; i < N; i++) {
      if (matchIdx.includes(i)) continue;
      starScreen(i, sp); if (sp.z > 0.995 || sp.z < -1 || sp.x < 40 || sp.x > W - 40 || sp.y < 80 || sp.y > H - 60) continue;
      const d = (sp.x - gx) ** 2 + (sp.y - gy) ** 2 - size[i] * 900; if (d < best) { best = d; bi = i; }
    }
    if (bi < 0) return;
    matchIdx[k] = bi; match[bi] = catchT[k] - 0.004; size[bi] = 2.8;
    geo.attributes.aMatch.needsUpdate = true; geo.attributes.aSize.needsUpdate = true;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
  geo.setAttribute('aSeen', new THREE.BufferAttribute(seenT, 1));
  geo.setAttribute('aMatch', new THREE.BufferAttribute(match, 1));
  const uniforms = {
    uTime: { value: 0 }, uPR: { value: PR }, uProg: { value: 0 }, uFlight: { value: 0 },
    uHover: { value: new THREE.Vector3(999, 999, 999) }, uHoverOn: { value: 0 }, uPulse: { value: 0 }, uPulseR: { value: 0 }
  };
  const starMat = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `
      attribute vec3 aColor; attribute float aSize, aPhase, aSeen, aMatch;
      uniform float uTime, uPR, uProg, uFlight, uHoverOn, uPulse, uPulseR; uniform vec3 uHover;
      varying vec3 vCol; varying float vA;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position,1.);
        float tw = .72 + .28*sin(uTime*1.1 + aPhase*6.283);
        float seen = uFlight * step(aSeen, uProg);
        float ping = uFlight * exp(-pow((uProg-aSeen)*70.,2.));
        float m = aMatch > 0. ? smoothstep(aMatch-.004, aMatch+.012, uProg) * uFlight : 0.;
        float hov = uHoverOn * exp(-pow(distance(position,uHover)*1.8,2.));
        float pulse = uPulse * exp(-pow((length(position.xz)-uPulseR)*.35,2.));
        vec3 c = aColor * (.62 + .5*seen);
        c = mix(c, vec3(.55,.95,1.), ping*.8);
        c = mix(c, vec3(.2,.83,.6), m);
        c += vec3(.6,.9,1.) * (hov + pulse*.8);
        vCol = c; vA = tw;
        float s = aSize * tw * (1. + ping*1.6 + m*2.6 + hov*2.2 + pulse*1.2 + seen*.15);
        gl_PointSize = min(s * uPR * 185. / -mv.z, 72.);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying vec3 vCol; varying float vA;
      void main(){
        float d = length(gl_PointCoord - .5);
        float core = smoothstep(.16, .0, d);
        float halo = exp(-d*d*22.) * .55;
        float a = (core + halo) * vA;
        if (a < .01) discard;
        gl_FragColor = vec4(vCol * (core*1.25 + halo), a);
      }`
  });
  const stars = new THREE.Points(geo, starMat); galaxy.add(stars);

  // faint filaments between near neighbours (the "web")
  (function () {
    const segs = [];
    for (let i = 0; i < N; i += 2) {
      let best = 1e9, bj = -1;
      for (let j = i + 1; j < Math.min(N, i + 400); j++) {
        const dx = pos[i * 3] - pos[j * 3], dy = pos[i * 3 + 1] - pos[j * 3 + 1], dz = pos[i * 3 + 2] - pos[j * 3 + 2];
        const d = dx * dx + dy * dy + dz * dz; if (d < best) { best = d; bj = j; }
      }
      if (bj > 0 && best < 9) segs.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], pos[bj * 3], pos[bj * 3 + 1], pos[bj * 3 + 2]);
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
    galaxy.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x6f7cff, transparent: true, opacity: 0.09, blending: THREE.AdditiveBlending, depthWrite: false })));
  })();

  // distant dust
  (function () {
    const M = 1400, p = new Float32Array(M * 3);
    for (let i = 0; i < M; i++) {
      const u = rnd() * 2 - 1, th = rnd() * Math.PI * 2, r = 160 + rnd() * 200, s = Math.sqrt(1 - u * u);
      p[i * 3] = Math.cos(th) * s * r; p[i * 3 + 1] = u * r * 0.6; p[i * 3 + 2] = Math.sin(th) * s * r;
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x8a93c8, size: 1.1, sizeAttenuation: false, transparent: true, opacity: 0.5, depthWrite: false })));
  })();

  // soft nebula glows (fake bloom, zero post-processing cost)
  function glowTex(stops) {
    const c = document.createElement('canvas'); c.width = c.height = 128; const x = c.getContext('2d');
    const g = x.createRadialGradient(64, 64, 0, 64, 64, 64); stops.forEach(s => g.addColorStop(s[0], s[1]));
    x.fillStyle = g; x.fillRect(0, 0, 128, 128); return new THREE.CanvasTexture(c);
  }
  const neb = glowTex([[0, 'rgba(255,255,255,1)'], [0.25, 'rgba(255,255,255,.35)'], [1, 'rgba(255,255,255,0)']]);
  [[0, 0.5, 0, 26, 0x9d86ff, 0.55], [0, 0, 0, 80, 0x5a3fe0, 0.16], [18, 0, -10, 46, 0x22d3ee, 0.07], [-22, 0, 14, 50, 0x7c5cff, 0.09], [6, 0, 26, 34, 0x22d3ee, 0.05]].forEach(n => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: neb, color: n[4], transparent: true, opacity: n[5], blending: THREE.AdditiveBlending, depthWrite: false }));
    s.position.set(n[0], n[1], n[2]); s.scale.set(n[3], n[3], 1); galaxy.add(s);
  });

  // the light trail behind the scout (camera-facing ribbon)
  const TR = 64, trail = [];
  const trPos = new Float32Array(TR * 2 * 3), trUv = new Float32Array(TR * 2 * 2), trIdx = [];
  for (let i = 0; i < TR; i++) { trUv.set([i / (TR - 1), 0, i / (TR - 1), 1], i * 4); if (i < TR - 1) { const a = i * 2; trIdx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); } }
  const trGeo = new THREE.BufferGeometry();
  trGeo.setAttribute('position', new THREE.BufferAttribute(trPos, 3)); trGeo.setAttribute('uv', new THREE.BufferAttribute(trUv, 2)); trGeo.setIndex(trIdx);
  const trMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, uniforms: { uOn: { value: 0 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader: `uniform float uOn; varying vec2 vUv;
      void main(){ float head = vUv.x; float edge = 1. - abs(vUv.y-.5)*2.;
        vec3 c = mix(vec3(.49,.36,1.), vec3(.13,.83,.93), head);
        float a = pow(head,1.6) * smoothstep(0.,.9,edge) * uOn;
        gl_FragColor = vec4(c*(.6+edge*.8), a*.9); }`
  });
  const trMesh = new THREE.Mesh(trGeo, trMat); trMesh.frustumCulled = false; scene.add(trMesh);
  const tA = new THREE.Vector3(), tB = new THREE.Vector3(), tS = new THREE.Vector3(), tV = new THREE.Vector3();
  function updateTrail(head) {
    trail.push(head.clone()); if (trail.length > TR) trail.shift();
    const n = trail.length;
    for (let i = 0; i < TR; i++) {
      const k = Math.max(0, i - (TR - n)); const p = trail[Math.min(k, n - 1)] || head;
      const q = trail[Math.min(k + 1, n - 1)] || p;
      tA.subVectors(q, p); if (tA.lengthSq() < 1e-8) tA.set(1, 0, 0);
      tV.subVectors(camera.position, p).normalize();
      tS.crossVectors(tA, tV).normalize();
      const w = 0.22 * Math.pow(i / (TR - 1), 0.8) * (p.distanceTo(camera.position) / 14);
      tB.copy(p).addScaledVector(tS, w); trPos.set([tB.x, tB.y, tB.z], i * 6);
      tB.copy(p).addScaledVector(tS, -w); trPos.set([tB.x, tB.y, tB.z], i * 6 + 3);
    }
    trGeo.attributes.position.needsUpdate = true;
  }

  // ---------- layout + scroll
  let W = innerWidth, H = innerHeight;
  function resize() {
    W = innerWidth; H = innerHeight; renderer.setSize(W, H, false);
    camera.aspect = W / H; camera.fov = W < 720 ? 68 : 55; camera.updateProjectionMatrix();
    if (still) renderOnce();
  }
  addEventListener('resize', resize); resize();

  const flightEl = $('#flight'), chapters = [...document.querySelectorAll('.chapters li')], veil = $('#veil'), countEl = $('#count');
  let flightP = 0, sFlight = 0, afterP = 0;
  function readScroll() {
    const r = flightEl.getBoundingClientRect();
    flightP = clamp(-r.top / (r.height - H), 0, 1);
    afterP = clamp(-(r.bottom - H) / (H * 0.8), 0, 1); // 0 while flying, 1 once past it
  }
  addEventListener('scroll', readScroll, { passive: true }); readScroll();

  // ---------- job cards caught in flight
  const catchEl = $('#catch');
  const cards = D.jobs.slice(0, 3).map(j => {
    const el = document.createElement('div'); el.className = 'jc';
    el.innerHTML = `<div class="fit">${j.fit}% fit</div><div class="t">${j.title}</div><div class="m">${j.co} · ${j.where}</div><div class="w">${j.why}</div><div class="ex">Example match</div>`;
    catchEl.appendChild(el); return el;
  });
  function layoutStillCards() { cards.forEach(c => { c.style.transform = ''; c.style.opacity = ''; }); }
  function clearStillCards() { }

  // ---------- pointer + star picking
  const mouse = { x: W / 2, y: H / 2, nx: 0, ny: 0, moved: false };
  const tip = $('#tip'); let hoverI = -1;
  addEventListener('pointermove', e => { mouse.x = e.clientX; mouse.y = e.clientY; mouse.nx = e.clientX / W * 2 - 1; mouse.ny = e.clientY / H * 2 - 1; mouse.moved = true; }, { passive: true });
  const proj = new THREE.Vector3();
  function starScreen(i, out) {
    proj.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).applyMatrix4(galaxy.matrixWorld).project(camera);
    out.x = (proj.x + 1) / 2 * W; out.y = (1 - proj.y) / 2 * H; out.z = proj.z; return out;
  }
  const sp = { x: 0, y: 0, z: 0 };
  function pickStar(x, y) {
    let best = 26 * 26, bi = -1;
    for (let i = 0; i < N; i++) {
      starScreen(i, sp); if (sp.z > 1 || sp.z < -1) continue;
      const dx = sp.x - x, dy = sp.y - y, d = dx * dx + dy * dy; if (d < best) { best = d; bi = i; }
    }
    return bi;
  }
  function inHero() { return scrollY < H * 0.6 && !document.body.classList.contains('dragging'); }
  const clock = '6:' + String(10 + (Date.now() / 60000 | 0) % 40).padStart(2, '0') + ' AM';
  canvas.addEventListener('click', e => {
    if (!inHero()) return;
    const i = pickStar(e.clientX, e.clientY); if (i < 0) return;
    dart = { i, until: performance.now() + 1100 };
    ping(starScreen(i, { x: 0, y: 0, z: 0 }));
    $('#hint').style.opacity = 0;
    if (still) { tip.style.opacity = 1; }
  });
  function ping(p) { const d = document.createElement('div'); d.className = 'ping'; d.style.left = p.x + 'px'; d.style.top = p.y + 'px'; document.body.appendChild(d); setTimeout(() => d.remove(), 1200); }

  // ---------- scout (spring-driven DOM overlay)
  const sc = { x: W * 0.72, y: H * 0.42, vx: 0, vy: 0, s: 1, rot: 0, flap: 0, mode: 'hero' };
  let dart = null, grab = null;
  const head3 = new THREE.Vector3(), nd = new THREE.Vector3();
  function screenTo3D(x, y, dist, out) {
    nd.set(x / W * 2 - 1, -(y / H) * 2 + 1, 0.5).unproject(camera).sub(camera.position).normalize();
    return out.copy(camera.position).addScaledVector(nd, dist);
  }

  // ---------- drag & drop + upload (prototype: file never leaves the page)
  const fileIn = $('#file'), ring = $('#dragRing'); let dragDepth = 0;
  document.querySelectorAll('[data-upload]').forEach(b => b.addEventListener('click', e => { e.preventDefault(); fileIn.click(); }));
  document.querySelectorAll('[data-sample]').forEach(b => b.addEventListener('click', e => { const r = b.getBoundingClientRect(); takeFile('sample-cv.pdf', r.left + r.width / 2, r.top); }));
  fileIn.addEventListener('change', () => { if (fileIn.files[0]) { const d = $('#dropzone').getBoundingClientRect(); const vis = d.top < H && d.bottom > 0; takeFile(fileIn.files[0].name, vis ? d.left + d.width / 2 : W / 2, vis ? d.top + d.height / 2 : H * 0.6); } fileIn.value = ''; });
  addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); C.mood(scoutIn, 'wow'); });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); C.mood(scoutIn, 'happy'); } });
  addEventListener('dragover', e => { e.preventDefault(); mouse.x = e.clientX; mouse.y = e.clientY; ring.style.transform = ''; ring.style.left = e.clientX + 'px'; ring.style.top = e.clientY + 'px'; });
  addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    const f = e.dataTransfer && e.dataTransfer.files[0]; takeFile(f ? f.name : 'your-cv.pdf', e.clientX, e.clientY);
  });
  function takeFile(name, x, y) {
    const safe = String(name).replace(/[<>&"]/g, '').slice(0, 40);
    $('#carry').innerHTML = `<div class="chip">${safe}</div>`;
    C.mood(scoutIn, 'wow');
    if (still) { showResult(safe); return; }
    grab = { x, y, t0: performance.now(), name: safe };
  }
  function showResult(name) {
    $('#resLabel').textContent = 'Got it · ' + name;
    $('#resCards').innerHTML = D.jobs.slice(0, 3).map(j => `<div class="jc"><div class="fit">${j.fit}% fit</div><div class="t">${j.title}</div><div class="m">${j.co} · ${j.where}</div><div class="w">${j.why}</div><div class="ex">Example match</div></div>`).join('');
    const dlg = $('#result'); if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  }
  $('#result').addEventListener('close', () => { C.mood(scoutIn, 'happy'); $('#carry').style.opacity = 0; grab = null; });

  // ---------- frame loop
  let raf = 0, last = performance.now(), time = 0, visible = true;
  const camPos = new THREE.Vector3(), look = new THREE.Vector3(), look2 = new THREE.Vector3(), heroPos = new THREE.Vector3(0, 22, 64);
  document.addEventListener('visibilitychange', () => { visible = !document.hidden; if (visible) start(); });

  function placeCamera(p, mx, my) {
    // hero pose → flight along the curve → wide "home" pose
    const t = p * p * (3 - 2 * p);
    curve.getPointAt(t, camPos);
    curve.getPointAt(Math.min(t + 0.06, 1), look);
    const toCentre = sstep(0.82, 1, p) + (1 - sstep(0, 0.08, p));
    look2.set(0, 0, 0); look.lerp(look2, Math.max(toCentre, 0.42));
    camPos.x += mx * 3.2 * (1 - sstep(0.05, 0.2, p)); camPos.y -= my * 2 * (1 - sstep(0.05, 0.2, p));
    camPos.applyMatrix4(galaxy.matrixWorld); look.applyMatrix4(galaxy.matrixWorld);
    camera.position.copy(camPos); camera.up.set(0, 1, 0);
    camera.lookAt(look);
    // slight banking on turns
    camera.rotateZ(Math.sin(p * Math.PI * 2) * 0.08 * sstep(0.05, 0.2, p) * (1 - sstep(0.8, 0.95, p)));
  }

  function frame(now) {
    raf = 0;
    if (!visible || still) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now; time += dt;
    // past the flight the sky becomes a backdrop: render at half rate
    const idle = afterP > 0.98 && !grab;
    raf = requestAnimationFrame(frame);
    if (idle && (Math.floor(now / 16.7) & 1)) return;

    sFlight += (flightP - sFlight) * Math.min(1, dt * 5);
    galaxy.rotation.y = time * 0.012;
    galaxy.updateMatrixWorld();
    const mxs = lerp(0, mouse.nx, 1), mys = mouse.ny;
    placeCamera(sFlight, mxs, mys);

    uniforms.uTime.value = time;
    uniforms.uProg.value = sFlight;
    uniforms.uFlight.value = sstep(0.02, 0.1, sFlight);
    veil.style.opacity = (afterP * 0.85).toFixed(3);

    // chapters + counter
    chapters.forEach(li => li.classList.toggle('on', sFlight >= +li.dataset.from && sFlight < +li.dataset.to && flightP > 0.005 && afterP < 0.4));
    countEl.textContent = Math.round(2700 * sstep(0.1, 0.64, sFlight)).toLocaleString('en-US');

    // hover label in hero
    if (inHero() && mouse.moved) {
      mouse.moved = false; hoverI = pickStar(mouse.x, mouse.y);
    } else if (!inHero()) hoverI = -1;
    if (hoverI >= 0) {
      starScreen(hoverI, sp);
      tip.innerHTML = `<b>${D.sites[hoverI % D.sites.length]}</b> · checked ${clock}`;
      tip.style.transform = `translate(${sp.x + 14}px,${sp.y - 30}px)`; tip.style.opacity = 1;
      uniforms.uHover.value.set(pos[hoverI * 3], pos[hoverI * 3 + 1], pos[hoverI * 3 + 2]); uniforms.uHoverOn.value += (1 - uniforms.uHoverOn.value) * 0.2;
    } else { tip.style.opacity = 0; uniforms.uHoverOn.value *= 0.85; }

    // pulse after a CV drop
    if (grab) { const k = (now - grab.t0) / 1000; uniforms.uPulse.value = k > 1.1 ? Math.max(0, 1 - (k - 1.1) / 2.2) : 0; uniforms.uPulseR.value = Math.max(0, (k - 1.1) * 26); }
    else uniforms.uPulse.value = 0;

    // --- scout target
    let tx, ty, ts = 1, look2d = { x: mouse.x, y: mouse.y };
    const hp = { x: W < 720 ? W * 0.74 : W * 0.7, y: W < 720 ? H * 0.2 : H * 0.36 };
    const inFlight = flightP > 0.01 && afterP < 0.35;
    if (grab) {
      const k = (now - grab.t0) / 1000;
      if (k < 0.7) { tx = grab.x; ty = grab.y - 40; ts = 1.1; look2d = grab; }
      else { $('#carry').style.opacity = 1; tx = W * 0.5 + Math.sin(k * 2) * 80; ty = lerp(grab.y - 40, -200, ease(clamp((k - 0.8) / 1.0, 0, 1))); ts = 0.9; look2d = { x: tx, y: -400 }; }
      if (k > 2.6 && !grab.shown) { grab.shown = true; showResult(grab.name); }
    } else if (document.body.classList.contains('dragging')) {
      tx = mouse.x + 70; ty = mouse.y - 70; ts = 1.1;
    } else if (dart && now < dart.until) {
      starScreen(dart.i, sp); tx = sp.x - 30; ty = sp.y - 30; ts = 0.8; look2d = sp;
    } else if (inFlight) {
      dart = null;
      // fly just ahead of the camera along the path
      const q = Math.min(sFlight + 0.03, 1), t = q * q * (3 - 2 * q);
      curve.getPointAt(t, head3); head3.applyMatrix4(galaxy.matrixWorld);
      tx = (W < 720 ? W * 0.62 : W * 0.56) + Math.sin(time * 0.9) * 26 + Math.sin(sFlight * 21) * 40;
      ty = H * 0.5 + Math.sin(time * 1.4) * 12 + Math.cos(sFlight * 17) * 28;
      catchT.forEach((ct, k) => { if (sFlight > ct - 0.03) chooseMatch(k); });
      const kNear = catchT.findIndex(ct => sFlight > ct - 0.03 && sFlight < ct + 0.02);
      if (kNear >= 0 && matchIdx[kNear] !== undefined) { starScreen(matchIdx[kNear], sp); look2d = sp; const w = sstep(ct0(kNear) - 0.03, ct0(kNear), sFlight); tx = lerp(tx, sp.x - 40, w * 0.85); ty = lerp(ty, sp.y - 30, w * 0.85); }
      ts = W < 720 ? 0.8 : 1.05;
      if (W < 720) ty = Math.min(ty, H * 0.46);
    } else if (afterP >= 0.35) {
      const dz = $('#dropzone').getBoundingClientRect();
      if (dz.top < H * 0.9 && dz.bottom > 0) { tx = dz.left + dz.width / 2; ty = dz.top + dz.height * 0.34 + Math.sin(time * 1.6) * 5; ts = 0.9; }
      else { tx = W - (W < 720 ? 56 : 90); ty = H - (W < 720 ? 70 : 100) + Math.sin(time * 1.6) * 4; ts = 0.6; }
    } else {
      tx = hp.x + Math.sin(time * 0.9) * 10 + mouse.nx * 18; ty = hp.y + Math.sin(time * 1.6) * 7 + mouse.ny * 12; ts = W < 720 ? 0.9 : 1.25;
    }
    const k = inFlight ? 60 : 34, c = inFlight ? 14 : 9;
    sc.vx += ((tx - sc.x) * k - sc.vx * c) * dt; sc.vy += ((ty - sc.y) * k - sc.vy * c) * dt;
    sc.x += sc.vx * dt; sc.y += sc.vy * dt; sc.s += (ts - sc.s) * Math.min(1, dt * 6);
    sc.rot += (clamp(sc.vx * 0.03, -22, 22) - sc.rot) * Math.min(1, dt * 8);
    const speed = Math.hypot(sc.vx, sc.vy);
    sc.flap += dt * (7 + Math.min(14, speed * 0.02));
    wing.setAttribute('transform', `rotate(${(Math.sin(sc.flap) * (14 + Math.min(10, speed * 0.01))).toFixed(1)} 19.5 33)`);
    scoutEl.style.transform = `translate3d(${sc.x.toFixed(1)}px,${sc.y.toFixed(1)}px,0) scale(${sc.s.toFixed(3)}) rotate(${sc.rot.toFixed(1)}deg)`;
    C.look(scoutIn, (look2d.x - sc.x) / 260, (look2d.y - sc.y) / 260);

    // trail follows the scout's tail in 3D
    screenTo3D(sc.x - 22 * sc.s, sc.y + 6 * sc.s, inFlight ? 8 : 14, tV);
    updateTrail(tV);
    trMat.uniforms.uOn.value += (((speed > 60 || inFlight) ? 1 : 0.35) - trMat.uniforms.uOn.value) * 0.06;

    // cards fly from their star to a calm stack on the right
    cards.forEach((el, i) => {
      const f = clamp((sFlight - catchT[i]) / 0.07, 0, 1), out = sstep(0.97, 1, sFlight) * 0 + afterP;
      if (f <= 0 || out > 0.5 || matchIdx[i] === undefined) { el.style.opacity = 0; return; }
      starScreen(matchIdx[i], sp);
      const sx = W < 720 ? 16 : W - 340 - clamp(W * 0.05, 16, 96), sy = W < 720 ? H * 0.56 : H * 0.15 + cards.slice(0, i).reduce((a, c) => a + c.offsetHeight + 14, 0);
      const e = ease(f);
      const x = lerp(sp.x, sx, e), y = lerp(sp.y, sy, e), s = lerp(0.15, W < 720 ? 0.92 - (2 - i) * 0.04 : 1, e);
      const nf = W < 720 && i < 2 ? clamp((sFlight - catchT[i + 1]) / 0.05, 0, 1) : 0;
      el.style.opacity = (Math.min(1, f * 3) * (1 - out * 2) * (1 - nf)).toFixed(3);
      el.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) scale(${s.toFixed(3)})`;
      el.style.zIndex = 10 + i;
    });

    renderer.render(scene, camera);
  }
  function start() { if (!raf && !still) { last = performance.now(); raf = requestAnimationFrame(frame); } }
  function renderOnce() {
    if (!ready) return;
    galaxy.rotation.y = 0.4; galaxy.updateMatrixWorld();
    uniforms.uFlight.value = 0; uniforms.uTime.value = 1.7;
    placeCamera(0, 0, 0); camera.position.y += 6; camera.lookAt(0, -3, 0);
    renderer.render(scene, camera);
    sc.x = W < 720 ? W * 0.74 : W * 0.7; sc.y = W < 720 ? H * 0.2 : H * 0.36;
    scoutEl.style.transform = `translate3d(${sc.x}px,${sc.y}px,0) scale(1.2)`;
  }

  // hidden hooks for the keyframe renderer
  window.__A = { dbg: () => JSON.stringify({ cam: camera.position.toArray(), look: look.toArray(), s: sFlight, f: flightP, fl: uniforms.uFlight.value }), setFlight: v => { flightP = v; sFlight = v; }, grab: () => takeFile('alex-morgan-cv.pdf', W * 0.5, H * 0.55) };

  ready = true;
  setStill(still);
})();
