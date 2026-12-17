"""Compose: narration-driven timing, animated stage pieces, card frame sequences, zooms, per-scene mp4 + timeline.json.
Usage: compose6.py --plan            (timeline only)
       compose6.py [scene ids...]    (render all or the given scenes)
"""
import json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from common import WS as H, CFG, FF, ws
G = ws('gfx'); W = ws('work'); os.makedirs(W, exist_ok=True)
CLIPS = {k: ws(v) for k, v in CFG['clips'].items()}  # clip set name -> dir with <clip>.mp4 + <clip>/marks.json
SC = json.load(open(ws('scenes.json'))); TTS = json.load(open(ws('audio/tts.json')))
LEAD = 0.55; GAP = 0.32; TAIL = 0.75; HOLD = 0.6; FADE = 0.4; PART_LEAD = 0.45
CARD_MIN = CFG.get('card_min', {})  # minimum seconds per card id
LOOP = 20.0
WIN = dict(x=560, y=128, bar=38, w=1280, h=800)
PHONE = (1010, 114)

def clip_len(path):
    out = subprocess.run([FF, '-i', path], capture_output=True, text=True).stderr
    h, m, s = out.split('Duration: ')[1].split(',')[0].split(':'); return int(h) * 3600 + int(m) * 60 + float(s)

def plan(s):
    lines = [dict(text=sub['text'], mark=sub['mark'], dur=TTS[f"{s['id']}_{i}"]['dur'], wav=TTS[f"{s['id']}_{i}"]['wav']) for i, sub in enumerate(s['subs'])]
    parts = []; sp = s.get('speed', 1.2)
    if s['kind'] == 'app':
        for p in s['parts']:
            f = os.path.join(CLIPS[p['src']], p['clip'] + '.mp4')
            mk = os.path.join(CLIPS[p['src']], p['clip'], 'marks.json')
            ss = p.get('ss', 0.0)
            full = clip_len(f) if os.path.exists(f) else 12.0
            parts.append(dict(p, file=f, ss=ss, raw=min(full, p.get('to', full)) - ss, missing=not os.path.exists(f), marks=json.load(open(mk)) if os.path.exists(mk) else {}))
    t = LEAD; pstart = [0.0]; cur = 0
    for ln in lines:
        mk = ln['mark']
        if s.get('fit'):
            mk = None
        if mk and mk.startswith('part:'):
            k = int(mk.split(':')[1])
            while cur < k:
                prev = parts[cur]
                pstart.append(max(pstart[cur] + prev['raw'] / sp + 0.2, t - GAP + 0.3)); cur += 1
            t = max(t, pstart[k] + PART_LEAD)
        elif mk and parts:
            mt = parts[cur]['marks'].get(mk)
            if mt is not None:
                t = max(t, pstart[cur] + max(0.0, mt - parts[cur]['ss']) / sp)
        ln['start'] = t; t = t + ln['dur'] + GAP
    while cur < len(parts) - 1:
        prev = parts[cur]; pstart.append(pstart[cur] + prev['raw'] / sp + 0.2); cur += 1
    speech_end = lines[-1]['start'] + lines[-1]['dur']
    if parts:
        vis_end = pstart[-1] + parts[-1]['raw'] / sp + HOLD
        dur = speech_end + TAIL + 0.25 if s.get('fit') else max(vis_end, speech_end + TAIL)
        for i, p in enumerate(parts):
            p['start'] = pstart[i]; p['len'] = (pstart[i + 1] if i + 1 < len(parts) else dur) - pstart[i]
    else:
        dur = max(speech_end + TAIL + 0.35, CARD_MIN.get(s['id'], 0))
    for i, ln in enumerate(lines):
        ln['sub_end'] = lines[i + 1]['start'] - 0.06 if i + 1 < len(lines) else dur - 0.2
    # zooms: {'at': mark|'line:N'|seconds, 'off': s, 'len': s, 'cx': clipX, 'cy': clipY, 'z': 1.35}
    zooms = []
    for zm in s.get('zoom', []):
        at = zm.get('at')
        if 'ct' in zm:
            pi = zm.get('p', 0); a = pstart[pi] + (zm['ct'] - parts[pi]['ss']) / sp
        elif isinstance(at, str) and at.startswith('line:'):
            a = lines[int(at.split(':')[1])]['start']
        elif isinstance(at, str):
            a = pstart[0] + max(0.0, parts[0]['marks'].get(at, 0) - parts[0]['ss']) / sp
        else:
            a = float(at)
        a += zm.get('off', 0.0); b = min(dur - 0.5, a + zm['len'])
        fx = WIN['x'] + zm['cx']; fy = WIN['y'] + WIN['bar'] + zm['cy']
        zooms.append(dict(a=round(a, 3), b=round(b, 3), x=fx, y=fy, z=zm['z']))
    return dict(lines=lines, parts=parts, dur=round(dur, 3), zooms=zooms)

def zoom_filter(zooms):
    """zoompan on a 2x upscaled frame about focus points; e = smoothstep ramp in/out of 0.7 s (it = input time)."""
    R = 0.7
    es = [f"(st(0,clip(min((it-{z['a']})/{R},({z['b']}-it)/{R}),0,1));ld(0)*ld(0)*(3-2*ld(0)))" for z in zooms]
    ze = '1' + ''.join(f"+{z['z'] - 1:.3f}*{e}" for z, e in zip(zooms, es))
    wsum = '+'.join(es) + '+0.000001'
    fx = '((' + '+'.join(f"{z['x']}*{e}" for z, e in zip(zooms, es)) + f')/({wsum}))'
    fy = '((' + '+'.join(f"{z['y']}*{e}" for z, e in zip(zooms, es)) + f')/({wsum}))'
    emax = ('max(' + ','.join(es) + ')') if len(es) > 1 else es[0]
    sx = f"({fx}+(960-{fx})*0.45*{emax})"; sy = f"({fy}+(540-{fy})*0.45*{emax})"
    x = f"clip({fx}*2-({sx}/1920)*(iw/zoom),0,iw-iw/zoom)"
    y = f"clip({fy}*2-({sy}/1080)*(ih/zoom),0,ih-ih/zoom)"
    return f"scale=3840:2160:flags=bicubic,zoompan=z='{ze}':x='{x}':y='{y}':d=1:s=1920x1080:fps=30"

def ease_y(d, amp=28, L=0.55):
    return f"{amp}*pow(max(0,1-(t-{d:.3f})/{L}),3)"

def render(i, s, pl, off):
    out = os.path.join(W, f'{i:02d}_{s["id"]}.mp4'); dur = pl['dur']
    inp = ['-stream_loop', '-1', '-ss', f'{off % LOOP:.3f}', '-t', f'{dur:.3f}', '-i', os.path.join(G, 'bgloop.mp4')]
    f = [f"[0:v]fps=30,setpts=PTS-STARTPTS,format=yuv420p[bg]", f"color=c=black@0:s=1920x1080:r=30:d={dur:.3f},format=rgba[c0]"]
    n = 1; last = 'c0'
    def img(path):
        nonlocal n
        inp.extend(['-loop', '1', '-t', f'{dur:.3f}', '-i', path]); n += 1; return n - 1
    if s['kind'] == 'app':
        st = json.load(open(os.path.join(G, f'stage_{s["id"]}.json')))
        for k, pc in enumerate(st['pieces']):
            j = img(os.path.join(G, pc['file']))
            f.append(f"[{j}:v]fps=30,format=rgba,fade=t=in:st={pc['delay']:.3f}:d=0.45:alpha=1[pc{k}]")
            f.append(f"[{last}][pc{k}]overlay=x={pc['x']}:y='{pc['y']}+{ease_y(pc['delay'])}':format=auto[pp{k}]"); last = f'pp{k}'
        WD = 0.12  # window entrance delay
        for k, p in enumerate(pl['parts']):
            a, L = p['start'], p['len']
            fr = p['frame']
            en = f"enable='between(t,{a:.3f},{a + L - 0.001:.3f})'"
            wfile = {'browser': 'win_browser.png', 'plain': 'win_plain.png', 'phone': 'win_phone.png'}[fr]
            mask = {'browser': 'mask.png', 'plain': 'maskp.png', 'phone': 'maskphone.png'}[fr]
            wx, wy = {'browser': (WIN['x'] - 60, WIN['y'] - 60), 'plain': (WIN['x'] - 60, WIN['y'] - 60), 'phone': (PHONE[0] - 14 - 60, PHONE[1] - 14 - 60)}[fr]
            jw = img(os.path.join(G, wfile))
            inp.extend(['-ss', f"{p['ss']:.3f}", '-i', p['file']]); jc = n; n += 1
            jm = img(os.path.join(G, mask))
            dly = WD if k == 0 else a
            fd = f"fade=t=in:st={dly:.3f}:d=0.5:alpha=1"
            f.append(f"[{jw}:v]fps=30,format=rgba,{fd}[w{k}]")
            sc = ',scale=380:-2:flags=lanczos,pad=380:848:0:13:white' if fr == 'phone' else ''
            sp = s.get('speed', 1.2)
            f.append(f"[{jc}:v]setpts=(PTS-STARTPTS)/{sp},fps=30{sc},tpad=stop_mode=clone:stop_duration=90,trim=duration={L:.3f},setpts=PTS+{a:.3f}/TB,format=rgba[cl{k}]")
            f.append(f"[{jm}:v]fps=30,format=gray[mk{k}]")
            f.append(f"[cl{k}][mk{k}]alphamerge,{fd}[cm{k}]")
            yy = ease_y(dly, 36, 0.6)
            f.append(f"[{last}][w{k}]overlay=x={wx}:y='{wy}+{yy}':format=auto:{en}[s{k}a]")
            cx, cy = {'browser': (WIN['x'], WIN['y'] + WIN['bar']), 'plain': (WIN['x'], WIN['y']), 'phone': PHONE}[fr]
            f.append(f"[s{k}a][cm{k}]overlay=x={cx}:y='{cy}+{yy}':format=auto:eof_action=pass:{en}[s{k}b]")
            last = f's{k}b'
    else:
        d = os.path.join(G, f'card_{s["id"]}')
        inp.extend(['-framerate', '30', '-i', os.path.join(d, 'f%05d.png')]); j = n; n += 1
        f.append(f"[{j}:v]format=rgba,tpad=stop_mode=clone:stop_duration=120,trim=duration={dur:.3f}[cd]")
        f.append(f"[{last}][cd]overlay=0:0:format=auto[cdo]"); last = 'cdo'
    f.append(f"[{last}]fade=t=in:st=0:d={FADE}:alpha=1,fade=t=out:st={dur - FADE:.3f}:d={FADE}:alpha=1[fg]")
    f.append("[bg][fg]overlay=0:0:format=auto[b1]"); last = 'b1'
    if pl['zooms']:
        f.append(f"[{last}]{zoom_filter(pl['zooms'])}[zm]"); last = 'zm'
    jc = img(os.path.join(G, 'chrome.png')); f.append(f"[{jc}:v]fps=30,format=rgba[chr]")
    f.append(f"[{last}][chr]overlay=0:0:format=auto[b2]"); last = 'b2'
    for k, ln in enumerate(pl['lines']):
        j = img(os.path.join(G, f'sub_{s["id"]}_{k}.png'))
        a = 0.12 if k == 0 else ln['start']
        f.append(f"[{j}:v]fps=30,format=rgba,fade=t=in:st={a:.3f}:d=0.2:alpha=1[u{k}]")
        f.append(f"[{last}][u{k}]overlay=0:'{ease_y(a, 10, 0.3)}':format=auto:enable='between(t,{a:.3f},{ln['sub_end']:.3f})'[d{k}]"); last = f'd{k}'
    f.append(f"[{last}]format=yuv420p[v]")
    r = subprocess.run(['nice', '-n', '10', FF, '-loglevel', 'error', '-y', *inp, '-filter_complex', ';'.join(f), '-map', '[v]', '-t', f'{dur:.3f}',
                        '-r', '30', '-c:v', 'libx264', '-crf', '17', '-preset', 'medium', '-threads', '3', '-pix_fmt', 'yuv420p', '-an', out], capture_output=True, text=True)
    if r.returncode:
        print(s['id'], r.stderr[-2500:]); raise SystemExit(1)
    return s['id']

if __name__ == '__main__':
    args = sys.argv[1:]
    only = [a for a in args if not a.startswith('--')]
    off = 0.0; table = []; jobs = []
    for i, s in enumerate(SC):
        pl = plan(s)
        table.append(dict(id=s['id'], start=round(off, 3), dur=pl['dur'], kind=s['kind'], chip=s.get('chip'), zooms=pl['zooms'],
                          parts=[dict(clip=p['clip'], frame=p['frame'], src=p['src'], ss=p['ss'], start=round(p['start'], 3), len=round(p['len'], 3), raw=round(p['raw'], 3)) for p in pl['parts']],
                          lines=[dict(text=l['text'], wav=l['wav'], start=round(l['start'], 3), dur=l['dur'], sub_end=round(l['sub_end'], 3)) for l in pl['lines']]))
        if not only or s['id'] in only: jobs.append((i, s, pl, off))
        off += pl['dur']
    json.dump(table, open(os.path.join(W, 'timeline.json'), 'w'), ensure_ascii=False, indent=1)
    print('total', round(off, 2), 'scenes', len(table))
    if '--plan' in args: raise SystemExit
    workers = int(os.environ.get('JOBS', '3'))
    with ThreadPoolExecutor(workers) as ex:
        for r in ex.map(lambda a: render(*a), jobs): print('done', r, flush=True)
    with open(os.path.join(W, 'concat.txt'), 'w') as fh:
        for i, s in enumerate(SC): fh.write(f"file '{i:02d}_{s['id']}.mp4'\n")
