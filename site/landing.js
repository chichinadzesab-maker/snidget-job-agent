/* Snidget landing: one scout, one night sky, one story told by scrolling.
   Scenes: hero (Send the scout, real data) → 01 your CV folds into the scout → 02 the night sweep (live numbers)
   → 03 the catch (example cards) → how / pricing / FAQ along a glowing route → the scout lands on the final CTA.
   No libraries: two small WebGL programs (3D star sky, 2D light particles), a DOM scout and its speech bubble.
   Care: pixel ratio ≤ 1.5, half rate when the sky is only a backdrop, paused when the tab is hidden, "Pause motion",
   and html.still (reduced motion or paused) = a calm static story; phones get the static scenes too. */
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return [].slice.call(document.querySelectorAll(s)); };
  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  var ease = function (t) { return 1 - Math.pow(1 - t, 3); };
  var easeIO = function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
  var sstep = function (a, b, v) { var t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  var seg = function (a, b, v) { return clamp((v - a) / (b - a), 0, 1); };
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
  var curMood = '';
  function mood(m) { if (m === curMood) return; curMood = m; var p = scoutIn.querySelector('.ch-mouth'); if (p) p.setAttribute('d', MOUTH[m] || MOUTH.happy); }
  function look(dx, dy) {
    var px = clamp(dx, -1, 1) * 1.5, py = clamp(dy, -1, 1) * 1.4;
    pupils.forEach(function (p) { p.setAttribute('transform', 'translate(' + px.toFixed(2) + ' ' + py.toFixed(2) + ')'); });
  }
  $$('[data-char]').forEach(function (el) {
    el.innerHTML = charSVG();
    (function loop() { setTimeout(function () { var e = el.querySelector('.ch-eyes'); if (e && e.animate && !still) e.animate([{ transform: 'scaleY(1)' }, { transform: 'scaleY(.1)' }, { transform: 'scaleY(1)' }], { duration: 160 }); loop(); }, 2200 + Math.random() * 3400); })();
  });
  var scoutEl = $('#scout'), scoutIn = scoutEl.querySelector('.scout-in'), wing = scoutIn.querySelector('.ch-wing'), pupils = [].slice.call(scoutIn.querySelectorAll('.ch-pupil'));
  var bubble = $('#bubble');

  // ---------- telemetry line (B2): live clock + a flight number (day of the year)
  (function () {
    var d = new Date(), doy = Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 864e5);
    $('#flightNo').textContent = 'Flight ' + doy;
    var tick = function () { var n = new Date(); $('#clock').textContent = String(n.getHours()).padStart(2, '0') + ':' + String(n.getMinutes()).padStart(2, '0'); };
    tick(); setInterval(tick, 20000);
  })();

  // ---------- motion preference (+ a visible pause control, WCAG 2.2.2)
  var mq = matchMedia('(prefers-reduced-motion: reduce)'), motionBtn = $('#motion');
  var paused = false; try { paused = localStorage.getItem('sn-motion') === 'off'; } catch (e) { /* private mode */ }
  var still = mq.matches || paused;
  // small = phones, tablets in portrait and short landscape phones: static scenes (pinned 100vh stages would clip there)
  var isSmall = function () { return innerWidth < 900 || innerHeight < 560; };
  var W = innerWidth, H = innerHeight, small = isSmall();
  // low-power devices (few cores / little memory) or phones get fewer stars and particles: smooth scrolling first
  var lowPower = (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4;
  var cine = false;
  function setMode() {
    var c = !still && !small;
    if (c !== cine) { cine = c; document.documentElement.classList.toggle('cine', c); layoutAll(); }
    document.documentElement.classList.toggle('still', still);
  }
  function setStill(v, save) {
    still = v; setMode();
    motionBtn.textContent = v ? 'Play motion' : 'Pause motion'; motionBtn.setAttribute('aria-pressed', String(v));
    if (save) try { localStorage.setItem('sn-motion', v ? 'off' : 'on'); } catch (e) { /* ignore */ }
    if (v) { $$('.reveal').forEach(function (x) { x.classList.add('in'); }); resetSceneStyles(); snapParticles(); renderOnce(); placeStillScout(); bubble.style.opacity = 0; }
    else { scoutEl.style.position = ''; start(); }
  }
  motionBtn.addEventListener('click', function () { setStill(!still, true); });
  if (mq.addEventListener) mq.addEventListener('change', function (e) { setStill(e.matches || paused, false); });

  // ---------- WebGL (optional: the page works fully without it)
  var cv = $('#sky'), gl = null;
  try { gl = cv.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
  if (!gl) cv.style.display = 'none';
  var PR = Math.min(window.devicePixelRatio || 1, small || lowPower ? 1.25 : 1.5);
  function shader(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  function program(vs, fs) { var p = gl.createProgram(); gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); return p; }

  // 1) the sky: ~2,700 job sites as stars in a slow spiral, real 3D
  var NS = small ? (lowPower ? 1000 : 1400) : lowPower ? 1800 : 2700, spos = new Float32Array(NS * 3), sattr = new Float32Array(NS * 3);
  for (var i = 0; i < NS; i++) {
    var arm = i % 3, r = 3 + Math.pow(rnd(), 0.75) * 46;
    var a = arm * Math.PI * 2 / 3 + r * 0.16 + gauss() * (0.22 + 6 / (r + 4));
    spos[i * 3] = Math.cos(a) * r + gauss() * 1.4; spos[i * 3 + 1] = gauss() * (1.6 * (1 - r / 60) + 0.25); spos[i * 3 + 2] = Math.sin(a) * r + gauss() * 1.4;
    sattr[i * 3] = 0.7 + Math.pow(rnd(), 3) * 2.6; sattr[i * 3 + 1] = rnd(); sattr[i * 3 + 2] = clamp(r / 42 + gauss() * 0.25, 0, 0.999) + (rnd() < 0.12 ? 2 : 0);
  }
  var sProg, sLoc = {}, pProg, pLoc = {}, sBuf, aBuf, pBuf;
  var NP = small ? (lowPower ? 800 : 1200) : lowPower ? 1800 : 3000, NT = small ? 80 : 120, PST = 5;
  var pdata = new Float32Array((NP + NT) * PST), pvel = new Float32Array(NP * 2), ptgt = new Float32Array(NP * 2), palpha = new Float32Array(NP), pper = new Float32Array(NP);
  for (i = 0; i < NP; i++) { pdata[i * PST] = rnd() * W; pdata[i * PST + 1] = rnd() * H; pdata[i * PST + 3] = rnd(); pper[i] = rnd(); }
  if (gl) {
    sProg = program(
      'attribute vec3 p; attribute vec3 a; uniform mat4 uPV; uniform float uRot, uTime, uPR, uHoverOn, uPulse, uPulseR, uH, uSeen; uniform vec3 uHover;' +
      'varying vec3 vC; varying float vA;' +
      'void main(){ float c=cos(uRot), s=sin(uRot); vec3 q=vec3(c*p.x+s*p.z, p.y, -s*p.x+c*p.z);' +
      ' vec4 cp=uPV*vec4(q,1.); float tw=.72+.28*sin(uTime*1.1+a.y*6.283); float rr=length(p.xz);' +
      ' float hov=uHoverOn*exp(-pow(distance(p,uHover)*1.8,2.)); float pul=uPulse*exp(-pow((rr-uPulseR)*.35,2.));' +
      ' float seen=smoothstep(uSeen+1.5,uSeen-1.5,rr);' +
      ' float m=fract(a.z); vec3 col=mix(vec3(.486,.361,1.),vec3(.133,.827,.933),m); col=mix(col,vec3(.87,.9,1.),step(1.5,a.z)*.7);' +
      ' col=mix(col*.75,vec3(.35,.92,1.),seen*.55);' +
      ' vC=col*(.75+pul*.9+seen*.35)+vec3(.6,.9,1.)*(hov+pul*.6); vA=tw;' +
      ' gl_PointSize=min(a.x*tw*(1.+hov*2.4+pul*1.4+seen*.25)*uPR*uH*.21/cp.w, 64.); gl_Position=cp; }',
      'precision mediump float; varying vec3 vC; varying float vA;' +
      'void main(){ float d=length(gl_PointCoord-.5); float core=smoothstep(.16,.0,d); float halo=exp(-d*d*22.)*.55; float k=(core+halo)*vA; gl_FragColor=vec4(vC*(core*1.25+halo)*vA, k); }');
    ['p', 'a'].forEach(function (n) { sLoc[n] = gl.getAttribLocation(sProg, n); });
    ['uPV', 'uRot', 'uTime', 'uPR', 'uHoverOn', 'uPulse', 'uPulseR', 'uHover', 'uH', 'uSeen'].forEach(function (n) { sLoc[n] = gl.getUniformLocation(sProg, n); });
    sBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, sBuf); gl.bufferData(gl.ARRAY_BUFFER, spos, gl.STATIC_DRAW);
    aBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, aBuf); gl.bufferData(gl.ARRAY_BUFFER, sattr, gl.STATIC_DRAW);
    // 2) light particles in screen space: the typed word, the outlines of real jobs, the scout's trail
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
  function persp(fovy, asp, n, f) { var t = 1 / Math.tan(fovy / 2), q = 1 / (n - f); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) * q, -1, 0, 0, 2 * f * n * q, 0]; }
  function lookAt(e, c) {
    var zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], zl = Math.hypot(zx, zy, zz); zx /= zl; zy /= zl; zz /= zl;
    var xx = zz, xz = -zx, xl = Math.hypot(xx, xz) || 1; xx /= xl; xz /= xl;
    var yx = zy * xz, yy = zz * xx - zx * xz, yz = -zy * xx;
    return [xx, yx, zx, 0, 0, yy, zy, 0, xz, yz, zz, 0, -(xx * e[0] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1];
  }
  function mul(a, b) { var o = new Array(16); for (var c = 0; c < 4; c++) for (var r2 = 0; r2 < 4; r2++) { var s = 0; for (var k = 0; k < 4; k++) s += a[k * 4 + r2] * b[c * 4 + k]; o[c * 4 + r2] = s; } return o; }
  var PV = null, rot = 0, cam = { ang: 0.25, dist: 64, h: 22, ty: -1.5 };
  function camera(mx, my) {
    var e = [Math.sin(cam.ang) * cam.dist + mx * 3.2, cam.h - my * 2, Math.cos(cam.ang) * cam.dist];
    PV = mul(persp(small ? 1.2 : 0.96, W / H, 0.1, 800), lookAt(e, [0, cam.ty, 0]));
  }
  function project(i, out) {
    var c = Math.cos(rot), s = Math.sin(rot), x = spos[i * 3], y = spos[i * 3 + 1], z = spos[i * 3 + 2];
    var qx = c * x + s * z, qz = -s * x + c * z;
    var cx = PV[0] * qx + PV[4] * y + PV[8] * qz + PV[12], cy = PV[1] * qx + PV[5] * y + PV[9] * qz + PV[13], cw = PV[3] * qx + PV[7] * y + PV[11] * qz + PV[15];
    if (cw <= 0.1) { out.ok = false; return out; }
    out.x = (cx / cw + 1) / 2 * W; out.y = (1 - cy / cw) / 2 * H; out.ok = true; return out;
  }

  // ---------- word shapes for "Send the scout"
  var off = document.createElement('canvas'), ox = off.getContext('2d', { willReadFrequently: true }), cache = {};
  function wordRegion() { return small ? { x: 16, y: 86, w: W - 32, h: H * 0.26 } : { x: W * 0.56, y: H * 0.3, w: W * 0.38, h: H * 0.42 }; }
  function textShape(str) {
    var r = wordRegion(), key = str + '|' + W + 'x' + H; if (cache[key]) return cache[key];
    var s = 0.5, cw = Math.max(8, Math.round(r.w * s)), ch = Math.max(8, Math.round(r.h * s)), font = '"Bricolage Grotesque",' + getComputedStyle(document.body).fontFamily;
    off.width = cw; off.height = ch; ox.clearRect(0, 0, cw, ch);
    var words = str.split(' '), lines = [str], fs = ch * 0.62;
    var setF = function () { ox.font = '800 ' + fs + 'px ' + font; };
    setF();
    if (ox.measureText(str).width > cw * 0.96 && words.length > 1) { var k = Math.ceil(words.length / 2); lines = [words.slice(0, k).join(' '), words.slice(k).join(' ')]; }
    var widest = function () { return Math.max.apply(null, lines.map(function (l) { return ox.measureText(l).width; })); };
    while (widest() > cw * 0.96 && fs > 8) { fs *= 0.92; setF(); }
    fs = Math.min(fs, ch / (lines.length * 1.0)); setF();
    ox.fillStyle = '#fff'; ox.textAlign = 'center'; ox.textBaseline = 'middle';
    lines.forEach(function (l, n) { ox.fillText(l, cw / 2, ch / 2 + (n - (lines.length - 1) / 2) * fs * 0.96); });
    var d = ox.getImageData(0, 0, cw, ch).data, pts = [];
    for (var y = 0; y < ch; y++) for (var x = 0; x < cw; x++) if (d[(y * cw + x) * 4 + 3] > 140) pts.push(x / s + r.x, y / s + r.y);
    var out = new Float32Array(NP * 2), M = pts.length / 2;
    for (var i2 = 0; i2 < NP; i2++) { var j = M ? (rnd() * M) | 0 : 0; out[i2 * 2] = (pts[j * 2] || W / 2) + (rnd() - 0.5) * 1.2; out[i2 * 2 + 1] = (pts[j * 2 + 1] || H / 2) + (rnd() - 0.5) * 1.2; }
    cache[key] = out; return out;
  }

  // ---------- hero state + "Send the scout" (REAL jobs from /api/public/try)
  var EXAMPLES = ['Data analyst', 'Nurse', 'Electrician', 'Accountant', 'Product designer', 'Teacher'];
  var exI = 0, exT = 0, typed = '', flow = null, shape = null, results = null, outlineOn = false;
  var q = $('#q'), whereEl = $('#where'), go = $('#go'), catchEl = $('#catch'), hud = $('#hud'), hero = $('.hero');
  var heroTop = function () { return hero.getBoundingClientRect().top; };
  function setWord(str) { shape = textShape(str); outlineOn = false; for (var i = 0; i < NP; i++) palpha[i] = 0.55 + 0.45 * pdata[i * PST + 3]; if (still) { snapParticles(); renderOnce(); } }
  function showExample() { var ex = EXAMPLES[exI % EXAMPLES.length]; q.placeholder = ex; setWord(ex); }
  var qt = 0;
  q.addEventListener('input', function () {
    clearTimeout(qt); qt = setTimeout(function () {
      typed = q.value.replace(/\s+/g, ' ').trim().slice(0, 28);
      if (flow && flow.phase !== 'done') return;
      if (typed) { exT = 1e9; setWord(typed); say('Ooh, ' + typed.toLowerCase() + '. Good taste.'); } else { exT = 0; showExample(); }
    }, 60);
  });
  $('#ask').addEventListener('submit', function (e) {
    e.preventDefault(); clearTimeout(qt);
    var text = (q.value.replace(/\s+/g, ' ').trim() || q.placeholder).slice(0, 60);
    if (!q.value.trim()) q.value = text;
    send(text, whereEl.value);
  });
  function send(text, where) {
    if (flow && flow.phase !== 'done') return;
    catchEl.textContent = ''; catchEl.classList.remove('on'); results = null; outlineOn = false; hud.textContent = '';
    go.disabled = true; mood('wow');
    flow = { t0: performance.now(), phase: 'gather', text: text, where: where, data: null, err: null };
    setWord(text.slice(0, 28)); say('On it. Don’t wait up.');
    var ctl = window.AbortController ? new AbortController() : null, timer = setTimeout(function () { if (ctl) ctl.abort(); }, 9000);
    fetch('/api/public/try?q=' + encodeURIComponent(text) + (where ? '&where=' + encodeURIComponent(where) : ''), { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { if (!r.ok) { var er = new Error((j && j.error) || ''); er.status = r.status; throw er; } return j; }); })
      .then(function (d) { flow.data = d; }, function (er) { flow.err = er; })
      .then(function () { clearTimeout(timer); if (still) land(); });
    if (still) hud.textContent = 'Checking today’s jobs…';
  }
  var SRC = ['Greenhouse boards', 'Lever boards', 'Ashby boards', 'Workable boards', 'SmartRecruiters', 'USAJobs', 'Remotive', 'We Work Remotely', 'Hacker News jobs', 'Remote OK'];
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function ago(iso) { var d = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 864e5)); return d === 0 ? 'posted today' : d === 1 ? 'posted yesterday' : 'posted ' + d + ' days ago'; }
  function land() {
    flow.phase = 'done'; go.disabled = false; hud.textContent = '';
    var d = flow.data, box = catchEl; box.textContent = '';
    var head = el('div', 'catch-head');
    if (!d) {
      var st = flow.err && flow.err.status;
      head.appendChild(el('p', 'catch-msg', st === 429 && flow.err.message ? flow.err.message : 'Something broke on my side. Please try again in a minute.'));
      var again = el('button', 'again', 'Try again'); again.type = 'button'; again.addEventListener('click', function () { send(flow.text, flow.where); });
      head.appendChild(again); box.appendChild(head); mood('happy'); setWord(flow.text.slice(0, 28)); say('Hmm. Something went wrong. Try me again?');
    } else {
      if (d.count > 0) {
        var c = el('div', 'count'), b = el('b', null, '0');
        c.appendChild(b); c.appendChild(el('span', null, (d.query || flow.text) + ' job' + (d.count === 1 ? '' : 's') + ' posted in the ' + d.windowLabel + (d.where ? ' · ' + d.where : '') + ' · ' + nf.format(d.companies) + (d.companies === 1 ? ' company' : ' companies')));
        head.appendChild(c); countUp(b, d.count);
      }
      head.appendChild(el('p', 'catch-msg', d.message || '')); box.appendChild(head);
      var ul = el('ul', 'jobs');
      (d.examples || []).slice(0, 3).forEach(function (j) {
        var li = el('li', 'job'), url = /^https?:\/\//.test(j.url || '') ? j.url : null;
        var a2 = el(url ? 'a' : 'span', null, j.title); if (url) { a2.href = url; a2.target = '_blank'; a2.rel = 'noopener noreferrer nofollow'; }
        li.appendChild(a2); li.appendChild(el('div', 'co', j.company));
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
      ag.addEventListener('click', function () { hero.classList.remove('has-catch'); catchEl.textContent = ''; catchEl.classList.remove('on'); results = null; outlineOn = false; q.value = ''; typed = ''; exT = 0; showExample(); q.focus(); say('Another one? Love it.'); });
      cta.appendChild(ca); cta.appendChild(ag); box.appendChild(cta);
      results = [].slice.call(box.querySelectorAll('.job')); hero.classList.add('has-catch'); setTimeout(function () { if (results) say(''); }, 3200);
      say(d.count ? 'Back! ' + nf.format(d.count) + ' this week. Want the ones that fit you?' : 'Hmm, none this week. Try a nearby title?');
      mood(d.count ? 'proud' : 'happy'); setTimeout(function () { mood('happy'); }, 1800);
      if (results.length && gl) { outlineOn = true; for (var i = 0; i < NP; i++) palpha[i] = pper[i] < 0.55 ? 1 : 0; } else setWord(flow.text.slice(0, 28));
    }
    requestAnimationFrame(function () {
      box.classList.add('on');
      $$('#catch .job').forEach(function (li, k) { setTimeout(function () { li.classList.add('on'); }, still ? 0 : 200 + k * 140); });
    });
    if (small) setTimeout(function () { box.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' }); }, still ? 0 : 250);
    if (still) { snapParticles(); renderOnce(); }
  }
  function countUp(b, to, ms) {
    if (still || to < 2) { b.textContent = nf.format(to); return; }
    var t0 = performance.now(), D = ms || 900; (function step(t) { var k = Math.min(1, (t - t0) / D); b.textContent = nf.format(Math.round(to * ease(k))); if (k < 1) requestAnimationFrame(step); })(t0);
  }
  function outlineTargets() {
    var rs = results.map(function (x) { return x.getBoundingClientRect(); });
    for (var i = 0; i < NP; i++) {
      if (pper[i] >= 0.55) { ptgt[i * 2] = pdata[i * PST]; ptgt[i * 2 + 1] = pdata[i * PST + 1]; continue; }
      var r = rs[i % rs.length], u = (pper[i] * 13.7) % 1, per = 2 * (r.width + r.height), d = u * per, x, y;
      if (d < r.width) { x = r.left + d; y = r.top; } else if ((d -= r.width) < r.height) { x = r.right; y = r.top + d; }
      else if ((d -= r.height) < r.width) { x = r.right - d; y = r.bottom; } else { d -= r.width; x = r.left; y = r.bottom - d; }
      ptgt[i * 2] = x; ptgt[i * 2 + 1] = y;
    }
  }

  // ---------- live numbers (/api/public/stats); the page keeps its static text if this fails
  // The hero line stays hidden (its space kept) until real numbers arrive; on failure or a slow network (8 s)
  // it shows a plain fact instead of "…" placeholders.
  var stats = null, tel = $('.telemetry'), telDone = false;
  tel.classList.add('wait');
  function telFallback() {
    if (telDone) return; telDone = true;
    tel.textContent = ''; var dt2 = el('span', 'dot'); dt2.setAttribute('aria-hidden', 'true'); tel.appendChild(dt2);
    tel.appendChild(document.createTextNode('Checking about ')); tel.appendChild(el('b', null, '2,700')); tel.appendChild(document.createTextNode(' job sites every day'));
    tel.classList.remove('wait');
  }
  var telTimer = setTimeout(telFallback, 8000);
  var sctl = window.AbortController ? new AbortController() : null;
  fetch('/api/public/stats', { headers: { Accept: 'application/json' }, signal: sctl ? sctl.signal : undefined }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    clearTimeout(telTimer);
    if (!d) { telFallback(); return; } stats = d;
    var okN = function (v) { return typeof v === 'number' && v > 0; };
    if (!telDone && okN(d.jobsCheckedToday) && okN(d.companiesHiring)) {
      telDone = true; tel.classList.remove('wait');
      $$('[data-stat]').forEach(function (b) { var v = d[b.getAttribute('data-stat')]; if (typeof v === 'number') countUp(b, v); });
    } else telFallback();
    $$('[data-count-stat]').forEach(function (b) { var v = d[b.getAttribute('data-count-stat')]; if (typeof v === 'number') { b.setAttribute('data-count', v); if (!cine) b.textContent = nf.format(v); } });
  }).catch(function () { clearTimeout(telTimer); telFallback(); });
  setTimeout(function () { if (sctl && !stats) sctl.abort(); }, 15000);
  $$('[data-count-stat]').forEach(function (b) { b.textContent = '—'; });

  // ---------- the speech bubble: the scout talks (one line at a time, never while racing)
  var bubbleText = '', bubbleAt = 0, wantText = '';
  function say(t) { wantText = t; }
  function placeBubble(now, speed) {
    if (still || !wantText || speed > 900 || (small && heroTop() < -H * 0.4)) { bubble.style.opacity = Math.max(0, (+bubble.style.opacity || 0) - 0.12); return; }
    if (wantText !== bubbleText) { bubbleText = wantText; bubble.textContent = wantText; bubble.classList.remove('pop'); void bubble.offsetWidth; bubble.classList.add('pop'); bubbleAt = now; }
    var bw = bubble.offsetWidth, bh = bubble.offsetHeight, left = sc.x + 34 * sc.s + bw > W - 12;
    var x = left ? sc.x - 30 * sc.s - bw : sc.x + 28 * sc.s, y = sc.y - 54 * sc.s - bh;
    if (y < 76) y = sc.y + 52 * sc.s;
    bubble.classList.toggle('left', left);
    bubble.style.transform = 'translate3d(' + clamp(x, 10, W - bw - 10).toFixed(1) + 'px,' + y.toFixed(1) + 'px,0)';
    bubble.style.opacity = Math.min(1, (+bubble.style.opacity || 0) + 0.15);
  }

  // ---------- scenes (pinned on desktop with motion; plain layouts otherwise)
  var scenes = { fold: $('#fold'), sweep: $('#sweep'), catchs: $('#catchs') };
  function sceneP(s) { var r = s.getBoundingClientRect(); return { p: clamp(-r.top / Math.max(1, r.height - H), 0, 1), r: r, on: r.top < H * 0.6 && r.bottom > H * 0.4 }; }
  var sheet = $('#sheet'), sheetTint = sheet.querySelector('.sheet-tint'), sheetBody = sheet.querySelector('.sheet-body'), ear = sheet.querySelector('.ear');
  var jcards = $$('.jcard'), counters = $$('.tele b');
  function resetSceneStyles() {
    [sheet, sheetTint, sheetBody, ear].concat(jcards).forEach(function (x) { x.style.transform = ''; x.style.opacity = ''; });
    $$('.scene .h2 .mark').forEach(function (m) { m.classList.add('on'); });
    counters.forEach(function (b) { var v = +b.getAttribute('data-count'); if (v) b.textContent = nf.format(v); });
  }
  function foldScene(p) {
    var inA = ease(seg(0, 0.16, p)), fold = easeIO(seg(0.18, 0.46, p)), gone = seg(0.46, 0.5, p);
    var w = sheet.offsetWidth || 360, target = 50 / w;
    sheet.style.transform = 'translateY(' + ((1 - inA) * 60).toFixed(1) + 'px) rotate(' + lerp(lerp(7, 3, inA), -8, fold).toFixed(2) + 'deg) scale(' + lerp(1, target, fold).toFixed(4) + ')';
    sheet.style.opacity = (inA * (1 - gone)).toFixed(3);
    sheet.style.borderRadius = lerp(8, w * 0.24, fold).toFixed(1) + 'px';
    sheetBody.style.opacity = (1 - seg(0.18, 0.3, p)).toFixed(3);
    sheetTint.style.opacity = seg(0.24, 0.4, p).toFixed(3);
    ear.style.opacity = seg(0.2, 0.26, p).toFixed(3);
    $('#fold .h2 .mark').classList.toggle('on', p > 0.1);
  }
  function sweepScene(p) {
    counters.forEach(function (b, k) { var v = +b.getAttribute('data-count'); if (!v) return; var f = ease(seg(0.12 + k * 0.08, 0.6 + k * 0.08, p)); b.textContent = nf.format(Math.round(v * f)); });
    $('#sweep .h2 .mark').classList.toggle('on', p > 0.08);
  }
  function catchScene(p) {
    $('#catchs .h2 .mark').classList.toggle('on', p > 0.06);
    var stageR = scenes.catchs.querySelector('.stage').getBoundingClientRect();
    jcards.forEach(function (c, k) {
      var f = ease(seg(0.12 + k * 0.2, 0.3 + k * 0.2, p));
      var cx = stageR.left + c.offsetLeft + c.offsetWidth / 2, cy = stageR.top + c.offsetTop + c.offsetHeight / 2;
      var fx = W * 0.86 - cx, fy = H * 0.16 - cy;
      c.style.transform = 'translate3d(' + (fx * (1 - f)).toFixed(1) + 'px,' + (fy * (1 - f)).toFixed(1) + 'px,0) rotate(' + ((1 - f) * (k - 1) * 16 + (1 - f) * 8).toFixed(2) + 'deg) scale(' + lerp(0.25, 1, f).toFixed(3) + ')';
      c.style.opacity = Math.min(1, f * 2.5).toFixed(3);
    });
  }

  // ---------- the route: a glowing dotted line the scout follows through how → pricing → faq → closing
  var flowEl = $('#flow'), routeSvg = $('#route'), routePath = $('#routePath'), routePts = [];
  function buildRoute() {
    if (small) { routePath.setAttribute('d', ''); routePts = []; return; }
    var fr = flowEl.getBoundingClientRect(), top = fr.top + scrollY, h = flowEl.offsetHeight;
    routeSvg.setAttribute('viewBox', '0 0 ' + W + ' ' + h); routeSvg.style.height = h + 'px';
    var secs = ['#how', '#pricing', '#faq', '#closing'].map(function (s) { return $(s); }), pts = [[W * 0.9, 0]];
    secs.forEach(function (s, k) { var t = s.getBoundingClientRect().top + scrollY - top; pts.push([W * (k % 2 ? 0.95 : 0.88), t + 80], [W * (k % 2 ? 0.9 : 0.94), t + s.offsetHeight * 0.55]); });
    var lm = $('#closing .mark').getBoundingClientRect(), cy = lm.top + scrollY - top;
    pts.push([lm.right + 90, cy + lm.height * 0.3]);
    var d = 'M' + pts[0][0] + ',' + pts[0][1];
    for (var k = 0; k < pts.length - 1; k++) { var p0 = pts[k], p1 = pts[k + 1], my = (p0[1] + p1[1]) / 2; d += ' C' + p0[0] + ',' + my + ' ' + p1[0] + ',' + my + ' ' + p1[0] + ',' + p1[1]; }
    routePath.setAttribute('d', d);
    var L = routePath.getTotalLength(); routePts = [];
    for (var s2 = 0; s2 <= 300; s2++) { var pt = routePath.getPointAtLength(L * s2 / 300); routePts.push([pt.x, pt.y]); }
    routeSvg.dataset.top = top;
  }
  function routeAt(docY) { // x on the route at a document y inside the flow
    var top = +routeSvg.dataset.top || 0, y = docY - top;
    for (var k = 1; k < routePts.length; k++) if (routePts[k][1] >= y) { var a2 = routePts[k - 1], b2 = routePts[k], t = (y - a2[1]) / Math.max(1, b2[1] - a2[1]); return { x: lerp(a2[0], b2[0], t), y: docY - scrollY }; }
    var l = routePts[routePts.length - 1]; return l ? { x: l[0], y: l[1] + top - scrollY } : { x: W - 80, y: H * 0.5 };
  }

  // ---------- pointer, stars, clicks
  var mouse = { x: -9999, y: -9999, nx: 0, ny: 0, on: false, moved: false };
  addEventListener('pointermove', function (e) { mouse.x = e.clientX; mouse.y = e.clientY; mouse.nx = e.clientX / W * 2 - 1; mouse.ny = e.clientY / H * 2 - 1; mouse.on = true; mouse.moved = true; }, { passive: true });
  document.addEventListener('pointerleave', function () { mouse.on = false; });
  var tip = $('#tip'), hoverI = -1, hoverOn = 0, dart = null, sp = { x: 0, y: 0, ok: false };
  function pick(x, y) { if (!PV) return -1; var best = 24 * 24, bi = -1; for (var i = 0; i < NS; i++) { project(i, sp); if (!sp.ok) continue; var dx = sp.x - x, dy = sp.y - y, d = dx * dx + dy * dy; if (d < best) { best = d; bi = i; } } return bi; }
  var inHero = function () { return heroTop() > -H * 0.45; };
  cv.addEventListener('click', function (e) {
    if (!inHero() || (flow && flow.phase !== 'done')) return;
    var i = pick(e.clientX, e.clientY); if (i < 0) return;
    dart = { i: i, until: performance.now() + 1100 }; project(i, sp);
    var p = document.createElement('div'); p.className = 'ping'; p.style.left = sp.x + 'px'; p.style.top = sp.y + 'px'; document.body.appendChild(p); setTimeout(function () { p.remove(); }, 1200);
    say('Checked it. ' + SRC[i % SRC.length] + '. Nice place.');
  });

  // ---------- drag a CV onto the page → sign up (the upload itself happens in the app)
  var depth = 0, grab = null;
  addEventListener('dragenter', function (e) { if (!e.dataTransfer || [].indexOf.call(e.dataTransfer.types || [], 'Files') < 0) return; e.preventDefault(); depth++; document.body.classList.add('dragging'); mood('wow'); say('Ooh, is that your CV? Let go!'); });
  addEventListener('dragleave', function () { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); mood('happy'); } });
  addEventListener('dragover', function (e) { e.preventDefault(); mouse.x = e.clientX; mouse.y = e.clientY; });
  addEventListener('drop', function (e) {
    e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0], carry = $('#carry');
    carry.textContent = ''; carry.appendChild(el('span', null, f ? String(f.name).slice(0, 36) : 'your CV'));
    grab = { x: e.clientX, y: e.clientY, t0: performance.now() }; say('Got it! Sign up and I’ll read it.');
    setTimeout(function () { location.href = '/login?next=' + encodeURIComponent('/app'); }, still ? 200 : 1500);
  });

  // ---------- reveals (+ pricing stagger)
  $$('.prices .price').forEach(function (p, k) { p.style.setProperty('--i', k); });
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { es.forEach(function (x) { if (x.isIntersecting) { x.target.classList.add('in'); io.unobserve(x.target); } }); }, { threshold: 0.15 });
    $$('.reveal, .scene .h2 .mark').forEach(function (x) { io.observe(x); });
  } else $$('.reveal').forEach(function (x) { x.classList.add('in'); });

  // ---------- particles
  var sc = { x: W * 0.7, y: H * 0.3, vx: 0, vy: 0, s: 1, rot: 0, flap: 0, op: 1 }, trailN = 0, trailHead = 0, time = 0, pulse = 0, pulseR = 0, seenR = 0;
  function heroHome() { var r = wordRegion(); return small ? { x: W * 0.8, y: r.y + 4 } : { x: r.x + r.w * 0.1, y: r.y - 40 }; }
  function snapParticles() {
    if (!shape) return; var dy = heroTop();
    if (outlineOn && results) outlineTargets();
    for (var i = 0; i < NP; i++) { var o = i * PST; pdata[o] = outlineOn ? ptgt[i * 2] : shape[i * 2]; pdata[o + 1] = outlineOn ? ptgt[i * 2 + 1] : shape[i * 2 + 1] + dy; pdata[o + 2] = 0; pdata[o + 4] = palpha[i] * 0.9; }
    for (i = 0; i < NT; i++) pdata[(NP + i) * PST + 4] = 0;
  }
  function stepParticles(dt, gathering, scatter) {
    var dy = heroTop(), K = scatter ? 1.2 : 30, damp = Math.exp(-dt * (scatter ? 1.4 : 7.5)), R = small ? 70 : 100, R2 = R * R, F = 5200;
    if (outlineOn && results) outlineTargets();
    for (var i = 0; i < NP; i++) {
      var o = i * PST, x = pdata[o], y = pdata[o + 1], tx, ty;
      if (gathering) { var an = pper[i] * 6.283 + time * 3, rr = 18 + pper[i] * 26; tx = sc.x + Math.cos(an) * rr; ty = sc.y + Math.sin(an) * rr; }
      else if (outlineOn) { tx = ptgt[i * 2]; ty = ptgt[i * 2 + 1]; }
      else { tx = shape[i * 2]; ty = shape[i * 2 + 1] + dy; }
      var k = K * (0.7 + pdata[o + 3] * 0.6), ax = (tx - x) * k, ay = (ty - y) * k;
      if (mouse.on && !gathering) { var dx = x - mouse.x, dyy = y - mouse.y, d2 = dx * dx + dyy * dyy; if (d2 < R2 && d2 > 1) { var dd = Math.sqrt(d2), f = (1 - dd / R) * F; ax += dx / dd * f; ay += dyy / dd * f; } }
      var vx = (pvel[i * 2] + ax * dt) * damp, vy = (pvel[i * 2 + 1] + ay * dt) * damp; pvel[i * 2] = vx; pvel[i * 2 + 1] = vy;
      pdata[o] = x + vx * dt; pdata[o + 1] = y + vy * dt; pdata[o + 2] = Math.sqrt(vx * vx + vy * vy);
      var ta = gathering ? 1 : palpha[i]; pdata[o + 4] += (ta - pdata[o + 4]) * Math.min(1, dt * 3);
    }
  }
  function scatterParticles() { for (var i = 0; i < NP; i++) { var a3 = rnd() * 6.283, s = 600 + rnd() * 1400; pvel[i * 2] = Math.cos(a3) * s; pvel[i * 2 + 1] = Math.sin(a3) * s; palpha[i] = 0.35; } }
  function fadeParticles(dt) { for (var i = 0; i < NP; i++) pdata[i * PST + 4] *= Math.exp(-dt * 4); }

  function draw(particlesOn) {
    if (!gl) return;
    gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0.039, 0.039, 0.09, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(sProg);
    gl.uniformMatrix4fv(sLoc.uPV, false, new Float32Array(PV)); gl.uniform1f(sLoc.uRot, rot); gl.uniform1f(sLoc.uTime, time); gl.uniform1f(sLoc.uPR, PR); gl.uniform1f(sLoc.uH, H);
    gl.uniform1f(sLoc.uHoverOn, hoverOn); gl.uniform1f(sLoc.uPulse, pulse); gl.uniform1f(sLoc.uPulseR, pulseR); gl.uniform1f(sLoc.uSeen, seenR);
    if (hoverI >= 0) gl.uniform3f(sLoc.uHover, spos[hoverI * 3], spos[hoverI * 3 + 1], spos[hoverI * 3 + 2]);
    gl.bindBuffer(gl.ARRAY_BUFFER, sBuf); gl.enableVertexAttribArray(sLoc.p); gl.vertexAttribPointer(sLoc.p, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, aBuf); gl.enableVertexAttribArray(sLoc.a); gl.vertexAttribPointer(sLoc.a, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.POINTS, 0, NS);
    gl.disableVertexAttribArray(sLoc.p); gl.disableVertexAttribArray(sLoc.a);
    if (!particlesOn) return;
    gl.useProgram(pProg); gl.uniform2f(pLoc.uRes, W, H); gl.uniform1f(pLoc.uPR, PR); gl.uniform1f(pLoc.uTime, time);
    gl.bindBuffer(gl.ARRAY_BUFFER, pBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, pdata);
    gl.enableVertexAttribArray(pLoc.a); gl.enableVertexAttribArray(pLoc.b);
    gl.vertexAttribPointer(pLoc.a, 4, gl.FLOAT, false, PST * 4, 0); gl.vertexAttribPointer(pLoc.b, 1, gl.FLOAT, false, PST * 4, 16);
    gl.drawArrays(gl.POINTS, 0, NP + NT);
    gl.disableVertexAttribArray(pLoc.a); gl.disableVertexAttribArray(pLoc.b);
  }
  function renderOnce() { if (!gl) return; rot = 0.4; cam = { ang: 0.25, dist: 64, h: 22, ty: -1.5 }; seenR = 0; camera(0, 0); draw(heroTop() > -H); }
  function placeStillScout() { var p = heroHome(); scoutEl.style.position = 'absolute'; scoutEl.style.transform = 'translate3d(' + p.x + 'px,' + (p.y + scrollY + heroTop()) + 'px,0) scale(1.1)'; look(-0.4, 0.3); }

  // ---------- the director: where the scout is, what the camera does, what the scout says
  var veil = $('#veil'), veilV = 0, camT = { ang: 0.25, dist: 64, h: 22, ty: -1.5 };
  function direct(now, dt) {
    var tx, ty, ts = 1, lk = { x: mouse.x, y: mouse.y }, op = 1, veilT = 0, ht = heroTop(), home = heroHome();
    camT = { ang: 0.25 + scrollY / Math.max(1, document.documentElement.scrollHeight) * 1.2, dist: 64, h: 22, ty: -1.5 };
    var F = sceneP(scenes.fold), S = sceneP(scenes.sweep), C = sceneP(scenes.catchs);
    var fr = flowEl.getBoundingClientRect();
    if (grab) {
      var g = (now - grab.t0) / 1000;
      if (g < 0.5) { tx = grab.x; ty = grab.y - 44; lk = grab; } else { $('#carry').style.opacity = 1; tx = lerp(grab.x, W * 0.5, ease(clamp(g - 0.5, 0, 1))); ty = lerp(grab.y - 44, -180, ease(clamp((g - 0.6) / 0.9, 0, 1))); lk = { x: tx, y: -400 }; }
    } else if (document.body.classList.contains('dragging')) { tx = mouse.x + 64; ty = mouse.y - 64; ts = 1.1; }
    else if (ht > -H * 0.55) {
      // HERO
      if (flow && flow.phase === 'gather') { tx = home.x + 20; ty = home.y + ht + 20; ts = 1.15; lk = { x: home.x + 200, y: home.y + 140 + ht }; }
      else if (flow && flow.phase === 'away') { tx = W + 220; ty = -160; ts = 0.9; lk = { x: W, y: 0 }; }
      else if (flow && flow.phase === 'back') { var cr = catchEl.getBoundingClientRect(); tx = small ? W * 0.8 : cr.left - 34; ty = small ? cr.top - 40 : cr.top + 30; lk = { x: cr.left + 120, y: cr.top + 120 }; }
      else if (dart && now < dart.until) { project(dart.i, sp); tx = sp.x - 28; ty = sp.y - 28; ts = 0.85; lk = sp; }
      else if (results) { var rr = catchEl.getBoundingClientRect(); tx = small ? W - 56 : rr.left - 44; ty = small ? rr.top - 36 : rr.top + 20 + Math.sin(time * 1.6) * 5; ts = small ? 0.7 : 0.95; }
      else {
        dart = null; tx = home.x + Math.sin(time * 0.9) * 8 + mouse.nx * 14; ty = home.y + ht + Math.sin(time * 1.6) * 6 + mouse.ny * 10; ts = small ? 0.8 : 1.1;
        if (typed) lk = { x: home.x + 200, y: home.y + 160 + ht };
        if (!typed && (!flow || flow.phase === 'done') && !results && !small) say(ht > -40 ? 'Type a job. I’ll go look.' : 'Scroll on. I’ll show you how I hunt.');
      }
      veilT = sstep(0, H * 0.6, -ht) * 0.4;
    } else if (cine && F.on) {
      // 01 FOLD: the scout leaves, your CV folds into the scout, it takes off
      var p = F.p, sr = sheet.getBoundingClientRect();
      foldScene(p);
      if (p < 0.46) { tx = W * 0.5; ty = -140; op = p < 0.05 ? 1 : 0; say('Drop your CV. I’ll fold it into… well, me.'); }
      else {
        var f2 = easeIO(seg(0.5, 0.95, p)), cx = sr.left + sr.width / 2, cy = sr.top + sr.height / 2;
        if (p < 0.5) { sc.x = cx; sc.y = cy; sc.vx = sc.vy = 0; }
        tx = lerp(cx, W * 0.82, f2) + Math.sin(f2 * Math.PI) * 60; ty = lerp(cy, H * 0.2, f2) - Math.sin(f2 * Math.PI) * 120; ts = lerp(0.62, 1.1, seg(0.5, 0.62, p));
        say(p < 0.72 ? 'Nice CV. Wings: installed.' : 'Right. Off to work.'); mood(p < 0.72 ? 'wow' : 'happy');
      }
      veilT = 0.62; camT.dist = 60; camT.h = 16;
    } else if (cine && S.on) {
      // 02 SWEEP: dive into the sky, light it up, read everything
      var p2 = S.p;
      sweepScene(p2);
      var f3 = seg(0.04, 0.96, p2);
      tx = lerp(-80, W + 80, f3); ty = H * (0.42 + Math.sin(f3 * Math.PI * 2) * 0.12); ts = 1.05;
      lk = { x: tx + 300, y: ty + Math.cos(f3 * 6.28) * 120 };
      camT = { ang: 0.25 + p2 * 2.2, dist: lerp(64, 26, easeIO(seg(0, 0.6, p2))) + seg(0.7, 1, p2) * 30, h: lerp(22, 3.5, easeIO(seg(0, 0.55, p2))) + seg(0.7, 1, p2) * 14, ty: -1.5 + p2 * 2 };
      seenR = Math.max(seenR, lerp(0, 52, seg(0.08, 0.85, p2)));
      say(p2 < 0.45 ? 'Reading ' + (stats && stats.jobsCheckedToday ? nf.format(stats.jobsCheckedToday) + ' jobs' : '2,700 sites') + '. Don’t wait up.' : 'Ooh, one with a salary range. Rare.');
      veilT = 0.05;
    } else if (cine && C.on) {
      // 03 CATCH: the cards fly in from the sky; the scout presents them
      var p3 = C.p; catchScene(p3);
      var last = Math.min(2, Math.floor(seg(0.12, 0.72, p3) * 3));
      var cr2 = jcards[last].getBoundingClientRect();
      tx = W * 0.86; ty = H * 0.2 + Math.sin(time * 1.4) * 6; ts = 1; lk = { x: cr2.left + cr2.width / 2, y: cr2.top + 40 };
      say(p3 < 0.75 ? 'Look what I found.' : 'Back! Brought you 38. The rest were meh.'); mood(p3 < 0.75 ? 'happy' : 'proud');
      veilT = 0.55; camT.dist = 50; camT.h = 12;
    } else if (fr.top < H * 0.6) {
      // FLOW: follow the glowing route; land on the final CTA
      var cta = $('#finalCta').getBoundingClientRect(), closing = $('#closing').getBoundingClientRect();
      if (small || !routePts.length) {
        if (cta.top < H * 0.9 && cta.bottom > 0) { tx = small ? W - 64 : cta.right + 60; ty = cta.top - (small ? 50 : 30); ts = small ? 0.75 : 1.1; }
        else { tx = W - (small ? 46 : 80); ty = H * (small ? 0.86 : 0.8) + Math.sin(time * 1.6) * 5; ts = small ? 0.55 : 0.68; }
      } else {
        var rp = routeAt(scrollY + H * 0.42); tx = rp.x; ty = rp.y + Math.sin(time * 1.6) * 4; ts = 0.95;
        if (closing.top < H * 0.45) { var lm2 = $('#closing .mark').getBoundingClientRect(); tx = lm2.right + 90; ty = lm2.top + lm2.height * 0.3 + Math.sin(time * 1.6) * 4; ts = 1.25; lk = { x: cta.left + 100, y: cta.top + 20 }; }
      }
      var sec = ['#how', '#pricing', '#faq', '#closing'].map(function (s) { return $(s).getBoundingClientRect(); });
      say(sec[3].top < H * 0.55 ? 'Ready when you are. I fetch. I don’t bite.' : sec[2].top < H * 0.5 ? 'Ask me anything. Well, these.' : sec[1].top < H * 0.5 ? 'Free is really free. No card.' : 'About two minutes. I read fast.');
      veilT = closing.top < H * 0.5 ? 0.45 : 0.8; camT.dist = 58; camT.h = 18;
    } else {
      tx = W - (small ? 40 : 80); ty = H * (small ? 0.9 : 0.8); ts = small ? 0.5 : 0.7; veilT = 0.6; say('');
    }
    if (!cine && !(ht > -H * 0.55)) { veilT = Math.max(veilT, 0.7); }
    veilV += (veilT - veilV) * Math.min(1, dt * 4); veil.style.opacity = veilV.toFixed(3);
    cam.ang += (camT.ang - cam.ang) * Math.min(1, dt * 3); cam.dist += (camT.dist - cam.dist) * Math.min(1, dt * 3); cam.h += (camT.h - cam.h) * Math.min(1, dt * 3); cam.ty += (camT.ty - cam.ty) * Math.min(1, dt * 3);
    return { tx: tx, ty: ty, ts: ts, lk: lk, op: op };
  }

  var raf = 0, last = 0, visible = !document.hidden, frameN = 0;
  document.addEventListener('visibilitychange', function () { visible = !document.hidden; if (visible) start(); });
  function frame(now) {
    raf = 0; if (!visible || still) return;
    raf = requestAnimationFrame(frame);
    var dt = Math.min(0.033, (now - last) / 1000 || 0.016); last = now;
    var heroVis = heroTop() > -H * 0.9, busy = (flow && flow.phase !== 'done') || grab || dart || document.body.classList.contains('dragging');
    time += dt;
    rot = time * 0.012;

    // "Send the scout" timeline
    var gathering = false, scatter = false;
    if (flow && flow.phase !== 'done') {
      var k = (now - flow.t0) / 1000;
      if (k < 0.55) gathering = true;
      else if (flow.phase === 'gather') { flow.phase = 'away'; scatterParticles(); pulse = 1; pulseR = 0; }
      if (flow.phase === 'away') {
        scatter = true; pulseR = (k - 0.55) * 30; pulse = Math.max(0, 1 - (k - 0.55) / 2.6);
        hud.textContent = 'Checking today’s jobs… → ' + SRC[Math.floor(k * 6) % SRC.length];
        if ((flow.data || flow.err) && k > 2.1) { flow.phase = 'back'; flow.tb = now; sc.x = -120; sc.y = H * 0.36; sc.vx = 900; sc.vy = 0; }
      }
      if (flow.phase === 'back' && (now - flow.tb) / 1000 > 0.55) land();
    } else if (pulse > 0) pulse = Math.max(0, pulse - dt * 0.6);
    if (!typed && (!flow || flow.phase === 'done') && !results) { exT += dt; if (exT > 3.6) { exT = 0; exI++; showExample(); } }

    var dir = direct(now, dt);
    camera(mouse.nx * (heroVis ? 1 : 0.3), mouse.ny * (heroVis ? 1 : 0.3));

    // star hover (hero only)
    if (inHero() && mouse.moved && !busy) { mouse.moved = false; hoverI = pick(mouse.x, mouse.y); } else if (!inHero()) hoverI = -1;
    if (hoverI >= 0) {
      project(hoverI, sp); tip.textContent = ''; tip.appendChild(el('b', null, SRC[hoverI % SRC.length])); tip.appendChild(document.createTextNode(' · one of ~2,700 · checked today'));
      tip.style.transform = 'translate(' + (sp.x + 14) + 'px,' + (sp.y - 32) + 'px)'; tip.style.opacity = 1; hoverOn += (1 - hoverOn) * 0.2;
    } else { tip.style.opacity = 0; hoverOn *= 0.85; }

    // scout: spring, banking, wing beats, eyes
    var away = flow && flow.phase === 'away', Kk = away ? 26 : 34, Cd = away ? 6 : 9;
    sc.vx += ((dir.tx - sc.x) * Kk - sc.vx * Cd) * dt; sc.vy += ((dir.ty - sc.y) * Kk - sc.vy * Cd) * dt;
    sc.x += sc.vx * dt; sc.y += sc.vy * dt; sc.s += (dir.ts - sc.s) * Math.min(1, dt * 6);
    sc.op += (dir.op - sc.op) * Math.min(1, dt * 10);
    sc.rot += (clamp(sc.vx * 0.03, -26, 26) - sc.rot) * Math.min(1, dt * 8);
    var speed = Math.hypot(sc.vx, sc.vy);
    sc.flap += dt * (7 + Math.min(14, speed * 0.02));
    wing.setAttribute('transform', 'rotate(' + (Math.sin(sc.flap) * (11 + Math.min(8, speed * 0.01))).toFixed(1) + ' 19.5 33)');
    scoutEl.style.transform = 'translate3d(' + sc.x.toFixed(1) + 'px,' + sc.y.toFixed(1) + 'px,0) scale(' + sc.s.toFixed(3) + ') rotate(' + sc.rot.toFixed(1) + 'deg)';
    scoutEl.style.opacity = sc.op.toFixed(3);
    look((dir.lk.x - sc.x) / 240, (dir.lk.y - sc.y) / 240);
    placeBubble(now, speed);

    // trail sparks
    var emit = sc.op < 0.5 ? 0 : speed > 40 ? Math.min(4, 1 + speed / 400) : 0.15;
    for (trailN += emit; trailN >= 1; trailN--) {
      var o = (NP + trailHead) * PST, cs = Math.cos(sc.rot * Math.PI / 180);
      pdata[o] = sc.x - 24 * sc.s * cs + (rnd() - 0.5) * 6; pdata[o + 1] = sc.y + 8 * sc.s + (rnd() - 0.5) * 6; pdata[o + 2] = 300 + rnd() * 500; pdata[o + 3] = rnd(); pdata[o + 4] = 1;
      trailHead = (trailHead + 1) % NT;
    }
    for (var t = 0; t < NT; t++) { var oo = (NP + t) * PST; pdata[oo + 4] *= Math.exp(-dt * 2.6); pdata[oo + 2] *= Math.exp(-dt * 3); pdata[oo + 1] += dt * 6; }

    // the route: draw it up to where the scout is
    if (routePts.length) { var top = +routeSvg.dataset.top || 0, upto = scrollY + H * 0.42 - top; routeSvg.style.clipPath = 'inset(0 0 ' + Math.max(0, flowEl.offsetHeight - upto).toFixed(0) + 'px 0)'; }

    if (heroVis || (flow && flow.phase !== 'done')) stepParticles(dt, gathering, scatter); else fadeParticles(dt);
    draw(true);
  }
  function start() { if (!raf && !still && visible) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  // still mode: keep the single frame in step with the page when it scrolls
  var sq = 0;
  addEventListener('scroll', function () { if (still && gl && !sq) { sq = requestAnimationFrame(function () { sq = 0; snapParticles(); renderOnce(); }); } }, { passive: true });
  function layoutAll() { setTimeout(buildRoute, 50); }
  function resize() {
    // phones fire resize when the address bar slides; skip the costly re-layout when only the height moved a little
    var sameW = innerWidth === W, dH = Math.abs(innerHeight - H);
    W = innerWidth; H = innerHeight; small = isSmall();
    if (gl) { cv.width = Math.round(W * PR); cv.height = Math.round(H * PR); }
    if (sameW && dH < 160 && booted) { setMode(); camera(0, 0); if (still) { snapParticles(); renderOnce(); } return; }
    cache = {};
    setMode(); camera(0, 0); buildRoute();
    if (!results || !outlineOn) setWord(typed || EXAMPLES[exI % EXAMPLES.length]);
    if (still) { resetSceneStyles(); snapParticles(); renderOnce(); placeStillScout(); }
  }
  var booted = false, rz = 0; addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(resize, 150); });
  addEventListener('load', buildRoute);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { cache = {}; if (!results) setWord(typed || EXAMPLES[exI % EXAMPLES.length]); buildRoute(); });

  resize(); booted = true;
  var hp = heroHome(); sc.x = hp.x + 140; sc.y = hp.y - 80;
  showExample();
  setStill(still, false);
  window.__landing = { send: function (t) { q.value = t; send(t, whereEl.value); } };
})();
