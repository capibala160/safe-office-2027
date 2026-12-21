'use strict';

const crypto = require('node:crypto');

/** @param {any} input */
function digest(input) {
  return crypto.createHash('sha256').update(JSON.stringify([input.title,input.body])).digest('hex');
}

/** 审查扩展表（v0.79）：评分/风险增量/模式；反馈学习表。 @param {any} db */
function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_check_meta (
    check_id TEXT PRIMARY KEY, score REAL, grade TEXT, level TEXT,
    counts TEXT, dimensions TEXT, delta TEXT, mode TEXT, stance TEXT, doc_type TEXT, coverage TEXT, created TEXT
  );`);
  const metaColumns = /** @type {any[]} */ (db.prepare('PRAGMA table_info(office_check_meta)').all()).map((/** @type {any} */ column) => column.name);
  if (!metaColumns.includes('coverage')) db.exec('ALTER TABLE office_check_meta ADD COLUMN coverage TEXT');
  require('./review-feedback.cjs').prepare(db);
  require('./review-obligations.cjs').prepare(db);
}

/** @param {any} db @param {any} input @param {any} ErrorType */
function evidence(db, input, ErrorType) {
  const lookup = db.prepare('SELECT revision,expires,digest FROM office_standards WHERE doc=?');
  const items = [];
  for (const key of [...new Set(input.sources || [])].sort()) {
    const standard = lookup.get(key);
    if (standard && (standard.expires < new Date().toISOString().slice(0,10) || standard.digest !== input.sourceHashes?.[key])) {
      throw new ErrorType('CONFLICT','制度已失效或正文发生变化，请重新核对',409);
    }
    items.push([key,input.sourceHashes?.[key],standard?.revision || 0]);
  }
  return JSON.stringify(items);
}

const ALL_ROLES = ['财务','事实核验','法务','合规','公文规范','信息安全','逻辑'];
const RISK_INPUTS = ['严重','高','中','低','提示','待核实'];
const BLOCKING = ['严重','高','中'];

/** @param {any} citations */
function sanitizeCitations(citations) {
  if (!Array.isArray(citations)) return [];
  const fields = ['kind','doc','title','revision','category','expires','line','offset','quote','matched','score','rule','name','version','docType'];
  const out = [];
  for (const citation of citations.slice(0, 4)) {
    if (!citation || typeof citation !== 'object') continue;
    /** @type {Record<string, any>} */
    const clean = {};
    for (const key of fields) {
      const value = citation[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string') clean[key] = value.slice(0, key === 'quote' ? 160 : 120);
      else if (typeof value === 'number' || typeof value === 'boolean') clean[key] = value;
    }
    if (Object.keys(clean).length) out.push(clean);
  }
  return out;
}

/** @param {any} value @param {any} adv @param {any} item */
function sanitizeEvidence(value, adv, item) {
  if (value && typeof value === 'object' && ['充分', '基本充分', '不足'].includes(value.level)) {
    return { score: Number(value.score) || 0, level: String(value.level),
      reasons: (Array.isArray(value.reasons) ? value.reasons : []).slice(0, 4).map((/** @type {any} */ r) => String(r).slice(0, 120)),
      missing: (Array.isArray(value.missing) ? value.missing : []).slice(0, 4).map((/** @type {any} */ r) => String(r).slice(0, 120)) };
  }
  const fallback = adv.assessEvidence({ ...item, issue: item.issue || item.label });
  return fallback;
}
/** @param {any} value @param {any} adv @param {any} item @param {string} body */
function sanitizeCounter(value, adv, item, body) {
  if (value && typeof value === 'object' && ['维持', '弱化', '可推翻'].includes(value.verdict)) {
    return { verdict: value.verdict, evidence: (Array.isArray(value.evidence) ? value.evidence : []).slice(0, 3).map((/** @type {any} */ e) => ({
      source: String(e?.source || '').slice(0, 20), title: String(e?.title || '').slice(0, 60), line: Number(e?.line) || 1,
      quote: String(e?.quote || '').slice(0, 160), reason: String(e?.reason || '').slice(0, 160) })) };
  }
  return adv.counterVerify({ ...item, issue: item.issue || item.label }, { body });
}
/** @param {any} value */
function sanitizeCoverage(value) {
  if (!value || typeof value !== 'object') return null;
  try {
    if (JSON.stringify(value).length > 20000) return null;
    const missed = (Array.isArray(value.missed) ? value.missed : []).slice(0, 30).map((/** @type {any} */ m) => ({
      kind: String(m?.kind || 'clause').slice(0, 16), title: String(m?.title || '').slice(0, 80), line: Number(m?.line) || 1,
      topics: (Array.isArray(m?.topics) ? m.topics : []).slice(0, 6).map((/** @type {any} */ t) => String(t).slice(0, 30)),
      reason: String(m?.reason || '').slice(0, 160), supplemental: !!m?.supplemental }));
    return { ratio: Math.round(Number(value.ratio) || 0), covered: Number(value.covered) || 0, total: Number(value.total) || 0,
      modelCovered: !!value.modelCovered, localScanned: value.localScanned !== false,
      tables: Number(value.tables) || 0, attachments: (Array.isArray(value.attachments) ? value.attachments : []).slice(0, 10).map((/** @type {any} */ a) => String(a).slice(0, 60)),
      missed };
  } catch { return null; }
}

/** @param {any} db @param {string} actor @param {any} input @param {any} ErrorType */
async function record(db,actor,input,ErrorType) {
  prepare(db);
  const adv = require('../public/office-review-advanced.js');
  const feedback = require('./review-feedback.cjs');
  const { body, roles } = input;
  if (typeof body !== 'string' || body.length > 200000) throw new ErrorType('BAD_REQUEST','正文格式错误',400);
  const series = input.series || crypto.randomUUID();
  if (typeof series !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(series)) throw new ErrorType('BAD_REQUEST','文稿编号无效');
  const stance = ['甲方','乙方'].includes(input.stance) ? input.stance : '中立';
  const mode = ['fast','standard','deep','custom'].includes(input.mode) ? input.mode : 'custom';
  const docType = adv.classifyDocument(input.title || '', body).type;
  const { review } = require('../public/office-review.js');
  const learned = new Map(feedback.stats(db, actor, false).rules.map(rule => [rule.rule, rule]));
  /** @type {any[]} */
  const mandatory = /** @type {any[]} */ (await review(body, ALL_ROLES, [], { advanced: true, title: input.title || '', docType, stance, clauses: true, cross: false }));
  const latest = new Set();
  for (const skill of db.prepare('SELECT * FROM review_skills ORDER BY version DESC').all()) {
    if (latest.has(skill.name)) continue;
    latest.add(skill.name);
    const start = body.indexOf(skill.phrase);
    if (start >= 0) mandatory.push({ start, quote: skill.phrase, role: '共享技能', issue: skill.name + ' v' + skill.version, risk: '中',
      rule: 'skill.' + skill.name, kind: '技能', basis: skill.advice, citations: [{ kind: '技能', name: skill.name, version: skill.version }] });
  }
  const mandatoryLearned = adv.applyLearning(mandatory, learned);
  const incoming = (Array.isArray(input.findings) ? input.findings : []).map((/** @type {any} */ item) =>
    item && typeof item === 'object' && !item.learned ? adv.applyLearning([item], learned)[0] : item);
  const rows = new Map();
  const occurrences = new Map();
  for (const item of [...mandatoryLearned, ...incoming]) {
    if (!item || typeof item.issue !== 'string' || typeof item.quote !== 'string' || !item.quote ||
      !Number.isSafeInteger(item.start) || item.start < 0 || !body.startsWith(item.quote,item.start) ||
      !RISK_INPUTS.includes(item.risk)) continue;
    const label = item.issue.slice(0,100);
    const role = String(item.role).slice(0,80);
    const key = JSON.stringify([item.start,item.quote,label,role]);
    if (rows.has(key)) continue;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([label,role,item.quote])).digest('hex');
    const count = (occurrences.get(fingerprint) || 0) + 1;
    occurrences.set(fingerprint,count);
    const reason = input.decisions?.find?.((/** @type {any} */ r) => r?.start === item.start && r.quote === item.quote && r.issue === item.issue && r.role === item.role)?.reason;
    /** @type {any} */
    const stored = { key:fingerprint + '-' + count, role, label, risk: adv.normalizeRisk(item.risk),
      reason: typeof reason === 'string' ? reason.trim().slice(0,200) : '',
      rule: typeof item.rule === 'string' ? item.rule.slice(0,100) : '',
      quote: item.quote.slice(0,180),
      line: Number.isSafeInteger(item.line) ? item.line : body.slice(0,item.start).split('\n').length };
    const quantified = adv.quantifyFinding(item, { body });
    if (quantified.impact && Number(quantified.impact.amount) > 0) {
      stored.impact = { type: String(quantified.impact.type || '风险金额').slice(0, 24), amount: Number(quantified.impact.amount),
        ...(quantified.impact.detail ? { detail: String(quantified.impact.detail).slice(0, 120) } : {}) };
    }
    if (typeof item.kind === 'string') stored.kind = item.kind.slice(0,20);
    if (item.missing) stored.missing = true;
    if (item.stance === '甲方' || item.stance === '乙方') stored.stance = item.stance;
    if (typeof item.replacement === 'string' && item.replacement.trim()) stored.replacement = item.replacement.slice(0,600);
    const citations = sanitizeCitations(item.citations);
    if (citations.length) stored.citations = citations;
    const evidence = sanitizeEvidence(item.evidence, adv, item);
    stored.evidence = evidence;
    stored.counter = sanitizeCounter(item.counter, adv, item, body);
    if (item.learned && typeof item.learned === 'object') {
      stored.learned = { from: String(item.learned.from || ''), to: String(item.learned.to || ''),
        adopts: Number(item.learned.adopts || 0), dismisses: Number(item.learned.dismisses || 0), rate: Number(item.learned.rate || 0) };
    }
    rows.set(key, stored);
  }
  const findings = [...rows.values()];
  const pending = findings.filter(f => BLOCKING.includes(f.risk) && !f.reason).length;
  const score = adv.scoreFindings(findings.map(f => ({ role: f.role, risk: f.risk, issue: f.label, missing: f.missing, rule: f.rule })));
  const exposure = adv.exposureSummary(findings.map(f => ({ rule: f.rule, risk: f.risk, issue: f.label, impact: f.impact })));
  const extracted = adv.extractObligations(body);
  const previous = db.prepare(`SELECT d.findings AS findings FROM office_checks c JOIN office_check_detail d ON d.id=c.id
    WHERE c.actor=? AND d.series=? ORDER BY c.rowid DESC LIMIT 1`).get(actor, series);
  let previousFindings = null;
  if (previous) { try { previousFindings = JSON.parse(previous.findings || '[]'); } catch { previousFindings = []; } }
  const delta = previousFindings
    ? adv.riskDelta(previousFindings, findings.map(f => ({ role: f.role, risk: f.risk, label: f.label, rule: f.rule, quote: f.quote })))
    : null;
  /** @type {any[]} */
  const events = [];
  for (const adopted of (Array.isArray(input.adopted) ? input.adopted.slice(0,100) : [])) {
    if (!adopted || typeof adopted.rule !== 'string' || !adopted.rule.trim()) continue;
    events.push({ rule: adopted.rule.trim(), role: String(adopted.role || ''), issue: String(adopted.issue || ''), action: 'adopt' });
  }
  for (const decision of (Array.isArray(input.decisions) ? input.decisions.slice(0,100) : [])) {
    if (!decision || typeof decision.reason !== 'string' || !decision.reason.trim()) continue;
    const matched = findings.find(f => f.role === decision.role && f.label === decision.issue && f.quote === decision.quote);
    const rule = typeof decision.rule === 'string' && decision.rule.trim() ? decision.rule.trim() : (matched?.rule || ('manual.' + String(decision.role || '未知')));
    events.push({ rule, role: String(decision.role || ''), issue: String(decision.issue || ''), action: 'dismiss', reason: decision.reason.trim().slice(0,200) });
  }
  const coverage = sanitizeCoverage(input.coverage);
  const id = crypto.randomUUID();
  const hash = digest(input);
  const refs = evidence(db,input,ErrorType);
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO office_checks VALUES (?,?,?,?,?,?,?,NULL)').run(id,actor,hash,now,findings.length,pending,JSON.stringify(roles));
    db.prepare('INSERT INTO office_check_detail VALUES (?,?,?,?)').run(id,series,refs,JSON.stringify(findings));
    db.prepare(`INSERT OR REPLACE INTO office_check_meta(check_id,score,grade,level,counts,dimensions,delta,mode,stance,doc_type,coverage,created)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, score.overall, score.grade, score.level, JSON.stringify(score.counts),
      JSON.stringify(score.dimensions), delta ? JSON.stringify(delta) : null, mode, stance, docType, coverage ? JSON.stringify(coverage) : null, now);
    feedback.recordEvents(db, actor, events, [mode, stance, docType].join(':'));
    require('./review-obligations.cjs').sync(db, id, actor, series, input.title || '', extracted);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { id, series, pending, digest:hash, total:findings.length,
    score: score.overall, grade: score.grade, level: score.level, counts: score.counts, dimensions: score.dimensions,
    docType, delta, coverage, exposure, obligations: extracted.length };
}

/** @param {any} db @param {string} actor @param {any} input @param {any} ErrorType */
function enforce(db,actor,input,ErrorType) {
  const required = process.env.SAFE_OFFICE_REQUIRE_REVIEW === '1';
  if (!required && !input.checkId) return;
  const check = db.prepare(`SELECT c.*,d.sources,d.series FROM office_checks c
    JOIN office_check_detail d ON d.id=c.id WHERE c.actor=? AND c.id=? AND c.pending=0
    AND c.operation IS NULL AND c.digest=? AND NOT EXISTS (
      SELECT 1 FROM office_checks newer JOIN office_check_detail n ON newer.id=n.id
      WHERE newer.actor=c.actor AND n.series=d.series AND newer.rowid>c.rowid)`)
    .get(actor,input.checkId || '',digest(input));
  if (!check) throw new ErrorType('CONFLICT','请先完成当前稿件的复审登记并处理风险',409);
  if (db.prepare("SELECT 1 FROM review_actions WHERE series=? AND owner=? AND state<>'已关闭'").get(check.series,actor)) {
    throw new ErrorType('CONFLICT','请先完成整改与复核签字',409);
  }
  if (check.sources !== evidence(db,input,ErrorType)) throw new ErrorType('CONFLICT','依据或版本已变化，请重新审查',409);
}

/** @param {any} db @param {any[]} history */
function statistics(db,history) {
  const adv = require('../public/office-review-advanced.js');
  const lookup = db.prepare('SELECT * FROM office_check_detail WHERE id=?');
  const groups = new Map();
  const days = new Map();
  for (const row of history.slice().reverse()) {
    const detail = lookup.get(row.id);
    if (!detail) continue;
    const key = JSON.stringify([row.actor,detail.series]);
    const state = groups.get(key) || { seen:new Set(), active:new Set(), waived:new Set() };
    state.active.clear();
    state.waived.clear();
    const day = row.created.slice(0,10);
    const point = days.get(day) || { day, checks:0, serious:0, high:0, verify:0, low:0, info:0 };
    point.checks++;
    row.findings = JSON.parse(detail.findings);
    for (const f of row.findings) {
      f.risk = adv.normalizeRisk(f.risk);
      state.seen.add(f.key);
      state.active.add(f.key);
      if (f.reason) state.waived.add(f.key);
      if (f.risk === '严重') point.serious++;
      if (f.risk === '高') point.high++;
      if (f.risk === '中') point.verify++;
      if (f.risk === '低') point.low++;
      if (f.risk === '提示') point.info++;
    }
    groups.set(key,state);
    days.set(day,point);
  }
  let total = 0;
  let resolved = 0;
  let waived = 0;
  for (const state of groups.values()) {
    total += state.seen.size;
    resolved += state.seen.size - state.active.size;
    waived += state.waived.size;
  }
  return { total,resolved,waived,trend:[...days.values()] };
}

/** Called inside the versioned workspace save transaction.
 * @param {any} db @param {string} owner @param {any[]} drafts */
function recordDrafts(db,owner,drafts) {
  const last = db.prepare(`SELECT seq,note FROM review_events WHERE owner=? AND series=?
    AND action IN ('起草','修改文稿') ORDER BY seq DESC LIMIT 1`);
  const save = db.prepare('INSERT INTO review_events(owner,series,actor,action,note,created) VALUES (?,?,?,?,?,?)');
  const saveVersion = db.prepare(`INSERT OR REPLACE INTO review_versions(seq,owner,series,title,body,digest,created)
    VALUES (?,?,?,?,?,?,?)`);
  const now = new Date().toISOString();
  for (const draft of drafts) {
    const series = draft.reviewSeries;
    if (typeof series !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(series)) continue;
    const previous = last.get(owner,series);
    const hash = digest(draft);
    const note = 'SHA-256 ' + hash;
    if (previous?.note === note) continue;
    const info = save.run(owner,series,owner,previous?'修改文稿':'起草',note,now);
    const title = typeof draft.title === 'string' ? draft.title.slice(0,200) : '';
    const body = typeof draft.body === 'string' && draft.body.length <= 200000 ? draft.body : null;
    saveVersion.run(Number(info.lastInsertRowid),owner,series,title,body,hash,now);
  }
}

module.exports = { prepare, record,enforce,statistics,recordDrafts,digest };
