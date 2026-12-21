'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Worker} = require('node:worker_threads');
const bge = require('./bge.cjs');
const {segments} = require('./review-center.cjs');
const running = new WeakSet();
const batchSize = 24;
const vectorBytes = 512 * 4;
const parallelRows = 2000;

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

/** @param {any} db @param {any} counts */
function storage(db,counts) {
  let databaseBytes = 0;
  let freeBytes = null;
  let file = null;
  try {
    const pages = db.prepare('PRAGMA page_count').get();
    const size = db.prepare('PRAGMA page_size').get();
    databaseBytes = Number(pages?.page_count || 0) * Number(size?.page_size || 0);
    const row = /** @type {any[]} */ (db.prepare('PRAGMA database_list').all()).find((entry) => entry.name === 'main');
    file = row?.file || null;
    if (file) {
      const stats = fs.statfsSync(path.dirname(file));
      freeBytes = Number(stats.bavail) * Number(stats.bsize);
    }
  } catch { /* 存储信息只用于展示，取不到时留空 */ }
  return {
    vectors: Number(counts?.ready || 0),
    vectorBytes: Number(counts?.vectorBytes || 0),
    databaseBytes,
    freeBytes,
    file,
  };
}

/** @param {any} db */
function status(db) {
  const counts = db.prepare(`SELECT count(*) total,count(vector) ready,
    coalesce(sum(length(vector)),0) vectorBytes,
    count(CASE WHEN attempts>=3 AND vector IS NULL THEN 1 END) failed,
    count(CASE WHEN attempts BETWEEN 1 AND 2 AND vector IS NULL THEN 1 END) retrying,
    count(DISTINCT doc) documents FROM bge_segments`).get();
  const { vectorBytes: _vectorBytes, ...rest } = counts;
  return {...rest,paused:!!db.prepare('SELECT paused FROM bge_control').get().paused,
    running:running.has(db),available:bge.available,storage:storage(db,counts)};
}

/** 向量是否可用：2048 字节（512 个 float32）、全部有限且范数非零。
 * @param {any} vector @returns {{valid:boolean,unit:boolean}} */
function inspectVector(vector) {
  if (!(vector instanceof Uint8Array) || vector.byteLength !== vectorBytes) return {valid:false,unit:false};
  const view = new DataView(vector.buffer, vector.byteOffset, vectorBytes);
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    const value = view.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) return {valid:false,unit:false};
    sum += value * value;
  }
  if (!(sum > 1e-12)) return {valid:false,unit:false};
  return {valid:true,unit:Math.abs(Math.sqrt(sum) - 1) <= 0.05};
}

/** @param {any} db */
function revision(db) {
  try { return db.prepare('SELECT version FROM bge_revision WHERE id=1').get()?.version ?? null; }
  catch { return null; }
}

/** 进程内向量快照：全部 512 维向量存放在一个 SharedArrayBuffer 的 Float32Array 中，
 * 文档 → { hash → 全局向量槽位 }；避免每次查询按文档逐条查 SQLite、复制 BLOB 再逐条做点积。
 * 共享内存可被并行打分线程直接读取，无需复制。失效依据：bge_segments 上的触发器维护 bge_revision 版本号。 */
/** @type {WeakMap<object,{version:number|null,docs:Map<string,{index:Map<string,number>}>,sab:SharedArrayBuffer,flat:Float32Array,slots:number}>} */
const snapshots = new WeakMap();

/** @param {any} db */
function snapshot(db) {
  const version = revision(db);
  const cached = snapshots.get(db);
  if (cached && version !== null && cached.version === version) return cached;
  let capacity = 0;
  try { capacity = Number(db.prepare('SELECT count(*) AS n FROM bge_segments WHERE vector IS NOT NULL').get()?.n || 0); }
  catch { capacity = 0; }
  const sab = new SharedArrayBuffer(capacity * vectorBytes);
  const bytes = new Uint8Array(sab);
  /** @type {Map<string,{index:Map<string,number>}>} */
  const docs = new Map();
  let slots = 0;
  for (const row of db.prepare('SELECT doc,hash,vector FROM bge_segments WHERE vector IS NOT NULL ORDER BY doc').iterate()) {
    // 长度损坏的向量不进入快照：检索按缺失处理，完整性检查会报告并可由异常重建修复。
    if (!(row.vector instanceof Uint8Array) || row.vector.byteLength !== vectorBytes || slots >= capacity) continue;
    let entry = docs.get(row.doc);
    if (!entry) { entry = { index: new Map() }; docs.set(row.doc, entry); }
    entry.index.set(row.hash, slots);
    bytes.set(new Uint8Array(row.vector.buffer, row.vector.byteOffset, vectorBytes), slots * vectorBytes);
    slots++;
  }
  const built = { version, docs, sab, flat: new Float32Array(sab), slots };
  snapshots.set(db, built);
  return built;
}

/** @param {any} db */
function invalidate(db) {
  snapshots.delete(db);
}

/** 大规模检索的并行点积线程池：按可用核数最多 8 个线程，单核主机不启用（走同步路径）。
 * 线程只读取共享向量快照并计算点积；小库（< parallelRows 段）不创建线程池。 */
/** @type {any} */
let scoringPool;
function getPool() {
  if (scoringPool !== undefined) return scoringPool;
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  if (cores < 2) { scoringPool = null; return null; }
  const size = Math.min(4, cores - 1);
  /** @type {{worker:any,queue:{resolve:Function,reject:Function}[],sab:SharedArrayBuffer|null,dead:boolean}[]} */
  const workers = [];
  /** @type {any} */
  const pool = {
    workers,
    /** @param {any} index @param {Int32Array} slots @param {Float32Array[]} queries @param {number} total */
    async score(index, slots, queries, total) {
      const live = workers.filter((item) => !item.dead);
      if (!live.length) throw new Error('评分线程不可用');
      const chunk = Math.ceil(total / live.length);
      const chunks = await Promise.all(live.map((item, i) => {
        const start = i * chunk;
        const end = Math.min(total, start + chunk);
        if (end <= start) return Promise.resolve(null);
        return new Promise((resolve, reject) => {
          item.worker.ref();
          item.queue.push({ resolve, reject });
          if (item.sab !== index.sab) {
            // buffer 消息先于 score 消息到达，工作线程按序处理
            item.worker.postMessage({ kind: 'buffer', sab: index.sab });
            item.sab = index.sab;
          }
          item.worker.postMessage({ kind: 'score', slots, queries, start, end });
        });
      }));
      const result = new Float64Array(total * 2);
      chunks.forEach((message, i) => { if (message) result.set(message.scores, i * chunk * 2); });
      return result;
    },
  };
  /** @param {any} item */
  const markDead = (item) => {
    if (item.dead) return;
    item.dead = true;
    while (item.queue.length) item.queue.shift()?.reject(new Error('评分线程不可用'));
    if (scoringPool !== pool) return;
    scoringPool = null;
    for (const other of workers) {
      other.dead = true;
      while (other.queue.length) other.queue.shift()?.reject(new Error('评分线程不可用'));
      void other.worker.terminate();
    }
  };
  try {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(require.resolve('./bge-score-worker.cjs'));
      /** @type {any} */
      const item = { worker, queue: [], sab: null, dead: false };
      // 空闲时 unref 不阻止进程退出；有评分请求在途时 ref，保证 await 期间进程存活。
      worker.once('online', () => { if (!item.queue.length) worker.unref(); });
      worker.on('message', (/** @type {any} */ message) => {
        const pending = item.queue.shift();
        if (pending) pending.resolve(message);
        if (!item.queue.length) worker.unref();
      });
      worker.on('error', () => markDead(item));
      worker.on('exit', () => markDead(item));
      workers.push(item);
    }
  } catch {
    for (const item of workers) void item.worker.terminate();
    scoringPool = null;
    return null;
  }
  scoringPool = pool;
  return pool;
}

/** @param {Float32Array} vector @param {Float32Array[]} queries */
function bestDot(vector, queries) {
  let best = 0;
  for (const query of queries) {
    let dot = 0;
    for (let i = 0; i < 512; i++) dot += vector[i] * query[i];
    if (dot > best) best = dot;
  }
  return best;
}

/** @param {Float32Array} flat @param {number} slot @param {Float32Array[]} queries */
function slotDot(flat, slot, queries) {
  const base = slot * 512;
  let best = 0;
  for (let q = 0; q < queries.length; q++) {
    const query = queries[q];
    let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
    for (let i = 0; i < 512; i += 4) {
      a0 += flat[base + i] * query[i];
      a1 += flat[base + i + 1] * query[i + 1];
      a2 += flat[base + i + 2] * query[i + 2];
      a3 += flat[base + i + 3] * query[i + 3];
    }
    const dot = (a0 + a1) + (a2 + a3);
    if (dot > best) best = dot;
  }
  return best;
}

/** @param {any} db @param {string} query @param {any[]} rows */
async function score(db,query,rows) {
  const queryVectors = await bge.encodeQuery(query);
  const index = snapshot(db);
  const total = rows.length;
  const slots = new Int32Array(total*2).fill(-1);
  const pendingTexts = [];
  let missing = 0;
  let previous = '';
  /** @type {{index:Map<string,number>} | null} */
  let entry = null;
  let titleSlot = -1;
  for (let position = 0; position < total; position++) {
    const row = rows[position];
    if (row.doc !== previous) {
      previous = row.doc;
      entry = index.docs.get(row.doc) || null;
      titleSlot = -1;
      if (entry) {
        const found = entry.index.get(row.titleHash || fingerprint(row.title.slice(0,384)));
        if (found !== undefined) titleSlot = found;
      }
    }
    const titlePosition = position*2;
    if (titleSlot >= 0) slots[titlePosition] = titleSlot;
    else {
      missing++;
      // Small collections remain searchable immediately. Large backlogs stay off the request path.
      if (total<=batchSize) pendingTexts.push({position:titlePosition,text:row.title.slice(0,384)});
    }
    const quoteSlot = entry ? entry.index.get(row.hash || fingerprint(row.quote)) : undefined;
    const quotePosition = titlePosition+1;
    if (quoteSlot !== undefined) slots[quotePosition] = quoteSlot;
    else {
      missing++;
      if (total<=batchSize) pendingTexts.push({position:quotePosition,text:row.quote});
    }
  }
  const scores = new Array(total*2).fill(0);
  let parallel = null;
  if (total >= parallelRows) {
    const pool = getPool();
    if (pool) {
      try { parallel = await pool.score(index,slots,queryVectors,total); }
      catch { parallel = null; }
    }
  }
  if (parallel) {
    for (let i = 0; i < slots.length; i++) scores[i] = parallel[i];
  } else {
    // 同步路径：标题向量在同文档相邻段中复用，避免重复点积。
    const flat = index.flat;
    let lastTitleSlot = -2;
    let lastTitleScore = 0;
    for (let position = 0; position < slots.length; position++) {
      const slot = slots[position];
      if (slot < 0) {
        if ((position & 1) === 0) lastTitleSlot = -2;
        continue;
      }
      if (position & 1) { scores[position] = slotDot(flat,slot,queryVectors); continue; }
      if (slot === lastTitleSlot) { scores[position] = lastTitleScore; continue; }
      lastTitleSlot = slot;
      lastTitleScore = slotDot(flat,slot,queryVectors);
      scores[position] = lastTitleScore;
    }
  }
  if (pendingTexts.length) {
    const embedded = await bge.score(null,pendingTexts.map(item=>item.text));
    for (let i=0;i<pendingTexts.length;i++) {
      const vector=embedded[i];
      if (vector instanceof Float32Array) scores[pendingTexts[i].position]=bestDot(vector,queryVectors);
    }
  }
  return {scores,missing};
}

/** 索引完整性检查（只读）：与当前制度库比对，报告过期/孤儿/缺失/损坏/待生成/失败与存储占用。
 * @param {any} service */
function check(service) {
  const db = service.store.db;
  const standards = db.prepare('SELECT * FROM office_standards').all();
  /** @type {Map<string,Set<string>>} */
  const expected = new Map();
  let expectedSegments = 0;
  for (const standard of standards) {
    const wanted = new Set(passages(read(service,standard)).keys());
    if (!wanted.size) continue;
    expected.set(standard.doc,wanted);
    expectedSegments += wanted.size;
  }
  const rows = db.prepare('SELECT doc,hash,vector,attempts FROM bge_segments').all();
  let ready = 0, pending = 0, failed = 0, invalid = 0, nonNormalized = 0, orphan = 0, stale = 0;
  /** @type {Map<string,Set<string>>} */
  const present = new Map();
  for (const row of rows) {
    let seen = present.get(row.doc);
    if (!seen) { seen = new Set(); present.set(row.doc,seen); }
    seen.add(row.hash);
    const wanted = expected.get(row.doc);
    if (!wanted) { orphan++; continue; }
    if (!wanted.has(row.hash)) { stale++; continue; }
    if (row.vector === null || row.vector === undefined) {
      if (Number(row.attempts) >= 3) failed++;
      else pending++;
      continue;
    }
    const verdict = inspectVector(row.vector);
    if (!verdict.valid) { invalid++; continue; }
    if (!verdict.unit) nonNormalized++;
    ready++;
  }
  let missing = 0;
  for (const [doc, wanted] of expected) {
    const seen = present.get(doc);
    for (const hash of wanted) if (!seen || !seen.has(hash)) missing++;
  }
  const counts = db.prepare(`SELECT count(*) total,count(vector) ready,
    coalesce(sum(length(vector)),0) vectorBytes,
    count(CASE WHEN attempts>=3 AND vector IS NULL THEN 1 END) failed,
    count(CASE WHEN attempts BETWEEN 1 AND 2 AND vector IS NULL THEN 1 END) retrying,
    count(DISTINCT doc) documents FROM bge_segments`).get();
  const segmentsReport = {
    expected: expectedSegments, present: rows.length, ready, pending, failed,
    invalid, orphan, stale, missing, nonNormalized,
  };
  return {
    ok: invalid===0 && orphan===0 && stale===0 && missing===0 && failed===0,
    checkedAt: new Date().toISOString(),
    documents: expected.size,
    segments: segmentsReport,
    storage: storage(db,counts),
  };
}

/** 异常重建：先与制度库对齐（补齐缺失、清理孤儿与过期），再重置损坏向量与失败任务；mode=all 重置全部向量。
 * @param {any} service @param {{mode?: string}} [options] */
function rebuild(service,options={}) {
  const db = service.store.db;
  const mode = options.mode === 'all' ? 'all' : 'repair';
  sync(service);
  const rows = /** @type {any[]} */ (db.prepare('SELECT doc,hash,vector FROM bge_segments').all());
  const damaged = rows.filter((row) => row.vector !== null && row.vector !== undefined && !inspectVector(row.vector).valid);
  let repaired = 0;
  let retried = 0;
  service.store._transaction(() => {
    if (mode === 'all') {
      repaired = db.prepare('UPDATE bge_segments SET vector=NULL,attempts=0,due=0').run().changes;
    } else {
      const clear = db.prepare('UPDATE bge_segments SET vector=NULL,attempts=0,due=0 WHERE doc=? AND hash=?');
      for (const row of damaged) repaired += clear.run(row.doc,row.hash).changes;
      retried = db.prepare('UPDATE bge_segments SET attempts=0,due=0 WHERE vector IS NULL AND attempts>=3').run().changes;
    }
  });
  invalidate(db);
  return { mode, repaired, retried, reset: repaired + retried, status: status(db) };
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

module.exports={fingerprint,passages,sync,status,tick,score,start,check,rebuild,invalidate,snapshot};
