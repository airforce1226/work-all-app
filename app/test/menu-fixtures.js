// Claude Code choice menus as the phone's capture (capture-pane -p -J) shows them, with what both parsers make of them:
// lib/phone.js menuOf (JS) and lib/assistact.js parse_menu (Python) must agree on every one (test/phone.test.js and
// test/assistact.test.js). `menu` is menuOf's answer without `start`; `blocked`: the guards refuse answering it;
// `toolong`: no line of Claude (●) above it in the capture, so it cannot be checked whole.
'use strict';

const RULE = '─'.repeat(60);

const PERMISSION = [
  '● 상태를 확인하겠습니다.',
  '',
  '● Bash(git status --short)',
  '  ⎿  Running…',
  '',
  RULE,
  ' Bash command',
  '',
  '   git status --short',
  '   Show working tree status',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for git status commands in /home/u/project/alpha",
  '   3. No, and tell Claude what to do differently (esc)',
  '',
  ' Esc to cancel · Tab to amend',
  '',
].join('\n');

// Trailing spaces as the terminal pads them.
const ASK = [
  '● 두 가지 방법이 있습니다. · summary          ',
  RULE,
  ' ☐ 응답 코드                         ',
  '                                    ',
  '│ 오류 응답에 어떤 HTTP 코드를 쓸까요? 지금은 모두 500을 돌려줍니다. 클라이언트는 400대 코드를     ',
  '│ 구분해서 다시 시도할지 정합니다.                                    ',
  '',
  '❯ 1. 400 Bad Request          ',
  '     잘못된 입력이면 400으로 돌려줍니다',
  '  2. 422 Unprocessable Entity',
  '     형식은 맞지만 값이 틀리면 422',
  '  3. Type something.',
  RULE,
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel     ',
].join('\n');

const MULTI = [
  '● 넣을 기능을 고르세요.',
  RULE,
  '←  ☐ 기능  ☐ 범위  ✔ Submit  →',
  '',
  '│ 어떤 기능을 넣을까요? (Select all that apply)',
  '',
  '❯ 1. [ ] 로그인',
  '     SSO 로그인',
  '  2. [×] 검색',
  '  3. [ ] Type something',
  '     Submit',
  RULE,
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

const DEPLOY = [
  '● 물어보겠습니다.',
  RULE,
  ' ☐ dev 배포',
  '',
  '│ alpha dev 환경에 54f56cf를 올릴까요?',
  '',
  '❯ 1. 하지 않음',
  '     지금은 하지 않습니다',
  '  2. 진행',
  '  3. Type something.',
  RULE,
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// Claude Code breaks a long token over lines itself: the guards see it joined too.
const WRAPPED = [
  '● Bash(JOB=dep… ./run.sh)',
  '',
  RULE,
  ' Bash command',
  '',
  '   JOB=dep',
  '   loy_prod ./run.sh',
  '   Run the job',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No, and tell Claude what to do differently (esc)',
  '',
  ' Esc to cancel',
].join('\n');

// A rule inside the command: the menu as shown starts there, the guards look from the tool line above.
const HIDDEN = [
  "● Bash(ssh web1 <<'EOF' …)",
  '',
  RULE,
  ' Bash command',
  '',
  "   ssh web1 <<'EOF'",
  '   docker compose down',
  '   EOF',
  '   ' + RULE,
  '   echo done',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel',
].join('\n');

// Its start ran past the capture: no line of Claude above it.
const TOOLONG = [
  ...Array.from({ length: 6 }, (_, i) => `   step ${i + 1}`),
  RULE,
  ' Bash command',
  '',
  '   ./run.sh',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don\u2019t ask again for: ./run.sh",
  '   3. No',
  '',
  ' Esc to cancel',
].join('\n');

// The last screen of a multi-question AskUserQuestion: no footer, the options are the last lines (trailing spaces as
// the terminal pads them).
const REVIEW = [
  '● 두 가지를 여쭙겠습니다.',
  '  ⎿  Allowed by auto mode',
  '',
  RULE,
  '←  ☒ 이름 선점  ☒ 패키지 보호  ✔ Submit  →',
  '',
  'Review your answers',
  '',
  ' │ ● alpha 이름을 다른 사람이 먼저 잡으면 잘못된 패키지가 들어올 수 있습니다. 빈 패키지를 올려 이름을   ',
  ' │   먼저 잡아 둘까요?',
  '   → 하지 않음 (Recommended)',
  ' │ ● alpha 레지스트리에는 보호 규칙이 없습니다. Maintainer 이상만 올리도록 규칙을 걸까요?',
  '   → 걸기 (Recommended)',
  '',
  '❯ 1. Submit answers   ',
  '  2. Cancel',
].join('\n');

const AGENT_ASK = [
  '● 남은 일을 정리했습니다.',
  '› Message from @general-purpose (ctrl+o to expand)',
  '',
  RULE,
  '  Ask · 내보내기',
  '',
  '  │ 대화 내보내기는 지금 막혀 있습니다. 문서보안 서버가 연결된 환경에서는 막도록 정했기 때문입니다.',
  '  │ 어떻게 할까요?',
  '  ❯ 1. 보호해서 내보내기 (Recommended)',
  '       내보낸 파일을 다른 파일처럼 감싼 뒤 내려보냅니다.',
  '    2. 지금처럼 막아 두기',
  '       답변 복사와 저장은 그대로 쓸 수 있습니다.',
  '    3. Type something else',
  '',
  '  ↑/↓ to navigate · Enter to submit · ctrl+g to edit in Vim · Esc to cancel',
].join('\n');

// Claude Code 2.1.347: the footer in lower case.
const LOWER_ASK = [
  '● Codex 카드 이메일 표시를 dev에 커밋했습니다(6f013e2). 바로 배포할까요?',
  '  ⎿  $ node --test test/usage.test.js',
  '',
  RULE,
  '  Ask · 배포',
  '',
  '  │ Codex 카드 이메일 표시를 dev에 커밋했습니다(6f013e2). 바로 사내 Windows 앱 업데이트로',
  '  │ 배포할까요?',
  '  ❯ 1. 지금 배포',
  '       push하고 CI가 통과하면 사내 업데이트 경로 세 곳에 게시합니다',
  '    2. 나중에 묶어서',
  '       다음 변경과 함께 배포합니다',
  '    3. Type something else',
  '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
].join('\n');

// A multi-select tab of a multi-question AskUserQuestion (Claude Code 2.1.347, captured live): the tab line has no
// boxes or arrows, the line under the last box is Next, and the footer has no "enter to".
const TABBED_MULTI = [
  '● AI Flow 비용을 어디에 보일지 묻겠습니다.',
  '',
  RULE,
  '  Ask  비용 표시   서버 연결   Submit                                                ',
  '                                                                                     ',
  '  │ AI Flow 비용은 PC 사용량 패널에 이미 나옵니다. 내 PC 모드와',
  '  │ 폰에는 없습니다. 어디에 보이게 할까요?',
  '  ❯ 1. [ ] 폰 사용량 탭                                ',
  '           폰 사용량 탭에 이번 달 비용 한 줄을 더합니다.',
  '    2. [ ] 모델별 내역까지',
  '           모델별 비용도 보여 줍니다.                  ',
  '    3. [ ] Type something else                         ',
  '       Next                                            ',
  '        ',
  '  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel                    ',
].join('\n');

const IDLE = [
  '● 끝났습니다. 다음 순서를 고르세요:',
  '  1. 테스트',
  '  2. 리뷰',
  '',
  RULE,
  '❯ ',
  RULE,
  '  ? for shortcuts',
].join('\n');

module.exports = [
  { name: 'permission prompt', screen: PERMISSION, start: 5, blocked: false, menu: {
    title: 'Bash command', question: 'git status --short\nShow working tree status\nDo you want to proceed?', multi: false,
    options: [{ n: 1, label: 'Yes', hint: '' }, { n: 2, label: "Yes, and don't ask again for git status commands in /home/u/project/alpha", hint: '', pc: true },
      { n: 3, label: 'No, and tell Claude what to do differently (esc)', hint: '' }] } },
  { name: 'AskUserQuestion', screen: ASK, start: 1, blocked: false, menu: {
    title: '응답 코드', question: '오류 응답에 어떤 HTTP 코드를 쓸까요? 지금은 모두 500을 돌려줍니다. 클라이언트는 400대 코드를 구분해서 다시 시도할지 정합니다.', multi: false,
    options: [{ n: 1, label: '400 Bad Request', hint: '잘못된 입력이면 400으로 돌려줍니다' }, { n: 2, label: '422 Unprocessable Entity', hint: '형식은 맞지만 값이 틀리면 422' },
      { n: 3, label: 'Type something.', hint: '', typing: true }, { n: 4, label: 'Chat about this', hint: '', typing: true }] } },
  { name: 'multi-select', screen: MULTI, start: 1, blocked: false, menu: {
    title: '기능  ☐ 범위  ✔ Submit', question: '어떤 기능을 넣을까요? (Select all that apply)', multi: true,
    options: [{ n: 1, label: '[ ] 로그인', hint: 'SSO 로그인' }, { n: 2, label: '[×] 검색', hint: '' }, { n: 3, label: '[ ] Type something', hint: '', typing: true },
      { n: 4, label: 'Chat about this', hint: '', typing: true }] } },
  { name: 'a deploy question', screen: DEPLOY, start: 1, blocked: true, menu: {
    title: 'dev 배포', question: 'alpha dev 환경에 54f56cf를 올릴까요?', multi: false,
    options: [{ n: 1, label: '하지 않음', hint: '지금은 하지 않습니다' }, { n: 2, label: '진행', hint: '' }, { n: 3, label: 'Type something.', hint: '', typing: true },
      { n: 4, label: 'Chat about this', hint: '', typing: true }] } },
  { name: 'a wrapped deploy token', screen: WRAPPED, start: 2, blocked: true, menu: {
    title: 'Bash command', question: 'JOB=dep\nloy_prod ./run.sh\nRun the job\nDo you want to proceed?', multi: false,
    options: [{ n: 1, label: 'Yes', hint: '' }, { n: 2, label: 'No, and tell Claude what to do differently (esc)', hint: '' }] } },
  { name: 'a rule inside the command', screen: HIDDEN, start: 8, blocked: true, menu: {
    title: 'echo done', question: 'Do you want to proceed?', multi: false,
    options: [{ n: 1, label: 'Yes', hint: '' }, { n: 2, label: 'No', hint: '' }] } },
  { name: 'its start past the capture', screen: TOOLONG, start: 6, blocked: false, toolong: true, menu: {
    title: 'Bash command', question: './run.sh\nDo you want to proceed?', multi: false,
    options: [{ n: 1, label: 'Yes', hint: '' }, { n: 2, label: 'Yes, and don\u2019t ask again for: ./run.sh', hint: '', pc: true }, { n: 3, label: 'No', hint: '' }] } },
  { name: 'the review screen', screen: REVIEW, start: 3, blocked: false, menu: {
    title: 'Review your answers', question: '● alpha 이름을 다른 사람이 먼저 잡으면 잘못된 패키지가 들어올 수 있습니다. 빈 패키지를 올려 이름을 먼저 잡아 둘까요?\n' +
      '→ 하지 않음 (Recommended)\n● alpha 레지스트리에는 보호 규칙이 없습니다. Maintainer 이상만 올리도록 규칙을 걸까요?\n→ 걸기 (Recommended)', multi: false,
    options: [{ n: 1, label: 'Submit answers', hint: '' }, { n: 2, label: 'Cancel', hint: '' }] } },
  { name: "a background agent's question (2.1.339)", screen: AGENT_ASK, start: 3, blocked: false, menu: {
    title: 'Ask · 내보내기', question: '대화 내보내기는 지금 막혀 있습니다. 문서보안 서버가 연결된 환경에서는 막도록 정했기 때문입니다. 어떻게 할까요?', multi: false,
    options: [{ n: 1, label: '보호해서 내보내기 (Recommended)', hint: '내보낸 파일을 다른 파일처럼 감싼 뒤 내려보냅니다.' },
      { n: 2, label: '지금처럼 막아 두기', hint: '답변 복사와 저장은 그대로 쓸 수 있습니다.' }, { n: 3, label: 'Type something else', hint: '', typing: true }] } },
  { name: 'a lower-case footer (2.1.347)', screen: LOWER_ASK, start: 3, blocked: true, menu: {
    title: 'Ask · 배포', question: 'Codex 카드 이메일 표시를 dev에 커밋했습니다(6f013e2). 바로 사내 Windows 앱 업데이트로 배포할까요?', multi: false,
    options: [{ n: 1, label: '지금 배포', hint: 'push하고 CI가 통과하면 사내 업데이트 경로 세 곳에 게시합니다' },
      { n: 2, label: '나중에 묶어서', hint: '다음 변경과 함께 배포합니다' }, { n: 3, label: 'Type something else', hint: '', typing: true }] } },
  { name: 'a multi-select tab without an enter footer (2.1.347)', screen: TABBED_MULTI, start: 2, blocked: false, menu: {
    title: 'Ask  비용 표시   서버 연결   Submit', question: 'AI Flow 비용은 PC 사용량 패널에 이미 나옵니다. 내 PC 모드와 폰에는 없습니다. 어디에 보이게 할까요?', multi: true,
    options: [{ n: 1, label: '[ ] 폰 사용량 탭', hint: '폰 사용량 탭에 이번 달 비용 한 줄을 더합니다.' }, { n: 2, label: '[ ] 모델별 내역까지', hint: '모델별 비용도 보여 줍니다.' },
      { n: 3, label: '[ ] Type something else', hint: '', typing: true }] } },
  { name: 'no menu: the input box', screen: IDLE, start: null, blocked: false, menu: null },
];
