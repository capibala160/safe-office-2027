'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');
const bge = require('../src/bge.cjs');

test('制度检索通过本地 BGE 召回不同措辞，遵循可见范围及版本', {skip:!bge.available}, async t=>{
  const server = await startServer({port:0});
  t.after(()=>server.close());
  const { service } = server;
  const files = [
    {id:'travel',title:'差旅费用管理办法',body:'员工出差住宿费限额为每天五百元。'},
    {id:'pay',title:'薪酬制度',body:'薪酬按月汇入职工银行账户。'},
    {id:'seal',title:'公章保管制度',body:'公章须由专人保管。'},
    {id:'hidden',title:'工资发放',body:'工资发放',deleted:true},
    {id:'old',title:'报销标准',body:'报销标准',documentHash:'changed'},
    {id:'private',title:'工资发放',body:'工资发放',level:'机密'},
  ];
  t.mock.method(service,'listDocuments',()=>files);
  t.mock.method(service,'getDocument',id=>({documentHash:id,...files.find(file=>file.id===id)}));
  const insert=service.store.db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',1,'admin')");
  for(const file of files) insert.run(file.id,file.id);
  async function search(query) {
    const response = await fetch(server.url+'/api/writing/center',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'search',query}),
    });
    assert.equal(response.status,200);
    const {engine,hits}=await response.json();
    assert.equal(engine,'bge-small-zh-v1.5');
    assert.ok(hits.every(hit=>['travel','pay','seal'].includes(hit.doc)));
    return hits;
  }
  const [travel,pay]=await Promise.all([search('报销标准'),search('工资发放')]);
  assert.equal(travel[0]?.doc,'travel');
  assert.equal(pay[0]?.doc,'pay');
  assert.equal(pay[0].semantic,true);
  assert.equal(pay[0].quote,files[1].body);
  files[1].deleted=true;
  assert.ok((await search('工资发放')).every(hit=>hit.doc!=='pay'));
  assert.deepEqual(await search('台风预警'),[]);
});

test('可用内存不足时 BGE 降级为本地词语检索而不加载模型', async t=>{
  const saved=process.env.SAFE_OFFICE_BGE_MIN_FREE_MB;
  process.env.SAFE_OFFICE_BGE_MIN_FREE_MB='999999';
  t.after(()=>{ if(saved===undefined)delete process.env.SAFE_OFFICE_BGE_MIN_FREE_MB; else process.env.SAFE_OFFICE_BGE_MIN_FREE_MB=saved; });
  assert.equal(bge.available,false);
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const {service}=server;
  t.mock.method(service,'listDocuments',()=>[{id:'d1',title:'差旅费用管理办法',body:'员工出差住宿费限额为每天五百元。'}]);
  t.mock.method(service,'getDocument',()=>({documentHash:'d1',body:'员工出差住宿费限额为每天五百元。',title:'差旅费用管理办法',level:'公开'}));
  service.store.db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES ('d1','d1','企业制度','2099-01-01',1,'admin')").run();
  const response=await fetch(server.url+'/api/writing/center',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'search',query:'报销标准'})});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.engine,'fallback');
  assert.ok(Array.isArray(body.hits));
});
