#!/usr/bin/env bash
# Create the promo-video runtime in $PROMO_RT: Python venv (edge-tts, numpy, scipy, imageio-ffmpeg, pillow),
# playwright-core 1.62.1 and its headless Chrome (build 1255) under $PROMO_RT/browsers.
# promo.sh runs this by itself on first use. A server admin can build one shared copy for everybody:
#   PROMO_RT=/srv/work-all/promo-video bash setup.sh
set -euo pipefail
RT=${PROMO_RT:-$HOME/.local/share/promo-video}; mkdir -p "$RT"
export PYTHONDONTWRITEBYTECODE=1
[ -x "$RT/venv/bin/python" ] || python3 -m venv "$RT/venv"
"$RT/venv/bin/pip" install -q --disable-pip-version-check edge-tts numpy scipy imageio-ffmpeg pillow
[ -d "$RT/node_modules/playwright-core" ] || npm install --silent --prefix "$RT" playwright-core@1.62.1
if ! ls -d "$RT"/browsers/chromium_headless_shell-* >/dev/null 2>&1; then
  mkdir -p "$RT/browsers"
  have=$(ls -d "$HOME"/.cache/ms-playwright/chromium_headless_shell-1255 2>/dev/null || true)
  if [ -n "$have" ]; then cp -r "$have" "$RT/browsers/"
  else PLAYWRIGHT_BROWSERS_PATH="$RT/browsers" node "$RT/node_modules/playwright-core/cli.js" install chromium-headless-shell; fi
fi
chmod -R a+rX "$RT"
fc-list | grep "Noto Sans CJK KR" >/dev/null || echo "warning: font 'Noto Sans CJK KR' not found; cards and subtitles need it" >&2
echo "runtime ready: $RT"
