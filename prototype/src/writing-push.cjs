'use strict';

const providers = new Set([
  'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com',
  'wns2-bl2p.notify.windows.com',
]);

function config() {
  const publicKey = process.env.SAFE_OFFICE_VAPID_PUBLIC;
  const privateKey = process.env.SAFE_OFFICE_VAPID_PRIVATE;
  const subject = process.env.SAFE_OFFICE_VAPID_SUBJECT;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

/** @param {any} db @param {string} actor @param {any} input */
function subscribe(db, actor, input) {
  const { endpoint, keys, remove } = input || {};
  if (typeof endpoint !== 'string' || endpoint.length > 4096 || !URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !(providers.has(url.hostname) || url.hostname.endsWith('.notify.windows.com'))) return false;
  if (remove === true) {
    db.prepare('DELETE FROM writing_push WHERE actor=? AND endpoint=?').run(actor, endpoint);
    return true;
  }
  if (!config() || typeof keys?.auth !== 'string' || typeof keys?.p256dh !== 'string'
    || Buffer.from(keys.auth, 'base64url').length !== 16 || Buffer.from(keys.p256dh, 'base64url').length !== 65) return false;
  db.prepare('INSERT OR REPLACE INTO writing_push(endpoint,actor,subscription) VALUES (?,?,?)')
    .run(endpoint, actor, JSON.stringify({ endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh } }));
  return true;
}

/** @param {any} db @param {string[]} actors @param {boolean} [review] */
function notify(db, actors, review=false) {
  const vapidDetails = config();
  if (!vapidDetails) return Promise.resolve(false);
  const pending = [];
  const webPush = require('web-push');
  for (const actor of new Set(actors)) {
    for (const row of db.prepare('SELECT subscription FROM writing_push WHERE actor=?').all(actor)) {
      const target = JSON.parse(row.subscription);
      pending.push(Promise.resolve().then(() => webPush.sendNotification(target, review?'review':undefined, {
        vapidDetails, TTL: 3600, timeout: 10000,
      })).then(()=>true).catch((/** @type {any} */ error) => {
        if ((error.statusCode === 404 || error.statusCode === 410) && db.isOpen) {
          db.prepare('DELETE FROM writing_push WHERE actor=? AND subscription=?').run(actor, row.subscription);
        }
        return false;
      }));
    }
  }
  return Promise.all(pending).then(results=>results.some(Boolean));
}

module.exports = { config, subscribe, notify };
