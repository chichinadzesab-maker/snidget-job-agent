/* Snidget hero character — ONE swappable file used by all three prototypes.
   Default: concept 3 "Scout" (design/logo/concepts/3-scout): a flying résumé page with eyes and one wing.
   To swap the star character, replace markup() with another SVG that keeps these hooks:
     .ch-wing   (flaps; rotate around its root)      .ch-pupil  (moved by look())
     .ch-eyes   (scaled by blink())                  .ch-mouth  (swapped by mood())
   Everything else (size, position, flight) is done by the pages from the outside. */
(function () {
  let n = 0;
  function markup(opts) {
    opts = opts || {};
    const id = 'chg' + (++n);
    const c1 = opts.c1 || '#7c5cff', c2 = opts.c2 || '#22d3ee';
    const ink = opts.ink || '#0b0d1a';
    return `<svg class="ch" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
  <defs>
    <linearGradient id="${id}" x1="10" y1="58" x2="54" y2="8" gradientUnits="userSpaceOnUse"><stop stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>
    <linearGradient id="${id}w" x1="0" y1="20" x2="20" y2="38" gradientUnits="userSpaceOnUse"><stop stop-color="${c2}"/><stop offset="1" stop-color="${c1}"/></linearGradient>
  </defs>
  <g class="ch-tilt" transform="rotate(-8 32 34)">
    <g class="ch-wing" style="transform-origin:19.5px 33px"><path fill="url(#${id}w)" d="M19.5 28C13 22 8 19.5 1 19.5c1.5 3.5 3.5 6 6 7.5-2 .3-3.5.8-5 1.8 4.5 6 10 9.4 17.5 10.2Z"/></g>
    <path class="ch-body" fill="url(#${id})" d="M27 12h8.5v10a2.5 2.5 0 0 0 2.5 2.5h10V47a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7V19a7 7 0 0 1 7-7Z"/>
    <path class="ch-ear" fill="${c2}" opacity=".85" d="M38.5 12 48 21.5h-7.5a2 2 0 0 1-2-2Z"/>
    <g class="ch-lines" stroke="#fff" stroke-opacity=".38" stroke-width="1.6" stroke-linecap="round"><path d="M25 46.5h9"/><path d="M25 50h14"/><path d="M25 17.5h6"/></g>
    <g class="ch-eyes" style="transform-origin:36.5px 30px">
      <circle cx="31.5" cy="30" r="4" fill="#fff"/><circle cx="41.5" cy="30" r="4" fill="#fff"/>
      <circle class="ch-pupil" cx="31.5" cy="30" r="2.1" fill="${ink}"/><circle class="ch-pupil" cx="41.5" cy="30" r="2.1" fill="${ink}"/>
    </g>
    <path class="ch-mouth" fill="${ink}" d="M31 38.5q5.5 6 11 0q-5.5 3-11 0Z"/>
  </g>
</svg>`;
  }
  const MOUTH = {
    happy: 'M31 38.5q5.5 6 11 0q-5.5 3-11 0Z',
    wow: 'M34.6 39.6a2 2.4 0 1 0 4 0a2 2.4 0 1 0 -4 0Z',
    proud: 'M30 37.8q6.5 8 13 0q-6.5 2.6-13 0Z',
    calm: 'M32 39.6q4.5 2.2 9 0q-4.5 1.2-9 0Z'
  };
  /* dx, dy in -1..1 (direction of the thing to look at) */
  function look(root, dx, dy) {
    const px = Math.max(-1, Math.min(1, dx)) * 1.5, py = Math.max(-1, Math.min(1, dy)) * 1.4;
    root.querySelectorAll('.ch-pupil').forEach(p => p.setAttribute('transform', `translate(${px.toFixed(2)} ${py.toFixed(2)})`));
  }
  function blink(root) {
    const e = root.querySelector('.ch-eyes'); if (!e || !e.animate) return;
    e.animate([{ transform: 'scaleY(1)' }, { transform: 'scaleY(.1)' }, { transform: 'scaleY(1)' }], { duration: 160, easing: 'ease-in-out' });
  }
  function mood(root, m) { const p = root.querySelector('.ch-mouth'); if (p && MOUTH[m]) p.setAttribute('d', MOUTH[m]); }
  /* living idle: random blinks; returns a stop() */
  function alive(root) {
    let t; const loop = () => { blink(root); t = setTimeout(loop, 2200 + Math.random() * 3200); };
    t = setTimeout(loop, 1200); return () => clearTimeout(t);
  }
  /* raster for WebGL textures */
  function toImage(opts, size) {
    return new Promise(res => {
      const img = new Image(size || 256, size || 256);
      const svg = markup(opts).replace('<svg ', `<svg xmlns="http://www.w3.org/2000/svg" width="${size || 256}" height="${size || 256}" `);
      img.onload = () => res(img); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }
  window.SnidgetCharacter = { markup, look, blink, mood, alive, toImage, name: 'Scout' };
})();
