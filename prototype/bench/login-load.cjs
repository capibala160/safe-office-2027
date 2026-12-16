'use strict';

// 真实登录链路压测（真实 server.cjs + AuthService + 临时 users/sessions 文件）：
//   node bench/login-load.cjs [--users=12] [--rounds=3]
// 链路：/api/login（scrypt 校验 + 会话 Cookie）→ /api/me → /api/writing/space 读写 → /api/writing/counts → /api/logout → 旧 Cookie 401。
// 另测：错误密码 5 次/分钟限流、TOTP 两步验证登录、未登录 401。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { hashPassword, saveUsers } = require('../src/auth.cjs');
const { generateSecret, totpCode } = require('../src/totp.cjs');

const args = process.argv.slice(2);
const argNumber = (name, fallback) => {
  const hit = args.find(item => item.startsWith(`--${name}=`));
  const value = hit ? Number(hit.slice(name.length + 3)) : fallback;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} 必须是正数`);
  return Math.floor(value);
};
const USERS = argNumber('users', 12);
const ROUNDS = argNumber('rounds', 3);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function percentile(sorted, ratio) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}

async function waitHealth(base, child, logs, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('服务提前退出：\n' + logs.join('').slice(-2000));
    try {
      const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* 等待启动 */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('服务启动超时：\n' + logs.join('').slice(-2000));
}

async function login(base, username, password, ip, extra = {}) {
  const started = performance.now();
  const response = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip },
    body: JSON.stringify({ username, password, ...extra }),
  });
  const body = await response.json().catch(() => ({}));
  const rawCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') || ''];
  const match = rawCookies.join(';').match(/sfc_session=([^;]+)/);
  return { status: response.status, token: match ? match[1] : null, ms: performance.now() - started, body };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-login-load-'));
  const password = 'LoadTester-2026!';
  const users = [];
  for (let i = 0; i < USERS; i++) {
    users.push({ username: `tester${i + 1}`, role: '员工', displayName: `压测用户${i + 1}`, department: '测试部',
      jobTitle: '测试员', ...hashPassword(password) });
  }
  const totpSecret = generateSecret();
  users.push({ username: 'totpadmin', role: '管理员', displayName: '两步验证管理员', department: '管理部',
    jobTitle: '管理员', totpEnabled: true, totpSecret, ...hashPassword(password) });
  const usersFile = path.join(dir, 'users.json');
  saveUsers(usersFile, users);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const logs = [];
  const child = spawn(process.execPath, ['server.cjs'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port), SAFE_OFFICE_HOST: '127.0.0.1', SAFE_OFFICE_AUTH: 'required', SAFE_OFFICE_TRUST_PROXY: '1',
      SAFE_OFFICE_USERS_FILE: usersFile,
      SAFE_OFFICE_SESSIONS_FILE: path.join(dir, 'sessions.json'),
      SAFE_OFFICE_STORE_FILE: path.join(dir, 'operations.db'),
      SAFE_OFFICE_AUDIT_FILE: path.join(dir, 'audit.jsonl'),
      SAFE_OFFICE_DOCS_DB: path.join(dir, 'documents.db'),
      SAFE_OFFICE_APPROVAL_POLICIES_FILE: path.join(dir, 'approval-policies.json'),
      SAFE_OFFICE_MCP_FILE: path.join(dir, 'mcp-servers.json'),
      SAFE_OFFICE_LLM_ENDPOINT: '', SAFE_OFFICE_LLM_KEY: '', SAFE_OFFICE_LLM_MODEL: '',
      SAFE_OFFICE_REVIEW_MODEL: '', SAFE_OFFICE_REQUIRE_REVIEW: '', SAFE_OFFICE_REVIEW_REMINDERS: '',
      SAFE_OFFICE_IMAP_HOST: '', SAFE_OFFICE_IMAP_USER: '', SAFE_OFFICE_IMAP_PASS: '',
      SAFE_OFFICE_SMTP_HOST: '', SAFE_OFFICE_SMTP_USER: '', SAFE_OFFICE_SMTP_PASS: '', SAFE_OFFICE_SMTP_ACCOUNTS: '',
      SAFE_OFFICE_VAPID_PUBLIC: '', SAFE_OFFICE_VAPID_PRIVATE: '', SAFE_OFFICE_VAPID_SUBJECT: '',
      SAFE_OFFICE_CALDAV_URL: '', SAFE_OFFICE_NEARFIELD_PORT: '', SAFE_OFFICE_PRINTER: '',
      SAFE_OFFICE_ASR: '', SAFE_OFFICE_CLAMAV: '', SAFE_OFFICE_COMMAND_LIMIT_PER_HOUR: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { if (logs.length < 200) logs.push(String(chunk)); });
  child.stderr.on('data', chunk => { if (logs.length < 200) logs.push(String(chunk)); });
  const report = {
    users: USERS, rounds: ROUNDS, actors: [],
    chain: [],
  };
  try {
    await waitHealth(base, child, logs);
    const cookie = (/** @type {string} */ token) => ({ Cookie: 'sfc_session=' + token });

    async function chain(username, ip) {
      const timings = {};
      const t0 = performance.now();
      const auth = await login(base, username, password, ip);
      timings.login = auth.ms;
      if (auth.status !== 200 || !auth.token) throw new Error(`登录失败 ${username}: ${auth.status} ${JSON.stringify(auth.body)}`);
      let res = await fetch(base + '/api/me', { headers: cookie(auth.token) });
      if (res.status !== 200) throw new Error('me 失败 ' + res.status);
      const me = await res.json();
      if (me.user.username !== username) throw new Error('me 用户不匹配');
      res = await fetch(base + '/api/writing/space', { headers: cookie(auth.token) });
      if (res.status !== 200) throw new Error('space 读取失败 ' + res.status);
      const space = await res.json();
      res = await fetch(base + '/api/writing/space', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...cookie(auth.token) },
        body: JSON.stringify({ version: space.version, drafts: [{ title: '登录压测草稿 ' + username, body: '压测正文', history: [] }] }),
      });
      if (res.status !== 200) throw new Error('space 写入失败 ' + res.status);
      res = await fetch(base + '/api/writing/counts', { headers: cookie(auth.token) });
      if (res.status !== 200) throw new Error('counts 失败 ' + res.status);
      timings.auth = performance.now() - t0 - timings.login;
      const tLogout = performance.now();
      res = await fetch(base + '/api/logout', { method: 'POST', headers: cookie(auth.token) });
      if (res.status !== 200) throw new Error('logout 失败 ' + res.status);
      res = await fetch(base + '/api/me', { headers: cookie(auth.token) });
      if (res.status !== 401) throw new Error('注销后旧会话仍可用 ' + res.status);
      timings.logout = performance.now() - tLogout;
      timings.total = performance.now() - t0;
      return timings;
    }

    // 未登录访问必须 401
    const unauthChecks = {};
    for (const route of ['/api/me', '/api/writing/space']) {
      const res = await fetch(base + route);
      unauthChecks[route] = res.status;
      if (res.status !== 401) throw new Error('未登录应 401: ' + route);
    }

    for (const users of [1, 4, 8, 12].filter(value => value <= USERS)) {
      for (let round = 0; round < ROUNDS; round++) {
        const started = performance.now();
        const results = await Promise.all(Array.from({ length: users }, (_, index) =>
          chain(`tester${index + 1}`, `10.${round}.${users}.${index + 1}`)));
        const totals = results.map(item => item.total).sort((a, b) => a - b);
        const logins = results.map(item => item.login).sort((a, b) => a - b);
        const row = {
          users, round: round + 1, wallMs: Number((performance.now() - started).toFixed(1)),
          loginP50: Number(percentile(logins, 0.5).toFixed(1)), loginP95: Number(percentile(logins, 0.95).toFixed(1)),
          totalP50: Number(percentile(totals, 0.5).toFixed(1)), totalP95: Number(percentile(totals, 0.95).toFixed(1)),
          max: Number(totals[totals.length - 1].toFixed(1)),
        };
        report.chain.push(row);
        console.log(JSON.stringify(row));
      }
    }

    // 错误密码限流：同一 IP 前 5 次 401，第 6 次（即使密码正确）429
    const rateStatuses = [];
    for (let i = 0; i < 5; i++) {
      const result = await login(base, 'tester1', 'Wrong-Password-1', '10.99.0.1');
      rateStatuses.push(result.status);
    }
    const blocked = await login(base, 'tester1', password, '10.99.0.1');
    rateStatuses.push(blocked.status);
    if (rateStatuses.join(',') !== '401,401,401,401,401,429') throw new Error('登录限流异常：' + rateStatuses.join(','));
    report.rateLimit = { ip: '10.99.0.1', statuses: rateStatuses, rule: '每分钟最多 5 次登录尝试，第 6 次 429（含正确密码）' };

    // TOTP 两步验证登录
    const noCode = await login(base, 'totpadmin', password, '10.77.0.1');
    const badCode = await login(base, 'totpadmin', password, '10.77.0.2', { code: '000000' });
    const good = await login(base, 'totpadmin', password, '10.77.0.3', { code: totpCode(totpSecret, { now: Date.now() }) });
    if (noCode.status !== 401 || badCode.status !== 401 || good.status !== 200 || !good.token) {
      throw new Error(`TOTP 登录异常：${noCode.status}/${badCode.status}/${good.status}`);
    }
    const me = await (await fetch(base + '/api/me', { headers: cookie(good.token) })).json();
    if (!me.user?.totpEnabled) throw new Error('TOTP 状态未返回');
    report.totp = { withoutCode: noCode.status, wrongCode: badCode.status, validCode: good.status, meTotpEnabled: me.user.totpEnabled };
    report.unauth = unauthChecks;
    report.ok = true;
    const outDir = path.resolve(__dirname, '../out/bench');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'login-load.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: true, rateLimit: report.rateLimit, totp: report.totp, unauth: report.unauth }));
  } finally {
    child.kill();
    await new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } resolve(); }, 2000).unref(); } });
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* Windows 文件占用 */ }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
