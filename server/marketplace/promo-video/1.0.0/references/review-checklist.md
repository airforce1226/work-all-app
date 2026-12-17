# Scenario review checklist

Each item below comes from a real miss in an earlier promo series. Check all of them before you propose a structure.

## Claims vs. the product now

- **Protection wording.** An old narration said sensitive input is "blocked before sending". By then the product had changed: it showed the risk and let the user choose between cancel, an internal model, masking, or sending anyway. Read the current flow in the code. Never promise blocking, routing or enforcement that the code does not do.
- **Defaults and counts.** Defaults (e.g. the default model), counts of options, limits and amounts change often. Take them from the current config or code. Add "현재 기준 · 이후 바뀔 수 있습니다" when a value moves. Leave out budget figures that read like policy.
- **Negative claims.** "We don't search the web" became false once a web-search tool shipped. For every "does not" or "only" sentence, search the log for a feature that contradicts it.
- **Planned items.** Before you show a "coming soon" card, check each item against the main branch (`git merge-base --is-ancestor`). Shipped items get a scene or move to an "이 밖에도" card.
- **Status notes.** "Not merged yet" and "not released yet" notes in the old storyboard go stale. Re-check each one.
- **Names to drop.** Leave out vendor names and pilot dates or periods the user asked to remove. A video meant to outlive a pilot must not mention the pilot.

## Old footage vs. the new story

- Look at frames of every reused clip, not only its title. In one case a reused install screen said "internal Wi-Fi only", while the same video opened with "now available outside the office". That clip had to be re-recorded. To check whether the on-screen text has changed, search the code history for the old string: `git log -S"<old text>"`.
- The model picker, sidebar and icons differ between recording dates. That is acceptable when the user agrees to reuse old footage. List these differences under "실제 화면과 다를 수 있는 점".

## Structure

- Repetition: when several cards repeat the same benefit (a comparison card, a promise card and a feature scene), keep it once or twice.
- Overlapping features (two kinds of "edit with AI" screens): put them next to each other and give each a different focus. Do not repeat the same sentence in both.
- A merged video reads better as feature chapters with NEW chips than as "update block + old features".
- Length: aim for the target ±15 s. Play old features at 1.2x with full sentences. Play long new recordings at 1.3–1.7x, with 1–2 zooms.

## Narration

- Use natural Korean with one fact per sentence. The subtitle shows the written name; the TTS reads the spoken form. Examples: Claude → 클로드, Codex → 코덱스, # → 샵, @ → 골뱅이, HTML → 에이치티엠엘, PPT → 피피티, CSV → 씨에스브이, PowerShell → 파워셸, '+ 도구' → 플러스 도구, 38종 → 서른여덟 종, 12월 → 십이월. When the TTS slurs a word, say it a clearer way (e.g. "회사 밖" → "회사 바깥").
- Each line must match what is on screen at that moment. If the screen does not show what the approved line says, change the line to fit the screen and report the change.
