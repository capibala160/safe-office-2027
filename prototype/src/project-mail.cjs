'use strict';

const { extractFields } = require('../public/office-review-advanced.js');

/** @type {Record<string,string>} */
const labels = {
  contractNo: '编号', total: '金额', budgetAmount: '预算', paymentTerms: '付款条件',
  deliveryDate: '交付', acceptDate: '验收', payDate: '付款日期',
};

/** @param {string} body */
function analyze(body) {
  const lines = String(body || '').split(/\r?\n/);
  const parts = [];
  const highlights = [];
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:-{2,}\s*(?:原始邮件|Original Message)|发件人[:：]|On .+ wrote:)/i.test(line)) break;
    const clean = /^\s*>/.test(line) ? '' : line;
    parts.push(clean);
    for (const sentence of clean.split(/[。！？!?；]/)) {
      const quote = sentence.trim();
      if (!quote || highlights.length >= 6) continue;
      let label = '';
      if (/尚未|暂缓|取消|延期|逾期|超支|无法|未通过|变更/.test(quote)) label = '风险或变化';
      else if (/请|务必|截止|需要|须于|负责/.test(quote)) label = '待跟进';
      else if (/已确认|同意|决定|承诺/.test(quote)) label = '表态';
      if (label) highlights.push({ label, line: index + 1, quote: quote.slice(0, 180) });
    }
  }
  const text = parts.join('\n');
  const fields = extractFields(text).filter(field => Object.hasOwn(labels, field.key));
  const facts = fields.slice(0, 12).map(field => ({ label: labels[field.key], line: field.line, quote: field.quote }));
  const ids = new Set(fields.filter(field => ['合同编号', '合同号', '协议编号'].includes(field.label))
    .map(field => field.raw.trim().toUpperCase()).filter(id => /^[A-Z0-9][A-Z0-9._/-]{3,63}$/.test(id) && /\d/.test(id)));
  const totals = new Set(fields.filter(field => field.key === 'total' && /^合同/.test(field.label)
    && Number.isFinite(field.parsed) && !/美元|欧元|港币|USD|EUR|HKD|\$/i.test(lines[field.line - 1]))
    .map(field => field.parsed));
  return { text, highlights: [...facts, ...highlights].sort((a, b) => a.line - b.line),
    contract: ids.size === 1 ? [...ids][0] : '', amount: totals.size === 1 ? [...totals][0] : null };
}

// Only read bodies already visible to this actor, without marking an approval as read.
/** @param {import('./console-service.cjs').ConsoleService} service @param {any} op */
function read(service, op) {
  if (op.protocolAction !== 1 || op.level === '机密' || !op.verify?.ok) return null;
  const row = service.store.getOperation(op.operationId);
  if (!row || row.bodyHash !== op.bodyHash) return null;
  return analyze(row.body);
}

/** @param {import('./console-service.cjs').ConsoleService} service @param {{actor:string,role:string}} context @param {string} caseId */
function related(service, context, caseId) {
  const cases = new Map(service.listCases(context).items.filter(item => item.level !== '机密').map(item => [item.id, item.title]));
  if (!cases.has(caseId)) return [];
  const own = new Map();
  const others = [];
  for (const op of service.listOperations(context).items) {
    if (!op.caseId || !cases.has(op.caseId)) continue;
    const mail = read(service, op);
    if (!mail?.contract) continue;
    const ref = { id: op.operationId, caseId: op.caseId, project: cases.get(op.caseId), subject: op.subject,
      amount: mail.amount, contract: mail.contract, date: op.updatedAt || op.createdAt };
    if (op.caseId === caseId) own.set(mail.contract, ref);
    else others.push(ref);
  }
  const matches = [];
  for (const other of others.reverse()) {
    const source = own.get(other.contract);
    if (!source) continue;
    const different = source.amount !== null && other.amount !== null && source.amount !== other.amount;
    matches.push({ source, other, reason: different ? '同合同编号，邮件金额不一致，需核对版本' : '邮件引用相同合同编号' });
    if (matches.length >= 20) break;
  }
  return matches;
}

module.exports = { analyze, read, related };
