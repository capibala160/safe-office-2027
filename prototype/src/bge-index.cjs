'use strict';

const crypto = require('node:crypto');
const bge = require('./bge.cjs');
const {segments} = require('./review-center.cjs');
const running = new WeakSet();
const batchSize = 24;

/** @param {string} text */
function fingerprint(text) {
  return crypto.createHash('sha256').update('bge-small-zh-v1.5:cls:69a0b846:').update(text).digest('hex');
}

/** @param {any} service @param {any} standard */
function read(service,standard) {
  if (!standard || standard.expires<new Date().toISOString().slice(0,10) ||
      service.business?.deletedDocIds?.has(standard.doc)) return null;
  try {
    const file = service.getDocument(standard.doc,{actor:standard.editor,role:'管理员'});
    if (!file?.body || file.deleted || file.tainted || file.level==='机密' ||
        file.documentHash!==standard.digest) return null;
    return {doc:standard.doc,title:file.title,body:file.body};
  } catch (error) {
    if (/** @type {any} */(error).code==='NOT_FOUND') return null;
    throw error;
  }
}

/** @param {any} file */
function passages(file) {
  const texts = new Map();
  if (file) {
    const title = file.title.slice(0,384);
    texts.set(fingerprint(title),title);
    for (const {quote} of segments([file],384)) texts.set(fingerprint(quote),quote);
  }
  return texts;
}

/** Reuse unchanged passages even when line numbers or the document version change.
 * @param {any} service @param {string} [doc] */
function sync(service,doc) {
  const db = service.store.db;
  const standards = doc ? db.prepare('SELECT * FROM office_standards WHERE doc=?').all(doc)
    : db.prepare('SELECT * FROM office_standards').all();
  const existing = db.prepare('SELECT hash FROM bge_segments WHERE doc=?');
  const remove = db.prepare('DELETE FROM bge_segments WHERE doc=? AND hash=?');
  const insert = db.prepare('INSERT OR IGNORE INTO bge_segments(doc,hash) VALUES (?,?)');
  db.exec('SAVEPOINT vector_sync');
  try {
    if (!doc) db.exec('DELETE FROM bge_segments WHERE doc NOT IN (SELECT doc FROM office_standards)');
    if (doc && !standards.length) db.prepare('DELETE FROM bge_segments WHERE doc=?').run(doc);
    for (const row of standards) {
      const wanted = passages(read(service,row));
      for (const previous of existing.all(row.doc)) {
        if (!wanted.delete(previous.hash)) remove.run(row.doc,previous.hash);
      }
      for (const key of wanted.keys()) insert.run(row.doc,key);
    }
    db.exec('RELEASE vector_sync');
  } catch (error) {
    db.exec('ROLLBACK TO vector_sync; RELEASE vector_sync');
    throw error;
  }
}

/** @param {any} db */
function status(db) {
  const counts = db.prepare(`SELECT count(*) total,count(vector) ready,
    count(CASE WHEN attempts>=3 AND vector IS NULL THEN 1 END) failed,
    count(CASE WHEN attempts BETWEEN 1 AND 2 AND vector IS NULL THEN 1 END) retrying,
    count(DISTINCT doc) documents FROM bge_segments`).get();
  return {...counts,paused:!!db.prepare('SELECT paused FROM bge_control').get().paused,
    running:running.has(db),available:bge.available};
}

/** @param {any} service */
async function tick(service) {
  const db = service.store.db;
  if (!db.isOpen || running.has(db) || !db.prepare(`SELECT 1 FROM bge_segments
    WHERE vector IS NULL AND attempts<3 AND due<=? LIMIT 1`).get(Date.now())) return false;
  if (db.prepare('SELECT paused FROM bge_control').get().paused || !bge.available) return false;
  running.add(db);
  try {
    const tasks = db.prepare(`SELECT doc,hash FROM bge_segments WHERE vector IS NULL
      AND attempts<3 AND due<=? ORDER BY due,doc LIMIT ?`).all(Date.now(),batchSize);
    const lookup = db.prepare('SELECT * FROM office_standards WHERE doc=?');
    const docs = new Map();
    /** @type {{doc:string,hash:string,text:string}[]} */
    const batch = [];
    for (const task of tasks) {
      if (!docs.has(task.doc)) docs.set(task.doc,passages(read(service,lookup.get(task.doc))));
      const text = docs.get(task.doc).get(task.hash);
      if (text===undefined) db.prepare('DELETE FROM bge_segments WHERE doc=? AND hash=?').run(task.doc,task.hash);
      else {
        // Limit the amount of text in a worker turn so interactive queries can run between batches.
        if (batch.length && batch.reduce((sum,row)=>sum+row.text.length,0)+text.length>1536) break;
        batch.push({...task,text});
      }
    }
    if (!batch.length) return true;
    let vectors;
    try {
      vectors = await bge.score(null,batch.map(task=>task.text));
      if (vectors.length!==batch.length || vectors.some(v=>!(v instanceof Float32Array) || v.length!==512)) {
        throw new Error('向量格式错误');
      }
    } catch {
      if (!db.isOpen) return false;
      const retry = db.prepare(`UPDATE bge_segments SET attempts=attempts+1,due=?+2000*(attempts+1)
        WHERE doc=? AND hash=? AND vector IS NULL`);
      for (const task of batch) retry.run(Date.now(),task.doc,task.hash);
      return false;
    }
    if (!db.isOpen || db.prepare('SELECT paused FROM bge_control').get().paused) return false;
    const save = db.prepare('UPDATE bge_segments SET vector=?,attempts=0,due=0 WHERE doc=? AND hash=? AND vector IS NULL');
    service.store._transaction(()=>{
      for (const [i,task] of batch.entries()) {
        save.run(Buffer.from(vectors[i].buffer,vectors[i].byteOffset,vectors[i].byteLength),task.doc,task.hash);
      }
    });
    return true;
  } finally {
    running.delete(db);
  }
}

/** @param {any} db @param {string} query @param {any[]} rows */
async function score(db,query,rows) {
  const queryVectors = await bge.encodeQuery(query);
  const lookup = db.prepare('SELECT hash,vector FROM bge_segments WHERE doc=? AND vector IS NOT NULL');
  let previous;
  const vectors = new Map();
  const scores = new Array(rows.length*2).fill(0);
  const pendingTexts = [];
  let missing = 0;
  const bestDot = (/** @type {Float32Array} */ vector) => {
    let best = 0;
    for (const q of queryVectors) {
      let dot = 0;
      for (let i=0;i<vector.length;i++) dot+=vector[i]*q[i];
      if (dot>best) best=dot;
    }
    return best;
  };
  for (let index=0; index<rows.length; index++) {
    const row=rows[index];
    if (row.doc!==previous) {
      vectors.clear();
      previous=row.doc;
      for (const part of lookup.all(row.doc)) {
        if (part.vector.byteLength===2048) vectors.set(part.hash,new Float32Array(part.vector.slice().buffer));
      }
    }
    const texts=[row.title.slice(0,384),row.quote];
    for (let side=0; side<2; side++) {
      const text=texts[side];
      const vector=vectors.get(fingerprint(text));
      const position=index*2+side;
      if (vector) scores[position]=bestDot(vector);
      else {
        missing++;
        // Small collections remain searchable immediately. Large backlogs stay off the request path.
        if (rows.length<=batchSize) pendingTexts.push({position,text});
      }
    }
  }
  if (pendingTexts.length) {
    const embedded = await bge.score(null,pendingTexts.map(item=>item.text));
    for (let i=0;i<pendingTexts.length;i++) {
      const vector=embedded[i];
      if (vector instanceof Float32Array) scores[pendingTexts[i].position]=bestDot(vector);
    }
  }
  return {scores,missing};
}

/** @param {any} service */
function start(service) {
  let stopped=false;
  let lastSync=0;
  let timer=/** @type {NodeJS.Timeout} */ (setTimeout(loop,200));
  timer.unref();
  async function loop() {
    let more=false;
    try {
      if (stopped || !service.store.db.isOpen) return;
      if (Date.now()-lastSync>60000) {
        sync(service);
        lastSync=Date.now();
      }
      more=await tick(service);
    } catch { console.warn('制度向量索引维护失败，将重试'); }
    if (!stopped) {
      timer=setTimeout(loop,more?10:1000);
      timer.unref();
    }
  }
  return ()=>{ stopped=true; clearTimeout(timer); };
}

module.exports={sync,status,tick,score,start,fingerprint,passages};
