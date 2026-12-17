'use strict';

const { execFile } = require('node:child_process');
const { constants, promises: fs } = require('node:fs');
const { groupOf } = require('./groupmrs');
const site = require('./site');

function configError(message) {
  return Object.assign(new Error(message), { code: 'MOBILE_GITLAB_CONFIG' });
}

async function siteConnection(filename) {
  const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o022) || stat.size > site.MAX_BYTES) throw new Error('invalid site file');
    const bytes = Buffer.alloc(site.MAX_BYTES + 1);
    const { bytesRead } = await file.read(bytes);
    const { projectList } = site.parse(bytes.subarray(0, bytesRead));
    const url = new URL(projectList.gitlab_url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('invalid GitLab URL');
    }
    return { url, group: groupOf(projectList.projects) };
  } finally {
    await file.close();
  }
}

function fill({ url, home, run }) {
  const attrs = ['protocol=https', `host=${url.host}`];
  if (url.pathname !== '/') attrs.push(`path=${url.pathname.slice(1).replace(/\/+$/, '')}`);
  return new Promise((resolve) => {
    const child = run('git', ['-c', 'credential.interactive=never', 'credential', 'fill'], {
      cwd: home,
      env: { ...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false',
        SSH_ASKPASS: '/bin/false', GCM_INTERACTIVE: 'Never' },
      timeout: 3500, maxBuffer: 8192, encoding: 'utf8',
    }, (err, stdout) => resolve(err ? null : stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(attrs.join('\n') + '\n\n');
  });
}

// Use the Git credential selected by the authenticated Linux account for the site's configured origin.
// Neither a phone request nor a project's local Git settings can select the credential host.
async function resolveMobileGitLab({ home, filename = site.REMOTE_FILE, run = execFile }) {
  let connection;
  try {
    connection = await siteConnection(filename);
  } catch {
    throw configError('작업 서버에 GitLab 주소가 설정되어 있지 않습니다.');
  }
  const { url, group } = connection;
  let raw;
  try { raw = await fill({ url, home, run }); } catch { raw = null; }
  const result = new Map((raw || '').split('\n').filter((line) => line.includes('=')).map((line) => {
    const end = line.indexOf('=');
    return [line.slice(0, end), line.slice(end + 1)];
  }));
  const token = result.get('password');
  if (result.get('protocol') !== 'https' || result.get('host') !== url.host || !/^[!-~]{1,2048}$/.test(token || '')) {
    throw configError('작업 서버 계정에 GitLab 연결 정보가 없습니다.');
  }
  return { url: url.href.replace(/\/+$/, ''), token, group };
}

module.exports = { resolveMobileGitLab };
