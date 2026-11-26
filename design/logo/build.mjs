// Generates concept SVGs + preview.html from one set of geometry (64x64 grid).
// Run: node design/logo/build.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FONT = "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const C = { v: '#7c5cff', c: '#22d3ee', vL: '#6440f5', cL: '#0891b2', bg: '#07080f', ink: '#0b0d1a' };
const circ = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

// Each concept: body(ink) returns SVG fragment using `ink` as the paint.
const concepts = [
  {
    id: '1-swift', name: 'Swift', kind: 'Abstract',
    why: 'A swift seen head-on: wings swept up into a tick, round head in the cradle. Reads as a flying scout and as a job-seeker cheering "got it".',
    anim: 'While searching, the swift glides along a gentle wave across the header leaving 3 fading trail dots; the wings flap by scaleY 1 → 0.75 from the body point on a 500 ms loop while the head bobs 1 px. When results arrive it lands, wings fully up (the tick), and the head does one small hop.',
    body: (ink) => `<g fill="${ink}"><path d="M3 21c11 0 21 8 29 22 8-15 18-24 29-28-9 9-18 23-25 38q-4 5-8 0C23 38 15 27 3 21Z"/><circle cx="32.5" cy="25" r="6.5"/></g>`,
  },
  {
    id: '2-route', name: 'Route', kind: 'Abstract',
    why: 'An S-shaped route that ends in a search lens: Snidget travels the web and zeroes in on the job.',
    anim: 'The route draws itself (stroke-dashoffset loop, 1.4 s) as if the scout is travelling it, while the lens pulses softly (r 8 → 9). On a found job, the lens fills briefly with a solid dot (ping), then empties.',
    body: (ink) => `<g fill="none" stroke="${ink}" stroke-linecap="round" stroke-linejoin="round" stroke-width="7"><path d="M8 52h25a9 9 0 0 0 0-18h-6a9 9 0 0 1 0-18h9"/><circle cx="46.5" cy="16" r="9.5"/></g>`,
  },
  {
    id: '3-scout', name: 'Scout', kind: 'Character',
    why: 'A little résumé page with a dog-ear, eyes and one swept wing: your CV, out flying to find work. Mascot-ready.',
    anim: 'The wing flaps (rotate -18° ↔ 6° around the shoulder, 420 ms) while the body bobs 2 px and three speed dashes stream behind. Expressions swap only the eyes: happy arcs on success, closed lines when idle/empty, a small "x" for errors.',
    body: (ink) => `<g fill="${ink}" transform="rotate(-8 32 34)"><path fill-rule="evenodd" d="M27 12h8.5v10a2.5 2.5 0 0 0 2.5 2.5h10V47a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7V19a7 7 0 0 1 7-7Z${circ(31.5, 30, 3.4)}${circ(41.5, 30, 3.4)}M30 39.5q6 6.5 12 0q-6 3.2-12 0Z"/><path d="M38.5 12 48 21.5h-7.5a2 2 0 0 1-2-2Z"/><path d="M19.5 28C13 22 8 19.5 1 19.5c1.5 3.5 3.5 6 6 7.5-2 .3-3.5.8-5 1.8 4.5 6 10 9.4 17.5 10.2Z"/></g>`,
  },
];

const grad = (id, a, b) => `<linearGradient id="${id}" x1="6" y1="58" x2="58" y2="6" gradientUnits="userSpaceOnUse"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
const svg = (inner, w, h, vb = `0 0 ${w} ${h}`, extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${w}" height="${h}"${extra}>${inner}</svg>`;

let n = 0;
// mode: grad | gradL | mono | tile
function mark(c, size, mode, color) {
  const id = `g${n++}`;
  if (mode === 'mono') return svg(c.body(color), size, size, '0 0 64 64');
  if (mode === 'tile') {
    // app icon: dark tile, gradient mark inset to 72%
    return svg(`<defs>${grad(id, C.v, C.c)}</defs><rect width="64" height="64" rx="14" fill="${C.bg}"/><rect x=".5" y=".5" width="63" height="63" rx="13.5" fill="none" stroke="#fff" stroke-opacity=".14"/><g transform="translate(9 9) scale(.71875)">${c.body(`url(#${id})`)}</g>`, size, size, '0 0 64 64');
  }
  const [a, b] = mode === 'gradL' ? [C.vL, C.cL] : [C.v, C.c];
  return svg(`<defs>${grad(id, a, b)}</defs>${c.body(`url(#${id})`)}`, size, size, '0 0 64 64');
}
function lockup(c, mode) {
  const id = `g${n++}`;
  const [a, b, text] = mode === 'light' ? [C.vL, C.cL, C.ink] : [C.v, C.c, '#eceefb'];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 236 64" width="236" height="64"><defs>${grad(id, a, b)}</defs>${c.body(`url(#${id})`)}<text x="74" y="44" font-family="${FONT}" font-size="34" font-weight="700" letter-spacing="-0.6" fill="${text}">Snidget</text></svg>`;
}

for (const c of concepts) {
  const dir = join(here, 'concepts', c.id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mark.svg'), mark(c, 64, 'grad'));
  writeFileSync(join(dir, 'mark-light.svg'), mark(c, 64, 'gradL'));
  writeFileSync(join(dir, 'mark-mono.svg'), mark(c, 64, 'mono', 'currentColor'));
  writeFileSync(join(dir, 'app-icon.svg'), mark(c, 64, 'tile'));
  writeFileSync(join(dir, 'lockup-dark-bg.svg'), lockup(c, 'dark'));
  writeFileSync(join(dir, 'lockup-light-bg.svg'), lockup(c, 'light'));
}

const sizes = [16, 32, 64, 180];
const row = (c) => `
<section><header><b>${c.name}</b><span>${c.kind}</span><p>${c.why}</p></header>
<div class="pan dark">${sizes.map((s) => s === 180 ? mark(c, s, 'tile') : mark(c, s, 'grad')).join('')}${mark(c, 32, 'mono', '#fff')}${lockup(c, 'dark')}</div>
<div class="pan light">${sizes.map((s) => s === 180 ? mark(c, s, 'tile') : mark(c, s, 'gradL')).join('')}${mark(c, 32, 'mono', '#000')}${lockup(c, 'light')}</div>
<div class="fav"><span>tab</span>${[16, 16, 16].map(() => '').join('')}<i class="tab">${mark(c, 16, 'grad')}Snidget — jobs</i><i class="tab l">${mark(c, 16, 'gradL')}Snidget — jobs</i></div>
</section>`;

writeFileSync(join(here, 'preview.html'), `<!doctype html><meta charset="utf-8"><title>Snidget logo concepts</title>
<style>
body{margin:0;padding:20px 24px;background:#1a1c2a;font:13px/1.4 ${FONT};color:#cfd3ee}
h1{font-size:18px;margin:0 0 12px;color:#fff}
section{display:grid;grid-template-columns:230px 1fr 1fr;gap:10px;margin-bottom:14px;align-items:stretch}
header b{font-size:20px;color:#fff;display:block}header span{font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:#22d3ee}
header p{margin:6px 0 0}
.pan{display:flex;align-items:center;gap:14px;padding:14px;border-radius:12px;flex-wrap:wrap}
.dark{background:#07080f}.light{background:#fff}
.fav{grid-column:1/-1;display:flex;gap:10px;align-items:center;margin-top:-4px}.fav span{width:220px;font-size:11px;opacity:.6}
.tab{display:inline-flex;gap:8px;align-items:center;background:#202331;color:#ddd;padding:6px 12px;border-radius:8px 8px 0 0;font-style:normal;font-size:12px}
.tab.l{background:#f1f3f4;color:#222}
</style><h1>Snidget — logo concepts (mark 16 / 32 / 64 / 180 app tile · single colour · lockup)</h1>${concepts.map(row).join('')}`);
console.log('ok');
