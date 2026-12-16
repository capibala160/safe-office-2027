'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('../server.cjs');
const { handle,search } = require('../src/review-center.cjs');
const { record, recordDrafts } = require('../src/office-workbench.cjs');

test('制度同义词与条款定位',()=>{
  const hits=search('付款审批',[{body:'第一条\n支付须经批准',title:'费用办法'}]);
  assert.equal(hits[0].line,2);
});

test('本地向量跨词匹配保留长条款原始位置',()=>{
  const vectors=new Map([['薪酬',[1,0]],['工资',[0.95,0.05]],['差旅',[0,1]]]);
  const body='差旅\n'+'甲'.repeat(880)+'工资';
  const hits=search('薪酬',[{body}],vectors);
  assert.equal(hits.length,1);
  assert.equal(hits[0].semantic,true);
  assert.equal(hits[0].offset,700);
  assert.equal(hits[0].quote,body.split('\n')[1].slice(700));
});

test('共享技能、分派、退回、复核签字、时间线与签章验真',async t=>{
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const service=server.service;
  const auth={listUsers:()=>[{username:'manager',role:'管理员'},{username:'writer',role:'员工'}]};
  const send=(action,fields={},actor='manager')=>handle(service,{actor,role:actor==='manager'?'管理员':'员工'},auth,{action,...fields},Error);
  const skill={name:'复核',phrase:'风险',advice:'确认',template:'测试模板',version:0};
  assert.throws(()=>send('publish',skill,'writer'));
  send('publish',skill);
  send('publish',{...skill,version:1});
  assert.equal(send('list').skills.length,2);
  const input={title:'test',body:'已支付。',roles:['财务'],sources:[]};
  const saved=await record(service.store.db,'manager',input,Error);
  const key=JSON.parse(service.store.db.prepare('SELECT findings FROM office_check_detail WHERE id=?').get(saved.id).findings)[0].key;
  send('assign',{id:saved.id,key,assignee:'writer',due:'2099-10-10',note:'核对'});
  const task=send('list',{},'writer').tasks[0];
  const fields={task:task.id,id:saved.id,note:'核对记录'};
  const content=Buffer.from('meeting note').toString('base64');
  const file=send('attach',{task:task.id,name:'note.txt',content},'writer').files[0];
  assert.equal(send('download',{task:task.id,file:file.id}).content,content);
  send('remind',fields);
  send('submit',fields,'writer');
  assert.throws(()=>send('close',fields,'writer'));
  send('return',fields);
  send('submit',fields,'writer');
  send('close',fields);
  assert.equal(send('list').tasks[0].state,'已关闭');
  assert.equal(send('list').heat[0].pending,1);
  assert.equal(send('list').closures[0].closed,1);
  assert.equal(send('list',{},'writer').heat.length,0);
  const latest=await record(service.store.db,'manager',{...input,series:saved.series,body:'待付款。'},Error);
  assert.ok(send('timeline',{id:latest.id}).events.length>=6);
  const pair=crypto.generateKeyPairSync('ed25519');
  process.env.SAFE_OFFICE_REPORT_SIGN_KEY=pair.privateKey.export({type:'pkcs8',format:'pem'});
  const result=send('seal',{id:latest.id,name:skill.name,version:2});
  assert.equal(result.report.subject,skill.template);
  const verify=()=>crypto.verify(null,Buffer.from(JSON.stringify(result.report)),pair.publicKey,Buffer.from(result.signature,'base64'));
  assert.ok(verify());
  result.report.subject='changed';
  assert.equal(verify(),false);
});



test('本地队列重启续跑和旧版本失效',()=>{
  const { DatabaseSync }=require('node:sqlite');
  const { prepare,queue,tick }=require('../src/local-checks.cjs');
  const fs=require('node:fs');
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'review-queue-'));
  const path=require('node:path').join(dir,'test.db');
  let db=new DatabaseSync(path);
  try{
    prepare(db);
    db.exec('CREATE TABLE writing_spaces(owner TEXT,version INTEGER,data TEXT); CREATE TABLE review_skills(name TEXT,version INTEGER); CREATE TABLE review_actions(id TEXT,due TEXT,state TEXT)');
    db.prepare('INSERT INTO writing_spaces VALUES (?,?,?)').run('user',1,JSON.stringify([{body:'已支付。'},{body:'尽快'}]));
    queue(db,'user',{action:'enqueue',items:[0,1],version:1});
    tick(db);
    db.close();
    db=new DatabaseSync(path);
    prepare(db);
    tick(db);
    assert.ok(queue(db,'user',{}).every(j=>j.state==='完成'));
    queue(db,'user',{action:'enqueue',items:[0],version:1});
    db.exec('UPDATE writing_spaces SET version=2');
    tick(db);
    assert.match(queue(db,'user',{}).at(-1).state,/更新/);
  }finally{
    db.close();
    fs.unlinkSync(path);
    fs.rmdirSync(dir);
  }
});



test('预检任务按账号暂停、恢复和取消',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');
  const {prepare,queue}=require('../src/local-checks.cjs');
  prepare(db);
  const [job]=queue(db,'owner',{action:'enqueue',version:2,items:[0]});
  const update=(action,actor='owner')=>queue(db,actor,{id:job.id,action});
  assert.equal(update('pause')[0].state,'暂停');
  assert.equal(update('resume','other').length,0);
  assert.equal(update('resume')[0].state,'排队');
  assert.equal(update('cancel')[0].state,'取消');
  assert.equal(update('resume')[0].state,'取消');
  db.close();
});

test('到期提醒、逾期升级、失败重试与关闭去重',async t=>{
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const db=server.service.store.db;
  const {dispatch}=require('../src/local-checks.cjs');
  const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
  const calls=[];
  t.mock.method(require('../src/writing-push.cjs'),'notify',async(_db,[actor],review)=>{
    assert.equal(review,true);
    calls.push(actor);
    return actor==='owner' || calls.filter(a=>a==='writer').length>1;
  });
  for(const name of ['owner','writer'])db.prepare('INSERT INTO writing_push VALUES (?,?,?)').run(name,name,'{}');
  db.prepare("INSERT INTO review_actions(id,owner,assignee,due,state) VALUES ('t','owner','writer',?,'待整改')").run(today);
  await dispatch(db);
  await dispatch(db);
  assert.deepEqual(calls,['writer']);
  db.exec("UPDATE review_actions SET due='2000-01-01'; UPDATE review_delivery SET retry=0");
  await dispatch(db);
  await dispatch(db);
  assert.deepEqual(calls.sort(),['owner','writer','writer']);
  db.exec("UPDATE review_actions SET state='已关闭'; DELETE FROM review_delivery");
  await dispatch(db);
  assert.equal(calls.length,3);
});


test('全过程追溯：修改前后快照、历史版本与差异对比', async t => {
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const service=server.service;
  class TestError extends Error { constructor(code,message,status){super(message);this.code=code;this.status=status;} }
  const auth={listUsers:()=>[{username:'manager',role:'管理员'},{username:'writer',role:'员工'}]};
  const send=(action,fields={},actor='manager')=>handle(service,{actor,role:actor==='manager'?'管理员':'员工'},auth,{action,...fields},TestError);
  const db=service.store.db;
  const series='trace-series-0001';
  recordDrafts(db,'manager',[{title:'初稿',body:'第一版正文。',reviewSeries:series}]);
  recordDrafts(db,'manager',[{title:'初稿',body:'第一版正文。',reviewSeries:series}]);
  recordDrafts(db,'manager',[{title:'修订稿',body:'第一版正文。\n第二版新增。',reviewSeries:series}]);
  const events=db.prepare("SELECT action,note FROM review_events WHERE owner='manager' AND series=? ORDER BY seq").all(series);
  assert.deepEqual(events.map(e=>e.action),['起草','修改文稿']);
  const saved=await record(db,'manager',{title:'修订稿',body:'第一版正文。\n第二版新增。',roles:['财务'],sources:[],series},Error);
  const timeline=send('timeline',{id:saved.id});
  const versionEvents=timeline.events.filter(e=>e.seq);
  assert.equal(versionEvents.length,2);
  assert.equal(versionEvents[0].snapshot,1);
  assert.equal(versionEvents[1].snapshot,1);
  const versions=send('versions',{id:saved.id}).versions;
  assert.equal(versions.length,2);
  assert.equal(versions[0].action,'起草');
  assert.equal(versions[1].title,'修订稿');
  const diff=send('version-diff',{id:saved.id,seq:versions[1].seq});
  assert.equal(diff.before.body,'第一版正文。');
  assert.equal(diff.before.title,'初稿');
  assert.equal(diff.after.body,'第一版正文。\n第二版新增。');
  assert.equal(diff.after.title,'修订稿');
  const first=send('version-diff',{id:saved.id,seq:versions[0].seq});
  assert.equal(first.before,null);
  assert.equal(first.after.body,'第一版正文。');
  assert.throws(()=>send('version-diff',{id:saved.id,seq:999999}),/版本不存在/);
  assert.throws(()=>send('version-diff',{id:saved.id,seq:'bad'}),/版本编号无效/);
  assert.throws(()=>send('version-diff',{id:saved.id,seq:versions[0].seq},'writer'),/无权/);
});

test('整改送达记录：状态计算与按权限过滤', async t => {
  const server=await startServer({port:0});
  t.after(()=>server.close());
  const db=server.service.store.db;
  const {dispatch}=require('../src/local-checks.cjs');
  const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
  const calls=[];
  t.mock.method(require('../src/writing-push.cjs'),'notify',async(_db,[actor])=>{calls.push(actor);return false;});
  db.prepare('INSERT INTO writing_push VALUES (?,?,?)').run('writer','writer','{}');
  db.prepare("INSERT INTO review_actions(id,owner,assignee,due,state,label) VALUES ('t1','owner','writer',?,'待整改','核对金额')").run(today);
  await dispatch(db);
  assert.deepEqual(calls,['writer']);
  const list=(actor,admin=false)=>handle(server.service,{actor,role:admin?'管理员':'员工'}, {listUsers:()=>[]}, {action:'list'}, Error);
  const writer=list('writer');
  assert.equal(writer.deliveries.length,1);
  assert.equal(writer.deliveries[0].status,'重试等待中');
  assert.equal(writer.deliveries[0].subscribed,true);
  assert.equal(writer.deliveries[0].label,'核对金额');
  assert.equal(writer.tasks.length,1);
  const owner=list('owner');
  assert.equal(owner.deliveries.length,1);
  const outsider=list('other');
  assert.equal(outsider.deliveries.length,0);
  assert.equal(outsider.tasks.length,0);
  assert.equal(typeof writer.push.configured,'boolean');
  assert.equal(typeof writer.push.reminders,'boolean');
  const admin=list('admin',true);
  assert.equal(admin.deliveries.length,1);
});
