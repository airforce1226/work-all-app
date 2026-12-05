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
  { name: 'no menu: the input box', screen: IDLE, start: null, blocked: false, menu: null },
];
