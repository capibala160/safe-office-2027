'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { review } = require('../public/office-review.js');

test('裁决依据引文和问题语义，区分同一句中的金额及日期问题',()=>{
  const {sameIssue}=require('../public/office-review.js');
  const money={start:0,quote:'货款总额与交货期限',kind:'计算',question:'合计金额有误？'};
  assert.equal(sameIssue(money,{...money,kind:'日期',question:'交付时间是否超期？'}),false);
  assert.equal(sameIssue(money,{...money,kind:'矛盾',question:'总额与金额不符？'}),true);
  assert.equal(sameIssue(money,{...money,start:20}),false);
});

test('双重编码的建议仍校验引文，润色建议单列，禁止补写法规依据',()=>{
  const {validate}=require('../src/review-opinions.cjs');
  const quote='该批次无需退货，无须办理退货。';
  const item={quote,kind:'文字',question:'语义重复，是否合并？'};
  const result=validate(quote,JSON.stringify([JSON.stringify(item),
    {quote,question:'依据《虚构条例》认定无效。'},{...item,quote:'不存在的引文'}]));
  const items=JSON.parse(result.reply);
  assert.equal(items.length,2);
  assert.equal(items[0].advisory,true);
  assert.doesNotMatch(items[1].question,/虚构条例/);
});

test('智能审查定位、金额复算、角色选择及否定语气', async () => {
  const body = '请请核实。\n1200元+800元=2500元。尚未付款。审批通过后执行。';
  const issues = await review(body, ['财务', '公文规范', '合规']);
  assert.deepEqual(issues.map(i => i.replacement), ['请', '2000元']);
  for (const item of issues) assert.equal(body.slice(item.start, item.start + item.quote.length), item.quote);
  assert.equal(issues[1].line, 2);
  assert.equal((await review(body, ['法务'])).length, 0);
  assert.equal((await review('1200元+800元=2000元。', ['财务'])).length, 0);
});

test('原句匹配归入中等风险（五级风险：严重/高/中/低/提示）', async () => {
  const body = '项目经费已支付。';
  const [item] = await review(body, ['财务'], [{ body, title: '申请表' }]);
  assert.match(item.basis, /申请表/);
  assert.equal(item.risk, '中');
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
