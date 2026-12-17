'use strict';
const fs = require('fs');
const path = require('path');
const { runVia } = require('./registry');

const ROOT = '/srv/work-all/marketplace';
const ERRORS = {
  invalid: '스킬 패키지를 확인하지 못했습니다',
  changed: '스킬 버전이 바뀌었습니다. 목록을 새로 고쳐 주세요',
  custom: '같은 이름의 스킬이 이미 직접 설치되어 있습니다',
  location: '이 계정의 스킬 폴더를 사용할 수 없습니다',
  unavailable: '스킬 마켓에 연결하지 못했습니다',
};
const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";

async function request(launch, change = null, root = ROOT) {
  const args = [root, change ? 'install' : 'list'];
  if (change) {
    const { id, agent, version } = change;
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || !['claude', 'codex'].includes(agent)
        || !/^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}$/.test(version)) {
      throw new Error(ERRORS.invalid);
    }
    args.push(id, agent, version);
  }
  const program = fs.readFileSync(path.join(__dirname, 'skill-marketplace.py'), 'utf8');
  const script = `exec python3 -c ${quote(program)} ${args.map(quote).join(' ')}\n`;
  const { file, args: launchArgs } = launch;
  let result;
  try {
    const out = await runVia({ file, args: [...launchArgs, 'sh'] }, script);
    const prefix = 'WA_SKILLS=';
    const line = out.split(/\r?\n/).find((s) => s.startsWith(prefix));
    result = line && JSON.parse(line.slice(prefix.length));
  } catch { throw new Error(ERRORS.unavailable); }
  if (!result || !Array.isArray(result.skills)) throw new Error((result && Object.hasOwn(ERRORS, result.error) && ERRORS[result.error]) || ERRORS.unavailable);
  return result;
}

module.exports = { request };
