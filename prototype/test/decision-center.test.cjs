'use strict';
// 决策支持中心（v0.85）测试：共享纯函数（方案对比/风险审查/辅助建议）、台账与方案并列对比、
// 依据追溯与核验、风险审查规则、AI 辅助建议确认门禁、决策转执行任务与进度跟踪、复盘、
// 会议决议导入与协同通信通知联动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OD = require('../public/office-decision.js');
const decisionCenter = require('../src/decision-center.cjs');

const SAMPLE = [
  '[00:00:05] 张伟：今天我们讨论采购项目预算调整和付款安排。',
  '[00:00:12] 李娜：这个项目预算由50万元调整为80万元，下周直接付款。',
  '[00:00:20] 张伟：预算增加30万元，需要核实预算调整审批是否完成。请核对合同付款条件和验收材料。',
  '[00:00:30] 李娜：同意按80万元执行，由王芳负责在下周五前完成合同补充协议，并跟进供应商确认。',
  '[00:00:42] 张伟：会议决定采购预算调整为80万元，由李娜负责在12月30日前提交付款申请，请大家跟进。',
].join('\n');

function dayOffset(days) {
  return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-center-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    ['alice', '员工', '张伟', '采购部'], ['bob', '员工', '李娜', '财务部'], ['carol', '员工', '王芳', '法务部'],
    ['dave', '员工', '赵强', '市场部'], ['eve', '员工', '陈静', '采购部'], ['auditor', '审计员', '审计员', '审计部'],
    ['admin', '管理员', '管理员', '管理部'],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash })) });
  const sent = { push: [], email: [], sms: [] };
  const commNotifier = {
    pushNotify: async (actors, payload) => { sent.push.push({ actors, payload }); return true; },
    emailNotify: async (payload) => { sent.email.push(payload); return { ok: true }; },
    smsNotify: async (payload) => { sent.sms.push(payload); return { ok: true }; },
  };
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), commNotifier });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: '采购合同\n合同金额：500000元\n付款条件：验收合格后付款。\n交付日期：2026年12月25日', expires: '2027-12-31', documentHash: 'd-contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '底价 123 万元。', expires: '', documentHash: 'd-secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  server.service.listDocuments = () => [...docs.values()].filter((doc) => doc.level !== '机密').map((doc) => ({ ...doc }));
  server.service.getDocument = (id, ctx = /** @type {any} */ ({})) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const tokens = {};
  for (const name of ['alice', 'bob', 'carol', 'dave', 'eve', 'auditor', 'admin']) {
    const session = auth.login(name, 'password123');
    assert.ok(session, 'login ' + name);
    tokens[name] = 'sfc_session=' + encodeURIComponent(session.token);
  }
  const call = async (pathname, body, as = 'alice') => {
    const response = await fetch(server.url + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const post = (body, as = 'alice') => call('/api/decision', body, as);
  const comm = (body, as = 'alice') => call('/api/comm', body, as);
  const meeting = (body, as = 'alice') => call('/api/meeting', body, as);
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 400)); assert.equal(res.data.ok, true, label); return res.data; };
  const get = async (pathname, as = 'admin') => {
    const response = await fetch(server.url + pathname, { headers: { Cookie: tokens[as] } });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  return { server, dir, auth, docs, sent, tokens, post, comm, meeting, get, ok, call };
}

test('决策引擎：方案并列对比评分、风险审查规则与辅助建议依据/不确定项', () => {
  const options = [
    { id: 'a', name: '自建', summary: '团队自研', cost: 30, benefit: 40, risk: '低', compliance: '符合', durationDays: 20 },
    { id: 'b', name: '采购', summary: '外购成熟产品', cost: 50, benefit: 60, risk: '中', compliance: '待核', durationDays: 10 },
    { id: 'c', name: '合作', summary: '与供应商共建', cost: 40, benefit: 50, risk: '高', compliance: '不符合', durationDays: 15 },
  ];
  const compare = OD.compareOptions(options);
  assert.equal(compare.bestId, 'a');
  assert.equal(compare.winners.cheapest, 'a');
  assert.equal(compare.winners.highestBenefit, 'b');
  assert.equal(compare.winners.shortest, 'b');
  assert.equal(compare.winners.lowestRisk, 'a');
  assert.equal(compare.winners.compliant, 'a');
  assert.equal(compare.rows.find((row) => row.id === 'a').rank, 1);
  assert.ok(compare.rows.find((row) => row.id === 'a').score > compare.rows.find((row) => row.id === 'b').score);
  assert.ok(compare.rows.find((row) => row.id === 'c').score < compare.rows.find((row) => row.id === 'b').score);

  const empty = OD.reviewRisk({ item: { title: '测试决策', owner: '', status: '草稿' }, options: [], evidence: [], today: '2026-12-22' });
  const rules = empty.findings.map((finding) => finding.rule);
  assert.ok(rules.includes('evidence.missing'));
  assert.ok(rules.includes('option.missing'));
  assert.ok(rules.includes('execution.ownerMissing'));
  assert.ok(rules.includes('execution.dueMissing'));
  assert.equal(empty.level, '高风险');
  assert.ok(empty.score < 60);

  const docs = {
    'd-contract': { status: 'ok', title: '采购合同', body: '合同金额：500000元。付款条件：验收合格后付款。', expires: '2026-01-01' },
    'd-secret': { status: 'forbidden' },
  };
  const item = {
    title: '采购方案决策', background: '拟先付款后验收，无需审批。', owner: '李娜', coordinator: '王芳', due: '2026-12-01',
    status: '已决定', chosenOptionId: 'b', level: '内部', relatedParties: '李娜、外部供应商', conflictNote: '',
  };
  const evidence = [
    { kind: '文件', refId: 'd-contract', title: '采购合同', quote: '验收合格后付款', verified: true },
    { kind: '制度条款', refId: 'd-contract', title: '采购制度', quote: '验收后立即全款支付', verified: false },
    { kind: '文件', refId: 'd-secret', title: '涉密底价', quote: '', verified: false },
    { kind: '数据来源', title: '预算测算表', source: '', verified: false },
  ];
  const tasks = [];
  const review = OD.reviewRisk({
    item, options, evidence, tasks, docs,
    directory: { 李娜: { displayName: '李娜' }, bob: { displayName: '李娜' } },
    today: '2026-12-22',
  });
  const reviewRules = review.findings.map((finding) => finding.rule);
  for (const rule of ['evidence.quoteMismatch', 'evidence.docForbidden', 'evidence.noSource', 'evidence.unverified', 'option.compliancePending', 'option.nonCompliant', 'conflict.interest', 'policy.approvalBypass', 'policy.paymentConflict', 'policy.expired', 'execution.overdue', 'execution.durationRisk', 'execution.noTasks']) {
    assert.ok(reviewRules.includes(rule), '缺少风险规则 ' + rule + '：' + JSON.stringify(review.findings.map((finding) => finding.rule)));
  }
  assert.equal(review.level, '高风险');
  assert.ok(review.findings.every((finding) => finding.title && finding.detail && finding.suggestion));

  const suggestion = OD.suggest({ item, options, evidence: evidence.slice(0, 1), docs, directory: {}, today: '2026-12-22' });
  assert.equal(suggestion.recommendedOptionId, 'a');
  assert.match(suggestion.summary, /自建/);
  assert.ok(suggestion.rationale.length >= 1);
  assert.ok(suggestion.basis.some((entry) => entry.kind === '文件' && entry.title === '采购合同'));
  assert.ok(suggestion.basis.some((entry) => entry.kind === '方案数据'));
  assert.ok(suggestion.uncertainties.some((line) => line.includes('不构成正式决定')));
  assert.equal(OD.retrospectiveGap('节省 10 万元', '节省 10 万元'), '实际结果与预期一致。');
  assert.match(OD.retrospectiveGap('节省 10 万元', '成本持平'), /存在差异/);
});

test('决策台账：方案对比、依据追溯与风险审查、权限隔离', async (t) => {
  const ctx = await setup(t);
  const due = dayOffset(5);
  const created = ctx.ok(await ctx.post({ action: 'create', title: '采购方式决策', background: '需要确定采购方式', owner: 'bob', coordinator: 'carol', due, category: '采购', level: '内部', relatedParties: 'bob', conflictNote: '' }), 'create');
  const id = created.id;
  assert.equal(created.detail.item.status, '草稿');
  assert.equal(created.detail.item.ownerName, '李娜');

  // 方案并列对比
  const optA = ctx.ok(await ctx.post({ action: 'option-save', decisionId: id, name: '自建', summary: '团队自研', cost: 30, benefit: 40, risk: '低', compliance: '符合', durationDays: 20, recommended: false }), 'optA').detail;
  const optAId = optA.options.find((o) => o.name === '自建').id;
  const afterB = ctx.ok(await ctx.post({ action: 'option-save', decisionId: id, name: '采购', summary: '外购成熟产品', cost: 50, benefit: 60, risk: '中', compliance: '待核', durationDays: 10, recommended: true }), 'optB').detail;
  const optBId = afterB.options.find((o) => o.name === '采购').id;
  assert.equal(afterB.options.length, 2);
  assert.ok(afterB.options.every((option) => typeof option.score === 'number' && option.rank >= 1));
  assert.equal(afterB.compare.bestId, optAId);
  assert.equal(afterB.options.find((option) => option.id === optBId).recommended, true);
  assert.equal(afterB.options.find((option) => option.id === optAId).recommended, false);
  // 非法数值
  assert.equal((await ctx.post({ action: 'option-save', decisionId: id, name: '负数', cost: -1 })).status, 400);
  // 非创建人/负责人/协调人不能改
  assert.equal((await ctx.post({ action: 'option-save', decisionId: id, name: '越权', cost: 1 }, 'dave')).status, 403);

  // 依据追溯：文件自动带出标题、引用与原文核对、未核验、无权引用涉密文件
  const withDoc = ctx.ok(await ctx.post({ action: 'evidence-add', decisionId: id, kind: '文件', refId: 'd-contract', quote: '验收合格后付款', source: '', verified: false }), 'evidence doc').detail;
  const docEvidence = withDoc.evidence.find((ev) => ev.kind === '文件');
  assert.equal(docEvidence.title, '采购合同');
  assert.equal(docEvidence.docStatus, 'ok');
  assert.equal(docEvidence.verified, false);
  const mismatch = ctx.ok(await ctx.post({ action: 'evidence-add', decisionId: id, kind: '制度条款', refId: 'd-contract', title: '采购制度', quote: '验收后立即全款支付' }), 'evidence mismatch').detail;
  const mismatchEv = mismatch.evidence.find((ev) => ev.title === '采购制度');
  const forbidden = ctx.ok(await ctx.post({ action: 'evidence-add', decisionId: id, kind: '文件', refId: 'd-secret', title: '涉密底价测算' }), 'evidence secret').detail;
  const secretEv = forbidden.evidence.find((ev) => ev.title === '涉密底价测算');
  assert.equal(secretEv.docStatus, 'forbidden');
  const noSource = ctx.ok(await ctx.post({ action: 'evidence-add', decisionId: id, kind: '数据来源', title: '预算测算表', source: '' }), 'evidence data').detail;
  const dataEv = noSource.evidence.find((ev) => ev.title === '预算测算表');

  let reviewRes = ctx.ok(await ctx.post({ action: 'risk-review', id }), 'review');
  let rules = reviewRes.detail.latestReview.findings.map((finding) => finding.rule);
  for (const rule of ['conflict.interest', 'evidence.quoteMismatch', 'evidence.docForbidden', 'evidence.noSource', 'evidence.unverified', 'option.compliancePending']) {
    assert.ok(rules.includes(rule), '风险审查缺少 ' + rule + '：' + rules.join(','));
  }
  assert.equal(reviewRes.review.level, '高风险');
  assert.ok(reviewRes.review.score < 100);

  // 背景含绕开审批/付款冲突表述 → 制度冲突
  ctx.ok(await ctx.post({ action: 'update', id, background: '拟先付款后验收，无需审批，直接签约。' }), 'update background');
  reviewRes = ctx.ok(await ctx.post({ action: 'risk-review', id }, 'auditor'), 'review conflict');
  rules = reviewRes.detail.latestReview.findings.map((finding) => finding.rule);
  assert.ok(rules.includes('policy.approvalBypass'));
  assert.ok(rules.includes('policy.paymentConflict'));

  // 核验依据、修正并移除有问题的依据，风险下降
  for (const ev of [docEvidence, mismatchEv, secretEv, dataEv]) {
    ctx.ok(await ctx.post({ action: 'evidence-verify', decisionId: id, id: ev.id, verified: true }), 'verify');
  }
  ctx.ok(await ctx.post({ action: 'evidence-delete', decisionId: id, id: mismatchEv.id }), 'delete mismatch');
  ctx.ok(await ctx.post({ action: 'evidence-delete', decisionId: id, id: secretEv.id }), 'delete secret');
  ctx.ok(await ctx.post({ action: 'evidence-delete', decisionId: id, id: dataEv.id }), 'delete data');
  ctx.ok(await ctx.post({ action: 'update', id, background: '综合比较自建与采购两种方式。', conflictNote: '已披露关联方，由李娜回避定价评审，王芳复核。' }), 'update normal');
  reviewRes = ctx.ok(await ctx.post({ action: 'risk-review', id }), 'review clean');
  rules = reviewRes.detail.latestReview.findings.map((finding) => finding.rule);
  assert.ok(!rules.includes('evidence.quoteMismatch'));
  assert.ok(!rules.includes('evidence.docForbidden'));
  assert.ok(!rules.includes('policy.approvalBypass'));
  const conflictFinding = reviewRes.detail.latestReview.findings.find((finding) => finding.rule === 'conflict.interest');
  assert.ok(conflictFinding, '填写利益冲突说明后仍应提示复核');
  assert.equal(conflictFinding.severity, '中');
  assert.match(conflictFinding.detail, /已填写说明/);
  assert.equal(reviewRes.review.level, '需补充');
  assert.equal(reviewRes.detail.evidence.length, 1);
  assert.equal(reviewRes.detail.evidence[0].verified, true);

  // 机密事项访问隔离
  const secretItem = ctx.ok(await ctx.post({ action: 'create', title: '涉密收购决策', owner: 'alice', level: '机密', due }), 'secret create');
  assert.equal((await ctx.post({ action: 'detail', id: secretItem.id }, 'dave')).status, 403);
  assert.equal((await ctx.post({ action: 'detail', id: secretItem.id }, 'admin')).status, 200);
  const listDave = ctx.ok(await ctx.post({ action: 'overview' }, 'dave'), 'dave overview');
  assert.ok(!listDave.items.some((item) => item.id === secretItem.id));
  const listAdmin = ctx.ok(await ctx.post({ action: 'overview' }, 'admin'), 'admin overview');
  assert.ok(listAdmin.items.some((item) => item.id === secretItem.id));
  assert.ok(listAdmin.docs.some((doc) => doc.id === 'd-contract'));
  assert.ok(!listAdmin.docs.some((doc) => doc.id === 'd-secret'));
  assert.equal(ctx.ok(await ctx.post({ action: 'overview' }, 'alice'), 'overview').options.evidenceKinds.includes('会议记录'), true);
  assert.equal((await ctx.get('/api/audit?limit=100&kind=' + encodeURIComponent('决策风险审查'))).data.items.length >= 1, true);
});

test('决策确认门禁、AI 辅助建议、转执行任务、通知联动与复盘', async (t) => {
  const ctx = await setup(t);
  const due = dayOffset(4);
  const created = ctx.ok(await ctx.post({ action: 'create', title: '采购方式决策', background: '比较自建与采购', owner: 'bob', coordinator: 'carol', due, category: '采购' }), 'create');
  const id = created.id;
  const withA = ctx.ok(await ctx.post({ action: 'option-save', decisionId: id, name: '自建', summary: '团队自研', cost: 30, benefit: 40, risk: '低', compliance: '符合', durationDays: 15 }), 'optA').detail;
  const optAId = withA.options.find((o) => o.name === '自建').id;
  ctx.ok(await ctx.post({ action: 'option-save', decisionId: id, name: '采购', summary: '成熟产品', cost: 50, benefit: 60, risk: '中', compliance: '符合', durationDays: 10 }), 'optB');
  ctx.ok(await ctx.post({ action: 'evidence-add', decisionId: id, kind: '文件', refId: 'd-contract', quote: '验收合格后付款', verified: true }), 'evidence');

  // AI 辅助建议：展示依据与不确定项，状态转「待确认」，不自动形成决定
  const suggested = ctx.ok(await ctx.post({ action: 'ai-suggest', id }), 'ai-suggest');
  assert.equal(suggested.detail.item.status, '待确认');
  assert.equal(suggested.detail.item.decision, '');
  assert.equal(suggested.suggestion.source, '本地规则推理（AI 辅助）');
  assert.equal(suggested.suggestion.recommendedOptionName, '自建');
  assert.ok(suggested.suggestion.basis.some((entry) => entry.kind === '文件'));
  assert.ok(Array.isArray(suggested.suggestion.uncertainties) && suggested.suggestion.uncertainties.length >= 1);
  assert.match(suggested.suggestion.summary, /自建/);
  assert.ok(suggested.suggestion.uncertainties.some((line) => line.includes('不构成正式决定')));

  // 权限：非负责人/创建人/管理员不能确认；协调人也不能确认
  assert.equal((await ctx.post({ action: 'accept-suggestion', id }, 'dave')).status, 403);
  assert.equal((await ctx.post({ action: 'accept-suggestion', id }, 'carol')).status, 403);
  assert.equal((await ctx.post({ action: 'decide', id, decision: '自建', chosenOptionId: optAId }, 'dave')).status, 403);
  // 负责人 bob 确认辅助建议 → 正式决定 + 通知协调人
  const accepted = ctx.ok(await ctx.post({ action: 'accept-suggestion', id }, 'bob'), 'accept');
  assert.equal(accepted.detail.item.status, '已决定');
  assert.equal(accepted.detail.item.decidedBy, 'bob');
  assert.equal(accepted.detail.item.chosenOptionId, optAId);
  assert.match(accepted.detail.item.decision, /自建/);
  assert.ok(ctx.sent.push.length >= 1 || ctx.sent.email.length >= 1, '重要决策通知应按渠道路由投递');
  const carolNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'carol'), 'carol notifications');
  assert.ok(carolNotes.items.some((item) => item.category === '决策通知' && item.title.includes('决策已形成') && item.channel === '站内' && item.status === '已送达'));
  assert.ok(carolNotes.items.some((item) => item.channel === '推送' && item.status === '已送达'));
  assert.ok(carolNotes.items.some((item) => item.channel === '邮件' && item.status === '已送达'));
  const audit = await ctx.get('/api/audit?limit=100&kind=' + encodeURIComponent('确认决策辅助建议'));
  assert.ok(audit.data.items.length >= 1);

  // 手动决定：有方案时必须选方案；无决策内容被拒
  const manual = ctx.ok(await ctx.post({ action: 'create', title: '办公室搬迁决策', owner: 'alice', due }), 'create manual');
  ctx.ok(await ctx.post({ action: 'option-save', decisionId: manual.id, name: '方案一', cost: 10, benefit: 12, risk: '低', compliance: '符合', durationDays: 5 }), 'manual opt');
  const manualOptId = ctx.ok(await ctx.post({ action: 'detail', id: manual.id })).detail.options[0].id;
  assert.equal((await ctx.post({ action: 'decide', id: manual.id, decision: '采用方案一' })).status, 400);
  assert.equal((await ctx.post({ action: 'decide', id: manual.id, decision: '', chosenOptionId: manualOptId })).status, 400);
  assert.equal((await ctx.post({ action: 'decide', id: manual.id, decision: '采用方案一', chosenOptionId: 'not-exist' })).status, 400);
  ctx.ok(await ctx.post({ action: 'decide', id: manual.id, decision: '采用方案一', chosenOptionId: manualOptId }), 'decide manual');
  // 未形成决定不能创建执行任务
  const undecided = ctx.ok(await ctx.post({ action: 'create', title: '尚未决定的事项', owner: 'alice', due }), 'create undecided');
  assert.equal((await ctx.post({ action: 'task-create', decisionId: undecided.id, title: '不应创建', assignee: 'bob' })).status, 400);

  // 决策转执行任务 → 状态执行中 → 通知负责人（待办提醒）→ 统一消息中心可见
  const withTask = ctx.ok(await ctx.post({ action: 'task-create', decisionId: id, title: '完成采购方案评审', assignee: 'bob', due, note: '提交评审记录' }), 'task-create');
  assert.equal(withTask.detail.item.status, '执行中');
  const task = withTask.detail.tasks[0];
  assert.equal(task.assignee, 'bob');
  assert.equal(task.status, '待执行');
  const bobNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'bob'), 'bob notifications');
  assert.ok(bobNotes.items.some((item) => item.category === '待办提醒' && item.title.includes('完成采购方案评审') && item.channel === '站内'));
  const bobInbox = ctx.ok(await ctx.comm({ action: 'inbox' }, 'bob'), 'bob inbox');
  const inboxItem = bobInbox.items.find((item) => item.sourceType === 'decision-task' && item.sourceId === task.id);
  assert.ok(inboxItem, '统一消息中心应聚合决策执行任务');
  assert.equal(inboxItem.category, '决策执行');
  assert.equal(inboxItem.link, '#/decisions?id=' + id);

  // 任务更新：负责人可改进度/状态；不能改负责人；未完成任务不能直接标记事项完成
  const progress = ctx.ok(await ctx.post({ action: 'task-update', id: task.id, progress: 50, status: '进行中', note: '已完成需求梳理' }, 'bob'), 'task progress');
  assert.equal(progress.detail.tasks[0].progress, 50);
  assert.equal(progress.detail.tasks[0].status, '进行中');
  assert.equal((await ctx.post({ action: 'task-update', id: task.id, progress: 10 }, 'dave')).status, 403);
  assert.equal((await ctx.post({ action: 'task-update', id: task.id, progress: 120 }, 'bob')).status, 400);
  assert.equal((await ctx.post({ action: 'complete', id }, 'alice')).status, 400);
  const done = ctx.ok(await ctx.post({ action: 'task-update', id: task.id, status: '已完成', result: '评审通过，节省 12 万元' }, 'bob'), 'task done');
  assert.equal(done.detail.tasks[0].progress, 100);
  assert.ok(done.detail.tasks[0].completedAt);
  // 完成后通知创建人（alice 创建；bob 完成，通知应给 alice）
  const aliceNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'alice'), 'alice notifications');
  assert.ok(aliceNotes.items.some((item) => item.title.includes('决策任务完成')));

  // 完成事项 → 复盘（可指定评分与经验；差距自动生成）
  const completed = ctx.ok(await ctx.post({ action: 'complete', id }, 'alice'), 'complete');
  assert.equal(completed.detail.item.status, '已完成');
  assert.equal((await ctx.post({ action: 'retrospective-save', id, expected: 'x' }, 'carol')).status, 403);
  assert.equal((await ctx.post({ action: 'retrospective-save', id: undecided.id, expected: 'x' }, 'alice')).status, 400);
  const retro = ctx.ok(await ctx.post({ action: 'retrospective-save', id, expected: '成本降低 12 万元', actual: '成本持平', lessons: '应提前锁定供应商报价', rating: 4 }, 'bob'), 'retro');
  assert.equal(retro.detail.item.status, '已复盘');
  assert.equal(retro.detail.retrospectives.length, 1);
  assert.equal(retro.detail.retrospectives[0].rating, 4);
  assert.match(retro.detail.retrospectives[0].gap, /存在差异/);
  assert.equal(retro.detail.retrospectives[0].lessons, '应提前锁定供应商报价');
  // 复盘后不可再改方案/生成建议
  assert.equal((await ctx.post({ action: 'option-save', decisionId: id, name: '追加方案' })).status, 400);
  assert.equal((await ctx.post({ action: 'ai-suggest', id })).status, 400);

  // 逾期任务标记与「仍有未完成任务」阻断
  const overdue = ctx.ok(await ctx.post({ action: 'create', title: '逾期检查事项', owner: 'alice', due: dayOffset(1) }), 'overdue create');
  ctx.ok(await ctx.post({ action: 'decide', id: overdue.id, decision: '立即执行' }), 'overdue decide');
  ctx.ok(await ctx.post({ action: 'task-create', decisionId: overdue.id, title: '已过期任务', assignee: 'alice', due: dayOffset(-1) }), 'overdue task');
  const overdueDetail = ctx.ok(await ctx.post({ action: 'detail', id: overdue.id }), 'overdue detail');
  assert.equal(overdueDetail.detail.tasks[0].overdue, true);
  assert.equal(overdueDetail.detail.taskStats.overdue, 1);
  // 到期/逾期督办提醒：每日一次，通知任务负责人/决策负责人/发起人
  const firstDispatch = await decisionCenter.dispatch(ctx.server.service, { pushNotify: async () => false, emailNotify: async () => ({ ok: false, error: '未配置' }) }, dayOffset(0));
  assert.ok(firstDispatch.reminded >= 1, '逾期任务应生成督办提醒');
  const secondDispatch = await decisionCenter.dispatch(ctx.server.service, { pushNotify: async () => false }, dayOffset(0));
  assert.equal(secondDispatch.reminded, 0, '同一天不重复提醒');
  const urgentNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'alice'), 'alice urgent notes');
  assert.ok(urgentNotes.items.some((item) => item.category === '待办提醒' && item.title.includes('决策任务逾期提醒：已过期任务') && item.channel === '站内'));
  assert.equal((await ctx.post({ action: 'complete', id: overdue.id })).status, 400);
  ctx.ok(await ctx.post({ action: 'task-update', id: overdueDetail.detail.tasks[0].id, status: '已取消' }, 'alice'), 'cancel task');
  const overdueCompleted = ctx.ok(await ctx.post({ action: 'complete', id: overdue.id }), 'overdue complete');
  assert.equal(overdueCompleted.detail.item.status, '已完成');
  const overview = ctx.ok(await ctx.post({ action: 'overview' }));
  assert.ok(overview.stats.total >= 4);
  assert.equal(overview.stats.retrospected >= 1, true);
});

test('会议决议导入决策事项并进入统一消息中心', async (t) => {
  const ctx = await setup(t);
  const today = dayOffset(0);
  const created = ctx.ok(await ctx.meeting({ action: 'create', title: '采购预算调整专题会', level: '内部', scheduledAt: today, agenda: '采购预算调整\n付款安排', participants: ['bob'], consentNote: '录音告知' }), 'meeting create');
  const meetingId = created.id;
  ctx.ok(await ctx.meeting({ action: 'start', id: meetingId }), 'meeting start');
  ctx.ok(await ctx.meeting({ action: 'consent-confirm', id: meetingId }, 'alice'), 'consent alice');
  ctx.ok(await ctx.meeting({ action: 'consent-confirm', id: meetingId }, 'bob'), 'consent bob');
  ctx.ok(await ctx.meeting({ action: 'transcript-import', meetingId, text: SAMPLE }), 'transcript');
  ctx.ok(await ctx.meeting({ action: 'minutes-generate', meetingId }), 'minutes');
  ctx.ok(await ctx.meeting({ action: 'minutes-confirm', meetingId }), 'minutes confirm');

  const imported = ctx.ok(await ctx.post({ action: 'import-meeting', meetingId }), 'import meeting');
  assert.ok(imported.ids.length >= 1);
  assert.equal(imported.detail.item.meetingId, meetingId);
  assert.equal(imported.detail.item.status, '草稿');
  assert.ok(imported.detail.evidence.some((ev) => ev.kind === '会议记录' && ev.refId === meetingId));
  // 重复导入会产生新草稿，不影响已导入项
  const again = ctx.ok(await ctx.post({ action: 'import-meeting', meetingId }), 'import again');
  assert.equal(again.ids.length, imported.ids.length);
  assert.equal((await ctx.post({ action: 'import-meeting', meetingId: 'not-exist' })).status, 404);
  assert.equal((await ctx.post({ action: 'import-meeting', meetingId }, 'dave')).status, 403);

  // 统一消息中心：会议督办任务 + 会议条目 + 审查整改 + 整改任务 + 系统告警（管理员）
  const db = ctx.server.service.store.db;
  const bobInbox0 = ctx.ok(await ctx.comm({ action: 'inbox' }, 'bob'), 'bob inbox');
  assert.ok(bobInbox0.items.some((item) => item.category === '会议督办'), '会议确认后的督办任务应进入统一消息中心');
  assert.equal(bobInbox0.items.some((item) => item.category === '会议' && item.sourceType === 'meeting' && item.sourceId === meetingId), true);
  db.prepare("INSERT INTO review_actions(id,check_id,series,owner,issue,label,assignee,due,state,note,updated) VALUES ('ra-1','chk-1','s-1','alice','issue-1','补齐合同验收记录','bob',?,'待整改','',?)").run(dayOffset(1), new Date().toISOString());
  db.prepare("INSERT INTO writing_reviews(id,owner,reviewer,title,body,created,comment,decision,suggestion) VALUES ('wr-1','alice','bob','采购报告','正文',?,NULL,NULL,'')").run(new Date().toISOString());
  db.prepare("INSERT INTO monitor_events(id,camera_id,zone_id,type,level,title,description,occurred_at,status,created,updated) VALUES ('ev-1','','', '烟火','紧急','机房烟雾告警','检测到烟雾',?,'待确认',?,?)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
  db.prepare("INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,created_by,created,updated) VALUES ('rect-1','ev-1','排查机房烟雾','bob',?,'待整改','admin',?,?)").run(dayOffset(0), new Date().toISOString(), new Date().toISOString());
  const bobInbox = ctx.ok(await ctx.comm({ action: 'inbox' }, 'bob'), 'bob inbox2');
  const categories = new Set(bobInbox.items.map((item) => item.category));
  for (const category of ['会议督办', '会议', '审查整改', '整改任务', '文稿审查']) assert.ok(categories.has(category), '统一消息中心缺少分类 ' + category + '，实际：' + [...categories].join(','));
  assert.equal(bobInbox.items[0].urgency === '紧急' || bobInbox.items[0].overdue, true, '紧急/逾期事项应排前');
  const adminInbox = ctx.ok(await ctx.comm({ action: 'inbox' }, 'admin'), 'admin inbox');
  assert.ok(adminInbox.items.some((item) => item.category === '系统告警' && item.sourceId === 'ev-1'));
});
