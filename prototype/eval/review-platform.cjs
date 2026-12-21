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
  score: { cases: scoreChecks.length, passed: scoreChecks.filter(row => row.ok).length, rows: scoreChecks },
};
console.log(JSON.stringify(report, null, 2));
const allOk = ['cross', 'missingClauses', 'stance', 'score'].every(key => report[key].passed === report[key].cases);
if (!allOk) process.exitCode = 1;
