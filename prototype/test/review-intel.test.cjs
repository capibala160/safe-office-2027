'use strict';
// 智能决策与管理（v0.81）：风险金额量化、履约风险持续预警、企业知识图谱、审查沙盘与谈判辅助、模型质量持续回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const A = require('../public/office-review-advanced.js');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const obligations = require('../src/review-obligations.cjs');
const writingPush = require('../src/writing-push.cjs');
const regression = require('../eval/model-regression.cjs');

test('风险金额量化：金额差错、违约金、定金超限、资金占用与敞口汇总', () => {
  const body = '采购合同\n合同金额：100000元\n付款方式：验收后90日内支付。\n违约金30%。';
  const findings = [
    { rule: 'finance.sum', risk: '高', issue: '加总不符', quote: '2500元', basis: '1200元 + 800元 = 2000元。请核对分项。' },
    { rule: 'stance.penaltyHigh', risk: '高', issue: '己方违约金比例过高（30%）' },
    { rule: 'stance.depositHigh', risk: '高', issue: '定金比例超过 20%（30%）' },
    { rule: 'stance.payAfterAcceptLong', risk: '高', issue: '付款账期过长' },
  ];
  const quantified = A.quantifyFindings(findings, { body });
  const amount = rule => quantified.find(item => item.rule === rule).impact.amount;
  assert.equal(amount('finance.sum'), 500);
  assert.equal(amount('stance.penaltyHigh'), 30000);
  assert.equal(amount('stance.depositHigh'), 10000);
  assert.equal(amount('stance.payAfterAcceptLong'), 863.01);
  assert.equal(quantified[1].impact.label, '违约金估算 约 30,000 元');
  const exposure = A.exposureSummary(quantified);
  assert.equal(exposure.count, 4);
  assert.equal(exposure.total, 41363.01);
  assert.equal(exposure.byType['违约金估算'], 30000);
  assert.equal(exposure.byType['金额差错'], 500);
  // 跨文件/穿透/依赖结论自带 impact
  const budget = '采购申请单\n预算金额：100000元\n采购内容：仪器';
  const invoice = '增值税专用发票\n开票日期：2026年4月10日\n金额：100000元\n税率：13%\n税额：13000元\n价税合计：113000元';
  const pay = '银行付款回单\n付款金额：120000元\n付款日期：2026年4月20日\n付款状态：成功';
  const contract = '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：113000元\n签订日期：2026年3月1日';
  const cross = A.crossReview(contract, [{ title: '采购申请单', body: budget }, { title: '发票', body: invoice }, { title: '付款回单', body: pay }], { title: '采购合同', docType: '合同' });
  assert.equal(cross.find(item => item.rule === 'trace.budgetExceed').impact.amount, 13000);
  assert.equal(cross.find(item => item.rule === 'trace.paidExceedContract').impact.amount, 7000);
  assert.equal(cross.find(item => item.rule === 'trace.paidExceedInvoice').impact.amount, 7000);
  const gap = A.clauseDependency('采购合同\n合同金额：100000元\n合同签订后支付合同总价的30%作为预付款；验收合格后支付合同总价的50%作为尾款。', { docType: '合同' });
  assert.equal(gap.find(item => item.rule === 'dependency.paymentSum').impact.amount, 20000);
});

test('履约要素抽取：交付、验收、付款、合同到期、续约与质保到期', () => {
  const body = ['采购合同', '交付日期：2026年5月1日', '验收日期：2026年5月10日', '付款日期：2026年5月20日', '合同有效期至 2026年6月30日',
    '续约申请截止日期：2026年6月1日', '质保期：24个月', '交付日期：2026年5月1日'].join('\n');
  const list = A.extractObligations(body);
  const byKind = Object.fromEntries(list.map(item => [item.kind, item]));
  assert.equal(byKind['交付'].due, '2026-05-01');
  assert.equal(byKind['交付'].quote, '交付日期：2026年5月1日');
  assert.equal(byKind['验收'].due, '2026-05-10');
  assert.equal(byKind['付款'].due, '2026-05-20');
  assert.equal(byKind['合同到期'].due, '2026-06-30');
  assert.equal(byKind['续约'].due, '2026-06-01');
  assert.equal(byKind['质保到期'].due, '2028-05-01');
  assert.equal(list.length, 6, '同一交付日期重复出现只保留一条');
  assert.deepEqual(list.map(item => item.due), [...list.map(item => item.due)].sort());
  assert.ok(list.every(item => Number.isInteger(item.line) && item.line >= 1));
});

test('审查沙盘：预付款/违约金/账期参数模拟与评分变化', () => {
  const findings = [
    { rule: 'stance.advanceFull', risk: '高', issue: '预付款为 100%', replacement: '付款方式：30% 预付' },
    { rule: 'finance.paid_status', risk: '中', issue: '付款状态需核对' },
  ];
  const safe = A.sandbox({ prepay: 20, penalty: 10, termDays: 30 }, findings, { stance: '甲方' });
  assert.equal(safe.simulated.length, 0);
  assert.ok(safe.after.overall > safe.before.overall, '消除原高风险且模拟参数合规，评分应上升');
  assert.equal(safe.delta, safe.after.overall - safe.before.overall);
  const risky = A.sandbox({ prepay: 80, penalty: 30, termDays: 120 }, findings, { stance: '甲方' });
  const rules = risky.simulated.map(item => item.rule);
  assert.ok(rules.includes('sandbox.prepay') && rules.includes('sandbox.penalty') && rules.includes('sandbox.term'));
  assert.ok(risky.simulated.every(item => item.role === '审查沙盘' && item.replacement));
  assert.ok(risky.after.overall < safe.after.overall);
  const seller = A.sandbox({ prepay: 10, penalty: 35, termDays: 70 }, [], { stance: '乙方' });
  const byRule = Object.fromEntries(seller.simulated.map(item => [item.rule, item.risk]));
  assert.equal(byRule['sandbox.prepay'], '中');
  assert.equal(byRule['sandbox.penalty'], '严重');
  assert.equal(byRule['sandbox.term'], '中');
  const shortTerm = A.sandbox({ termDays: 45 }, [], { stance: '中立' });
  assert.equal(shortTerm.simulated.find(item => item.rule === 'sandbox.term').risk, '低');
});

test('谈判辅助：必守/可交换/可让步分级与备选条款', () => {
  const findings = [
    { rule: 'r1', risk: '严重', issue: '责任全部由乙方承担', role: '立场审查', replacement: '责任以合同总价为限' },
    { rule: 'r2', risk: '高', issue: '付款账期 90 日', role: '立场审查', replacement: '验收合格后 30 日内支付' },
    { rule: 'r3', risk: '中', issue: '保密期限三年', role: '法务', basis: '请核对保密期限' },
    { rule: 'r4', risk: '低', issue: '通知方式单一', role: '法务' },
    { rule: 'r5', risk: '提示', issue: '文字可优化', role: '公文规范' },
  ];
  const brief = A.negotiationBrief(findings, { stance: '乙方' });
  assert.equal(brief.points.length, 5);
  assert.equal(brief.must.length, 2);
  assert.equal(brief.trade.length, 1);
  assert.equal(brief.concessions.length, 2);
  assert.equal(brief.points[0].issue, '责任全部由乙方承担');
  assert.equal(brief.points[0].priority, '底线（必须修改）');
  assert.match(brief.points[0].position, /责任以合同总价为限/);
  assert.match(brief.points[0].fallback, /暂停签署/);
  assert.equal(brief.points[0].clause, '责任以合同总价为限');
  assert.match(brief.summary, /必守 2 项/);
  assert.equal(A.negotiationBrief([], {}).points.length, 0);
});

class TestError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }

test('履约预警、知识图谱、风险金额与复审记录持久化（HTTP 实测 + 推送去重）', async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张三', department: '财务部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李四', department: '市场部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const contractBody = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：100000元',
    '交付日期：2026年5月1日', '验收日期：2026年5月10日', '合同有效期至 2026年6月30日', '质保期：24个月'].join('\n');
  const docs = new Map([['d1', { id: 'd1', title: '采购合同', level: '公开', body: contractBody, documentHash: 'd1-v1', owner: 'alice' }]]);
  server.service.listDocuments = (ctx = {}) => [...docs.values()].filter(doc => !doc.owner || doc.owner === ctx.actor || ['管理员', '审计员'].includes(ctx.role)).map(doc => ({ ...doc, deleted: false, tainted: false }));
  server.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.owner && doc.owner !== ctx.actor && !['管理员', '审计员'].includes(ctx.role)) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    return doc;
  };
  const tokens = {};
  for (const [i, name] of ['alice', 'bob', 'admin'].entries()) {
    const login = await fetch(server.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.8.0.' + (i + 1) }, body: JSON.stringify({ username: name, password: 'password123' }) });
    assert.equal(login.status, 200);
    tokens[name] = String(login.headers.get('set-cookie')).split(';')[0];
  }
  const post = async (pathname, body, as = 'alice') => {
    const response = await fetch(server.url + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  // 发布制度（含合同主体/编号，用于图谱抽取）
  const published = await post('/api/writing/workbench', { action: 'publish', doc: 'd1', category: '企业制度', expires: '2099-01-01', authority: '集团制度', effective: '2026-01-01', sources: ['d1'], sourceHashes: { d1: 'd1-v1' } }, 'admin');
  assert.equal(published.status, 200);
  // 案卷 + 操作（形成知识图谱关系）
  assert.equal((await post('/api/cases', { caseId: 'CASE-INTEL-1', title: '采购合同审查案卷', department: '财务部' })).status, 200);
  const command = await post('/api/commands', { command: '把周例会纪要整理一下，发到部门内网邮箱 team@corp.internal', tools: ['readDoc', 'summarize', 'sendInternalEmail'], documentIds: ['M2'], caseId: 'CASE-INTEL-1' });
  assert.equal(command.status, 200);
  // 复审登记：带 impact 的结论 + 自动抽取履约事项 + 金额量化
  const quote = '合同金额：100000元';
  const saved = await post('/api/writing/workbench', { action: 'record', title: '采购合同', body: contractBody, roles: ['法务', '财务'], sources: [], sourceHashes: {}, total: 0, pending: 0,
    findings: [{ role: '跨文件', start: contractBody.indexOf(quote), quote, issue: '合同金额存在不同表述', risk: '严重', rule: 'cross.field.total', impact: { type: '金额差异', amount: 5000 } }] });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.obligations, 4);
  assert.equal(saved.data.exposure.total && saved.data.exposure.total >= 5000, true);
  const stored = JSON.parse(server.service.store.db.prepare('SELECT findings FROM office_check_detail WHERE id=?').get(saved.data.id).findings);
  assert.equal(stored.find(item => item.rule === 'cross.field.total').impact.amount, 5000);

  // 履约预警列表与权限
  const list = await post('/api/writing/center', { action: 'obligations' });
  assert.equal(list.status, 200);
  assert.equal(list.data.items.length, 4);
  const statusByKind = Object.fromEntries(list.data.items.map(item => [item.kind, item.status]));
  assert.equal(statusByKind['交付'], '已逾期');
  assert.equal(statusByKind['验收'], '已逾期');
  assert.equal(statusByKind['合同到期'], '已逾期');
  assert.equal(statusByKind['质保到期'], '正常', '2028 年到期的质保事项尚未临近');
  const bobList = await post('/api/writing/center', { action: 'obligations' }, 'bob');
  assert.equal(bobList.data.items.length, 0);
  const first = list.data.items[0];
  assert.equal((await post('/api/writing/center', { action: 'obligation-done', id: first.id }, 'bob')).status, 403);
  const done = await post('/api/writing/center', { action: 'obligation-done', id: first.id });
  assert.equal(done.status, 200);
  assert.equal(done.data.items.find(item => item.id === first.id).status, '已完成');

  // 推送去重：每事项每日一次
  const calls = [];
  t.mock.method(writingPush, 'notify', async (_db, actors, review) => { calls.push([actors, review]); return true; });
  const db = server.service.store.db;
  const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
  const todayStr = today;
  const sent1 = await obligations.dispatch(db, (actor) => writingPush.notify(db, [actor], true), todayStr);
  assert.equal(sent1, 2, '剩余 2 项逾期待办当日首次提醒（已完成 1 项、2028 年质保不在此窗口）');
  assert.deepEqual(calls[0], [['alice'], true]);
  const sent2 = await obligations.dispatch(db, (actor) => writingPush.notify(db, [actor], true), todayStr);
  assert.equal(sent2, 0, '同日不重复提醒');
  const sent3 = await obligations.dispatch(db, (actor) => writingPush.notify(db, [actor], true), obligations.addDays(todayStr, 1));
  assert.equal(sent3, 2, '次日再次提醒');
  assert.equal(calls.length, 2);

  // 企业知识图谱：管理员全量；员工仅本人可见范围
  const adminGraph = await post('/api/writing/center', { action: 'knowledge-graph' }, 'admin');
  assert.equal(adminGraph.status, 200);
  const types = adminGraph.data.counts;
  assert.ok(types['人员'] >= 3 && types['部门'] >= 1 && types['案卷'] >= 1 && types['操作'] >= 1 && types['履约事项'] >= 3);
  assert.ok(types['制度'] >= 1 && types['单位'] >= 2 && types['合同编号'] >= 1);
  const edgeTypes = new Set(adminGraph.data.edges.map(edge => edge.type));
  for (const expected of ['甲方/买方', '乙方/卖方', '合同编号', '所属部门', '负责人', '经办', '关联案卷', '收件/往来', '来源审查']) {
    assert.ok(edgeTypes.has(expected), '图谱缺少关系：' + expected);
  }
  const aliceGraph = await post('/api/writing/center', { action: 'knowledge-graph' }, 'alice');
  const aliceNodes = new Set(aliceGraph.data.nodes.map(node => node.id));
  assert.ok(aliceNodes.has('person:alice') && aliceNodes.has('case:CASE-INTEL-1') && aliceNodes.has('doc:d1'));
  assert.ok(!aliceNodes.has('person:bob'), '普通账号图谱不应包含未关联的其他人员');
  const bobGraph = await post('/api/writing/center', { action: 'knowledge-graph' }, 'bob');
  const bobNodes = new Set(bobGraph.data.nodes.map(node => node.id));
  assert.ok(bobNodes.has('person:bob'));
  assert.ok(!bobNodes.has('case:CASE-INTEL-1') && !bobNodes.has('doc:d1'), '普通账号不应看到他人案卷与资料');
});

test('模型质量持续回归与细分指标评测脚本', () => {
  const quality = spawnSync(process.execPath, [path.resolve(__dirname, '../eval/review-quality.cjs')], { encoding: 'utf8' });
  assert.equal(quality.status, 0, quality.stderr);
  const q = JSON.parse(quality.stdout);
  assert.equal(q.clause.precision, 1);
  assert.equal(q.clause.recall, 1);
  assert.equal(q.clause.caseAccuracy, 1);
  assert.equal(q.citations.accuracy, 1);
  assert.equal(q.citations.coverage, 1);
  assert.equal(q.suggestions.accuracy, 1);
  assert.equal(q.severeRecall.recall, 1);
  const platform = spawnSync(process.execPath, [path.resolve(__dirname, '../eval/review-platform.cjs')], { encoding: 'utf8' });
  assert.equal(platform.status, 0, platform.stderr);

  const base = { overall: { accuracy: 0.9733, falsePositiveRate: 0.04, falseNegativeRate: 0.0133 } };
  assert.equal(regression.compare(base, base).pass, true);
  const accuracyDrop = regression.compare(base, { overall: { accuracy: 0.95, falsePositiveRate: 0.04, falseNegativeRate: 0.0133 } });
  assert.equal(accuracyDrop.pass, false);
  assert.ok(accuracyDrop.regressions.some(item => item.includes('accuracy')));
  const fprRise = regression.compare(base, { overall: { accuracy: 0.9733, falsePositiveRate: 0.07, falseNegativeRate: 0.0133 } });
  assert.equal(fprRise.pass, false);
  // 支持 review-quality 输出结构的细粒度指标对比
  const fineBase = { clause: { caseAccuracy: 1, precision: 1, recall: 1 }, citations: { accuracy: 1 }, suggestions: { accuracy: 1 }, severeRecall: { recall: 1 } };
  const fineDrop = regression.compare(fineBase, { clause: { caseAccuracy: 0.9, precision: 1, recall: 0.8 }, citations: { accuracy: 1 }, suggestions: { accuracy: 1 }, severeRecall: { recall: 1 } });
  assert.equal(fineDrop.pass, false);
  assert.ok(fineDrop.regressions.some(item => item.includes('clauseRecall')));
  assert.equal(regression.compare(base, { overall: { accuracy: 0.98, falsePositiveRate: 0.03, falseNegativeRate: 0.01 } }).pass, true);
  void TestError;
});
