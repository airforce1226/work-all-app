# work-all

**AI 코딩 에이전트는 서버에 맡기고, PC에서는 화면만 봅니다.**

[English](README.md)

Claude Code와 Codex를 내 노트북이 아니라 Linux 작업 서버에서 여러 개 돌리고, Windows PC나 Mac의 앱 하나로 모두 지켜보고 답하는 데스크톱 앱입니다. 노트북을 덮어도 에이전트는 서버에서 계속 일하고, 끝나거나 질문하면 알림이 옵니다.

**다운로드**: [Windows (work-all-Setup.exe)](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-Setup.exe) · [macOS, Apple Silicon (work-all-mac.dmg)](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-mac.dmg) · [모든 릴리스 파일](https://github.com/airforce1226/work-all-releases/releases/latest). 작업 서버를 먼저 준비해야 쓸 수 있습니다(아래 1단계).

## 이런 분께 맞습니다

- Claude Code나 Codex를 여러 개 띄워 두고 일하는데, 노트북이 뜨거워지고 느려지는 분
- 긴 작업을 맡겨 놓고 퇴근하거나 자리를 비우고 싶은 분
- 회사 PC, 집 PC, 노트북 어디서든 하던 작업에 그대로 이어 붙고 싶은 분
- 팀원 여럿이 서버 한 대를 나눠 쓰면서 계정과 AI 사용량을 한눈에 보고 싶은 팀

## 할 수 있는 일

- 프로젝트마다 서버에 작업 공간(tmux 세션)을 두고, 사이드바에서 누르면 바로 그 창으로 바뀝니다.
- 화면을 나눠 에이전트 여러 개를 나란히 봅니다.
- AI가 질문하거나 권한 확인을 기다리면 데스크톱 알림과 함께 `응답 대기`로 표시하고, 할 일을 마친 창은 `작업 종료`로 조용히 표시합니다. Ctrl+Shift+U(Mac은 ⌘⇧U)를 누르면 답을 기다리는 창으로 차례로 갑니다.
- 터미널이 낯설면 대화형 화면에서 채팅하듯 일을 시킵니다.
- 대화가 길어져 컨텍스트가 차면 `/compact`를 대신 넣어 주는 옵션이 있습니다.
- 비서 패널이 커밋하지 않은 변경, push하지 않은 커밋, 오래 답을 기다리는 에이전트처럼 하다 만 일을 모아 보여 줍니다.
- 계정별 Claude·Codex 사용량, 서버 CPU·메모리, 파일 주고받기, 저장한 SSH·원격 데스크톱 세션을 같은 앱에서 씁니다.
- 관리자는 앱에서 팀원의 서버 계정을 만들고 비밀번호를 초기화합니다.

## 내 PC에서 돌릴 때와 무엇이 다른가요

먼저 짚어 둘 점이 있습니다. Claude와 Codex의 모델은 어느 쪽이든 각 회사의 클라우드에서 돕니다. 내 컴퓨터가 맡는 것은 에이전트 프로그램과 에이전트가 시키는 일(빌드, 테스트, 패키지 설치, 컨테이너 실행 같은 것)입니다. work-all은 이 부분을 작업 서버로 옮기고, PC에는 화면과 SSH 연결만 남깁니다.

| | 내 PC에서 직접 | work-all과 작업 서버 |
|---|---|---|
| 노트북을 덮거나 끄면 | 에이전트도 멈춥니다 | 서버에서 계속 일합니다. 다시 열면 그 자리에 붙습니다 |
| 동시에 돌리는 에이전트 수 | PC의 메모리와 CPU만큼 | 서버 자원만큼. 프로젝트마다 창을 나눠 둡니다 |
| 빌드와 테스트 부하 | PC가 느려지고 팬이 돕니다 | 서버가 받습니다. PC는 가볍게 유지됩니다 |
| 다른 PC에서 이어서 하기 | 작업이 그 PC에만 있습니다 | 어느 PC든 같은 서버에 붙으면 그대로 이어집니다 |
| 끝났는지 확인 | 창을 계속 들여다봐야 합니다 | 끝나거나 질문하면 알림과 표시가 옵니다 |
| 팀으로 쓸 때 | 사람마다 환경과 설정이 따로입니다 | 서버 한 대에 계정별로, 관리자가 앱에서 계정을 만듭니다 |
| 코드가 있는 곳 | 각자의 PC | 작업 서버 |
| 필요한 것 | PC 하나 | sudo가 되는 Linux 서버 하나와, PC에서 SSH로 닿는 주소 |

### 실제 서버에서 잰 값

실제로 쓰고 있는 작업 서버 한 대(32코어, 메모리 62 GB)에서 2026년 12월 2일에 잰 값입니다.

- 9개 계정이 Claude Code 세션 32개를 동시에 돌리고 있었고, 한 사람이 혼자 15개를 띄워 둔 경우도 있었습니다.
- 세션 하나가 쓰는 메모리는 중간값이 약 260 MB, 가장 큰 것이 약 550 MB였습니다. 32개를 모두 합쳐도 약 9 GB입니다.
- 같은 수를 노트북 한 대에서 띄운다고 하면 세션만으로 메모리 9 GB 남짓을 쓰고, 에이전트가 돌리는 빌드와 테스트는 그 위에 더해집니다. 서버에서는 이 부담을 PC가 지지 않습니다.

세션 수와 메모리는 그날의 작업에 따라 달라집니다. 빌드와 테스트가 쓰는 자원은 위 수치에 들어 있지 않습니다.

## 맞지 않는 경우

- 쓸 수 있는 Linux 서버가 없으면 쓸 수 없습니다. 서버 없이 저장한 SSH 세션만 다루는 방식도 있지만, 이 앱의 장점은 대부분 작업 서버에서 나옵니다.
- Mac은 Apple Silicon(M1 이후)만 됩니다. Intel Mac은 지원하지 않습니다. Windows에만 있는 몇 가지는 Mac에서 빠집니다. 원격 데스크톱을 Windows의 원격 데스크톱 연결 창으로 여는 것(앱 안의 원격 데스크톱 탭은 됩니다), MobaXterm 세션 가져오기, 앱에서 Tailscale 설치하기입니다.
- PC에서 서버로 SSH 연결이 늘 닿아야 합니다.

화면과 기능의 자세한 설명은 [app/README.ko.md](app/README.ko.md)에 있습니다.

## 준비물

- 작업 서버: Ubuntu 22.04·24.04·26.04, Debian 12·13, RHEL·Rocky Linux·AlmaLinux 9 가운데 하나, sudo 권한, PC에서 SSH(22번)로 닿는 주소
- PC: Windows 10 또는 11. OpenSSH 클라이언트가 필요합니다(최신 Windows에는 기본으로 들어 있고, 없으면 설정 > 앱 > 선택적 기능에서 켭니다).
- Mac: Apple Silicon Mac, macOS 12 이상. 기본으로 들어 있는 ssh만 있으면 됩니다.

## 1. 작업 서버 준비 (관리자, 한 번)

빈 서버에서 서버 묶음을 받아 체크섬을 확인하고 실행합니다.

```bash
base=https://github.com/airforce1226/work-all-releases/releases/latest/download
curl -fL -O "$base/work-all-server.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS && tar xzf work-all-server.tar.gz
sudo bash work-all-server/bootstrap.sh --admin <관리자 계정> --allow-password-login
```

패키지(tmux, git, python3 등), 그룹, 공유 폴더, tmux 설정, 알림 훅, 관리자 계정을 차례로 준비합니다. `--allow-password-login`은 work-all 계정에만 SSH 비밀번호 로그인을 켭니다. 새 계정이 처음 비밀번호로 로그인해 PC의 키를 등록할 때 필요합니다. 같은 명령을 다시 실행하면 업데이트이고, `bash work-all-server/bootstrap.sh --check`는 아무것도 바꾸지 않고 상태만 봅니다.

## 2. PC에 설치

[work-all-Setup.exe](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-Setup.exe)를 받아 실행합니다(늘 최신 릴리스의 설치 파일). 관리자 권한 없이 `%LOCALAPPDATA%\Programs\work-all`에 설치되고, 이후 업데이트는 앱이 같은 곳에서 받습니다.

서명하지 않은 설치 파일이라 Windows SmartScreen이 경고하면 `추가 정보` > `실행`을 누릅니다.

**Mac**: [work-all-mac.dmg](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-mac.dmg)를 받아 열고 work-all을 응용 프로그램 폴더로 끌어다 놓습니다. Apple 개발자 서명과 공증을 받지 않은 앱이라 처음 열면 macOS가 "확인할 수 없다"며 막습니다. 시스템 설정 > 개인정보 보호 및 보안 아래쪽에서 `그래도 열기`를 한 번 누르면 그다음부터는 바로 열립니다. 다시 설치한 뒤 키체인이 "work-all Safe Storage" 접근을 물으면 허용해야 저장한 비밀번호를 읽습니다. 업데이트는 Windows와 똑같이 앱이 받습니다.

## 3. 처음 실행

1. 사용 방식에서 `작업 서버에서 프로젝트별로 일하기`를 고릅니다(서버 없이 저장한 SSH 세션만 쓰려면 `SSH 접속만 쓰기`).
2. 서버 주소, 포트, 계정, 비밀번호를 넣고 `연결 테스트`를 누릅니다. 키가 없으면 앱이 만들고, 그 비밀번호로 한 번 로그인해 공개키를 서버에 등록합니다. 새 계정의 처음 비밀번호면 새 비밀번호를 정하는 창이 뜹니다.
3. `저장 후 연결`을 누르면 메인 화면으로 넘어갑니다.

관리자 계정으로 연결한 뒤 설정 > 계정 관리에서 팀원 계정을 만들고, 팀원에게 서버 주소와 처음 비밀번호를 알려 줍니다. 팀원은 2~3단계를 그대로 하면 됩니다.

## 언어

앱 화면은 한국어와 영어로 나옵니다. 설정의 `언어 · Language`에서 `자동 (시스템 언어를 따름)`, `한국어`, `English` 가운데 고릅니다. 자동은 Windows나 macOS의 표시 언어가 한국어면 한국어, 그 밖에는 영어입니다. 새로 설치하면 자동으로 시작하고, 전에 work-all을 쓰던 PC는 바꾸기 전까지 한국어로 둡니다. 바꾼 언어는 앱을 다시 시작하면 적용됩니다.

폰 앱은 아직 공개하지 않았습니다. 그래서 설정의 `폰 연결`은 아직 쓸 수 없습니다.

## 사내 전용 빌드 (선택)

서버 주소와 SSO를 빌드에 넣은 사내용 판을 만들 수 있습니다. 그 판의 처음 화면은 `SSO로 로그인`과 `관리자에게 계정 요청`만 보여 줍니다. 만드는 방법은 [app/README.ko.md](app/README.ko.md)의 `사내용 빌드와 계정 요청`을 보세요. 사이트마다 다른 값(`app/tools/site/`, `server/agent.site/`)은 저장소에 넣지 않습니다.

## 개발

```bash
cd app
npm install
npm test            # 단위 테스트와 가짜 ssh로 private tmux 서버를 쓰는 통합 테스트
npm run build:win   # Windows용 묶음 (Linux에서 빌드)
```

## 라이선스

[MIT](LICENSE)
