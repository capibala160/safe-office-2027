'use strict';
// 向量索引运维（v0.78）：完整性检查、异常重建、存储空间监控与检索缓存失效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const indexer = require('../src/bge-index.cjs');
const bge = require('../src/bge.cjs');
const { handle } = require('../src/review-center.cjs');

function unitVector(index = 0) {
  const vector = new Float32Array(512);
  vector[index] = 1;
  return vector;
}

/** @param {any} t */
async function boot(t, docs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-index-ops-'));
  const storeFile = path.join(dir, 'ops.db');
  const originalStart = indexer.start;
  indexer.start = () => () => {};
  const server = await startServer({ port: 0, storeFile });
  t.after(async () => {
    indexer.start = originalStart;
    await server.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(storeFile + suffix, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const service = server.service;
  service.getDocument = id => docs.get(id);
  service.listDocuments = ({ actor } = {}) => [...docs.values()].filter(doc => !doc.owner || doc.owner === actor);
  const insert = service.store.db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',?,?)");
  for (const doc of docs.values()) {
    if (!doc.standard) continue;
    insert.run(doc.id, doc.documentHash, doc.revision || 1, doc.owner || 'admin');
  }
  return { server, service, db: service.store.db, docs };
}

async function fill(service, limit = 50) {
  for (let round = 0; round < limit; round++) {
    const state = indexer.status(service.store.db);
    if (state.ready === state.total) return state;
    if (!await indexer.tick(service)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  return indexer.status(service.store.db);
}

test('索引完整性检查：基线通过、存储监控与结构异常检测', { skip: !bge.available }, async t => {
  const docs = new Map([
    ['d1', { id: 'd1', standard: true, documentHash: 'h1', title: '考勤办法', body: '请假须提前申请\n出差须审批', level: '公开' }],
    ['d2', { id: 'd2', standard: true, documentHash: 'h2', title: '采购办法', body: '采购金额超过五万元须招标', level: '公开' }],
  ]);
  const { service, db } = await boot(t, docs);
  db.exec('UPDATE bge_control SET paused=1');
  indexer.sync(service);
  db.exec('UPDATE bge_control SET paused=0');
  t.mock.method(bge, 'score', async (_query, texts) => texts.map((_, index) => unitVector(index % 512)));
  t.mock.method(bge, 'encodeQuery', async () => [unitVector()]);
  const ready = await fill(service);
  assert.equal(ready.failed, 0);
  assert.equal(ready.ready, ready.total);

  const baseline = indexer.check(service);
  assert.equal(baseline.ok, true);
  assert.equal(baseline.documents, 2);
  assert.equal(baseline.segments.expected, ready.total);
  assert.equal(baseline.segments.present, ready.total);
  assert.equal(baseline.segments.ready, ready.total);
  assert.equal(baseline.segments.invalid + baseline.segments.orphan + baseline.segments.stale + baseline.segments.missing, 0);
  assert.ok(baseline.storage.databaseBytes > 0, '应报告数据库占用');
  assert.equal(baseline.storage.vectorBytes, ready.ready * 2048, '应报告向量字节数');
  assert.ok(baseline.storage.freeBytes === null || baseline.storage.freeBytes > 0, '应报告磁盘剩余');

  // 孤儿（制度已不存在的段）
  db.prepare("INSERT INTO bge_segments(doc,hash) VALUES ('ghost','x')").run();
  let report = indexer.check(service);
  assert.equal(report.ok, false);
  assert.equal(report.segments.orphan, 1);
  db.prepare("DELETE FROM bge_segments WHERE doc='ghost'").run();

  // 过期（制度存在但该段文本已不在当前版本）
  db.prepare("INSERT INTO bge_segments(doc,hash) VALUES ('d1','outdated')").run();
  report = indexer.check(service);
  assert.equal(report.segments.stale, 1);
  assert.equal(report.ok, false);
  db.prepare("DELETE FROM bge_segments WHERE doc='d1' AND hash='outdated'").run();

  // 缺失（当前版本应存在的段没有索引行）与失败任务（重试 3 次仍无向量）
  const victim = db.prepare("SELECT doc,hash FROM bge_segments WHERE doc='d2' LIMIT 1").get();
  db.prepare('DELETE FROM bge_segments WHERE doc=? AND hash=?').run(victim.doc, victim.hash);
  report = indexer.check(service);
  assert.equal(report.segments.missing, 1);
  assert.equal(report.ok, false);
  db.prepare('INSERT INTO bge_segments(doc,hash,attempts) VALUES (?,?,3)').run(victim.doc, victim.hash);
  report = indexer.check(service);
  assert.equal(report.segments.missing, 0);
  assert.equal(report.segments.failed, 1);
  assert.equal(report.ok, false);

  // 异常重建（repair）：补齐缺失、重置失败任务，随后由后台队列重新生成
  db.exec('UPDATE bge_control SET paused=1');
  const rebuilt = indexer.rebuild(service, { mode: 'repair' });
  assert.equal(rebuilt.mode, 'repair');
  assert.equal(rebuilt.retried, 1);
  assert.equal(rebuilt.repaired, 0);
  assert.equal(rebuilt.status.ready, ready.total - 1);
  assert.equal(rebuilt.status.failed, 0);
  db.exec('UPDATE bge_control SET paused=0');
  const after = await fill(service);
  assert.equal(after.ready, after.total);
  assert.equal(indexer.check(service).ok, true);
});

test('异常重建：损坏向量（错长度 / NaN / 全零）修复与全量重建', { skip: !bge.available }, async t => {
  const docs = new Map([
    ['d1', { id: 'd1', standard: true, documentHash: 'h1', title: '差旅办法', body: '酒店限额为每天五百元\n交通费按实报销', level: '公开' }],
  ]);
  const { service, db } = await boot(t, docs);
  db.exec('UPDATE bge_control SET paused=1');
  indexer.sync(service);
  db.exec('UPDATE bge_control SET paused=0');
  t.mock.method(bge, 'score', async (_query, texts) => texts.map(() => unitVector(1)));
  t.mock.method(bge, 'encodeQuery', async () => [unitVector(1)]);
  const ready = await fill(service);
  assert.ok(ready.total >= 3);

  const rows = db.prepare('SELECT doc,hash FROM bge_segments ORDER BY hash').all();
  const badLength = Buffer.alloc(100, 1);
  const nan = Buffer.from(new Float32Array(512).fill(NaN).buffer);
  const zero = Buffer.from(new Float32Array(512).buffer);
  const setVector = db.prepare('UPDATE bge_segments SET vector=? WHERE doc=? AND hash=?');
  setVector.run(badLength, rows[0].doc, rows[0].hash);
  setVector.run(nan, rows[1].doc, rows[1].hash);
  setVector.run(zero, rows[2].doc, rows[2].hash);

  const damaged = indexer.check(service);
  assert.equal(damaged.ok, false);
  assert.equal(damaged.segments.invalid, 3);
  assert.equal(damaged.segments.ready, ready.total - 3);

  // 长度损坏的向量不进入检索快照（按缺失统计）；NaN/零向量长度正常，交由完整性检查识别
  const damagedRows = [
    { doc: 'd1', title: '差旅办法', quote: '酒店限额为每天五百元' },
    { doc: 'd1', title: '差旅办法', quote: '交通费按实报销' },
  ];
  const { scores, missing } = await indexer.score(db, '住宿限额', damagedRows);
  assert.ok(missing >= 1, '长度损坏的向量应按缺失统计');
  assert.equal(scores.length, 4);

  db.exec('UPDATE bge_control SET paused=1');
  const repaired = indexer.rebuild(service, { mode: 'repair' });
  assert.equal(repaired.repaired, 3);
  assert.equal(repaired.reset, 3);
  assert.equal(repaired.status.ready, ready.total - 3);
  db.exec('UPDATE bge_control SET paused=0');
  assert.equal((await fill(service)).ready, ready.total);
  const healthy = indexer.check(service);
  assert.equal(healthy.ok, true);
  assert.equal(healthy.segments.invalid, 0);
  assert.equal(healthy.segments.nonNormalized, 0);

  const all = indexer.rebuild(service, { mode: 'all' });
  assert.equal(all.mode, 'all');
  assert.equal(all.repaired, ready.total);
  assert.equal(all.status.ready, 0);
  assert.equal(all.status.total, ready.total);
  assert.equal((await fill(service)).ready, ready.total);
  assert.equal(indexer.check(service).ok, true);
});

test('索引运维动作限管理员，并写入审计', { skip: !bge.available }, async t => {
  const docs = new Map([
    ['d1', { id: 'd1', standard: true, documentHash: 'h1', title: '考勤办法', body: '请假须提前申请', level: '公开' }],
  ]);
  const { service, db } = await boot(t, docs);
  t.mock.method(bge, 'encodeQuery', async () => [unitVector()]);
  indexer.sync(service);
  const auth = { listUsers: () => [{ username: 'admin', role: '管理员' }, { username: 'alice', role: '员工' }] };
  const call = (action, context, fields = {}) => handle(service, context, auth, { action, ...fields }, Error);
  assert.throws(() => call('index-check', { actor: 'alice', role: '员工' }), error => error.message === 'FORBIDDEN');
  assert.throws(() => call('index-rebuild', { actor: 'alice', role: '员工' }, { mode: 'all' }), error => error.message === 'FORBIDDEN');
  const checked = call('index-check', { actor: 'admin', role: '管理员' });
  assert.equal(checked.check.ok, true);
  assert.equal(checked.check.documents, 1);
  assert.ok(checked.index.storage);
  const rebuilt = call('index-rebuild', { actor: 'admin', role: '管理员' }, { mode: 'repair' });
  assert.equal(rebuilt.rebuild.mode, 'repair');
  assert.ok(rebuilt.index.total >= 1);
  const audit = JSON.stringify(service.audit.entries);
  assert.ok(audit.includes('检查知识库向量索引'), '检查动作应写审计');
  assert.ok(audit.includes('重建知识库向量索引'), '重建动作应写审计');
  void db;
});

test('检索分段缓存：制度更新后自动失效，可见范围与删除即时生效', { skip: !bge.available }, async t => {
  const docs = new Map([
    ['pub', { id: 'pub', standard: true, documentHash: 'v1', revision: 1, title: '差旅费用管理办法', body: '员工出差住宿费限额为每天五百元。', level: '公开' }],
    ['priv', { id: 'priv', standard: true, documentHash: 'p1', revision: 1, title: '个人制度', body: '个人差旅住宿报销限额为每天八百元。', level: '公开', owner: 'alice' }],
  ]);
  const { service, db } = await boot(t, docs);
  const auth = { listUsers: () => [{ username: 'admin', role: '管理员' }, { username: 'alice', role: '员工' }, { username: 'bob', role: '员工' }] };
  const search = (actor, query) => handle(service, { actor, role: '员工' }, auth, { action: 'search', query }, Error);
  indexer.sync(service);
  const initial = indexer.status(db);
  for (let i = 0; i < 200 && indexer.status(db).ready < initial.total; i++) {
    if (!await indexer.tick(service)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(indexer.status(db).ready, initial.total);

  const alice = await search('alice', '差旅住宿');
  assert.ok(alice.hits.some(hit => hit.doc === 'priv'), 'alice 应能检索到本人制度');
  const bob = await search('bob', '差旅住宿');
  assert.ok(bob.hits.every(hit => hit.doc !== 'priv'), 'bob 不应看到 alice 的制度');

  // 更新制度正文与版本：语料缓存与向量索引都应随版本失效并重建
  docs.get('pub').body = '会议室须提前一天预订，冲突时按申请时间优先。';
  docs.get('pub').documentHash = 'v2';
  docs.get('pub').revision = 2;
  db.prepare("UPDATE office_standards SET revision=2,digest='v2' WHERE doc='pub'").run();
  indexer.sync(service, 'pub');
  for (let i = 0; i < 200; i++) {
    const state = indexer.status(db);
    if (state.ready === state.total) break;
    if (!await indexer.tick(service)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  const updated = await search('alice', '会议室预订冲突');
  const hit = updated.hits.find(item => item.doc === 'pub');
  assert.ok(hit, '更新后的制度应可检索');
  assert.match(hit.quote, /会议室/);
  assert.equal(hit.revision, 2);
  const old = await search('alice', '住宿费限额五百元');
  assert.ok(old.hits.every(item => !(item.doc === 'pub' && /五百元/.test(item.quote))), '旧版本段落不应再命中');

  // 删除后即使制度行仍在也不可检索
  docs.get('pub').deleted = true;
  const deleted = await search('alice', '会议室预订冲突');
  assert.ok(deleted.hits.every(item => item.doc !== 'pub'));
});

test('大批量打分走并行线程池，结果与逐向量点积一致', { skip: !bge.available }, async t => {
  const { service, db } = await boot(t, new Map());
  const insert = db.prepare('INSERT INTO bge_segments(doc,hash,vector) VALUES (?,?,?)');
  const rows = [];
  db.exec('BEGIN IMMEDIATE');
  insert.run('d', 'title', Buffer.from(unitVector(0).buffer));
  for (let i = 0; i < 2100; i++) {
    insert.run('d', 'h' + i, Buffer.from(unitVector(i % 512).buffer));
    rows.push({ doc: 'd', title: 'T', titleHash: 'title', hash: 'h' + i, quote: 'q' + i });
  }
  db.exec('COMMIT');
  t.mock.method(bge, 'encodeQuery', async () => [unitVector(0)]);
  const [first, second] = await Promise.all([
    indexer.score(db, '并行打分', rows),
    indexer.score(db, '并行打分', rows),
  ]);
  assert.equal(first.missing, 0);
  for (let i = 0; i < rows.length; i++) {
    assert.ok(Math.abs(first.scores[i * 2] - 1) < 1e-6, '标题向量点积应为 1');
    const expected = i % 512 === 0 ? 1 : 0;
    assert.ok(Math.abs(first.scores[i * 2 + 1] - expected) < 1e-6, `第 ${i} 段点积不符`);
    assert.ok(Math.abs(second.scores[i * 2 + 1] - expected) < 1e-6, '并发调用结果应一致');
  }
  void service;
});
