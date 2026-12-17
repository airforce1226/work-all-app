# promo-video pipeline reference

## Layout

```
<skill dir>/scripts/   generic pipeline (no product content)
  promo.sh      driver (sets PROMO_WS, FF, PLAYWRIGHT_CORE, CHROME_EXE, PYTHONPATH)
  common.py     WS/CFG/FF helpers          tts.py      Edge TTS, cached by text hash
  compose.py    timing + per-scene render  gfx.mjs     bg loop, frames, stage text, subtitles, card frames
  mix.py bgm.py narration + synthesized BGM, ducking, loudnorm
  storyboard.py fills storyboard.md.tmpl   check.py    stats + contact sheets
  setup.sh      runtime under ~/.local/share/promo-video (venv, node_modules/playwright-core)

<workspace>/                            e.g. ~/promo/<product>  (promo.sh init makes one from template/)
  promo.json            slug, version, brand, voice, clip sets, labels, card_min, loud_cards
  narr.py               N = {scene_id: [(subtitle, spoken_or_None, mark), ...]}
  scenes.py             scene list -> scenes.json (imports narr)
  cards.mjs             animated cards: export default (h) => ({ id: (c, s) => html })
  storyboard.md.tmpl    storyboard text with {{FILE}} {{DURATION}} {{SIZE}} {{TABLE}}
  assets/mark.svg       product logo (chrome, cards)
  clips/<set>/<clip>.mp4 + clips/<set>/<clip>/marks.json   recorded screens (1280x800 browser content)
  files/                mock file contents used by recordings (docx html, slide images)
  rec/                  recording kit: mock server, data*.mjs, rec_*.mjs, reclib.mjs, BRIEF.md
  tts-cache/  gfx/  audio/  work/       generated (timeline.json, NN_id.mp4, final.mp4, contact_*.jpg)
```

Runtime: shared `/srv/work-all/promo-video` when present, else `~/.local/share/promo-video` built on first use (`bash promo.sh setup` rebuilds) (pip: edge-tts numpy scipy imageio-ffmpeg pillow; playwright-core 1.62.1 matching `~/.cache/ms-playwright/chromium_headless_shell-1255`). ffmpeg comes from imageio-ffmpeg (no system ffmpeg/ffprobe on this host).

## Scenes (`scenes.py`)

- App scene `A(id, label, title, bullets, parts, chip=None, speed=1.2, fit=False, zoom=[])`
  - left stage: `label` (small teal), `title`, `bullets` (≤4, short), `chip` = `NEW` / `시범 운영` / `곧 제공`.
  - `parts`: `B(clip, frame='browser'|'plain'|'phone', src='<clip set>', ss=<raw s>, to=<raw s>)`. Parts play in order; the last frame is held while narration continues.
  - `speed`: playback speed of the recording (1.2 normal; 1.3–1.7 for long new recordings).
  - `fit=True`: montage mode, ignores marks and ends at speech end (+1.0 s).
  - `zoom`: `dict(ct=<raw clip s>, p=<part idx>, len=s, cx, cy, z)`; cx/cy in clip pixels (1280x800). 1–2 per scene at the key moment.
- Card `C(id, card=<cards.mjs key, default id>, name='<storyboard title>', desc='<storyboard visual>')`.
- Chapter card `CH(id, no='01', title, items=[chips])` uses the shared `chapter` card.

## Narration (`narr.py`)

`(subtitle, spoken, mark)`: subtitle is burned in; `spoken` (or None) is what TTS reads; `mark` = key in the clip's `marks.json` (`s2`, `s3`… set by `mark('sN')` while recording) or `part:N`. A line never starts before its mark; the first line has no mark. Cards reveal elements with `c(i, x)` = start of line i + x seconds, so card animations follow the voice.

## Timing (compose.py)

LEAD 0.55 s before the first line, GAP 0.32 between lines, TAIL 0.75 after the last line, HOLD 0.6 after the last clip frame, fade 0.4 in/out per scene. App scene length = max(clip end + HOLD, speech end + TAIL). Card length = speech end + TAIL + 0.35, at least `card_min[id]`. `promo.sh plan` prints the total and writes `work/timeline.json`; `gfx cards` must run after `plan` because card frames are timed to it.

## Look

1920x1080: animated dark-blue bg loop (20 s), app window at x560 y128 (1280x800 + 38 px browser bar with the product URL), left stage text at x78, subtitle bar at the bottom (font shrinks to fit one line), chrome = logo top-left + badge top-right (`promo.json brand`). Teal `#3fd0d8` + green `#7CC242` accents, Noto Sans CJK KR.

## Audio

Voice normalized to -16 LUFS. BGM synthesized by `bgm.py` (94 BPM, D major I–vi–IV–V, pads/arp/bass; no downloaded music), ducked to -8.5 dB under speech, -5 dB in pauses, -3/-6 dB on `loud_cards`. Two-pass loudnorm to -16 LUFS / -1.5 dBTP. Expect LRA ≈ 5.5 LU, peak ≈ -2.6 dBFS.

## Costs (10-min video, this host)

tts: seconds when cached, ~2 s per new line. gfx static+subs+cards: ~4 min. render (JOBS=3): ~12 min. final (mix + x264 slow CRF 21): ~8 min → ≈150 MB. Recording one clip: 1–2 min.

Each workspace keeps its own clip inventory and notes (which clips are superseded) in `<workspace>/README.md`. `promo.sh share [P]` copies the workspace sources, named clip sets and TTS cache to `/srv/share/promo/P`; `promo.sh init DIR --from P` makes a workspace whose `promo.json` points at the library clips (absolute paths) and adds an empty `new` set.
