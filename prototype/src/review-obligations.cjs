'use strict';

// 履约风险持续预警（v0.81）：从审查登记中抽取交付/验收/付款/合同到期/续约/质保到期等日期，
// 按业务日期计算逾期与临近状态，并通过既有 Web Push 通道每日提醒一次。

/** @param {any} db */
function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_obligations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, check_id TEXT NOT NULL, actor TEXT NOT NULL, series TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, due TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '',
    line INTEGER NOT NULL DEFAULT 1, done INTEGER NOT NULL DEFAULT 0, notified_day TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL, updated TEXT NOT NULL, UNIQUE(series,kind,due,quote)
  );
  CREATE INDEX IF NOT EXISTS review_obligations_due ON review_obligations(done,due);`);
}

/** @param {string} iso @param {number} days */
function addDays(iso, days) {
  return new Date(Date.parse(iso + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}

/**
 * @param {any} db @param {string} checkId @param {string} actor @param {string} series @param {string} title
 * @param {{kind:string,due:string,quote?:string,line?:number}[]} obligations
 */
function sync(db, checkId, actor, series, title, obligations) {
  prepare(db);
  const now = new Date().toISOString();
  const statement = db.prepare(`INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(series,kind,due,quote) DO UPDATE SET check_id=excluded.check_id, actor=excluded.actor, title=excluded.title,
      line=excluded.line, updated=excluded.updated`);
  let saved = 0;
  for (const item of (obligations || []).slice(0, 50)) {
    if (!item || typeof item.kind !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(String(item.due || ''))) continue;
    statement.run(checkId, String(actor || ''), String(series || ''), String(title || '').slice(0, 120),
      item.kind.slice(0, 20), item.due, String(item.quote || '').slice(0, 160), Number(item.line) || 1, now, now);
    saved++;
  }
  return saved;
}

/** @param {any} db @param {string} actor @param {boolean} admin @param {string} today */
function list(db, actor, admin, today) {
  prepare(db);
  const rows = admin
    ? db.prepare('SELECT * FROM review_obligations ORDER BY done, due, id LIMIT 500').all()
    : db.prepare('SELECT * FROM review_obligations WHERE actor=? ORDER BY done, due, id LIMIT 500').all(actor);
  const base = Date.parse(today + 'T00:00:00Z');
  return rows.map((/** @type {any} */ row) => {
    const daysLeft = Math.round((Date.parse(row.due + 'T00:00:00Z') - base) / 86400000);
    let status = '正常';
    if (row.done) status = '已完成';
    else if (daysLeft < 0) status = '已逾期';
    else if (daysLeft === 0) status = '今日到期';
    else if (daysLeft <= 3) status = '即将到期';
    else if (daysLeft <= 7) status = '临近到期';
    return { ...row, done: !!row.done, daysLeft, status };
  }).sort((/** @type {any} */ a, /** @type {any} */ b) => Number(a.done) - Number(b.done) || a.due.localeCompare(b.due));
}

/** @param {any} db @param {number} id @param {string} actor @param {boolean} admin */
function markDone(db, id, actor, admin) {
  prepare(db);
  const row = db.prepare('SELECT * FROM review_obligations WHERE id=?').get(id);
  if (!row) return { ok: false, reason: 'notfound' };
  if (!admin && row.actor !== actor) return { ok: false, reason: 'forbidden' };
  db.prepare('UPDATE review_obligations SET done=1, updated=? WHERE id=?').run(new Date().toISOString(), id);
  return { ok: true };
}

/**
 * 对 7 日内到期或已逾期的未完成事项按账号推送一次（每事项每日最多一次）。
 * @param {any} db @param {(actor:string, items:any[]) => Promise<boolean>|boolean} notify @param {string} today
 */
async function dispatch(db, notify, today) {
  prepare(db);
  const rows = db.prepare('SELECT * FROM review_obligations WHERE done=0 AND notified_day<>? AND due<=? ORDER BY due').all(today, addDays(today, 7));
  /** @type {Map<string, any[]>} */
  const byActor = new Map();
  for (const row of rows) {
    let bucket = byActor.get(row.actor);
    if (!bucket) { bucket = []; byActor.set(row.actor, bucket); }
    bucket.push(row);
  }
  let sent = 0;
  for (const [actor, items] of byActor) {
    let ok = false;
    try { ok = !!(await notify(actor, items)); } catch { ok = false; }
    if (ok) {
      const now = new Date().toISOString();
      for (const item of items) {
        db.prepare('UPDATE review_obligations SET notified_day=?, updated=? WHERE id=?').run(today, now, item.id);
        sent++;
      }
    }
  }
  return sent;
}

module.exports = { prepare, sync, list, markDone, dispatch, addDays };
