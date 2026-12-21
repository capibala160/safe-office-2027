'use strict';

// 审查反馈学习（v0.79）：记录人工对每条意见的采纳 / 驳回（含理由），按规则汇总驳回率，
// 由高级审查引擎 applyLearning 对高驳回率规则自动降级风险级别（只降不升）。

/** @param {any} db */
function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, rule TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '', issue TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', context TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS review_feedback_rule ON review_feedback(actor,rule);`);
}

/**
 * @param {any} db @param {string} actor
 * @param {Array<{rule?:string, role?:string, issue?:string, action?:string, reason?:string}>} events
 * @param {string} [context]
 */
function recordEvents(db, actor, events, context = '') {
  if (!Array.isArray(events) || !events.length) return 0;
  const now = new Date().toISOString();
  const insert = db.prepare('INSERT INTO review_feedback(actor,rule,role,issue,action,reason,context,created) VALUES (?,?,?,?,?,?,?,?)');
  let saved = 0;
  for (const event of events.slice(0, 200)) {
    if (!event || typeof event !== 'object') continue;
    const rule = String(event.rule || '').trim().slice(0, 100);
    const action = event.action === 'adopt' ? 'adopt' : event.action === 'dismiss' ? 'dismiss' : '';
    if (!rule || !action) continue;
    insert.run(String(actor || ''), rule, String(event.role || '').slice(0, 60), String(event.issue || '').slice(0, 120),
      action, String(event.reason || '').slice(0, 200), String(context || '').slice(0, 80), now);
    saved++;
  }
  return saved;
}

/**
 * 按规则聚合采纳/驳回统计。普通账号仅统计本人反馈（租户隔离）；管理员统计全部账号。
 * @param {any} db @param {string} actor @param {boolean} admin
 */
function stats(db, actor, admin) {
  prepare(db);
  const rows = admin
    ? db.prepare(`SELECT rule, role, issue, action, COUNT(*) AS count, MAX(created) AS latest FROM review_feedback
        GROUP BY rule, role, issue, action`).all()
    : db.prepare(`SELECT rule, role, issue, action, COUNT(*) AS count, MAX(created) AS latest FROM review_feedback
        WHERE actor=? GROUP BY rule, role, issue, action`).all(actor);
  /** @type {Map<string,{rule:string,roles:Set<string>,issues:Set<string>,adopts:number,dismisses:number,latest:string}>} */
  const map = new Map();
  for (const row of rows) {
    let entry = map.get(row.rule);
    if (!entry) { entry = { rule: row.rule, roles: new Set(), issues: new Set(), adopts: 0, dismisses: 0, latest: '' }; map.set(row.rule, entry); }
    if (row.role) entry.roles.add(row.role);
    if (row.issue) entry.issues.add(row.issue);
    if (row.action === 'adopt') entry.adopts += Number(row.count);
    if (row.action === 'dismiss') entry.dismisses += Number(row.count);
    if (row.latest && row.latest > entry.latest) entry.latest = row.latest;
  }
  const rules = [...map.values()].map(entry => {
    const total = entry.adopts + entry.dismisses;
    const dismissRate = total ? entry.dismisses / total : 0;
    const action = entry.dismisses >= 5 && dismissRate >= 0.8 ? '降至提示'
      : entry.dismisses >= 3 && dismissRate >= 0.6 ? '降一级'
      : '保持';
    return {
      rule: entry.rule, roles: [...entry.roles], issues: [...entry.issues].slice(0, 5),
      adopts: entry.adopts, dismisses: entry.dismisses, total,
      dismissRate: Number(dismissRate.toFixed(3)), action, latest: entry.latest,
    };
  }).sort((a, b) => b.dismisses - a.dismisses || b.total - a.total);
  return { scope: admin ? '全部账号' : '本人', rules };
}

/** @param {any} db @param {string|null} rule */
function reset(db, rule) {
  prepare(db);
  if (rule) return Number(db.prepare('DELETE FROM review_feedback WHERE rule=?').run(rule).changes);
  return Number(db.prepare('DELETE FROM review_feedback').run().changes);
}

module.exports = { prepare, recordEvents, stats, reset };
