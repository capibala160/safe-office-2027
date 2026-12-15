'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const webPush = require('web-push');
const { subscribe, notify } = require('../src/writing-push.cjs');
const { startServer } = require('../server.cjs');

test('关页提醒：隔离订阅、去重、停用、过期清理，无正文载荷', async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const db = server.service.store.db;
  const pair = webPush.generateVAPIDKeys();
  process.env.SAFE_OFFICE_VAPID_PUBLIC = pair.publicKey;
  process.env.SAFE_OFFICE_VAPID_PRIVATE = pair.privateKey;
  process.env.SAFE_OFFICE_VAPID_SUBJECT = 'mailto:test@example.test';
  const target = { endpoint: 'https://fcm.googleapis.com/fcm/send/local-test',
    keys: { p256dh: pair.publicKey, auth: Buffer.alloc(16).toString('base64url') } };
  assert.equal(subscribe(db, 'author', { ...target, endpoint: 'https://example.test' }), false);
  assert.ok(subscribe(db, 'author', target));
  const calls = [];
  t.mock.method(webPush, 'sendNotification', async (sub, payload, options) => {
    calls.push(webPush.generateRequestDetails(sub, payload, options));
    throw Object.assign(new Error('gone'), { statusCode: 410 });
  });
  notify(db, ['other']);
  notify(db, ['author','author']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].body);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM writing_push').get().n, 0);
  assert.ok(subscribe(db, 'author', target));
  assert.ok(subscribe(db, 'author', { endpoint: target.endpoint, remove: true }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM writing_push').get().n, 0);
});
