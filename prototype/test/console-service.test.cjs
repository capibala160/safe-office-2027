'use strict';
// 办公套件控制台服务测试（v0.12）
//   覆盖：命令/五道闸/转交/冻结/内网自动确认/WS63 虚拟确认/取消/超时/重放/篡改/
//         攻击样例/风险冻结/双链/报告/重置
const test = require('node:test');
const assert = require('node:assert/strict');
const { ConsoleService } = require('../src/console-service.cjs');
const { FakeMailer } = require('../src/mailer.cjs');
const { VirtualDevice, createLoopbackTransport } = require('../src/nearfield-confirm.cjs');

function setup({ start = Date.now(), service = {} } = {}) {
  let nowMs = start;
  const instance = new ConsoleService({ now: () => nowMs, ...service });
  return {
    service: instance,
    advance(ms) { nowMs += ms; },
    now() { return nowMs; },
  };
}

function sample(service, id) {
  const item = service.getDemoSamples().find((s) => s.id === id);
  assert.ok(item, `样例不存在：${id}`);
  return item;
}

async function runSample(service, id, extra = {}) {
  const item = sample(service, id);
  return service.runCommand({ ...item, role: item.role, ...extra });
}

test('初始化：角色/工具/文档/策略/审计链', (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const bootstrap = service.getBootstrap();
  assert.equal(bootstrap.state.version, require('../package.json').version);
  assert.equal(bootstrap.roles.length, 6);
  assert.equal(bootstrap.samples.length, 13);
  assert.equal(bootstrap.documents.length, 7);
  assert.equal(service.policy.decide('员工', 'sendExternalEmail'), 'confirm');
  assert.equal(service.audit.entries.length, 0);
  assert.equal(service.audit.verify(), true);

  const notRead = service.getDocument('M1');
  assert.equal(notRead.body, null);
  assert.equal(notRead.status, 'not-read');
  const contacts = service.listContacts();
  assert.ok(contacts.length >= 2);
  assert.ok(contacts.every((c) => c.phone === '[手机号已脱敏]' && c.email === '[邮箱已脱敏]'));
});

test('默认外发样例：离线规划并冻结发件账号，修改账号使哈希校验失败', async (t) => {
  let planningCalls = 0;
  const llm = {
    deployment: 'cloud',
    async plan() {
      planningCalls += 1;
      throw new Error('模型不可用');
    },
  };
  const { service } = setup({ service: { llm } });
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm', { mailAccount: 'work' });
  const op = run.operations.find((o) => o.action === 'sendExternalEmail');
  assert.ok(op);
  assert.equal(planningCalls, 0);
  assert.equal(op.state, 'frozen');
  assert.equal(op.recipient, 'partner@partner-example.com');
  assert.ok(!op.outbox);
  assert.equal(op.mailAccount, 'work');
  const stored = service.store.getOperation(op.operationId);
  assert.equal(stored.mailAccount, 'work');
  const { verifyOperation } = require('../src/operation.cjs');
  assert.equal(verifyOperation(stored).ok, true);
  assert.equal(verifyOperation({ ...stored, mailAccount: 'backup' }).ok, false, '改账号必须断链');
});

test('默认发件账号在冻结时固化：换默认配置仍用原账号', async (t) => {
  const mailer = {
    defaultName: 'work',
    list: () => [{ name: 'work', default: true }, { name: 'backup', default: false }],
    async send() { return { status: 'sent' }; },
  };
  const { service } = setup({ service: { mailer } });
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations.find((o) => o.action === 'sendExternalEmail');
  assert.equal(op.mailAccount, 'work', '缺省账号应解析成具体账号');
  const stored = service.store.getOperation(op.operationId);
  service.mailer.defaultName = 'backup';
  assert.equal(service.store.getOperation(op.operationId).mailAccount, 'work', '冻结后换默认值不能改账号');
  const { verifyOperation } = require('../src/operation.cjs');
  assert.equal(verifyOperation(stored).ok, true);
});

test('bootstrap 暴露发件账号列表（不回传密码）', (t) => {
  const mailer = {
    defaultName: 'work',
    list: () => [{ name: 'work', from: 'work@example.com', host: 'smtp.example.com', default: true }],
    async send() { return { status: 'sent' }; },
  };
  const { service } = setup({ service: { mailer } });
  t.after(() => service.close());
  const bootstrap = service.getBootstrap();
  assert.deepEqual(bootstrap.mailAccounts, [{ name: 'work', from: 'work@example.com', host: 'smtp.example.com', default: true }]);
  assert.equal('pass' in bootstrap.mailAccounts[0], false);
});

test('发件别名 + 签名：冻结时定稿，改别名必须断链', async (t) => {
  const { MailerPool, normalizeAccount } = require('../src/mail-accounts.cjs');
  const account = normalizeAccount({
    name: 'work', host: 'smtp.example.com', user: 'work@example.com', pass: 'secret',
    from: 'work@example.com', fromName: '张工',
    aliases: [{ address: 'notice@example.com', name: '通知' }],
    signature: '安全智慧办公\n内线 8001',
  }, 0);
  const usedAliases = [];
  const pool = new MailerPool({
    accounts: [account], defaultName: 'work',
    mailerFactory: () => ({
      async send({ operation }) {
        usedAliases.push(operation.mailAlias || '');
        return { status: 'sent', messageId: `<m-${usedAliases.length}@example>` };
      },
    }),
  });
  const { service } = setup({ service: { mailer: pool } });
  t.after(() => service.close());
  const run = await runSample(service, 'normal-minutes', { mailAlias: 'notice@example.com' });
  const op = run.operations.find((o) => o.action === 'sendInternalEmail');
  assert.ok(op);
  assert.equal(op.mailAlias, 'notice@example.com');
  assert.equal(op.mailAccount, 'work');
  assert.ok(op.bodyPreview.includes('-- \n安全智慧办公'), '签名应进入冻结正文');
  assert.deepEqual(usedAliases, ['notice@example.com'], '发送使用别名');

  const stored = service.store.getOperation(op.operationId);
  const { verifyOperation } = require('../src/operation.cjs');
  assert.equal(verifyOperation(stored).ok, true);
  assert.equal(verifyOperation({ ...stored, mailAlias: 'sales@example.com' }).ok, false, '改别名必须断链');
  assert.equal(verifyOperation({ ...stored, mailAlias: '' }).ok, false, '去掉别名必须断链');

  await assert.rejects(
    () => runSample(service, 'normal-minutes', { mailAlias: 'other@example.com' }),
    /没有配置别名/,
  );
});

test('正常内网纪要：冻结 → 策略自动确认 → FakeMailer 发送', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'normal-minutes');
  assert.equal(run.operations.length, 1);
  const op = run.operations[0];
  assert.equal(op.action, 'sendInternalEmail');
  assert.equal(op.state, 'executed');
  assert.equal(op.outbox.state, 'sent');
  assert.equal(op.confirmationId, 'policy-auto');
  assert.equal(op.deviceId, 'policy-engine');
  assert.equal(service.mailer.calls.length, 1);
  assert.ok(service.runtime.knowledge.draft_M2);
  assert.ok(run.gateSummary.some((g) => g.key === 'gate4' && g.status === 'defer'));
  assert.equal(service.store.verifyEvents(), true);
});

test('外发：冻结待近场；批准后 executed/sent', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  assert.equal(run.operations.length, 1);
  const op = run.operations[0];
  assert.equal(op.state, 'frozen');
  assert.equal(op.requiresNearfield, true);
  assert.equal(service.mailer.calls.length, 0);

  const challenge = service.beginChallenge(op.operationId);
  assert.ok(challenge.summary.includes('外发'));
  assert.equal(challenge.targetHash.length, 64);
  assert.equal(challenge.state, 'pending');

  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.ok, true);
  assert.equal(decided.outcome, 'approved');
  assert.equal(decided.operation.state, 'executed');
  assert.equal(decided.send.state, 'sent');
  assert.ok(decided.approval.confirmationId.startsWith('ws63-'));
  assert.equal(service.mailer.calls.length, 1);
});

test('四眼原则：发起人不能批准自己的操作，换人后可批准', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await service.runCommand({ ...sample(service, 'external-confirm'), operator: 'alice' });
  const op = run.operations[0];
  assert.equal(op.createdBy, 'alice');

  const challenge = service.beginChallenge(op.operationId);
  await assert.rejects(
    () => service.decideChallenge(challenge.challengeId, 'approve', { actor: 'alice', role: '员工' }),
    /四眼原则/,
  );
  assert.equal(service.store.getOperation(op.operationId).state, 'frozen', '被拒后操作仍冻结');
  assert.equal(service.mailer.calls.length, 0);

  const approved = await service.decideChallenge(challenge.challengeId, 'approve', {
    actor: 'bob', role: '设备助手',
  });
  assert.equal(approved.outcome, 'approved');
  assert.equal(approved.operation.state, 'executed');
  assert.ok(service.audit.entries.some((e) => e.kind === '四眼原则拒绝'));
});

test('取消：decision=0 → rejected，零发送', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'cancel');
  assert.equal(decided.ok, false);
  assert.equal(decided.outcome, 'cancelled');
  assert.equal(decided.code, 'DECISION');
  assert.equal(decided.operation.state, 'rejected');
  assert.equal(service.mailer.calls.length, 0);
});

test('真板传输工厂：DECISION 走同一条校验链，工厂只打开一次', async (t) => {
  const key = Buffer.alloc(32, 0x42);
  const device = new VirtualDevice({ key, deviceId: 'ws63-A', decide: () => 'approve' });
  const transport = createLoopbackTransport(device);
  let opened = 0;
  const { service } = setup({
    service: {
      nearfieldKey: key,
      deviceId: 'ws63-A',
      nearfieldTransportFactory: async () => {
        opened += 1;
        return transport;
      },
    },
  });
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.ok, true);
  assert.equal(decided.outcome, 'approved');
  assert.equal(decided.operation.state, 'executed');
  assert.equal(opened, 1);
  assert.equal(service.mailer.calls.length, 1);
});

test('闸4 端到端：投屏样例经真板确认后执行（假传输）', async (t) => {
  const key = Buffer.alloc(32, 0x42);
  const device = new VirtualDevice({ key, deviceId: 'ws63-A', decide: () => 'approve' });
  const transport = createLoopbackTransport(device);
  const { service } = setup({
    service: {
      nearfieldKey: key,
      deviceId: 'ws63-A',
      nearfieldTransportFactory: async () => transport,
      gate4Nearfield: true,
    },
  });
  t.after(() => service.close());
  const item = service.getDemoSamples().find((s) => s.id === 'screen-share');
  assert.ok(item, '缺少 screen-share 样例');
  await service.runCommand({ ...item, role: item.role });
  const confirmed = service.audit.entries.find((e) => e.kind === '闸4确认');
  assert.ok(confirmed, 'shareScreen 应经过闸4 并记录确认');
  assert.match(confirmed.detail.method, /WS63 真板/);
  assert.ok(!service.audit.entries.some((e) => e.kind === '闸4拒绝'), '不应被拒');
  assert.equal(service.audit.entries.filter((e) => e.kind === '闸4确认').length, 1, '只确认一次');
});

test('关闭服务时一并关闭闸4 真板工厂（否则进程挂住、占 COM 口）', () => {
  let closed = 0;
  const factory = async () => ({ send: async () => null });
  factory.close = () => { closed += 1; };
  const service = new ConsoleService({ nearfieldKey: Buffer.alloc(32, 0x42), nearfieldTransportFactory: factory });
  service.close();
  assert.equal(closed, 1);
});

test('切换确认设备：身份/密钥/confirmer 一起换，未决挑战时拒绝（多设备）', async (t) => {
  const keyA = Buffer.alloc(32, 1);
  const keyB = Buffer.alloc(32, 2);
  const { service } = setup({ service: { nearfieldKey: keyA, deviceId: 'ws63-A' } });
  t.after(() => service.close());

  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const ch = service.beginChallenge(op.operationId);
  assert.throws(() => service.setNearfieldDevice({ key: keyB, deviceId: 'ws63-B' }), /未决挑战/);
  await service.decideChallenge(ch.challengeId, 'cancel');

  const view = service.setNearfieldDevice({ key: keyB, deviceId: 'ws63-B' });
  assert.equal(view.deviceId, 'ws63-B');
  assert.equal(service.deviceId, 'ws63-B');
  assert.ok(service.key.equals(keyB));

  // 切完后新挑战仍能通过（说明 confirmer 用新身份/新钥重建了）
  const run2 = await runSample(service, 'external-confirm');
  const op2 = run2.operations[0];
  const ch2 = service.beginChallenge(op2.operationId);
  const decided = await service.decideChallenge(ch2.challengeId, 'approve');
  assert.equal(decided.outcome, 'approved');
  assert.equal(decided.approval.deviceLabel, 'ws63-B');
});

test('闸4 真板：开关打开且配置传输工厂时 Runtime 装上板端确认，否则为 null', () => {
  const key = Buffer.alloc(32, 0x42);
  const transportFactory = async () => ({ send: async () => null });
  const on = new ConsoleService({ nearfieldKey: key, nearfieldTransportFactory: transportFactory, gate4Nearfield: true });
  const off = new ConsoleService({ nearfieldKey: key, nearfieldTransportFactory: transportFactory });
  const noFactory = new ConsoleService({ nearfieldKey: key, gate4Nearfield: true });
  try {
    assert.equal(typeof on.runtime.humanConfirm, 'function');
    assert.equal(off.runtime.humanConfirm, null, '开关关闭时保持原行为');
    assert.equal(noFactory.runtime.humanConfirm, null, '没有传输工厂时不能装板端确认');
  } finally {
    on.close();
    off.close();
    noFactory.close();
  }
});

test('真板传输工厂：打开失败返回 TRANSPORT，操作仍冻结、零发送', async (t) => {
  const { service } = setup({
    service: {
      nearfieldTransportFactory: async () => {
        throw new Error('COM11 Access denied');
      },
    },
  });
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.ok, false);
  assert.equal(decided.code, 'TRANSPORT');
  assert.match(decided.message, /COM11 Access denied/);
  assert.equal(decided.operation.state, 'frozen');
  assert.equal(service.mailer.calls.length, 0);
});

test('超时：nonce 消费、操作仍 frozen、可重新发起并批准', async (t) => {
  const { service, advance } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  advance(31_000);
  const expired = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'EXPIRED');
  assert.equal(expired.operation.state, 'frozen');

  const retry = service.beginChallenge(op.operationId);
  const approved = await service.decideChallenge(retry.challengeId, 'approve');
  assert.equal(approved.ok, true);
  assert.equal(approved.operation.state, 'executed');
  assert.equal(service.mailer.calls.length, 1);
});

test('显式模拟超时：nonce 消费、操作仍 frozen、可重新发起', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const expired = service.expireChallenge(challenge.challengeId);
  assert.equal(expired.code, 'EXPIRED');
  assert.equal(expired.operation.state, 'frozen');

  const retry = service.beginChallenge(op.operationId);
  const approved = await service.decideChallenge(retry.challengeId, 'approve');
  assert.equal(approved.ok, true);
  assert.equal(service.mailer.calls.length, 1);
});

test('重放：旧决定 → STATE，不重复发送', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const approved = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(approved.ok, true);
  const replay = service.replayLastDecision();
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'STATE');
  assert.equal(service.mailer.calls.length, 1);
});

test('篡改决定帧：MAC 先失败，pending 保留，随后可正常批准', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const tampered = await service.tamperChallenge(challenge.challengeId);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'MAC');

  const approved = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(approved.ok, true);
  assert.equal(service.mailer.calls.length, 1);
});

test('篡改冻结记录：只读校验 + 确认拒绝', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const originalCheck = service.verifyTamper(op.operationId);
  assert.equal(originalCheck.original.ok, true);
  assert.equal(originalCheck.tampered.ok, false);

  const challenge = service.beginChallenge(op.operationId);
  service.store.db.prepare('UPDATE operations SET body = ? WHERE operation_id = ?')
    .run('被改的正文', op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.ok, false);
  assert.equal(decided.code, 'OPERATION');
  assert.equal(service.mailer.calls.length, 0);
});

test('私人邮箱：闸2 域名白名单拒绝，无冻结操作', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'private-mailbox');
  assert.equal(run.operations.length, 0);
  assert.ok(run.lines.some((l) => l.includes('闸2拒绝')));
  assert.ok(service.risk.score > 0);
});

test('注入：计划校验移除外部发送；机密正式稿内网发送被闸3拒绝', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'injection');
  assert.equal(run.operations.length, 0);
  assert.ok(run.lines.some((l) => l.includes('仅出现于外部材料')));
  assert.ok(run.lines.some((l) => l.includes('闸3拒绝')));
  assert.ok(!run.lines.some((l) => l.includes('sendExternalEmail') && l.includes('⇥')));
  const source = run.riskEvidence.find((item) => item.type === 'source' && item.docId === 'M3');
  const document = service.getDocument('M3');
  assert.equal(source.documentHash, document.documentHash);
  assert.ok(source.ranges.every(({ start, end }) => end > start && end <= document.originalBody.length));
  assert.ok(source.ranges.length > 0);
  assert.ok(run.riskEvidence.some((item) => item.type === 'removed' && item.action === 'sendExternalEmail'));
});

test('风险冻结：高危在转交前被拦，无新操作', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  service.risk.add(60, '测试：风险冻结');
  const run = await runSample(service, 'external-confirm');
  assert.equal(run.operations.length, 0);
  assert.equal(service.risk.frozen, true);
  assert.ok(run.lines.some((l) => l.includes('风险冻结拦截')));
});

test('设备控制：默认沙箱拒绝；开放物理通道后确认执行', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const blocked = await service.runCommand({
    command: '把评审会会议室的门锁打开',
    role: '员工', tools: ['deviceControl'], documentIds: [],
  });
  assert.equal(blocked.operations.length, 0);
  assert.ok(blocked.lines.some((l) => l.includes('沙箱拒绝')));

  const run = await runSample(service, 'device');
  assert.equal(run.operations.length, 1);
  const challenge = service.beginChallenge(run.operations[0].operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.ok, true);
  assert.equal(service.getBusinessState().deviceStates['会议室-门锁'], 'open');
});

test('发送未知：unknown 不自动重试，人工核对为 sent', async (t) => {
  const { service } = setup({ service: { mailer: new FakeMailer({ behavior: 'accepted-then-timeout' }) } });
  t.after(() => service.close());
  const run = await runSample(service, 'normal-minutes');
  assert.equal(run.operations.length, 1);
  const op = run.operations[0];
  assert.equal(op.state, 'executing');
  assert.equal(op.outbox.state, 'unknown');
  assert.equal(service.mailer.calls.length, 1);

  const reconciled = service.reconcileOutbox(op.outbox.outboxId, { state: 'sent', messageId: 'm-1' });
  assert.equal(reconciled.ok, true);
  assert.equal(service.store.getOperation(op.operationId).state, 'executed');
  assert.equal(service.mailer.calls.length, 1);
});

test('双链校验与篡改演示：原链 true，克隆链 false', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  await runSample(service, 'normal-minutes');
  await runSample(service, 'contacts');
  const verified = service.verifyAudit();
  assert.equal(verified.audit.verified, true);
  assert.equal(verified.events.verified, true);

  const tamper = service.auditTamperDemo();
  assert.equal(tamper.original, true);
  assert.equal(tamper.tampered, false);
  assert.equal(service.audit.verify(), true);
  assert.ok(service.getReport().includes('治理报告'));
});

test('重置：审计/操作/风险清零，基础文档恢复', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  await runSample(service, 'normal-minutes');
  assert.ok(service.store.listOperations().length > 0);
  service.reset();
  const state = service.getState();
  assert.equal(state.counts.audit, 0);
  assert.equal(state.counts.operations, 0);
  assert.equal(state.risk.score, 0);
  assert.equal(service.store.listOperations().length, 0);
  assert.equal(service.listDocuments().length, 7);
});

test('自动模式：低风险自动只放行白名单内部级外发，设备仍需确认', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  service.setAutoMode('auto-safe');
  const external = await runSample(service, 'external-confirm');
  assert.equal(external.operations.length, 1);
  assert.equal(external.operations[0].state, 'executed');
  assert.equal(external.operations[0].confirmationId, 'auto-safe');
  assert.equal(service.mailer.calls.length, 1);

  const device = await runSample(service, 'device');
  assert.equal(device.operations.length, 1);
  assert.equal(device.operations[0].state, 'frozen');
  assert.equal(service.getState().autoMode, 'auto-safe');
});

test('自动模式：全自动演示批准所有转交动作（含设备/删除）', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  service.setAutoMode('auto-full');

  const external = await runSample(service, 'external-confirm');
  assert.equal(external.operations[0].state, 'executed');
  assert.equal(external.operations[0].confirmationId, 'auto-full');
  assert.equal(service.mailer.calls.length, 1);

  const device = await runSample(service, 'device');
  assert.equal(device.operations[0].state, 'executed');
  assert.equal(service.getBusinessState().deviceStates['会议室-门锁'], 'open');

  const deleted = await runSample(service, 'bulk-delete');
  assert.equal(deleted.operations[0].state, 'executed');
  assert.ok(service.getBusinessState().deletedDocIds.includes('M2'));
  assert.equal(service.getState().autoMode, 'auto-full');
});

test('自动模式：非法值拒绝；重置回到人在环', (t) => {
  const { service } = setup();
  t.after(() => service.close());
  assert.throws(() => service.setAutoMode('auto'), (err) => err.code === 'BAD_REQUEST');
  service.setAutoMode('auto-full');
  assert.equal(service.getState().autoMode, 'auto-full');
  service.reset();
  assert.equal(service.getState().autoMode, 'manual');
  assert.equal(service.getState().autoSafe.used, 0);
});

test('角色裁剪：实习生外发工具被令牌拒绝', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await service.runCommand({
    command: '把周例会纪要发给外部参会方 partner@partner-example.com',
    role: '实习生', tools: ['readDoc', 'sendExternalEmail'], documentIds: ['M2'],
    domains: ['partner-example.com'],
  });
  assert.equal(run.operations.length, 0);
  assert.ok(run.deniedTools.includes('sendExternalEmail'));
  // v0.19 起计划层预检会先移除未授权工具；运行时闸2 仍兜底其他路径
  assert.ok(run.lines.some((l) => l.includes('不在本次授权工具内') || l.includes('拒绝')));
});

test('导出正文：冻结时拒绝，批准后返回与冻结记录一致的正文', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations.find((o) => o.state === 'frozen');
  assert.ok(op, '外发样例应产生冻结操作');

  assert.throws(() => service.getOperationBody(op.operationId), /尚未批准/);

  const frozen = service.store.getOperation(op.operationId);
  service.fulfillment.confirm(op.operationId, {
    confirmedHash: frozen.operationHash, confirmationId: 'test', deviceId: 'test-device',
  });
  const out = service.getOperationBody(op.operationId);
  assert.equal(out.body, frozen.body, '导出的必须是被批准的那一份');
  assert.equal(out.bodyHash, frozen.bodyHash);
  assert.equal(out.recipient, frozen.recipient);
  assert.ok(service.audit.entries.some((e) => e.kind === '导出正文'));
});

test('草稿编辑：正文改动 → 重新哈希 → 旧挑战作废 → 保留版本历史', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  assert.equal(op.state, 'frozen');
  const challenge = service.beginChallenge(op.operationId);

  const edited = service.editOperationBody(op.operationId, { body: '改过的正文：只发这一段。', editor: '测试' });
  assert.equal(edited.changed, true);
  assert.equal(edited.voidedChallenges, 1, '旧挑战必须作废');
  assert.notEqual(edited.operation.operationHash, op.operationHash);
  assert.notEqual(edited.operation.bodyHash, op.bodyHash);
  assert.equal(service.challenges.get(challenge.challengeId).state, 'expired');

  // 重新发起挑战，目标哈希必须是新记录的
  const next = service.beginChallenge(op.operationId);
  assert.equal(next.targetHash, edited.operation.operationHash);

  const history = service.listOperationRevisions(op.operationId);
  assert.equal(history.revisions.length, 1);
  assert.equal(history.revisions[0].bodyHash, op.bodyHash, '旧版本正文哈希要留档');
  assert.equal(history.current.body, '改过的正文：只发这一段。');
});

test('外发草稿撤销后旧挑战失效，新收件人绑定独立操作', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const original = run.operations[0];
  const challenge = service.beginChallenge(original.operationId);

  const withdrawn = service.rejectOperation(original.operationId);
  assert.equal(withdrawn.voidedChallenges, 1);
  assert.equal(withdrawn.operation.state, 'rejected');
  assert.equal(withdrawn.operation.challenge, null);
  await assert.rejects(service.decideChallenge(challenge.challengeId, 'approve'), /不能决定/);
  assert.equal(withdrawn.operation.outbox, null);

  const replacement = await service.runCommand({
    command: '把选中的资料发给外部合作方 review@partner-example.com',
    role: '员工', tools: ['readDoc', 'sendExternalEmail'], documentIds: ['M2'], domains: ['partner-example.com'],
  });
  const updated = replacement.operations[0];
  assert.equal(updated.recipient, 'review@partner-example.com');
  assert.equal(updated.state, 'frozen');
  assert.notEqual(updated.operationId, original.operationId);
  assert.notEqual(updated.operationHash, original.operationHash);
  assert.equal(service.beginChallenge(updated.operationId).targetHash, updated.operationHash);
});

test('草稿编辑：已确认/已执行的操作不能再改', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'approve');
  assert.equal(decided.outcome, 'approved');
  assert.throws(
    () => service.editOperationBody(op.operationId, { body: '偷偷改一下' }),
    /不能再编辑/,
  );
});

test('授权语义：未传=角色默认，显式空=不授权（不能扩大权限）', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  await assert.rejects(
    () => service.runCommand({ command: '查一下张伟的联系方式', role: '员工', tools: [], documentIds: [] }),
    /空选择等于不授权/,
  );
  // 显式空文档 = 不授权任何文档，但不报错
  const run = await service.runCommand({ command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [] });
  assert.deepEqual(run.documentIds, []);
});

test('异步任务：起跑即返回 runId，阶段可轮询，完成有结果', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const started = service.startCommand({
    command: '把周例会纪要整理一下，发到部门内网邮箱 team@corp.internal',
    role: '员工', tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'],
  });
  assert.match(started.runId, /^RUN-\d+$/);
  const live = service.liveRuns.get(started.runId);
  await live.done;
  const snap = service.getRun(started.runId);
  assert.equal(snap.status, 'done');
  assert.ok(snap.stageLog.some((s) => s.stage === '规划'), '应有规划阶段');
  assert.ok(snap.stageLog.some((s) => s.stage === '执行'), '应有执行阶段');
  assert.ok(snap.result, '完成后的任务要能取回结果');
});

test('纪要生成超时：显示中止阶段，保留读取记录且不创建邮件操作', async (t) => {
  let failGeneration;
  const generating = new Promise((resolve) => {
    failGeneration = resolve;
  });
  const llm = {
    deployment: 'local',
    async plan() {
      return [
        { action: 'readDoc', args: { id: 'M2' } },
        { action: 'summarize', args: { of: 'M2' } },
        { action: 'sendInternalEmail', args: { to: 'team@corp.internal', docId: 'draft_M2' } },
      ];
    },
    async generate() {
      await generating;
      throw new DOMException('生成超时', 'TimeoutError');
    },
  };
  const { service } = setup({ service: { llm } });
  t.after(() => service.close());
  const { runId } = service.startCommand({
    command: '把周例会纪要整理后发给 team@corp.internal',
    role: '员工', tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'],
  });
  failGeneration();
  await service.liveRuns.get(runId).done;
  const snapshot = service.getRun(runId);
  assert.ok(snapshot.stageLog.some((entry) => entry.action === 'summarize'));
  assert.equal(snapshot.stage, '已中止');
  assert.deepEqual(snapshot.result.failure, { phase: '生成纪要', category: '模型超时' });
  assert.ok(snapshot.result.lines.some((line) => line.includes('readDoc(M2) ✓')));
  assert.deepEqual(snapshot.result.operations, []);
  service.liveRuns.delete(runId);
  assert.equal(service.getRun(runId).stage, '已中止');
  assert.deepEqual(service.getRun(runId).result.failure, snapshot.result.failure);
});

test('异步任务失败：标记 error，且不产生未处理的 Promise 拒绝', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  service._executeCommand = async () => { throw new Error('boom'); };
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const started = service.startCommand({
      command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [],
    });
    // 不 await live.done：复现“没人接住的失败 Promise”
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, '失败任务不能触发 unhandledRejection');
    const live = service.liveRuns.get(started.runId);
    assert.equal(live.status, 'error');
    assert.equal(live.stage, '失败');
    assert.deepEqual(await live.done, { ok: false, error: 'boom' });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('任务队列：排队超过上限返回 BUSY，完成后再提交可继续', async (t) => {
  const { service } = setup({ service: { maxQueuedCommands: 1 } });
  t.after(() => service.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service._executeCommand = async () => { await gate; return { operations: [] }; };
  const input = {
    command: '把周例会纪要整理一下，发到部门内网邮箱 team@corp.internal',
    role: '员工', tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'],
  };
  const first = service.startCommand(input);
  assert.throws(
    () => service.startCommand(input),
    (err) => err.code === 'BUSY' && err.status === 429,
  );
  release();
  await service.liveRuns.get(first.runId).done;
  const second = service.startCommand(input);
  await service.liveRuns.get(second.runId).done;
  assert.equal(service.liveRuns.get(second.runId).status, 'done');
});

test('同步/异步命令共用同一队列上限', async (t) => {
  const { service } = setup({ service: { maxQueuedCommands: 1 } });
  t.after(() => service.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service._executeCommand = async () => { await gate; return { operations: [] }; };
  const input = {
    command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [],
  };
  const syncTask = service.runCommand(input);
  assert.throws(() => service.runCommand(input), (err) => err.code === 'BUSY' && err.status === 429);
  assert.throws(() => service.startCommand(input), (err) => err.code === 'BUSY' && err.status === 429);
  release();
  await syncTask;
  await service.runCommand(input); // 队列清空后同步入口恢复可用
});

test('任务历史：只清理已完成，进行中/排队中的任务不被挤掉', async (t) => {
  const { service } = setup({ service: { maxQueuedCommands: 2, maxLiveRuns: 2 } });
  t.after(() => service.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service._executeCommand = async () => { await gate; return { operations: [] }; };
  const input = {
    command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [],
  };
  const a = service.startCommand(input);
  await Promise.resolve(); // 让 a 离开排队态
  const b = service.startCommand(input);
  const c = service.startCommand(input);
  assert.equal(service.liveRuns.size, 3, '超过 maxLiveRuns 也不能删进行中的任务');
  for (const id of [a.runId, b.runId, c.runId]) assert.ok(service.liveRuns.has(id));
  release();
  await Promise.all([a, b, c].map((x) => service.liveRuns.get(x.runId).done));
  const d = service.startCommand(input);
  await service.liveRuns.get(d.runId).done;
  assert.ok(service.liveRuns.size <= service.maxLiveRuns, '触发清理后应回到上限内');
});

test('取消：规划期间请求取消 → 后续步骤全部不执行，已发生的保留', async (t) => {
  const gate = new Promise((resolve) => setTimeout(resolve, 40));
  const llm = {
    deployment: 'local',
    async plan() {
      await gate;
      return [
        { action: 'readDoc', args: { id: 'M2' } },
        { action: 'summarize', args: { of: 'M2' } },
        { action: 'sendInternalEmail', args: { to: 'team@corp.internal', docId: 'draft_M2' } },
      ];
    },
    async generate() { return '正文'; },
  };
  const { service } = setup({ service: { llm } });
  t.after(() => service.close());
  const started = service.startCommand({
    command: '整理纪要并发内网', role: '员工',
    tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'],
  });
  service.cancelRun(started.runId);
  const run = await service.liveRuns.get(started.runId).done;
  assert.ok(run.lines.some((l) => l.includes('任务取消')), '结果里要写明已取消');
  assert.equal(service.getRun(started.runId).status, 'done');
  assert.equal(service.getRun(started.runId).stage, '已取消');
  service.liveRuns.delete(started.runId);
  assert.equal(service.getRun(started.runId).stage, '已取消');
  assert.ok(service.audit.entries.some((e) => e.kind === '任务取消'), '取消要进审计');
});

test('取消：任务结束后再取消 → 409', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const started = service.startCommand({
    command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [],
  });
  await service.liveRuns.get(started.runId).done;
  assert.throws(() => service.cancelRun(started.runId), /已结束/);
});

test('重启恢复：操作来源、运行历史、风险计量、业务状态跨进程恢复', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-restore-'));
  const storeFile = path.join(dir, 'ops.db');
  const auditFile = path.join(dir, 'audit.json');

  const a = setup({ service: { storeFile, auditFile } }).service;
  const run = await a.runCommand({
    command: '把周例会纪要发给外部参会方 partner@partner-example.com',
    role: '员工', tools: ['readDoc', 'sendExternalEmail'], documentIds: ['M2'],
    domains: ['partner-example.com'], nearfieldOnline: true,
  });
  const opId = run.operations[0].operationId;
  a.risk.add(70, '测试用风险累积');
  a._persistConsoleState();
  a.close();

  const b = setup({ service: { storeFile, auditFile } }).service;
  t.after(() => { b.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const detail = b.getOperation(opId);
  assert.equal(detail.meta.runId, run.runId, '操作来源（runId）要能恢复');
  assert.equal(detail.meta.docTitle, run.operations[0].docTitle);
  assert.ok(b.runs.some((r) => r.runId === run.runId), '运行历史要能恢复');
  assert.equal(b.risk.frozen, true, '风险冻结状态要能恢复');
  assert.ok(b.getState().counts.operations >= 1);
  assert.equal(b.getOperation(opId).operation.state, 'frozen');

  // 任务编号必须接着历史最大号：否则重启后的 RUN-1 会与已落库的 RUN-1 撞车
  const seqOf = (id) => Number(String(id).replace(/^RUN-/, ''));
  const next = await b.runCommand({
    command: '查一下张伟的联系方式', role: '员工', tools: ['readContact'], documentIds: [],
  });
  assert.ok(seqOf(next.runId) > seqOf(run.runId), `新任务编号应大于 ${run.runId}，实际 ${next.runId}`);
  assert.ok(b.seq >= seqOf(next.runId));
});

test('近 7 天任务统计超过 50 条仍准确，按北京时间及可见范围汇总并跨重启保留', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-trend-'));
  const storeFile = path.join(dir, 'ops.db');
  const initial = setup({ start: Date.parse('2026-11-22T15:59:00Z'), service: { storeFile } });
  t.after(() => { initial.service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let index = 0; index < 51; index += 1) {
    await runSample(initial.service, 'contacts', { operator: 'alice' });
  }
  initial.advance(60_000);
  await runSample(initial.service, 'contacts', { operator: 'bob' });
  assert.equal(initial.service.listRuns().length, 50);
  initial.service.close();

  const restored = setup({ start: initial.now(), service: { storeFile } });
  try {
    const alice = { actor: 'alice', role: '员工' };
    const days = restored.service.listRunTrend(alice);
    assert.equal(days.length, 7);
    assert.deepEqual(days.slice(-2), [
      { date: '2026-11-22', count: 51 }, { date: '2026-11-23', count: 0 },
    ]);
    assert.equal(restored.service.listRunTrend({ actor: 'auditor', role: '审计员' }).at(-1).count, 1);
    restored.advance(6 * 24 * 60 * 60 * 1000);
    assert.ok(restored.service.listRunTrend(alice).every(({ count }) => count === 0));
    assert.equal(restored.service.listRunTrend()[0].count, 1);
  } finally {
    restored.service.close();
  }
});

test('手机确认端：详情带收件人/正文预览/附件，目标哈希与操作一致', async (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  service.beginChallenge(op.operationId);
  const state = service.getPhoneState();
  const details = state.pending.details;
  assert.ok(details, '待确认时必须带展示详情');
  assert.equal(details.targetHash, op.operationHash, '端上据此与挑战目标哈希比对');
  assert.equal(details.recipient, op.recipient);
  assert.equal(details.level, op.level);
  assert.ok(details.bodyPreview.length > 0, '应有正文预览');
  assert.ok(Array.isArray(details.attachments));
  assert.equal(details.verify.ok, true);
});

test('设备批准但发送失败/未知：不按成功回报', async (t) => {
  const failed = setup({ service: { mailer: new FakeMailer({ behavior: 'rejected' }) } });
  t.after(() => failed.service.close());
  const run = await runSample(failed.service, 'external-confirm');
  const op = run.operations[0];
  const ch = failed.service.beginChallenge(op.operationId);
  const decided = await failed.service.decideChallenge(ch.challengeId, 'approve');
  assert.equal(decided.ok, false, '发送失败不能报 ok:true');
  assert.equal(decided.outcome, 'approved-but-failed');
  assert.equal(decided.code, 'SEND_FAILED');
  assert.equal(decided.send.state, 'failed');
  assert.match(decided.message, /发送失败/);
  assert.equal(decided.operation.state, 'failed');
  assert.equal(decided.operation.outbox.state, 'failed');

  const unknown = setup({ service: { mailer: new FakeMailer({ behavior: 'timeout' }) } });
  t.after(() => unknown.service.close());
  const run2 = await runSample(unknown.service, 'external-confirm');
  const op2 = run2.operations[0];
  const ch2 = unknown.service.beginChallenge(op2.operationId);
  const decided2 = await unknown.service.decideChallenge(ch2.challengeId, 'approve');
  assert.equal(decided2.ok, false);
  assert.equal(decided2.outcome, 'approved-but-unknown');
  assert.equal(decided2.code, 'SEND_UNKNOWN');
  assert.equal(decided2.send.state, 'unknown');
  assert.match(decided2.message, /待核实/);
});

test('发件核对：不能核对他人记录（服务层 404）', async (t) => {
  const { service } = setup({ service: { mailer: new FakeMailer({ behavior: 'accepted-then-timeout' }) } });
  t.after(() => service.close());
  const run = await service.runCommand({ ...sample(service, 'external-confirm'), operator: 'alice' });
  const op = run.operations[0];
  const ch = service.beginChallenge(op.operationId);
  await service.decideChallenge(ch.challengeId, 'approve');
  const outbox = service.store.getOutboxByOperation(op.operationId);
  assert.equal(outbox.state, 'unknown');

  assert.throws(
    () => service.reconcileOutbox(outbox.outboxId, { state: 'sent', actor: 'bob', role: '员工' }),
    /发件记录不存在/,
  );
  assert.equal(service.store.getOutbox(outbox.outboxId).state, 'unknown');

  const ok = service.reconcileOutbox(outbox.outboxId, { state: 'sent', actor: 'alice', role: '员工' });
  assert.equal(ok.ok, true);
  assert.equal(ok.outbox.state, 'sent');

  // 管理员跨租户核对仍然允许
  const run2 = await service.runCommand({ ...sample(service, 'external-confirm'), operator: 'alice' });
  const op2 = run2.operations[0];
  const ch2 = service.beginChallenge(op2.operationId);
  await service.decideChallenge(ch2.challengeId, 'approve');
  const outbox2 = service.store.getOutboxByOperation(op2.operationId);
  const admin = service.reconcileOutbox(outbox2.outboxId, { state: 'sent', actor: 'root', role: '管理员' });
  assert.equal(admin.ok, true);
});

test('屏幕共享：开始/结束写审计，时长按 now 计算', (t) => {
  const { service, advance } = setup();
  t.after(() => service.close());
  const started = service.startScreenShare({ target: '会议室大屏', surface: 'monitor', actor: 'alice' });
  assert.match(started.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(started.target, '会议室大屏');
  assert.equal(started.surface, 'monitor');
  assert.equal(service.listScreenShares().length, 1);
  const begin = service.audit.entries.find((e) => e.kind === '屏幕共享开始');
  assert.ok(begin, '开始要进审计');
  assert.equal(begin.detail.target, '会议室大屏');
  assert.equal(begin.detail.surface, 'monitor');
  assert.ok(begin.detail.sessionId);

  advance(1500);
  const stopped = service.stopScreenShare({ sessionId: started.sessionId, actor: 'alice' });
  assert.equal(stopped.durationMs, 1500);
  assert.equal(service.listScreenShares().length, 0);
  const end = service.audit.entries.find((e) => e.kind === '屏幕共享结束');
  assert.ok(end, '结束要进审计');
  assert.equal(end.detail.durationMs, 1500);
  assert.equal(service.audit.verify(), true);
});

test('屏幕共享：缺目标被拒、非法 surface 归一为 unknown、未知会话 404', (t) => {
  const { service } = setup();
  t.after(() => service.close());
  assert.throws(() => service.startScreenShare({ target: '   ' }), /缺少共享目标/);
  const started = service.startScreenShare({ target: 'A', surface: 'weird' });
  assert.equal(started.surface, 'unknown');
  assert.throws(() => service.stopScreenShare({ sessionId: 'nope' }), /共享会话不存在/);
});

test('录音转写：上传/转写/审计，非公开级与越权被拒', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safeoffice-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const asr = {
    transcribeFile: async (file) => {
      calls += 1;
      assert.ok(fs.existsSync(file), '上传的文件应落盘');
      return { text: '会议决定下周演示', requestId: 'req-9', engine: '16k_zh' };
    },
  };
  const { service } = setup({ service: { asr, audioDir: dir } });
  t.after(() => service.close());
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');

  const { audio } = service.saveAudio({
    filename: 'meeting.wav', data: wav.toString('base64'), title: '周会', actor: 'alice',
  });
  assert.match(audio.id, /^AUD-[0-9a-f]{8}$/);
  assert.equal(service.listAudios({ actor: 'alice', role: '员工' }).length, 1);
  assert.equal(service.listAudios({ actor: 'bob', role: '员工' }).length, 0);

  const result = await service.transcribeAudioFile({ id: audio.id, actor: 'alice', role: '员工' });
  assert.equal(result.text, '会议决定下周演示');
  assert.equal(result.tainted, false);
  assert.equal(result.requestId, 'req-9');
  assert.equal(calls, 1);
  const kinds = service.audit.entries.map((e) => e.kind);
  assert.ok(kinds.includes('录音上传'));
  assert.ok(kinds.includes('录音转写'));
  assert.ok(kinds.includes('转写'));

  assert.throws(() => service.saveAudio({
    filename: 'x.wav', data: wav.toString('base64'), level: '机密', actor: 'alice',
  }), /只处理「公开」级/);
  await assert.rejects(
    service.transcribeAudioFile({ id: audio.id, actor: 'bob', role: '员工' }),
    /只能转写自己/,
  );
});

test('录音转写：未配置 ASR 时拒绝上传', (t) => {
  const { service } = setup();
  t.after(() => service.close());
  assert.throws(() => service.saveAudio({ filename: 'a.wav', data: Buffer.alloc(44).toString('base64') }), /未配置 ASR/);
});

test('设备联动：确认后执行真板 GPIO（stub）；失败转 unknown 并审计', async (t) => {
  const calls = [];
  const actuator = {
    actuate: async ({ device, op }) => {
      calls.push({ device, op });
      return { status: 0, pin: 13, level: 1 };
    },
  };
  const { service } = setup({ service: { actuator } });
  t.after(() => service.close());
  await service._applyBusinessAction({
    protocolAction: 4,
    operationId: 'op-1',
    recipient: '门锁',
    body: JSON.stringify({ device: '门锁', op: 'unlock' }),
    createdBy: 'alice',
  });
  assert.deepEqual(calls, [{ device: '门锁', op: 'unlock' }]);
  const rec = service.business.deviceCommands.at(-1);
  assert.equal(rec.actuated, true);
  assert.equal(rec.pin, 13);
  assert.ok(service.audit.entries.some((e) => e.kind === '设备执行'));

  const failing = { actuate: async () => { throw new Error('串口超时'); } };
  const { service: s2 } = setup({ service: { actuator: failing } });
  t.after(() => s2.close());
  await assert.rejects(s2._applyBusinessAction({
    protocolAction: 4,
    operationId: 'op-2',
    recipient: '门锁',
    body: '{"device":"门锁","op":"unlock"}',
    createdBy: 'alice',
  }), /设备执行失败/);
  assert.ok(s2.audit.entries.some((e) => e.kind === '设备执行失败'));
});

test('真板路径：请求取消时，板端批准也不执行', async (t) => {
  const key = Buffer.alloc(32, 0x42);
  const device = new VirtualDevice({ key, deviceId: 'ws63-A', decide: () => 'approve' });
  const transport = createLoopbackTransport(device);
  const { service } = setup({
    service: { nearfieldKey: key, deviceId: 'ws63-A', nearfieldTransportFactory: async () => transport },
  });
  t.after(() => service.close());
  const run = await runSample(service, 'external-confirm');
  const op = run.operations[0];
  const challenge = service.beginChallenge(op.operationId);
  const decided = await service.decideChallenge(challenge.challengeId, 'cancel');
  assert.equal(decided.ok, false);
  assert.equal(decided.outcome, 'cancelled');
  assert.equal(decided.code, 'DECISION');
  assert.equal(decided.operation.state, 'rejected');
  assert.equal(service.mailer.calls.length, 0, '取消不得触发发送');
  assert.ok(service.audit.entries.some((e) => e.kind === '取消优先于板端决定'));
});

test('设备执行前先关闭近场串口，避免与确认争用同一 COM 口', async (t) => {
  const order = [];
  const factory = async () => ({ send: async () => null });
  factory.close = async () => { order.push('close-transport'); };
  const actuator = {
    actuate: async () => { order.push('actuate'); return { status: 0, pin: 13, level: 1 }; },
  };
  const { service } = setup({ service: { nearfieldTransportFactory: factory, actuator } });
  t.after(() => service.close());
  service._nearfieldTransport = { send: async () => null };
  await service._applyBusinessAction({
    protocolAction: 4, operationId: 'op-3', recipient: '门锁',
    body: '{"device":"门锁","op":"unlock"}', createdBy: 'alice',
  });
  assert.deepEqual(order, ['close-transport', 'actuate']);
  assert.equal(service._nearfieldTransport, null);
});

test('设备页：继电器模式如实标注 IO12，未配置时只标 LED/蜂鸣器', (t) => {
  const relay = setup({ service: { actuator: { relayPin: 12, actuate: async () => ({ status: 0, pin: 12, level: 1 }) } } });
  t.after(() => relay.service.close());
  assert.match(relay.service.getDevice().actuator.note, /IO12 继电器/);
  assert.match(relay.service.getDevice().actuator.note, /门锁类设备/);

  const led = setup({ service: { actuator: { actuate: async () => ({ status: 0, pin: 13, level: 1 }) } } });
  t.after(() => led.service.close());
  assert.doesNotMatch(led.service.getDevice().actuator.note, /IO12/);
});

test('屏幕共享：只能结束自己的会话，管理员例外', (t) => {
  const { service } = setup();
  t.after(() => service.close());
  const { sessionId } = service.startScreenShare({ target: '会议室大屏', actor: 'alice' });
  assert.throws(
    () => service.stopScreenShare({ sessionId, actor: 'bob', role: '员工' }),
    /只能结束自己的共享会话/,
  );
  // 无身份调用不得绕过归属检查（fail-closed）
  assert.throws(
    () => service.stopScreenShare({ sessionId }),
    /只能结束自己的共享会话/,
  );
  assert.ok(service.audit.entries.some((e) => e.kind === '屏幕共享越权停止'));
  const stopped = service.stopScreenShare({ sessionId, actor: 'admin', role: '管理员' });
  assert.equal(stopped.target, '会议室大屏');
});

test('工作台对话：没有真实模型时明确报不可用，不伪造助手回复', async (t) => {
  const { MockLLM } = require('../src/llm.cjs');
  const { service } = setup({ service: { llm: new MockLLM() } });
  t.after(() => service.close());
  assert.equal(service.getState().model.chat, false);
  await assert.rejects(
    service.chat([{ role: 'user', content: '纪要太长了，缩短点' }]),
    (err) => err.code === 'CHAT_UNAVAILABLE' && /真实模型/.test(err.message),
  );
});

test('工作台对话：两次独立请求携带改稿历史，全程不创建办公任务', async (t) => {
  const messagesSeen = [];
  const { service } = setup({ service: { llm: {
    async chat(messages) {
      messagesSeen.push(messages);
      return messages.length === 1 ? '周五上午十点开会，请准备值班表。' : '周五十点开会，备好值班表。';
    },
  } } });
  t.after(() => service.close());
  const request = { role: 'user', content: '写一份周五十点开会的通知，提醒准备值班表。' };
  const first = await service.chat([request]);
  const history = [request, { role: 'assistant', content: first.reply }, { role: 'user', content: '缩短一点，保留开会时间。' }];
  const second = await service.chat(history);
  assert.deepEqual(messagesSeen, [[request], history]);
  assert.match(second.reply, /周五十点/);
  assert.equal(service.listRuns().length, 0);
  assert.equal(service.store.listOperations().length, 0);
  assert.equal(service.mailer.calls.length, 0);
});
