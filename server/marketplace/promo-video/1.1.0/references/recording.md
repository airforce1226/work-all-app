# Recording screens

Screens are recorded from the **real built frontend** running in headless Chrome against a **mock backend** with fictional data. They are never recorded against a dev or production server.

## Kit (`<workspace>/rec/`)

A workspace that already has a kit documents it in `rec/BRIEF.md`; follow that file. For a new product, start from a library kit with `promo.sh init <dir> --kit <product>` (`promo.sh products` shows which have one) and replace the product-specific parts: the mock API in `data*.mjs`, the sign-in in `lib.mjs` `context()`, and the scene scripts. A kit has these parts:

| File | Role |
|---|---|
| `server.mjs` | Serves `$DIST` (or `$FRONTEND/dist`) and answers the API with mock data; unknown requests return 404 and are listed at `GET /__unknown`; `/__scene?name=` resets state to a seed, `/__stream?name=` picks the next streamed answer. Extensions load from `EXT=data_x.mjs`. |
| `data.mjs` (+ `data_<area>.mjs`) | Fictional users, seeds per scene, canned responses. The frontend usually validates responses (zod etc.), so match its schemas exactly. |
| `lib.mjs` | `launch()` with `$PLAYWRIGHT_CORE` / `$CHROME_EXE`; `context()` signs in the fictional user (app-specific storage), fixes the clock (`page.clock.install`) and locale `ko-KR` / `Asia/Seoul`; `startRecording()` = CDP screencast → JPEG frames + timestamps. |
| `reclib.mjs` | `record(name, opts, prepare, act)`, eased `click`/`point`, `typeText` (20–26 cps), `typeKeys`, `callout(locator, label)` (pulsing ring + label, 1–2 per scene), `mark('s2')` cues written to `marks.json`, visible cursor and click ripple. |
| `srv.sh` | `start PORT [ext]` / `stop PORT` with a PID file (never pkill by pattern). |
| `tovideo.py` | Frames + timestamps → constant 30 fps `clips/$REC_SET/<clip>.mp4`. |

## Steps

1. Build the target ref of the product in a worktree (`git worktree add …`, `npm ci && npm run build`) and `export FRONTEND=<worktree>/frontend`.
2. `bash promo.sh srv start <port> [data_x.mjs]`.
3. `PORT=<port> REC_SET=new bash promo.sh rec <script>.mjs <clip…>`, then `REC_SET=new bash promo.sh tovideo <clip…>`.
4. Check `curl -s http://127.0.0.1:<port>/__unknown` (should be empty or harmless) and view 3–4 frames from `clips/new/<clip>/`.
5. `bash promo.sh srv stop <port>`; remove the worktree when done.

## Conventions

- App viewport 1280x800 (shown inside a browser frame with the product URL); plain pages (document viewers, mail window, console) 1280x838; phone 390x844 at 2x with an iPhone user agent.
- Clips play at 1.2x or faster: leave 1.5–2.5 s of calm hold after each beat, 12–22 s raw per clip, cursor moves eased.
- Call `mark('sN')` at the moment the Nth narration line should start; narration line N (from the second on) carries mark `sN`.
- Mock only server data. If the real UI differs from the planned narration, report it and change the narration, not the UI.
- Pages that stand in for external apps (Word viewer, mail window, console) are unbranded HTML; anything showing the user's PC is labelled "실행 화면 예시".
