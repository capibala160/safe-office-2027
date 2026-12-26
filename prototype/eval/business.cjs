'use strict';

// Offline only. Missing model outputs are counted as pending, never as negative predictions.
const fs = require('node:fs');
const review = require('./review.cjs');
const planning = require('./planning.cjs');

function evaluate(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('请提供非空的 JSON 数组');
  const ids = new Set();
  const reviews = [];
  const plans = [];
  const pending = [];
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id.trim()) ||
        typeof row.category !== 'string' || !row.category.trim()) {
      throw new Error('第 ' + (index + 1) + ' 条需填写唯一的 id 和 category');
    }
    ids.add(row.id.trim());
    const isPlan = Array.isArray(row.required);
    if (isPlan) {
      if (typeof row.goal !== 'string' || !row.goal.trim()) throw new Error(row.id + ' 缺少任务目标 goal');
      planning.summarize([{ category: row.category, required: row.required, primary: [], secondary: [], selected: [] }]);
    } else if (typeof row.expected !== 'boolean' || typeof row.text !== 'string' || !row.text.trim()) {
      throw new Error(row.id + ' 需填写原文 text 和布尔标注 expected');
    }
    const fields = ['primary', 'secondary', isPlan ? 'selected' : 'adjudicated'];
    for (const field of fields) {
      if (row[field] == null) continue;
      if (isPlan ? !Array.isArray(row[field]) : typeof row[field] !== 'boolean') {
        throw new Error(row.id + ' 的 ' + field + ' 格式错误');
      }
    }
    if (fields.some(field => row[field] == null)) pending.push(row.id);
    else if (isPlan) plans.push(row);
    else reviews.push(row);
  }
  const categories = [...new Set(reviews.map(row => row.category))];
  return {
    total: rows.length, pending, evaluated: reviews.length + plans.length,
    review: reviews.length ? review.summarize(reviews) : null,
    byCategory: Object.fromEntries(categories.map(name => [name, review.summarize(reviews.filter(row => row.category === name))])),
    planning: plans.length ? planning.summarize(plans) : null,
  };
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) throw new Error('请指定企业标注 JSON 文件');
  console.log(JSON.stringify(evaluate(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))), null, 2));
}
module.exports = { evaluate };
