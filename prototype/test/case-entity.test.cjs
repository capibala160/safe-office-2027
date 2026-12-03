'use strict';
// 案卷实体化（v0.74）：建档 / 编辑 / 结案 / 重开 / 归档与命令闸门。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ConsoleService } = require('../src/console-service.cjs');

function setup(t) {
  const service = new ConsoleService({
    storeFile: ':memory:',
    operationTtlMs: 4 * 60 * 60 * 1000,
  });
  t.after(() => service.close());
  return service;
}

function sample(service) {
  return service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
}

async function finishOperation(service, operation) {
  const confirmed = service.fulfillment.confirm(operation.operationId, {
    confirmedHash: operation.operationHash,
    confirmationId: 'test-confirm',
    deviceId: 'test-device',
  });
  await service._sendChecked(confirmed.operation, confirmed.outbox.outboxId);
}

test('案卷实体：新建、列表、空案卷详情与重复编号', async (t) => {
  const service = setup(t);
  const created = service.createCase({
    caseId: 'CASE-NEW-1',
    title: '新案卷',
    department: '市场部',
    level: '内部',
    tags: ['例会', '测试', '例会'],
    description: '用于归集周例会',
  }, { actor: 'demo', role: '员工' });
  assert.equal(created.case.id, 'CASE-NEW-1');
  assert.equal(created.case.status, 'active');
  assert.equal(created.case.owner, 'demo');
  assert.deepEqual(created.case.tags, ['例会', '测试']);

  const list = service.listCases({ actor: 'demo', role: '员工' });
  assert.equal(list.items.length, 1);
  assert.equal(list.counts.active, 1);
  assert.equal(list.items[0].operations, 0, '没有操作的案卷也要可见');

  const detail = service.getCaseDetail('CASE-NEW-1', { actor: 'demo', role: '员工' });
  assert.equal(detail.case.title, '新案卷');
  assert.equal(detail.summary.operations, 0);
  assert.equal(detail.case.status, 'active');
  assert.equal(detail.permissions.close, true, '没有待审批操作时可以结案');
  assert.ok(detail.audit.some((entry) => entry.kind === '新建案卷'), '建档写审计');

  assert.throws(
    () => service.createCase({ caseId: 'CASE-NEW-1' }, { actor: 'demo', role: '员工' }),
    /已存在/,
  );
  assert.throws(() => service.createCase({ caseId: '含 空格' }, { actor: 'demo', role: '员工' }), /caseId/);
  assert.throws(
    () => service.createCase({ caseId: 'CASE-BAD-LEVEL', level: '绝密' }, { actor: 'demo', role: '员工' }),
    /密级/,
  );
});

test('案卷实体：编辑字段、权限与归档只读', async (t) => {
  const service = setup(t);
  service.createCase({ caseId: 'CASE-EDIT-1', title: '旧名称' }, { actor: 'demo', role: '员工' });
  const updated = service.updateCase('CASE-EDIT-1', {
    title: '新名称',
    description: '描述',
    department: '合规部',
    level: '机密',
    tags: '标签A,标签B',
  }, { actor: 'demo', role: '员工' });
  assert.equal(updated.case.title, '新名称');
  assert.equal(updated.case.level, '机密');
  assert.deepEqual(updated.case.tags, ['标签A', '标签B']);

  assert.throws(
    () => service.updateCase('CASE-EDIT-1', { title: '越权修改' }, { actor: 'other', role: '员工' }),
    /只有案卷负责人/,
  );
  assert.throws(
    () => service.updateCase('CASE-EDIT-1', { owner: 'other' }, { actor: 'demo', role: '员工' }),
    /只有管理员/,
  );

  service.closeCase('CASE-EDIT-1', { note: '完成' }, { actor: 'demo', role: '员工' });
  service.archiveCase('CASE-EDIT-1', { actor: 'admin', role: '管理员' });
  assert.throws(
    () => service.updateCase('CASE-EDIT-1', { title: '归档后修改' }, { actor: 'admin', role: '管理员' }),
    /已归档/,
  );
  assert.throws(
    () => service.reopenCase('CASE-EDIT-1', { actor: 'admin', role: '管理员' }),
    /已归档/,
  );
  assert.throws(
    () => service.archiveCase('CASE-EDIT-1', { actor: 'demo', role: '员工' }),
    /只有管理员/,
  );
});

test('案卷生命周期：待审批不能结案，结案后命令拒绝，重开恢复', async (t) => {
  const service = setup(t);
  const run = await service.runCommand({
    ...sample(service), operator: 'demo', caseId: 'CASE-LIFE-1', caseTitle: '生命周期案卷',
  });
  const operation = run.operations[0];
  assert.equal(run.caseTitle, '生命周期案卷');

  assert.throws(
    () => service.closeCase('CASE-LIFE-1', {}, { actor: 'demo', role: '员工' }),
    /待审批或执行中/,
  );

  await finishOperation(service, operation);
  const closed = service.closeCase('CASE-LIFE-1', { note: '事项处理完毕' }, { actor: 'demo', role: '员工' });
  assert.equal(closed.case.status, 'closed');
  assert.equal(closed.case.closeNote, '事项处理完毕');

  // 已结案：同步与异步命令都在入口拒绝
  await assert.rejects(
    service.runCommand({ ...sample(service), operator: 'demo', caseId: 'CASE-LIFE-1' }),
    /已结案/,
  );
  assert.throws(
    () => service.startCommand({ ...sample(service), operator: 'demo', caseId: 'CASE-LIFE-1' }),
    /已结案/,
  );

  const reopened = service.reopenCase('CASE-LIFE-1', { actor: 'demo', role: '员工' });
  assert.equal(reopened.case.status, 'active');
  assert.equal(reopened.case.closedAt, null);
  const second = await service.runCommand({ ...sample(service), operator: 'demo', caseId: 'CASE-LIFE-1' });
  await finishOperation(service, second.operations[0]);

  service.closeCase('CASE-LIFE-1', {}, { actor: 'admin', role: '管理员' });
  const archived = service.archiveCase('CASE-LIFE-1', { actor: 'admin', role: '管理员' });
  assert.equal(archived.case.status, 'archived');
  await assert.rejects(
    service.runCommand({ ...sample(service), operator: 'demo', caseId: 'CASE-LIFE-1' }),
    /已归档/,
  );

  const detail = service.getCaseDetail('CASE-LIFE-1', { actor: 'admin', role: '管理员' });
  assert.equal(detail.case.status, 'archived');
  assert.ok(detail.audit.some((entry) => entry.kind === '案卷结案'));
  assert.ok(detail.audit.some((entry) => entry.kind === '案卷重开'));
  assert.ok(detail.audit.some((entry) => entry.kind === '案卷归档'));
});

test('案卷可见性：员工只看自己负责或含自己可见操作的案卷，管理员看全部', async (t) => {
  const service = setup(t);
  service.createCase({ caseId: 'CASE-VIS-OWN', title: '自己的案卷' }, { actor: 'demo', role: '员工' });
  service.createCase({ caseId: 'CASE-VIS-OTHER', title: '别人的案卷' }, { actor: 'other', role: '员工' });

  const own = service.listCases({ actor: 'demo', role: '员工' });
  assert.deepEqual(own.items.map((item) => item.id), ['CASE-VIS-OWN']);
  const all = service.listCases({ actor: 'admin', role: '管理员' });
  assert.equal(all.items.length, 2);
  assert.equal(all.counts.active, 2);

  assert.throws(
    () => service.getCaseDetail('CASE-VIS-OTHER', { actor: 'demo', role: '员工' }),
    /不存在或当前账号不可见/,
  );
});

test('命令携带新案卷编号时自动建档，title 以实体为准', async (t) => {
  const service = setup(t);
  await service.runCommand({
    ...sample(service), operator: 'demo', caseId: 'CASE-AUTO-1', caseTitle: '自动建档案卷',
  });
  const record = service.store.getCase('CASE-AUTO-1');
  assert.ok(record, '命令携带新编号自动建档');
  assert.equal(record.title, '自动建档案卷');
  assert.ok(service.audit.entries.some(
    (entry) => entry.kind === '新建案卷' && entry.detail?.auto === true,
  ), '自动建档写审计');

  // 已建档后命令只带编号：标题回落到实体标题
  const run = await service.runCommand({ ...sample(service), operator: 'demo', caseId: 'CASE-AUTO-1' });
  assert.equal(run.caseTitle, '自动建档案卷');
});

test('安全预检显示案卷状态但不建档', async (t) => {
  const service = setup(t);
  const preview = service.previewCommand({
    ...sample(service), operator: 'demo', caseId: 'CASE-PREVIEW-1', caseTitle: '预检案卷',
  });
  assert.equal(preview.case.id, 'CASE-PREVIEW-1');
  assert.equal(preview.case.status, 'new');
  assert.equal(service.store.getCase('CASE-PREVIEW-1'), null, '预检不建档');
});
