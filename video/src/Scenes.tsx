import React from 'react';
import {Easing} from 'remotion';
import {COL, CX, EP, GRAD, HEAD, LINES, M, SAFE, UI, VP, cardAt, clamp01, decay, lineById, mix, pseudo, scanCards, seg, sp, wordTimes} from './util';

const abs: React.CSSProperties = {position: 'absolute'};
const glass = (border = GRAD): React.CSSProperties => ({
  border: '2px solid transparent',
  background: `linear-gradient(160deg, rgba(34,30,74,.94), rgba(13,15,34,.95)) padding-box, ${border} border-box`,
});
const OUTLINE = '0 0 2px #0b0d1a, 3px 3px 0 #0b0d1a, -3px 3px 0 #0b0d1a, 3px -3px 0 #0b0d1a, -3px -3px 0 #0b0d1a, 0 8px 28px rgba(0,0,0,.7)';

// ---------- 1. HOOK: huge kinetic type, words light up as they are spoken
export const HookText: React.FC<{f: number}> = ({f}) => {
  if (f > M.l1 + 8) return null;
  const line = lineById('hook');
  const times = wordTimes(line);
  const layout: string[][] = EP.hook.layout;
  const big = EP.hook.big;
  const exit = seg(f, M.l1 - 10, M.l1 + 6, Easing.in(Easing.cubic));
  let wi = 0;
  return (
    <div style={{...abs, left: 80, top: 206, width: SAFE.r - 80}}>
      {layout.map((row, ri) => (
        <div
          key={ri}
          style={{
            display: 'flex',
            gap: 34,
            alignItems: 'flex-end',
            height: row[0] === big ? 340 : 172,
            transform: `translate(${exit * (ri % 2 ? 160 : -160)}px, ${-exit * (120 + ri * 40)}px) scale(${1 + exit * 0.25})`,
            transformOrigin: '0 50%',
            opacity: 1 - exit,
          }}
        >
          {row.map((w) => {
            const t = times[wi++] || {start: 0, end: 0};
            const lit = sp(f, ri === 0 ? -10 : t.start - 2, {damping: 11, stiffness: 190, mass: 0.7});
            const isBig = w === big;
            const current = f >= t.start - 2 && f < t.end;
            const size = isBig ? 380 : 182;
            const style: React.CSSProperties = {
              fontFamily: HEAD,
              fontWeight: 800,
              fontStretch: '75%',
              fontSize: size,
              lineHeight: 0.86,
              letterSpacing: isBig ? -8 : -3,
              display: 'inline-block',
              transformOrigin: '0 100%',
              transform: `scale(${mix(1.28, 1, lit)}) translateY(${(1 - lit) * -24}px)`,
              whiteSpace: 'nowrap',
            };
            if (lit < 0.02) {
              return (
                <span key={w} style={{...style, transform: 'none', color: 'transparent', WebkitTextStroke: `2px ${isBig ? 'rgba(34,211,238,.45)' : 'rgba(255,255,255,.28)'}`}}>
                  {w}
                </span>
              );
            }
            if (isBig) {
              return (
                <span key={w} style={{...style, filter: `drop-shadow(0 0 ${30 + 30 * decay(f, t.start, 10)}px rgba(124,92,255,.7)) drop-shadow(0 10px 0 rgba(11,13,26,.6))`}}>
                  <span style={{backgroundImage: 'linear-gradient(100deg,#9b82ff 0%,#7c5cff 25%,#22d3ee 75%,#a5f3ff 100%)', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent'}}>{w}</span>
                </span>
              );
            }
            return (
              <span key={w} style={{...style, color: current ? COL.cyan : '#fff', opacity: clamp01(lit * 1.6), textShadow: '0 8px 0 rgba(11,13,26,.55), 0 0 40px rgba(124,92,255,.45)'}}>
                {w}
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
};

// ---------- 2. PROFILE CARD
const Chip: React.FC<{text: string; f: number; at: number; accent?: boolean}> = ({text, f, at, accent}) => {
  const p = sp(f, at, {damping: 12, stiffness: 170});
  return (
    <div
      style={{
        fontFamily: UI,
        fontWeight: 700,
        fontSize: 34,
        color: '#fff',
        padding: '14px 26px',
        borderRadius: 999,
        background: accent ? 'rgba(34,211,238,.16)' : 'rgba(124,92,255,.2)',
        border: `2px solid ${accent ? 'rgba(34,211,238,.7)' : 'rgba(124,92,255,.75)'}`,
        transform: `scale(${mix(0.4, 1, p)})`,
        opacity: clamp01(p * 1.5),
        whiteSpace: 'nowrap',
      }}
    >
      {text}
    </div>
  );
};

export const ProfileCard: React.FC<{f: number}> = ({f}) => {
  const start = M.l1 - 6;
  if (f < start || f > M.takeoff + 20) return null;
  const P = EP.profile;
  const e = sp(f, start, {damping: 15, stiffness: 110});
  const ex = seg(f, M.takeoff - 4, M.takeoff + 14, Easing.in(Easing.cubic));
  const scanY = seg(f, start + 8, start + 40, (t) => t);
  const span = M.e1 - M.l1;
  return (
    <div style={{...abs, left: CX - 390, top: 330, width: 780, perspective: 1600}}>
      <div
        style={{
          ...glass(),
          borderRadius: 46,
          padding: '40px 46px 46px',
          transform: `translate(${(1 - e) * 340}px, ${(1 - e) * 60 - ex * 520}px) rotateY(${(1 - e) * -32}deg) rotateZ(${(1 - e) * 5}deg) scale(${1 - ex * 0.55})`,
          opacity: clamp01(e * 1.4) * (1 - ex),
          boxShadow: '0 40px 120px rgba(0,0,0,.55), 0 0 90px rgba(124,92,255,.28)',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
          <div style={{fontFamily: UI, fontWeight: 700, fontSize: 25, letterSpacing: 4, color: COL.muted, textTransform: 'uppercase'}}>{P.label}</div>
          <div style={{width: 14, height: 14, borderRadius: 7, background: COL.cyan, boxShadow: '0 0 18px #22d3ee'}} />
        </div>
        <div style={{display: 'flex', alignItems: 'center', gap: 30, marginTop: 26}}>
          <div style={{width: 132, height: 132, borderRadius: 66, background: GRAD, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: HEAD, fontWeight: 800, fontSize: 76, color: '#0b0d1a', flexShrink: 0}}>
            {P.name[0]}
          </div>
          <div>
            <div style={{fontFamily: HEAD, fontWeight: 800, fontSize: 104, lineHeight: 0.95, color: '#fff', letterSpacing: -2}}>{P.name}</div>
            <div style={{fontFamily: UI, fontWeight: 700, fontSize: 40, color: '#e9e6ff', marginTop: 8}}>{P.role}</div>
            <div style={{fontFamily: UI, fontWeight: 500, fontSize: 34, color: COL.muted, marginTop: 6, display: 'flex', alignItems: 'center', gap: 10}}>
              <svg width="26" height="30" viewBox="0 0 24 28"><path d="M12 0C5.4 0 0 5.2 0 11.7 0 20 12 28 12 28s12-8 12-16.3C24 5.2 18.6 0 12 0Zm0 16a4.4 4.4 0 1 1 0-8.8A4.4 4.4 0 0 1 12 16Z" fill="#22d3ee" /></svg>
              {P.city}
            </div>
          </div>
        </div>
        <div style={{height: 2, background: 'linear-gradient(90deg, rgba(124,92,255,.6), rgba(34,211,238,.1))', margin: '34px 0 26px'}} />
        <div style={{fontFamily: UI, fontWeight: 700, fontSize: 25, letterSpacing: 4, color: COL.cyan, textTransform: 'uppercase', marginBottom: 18}}>{P.cvLabel}</div>
        <div style={{display: 'flex', flexWrap: 'wrap', gap: 16}}>
          {P.chips.map((c: string, i: number) => (
            <Chip key={c} text={c} f={f} at={M.l1 + span * (0.35 + i * 0.16)} accent={i === 0} />
          ))}
        </div>
        {/* CV scan line */}
        <div style={{...abs, left: 0, right: 0, top: `${scanY * 100}%`, height: 120, marginTop: -60, opacity: scanY > 0 && scanY < 1 ? 1 : 0, background: 'linear-gradient(180deg, rgba(34,211,238,0), rgba(34,211,238,.22) 50%, rgba(34,211,238,0))'}} />
      </div>
    </div>
  );
};

// ---------- 3. THE SCAN: a sky full of wrong postings
const XIcon = ({c = COL.red}) => (
  <svg width="26" height="26" viewBox="0 0 24 24"><path d="M5 5l14 14M19 5 5 19" stroke={c} strokeWidth="3.6" strokeLinecap="round" /></svg>
);

export const ScanField: React.FC<{f: number}> = ({f}) => {
  if (f < M.scanStart - 2 || f > M.catch + 12) return null;
  const dim = 1 - seg(f, M.glow - 4, M.glow + 10);
  const cards = scanCards();
  return (
    <>
      {cards.map((c) => {
        const st = cardAt(c, f);
        if (!st) return null;
        const reject = st.p > 0.3;
        return (
          <div
            key={c.i}
            style={{
              ...abs,
              left: st.x - 270,
              top: st.y - 90,
              width: 540,
              transform: `scale(${st.scale}) rotate(${st.rot}deg)`,
              opacity: st.op * dim,
              borderRadius: 30,
              padding: '26px 30px',
              background: 'rgba(17,19,44,.92)',
              border: `2px solid ${reject ? 'rgba(255,92,122,.55)' : 'rgba(255,255,255,.14)'}`,
              boxShadow: '0 24px 60px rgba(0,0,0,.5)',
            }}
          >
            <div style={{display: 'flex', alignItems: 'center', gap: 12, fontFamily: UI, fontWeight: 700, fontSize: 24, color: COL.muted, letterSpacing: 3, textTransform: 'uppercase'}}>
              <div style={{width: 12, height: 12, borderRadius: 6, background: pseudo(c.i) > 0.5 ? COL.violet : COL.cyan}} />
              {c.post.board}
            </div>
            <div style={{fontFamily: HEAD, fontWeight: 700, fontSize: 42, lineHeight: 1.05, color: '#fff', marginTop: 12, opacity: reject ? 0.55 : 1}}>{c.post.title}</div>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 10,
                marginTop: 16,
                padding: '8px 18px',
                borderRadius: 999,
                background: 'rgba(255,92,122,.16)',
                border: '2px solid rgba(255,92,122,.7)',
                fontFamily: UI,
                fontWeight: 800,
                fontSize: 26,
                color: '#ff8fa5',
                opacity: reject ? 1 : 0,
                transform: `scale(${reject ? 1 : 0.6})`,
              }}
            >
              <XIcon />
              {c.post.why}
            </div>
          </div>
        );
      })}
    </>
  );
};

// ---------- HUD during the scan (outside the camera, inside the safe area)
export const Hud: React.FC<{f: number}> = ({f}) => {
  if (f < M.takeoff - 4 || f > M.l3) return null;
  const inP = sp(f, M.takeoff - 2, {damping: 16, stiffness: 130});
  const out = seg(f, M.catch + 20, M.catch + 34);
  const n = Math.round(mix(0, EP.hud.sites, seg(f, M.scanStart, M.glow, Easing.inOut(Easing.quad))));
  const found = f >= M.catch;
  const pop = found ? 1 + 0.25 * decay(f, M.catch, 5) : 1;
  return (
    <div
      style={{
        ...abs,
        left: CX - 380,
        top: 206,
        width: 760,
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '22px 34px',
        borderRadius: 34,
        background: 'rgba(11,13,26,.72)',
        border: '2px solid rgba(124,92,255,.5)',
        boxShadow: '0 20px 60px rgba(0,0,0,.45)',
        transform: `translateY(${(1 - inP) * -80 - out * 60}px)`,
        opacity: clamp01(inP) * (1 - out),
      }}
    >
      <div>
        <div style={{fontFamily: UI, fontWeight: 700, fontSize: 22, letterSpacing: 4, color: COL.muted, textTransform: 'uppercase'}}>{EP.hud.scouting}</div>
        <div style={{fontFamily: HEAD, fontWeight: 800, fontSize: 62, color: '#fff', lineHeight: 1.05, fontVariantNumeric: 'tabular-nums'}}>
          {n.toLocaleString('en-US')} <span style={{fontFamily: UI, fontSize: 30, fontWeight: 700, color: COL.muted}}>sites</span>
        </div>
      </div>
      <div style={{textAlign: 'right'}}>
        <div style={{fontFamily: UI, fontWeight: 700, fontSize: 22, letterSpacing: 4, color: COL.muted, textTransform: 'uppercase'}}>Fits</div>
        <div style={{fontFamily: HEAD, fontWeight: 800, fontSize: 62, lineHeight: 1.05, color: found ? COL.cyan : '#fff', transform: `scale(${pop})`, transformOrigin: '100% 50%', textShadow: found ? '0 0 30px rgba(34,211,238,.8)' : 'none'}}>
          {found ? 1 : 0}
        </div>
      </div>
    </div>
  );
};

// ---------- light rays
export const Rays: React.FC<{f: number; x: number; y: number; op: number; size?: number}> = ({f, x, y, op, size = 1500}) => {
  if (op <= 0.001) return null;
  return (
    <div
      style={{
        ...abs,
        left: x - size / 2,
        top: y - size / 2,
        width: size,
        height: size,
        opacity: op,
        transform: `rotate(${f * 0.35}deg)`,
        background: 'repeating-conic-gradient(from 0deg, rgba(34,211,238,.20) 0deg 5deg, rgba(124,92,255,0) 5deg 15deg, rgba(124,92,255,.16) 15deg 19deg, rgba(124,92,255,0) 19deg 30deg)',
        WebkitMaskImage: 'radial-gradient(closest-side, #000 8%, rgba(0,0,0,.5) 40%, transparent 100%)',
        maskImage: 'radial-gradient(closest-side, #000 8%, rgba(0,0,0,.5) 40%, transparent 100%)',
      }}
    />
  );
};

// ---------- 4. THE CATCH: the glowing posting becomes the job card
export function jobCardState(f: number) {
  if (f < M.glow) return null;
  const g = seg(f, M.glow, M.dive + 2, Easing.out(Easing.cubic));
  let cy = mix(VP[1], 740, g);
  let sc = mix(0.06, 0.58, g);
  let op = seg(f, M.glow, M.glow + 6);
  const c = sp(f, M.catch, {damping: 13, stiffness: 120});
  cy = mix(cy, 550, c);
  sc = mix(sc, 1, c);
  const ex = seg(f, M.l4 - 2, M.l4 + 16, Easing.in(Easing.cubic));
  cy -= ex * 900;
  op *= 1 - ex;
  const pulse = 0.5 + 0.5 * Math.sin(f * 0.35);
  const pre = 1 - seg(f, M.catch, M.catch + 20);
  return {cy, sc, op, pulse, pre, ex};
}

export const JobCard: React.FC<{f: number}> = ({f}) => {
  const s = jobCardState(f);
  if (!s || s.op <= 0.001) return null;
  const J = EP.job;
  const shadow = `0 0 ${(70 + 50 * s.pulse) * s.pre + 50}px rgba(34,211,238,${0.25 + 0.55 * s.pre}), 0 0 ${200 * s.pre + 40}px rgba(124,92,255,${0.2 + 0.4 * s.pre}), 0 40px 110px rgba(0,0,0,.55)`;
  return (
    <div
      style={{
        ...abs,
        left: CX - 390,
        top: s.cy - 220,
        width: 780,
        height: 440,
        transform: `scale(${s.sc})`,
        opacity: s.op,
        borderRadius: 46,
        padding: '38px 44px',
        boxSizing: 'border-box',
        ...glass('linear-gradient(120deg,#a48dff,#22d3ee)'),
        boxShadow: shadow,
      }}
    >
      <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
        <div style={{display: 'flex', alignItems: 'center', gap: 12, fontFamily: UI, fontWeight: 800, fontSize: 26, letterSpacing: 4, color: COL.cyan, textTransform: 'uppercase'}}>
          <div style={{width: 14, height: 14, borderRadius: 7, background: COL.cyan, boxShadow: '0 0 18px #22d3ee'}} />
          {J.kicker}
        </div>
        <div style={{fontFamily: UI, fontWeight: 700, fontSize: 24, color: '#e9e6ff', padding: '8px 18px', borderRadius: 999, border: '2px solid rgba(255,255,255,.25)'}}>{J.badge}</div>
      </div>
      <div style={{fontFamily: HEAD, fontWeight: 800, fontStretch: '90%', fontSize: 66, lineHeight: 1.0, color: '#fff', marginTop: 22, letterSpacing: -1}}>{J.title}</div>
      <div style={{fontFamily: UI, fontWeight: 700, fontSize: 40, color: '#e9e6ff', marginTop: 16}}>{J.company}</div>
      <div style={{display: 'flex', gap: 14, marginTop: 22}}>
        {J.chips.map((c: string, i: number) => (
          <div key={c} style={{fontFamily: UI, fontWeight: 700, fontSize: 30, color: '#fff', padding: '10px 22px', borderRadius: 999, background: i === 1 ? 'rgba(34,211,238,.16)' : 'rgba(124,92,255,.2)', border: `2px solid ${i === 1 ? 'rgba(34,211,238,.7)' : 'rgba(124,92,255,.7)'}`}}>
            {c}
          </div>
        ))}
      </div>
    </div>
  );
};

export const Burst: React.FC<{f: number}> = ({f}) => {
  const t = f - M.catch;
  if (t < 0 || t > 30) return null;
  const x = CX;
  const y = 790;
  const p = t / 30;
  const ring = Easing.out(Easing.cubic)(clamp01(t / 18));
  return (
    <>
      <div style={{...abs, left: x - 700, top: y - 700, width: 1400, height: 1400, opacity: Math.exp(-t / 7), background: 'radial-gradient(closest-side, rgba(255,255,255,.9), rgba(34,211,238,.55) 18%, rgba(124,92,255,.25) 45%, rgba(124,92,255,0) 70%)'}} />
      {[0, 6].map((d, k) => {
        const r = Easing.out(Easing.cubic)(clamp01((t - d) / 18));
        if (t < d) return null;
        return <div key={k} style={{...abs, left: x - 600 * r, top: y - 600 * r, width: 1200 * r, height: 1200 * r, borderRadius: '50%', border: `${10 * (1 - r) + 2}px solid rgba(${k ? '124,92,255' : '34,211,238'},${0.9 * (1 - r)})`}} />;
      })}
      {Array.from({length: 22}, (_, i) => {
        const a = (i / 22) * Math.PI * 2 + pseudo(i) * 0.3;
        const dist = 80 + ring * (380 + pseudo(i + 9) * 260);
        const len = 30 + (1 - p) * 70;
        return (
          <div
            key={i}
            style={{
              ...abs,
              left: x + Math.cos(a) * dist,
              top: y + Math.sin(a) * dist,
              width: len,
              height: 6,
              marginTop: -3,
              borderRadius: 6,
              transformOrigin: '0 50%',
              transform: `rotate(${(a * 180) / Math.PI}deg)`,
              opacity: 1 - p,
              background: i % 2 ? 'linear-gradient(90deg,#fff,#22d3ee)' : 'linear-gradient(90deg,#fff,#7c5cff)',
            }}
          />
        );
      })}
    </>
  );
};

// ---------- 5. WHY IT FITS
function parseWhy(s: string) {
  const out: {w: string; hi: boolean; p: string}[] = [];
  s.split('**').forEach((part, i) =>
    part
      .split(/\s+/)
      .filter(Boolean)
      .forEach((w) => {
        // punctuation that follows a highlight sticks to the word before it
        if (/^[.,:;!?]+$/.test(w) && out.length) out[out.length - 1].p += w;
        else out.push({w, hi: i % 2 === 1, p: ''});
      }),
  );
  return out;
}

export const WhyPanel: React.FC<{f: number}> = ({f}) => {
  const start = M.l3 - 6;
  if (f < start) return null;
  const J = EP.job;
  const e = sp(f, start, {damping: 15, stiffness: 120});
  const ex = seg(f, M.l4 - 2, M.l4 + 16, Easing.in(Easing.cubic));
  if (ex >= 1) return null;
  const words = parseWhy(J.why);
  const span = (M.e3 - M.l3) * 0.8;
  return (
    <div
      style={{
        ...abs,
        left: CX - 390,
        top: 796,
        width: 780,
        boxSizing: 'border-box',
        borderRadius: 40,
        padding: '34px 42px 38px 52px',
        background: 'linear-gradient(160deg, rgba(25,40,70,.94), rgba(13,15,34,.95))',
        border: '2px solid rgba(34,211,238,.45)',
        boxShadow: '0 30px 90px rgba(0,0,0,.5), 0 0 70px rgba(34,211,238,.18)',
        transform: `translateY(${(1 - e) * 90 - ex * 900}px) scale(${mix(0.94, 1, e)})`,
        opacity: clamp01(e * 1.5) * (1 - ex),
        overflow: 'hidden',
      }}
    >
      <div style={{...abs, left: 0, top: 0, bottom: 0, width: 12, background: 'linear-gradient(180deg,#7c5cff,#22d3ee)'}} />
      <div style={{display: 'flex', alignItems: 'center', gap: 12, fontFamily: UI, fontWeight: 800, fontSize: 27, letterSpacing: 4, color: COL.cyan, textTransform: 'uppercase'}}>
        <svg width="30" height="30" viewBox="0 0 24 24"><path d="M12 1l2.6 7.4L22 11l-7.4 2.6L12 21l-2.6-7.4L2 11l7.4-2.6Z" fill="#22d3ee" /></svg>
        {J.whyLabel}
      </div>
      <div style={{fontFamily: UI, fontWeight: 600, fontSize: 41, lineHeight: 1.3, color: '#fff', marginTop: 16}}>
        {words.map((w, i) => {
          const at = M.l3 + (span * i) / words.length;
          const on = seg(f, at - 2, at + 4);
          return (
            <span key={i} style={{opacity: mix(0.2, 1, on), color: w.hi ? COL.cyan : '#fff', fontWeight: w.hi ? 800 : 600}}>
              {w.w}
              <span style={{color: '#fff', fontWeight: 600}}>{w.p}</span>{' '}
            </span>
          );
        })}
      </div>
    </div>
  );
};

// ---------- 6. END CARD
export const EndCard: React.FC<{f: number}> = ({f}) => {
  if (f < M.endCard - 2) return null;
  const E = EP.end;
  const a = sp(f, M.endCard, {damping: 13, stiffness: 150});
  const b = sp(f, M.endCard + 5, {damping: 9, stiffness: 140, mass: 0.9});
  const c = sp(f, M.endCard + 14, {damping: 13, stiffness: 150});
  const d = sp(f, M.endCard + 21, {damping: 13, stiffness: 150});
  const shine = seg(f, M.endCard + 14, M.endCard + 44, (t) => t);
  return (
    <div style={{...abs, left: SAFE.l, width: SAFE.r - SAFE.l, top: 690, textAlign: 'center'}}>
      <div style={{fontFamily: HEAD, fontWeight: 800, fontStretch: '80%', fontSize: 122, lineHeight: 1, color: '#fff', letterSpacing: -2, transform: `translateY(${(1 - a) * 60}px)`, opacity: clamp01(a * 1.5), textShadow: '0 8px 0 rgba(11,13,26,.5)'}}>
        {E.kicker}
      </div>
      <div style={{height: 290, display: 'flex', justifyContent: 'center', alignItems: 'center', transform: `scale(${b})`, filter: 'drop-shadow(0 0 40px rgba(124,92,255,.7))'}}>
        <span
          style={{
            fontFamily: HEAD,
            fontWeight: 800,
            fontStretch: '75%',
            fontSize: 340,
            lineHeight: 0.9,
            letterSpacing: -6,
            backgroundImage: `linear-gradient(100deg, #7c5cff 0%, #22d3ee ${mix(-20, 120, shine) - 10}%, #ffffff ${mix(-20, 120, shine)}%, #22d3ee ${mix(-20, 120, shine) + 10}%, #7c5cff 130%)`,
            WebkitBackgroundClip: 'text',
            backgroundClip: 'text',
            color: 'transparent',
          }}
        >
          {E.number}
        </span>
      </div>
      <div style={{display: 'flex', justifyContent: 'center', marginTop: 18}}>
        <div style={{fontFamily: UI, fontWeight: 800, fontSize: 44, color: '#0b0d1a', padding: '18px 40px', borderRadius: 999, background: GRAD, boxShadow: '0 0 50px rgba(34,211,238,.45)', transform: `scale(${mix(0.5, 1, c)})`, opacity: clamp01(c * 1.6)}}>
          {E.cta}
        </div>
      </div>
      <div style={{fontFamily: HEAD, fontWeight: 700, fontSize: 74, color: '#fff', marginTop: 26, transform: `translateY(${(1 - d) * 40}px)`, opacity: clamp01(d * 1.5), letterSpacing: -1}}>{E.url}</div>
    </div>
  );
};

// ---------- word-by-word captions (lines after the hook)
function groupsOf(words: any[]) {
  const groups: any[][] = [];
  let cur: any[] = [];
  let chars = 0;
  for (const w of words) {
    if (cur.length && (chars + w.word.length > 17 || cur.length >= 4)) {
      groups.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(w);
    chars += w.word.length + 1;
    if (/[.,:]$/.test(w.word) && chars > 7) {
      groups.push(cur);
      cur = [];
      chars = 0;
    }
  }
  if (cur.length) groups.push(cur);
  return groups;
}

export const Captions: React.FC<{f: number}> = ({f}) => {
  const line = LINES.find((l) => l.id !== 'hook' && f >= l.start - 2 && f < l.end + 8);
  if (!line) return null;
  const words = wordTimes(line);
  const groups = groupsOf(words);
  let g = groups[0];
  for (const gr of groups) if (f >= gr[0].start - 2) g = gr;
  const pop = sp(f, g[0].start - 2, {damping: 12, stiffness: 220, mass: 0.6});
  const cy = line.id === 'end' ? 1448 : 1350;
  return (
    <div style={{...abs, left: SAFE.l, width: SAFE.r - SAFE.l, top: cy - 60, height: 120, display: 'flex', justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap', gap: '0 20px', transform: `translateY(${(1 - pop) * 22}px) scale(${mix(0.9, 1, pop)})`}}>
      {g.map((w: any, i: number) => {
        const cur = f >= w.start - 1 && f < w.end - 1;
        const said = f >= w.start - 1;
        return (
          <span
            key={i}
            style={{
              fontFamily: UI,
              fontWeight: 900,
              fontSize: 76,
              lineHeight: 1.1,
              color: cur ? COL.cyan : '#fff',
              opacity: said ? 1 : 0.78,
              display: 'inline-block',
              transform: `scale(${cur ? 1.1 : 1})`,
              textShadow: OUTLINE,
            }}
          >
            {w.word}
          </span>
        );
      })}
    </div>
  );
};
