#!/usr/bin/env node
'use strict';

// 万篇长文档 + 多账号真实登录 + 并发检索/业务操作联合压测：
//   node bench/bge-long-http.cjs [--docs=10000] [--users=12] [--rounds=3]
// 与 bge-long-concurrent.cjs 使用同一语料与合成向量口径（目标/个人文档真实 BGE 向量，
// 其余长文档确定性归一化合成向量）；本脚本全部走真实 HTTP 接口与登录会话 Cookie：
//   1. 多账号登录（员工 / 管理员 / 审计员 / 检索探针）与权限隔离断言；
//   2. 10 个目标问题 Top1 命中与并发检索延迟（1/4/8/12 并发）；
//   3. 并发业务操作链路：登录 → /api/me → 检索 → 草稿读写 → 注销 → 旧会话 401。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');
const bge = require('../src/bge.cjs');
const index = require('../src/bge-index.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const { targets, queries, makeLongDoc, syntheticVector, percentile } = require('./long-corpus.cjs');

function argNumber(name, fallback) {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const value = Number(hit.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} 必须是正数`);
  return Math.floor(value);
}
const DOCS = argNumber('docs', 10000);
const USERS = argNumber('users', 12);
const ROUNDS = argNumber('rounds', 3);
const TAG = (process.argv.find(arg => arg.startsWith('--tag=')) || '').slice(6).replace(/[^A-Za-z0-9_-]/g, '');

function rounded(value) {
  return Number(value.toFixed(1));
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: rounded(percentile(sorted, 0.5)),
    p95: rounded(percentile(sorted, 0.95)),
    max: rounded(sorted[sorted.length - 1]),
  };
}

async function main() {
  assert.ok(bge.available, '本地 BGE 模型不可用或内存不足');
  process.env.SAFE_OFFICE_TRUST_PROXY = '1';
  const password = 'LongHttp-2026!';
  const actors = Array.from({ length: USERS }, (_, i) => 'tester' + (i + 1));
  const users = [
    ...actors.map((username, i) => ({ username, role: '员工', displayName: `压测用户${i + 1}`, department: '测试部', ...hashPassword(password) })),
    { username: 'probe', role: '员工', displayName: '检索探针', department: '测试部', ...hashPassword(password) },
    { username: 'auditor', role: '审计员', displayName: '审计员', department: '审计部', ...hashPassword(password) },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', ...hashPassword(password) },
  ];
  const auth = new AuthService({ users });
  const publicLong = [];
  for (let i = 0; i < DOCS; i++) {
    const long = makeLongDoc(i);
    publicLong.push({ id: 'D' + i, title: long.title, body: long.body, level: '公开', owner: '' });
  }
  const allDocs = [
    ...targets.map(([id, title, body]) => ({ id, title, body, level: '公开', owner: '' })),
    ...actors.map(actor => ({ id: actor, title: '个人差旅制度', body: '差旅住宿报销限额 ' + actor, level: '公开', owner: actor })),
    ...publicLong,
  ];
  const personal = new Set(actors);
  const byId = new Map(allDocs.map(doc => [doc.id, { ...doc, documentHash: doc.id }]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-bge-long-http-'));
  const storeFile = path.join(dir, 'long-http.sqlite');
  const originalStart = index.start;
  index.start = () => () => {};
  const server = await startServer({ port: 0, storeFile, auth });
  try {
    const service = server.service;
    const db = service.store.db;
    db.exec('UPDATE bge_control SET paused=1');
    const canSee = (doc, ctx = {}) => !doc.owner || doc.owner === ctx.actor || ['管理员', '审计员'].includes(ctx.role);
    service.listDocuments = (ctx = {}) => allDocs.filter(doc => canSee(doc, ctx));
    service.getDocument = (id, ctx = {}) => {
      const doc = byId.get(id);
      if (!doc || !canSee(doc, ctx)) {
        const error = new Error('文档不存在：' + id);
        /** @type {any} */ (error).code = 'NOT_FOUND';
        throw error;
      }
      return doc;
    };
    const insert = db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',1,'admin')");
    db.exec('BEGIN IMMEDIATE');
    for (const doc of allDocs) insert.run(doc.id, doc.id);
    db.exec('COMMIT');
    const syncStarted = performance.now();
    index.sync(service);
    const syncMs = Math.round(performance.now() - syncStarted);
    // 真实向量：10 篇目标 + 全部个人制度；其余长文档写确定性合成向量
    const realIds = new Set([...targets.map(t => t[0]), ...actors]);
    const realStarted = performance.now();
    const realTexts = [];
    const realTasks = [];
    for (const id of realIds) {
      const input = byId.get(id);
      for (const [hash, text] of index.passages(input)) { realTasks.push({ id, hash }); realTexts.push(text); }
    }
    const realVectors = [];
    for (let i = 0; i < realTexts.length; i += 24) realVectors.push(...await bge.score(null, realTexts.slice(i, i + 24)));
    const save = db.prepare('UPDATE bge_segments SET vector=? WHERE doc=? AND hash=? AND vector IS NULL');
    db.exec('BEGIN IMMEDIATE');
    for (const [i, task] of realTasks.entries()) {
      const v = realVectors[i];
      save.run(Buffer.from(v.buffer, v.byteOffset, v.byteLength), task.id, task.hash);
    }
    db.exec('COMMIT');
    const realEncodeMs = Math.round(performance.now() - realStarted);
    const fillStarted = performance.now();
    const pending = db.prepare('SELECT doc,hash FROM bge_segments WHERE vector IS NULL').all();
    db.exec('BEGIN IMMEDIATE');
    for (const [i, row] of pending.entries()) {
      const v = syntheticVector(i + 1);
      save.run(Buffer.from(v.buffer, v.byteOffset, v.byteLength), row.doc, row.hash);
    }
    db.exec('COMMIT');
    const syntheticFillMs = Math.round(performance.now() - fillStarted);
    const state = index.status(db);
    assert.equal(state.ready, state.total, '向量应全部就绪');

    const base = server.url;
    const cookie = token => ({ Cookie: 'sfc_session=' + token });
    async function login(username, ip) {
      const started = performance.now();
      const response = await fetch(base + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip },
        body: JSON.stringify({ username, password }),
      });
      const body = await response.json().catch(() => ({}));
      const raw = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
      const match = raw.join(';').match(/sfc_session=([^;]+)/);
      return { status: response.status, token: match ? match[1] : null, ms: performance.now() - started, body };
    }
    async function http(pathname, { method = 'GET', token = null, body, ip = '10.20.0.1' } = {}) {
      const response = await fetch(base + pathname, {
        method,
        headers: {
          'X-Real-IP': ip,
          ...(token ? cookie(token) : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      return { status: response.status, data };
    }
    async function search(token, query, ip) {
      const started = performance.now();
      const response = await http('/api/writing/center', { method: 'POST', token, body: { action: 'search', query }, ip });
      return { ...response, ms: performance.now() - started };
    }
    function assertVisible(username, hits) {
      for (const hit of hits) {
        if (personal.has(hit.doc)) assert.equal(hit.doc, username, `${username} 检索到他人个人制度 ${hit.doc}`);
      }
    }

    // 1. 多账号登录与会话
    const sessions = new Map();
    const loginTimes = [];
    for (const [i, username] of [...actors, 'probe', 'auditor', 'admin'].entries()) {
      const result = await login(username, `10.30.0.${i + 1}`);
      assert.equal(result.status, 200, `登录失败 ${username}: ${result.status}`);
      assert.ok(result.token, `缺少会话 Cookie ${username}`);
      sessions.set(username, result.token);
      loginTimes.push({ username, ms: rounded(result.ms) });
    }
    const unauth = {};
    for (const route of ['/api/me', '/api/writing/space']) {
      const res = await http(route);
      unauth[route] = res.status;
      assert.equal(res.status, 401, '未登录应 401: ' + route);
    }
    const unauthSearch = await http('/api/writing/center', { method: 'POST', body: { action: 'search', query: '差旅' } });
    assert.equal(unauthSearch.status, 401);
    unauth['/api/writing/center'] = unauthSearch.status;
    // 权限隔离：员工不能读审计/用户管理/管理向量索引；审计员可读审计但不可管理索引；管理员可管理索引
    const isolation = {};
    isolation.employeeAudit = (await http('/api/audit', { token: sessions.get(actors[0]) })).status;
    isolation.employeeUsers = (await http('/api/users', { token: sessions.get(actors[0]) })).status;
    isolation.employeeIndex = (await http('/api/writing/center', {
      method: 'POST', token: sessions.get(actors[0]), body: { action: 'index-status' },
    })).status;
    isolation.auditorAudit = (await http('/api/audit', { token: sessions.get('auditor') })).status;
    isolation.auditorIndex = (await http('/api/writing/center', {
      method: 'POST', token: sessions.get('auditor'), body: { action: 'index-status' },
    })).status;
    isolation.adminIndex = (await http('/api/writing/center', {
      method: 'POST', token: sessions.get('admin'), body: { action: 'index-status' },
    })).status;
    assert.equal(isolation.employeeAudit, 403);
    assert.equal(isolation.employeeUsers, 403);
    assert.equal(isolation.employeeIndex, 403);
    assert.equal(isolation.auditorAudit, 200);
    assert.equal(isolation.auditorIndex, 403);
    assert.equal(isolation.adminIndex, 200);
    const probeDocuments = await http('/api/documents', { token: sessions.get('probe') });
    assert.equal(probeDocuments.status, 200);
    assert.ok(probeDocuments.data.items.every(item => !personal.has(item.id)), '普通账号文档目录不应包含他人个人制度');
    const adminIndexCheck = await http('/api/writing/center', {
      method: 'POST', token: sessions.get('admin'), body: { action: 'index-check' },
    });
    assert.equal(adminIndexCheck.status, 200);
    assert.equal(adminIndexCheck.data.check.ok, true);

    // 2. 冷启动首查（语料/向量快照首次装载）与 10 个目标问题 Top1
    const cold = await search(sessions.get('probe'), '工资发放', '10.31.0.1');
    assert.equal(cold.status, 200);
    assert.equal(cold.data.engine, 'bge-small-zh-v1.5');
    const targetRuns = [];
    for (const [query, expected] of queries) {
      const run = await search(sessions.get('probe'), query, '10.31.0.1');
      assert.equal(run.status, 200);
      const top = run.data.hits[0];
      targetRuns.push({ query, expected, ms: rounded(run.ms), engine: run.data.engine, missing: run.data.missing,
        topDoc: top?.doc || null, hitAt1: top?.doc === expected });
    }
    assert.ok(targetRuns.every(run => run.hitAt1), JSON.stringify(targetRuns));

    // 3. 多用户并发检索（真实 HTTP + Cookie）
    const searchRounds = [];
    for (const users of [1, 4, 8, 12, 24].filter(value => value <= USERS)) {
      for (let round = 1; round <= ROUNDS; round++) {
        const started = performance.now();
        const results = await Promise.all(actors.slice(0, users).map(async (actor, i) => {
          const res = await search(sessions.get(actor), '差旅住宿报销限额 ' + actor, `10.32.${round}.${i + 1}`);
          assert.equal(res.status, 200);
          assertVisible(actor, res.data.hits);
          assert.ok(res.data.hits.some(hit => hit.doc === actor), `${actor} 缺少本人制度`);
          return { ms: res.ms, engine: res.data.engine, missing: res.data.missing ?? 0 };
        }));
        const row = {
          users, round, wallMs: rounded(performance.now() - started),
          ...stats(results.map(item => item.ms)),
          fallback: results.filter(item => item.engine !== 'bge-small-zh-v1.5').length,
          missing: Math.max(...results.map(item => item.missing)),
        };
        searchRounds.push(row);
        console.log(JSON.stringify(row));
        assert.equal(row.fallback, 0);
        assert.equal(row.missing, 0);
      }
    }

    // 4. 并发业务操作链路：真实登录 → /api/me → 检索 → 草稿读写 → 注销 → 旧会话 401
    const chainRounds = [];
    for (const users of [4, 8, 12, 24].filter(value => value <= USERS)) {
      for (let round = 1; round <= Math.min(ROUNDS, 2); round++) {
        const started = performance.now();
        const results = await Promise.all(actors.slice(0, users).map(async (actor, i) => {
          const t0 = performance.now();
          const ip = `10.33.${round}.${i + 1}`;
          const authn = await login(actor, ip);
          assert.equal(authn.status, 200, `链路登录失败 ${actor}`);
          const token = authn.token;
          const me = await http('/api/me', { token, ip });
          assert.equal(me.status, 200);
          assert.equal(me.data.user.username, actor);
          const found = await search(token, '差旅住宿报销限额 ' + actor, ip);
          assert.equal(found.status, 200);
          assertVisible(actor, found.data.hits);
          assert.ok(found.data.hits.some(hit => hit.doc === actor));
          const space = await http('/api/writing/space', { token, ip });
          assert.equal(space.status, 200);
          const title = `联合压测草稿 ${actor} 第${round}轮`;
          const saved = await http('/api/writing/space', {
            method: 'POST', token, ip,
            body: { version: space.data.version, drafts: [{ title, body: '联合压测正文 ' + actor, history: [] }] },
          });
          assert.equal(saved.status, 200);
          const logout = await http('/api/logout', { method: 'POST', token, ip });
          assert.equal(logout.status, 200);
          const stale = await http('/api/me', { token, ip });
          assert.equal(stale.status, 401, '注销后旧会话应 401');
          return { ms: performance.now() - t0, loginMs: authn.ms };
        }));
        const row = {
          users, round, wallMs: rounded(performance.now() - started),
          ...stats(results.map(item => item.ms)),
          login: stats(results.map(item => item.loginMs)),
        };
        chainRounds.push(row);
        console.log(JSON.stringify(row));
      }
    }
    // 草稿隔离：每人只看到自己的草稿
    for (const actor of actors) {
      const space = await http('/api/writing/space', { token: sessions.get(actor) });
      assert.equal(space.status, 200);
      assert.ok(space.data.drafts.length >= 1, `${actor} 应有自己的草稿`);
      assert.ok(space.data.drafts.every(draft => draft.title.includes(actor)), `${actor} 看到他人草稿`);
    }

    const report = {
      kind: 'benchmark-retrieval-http-login-with-synthetic-bulk-vectors',
      note: '目标/个人文档使用真实 BGE 向量，其余长文档使用确定性归一化合成向量；全部请求走真实 HTTP 与登录会话',
      docs: allDocs.length, longDocs: publicLong.length, users: USERS, personalDocs: actors.length,
      vectors: state.ready, syncMs, realEncodeMs, syntheticFillMs,
      rssMB: rounded(process.memoryUsage().rss / 1048576),
      maxRssMB: rounded(process.resourceUsage().maxRSS / 1024),
      loginTimes, unauth, isolation,
      indexCheck: adminIndexCheck.data.check.segments,
      coldMs: rounded(cold.ms),
      targetHitAt1: targetRuns.filter(run => run.hitAt1).length, targetQueries: targetRuns.length, targetRuns,
      searchRounds, chainRounds,
    };
    const outDir = path.resolve(__dirname, '../out/bench');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'bge-long-http' + (TAG ? '-' + TAG : '') + '.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, loginTimes: undefined, targetRuns: undefined, searchRounds: undefined, chainRounds: undefined }));
  } finally {
    index.start = originalStart;
    delete process.env.SAFE_OFFICE_TRUST_PROXY;
    await server.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(storeFile + suffix, { force: true });
    try { fs.rmdirSync(dir); } catch { /* 临时文件占用时留给系统清理 */ }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
