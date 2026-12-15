'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { review } = require('../public/office-review.js');

test('智能审查定位、金额复算、角色选择及否定语气', async () => {
  const body = '请请核实。\n1200元+800元=2500元。尚未付款。审批通过后执行。';
  const issues = await review(body, ['财务', '公文规范', '合规']);
  assert.deepEqual(issues.map(i => i.replacement), ['请', '2000元']);
  for (const item of issues) assert.equal(body.slice(item.start, item.start + item.quote.length), item.quote);
  assert.equal(issues[1].line, 2);
  assert.equal((await review(body, ['法务'])).length, 0);
  assert.equal((await review('1200元+800元=2000元。', ['财务'])).length, 0);
});

test('原句匹配保留待核实状态', async () => {
  const body = '项目经费已支付。';
  const [item] = await review(body, ['财务'], [{ body, title: '申请表' }]);
  assert.match(item.basis, /申请表/);
  assert.equal(item.risk, '待核实');
});


test('结构化审查保留逐字证据，移除虚构核验结论和无法定位的引文', () => {
  const { validate } = require('../src/review-opinions.cjs');
  const original = '材料费已支付。';
  const result = validate(original, JSON.stringify([
    { quote: '材料费已支付', question: '已与发票核对一致。' },
    { quote: '全部已支付', question: '凭证何在？' },
  ]));
  assert.deepEqual(JSON.parse(result.reply), [{ quote: '材料费已支付', question: '该表述的事实依据是否充分？' }]);
  assert.equal(result.filtered, true);
});
