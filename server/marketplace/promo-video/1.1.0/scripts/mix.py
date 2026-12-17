"""Narration + ducked BGM mix. Writes audio/voice_raw.wav, audio/bgm.wav, audio/mix.wav in the workspace."""
import json, os, re, subprocess
import numpy as np
from scipy.io import wavfile
from scipy.ndimage import uniform_filter1d
import sys
from common import FF, ws, CFG, SKILL
H = ws('audio'); os.makedirs(H, exist_ok=True); SR = 48000
T = json.load(open(ws('work/timeline.json')))
total = T[-1]['start'] + T[-1]['dur']; N = int(round(total * SR))

def lufs(path):
    o = subprocess.run([FF, '-nostats', '-i', path, '-af', 'ebur128', '-f', 'null', '-'], capture_output=True, text=True).stderr
    return float(re.findall(r'I:\s+(-?[\d.]+) LUFS', o)[-1])

voice = np.zeros((N, 2)); speech = []
for s in T:
    for ln in s['lines']:
        sr, x = wavfile.read(ln['wav']); x = x.astype(np.float64) / 32768
        a = int(round((s['start'] + ln['start']) * SR)); b = min(N, a + len(x))
        voice[a:b] += x[:b - a]; speech.append((s['start'] + ln['start'], s['start'] + ln['start'] + ln['dur'], s['id']))
wavfile.write(os.path.join(H, 'voice_raw.wav'), SR, voice.astype(np.float32))
gv = 10 ** ((-16.0 - lufs(os.path.join(H, 'voice_raw.wav'))) / 20); voice *= gv

subprocess.run(['nice', sys.executable, os.path.join(SKILL, 'bgm.py'), f'{total:.3f}', os.path.join(H, 'bgm.wav')], check=True)
sr, bgm = wavfile.read(os.path.join(H, 'bgm.wav')); bgm = bgm.astype(np.float64) / 32768
bgm = np.pad(bgm, ((0, max(0, N - len(bgm))), (0, 0)))[:N]
gb = 10 ** ((-16.0 - lufs(os.path.join(H, 'bgm.wav'))) / 20); bgm *= gb

# Ducking curve (dB relative to a -16 LUFS bed): under speech -8.5 (≈-24.5 LUFS), pauses -5, cards title/end -3 / -6 under speech.
loud_cards = set(CFG.get('loud_cards', ['title', 'end']))
g = np.full(N, -5.0)
for s in T:
    if s['id'] in loud_cards:
        g[int(s['start'] * SR):int((s['start'] + s['dur']) * SR)] = -3.0
for a, b, sid in speech:
    lvl = -6.0 if sid in loud_cards else -8.5
    i0 = int(max(0, a - 0.25) * SR); i1 = min(N, int((b + 0.35) * SR)); g[i0:i1] = np.minimum(g[i0:i1], lvl)
g = uniform_filter1d(g, size=int(0.30 * SR))  # smooth ramps (~300 ms)
mix = voice + bgm * (10 ** (g / 20))[:, None]
wavfile.write(os.path.join(H, 'mix_pre.wav'), SR, mix.astype(np.float32))
wavfile.write(os.path.join(H, 'bgm_ducked.wav'), SR, (bgm * (10 ** (g / 20))[:, None]).astype(np.float32))
# Two-pass loudnorm to -16 LUFS / -1.5 dBTP
o = subprocess.run([FF, '-nostats', '-i', os.path.join(H, 'mix_pre.wav'), '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], capture_output=True, text=True).stderr
m = json.loads(o[o.rindex('{'):o.rindex('}') + 1])
af = (f"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_TP={m['input_tp']}:measured_LRA={m['input_lra']}:"
      f"measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true:print_format=summary")
subprocess.run([FF, '-loglevel', 'error', '-y', '-i', os.path.join(H, 'mix_pre.wav'), '-af', af + ',aresample=48000', '-ar', '48000', '-c:a', 'pcm_s16le', os.path.join(H, 'mix.wav')], check=True)
print('total', round(total, 2), 'pass1', m['input_i'], m['input_tp'])
