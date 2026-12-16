'use strict';

const { constrainWritingReply } = require('./writing-facts.cjs');

/** @param {string} original @param {string} raw */
function validate(original, raw) {
  const invalid = { filtered: true, reply: '审查结果无法定位，请人工复核' };
  if (!original.trim()) return invalid;
  let items;
  try {
    items = JSON.parse(raw.trim().replace(/^`{3}(?:json)?/i, '').replace(/`{3}$/, ''));
  } catch { return invalid; }
  if (!Array.isArray(items)) return invalid;
  const accepted = [];
  for (let item of items.slice(0, 8)) {
    if (typeof item==='string') {
      try { item=JSON.parse(item); } catch { continue; }
    }
    if (typeof item?.quote !== 'string' || !item.quote.trim() || item.quote.length > 180 ||
        !original.includes(item.quote) || original.indexOf(item.quote) !== original.lastIndexOf(item.quote) ||
        typeof item.question !== 'string' || !item.question.trim() || item.question.length > 220) continue;
    const check = constrainWritingReply(item.quote, item.question, false);
    const unsupported = /(?:据|依据|根据|依照)《[^》]+》|(?:已经|已|经)(?:完成)?(?:审计|核准|对账|验证)(?:通过|一致|无误)/g;
    const invented = [...item.question.matchAll(unsupported)].some(match=>!item.quote.includes(match[0]));
    const opinion = { quote: item.quote, question: check.filtered || invented ? '该表述的事实依据是否充分？' : item.question };
    if (['计算','日期','时序','矛盾','违规','文字','隐私'].includes(item.kind)) {
      Object.assign(opinion,{kind:item.kind});
      if (item.kind==='文字' && /重复|冗余|赘述|合并表述/.test(opinion.question) &&
          !/([\u4e00-\u9fff]{2,8})\1|请请|的的|，，|。。/.test(item.quote)) {
        Object.assign(opinion,{advisory:true});
      }
    }
    accepted.push(opinion);
  }
  if (items.length && !accepted.length) return invalid;
  const reply = JSON.stringify(accepted);
  return { reply, filtered: reply !== JSON.stringify(items) };
}

module.exports = { validate };
