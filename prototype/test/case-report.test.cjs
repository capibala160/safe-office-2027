'use strict';
// 案卷报告（v0.66）：按 caseId 汇总可见操作与相关审计。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ConsoleService } = require('../src/console-service.cjs');
const { renderCaseReport, renderCaseReportHtml } = require('../src/case-report.cjs');

function setup(t) {
  const service = new ConsoleService({
    storeFile: ':memory:',
    operationTtlMs: 4 * 60 * 60 * 1000,
  });
  t.after(() => service.close());
  return service;
}

async function run(service, operator, caseId, caseTitle) {
  const sample = service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  return (await service.runCommand({ ...sample, operator, caseId, caseTitle })).operations[0];
}

test('案卷报告：汇总操作、状态与审计，员工只看到自己的操作', async (t) => {
  const service = setup(t);
  const own = await run(service, 'demo', 'CASE-RPT-1', '报告测试案卷');
  await run(service, 'demo', 'CASE-RPT-1', '报告测试案卷');
  await run(service, 'other', 'CASE-RPT-1', '报告测试案卷');
  await run(service, 'demo', 'CASE-OTHER', '另一个案卷');

  const report = service.getCaseReport('CASE-RPT-1', { actor: 'demo', role: '员工' });
  assert.equal(report.case.id, 'CASE-RPT-1');
  assert.equal(report.case.title, '报告测试案卷');
  assert.equal(report.summary.operations, 2, '员工只看到自己的两条');
  assert.equal(report.summary.counts.frozen, 2);
  assert.ok(report.operations.some((op) => op.operationId === own.operationId));
  assert.ok(report.audit.some((entry) => entry.kind === '导出案卷报告'), '导出动作写审计');

  const admin = service.getCaseReport('CASE-RPT-1', { actor: 'admin', role: '管理员' });
  assert.equal(admin.summary.operations, 3, '管理员看到全部三条');

  const exportCount = service.audit.entries.filter((entry) => entry.kind === '导出案卷报告').length;
  const detail = service.getCaseDetail('CASE-RPT-1', { actor: 'demo', role: '员工' });
  assert.equal(detail.summary.operations, 2);
  assert.equal(
    service.audit.entries.filter((entry) => entry.kind === '导出案卷报告').length,
    exportCount,
    '查看详情不应写导出审计',
  );
  service.getCaseReport('CASE-RPT-1', { actor: 'demo', role: '员工' });
  assert.equal(
    service.audit.entries.filter((entry) => entry.kind === '导出案卷报告').length,
    exportCount + 1,
    '导出才写审计',
  );

  const text = renderCaseReport(report);
  assert.match(text, /案卷报告：报告测试案卷/);
  assert.ok(text.includes(own.operationHash), '报告应包含操作哈希');
  assert.match(text, /不构成外部审计证明/);

  const html = renderCaseReportHtml({
    ...report,
    case: { id: 'CASE-X', title: '<script>alert(1)</script>' },
  });
  assert.match(html, /案卷报告/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, '标题必须转义');
  assert.ok(!html.includes('<script>alert(1)</script>'), '不得输出原始脚本');
  assert.ok(html.includes(own.operationHash.slice(0, 24)), '打印版包含操作哈希');
});

test('案卷报告：未知案卷 404，非法编号 400', async (t) => {
  const service = setup(t);
  await run(service, 'demo', 'CASE-OK', '有效案卷');
  assert.throws(() => service.getCaseReport('CASE-NONE', { actor: 'demo', role: '员工' }), /不存在|不可见/);
  assert.throws(() => service.getCaseReport('含 空格', { actor: 'demo', role: '员工' }), /caseId/);
});
