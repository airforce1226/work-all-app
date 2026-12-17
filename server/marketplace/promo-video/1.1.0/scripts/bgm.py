"""Original calm corporate-tech BGM, synthesized locally (no samples). Usage: bgm.py seconds out.wav"""
import sys
import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, sosfilt

SR = 48000
DUR = float(sys.argv[1]); OUT = sys.argv[2]
BPM = 94.0; BEAT = 60 / BPM; BAR = 4 * BEAT
N = int(DUR * SR) + SR
rng = np.random.default_rng(7)
L = np.zeros(N); R = np.zeros(N)
hz = lambda m: 440 * 2 ** ((m - 69) / 12)
# I - vi - IV - V(sus) in D major, voiced softly; two-bar chords.
CHORDS = [[50, 57, 62, 66, 69, 76], [47, 54, 59, 62, 66, 73], [43, 50, 55, 59, 62, 69], [45, 52, 57, 61, 64, 71]]
ARP = [[62, 66, 69, 74, 76, 74, 69, 66], [59, 62, 66, 71, 73, 71, 66, 62], [55, 59, 62, 67, 69, 67, 62, 59], [57, 61, 64, 69, 71, 69, 64, 61]]

def env(n, a, r):
    e = np.ones(n); ai = min(n, int(a * SR)); ri = min(n, int(r * SR))
    e[:ai] = np.linspace(0, 1, ai); e[n - ri:] *= np.linspace(1, 0, ri); return e

def lp(x, fc):
    return sosfilt(butter(2, fc / (SR / 2), output='sos'), x)

def add(buf, start, sig):
    s = int(start * SR); e = min(len(buf), s + len(sig))
    if s < len(buf): buf[s:e] += sig[:e - s]

t_chord = 2 * BAR
k = 0; t = 0.0
while t < DUR:
    ch = CHORDS[k % 4]; n = int((t_chord + 1.5) * SR); tt = np.arange(n) / SR
    pad = np.zeros(n)
    for i, m in enumerate(ch):
        f = hz(m)
        for d in (-0.12, 0.12):  # gentle detune chorus
            ph = rng.uniform(0, 6.28)
            pad += (np.sin(2 * np.pi * f * (1 + d / 100) * tt + ph) + 0.25 * np.sin(2 * np.pi * 2 * f * tt + ph)) / (1 + 0.15 * i)
    pad = lp(pad, 1800) * env(n, 1.2, 1.6) * (1 + 0.08 * np.sin(2 * np.pi * 0.2 * tt))
    add(L, t, 0.050 * pad); add(R, t, 0.050 * np.roll(pad, 240))
    # bass: root on beats 1 and 3, soft sine
    root = hz(ch[0] - 12)
    for b in range(0, 8, 2):
        nb = int(1.6 * BEAT * SR); tb = np.arange(nb) / SR
        bs = np.sin(2 * np.pi * root * tb) * np.exp(-tb * 1.6) * env(nb, 0.02, 0.3)
        add(L, t + b * BEAT, 0.11 * bs); add(R, t + b * BEAT, 0.11 * bs)
    # plucked arpeggio, eighth notes, Karplus-Strong-ish via decaying harmonics
    seq = ARP[k % 4]
    for j in range(16):
        m = seq[j % 8] + (12 if (j // 8) and j % 4 == 2 else 0)
        f = hz(m); npl = int(1.4 * SR); tp = np.arange(npl) / SR
        pl = sum(np.sin(2 * np.pi * f * h * tp) * np.exp(-tp * (3.2 + 2.2 * h)) / h ** 1.3 for h in (1, 2, 3, 4))
        pl = lp(pl * env(npl, 0.004, 0.2), 4200)
        vel = 0.75 + 0.25 * (j % 4 == 0)
        pan = 0.5 + 0.28 * np.sin(j * 0.9)
        add(L, t + j * BEAT / 2, 0.042 * vel * pl * (1 - pan) * 2); add(R, t + j * BEAT / 2, 0.042 * vel * pl * pan * 2)
    # subtle pulse: soft kick on 1 and 3, light shaker on off-beats
    for b in range(8):
        if b % 2 == 0:
            nk = int(0.35 * SR); tk = np.arange(nk) / SR
            kick = np.sin(2 * np.pi * (48 + 60 * np.exp(-tk * 30)) * tk) * np.exp(-tk * 9)
            add(L, t + b * BEAT, 0.09 * kick); add(R, t + b * BEAT, 0.09 * kick)
        ns = int(0.09 * SR)
        sh = rng.standard_normal(ns) * np.exp(-np.arange(ns) / SR * 45)
        sh = sosfilt(butter(2, 6000 / (SR / 2), btype='high', output='sos'), sh)
        add(L, t + (b + 0.5) * BEAT, 0.010 * sh); add(R, t + (b + 0.5) * BEAT, 0.012 * sh)
    t += t_chord; k += 1

x = np.stack([L, R], 1)[:int(DUR * SR)]
# simple stereo room: short feedback delays
for d, g in ((0.031, 0.25), (0.047, 0.18), (0.083, 0.12)):
    s = int(d * SR); x[s:, 0] += g * x[:-s, 1]; x[s:, 1] += g * x[:-s, 0]
n = len(x); fi = int(2.0 * SR); fo = int(3.0 * SR)
x[:fi] *= np.linspace(0, 1, fi)[:, None]; x[n - fo:] *= np.linspace(1, 0, fo)[:, None] ** 1.5
x = x / np.max(np.abs(x)) * 0.5
wavfile.write(OUT, SR, (x * 32767).astype(np.int16))
print('bgm', DUR, 's')
