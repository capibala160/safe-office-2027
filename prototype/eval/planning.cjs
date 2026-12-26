'use strict';

// Only the built-in fictional goals go to model clients. Labeled JSON is evaluated offline.
const fs = require('node:fs');
const path = require('node:path');
const planning = require('../src/agent-planning.cjs');
const OA = require('../public/office-agent.js');

const samples = [
  ['合同', '请找出协议中的不利条款，形成书面报告', ['legal.review|review.multi', 'draft.generate']],
  ['财务', '核实项目经费是否超支，列出依据', ['finance.check']],
  ['会议', '拟一份下周技术交流会的邀请通知', ['meeting.notice']],
  ['公文', '起草一份内部通知并检查格式', ['draft.generate', 'format.check']],
  ['制度', '查找出差费用管理办法并说明适用规定', ['knowledge.search|policy.explain']],
  ['履约', '找出即将到期的交付与验收节点', ['contract.obligation']],
  ['采购', '核对供应商报价并检查是否超过预算', ['finance.compare', 'finance.check']],
  ['协作', '核对采购合同预算，多方会审后起草报告并安排评审会议', ['finance.check', 'discussion.run|review.multi', 'draft.generate', 'meeting.notice']],
];

// Each label is an independent requirement. A pipe separates interchangeable skills.
function passes(keys, required) {
  if (!Array.isArray(keys) || !keys.length) return false;
  if (keys.some(key => !OA.skillOf(key) || OA.skillOf(key).risk === '高')) return false;
  const draft = keys.indexOf('draft.generate');
  if (draft >= 0 && keys.slice(draft + 1).some(key => ['finance.check', 'discussion.run', 'review.multi', 'legal.review'].includes(key))) return false;
  if (keys.includes('format.check') && draft > keys.indexOf('format.check')) return false;
  return required.every(group => group.split('|').some(key => keys.includes(key)));
}

function summarize(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('需要非空样本数组');
  const stats = {};
  for (const row of rows) {
    if (typeof row.category !== 'string' || !row.category || !Array.isArray(row.required) || !row.required.length ||
      row.required.some(group => typeof group !== 'string' || group.split('|').some(key => !OA.skillOf(key)))) {
      throw new Error('请提供 category 和 required 技能标注');
    }
    for (const field of ['primary', 'secondary', 'selected']) {
      if (!Array.isArray(row[field])) throw new Error('缺少技能数组 ' + field);
      const item = stats[field] ||= { passed: 0, missing: 0, count: rows.length };
      if (passes(row[field], row.required)) item.passed++;
      if (!row[field].length) item.missing++;
      item.rate = item.passed / rows.length;
    }
  }
  return stats;
}

async function main() {
  const arg = process.argv[2];
  if (arg !== '--live') {
    if (!arg) throw new Error('请指定本地标注 JSON 路径或 --live');
    return { source: '本地标注', metrics: summarize(JSON.parse(fs.readFileSync(arg, 'utf8'))) };
  }
  require('../src/load-config.cjs').loadConfigFile(path.resolve(__dirname, '../config.env'));
  const service = { planner: { llm: require('../src/llm.cjs').createLlmFromEnv() } };
  const clients = planning.models(service);
  if (!clients.primary || !clients.secondary) throw new Error('需要两个不同的真实模型');
  const rows = [];
  for (const [category, goal, required] of samples) {
    try {
      const result = await planning.selectPlan(service, goal, OA.BUILTIN_AGENTS, true, clients);
      rows.push({ category, required, primary: result.candidates[0].skills, secondary: result.candidates[1].skills,
        selected: result.steps.map(step => step.skill), votes: result.votes, reason: result.reason });
    } catch {
      rows.push({ category, required, primary: [], secondary: [], selected: [], reason: '无有效方案' });
    }
  }
  return { source: '内置虚构目标', models: [clients.primary.model, clients.secondary.model], metrics: summarize(rows), rows };
}

if (require.main === module) main().then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { summarize };
