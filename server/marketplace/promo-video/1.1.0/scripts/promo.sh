#!/usr/bin/env bash
# promo-video driver. Usage: bash promo.sh <cmd> [args]. Workspace = $PROMO_WS or the current directory (must hold promo.json).
#   (runtime)              /srv/work-all/promo-video when present, else ~/.local/share/promo-video, set up automatically on first use
#   setup                  (re)build the runtime now (venv + playwright-core + headless Chrome)
#   products               list the team library (/srv/share/promo/<product>): videos, clips and recording kits
#   init DIR               new workspace from the template (cards-only demo that renders without recordings)
#   init DIR --from P      new workspace from library product P (its narration, cards, recording kit; clips used in place)
#   init DIR --kit P       new workspace from the template plus P's recording kit (rec/) to adapt to another system
#   share [P]              publish this workspace to the library as product P (default: folder name); new clip sets included
#   env                    print resolved paths
#   scenes                 run workspace scenes.py -> scenes.json
#   tts                    synthesize narration (cached) -> audio/tts.json
#   plan                   timeline only -> work/timeline.json (prints total)
#   gfx [static subs cards card:<id> bg]   graphics (needs plan first; bg only once)
#   render [scene ids]     render all or some scenes -> work/NN_id.mp4 (JOBS=3)
#   final                  concat + narration/BGM mix + encode (CRF 21, tv range) -> work/final.mp4
#   check [mm:ss ...]      stats (duration, loudness, peak, silences) + contact sheets -> work/contact_*.jpg
#   storyboard OUT.md [VIDEO]   fill storyboard.md.tmpl
#   deliver                copy final.mp4 + storyboard to ~/outbox/<slug>-v<version>-<yyyymmdd>.*
#   all                    scenes tts plan gfx render final check
#   srv start|stop PORT [ext.mjs]   mock backend for recording (needs FRONTEND or DIST)
#   rec <script.mjs> [clip...]      run a recording script from rec/ (needs PORT, FRONTEND)
#   tovideo <clip...>      frames -> clips/$REC_SET/<clip>.mp4 (REC_SET default new)
set -euo pipefail
SK=$(cd "$(dirname "$0")" && pwd)
if [ -n "${PROMO_RT:-}" ]; then RT=$PROMO_RT
elif [ -x /srv/work-all/promo-video/venv/bin/python ]; then RT=/srv/work-all/promo-video
else RT=$HOME/.local/share/promo-video; fi
PY=$RT/venv/bin/python
export PROMO_LIB=${PROMO_LIB:-/srv/share/promo} PYTHONDONTWRITEBYTECODE=1
cmd=${1:-help}; shift || true
if [ "$cmd" = setup ]; then PROMO_RT=$RT exec bash "$SK/setup.sh"; fi
if [ "$cmd" != help ] && [ ! -x "$PY" ]; then echo "promo-video: setting up the runtime in $RT (first use only, a few minutes)" >&2; PROMO_RT=$RT bash "$SK/setup.sh" >&2 || exit 2; fi
# The team library needs group workshare; a login that predates joining the group gets it through sg.
if [ ! -r "$PROMO_LIB" ] && [ -z "${PROMO_SG:-}" ] && getent group workshare | cut -d: -f4 | tr , '\n' | grep -qx "$(id -un)"; then
  export PROMO_SG=1; exec sg workshare -c "umask 002; $(printf '%q ' bash "$0" "$cmd" "$@")"
fi
umask 002
lib() { python3 "$SK/library.py" "$@"; }
if [ "$cmd" = products ]; then lib products; exit; fi
if [ "$cmd" = help ]; then sed -n "2,/^set -euo/p" "$0" | grep "^#"; exit 0; fi
if [ "$cmd" = init ]; then lib init "$SK/../template" "$@"; exit; fi
export PROMO_WS=$(cd "${PROMO_WS:-$PWD}" && pwd)
[ -f "$PROMO_WS/promo.json" ] || { echo "promo.json not found in $PROMO_WS (set PROMO_WS)" >&2; exit 2; }
export FF=$("$PY" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())')
export PLAYWRIGHT_CORE=${PLAYWRIGHT_CORE:-$RT/node_modules/playwright-core}
if [ -z "${CHROME_EXE:-}" ]; then
  for c in "$RT"/browsers/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell "$HOME"/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell; do [ -x "$c" ] && { CHROME_EXE=$c; break; }; done
fi
export CHROME_EXE=${CHROME_EXE:-}
export PYTHONPATH=$SK PYTHONDONTWRITEBYTECODE=1
cd "$PROMO_WS"
case $cmd in
  env) printf 'PROMO_WS=%s\nFF=%s\nPLAYWRIGHT_CORE=%s\nCHROME_EXE=%s\nFRONTEND=%s\n' "$PROMO_WS" "$FF" "$PLAYWRIGHT_CORE" "$CHROME_EXE" "${FRONTEND:-unset}" ;;
  scenes) "$PY" scenes.py ;;
  tts) nice -n 10 "$PY" "$SK/tts.py" ;;
  plan) "$PY" "$SK/compose.py" --plan ;;
  gfx) [ -f gfx/bgloop.mp4 ] || nice -n 10 node "$SK/gfx.mjs" bg; nice -n 10 node "$SK/gfx.mjs" "$@" ;;
  render) JOBS=${JOBS:-3} "$PY" "$SK/compose.py" "$@" ;;
  final)
    nice -n 10 "$FF" -loglevel error -y -f concat -safe 0 -i work/concat.txt -c copy work/video_noaudio.mp4
    nice -n 10 "$PY" "$SK/mix.py"
    nice -n 10 "$FF" -loglevel error -y -i work/video_noaudio.mp4 -i audio/mix.wav -map 0:v -map 1:a \
      -vf "scale=in_range=pc:out_range=tv,format=yuv420p" -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
      -c:v libx264 -crf 21 -preset slow -threads 4 -c:a aac -b:a 192k -ar 48000 -shortest -movflags +faststart work/final.mp4
    ls -la work/final.mp4 ;;
  check) "$PY" "$SK/check.py" "$@" ;;
  storyboard) "$PY" "$SK/storyboard.py" "$@" ;;
  deliver)
    read -r SLUG VER < <("$PY" -c 'import json; c=json.load(open("promo.json")); print(c["slug"], c["version"])')
    D=$(date +%Y%m%d); OUT=$HOME/outbox; mkdir -p "$OUT"
    cp work/final.mp4 "$OUT/$SLUG-v$VER-$D.mp4"
    "$PY" "$SK/storyboard.py" "$OUT/$SLUG-v$VER-스토리보드-$D.md" "$OUT/$SLUG-v$VER-$D.mp4"
    ls -la "$OUT/$SLUG-v$VER-$D.mp4" "$OUT/$SLUG-v$VER-스토리보드-$D.md" ;;
  all) for c in scenes tts plan "gfx static subs cards" render final check; do bash "$0" $c || exit 1; done ;;
  share) lib share "$PROMO_WS" "$@" ;;
  srv) cd rec && bash srv.sh "$@" ;;
  rec) s=$1; shift; cd rec && : "${PORT:?set PORT}" && : "${FRONTEND:?set FRONTEND to the built frontend dir}" && nice -n 10 node "$s" "$@" ;;
  tovideo) cd rec && "$PY" tovideo.py "$@" ;;
  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
