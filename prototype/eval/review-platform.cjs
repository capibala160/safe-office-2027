#!/usr/bin/env node
'use strict';

// 企业级审查平台（v0.79）离线合成评测：跨文件一致性、缺失条款、合同立场、五级风险评分。
// 仅用于回归与能力演示，不代表真实业务准确率；真实样本评测口径见 docs/128、docs/131。
// 运行：node eval/review-platform.cjs

const adv = require('../public/office-review-advanced.js');

function prf(tp, fp, fn) {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision && recall ? 2 * precision * recall / (precision + recall) : null;
  return { tp, fp, fn, precision, recall, f1 };
}
function evaluateScenarios(scenarios, run) {
  let tp = 0, fp = 0, fn = 0;
  const rows = [];
  for (const scenario of scenarios) {
    const expected = new Set(scenario.expect);
    const found = new Set(run(scenario));
    const hit = [...expected].filter(rule => found.has(rule));
    const extra = [...found].filter(rule => !expected.has(rule));
    const missed = [...expected].filter(rule => !found.has(rule));
    tp += hit.length; fp += extra.length; fn += missed.length;
    rows.push({ name: scenario.name, ok: extra.length === 0 && missed.length === 0, expected: [...expected], found: [...found], extra, missed });
  }
  return { metrics: prf(tp, fp, fn), rows };
}

const CONTRACT = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：113000元', '税率：13%', '数量：10台',
  '签订日期：2026年3月1日', '交付日期：2026年3月25日', '验收合格后付款。'].join('\n');
const QUOTE = ['报价单', '报价单位：四川乙仪器有限公司', '数量：10台', '单价：11300元', '合计：113000元', '税率：13%', '报价日期：2026年2月20日'].join('\n');
const INVOICE = ['增值税专用发票', '发票号码：12345678', '开票日期：2026年4月10日', '购买方：成都甲科技有限公司', '销售方：四川乙仪器有限公司', '金额：100000元', '税率：13%', '税额：13000元', '价税合计：113000元'].join('\n');
const ACCEPT = ['验收单', '项目名称：设备采购', '合同编号：HT-2026-001', '数量：10台', '验收结论：合格', '验收人：张三', '验收日期：2026年4月1日'].join('\n');

const crossScenarios = [
  { name: '四单一致（合同/报价单/发票/验收单）', body: CONTRACT, refs: [{ title: '报价单', body: QUOTE }, { title: '发票', body: INVOICE }, { title: '验收单', body: ACCEPT }], expect: [] },
  { name: '合同金额与报价单不一致', body: CONTRACT.replace('113000元', '120000元'), refs: [{ title: '报价单', body: QUOTE }], expect: ['cross.field.total'] },
  { name: '报价单单价×数量与总价不符', body: CONTRACT, refs: [{ title: '报价单', body: QUOTE.replace('单价：11300元', '单价：12500元') }], expect: ['cross.quoteArithmetic'] },
  { name: '发票税额与税率计算不符', body: CONTRACT, refs: [{ title: '发票', body: INVOICE.replace('税额：13000元', '税额：12000元') }], expect: ['cross.invoiceTax', 'cross.invoiceTotal'] },
  { name: '发票金额超过合同金额', body: CONTRACT, refs: [{ title: '发票', body: INVOICE.replace('金额：100000元', '金额：115000元').replace('税额：13000元', '税额：14950元').replace('价税合计：113000元', '价税合计：129950元') }], expect: ['cross.invoiceOverContract'] },
  { name: '发票金额小于合同金额（提示核对分期）', body: CONTRACT, refs: [{ title: '发票', body: INVOICE.replace('金额：100000元', '金额：90000元').replace('税额：13000元', '税额：11700元').replace('价税合计：113000元', '价税合计：101700元') }], expect: ['cross.invoiceLessContract'] },
  { name: '验收数量超过合同数量', body: CONTRACT, refs: [{ title: '验收单', body: ACCEPT.replace('数量：10台', '数量：12台') }], expect: ['cross.acceptOverQuantity'] },
  { name: '验收日期早于交付日期', body: CONTRACT, refs: [{ title: '验收单', body: ACCEPT.replace('验收日期：2026年4月1日', '验收日期：2026年3月20日') }], expect: ['cross.acceptBeforeDelivery'] },
  { name: '验收结论不合格', body: CONTRACT, refs: [{ title: '验收单', body: ACCEPT.replace('验收结论：合格', '验收结论：不合格') }], expect: ['cross.acceptFailed'] },
  { name: '开票日期早于合同签署日期', body: CONTRACT, refs: [{ title: '发票', body: INVOICE.replace('开票日期：2026年4月10日', '开票日期：2026年2月10日') }], expect: ['cross.invoiceBeforeSign'] },
  { name: '买方主体名称不一致', body: CONTRACT, refs: [{ title: '发票', body: INVOICE.replace('购买方：成都甲科技有限公司', '购买方：成都丙贸易有限公司') }], expect: ['cross.field.buyer'] },
];
const cross = evaluateScenarios(crossScenarios, scenario => adv.crossReview(scenario.body, scenario.refs, { title: '采购合同', docType: '合同' }).map(item => item.rule));

// 缺失条款：以“关键词最小化”的完整合同为基线，逐条删除一行，验证只报缺失的那一条
const FULL_LINES = [
  ['parties', '甲方：A公司'], ['parties', '乙方：B公司'],
  ['subject', '标的：设备X1，规格型号A，质量合格'],
  ['price', '合同金额：113000元'],
  ['payment', '付款方式：合同签订后预付30%，余款30日内付清'],
  ['delivery', '交付日期：2026年5月1日'],
  ['acceptance', '验收：按标准验收合格'],
  ['breach', '违约责任：违约方按约定承担违约金'],
  ['dispute', '争议解决：协商不成向人民法院起诉'],
  ['force', '不可抗力：依法处理'],
  ['confidential', '保密：双方承担保密义务'],
  ['effect', '生效：双方盖章之日起生效，一式两份'],
  ['termination', '解除：协商一致可解除合同'],
  ['notice', '通知：书面通知送达'],
];
const baselineContract = FULL_LINES.map(([, line]) => line).join('\n');
const missingScenarios = [{ name: '完整合同（全部条款齐备）', body: baselineContract, expect: [] }];
for (const id of [...new Set(FULL_LINES.map(([clause]) => clause))]) {
  const removed = FULL_LINES.filter(([clause]) => clause !== id).map(([, line]) => line).join('\n');
  missingScenarios.push({ name: '删除：' + id, body: removed, expect: ['missing.合同.' + id] });
}
const missing = evaluateScenarios(missingScenarios, scenario =>
  adv.missingClauses(scenario.body, { title: '采购合同', docType: '合同' }).map(item => item.rule));

const stanceScenarios = [
  { name: '甲方：100% 预付/乙方免责', stance: '甲方', body: '采购合同\n合同签订后支付全部货款。乙方不承担任何责任。', expect: ['stance.advanceFull', 'stance.sellerNoLiability'] },
  { name: '甲方：默示验收与无限责任', stance: '甲方', body: '采购合同\n甲方承担一切损失。未在3日内答复视为验收合格。', expect: ['stance.buyerUnlimited', 'stance.deemedAccept'] },
  { name: '乙方：90 日账期与单方解除', stance: '乙方', body: '采购合同\n验收合格后90日内支付全部货款。甲方有权随时单方解除合同。', expect: ['stance.payAfterAcceptLong', 'stance.buyerUnilateral'] },
  { name: '乙方：违约金 30% 与定金 30%', stance: '乙方', body: '采购合同\n乙方违约金30%。定金30%。', expect: ['stance.penaltyHigh', 'stance.depositHigh'] },
  { name: '乙方：背靠背付款与全部损失', stance: '乙方', body: '采购合同\n待第三方付款后再向乙方支付。乙方承担一切损失。', expect: ['stance.payBackToBack', 'stance.sellerFullLoss'] },
  { name: '中立立场不输出立场结论', stance: '中立', body: '采购合同\n合同签订后支付全部货款。', expect: [] },
];
const stance = evaluateScenarios(stanceScenarios, scenario => adv.stanceReview(scenario.body, { stance: scenario.stance, docType: '合同' }).map(item => item.rule));

// 合同条款依赖与冲突（v0.80）
const dependencyScenarios = [
  { name: '验收与付款循环', body: '采购合同\n验收合格后15日内支付货款。\n付款后10日内组织验收。', expect: ['dependency.acceptPayCycle'] },
  { name: '交付与付款循环', body: '采购合同\n交付并验收合格后支付货款。\n乙方应在收到全部货款后交付货物。', expect: ['dependency.payDeliveryCycle'] },
  { name: '正常预付款（单向）', body: '采购合同\n合同签订后支付全部货款。\n乙方在收到全部货款后交付货物。', expect: [] },
  { name: '生效条件与履行顺序循环', body: '采购合同\n本合同自甲方支付全部货款后生效。\n验收合格后支付货款。', expect: ['dependency.effectiveCycle'] },
  { name: '生效条件表述不一致', body: '采购合同\n本合同自双方签字盖章之日起生效。\n本合同自甲方付清全部款项后生效。', expect: ['dependency.effectiveConflict'] },
  { name: '付款比例缺口', body: '采购合同\n合同签订后支付合同总价的30%作为预付款；验收合格后支付合同总价的50%作为尾款。', expect: ['dependency.paymentSum'] },
  { name: '付款比例累计表述不误报', body: '采购合同\n合同签订后支付合同总价的30%作为预付款；验收合格后支付至合同总价的95%；剩余5%作为质保金。', expect: [] },
  { name: '交付晚于合同有效期', body: '采购合同\n本合同有效期至2026年4月1日。\n交付日期：2026年5月1日。', expect: ['dependency.deadlineAfterTerm'] },
  { name: '交付前验收', body: '采购合同\n乙方应在交付前完成验收。', expect: ['dependency.acceptBeforeDelivery'] },
  { name: '定金与违约金并存', body: '采购合同\n甲方支付定金5万元。任何一方违约的，应支付违约金。', expect: ['dependency.depositPenalty'] },
];
const dependency = evaluateScenarios(dependencyScenarios, scenario => adv.clauseDependency(scenario.body, { docType: '合同' }).map(item => item.rule));

// 财务穿透式关联审查（v0.80）
const BUDGET = ['采购申请单', '申请部门：研发部', '项目名称：设备采购', '预算金额：120000元', '采购内容：检测仪器', '数量：10台'].join('\n');
const PAY = ['银行付款回单', '付款方：成都甲科技有限公司', '收款方：四川乙仪器有限公司', '付款金额：60000元', '付款日期：2026年4月20日', '交易流水号：SN001', '付款状态：成功'].join('\n');
const trace = (refs, contract = CONTRACT) => adv.crossReview(contract, refs, { title: '采购合同', docType: '合同' }).filter(item => item.role === '财务穿透').map(item => item.rule);
const traceScenarios = [
  { name: '资金链条一致（预算/合同/验收/发票/付款）', expect: [],
    run: () => trace([{ title: '采购申请单', body: BUDGET }, { title: '发票', body: INVOICE }, { title: '验收单', body: ACCEPT }, { title: '付款回单', body: PAY }]) },
  { name: '合同金额超过预算', expect: ['trace.budgetExceed'],
    run: () => trace([{ title: '采购申请单', body: BUDGET.replace('120000', '100000') }]) },
  { name: '累计付款超过合同与发票金额', expect: ['trace.paidExceedContract', 'trace.paidExceedInvoice'],
    run: () => trace([{ title: '发票', body: INVOICE }, { title: '验收单', body: ACCEPT }, { title: '付款回单', body: PAY.replace('60000', '120000') }]) },
  { name: '验收不合格但已付款', expect: ['trace.acceptFailedPaid'],
    run: () => trace([{ title: '发票', body: INVOICE }, { title: '验收单', body: ACCEPT.replace('合格', '不合格').replace('验收日期：2026年4月1日', '验收日期：2026年3月30日') }, { title: '付款回单', body: PAY }]) },
  { name: '付款状态失败且早于合同签署', expect: ['trace.paymentFailed', 'trace.payBeforeSign', 'trace.invoiceNoPay'],
    run: () => trace([{ title: '验收单', body: ACCEPT }, { title: '付款回单', body: PAY.replace('成功', '失败').replace('2026年4月20日', '2026年2月1日') }]) },
  { name: '付款早于发票日期', expect: ['trace.payBeforeInvoice'],
    run: () => trace([{ title: '发票', body: INVOICE }, { title: '验收单', body: ACCEPT }, { title: '付款回单', body: PAY.replace('2026年4月20日', '2026年3月5日') }]) },
  { name: '已付款但未提供验收单', expect: ['trace.acceptMissing'],
    run: () => trace([{ title: '发票', body: INVOICE }, { title: '付款回单', body: PAY }]) },
];
const financial = evaluateScenarios(traceScenarios.map(item => ({ ...item, expect: item.expect })), scenario => scenario.run());

// 可靠性：证据充分性、反向验证、覆盖率、制度冲突（v0.80）
const reliability = [];
const rel = (name, ok) => reliability.push({ name, ok: !!ok });
const ev1 = adv.assessEvidence({ rule: 'missing.合同.breach', risk: '严重', quote: '合同', citations: [{ kind: '规则' }, { kind: '标准' }] });
rel('确定性规则 + 标准依据 → 证据充分', ev1.level === '充分');
rel('断言类规则缺少原始凭证 → 证据不足', adv.assessEvidence({ rule: 'finance.paid_status', risk: '中', quote: '已支付', citations: [{ kind: '原文' }] }).level === '不足');
rel('单模型意见 → 证据不足', adv.assessEvidence({ rule: 'model.法务.矛盾', issue: '模型建议复核', risk: '中', quote: 'x' }).level === '不足');
rel('双模型一致意见 → 基本充分', adv.assessEvidence({ rule: 'model.法务.矛盾', issue: '双模型一致建议复核', risk: '中', quote: 'x' }).level === '基本充分');
const negBody = '款项尚未支付，拟于验收后支付，但拟已支付。';
rel('反向验证：同句否定表述 → 可推翻', adv.counterVerify({ rule: 'finance.paid_status', issue: '付款状态需核对', quote: '已支付', start: negBody.indexOf('已支付') }, { body: negBody }).verdict === '可推翻');
rel('反向验证：例外约定 → 可推翻', adv.counterVerify({ rule: 'stance.sellerNoLiability', issue: 'x', quote: '乙方不承担任何责任', start: 7 }, { body: '除不可抗力外，乙方不承担任何责任。' }).verdict === '可推翻');
rel('反向验证：含税/不含税口径 → 弱化', adv.counterVerify({ rule: 'cross.field.total', issue: '合同金额存在不同表述', quote: '合同金额：100元', start: 0, citations: [{ kind: '对照材料', quote: '不含税金额：90元' }] }, { body: '合同金额：100元（含税）' }).verdict === '弱化');
rel('反向验证：对照材料支持已支付 → 弱化', adv.counterVerify({ rule: 'finance.paid_status', issue: '付款状态需核对', quote: '已支付', start: 2 }, { body: '款项已支付。', references: [{ title: '银行付款回单', body: '付款金额：60000元，交易状态：成功，已支付。' }] }).verdict === '弱化');
const covBody = ['第一条 标的', '设备一台', '第二条 付款', '验收合格后付款', '第三条 保密', '双方保密', '附件：验收清单', '| 项目 | 金额 |', '|---|---|', '| 设备 | 100 |'].join('\n');
const covLocal = adv.analyzeCoverage(covBody, [{ start: 2, rule: 'x' }], { modelCovered: false });
rel('覆盖率：本地模式标出未覆盖重点条款/表格/附件', covLocal.missed.some(item => item.kind === 'clause') && covLocal.missed.some(item => item.kind === 'table') && covLocal.missed.some(item => item.kind === 'attachment'));
rel('覆盖率：模型覆盖全文仅余附件提示', adv.analyzeCoverage(covBody, [], { modelCovered: true }).missed.length === 1 && adv.analyzeCoverage(covBody, [], { modelCovered: true }).missed[0].kind === 'attachment');
const conflictDocs = [
  { doc: 'a', title: '集团差旅制度', body: '住宿费每天限额500元。', revision: 2, authority: '集团制度', effective: '2026-01-01' },
  { doc: 'b', title: '部门差旅细则', body: '住宿费每天限额600元。', revision: 1, authority: '部门规定', effective: '2026-02-01' },
  { doc: 'c', title: '采购管理办法', body: '单项采购超过5万元须公开招标。', revision: 1, authority: '集团制度', effective: '2025-01-01' },
];
const conflicts = adv.detectStandardConflicts(conflictDocs);
rel('制度冲突：检出同一事项数值冲突并按效力层级推荐', conflicts.length === 1 && conflicts[0].topic === '差旅住宿' && conflicts[0].recommended[0].authority === '集团制度');
rel('制度冲突：无冲突时不误报', adv.detectStandardConflicts(conflictDocs.slice(0, 1)).length === 0);

const scoreChecks = [
  ['无风险', [], 100, 'A'],
  ['仅提示', [{ role: '合规', risk: '提示', issue: '提示项' }], 100, 'A'],
  ['1 项低风险', [{ role: '公文规范', risk: '低', issue: '疑似重复文字' }], 99, 'A'],
  ['1 项高风险', [{ role: '财务', risk: '高', issue: '付款状态需核对' }], 96, 'A'],
  ['1 项严重（完整性）', [{ role: '法务', risk: '严重', issue: '缺失条款：违约责任', missing: true }], 93, 'A'],
  ['多项叠加', [{ role: '财务', risk: '高', issue: '付款状态需核对' }, { role: '法务', risk: '严重', issue: '缺失条款：违约责任', missing: true }, { role: '跨文件', risk: '严重', issue: '发票金额超过合同金额' }], 82, 'B'],
].map(([name, findings, overall, grade]) => {
  const summary = adv.scoreFindings(findings);
  return { name, ok: (overall === null || summary.overall === overall) && (grade === null || summary.grade === grade) && summary.overall <= 100 && summary.overall >= 0, overall: summary.overall, grade: summary.grade, level: summary.level };
});

const report = {
  note: '离线合成评测，仅验证规则可复现性，不代表真实业务准确率',
  cross: { metrics: cross.metrics, cases: cross.rows.length, passed: cross.rows.filter(row => row.ok).length, failed: cross.rows.filter(row => !row.ok) },
  missingClauses: { metrics: missing.metrics, cases: missing.rows.length, passed: missing.rows.filter(row => row.ok).length, failed: missing.rows.filter(row => !row.ok) },
  stance: { metrics: stance.metrics, cases: stance.rows.length, passed: stance.rows.filter(row => row.ok).length, failed: stance.rows.filter(row => !row.ok) },
  dynamic: { metrics: dependency.metrics, cases: dependency.rows.length, passed: dependency.rows.filter(row => row.ok).length, failed: dependency.rows.filter(row => !row.ok) },
  financial: { metrics: financial.metrics, cases: financial.rows.length, passed: financial.rows.filter(row => row.ok).length, failed: financial.rows.filter(row => !row.ok) },
  reliability: { cases: reliability.length, passed: reliability.filter(row => row.ok).length, failed: reliability.filter(row => !row.ok) },
  score: { cases: scoreChecks.length, passed: scoreChecks.filter(row => row.ok).length, rows: scoreChecks },
};
console.log(JSON.stringify(report, null, 2));
const allOk = ['cross', 'missingClauses', 'stance', 'dynamic', 'financial', 'reliability', 'score'].every(key => report[key].passed === report[key].cases);
if (!allOk) process.exitCode = 1;
