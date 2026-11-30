# IME harness

Browser checks for the terminal's 한글 composition preview (`renderer/ime.js`) and its password prompts (`renderer/secret.js`). Each script opens a real Chromium page with the app's own xterm, `style.css`, `theme.js`, `common.js` and `ime.js`, writes terminal output, dispatches IME composition events on xterm's textarea, and samples what each painted frame shows. They are not part of `npm test` (`test/*.test.js` does not reach this folder) and need no Electron.

## Requirements

- `playwright-core` from any local install: set `PLAYWRIGHT_CORE` to its folder, or have it resolvable with `require`.
- A Chromium or chrome-headless-shell binary: set `CHROME`, or use the one playwright installed. A host without the system libraries needs `LD_LIBRARY_PATH` pointed at them.
- The app's `node_modules` (`npm install` in `app/`).

```sh
export PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core
export CHROME=~/.cache/ms-playwright/chromium_headless_shell-<rev>/chrome-headless-shell-linux64/chrome-headless-shell
cd app/test/ime-harness
```

## Scripts

| Script | Checks | Run |
|---|---|---|
| `sweep.js` | The preview stays on the input box while an agent's output streams, split into chunks with small delays like ssh. Prints off-caret frames per chunking and a total. | `node sweep.js [label]` (about 4 min; each recording adds about 4 min) |
| `bug3.js` | Typing mid-line shows the text after the caret: one pane, a left/right tmux split, emoji and combining characters. Exits 1 on a failed case. | `node bug3.js [screenshot-prefix]` |
| `cases.js` | Idle cost, scrolled back, cursor hidden at rest, resize, frames held back at a pause, an xterm reply (DA) during a stalled update, a commit with no echo (shown ahead, dropped after 1 s), Enter after a commit, the pane's edge, an app wrapping before the edge (echo on the next row), the rest row redrawn while composing. Exits 1 on a failed check. | `node cases.js` |
| `typing.js` | Typing syllable after syllable (the next composition starts as the last one commits) while each echo arrives `rtt` ms later, at the row's end or mid-line. Prints frames where the row does not look as typed (`wrong`), the composed text is left of the caret typed up to (`behind`), or xterm's cursor shows left of the preview (`cursor`). | `node typing.js [rttMs] [end\|mid] [stepMs]` |
| `secret.js` | Password prompts (`renderer/secret.js`): keys move to the hidden password input after `[sudo] password for …:`, `…'s password:` and `Password:`, reach the terminal as typed, and return to xterm on Enter / Ctrl+C or once the output moves on; `비밀번호:` after a shell prompt or in an agent's input box stays with xterm; the badge sits by the cursor, inside the pane, and warns about Caps Lock. Exits 1 on a failed check. | `node secret.js` |

`synth.js` makes the default stream, a deterministic imitation of tmux 3.4 showing Claude Code while it generates. Real streams can be added to the sweep as recordings of a tmux client in util-linux `script`'s classic timing format (`script --timing=rec.tim -q -c 'tmux attach' rec.raw`: a header line in `.raw`, `<delay s> <bytes>` lines in `.tim`). Pass them as `REC=/path/rec,/path/rec2` (paths without `.raw`/`.tim`). Recordings are not kept in the repo because they show a real screen.

`APP=/path/to/app` tests another copy of the app, for example an older commit unpacked with `git archive`, with its `node_modules` linked.

A Chromium page with synthetic events is not the PC's Electron with a Windows IME: event order, candidate window placement and font metrics can differ there.
