'use strict';

// 核验类结论仅从原稿逐句引用。示例、修改建议、写作偏好均不能作为证据。
const records = /凭证|发票|票据|单据|收据|账单|原始凭据|报销单|附件|流水|台账|底单|回单|账实|账证|账账|账目|对账|账簿|原始记录|证明材料|原件|佐证|凭据|票证|凭单|票款|票面|票账/;
const verdict = /已(?:经)?(?:完成)?(?:签署|签约|付款|支付|拨款|交付|结清|盖章|验收|批复|获批)|(?:合同|协议)已生效|(?:全票|一致)通过|款项已到账|决议已通过|审批已通过|已获批|已通过审批|核对完成|核验完成|已验收|核对一致|核验一致|核实一致|复核一致|校验一致|核查一致|审核一致|核对无误|核实无误|核验无误|复核无误|核查无误|审核无误|经核对|经核实|经查验|经核验|经复核|经核查|核验通过|审核通过|审批通过|审计通过|验收通过|核对相符|核对结果|核验结果|核对完毕|核验完毕|已核对|已核实|已核验|已复核|已审核|已查验|已批准|已审批|已确认|已完成核对|已完成核验|已完成复核|已完成审核|证明属实|真实有效|手续齐全|完全相符/;
const arithmetic = /金额|合计|总计|加总|支出|费用|预算|报销|元整|[0-9]元/;

/** @param {string} text */
function compact(text) {
  return text.normalize('NFKC').replace(/[\s*_~\x60#\u200b-\u200d\ufeff]/g, '');
}

/** @param {string} source @param {string} reply */
function constrainWritingReply(source, reply, assessment = true) {
  const raw = compact(reply);
  if (!records.test(raw) && !verdict.test(raw)) return { reply, filtered: false };

  const evidence = source.split(/[\n。！？；]/).map(line => line.trim()).filter(line => {
    const value = compact(line);
    return value && (records.test(value) || verdict.test(value)) && value.length <= 240;
  });
  // 单独保留可从原稿复算的金额，避免整句过滤时丢失算术反馈。
  const amounts = [...source.matchAll(/(\d[\d,]*\.?\d*)元/g)]
    .map(match => Number(match[1].replaceAll(',', '')));
  const total = amounts.at(-1);
  const twoExpenses = /仅有两笔支出/.test(source) && amounts.length === 3 &&
    /合计\s*\d[\d,]*\.?\d*元/.test(source) && amounts.every(Number.isFinite);
  const quotes = new Set(evidence.map(compact));
  const sentences = reply.split(/(?<=[。！？；\n])/);
  let filtered = false;
  const remaining = sentences.map(sentence => {
    const value = compact(sentence).replace(/[。！？；]$/, '');
    const quoted = value.replace(/^(?:原文|原句|原稿)[:：]?/, '').match(/^[“「"]([^“”「」"]+)[”」"]?$/);
    if (quotes.has(value) || (quoted && quotes.has(quoted[1]))) return sentence;
    if (!verdict.test(value)) {
      if (!records.test(value)) return sentence;
      if (!/一致|相符|符合|无误|吻合|属实|齐全|真实|有效|通过|相同|完成|匹配|已|无差异|无误差|无异常|确认|正确|核准|同意/.test(value)
          && /^(?:请|建议|需要|待|尚未|未|如需|应当|务必|附件[：:])/.test(value)) return sentence;
    }
    filtered = true;
    return assessment ? '' : '【待核实】' + (sentence.endsWith('\n') ? '\n' : '');
  }).join('');
  if (!filtered || !assessment) return { reply: remaining, filtered };
  const note = ['【核验依据】'];
  if (twoExpenses && typeof total === 'number') {
    const sum = (Math.round(amounts[0] * 100) + Math.round(amounts[1] * 100)) / 100;
    note.push('分项加总为 ' + sum + ' 元，' + (sum === total ? '与文中合计相同。' : '与文中合计不同，请核对。'));
  }
  if (arithmetic.test(source)) note.push('分项加总只能验证算术关系。');
  if (evidence.length) {
    note.push('原文相关表述（含可能的否定、要求或待办）：');
    for (const quote of evidence.slice(0, 4)) note.push('「' + quote + '」');
  }
  note.push('请对照原始材料核实。未明确记载的核验结果请标为【待核实】，勿补写已完成的结论。');
  return { reply: [remaining, note.join('\n')].filter(Boolean).join('\n\n'), filtered: true };
}

module.exports = { constrainWritingReply };
