'use strict';
// 安全预检（v0.70）：执行前静态检查与策略解析，不产生操作。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ConsoleService } = require('../src/console-service.cjs');
const { normalizePolicy } = require('../src/approval-policy.cjs');

const USERS = {
  author: { role: '员工', disabled: false, department: '市场部', displayName: '张伟' },
  reviewer: { role: '管理员', disabled: false, department: '市场部' },
  second: { role: '管理员', disabled: false, department: '法务合规' },
  backup: { role: '管理员', disabled: false, department: '总经理办公室' },
};

const POLICY = normalizePolicy({
  id: 'POL-MKT-EXT', name: '市场部对外邮件', department: '市场部',
  levels: ['内部'], action: 'sendExternalEmail',
  approvers: ['reviewer', 'second'], mode: 'sequential',
  escalationApprover: 'backup', slaMinutes: 5, priority: 10,
});

function setup(t) {
  const service = new ConsoleService({
    storeFile: ':memory:',
    mailApprovers: ['reviewer', 'second'],
    mailApprovalMode: 'sequential',
    mailEscalationApprover: 'backup',
    mailApprovalSlaMs: 30 * 60 * 1000,
    approvalPolicies: [POLICY],
    operationTtlMs: 4 * 60 * 60 * 1000,
    mailUserInfo: (name) => USERS[name] || null,
  });
  t.after(() => service.close());
  return service;
}

function input(overrides = {}) {
  return {
    command: '把项目周例会纪要发给外部参会方 partner@partner-example.com',
    role: '员工',
    operator: 'author',
    tools: ['readDoc', 'sendExternalEmail'],
    documentIds: ['M2'],
    domains: ['partner-example.com'],
    ...overrides,
  };
}

test('安全预检：外发邮件命中策略、需要近场确认、不产生操作', (t) => {
  const service = setup(t);
  const preview = service.previewCommand(input());
  assert.equal(preview.previewOnly, true);
  assert.deepEqual(preview.mailImpact, {
    action: 'sendExternalEmail', addresses: ['partner@partner-example.com'], documentIds: ['M2'],
  });
  const amended = service.previewCommand(input({
    command: '改发 new@partner-example.com 和 NEW@partner-example.com',
    documentIds: ['M2', 'missing-doc'],
  }));
  assert.deepEqual(amended.mailImpact.addresses, ['new@partner-example.com']);
  assert.deepEqual(amended.mailImpact.documentIds, ['M2']);
  assert.equal(service.previewCommand(input({ tools: ['readDoc'] })).mailImpact, null);
  assert.equal(preview.approval.policyId, 'POL-MKT-EXT');
  assert.deepEqual(preview.approval.approvers, ['reviewer', 'second']);
  assert.equal(preview.approval.mode, 'sequential');
  assert.equal(preview.nearfieldRequired, true, 'sendExternalEmail 属高危动作');
  assert.equal(preview.gates.find((g) => g.key === 'gate4').status, 'confirm');
  assert.equal(preview.gates.find((g) => g.key === 'gate2').status, 'pass');
  assert.equal(preview.gates.find((g) => g.key === 'gate3').status, 'pass');
  assert.equal(preview.risk.verdict, 'confirm');
  assert.equal(service.store.listOperations().length, 0, '预检不得创建操作');
  assert.equal(service.runs.length, 0, '预检不得创建运行');
  assert.ok(service.audit.entries.some((entry) => entry.kind === '安全预检'));
});

test('安全预检：个人邮箱域名预计被闸3拦截', (t) => {
  const service = setup(t);
  const preview = service.previewCommand(input({ command: '把纪要发给 partner@qq.com' }));
  assert.equal(preview.personalDomains.includes('qq.com'), true);
  assert.equal(preview.gates.find((g) => g.key === 'gate3').status, 'block');
  assert.equal(preview.risk.verdict, 'blocked');
  assert.equal(service.store.listOperations().length, 0);
});

test('安全预检：越权工具与未授权域名进入风险因素', (t) => {
  const service = setup(t);
  const preview = service.previewCommand(input({
    tools: ['readDoc', 'notARealTool'],
    domains: [],
  }));
  assert.ok(preview.deniedTools.includes('notARealTool'));
  assert.equal(preview.gates.find((g) => g.key === 'gate2').status, 'block');
  assert.equal(preview.gates.find((g) => g.key === 'gate3').status, 'block');
  assert.equal(preview.risk.verdict, 'blocked');
  assert.ok(preview.risk.factors.some((factor) => factor.includes('越权工具')));
  assert.ok(preview.risk.factors.some((factor) => factor.includes('未授权外域')));
});
