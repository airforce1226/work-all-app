---
name: promo-video
description: Plan and produce a narrated promo or intro video for a web service: scenario review against the current code, Korean TTS narration, screen recordings against a mock backend, animated cards, subtitles and music, MP4 plus storyboard. Use for /promo-video, $promo-video, 홍보영상, 소개 영상, 시연 영상, 영상 시나리오.
---

# Promo video

Use `/promo-video [workspace] [review|build|record <scenes>|deliver]` in Claude Code and `$promo-video …` in Codex. Default: **review** of the latest version in the workspace.

The pipeline is in this skill's `scripts/` folder. Run it as `bash <skill dir>/scripts/promo.sh <cmd>`, where `<skill dir>` is `~/.claude/skills/promo-video` (Claude) or `~/.agents/skills/promo-video` (Codex). `promo.sh help` lists the commands. Content lives in a **workspace** per product, usually `~/promo/<product>` (`ls ~/promo`). Each workspace has a `README.md` with its clip inventory and notes.

Read before working:
- `references/pipeline.md`: workspace layout, `promo.json`, scene and narration schema, timing, cards, audio levels, render costs.
- `references/review-checklist.md`: checks for every scenario review. Each one comes from a real miss in earlier videos.
- `references/recording.md`: how to record screens from the real frontend against a mock backend.

Nothing to install. promo.sh uses the shared runtime `/srv/work-all/promo-video` (Python venv, playwright-core, headless Chrome) when the server has one, and otherwise builds `~/.local/share/promo-video` by itself on first use. `promo.sh setup` rebuilds it.

**Team library** `/srv/share/promo/<product>` (group `workshare`): finished workspaces with their narration, cards, clip sets, TTS cache and recording kit. `promo.sh products` lists them.
- Next version of a library product: `promo.sh init ~/promo/<product> --from <product>`. Library clips are used in place; new recordings go to the workspace's `clips/new`.
- New product: `promo.sh init ~/promo/<product>` (template, cards-only demo that renders with `promo.sh all`), or `--kit <product>` to start from an existing recording kit (mock server, sign-in context, recording helpers) and adapt it.
- After delivery, move `clips/new` to a named set (e.g. `clips/v8`), register it in `promo.json`, then `promo.sh share` (from the workspace) so the next person starts from your version.

## 1. Review the scenario (no rendering)

1. Read the latest storyboard (`~/outbox/<slug>-v*-스토리보드-*.md`) and the workspace files: `narr.py`, `scenes.py`, `storyboard.md.tmpl` and `README.md`. If two versions are to be merged, line their scenes up side by side.
2. Check every claim against the product **as it is now**.
   - Fetch the product repository first. Use its main branch log, grep the UI strings, and `git merge-base --is-ancestor <commit> origin/main` for "already released".
   - Work through `references/review-checklist.md`.
   - List the mismatches in a table: old wording, current state, proposed fix.
3. Propose a structure: chapters and order; scenes kept, merged or dropped; what is NEW. Give each section a length that adds up to the target.
4. Ask the user about the open decisions, one question each, with the recommended option first. In Claude Code use AskUserQuestion. Typical decisions: the structure; reusing old footage or re-recording it; scenes that need new recordings.
5. Show the full narration table: scene, subtitle, and source (그대로 / 수정 / 새로). Name the output files, then wait for approval. Never render before the narration is approved.

## 2. Build

1. Edit the workspace:
   - `narr.py`: subtitle, spoken form and cue for each line.
   - `scenes.py`: the scene list.
   - `cards.mjs`: new or changed cards.
   - `promo.json`: version, clip sets, card minimums.
   - `storyboard.md.tmpl`: header, the "what changed" section, and "실제 화면과 다를 수 있는 점".
2. Run `promo.sh scenes`, `promo.sh tts` and `promo.sh plan`. Check the total against the target. Check that no app scene runs long after its narration and none cuts the screen short.
3. Record new screens only where needed, as `references/recording.md` describes. New clips go to `clips/new`. Move them to the next set (e.g. `clips/v8`), register it in `promo.json` and add it to the workspace `README.md`. Before recording, `promo.sh products` shows whether a kit exists for the product.
4. Run `promo.sh gfx static subs cards`. Card frames are timed to the narration, so run `plan` first. Look at the last frame of every new card.
5. Run `promo.sh render` in the background. A 10-minute video takes about 12 min with JOBS=3. Check free memory first; the shared host runs other work. After an edit, re-render only the changed scenes with `promo.sh render <id> …`, then always run `final` again.
6. Run `promo.sh final`, then `promo.sh check`, and **look at every contact sheet**. Pass criteria:
   - the duration is as planned;
   - loudness is -16 LUFS ±0.5, with true peak below -1.5 dBTP;
   - no silence is longer than 1.5 s;
   - every frame shows the right scene and subtitle;
   - no on-screen text contradicts the narration.

## 3. Deliver

`promo.sh deliver` copies the video to `~/outbox/<slug>-v<version>-<yyyymmdd>.mp4` and fills in the storyboard next to it. Then `promo.sh share` to update the team library. Report:
- both paths and the length;
- the check results;
- every change from the approved narration, and why;
- the known differences between the video and the real screens.

## Rules

- Phases run in order: review, approved narration, build.
- Use fictional data only. On screen and in mocks there must be:
  - no real people, phone numbers or e-mail addresses (use example.test);
  - no hosts other than the product URL.
  - Money examples carry "(예시)".
- The byline is the team name; the security label is 대외비.
- Stand-ins for Office, mail or console windows are unbranded. Label them as examples when they show the user's own PC.
- The online TTS (Edge) receives narration sentences only, never names, hosts or IPs. Put the spoken form of a name in the narration tuple and list those forms in the storyboard.
- Write the narration in natural Korean: one fact per sentence, no 번역투, no hype.
- Run heavy steps under `nice` and never touch containers or deploy folders. Wait for a render in a way that ends on both success and error. Never wait with `pgrep -f` on a pattern that also appears in the waiting command itself.
- Keep everything in the workspace, not in a temp folder. New clips, cards and narration go into the workspace before delivery.
