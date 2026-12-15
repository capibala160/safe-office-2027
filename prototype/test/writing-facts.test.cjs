'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { constrainWritingReply } = require('../src/writing-facts.cjs');
const { startServer } = require('../server.cjs');

const source = '材料费1200元，场地费800元，合计2000元。王宁于2027年3月12日核对完成。';
const problem = '经加总校验，合计2000元，与明细一致。';
const invented = '复核结论：两笔支出金额与所附凭证一致，合计2000元无误。';

test('全文评价：保留算术评价，移除无依据的改写示例', () => {
  const checked = constrainWritingReply(source, problem + '\n' + invented);
  assert.ok(checked.filtered);
  assert.ok(checked.reply.includes(problem));
  assert.ok(!checked.reply.includes('与所附凭证一致'));
  assert.match(checked.reply, /待核实/);
});

for (const noun of ['凭证', '发票', '票据', '原始凭据', '附件', '银行流水', '账单', '台账']) {
  for (const conclusion of ['完全相符', '一致', '已核对无误']) {
    test('全文评价：防止建议虚构' + noun + conclusion, () => {
      const statement = '建议改为「与' + noun + conclusion + '」';
      const result = constrainWritingReply(source, statement);
      assert.ok(result.filtered);
      assert.ok(!result.reply.includes(statement));
    });
  }
}

test('全文评价：否定、拟办和部分核对保留原文限定', () => {
  for (const evidence of ['尚未核对凭证', '请明天核对发票', '仅材料费已与发票核对一致', '已与所附凭证核对一致']) {
    const result = constrainWritingReply(evidence + '。', invented);
    assert.ok(result.reply.includes('「' + evidence + '」'));
    assert.ok(!result.reply.includes(invented));
  }
});

test('全文评价：金额与凭证结论同句时仍保留算术核对，并提示差额', () => {
  const reply = '合计2000元，已与凭证核对一致。建议补充时间。';
  const correct = constrainWritingReply('仅有两笔支出。' + source, reply);
  assert.match(correct.reply, /2000 元，与文中合计相同/);
  assert.match(correct.reply, /建议补充时间/);
  assert.doesNotMatch(correct.reply, /已与凭证核对一致/);
  const wrong = constrainWritingReply('仅有两笔支出。' + source.replace('2000元', '2500元'), reply);
  assert.match(wrong.reply, /2000 元，与文中合计不同/);
});

test('全文评价：普通建议和非凭证算术结论保持原样', () => {
  for (const reply of ['结构清楚，建议补充地点。', problem, '1200+800=2000，合计正确。', '两地矛盾，请核实。']) {
    assert.deepEqual(constrainWritingReply(source, reply), { reply, filtered: false });
  }
});

for (const phrase of ['尚未核对凭证。', '请补充发票。', '附件：会议议程。', '待复核票据。', '请核实账单。', '建议补交收据。']) {
  test('写作保留材料要求和否定语气 ' + phrase, () => {
    assert.equal(constrainWritingReply('', phrase, false).reply, phrase);
    assert.equal(constrainWritingReply(phrase, phrase, false).filtered, false);
    const result = constrainWritingReply(phrase, phrase + invented, false);
    assert.equal(result.reply, phrase + '【待核实】');
  });
}

for (const [kind, planned, inventedResult] of [
  ['合同', '双方拟签署协议。', '协议已经签署。'],
  ['通知', '请安排交付。', '已完成交付。'],
  ['请示', '申请拨付经费。', '经费已拨款。'],
  ['报告', '尚未付款。', '已付款。'],
  ['纪要', '议案待表决。', '议案全票通过。'],
]) {
  test(kind + '：保留拟办事实，防止补写结果', () => {
    assert.equal(constrainWritingReply(planned, planned, false).reply, planned);
    assert.equal(constrainWritingReply(planned, inventedResult, false).reply, '【待核实】');
    assert.equal(constrainWritingReply(inventedResult, inventedResult, false).reply, inventedResult);
  });
}

test('逐字引用含标点的原句时保留引号，拦截另加的审批结论', () => {
  const original = '协议已签署。';
  const quote = '原句：“协议已签署。”建议补充签约日期。';
  assert.equal(constrainWritingReply(original, quote).reply, quote);
  assert.doesNotMatch(constrainWritingReply(original, quote + '审批已通过。').reply, /审批已通过/);
});

test('实际写作接口：偏好及历史指令不能充当原文，旧客户端同样过滤', async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  server.service.planner.llm.chat = async () => problem + '\n' + invented;
  const content = '写作偏好：已与所附凭证核对一致。\n请全文评价以下办公文字。\n待修改原文：\n' + source;
  for (const fields of ['起草', '润色', '提纲', '摘要', '续写'].map(action => ({ action, originalText: source })).concat([{ action: '全文评价', originalText: source }, {}])) {
    const response = await fetch(server.url + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, writing: true, sources: [], messages: [{ role: 'user', content }] }),
    });
    assert.equal(response.status, 200);
    const { reply } = await response.json();
    assert.ok(reply.includes(problem));
    assert.ok(!reply.includes('所附凭证'));
  }
});
