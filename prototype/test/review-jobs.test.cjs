'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jobs = require('../src/review-jobs.cjs');

class TestError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function setup(body) {
  const db = new DatabaseSync(':memory:');
  jobs.prepare(db);
  db.exec(`CREATE TABLE writing_spaces(owner TEXT PRIMARY KEY,version INTEGER,data TEXT);
    CREATE TABLE writing_drafts(owner TEXT,position INTEGER,data TEXT,PRIMARY KEY(owner,position));`);
  db.prepare('INSERT INTO writing_spaces VALUES (?,?,?)').run('manager', 1, 'rows');
  db.prepare('INSERT INTO writing_drafts VALUES (?,?,?)').run('manager', 0,
    JSON.stringify({ title: '测试稿', body, history: [], reviewSeries: 'series-abc-123' }));
  return db;
}

function enqueue(db, roles = ['财务']) {
  return jobs.handle(db, 'manager', false,
    { action: 'bg-enqueue', version: 1, items: [0], roles }, TestError);
}

function service(reply) {
  return { store: { db: null }, runtime: {}, auditAction: () => {}, chat: async () => ({ reply }) };
}

async function run(db, primary, secondary) {
  const svc = service('');
  svc.store.db = db;
  await jobs.tick(svc, { primary, secondary });
  return jobs.handle(db, 'manager', false, { action: 'bg-jobs' }, TestError).jobs[0];
}

test('后台双模型会审：一致采纳、单模型争议按本地规则自动裁决、失败重试', async () => {
  const body = '款项已支付。合同金额：300元。';
  const db = setup(body);
  const queued = enqueue(db);
  assert.equal(queued.jobs.length, 1);
  assert.equal(queued.jobs[0].state, '排队');
  const primary = async () => JSON.stringify([
    { quote: '已支付', question: '何时付款？' },
    { quote: '合同金额：300元', question: '是否含税？' },
  ]);
  const secondary = async () => JSON.stringify([{ quote: '已支付', question: '付款日期是哪天？' }]);
  const job = await run(db, primary, secondary);
  assert.equal(job.state, '完成');
  assert.deepEqual(job.models, ['主模型', '复核模型']);
  assert.equal(job.result.stats.agreed, 1);
  assert.equal(job.result.stats.dismissed, 1);
  assert.equal(job.result.stats.pendingReview, 1);
  assert.equal(job.result.stats.disputes, 1);
  assert.equal(job.result.findings.length, 1);
  assert.equal(job.result.findings[0].issue, '双模型一致建议复核');
  assert.match(job.result.findings[0].basis, /复核模型：付款日期是哪天？/);
  assert.equal(job.result.disputes[0].quote, '合同金额：300元');
  assert.match(job.result.disputes[0].resolution, /待人工复核/);
  assert.equal(job.result.local.length, 1);
  db.close();
});

test('后台会审：单模型争议命中本地规则时自动采纳，未配置复核模型走单模型', async () => {
  const db = setup('合计：1200元+800元=2500元。');
  enqueue(db);
  const primary = async () => JSON.stringify([
    { quote: '1200元+800元=2500元', question: '加总是否错误？' },
    { quote: '合计：', question: '口径？' },
  ]);
  const job = await run(db, primary, null);
  assert.equal(job.state, '完成');
  assert.deepEqual(job.models, ['主模型']);
  const localAdopted = job.result.findings[0];
  assert.equal(localAdopted.issue, '模型建议复核');
  assert.equal(job.result.stats.adoptedByLocal, 0);
  // 单模型模式下不进入双模型裁决，全部意见保留
  assert.equal(job.result.findings.length, 2);
  db.close();

  // 双模型模式：仅主模型提出，但本地规则同样命中 -> 自动采纳
  const db2 = setup('合计：1200元+800元=2500元。');
  enqueue(db2);
  const primary2 = async () => JSON.stringify([
    { quote: '2500元', question: '加总是否错误？' },
  ]);
  const secondary2 = async () => JSON.stringify([]);
  const job2 = await run(db2, primary2, secondary2);
  assert.equal(job2.state, '完成');
  assert.equal(job2.result.stats.adoptedByLocal, 1);
  assert.equal(job2.result.stats.dismissed, 0);
  assert.equal(job2.result.findings[0].issue, '争议裁决 · 本地规则支持');
  assert.equal(job2.result.findings[0].quote, '2500元');
  db2.close();
});

test('后台会审：暂停/恢复/取消与模型失败重试上限', async () => {
  const db = setup('款项已支付。');
  const job = enqueue(db).jobs[0];
  const control = (action, id = job.id, actor = 'manager', admin = false) =>
    jobs.handle(db, actor, admin, { action, id }, TestError);
  assert.equal(control('bg-pause').jobs[0].state, '暂停');
  assert.throws(() => control('bg-resume', job.id, 'writer', false), (error) => error.status === 403);
  assert.equal(control('bg-resume').jobs[0].state, '排队');
  assert.equal(control('bg-cancel').jobs[0].state, '取消');
  assert.equal(control('bg-resume').jobs[0].state, '取消');

  enqueue(db);
  const failing = async () => { throw new Error('模型超时'); };
  const svc = service('');
  svc.store.db = db;
  await jobs.tick(svc, { primary: failing, secondary: null });
  let current = jobs.handle(db, 'manager', false, { action: 'bg-jobs' }, TestError).jobs[0];
  assert.equal(current.state, '重试');
  assert.equal(current.attempts, 1);
  db.prepare('UPDATE review_jobs SET due=0 WHERE id=?').run(current.id);
  await jobs.tick(svc, { primary: failing, secondary: null });
  current = jobs.handle(db, 'manager', false, { action: 'bg-jobs' }, TestError).jobs[0];
  assert.equal(current.attempts, 2);
  db.prepare('UPDATE review_jobs SET due=0 WHERE id=?').run(current.id);
  await jobs.tick(svc, { primary: failing, secondary: null });
  current = jobs.handle(db, 'manager', false, { action: 'bg-jobs' }, TestError).jobs[0];
  assert.equal(current.state, '失败');
  assert.ok(current.attempts >= 3);
  db.close();
});

test('后台会审：引文范围不同但重叠视为同一问题，单侧意见保留人工复核', async () => {
  const db = setup('因产品质量问题退货时，全部退货运费由卖方承担。');
  enqueue(db, ['法务']);
  const primary = async () => JSON.stringify([{ quote: '因产品质量问题退货时，全部退货运费由卖方承担。', question: '退货运费由哪方承担？' }]);
  const secondary = async () => JSON.stringify([{ quote: '全部退货运费由卖方承担', question: '谁来承担退货运费？' }]);
  const job = await run(db, primary, secondary);
  assert.equal(job.state, '完成');
  assert.equal(job.result.stats.agreed, 1);
  assert.equal(job.result.findings.length, 1);
  assert.equal(job.result.findings[0].issue, '双模型一致建议复核');
  assert.equal(job.result.disputes.length, 0);
  db.close();
  const db2 = setup('因产品质量问题退货时，全部退货运费由卖方承担。');
  enqueue(db2, ['法务']);
  const p2 = async () => JSON.stringify([{ quote: '全部退货运费由卖方承担', question: '谁来承担退货运费？' }]);
  const s2 = async () => JSON.stringify([]);
  const job2 = await run(db2, p2, s2);
  assert.equal(job2.result.findings.length, 0);
  assert.equal(job2.result.disputes.length, 1);
  assert.match(job2.result.disputes[0].resolution, /待人工复核/);
  db2.close();
});
