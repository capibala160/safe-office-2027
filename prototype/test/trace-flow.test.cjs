'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');
const { handle } = require('../src/review-center.cjs');

class TestError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

test('全过程追溯：起草→修改→复审→整改→送审 全流程 API 实测', async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const post = (route, data) => fetch(server.url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const series = 'trace-e2e-flow-0001';
  const firstBody = '款项已支付。';
  const draft0 = { title: '付款说明', body: firstBody, history: [], reviewSeries: series, sources: [] };
  let response = await post('/api/writing/space', { version: 0, drafts: [draft0] });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).version, 1);

  response = await post('/api/writing/workbench', {
    action: 'record', title: draft0.title, body: firstBody, roles: ['财务'],
    sources: [], sourceHashes: {}, series, total: 0, pending: 0,
  });
  assert.equal(response.status, 200);
  const check1 = await response.json();
  assert.equal(check1.pending, 1);
  assert.equal(check1.series, series);

  const db = server.service.store.db;
  const key = JSON.parse(db.prepare('SELECT findings FROM office_check_detail WHERE id=?').get(check1.id).findings)[0].key;
  const auth = { listUsers: () => [{ username: 'manager', role: '管理员' }, { username: 'writer', role: '员工' }] };
  const send = (actor, role, action, fields) => handle(server.service, { actor, role }, auth, { action, ...fields }, TestError);
  send('manager', '管理员', 'assign', { id: check1.id, key, assignee: 'writer', due: '2099-12-31', note: '核对付款凭证' });
  const task = send('writer', '员工', 'list', {}).tasks.find(item => item.check_id === check1.id);
  assert.ok(task);
  send('writer', '员工', 'submit', { id: check1.id, task: task.id, note: '已补充凭证说明' });
  send('manager', '管理员', 'close', { id: check1.id, task: task.id, note: '复核签字通过' });
  assert.equal(send('manager', '管理员', 'list', {}).tasks.find(item => item.id === task.id).state, '已关闭');

  const secondBody = '款项尚未支付。\n补充：验收合格后按合同付款。';
  const draft1 = { ...draft0, title: '付款说明（修订）', body: secondBody,
    history: [{ title: draft0.title, body: firstBody, time: Date.now() - 1000, layout: {}, font: '仿宋', size: 16, sources: [], citations: [], sourceHashes: {} }] };
  response = await post('/api/writing/space', { version: 1, drafts: [draft1] });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).version, 2);

  response = await post('/api/writing/workbench', {
    action: 'record', title: draft1.title, body: secondBody, roles: ['财务'],
    sources: [], sourceHashes: {}, series, total: 0, pending: 0,
  });
  assert.equal(response.status, 200);
  const check2 = await response.json();
  assert.equal(check2.pending, 0);

  response = await post('/api/writing/mail', {
    checkId: check2.id, to: 'team@corp.internal', title: draft1.title, body: secondBody, sources: [], sourceHashes: {},
  });
  const mailText = await response.text();
  assert.equal(response.status, 200, mailText);
  const mail = JSON.parse(mailText);
  assert.ok(mail.operationId);

  const timeline = await (await post('/api/writing/center', { action: 'timeline', id: check2.id })).json();
  assert.equal(timeline.series, series);
  const actions = timeline.events.map(event => event.action);
  assert.ok(actions.includes('起草'));
  assert.ok(actions.includes('修改文稿'));
  assert.ok(actions.filter(action => action === '登记复审').length >= 2);
  assert.ok(actions.some(action => action.startsWith('分派给 writer')));
  assert.ok(actions.includes('待复核'));
  assert.ok(actions.includes('复核签字 · manager'));
  assert.ok(actions.includes('已关闭'));
  assert.ok(actions.some(action => action.startsWith('送审')));
  assert.equal(timeline.events.filter(event => event.snapshot === 1).length, 2);

  const versions = await (await post('/api/writing/center', { action: 'versions', id: check2.id })).json();
  assert.equal(versions.versions.length, 2);
  assert.equal(versions.versions[0].action, '起草');
  assert.equal(versions.versions[1].action, '修改文稿');
  const diff = await (await post('/api/writing/center', {
    action: 'version-diff', id: check2.id, seq: versions.versions[1].seq,
  })).json();
  assert.equal(diff.before.body, firstBody);
  assert.equal(diff.after.title, draft1.title);
  assert.equal(diff.after.body, secondBody);
});
