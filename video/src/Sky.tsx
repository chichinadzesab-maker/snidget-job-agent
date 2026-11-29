import React from 'react';
import {AbsoluteFill, Easing, random} from 'remotion';
import {H, M, W, flightScroll, flightVel, mix, seg, sp} from './util';

const LAYERS = [
  {n: 150, k: 0.12, r0: 0.8, r1: 1.8, a: 0.55, seed: 'far'},
  {n: 70, k: 0.38, r0: 1.3, r1: 2.6, a: 0.75, seed: 'mid'},
  {n: 26, k: 1, r0: 2.2, r1: 3.6, a: 0.95, seed: 'near'},
];
const STARS = LAYERS.map((L) =>
  Array.from({length: L.n}, (_, i) => ({
    x: random(L.seed + 'x' + i) * (W + 80),
    y: random(L.seed + 'y' + i) * (H + 80),
    r: L.r0 + random(L.seed + 'r' + i) * (L.r1 - L.r0),
    tw: random(L.seed + 't' + i) * 6.28,
    hue: random(L.seed + 'h' + i),
  })),
);
const mod = (v: number, m: number) => ((v % m) + m) % m;

function makeSkyline(seed: string, minH: number, maxH: number, landmark: boolean) {
  const out: any[] = [];
  let x = 0;
  let i = 0;
  while (x < W - 50) {
    const w = 46 + random(seed + 'w' + i) * 84;
    let h = minH + Math.pow(random(seed + 'h' + i), 1.6) * (maxH - minH);
    let crown = 0;
    if (landmark && x > 560 && x < 700 && !out.some((b) => b.crown)) {
      h = maxH * 1.25;
      crown = 1;
    }
    const lights: any[] = [];
    for (let r = 0; r < Math.floor(h / 26); r++)
      for (let c = 0; c < Math.floor(w / 20); c++) {
        const v = random(seed + 'l' + i + '-' + r + '-' + c);
        if (v < 0.16) lights.push({x: x + 8 + c * 20, y: 520 - h + 16 + r * 26, warm: v < 0.1});
      }
    out.push({x, w, h, crown, lights});
    x += w + 4 + random(seed + 'g' + i) * 10;
    i++;
  }
  return out;
}
const FAR_CITY = makeSkyline('cityfar', 60, 230, false);
const NEAR_CITY = makeSkyline('citynear', 50, 300, true);

const City: React.FC<{data: any[]; fill: string; lightOp: number; rim: string}> = ({data, fill, lightOp, rim}) => (
  <svg width={W} height={520} viewBox={`0 0 ${W} 520`} style={{position: 'absolute', left: 0, bottom: 0}}>
    {data.map((b, i) => (
      <g key={i}>
        {b.crown ? (
          <path
            d={`M${b.x} 520V${520 - b.h + 40}L${b.x + b.w * 0.25} ${520 - b.h}L${b.x + b.w * 0.5} ${520 - b.h + 34}L${b.x + b.w * 0.75} ${520 - b.h}L${b.x + b.w} ${520 - b.h + 40}V520Z`}
            fill={fill}
          />
        ) : (
          <rect x={b.x} y={520 - b.h} width={b.w} height={b.h} fill={fill} />
        )}
        <rect x={b.x} y={520 - b.h + (b.crown ? 38 : 0)} width={b.w} height={2} fill={rim} />
        {b.lights.map((l: any, j: number) => (
          <rect key={j} x={l.x} y={l.y} width={7} height={9} rx={1} fill={l.warm ? '#ffd38a' : '#7fe9ff'} opacity={lightOp * (l.warm ? 0.7 : 0.5)} />
        ))}
      </g>
    ))}
  </svg>
);

const Tiled: React.FC<{off: number; dy: number; children: React.ReactNode}> = ({off, dy, children}) => (
  <div style={{position: "absolute", left: 0, bottom: 0, width: W, height: 520, transform: `translateY(${dy}px)`}}>
    <div style={{position: "absolute", left: off - W, bottom: 0, width: W, height: 520}}>{children}</div>
    <div style={{position: "absolute", left: off, bottom: 0, width: W, height: 520}}>{children}</div>
  </div>
);

export const Sky: React.FC<{f: number; cam: any}> = ({f, cam}) => {
  const [sx, sy] = flightScroll(f);
  const [vx, vy] = flightVel(f);
  const speed = Math.hypot(vx, vy);
  const angle = (Math.atan2(vy, vx) * 180) / Math.PI + 90;
  // the city drops away as we climb, and comes back for the finale
  let drop = mix(0, 900, seg(f, M.takeoff, M.takeoff + 34, Easing.in(Easing.cubic)));
  drop = mix(drop, 160, sp(f, M.l4, {damping: 18, stiffness: 50}));
  const nebY = sy * 0.035;
  return (
    <AbsoluteFill style={{background: 'linear-gradient(180deg,#07081a 0%,#0b0d1a 38%,#120f30 78%,#1a1240 100%)'}}>
      {/* nebulae */}
      <div style={{position: 'absolute', inset: 0, transform: `translate(${cam.x * 0.15}px, ${cam.y * 0.15 + nebY}px) scale(${1 + (cam.s - 1) * 0.2})`}}>
        <div style={{position: 'absolute', left: -380, top: 120 + Math.sin(f * 0.01) * 30, width: 1300, height: 1100, background: 'radial-gradient(closest-side, rgba(124,92,255,.30), rgba(124,92,255,.08) 55%, rgba(124,92,255,0))'}} />
        <div style={{position: 'absolute', left: 380, top: 640 + Math.cos(f * 0.012) * 30, width: 1100, height: 1000, background: 'radial-gradient(closest-side, rgba(34,211,238,.20), rgba(34,211,238,.05) 55%, rgba(34,211,238,0))'}} />
        <div style={{position: 'absolute', left: -200, top: -520, width: 1500, height: 900, background: 'radial-gradient(closest-side, rgba(170,80,255,.16), rgba(170,80,255,0))'}} />
        <div style={{position: 'absolute', left: -300, top: 760, width: 1700, height: 260, transform: 'rotate(-24deg)', background: 'radial-gradient(closest-side, rgba(180,200,255,.10), rgba(180,200,255,0))'}} />
      </div>
      {/* stars in three depth layers */}
      {LAYERS.map((L, li) => (
        <div key={li} style={{position: 'absolute', inset: 0, transform: `scale(${1 + (cam.s - 1) * L.k})`, transformOrigin: '491px 900px'}}>
          {STARS[li].map((s, i) => {
            const x = mod(s.x + sx * L.k + cam.x * L.k * 0.5, W + 80) - 40;
            const y = mod(s.y + sy * L.k + cam.y * L.k * 0.5, H + 80) - 40;
            const tw = 0.55 + 0.45 * Math.sin(f * 0.09 + s.tw);
            const color = s.hue < 0.18 ? '165,140,255' : s.hue < 0.32 ? '120,230,255' : '255,255,255';
            const v = speed * L.k;
            if (v > 3.5) {
              const len = s.r + v * 2.4;
              return (
                <div
                  key={i}
                  style={{
                    position: 'absolute',
                    left: x - s.r / 2,
                    top: y,
                    width: s.r,
                    height: len,
                    borderRadius: s.r,
                    transformOrigin: '50% 0',
                    transform: `rotate(${angle}deg)`,
                    background: `linear-gradient(180deg, rgba(${color},${L.a * tw}), rgba(${color},0))`,
                  }}
                />
              );
            }
            return (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: x - s.r,
                  top: y - s.r,
                  width: s.r * 2,
                  height: s.r * 2,
                  borderRadius: '50%',
                  background: `rgba(${color},${L.a * tw})`,
                  boxShadow: li === 2 ? `0 0 ${s.r * 4}px rgba(${color},${0.5 * tw})` : undefined,
                }}
              />
            );
          })}
        </div>
      ))}
      {/* horizon glow + Austin-ish skyline, two depths */}
      <div style={{position: 'absolute', left: 0, right: 0, bottom: 0, height: 900, transform: `translateY(${drop * 0.6 + cam.y * 0.3}px)`, background: 'radial-gradient(60% 55% at 50% 100%, rgba(124,92,255,.45), rgba(34,211,238,.10) 55%, rgba(124,92,255,0) 80%)'}} />
      <Tiled off={mod(sx * 0.05 + cam.x * 0.3, W)} dy={drop * 0.75 + cam.y * 0.3 + 40}>
        <City data={FAR_CITY} fill="#15153a" lightOp={0.5} rim="rgba(124,92,255,.35)" />
      </Tiled>
      <Tiled off={mod(sx * 0.12 + cam.x * 0.6, W)} dy={drop + cam.y * 0.6 + 70}>
        <City data={NEAR_CITY} fill="#070817" lightOp={1} rim="rgba(34,211,238,.45)" />
      </Tiled>
    </AbsoluteFill>
  );
};
