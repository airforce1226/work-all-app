"""Verify the final video: duration, streams, loudness (I/LRA/true peak), silences > 1.5 s, and contact sheets.
Usage: check.py [VIDEO] [mm:ss ...]   default VIDEO = work/final.mp4; default frames = the middle of every scene."""
import json, os, re, subprocess, sys
from PIL import Image
from common import FF, ws
args = sys.argv[1:]
video = args.pop(0) if args and args[0].endswith('.mp4') else ws('work/final.mp4')
info = subprocess.run([FF, '-i', video], capture_output=True, text=True).stderr
for ln in info.splitlines():
    if 'Duration' in ln or 'Stream' in ln: print(ln.strip())
lo = subprocess.run([FF, '-nostats', '-i', video, '-af', 'ebur128=peak=true', '-f', 'null', '-'], capture_output=True, text=True).stderr
summ = lo[lo.rfind('Summary:'):]
for k in ('I:', 'LRA:', 'Peak:'):
    m = re.search(rf'{k}\s+(-?[\d.]+ \w+)', summ); print(k, m.group(1) if m else '?')
si = subprocess.run([FF, '-nostats', '-i', video, '-af', 'silencedetect=n=-50dB:d=1.5', '-f', 'null', '-'], capture_output=True, text=True).stderr
print('silences > 1.5 s:', len(re.findall('silence_start', si)))
def secs(t):
    m, s = t.split(':'); return int(m) * 60 + float(s)
if args:
    pts = [(a, secs(a)) for a in args]
else:
    T = json.load(open(ws('work/timeline.json')))
    pts = [(s['id'], s['start'] + s['dur'] * 0.6) for s in T]
tmp = ws('work/_frames'); os.makedirs(tmp, exist_ok=True)
for f in os.listdir(tmp): os.remove(os.path.join(tmp, f))
ims = []
for i, (lbl, t) in enumerate(pts):
    out = os.path.join(tmp, f'{i:03d}.jpg')
    subprocess.run([FF, '-loglevel', 'error', '-y', '-ss', f'{t:.2f}', '-i', video, '-frames:v', '1', '-vf', 'scale=960:540', out], check=True)
    ims.append(out)
sheets = []
for k in range(0, len(ims), 8):
    W = Image.new('RGB', (1920, 2160))
    for j, f in enumerate(ims[k:k + 8]): W.paste(Image.open(f), ((j % 2) * 960, (j // 2) * 540))
    p = ws(f'work/contact_{k // 8 + 1:02d}.jpg'); W.save(p, quality=85); sheets.append(p)
print('contact sheets (read each one and look):'); [print(' ', p, ' '.join(str(l) for l, _ in pts[i * 8:(i + 1) * 8])) for i, p in enumerate(sheets)]
