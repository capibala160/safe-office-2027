'use strict';
// 审批策略（v0.63）：部门/密级解析、串行链、快照进操作哈希。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePolicy, resolvePolicy, policyHash, snapshotPolicy,
} = require('../src/approval-policy.cjs');
const { sealOperation, verifyOperation } = require('../src/operation.cjs');
const { ConsoleService } = require('../src/console-service.cjs');

const USERS = {
  author: { role: '员工', disabled: false, department: '市场部', displayName: '张伟' },
  finance: { role: '员工', disabled: false, department: '财务部', displayName: '李娜' },
  reviewer: { role: '管理员', disabled: false, department: '市场部' },
  second: { role: '管理员', disabled: false, department: '法务合规' },
  backup: { role: '管理员', disabled: false, department: '总经理办公室' },
};

const MARKET_POLICY = {
  id: 'POL-MKT-EXT',
  name: '市场部对外邮件',
  department: '市场部',
  levels: ['内部'],
  action: 'sendExternalEmail',
  approvers: ['reviewer', 'second'],
  mode: 'sequential',
  escalationApprover: 'backup',
  slaMinutes: 10,
  priority: 10,
};

function setup(t, policies = [normalizePolicy(MARKET_POLICY)]) {
  let clock = Date.parse('2026-12-02T10:00:00+08:00');
  const service = new ConsoleService({
    storeFile: ':memory:',
    now: () => clock,
    mailApprovers: ['reviewer', 'second'],
    mailApprovalMode: 'sequential',
    mailEscalationApprover: 'backup',
    mailApprovalSlaMs: 30 * 60 * 1000,
    approvalPolicies: policies,
    operationTtlMs: 4 * 60 * 60 * 1000,
    mailUserInfo: (name) => USERS[name] || null,
  });
  t.after(() => service.close());
  return { service, advance: (ms) => { clock += ms; } };
}

async function draft(service, operator = 'author') {
  const sample = service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const run = await service.runCommand({ ...sample, operator });
  return run.operations[0];
}

test('策略解析：部门/密级精确匹配优先于通配，priority 高者优先', () => {
  const policies = [
    normalizePolicy({ ...MARKET_POLICY, id: 'wild', department: '*', levels: ['*'], priority: 0 }),
    normalizePolicy(MARKET_POLICY),
    normalizePolicy({ ...MARKET_POLICY, id: 'low', priority: 1 }),
  ];
  const hit = resolvePolicy(policies, { department: '市场部', level: '内部', action: 'sendExternalEmail' });
  assert.equal(hit.id, 'POL-MKT-EXT', '同优先级下精确部门优先');
  const other = resolvePolicy(policies, { department: '财务部', level: '内部', action: 'sendExternalEmail' });
  assert.equal(other.id, 'wild', '财务部命中通配策略');
  const secret = resolvePolicy(policies, { department: '市场部', level: '机密', action: 'sendExternalEmail' });
  assert.equal(secret.id, 'wild', '密级不匹配时退回通配');
  assert.equal(resolvePolicy(policies, { department: '市场部', level: '内部', action: 'deleteDoc' }), null);
});

test('策略快照：链/模式变化会改变哈希', () => {
  const base = normalizePolicy(MARKET_POLICY);
  const changed = normalizePolicy({ ...MARKET_POLICY, approvers: ['reviewer', 'backup'] });
  assert.notEqual(policyHash(base), policyHash(changed));
  assert.deepEqual(snapshotPolicy(base).approvers, ['reviewer', 'second']);
});

test('操作哈希：policyId/policyHash 绑定后旧记录仍可校验', () => {
  const now = Date.now();
  const input = {
    taskId: 'T-1', action: 'sendExternalEmail', protocolAction: 1, tool: 'sendExternalEmail',
    recipient: 'partner@example.com', subject: '评审纪要', body: '最终正文',
    sourceDocIds: ['M2'], level: '内部',
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
    planHash: 'plan-1',
  };
  const plain = sealOperation(input);
  const policy = normalizePolicy(MARKET_POLICY);
  const bound = sealOperation({ ...input, policyId: policy.id, policyHash: policyHash(policy) });
  assert.notEqual(plain.operationHash, bound.operationHash);
  assert.equal(verifyOperation(plain).ok, true, '旧记录不带策略字段仍可校验');
  assert.equal(verifyOperation(bound).ok, true);
  assert.equal(bound.policyId, 'POL-MKT-EXT');
});

test('审批链：市场部邮件命中策略并按时序流转', async (t) => {
  const policy = normalizePolicy(MARKET_POLICY);
  const { service } = setup(t, [policy]);
  const op = await draft(service);
  assert.equal(op.policyId, policy.id, '冻结时策略 ID 进入操作记录');
  assert.equal(op.policyHash, policyHash(policy), '冻结时策略快照进入操作哈希');
  const view = service.getOperation(op.operationId, { actor: 'author', role: '员工' }).operation;
  assert.equal(view.mailApproval.policyId, policy.id);
  assert.equal(view.mailApproval.policyName, '市场部对外邮件');
  assert.deepEqual(view.mailApproval.required, ['reviewer', 'second']);
  assert.equal(view.mailApproval.mode, 'sequential');
  assert.equal(view.mailApproval.slaMinutes, 10);

  const hash = service.store.getOperation(op.operationId).operationHash;
  await assert.rejects(
    service.approveEnterpriseMail(op.operationId, { actor: 'second', role: '管理员', operationHash: hash }),
    /尚未轮到/,
  );
  const first = await service.approveEnterpriseMail(op.operationId, {
    actor: 'reviewer', role: '管理员', operationHash: hash,
  });
  assert.equal(first.pending, true);
  assert.equal(first.operation.mailApproval.currentApprover, 'second');
  const sent = await service.approveEnterpriseMail(op.operationId, {
    actor: 'second', role: '管理员', operationHash: hash,
  });
  assert.equal(sent.send.state, 'sent');
});

test('策略快照冻结后不受策略文件改动影响', async (t) => {
  const policy = normalizePolicy(MARKET_POLICY);
  const { service } = setup(t, [policy]);
  const op = await draft(service);
  service.approvalPolicies[0].approvers = ['backup'];
  const view = service.getOperation(op.operationId, { actor: 'reviewer', role: '管理员' }).operation;
  assert.deepEqual(view.mailApproval.required, ['reviewer', 'second'], '已冻结记录保留原链');
});

test('策略不匹配时回退环境变量链', async (t) => {
  const { service } = setup(t, [normalizePolicy(MARKET_POLICY)]);
  const op = await draft(service, 'finance');
  assert.equal(op.policyId, 'env-default');
  const view = service.getOperation(op.operationId, { actor: 'finance', role: '员工' }).operation;
  assert.equal(view.mailApproval.policyName, '默认审批链');
  assert.deepEqual(view.mailApproval.required, ['reviewer', 'second']);
});
