#!/usr/bin/env node
'use strict';

// 真实登录链路验收：多账号登录、权限隔离、并发业务操作。
//   node bench/access-acceptance.cjs [--users=12] [--rounds=3]
// 使用真实 HTTP 服务端（startServer + AuthService + DocumentStore + FakeMailer）：
// 全部断言通过时退出码 0；结果写入 out/bench/access-acceptance.json。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const { DocumentStore } = require('../src/ingest.cjs');
const { generateSecret, totpCode } = require('../src/totp.cjs');

function argNumber(name, fallback) {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const value = Number(hit.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} 必须是正数`);
  return Math.floor(value);
}
const EMPLOYEES = Math.max(4, Math.min(argNumber('users', 12), 12));
const ROUNDS = argNumber('rounds', 3);
const CLEAR_ENV = [
  'SAFE_OFFICE_LLM_ENDPOINT', 'SAFE_OFFICE_LLM_KEY', 'SAFE_OFFICE_LLM_MODEL', 'SAFE_OFFICE_REVIEW_MODEL',
  'SAFE_OFFICE_REQUIRE_REVIEW', 'SAFE_OFFICE_REVIEW_REMINDERS', 'SAFE_OFFICE_IMAP_HOST', 'SAFE_OFFICE_IMAP_USER',
  'SAFE_OFFICE_IMAP_PASS', 'SAFE_OFFICE_SMTP_HOST', 'SAFE_OFFICE_SMTP_USER', 'SAFE_OFFICE_SMTP_PASS',
  'SAFE_OFFICE_SMTP_ACCOUNTS', 'SAFE_OFFICE_VAPID_PUBLIC', 'SAFE_OFFICE_VAPID_PRIVATE', 'SAFE_OFFICE_VAPID_SUBJECT',
  'SAFE_OFFICE_CALDAV_URL', 'SAFE_OFFICE_NEARFIELD_PORT', 'SAFE_OFFICE_PRINTER', 'SAFE_OFFICE_ASR',
  'SAFE_OFFICE_CLAMAV', 'SAFE_OFFICE_COMMAND_LIMIT_PER_HOUR',
];

const rounded = value => Number(value.toFixed(1));
function percentile(sorted, ratio) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: rounded(percentile(sorted, 0.5)), p95: rounded(percentile(sorted, 0.95)), max: rounded(sorted[sorted.length - 1]) };
}

const checks = [];
function check(group, name, pass, detail) {
  checks.push({ group, name, pass: !!pass, ...(detail === undefined ? {} : { detail }) });
  if (!pass) console.error(`✗ [${group}] ${name}`, detail === undefined ? '' : JSON.stringify(detail));
}
function expectStatus(group, name, actual, expected) {
  check(group, name, actual === expected, { expected, actual });
}

async function main() {
  const savedEnv = {};
  for (const key of CLEAR_ENV) { savedEnv[key] = process.env[key]; delete process.env[key]; }
  savedEnv.SAFE_OFFICE_TRUST_PROXY = process.env.SAFE_OFFICE_TRUST_PROXY;
  process.env.SAFE_OFFICE_TRUST_PROXY = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-access-'));
  const storeFile = path.join(dir, 'operations.db');
  const password = 'Access-2026!';
  const baseAccounts = [
    ...Array.from({ length: EMPLOYEES }, (_, i) => ({ username: `emp${i + 1}`, role: '员工', department: '业务部' })),
    { username: 'adm1', role: '管理员', department: '管理部' },
    { username: 'aud1', role: '审计员', department: '审计部' },
    { username: 'dev1', role: '设备助手', department: '设备部' },
    { username: 'intern1', role: '实习生', department: '业务部' },
    { username: 'guest1', role: '访客', department: '' },
  ];
  const totpSecret = generateSecret();
  const users = [
    ...baseAccounts.map(account => ({ ...account, ...hashPassword(password) })),
    { username: 'totp1', role: '管理员', department: '管理部', totpEnabled: true, totpSecret, ...hashPassword(password) },
  ];
  const auth = new AuthService({ users });
  const documentsStore = new DocumentStore(path.join(dir, 'documents.db'));
  const server = await startServer({ port: 0, storeFile, auth, documentsStore });
  const { service, url: base } = server;
  const employees = baseAccounts.filter(account => account.role === '员工');
  try {
    async function login(username, secret, ip, extra = {}) {
      const started = performance.now();
      const response = await fetch(base + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip },
        body: JSON.stringify({ username, password: secret, ...extra }),
      });
      const body = await response.json().catch(() => ({}));
      const raw = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
      const match = raw.join(';').match(/sfc_session=([^;]+)/);
      return { status: response.status, token: match ? match[1] : null, ms: performance.now() - started, body };
    }
    async function http(pathname, { method = 'GET', token = null, body, ip = '10.40.0.99' } = {}) {
      const started = performance.now();
      const response = await fetch(base + pathname, {
        method,
        headers: {
          'X-Real-IP': ip,
          ...(token ? { Cookie: 'sfc_session=' + token } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      return { status: response.status, data, ms: performance.now() - started };
    }

    // ---------- 1. 多账号登录 ----------
    const tokens = new Map();
    const started = performance.now();
    const logins = await Promise.all(baseAccounts.map((account, i) => login(account.username, password, `10.40.0.${i + 1}`)));
    const loginWallMs = rounded(performance.now() - started);
    logins.forEach((result, i) => {
      const username = baseAccounts[i].username;
      check('多账号登录', `并发登录 ${username}（${baseAccounts[i].role}）`, result.status === 200 && !!result.token, { status: result.status });
      if (result.token) tokens.set(username, result.token);
    });
    for (const account of baseAccounts) {
      const me = await http('/api/me', { token: tokens.get(account.username) });
      check('多账号登录', `${account.username} 的 /api/me 身份与角色一致`,
        me.status === 200 && me.data.user?.username === account.username && me.data.user?.role === account.role,
        { status: me.status, user: me.data.user });
    }
    const wrong = await login('emp1', 'Wrong-Password-1', '10.41.0.1');
    expectStatus('多账号登录', '错误密码返回 401', wrong.status, 401);
    const noCode = await login('totp1', password, '10.41.0.2');
    const badCode = await login('totp1', password, '10.41.0.3', { code: '000000' });
    const goodCode = await login('totp1', password, '10.41.0.4', { code: totpCode(totpSecret, { now: Date.now() }) });
    expectStatus('多账号登录', 'TOTP 管理员缺少动态码 401', noCode.status, 401);
    expectStatus('多账号登录', 'TOTP 管理员错误动态码 401', badCode.status, 401);
    check('多账号登录', 'TOTP 管理员正确动态码登录成功', goodCode.status === 200 && !!goodCode.token, { status: goodCode.status });
    const totpMe = await http('/api/me', { token: goodCode.token });
    check('多账号登录', 'TOTP 账号 /api/me 返回 totpEnabled', totpMe.status === 200 && totpMe.data.user?.totpEnabled === true);
    // 登录限流按来源 IP 分桶：同一 IP 前 5 次 401、第 6 次（正确密码也）429；换 IP 不受影响
    const rateStatuses = [];
    for (let i = 0; i < 5; i++) rateStatuses.push((await login('emp2', 'Wrong-Password-2', '10.41.1.1')).status);
    rateStatuses.push((await login('emp2', password, '10.41.1.1')).status);
    check('多账号登录', '同 IP 连续 5 次失败后第 6 次返回 429', rateStatuses.join(',') === '401,401,401,401,401,429', { rateStatuses });
    const otherIp = await login('emp2', password, '10.41.1.2');
    expectStatus('多账号登录', '不同来源 IP 不共享登录限流桶', otherIp.status, 200);
    // 注销只失效当前会话
    const extraSession = await login('emp2', password, '10.41.2.1');
    expectStatus('多账号登录', '新会话注销成功', (await http('/api/logout', { method: 'POST', token: extraSession.token, ip: '10.41.2.1' })).status, 200);
    expectStatus('多账号登录', '注销后旧会话 401', (await http('/api/me', { token: extraSession.token, ip: '10.41.2.1' })).status, 401);
    expectStatus('多账号登录', '注销不波及同账号其他会话', (await http('/api/me', { token: tokens.get('emp2') })).status, 200);
    // 命令请求体不能自提权
    const escalate = await http('/api/commands', {
      method: 'POST', token: tokens.get('emp1'), ip: '10.41.3.1',
      body: { command: '把周例会纪要整理一下，发到部门内网邮箱 team@corp.internal', role: '管理员', tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'] },
    });
    expectStatus('多账号登录', '命令请求体伪造管理员角色被拒绝 403', escalate.status, 403);
    const unauth = {};
    for (const [name, route, method, body] of [
      ['me', '/api/me', 'GET'], ['space', '/api/writing/space', 'GET'], ['operations', '/api/operations', 'GET'],
      ['audit', '/api/audit', 'GET'], ['users', '/api/users', 'GET'],
      ['commands', '/api/commands', 'POST', { command: '你好' }],
      ['center', '/api/writing/center', 'POST', { action: 'search', query: '差旅' }],
    ]) {
      const result = await http(route, { method, body, ip: '10.41.4.1' });
      unauth[name] = result.status;
      check('多账号登录', `未登录访问 ${route} 返回 401`, result.status === 401, { status: result.status });
    }

    // ---------- 2. 权限隔离 ----------
    const roles = ['emp1', 'adm1', 'aud1', 'dev1', 'intern1', 'guest1'];
    const allow = (list, ok = 200) => Object.fromEntries(roles.map(role => [role, list.includes(role) ? ok : 403]));
    const matrix = [
      ['GET /api/users', '/api/users', 'GET', undefined, allow(['adm1'])],
      ['GET /api/audit', '/api/audit', 'GET', undefined, allow(['adm1', 'aud1'])],
      ['GET /api/governance', '/api/governance', 'GET', undefined, allow(['emp1', 'adm1', 'aud1'])],
      ['GET /api/documents', '/api/documents', 'GET', undefined, allow(['emp1', 'adm1', 'aud1'])],
      ['GET /api/writing/space', '/api/writing/space', 'GET', undefined, allow(['emp1', 'adm1', 'aud1'])],
      ['GET /api/writing/workbench', '/api/writing/workbench', 'GET', undefined, allow(['emp1', 'adm1', 'aud1'])],
      ['GET /api/operations', '/api/operations', 'GET', undefined, allow(['emp1', 'adm1', 'aud1', 'dev1'])],
      ['GET /api/cases', '/api/cases', 'GET', undefined, allow(['emp1', 'adm1', 'aud1', 'dev1'])],
      ['POST /api/writing/center 检索', '/api/writing/center', 'POST', { action: 'search', query: '差旅' }, allow(['emp1', 'adm1', 'aud1'])],
      ['POST /api/writing/center 索引状态', '/api/writing/center', 'POST', { action: 'index-status' }, allow(['adm1'])],
      ['POST /api/writing/center 完整性检查', '/api/writing/center', 'POST', { action: 'index-check' }, allow(['adm1'])],
      // 未启用企业邮件模式：管理员请求到达服务层后返回 404（未启用企业邮件），其余角色在路由层 403
      ['POST /api/governance/mail-pause（未启用企业邮件）', '/api/governance/mail-pause', 'POST', { paused: false, reason: '验收' },
        { emp1: 403, adm1: 404, aud1: 403, dev1: 403, intern1: 403, guest1: 403 }],
    ];
    for (const [label, route, method, body, expectedByRole] of matrix) {
      for (const role of roles) {
        const result = await http(route, { method, token: tokens.get(role), body });
        const expected = expectedByRole[role];
        check('权限隔离', `${label} · ${role} → ${expected}`, result.status === expected, { expected, actual: result.status });
      }
    }
    // 文档租户隔离、共享与撤销共享
    const privateDoc = Buffer.from('差旅住宿报销限额为每天八百元，仅 emp1 可见的私有资料。', 'utf8').toString('base64');
    const imported = await http('/api/documents/import', {
      method: 'POST', token: tokens.get('emp1'),
      body: { filename: 'emp1私有资料.txt', contentBase64: privateDoc, level: '内部' },
    });
    check('权限隔离', 'emp1 导入私有资料成功', imported.status === 200 && !!imported.data.document?.id, imported);
    const docId = imported.data.document?.id;
    const docRoute = '/api/documents/' + encodeURIComponent(docId || 'missing');
    expectStatus('权限隔离', 'emp1 可读自己的私有资料', (await http(docRoute, { token: tokens.get('emp1') })).status, 200);
    expectStatus('权限隔离', 'emp2 读取 emp1 私有资料 404', (await http(docRoute, { token: tokens.get('emp2') })).status, 404);
    expectStatus('权限隔离', '管理员可读私有资料', (await http(docRoute, { token: tokens.get('adm1') })).status, 200);
    expectStatus('权限隔离', '审计员可读私有资料', (await http(docRoute, { token: tokens.get('aud1') })).status, 200);
    expectStatus('权限隔离', '设备助手无权读文档 403', (await http(docRoute, { token: tokens.get('dev1') })).status, 403);
    const emp2Docs = await http('/api/documents', { token: tokens.get('emp2') });
    check('权限隔离', 'emp2 文档目录不含 emp1 私有资料', emp2Docs.status === 200 && emp2Docs.data.items.every(item => item.id !== docId));
    const emp1Docs = await http('/api/documents', { token: tokens.get('emp1') });
    check('权限隔离', 'emp1 文档目录含自己的私有资料', emp1Docs.status === 200 && emp1Docs.data.items.some(item => item.id === docId));
    const shared = await http(docRoute + '/share', { method: 'POST', token: tokens.get('emp1'), body: { grantee: 'emp3' } });
    expectStatus('权限隔离', 'emp1 将私有资料共享给 emp3', shared.status, 200);
    expectStatus('权限隔离', '共享后 emp3 可读', (await http(docRoute, { token: tokens.get('emp3') })).status, 200);
    expectStatus('权限隔离', '未获共享的 emp4 仍 404', (await http(docRoute, { token: tokens.get('emp4') })).status, 404);
    const revoked = await http(docRoute + '/share/revoke', { method: 'POST', token: tokens.get('emp1'), body: { grantee: 'emp3' } });
    expectStatus('权限隔离', 'emp1 撤销共享', revoked.status, 200);
    expectStatus('权限隔离', '撤销后 emp3 再次 404', (await http(docRoute, { token: tokens.get('emp3') })).status, 404);

    // 操作与运行历史租户隔离 + 并发审批同一操作
    const external = {
      command: '把周例会纪要发给外部参会方 partner@partner-example.com',
      tools: ['readDoc', 'sendExternalEmail'], documentIds: ['M2'], domains: ['partner-example.com'],
    };
    const frozen = await http('/api/commands', { method: 'POST', token: tokens.get('emp1'), ip: '10.42.0.1', body: external });
    check('权限隔离', 'emp1 发起外发命令成功并冻结待确认',
      frozen.status === 200 && frozen.data.operations?.length === 1 && frozen.data.operations[0].state === 'frozen',
      { status: frozen.status, operations: frozen.data.operations, error: frozen.data.error });
    const op = frozen.data.operations?.[0] || {};
    const opRoute = '/api/operations/' + encodeURIComponent(op.operationId || 'missing');
    expectStatus('权限隔离', 'emp1 可读自己的操作', (await http(opRoute, { token: tokens.get('emp1') })).status, 200);
    expectStatus('权限隔离', 'emp2 读取 emp1 的操作 404', (await http(opRoute, { token: tokens.get('emp2') })).status, 404);
    expectStatus('权限隔离', '管理员可读 emp1 的操作', (await http(opRoute, { token: tokens.get('adm1') })).status, 200);
    expectStatus('权限隔离', '审计员可读 emp1 的操作', (await http(opRoute, { token: tokens.get('aud1') })).status, 200);
    expectStatus('权限隔离', '设备助手可读 emp1 的操作', (await http(opRoute, { token: tokens.get('dev1') })).status, 200);
    const emp2Ops = await http('/api/operations', { token: tokens.get('emp2') });
    check('权限隔离', 'emp2 操作列表不含 emp1 的操作', emp2Ops.status === 200 && emp2Ops.data.items.every(item => item.operationId !== op.operationId));
    const emp1Ops = await http('/api/operations', { token: tokens.get('emp1') });
    check('权限隔离', 'emp1 操作列表含自己的操作', emp1Ops.status === 200 && emp1Ops.data.items.some(item => item.operationId === op.operationId));
    const admOps = await http('/api/operations', { token: tokens.get('adm1') });
    check('权限隔离', '管理员操作列表含 emp1 的操作', admOps.status === 200 && admOps.data.items.some(item => item.operationId === op.operationId));
    const emp1Runs = await http('/api/commands', { token: tokens.get('emp1') });
    check('权限隔离', 'emp1 运行历史仅含本人任务', emp1Runs.status === 200 && emp1Runs.data.items.length >= 1 && emp1Runs.data.items.every(run => run.operator === 'emp1'));
    const emp2Runs = await http('/api/commands', { token: tokens.get('emp2') });
    check('权限隔离', 'emp2 运行历史不含 emp1 任务', emp2Runs.status === 200 && emp2Runs.data.items.every(run => run.operator !== 'emp1' || run.operator === null));
    expectStatus('权限隔离', 'emp2 不能对 emp1 的操作发起确认 404',
      (await http(opRoute + '/challenge', { method: 'POST', token: tokens.get('emp2'), body: {} })).status, 404);
    const challenge = await http(opRoute + '/challenge', { method: 'POST', token: tokens.get('emp1'), body: {} });
    check('权限隔离', 'emp1 可对自己的冻结操作发起确认', challenge.status === 200 && !!challenge.data.challenge?.challengeId, challenge);
    const challengeId = challenge.data.challenge?.challengeId;
    expectStatus('权限隔离', '员工角色不能调用设备确认 403',
      (await http(`/api/device/challenges/${challengeId}/decide`, { method: 'POST', token: tokens.get('emp1'), body: { decision: 'approve' } })).status, 403);
    expectStatus('权限隔离', '员工不能调用企业邮件审批 403',
      (await http(opRoute + '/approve-mail', { method: 'POST', token: tokens.get('emp1'), body: { operationHash: op.operationHash } })).status, 403);
    expectStatus('权限隔离', '普通员工不能调用设备确认 403',
      (await http(`/api/device/challenges/${challengeId}/decide`, { method: 'POST', token: tokens.get('emp2'), body: { decision: 'approve' } })).status, 403);
    // 两名审批人（管理员 + 设备助手）同时批准同一挑战：只允许一个成功
    const [decideA, decideB] = await Promise.all([
      http(`/api/device/challenges/${challengeId}/decide`, { method: 'POST', token: tokens.get('adm1'), body: { decision: 'approve' } }),
      http(`/api/device/challenges/${challengeId}/decide`, { method: 'POST', token: tokens.get('dev1'), body: { decision: 'approve' } }),
    ]);
    const approved = [decideA, decideB].filter(result => result.status === 200 && result.data.outcome === 'approved').length;
    const rejected = [decideA, decideB].filter(result => result.status === 409).length;
    check('并发业务操作', '两名审批人同时批准同一挑战：仅一个成功、另一个 409',
      approved === 1 && rejected === 1, { statuses: [decideA.status, decideB.status], outcomes: [decideA.data.outcome, decideB.data.outcome] });
    const opAfter = await http(opRoute, { token: tokens.get('adm1') });
    check('并发业务操作', '并发批准后操作只执行一次（状态 executed）', opAfter.data.operation?.state === 'executed', { state: opAfter.data.operation?.state });
    const sentCalls = service.mailer.calls.filter(call => call.operationId === op.operationId).length;
    check('并发业务操作', '并发批准只投递一次（FakeMailer.operationId 计数 = 1）', sentCalls === 1, { sentCalls });

    // 案卷租户隔离与生命周期权限
    const caseCreate = await http('/api/cases', {
      method: 'POST', token: tokens.get('emp1'),
      body: { caseId: 'CASE-ACC-1', title: '登录验收案卷', department: '业务部', tags: ['验收'] },
    });
    expectStatus('权限隔离', 'emp1 新建案卷', caseCreate.status, 200);
    expectStatus('权限隔离', 'emp2 不能查看 emp1 的案卷 404', (await http('/api/cases/CASE-ACC-1', { token: tokens.get('emp2') })).status, 404);
    expectStatus('权限隔离', 'emp2 不能编辑 emp1 的案卷 403',
      (await http('/api/cases/CASE-ACC-1', { method: 'PATCH', token: tokens.get('emp2'), body: { title: '越权改名' } })).status, 403);
    expectStatus('权限隔离', 'emp2 不能结案 emp1 的案卷 403',
      (await http('/api/cases/CASE-ACC-1/close', { method: 'POST', token: tokens.get('emp2'), body: {} })).status, 403);
    expectStatus('权限隔离', '管理员可编辑案卷',
      (await http('/api/cases/CASE-ACC-1', { method: 'PATCH', token: tokens.get('adm1'), body: { title: '管理员修订案卷' } })).status, 200);
    expectStatus('权限隔离', 'emp1 可结案本人案卷',
      (await http('/api/cases/CASE-ACC-1/close', { method: 'POST', token: tokens.get('emp1'), body: {} })).status, 200);
    expectStatus('权限隔离', '员工不能归档案卷 403',
      (await http('/api/cases/CASE-ACC-1/archive', { method: 'POST', token: tokens.get('emp1'), body: {} })).status, 403);
    expectStatus('权限隔离', '管理员可归档案卷',
      (await http('/api/cases/CASE-ACC-1/archive', { method: 'POST', token: tokens.get('adm1'), body: {} })).status, 200);

    // 审查记录隔离
    const reviewA = await http('/api/writing/workbench', {
      method: 'POST', token: tokens.get('emp1'),
      body: { action: 'record', title: '验收稿 A', body: '已支付。', roles: ['财务'], sources: [], total: 0, pending: 0 },
    });
    check('权限隔离', 'emp1 登记审查记录成功', reviewA.status === 200 && !!reviewA.data.id, reviewA);
    const reviewB = await http('/api/writing/workbench', {
      method: 'POST', token: tokens.get('emp2'),
      body: { action: 'record', title: '验收稿 B', body: '已支付。', roles: ['财务'], sources: [], total: 0, pending: 0 },
    });
    check('权限隔离', 'emp2 登记审查记录成功', reviewB.status === 200 && !!reviewB.data.id, reviewB);
    const listA = await http('/api/writing/workbench', { token: tokens.get('emp1') });
    check('权限隔离', 'emp1 审查历史仅含本人记录', listA.status === 200 && listA.data.history.length >= 1 && listA.data.history.every(row => row.actor === 'emp1'));
    const listAdm = await http('/api/writing/workbench', { token: tokens.get('adm1') });
    check('权限隔离', '管理员审查历史可见全员记录',
      listAdm.status === 200 && listAdm.data.history.some(row => row.actor === 'emp1') && listAdm.data.history.some(row => row.actor === 'emp2'));

    // ---------- 3. 并发业务操作 ----------
    const draftRounds = [];
    for (let round = 1; round <= ROUNDS; round++) {
      const roundStarted = performance.now();
      const results = await Promise.all(employees.map(async (account, i) => {
        const token = tokens.get(account.username);
        const t0 = performance.now();
        const space = await http('/api/writing/space', { token, ip: `10.43.${round}.${i + 1}` });
        const saved = await http('/api/writing/space', {
          method: 'POST', token, ip: `10.43.${round}.${i + 1}`,
          body: {
            version: space.data.version,
            drafts: [...space.data.drafts, { title: `验收草稿 ${account.username} 第${round}轮`, body: '并发正文 ' + account.username, history: [] }],
          },
        });
        return { status: saved.status, ms: performance.now() - t0, error: saved.data.error };
      }));
      check('并发业务操作', `第 ${round} 轮 ${EMPLOYEES} 账号并发保存个人草稿全部成功`,
        results.every(result => result.status === 200), results.filter(result => result.status !== 200));
      draftRounds.push({ round, wallMs: rounded(performance.now() - roundStarted), ...stats(results.map(result => result.ms)) });
    }
    for (const account of employees) {
      const space = await http('/api/writing/space', { token: tokens.get(account.username) });
      check('并发业务操作', `${account.username} 草稿箱只包含本人 ${ROUNDS} 份草稿`,
        space.status === 200 && space.data.drafts.length === ROUNDS && space.data.drafts.every(draft => draft.title.includes(account.username)),
        { count: space.data.drafts?.length });
    }
    const conflictRounds = [];
    for (let round = 1; round <= 3; round++) {
      const token = tokens.get('emp1');
      const space = await http('/api/writing/space', { token });
      const version = space.data.version;
      const body = suffix => ({ version, drafts: [{ title: `emp1 冲突稿 ${round}${suffix}`, body: '冲突正文' + suffix, history: [] }] });
      const [first, second] = await Promise.all([
        http('/api/writing/space', { method: 'POST', token, body: body('甲') }),
        http('/api/writing/space', { method: 'POST', token, body: body('乙') }),
      ]);
      const ok = [first, second].filter(result => result.status === 200).length;
      const conflict = [first, second].filter(result => result.status === 409).length;
      conflictRounds.push({ round, statuses: [first.status, second.status] });
      check('并发业务操作', `同账号同版本并发保存第 ${round} 轮：仅一个成功、另一个 409`, ok === 1 && conflict === 1, [first.status, second.status]);
    }

    const normal = {
      command: '把周例会纪要整理一下，发到部门内网邮箱 team@corp.internal',
      tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'],
    };
    const commandStarted = performance.now();
    const commandResults = await Promise.all(employees.map(async (account, i) => {
      const t0 = performance.now();
      const result = await http('/api/commands', { method: 'POST', token: tokens.get(account.username), ip: `10.44.0.${i + 1}`, body: normal });
      return { username: account.username, status: result.status, ms: performance.now() - t0,
        ok: !!result.data.ok, operations: result.data.operations?.length || 0, error: result.data.error };
    }));
    const commandWallMs = rounded(performance.now() - commandStarted);
    check('并发业务操作', `${EMPLOYEES} 账号并发执行命令全部成功并产生操作`,
      commandResults.every(result => result.status === 200 && result.ok && result.operations >= 1),
      commandResults.filter(result => result.status !== 200 || !result.ok || result.operations < 1));
    for (const account of employees.slice(0, 4)) {
      const runs = await http('/api/commands', { token: tokens.get(account.username) });
      const ops = await http('/api/operations', { token: tokens.get(account.username) });
      check('并发业务操作', `${account.username} 并发后任务与操作只含本人`,
        runs.status === 200 && runs.data.items.length >= 1 && runs.data.items.every(run => run.operator === account.username)
        && ops.status === 200 && ops.data.items.every(item => item.createdBy === account.username));
    }
    const admOpsAll = await http('/api/operations', { token: tokens.get('adm1') });
    const empInternalOps = admOpsAll.data.items.filter(item => item.tool === 'sendInternalEmail' && employees.some(account => account.username === item.createdBy));
    check('并发业务操作', '管理员可见全部员工的并发操作', empInternalOps.length >= EMPLOYEES, { visible: empInternalOps.length });

    const registerStarted = performance.now();
    const registerResults = await Promise.all(employees.map(async (account, i) => {
      const result = await http('/api/writing/workbench', {
        method: 'POST', token: tokens.get(account.username), ip: `10.45.0.${i + 1}`,
        body: { action: 'record', title: `并发审查稿 ${account.username}`, body: `已支付${account.username}。`, roles: ['财务'], sources: [], total: 0, pending: 0 },
      });
      return { username: account.username, status: result.status, id: result.data.id, error: result.data.error };
    }));
    const registerWallMs = rounded(performance.now() - registerStarted);
    check('并发业务操作', `${EMPLOYEES} 账号并发登记审查记录全部成功`,
      registerResults.every(result => result.status === 200 && !!result.id), registerResults.filter(result => result.status !== 200 || !result.id));
    const ownHistory = await http('/api/writing/workbench', { token: tokens.get('emp3') });
    check('并发业务操作', '并发登记后 emp3 审查历史仅含本人记录',
      ownHistory.status === 200 && ownHistory.data.history.length >= 1 && ownHistory.data.history.every(row => row.actor === 'emp3'));
    const allHistory = await http('/api/writing/workbench', { token: tokens.get('adm1') });
    const distinctAuthors = new Set(allHistory.data.history.map(row => row.actor));
    check('并发业务操作', '管理员审查历史覆盖全部并发账号', employees.every(account => distinctAuthors.has(account.username)),
      { authors: [...distinctAuthors] });

    const chainOk = service.audit.verify() === true;
    check('并发业务操作', '全部操作结束后审计哈希链校验通过', chainOk, { entries: service.audit.entries.length });

    const commandLatency = stats(commandResults.map(result => result.ms));
    const failed = checks.filter(item => !item.pass);
    const report = {
      kind: 'acceptance-login-isolation-concurrent-operations',
      users: EMPLOYEES, rounds: ROUNDS,
      accounts: baseAccounts.map(account => account.username + ':' + account.role),
      login: { wallMs: loginWallMs, ...stats(logins.map(result => result.ms)), unauth },
      drafts: { rounds: draftRounds, conflicts: conflictRounds },
      commands: { wallMs: commandWallMs, ...commandLatency, operations: commandResults.reduce((sum, item) => sum + item.operations, 0) },
      reviews: { wallMs: registerWallMs, registered: registerResults.filter(item => item.status === 200).length },
      audit: { entries: service.audit.entries.length, chainOk },
      checks: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
      failed,
      passed: failed.length === 0,
      all: checks,
    };
    const outDir = path.resolve(__dirname, '../out/bench');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'access-acceptance.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, all: undefined }));
    if (failed.length) process.exitCode = 1;
  } finally {
    await server.close();
    try { documentsStore.close(); } catch { /* ignore */ }
    for (const key of Object.keys(savedEnv)) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* Windows 文件占用 */ }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
