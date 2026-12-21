#!/usr/bin/env node
'use strict';

// 审查质量细分指标（v0.81，离线合成集）：
//   条款级准确率（规则级精确率/召回率/F1 与用例整题正确率）、证据引用准确率、
//   修改建议正确率、严重风险召回率。仅验证本地规则可复现性，不代表真实业务准确率。
// 运行：node eval/review-quality.cjs

const { review } = require('../public/office-review.js');

const CONTRACT = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同金额：113000元', '签订日期：2026年3月1日'].join('\n');
const INVOICE = ['增值税专用发票', '开票日期：2026年4月10日', '购买方：成都甲科技有限公司', '销售方：四川乙仪器有限公司', '金额：100000元', '税率：13%', '税额：13000元', '价税合计：113000元'].join('\n');
const PAY = ['银行付款回单', '付款方：成都甲科技有限公司', '收款方：四川乙仪器有限公司', '付款金额：120000元', '付款日期：2026年4月20日', '付款状态：成功'].join('\n');

const CASES = [
  { id: 'sum', text: '1200元+800元=2500元。', roles: ['财务'], include: ['finance.sum'], allow: [], replacement: { 'finance.sum': '2000元' }, severe: ['finance.sum'] },
  { id: 'dup-text', text: '请请核实。', roles: ['公文规范'], include: ['official.dup_text'], allow: [], replacement: { 'official.dup_text': '请' } },
  { id: 'phone', text: '联系电话 13800138000 请核对。', roles: ['信息安全'], include: ['info.phone'], allow: [], replacement: { 'info.phone': '138****8000' }, severe: ['info.phone'] },
  { id: 'missing-breach', text: '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：100元', roles: ['法务', '财务', '合规'],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: true, cross: false }, include: ['missing.合同.breach', 'missing.合同.payment'], allowPrefix: ['missing.合同.'], severe: ['missing.合同.breach'] },
  { id: 'stance-buyer', text: '采购合同\n合同签订后支付全部货款。乙方不承担任何责任。', roles: ['法务'],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: false, cross: false, stance: '甲方' }, include: ['stance.advanceFull', 'stance.sellerNoLiability'], allowPrefix: [], severe: ['stance.sellerNoLiability'] },
  { id: 'stance-seller', text: '采购合同\n验收合格后90日内支付全部货款。乙方违约金30%。', roles: ['法务'],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: false, cross: false, stance: '乙方' }, include: ['stance.payAfterAcceptLong', 'stance.penaltyHigh'], allowPrefix: [] },
  { id: 'dependency-cycle', text: '采购合同\n验收合格后付款。\n付款后组织验收。', roles: ['法务'],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: false, cross: false }, include: ['dependency.acceptPayCycle'], allow: [], severe: ['dependency.acceptPayCycle'] },
  { id: 'cross-amount', text: CONTRACT.replace('113000元', '120000元'), roles: ['法务'], references: [{ title: '报价单', body: '报价单\n合计：113000元' }],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: false, cross: true }, include: ['cross.field.total'], allow: ['cross.invoiceLessContract'], severe: ['cross.field.total'] },
  { id: 'trace-overpay', text: CONTRACT, roles: ['法务'], references: [{ title: '发票', body: INVOICE }, { title: '付款回单', body: PAY }],
    options: { advanced: true, title: '采购合同', docType: '合同', clauses: false, cross: true }, include: ['trace.paidExceedContract', 'trace.paidExceedInvoice'], allow: [], severe: ['trace.paidExceedContract'] },
  { id: 'negative', text: '款项尚未支付，审批通过后执行，是否已支付待核实。', roles: ['财务', '合规', '公文规范'], include: [], allow: [] },
];

function prf(tp, fp, fn) {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision && recall ? 2 * precision * recall / (precision + recall) : null;
  return { tp, fp, fn, precision, recall, f1 };
}

async function main() {
  let tp = 0, fp = 0, fn = 0, correctCases = 0;
  let citationTotal = 0, citationValid = 0, withCitation = 0, findingsTotal = 0;
  let suggestionTotal = 0, suggestionOk = 0;
  let severeExpected = 0, severeHits = 0;
  const rows = [];
  for (const testCase of CASES) {
    const findings = await review(testCase.text, testCase.roles, testCase.references || [], testCase.options || {});
    const byRule = new Map();
    for (const finding of findings) if (!byRule.has(finding.rule)) byRule.set(finding.rule, finding);
    const included = testCase.include || [];
    const allowed = (/** @type {string} */ rule) => included.includes(rule) || (testCase.allow || []).includes(rule) ||
      (testCase.allowPrefix || []).some((/** @type {string} */ prefix) => rule.startsWith(prefix));
    const hit = included.filter(rule => byRule.has(rule));
    const extra = findings.filter(finding => !allowed(finding.rule));
    // 同规则多条只计一次 FP
    const extraRules = [...new Set(extra.map(finding => finding.rule))];
    const missed = included.filter(rule => !byRule.has(rule));
    tp += hit.length; fp += extraRules.length; fn += missed.length;
    const caseOk = missed.length === 0 && extraRules.length === 0;
    if (caseOk) correctCases++;
    for (const rule of testCase.severe || []) {
      severeExpected++;
      const finding = byRule.get(rule);
      if (finding && ['严重', '高'].includes(finding.risk)) severeHits++;
    }
    // 证据引用
    for (const finding of findings) {
      findingsTotal++;
      const citations = Array.isArray(finding.citations) && finding.citations.length
        ? finding.citations
        : [{ kind: '原文', quote: finding.quote, offset: finding.start }];
      if (citations.some(c => c.kind === '原文' || c.kind === '对照材料' || c.kind === '标准')) withCitation++;
      for (const citation of citations) {
        if (citation.kind === '原文') {
          citationTotal++;
          if (typeof citation.quote === 'string' && testCase.text.slice(citation.offset, citation.offset + citation.quote.length) === citation.quote) citationValid++;
        } else if (citation.kind === '对照材料') {
          citationTotal++;
          const refs = testCase.references || [];
          const needle = String(citation.quote || '').slice(0, 20);
          if ((needle && testCase.text.includes(needle)) || refs.some(ref => String(ref.body || '').includes(needle))) citationValid++;
        } else if (citation.kind === '规则') {
          citationTotal++;
          if (citation.rule === finding.rule) citationValid++;
        }
      }
    }
    // 修改建议
    for (const [rule, expected] of Object.entries(testCase.replacement || {})) {
      suggestionTotal++;
      const finding = byRule.get(rule);
      if (finding && typeof finding.replacement === 'string' && finding.replacement.includes(expected)) suggestionOk++;
    }
    rows.push({ id: testCase.id, ok: caseOk, expected: included, found: [...byRule.keys()], missed, extra: extraRules });
  }
  const clause = prf(tp, fp, fn);
  const report = {
    note: '离线合成集（本地规则，未调用模型），仅验证规则可复现性与指标口径，不代表真实业务准确率',
    clause: { ...clause, caseAccuracy: correctCases / CASES.length, cases: CASES.length, casesPassed: correctCases },
    citations: { total: citationTotal, valid: citationValid, accuracy: citationTotal ? citationValid / citationTotal : null, coverage: findingsTotal ? withCitation / findingsTotal : null },
    suggestions: { total: suggestionTotal, correct: suggestionOk, accuracy: suggestionTotal ? suggestionOk / suggestionTotal : null },
    severeRecall: { expected: severeExpected, caught: severeHits, recall: severeExpected ? severeHits / severeExpected : null },
    rows,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!clause.precision || clause.precision < 1 || clause.recall < 1 || citationValid !== citationTotal || suggestionOk !== suggestionTotal) process.exitCode = 1;
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
