# work-all

Windows PC에서 Linux 작업 서버의 tmux 세션과 Claude Code·Codex를 한 창에서 다루는 데스크톱 앱입니다. 왼쪽 사이드바에 서버의 프로젝트와 창이 나오고, 고르면 오른쪽 터미널이 바뀝니다. 팀원마다 서버 계정을 하나씩 두고 같은 서버에서 일하는 구성을 기본으로 합니다.

- 프로젝트(`~/project/<이름>`)마다 tmux 세션을 두고 창을 나눠 씁니다.
- AI가 답을 마치거나 확인을 기다리면 Windows 알림을 띄우고, 그 창에 표시를 붙입니다.
- 계정별 Claude·Codex 사용량, 서버 자원, 파일 주고받기, 저장한 SSH·원격 데스크톱 세션을 함께 씁니다.
- 관리자는 앱에서 서버 계정을 만들고 비밀번호를 재설정합니다.

화면과 기능의 자세한 설명은 [app/README.md](app/README.md)에 있습니다.

## 준비물

- 작업 서버: Ubuntu 22.04·24.04·26.04, Debian 12·13, RHEL·Rocky Linux·AlmaLinux 9 가운데 하나, sudo 권한, PC에서 SSH(22번)로 닿는 주소
- PC: Windows 10 또는 11. OpenSSH 클라이언트가 필요합니다(최신 Windows에는 기본으로 들어 있고, 없으면 설정 > 앱 > 선택적 기능에서 켭니다).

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

[work-all-releases](https://github.com/airforce1226/work-all-releases/releases/latest)에서 `work-all-Setup-<빌드>.exe`를 받아 실행합니다. 관리자 권한 없이 `%LOCALAPPDATA%\Programs\work-all`에 설치되고, 이후 업데이트는 앱이 같은 곳에서 받습니다.

서명하지 않은 설치 파일이라 Windows SmartScreen이 경고하면 `추가 정보` > `실행`을 누릅니다.

## 3. 처음 실행

1. 사용 방식에서 `작업 서버에서 프로젝트별로 일하기`를 고릅니다(서버 없이 저장한 SSH 세션만 쓰려면 `SSH 세션`).
2. 서버 주소, 포트, 계정, 비밀번호를 넣고 `연결 테스트`를 누릅니다. 키가 없으면 앱이 만들고, 그 비밀번호로 한 번 로그인해 공개키를 서버에 등록합니다. 새 계정의 처음 비밀번호면 새 비밀번호를 정하는 창이 뜹니다.
3. `저장 후 연결`을 누르면 메인 화면으로 넘어갑니다.

관리자 계정으로 연결한 뒤 설정 > 계정 관리에서 팀원 계정을 만들고, 팀원에게 서버 주소와 처음 비밀번호를 알려 줍니다. 팀원은 2~3단계를 그대로 하면 됩니다.

## 사내 전용 빌드 (선택)

서버 주소와 SSO를 빌드에 넣은 사내용 판을 만들 수 있습니다. 그 판의 처음 화면은 `SSO로 로그인`과 `관리자에게 계정 요청`만 보여 줍니다. 만드는 방법은 [app/README.md](app/README.md)의 `사내용 빌드와 계정 요청`을 보세요. 사이트마다 다른 값(`app/tools/site/`, `server/agent.site/`)은 저장소에 넣지 않습니다.

## 개발

```bash
cd app
npm install
npm test            # 단위 테스트와 가짜 ssh로 private tmux 서버를 쓰는 통합 테스트
npm run build:win   # Windows용 묶음 (Linux에서 빌드)
```

## 라이선스

[MIT](LICENSE)
