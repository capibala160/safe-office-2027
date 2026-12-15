'use strict';

// Changes use UTF-16 offsets, matching the browser selection API.
/** @param {string} base @param {string} next */
function change(base, next) {
  let start = 0;
  while (start < base.length && base[start] === next[start]) start++;
  let end = base.length;
  let tail = next.length;
  while (end > start && tail > start && base[end - 1] === next[tail - 1]) {
    end--;
    tail--;
  }
  return { start, end, text: next.slice(start, tail) };
}

/** @param {string} base @param {string} left @param {string} right */
function merge(base, left, right) {
  if (left === right || left === base) return right;
  if (right === base) return left;
  const [a,b] = [change(base, left), change(base, right)].sort((x,y) => x.start - y.start);
  if (a.start === b.start || a.end > b.start) return null;
  return base.slice(0, a.start) + a.text + base.slice(a.end, b.start) + b.text + base.slice(b.end);
}

/** @param {any} service @param {string} actor @param {any} input @param {any} ErrorType */
function edit(service, actor, input, ErrorType) {
  const db = service.store.db;
  const review = db.prepare('SELECT * FROM writing_reviews WHERE id=? AND (owner=? OR reviewer=? OR id IN (SELECT review_id FROM writing_editors WHERE actor=?))')
    .get(input.id, actor, actor, actor);
  if (!review) throw new ErrorType('NOT_FOUND', '审阅记录不存在', 404);
  const row = db.prepare('SELECT * FROM writing_shared WHERE id=?').get(input.id);
  let body = row?.body ?? review.body;
  let version = row?.version || 0;
  const locked = !!review.decision;
  let conflict = false;
  if (input.body !== undefined) {
    if (locked) throw new ErrorType('CONFLICT', '审阅已结束，请保留本地修改', 409);
    if (typeof input.body !== 'string' || input.body.length > 200000 || typeof input.base !== 'string'
      || !Number.isSafeInteger(input.version) || input.version < 0 || input.version > version) {
      throw new ErrorType('BAD_REQUEST', '合写版本或正文无效');
    }
    const original = input.version === 0 ? review.body :
      db.prepare('SELECT body FROM writing_shared_versions WHERE id=? AND version=?').get(input.id, input.version)?.body;
    const merged = original === input.base ? merge(original, input.body, body) : null;
    if (merged === null) conflict = true;
    else if (body !== merged) {
      if (merged.length > 200000) throw new ErrorType('BAD_REQUEST', '合写正文超过 20 万字');
      db.exec('BEGIN IMMEDIATE');
      try {
        const written = db.prepare(`INSERT INTO writing_shared(id,body,version) VALUES (?,?,?)
          ON CONFLICT(id) DO UPDATE SET body=excluded.body,version=excluded.version WHERE version=?`)
          .run(input.id, merged, version + 1, version);
        if (!written.changes) throw new ErrorType('CONFLICT', '请刷新合写版本', 409);
        db.prepare('INSERT INTO writing_shared_versions VALUES (?,?,?)').run(input.id, version + 1, merged);
        db.prepare('DELETE FROM writing_shared_versions WHERE id=? AND version<=?').run(input.id, version - 30);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      body = merged;
      version++;
      service.auditAction(actor, '共同编辑文稿', { reviewId: input.id, version });
    }
  }
  if (Number.isSafeInteger(input.cursor) && input.cursor >= 0) {
    db.prepare('INSERT OR REPLACE INTO writing_presence VALUES (?,?,?,?)')
      .run(input.id, actor, Math.min(body.length, input.cursor), Date.now());
  }
  const peers = db.prepare('SELECT actor,position FROM writing_presence WHERE id=? AND actor<>? AND stamp>?')
    .all(input.id, actor, Date.now() - 12000);
  return { ok: true, body, version, conflict, peers, locked };
}
module.exports = { edit };
