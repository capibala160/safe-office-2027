'use strict';

const crypto = require('node:crypto');

/** 词法归一化：同义词替换、大小写与空白归一。 @param {string} text */
function normalize(text) {
  return text.normalize('NFKC').toLowerCase().replace(/支付|付费|结算|打款/g,'付款')
    .replace(/报销|差旅费|开支/g,'费用').replace(/批准|核准|审核/g,'审批')
    .replace(/离职|离岗|解除劳动关系/g,'离职').replace(/合同解除|终止合同|解约/g,'解约')
    .replace(/保密|涉密|机密信息/g,'保密').replace(/逾期|超期|超过期限/g,'逾期')
    .replace(/违约金|滞纳金|罚息/g,'违约金').replace(/开票|发票|票据/g,'发票')
    .replace(/采购|购置/g,'购买').replace(/协议|契约/g,'合同').replace(/\s/g,'');
}

function terms(/** @type {string} */ text) {
  const normalized = normalize(text);
  const set = new Set();
  for (let i = 1; i < normalized.length; i++) set.add(normalized.slice(i - 1,i + 1));
  return set;
}

/** 词法特征（缓存用）：归一化文本 + 去重二元组数。 @param {string} text */
function lexical(text) {
  const norm = normalize(text);
  const set = new Set();
  for (let i = 1; i < norm.length; i++) set.add(norm.slice(i - 1,i + 1));
  return {norm, termCount: set.size};
}

// Optional local vocabulary: JSON object mapping Chinese terms to dense vectors.
/** @type {Map<string,number[]> | undefined} */
let vocabulary;
function loadVectors() {
  const path = process.env.SAFE_OFFICE_REVIEW_VECTORS;
  if (!path) return;
  if (vocabulary) return vocabulary;
  const entries = Object.entries(JSON.parse(require('node:fs').readFileSync(path,'utf8')));
  const dimensions = entries[0]?.[1]?.length;
  if (!dimensions || dimensions>4096 || entries.some(([word,vector])=>
    !word || word.length>32 || !Array.isArray(vector) || vector.length!==dimensions || !vector.every(Number.isFinite))) {
    throw new Error('本地词向量格式无效');
  }
  vocabulary = new Map(entries);
  return vocabulary;
}

/** @param {string} text @param {Map<string,number[]>} vectors */
function embed(text,vectors) {
  const normalized=text.normalize('NFKC').toLowerCase();
  const sum = /** @type {number[]} */ ([]);
  for (let i=0;i<normalized.length;i++) {
    for (let n=Math.min(32,normalized.length-i);n>0;n--) {
      const vector=vectors.get(normalized.slice(i,i+n));
      if (!vector) continue;
      vector.forEach((value,index)=>{ sum[index]=(sum[index]||0)+value; });
      i+=n-1;
      break;
    }
  }
  const length=Math.hypot(...sum);
  return length ? sum.map(value=>value/length) : [];
}

/** @param {any[]} documents @param {number} size */
function segments(documents,size) {
  const rows = [];
  for (const doc of documents) {
    let line = 0;
    for (const full of doc.body.split('\n')) {
      line++;
      for(let offset=0;offset<full.length;offset+=size*7/8){
        const quote=full.slice(offset,offset+size);
        if (quote.trim()) rows.push({title:doc.title,doc:doc.doc,revision:doc.revision,
          category:doc.category,expires:doc.expires,line,quote,offset});
        if (offset+size>=full.length) break;
      }
    }
  }
  return rows;
}

/** @param {string} query @param {any[]} rows @param {Map<string,number[]> | undefined} vectors
 * @param {number[]} [scores] */
function rank(query,rows,vectors,scores) {
  const wanted = terms(query);
  const wantedList = [...wanted];
  const queryVector = vectors ? embed(query,vectors) : [];
  const hits = [];
  for (const [index,row] of rows.entries()) {
    let shared = 0;
    let wordsSize;
    if (row.norm !== undefined) {
      // 预计算词法特征：归一化文本 + 二元组数，避免每次查询重建整篇条款的 bigram Set。
      wordsSize = row.termCount;
      if (wantedList.length <= 300) {
        for (const word of wantedList) if (row.norm.includes(word)) shared++;
      } else {
        for (const word of terms(row.quote)) if (wanted.has(word)) shared++;
      }
    } else {
      const words = terms(row.quote);
      wordsSize = words.size;
      for (const word of words) if (wanted.has(word)) shared++;
    }
    const lexical = shared ? shared/Math.sqrt(wordsSize*wanted.size) : 0;
    let similarity = 0;
    if (scores) {
      const title = scores[index*2];
      const body = scores[index*2+1];
      similarity = Math.max(body,0.85*title+0.15*body);
    } else if (vectors && queryVector.length) {
      similarity = embed(row.quote,vectors).reduce((sum,value,i)=>sum+value*queryVector[i],0);
    }
    const semantic = similarity >= (scores ? 0.42 : 0.65);
    const score = semantic ? Math.max(lexical,0.8*similarity+0.2*lexical) : lexical;
    if (score) hits.push({title:row.title,doc:row.doc,revision:row.revision,category:row.category,
      expires:row.expires,line:row.line,quote:row.quote,offset:row.offset,score,semantic,
      ...(row.authority!==undefined?{authority:row.authority}:{}) ,...(row.effective!==undefined?{effective:row.effective}:{}),...(row.digest!==undefined?{digest:row.digest}:{})});
  }
  return hits.sort((a,b) => b.score-a.score).slice(0,12);
}

/** @param {string} query @param {any[]} documents @param {Map<string,number[]>} [vectors] */
function search(query,documents,vectors=loadVectors()) {
  return rank(query,segments(documents,800),vectors);
}

/** 制度库分段与词法特征缓存：键为 office_standards 的结构签名，制度发布/更新/删除后自动重建。
 * 缓存只保存与制度版本绑定的文本分段；每次请求仍按当前账号可见范围与分类过滤。 */
/** @type {WeakMap<object,{signature:string,docs:Map<string,{row:any,title:string,body:string,rows:any[]}>}>} */
const corpora = new WeakMap();

/** @param {any[]} standards */
function corpusSignature(standards) {
  const hash = crypto.createHash('sha256');
  for (const row of standards) {
    hash.update([row.doc,row.digest,row.revision,row.category,row.expires,row.editor,row.effective||'',row.authority||''].join('\u0001'));
    hash.update('\u0002');
  }
  return standards.length + ':' + hash.digest('hex');
}

/** @param {any} service @param {any[]} standards */
function buildCorpus(service,standards) {
  const {fingerprint} = require('./bge-index.cjs');
  const docs = new Map();
  for (const row of standards) {
    let file;
    try { file = service.getDocument(row.doc,{actor:row.editor,role:'管理员'}); }
    catch (error) {
      if (/** @type {any} */(error).code === 'NOT_FOUND') continue;
      throw error;
    }
    if (!file?.body || file.deleted || file.tainted || file.level==='机密' || file.documentHash!==row.digest) continue;
    const title = file.title;
    const titleHash = fingerprint(title.slice(0,384));
    const rows = segments([{doc:row.doc,title,body:file.body,revision:row.revision,category:row.category,expires:row.expires}],384)
      .map((/** @type {any} */ segment) => ({...segment,hash:fingerprint(segment.quote),titleHash,...lexical(segment.quote),
        authority:row.authority||'',effective:row.effective||'',digest:row.digest}));
    docs.set(row.doc,{row,title,body:file.body,rows});
  }
  return docs;
}

/** 按业务发生日期选择当时有效的制度版本（使用 office_standard_history 快照）。
 * @param {any} service @param {any} db @param {Set<string>} visible @param {string} asOf @param {string} [category] */
function buildTemporalEntries(service,db,visible,asOf,category) {
  const {fingerprint} = require('./bge-index.cjs');
  const standards = db.prepare('SELECT * FROM office_standards').all();
  const historyStmt = db.prepare('SELECT * FROM office_standard_history WHERE doc=? ORDER BY revision DESC');
  const entries = [];
  for (const row of standards) {
    if (!visible.has(row.doc) || (category && category!==row.category)) continue;
    const versions = historyStmt.all(row.doc);
    const chosen = versions.find((/** @type {any} */ version) => {
      const effective = version.effective || (version.published ? String(version.published).slice(0,10) : '0000-01-01');
      return typeof version.snapshot === 'string' && effective <= asOf && String(version.expires||'') >= asOf;
    });
    if (!chosen) continue;
    let title = row.doc;
    try { const file = service.getDocument(row.doc,{actor:row.editor,role:'管理员'}); if (file?.title) title = file.title; } catch { /* 保留文档编号作为标题 */ }
    const body = chosen.snapshot;
    const authority = chosen.authority || row.authority || '';
    const effective = chosen.effective || '';
    const titleHash = fingerprint(title.slice(0,384));
    const rows = segments([{doc:row.doc,title,body,revision:chosen.revision,category:chosen.category,expires:chosen.expires}],384)
      .map((/** @type {any} */ segment) => ({...segment,hash:fingerprint(segment.quote),titleHash,...lexical(segment.quote),authority,effective,digest:chosen.digest}));
    entries.push({row,title,body,rows,revision:chosen.revision,category:chosen.category,expires:chosen.expires,digest:chosen.digest,authority,effective});
  }
  return entries;
}

/** @param {string} query @param {any[]} entries @param {any} db */
async function retrieve(query,entries,db) {
  const bge = require('./bge.cjs');
  if (!entries.length) return {hits:[],engine:'empty'};
  if (bge.available) {
    const rows = [];
    for (const entry of entries) for (const row of entry.rows) rows.push(row);
    try {
      const {scores,missing} = await require('./bge-index.cjs').score(db,query,rows);
      return {hits:rank(query,rows,undefined,scores),engine:'bge-small-zh-v1.5',missing};
    } catch {
      console.warn('BGE 检索暂不可用，已切换到本地词语检索');
    }
  }
  return {hits:search(query,entries.map(entry=>({...entry.row,title:entry.title,body:entry.body}))),engine:'fallback'};
}

/** @param {any} service @param {any} context @param {any} auth @param {any} input @param {any} ErrorType */
function handle(service, context, auth, input, ErrorType) {
  const db = service.store.db;
  const actor = context.actor || '';
  const admin = context.role === '管理员' && !!actor;
  const users = auth?.listUsers() || [];
  const now = new Date().toISOString();
  const day = now.slice(0,10);
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST',message,400); };
  const required = (/** @type {any} */ v, max=200) => {
    if (typeof v !== 'string' || !v.trim() || v.length>max) fail('内容为空或超出长度限制');
    return v.trim();
  };
  const event = (/** @type {string} */ series, /** @type {string} */ action, /** @type {string} */ note) =>
    db.prepare('INSERT INTO review_events(series,actor,action,note,created,owner) VALUES (?,?,?,?,?,?)').run(series,actor,action,note,now,row.actor);
  const department = (/** @type {string} */ name) => users.find((/** @type {any} */ u) => u.username===name)?.department || '未分部门';
  const skills = db.prepare('SELECT * FROM review_skills ORDER BY version DESC').all();
  if (['files','attach','download'].includes(input.action)) {
    const task=db.prepare('SELECT * FROM review_actions WHERE id=?').get(input.task);
    if(!actor || !task || (!admin && task.assignee!==actor && task.owner!==actor))fail('无权访问整改附件');
    if(input.action==='attach'){
      if(task.state==='已关闭')fail('整改已关闭');
      const name=required(input.name,120);
      if(!/\.(pdf|png|jpe?g|txt|docx)$/i.test(name) || /[\\/]/.test(name))fail('附件格式不支持');
      const bytes=Buffer.from(required(input.content,800000),'base64');
      if(!bytes.length || bytes.length>524288)fail('附件上限 512 KB');
      const scan=require('./file-scan.cjs').scanAttachment(bytes,{filename:name});
      if(!scan.ok)fail(scan.reason || '附件检查未通过');
      db.prepare('INSERT INTO review_files VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(),task.id,actor,name,bytes,now);
      service.auditAction(actor,'上传整改附件',{task:task.id,bytes:bytes.length});
    }
    if(input.action==='download'){
      const file=db.prepare('SELECT content FROM review_files WHERE id=? AND task=?').get(input.file,task.id);
      if(!file)fail('附件不存在');
      return {content:Buffer.from(file.content).toString('base64')};
    }
    return {files:db.prepare('SELECT id,name,actor,created FROM review_files WHERE task=?').all(task.id)};
  }
  if (['queue','enqueue','pause','resume','cancel'].includes(input.action)) {
    return {jobs:require('./local-checks.cjs').queue(db,actor,input)};
  }
  if (['bg-enqueue','bg-jobs','bg-pause','bg-resume','bg-cancel'].includes(input.action)) {
    return require('./review-jobs.cjs').handle(db,actor,admin,input,ErrorType);
  }
  if (input.action === 'list') {
    const tasks = db.prepare('SELECT * FROM review_actions WHERE owner=? OR assignee=? OR ?=1 ORDER BY due').all(actor,actor,Number(admin));
    const from = input.from || '0000-01-01';
    const to = input.to || day;
    require('./office-workbench.cjs').prepare(db);
    const rows = db.prepare(`SELECT c.actor,c.created,c.total,c.pending,c.id,c.roles,m.score,m.grade,m.level,m.delta,m.mode,m.stance,m.doc_type,m.coverage
      FROM office_checks c LEFT JOIN office_check_meta m ON m.check_id=c.id
      WHERE (c.actor=? OR ?=1) AND substr(c.created,1,10) BETWEEN ? AND ? ORDER BY c.created`)
      .all(actor,Number(admin),from,to);
    const days = new Map();
    const heat = new Map();
    const closures = new Map();
    const events = db.prepare(`SELECT created,action FROM review_events WHERE (owner=? OR ?=1)
      AND substr(created,1,10) BETWEEN ? AND ? AND (action='已关闭' OR action LIKE '分派给 %')`)
      .all(actor,Number(admin),from,to);
    for(const entry of events){
      const date=entry.created.slice(0,10);
      const totals=closures.get(date)||{date,assigned:0,closed:0};
      if(entry.action==='已关闭')totals.closed++;
      else totals.assigned++;
      closures.set(date,totals);
    }
    const stats = new Map();
    for (const row of rows) {
      const name = department(row.actor);
      const point = stats.get(name) || { name, count:0,total:0,pending:0 };
      point.count++;
      point.total+=row.total;
      point.pending+=row.pending;
      stats.set(name,point);
      const dayKey=row.created.slice(0,10);
      const cellKey=JSON.stringify([name,dayKey]);
      const cell=heat.get(cellKey)||{name,date:dayKey,total:0,pending:0};
      cell.total+=row.total;
      cell.pending+=row.pending;
      heat.set(cellKey,cell);
      const date=row.created.slice(0,10);
      const bucket=days.get(date)||{date,total:0,pending:0};
      bucket.total+=row.total;
      bucket.pending+=row.pending;
      days.set(date,bucket);
    }
    const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
    for(const task of tasks){
      if(task.state!=='已关闭' && task.due<=today)task.alert=task.due<today?'逾期升级':'今日到期';
    }
    const { deliveries,notices } = require('./local-checks.cjs');
    const push = require('./writing-push.cjs');
    return { actor,admin,skills,tasks,heat:[...heat.values()],closures:[...closures.values()].sort((a,b)=>a.date.localeCompare(b.date)),days:[...days.values()],stats:[...stats.values()],
      deliveries:deliveries(db,actor,admin), notices:notices(db,actor,admin),
      push:{ configured:!!push.config(), reminders:process.env.SAFE_OFFICE_REVIEW_REMINDERS==='1' },
      users:users.filter((/** @type {any} */ u) =>
      ['管理员','员工'].includes(u.role)).map((/** @type {any} */ u)=>u.username) };
  }
  if (['index-status','index-pause','index-resume','index-retry','index-check','index-rebuild'].includes(input.action)) {
    if (!admin) throw new ErrorType('FORBIDDEN','限管理员管理向量索引',403);
    const indexer=require('./bge-index.cjs');
    if (input.action==='index-retry') {
      indexer.sync(service);
      db.exec('UPDATE bge_segments SET attempts=0,due=0 WHERE vector IS NULL');
    }
    if (input.action==='index-pause' || input.action==='index-resume') {
      db.prepare('UPDATE bge_control SET paused=?').run(Number(input.action==='index-pause'));
    }
    if (input.action==='index-check') {
      const report=indexer.check(service);
      service.auditAction(actor,'检查知识库向量索引',{ok:report.ok,segments:report.segments,documents:report.documents});
      return {index:indexer.status(db),check:report};
    }
    if (input.action==='index-rebuild') {
      const result=indexer.rebuild(service,{mode:input.mode});
      service.auditAction(actor,'重建知识库向量索引',{mode:result.mode,repaired:result.repaired,retried:result.retried,reset:result.reset});
      return {index:result.status,rebuild:{mode:result.mode,repaired:result.repaired,retried:result.retried,reset:result.reset}};
    }
    return {index:indexer.status(db)};
  }
  if (input.action === 'search') {
    const visible = new Set(service.listDocuments(context).filter((/** @type {any} */ d)=>!d.deleted).map((/** @type {any} */ d)=>d.id));
    const asOf = typeof input.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) && Number.isFinite(Date.parse(input.asOf)) && new Date(input.asOf).toISOString().slice(0,10) === input.asOf ? input.asOf : day;
    const authority = typeof input.authority === 'string' ? input.authority.trim() : '';
    const temporal = !!input.asOf && asOf < day;
    if (temporal) {
      const entries = buildTemporalEntries(service,db,visible,asOf,input.category).filter(entry => !authority || entry.authority === authority);
      return retrieve(required(input.query,200000),entries,db).then(result=>{
        const current = new Set(service.listDocuments(context).filter((/** @type {any} */ d)=>!d.deleted).map((/** @type {any} */ d)=>d.id));
        const allowed = new Map(entries.map(entry => [entry.row.doc,entry]));
        result.hits = result.hits.filter(hit => {
          if (!current.has(hit.doc)) return false;
          const entry = allowed.get(hit.doc);
          return !!entry && entry.revision === hit.revision && entry.expires >= asOf;
        });
        return {...result, asOf, temporal:true};
      });
    }
    const standards = db.prepare('SELECT * FROM office_standards WHERE expires>=?').all(asOf);
    const signature = corpusSignature(standards);
    let corpus = corpora.get(db);
    if (!corpus || corpus.signature !== signature) {
      corpus = {signature,docs:buildCorpus(service,standards)};
      corpora.set(db,corpus);
    }
    const entries = [];
    for (const row of standards) {
      if (!visible.has(row.doc) || (input.category && input.category!==row.category)) continue;
      if (row.effective && row.effective > asOf) continue;
      if (authority && (row.authority || '') !== authority) continue;
      const entry = corpus.docs.get(row.doc);
      if (entry) entries.push(entry);
    }
    return retrieve(required(input.query,200000),entries,db).then(result=>{
      // Access or policy revisions can change while the worker is encoding.
      const current = new Set(service.listDocuments(context).filter((/** @type {any} */ d)=>!d.deleted).map((/** @type {any} */ d)=>d.id));
      const lookup=db.prepare('SELECT digest,revision,expires,effective FROM office_standards WHERE doc=?');
      result.hits=result.hits.filter(hit=>{
        if (!current.has(hit.doc)) return false;
        const standard=lookup.get(hit.doc);
        if (!standard || standard.revision!==hit.revision || standard.expires<asOf || (standard.effective && standard.effective>asOf)) return false;
        const file=service.getDocument(hit.doc,context);
        return file.body && !file.tainted && file.level!=='机密' && file.documentHash===standard.digest;
      });
      return { ...result, asOf, temporal:false };
    });
  }
  if (input.action === 'publish') {
    if (!admin) throw new ErrorType('FORBIDDEN','限管理员发布',403);
    const name = required(input.name,50);
    const phrase = required(input.phrase,120);
    const advice = required(input.advice,300);
    const template = required(input.template,500);
    const version = (skills.find((/** @type {any} */ skill)=>skill.name===name)?.version || 0)+1;
    if (input.version !== version-1) fail('版本已更新，请刷新');
    db.prepare('INSERT INTO review_skills VALUES (?,?,?,?,?,?,?)').run(name,version,phrase,advice,template,actor,now);
    service.auditAction(actor,'发布共享审查技能',{name,version});
    return {version};
  }
  if (input.action === 'standard-conflicts') {
    if (!actor) fail('请登录后操作');
    const adv = require('../public/office-review-advanced.js');
    const asOf = typeof input.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) && new Date(input.asOf).toISOString().slice(0,10) === input.asOf ? input.asOf : day;
    const visible = new Set(service.listDocuments(context).filter((/** @type {any} */ d)=>!d.deleted).map((/** @type {any} */ d)=>d.id));
    const authority = typeof input.authority === 'string' ? input.authority.trim() : '';
    const temporal = asOf < day;
    const rows = db.prepare('SELECT * FROM office_standards').all();
    const historyStmt = db.prepare('SELECT * FROM office_standard_history WHERE doc=? ORDER BY revision DESC');
    const docs = [];
    for (const row of rows) {
      if (!visible.has(row.doc) || (input.category && input.category!==row.category)) continue;
      try {
        if (temporal) {
          const chosen = historyStmt.all(row.doc).find((/** @type {any} */ version) => {
            const effective = version.effective || (version.published ? String(version.published).slice(0,10) : '0000-01-01');
            return typeof version.snapshot === 'string' && effective <= asOf && String(version.expires||'') >= asOf;
          });
          if (!chosen) continue;
          const chosenAuthority = chosen.authority || row.authority || '';
          if (authority && chosenAuthority !== authority) continue;
          let title = row.doc;
          try { const file = service.getDocument(row.doc,{actor:row.editor,role:'管理员'}); if (file?.title) title = file.title; } catch { /* 使用编号 */ }
          docs.push({ doc: row.doc, title, body: chosen.snapshot, revision: chosen.revision, category: chosen.category,
            expires: chosen.expires, authority: chosenAuthority || '未分层', effective: chosen.effective || '' });
        } else {
          if (row.effective && row.effective > asOf) continue;
          if (authority && (row.authority || '') !== authority) continue;
          const file = service.getDocument(row.doc,{actor:row.editor,role:'管理员'});
          if (!file?.body || file.deleted || file.tainted || file.level==='机密' || file.documentHash!==row.digest) continue;
          docs.push({ doc: row.doc, title: file.title, body: file.body, revision: row.revision, category: row.category,
            expires: row.expires, authority: row.authority || '未分层', effective: row.effective || '' });
        }
      } catch { /* 资料不可用时跳过 */ }
    }
    return { asOf, temporal, checked: docs.length, conflicts: adv.detectStandardConflicts(docs) };
  }
  if (input.action === 'obligations') {
    if (!actor) fail('请登录后操作');
    const book = require('./review-obligations.cjs');
    return { today: day, items: book.list(db, actor, admin, day) };
  }
  if (input.action === 'obligation-done') {
    if (!actor) fail('请登录后操作');
    const id = Number(input.id);
    if (!Number.isSafeInteger(id)) fail('事项编号无效');
    const result = require('./review-obligations.cjs').markDone(db, id, actor, admin);
    if (!result.ok) {
      if (result.reason === 'forbidden') throw new ErrorType('FORBIDDEN','无权操作此履约事项',403);
      fail('履约事项不存在');
    }
    service.auditAction(actor,'完成履约事项',{id});
    return { ok: true, today: day, items: require('./review-obligations.cjs').list(db, actor, admin, day) };
  }
  if (input.action === 'knowledge-graph') {
    if (!actor) fail('请登录后操作');
    return require('./knowledge-graph.cjs').build(service, { users, context, actor, admin, today: day });
  }
  if (input.action === 'feedback-stats') {
    if (!actor) fail('请登录后操作');
    const feedbackStats = require('./review-feedback.cjs');
    return feedbackStats.stats(db, actor, admin);
  }
  if (input.action === 'feedback-reset') {
    if (!admin) throw new ErrorType('FORBIDDEN','限管理员重置反馈学习',403);
    const feedbackReset = require('./review-feedback.cjs');
    const rule = typeof input.rule === 'string' && input.rule.trim() ? input.rule.trim() : null;
    const removed = feedbackReset.reset(db, rule);
    service.auditAction(actor,'重置审查反馈学习',{rule: rule || '全部', removed});
    return { removed, ...feedbackReset.stats(db, actor, admin) };
  }
  const row = db.prepare('SELECT c.*,d.series,d.findings FROM office_checks c JOIN office_check_detail d ON c.id=d.id WHERE c.id=?').get(input.id || '');
  const task = db.prepare('SELECT * FROM review_actions WHERE id=?').get(input.task || '');
  if (!row || !(admin || row.actor===actor || (task && task.check_id===row.id && task.assignee===actor))) {
    throw new ErrorType('FORBIDDEN','无权操作此审查记录',403);
  }
  const series = row.series;
  const history = db.prepare('SELECT c.id,c.created,c.total,c.pending,c.operation,c.digest,m.score,m.grade,m.delta FROM office_checks c JOIN office_check_detail d ON c.id=d.id LEFT JOIN office_check_meta m ON m.check_id=c.id WHERE d.series=? AND c.actor=? ORDER BY c.rowid').all(series,row.actor);
  const timeline = () => {
    const log = db.prepare(`SELECT e.seq,e.actor,e.action,e.note,e.created,
      CASE WHEN v.body IS NOT NULL THEN 1 ELSE 0 END AS snapshot
      FROM review_events e LEFT JOIN review_versions v ON v.seq=e.seq
      WHERE e.series=? AND e.owner=? ORDER BY e.seq`).all(series,row.actor);
    for (const check of history) {
      log.push({actor:row.actor,action:'登记复审',note:check.id+' · 待处理 '+check.pending,created:check.created});
      if (check.delta) {
        try {
          const d = JSON.parse(check.delta).counts || {};
          log.push({actor:row.actor,action:'复审对比',note:'已消除 '+(d.resolved||0)+' · 新增 '+(d.added||0)+' · 仍存在 '+(d.persisting||0)+(check.score!=null?' · 综合评分 '+check.score+' '+check.grade:''),created:check.created});
        } catch { /* 旧数据无风险对比 */ }
      }
      if (check.operation) {
        const sent = service.store.getOutboxByOperation(check.operation);
        if (sent) log.push({actor:row.actor,action:'投递 · '+sent.state,note:sent.messageId || sent.outboxId,created:sent.updatedAt || check.created});
        const archived = db.prepare("SELECT id,created FROM writing_finals WHERE owner=? AND json_extract(snapshot,'$.receipt.operationId')=?").all(row.actor,check.operation);
        for (const item of archived) log.push({actor:row.actor,action:'定稿归档',note:item.id,created:item.created});
        const op = service.store.getOperation(check.operation);
        for (const transition of service.store.listEvents().filter((/** @type {any} */ entry)=>entry.operationId===check.operation)) {
          const state = transition.detail?.to;
          log.push({actor:transition.detail?.actor || '系统',action:'审批节点 · '+transition.kind+(state?' · '+state:''),
            note:check.operation,created: String(transition.createdAt || transition.at || check.created)});
        }
        if (op) log.push({actor:row.actor,action:'送审 · '+op.state,note:check.operation,created:op.createdAt || check.created});
      }
    }
    return log.sort((/** @type {any} */ a,/** @type {any} */ b)=>a.created.localeCompare(b.created));
  };
  if (input.action==='timeline') return {series,events:timeline()};
  if (input.action==='versions') {
    const versions = db.prepare(`SELECT e.seq,e.action,e.note,e.created,v.title,v.digest,
        CASE WHEN v.body IS NOT NULL THEN 1 ELSE 0 END AS snapshot
      FROM review_events e LEFT JOIN review_versions v ON v.seq=e.seq
      WHERE e.owner=? AND e.series=? AND e.action IN ('起草','修改文稿') ORDER BY e.seq`).all(row.actor,series);
    return {series,versions};
  }
  if (input.action==='version-diff') {
    const seq = Number(input.seq);
    if (!Number.isSafeInteger(seq)) fail('版本编号无效');
    const target = db.prepare(`SELECT e.seq,e.action,e.created,v.title,v.body,v.digest
      FROM review_events e LEFT JOIN review_versions v ON v.seq=e.seq
      WHERE e.seq=? AND e.owner=? AND e.series=?`).get(seq,row.actor,series);
    if (!target) fail('版本不存在');
    if (typeof target.body !== 'string') fail('该记录未保存快照（历史版本无法补录）');
    const previous = db.prepare(`SELECT e.seq,v.title,v.body FROM review_events e
      LEFT JOIN review_versions v ON v.seq=e.seq
      WHERE e.owner=? AND e.series=? AND e.seq<? AND e.action IN ('起草','修改文稿')
      ORDER BY e.seq DESC LIMIT 1`).get(row.actor,series,seq);
    const before = previous && typeof previous.body === 'string'
      ? { seq: previous.seq, title: previous.title || '', body: previous.body } : null;
    return { series, seq: target.seq, action: target.action, created: target.created, digest: target.digest,
      before, after: { title: target.title || '', body: target.body },
      previousWithoutSnapshot: !!previous && !before };
  }
  if (!actor) fail('请登录后操作');
  if (input.action==='seal') {
    if (!admin || row.pending || history.at(-1).id!==row.id) fail('请管理员选择已完成的最新复审记录');
    if (db.prepare("SELECT 1 FROM review_actions WHERE series=? AND owner=? AND state<>'已关闭'").get(series,row.actor)) fail('仍有整改未关闭');
    const skill = skills.find((/** @type {any} */ item)=>item.name===input.name && item.version===input.version);
    const report = { series,check:row.id,subject:skill?.template || '企业审查报告',skill:skill?.name,version:skill?.version,
      digest:row.digest,findings:JSON.parse(row.findings),events:timeline(),signedBy:actor,signedAt:now };
    const key = process.env.SAFE_OFFICE_REPORT_SIGN_KEY;
    if (!key) fail('请先配置 SAFE_OFFICE_REPORT_SIGN_KEY 服务端签章私钥');
    const privateKey = crypto.createPrivateKey(String(key).replace(/\\n/g,'\n'));
    if (privateKey.asymmetricKeyType!=='ed25519') fail('签章需要 Ed25519 私钥');
    const signature = crypto.sign(null,Buffer.from(JSON.stringify(report)),privateKey).toString('base64');
    const publicKey = crypto.createPublicKey(privateKey).export({format:'pem',type:'spki'}).toString();
    event(series,'报告签章',row.id);
    return {report,signature,publicKey};
  }
  const note = required(input.note,500);
  let target = '';
  service.store._transaction(()=>{
    if (input.action==='assign') {
      if (!admin && row.actor!==actor) fail('仅作者或管理员可分派');
      if (db.prepare('SELECT 1 FROM review_actions WHERE check_id=? AND issue=?').get(row.id,input.key)) fail('该问题已分派');
      const issue = JSON.parse(row.findings).find((/** @type {any} */ f)=>f.key===input.key);
      if (!issue || !users.some((/** @type {any} */ u)=>u.username===input.assignee && ['员工','管理员'].includes(u.role))) fail('请选择有效问题及责任人');
      if (!/^\d{4}-\d\d-\d\d$/.test(input.due) || input.due<day || !Number.isFinite(Date.parse(input.due)) ||
        new Date(input.due).toISOString().slice(0,10)!==input.due) fail('请指定有效期限');
      if (db.prepare('SELECT 1 FROM review_actions WHERE check_id=? AND issue=?').get(row.id,issue.key)) fail('问题已分派');
      target = input.assignee;
      db.prepare('INSERT INTO review_actions VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(),row.id,series,row.actor,issue.key,issue.label,target,input.due,'待整改',note,now);
      event(series,'分派给 '+target+' · '+input.due,issue.label+' · '+note);
      return;
    }
    if (!task || task.check_id!==row.id || task.state==='已关闭') fail('任务无效或已结束');
    const owner = actor===task.owner || admin;
    let state = task.state;
    target = task.assignee;
    if (input.action==='submit' && task.assignee===actor && state==='待整改') {
      state='待复核';
      target=task.owner;
    } else if (input.action==='close' && owner && actor!==task.assignee && state==='待复核') {
      state='已关闭';
      event(series,'复核签字 · '+actor,task.label+' · '+note);
    } else if (input.action==='return' && owner && state==='待复核') state='待整改';
    else if (input.action!=='remind' || !owner) fail('操作权限不足或状态已变更');
    db.prepare('UPDATE review_actions SET state=?,note=?,updated=? WHERE id=?').run(state,note,now,task.id);
    event(series,input.action==='remind'?'催办':state,task.label+' · '+note);
  });
  if (target) require('./writing-push.cjs').notify(db,[target]);
  return {ok:true};
}
module.exports={handle,search,segments};
