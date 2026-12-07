#!/usr/bin/env python3
"""Snidget video: voice (Kokoro-82M), sound effects (ffmpeg) and the timeline Remotion renders from.

Runs in GitHub Actions only.
  python tts/tts.py --episode episodes/ep01.json --mode render
  python tts/tts.py --episode episodes/ep01.json --mode samples
"""
import argparse
import json
import os
import shutil
import subprocess
import tempfile

import numpy as np
import soundfile as sf

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PUB = os.path.join(ROOT, 'public')
GEN = os.path.join(ROOT, 'src', 'generated')
OUT = os.path.join(ROOT, 'out')
SR = 24000
FPS = 30
SAMPLE_VOICES = ['af_heart', 'af_bella', 'am_puck', 'am_michael']


def ff(args):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y'] + args, check=True)


def voice_chain(bright, pitch):
    parts = []
    if bright:
        # pitch up while keeping tempo: faster sample rate, resample back, slow tempo by the same factor
        parts += [f'asetrate={int(round(SR * pitch))}', f'aresample={SR}', f'atempo={1 / pitch:.5f}',
                  'treble=g=1.5:f=5000']
    parts += ['highpass=f=70', 'loudnorm=I=-15:TP=-1.5:LRA=9', 'aresample=48000']
    return ','.join(parts)


def make_pipeline():
    from kokoro import KPipeline
    try:
        return KPipeline(lang_code='a', repo_id='hexgrad/Kokoro-82M')
    except TypeError:
        return KPipeline(lang_code='a')


def synth(pipe, text, voice, speed):
    chunks = []
    for r in pipe(text, voice=voice, speed=speed):
        a = getattr(r, 'audio', None)
        if a is None and isinstance(r, (tuple, list)):
            a = r[2]
        if a is None:
            continue
        if hasattr(a, 'detach'):
            a = a.detach().cpu().numpy()
        chunks.append(np.asarray(a, dtype=np.float32).reshape(-1))
    audio = np.concatenate(chunks)
    idx = np.where(np.abs(audio) > 0.012)[0]
    if len(idx):
        audio = audio[max(0, idx[0] - int(0.03 * SR)):min(len(audio), idx[-1] + int(0.07 * SR))]
    return audio


def render_line(pipe, text, voice, speed, bright, pitch, dst, codec=('-c:a', 'pcm_s16le')):
    with tempfile.TemporaryDirectory() as td:
        raw = os.path.join(td, 'raw.wav')
        sf.write(raw, synth(pipe, text, voice, speed), SR)
        ff(['-i', raw, '-af', voice_chain(bright, pitch), '-ac', '1', *codec, dst])


def make_sfx():
    d = os.path.join(PUB, 'sfx')
    os.makedirs(d, exist_ok=True)
    # soft whoosh: band-passed pink noise with a swell
    ff(['-f', 'lavfi', '-i', 'anoisesrc=d=1.1:c=pink:r=48000:a=0.7',
        '-af', 'bandpass=f=700:width_type=o:w=2.2,afade=t=in:st=0:d=0.5:curve=qsin,'
               'afade=t=out:st=0.5:d=0.6:curve=qsin,volume=0.9', os.path.join(d, 'whoosh.wav')])
    ff(['-f', 'lavfi', '-i', 'anoisesrc=d=0.6:c=pink:r=48000:a=0.7',
        '-af', 'bandpass=f=1100:width_type=o:w=2,afade=t=in:st=0:d=0.22:curve=qsin,'
               'afade=t=out:st=0.22:d=0.38:curve=qsin,volume=0.9', os.path.join(d, 'whoosh_short.wav')])
    # soft chime: three bell partials with exponential decay
    chime = ('(1-exp(-t*300))*(0.22*sin(2*PI*1318.5*t)*exp(-3.2*t)+0.13*sin(2*PI*1975.5*t)*exp(-4.5*t)'
             '+0.07*sin(2*PI*2637*t)*exp(-7*t))')
    ff(['-f', 'lavfi', '-i', f"aevalsrc='{chime}':d=1.8:s=48000", '-ac', '1', os.path.join(d, 'chime.wav')])
    sparkle = ('(1-exp(-t*400))*(0.16*sin(2*PI*1568*t)*exp(-5*t)+0.12*sin(2*PI*2349*t)*exp(-6*t)'
               '+0.06*sin(2*PI*3136*t)*exp(-9*t))')
    ff(['-f', 'lavfi', '-i', f"aevalsrc='{sparkle}':d=1.2:s=48000", '-ac', '1', os.path.join(d, 'sparkle.wav')])
    # low soft impact
    boom = '(1-exp(-t*200))*0.55*sin(2*PI*(48+60*exp(-9*t))*t)*exp(-4.5*t)'
    ff(['-f', 'lavfi', '-i', f"aevalsrc='{boom}':d=1.2:s=48000", '-af', 'lowpass=f=400', '-ac', '1',
        os.path.join(d, 'boom.wav')])


def word_frac(text, word):
    """Start of `word` in `text` as a 0..1 fraction, same weights as the captions (len + 2)."""
    words = text.split()
    w = [len(x) + 2 for x in words]
    tot = sum(w)
    c = 0
    for x, wx in zip(words, w):
        if x.strip('.,:!?').lower() == word.lower():
            return c / tot
        c += wx
    return 0.0


def render_mode(ep):
    pipe = make_pipeline()
    voice = ep.get('voice', 'af_heart')
    bright = ep.get('bright', True)
    pitch = float(ep.get('pitch', 1.06))
    speed = float(ep.get('speed', 1.0))
    adir = os.path.join(PUB, 'audio')
    shutil.rmtree(adir, ignore_errors=True)
    os.makedirs(adir, exist_ok=True)
    os.makedirs(GEN, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)

    durs = {}
    for line in ep['lines']:
        dst = os.path.join(adir, f"{line['id']}.wav")
        render_line(pipe, line.get('say', line['text']), voice, speed, bright, pitch, dst)
        durs[line['id']] = round(sf.info(dst).duration, 3)
        print(f"{line['id']}: {durs[line['id']]}s")
    make_sfx()

    P = ep.get('pacing', {})
    L = ep['lines']
    d = [durs[l['id']] for l in L]
    s0 = P.get('lead', 0.2); e0 = s0 + d[0]
    s1 = e0 + P.get('gapHook', 0.35); e1 = s1 + d[1]
    takeoff = e1 + 0.1
    catch = takeoff + P.get('scan', 2.8)
    s2 = catch + 0.08; e2 = s2 + d[2]
    s3 = e2 + P.get('gapFound', 0.45); e3 = s3 + d[3]
    s4 = e3 + P.get('gapWhy', 0.55); e4 = s4 + d[4]
    total = e4 + P.get('tail', 1.6)
    starts = [s0, s1, s2, s3, s4]
    ends = [e0, e1, e2, e3, e4]

    def fr(s):
        return int(round(s * FPS))

    big = ep.get('hook', {}).get('big', '')
    slam = s0 + word_frac(L[0]['text'], big) * d[0] if big else s0
    end_card = s4 + word_frac(L[4]['text'], 'Scout') * d[4] - 0.12
    marks = {
        'l0': fr(s0), 'l1': fr(s1), 'e1': fr(e1), 'takeoff': fr(takeoff), 'scanStart': fr(takeoff + 0.15),
        'glow': fr(catch - 1.0), 'dive': fr(catch - 0.4), 'catch': fr(catch),
        'l2': fr(s2), 'l3': fr(s3), 'e3': fr(e3), 'l4': fr(s4), 'e4': fr(e4),
        'slam': fr(slam), 'endCard': fr(end_card),
    }
    lines = [{'id': l['id'], 'text': l['text'], 'start': fr(starts[i]), 'end': fr(ends[i]),
              'dur': d[i], 'audio': f"audio/{l['id']}.wav"} for i, l in enumerate(L)]
    sfx = [
        {'src': 'sfx/boom.wav', 'frame': max(0, marks['slam'] - 1), 'volume': 0.45},
        {'src': 'sfx/whoosh.wav', 'frame': max(0, fr(takeoff - 0.15)), 'volume': 0.5},
        {'src': 'sfx/whoosh_short.wav', 'frame': max(0, fr(catch - 0.5)), 'volume': 0.45},
        {'src': 'sfx/chime.wav', 'frame': marks['catch'], 'volume': 0.55},
        {'src': 'sfx/boom.wav', 'frame': marks['catch'], 'volume': 0.5},
        {'src': 'sfx/whoosh_short.wav', 'frame': max(0, marks['l4'] - 4), 'volume': 0.3},
        {'src': 'sfx/sparkle.wav', 'frame': marks['endCard'], 'volume': 0.45},
    ]
    stills = [
        s0 + d[0] * 0.62,
        e1 - 0.3,
        takeoff + (catch - 1.0 - takeoff) * 0.6,
        catch + 0.15,
        e3 - 0.25,
        total - 0.3,
    ]
    timing = {
        'fps': FPS, 'width': 1080, 'height': 1920, 'totalFrames': fr(total),
        'voice': voice, 'bright': bright, 'pitch': pitch,
        'lines': lines, 'marks': marks, 'sfx': sfx, 'stills': [round(s, 3) for s in stills],
    }
    with open(os.path.join(GEN, 'timing.json'), 'w') as f:
        json.dump(timing, f, indent=1)
    with open(os.path.join(GEN, 'episode.json'), 'w') as f:
        json.dump(ep, f, indent=1)
    for p in (os.path.join(GEN, 'durations.json'), os.path.join(OUT, 'durations.json')):
        with open(p, 'w') as f:
            json.dump({'voice': voice, 'bright': bright, 'pitch': pitch, 'seconds': durs, 'total': round(total, 3)}, f, indent=1)
    with open(os.path.join(GEN, 'render.json'), 'w') as f:
        json.dump({'composition': ep.get('composition', 'Scout'), 'stills': timing['stills']}, f)
    write_stubs()
    print(f"total {total:.2f}s, {fr(total)} frames")


def write_stubs(story_ok=False):
    """Root.tsx imports the generated data of every composition; fill in placeholders for the ones not rendered."""
    os.makedirs(GEN, exist_ok=True)
    stubs = {
        'timing.json': {'fps': FPS, 'width': 1080, 'height': 1920, 'totalFrames': 30, 'lines': [], 'marks': {},
                        'sfx': [], 'stills': []},
        'episode.json': {'postings': [{}], 'hook': {'layout': []}, 'profile': {'chips': []}, 'hud': {}},
    }
    if not story_ok:
        stubs['story.json'] = {'fps': FPS, 'width': 1080, 'height': 1920, 'totalFrames': 30, 'flight': None,
                              'shots': {}, 'captions': [], 'lines': [], 'voiced': [], 'sfx': [], 'marks': {},
                              'stills': []}
    for name, data in stubs.items():
        p = os.path.join(GEN, name)
        if not os.path.exists(p):
            with open(p, 'w') as f:
                json.dump(data, f)


def samples_mode(ep):
    pipe = make_pipeline()
    hook = ep['lines'][0]
    if 'parts' in hook:
        text = ' '.join(p.get('say', p['text']) for p in hook['parts'])
    else:
        text = hook.get('say', hook['text'])
    pitch = float(ep.get('pitch', 1.06))
    speed = float(ep.get('speed', 1.0))
    d = os.path.join(OUT, 'samples')
    os.makedirs(d, exist_ok=True)
    for v in SAMPLE_VOICES:
        for bright in (False, True):
            name = f"hook_{v}_{'bright' if bright else 'plain'}.mp3"
            render_line(pipe, text, v, speed, bright, pitch, os.path.join(d, name),
                        codec=('-c:a', 'libmp3lame', '-b:a', '160k'))
            print('wrote', name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--episode', required=True)
    ap.add_argument('--mode', choices=['render', 'samples'], default='render')
    a = ap.parse_args()
    with open(a.episode, encoding='utf-8') as f:
        ep = json.load(f)
    if a.mode == 'samples':
        samples_mode(ep)
    elif ep.get('type') == 'story':
        from story import story_mode
        story_mode(ep)
    else:
        render_mode(ep)


if __name__ == '__main__':
    main()
