// The flying scout: a light SVG "flight map" of job sites. The scout flies a loop from its perch through the sites,
// lights them up as it passes, marks a few green ("catches"), then flies home. No libraries (~12 KB unminified, ~4.5 KB gzipped).
//
// Where it appears (nothing else needs to call it):
//   [data-flight="demo"]               landing hero: loops by itself (still picture on reduced motion)
//   [data-flight="follow"]             app Home: flies while a run is active (#run-card.on and #run-radar not .idle),
//                                      progress from #run-prog; rests at its perch otherwise
//   .radar.big                         onboarding first hunt (made by onboarding.js): flies until it gets .idle
// The scout itself is the swappable mark: <use href="…/snidget-mark.svg#snidget-mark"> (see assets/snidget-mark.svg).
'use strict';
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const W = 600, H = 250, PERCH = [40, 132];
  const REDUCE = matchMedia('(prefers-reduced-motion: reduce)');
  const markHref = () => document.querySelector('use[href*="snidget-mark"]')?.getAttribute('href')
    || (window.UI_BASE ? window.UI_BASE + 'ui/' : '/app/ui/') + 'assets/snidget-mark.svg#snidget-mark';
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent?.appendChild(e); return e; };
  // Small seeded random: the same calm map every time.
  function rnd(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  // ---- geometry (built once, shared by every map)
  const R = rnd(11), COLS = 10, ROWS = 5, sites = [];
  for (let c = 0; c < COLS; c++) for (let r = 0; r < ROWS; r++) {
    if (R() < 0.14) continue;
    sites.push([118 + c * 50 + (R() - 0.5) * 30, 34 + r * 46 + (R() - 0.5) * 26, R()]);
  }
  // Route: perch → a calm wave through the columns → around and home.
  const way = [PERCH, [80, 104]];
  for (let c = 0; c < COLS; c++) way.push([132 + c * 50, 125 + Math.sin(c * 1.05 + 0.4) * 78]);
  way.push([W - 34, 96], [W - 62, 34], [440, 18], [260, 22], [130, 40], [66, 86]);
  function smooth(p) { // closed Catmull-Rom → cubic Bézier
    const n = p.length, at = (i) => p[(i + n) % n];
    let d = `M${p[0][0]},${p[0][1]}`;
    for (let i = 0; i < n; i++) {
      const a = at(i - 1), b = at(i), c = at(i + 1), e = at(i + 2);
      d += `C${b[0] + (c[0] - a[0]) / 6},${b[1] + (c[1] - a[1]) / 6} ${c[0] - (e[0] - b[0]) / 6},${c[1] - (e[1] - b[1]) / 6} ${c[0]},${c[1]}`;
    }
    return d;
  }
  const ROUTE = smooth(way);
  // The "web": each site linked to its two nearest neighbours.
  const links = new Set();
  sites.forEach((s, i) => sites.map((t, j) => [Math.hypot(s[0] - t[0], s[1] - t[1]), j]).filter(([, j]) => j !== i).sort((a, b) => a[0] - b[0]).slice(0, 2)
    .forEach(([, j]) => links.add(i < j ? i + '-' + j : j + '-' + i)));

  let geo = null; // lengths along the route, measured once in the browser
  function measure(path) {
    if (geo) return geo;
    const total = path.getTotalLength(), N = 500, pts = [];
    for (let k = 0; k <= N; k++) { const p = path.getPointAtLength((k / N) * total); pts.push([p.x, p.y]); }
    const seenAt = sites.map((s) => {
      let best = Infinity, at = total;
      pts.forEach((p, k) => { const d = Math.hypot(p[0] - s[0], p[1] - s[1]); if (d < 60 && k / N * total < at) at = k / N * total; if (d < best) best = d; });
      return best < 60 ? at : total * 0.98; // far sites: checked on the way home
    });
    const order = seenAt.map((l, i) => [l, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
    const catchAt = new Set(order.filter((_, k) => k % 7 === 4)); // ~1 in 7 sites is a catch
    return (geo = { total, seenAt, order, catchAt });
  }

  const maps = [];
  function mount(host) {
    if (host.__flight) return;
    const mode = host.dataset.flight || 'hunt';
    host.classList.add('flight');
    host.setAttribute('aria-hidden', 'true');
    const svg = el('svg', { class: 'map', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', focusable: 'false' });
    const uid = 'flight' + (++mount.n || (mount.n = 1));
    const defs = el('defs', {}, svg);
    const glow = el('filter', { id: uid + 'b', x: '-1', y: '-1', width: '3', height: '3' }, defs);
    el('feGaussianBlur', { stdDeviation: '3.5', result: 'b' }, glow);
    const fm = el('feMerge', {}, glow); el('feMergeNode', { in: 'b' }, fm); el('feMergeNode', { in: 'SourceGraphic' }, fm);
    const gWeb = el('g', { class: 'web' }, svg);
    links.forEach((k) => { const [i, j] = k.split('-').map(Number); el('line', { x1: sites[i][0], y1: sites[i][1], x2: sites[j][0], y2: sites[j][1] }, gWeb); });
    const route = el('path', { d: ROUTE, fill: 'none', stroke: 'none' }, svg);
    const flown = el('path', { d: ROUTE, class: 'flown' }, svg);
    // The trail: three stacked segments (long+faint violet → short+bright cyan) read as a fading tail.
    const trail = [[120, '#7c5cff', 0.18], [70, '#7c5cff', 0.45], [30, '#22d3ee', 0.9]].map(([len, col, op]) => { const t = el('path', { d: ROUTE, class: 'trail', stroke: col, 'stroke-opacity': op }, svg); t.len = len; return t; });
    el('circle', { class: 'perch', cx: PERCH[0], cy: PERCH[1], r: 15 }, svg);
    const dots = sites.map((s) => el('circle', { class: 'site', cx: s[0].toFixed(1), cy: s[1].toFixed(1), r: (1.8 + s[2] * 1.6).toFixed(2) }, svg));
    const halos = sites.map((s) => el('circle', { class: 'halo', cx: s[0].toFixed(1), cy: s[1].toFixed(1), r: 12 }, svg));
    const scout = el('g', { class: 'scout' }, svg);
    const body = el('g', {}, scout);
    const use = el('use', { href: markHref(), width: 32, height: 32, x: -16, y: -16, filter: `url(#${uid}b)` }, body);
    host.appendChild(svg);
    const g = measure(route);
    const m = { host, mode, svg, routeEl: route, dots, halos, scout, body, use, flown, trail, g, pos: 0, lit: 0, laps: 0, state: 'rest', last: 0, pause: 0, size: 1, prev: [PERCH[0], PERCH[1]], tilt: 0, face: 1 };
    flown.style.strokeDasharray = `0 ${g.total}`;
    trail.forEach((t) => (t.style.strokeDasharray = `0 ${g.total}`));
    host.__flight = m; maps.push(m);
    const fit = () => { const w = svg.clientWidth || 600; m.size = Math.max(0.75, Math.min(1.6, (600 / w) * 1.0)); place(m, m.pos); };
    new ResizeObserver(fit).observe(host); fit();
    new IntersectionObserver(([e]) => { m.visible = e.isIntersecting; }).observe(host);
    reset(m); place(m, 0); update(m);
  }

  function reset(m) {
    m.dots.forEach((d) => d.classList.remove('seen', 'catch'));
    m.pos = 0; m.lit = 0; m.catches = 0;
    m.host.dispatchEvent(new CustomEvent('scout:reset'));
  }
  function light(m, upTo, catches) {
    const { seenAt, catchAt } = m.g;
    m.dots.forEach((d, i) => {
      if (seenAt[i] > upTo || d.classList.contains('seen')) return;
      d.classList.add('seen');
      if (catches && catchAt.has(i)) { d.classList.add('catch'); const h = m.halos[i]; h.classList.remove('on'); void h.getBBox(); h.classList.add('on');
        m.host.dispatchEvent(new CustomEvent('scout:catch', { detail: { n: ++m.catches } })); }
    });
  }
  function lightAll(m, frac, catches) { // still picture: the first part of the route checked
    const { order, catchAt } = m.g, n = Math.round(order.length * frac);
    m.dots.forEach((d) => d.classList.remove('seen', 'catch'));
    order.slice(0, n).forEach((i) => { m.dots[i].classList.add('seen'); if (catches && catchAt.has(i)) m.dots[i].classList.add('catch'); });
  }
  function place(m, L) {
    const p = m.routeEl.getPointAtLength(L % m.g.total);
    const dx = p.x - m.prev[0], dy = p.y - m.prev[1];
    if (Math.abs(dx) > 0.4) m.face = dx > 0 ? 1 : -1;
    const want = Math.max(-22, Math.min(22, Math.atan2(dy, Math.abs(dx) + 0.001) * 57.3 * 0.6));
    m.tilt += (want - m.tilt) * 0.15;
    m.scout.setAttribute('transform', `translate(${p.x.toFixed(1)},${p.y.toFixed(1)})`);
    m.body.setAttribute('transform', `scale(${(m.size * m.face).toFixed(3)},${m.size.toFixed(3)}) rotate(${(m.tilt * m.face).toFixed(1)})`);
    m.prev = [p.x, p.y];
    for (const t of m.trail) { const shown = Math.min(L, t.len); t.style.strokeDasharray = `0 ${Math.max(0, L - shown)} ${shown} ${m.g.total}`; }
    m.flown.style.strokeDasharray = `${L} ${m.g.total}`;
  }

  // ---- state per map: rest | fly | home (finishing the lap) | done
  function wanted(m) {
    if (m.mode === 'demo') return 'fly';
    if (m.mode === 'rest') return 'rest';
    if (m.mode === 'follow') {
      const card = document.getElementById('run-card'), radar = document.getElementById('run-radar');
      return card?.classList.contains('on') ? (radar && !radar.classList.contains('idle') ? 'fly' : 'done') : 'rest';
    }
    return m.host.classList.contains('idle') ? 'done' : 'fly';
  }
  function progress(m) {
    const bar = m.mode === 'follow' ? document.getElementById('run-prog') : m.host.closest('.hunt')?.querySelector('.prog span');
    return Math.min(1, (parseFloat(bar?.style.width) || 0) / 100);
  }
  function update(m) {
    const w = wanted(m);
    m.host.classList.toggle('idle', m.state === 'rest' || m.state === 'done');
    if (REDUCE.matches) { // no flight: an honest still picture
      m.state = w; place(m, 0);
      if (w === 'fly') lightAll(m, m.mode === 'demo' ? 1 : progress(m), m.mode === 'demo' || progress(m) > 0.6);
      else lightAll(m, w === 'done' ? 1 : 0, true);
      m.host.classList.toggle('idle', w !== 'fly');
      return;
    }
    if (w === 'fly' && m.state !== 'fly') { if (m.state !== 'home') reset(m); m.state = 'fly'; m.last = 0; }
    if (w === 'done' && m.state === 'fly') m.state = m.mode === 'follow' && !m.started ? 'done' : 'home';
    if (w === 'done' && m.state === 'rest') { m.state = 'done'; lightAll(m, 1, true); }
    if (w === 'rest' && m.state !== 'rest') { m.state = 'rest'; reset(m); place(m, 0); }
    if (m.state === 'done' && !m.lit) { lightAll(m, 1, true); m.lit = 1; place(m, 0); }
    m.host.classList.toggle('idle', m.state === 'rest' || m.state === 'done');
  }

  let raf = 0;
  function frame(now) {
    raf = 0;
    let any = false;
    for (const m of maps) {
      if (m.state !== 'fly' && m.state !== 'home') continue;
      if (!m.host.isConnected) continue;
      any = true;
      if (!m.visible || document.hidden) { m.last = 0; continue; }
      const dt = m.last ? Math.min(64, now - m.last) : 16; m.last = now;
      if (m.pause > 0) { m.pause -= dt; if (m.pause <= 0) reset(m); continue; }
      m.started = true;
      const lap = m.mode === 'demo' ? 11000 : 9000;
      m.pos += (dt / lap) * m.g.total;
      const catches = m.mode === 'demo' || m.state === 'home' || progress(m) > 0.6;
      if (m.pos >= m.g.total) {
        light(m, m.g.total, catches); m.laps++;
        if (m.state === 'home') { m.state = 'done'; m.pos = 0; place(m, 0); lightAll(m, 1, true); m.lit = 1; update(m); continue; }
        m.pos = 0; place(m, 0);
        if (m.mode === 'demo') { m.pause = 1800; continue; }
      }
      light(m, m.pos, catches);
      place(m, m.pos);
    }
    if (any) raf = requestAnimationFrame(frame);
  }
  function tick() {
    document.querySelectorAll('[data-flight], .radar.big').forEach(mount);
    for (let i = maps.length - 1; i >= 0; i--) if (!maps[i].host.isConnected) maps.splice(i, 1);
    maps.forEach(update);
    if (!raf && !REDUCE.matches && maps.some((m) => m.state === 'fly' || m.state === 'home')) raf = requestAnimationFrame(frame);
  }
  function start() { tick(); setInterval(tick, 500); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  window.Scout = { tick };
})();
