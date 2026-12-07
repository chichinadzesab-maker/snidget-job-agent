import React from 'react';
import {AbsoluteFill, Audio, Easing, Img, Sequence, staticFile, useCurrentFrame} from 'remotion';
import STORY from './generated/story.json';
import {GRAD, HEAD, UI, clamp01, decay, mix, pseudo, seg, sp} from './util';

// "2:47 AM": a mini-story told over AI stills. Timeline comes from tts/story.py (src/generated/story.json).
export const S: any = STORY;
const SH: any = S.shots || {};
const range = (k: string): [number, number] => SH[k] || [0, 0];

// stills are 768x1376; cover 1080x1920 -> 1080x1935, centred
const IMG_W = 1080;
const IMG_H = 1935;
const IMG_TOP = (1920 - IMG_H) / 2;

// TikTok safe area: text stays out of the bottom 20% and the right 15%
const SAFE_L = 60;
const SAFE_R = 918;
const CXS = (SAFE_L + SAFE_R) / 2;

const Still: React.FC<{src: string; style?: React.CSSProperties}> = ({src, style}) => (
  <Img src={staticFile(src)} style={{position: 'absolute', left: 0, top: IMG_TOP, width: IMG_W, height: IMG_H, objectFit: 'cover', ...style}} />
);

// ---------------------------------------------------------------- particles
const Dust: React.FC<{f: number; n: number; color: string; seed: number; region?: [number, number, number, number]}> = ({f, n, color, seed, region = [0, 0, 1080, 1920]}) => {
  const [x0, y0, w, h] = region;
  return (
    <>
      {Array.from({length: n}).map((_, i) => {
        const r1 = pseudo(i * 3.7 + seed);
        const r2 = pseudo(i * 5.1 + seed * 2);
        const r3 = pseudo(i * 7.9 + seed * 3);
        const x = x0 + ((r1 * w + f * (0.25 + r3 * 0.4) + Math.sin(f / (40 + r2 * 30) + i) * 18) % w);
        const y = y0 + ((((r2 * h - f * (0.35 + r1 * 0.5)) % h) + h) % h);
        const size = 2 + r3 * 4;
        const op = (0.12 + r1 * 0.35) * (0.6 + 0.4 * Math.sin(f / (10 + r3 * 14) + i * 2));
        return <div key={i} style={{position: 'absolute', left: x, top: y, width: size, height: size, borderRadius: '50%', background: color, opacity: op, filter: 'blur(0.6px)'}} />;
      })}
    </>
  );
};

const Star: React.FC<{x: number; y: number; s: number; color: string; op: number; rot: number}> = ({x, y, s, color, op, rot}) => (
  <svg width={s} height={s} viewBox="-10 -10 20 20" style={{position: 'absolute', left: x - s / 2, top: y - s / 2, opacity: op, transform: `rotate(${rot}deg)`, filter: `drop-shadow(0 0 ${s * 0.35}px ${color})`}}>
    <path d="M0,-10 C1,-2 2,-1 10,0 C2,1 1,2 0,10 C-1,2 -2,1 -10,0 C-2,-1 -1,-2 0,-10 Z" fill={color} />
  </svg>
);

const SPARK_COLS = ['#ffffff', '#d9ccff', '#8ff3ff', '#ffb8f4', '#fff3b0'];
const Sparkles: React.FC<{f: number; start: number; cx: number; cy: number}> = ({f, start, cx, cy}) => {
  const t = f - start;
  if (t < 0) return null;
  const out: React.ReactNode[] = [];
  // rising, twinkling sparkles around the mascot
  for (let i = 0; i < 34; i++) {
    const life = 38 + pseudo(i * 2.3) * 30;
    const off = pseudo(i * 4.1) * life;
    const cyc = Math.floor((t + off) / life);
    const p = ((t + off) % life) / life;
    const r1 = pseudo(i * 1.3 + cyc * 9.7);
    const r2 = pseudo(i * 6.7 + cyc * 3.3);
    const x = cx + (r1 - 0.5) * 560 + Math.sin(p * 6 + i) * 14;
    const y = cy + 140 + (r2 - 0.5) * 300 - p * (220 + r2 * 160);
    const s = 12 + pseudo(i * 8.8) * 26;
    out.push(<Star key={'r' + i} x={x} y={y} s={s * (0.6 + 0.4 * Math.sin(p * Math.PI))} color={SPARK_COLS[i % SPARK_COLS.length]} op={Math.sin(p * Math.PI) * 0.95} rot={p * 90 + i * 20} />);
  }
  // the appearance burst
  if (t < 30) {
    for (let i = 0; i < 22; i++) {
      const a = (i / 22) * Math.PI * 2 + pseudo(i) * 0.4;
      const q = Easing.out(Easing.cubic)(t / 30);
      const d = q * (220 + pseudo(i * 3) * 260);
      out.push(<Star key={'b' + i} x={cx + Math.cos(a) * d} y={cy + Math.sin(a) * d * 0.85} s={22 + pseudo(i * 5) * 22} color={SPARK_COLS[(i + 2) % SPARK_COLS.length]} op={1 - q} rot={q * 180} />);
    }
  }
  return <>{out}</>;
};

// ---------------------------------------------------------------- shots
const Tired: React.FC<{f: number}> = ({f}) => {
  const [a, b] = range('s1');
  const p = seg(f, a, b + 6, Easing.inOut(Easing.sin));
  const s = mix(1.0, 1.14, p);
  // laptop flicker: slow breathing plus the odd dip when the screen changes
  const dip = pseudo(Math.floor(f / 4) * 1.31) > 0.86 ? -0.16 : 0;
  const glow = clamp01(0.42 + 0.1 * Math.sin(f * 0.37) + 0.06 * Math.sin(f * 1.9 + 1) + dip);
  return (
    <AbsoluteFill style={{transform: `scale(${s}) translateY(${p * 8}px)`, transformOrigin: '506px 600px'}}>
      <Still src="story247/tired.png" />
      <AbsoluteFill style={{background: 'radial-gradient(520px 640px at 880px 1000px, rgba(120,160,255,.85) 0%, rgba(90,120,255,.35) 40%, rgba(0,0,0,0) 75%)', mixBlendMode: 'screen', opacity: glow * 0.75}} />
      <AbsoluteFill style={{background: 'radial-gradient(260px 300px at 560px 640px, rgba(140,170,255,.7) 0%, rgba(0,0,0,0) 80%)', mixBlendMode: 'screen', opacity: glow * 0.35}} />
    </AbsoluteFill>
  );
};

const MASCOT: [number, number] = [717, 1180];
const Appears: React.FC<{f: number}> = ({f}) => {
  const [a, b] = range('s2');
  const p = seg(f, a, b, Easing.inOut(Easing.sin));
  const punch = 0.035 * decay(f, a, 6);
  const s = mix(1.03, 1.15, p) + punch;
  const bob = 2.5 * Math.sin((f - a) / 7);
  const bobX = 1.2 * Math.sin((f - a) / 11);
  return (
    <AbsoluteFill style={{transform: `translate(${bobX - p * 20}px, ${bob}px) scale(${s})`, transformOrigin: `${MASCOT[0]}px ${MASCOT[1]}px`}}>
      <Still src="story247/appears.png" />
      <AbsoluteFill style={{background: `radial-gradient(420px 420px at ${MASCOT[0]}px ${MASCOT[1]}px, rgba(170,140,255,.55) 0%, rgba(0,0,0,0) 75%)`, mixBlendMode: 'screen', opacity: 0.5 + 0.2 * Math.sin((f - a) / 6)}} />
      <Sparkles f={f} start={a} cx={MASCOT[0]} cy={MASCOT[1] - 60} />
    </AbsoluteFill>
  );
};

const Flight: React.FC<{f: number}> = ({f}) => {
  const [a, b] = range('flight');
  if (!S.flight) return null;
  const p = seg(f, a, b, (t) => t);
  const x = mix(150, -150, p);
  const streaks = Array.from({length: 26}).map((_, i) => {
    const r = pseudo(i * 2.9);
    const speed = 55 + r * 70;
    const len = 180 + pseudo(i * 4.4) * 420;
    const y = 120 + pseudo(i * 6.1) * 1680;
    const xx = 1200 - (((f - a) * speed + pseudo(i * 9.2) * 2400) % 2600);
    return <div key={i} style={{position: 'absolute', left: xx, top: y, width: len, height: 2 + r * 3, borderRadius: 3, background: 'linear-gradient(90deg, rgba(255,255,255,0), rgba(220,235,255,.75))', opacity: 0.25 + r * 0.45}} />;
  });
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{transform: `translateX(${x}px) scale(1.32)`, transformOrigin: '540px 960px'}}>
        <Still src={S.flight} />
      </AbsoluteFill>
      {streaks}
    </AbsoluteFill>
  );
};

const Morning: React.FC<{f: number}> = ({f}) => {
  const [a] = range('s4');
  const [e] = range('end');
  const w = seg(f, a - 16, a + 12, Easing.inOut(Easing.sin));
  const p = seg(f, a - 16, S.totalFrames, (t) => t);
  const s = mix(1.09, 1.02, p);
  const endT = seg(f, e, e + 16, Easing.out(Easing.cubic));
  // sunrise wipe: the morning rises from the bottom with a soft edge
  const edge = mix(-30, 130, w);
  const mask = w >= 1 ? 'none' : `linear-gradient(to top, #000 0%, #000 ${edge - 30}%, transparent ${edge}%)`;
  return (
    <AbsoluteFill style={{WebkitMaskImage: mask, maskImage: mask}}>
      <AbsoluteFill style={{transform: `translate(${mix(14, -14, p)}px, ${mix(10, -6, p)}px) scale(${s})`, transformOrigin: '630px 900px', filter: endT > 0 ? `blur(${endT * 18}px) brightness(${1 - endT * 0.42}) saturate(${1 + endT * 0.1})` : undefined}}>
        <Still src="story247/morning.png" />
        <Dust f={f} n={26} color="#ffe2a8" seed={9} region={[80, 120, 620, 900]} />
      </AbsoluteFill>
      <AbsoluteFill style={{background: 'radial-gradient(900px 700px at 540px 1900px, rgba(255,170,80,.9), rgba(255,120,60,0) 70%)', mixBlendMode: 'screen', opacity: Math.sin(w * Math.PI) * 0.8}} />
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- captions and end card
const CAP_Y: Record<string, number> = {s1: 300, s2: 250, s4: 400};
const SHADOW = '0 3px 6px rgba(0,0,0,.55), 0 6px 26px rgba(0,0,0,.55), 0 0 2px rgba(0,0,0,.5)';
// the morning frame is bright: a deeper warm shadow keeps white text readable over the window
const SHADOW_WARM = '0 2px 4px rgba(70,30,0,.75), 0 4px 14px rgba(70,30,0,.6), 0 8px 44px rgba(60,25,0,.7), 0 0 3px rgba(40,15,0,.6)';
const Captions: React.FC<{f: number}> = ({f}) => {
  const c = (S.captions || []).find((x: any) => f >= x.start && f <= x.end);
  if (!c) return null;
  const pop = sp(f, c.start, {damping: 11, stiffness: 260, mass: 0.55});
  const out = 1 - seg(f, c.end - 3, c.end);
  const snid = c.who === 'snidget';
  const big = c.who === 'text' && c.pos === 's1';
  return (
    <div style={{position: 'absolute', left: SAFE_L, width: SAFE_R - SAFE_L, top: CAP_Y[c.pos] - 120, height: 240, display: 'flex', alignItems: 'center', justifyContent: 'center'}}>
      <div
        style={{
          fontFamily: HEAD,
          fontWeight: 800,
          fontSize: big ? 118 : c.text.length > 18 ? 74 : 88,
          lineHeight: 1.08,
          letterSpacing: '-0.01em',
          textAlign: 'center',
          color: '#fff',
          textShadow: (c.pos === 's4' ? SHADOW_WARM : SHADOW) + (snid ? ', 0 0 30px rgba(160,130,255,.75)' : ''),
          opacity: out * clamp01(pop * 3),
          transform: `scale(${mix(0.6, 1, pop)}) translateY(${(1 - pop) * 26}px)`,
        }}
      >
        {c.text}
      </div>
    </div>
  );
};

const EndCard: React.FC<{f: number}> = ({f}) => {
  const [e] = range('end');
  if (f < e) return null;
  const a = sp(f, e + 2, {damping: 12, stiffness: 170, mass: 0.7});
  const b = sp(f, e + 10, {damping: 13, stiffness: 190, mass: 0.6});
  const c = sp(f, e + 18, {damping: 12, stiffness: 210, mass: 0.6});
  const glow = 0.6 + 0.2 * Math.sin((f - e) / 9);
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{background: 'rgba(12,8,24,.32)', opacity: seg(f, e, e + 14)}} />
      <div style={{position: 'absolute', left: SAFE_L, width: SAFE_R - SAFE_L, top: 600, display: 'flex', flexDirection: 'column', alignItems: 'center'}}>
        <div style={{fontFamily: HEAD, fontWeight: 800, fontStretch: '85%', fontSize: 172, letterSpacing: '-0.03em', color: '#fff', lineHeight: 1, opacity: clamp01(a * 2), transform: `scale(${mix(0.7, 1, a)})`, textShadow: `0 6px 30px rgba(0,0,0,.45), 0 0 50px rgba(150,120,255,${glow})`}}>
          Snidget
        </div>
        <div style={{marginTop: 34, fontFamily: UI, fontWeight: 800, fontSize: 64, color: '#fff', opacity: clamp01(b * 2), transform: `translateY(${(1 - b) * 30}px)`, textShadow: SHADOW}}>snidget.online</div>
        <div style={{marginTop: 36, padding: '18px 44px', borderRadius: 999, background: GRAD, fontFamily: UI, fontWeight: 900, fontSize: 52, color: '#fff', opacity: clamp01(c * 2), transform: `scale(${mix(0.7, 1, c)})`, boxShadow: '0 10px 40px rgba(60,40,160,.45)', textShadow: '0 2px 8px rgba(20,10,60,.35)'}}>
          3 free searches
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- composition
const voicedAt = (f: number) => {
  let v = 0;
  for (const [a, b] of S.voiced || []) v = Math.max(v, seg(f, a - 4, a + 2) * (1 - seg(f, b, b + 8)));
  return v;
};

export const Story: React.FC = () => {
  const f = useCurrentFrame();
  const s1b = range('s1')[1];
  const s2a = range('s2')[0];
  const s4a = range('s4')[0];
  const flash = Math.max(seg(f, s2a - 4, s2a, Easing.in(Easing.quad)) * (f <= s2a ? 1 : 0), f >= s2a ? decay(f, s2a, 6) : 0);
  const show = (k: string, pre = 0, post = 0) => {
    const [a, b] = range(k);
    return f >= a - pre && f < b + post;
  };
  return (
    <AbsoluteFill style={{background: '#070814', overflow: 'hidden'}}>
      {f < s1b + 1 && <Tired f={f} />}
      {f < s1b && <Dust f={f} n={34} color="#cfd8ff" seed={3} />}
      {show('s2', 0, 1) && <Appears f={f} />}
      {S.flight && show('flight', 0, 1) && <Flight f={f} />}
      {f >= s4a - 16 && <Morning f={f} />}
      <AbsoluteFill style={{background: 'radial-gradient(130% 90% at 50% 45%, rgba(0,0,0,0) 58%, rgba(0,0,0,.45) 100%)'}} />
      {flash > 0.004 && <AbsoluteFill style={{background: `rgba(235,240,255,${0.92 * flash})`}} />}
      <Captions f={f} />
      <EndCard f={f} />
      {(S.lines || []).map((l: any) => (
        <Sequence key={l.id} from={l.start} layout="none">
          <Audio src={staticFile(l.audio)} />
        </Sequence>
      ))}
      {(S.sfx || []).map((s: any, i: number) => (
        <Sequence key={'sfx' + i} from={s.frame} layout="none">
          <Audio src={staticFile(s.src)} volume={s.duck ? (q: number) => s.volume * (1 - s.duck * voicedAt(q + s.frame)) : s.volume} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};

export const storyFrames = Math.max(1, S.totalFrames || 30);
