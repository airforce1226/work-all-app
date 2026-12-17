// 회사 밖에서 시작 (AI Flow 로그인), internal builds: outside the company network the company SSO and site cannot be
// reached, but AI Flow can. The system browser opens AI Flow's sign-in page (<origin>/work-all/signin) with PKCE S256
// and a state; once the person confirms there, AI Flow sends the browser back to a one-shot listener on 127.0.0.1
// (lib/sso.js listen), and the code goes to POST <origin>/api/v1/code-agents/work-all/signin/token with the verifier.
// The answer's token (aps_workall_signin_..., 30 days) lets this PC take updates through AI Flow's relay
// (lib/update.js viaRelay); main.js keeps it encrypted in userData/ai-flow-signin.json and starts local mode.
'use strict';

const TOKEN_PATH = '/api/v1/code-agents/work-all/signin/token';
const MAX_ANSWER = 16 * 1024;

// The words of the one-shot listener (lib/sso.js listen texts).
const LISTEN_TEXTS = {
  denied: 'AI Flow에서 로그인을 취소했습니다. 다시 하려면 회사 밖에서 시작을 누르세요',
  failed: (error) => `AI Flow 로그인이 끝나지 않았습니다(${error}). 다시 회사 밖에서 시작을 누르세요`,
  unreadable: 'AI Flow 로그인 응답을 읽지 못했습니다. 다시 회사 밖에서 시작을 누르세요',
  timeout: 'AI Flow 로그인을 5분 동안 기다렸지만 끝나지 않았습니다. 다시 회사 밖에서 시작을 누르세요',
};
const CANCELLED = 'AI Flow 로그인을 취소했습니다';
const NO_AI_FLOW = (origin) => `AI Flow(${new URL(origin).host})에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 누르세요`;
const NO_ANSWER = 'AI Flow가 답하지 않았습니다. 잠시 뒤 다시 회사 밖에서 시작을 누르세요';
const BAD_ANSWER = 'AI Flow의 답을 이해하지 못했습니다. 잠시 뒤 다시 누르세요';

// The page AI Flow shows for the sign-in (the contract's A.1): <origin>/work-all/signin?redirect_uri&state&code_challenge&...
function signinUrl(origin, { redirect, challenge, state }) {
  const u = new URL('/work-all/signin', origin);
  u.search = new URLSearchParams({ redirect_uri: redirect, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  return u.href;
}

// AI Flow's token answer -> { token, expiresAt, username, displayName }; any other shape throws BAD_ANSWER.
function checkToken(a, now = Date.now()) {
  const bad = () => new Error(BAD_ANSWER);
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw bad();
  const token = a.access_token;
  if (typeof token !== 'string' || !/^aps_workall_signin_[\x21-\x7e]{16,4096}$/.test(token)) throw bad();
  if (a.token_type !== 'Bearer') throw bad();
  const at = Date.parse(a.expires_at);
  if (typeof a.expires_at !== 'string' || !(at > now)) throw bad();
  if (typeof a.username !== 'string' || !a.username.trim()) throw bad();
  return { token, expiresAt: new Date(at).toISOString(), username: a.username.trim().slice(0, 100),
    displayName: typeof a.display_name === 'string' ? a.display_name.trim().slice(0, 100) : '' };
}

// The code exchange (the contract's A.2) with `fetch` (Electron's net.fetch in the app). -> checkToken's object, or
// throws the reason: AI Flow's own {"detail"} (a 400), else ours.
async function exchange(origin, { code, verifier, redirect }, { fetch, timeoutMs = 30000 } = {}) {
  const ac = new AbortController();
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(new Error(NO_ANSWER)); }, timeoutMs); });
  const run = async () => {
    let res;
    try {
      res = await fetch(new URL(TOKEN_PATH, origin).href, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirect }), signal: ac.signal, redirect: 'error' });
    } catch (err) {
      if (ac.signal.aborted) throw new Error(NO_ANSWER);
      const e = new Error(NO_AI_FLOW(origin));
      e.cause = err;
      throw e;
    }
    let text;
    try { text = await res.text(); } catch { throw new Error(ac.signal.aborted ? NO_ANSWER : NO_AI_FLOW(origin)); }
    let v = null;
    if (text.length <= MAX_ANSWER) { try { v = JSON.parse(text); } catch { v = null; } }
    if (res.status !== 200) {
      const detail = v && typeof v.detail === 'string' && v.detail.trim() ? v.detail.trim().slice(0, 300) : '';
      const e = new Error(detail || `AI Flow가 로그인을 처리하지 못했습니다 (HTTP ${res.status}). 잠시 뒤 다시 누르세요`);
      e.status = res.status;
      throw e;
    }
    return checkToken(v);
  };
  try { return await Promise.race([run(), late]); } finally { clearTimeout(timer); }
}

module.exports = { TOKEN_PATH, LISTEN_TEXTS, CANCELLED, signinUrl, checkToken, exchange };
