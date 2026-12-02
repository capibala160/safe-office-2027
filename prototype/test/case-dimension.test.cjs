'use strict';
// 案卷维度（v0.63）：命令携带案卷、运行/操作视图展示、列表按案卷筛选。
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

test('案卷：命令携带 caseId/caseTitle，操作与运行可见', async (t) => {
  const service = setup(t);
  const sample = service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const run = await service.runCommand({
    ...sample,
    operator: 'demo',
    caseId: 'CASE-2026-001',
    caseTitle: '华西项目周例会',
  });
  assert.equal(run.caseId, 'CASE-2026-001');
  assert.equal(run.caseTitle, '华西项目周例会');
  const operation = run.operations[0];
  assert.equal(operation.caseId, 'CASE-2026-001');
  assert.equal(operation.caseTitle, '华西项目周例会');

  const detail = service.getOperation(operation.operationId, { actor: 'demo', role: '员工' });
  assert.equal(detail.operation.caseId, 'CASE-2026-001');
  assert.equal(detail.meta.caseTitle, '华西项目周例会');
});

test('案卷：操作列表按 caseId 过滤，非法编号拒绝', async (t) => {
  const service = setup(t);
  const sample = service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  await service.runCommand({ ...sample, operator: 'demo', caseId: 'CASE-A', caseTitle: 'A 案卷' });
  await service.runCommand({ ...sample, operator: 'demo', caseId: 'CASE-B', caseTitle: 'B 案卷' });

  assert.equal(service.listOperations({ caseId: 'CASE-A' }).items.length, 1);
  assert.equal(service.listOperations({ caseId: 'CASE-B' }).items.length, 1);
  assert.equal(service.listOperations({ caseId: 'CASE-NONE' }).items.length, 0);
  assert.equal(service.listOperations().items.length, 2);

  await assert.rejects(
    service.runCommand({ ...sample, operator: 'demo', caseId: '含 空格' }),
    /caseId/,
  );
});
