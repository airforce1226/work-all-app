"""Synthesize narration lines (cached by text hash) -> audio/tts.json."""
import asyncio, hashlib, json, os, subprocess
import sys
import edge_tts
from common import WS, CFG, FF, ws
sys.path.insert(0, WS)
from narr import N  # workspace narr.py: {scene_id: [(subtitle, tts_or_None, mark), ...]}
D = ws('tts-cache'); os.makedirs(D, exist_ok=True); os.makedirs(ws('audio'), exist_ok=True)
VOICE, RATE = CFG.get('voice', 'ko-KR-SunHiNeural'), CFG.get('rate', '-5%')
# Only the narration sentences are sent to the online TTS service; never names, hosts, IPs.
def dur(f):
    o = subprocess.run([FF, '-i', f], capture_output=True, text=True).stderr
    h, m, s = o.split('Duration: ')[1].split(',')[0].split(':'); return int(h) * 3600 + int(m) * 60 + float(s)
async def main():
    out = {}
    for sc, lines in N.items():
        for i, ln in enumerate(lines):
            text = (ln[1] if len(ln) > 1 and ln[1] else ln[0]).strip()
            key = hashlib.sha1((VOICE + RATE + text).encode()).hexdigest()[:10]
            mp3 = f'{D}/{key}.mp3'; wav = mp3[:-4] + '.wav'
            if not os.path.exists(wav):
                for attempt in range(4):
                    try:
                        await edge_tts.Communicate(text, VOICE, rate=RATE).save(mp3); break
                    except Exception as e:
                        print('retry', sc, i, e); await asyncio.sleep(3)
                subprocess.run([FF, '-loglevel', 'error', '-y', '-i', mp3, '-af', 'silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse', '-ar', '48000', '-ac', '2', wav], check=True)
            out[f'{sc}_{i}'] = {'wav': wav, 'dur': round(dur(wav), 3), 'text': text}
    json.dump(out, open(ws('audio/tts.json'), 'w'), ensure_ascii=False, indent=1)
    tot = sum(v['dur'] for v in out.values()); print('lines', len(out), 'speech', round(tot, 1))
    for sc in N: print(sc, round(sum(v['dur'] for k, v in out.items() if k.rsplit('_', 1)[0] == sc), 1), end=' | ')
asyncio.run(main())
