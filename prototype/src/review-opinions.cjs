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
  for (const item of items.slice(0, 8)) {
    if (typeof item?.quote !== 'string' || !item.quote.trim() || item.quote.length > 180 ||
        !original.includes(item.quote) || original.indexOf(item.quote) !== original.lastIndexOf(item.quote) ||
        typeof item.question !== 'string' || !item.question.trim() || item.question.length > 220) continue;
    const check = constrainWritingReply(original, item.question, false);
    accepted.push({ quote: item.quote, question: check.filtered ? '该表述的事实依据是否充分？' : item.question });
  }
  if (items.length && !accepted.length) return invalid;
  const reply = JSON.stringify(accepted);
  return { reply, filtered: reply !== JSON.stringify(items) };
}

module.exports = { validate };
