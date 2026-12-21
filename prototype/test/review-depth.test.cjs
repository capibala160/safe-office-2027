'use strict';
// 审查深度与可靠性（v0.80）：审查覆盖率与漏审检测、证据充分性与反向验证、
// 合同条款依赖与冲突、制度效力层级与时间有效性、财务穿透式关联审查。
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../public/office-review-advanced.js');
const { review } = require('../public/office-review.js');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const jobs = require('../src/review-jobs.cjs');

const CONTRACT = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：113000元', '税率：13%', '数量：10台',
  '签订日期：2026年3月1日', '交付日期：2026年3月25日', '验收合格后付款。'].join('\n');
const QUOTE = ['报价单', '报价单位：四川乙仪器有限公司', '数量：10台', '单价：11300元', '合计：113000元', '税率：13%', '报价日期：2026年2月20日'].join('\n');
const INVOICE = ['增值税专用发票', '发票号码：12345678', '开票日期：2026年4月10日', '购买方：成都甲科技有限公司', '销售方：四川乙仪器有限公司', '金额：100000元', '税率：13%', '税额：13000元', '价税合计：113000元'].join('\n');
const ACCEPT = ['验收单', '项目名称：设备采购', '合同编号：HT-2026-001', '数量：10台', '验收结论：合格', '验收人：张三', '验收日期：2026年4月1日'].join('\n');
const BUDGET = ['采购申请单', '申请部门：研发部', '项目名称：设备采购', '预算金额：120000元', '采购内容：检测仪器', '数量：10台'].join('\n');
const PAY = ['银行付款回单', '付款方：成都甲科技有限公司', '收款方：四川乙仪器有限公司', '付款金额：60000元', '付款日期：2026年4月20日', '交易流水号：SN001', '付款状态：成功'].join('\n');

test('合同条款依赖分析：循环依赖、生效条件冲突、付款比例与期限倒挂', () => {
  const rules = (body) => A.clauseDependency(body, { docType: '合同' }).map(item => item.rule);
  assert.ok(rules('采购合同\n验收合格后15个工作日内支付货款。\n付款后10个工作日内组织验收。').includes('dependency.acceptPayCycle'));
  assert.ok(rules('采购合同\n交付并验收合格后支付货款。\n乙方应在收到全部货款后交付货物。').includes('dependency.payDeliveryCycle'));
  assert.ok(rules('采购合同\n收到发票后10日内付款。\n甲方付款后5个工作日内开具发票。').includes('dependency.invoicePayCycle'));
  assert.ok(!rules('采购合同\n合同签订后支付全部货款。\n乙方在收到全部货款后交付货物。').includes('dependency.payDeliveryCycle'), '正常预付款不应当是循环依赖');
  assert.ok(rules('采购合同\n本合同自甲方支付全部货款后生效。\n验收合格后支付货款。').includes('dependency.effectiveCycle'));
  assert.ok(rules('采购合同\n本合同自双方签字盖章之日起生效。\n本合同自甲方付清全部款项后生效。').includes('dependency.effectiveConflict'));
  const gap = A.clauseDependency('采购合同\n合同签订后支付合同总价的30%作为预付款；验收合格后支付合同总价的50%作为尾款。', { docType: '合同' });
  assert.ok(gap.some(item => item.rule === 'dependency.paymentSum' && item.risk === '高' && /80%/.test(item.issue)));
  assert.deepEqual(rules('采购合同\n合同签订后支付合同总价的30%作为预付款；验收合格后支付至合同总价的95%；剩余5%作为质保金。'), [], '累计表述“支付至”不误报');
  assert.deepEqual(rules('采购合同\n预付款40%；验收合格后支付60%作为尾款。'), [], '合计 100% 不报');
  const over = A.clauseDependency('采购合同\n预付款50%；验收合格后支付60%作为尾款。', { docType: '合同' });
  assert.ok(over.some(item => item.rule === 'dependency.paymentSum' && item.risk === '严重'));
  assert.ok(rules('采购合同\n本合同有效期至2026年4月1日。\n交付日期：2026年5月1日。').includes('dependency.deadlineAfterTerm'));
  assert.ok(rules('采购合同\n乙方应在交付前完成验收。').includes('dependency.acceptBeforeDelivery'));
  assert.ok(rules('采购合同\n甲方支付定金5万元。任何一方违约的，应支付违约金。').includes('dependency.depositPenalty'));
  // 标准完整合同（现行模板）不产生依赖冲突
  const full = ['甲方（全称）：A公司', '乙方（全称）：B公司', '标的：设备X1，规格型号A，质量合格', '合同金额：113000元',
    '付款方式：合同签订后 5 个工作日内支付合同总价的 30% 作为预付款；标的交付并验收合格、乙方开具合法有效的增值税发票后 15 个工作日内支付至合同总价的 95%；剩余 5% 作为质保金，于质保期满后 10 个工作日内无息付清。',
    '乙方应于 2026年5月1日 前将全部标的交付至甲方指定地点。', '验收：甲方应在收到标的之日起 10 个工作日内按本合同约定标准组织验收。',
    '违约责任：任何一方违反本合同约定的，应承担违约责任，违约金累计不超过合同总价的 10%。', '争议解决：协商不成的，向人民法院提起诉讼。',
    '生效：本合同自双方法定代表人或授权代表签字并加盖公章之日起生效；一式肆份。'].join('\n');
  assert.deepEqual(A.clauseDependency(full, { docType: '合同' }), []);
  // review(advanced) 自动包含条款依赖
  return review('采购合同\n验收合格后付款。\n付款后组织验收。', ['法务'], [], { advanced: true, title: '采购合同', docType: '合同', clauses: false })
    .then(items => assert.ok(items.some(item => item.rule === 'dependency.acceptPayCycle' && item.role === '条款依赖')));
});

test('财务穿透式审查：采购预算→合同→验收→发票→付款回单资金链条', () => {
  const good = A.crossReview(CONTRACT, [{ id: 'B', title: '采购申请单', body: BUDGET }, { id: 'I', title: '发票', body: INVOICE },
    { id: 'A', title: '验收单', body: ACCEPT }, { id: 'P', title: '付款回单', body: PAY }], { title: '采购合同', docType: '合同' });
  assert.deepEqual(good.filter(item => item.role === '财务穿透'), [], '资金链条一致时不应有穿透问题');
  const badSelect = A.crossReview(CONTRACT, [{ id: 'B', title: '采购申请单', body: BUDGET.replace('120000', '100000') },
    { id: 'I', title: '发票', body: INVOICE }, { id: 'A', title: '验收单', body: ACCEPT.replace('合格', '不合格') },
    { id: 'P', title: '付款回单', body: PAY.replace('60000', '120000') }], { title: '采购合同', docType: '合同' })
    .filter(item => item.role === '财务穿透');
  const rules = new Set(badSelect.map(item => item.rule));
  for (const expected of ['trace.budgetExceed', 'trace.paidExceedContract', 'trace.paidExceedInvoice', 'trace.acceptFailedPaid']) {
    assert.ok(rules.has(expected), '应识别 ' + expected + '，实际：' + [...rules].join(','));
  }
  for (const item of badSelect) {
    assert.equal(CONTRACT.slice(item.start, item.start + item.quote.length), item.quote);
    assert.ok(Array.isArray(item.citations) && item.citations.length >= 1);
  }
  assert.ok(badSelect.find(item => item.rule === 'trace.budgetExceed').risk === '严重');
  // 付款状态异常、付款早于签署/开票、无发票、无验收单
  const failed = A.crossReview(CONTRACT, [{ id: 'P', title: '付款回单', body: PAY.replace('成功', '失败').replace('2026年4月20日', '2026年2月1日') }, { id: 'A', title: '验收单', body: ACCEPT }], { title: '采购合同', docType: '合同' });
  const failedRules = new Set(failed.map(item => item.rule));
  assert.ok(failedRules.has('trace.paymentFailed'));
  assert.ok(failedRules.has('trace.payBeforeSign'));
  assert.ok(failedRules.has('trace.invoiceNoPay'));
  const earlyPay = A.crossReview(CONTRACT, [{ id: 'P', title: '付款回单', body: PAY.replace('2026年4月20日', '2026年3月5日') }, { id: 'I', title: '发票', body: INVOICE }, { id: 'A', title: '验收单', body: ACCEPT }], { title: '采购合同', docType: '合同' });
  assert.ok(earlyPay.some(item => item.rule === 'trace.payBeforeInvoice' && item.risk === '中'));
  const noAccept = A.crossReview(CONTRACT, [{ id: 'P', title: '付款回单', body: PAY }, { id: 'I', title: '发票', body: INVOICE }], { title: '采购合同', docType: '合同' });
  assert.ok(noAccept.some(item => item.rule === 'trace.acceptMissing' && item.risk === '中'));
});

test('审查覆盖率与漏审检测：章节、表格、附件与补充审查覆盖', () => {
  const body = ['第一条 标的', '设备一台', '第二条 付款', '验收合格后付款', '第三条 保密', '双方保密', '附件：验收清单',
    '| 项目 | 金额 |', '|---|---|', '| 设备 | 100 |'].join('\n');
  const findings = [{ start: 2, quote: '标的', issue: '示例', rule: 'missing.合同.parties', risk: '高' }];
  const local = A.analyzeCoverage(body, findings, { modelCovered: false });
  assert.ok(local.ratio < 100);
  assert.equal(local.localScanned, true);
  assert.equal(local.modelCovered, false);
  assert.equal(local.tables, 1);
  assert.deepEqual(local.attachments, ['附件「验收清单」']);
  const kinds = local.missed.map(item => item.kind);
  assert.ok(kinds.includes('clause') && kinds.includes('table') && kinds.includes('attachment'));
  assert.equal(local.missed.find(item => item.kind === 'attachment').supplemental, false);
  assert.equal(local.missed.find(item => item.kind === 'table').supplemental, true);
  const clauseMiss = local.missed.find(item => item.kind === 'clause');
  assert.ok(clauseMiss.topics.includes('付款与结算'));
  assert.equal(body.slice(clauseMiss.start, clauseMiss.end).includes('验收合格后付款'), true);
  // 模型覆盖全文：章节与表格不再计为漏审，附件仍提示
  const deep = A.analyzeCoverage(body, [], { modelCovered: true });
  assert.deepEqual(deep.missed.map(item => item.kind), ['attachment']);
  assert.equal(deep.ratio, Math.round(100 * (3 + 1) / (3 + 1 + 1)));
  // 对单个未覆盖章节补充审查后，仅该章节计入已覆盖
  const supplemented = A.analyzeCoverage(body, findings, { modelCovered: false, extraCovered: [clauseMiss.start] });
  assert.ok(!supplemented.missed.some(item => item.kind === 'clause' && item.start === clauseMiss.start));
  assert.ok(supplemented.ratio > local.ratio);
});

test('证据充分性判断与反向验证', () => {
  const deterministic = A.assessEvidence({ rule: 'missing.合同.breach', issue: '缺失条款：违约责任', risk: '严重', quote: '合同', citations: [{ kind: '规则' }, { kind: '标准', revision: 2 }] });
  assert.equal(deterministic.level, '充分');
  assert.ok(deterministic.score >= 0.7);
  const deterministicOnly = A.assessEvidence({ rule: 'finance.sum', issue: '加总不符', risk: '高', quote: '2500元', citations: [{ kind: '原文' }] });
  assert.equal(deterministicOnly.level, '基本充分');
  assert.ok(deterministicOnly.missing.includes('未匹配到制度/法规依据'));
  const claim = A.assessEvidence({ rule: 'finance.paid_status', issue: '付款状态需核对', risk: '中', quote: '已支付', citations: [{ kind: '原文' }] });
  assert.equal(claim.level, '不足');
  assert.ok(claim.missing.some(item => item.includes('原始凭证')));
  const modelSingle = A.assessEvidence({ rule: 'model.法务.矛盾', issue: '模型建议复核', risk: '中', quote: 'x', citations: [{ kind: '原文' }] });
  assert.equal(modelSingle.level, '不足');
  assert.ok(modelSingle.missing.some(item => item.includes('单模型')));
  const modelDual = A.assessEvidence({ rule: 'model.法务.矛盾', issue: '双模型一致建议复核', risk: '中', quote: 'x', citations: [{ kind: '原文' }] });
  assert.equal(modelDual.level, '基本充分');
  const modelWithStd = A.assessEvidence({ rule: 'model.法务.矛盾', issue: '双模型一致建议复核', risk: '中', quote: 'x', citations: [{ kind: '原文' }, { kind: '标准' }] });
  assert.equal(modelWithStd.level, '基本充分');
  // 反向验证
  const body = '款项尚未支付，拟于验收后支付，但拟已支付。';
  const negated = A.counterVerify({ rule: 'finance.paid_status', issue: '付款状态需核对', quote: '已支付', start: body.indexOf('已支付') }, { body });
  assert.equal(negated.verdict, '可推翻');
  assert.match(negated.evidence[0].reason, /否定/);
  const exception = A.counterVerify({ rule: 'stance.sellerNoLiability', issue: '乙方责任被完全免除', quote: '乙方不承担任何责任', start: 7 },
    { body: '除不可抗力外，乙方不承担任何责任。' });
  assert.equal(exception.verdict, '可推翻');
  const wording = A.counterVerify({ rule: 'cross.field.total', issue: '合同金额存在不同表述', quote: '合同金额：100元', start: 0, citations: [{ kind: '对照材料', quote: '不含税金额：90元' }] },
    { body: '合同金额：100元（含税）' });
  assert.equal(wording.verdict, '弱化');
  const supported = A.counterVerify({ rule: 'finance.paid_status', issue: '付款状态需核对', quote: '已支付', start: 2 },
    { body: '款项已支付。', references: [{ title: '银行付款回单', body: '付款金额：60000元，交易状态：成功，已支付。' }] });
  assert.equal(supported.verdict, '弱化');
  assert.equal(supported.evidence[0].source, '对照材料');
  const clean = A.counterVerify({ rule: 'finance.sum', issue: '加总不符', quote: '2500元', start: 0 }, { body: '2500元' });
  assert.equal(clean.verdict, '维持');
});

class TestError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }

test('制度效力层级、时间有效性、冲突检测与发布校验（HTTP 实测）', async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'admin', role: '管理员', salt, hash }, { username: 'alice', role: '员工', salt, hash },
  ] });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const docs = new Map(Object.entries({
    d1: { id: 'd1', title: '集团差旅制度', level: '公开', body: '住宿费每天限额500元。', documentHash: 'd1-v1' },
    d2: { id: 'd2', title: '部门差旅细则', level: '公开', body: '住宿费每天限额600元。', documentHash: 'd2-v1' },
    d4: { id: 'd4', title: '采购管理办法', level: '公开', body: '单项采购超过5万元须公开招标。', documentHash: 'd4-v1' },
    d5: { id: 'd5', title: '部门采购细则', level: '公开', body: '单项采购超过8万元须公开招标。', documentHash: 'd5-v1' },
  }));
  server.service.listDocuments = () => [...docs.values()].map(doc => ({ ...doc, deleted: false, tainted: false }));
  server.service.getDocument = id => docs.get(id);
  const tokenOf = username => auth.login(username, 'password123').token;
  const adminToken = tokenOf('admin');
  const aliceToken = tokenOf('alice');
  const post = async (path, body, token = adminToken) => {
    const response = await fetch(server.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sfc_session=' + token }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const publish = async (doc, extra) => {
    const file = docs.get(doc);
    return post('/api/writing/workbench', { action: 'publish', doc, category: '企业制度', expires: '2099-01-01',
      sources: [doc], sourceHashes: { [doc]: file.documentHash }, ...extra });
  };
  // 发布校验：非法效力层级 / 生效日期
  assert.equal((await publish('d1', { authority: '最高效力', effective: '2026-01-01' })).status, 400);
  assert.equal((await publish('d1', { authority: '集团制度', effective: '2026-13-40' })).status, 400);
  assert.equal((await publish('d1', { authority: '集团制度', effective: '2026-01-01' })).status, 200);
  assert.equal((await publish('d2', { authority: '部门规定', effective: '2026-02-01' })).status, 200);
  assert.equal((await publish('d4', { authority: '集团制度', effective: '2025-01-01' })).status, 200);
  assert.equal((await publish('d5', { authority: '部门规定', effective: '2025-06-01' })).status, 200);

  // 效力层级过滤 + 命中字段携带效力层级/生效日期
  const filtered = await post('/api/writing/center', { action: 'search', query: '住宿费每天限额', authority: '部门规定' }, aliceToken);
  assert.equal(filtered.status, 200);
  assert.equal(filtered.data.temporal, false);
  assert.ok(filtered.data.hits.length >= 1);
  assert.ok(filtered.data.hits.every(hit => hit.doc === 'd2' && hit.authority === '部门规定' && hit.effective === '2026-02-01'));

  // 时间有效性：d1 更新为 v2（法规，住宿费 700 元，2026-06-01 生效）
  docs.set('d1', { id: 'd1', title: '集团差旅制度', level: '公开', body: '住宿费每天限额700元。', documentHash: 'd1-v2' });
  assert.equal((await publish('d1', { revision: 1, authority: '法律法规', effective: '2026-06-01' })).status, 200);
  const current = await post('/api/writing/center', { action: 'search', query: '住宿费每天限额' }, aliceToken);
  const currentD1 = current.data.hits.find(hit => hit.doc === 'd1');
  assert.equal(currentD1.revision, 2);
  assert.equal(currentD1.authority, '法律法规');
  assert.match(currentD1.quote, /700/);
  const past = await post('/api/writing/center', { action: 'search', query: '住宿费每天限额', asOf: '2026-03-01' }, aliceToken);
  assert.equal(past.data.temporal, true);
  assert.equal(past.data.asOf, '2026-03-01');
  const pastD1 = past.data.hits.find(hit => hit.doc === 'd1');
  assert.equal(pastD1.revision, 1);
  assert.equal(pastD1.authority, '集团制度');
  assert.equal(pastD1.effective, '2026-01-01');
  assert.match(pastD1.quote, /500/);
  const before = await post('/api/writing/center', { action: 'search', query: '住宿费每天限额', asOf: '2025-12-01' }, aliceToken);
  assert.equal(before.data.temporal, true);
  assert.ok(before.data.hits.every(hit => hit.doc !== 'd1'), '尚未生效的版本不应被检索');

  // 制度冲突检测：按业务日期选取有效版本并给出效力层级建议
  const conflictNow = await post('/api/writing/center', { action: 'standard-conflicts', asOf: '2026-12-21' }, aliceToken);
  assert.equal(conflictNow.status, 200);
  const travelNow = conflictNow.data.conflicts.find(item => item.topic === '差旅住宿');
  assert.ok(travelNow, '当前有效版本（700/法规 vs 600/部门规定）应检出冲突');
  assert.equal(travelNow.values.length, 2);
  assert.equal(travelNow.recommended[0].authority, '法律法规');
  assert.equal(travelNow.recommended[0].raw, '700元');
  const conflictPast = await post('/api/writing/center', { action: 'standard-conflicts', asOf: '2026-03-01' }, aliceToken);
  const travelPast = conflictPast.data.conflicts.find(item => item.topic === '差旅住宿');
  assert.ok(travelPast.values.some(item => item.revision === 1 && item.raw === '500元' && item.authority === '集团制度'));
  assert.ok(travelPast.values.some(item => item.title === '部门差旅细则' && item.raw === '600元'));
  const conflictEarly = await post('/api/writing/center', { action: 'standard-conflicts', asOf: '2025-03-01' }, aliceToken);
  assert.equal(conflictEarly.data.conflicts.length, 0, '2025-03-01 仅采购管理办法生效，无冲突');
  const conflictDept = await post('/api/writing/center', { action: 'standard-conflicts', authority: '部门规定' }, aliceToken);
  assert.equal(conflictDept.data.conflicts.length, 0);
});

test('复审记录保存覆盖率/证据/反向验证；后台会审同步生成质量信息', async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', salt, hash }] });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const token = auth.login('alice', 'password123').token;
  const body = '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：113000元\n验收合格后付款。\n付款后组织验收。';
  const coverage = { ratio: 50, covered: 1, total: 2, modelCovered: false, localScanned: true, tables: 0, attachments: [],
    missed: [{ kind: 'clause', title: '第三条 保密', line: 8, topics: ['保密与知识产权'], reason: '本地规则未命中且未经模型复核', supplemental: true }] };
  const quote = '合同金额：113000元';
  const findings = [{ role: '跨文件', start: body.indexOf(quote), quote, issue: '合同金额存在不同表述', risk: '严重',
    rule: 'cross.field.total', kind: '跨文件', replacement: '合同金额：120000元。',
    citations: [{ kind: '对照材料', title: '报价单', docType: '报价单', line: 5, quote: '合计：126000元' }],
    evidence: { score: 0.8, level: '充分', reasons: ['命中确定性规则'], missing: [] },
    counter: { verdict: '维持', evidence: [], checked: ['原文上下文'] } }];
  const record = await fetch(server.url + '/api/writing/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sfc_session=' + token },
    body: JSON.stringify({ action: 'record', title: '采购合同', body, roles: ['法务'], sources: [], sourceHashes: {}, total: 0, pending: 0, findings, decisions: [], coverage, mode: 'fast', stance: '中立' }) });
  assert.equal(record.status, 200);
  const saved = await record.json();
  assert.equal(saved.coverage.ratio, 50);
  assert.equal(saved.coverage.missed[0].kind, 'clause');
  const db = server.service.store.db;
  const stored = JSON.parse(db.prepare('SELECT findings FROM office_check_detail WHERE id=?').get(saved.id).findings);
  const cross = stored.find(item => item.rule === 'cross.field.total');
  assert.equal(cross.evidence.level, '充分');
  assert.equal(cross.counter.verdict, '维持');
  assert.equal(cross.citations[0].title, '报价单');
  // 服务端强制复核产生的结论由服务端评估证据充分性并做反向验证
  const mandatory = stored.find(item => item.rule && item.rule.startsWith('dependency.'));
  assert.ok(mandatory, '应包含服务端条款依赖结论');
  assert.ok(['充分', '基本充分', '不足'].includes(mandatory.evidence.level));
  assert.ok(['维持', '弱化', '可推翻'].includes(mandatory.counter.verdict));
  assert.ok(db.prepare('SELECT coverage FROM office_check_meta WHERE check_id=?').get(saved.id).coverage.includes('"ratio":50'));
  const historyResponse = await (await fetch(server.url + '/api/writing/workbench', { headers: { Cookie: 'sfc_session=' + token } })).json();
  assert.ok(historyResponse.history.some(item => item.id === saved.id && item.coverage && item.coverage.ratio === 50));

  // 后台会审：快速模式带证据/反向验证/覆盖率；深度模式覆盖全文
  const service = server.service;
  const contract = '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：100元。\n验收合格后付款。\n付款后组织验收。';
  db.prepare("INSERT OR REPLACE INTO writing_spaces VALUES ('alice',1,'rows')").run();
  db.prepare("INSERT OR REPLACE INTO writing_drafts VALUES ('alice',0,?)").run(JSON.stringify({ title: '采购合同', body: contract, history: [], sources: [] }));
  const enqueue = async (extra) => jobs.handle(db, 'alice', false, { action: 'bg-enqueue', version: 1, items: [0], roles: ['法务'], ...extra }, TestError).jobs[0];
  const view = id => jobs.handle(db, 'alice', false, { action: 'bg-jobs' }, TestError).jobs.find(job => job.id === id);
  const fast = await enqueue({ mode: 'fast' });
  await jobs.tick(service, { primary: async () => '[]', secondary: null });
  const fastView = view(fast.id);
  assert.ok(fastView.result.coverage && fastView.result.coverage.modelCovered === false);
  assert.ok(fastView.result.local.every(item => item.evidence && item.counter));
  assert.ok(fastView.result.local.some(item => item.rule === 'dependency.acceptPayCycle'));
  const deep = await enqueue({ mode: 'standard' });
  await jobs.tick(service, { primary: async () => JSON.stringify([{ kind: '矛盾', quote: '合同金额：100元', question: '金额是否完整？' }]), secondary: null });
  const deepView = view(deep.id);
  assert.equal(deepView.result.coverage.modelCovered, true);
  assert.ok(deepView.result.findings.every(item => item.evidence && item.counter));
});
