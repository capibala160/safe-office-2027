'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');

test('强制复审：缺号、伪造零风险、旧稿与整改趋势', async t => {
  const server = await startServer({port:0});
  t.after(() => server.close());
  process.env.SAFE_OFFICE_REQUIRE_REVIEW = '1';
  const post = (path, data) => fetch(server.url + '/api/writing/' + path, {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
  });
  const draft = { title:'测试', body:'已支付。', sources:[], to:'team@corp.internal' };
  assert.equal((await post('mail',draft)).status,409);
  const record = async data => (await post('workbench',{...data,action:'record',total:0,pending:0,roles:['财务']})).json();
  const first = await record(draft);
  assert.equal(first.pending,1);
  assert.equal((await post('mail',{...draft,checkId:first.id})).status,409);
  const corrected = {...draft,body:'尚未付款。',series:first.series};
  const second = await record(corrected);
  assert.equal(second.pending,0);
  assert.equal((await post('mail',{...draft,checkId:second.id})).status,409);
  assert.equal((await post('mail',{...corrected,checkId:second.id})).status,200);
  const desk = await (await fetch(server.url+'/api/writing/workbench')).json();
  assert.equal(desk.stats.resolved,1);
  assert.equal(desk.stats.total,1);
  assert.equal(desk.stats.trend.length,1);
});
