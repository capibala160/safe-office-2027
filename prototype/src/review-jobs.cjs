'use strict';

const crypto = require('node:crypto');

const ROLES = ['财务','事实核验','法务','合规','公文规范','信息安全','逻辑'];
const { reviewPrompt, sameIssue } = require('../public/office-review.js');
const adv = require('../public/office-review-advanced.js');
const feedback = require('./review-feedback.cjs');
const active = new WeakSet();


/** @param {any} db */
function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, series TEXT,
    title TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL, state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    roles TEXT NOT NULL, body TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0, models TEXT NOT NULL DEFAULT '', result TEXT,
    error TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS review_jobs_actor ON review_jobs(actor,state,id);
  CREATE TABLE IF NOT EXISTS review_job_items (
    job INTEGER NOT NULL, role TEXT NOT NULL, chunk INTEGER NOT NULL, model TEXT NOT NULL,
    state TEXT NOT NULL, findings TEXT, error TEXT,
    PRIMARY KEY(job,role,chunk,model)
  );`);
  const columns = /** @type {any[]} */ (db.prepare('PRAGMA table_info(review_jobs)').all()).map((/** @type {any} */ column) => column.name);
  if (!columns.includes('options')) db.exec("ALTER TABLE review_jobs ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
  require('./office-workbench.cjs').prepare(db);
  feedback.prepare(db);
  db.prepare("UPDATE review_jobs SET state='重试' WHERE state='执行'").run();
}

/** @param {string} text */
function chunksOf(text) {
  const out = [];
  for (let offset = 0; offset < text.length;) {
    const end = Math.min(offset + 3000, text.length);
    const cut = end < text.length ? text.lastIndexOf('\n', end - 1) : -1;
    const next = cut > offset + 1500 ? cut + 1 : end;
    const chunk = text.slice(offset, next);
    if (chunk.trim()) out.push({ text: chunk, offset });
    offset = next;
  }
  return out;
}

/** @param {any} row */
function jobView(row) {
  /** @type {any} */
  let options = {};
  try { options = JSON.parse(row.options || '{}'); } catch { options = {}; }
  return {
    mode: options.mode || 'deep', stance: options.stance || '中立',
    id: row.id, actor: row.actor, series: row.series, title: row.title, digest: row.digest,
    state: row.state, attempts: row.attempts, due: row.due,
    roles: JSON.parse(row.roles), total: row.total, done: row.done,
    models: row.models ? row.models.split(',') : [],
    result: row.result ? JSON.parse(row.result) : null,
    error: row.error || '', created: row.created, updated: row.updated,
  };
}

/** @param {any} db @param {string} actor @param {boolean} admin */
function listJobs(db, actor, admin) {
  const rows = admin
    ? db.prepare('SELECT * FROM review_jobs ORDER BY id DESC LIMIT 50').all()
    : db.prepare('SELECT * FROM review_jobs WHERE actor=? ORDER BY id DESC LIMIT 50').all(actor);
  return rows.map(jobView);
}

/** @param {any} db @param {string} actor @param {any} input @param {any} ErrorType @param {boolean} [admin] */
function enqueue(db, actor, input, ErrorType, admin = false) {
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const MODES = ['fast','standard','deep','custom'];
  const mode = input.mode === undefined ? 'deep' : String(input.mode);
  if (!MODES.includes(mode)) fail('审查模式无效');
  const stance = input.stance === undefined ? '中立' : String(input.stance);
  if (!['中立','甲方','乙方'].includes(stance)) fail('审查立场无效');
  const dual = input.dual === undefined ? true : !!input.dual;
  if (!Number.isSafeInteger(input.version) || !Array.isArray(input.items) || !input.items.length || input.items.length > 50) {
    fail('请选择 1 至 50 份草稿');
  }
  const requestedRoles = Array.isArray(input.roles) ? input.roles : [];
  const roles = [...new Set(requestedRoles)].filter(role => ROLES.includes(role));
  if (!roles.length || roles.length !== new Set(requestedRoles).size) fail('请选择有效审查角色');
  const row = db.prepare('SELECT version,data FROM writing_spaces WHERE owner=?').get(actor);
  if (!row || row.version !== input.version) throw new ErrorType('CONFLICT', '草稿箱已更新，请刷新后重试', 409);
  const pending = db.prepare("SELECT COUNT(*) AS c FROM review_jobs WHERE actor=? AND state IN ('排队','执行','重试')").get(actor).c;
  if (pending + input.items.length > 20) fail('排队任务过多，请等待完成');
  const load = db.prepare('SELECT data FROM writing_drafts WHERE owner=? AND position=?');
  const save = db.prepare(`INSERT INTO review_jobs(actor,series,title,digest,state,due,roles,body,created,updated,options)
    VALUES (?,?,?,?,'排队',?,?,?,?,?,?)`);
  const now = new Date().toISOString();
  /** @type {number[]} */
  const ids = [];
  for (const position of new Set(input.items)) {
    if (!Number.isSafeInteger(position) || position < 0) fail('草稿序号无效');
    let draft = null;
    try {
      draft = row.data === 'rows'
        ? JSON.parse(load.get(actor, position)?.data || 'null')
        : JSON.parse(row.data)[position];
    } catch { draft = null; }
    if (!draft || draft.trash || draft.archived || typeof draft.body !== 'string' || !draft.body.trim()) fail('草稿不可用');
    if (draft.body.length > 30000) fail('单篇超过 30000 字，请分段后提交');
    const title = typeof draft.title === 'string' ? draft.title.slice(0, 120) : '';
    const series = typeof draft.reviewSeries === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(draft.reviewSeries) ? draft.reviewSeries : null;
    const digest = crypto.createHash('sha256').update(JSON.stringify([draft.title || '', draft.body])).digest('hex');
    const options = JSON.stringify({ mode, stance, dual, role: admin ? '管理员' : '员工',
      sources: (Array.isArray(draft.sources) ? draft.sources : []).slice(0, 20),
      sourceHashes: draft.sourceHashes && typeof draft.sourceHashes === 'object' ? draft.sourceHashes : {} });
    const info = save.run(actor, series, title, digest, Date.now(), JSON.stringify(roles), draft.body, now, now, options);
    ids.push(Number(info.lastInsertRowid));
  }
  return { jobs: listJobs(db, actor, false).filter((/** @type {any} */ job) => ids.includes(job.id)) };
}

/** @param {any} db @param {string} actor @param {boolean} admin @param {any} input @param {any} ErrorType */
function control(db, actor, admin, input, ErrorType) {
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const id = Number(input.id);
  if (!Number.isSafeInteger(id)) fail('任务编号无效');
  const job = db.prepare('SELECT * FROM review_jobs WHERE id=?').get(id);
  if (!job || (!admin && job.actor !== actor)) throw new ErrorType('FORBIDDEN', '无权操作此任务', 403);
  /** @type {Record<string, [string, string[]]>} */
  const transitions = {
    pause: ['暂停', ['排队', '重试']],
    resume: ['排队', ['暂停', '失败']],
    cancel: ['取消', ['排队', '重试', '暂停', '失败', '执行']],
  };
  const action = String(input.action).replace(/^bg-/, '');
  const transition = transitions[action];
  if (!transition) fail('未知操作');
  const [target, allowed] = transition;
  if (allowed.includes(job.state)) {
    const now = new Date().toISOString();
    if (action === 'resume') {
      db.prepare("UPDATE review_jobs SET state=?,due=?,attempts=0,error='',updated=? WHERE id=? AND state=?")
        .run(target, Date.now(), now, id, job.state);
    } else {
      db.prepare('UPDATE review_jobs SET state=?,due=?,updated=? WHERE id=? AND state=?')
        .run(target, Date.now(), now, id, job.state);
    }
  }
  return { jobs: listJobs(db, actor, admin) };
}

/** @param {any} db @param {string} actor @param {boolean} admin @param {any} input @param {any} ErrorType */
function handle(db, actor, admin, input, ErrorType) {
  if (input.action === 'bg-enqueue') return enqueue(db, actor, input, ErrorType, admin);
  if (input.action === 'bg-jobs') return { jobs: listJobs(db, actor, admin) };
  return control(db, actor, admin, input, ErrorType);
}

function makeSecondary() {
  const alternate = process.env.SAFE_OFFICE_REVIEW_MODEL;
  if (!alternate || alternate === process.env.SAFE_OFFICE_LLM_MODEL) return null;
  const llm = /** @type {any} */ (require('./llm.cjs').createLlmFromEnv({ ...process.env, SAFE_OFFICE_LLM_MODEL: alternate }));
  if (!llm || typeof llm.chat !== 'function') return null;
  return async (/** @type {any[]} */ messages) => llm.chat(messages);
}

/** @param {{start:number,quote:string}} a @param {{start:number,quote:string}} b */
function overlapRatio(a,b) {
  const left=Math.max(a.start,b.start);
  const right=Math.min(a.start+(a.quote||'').length,b.start+(b.quote||'').length);
  if(right<=left) return 0;
  const shortest=Math.min((a.quote||'').length,(b.quote||'').length);
  return shortest>0?(right-left)/shortest:0;
}

/** @param {string} body @param {string[]} roles @param {Array<{text:string,offset:number}>} chunks
 *  @param {any[]} itemRows @param {string[]} modelKeys @param {any[]} local
 *  @returns {any} */
function aggregate(body, roles, chunks, itemRows, modelKeys, local) {
  const hasSecondary = modelKeys.includes('复核模型') || itemRows.some(row => row.model === '复核模型');
  /** @type {Map<string,{role:string,chunk:number,primary:any[],secondary:any[]}>} */
  const groups = new Map();
  const suggestions = [];
  for (const row of itemRows) {
    if (row.state !== '完成') continue;
    let list;
    try { list = JSON.parse(row.findings || '[]'); } catch { list = []; }
    for (const item of list.filter((/** @type {any} */ it)=>it.advisory)) {
      suggestions.push({...item,role:row.role,model:row.model});
    }
    list=list.filter((/** @type {any} */ it)=>!it.advisory);
    const key = JSON.stringify([row.role, row.chunk]);
    const entry = groups.get(key) || { role: row.role, chunk: row.chunk, primary: [], secondary: [] };
    if (row.model === '主模型') entry.primary = list;
    else if (row.model === '复核模型') entry.secondary = list;
    groups.set(key, entry);
  }
  const findings = [];
  const disputes = [];
  let agreed = 0;
  let adoptedByLocal = 0;
  let pendingReview = 0;
  const lineOf = (/** @type {number} */ start) => body.slice(0, start).split('\n').length;
  for (const entry of groups.values()) {
    const primaryList = entry.primary.map(item => ({ item, used: false }));
    const secondaryList = entry.secondary.map(item => ({ item, used: false }));
    if (!hasSecondary) {
      for (const item of entry.primary) {
        findings.push({ role: entry.role, start: item.start, quote: item.quote, line: lineOf(item.start),
          issue: '模型建议复核', risk: '中', kind: item.kind || '模型',
          rule: 'model.' + entry.role + '.' + (item.kind || 'general'),
          basis: '模型意见，需人工验证 · ' + item.question, models: ['主模型'] });
      }
      continue;
    }
    // 同一问题可能被两个模型引用为不同范围（整句/分句/标点差异），按引文重叠比例配对而不是要求完全一致
    for (const primary of primaryList) {
      let best = null;
      let bestRatio = 0;
      for (const secondary of secondaryList) {
        if (secondary.used) continue;
        const ratio = overlapRatio(primary.item, secondary.item);
        if (ratio > bestRatio && sameIssue(primary.item,secondary.item)) { best = secondary; bestRatio = ratio; }
      }
      if (!best) continue;
      primary.used = true;
      best.used = true;
      agreed++;
      const first = primary.item;
      const second = best.item;
      findings.push({ role: entry.role, start: first.start, quote: first.quote, line: lineOf(first.start),
        issue: '双模型一致建议复核', risk: '中', kind: first.kind || '模型',
        rule: 'model.' + entry.role + '.' + (first.kind || 'general'),
        basis: '模型意见，需人工验证 · ' + first.question +
          (first.question === second.question ? '' : '\n复核模型：' + second.question),
        models: ['主模型', '复核模型'] });
    }
    const singles = [
      ...primaryList.filter(entry => !entry.used).map(entry => ({ ...entry.item, side: '主模型' })),
      ...secondaryList.filter(entry => !entry.used).map(entry => ({ ...entry.item, side: '复核模型' })),
    ];
    for (const item of singles) {
      const supported = local.some(rule => rule.role===entry.role && overlapRatio(item, rule) >= 0.5);
      if (supported) {
        adoptedByLocal++;
        findings.push({ role: entry.role, start: item.start, quote: item.quote, line: lineOf(item.start),
          issue: '争议裁决 · 本地规则支持', risk: '中', kind: item.kind || '模型',
          rule: 'model.' + entry.role + '.' + (item.kind || 'general'),
          basis: '模型意见，需人工验证 · ' + item.question + '\n裁决依据：本地规则同样命中', models: [item.side] });
      } else {
        pendingReview++;
        disputes.push({ role: entry.role, start: item.start, quote: item.quote, line: lineOf(item.start),
          proposedBy: item.side, question: item.question,
          resolution: '待人工复核：仅' + item.side + '提出且本地规则未命中' });
      }
    }
  }
  findings.sort((a, b) => a.start - b.start);
  const localFindings = local.map(item => ({ role: item.role, start: item.start, quote: item.quote,
    line: item.line, issue: item.issue, risk: adv.normalizeRisk(item.risk), basis: item.basis,
    ...(item.rule ? { rule: item.rule } : {}), ...(item.kind ? { kind: item.kind } : {}),
    ...(item.missing ? { missing: true } : {}), ...(item.replacement ? { replacement: item.replacement } : {}),
    ...(item.learned ? { learned: item.learned } : {}), ...(item.stance ? { stance: item.stance } : {}),
    ...(Array.isArray(item.citations) && item.citations.length ? { citations: item.citations } : {}) }));
  const score = adv.scoreFindings([...findings, ...localFindings]);
  return {
    findings, local: localFindings, disputes, suggestions, score,
    stats: {
      models: modelKeys, agreed, adoptedByLocal, pendingReview, dismissed: pendingReview,
      disputes: disputes.length, findings: findings.length, local: localFindings.length, roles,
    },
  };
}

/** 为后台会审结果补充证据充分性、反向验证与审查覆盖率。 @param {any} result @param {string} body */
function attachReviewQuality(result, body) {
  const attach = (/** @type {any} */ item) => {
    const quantified = adv.quantifyFinding(item, { body });
    return { ...quantified, evidence: quantified.evidence || adv.assessEvidence(quantified), counter: quantified.counter || adv.counterVerify(quantified, { body }) };
  };
  result.findings = result.findings.map(attach);
  result.local = result.local.map(attach);
  const modelCovered = result.stats.models.includes('主模型');
  result.coverage = adv.analyzeCoverage(body, [...result.findings, ...result.local], { modelCovered });
  result.exposure = adv.exposureSummary([...result.findings, ...result.local]);
}

/** @param {any} service @param {string} actor @param {any} opts */
function loadSources(service, actor, opts) {
  const sources = Array.isArray(opts.sources) ? opts.sources.slice(0, 20) : [];
  const hashes = opts.sourceHashes && typeof opts.sourceHashes === 'object' ? opts.sourceHashes : {};
  const role = opts.role === '管理员' ? '管理员' : '员工';
  const docs = [];
  for (const id of sources) {
    try {
      const file = service.getDocument(id, { actor, role });
      if (file?.body && !file.tainted && file.level !== '机密' && hashes[id] && file.documentHash === hashes[id]) {
        docs.push({ id, title: file.title, body: file.body, documentHash: file.documentHash });
      }
    } catch { /* 来源资料不可用时跳过跨文件核对 */ }
  }
  return docs;
}

/** @param {any} service @param {{primary?: Function, secondary?: Function|null}} [options] */
async function tick(service, options = {}) {
  const db = service.store.db;
  if (!db.isOpen || active.has(db)) return false;
  const job = db.prepare("SELECT * FROM review_jobs WHERE state IN ('排队','重试') AND due<=? ORDER BY id LIMIT 1").get(Date.now());
  if (!job) return false;
  active.add(db);
  try {
    const started = db.prepare("UPDATE review_jobs SET state='执行',updated=? WHERE id=? AND state=?")
      .run(new Date().toISOString(), job.id, job.state);
    if (!started.changes) return false;
    const roles = JSON.parse(job.roles);
    const chunks = chunksOf(job.body);
    const opts = (() => { try { return JSON.parse(job.options || '{}'); } catch { return {}; } })();
    const mode = ['fast', 'standard', 'deep', 'custom'].includes(opts.mode) ? opts.mode : 'deep';
    const stance = ['甲方', '乙方'].includes(opts.stance) ? opts.stance : '中立';
    const docs = loadSources(service, job.actor, opts);
    const docType = adv.classifyDocument(job.title, job.body).type;
    const { review } = require('../public/office-review.js');
    const local = await review(job.body, roles, docs, { advanced: true, title: job.title, docType, stance, clauses: true, cross: docs.length > 0 });
    const learned = new Map(feedback.stats(db, job.actor, false).rules.map(rule => [rule.rule, rule]));
    const localLearned = adv.applyLearning(local, learned);
    if (mode === 'fast') {
      const result = aggregate(job.body, roles, chunks, [], [], localLearned);
      attachReviewQuality(result, job.body);
      result.mode = mode; result.stance = stance; result.docType = docType;
      db.prepare("UPDATE review_jobs SET state='完成', result=?, total=0, done=0, models='', error='', updated=? WHERE id=? AND state='执行'")
        .run(JSON.stringify(result), new Date().toISOString(), job.id);
      if (typeof service.auditAction === 'function') {
        service.auditAction(job.actor, '后台本地规则审查', { job: job.id, local: result.stats.local, score: result.score.overall });
      }
      return true;
    }
    const primaryChat = options.primary || (async (/** @type {any[]} */ messages) => (await service.chat(messages)).reply);
    const secondaryChat = options.secondary !== undefined ? options.secondary : makeSecondary();
    const useSecondary = !!secondaryChat && (mode === 'deep' || (mode === 'custom' && opts.dual !== false));
    const models = [{ key: '主模型', chat: primaryChat }];
    if (useSecondary) models.push({ key: '复核模型', chat: secondaryChat });
    const insertItem = db.prepare("INSERT OR IGNORE INTO review_job_items(job,role,chunk,model,state) VALUES (?,?,?,?,'待执行')");
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      for (const role of roles) for (const model of models) insertItem.run(job.id, role, chunkIndex, model.key);
    }
    db.prepare("UPDATE review_job_items SET state='待执行', error=NULL WHERE job=? AND state='失败'").run(job.id);
    const total = db.prepare('SELECT COUNT(*) AS c FROM review_job_items WHERE job=?').get(job.id).c;
    db.prepare("UPDATE review_jobs SET total=?, models=?, error='', updated=? WHERE id=?")
      .run(total, models.map(model => model.key).join(','), new Date().toISOString(), job.id);
    const pending = db.prepare("SELECT role,chunk,model FROM review_job_items WHERE job=? AND state='待执行' ORDER BY chunk,role,model").all(job.id);
    let cursor = 0;
    const guard = service.runtime?.jevSemantic;
    const doneItem = db.prepare("UPDATE review_job_items SET state='完成', findings=?, error=NULL WHERE job=? AND role=? AND chunk=? AND model=?");
    const failItem = db.prepare("UPDATE review_job_items SET state='失败', error=? WHERE job=? AND role=? AND chunk=? AND model=?");
    const refreshDone = db.prepare("UPDATE review_jobs SET done=(SELECT COUNT(*) FROM review_job_items WHERE job=? AND state='完成'), updated=? WHERE id=?");
    async function worker() {
      while (cursor < pending.length) {
        const current = db.prepare('SELECT state FROM review_jobs WHERE id=?').get(job.id);
        if (!current || current.state !== '执行') return;
        const item = pending[cursor++];
        const chunk = chunks[item.chunk];
        const model = models.find(entry => entry.key === item.model);
        const content = reviewPrompt(item.role, chunk.text, (stance !== '中立' || docType !== '其他') ? { stance, docType, mode } : undefined);
        try {
          if (!model) throw new Error('模型不可用');
          if (content.length > 4000) throw new Error('审查片段过长');
          const decision = await guard?.checkInput(content);
          if (decision?.level === 'block') throw new Error('输入语义检查未通过');
          const raw = String(await model.chat([{ role: 'user', content }])).slice(0, 4000);
          const output = await guard?.checkOutput(raw, { level: '内部' });
          if (output?.level === 'block') throw new Error('输出语义检查未通过');
          const { validate } = require('./review-opinions.cjs');
          const checked = validate(chunk.text, raw);
          if (checked.reply === '审查结果无法定位，请人工复核') throw new Error('模型返回无法定位');
          const items = JSON.parse(checked.reply);
          const findings = [];
          for (const entry of items) {
            const position = chunk.text.indexOf(entry.quote);
            if (position < 0) continue;
            findings.push({ ...entry, start: chunk.offset + position });
          }
          doneItem.run(JSON.stringify(findings), job.id, item.role, item.chunk, item.model);
        } catch (error) {
          const message = error && /** @type {any} */ (error).message ? /** @type {any} */ (error).message : String(error);
          failItem.run(String(message).slice(0, 200), job.id, item.role, item.chunk, item.model);
        }
        refreshDone.run(job.id, new Date().toISOString(), job.id);
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    const latest = db.prepare('SELECT * FROM review_jobs WHERE id=?').get(job.id);
    if (!latest || latest.state !== '执行') return true;
    const itemRows = db.prepare('SELECT role,chunk,model,state,findings,error FROM review_job_items WHERE job=?').all(job.id);
    const succeeded = itemRows.filter((/** @type {any} */ row) => row.state === '完成');
    const failedCount = itemRows.length - succeeded.length;
    if (failedCount && (latest.attempts || 0) < 2) {
      const attempts = (latest.attempts || 0) + 1;
      db.prepare("UPDATE review_jobs SET state='重试', attempts=?, due=?, error=?, updated=? WHERE id=?")
        .run(attempts, Date.now() + attempts * 5000, '模型调用失败，等待第 ' + attempts + ' 次重试', new Date().toISOString(), job.id);
      return true;
    }
    if (!succeeded.length) {
      db.prepare("UPDATE review_jobs SET state='失败', attempts=attempts+1, error='模型调用失败', updated=? WHERE id=?")
        .run(new Date().toISOString(), job.id);
      return true;
    }
    const result = aggregate(job.body, roles, chunks, itemRows, models.map(model => model.key), localLearned);
    result.findings = adv.applyLearning(result.findings, learned);
    result.score = adv.scoreFindings([...result.findings, ...result.local]);
    attachReviewQuality(result, job.body);
    result.mode = mode; result.stance = stance; result.docType = docType;
    db.prepare("UPDATE review_jobs SET state='完成', result=?, done=total, error=?, updated=? WHERE id=? AND state='执行'")
      .run(JSON.stringify(result), failedCount ? '部分模型调用失败：' + failedCount + ' 项' : '', new Date().toISOString(), job.id);
    if (typeof service.auditAction === 'function') {
      service.auditAction(job.actor, '后台双模型会审', { job: job.id, findings: result.stats.findings, disputes: result.stats.disputes });
    }
    return true;
  } finally {
    active.delete(db);
  }
}

module.exports = { prepare, handle, tick, aggregate, chunksOf, ROLES, reviewPrompt };
