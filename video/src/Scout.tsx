import React from 'react';
import {Easing} from 'remotion';
import {CARD_LIFE, CX, LINES, M, cardAt, decay, mix, pseudo, scanCards, seg, sp, swatEvents, flightVel} from './util';

// The Scout, exactly as drawn in src/ui/flight.js charSVG(), with animatable wing, eyes, pupils and mouth.
export const MOUTH: Record<string, string> = {
  happy: 'M31 38.5q5.5 6 11 0q-5.5 3-11 0Z',
  wow: 'M34.6 39.6a2 2.4 0 1 0 4 0a2 2.4 0 1 0 -4 0Z',
  proud: 'M30 37.8q6.5 8 13 0q-6.5 2.6-13 0Z',
  calm: 'M32 39.6q4.5 2.2 9 0q-4.5 1.2-9 0Z',
};

export const Scout: React.FC<{id: string; size: number; wing: number; mouth: string; look: [number, number]; blink: number}> = ({
  id,
  size,
  wing,
  mouth,
  look,
  blink,
}) => {
  const px = look[0] * 1.45;
  const py = look[1] * 1.35;
  const sy = 1 - 0.92 * blink;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} style={{overflow: 'visible', display: 'block'}}>
      <defs>
        <linearGradient id={id} x1="10" y1="58" x2="54" y2="8" gradientUnits="userSpaceOnUse">
          <stop stopColor="#7c5cff" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
        <linearGradient id={id + 'w'} x1="0" y1="20" x2="20" y2="38" gradientUnits="userSpaceOnUse">
          <stop stopColor="#22d3ee" />
          <stop offset="1" stopColor="#7c5cff" />
        </linearGradient>
      </defs>
      <g transform="rotate(-8 32 34)">
        <g transform={`rotate(${wing.toFixed(2)} 19.5 29)`}>
          <path fill={`url(#${id}w)`} d="M19.5 28C13 22 8 19.5 1 19.5c1.5 3.5 3.5 6 6 7.5-2 .3-3.5.8-5 1.8 4.5 6 10 9.4 17.5 10.2Z" />
        </g>
        <path fill={`url(#${id})`} d="M27 12h8.5v10a2.5 2.5 0 0 0 2.5 2.5h10V47a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7V19a7 7 0 0 1 7-7Z" />
        <path fill="#22d3ee" opacity=".85" d="M38.5 12 48 21.5h-7.5a2 2 0 0 1-2-2Z" />
        <g stroke="#fff" strokeOpacity=".38" strokeWidth="1.6" strokeLinecap="round">
          <path d="M25 46.5h9" />
          <path d="M25 50h14" />
          <path d="M25 17.5h6" />
        </g>
        <g transform={`translate(0 30) scale(1 ${sy.toFixed(3)}) translate(0 -30)`}>
          <circle cx="31.5" cy="30" r="4" fill="#fff" />
          <circle cx="41.5" cy="30" r="4" fill="#fff" />
          <circle cx={31.5 + px} cy={30 + py} r="2.1" fill="#0b0d1a" />
          <circle cx={41.5 + px} cy={30 + py} r="2.1" fill="#0b0d1a" />
        </g>
        <path fill="#0b0d1a" d={MOUTH[mouth] || MOUTH.happy} />
      </g>
    </svg>
  );
};

// ---------- where the Scout is, frame by frame
export function scoutPos(f: number) {
  let x = mix(150, 640, seg(f, 0, M.l1, (t) => t));
  let y = 1345 + Math.sin(f * 0.11) * 18;
  let size = 320;
  let tilt = -6 + Math.sin(f * 0.09) * 3;
  // perched beside the profile card
  let t = seg(f, M.l1 - 10, M.l1 + 14);
  x = mix(x, 770, t);
  y = mix(y, 1125 + Math.sin(f * 0.08) * 14, t);
  size = mix(size, 250, t);
  tilt = mix(tilt, -3 + Math.sin(f * 0.07) * 2, t);
  // takeoff into the scan
  t = sp(f, M.takeoff, {damping: 12, stiffness: 90});
  x = mix(x, CX + Math.sin(f * 0.05) * 40, t);
  y = mix(y, 1200 + Math.sin(f * 0.13) * 16, t);
  size = mix(size, 300, t);
  tilt = mix(tilt, Math.sin(f * 0.1) * 6, t);
  // swats
  for (const e of swatEvents()) {
    const k = Math.exp(-Math.pow((f - e) / 3.2, 2));
    tilt += k * 14 * (Math.round(e) % 2 ? 1 : -1);
  }
  // dive to the glowing posting
  t = seg(f, M.dive, M.catch, Easing.in(Easing.cubic));
  x = mix(x, CX, t);
  y = mix(y, 880, t);
  size = mix(size, 230, t);
  tilt = mix(tilt, -16, t);
  // perched on the job card
  t = sp(f, M.catch, {damping: 11, stiffness: 110});
  x = mix(x, 832, t);
  y = mix(y, 276 + Math.sin(f * 0.07) * 3, t);
  size = mix(size, 170, t);
  tilt = mix(tilt, 6, t);
  // proud finale
  t = sp(f, M.l4, {damping: 13, stiffness: 80});
  x = mix(x, CX, t);
  y = mix(y, 470 + Math.sin(f * 0.08) * 10, t);
  size = mix(size, 360, t);
  tilt = mix(tilt, -8 + Math.sin(f * 0.06) * 2, t);
  return {x, y, size, tilt};
}

function wingParams(f: number): [number, number, number] {
  let spd = 0.95;
  let amp = 1;
  let base = 0;
  let t = seg(f, M.l1 - 10, M.l1 + 12);
  spd = mix(spd, 0.55, t);
  amp = mix(amp, 0.55, t);
  t = seg(f, M.takeoff - 2, M.takeoff + 8);
  spd = mix(spd, 1.05, t);
  amp = mix(amp, 1, t);
  t = seg(f, M.glow, M.glow + 10);
  spd = mix(spd, 0.7, t);
  amp = mix(amp, 0.7, t);
  t = seg(f, M.dive, M.dive + 6);
  spd = mix(spd, 0.4, t);
  amp = mix(amp, 0.12, t);
  base = mix(base, -36, t);
  t = seg(f, M.catch, M.catch + 14);
  spd = mix(spd, 0.35, t);
  amp = mix(amp, 0.35, t);
  base = mix(base, 0, t);
  t = seg(f, M.catch + 18, M.catch + 32);
  amp = mix(amp, 0.12, t);
  spd = mix(spd, 0.22, t);
  t = seg(f, M.l4, M.l4 + 8);
  spd = mix(spd, 0.46, t);
  amp = mix(amp, 1.25, t);
  base = mix(base, -6, t);
  let sw = 0;
  for (const e of swatEvents()) sw = Math.max(sw, Math.exp(-Math.pow((f - e) / 3, 2)));
  return [spd + sw * 0.5, amp + sw * 0.7, base];
}

const phaseCache: number[] = [0];
function wingPhase(f: number) {
  const n = Math.max(0, Math.floor(f));
  for (let k = phaseCache.length; k <= n; k++) phaseCache.push(phaseCache[k - 1] + wingParams(k - 1)[0]);
  return phaseCache[n] + (f - n) * wingParams(n)[0];
}

export function wingAngle(f: number) {
  const [, amp, base] = wingParams(f);
  return base + Math.sin(wingPhase(f)) * 32 * amp;
}

function talking(f: number) {
  for (const l of LINES) {
    if (f >= l.start && f < l.end - 1) {
      const k = Math.floor((f - l.start) / 3.5);
      return pseudo(k * 3.7 + l.start) > 0.45 ? 'wow' : 'calm';
    }
  }
  return null;
}

export function mouthAt(f: number) {
  const tk = talking(f);
  if (tk) return tk;
  if (f >= M.l4) return 'proud';
  if (f >= M.catch) return 'happy';
  if (f >= M.glow) return 'wow';
  if (f >= M.takeoff) return 'calm';
  return 'happy';
}

export function blinkAt(f: number) {
  let b = 0;
  for (let i = 0; i < 20; i++) {
    const at = 24 + i * 78 + Math.floor(pseudo(i + 0.5) * 30);
    const d = Math.abs(f - at);
    if (d < 3.5) b = Math.max(b, 1 - d / 3.5);
  }
  return b;
}

export function lookAt(f: number, pos: {x: number; y: number}): [number, number] {
  let lx = 0.75 + Math.sin(f * 0.05) * 0.2;
  let ly = -0.1 + Math.sin(f * 0.07) * 0.15;
  let t = seg(f, M.l1 - 6, M.l1 + 6);
  lx = mix(lx, -0.85, t);
  ly = mix(ly, -0.75, t);
  t = seg(f, M.takeoff, M.takeoff + 6);
  // scan: dart to the newest card in view
  let tx = 0;
  let ty = -0.8;
  let best = -1;
  for (const c of scanCards()) {
    const st = cardAt(c, f);
    if (st && st.p > 0.15 && st.p < 0.72 && c.s > best) {
      best = c.s;
      const dx = st.x - pos.x;
      const dy = st.y - pos.y;
      const n = Math.hypot(dx, dy) || 1;
      tx = dx / n;
      ty = dy / n;
    }
  }
  lx = mix(lx, tx, t);
  ly = mix(ly, ty, t);
  t = seg(f, M.glow, M.glow + 5);
  lx = mix(lx, 0, t);
  ly = mix(ly, -1, t);
  t = seg(f, M.catch + 4, M.catch + 12);
  lx = mix(lx, -0.8 + Math.sin(f * 0.045) * 0.25, t);
  ly = mix(ly, 0.75, t);
  t = seg(f, M.l4, M.l4 + 10);
  lx = mix(lx, 0, t);
  ly = mix(ly, 0.1, t);
  t = seg(f, M.endCard, M.endCard + 6) * (1 - seg(f, M.endCard + 26, M.endCard + 32));
  ly = mix(ly, 0.9, t);
  return [lx, ly];
}

// ---------- the rig: trails, streaks and the bird itself
export const ScoutRig: React.FC<{f: number}> = ({f}) => {
  const s = scoutPos(f);
  const prev = scoutPos(Math.max(0, f - 4));
  const sky = flightVel(f);
  const ev = [(s.x - prev.x) / 4 - sky[0] * 0.6, (s.y - prev.y) / 4 - sky[1] * 0.6];
  const speed = Math.hypot(ev[0], ev[1]);
  const trail = Math.max(0, Math.min(1, (speed - 4) / 16));
  const dir = speed > 0.01 ? [ev[0] / speed, ev[1] / speed] : [1, 0];
  const wing = wingAngle(f);
  const mouth = mouthAt(f);
  const look = lookAt(f, s);
  const blink = blinkAt(f);
  const proud = sp(f, M.l4 + 4, {damping: 9, stiffness: 120});
  const squash = 1 + Math.sin(wingPhase(f)) * 0.025 + proud * 0.04 * Math.sin(f * 0.25) * (1 - seg(f, M.e4, M.e4 + 20));
  const catchGlow = decay(f, M.catch, 10);
  const glow = s.size * (0.07 + catchGlow * 0.25 + seg(f, M.glow, M.catch) * 0.06);
  const ghostOn = trail > 0.03 && !(f >= M.catch - 1 && f < M.l4 + 2);
  const ghosts = ghostOn ? [1, 2, 3, 4] : [];
  const angle = (Math.atan2(dir[1], dir[0]) * 180) / Math.PI;
  return (
    <>
      {trail > 0.03 &&
        [-0.2, 0, 0.2].map((o, i) => {
          const len = speed * 12 * trail + 40;
          const px = -dir[1] * o * s.size;
          const py = dir[0] * o * s.size;
          return (
            <div
              key={'st' + i}
              style={{
                position: 'absolute',
                left: s.x + px,
                top: s.y + py - 3,
                width: len,
                height: i === 1 ? 8 : 4,
                borderRadius: 8,
                transformOrigin: '0 50%',
                transform: `rotate(${angle + 180}deg)`,
                background: `linear-gradient(90deg, rgba(34,211,238,${0.55 * trail}), rgba(124,92,255,${0.25 * trail}) 45%, rgba(124,92,255,0))`,
              }}
            />
          );
        })}
      {ghosts.map((k) => {
        const gx = s.x - ev[0] * k * 2.4;
        const gy = s.y - ev[1] * k * 2.4;
        return (
          <div
            key={'g' + k}
            style={{
              position: 'absolute',
              left: gx - s.size / 2,
              top: gy - s.size / 2,
              opacity: 0.16 * (1 - k / 5) * trail,
              transform: `rotate(${s.tilt}deg)`,
            }}
          >
            <Scout id={'gh' + k} size={s.size} wing={wingAngle(f - k)} mouth={mouth} look={look} blink={0} />
          </div>
        );
      })}
      <div
        style={{
          position: 'absolute',
          left: s.x - s.size / 2,
          top: s.y - s.size / 2,
          transform: `rotate(${s.tilt}deg) scale(${1 / squash}, ${squash})`,
          filter: `drop-shadow(0 0 ${glow.toFixed(1)}px rgba(124,92,255,.75)) drop-shadow(0 ${(s.size * 0.06).toFixed(1)}px ${(s.size * 0.08).toFixed(1)}px rgba(0,0,0,.45))`,
        }}
      >
        <Scout id="hero" size={s.size} wing={wing} mouth={mouth} look={look} blink={blink} />
      </div>
    </>
  );
};

export {CARD_LIFE};
