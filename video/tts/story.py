"""Story videos (e.g. story247 "2:47 AM"): per-character Kokoro lines, synthesised SFX beds and the timeline.

Called from tts.py when the episode has "type": "story". Writes src/generated/story.json.
"""
import json
import os
import shutil
import tempfile

import numpy as np
import soundfile as sf

from tts import FPS, GEN, OUT, PUB, SR, ff, make_pipeline, synth, write_stubs

SFX_SR = 48000


def fr(s):
    return int(round(s * FPS))


def pseudo(x):
    v = np.sin(x * 127.1 + 311.7) * 43758.5453
    return float(v - np.floor(v))


# ---------------------------------------------------------------- voice
def voice_line(pipe, line, cfg, dst):
    """Synthesise each caption part separately, join with the given gaps, colour per character, normalise.
    Returns [(part_start_s, part_end_s)] relative to the line start and the line duration."""
    speed = float(line.get('speed', cfg.get('speed', 1.0)))
    chunks, spans, t = [], [], 0.0
    for i, p in enumerate(line['parts']):
        a = synth(pipe, p.get('say', p['text']), cfg['voice'], speed)
        d = len(a) / SR
        spans.append((t, t + d))
        chunks.append(a)
        t += d
        if i < len(line['parts']) - 1:
            g = float(p.get('gap', 0.25))
            chunks.append(np.zeros(int(g * SR), dtype=np.float32))
            t += g
    audio = np.concatenate(chunks)
    pitch = float(cfg.get('pitch', 1.0))
    chain = []
    if cfg.get('bright'):
        chain += [f'asetrate={int(round(SR * pitch))}', f'aresample={SR}', f'atempo={1 / pitch:.5f}',
                  'treble=g=2:f=5000']
    else:
        # the girl: warmer, a little softer and breathier
        chain += ['bass=g=1.5:f=180', 'treble=g=-1.5:f=6000']
    chain += ['highpass=f=75', f'aresample={SFX_SR}']
    with tempfile.TemporaryDirectory() as td:
        raw = os.path.join(td, 'raw.wav')
        col = os.path.join(td, 'col.wav')
        sf.write(raw, audio, SR)
        ff(['-i', raw, '-af', ','.join(chain), '-ac', '1', '-c:a', 'pcm_f32le', col])
        y, sr = sf.read(col, dtype='float32')
    voiced = y[np.abs(y) > 0.02]
    rms = float(np.sqrt(np.mean(voiced ** 2))) if len(voiced) else 0.1
    y = y * (0.16 / max(rms, 1e-4))
    y = np.tanh(y * 1.1) / np.tanh(1.1) * 0.93  # soft limiter
    sf.write(dst, y.astype(np.float32), sr, subtype='PCM_16')
    return spans, len(y) / sr


# ---------------------------------------------------------------- sfx
def aev(expr, d, dst, af=None):
    args = ['-f', 'lavfi', '-i', f"aevalsrc='{expr}':d={d:.3f}:s={SFX_SR}"]
    if af:
        args += ['-af', af]
    ff(args + ['-ac', '1', dst])


def make_story_sfx(d, night_len, morning_len):
    os.makedirs(d, exist_ok=True)
    j = lambda n: os.path.join(d, n)
    # night room tone: brown-noise air + a soft fan hum that breathes a little
    hum = ('(0.05*sin(2*PI*59.7*t)+0.028*sin(2*PI*119.4*t)+0.012*sin(2*PI*179*t))'
           '*(0.85+0.15*sin(2*PI*0.23*t))')
    ff(['-f', 'lavfi', '-i', f'anoisesrc=d={night_len:.2f}:c=brown:r={SFX_SR}:a=0.6',
        '-f', 'lavfi', '-i', f"aevalsrc='{hum}':d={night_len:.2f}:s={SFX_SR}",
        '-filter_complex',
        f'[0]lowpass=f=420,volume=0.55[a];[1]lowpass=f=600[b];[a][b]amix=inputs=2:normalize=0,'
        f'afade=t=in:st=0:d=0.6,afade=t=out:st={max(0.1, night_len - 1.2):.2f}:d=1.2',
        '-ac', '1', j('room.wav')])
    # keyboard clicks (two timbres)
    for name, f0, k in (('key1.wav', 190, 260), ('key2.wav', 240, 320)):
        aev(f'(2*random(0)-1)*exp(-t*{k})*0.55+0.3*sin(2*PI*{f0}*t)*exp(-t*110)', 0.09, j(name),
            'highpass=f=260,lowpass=f=7000')
    # magical pop: a rising blip
    aev('(1-exp(-t*900))*0.5*sin(2*PI*(960*t-28*(1-exp(-25*t))))*exp(-t*15)', 0.5, j('pop.wav'))
    # shimmer: bright partials with fast tremolo, slow decay
    parts = [(2093, 9), (2637, 11), (3136, 13), (3951, 15), (4699, 17)]
    sh = '+'.join(f'sin(2*PI*{f}*t)*(0.5+0.5*sin(2*PI*{m}*t))' for f, m in parts)
    aev(f'0.055*({sh})*(1-exp(-t*18))*exp(-1.7*t)', 2.0, j('shimmer.wav'))
    # little wing flutter: band-passed noise chopped at ~24 Hz
    ff(['-f', 'lavfi', '-i', f'anoisesrc=d=0.6:c=white:r={SFX_SR}:a=0.5',
        '-af', 'bandpass=f=950:width_type=o:w=1.6,tremolo=f=23:d=0.95,'
               'afade=t=in:st=0:d=0.08,afade=t=out:st=0.25:d=0.35,volume=1.6', '-ac', '1', j('flutter.wav')])
    # whoosh
    ff(['-f', 'lavfi', '-i', f'anoisesrc=d=1.0:c=pink:r={SFX_SR}:a=0.7',
        '-af', 'bandpass=f=800:width_type=o:w=2.2,afade=t=in:st=0:d=0.55:curve=qsin,'
               'afade=t=out:st=0.55:d=0.45:curve=qsin,volume=0.9', '-ac', '1', j('whoosh.wav')])
    # morning bed: two sparse birds + a warm A-major pad
    m1 = 'mod(t,0.31)'
    m2 = 'mod(t+1.1,0.23)'
    bird1 = f'lt(mod(t,3.1),0.95)*exp(-{m1}*26)*sin(2*PI*(3100*{m1}+5200*{m1}*{m1}))'
    bird2 = f'lt(mod(t+1.7,4.3),0.7)*exp(-{m2}*30)*sin(2*PI*(4500*{m2}-4800*{m2}*{m2}))'
    pad = ('(sin(2*PI*220*t)+0.8*sin(2*PI*277.18*t)+0.7*sin(2*PI*329.63*t)+0.35*sin(2*PI*440.5*t))'
           '*(0.8+0.2*sin(2*PI*0.21*t))')
    aev(f'0.05*{bird1}+0.035*{bird2}+0.035*{pad}', morning_len, j('morning.wav'),
        f'lowpass=f=6500,afade=t=in:st=0:d=1.4,afade=t=out:st={max(0.1, morning_len - 1.0):.2f}:d=1.0')
    # phone notification ding: two bell notes
    ding = ('(1-exp(-t*700))*(0.24*sin(2*PI*1318.5*t)*exp(-9*t)'
            '+gt(t,0.11)*(0.28*sin(2*PI*1975.5*(t-0.11))+0.07*sin(2*PI*3951*(t-0.11)))*exp(-4.5*(t-0.11)))')
    aev(ding, 1.3, j('ding.wav'))
    # tiny snore: rattly inhale, soft whistle out
    snore = ('lt(t,0.75)*pow(sin(PI*t/0.75),2)*(2*random(0)-1)*(0.55+0.45*sin(2*PI*36*t))*0.7'
             '+gt(t,0.85)*pow(sin(PI*(t-0.85)/0.55),2)*lt(t,1.4)*0.08*sin(2*PI*(820*t-120*t*t))')
    aev(snore, 1.45, j('snore.wav'), 'lowpass=f=1400')
    # bright sparkle for the end card
    sparkle = ('(1-exp(-t*400))*(0.16*sin(2*PI*1568*t)*exp(-5*t)+0.12*sin(2*PI*2349*t)*exp(-6*t)'
               '+0.06*sin(2*PI*3136*t)*exp(-9*t))')
    aev(sparkle, 1.2, j('sparkle.wav'))


# ---------------------------------------------------------------- timeline
def find_flight():
    for n in ('flight.png', '3 flight.png'):
        if os.path.exists(os.path.join(PUB, 'story247', n)):
            return 'story247/' + n
    return None


def story_mode(ep):
    pipe = make_pipeline()
    voices = ep['voices']
    adir = os.path.join(PUB, 'audio')
    shutil.rmtree(adir, ignore_errors=True)
    os.makedirs(adir, exist_ok=True)
    os.makedirs(GEN, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)

    L = {}
    for line in ep['lines']:
        dst = os.path.join(adir, f"{line['id']}.wav")
        spans, dur = voice_line(pipe, line, voices[line['who']], dst)
        L[line['id']] = {'line': line, 'spans': spans, 'dur': dur}
        print(line['id'], round(dur, 2), [(round(a, 2), round(b, 2)) for a, b in spans])

    flight = find_flight()
    st = {}
    # shot 1: tired
    st['g1'] = 1.75
    s1_end = max(5.5, st['g1'] + L['g1']['dur'] + 0.75)
    # shot 2: Snidget appears
    s2 = s1_end
    st['n1'] = s2 + 1.25
    s2_end = max(s2 + 6.0, st['n1'] + L['n1']['dur'] + 0.8)
    # shot 3: flight (optional)
    fl = s2_end if flight else None
    s4 = s2_end + (3.6 if flight else 0)
    # shot 4: morning
    ding = s4 + 0.55
    st['g2'] = s4 + 1.35
    st['n2'] = st['g2'] + L['g2']['dur'] + 0.55
    snore = st['n2'] + L['n2']['dur'] + 0.2
    end = max(s4 + 5.0, snore + 2.4)
    st['n3'] = end + 0.65
    total = max(end + 2.5, st['n3'] + L['n3']['dur'] + 1.3)

    shots = {'s1': [0, fr(s1_end)], 's2': [fr(s2), fr(s2_end)], 's4': [fr(s4), fr(end)], 'end': [fr(end), fr(total)]}
    if flight:
        shots['flight'] = [fr(fl), fr(s4)]

    def shot_end_of(t):
        for a, b in shots.values():
            if fr(t) >= a and fr(t) < b:
                return b / FPS
        return total

    caps = [{'text': '2:47 AM.', 'who': 'text', 'pos': 's1', 'start': fr(0.3), 'end': fr(st['g1'] - 0.12)}]
    lines_out, voiced = [], []
    for lid in ('g1', 'n1', 'g2', 'n2', 'n3'):
        info = L[lid]
        line = info['line']
        s0 = st[lid]
        lines_out.append({'id': lid, 'who': line['who'], 'start': fr(s0), 'audio': f'audio/{lid}.wav'})
        voiced.append([fr(s0), fr(s0 + info['dur'])])
        if lid == 'n3':
            continue  # the end card itself carries this text
        pos = 's2' if lid == 'n1' else ('s1' if lid == 'g1' else 's4')
        for i, (a, b) in enumerate(info['spans']):
            nxt = info['spans'][i + 1][0] if i + 1 < len(info['spans']) else None
            cend = s0 + (nxt - 0.04 if nxt is not None else b + 0.55)
            cend = min(cend, shot_end_of(s0 + a) - 0.08)
            caps.append({'text': line['parts'][i]['text'], 'who': line['who'], 'pos': pos,
                         'start': fr(s0 + a) - 1, 'end': fr(cend)})
    # n2 ("Told ya.") holds until the silent caption takes over
    caps.append({'text': "Sleep. Your scout's on it.", 'who': 'text', 'pos': 's4',
                 'start': fr(snore + 0.15), 'end': fr(end) - 2})
    caps.sort(key=lambda c: c['start'])
    for i in range(len(caps) - 1):
        caps[i]['end'] = min(caps[i]['end'], caps[i + 1]['start'] - 1)

    # sound
    night_len = s4 + 0.6
    morning_len = total - s4 + 0.6
    make_story_sfx(os.path.join(PUB, 'sfx'), night_len, morning_len)
    sfx = [
        {'src': 'sfx/room.wav', 'frame': 0, 'volume': 0.55, 'duck': 0.5},
        {'src': 'sfx/morning.wav', 'frame': max(0, fr(s4 - 0.6)), 'volume': 0.5, 'duck': 0.55},
    ]
    # typing in bursts across shot 1, quieter while she talks
    t, k = 0.15, 0
    while t < s1_end - 0.35:
        talking = st['g1'] - 0.1 < t < st['g1'] + L['g1']['dur'] + 0.1
        burst = 6 + int(pseudo(k * 3.1) * 5)
        for b in range(burst):
            if t >= s1_end - 0.35:
                break
            r = pseudo(k * 1.7 + b * 0.37)
            sfx.append({'src': f"sfx/key{1 + (b + k) % 2}.wav", 'frame': fr(t),
                        'volume': round((0.16 if talking else 0.32) * (0.7 + 0.3 * r), 3)})
            t += 0.085 + 0.09 * r
        t += 0.45 + pseudo(k * 5.3) * 0.5
        k += 1
    sfx += [
        {'src': 'sfx/whoosh.wav', 'frame': max(0, fr(s2 - 0.5)), 'volume': 0.35},
        {'src': 'sfx/pop.wav', 'frame': fr(s2) - 1, 'volume': 0.5},
        {'src': 'sfx/shimmer.wav', 'frame': fr(s2), 'volume': 0.42},
        {'src': 'sfx/flutter.wav', 'frame': fr(s2 + 0.35), 'volume': 0.35},
        {'src': 'sfx/flutter.wav', 'frame': fr(s2_end - 1.0), 'volume': 0.25},
        {'src': 'sfx/whoosh.wav', 'frame': max(0, fr(s4 - 0.7)), 'volume': 0.4},
        {'src': 'sfx/ding.wav', 'frame': fr(ding), 'volume': 0.42},
        {'src': 'sfx/snore.wav', 'frame': fr(snore), 'volume': 0.55},
        {'src': 'sfx/sparkle.wav', 'frame': fr(end + 0.15), 'volume': 0.35},
    ]
    if flight:
        sfx += [{'src': 'sfx/whoosh.wav', 'frame': max(0, fr(fl - 0.3)), 'volume': 0.5},
                {'src': 'sfx/flutter.wav', 'frame': fr(fl + 0.6), 'volume': 0.35},
                {'src': 'sfx/flutter.wav', 'frame': fr(fl + 1.9), 'volume': 0.3}]

    sp_g1, sp_n1, sp_g2 = L['g1']['spans'], L['n1']['spans'], L['g2']['spans']
    stills = [
        st['g1'] + sp_g1[0][0] + 0.5,
        s2 + 0.3,
        st['n1'] + (sp_n1[2][0] + sp_n1[2][1]) / 2,
        (fl + 1.8) if flight else st['g2'] + (sp_g2[1][0] + sp_g2[1][1]) / 2,
        snore + 0.7,
        total - 0.3,
    ]
    story = {
        'fps': FPS, 'width': 1080, 'height': 1920, 'totalFrames': fr(total),
        'flight': flight, 'shots': shots, 'captions': caps, 'lines': lines_out, 'voiced': voiced,
        'sfx': sfx, 'marks': {'snore': fr(snore), 'ding': fr(ding)},
        'stills': [round(s, 3) for s in stills],
    }
    with open(os.path.join(GEN, 'story.json'), 'w') as f:
        json.dump(story, f, indent=1)
    write_stubs(story_ok=True)
    with open(os.path.join(GEN, 'render.json'), 'w') as f:
        json.dump({'composition': ep['composition'], 'stills': story['stills']}, f)
    with open(os.path.join(OUT, 'timing.json'), 'w') as f:
        json.dump(story, f, indent=1)
    print(f'total {total:.2f}s, {fr(total)} frames, flight={bool(flight)}')
