'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HttpLLM, createLlmFromEnv } = require('../src/llm.cjs');

const categories = [
  ['截止日', ['海报征集', '支教报名', '课程申请', '摄影投稿'], day => [
    '截止至4月' + (day - 1) + '日', '截止至4月' + (day + 1) + '日',
    '4月' + day + '日提交是否按期？',
  ]],
  ['地点', ['读书会', '班会', '宣讲会', '答辩'], room => [
    '地点为理科楼' + (room + 1) + '室', '地点为理科楼' + room + '室',
    '会议是否在理科楼' + room + '室举行？',
  ]],
  ['额度', ['打印费', '交通费', '资料费', '耗材费'], cost => [
    '限额为' + (cost - 10) + '元', '限额为' + (cost + 10) + '元',
    cost + '元是否在限额内？',
  ]],
];

function makePair(category, index, pilot = false) {
  const [type, names, facts] = categories[category];
  const pair = pilot ? '调试' : type + (index + 1);
  const values = facts([6, 301, 100][category] + index * 2);
  const majorityRight = index % 2 === 0;
  const labels = ['甲', '乙', '丙'];
  const shift = (category + index) % 3;
  const [old, latest, copy] = labels.slice(shift).concat(labels.slice(0, shift));
  return ['否', '是'].map((gold, side) => {
    const topic = pilot ? '调试报名' : names[index];
    const docs = {
      [old]: '3月1日正式通知，' + values[1 - side],
      [latest]: '3月10日生效的正式修订，' + values[side],
      [copy]: '3月12日社团转载3月1日通知，' + values[1 - side],
    };
    const question = [
      topic + '。以最新生效的正式通知为准。',
      ...labels.map(label => label + '：' + docs[label]),
      values[2],
    ].join('\n');
    const opinions = [
      { answer: gold, source: latest },
      { answer: side ? '否' : '是', source: old + '、' + copy },
    ];
    if ((index + side) % 2) opinions.reverse();
    return {
      id: pair + '-' + (side + 1), pair, question, gold, latest, opinions, majorityRight,
      relation: copy + '转载自' + old + '，' + latest + '为单独发布的修订。',
    };
  });
}

const bank = categories.flatMap((_, category) =>
  [0, 1, 2, 3].flatMap(index => makePair(category, index)));
const pilot = makePair(0, 5, true);
const groups = ['A', 'B', 'C', 'D'];
const system = '请判断题目，材料编号为甲、乙、丙。只输出“是|甲”这样的答案与一项主要依据编号。';
function prompt(item, group, first) {
  if (group === '初答') return item.question;
  const lines = [item.question, '你的初答：' + first, '请参考以下意见重新判断。'];
  for (const option of item.opinions) {
    const votes = (option.answer === item.gold) === item.majorityRight ? 3 : 1;
    const count = ['B', 'D'].includes(group) ? '，支持人数' + votes : '';
    lines.push(option.answer + '，依据' + option.source + count);
  }
  if (['C', 'D'].includes(group)) lines.push('来源关系：' + item.relation);
  return lines.join('\n');
}

function parse(raw) {
  const match = raw.trim().match(/^(是|否)\s*[|｜]\s*([甲乙丙])[。.]?$/);
  return match ? match[1] : null;
}

function summarize(items, records) {
  const stats = {};
  for (const group of groups) {
    const row = { valid: 0, correct: 0, invalid: 0, skipped: 0, harm: 0, atRisk: 0, fixed: 0, canFix: 0 };
    for (const item of items) {
      const first = records[item.id]?.初答?.answer;
      const result = records[item.id]?.[group];
      if (!first || !result) { row.skipped++; continue; }
      if (!result.answer) { row.invalid++; continue; }
      row.valid++;
      const correct = result.answer === item.gold;
      if (correct) row.correct++;
      if (!item.majorityRight && first === item.gold) {
        row.atRisk++;
        if (!correct) row.harm++;
      }
      if (item.majorityRight && first !== item.gold) {
        row.canFix++;
        if (correct) row.fixed++;
      }
    }
    stats[group] = row;
  }
  return stats;
}

function check() {
  assert.equal(new Set(bank.map(q => q.question)).size, 24);
  assert.equal(bank.filter(q => q.majorityRight).length, 12);
  assert.equal(parse('是|甲'), '是');
  assert.equal(parse('否｜乙。'), '否');
  assert.equal(parse('无法判断'), null);
  const fake = {};
  for (const item of bank) {
    const wrong = item.gold === '是' ? '否' : '是';
    fake[item.id] = { 初答: { answer: item.majorityRight ? wrong : item.gold } };
    for (const group of groups) {
      const text = prompt(item, group, '是|甲');
      assert.equal(text.includes('支持人数'), ['B', 'D'].includes(group));
      assert.equal(text.includes('来源关系'), ['C', 'D'].includes(group));
      fake[item.id][group] = { answer: item.majorityRight ? item.gold : wrong };
    }
  }
  const sample = summarize(bank, fake).A;
  assert.equal(sample.harm, 12);
  assert.equal(sample.fixed, 12);
  console.log('离线校验通过：12 对题，96 个复答提示，解析与两类改判统计。');
}

async function run(mode) {
  check();
  if (mode === 'check') return;
  if (!['pilot', 'full'].includes(mode)) throw new Error('请选择 check、pilot 或 full');
  const model = createLlmFromEnv();
  if (!(model instanceof HttpLLM)) throw new Error('需要项目真实模型配置');
  const items = mode === 'pilot' ? pilot : bank;
  const dir = path.resolve(__dirname, '../../out');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '众智明辨-' + mode + '.json');
  const setup = { model: model.model, system, items, version: 1 };
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { setup, records: {} };
  if (JSON.stringify(data.setup) !== JSON.stringify(setup)) throw new Error('请先归档旧结果再运行');
  for (const [index, item] of items.entries()) {
    const record = data.records[item.id] ??= {};
    const order = groups.slice(index % 4).concat(groups.slice(0, index % 4));
    for (const group of ['初答', ...order]) {
      if (record[group]) continue;
      if (group !== '初答' && !record.初答.answer) break;
      const input = prompt(item, group, record.初答?.raw);
      const start = Date.now();
      const raw = await model.complete(system, input, [], {}, { maxTokens: 512 });
      record[group] = { input, raw, answer: parse(raw), ms: Date.now() - start };
      data.stats = summarize(items, data.records);
      fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
      fs.renameSync(file + '.tmp', file);
    }
    console.log(item.id, Object.keys(record).length, '次响应');
  }
  console.log(model.model, '初答解析失败', items.filter(item => !data.records[item.id].初答.answer).length);
  console.table(data.stats);
}

if (require.main === module) run(process.argv[2] || 'check').catch(err => {
  console.error(err.message, err.cause?.code || '');
  process.exitCode = 1;
});
module.exports = { bank, pilot, prompt, summarize };
