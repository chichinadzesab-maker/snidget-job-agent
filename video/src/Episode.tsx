import React from 'react';
import {AbsoluteFill, Audio, Easing, Sequence, staticFile, useCurrentFrame} from 'remotion';
import {Sky} from './Sky';
import {ScoutRig} from './Scout';
import {Burst, Captions, EndCard, HookText, Hud, JobCard, ProfileCard, Rays, ScanField, WhyPanel} from './Scenes';
import {CX, LINES, M, T, VP, decay, mix, seg, sp} from './util';

function cameraAt(f: number) {
  let s = mix(1, 1.06, seg(f, 0, M.l1, (t) => t));
  let x = 0;
  let y = 0;
  let r = 0;
  let t = seg(f, M.l1 - 8, M.l1 + 14);
  s = mix(s, 1, t);
  // scan: slow roll and push
  t = seg(f, M.takeoff, M.takeoff + 20);
  s = mix(s, 1.04 + 0.02 * Math.sin((f - M.takeoff) / 14), t);
  r = mix(r, Math.sin((f - M.takeoff) / 22) * 1.8, t);
  // the glow: push in on the posting
  t = seg(f, M.glow, M.catch, Easing.inOut(Easing.cubic));
  s = mix(s, 1.13, t);
  r = mix(r, 0, t);
  y = mix(y, 40, t);
  // catch: punch then settle
  t = sp(f, M.catch, {damping: 16, stiffness: 90});
  s = mix(s, 1, t) + 0.07 * decay(f, M.catch, 5);
  y = mix(y, 0, t);
  // finale: gentle pull back
  t = seg(f, M.l4, M.l4 + 24);
  s = mix(s, 1.0 + 0.02 * seg(f, M.l4, T.totalFrames, (q) => q), t);
  // shakes on the "2,700" slam and on the catch
  const k = 9 * decay(f, M.slam, 4) + 16 * decay(f, M.catch, 4);
  x += Math.sin(f * 2.1) * k;
  y += Math.cos(f * 1.7) * k;
  return {s, x, y, r};
}

export const Episode: React.FC = () => {
  const f = useCurrentFrame();
  const cam = cameraAt(f);
  const glowOp = seg(f, M.glow, M.glow + 10) * (1 - seg(f, M.l3, M.l3 + 30)) * (0.75 + 0.25 * Math.sin(f * 0.2));
  const glowY = mix(VP[1], 740, seg(f, M.glow, M.dive + 2, Easing.out(Easing.cubic)));
  const finaleRays = seg(f, M.l4 + 4, M.l4 + 24) * 0.9;
  const flash = 0.55 * decay(f, M.catch, 2.6);
  return (
    <AbsoluteFill style={{background: '#0b0d1a', overflow: 'hidden'}}>
      <Sky f={f} cam={cam} />
      <AbsoluteFill style={{transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.s}) rotate(${cam.r}deg)`, transformOrigin: `${CX}px 900px`}}>
        <HookText f={f} />
        <ProfileCard f={f} />
        <ScanField f={f} />
        <Rays f={f} x={CX} y={f < M.catch ? glowY : mix(glowY, 550, seg(f, M.catch, M.catch + 20))} op={glowOp} />
        <Rays f={f} x={CX} y={470} op={finaleRays} size={1300} />
        <JobCard f={f} />
        <WhyPanel f={f} />
        <Burst f={f} />
        <EndCard f={f} />
        <ScoutRig f={f} />
      </AbsoluteFill>
      <Hud f={f} />
      <Captions f={f} />
      <AbsoluteFill style={{background: 'radial-gradient(120% 80% at 50% 45%, rgba(0,0,0,0) 55%, rgba(3,3,12,.6) 100%)'}} />
      {flash > 0.005 && <AbsoluteFill style={{background: `rgba(210,250,255,${flash})`}} />}
      {LINES.map((l) => (
        <Sequence key={l.id} from={l.start} layout="none">
          <Audio src={staticFile(l.audio)} />
        </Sequence>
      ))}
      {T.sfx.map((s: any, i: number) => (
        <Sequence key={'sfx' + i} from={s.frame} layout="none">
          <Audio src={staticFile(s.src)} volume={s.volume} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};
