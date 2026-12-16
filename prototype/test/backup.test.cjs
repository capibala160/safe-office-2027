'use strict';
// 全量备份/恢复：清单、校验、覆盖保护
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBackup, verifyBackup, restoreBackup } = require('../src/backup.cjs');
const { ConsoleService } = require('../src/console-service.cjs');

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `safe-office-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('智能写作：批量草稿、历史、协同批注、定稿及邮件审批完整恢复', async t => {
  const { startServer } = require('../server.cjs');
  const source = tempDir(t, 'writing-source');
  const backup = tempDir(t, 'writing-backup');
  const target = tempDir(t, 'writing-restored');
  const launch = dir => startServer({
    port: 0, storeFile: path.join(dir, 'operations.db'), auditFile: path.join(dir, 'audit.jsonl'),
  });
  const drafts = Array.from({ length: 500 }, (_, index) => ({
    title: '例会记录 ' + index, body: '虚构会议内容'.repeat(100), kind: '会议纪要',
    history: [{ title: '旧版', body: '待核对', time: 1000 }], sources: [], time: index + 2000,
  }));
  const original = await launch(source);
  const snapshot = JSON.stringify(drafts[0]);
  const digest = require('node:crypto').createHash('sha256').update(snapshot).digest('hex');
  let operationId;
  try {
    const service = original.service;
    const db = service.store.db;
    const result = await service.submitWritingMail({
      to: 'team@corp.internal', title: '例会记录', body: '周三下午开会', sources: [],
    }, {});
    operationId = result.operationId;
    drafts[0].operations = [operationId];
    const now = new Date().toISOString();
    db.prepare('INSERT INTO writing_spaces(owner,version,data) VALUES (?,?,?)')
      .run('writer', 7, JSON.stringify(drafts));
    db.prepare('INSERT INTO writing_reviews(id,owner,reviewer,title,body,created,decision,comment,suggestion) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('r1', 'writer', 'reviewer', '例会记录', '周三开会', now, '退回修改', '补充地点', '周三在青竹厅开会');
    db.prepare('INSERT INTO writing_notes(review_id,annotations) VALUES (?,?)')
      .run('r1', JSON.stringify([{ line: 0, text: '核实地点' }]));
    db.prepare('INSERT INTO writing_finals(id,owner,digest,snapshot,created) VALUES (?,?,?,?,?)')
      .run('f1', 'writer', digest, snapshot, now);
    db.prepare('INSERT INTO writing_spaces VALUES (?,?,?)').run('other', 1, 'rows');
    db.prepare('INSERT INTO writing_drafts VALUES (?,?,?)').run('other', 0, JSON.stringify(drafts[0]));
    db.exec(`
      INSERT INTO writing_editors VALUES ('r1','editor');
      INSERT INTO writing_shared VALUES ('r1','共同稿',1);
      INSERT INTO writing_shared_versions VALUES ('r1',1,'共同稿');
      INSERT INTO writing_seen VALUES ('writer','decision:r1');
      INSERT INTO writing_messages(review_id,sender,recipient,content,created,request_id)
        VALUES ('r1','writer','reviewer','确认地点','2026-12-15','notice1');
      INSERT INTO writing_templates VALUES ('t1','例会模板','会议','正文',1);
      INSERT INTO file_organizer VALUES ('writer','d1','会议/例会','每周');
    `);
  } finally {
    await original.close();
  }
  createBackup({ dataDir: source, outDir: backup });
  assert.equal(verifyBackup(backup).ok, true);
  assert.equal(restoreBackup({ backupDir: backup, dataDir: target }).ok, true);
  const restored = await launch(target);
  try {
    const db = restored.service.store.db;
    const space = db.prepare('SELECT version,data FROM writing_spaces WHERE owner=?').get('writer');
    assert.equal(space.version, 7);
    assert.deepEqual(JSON.parse(space.data), drafts);
    const review = db.prepare('SELECT * FROM writing_reviews JOIN writing_notes ON id=review_id WHERE id=?').get('r1');
    assert.equal(review.decision, '退回修改');
    assert.equal(review.comment, '补充地点');
    assert.equal(review.suggestion, '周三在青竹厅开会');
    assert.equal(JSON.parse(review.annotations)[0].text, '核实地点');
    const final = db.prepare('SELECT * FROM writing_finals WHERE id=?').get('f1');
    assert.equal(final.digest, digest);
    assert.equal(final.snapshot, snapshot);
    assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM writing_drafts WHERE owner='other'").get().data), drafts[0]);
    assert.equal(db.prepare("SELECT actor FROM writing_editors WHERE review_id='r1'").get().actor, 'editor');
    assert.equal(db.prepare("SELECT s.body FROM writing_shared s JOIN writing_shared_versions v USING(id,version) WHERE s.id='r1'").get().body, '共同稿');
    assert.equal(db.prepare("SELECT notice FROM writing_seen WHERE actor='writer'").get().notice, 'decision:r1');
    assert.equal(db.prepare("SELECT content FROM writing_messages WHERE review_id='r1'").get().content, '确认地点');
    assert.equal(db.prepare("SELECT name FROM writing_templates WHERE id='t1'").get().name, '例会模板');
    assert.equal(db.prepare("SELECT folder FROM file_organizer WHERE actor='writer'").get().folder, '会议/例会');
    const operation = restored.service.store.getOperation(operationId);
    assert.equal(operation.state, 'frozen');
    assert.equal(operation.body, '周三下午开会');
    assert.equal(operation.recipient, 'team@corp.internal');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    await restored.close();
  }
});

test('智能写作：并发保存仅一个版本生效，重启后旧版本请求不能覆盖新稿', async t => {
  const { startServer } = require('../server.cjs');
  const dir = tempDir(t, 'writing-concurrent');
  const launch = () => startServer({
    port: 0, storeFile: path.join(dir, 'operations.db'), auditFile: path.join(dir, 'audit.jsonl'),
  });
  const save = (server, version, body) => fetch(server.url + '/api/writing/space', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version, drafts: [{ title: '会议安排', body, history: [] }] }),
  });
  const first = await launch();
  let winner;
  try {
    const initial = await save(first, 0, '旧稿');
    assert.equal(initial.status, 200);
    const candidates = ['设备一', '设备二'];
    const results = await Promise.all(candidates.map(body => save(first, 1, body)));
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    winner = candidates[results.findIndex(response => response.status === 200)];
  } finally {
    await first.close();
  }
  const second = await launch();
  try {
    assert.equal((await save(second, 1, '迟到的旧稿')).status, 409);
    const state = await (await fetch(second.url + '/api/writing/space')).json();
    assert.equal(state.version, 2);
    assert.equal(state.drafts[0].body, winner);
  } finally {
    await second.close();
  }
});

function seedData(dir) {
  fs.mkdirSync(path.join(dir, 'audit-archive'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pdf-sign'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'operations.db'), 'ops', 'utf8');
  fs.writeFileSync(path.join(dir, 'documents.db'), 'docs', 'utf8');
  fs.writeFileSync(path.join(dir, 'users.json'), '{"users":[]}', 'utf8');
  fs.writeFileSync(path.join(dir, 'audit.jsonl'), '{"seq":1}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'audit.jsonl.head'), '{}', 'utf8');
  fs.writeFileSync(path.join(dir, 'audit-archive', 'audit-1.jsonl'), 'old', 'utf8');
  fs.writeFileSync(path.join(dir, 'keys', 'audit-public.pem'), 'pub', 'utf8');
  fs.writeFileSync(path.join(dir, 'pdf-sign', 'leaf.pem'), 'cert', 'utf8');
  fs.writeFileSync(path.join(dir, 'demo', 'users.json'), 'demo', 'utf8');
  fs.writeFileSync(path.join(dir, 'initial-users.txt'), 'alice:password', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not in scope', 'utf8');
}

test('企业邮件：从备份启动隔离实例，保留停发、待审批草稿和审计', async (t) => {
  const source = tempDir(t, 'pilot-source');
  const target = tempDir(t, 'pilot-restore');
  const backup = path.join(tempDir(t, 'pilot-backup'), 'snapshot');
  const reviewer = { actor: 'reviewer', role: '管理员' };
  const open = (dir) => new ConsoleService({
    storeFile: path.join(dir, 'operations.db'), auditFile: path.join(dir, 'audit.jsonl'),
    mailApprover: reviewer.actor,
    mailUserInfo: (username) => ({ role: username === reviewer.actor ? reviewer.role : '员工', disabled: false }),
  });
  let operation;
  let pause;
  const original = open(source);
  try {
    const sample = original.getDemoSamples().find((entry) => entry.id === 'external-confirm');
    const run = await original.runCommand({ ...sample, operator: 'author' });
    operation = run.operations[0];
    assert.equal(operation.state, 'frozen');
    pause = original.setEnterpriseMailPause({ ...reviewer, paused: true, reason: '隔离恢复演练' });
  } finally {
    original.close();
  }
  createBackup({ dataDir: source, outDir: backup });
  assert.equal(verifyBackup(backup).ok, true);
  assert.equal(restoreBackup({ backupDir: backup, dataDir: target }).ok, true);
  const restored = open(target);
  try {
    assert.deepEqual(restored.enterpriseMailPause(), pause);
    const draft = restored.store.getOperation(operation.operationId);
    assert.equal(draft.state, 'frozen');
    assert.equal(draft.operationHash, operation.operationHash);
    assert.equal(restored.getGovernance(reviewer).audit.verified, true);
    assert.ok(restored.audit.entries.some((entry) => entry.kind === '企业邮件紧急停发'));
    await assert.rejects(restored.approveEnterpriseMail(draft.operationId, { ...reviewer, operationHash: draft.operationHash }), /紧急停发/);
    assert.equal(restored.mailer.calls.length, 0);
  } finally {
    restored.close();
  }
});

test('备份：收录数据文件，排除明文初始密码与 demo（默认）', (t) => {
  const data = tempDir(t, 'data');
  seedData(data);
  const out = path.join(tempDir(t, 'out'), 'backup');
  const result = createBackup({ dataDir: data, outDir: out, now: () => new Date('2026-11-03T12:00:00Z') });
  assert.equal(result.ok, true);
  const names = result.files.map((f) => f.path).sort();
  assert.ok(names.includes('operations.db'));
  assert.ok(names.includes('documents.db'));
  assert.ok(names.includes('audit.jsonl'));
  assert.ok(names.includes('audit.jsonl.head'));
  assert.ok(names.includes('audit-archive/audit-1.jsonl'));
  assert.ok(names.includes('keys/audit-public.pem'));
  assert.ok(names.includes('pdf-sign/leaf.pem'));
  assert.ok(!names.includes('initial-users.txt'));
  assert.ok(!names.includes('demo/users.json'));
  assert.ok(!names.includes('notes.txt'));
  assert.ok(result.excluded.some((x) => x.path === 'initial-users.txt'));
  assert.ok(result.excluded.some((x) => x.path === 'demo'));

  const check = verifyBackup(out);
  assert.equal(check.ok, true);
  assert.equal(check.checked, result.files.length);
});

test('备份校验：改内容/删文件/路径越界都能发现', (t) => {
  const data = tempDir(t, 'data');
  seedData(data);
  const out = path.join(tempDir(t, 'out'), 'backup');
  createBackup({ dataDir: data, outDir: out });

  fs.writeFileSync(path.join(out, 'operations.db'), 'tampered', 'utf8');
  fs.rmSync(path.join(out, 'documents.db'));
  const result = verifyBackup(out);
  assert.equal(result.ok, false);
  assert.ok(result.mismatches.some((m) => m.path === 'operations.db'));
  assert.ok(result.missing.includes('documents.db'));

  const evil = path.join(tempDir(t, 'evil'), 'backup');
  fs.mkdirSync(evil, { recursive: true });
  fs.writeFileSync(path.join(evil, 'manifest.json'), JSON.stringify({
    files: [{ path: '../../escape.txt', bytes: 1, sha256: 'x' }],
  }), 'utf8');
  const evilCheck = verifyBackup(evil);
  assert.equal(evilCheck.ok, false);
  assert.ok(evilCheck.mismatches.some((m) => m.reason === '路径越界'));
});

test('恢复：默认拒绝覆盖，--force 先留档再恢复', (t) => {
  const data = tempDir(t, 'data');
  seedData(data);
  const out = path.join(tempDir(t, 'out'), 'backup');
  createBackup({ dataDir: data, outDir: out });

  fs.writeFileSync(path.join(data, 'operations.db'), 'newer', 'utf8');
  assert.throws(() => restoreBackup({ backupDir: out, dataDir: data }), /已存在|同名文件/);

  const restored = restoreBackup({
    backupDir: out, dataDir: data, force: true,
    now: () => new Date('2026-11-03T13:00:00Z'),
  });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(path.join(data, 'operations.db'), 'utf8'), 'ops');
  assert.ok(restored.movedAside.length >= 1);
  assert.ok(fs.existsSync(`${path.join(data, 'operations.db')}.pre-restore-2026-11-03T13-00-00-000Z`));
});
