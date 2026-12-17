// Ask the work server's shared model service over its local socket.
'use strict';

const TIMEOUT_S = 85;
const PY = String.raw`
import base64
import json
import socket

SOCKET = '/run/work-all-company-model.sock'
LIMIT = 128 * 1024


def complete(request):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(request['timeout'])
            conn.connect(SOCKET)
            message = {'purpose': request['purpose'], 'prompt': request['prompt']}
            try:
                conn.sendall((json.dumps(message, ensure_ascii=False) + '\n').encode('utf-8'))
            except (BrokenPipeError, ConnectionResetError):
                pass  # The service can send an access or busy reply before reading the request.
            with conn.makefile('rb') as reply:
                data = reply.readline(LIMIT + 1)
    except (FileNotFoundError, ConnectionRefusedError):
        return {'error': 'settings'}
    except PermissionError:
        return {'error': 'access'}
    except (socket.timeout, TimeoutError):
        return {'error': 'timeout'}
    except (OSError, UnicodeError):
        return {'error': 'upstream'}

    if len(data) <= LIMIT and data.endswith(b'\n'):
        try:
            return json.loads(data)
        except (ValueError, UnicodeError):
            pass
    return {'error': 'output'}


request = json.loads(base64.b64decode(REQUEST))
print('WA_SUM_LOCAL ' + json.dumps(complete(request), ensure_ascii=True))
`;

const MESSAGES = {
  settings: '작업 서버에 공용 모델이 설정되어 있지 않습니다. 관리자에게 문의해 주세요.',
  access: '이 작업 서버 계정에는 공용 모델 사용 권한이 없습니다.',
  auth: '작업 서버의 사내 모델 인증을 확인해 주세요.',
  busy: '사내 모델에 요청이 많습니다. 잠시 후 다시 시도해 주세요.',
  timeout: '사내 모델 응답 시간이 지났습니다. 다시 시도해 주세요.',
  upstream: '작업 서버에서 사내 모델에 연결하지 못했습니다.',
  output: '사내 모델의 응답을 읽지 못했습니다. 다시 시도해 주세요.',
};

function runScript(prompt, purpose = 'summary') {
  const request = Buffer.from(JSON.stringify({ prompt, purpose, timeout: TIMEOUT_S }), 'utf8').toString('base64');
  return "(command -v python3 >/dev/null 2>&1 || { echo 'WA_SUM_LOCAL {\"error\":\"upstream\"}'; exit 0; }\n"
    + `python3 -I - <<'WA_SUMMARY'\n${PY.replace('base64.b64decode(REQUEST)', () => `base64.b64decode('${request}')`)}\nWA_SUMMARY\nexit 0)\n`;
}

function parseRun(out) {
  const frame = /^WA_SUM_LOCAL (\{.*\})\s*$/m.exec(String(out || ''));
  let answer;
  try { answer = frame && JSON.parse(frame[1]); } catch { /* the remote response has no usable frame */ }
  if (typeof answer?.text === 'string' && answer.text.trim()) return answer.text;
  throw new Error(Object.hasOwn(MESSAGES, answer?.error) ? MESSAGES[answer.error] : MESSAGES.output);
}

module.exports = { TIMEOUT_S, runScript, parseRun };
