import {Easing, interpolate, spring} from 'remotion';
import TIMING from './generated/timing.json';
import EPISODE from './generated/episode.json';

export const T: any = TIMING;
export const EP: any = EPISODE;
export const M: any = T.marks;
export const LINES: any[] = T.lines;
export const FPS = 30;
export const W = 1080;
export const H = 1920;

// TikTok safe area: keep text out of the bottom ~20% and right ~15%
export const SAFE = {l: 72, r: 910, t: 190, b: 1530};
export const CX = 491; // horizontal centre of the safe area

export const COL = {
  bg: '#0b0d1a',
  violet: '#7c5cff',
  cyan: '#22d3ee',
  ink: '#0b0d1a',
  text: '#f4f3ff',
  muted: 'rgba(226,224,255,.62)',
  red: '#ff5c7a',
};
export const GRAD = 'linear-gradient(100deg,#7c5cff 0%,#22d3ee 100%)';
export const HEAD = "'Brico', 'Satoshi', sans-serif";
export const UI = "'Satoshi', sans-serif";

const CL = {extrapolateLeft: 'clamp' as const, extrapolateRight: 'clamp' as const};
export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const seg = (f: number, a: number, b: number, ease: (t: number) => number = Easing.inOut(Easing.cubic)) =>
  b <= a ? (f >= a ? 1 : 0) : interpolate(f, [a, b], [0, 1], {...CL, easing: ease});
export const sp = (f: number, start: number, config: any = {damping: 14, stiffness: 140, mass: 0.9}) =>
  f < start ? 0 : spring({frame: f - start, fps: FPS, config});
export const decay = (f: number, start: number, tau: number) => (f < start ? 0 : Math.exp(-(f - start) / tau));

export function wordTimes(line: any) {
  const words: string[] = line.text.split(/\s+/).filter(Boolean);
  const w = words.map((x) => x.length + 2);
  const tot = w.reduce((a, b) => a + b, 0);
  const span = line.end - line.start;
  let c = 0;
  return words.map((word, i) => {
    const start = line.start + (span * c) / tot;
    c += w[i];
    return {word, start, end: line.start + (span * c) / tot};
  });
}

export const lineById = (id: string) => LINES.find((l) => l.id === id);

// ---------- flight velocity of the world (sky scroll), px per frame for the nearest layer
export function flightVel(f: number): [number, number] {
  let vx = -16;
  let vy = 0;
  let t = seg(f, M.l1 - 12, M.l1 + 10);
  vx = mix(vx, -2.5, t);
  t = seg(f, M.takeoff, M.takeoff + 14);
  vx = mix(vx, -2, t);
  vy = mix(vy, 26, t);
  t = seg(f, M.glow - 6, M.glow + 10);
  vy = mix(vy, 8, t);
  t = seg(f, M.dive - 2, M.dive + 6);
  vy = mix(vy, 42, t);
  t = seg(f, M.catch, M.catch + 14, Easing.out(Easing.cubic));
  vx = mix(vx, -0.6, t);
  vy = mix(vy, 0.8, t);
  t = seg(f, M.l4, M.l4 + 20);
  vx = mix(vx, 0, t);
  vy = mix(vy, -1.4, t);
  return [vx, vy];
}

const scrollCache: [number, number][] = [[0, 0]];
export function flightScroll(f: number): [number, number] {
  const n = Math.max(0, Math.floor(f));
  for (let k = scrollCache.length; k <= n; k++) {
    const p = scrollCache[k - 1];
    const v = flightVel(k - 1);
    scrollCache.push([p[0] + v[0], p[1] + v[1]]);
  }
  const base = scrollCache[n];
  const v = flightVel(n);
  const r = f - n;
  return [base[0] + v[0] * r, base[1] + v[1] * r];
}

// ---------- scan cards (the sky full of wrong postings)
export const VP: [number, number] = [CX, 690];
export const CARD_LIFE = 30;
export function scanCards() {
  const start = M.scanStart;
  const end = M.glow - 6;
  const n = 22;
  const spacing = Math.max(1, (end - start - 6) / n);
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const r = pseudo(i * 7.13 + 1.7);
    const right = i % 2 === 0;
    const ang = right ? 0.15 + r * 0.75 : Math.PI - 0.15 - r * 0.75;
    out.push({i, s: start + i * spacing, ang, swat: i % 3 === 1, post: EP.postings[i % EP.postings.length]});
  }
  return out;
}
export function pseudo(x: number) {
  const s = Math.sin(x * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}
export function cardAt(c: any, f: number) {
  const p = (f - c.s) / CARD_LIFE;
  if (p < 0 || p > 1) return null;
  const dist = Math.pow(p, 1.6) * 1050;
  let x = VP[0] + Math.cos(c.ang) * dist;
  let y = VP[1] + Math.sin(c.ang) * dist * 0.9;
  const scale = 0.14 + Math.pow(p, 2.1) * 1.45;
  let rot = Math.cos(c.ang) * 10 * p;
  let swatT = 0;
  if (c.swat && p > 0.46) {
    swatT = (p - 0.46) / 0.54;
    const dir = Math.cos(c.ang) > 0 ? 1 : -1;
    x += dir * swatT * swatT * 520;
    y -= swatT * 160;
    rot += dir * swatT * 220;
  }
  let op = p < 0.12 ? p / 0.12 : p > 0.78 ? (1 - p) / 0.22 : 1;
  return {p, x, y, scale, rot, op, swatT};
}
export function swatEvents() {
  return scanCards()
    .filter((c) => c.swat)
    .map((c) => c.s + CARD_LIFE * 0.46);
}
