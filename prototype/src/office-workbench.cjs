'use strict';

const crypto = require('node:crypto');

/** @param {any} input */
function digest(input) {
  return crypto.createHash('sha256').update(JSON.stringify([input.title,input.body])).digest('hex');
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

/** @param {any} db @param {string} actor @param {any} input @param {any} ErrorType */
async function record(db,actor,input,ErrorType) {
  const { body, roles } = input;
  const series = input.series || crypto.randomUUID();
  if (typeof series !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(series)) throw new ErrorType('BAD_REQUEST','文稿编号无效');
  const { review } = require('../public/office-review.js');
  const mandatory = await review(body,['财务','事实核验','法务','合规','公文规范','信息安全','逻辑'],[]);
  const rows = new Map();
  const latest = new Set();
  for (const skill of db.prepare('SELECT * FROM review_skills ORDER BY version DESC').all()) {
    if (latest.has(skill.name)) continue;
    latest.add(skill.name);
    const start = body.indexOf(skill.phrase);
    if (start >= 0) mandatory.push({start,quote:skill.phrase,role:'共享技能',issue:skill.name+' v'+skill.version,risk:'待核实'});
  }
  const occurrences = new Map();
  for (const item of [...mandatory, ...(Array.isArray(input.findings) ? input.findings : [])]) {
    if (!item || typeof item.issue !== 'string' || typeof item.quote !== 'string' || !item.quote ||
      !Number.isSafeInteger(item.start) || item.start < 0 || !body.startsWith(item.quote,item.start) ||
      !['高','待核实','低','提示'].includes(item.risk)) continue;
    const label = item.issue.slice(0,100);
    const role = String(item.role).slice(0,80);
    const key = JSON.stringify([item.start,item.quote,label,role]);
    if (rows.has(key)) continue;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([label,role,item.quote])).digest('hex');
    const count = (occurrences.get(fingerprint) || 0) + 1;
    occurrences.set(fingerprint,count);
    const reason = input.decisions?.find?.((/** @type {any} */ r) => r?.start === item.start && r.quote === item.quote && r.issue === item.issue && r.role === item.role)?.reason;
    rows.set(key,{ key:fingerprint + '-' + count, role, label, risk:item.risk,
      reason: typeof reason === 'string' ? reason.trim().slice(0,200) : '' });
  }
  const findings = [...rows.values()];
  const pending = findings.filter(f => ['高','待核实'].includes(f.risk) && !f.reason).length;
  const id = crypto.randomUUID();
  const hash = digest(input);
  const refs = evidence(db,input,ErrorType);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO office_checks VALUES (?,?,?,?,?,?,?,NULL)').run(id,actor,hash,new Date().toISOString(),findings.length,pending,JSON.stringify(roles));
    db.prepare('INSERT INTO office_check_detail VALUES (?,?,?,?)').run(id,series,refs,JSON.stringify(findings));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return { id,series,pending,digest:hash,total:findings.length };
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
    const point = days.get(day) || { day, checks:0, high:0, verify:0 };
    point.checks++;
    row.findings = JSON.parse(detail.findings);
    for (const f of row.findings) {
      state.seen.add(f.key);
      state.active.add(f.key);
      if (f.reason) state.waived.add(f.key);
      if (f.risk === '高') point.high++;
      if (f.risk === '待核实') point.verify++;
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

module.exports = { record,enforce,statistics,recordDrafts };
