#!/usr/bin/env bash
# Sets up a personal AI agent in the account running it (no sudo):  bash /srv/work-all/agent/setup.sh claude codex
#   claude  Claude Code, from the official installer (~/.local/bin/claude)
#   codex   Codex, through npm on a node of its own in ~/.local/share/node (checked against nodejs.org's SHA-256)
#   superpowers  the superpowers plugin for Claude Code (only with claude: local mode of the internal build)
# then copies the team template next to this script into ~/.claude / ~/.codex (a file already there is kept),
# installs work-all's notify hook, and runs the logins still missing. work-all's 설정 > AI agent opens a
# tmux window running this. Safe to run again: what is done is skipped.
# WA_AGENT_OFFLINE=1 (tests): the downloads, installs and logins are printed instead of run.
# WA_AGENT_NO_LOGIN=1 (wa-account create, in the background): everything but the logins, which need the
# person's own subscription and are left to 설정 > AI agent.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
TEMPLATE=${WA_AGENT_DIR:-$here}/template
NODE_VERSION=v24.21.0
NODE_DIR=$HOME/.local/share/node
BIN=$HOME/.local/bin
HOOK=/srv/work-all/hook/install-notify-hook.sh
OFFLINE=${WA_AGENT_OFFLINE:-}
NO_LOGIN=${WA_AGENT_NO_LOGIN:-}

step() { echo; echo "== $*"; }
skip() { echo "-- 있어서 건너뜀: $*"; }
run() { if [ -n "$OFFLINE" ]; then echo "OFFLINE: $*"; else "$@"; fi; }
fail() { echo "!! $*" >&2; echo "고친 뒤 이 스크립트를 다시 실행하세요: bash $0 ${KINDS[*]}" >&2; exit 1; }

USAGE="사용법: setup.sh [claude] [codex] [superpowers]"
want_claude=''; want_codex=''; want_superpowers=''
for k in "$@"; do
  case "$k" in
    claude) want_claude=1 ;;
    codex) want_codex=1 ;;
    superpowers) want_superpowers=1 ;;
    *) echo "$USAGE" >&2; exit 2 ;;
  esac
done
[ -n "$want_claude$want_codex" ] || { echo "$USAGE" >&2; exit 2; }
# superpowers is a Claude Code plugin: asked without claude it has nothing to go into.
[ -z "$want_superpowers" ] || [ -n "$want_claude" ] || { echo "$USAGE (superpowers는 claude와 같이)" >&2; exit 2; }
KINDS=("$@")

mkdir -p "$BIN"
export PATH="$BIN:$NODE_DIR/bin:$PATH"

step "PATH에 ~/.local/bin"
if [ -f "$HOME/.profile" ] && grep -q '\.local/bin' "$HOME/.profile"; then skip "~/.profile"
else
  # shellcheck disable=SC2016 # written literally, expanded at login
  echo '[ -d "$HOME/.local/bin" ] && PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.profile"
  echo "~/.profile에 추가했습니다(다음 로그인부터)"
fi

if [ -n "$want_claude" ]; then
  step "Claude Code 설치"
  if command -v claude >/dev/null; then skip "claude ($(claude --version 2>/dev/null | head -1))"
  elif [ -n "$OFFLINE" ]; then run curl -fsSL https://claude.ai/install.sh '|' bash
  else curl -fsSL https://claude.ai/install.sh | bash || fail "Claude Code 설치에 실패했습니다"
  fi
fi

if [ -n "$want_codex" ]; then
  step "node $NODE_VERSION"
  # Its own node, whatever else is on PATH (nvm, an old system one): Codex runs on this one.
  if [ -x "$NODE_DIR/bin/node" ]; then skip "node ($("$NODE_DIR/bin/node" --version))"
  else
    tarball=node-$NODE_VERSION-linux-x64.tar.xz
    url=https://nodejs.org/dist/$NODE_VERSION
    if [ -n "$OFFLINE" ]; then run curl -fsSLO "$url/$tarball"
    else
      tmp=$(mktemp -d)
      trap 'rm -rf "$tmp"' EXIT
      (cd "$tmp" && curl -fsSLO "$url/$tarball" && curl -fsSLO "$url/SHASUMS256.txt" &&
        grep " $tarball\$" SHASUMS256.txt | sha256sum -c -) || fail "node를 받지 못했거나 SHA-256이 맞지 않습니다"
      mkdir -p "$NODE_DIR"
      tar -xJf "$tmp/$tarball" -C "$NODE_DIR" --strip-components=1
      echo "node $("$NODE_DIR/bin/node" --version)"
    fi
  fi
  step "Codex 설치"
  if [ -x "$NODE_DIR/bin/codex" ]; then skip "codex ($("$NODE_DIR/bin/codex" --version 2>/dev/null | head -1))"
  else run npm i -g @openai/codex --prefix "$NODE_DIR" || fail "Codex 설치에 실패했습니다"
  fi
  # Every run: a run cut off between an install and its links would otherwise never make them.
  for b in node npm npx codex; do [ -x "$NODE_DIR/bin/$b" ] && ln -sfn "$NODE_DIR/bin/$b" "$BIN/$b"; done
fi

copy() {   # copy <template file> <destination under $HOME>
  local dest=$HOME/$2
  if [ -e "$dest" ]; then skip "~/$2"; return; fi
  mkdir -p "$(dirname "$dest")"
  cp "$TEMPLATE/$1" "$dest"
  echo "~/$2"
}
step "팀 기본 설정"
if [ -n "$want_claude" ]; then copy claude/CLAUDE.md .claude/CLAUDE.md; copy claude/settings.json .claude/settings.json; fi
if [ -n "$want_codex" ]; then copy codex/AGENTS.md .codex/AGENTS.md; copy codex/config.toml .codex/config.toml; fi

# After the template: the install writes the plugin into ~/.claude/settings.json, which a copy after it would skip.
# Neither command needs a login. The marketplace add is a no-op when it is there already.
if [ -n "$want_superpowers" ]; then
  step "superpowers 플러그인"
  if command -v claude >/dev/null && claude plugin list 2>/dev/null | grep -qF 'superpowers@superpowers-marketplace'; then skip "superpowers"
  else
    run claude plugin marketplace add obra/superpowers-marketplace || fail "superpowers 마켓플레이스를 추가하지 못했습니다"
    run claude plugin install superpowers@superpowers-marketplace || fail "superpowers를 설치하지 못했습니다"
  fi
fi

step "work-all 알림 훅"
if [ -r "$HOOK" ]; then run bash "$HOOK" || fail "알림 훅 설치에 실패했습니다"
else echo "$HOOK 이 없어 건너뜁니다"
fi

if [ -n "$NO_LOGIN" ]; then
  step "로그인은 work-all 설정 > AI 프로그램 설치에서 합니다"
else
if [ -n "$want_claude" ]; then
  step "Claude Code 로그인"
  if [ -f "$HOME/.claude/.credentials.json" ]; then skip "로그인"
  else
    echo "claude가 뜨면 안내대로 로그인하세요. 주소가 나오면 PC 브라우저에서 열고 받은 코드를 붙여 넣습니다. 끝나면 /exit"
    run claude
  fi
fi
if [ -n "$want_codex" ]; then
  step "Codex 로그인"
  if [ -z "$OFFLINE" ] && codex login status >/dev/null 2>&1; then skip "로그인"
  else
    echo "나오는 주소를 PC 브라우저에서 열고 코드를 입력하세요"
    run codex login --device-auth
  fi
fi
fi

step "끝났습니다. work-all에서 프로젝트를 열고 Claude/Codex 창을 시작하면 됩니다"
