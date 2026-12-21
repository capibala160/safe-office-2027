'use strict';

// Run from prototype. Only tracked project documentation and synthetic scope markers are indexed.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {startServer} = require('../server.cjs');
const index = require('../src/bge-index.cjs');
const bge = require('../src/bge.cjs');
const {handle} = require('../src/review-center.cjs');

async function main() {
  assert.ok(bge.available,'本地模型不可用');
  const root=path.resolve(__dirname,'../../docs');
  const sources=fs.readdirSync(root).filter(name=>/^\d+.*\.md$/.test(name))
    .map(name=>({name,size:fs.statSync(path.join(root,name)).size}))
    .sort((a,b)=>b.size-a.size).slice(0,2);
  assert.equal(sources.length,2);
  const files=sources.map(({name},id)=>({
    id:'doc'+id,title:name,body:fs.readFileSync(path.join(root,name),'utf8'),level:'公开',
  }));
  const actors=Array.from({length:12},(_,i)=>'actor'+i);
  for (const actor of actors) files.push({id:actor,title:'个人差旅制度',body:'差旅住宿报销限额 '+actor,level:'公开'});
  const map=new Map(files.map(file=>[file.id,{...file,documentHash:crypto.createHash('sha256').update(file.body).digest('hex')}]));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'office-load-'));
  const storeFile=path.join(dir,'load.sqlite');
  const server=await startServer({port:0,storeFile});
  const {service}=server;
  const db=service.store.db;
  const measurements=[];
  const original=bge.score;
  bge.score=async(query,passages)=>{
    const start=performance.now();
    try {return await original(query,passages);}
    finally {
      if (query===null) measurements.push({count:passages.length,chars:passages.reduce((n,t)=>n+t.length,0),ms:Math.round(performance.now()-start)});
    }
  };
  try {
    service.listDocuments=({actor})=>files.filter(file=>file.id.startsWith('doc') || file.id===actor);
    service.getDocument=id=>map.get(id);
    const insert=db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',1,'admin')");
    for(const file of map.values()) insert.run(file.id,file.documentHash);
    const started=performance.now();
    index.sync(service);
    const initial=index.status(db);
    const rounds=[];
    async function probe(users,phase) {
      const results=await Promise.all(actors.slice(0,users).map(async actor=>{
        const start=performance.now();
        const result=await handle(service,{actor,role:'员工'},null,{action:'search',query:'差旅住宿报销限额 '+actor},Error);
        assert.ok(result.hits.every(hit=>hit.doc.startsWith('doc') || hit.doc===actor),'可见性异常');
        assert.ok(result.hits.some(hit=>hit.doc===actor),'缺少本人制度');
        return {ms:Math.round(performance.now()-start),fallback:result.engine!=='bge-small-zh-v1.5',missing:result.missing};
      }));
      const times=results.map(r=>r.ms).sort((a,b)=>a-b);
      const row={users,phase,p50:times[Math.ceil(users/2)-1],p95:times[Math.ceil(users*0.95)-1],
        fallback:results.filter(r=>r.fallback).length,missing:Math.max(...results.map(r=>r.missing??0))};
      rounds.push(row);
      console.log(row);
      assert.equal(row.fallback,0);
      if(phase==='ready')assert.equal(row.missing,0);
    }
    const first=index.tick(service);
    await probe(8,'building');
    await first;
    while(true) {
      const state=index.status(db);
      if (state.ready===state.total) break;
      assert.ok(!state.failed && performance.now()-started<300000,JSON.stringify(state));
      if (!await index.tick(service)) await new Promise(resolve=>setTimeout(resolve,75));
    }
    const buildMs=Math.round(performance.now()-started);
    for(const users of [1,4,8,12]) for(let i=0;i<3;i++)await probe(users,'ready');
    const report={sources,characters:files.slice(0,2).map(f=>f.body.length),vectors:initial.total,buildMs,
      batches:measurements.length,maxBatchMs:Math.max(...measurements.map(r=>r.ms)),
      maxBatchChars:Math.max(...measurements.map(r=>r.chars)),rounds};
    console.log(JSON.stringify({...report,rounds:undefined}));
    fs.mkdirSync(path.resolve(__dirname,'../out/bench'),{recursive:true});
    fs.writeFileSync(path.resolve(__dirname,'../out/bench/bge-concurrent.json'),JSON.stringify(report,null,2));
  } finally {
    bge.score=original;
    await server.close();
    for(const suffix of ['','-wal','-shm'])fs.rmSync(storeFile+suffix,{force:true});
    fs.rmdirSync(dir);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
