/* Snidget landing: the night sky of job sites + the scout + "Send the scout" (real jobs from /api/public/try).
   No libraries: two tiny WebGL programs (3D star sky, 2D light particles) and a DOM scout.
   PC/phone care: pixel ratio capped at 1.5, half-rate when idle below the hero, paused when the tab is hidden,
   a "Pause motion" button, and a still version for prefers-reduced-motion. Design notes: design/cinema/RESEARCH.md */
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  var ease = function (t) { return 1 - Math.pow(1 - t, 3); };
  var sstep = function (a, b, v) { var t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  var nf = new Intl.NumberFormat('en-US');
  var seed = 7, rnd = function () { return (seed = (seed * 16807) % 2147483647) / 2147483647; };
  var gauss = function () { var u = 0; for (var i = 0; i < 4; i++) u += rnd(); return (u - 2) / 2; };

  // ---------- the Scout (concept 3). Swap the character here; keep the .ch-* hooks.
  var chN = 0;
  function charSVG() {
    var id = 'chg' + (++chN);
    return '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><defs>' +
      '<linearGradient id="' + id + '" x1="10" y1="58" x2="54" y2="8" gradientUnits="userSpaceOnUse"><stop stop-color="#7c5cff"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>' +
      '<linearGradient id="' + id + 'w" x1="0" y1="20" x2="20" y2="38" gradientUnits="userSpaceOnUse"><stop stop-color="#22d3ee"/><stop offset="1" stop-color="#7c5cff"/></linearGradient></defs>' +
      '<g transform="rotate(-8 32 34)"><g class="ch-wing"><path fill="url(#' + id + 'w)" d="M19.5 28C13 22 8 19.5 1 19.5c1.5 3.5 3.5 6 6 7.5-2 .3-3.5.8-5 1.8 4.5 6 10 9.4 17.5 10.2Z"/></g>' +
      '<path fill="url(#' + id + ')" d="M27 12h8.5v10a2.5 2.5 0 0 0 2.5 2.5h10V47a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7V19a7 7 0 0 1 7-7Z"/>' +
      '<path fill="#22d3ee" opacity=".85" d="M38.5 12 48 21.5h-7.5a2 2 0 0 1-2-2Z"/>' +
      '<g stroke="#fff" stroke-opacity=".38" stroke-width="1.6" stroke-linecap="round"><path d="M25 46.5h9"/><path d="M25 50h14"/><path d="M25 17.5h6"/></g>' +
      '<g class="ch-eyes" style="transform-origin:36.5px 30px"><circle cx="31.5" cy="30" r="4" fill="#fff"/><circle cx="41.5" cy="30" r="4" fill="#fff"/>' +
      '<circle class="ch-pupil" cx="31.5" cy="30" r="2.1" fill="#0b0d1a"/><circle class="ch-pupil" cx="41.5" cy="30" r="2.1" fill="#0b0d1a"/></g>' +
      '<path class="ch-mouth" fill="#0b0d1a" d="M31 38.5q5.5 6 11 0q-5.5 3-11 0Z"/></g></svg>';
  }
  var MOUTH = { happy: 'M31 38.5q5.5 6 11 0q-5.5 3-11 0Z', wow: 'M34.6 39.6a2 2.4 0 1 0 4 0a2 2.4 0 1 0 -4 0Z', proud: 'M30 37.8q6.5 8 13 0q-6.5 2.6-13 0Z' };
  function mood(root, m) { var p = root.querySelector('.ch-mouth'); if (p) p.setAttribute('d', MOUTH[m] || MOUTH.happy); }
  function look(root, dx, dy) {
    var px = clamp(dx, -1, 1) * 1.5, py = clamp(dy, -1, 1) * 1.4;
    root.querySelectorAll('.ch-pupil').forEach(function (p) { p.setAttribute('transform', 'translate(' + px.toFixed(2) + ' ' + py.toFixed(2) + ')'); });
  }
  function blink(root) { var e = root.querySelector('.ch-eyes'); if (e && e.animate && !still) e.animate([{ transform: 'scaleY(1)' }, { transform: 'scaleY(.1)' }, { transform: 'scaleY(1)' }], { duration: 160 }); }
  document.querySelectorAll('[data-char]').forEach(function (el) {
    el.innerHTML = charSVG();
    (function loop() { setTimeout(function () { blink(el); loop(); }, 2200 + Math.random() * 3400); })();
  });
  var scoutEl = $('#scout'), scoutIn = scoutEl.querySelector('.scout-in'), wing = scoutIn.querySelector('.ch-wing');

  // ---------- motion preference (+ a visible pause control, WCAG 2.2.2)
  var mq = matchMedia('(prefers-reduced-motion: reduce)'), motionBtn = $('#motion');
  var paused = false; try { paused = localStorage.getItem('sn-motion') === 'off'; } catch (e) { /* private mode */ }
  var still = mq.matches || paused;
  function setStill(v, save) {
    still = v; document.documentElement.classList.toggle('still', v);
    motionBtn.textContent = v ? 'Play motion' : 'Pause motion'; motionBtn.setAttribute('aria-pressed', String(v));
    if (save) try { localStorage.setItem('sn-motion', v ? 'off' : 'on'); } catch (e) { /* ignore */ }
    if (v) { snapParticles(); renderOnce(); placeStillScout(); } else { scoutEl.style.position = ''; start(); }
  }
  motionBtn.addEventListener('click', function () { setStill(!still, true); });
  if (mq.addEventListener) mq.addEventListener('change', function (e) { setStill(e.matches || paused, false); });

  // ---------- WebGL (optional: the page works fully without it)
  var cv = $('#sky'), gl = null;
  try { gl = cv.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
  if (!gl) { cv.style.display = 'none'; var noSky = $('#hint'); if (noSky) noSky.style.display = 'none'; } // no lights to tap
  var PR = Math.min(window.devicePixelRatio || 1, 1.5);
  var W = innerWidth, H = innerHeight, small = W < 860;

  function shader(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  function program(vs, fs) { var p = gl.createProgram(); gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); return p; }

  // 1) the sky: ~2,700 job sites as stars in a slow spiral, real 3D
  var NS = 2700, spos = new Float32Array(NS * 3), sattr = new Float32Array(NS * 3); // size, phase, mix
  for (var i = 0; i < NS; i++) {
    var arm = i % 3, r = 3 + Math.pow(rnd(), 0.75) * 46;
    var a = arm * Math.PI * 2 / 3 + r * 0.16 + gauss() * (0.22 + 6 / (r + 4));
    spos[i * 3] = Math.cos(a) * r + gauss() * 1.4; spos[i * 3 + 1] = gauss() * (1.6 * (1 - r / 60) + 0.25); spos[i * 3 + 2] = Math.sin(a) * r + gauss() * 1.4;
    sattr[i * 3] = 0.7 + Math.pow(rnd(), 3) * 2.6; sattr[i * 3 + 1] = rnd(); sattr[i * 3 + 2] = clamp(r / 42 + gauss() * 0.25, 0, 1) + (rnd() < 0.12 ? 2 : 0);
  }
  var sProg, sLoc = {}, pProg, pLoc = {}, sBuf, aBuf, pBuf;
  var NP = small ? 1700 : 3200, NT = 110, PSTRIDE = 5;
  var pdata = new Float32Array((NP + NT) * PSTRIDE), pvel = new Float32Array(NP * 2), ptgt = new Float32Array(NP * 2), palpha = new Float32Array(NP), pper = new Float32Array(NP);
  for (i = 0; i < NP; i++) { pdata[i * PSTRIDE] = rnd() * W; pdata[i * PSTRIDE + 1] = rnd() * H; pdata[i * PSTRIDE + 3] = rnd(); pper[i] = rnd(); }
  if (gl) {
    sProg = program(
      'attribute vec3 p; attribute vec3 a; uniform mat4 uPV; uniform float uRot, uTime, uPR, uHoverOn, uPulse, uPulseR, uH; uniform vec3 uHover;' +
      'varying vec3 vC; varying float vA;' +
      'void main(){ float c=cos(uRot), s=sin(uRot); vec3 q=vec3(c*p.x+s*p.z, p.y, -s*p.x+c*p.z);' +
      ' vec4 cp=uPV*vec4(q,1.); float tw=.72+.28*sin(uTime*1.1+a.y*6.283);' +
      ' float hov=uHoverOn*exp(-pow(distance(p,uHover)*1.8,2.)); float pul=uPulse*exp(-pow((length(p.xz)-uPulseR)*.35,2.));' +
      ' float m=fract(a.z); vec3 col=mix(vec3(.486,.361,1.),vec3(.133,.827,.933),m); col=mix(col,vec3(.87,.9,1.),step(1.5,a.z)*.7);' +
      ' vC=col*(.7+pul*.9)+vec3(.6,.9,1.)*(hov+pul*.5); vA=tw;' +
      ' gl_PointSize=min(a.x*tw*(1.+hov*2.4+pul*1.3)*uPR*uH*.21/cp.w, 64.); gl_Position=cp; }',
      'precision mediump float; varying vec3 vC; varying float vA;' +
      'void main(){ float d=length(gl_PointCoord-.5); float core=smoothstep(.16,.0,d); float halo=exp(-d*d*22.)*.55; float k=(core+halo)*vA; gl_FragColor=vec4(vC*(core*1.25+halo)*vA, k); }');
    ['p', 'a'].forEach(function (n) { sLoc[n] = gl.getAttribLocation(sProg, n); });
    ['uPV', 'uRot', 'uTime', 'uPR', 'uHoverOn', 'uPulse', 'uPulseR', 'uHover', 'uH'].forEach(function (n) { sLoc[n] = gl.getUniformLocation(sProg, n); });
    sBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, sBuf); gl.bufferData(gl.ARRAY_BUFFER, spos, gl.STATIC_DRAW);
    aBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, aBuf); gl.bufferData(gl.ARRAY_BUFFER, sattr, gl.STATIC_DRAW);

    // 2) light particles in screen space: the words, the outlines, the scout's trail
    pProg = program(
      'attribute vec4 a; attribute float b; uniform vec2 uRes; uniform float uPR, uTime;' +
      'varying vec3 vC; varying float vA;' +
      'void main(){ vec2 p=a.xy; gl_Position=vec4(p.x/uRes.x*2.-1., 1.-p.y/uRes.y*2., 0., 1.);' +
      ' float sp=clamp(a.z/1100.,0.,1.); float tw=.8+.2*sin(uTime*2.2+a.w*60.);' +
      ' gl_PointSize=(1.9+a.w*1.7+sp*1.2)*uPR;' +
      ' float g=clamp((p.x/uRes.x-.45)*1.3+(1.-p.y/uRes.y)*.75-.2+(a.w-.5)*.25,0.,1.);' +
      ' vC=mix(mix(vec3(.55,.42,1.),vec3(.2,.86,.96),g),vec3(.92,.96,1.),sp*.55); vA=b*tw; }',
      'precision mediump float; varying vec3 vC; varying float vA;' +
      'void main(){ float d=length(gl_PointCoord-.5); float k=smoothstep(.5,.05,d); gl_FragColor=vec4(vC*k*vA*1.35, k*vA); }');
    pLoc.a = gl.getAttribLocation(pProg, 'a'); pLoc.b = gl.getAttribLocation(pProg, 'b');
    ['uRes', 'uPR', 'uTime'].forEach(function (n) { pLoc[n] = gl.getUniformLocation(pProg, n); });
    pBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pBuf); gl.bufferData(gl.ARRAY_BUFFER, pdata.byteLength, gl.DYNAMIC_DRAW);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
  }

  // ---------- camera (tiny mat4 helpers, column-major)
  function persp(fovy, asp, n, f) { var t = 1 / Math.tan(fovy / 2), nf2 = 1 / (n - f); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) * nf2, -1, 0, 0, 2 * f * n * nf2, 0]; }
  function lookAt(e, c) {
    var zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], zl = Math.hypot(zx, zy, zz); zx /= zl; zy /= zl; zz /= zl;
    var xx = zz, xy = 0, xz = -zx, xl = Math.hypot(xx, xz) || 1; xx /= xl; xz /= xl; // up = (0,1,0)
    var yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return [xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0, -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1];
  }
  function mul(a, b) { var o = new Array(16); for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) { var s = 0; for (var k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; }
  var PV = null, rot = 0;
  function camera(sp, mx, my) {
    var ang = 0.25 + sp * 1.9, dist = lerp(64, 30, sstep(0, 0.45, sp)) + sstep(0.55, 1, sp) * 26, h = lerp(22, 5, sstep(0, 0.45, sp)) + sstep(0.55, 1, sp) * 14;
    var e = [Math.sin(ang) * dist + mx * 3.2, h - my * 2, Math.cos(ang) * dist];
    PV = mul(persp(small ? 1.2 : 0.96, W / H, 0.1, 800), lookAt(e, [0, -1.5 + sp * 2, 0]));
  }
  function project(i, out) { // star i → screen
    var c = Math.cos(rot), s = Math.sin(rot), x = spos[i * 3], y = spos[i * 3 + 1], z = spos[i * 3 + 2];
    var qx = c * x + s * z, qz = -s * x + c * z;
    var cx = PV[0] * qx + PV[4] * y + PV[8] * qz + PV[12], cy = PV[1] * qx + PV[5] * y + PV[9] * qz + PV[13], cw = PV[3] * qx + PV[7] * y + PV[11] * qz + PV[15];
    if (cw <= 0.1) { out.ok = false; return out; }
    out.x = (cx / cw + 1) / 2 * W; out.y = (1 - cy / cw) / 2 * H; out.ok = true; return out;
  }

  // ---------- word shapes (sampled from an offscreen canvas)
  var off = document.createElement('canvas'), ox = off.getContext('2d', { willReadFrequently: true }), cache = {};
  // Word shapes made before the brand font (Sora) finished loading used a fallback font: forget them once it's ready.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { for (var k in cache) delete cache[k]; });
  function wordRegion() { return small ? { x: 16, y: 84, w: W - 32, h: H * 0.28 } : { x: W * 0.55, y: H * 0.24, w: W * 0.39, h: H * 0.46 }; }
  function textShape(str) {
    var r = wordRegion(), key = str + '|' + W + 'x' + H; if (cache[key]) return cache[key];
    var s = 0.5, cw = Math.max(8, Math.round(r.w * s)), ch = Math.max(8, Math.round(r.h * s)), font = getComputedStyle(document.body).fontFamily;
    off.width = cw; off.height = ch; ox.clearRect(0, 0, cw, ch);
    var words = str.split(' '), lines = [str], fs = ch * 0.62;
    var setF = function () { ox.font = '800 ' + fs + 'px ' + font; };
    setF();
    if (ox.measureText(str).width > cw * 0.96 && words.length > 1) { var k = Math.ceil(words.length / 2); lines = [words.slice(0, k).join(' '), words.slice(k).join(' ')]; }
    var widest = function () { return Math.max.apply(null, lines.map(function (l) { return ox.measureText(l).width; })); };
    while (widest() > cw * 0.96 && fs > 8) { fs *= 0.92; setF(); }
    fs = Math.min(fs, ch / (lines.length * 1.05)); setF();
    ox.fillStyle = '#fff'; ox.textAlign = 'center'; ox.textBaseline = 'middle';
    lines.forEach(function (l, n) { ox.fillText(l, cw / 2, ch / 2 + (n - (lines.length - 1) / 2) * fs * 1.02); });
    var d = ox.getImageData(0, 0, cw, ch).data, pts = [];
    for (var y = 0; y < ch; y++) for (var x = 0; x < cw; x++) if (d[(y * cw + x) * 4 + 3] > 140) pts.push(x / s + r.x, y / s + r.y);
    var out = new Float32Array(NP * 2), M = pts.length / 2;
    for (var i2 = 0; i2 < NP; i2++) { var j = M ? (rnd() * M) | 0 : 0; out[i2 * 2] = (pts[j * 2] || W / 2) + (rnd() - 0.5) * 1.2; out[i2 * 2 + 1] = (pts[j * 2 + 1] || H / 2) + (rnd() - 0.5) * 1.2; }
    cache[key] = out; return out;
  }

  // ---------- state
  var EXAMPLES = ['Data analyst', 'Nurse', 'Electrician', 'Accountant', 'Product designer', 'Teacher'];
  var exI = 0, exT = 0, typed = '', flow = null, shape = null, shapeAnchor = true, results = null, outlineOn = false;
  var q = $('#q'), whereEl = $('#where'), go = $('#go'), catchEl = $('#catch'), hud = $('#hud'), hero = $('.hero');
  function heroTop() { return hero.getBoundingClientRect().top; }
  function setWord(str) { shape = textShape(str); shapeAnchor = true; outlineOn = false; for (var i = 0; i < NP; i++) palpha[i] = 0.55 + 0.45 * pdata[i * PSTRIDE + 3]; if (still) { snapParticles(); renderOnce(); } }
  function showExample() { var ex = EXAMPLES[exI % EXAMPLES.length]; q.placeholder = ex; setWord(ex); }

  var qt = 0;
  q.addEventListener('input', function () {
    clearTimeout(qt); qt = setTimeout(function () {
      typed = q.value.replace(/\s+/g, ' ').trim().slice(0, 28);
      if (flow && flow.phase !== 'done') return;
      if (typed) { exT = 1e9; setWord(typed); } else { exT = 0; showExample(); }
    }, 60);
  });

  // ---------- "Send the scout": real jobs from our live list
  $('#ask').addEventListener('submit', function (e) {
    e.preventDefault(); clearTimeout(qt);
    var text = (q.value.replace(/\s+/g, ' ').trim() || q.placeholder).slice(0, 60);
    if (!q.value.trim()) q.value = text;
    send(text, whereEl.value);
  });
  function send(text, where) {
    if (flow && flow.phase !== 'done') return;
    catchEl.textContent = ''; catchEl.classList.remove('on'); results = null; outlineOn = false; say('Searching…');
    hud.textContent = ''; $('#hint').style.opacity = 0;
    go.disabled = true; mood(scoutIn, 'wow');
    flow = { t0: performance.now(), phase: 'gather', text: text, where: where, data: null, err: null };
    setWord(text.slice(0, 28));
    var ctl = window.AbortController ? new AbortController() : null, timer = setTimeout(function () { if (ctl) ctl.abort(); }, 9000);
    fetch('/api/public/try?q=' + encodeURIComponent(text) + (where ? '&where=' + encodeURIComponent(where) : ''), { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { if (!r.ok) { var er = new Error((j && j.error) || ''); er.status = r.status; throw er; } return j; }); })
      .then(function (d) { flow.data = d; }, function (er) { flow.err = er; })
      .then(function () { clearTimeout(timer); if (still) land(); });
    if (still) hud.textContent = 'Checking today\'s jobs…';
  }
  var SRC = ['Greenhouse boards', 'Lever boards', 'Ashby boards', 'Workable boards', 'SmartRecruiters', 'USAJobs', 'Remotive', 'We Work Remotely', 'Hacker News jobs', 'Remote OK'];
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function ago(iso) { var d = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 86400000)); return d === 0 ? 'posted today' : d === 1 ? 'posted yesterday' : 'posted ' + d + ' days ago'; }
  function land() {
    flow.phase = 'done'; go.disabled = false; hud.textContent = '';
    var d = flow.data, box = catchEl;
    box.textContent = '';
    var head = el('div', 'catch-head');
    if (!d) {
      var st = flow.err && flow.err.status;
      var errText = st === 429 && flow.err.message ? flow.err.message : 'Something broke on my side. Please try again in a minute.';
      head.appendChild(el('p', 'catch-msg', errText)); say(errText);
      var row = el('div', 'catch-cta'), again = el('button', 'again', 'Try again'); again.type = 'button';
      again.addEventListener('click', function () { send(flow.text, flow.where); });
      row.appendChild(again); head.appendChild(row); box.appendChild(head);
      mood(scoutIn, 'happy'); setWord(flow.text.slice(0, 28));
    } else {
      if (d.count > 0) {
        var c = el('div', 'count'), b = el('b', null, '0'); b.setAttribute('aria-hidden', 'true');
        c.appendChild(el('span', 'sr', nf.format(d.count) + ' ')); c.appendChild(b); c.appendChild(el('span', null, (d.query || flow.text) + ' job' + (d.count === 1 ? '' : 's') + ' posted in the ' + d.windowLabel + (d.where ? ' · ' + d.where : '') + ' · ' + nf.format(d.companies) + (d.companies === 1 ? ' company' : ' companies')));
        head.appendChild(c); countUp(b, d.count);
      }
      // The count line already says it for 10+ jobs; the message adds something only for small and zero counts.
      if (!(d.count >= 10)) head.appendChild(el('p', 'catch-msg', d.message || ''));
      box.appendChild(head);
      var ul = el('ul', 'jobs');
      (d.examples || []).slice(0, 3).forEach(function (j) {
        var li = el('li', 'job'), url = /^https?:\/\//.test(j.url || '') ? j.url : null;
        var a = el(url ? 'a' : 'span', null, j.title); if (url) { a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; }
        li.appendChild(a); if (j.company) li.appendChild(el('div', 'co', j.company));
        li.appendChild(el('div', 'meta', [j.location || (j.workMode === 'remote' ? 'Remote' : ''), ago(j.postedAt), 'via ' + j.source].filter(Boolean).join(' · ')));
        ul.appendChild(li);
      });
      if (ul.children.length) box.appendChild(ul);
      if (!d.count) {
        var chips = el('div', 'chips');
        ['Data analyst', 'Nurse', 'Software engineer', 'Accountant'].forEach(function (t) { var bt = el('button', null, t); bt.type = 'button'; bt.addEventListener('click', function () { q.value = t; send(t, whereEl.value); }); chips.appendChild(bt); });
        box.appendChild(chips);
      }
      box.appendChild(el('p', 'catch-note', 'Real jobs from my live list. Sign up and I match them to your CV and tell you why each one fits.'));
      var cta = el('div', 'catch-cta'), ca = el('a', 'btn', 'Find my matches free'); ca.href = '/app';
      var ag = el('button', 'again', 'Try another'); ag.type = 'button';
      ag.addEventListener('click', function () { catchEl.textContent = ''; catchEl.classList.remove('on'); results = null; outlineOn = false; q.value = ''; typed = ''; exT = 0; showExample(); q.focus(); });
      cta.appendChild(ca); cta.appendChild(ag); box.appendChild(cta);
      results = [].slice.call(box.querySelectorAll('.job'));
      say((d.message || '') + (results.length ? ' ' + results.length + (results.length === 1 ? ' example' : ' examples') + ' below.' : ''));
      mood(scoutIn, d.count ? 'proud' : 'happy'); setTimeout(function () { mood(scoutIn, 'happy'); }, 1800);
      if (results.length && gl && !small) { outlineOn = true; shapeAnchor = false; for (var i = 0; i < NP; i++) palpha[i] = pper[i] < 0.55 ? 1 : 0.0; } else setWord(flow.text.slice(0, 28));
    }
    requestAnimationFrame(function () {
      box.classList.add('on');
      [].slice.call(box.querySelectorAll('.job')).forEach(function (li, k) { setTimeout(function () { li.classList.add('on'); }, still ? 0 : 200 + k * 140); });
    });
    if (small) setTimeout(function () { box.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' }); }, still ? 0 : 250);
    if (still) { snapParticles(); renderOnce(); }
  }
  // One calm announcement for screen readers (the result box itself is not a live region: the count-up is noise).
  var sayEl = $('#catchSay');
  function say(t) { if (!sayEl) return; sayEl.textContent = ''; setTimeout(function () { sayEl.textContent = t; }, 60); }
  function countUp(b, to) {
    if (still || to < 2) { b.textContent = nf.format(to); return; }
    var t0 = performance.now(); (function step(t) { var k = Math.min(1, (t - t0) / 900); b.textContent = nf.format(Math.round(to * ease(k))); if (k < 1) requestAnimationFrame(step); })(t0);
  }
  function outlineTargets() { // particles trace the real job cards, live (so they follow scrolling)
    var rs = results.map(function (r) { return r.getBoundingClientRect(); });
    for (var i = 0; i < NP; i++) {
      if (pper[i] >= 0.55) { ptgt[i * 2] = pdata[i * PSTRIDE]; ptgt[i * 2 + 1] = pdata[i * PSTRIDE + 1]; continue; }
      var r = rs[i % rs.length], u = (pper[i] * 13.7) % 1, per = 2 * (r.width + r.height), d = u * per, x, y;
      if (d < r.width) { x = r.left + d; y = r.top; } else if ((d -= r.width) < r.height) { x = r.right; y = r.top + d; }
      else if ((d -= r.height) < r.width) { x = r.right - d; y = r.bottom; } else { d -= r.width; x = r.left; y = r.bottom - d; }
      ptgt[i * 2] = x; ptgt[i * 2 + 1] = y;
    }
  }

  // ---------- live numbers (/api/public/stats); the page keeps its static text if this fails
  fetch('/api/public/stats', { headers: { Accept: 'application/json' } }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d) return;
    document.querySelectorAll('[data-stat]').forEach(function (b) { var v = d[b.getAttribute('data-stat')]; if (typeof v === 'number') countUp(b, v); });
    if (typeof d.jobsCheckedToday === 'number' && d.jobsCheckedToday > 0) $('#liveLine').textContent = nf.format(d.jobsCheckedToday) + ' jobs checked in the last 24 hours';
  }).catch(function () { /* keep defaults */ });
  document.querySelectorAll('[data-stat]').forEach(function (b) { b.textContent = '…'; });

  // ---------- pointer, stars, clicks
  var mouse = { x: -9999, y: -9999, nx: 0, ny: 0, on: false, moved: false };
  addEventListener('pointermove', function (e) { mouse.x = e.clientX; mouse.y = e.clientY; mouse.nx = e.clientX / W * 2 - 1; mouse.ny = e.clientY / H * 2 - 1; mouse.on = true; mouse.moved = true; }, { passive: true });
  document.addEventListener('pointerleave', function () { mouse.on = false; });
  var tip = $('#tip'), hoverI = -1, hoverOn = 0, dart = null, sp = { x: 0, y: 0, ok: false };
  function pick(x, y) { if (!PV) return -1; var best = 24 * 24, bi = -1; for (var i = 0; i < NS; i++) { project(i, sp); if (!sp.ok) continue; var dx = sp.x - x, dy = sp.y - y, d = dx * dx + dy * dy; if (d < best) { best = d; bi = i; } } return bi; }
  var inHero = function () { return scrollY < H * 0.55; };
  cv.addEventListener('click', function (e) {
    if (!inHero() || (flow && flow.phase !== 'done')) return;
    var i = pick(e.clientX, e.clientY); if (i < 0) return;
    dart = { i: i, until: performance.now() + 1100 }; project(i, sp);
    var p = document.createElement('div'); p.className = 'ping'; p.style.left = sp.x + 'px'; p.style.top = sp.y + 'px'; document.body.appendChild(p); setTimeout(function () { p.remove(); }, 1200);
    $('#hint').style.opacity = 0;
  });
  var checked = (function () { var d = new Date(); return 'checked today'; })();

  // ---------- drag a CV onto the page → sign up (the upload itself happens in the app)
  var depth = 0, grab = null;
  addEventListener('dragenter', function (e) { if (!e.dataTransfer || [].indexOf.call(e.dataTransfer.types || [], 'Files') < 0) return; e.preventDefault(); depth++; document.body.classList.add('dragging'); mood(scoutIn, 'wow'); });
  addEventListener('dragleave', function () { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); mood(scoutIn, 'happy'); } });
  addEventListener('dragover', function (e) { e.preventDefault(); mouse.x = e.clientX; mouse.y = e.clientY; });
  addEventListener('drop', function (e) {
    e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0], carry = $('#carry');
    carry.textContent = ''; carry.appendChild(el('span', null, f ? String(f.name).slice(0, 36) : 'your CV'));
    grab = { x: e.clientX, y: e.clientY, t0: performance.now() };
    setTimeout(function () { location.href = '/login?next=' + encodeURIComponent('/app'); }, still ? 200 : 1500);
  });

  // ---------- reveals
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { es.forEach(function (x) { if (x.isIntersecting) { x.target.classList.add('in'); io.unobserve(x.target); } }); }, { threshold: 0.15 });
    document.querySelectorAll('.reveal').forEach(function (x) { io.observe(x); });
  } else document.querySelectorAll('.reveal').forEach(function (x) { x.classList.add('in'); });

  // ---------- simulation + drawing
  var sc = { x: W * 0.7, y: H * 0.3, vx: 0, vy: 0, s: 1, rot: 0, flap: 0 }, trailN = 0, trailHead = 0, time = 0, sScroll = 0, pulse = 0, pulseR = 0;
  var trail = new Float32Array(NT * 3); // x, y, age
  function heroHome() { var r = wordRegion(); return small ? { x: W * 0.78, y: r.y + 10 } : { x: r.x + r.w * 0.12, y: r.y - 26 }; }
  function snapParticles() {
    if (!shape) return;
    var dy = shapeAnchor ? heroTop() : 0;
    if (outlineOn && results) outlineTargets();
    for (var i = 0; i < NP; i++) {
      var o = i * PSTRIDE;
      pdata[o] = outlineOn ? ptgt[i * 2] : shape[i * 2]; pdata[o + 1] = outlineOn ? ptgt[i * 2 + 1] : shape[i * 2 + 1] + dy; pdata[o + 2] = 0; pdata[o + 4] = palpha[i] * (outlineOn ? 1 : 0.9);
    }
    for (i = 0; i < NT; i++) pdata[(NP + i) * PSTRIDE + 4] = 0;
  }
  function stepParticles(dt, gathering, scatter) {
    var dy = shapeAnchor ? heroTop() : 0, K = scatter ? 1.2 : 30, damp = Math.exp(-dt * (scatter ? 1.4 : 7.5)), R = small ? 70 : 100, R2 = R * R, F = 5200;
    if (outlineOn && results) outlineTargets();
    for (var i = 0; i < NP; i++) {
      var o = i * PSTRIDE, x = pdata[o], y = pdata[o + 1], tx, ty;
      if (gathering) { var ang = pper[i] * 6.283 + time * 3, rr = 18 + pper[i] * 26; tx = sc.x + Math.cos(ang) * rr; ty = sc.y + Math.sin(ang) * rr; }
      else if (outlineOn) { tx = ptgt[i * 2]; ty = ptgt[i * 2 + 1]; }
      else { tx = shape[i * 2]; ty = shape[i * 2 + 1] + dy; }
      var k = K * (0.7 + pdata[o + 3] * 0.6), ax = (tx - x) * k, ay = (ty - y) * k;
      if (mouse.on && !gathering) { var dx = x - mouse.x, dyy = y - mouse.y, d2 = dx * dx + dyy * dyy; if (d2 < R2 && d2 > 1) { var dd = Math.sqrt(d2), f = (1 - dd / R) * F; ax += dx / dd * f; ay += dyy / dd * f; } }
      var vx = (pvel[i * 2] + ax * dt) * damp, vy = (pvel[i * 2 + 1] + ay * dt) * damp; pvel[i * 2] = vx; pvel[i * 2 + 1] = vy;
      pdata[o] = x + vx * dt; pdata[o + 1] = y + vy * dt; pdata[o + 2] = Math.sqrt(vx * vx + vy * vy);
      var ta = gathering ? 1 : palpha[i]; pdata[o + 4] += (ta - pdata[o + 4]) * Math.min(1, dt * 3);
    }
  }
  function scatterParticles() { for (var i = 0; i < NP; i++) { var a = rnd() * 6.283, s = 600 + rnd() * 1400; pvel[i * 2] = Math.cos(a) * s; pvel[i * 2 + 1] = Math.sin(a) * s; palpha[i] = 0.35; } }

  function draw(particlesOn) {
    if (!gl) return;
    gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0.02, 0.024, 0.04, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(sProg);
    gl.uniformMatrix4fv(sLoc.uPV, false, new Float32Array(PV)); gl.uniform1f(sLoc.uRot, rot); gl.uniform1f(sLoc.uTime, time); gl.uniform1f(sLoc.uPR, PR); gl.uniform1f(sLoc.uH, H);
    gl.uniform1f(sLoc.uHoverOn, hoverOn); gl.uniform1f(sLoc.uPulse, pulse); gl.uniform1f(sLoc.uPulseR, pulseR);
    if (hoverI >= 0) gl.uniform3f(sLoc.uHover, spos[hoverI * 3], spos[hoverI * 3 + 1], spos[hoverI * 3 + 2]);
    gl.bindBuffer(gl.ARRAY_BUFFER, sBuf); gl.enableVertexAttribArray(sLoc.p); gl.vertexAttribPointer(sLoc.p, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, aBuf); gl.enableVertexAttribArray(sLoc.a); gl.vertexAttribPointer(sLoc.a, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.POINTS, 0, NS);
    gl.disableVertexAttribArray(sLoc.p); gl.disableVertexAttribArray(sLoc.a);
    if (!particlesOn) return;
    gl.useProgram(pProg); gl.uniform2f(pLoc.uRes, W, H); gl.uniform1f(pLoc.uPR, PR); gl.uniform1f(pLoc.uTime, time);
    gl.bindBuffer(gl.ARRAY_BUFFER, pBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, pdata);
    gl.enableVertexAttribArray(pLoc.a); gl.enableVertexAttribArray(pLoc.b);
    gl.vertexAttribPointer(pLoc.a, 4, gl.FLOAT, false, PSTRIDE * 4, 0); gl.vertexAttribPointer(pLoc.b, 1, gl.FLOAT, false, PSTRIDE * 4, 16);
    gl.drawArrays(gl.POINTS, 0, NP + NT);
    gl.disableVertexAttribArray(pLoc.a); gl.disableVertexAttribArray(pLoc.b);
  }
  function renderOnce() { if (!gl) return; rot = 0.4; camera(0, 0, 0); draw(true); }
  function placeStillScout() { var p = heroHome(); scoutEl.style.position = 'absolute'; scoutEl.style.transform = 'translate3d(' + p.x + 'px,' + (p.y + scrollY + heroTop()) + 'px,0) scale(1.1)'; look(scoutIn, -0.4, 0.3); }

  var raf = 0, last = 0, visible = !document.hidden, frameN = 0;
  document.addEventListener('visibilitychange', function () { visible = !document.hidden; if (visible) start(); });
  var veil = $('#veil'), docH = 1;
  function frame(now) {
    raf = 0; if (!visible || still) return;
    raf = requestAnimationFrame(frame);
    if (now - last < 15) return; // about 60 fps at most: 120/144/165 Hz screens would do 2-3x the GPU work for nothing
    var dt = Math.min(0.033, (now - last) / 1000 || 0.016); last = now;
    var heroVis = heroTop() > -H * 0.9, busy = (flow && flow.phase !== 'done') || grab || dart || document.body.classList.contains('dragging');
    if (!heroVis && !busy && (++frameN & 1)) return; // backdrop only: half rate
    if (!heroVis && !busy) dt *= 2;
    time += dt;

    // camera flies gently as the page scrolls
    var spT = clamp(scrollY / docH, 0, 1); sScroll += (spT - sScroll) * Math.min(1, dt * 3);
    rot = time * 0.012; camera(sScroll, mouse.nx * (heroVis ? 1 : 0.3), mouse.ny * (heroVis ? 1 : 0.3));
    veil.style.opacity = (sstep(H * 0.5, H * 1.3, scrollY) * 0.72).toFixed(3);

    // idle: the light spells example job titles; typing replaces them
    if (!typed && (!flow || flow.phase === 'done') && !results) { exT += dt; if (exT > 3.6) { exT = 0; exI++; showExample(); } }

    // the "Send the scout" flight
    var gathering = false, scatter = false, k = 0;
    if (flow && flow.phase !== 'done') {
      k = (now - flow.t0) / 1000;
      if (k < 0.55) { gathering = true; flow.phase = 'gather'; }
      else if (flow.phase === 'gather') { flow.phase = 'away'; scatterParticles(); pulse = 1; pulseR = 0; }
      if (flow.phase === 'away') {
        scatter = true; pulseR = (k - 0.55) * 30; pulse = Math.max(0, 1 - (k - 0.55) / 2.6);
        hud.textContent = 'Checking today\'s jobs… → ' + SRC[Math.floor(k * 6) % SRC.length];
        if ((flow.data || flow.err) && k > 2.1) { flow.phase = 'back'; flow.tb = now; sc.x = -120; sc.y = H * 0.36; sc.vx = 900; sc.vy = 0; }
      }
      if (flow.phase === 'back' && (now - flow.tb) / 1000 > 0.55) land();
    } else if (pulse > 0) { pulse = Math.max(0, pulse - dt * 0.6); }

    // star hover (hero only)
    if (inHero() && mouse.moved && !busy) { mouse.moved = false; hoverI = pick(mouse.x, mouse.y); }
    else if (!inHero()) hoverI = -1;
    if (hoverI >= 0) {
      project(hoverI, sp); tip.textContent = ''; var bb = el('b', null, SRC[hoverI % SRC.length]); tip.appendChild(bb); tip.appendChild(document.createTextNode(' · one of ~2,700 · ' + checked));
      tip.style.transform = 'translate(' + (sp.x + 14) + 'px,' + (sp.y - 32) + 'px)'; tip.style.opacity = 1; hoverOn += (1 - hoverOn) * 0.2;
    } else { tip.style.opacity = 0; hoverOn *= 0.85; }

    // scout target
    var tx, ty, ts = 1, lk = { x: mouse.x, y: mouse.y }, home = heroHome(), ht = heroTop();
    if (grab) {
      var g = (now - grab.t0) / 1000;
      if (g < 0.5) { tx = grab.x; ty = grab.y - 44; lk = grab; } else { $('#carry').style.opacity = 1; tx = lerp(grab.x, W * 0.5, ease(clamp(g - 0.5, 0, 1))); ty = lerp(grab.y - 44, -180, ease(clamp((g - 0.6) / 0.9, 0, 1))); lk = { x: tx, y: -400 }; }
    } else if (document.body.classList.contains('dragging')) { tx = mouse.x + 64; ty = mouse.y - 64; ts = 1.1; }
    else if (flow && flow.phase === 'gather') { tx = home.x + 20; ty = home.y + ht + 20; ts = 1.15; lk = { x: home.x + 200, y: home.y + 120 + ht }; }
    else if (flow && flow.phase === 'away') { tx = W + 220; ty = -160; ts = 0.9; lk = { x: W, y: 0 }; }
    else if (flow && flow.phase === 'back') { var cr = catchEl.getBoundingClientRect(); tx = small ? W * 0.8 : cr.left - 30; ty = small ? cr.top - 40 : cr.top + 30; lk = { x: cr.left + 100, y: cr.top + 100 }; }
    else if (dart && now < dart.until) { project(dart.i, sp); tx = sp.x - 28; ty = sp.y - 28; ts = 0.85; lk = sp; }
    else if (ht > -H * 0.5) {
      dart = null;
      if (results) { var rr = catchEl.getBoundingClientRect(); tx = small ? W - 56 : rr.left - 40; ty = small ? rr.top - 36 : rr.top + 20 + Math.sin(time * 1.6) * 5; ts = small ? 0.7 : 0.9; }
      else { tx = home.x + Math.sin(time * 0.9) * 8 + mouse.nx * 14; ty = home.y + ht + Math.sin(time * 1.6) * 6 + mouse.ny * 10; ts = small ? 0.8 : 1.05; lk = typed ? { x: home.x + 200, y: home.y + 160 + ht } : lk; }
    } else {
      var cl = $('#closing h2').getBoundingClientRect();
      if (cl.top < H * 0.9 && cl.bottom > 0) { tx = small ? W - 60 : Math.min(W - 70, cl.left + cl.width * 0.62 + 120); ty = cl.bottom - (small ? 40 : 70) + Math.sin(time * 1.6) * 5; ts = small ? 0.8 : 1.15; lk = { x: cl.left, y: cl.bottom }; }
      else { tx = W - (small ? 46 : 80); ty = H * (small ? 0.86 : 0.8) + Math.sin(time * 1.6) * 5; ts = small ? 0.55 : 0.68; }
    }
    var away = flow && flow.phase === 'away', K = away ? 26 : 38, Cd = away ? 6 : 9.5;
    sc.vx += ((tx - sc.x) * K - sc.vx * Cd) * dt; sc.vy += ((ty - sc.y) * K - sc.vy * Cd) * dt;
    sc.x += sc.vx * dt; sc.y += sc.vy * dt; sc.s += (ts - sc.s) * Math.min(1, dt * 6);
    sc.rot += (clamp(sc.vx * 0.03, -24, 24) - sc.rot) * Math.min(1, dt * 8);
    var speed = Math.hypot(sc.vx, sc.vy);
    sc.flap += dt * (7 + Math.min(14, speed * 0.02));
    wing.setAttribute('transform', 'rotate(' + (Math.sin(sc.flap) * (11 + Math.min(8, speed * 0.01))).toFixed(1) + ' 19.5 33)');
    scoutEl.style.transform = 'translate3d(' + sc.x.toFixed(1) + 'px,' + sc.y.toFixed(1) + 'px,0) scale(' + sc.s.toFixed(3) + ') rotate(' + sc.rot.toFixed(1) + 'deg)';
    look(scoutIn, (lk.x - sc.x) / 240, (lk.y - sc.y) / 240);

    // trail: sparks shed from the scout's tail, more when it is fast
    var emit = speed > 40 ? Math.min(4, 1 + speed / 400) : 0.15;
    for (trailN += emit; trailN >= 1; trailN--) {
      var o = (NP + trailHead) * PSTRIDE, cs = Math.cos(sc.rot * Math.PI / 180);
      pdata[o] = sc.x - 24 * sc.s * cs + (rnd() - 0.5) * 6; pdata[o + 1] = sc.y + 8 * sc.s + (rnd() - 0.5) * 6; pdata[o + 2] = 300 + rnd() * 500; pdata[o + 3] = rnd(); pdata[o + 4] = 1;
      trailHead = (trailHead + 1) % NT;
    }
    for (var t = 0; t < NT; t++) { var oo = (NP + t) * PSTRIDE; pdata[oo + 4] *= Math.exp(-dt * 2.6); pdata[oo + 2] *= Math.exp(-dt * 3); pdata[oo + 1] += dt * 6; }

    var particlesOn = heroVis || busy;
    if (heroVis || (flow && flow.phase !== 'done')) stepParticles(dt, gathering, scatter);
    draw(particlesOn);
  }
  function start() { if (!raf && !still && visible) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  // in still mode, keep the single frame in step with the page when it scrolls
  var sq = 0;
  addEventListener('scroll', function () { if (still && gl && !sq) { sq = requestAnimationFrame(function () { sq = 0; snapParticles(); renderOnce(); }); } }, { passive: true });
  function resize() {
    W = innerWidth; H = innerHeight; small = W < 860; docH = Math.max(1, document.documentElement.scrollHeight - H); cache = {};
    if (gl) { cv.width = Math.round(W * PR); cv.height = Math.round(H * PR); }
    camera(sScroll, 0, 0);
    if (!results || !outlineOn) setWord(typed || EXAMPLES[exI % EXAMPLES.length]);
    if (still) { snapParticles(); renderOnce(); placeStillScout(); }
  }
  var rz = 0; addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(resize, 150); });
  addEventListener('load', function () { docH = Math.max(1, document.documentElement.scrollHeight - H); });

  resize();
  var hp = heroHome(); sc.x = hp.x + 140; sc.y = hp.y - 80;
  showExample();
  setStill(still, false);
  window.__landing = { send: function (t) { q.value = t; send(t, whereEl.value); } };
})();
