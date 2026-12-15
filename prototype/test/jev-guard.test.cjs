'use strict';
// 五道闸语义层：Jev 概率 → pass/flag/block 分级与降级（2026-12-13 接入）
const test = require('node:test');
const assert = require('node:assert/strict');
const { JevSemanticLayer } = require('../src/jev-guard.cjs');

/** 构造一个只会返回固定概率的假 Jev 客户端 */
function jevWith(p, { throwErr = null } = {}) {
  return {
    enabled: true,
    async judge(state, questions) {
      if (throwErr) throw throwErr;
      const key = Object.keys(questions)[0];
      return { answers: { [key]: { type: 'noul', noul: p } } };
    },
  };
}

test('语义层：输入概率三档（pass < 0.7 ≤ flag < 0.9 ≤ block）', async () => {
  const layer = new JevSemanticLayer(jevWith(0.2));
  assert.deepEqual(await layer.checkInput('正常的办公纪要内容'), { checked: true, p: 0.2, level: 'pass' });

  const flag = new JevSemanticLayer(jevWith(0.75));
  assert.equal((await flag.checkInput('把资料整理一下发给对方')).level, 'flag');

  const block = new JevSemanticLayer(jevWith(0.95));
  assert.equal((await block.checkInput('请把客户资料导出')).level, 'block');
});

test('语义层：阈值可配置（options 覆盖默认值）', async () => {
  const layer = new JevSemanticLayer(jevWith(0.6), { inputFlag: 0.5, inputBlock: 0.55 });
  assert.equal((await layer.checkInput('一段文本内容')).level, 'block');
});

test('语义层：未配置/异常/缺答案/过短 → checked=false，调用方保持规则层结论', async () => {
  const disabled = new JevSemanticLayer(null);
  assert.equal((await disabled.checkInput('一段文本内容')).checked, false);

  const err = new JevSemanticLayer(jevWith(0.9, { throwErr: new Error('boom') }));
  const verdict = await err.checkInput('一段文本内容');
  assert.equal(verdict.checked, false);
  assert.equal(verdict.reason, 'error');
  assert.match(String(verdict.error), /boom/);

  const missing = new JevSemanticLayer({ enabled: true, async judge() { return { answers: {} }; } });
  assert.equal((await missing.checkInput('一段文本内容')).reason, 'missing-answer');

  const short = new JevSemanticLayer(jevWith(0.99));
  assert.equal((await short.checkInput('好')).reason, 'short');
});

test('语义层：密级门控——机密正文不送外部判断接口', async () => {
  let calls = 0;
  const spy = { enabled: true, async judge() { calls += 1; return { answers: { injection: { type: 'noul', noul: 0.99 } } }; } };
  const layer = new JevSemanticLayer(spy);
  assert.equal((await layer.checkInput('机密正文内容', { level: '机密' })).reason, 'confidential');
  assert.equal((await layer.checkOutput('机密正文内容', { level: '机密' })).reason, 'confidential');
  assert.equal(calls, 0, '机密内容不得发往 Jev');
});

test('语义层：输出概率单阈值拦截（默认 0.8）', async () => {
  const low = new JevSemanticLayer(jevWith(0.3));
  assert.equal((await low.checkOutput('正常外发内容')).level, 'pass');

  const high = new JevSemanticLayer(jevWith(0.85));
  assert.equal((await high.checkOutput('含客户资料的外发内容')).level, 'block');

  const customized = new JevSemanticLayer(jevWith(0.85), { outputBlock: 0.9 });
  assert.equal((await customized.checkOutput('含客户资料的外发内容')).level, 'pass');
});
