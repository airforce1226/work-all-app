#!/usr/bin/env bash
# Create the promo-video runtime: Python venv (edge-tts, numpy, scipy, imageio-ffmpeg, pillow) and playwright-core.
# playwright-core must match an installed chrome-headless-shell in ~/.cache/ms-playwright (1.62.1 <-> build 1255).
set -euo pipefail
RT=${PROMO_RT:-$HOME/.local/share/promo-video}; mkdir -p "$RT"
export PYTHONDONTWRITEBYTECODE=1
[ -x "$RT/venv/bin/python" ] || python3 -m venv "$RT/venv"
"$RT/venv/bin/pip" install -q edge-tts numpy scipy imageio-ffmpeg pillow
if [ ! -d "$RT/node_modules/playwright-core" ]; then
  src=${FRONTEND:-}/node_modules/playwright-core
  if [ -n "${FRONTEND:-}" ] && [ -d "$src" ]; then mkdir -p "$RT/node_modules"; cp -r "$src" "$RT/node_modules/"
  else npm install --prefix "$RT" playwright-core@1.62.1; fi
fi
ls -d "$HOME"/.cache/ms-playwright/chromium_headless_shell-* >/dev/null 2>&1 || node "$RT/node_modules/playwright-core/cli.js" install chromium-headless-shell
fc-list | grep -q "Noto Sans CJK KR" || echo "warning: font 'Noto Sans CJK KR' not found; cards and subtitles need it" >&2
echo "runtime ready: $RT"
