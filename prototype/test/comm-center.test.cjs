'use strict';
// 协同通信中心（v0.85）测试：共享纯函数（渠道路由/受控链接/排序/保存期限）、统一消息中心聚合、
// 通知送达状态（已排队/已送达/已读/失败 + 补发）、高敏感提示与受控链接、业务会话与访问范围、
// 通讯录与群组、通信审计与到期清理。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OC = require('../public/office-comm.js');

function dayOffset(days) {
  return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-center-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    ['alice', '员工', '张伟', '采购部'], ['bob', '员工', '李娜', '财务部'], ['carol', '员工', '王芳', '法务部'],
    ['dave', '员工', '赵强', '市场部'], ['eve', '员工', '陈静', '采购部'], ['auditor', '审计员', '审计员', '审计部'],
    ['admin', '管理员', '管理员', '管理部'], ['guest', '访客', '访客', ''],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash })) });
  const state = { pushResult: true, emailResult: { ok: true }, smsResult: false };
  const calls = { push: [], email: [], sms: [] };
  const commNotifier = {
    pushNotify: async (actors, payload) => { calls.push.push({ actors, payload }); return state.pushResult; },
    emailNotify: async (payload) => { calls.email.push(payload); return state.emailResult; },
    smsNotify: async (payload) => { calls.sms.push(payload); return state.smsResult; },
  };
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), commNotifier });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tokens = {};
  for (const name of ['alice', 'bob', 'carol', 'dave', 'eve', 'auditor', 'admin', 'guest']) {
    const session = auth.login(name, 'password123');
    assert.ok(session, 'login ' + name);
    tokens[name] = 'sfc_session=' + encodeURIComponent(session.token);
  }
  const call = async (pathname, body, as = 'alice') => {
    const response = await fetch(server.url + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const comm = (body, as = 'alice') => call('/api/comm', body, as);
  const decision = (body, as = 'alice') => call('/api/decision', body, as);
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 400)); assert.equal(res.data.ok, true, label); return res.data; };
  return { server, dir, auth, state, calls, tokens, comm, decision, call, ok };
}

test('协同引擎：渠道路由、高敏感提示、受控链接、收件排序与保存期限', () => {
  assert.deepEqual(OC.routeChannels('普通'), ['站内']);
  assert.deepEqual(OC.routeChannels('重要'), ['站内', '推送', '邮件']);
  assert.deepEqual(OC.routeChannels('紧急'), ['站内', '推送', '邮件', '短信']);
  assert.equal(OC.isSensitive('机密', false), true);
  assert.equal(OC.isSensitive('内部', true), true);
  assert.equal(OC.isSensitive('内部', false), false);
  assert.match(OC.hintText('收购底价'), /高敏感通知/);
  assert.match(OC.hintText('收购底价'), /正文不随通知发送/);
  assert.equal(OC.validateInternalLink('#/decisions?id=1'), '#/decisions?id=1');
  assert.equal(OC.validateInternalLink('/api/comm'), '/api/comm');
  assert.equal(OC.validateInternalLink(''), '');
  assert.equal(OC.validateInternalLink('https://evil.example/x'), null);
  assert.equal(OC.validateInternalLink('//evil.example/x'), null);
  assert.equal(OC.validateInternalLink('javascript:alert(1)'), null);
  assert.equal(OC.validateInternalLink('#/x\nBcc: a@b.c'), null);
  const sorted = OC.sortInbox([
    { id: '1', urgency: '普通', due: '2026-12-30', created: '2026-12-20T01:00:00Z' },
    { id: '2', urgency: '重要', due: '2026-12-23', created: '2026-12-20T02:00:00Z' },
    { id: '3', urgency: '紧急', due: '2026-12-25', overdue: true, created: '2026-12-20T03:00:00Z' },
    { id: '4', urgency: '普通', due: '2026-12-21', overdue: true, created: '2026-12-20T04:00:00Z' },
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ['3', '2', '4', '1']);
  assert.equal(OC.retentionUntil('2026-12-01T10:00:00.000Z', 30), '2026-12-31');
  assert.equal(OC.retentionUntil('', 30), '');
});

test('通知送达状态：按紧急程度路由、已读、补发与高敏感提示', async (t) => {
  const ctx = await setup(t);
  const overview = ctx.ok(await ctx.comm({ action: 'overview' }), 'overview');
  assert.equal(overview.me.username, 'alice');
  assert.ok(overview.users.some((user) => user.username === 'bob' && user.displayName === '李娜' && user.department === '财务部'));
  assert.ok(overview.options.channels.includes('短信'));
  assert.equal(overview.options.topicTypes.decision, '决策事项');
  assert.ok(overview.options.visibilities.participants);

  // 普通：仅站内；送达后可读
  const normal = ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '周会通知', body: '周五下午三点开会', link: '#/meetings', urgency: '普通', level: '内部' }), 'notify normal');
  assert.deepEqual(normal.channels, ['站内']);
  assert.equal(normal.notifications.length, 1);
  assert.equal(normal.notifications[0].status, '已送达');
  assert.equal(normal.notifications[0].attempts, 1);
  const noteId = normal.notifications[0].id;
  let bobList = ctx.ok(await ctx.comm({ action: 'notifications' }, 'bob'), 'bob list');
  assert.equal(bobList.items[0].mine, true);
  assert.equal(bobList.items[0].status, '已送达');
  assert.equal(bobList.stats.已送达 >= 1, true);
  assert.equal((await ctx.comm({ action: 'notify-read', id: noteId }, 'alice')).status, 403, '非接收人不能标记已读');
  const read = ctx.ok(await ctx.comm({ action: 'notify-read', id: noteId }, 'bob'), 'read');
  assert.equal(read.notification.status, '已读');
  assert.ok(read.notification.readAt);
  assert.equal((await ctx.comm({ action: 'notify-read', id: 'nope' }, 'bob')).status, 404);

  // 紧急：站内 + 推送 + 邮件 + 短信；短信失败 → 补发成功
  const urgent = ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '紧急停机通知', body: '今晚 22:00 停机维护', link: '#/monitor', urgency: '紧急', level: '内部' }), 'notify urgent');
  assert.deepEqual(urgent.channels, ['站内', '推送', '邮件', '短信']);
  assert.equal(urgent.notifications.length, 4);
  const byChannel = Object.fromEntries(urgent.notifications.map((item) => [item.channel, item]));
  assert.equal(byChannel.站内.status, '已送达');
  assert.equal(byChannel.推送.status, '已送达');
  assert.equal(byChannel.邮件.status, '已送达');
  assert.equal(byChannel.短信.status, '失败');
  assert.ok(byChannel.短信.error.length > 0);
  assert.equal(ctx.calls.push.length >= 1, true);
  assert.equal(ctx.calls.email.length >= 1, true);
  assert.equal(ctx.calls.sms.length >= 1, true);
  // 列表/统计区分已排队、已送达、已读、失败
  bobList = ctx.ok(await ctx.comm({ action: 'notifications' }, 'bob'), 'bob list2');
  assert.ok(bobList.items.some((item) => item.status === '已读'));
  assert.ok(bobList.items.some((item) => item.status === '失败'));
  assert.ok(bobList.items.some((item) => item.status === '已送达'));
  const daveList = ctx.ok(await ctx.comm({ action: 'notifications' }, 'dave'), 'dave list');
  assert.ok(!daveList.items.some((item) => item.title === '紧急停机通知'), '普通员工不能看到他人接收/发送的通知');
  const adminList = ctx.ok(await ctx.comm({ action: 'notifications' }, 'admin'), 'admin list');
  assert.ok(adminList.items.some((item) => item.title === '紧急停机通知' && item.channel === '短信'));
  // 补发：失败 → 成功，尝试次数增加
  assert.equal((await ctx.comm({ action: 'notify-resend', id: byChannel.短信.id }, 'dave')).status, 403);
  ctx.state.smsResult = { ok: true };
  const resent = ctx.ok(await ctx.comm({ action: 'notify-resend', id: byChannel.短信.id }, 'alice'), 'resend');
  assert.equal(resent.notification.status, '已送达');
  assert.equal(resent.notification.attempts, 2);
  assert.equal(resent.notification.error, '');
  // 已排队：通道返回 queued 时保持排队
  ctx.state.emailResult = { ok: true, queued: true };
  const queued = ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '排队测试', body: '稍后投递', urgency: '重要', channels: ['邮件'], level: '内部' }), 'queued');
  assert.equal(queued.notifications[0].status, '已排队');
  ctx.state.emailResult = { ok: false, error: 'SMTP 暂时不可用' };
  const failedEmail = ctx.ok(await ctx.comm({ action: 'notify-resend', id: queued.notifications[0].id }, 'alice'), 'failed email');
  assert.equal(failedEmail.notification.status, '失败');
  assert.match(failedEmail.notification.error, /SMTP/);
  ctx.state.emailResult = { ok: true };
  ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '第二条站内', body: '用于全部已读', urgency: '普通', level: '内部' }), 'second inbox');
  const readAll = ctx.ok(await ctx.comm({ action: 'notify-read-all' }, 'bob'), 'read all');
  assert.ok(readAll.updated >= 1);
  const bobAfterRead = ctx.ok(await ctx.comm({ action: 'notifications' }, 'bob'), 'bob after read');
  assert.equal(bobAfterRead.items.some((item) => item.mine && item.status === '已送达'), false);

  // 参数校验
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: [], title: 'x' })).status, 400);
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: ['nobody'], title: 'x' })).status, 400);
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '' })).status, 400);
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: 'x', link: 'https://evil.example' })).status, 400);
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: 'x', link: '//evil.example' })).status, 400);

  // 高敏感通知：只保存/发送提示与受控链接，正文不进入通知与外部通道载荷
  assert.equal((await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '涉密', level: '机密', body: '机密正文' })).status, 400, '高敏感通知必须带受控链接');
  const secretBody = '机密正文：收购底价 1000 万元，不得外传';
  const secret = ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '收购底价', body: secretBody, link: '#/decisions?id=SEC-1', urgency: '紧急', level: '机密' }), 'notify secret');
  assert.equal(secret.sensitive, true);
  assert.equal(secret.notifications.length, 4);
  for (const note of secret.notifications) {
    assert.equal(note.sensitive, true);
    assert.ok(!note.body.includes('1000 万元'), '通知存储不得包含正文');
    assert.match(note.body, /高敏感通知/);
    assert.equal(note.link, '#/decisions?id=SEC-1');
  }
  const externalPayloads = JSON.stringify({ push: ctx.calls.push, email: ctx.calls.email, sms: ctx.calls.sms });
  assert.ok(!externalPayloads.includes('1000 万元'), '外部通道载荷不得包含高敏感正文');
  assert.ok(externalPayloads.includes('#/decisions?id=SEC-1'), '外部通道应带受控链接');
  // hintOnly 同样只发提示
  const hintOnly = ctx.ok(await ctx.comm({ action: 'notify-send', recipients: ['bob'], title: '敏感提示', body: '不要外传的正文', link: '#/files', urgency: '普通', level: '内部', hintOnly: true }), 'hintOnly');
  assert.equal(hintOnly.sensitive, true);
  assert.ok(!hintOnly.notifications[0].body.includes('不要外传'));

  // 通信审计
  const adminAudit = ctx.ok(await ctx.comm({ action: 'audit-list' }, 'admin'), 'audit admin');
  assert.ok(adminAudit.items.some((item) => item.action === '发送业务通知'));
  assert.ok(adminAudit.items.some((item) => item.action === '补发协同通知'));
  const bobAudit = ctx.ok(await ctx.comm({ action: 'audit-list' }, 'bob'), 'audit bob');
  assert.equal(bobAudit.scope, 'mine');
  assert.ok(bobAudit.items.every((item) => item.actor === 'bob'));
  assert.deepEqual(bobAudit.approvalOpinions, []);
  ctx.server.service.store.db.prepare("INSERT INTO writing_reviews(id,owner,reviewer,title,body,created,comment,decision,suggestion) VALUES ('wr-audit','alice','bob','采购报告','正文',?,'同意但需补依据','已通过','')").run(new Date().toISOString());
  const adminAudit2 = ctx.ok(await ctx.comm({ action: 'audit-list' }, 'admin'), 'audit admin2');
  assert.ok(adminAudit2.approvalOpinions.some((item) => item.id === 'wr-audit' && item.comment === '同意但需补依据'));
  assert.equal((await ctx.comm({ action: 'overview' }, 'guest')).status, 403, '访客无协同通信中心权限');
});

test('业务会话：关联决策、访问范围、消息通知、群组、保存期限与清理', async (t) => {
  const ctx = await setup(t);
  // 先建一个决策事项用于关联
  const decision = ctx.ok(await ctx.decision({ action: 'create', title: '采购方式决策', owner: 'alice', due: dayOffset(5) }), 'decision create');

  // 群组与通讯录
  const group = ctx.ok(await ctx.comm({ action: 'group-save', name: '采购评审组', description: '采购评审', department: '采购部', members: ['bob', 'carol'] }), 'group save');
  assert.deepEqual(group.group.memberNames.sort(), ['李娜', '王芳'].sort());
  let overview = ctx.ok(await ctx.comm({ action: 'overview' }), 'overview');
  assert.ok(overview.groups.some((item) => item.name === '采购评审组'));
  assert.equal((await ctx.comm({ action: 'group-save', id: group.id, name: '改名', members: ['bob'] }, 'bob')).status, 403);
  assert.equal((await ctx.comm({ action: 'group-delete', id: group.id }, 'bob')).status, 403);
  assert.equal((await ctx.comm({ action: 'group-save', name: 'x', members: ['nobody'] })).status, 400);

  // 业务会话：关联决策事项，标题可自动带出
  const thread = ctx.ok(await ctx.comm({ action: 'thread-create', title: '关于采购方式决策的讨论', topicType: 'decision', topicId: decision.id, participants: ['bob'], firstMessage: '请核对方案报价与交付周期' }), 'thread create');
  const tid = thread.id;
  assert.equal(thread.detail.topicTitle, '采购方式决策');
  assert.equal(thread.detail.topicLink, '#/decisions?id=' + decision.id);
  assert.equal(thread.detail.messages.length, 1);
  assert.equal(thread.detail.participantNames.includes('张伟'), true);
  assert.equal(thread.detail.retentionUntil.length, 10);
  assert.equal((await ctx.comm({ action: 'thread-create', title: '', participants: [] })).status, 400);
  assert.equal((await ctx.comm({ action: 'thread-create', title: 'x', participants: ['nobody'] })).status, 400);

  const aliceList = ctx.ok(await ctx.comm({ action: 'thread-list' }), 'alice threads');
  assert.equal(aliceList.items[0].unread, 0);
  const bobList = ctx.ok(await ctx.comm({ action: 'thread-list' }, 'bob'), 'bob threads');
  assert.equal(bobList.items[0].unread, 1);
  assert.match(bobList.items[0].lastMessage.excerpt, /方案报价/);
  const daveList = ctx.ok(await ctx.comm({ action: 'thread-list' }, 'dave'), 'dave threads');
  assert.ok(!daveList.items.some((item) => item.id === tid));
  const adminList = ctx.ok(await ctx.comm({ action: 'thread-list' }, 'admin'), 'admin threads');
  assert.ok(adminList.items.some((item) => item.id === tid));
  assert.equal((await ctx.comm({ action: 'thread-detail', id: tid }, 'dave')).status, 403);
  assert.equal((await ctx.comm({ action: 'message-post', id: tid, body: '越权发言' }, 'dave')).status, 403);

  // 参与人 bob 打开会话（已读）并回复（同时发站内通知给 alice）
  const bobDetail = ctx.ok(await ctx.comm({ action: 'thread-detail', id: tid }, 'bob'), 'bob detail');
  assert.equal(bobDetail.detail.unread, 0);
  assert.equal(bobDetail.detail.messages[0].mine, false);
  assert.equal(bobDetail.detail.canPost, true);
  const replied = ctx.ok(await ctx.comm({ action: 'message-post', id: tid, body: '已核对，建议采用自建方案', notify: true }, 'bob'), 'bob reply');
  assert.equal(replied.detail.messages.length, 2);
  assert.equal(replied.detail.messages[1].authorName, '李娜');
  const aliceNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'alice'), 'alice notes');
  const threadNote = aliceNotes.items.find((item) => item.title === '业务会话：关于采购方式决策的讨论' && item.channel === '站内');
  assert.ok(threadNote, '会话回复应通知其他参与人');
  assert.match(threadNote.body, /李娜/);
  assert.equal(threadNote.link, '#/communications?thread=' + encodeURIComponent(tid));
  assert.equal((await ctx.comm({ action: 'message-post', id: tid, body: '' }, 'bob')).status, 400);
  assert.equal((await ctx.comm({ action: 'message-post', id: tid, body: '外链', link: 'https://evil.example' }, 'bob')).status, 400);

  // 会话设置：仅发起人/管理员可改；加入 dave 后可访问
  assert.equal((await ctx.comm({ action: 'thread-update', id: tid, title: '改名' }, 'bob')).status, 403);
  ctx.ok(await ctx.comm({ action: 'thread-update', id: tid, participants: ['bob', 'dave'], retentionDays: 30 }), 'add dave');
  const daveDetail = ctx.ok(await ctx.comm({ action: 'thread-detail', id: tid }, 'dave'), 'dave detail');
  assert.equal(daveDetail.detail.retentionDays, 30);
  ctx.ok(await ctx.comm({ action: 'message-post', id: tid, body: '我补充市场侧意见' }, 'dave'), 'dave post');
  assert.equal((await ctx.comm({ action: 'thread-update', id: tid, retentionDays: 0 })).status, 400);

  // 部门可见 / 全员可见 / 机密限制
  const deptThread = ctx.ok(await ctx.comm({ action: 'thread-create', title: '采购部内部讨论', visibility: 'department', participants: [] }), 'dept thread');
  assert.equal((await ctx.comm({ action: 'thread-detail', id: deptThread.id }, 'eve')).status, 200, '同部门员工可见');
  assert.equal((await ctx.comm({ action: 'thread-detail', id: deptThread.id }, 'bob')).status, 403);
  const orgThread = ctx.ok(await ctx.comm({ action: 'thread-create', title: '全员公告讨论', visibility: 'organization', participants: [] }), 'org thread');
  assert.equal((await ctx.comm({ action: 'thread-detail', id: orgThread.id }, 'dave')).status, 200);
  ctx.ok(await ctx.comm({ action: 'message-post', id: orgThread.id, body: '欢迎讨论' }, 'dave'), 'org post');
  assert.equal((await ctx.comm({ action: 'thread-create', title: '机密越界', level: '机密', visibility: 'organization' })).status, 400);
  assert.equal((await ctx.comm({ action: 'thread-update', id: orgThread.id, level: '机密' })).status, 400, '机密会话不能全员可见');

  // 机密会话：仅参与人可见；回复通知只发提示与受控链接
  const secretThread = ctx.ok(await ctx.comm({ action: 'thread-create', title: '并购底价讨论', topicType: 'decision', topicId: decision.id, level: '机密', visibility: 'participants', participants: ['bob'] }), 'secret thread');
  assert.equal((await ctx.comm({ action: 'thread-detail', id: secretThread.id }, 'dave')).status, 403);
  assert.equal((await ctx.comm({ action: 'thread-detail', id: secretThread.id }, 'bob')).status, 200);
  ctx.ok(await ctx.comm({ action: 'message-post', id: secretThread.id, body: '底价可以谈到 900 万元', notify: true }), 'secret post');
  const bobSecretNotes = ctx.ok(await ctx.comm({ action: 'notifications' }, 'bob', ), 'bob secret notes');
  const secretNote = bobSecretNotes.items.find((item) => item.title === '业务会话：并购底价讨论');
  assert.ok(secretNote, '机密会话回复应通知参与人');
  assert.equal(secretNote.sensitive, true);
  assert.ok(!secretNote.body.includes('900 万元'), '机密会话通知不得包含正文');
  assert.match(secretNote.body, /高敏感通知/);
  assert.equal(secretNote.link, '#/communications?thread=' + encodeURIComponent(secretThread.id));
  // 关闭会话后参与人不能继续发言
  ctx.ok(await ctx.comm({ action: 'thread-update', id: tid, status: 'closed' }), 'close thread');
  assert.equal((await ctx.comm({ action: 'message-post', id: tid, body: '关闭后发言' }, 'bob')).status, 400);
  // 通信审计包含会话消息（机密消息不记录摘要）
  const adminAudit = ctx.ok(await ctx.comm({ action: 'audit-list' }, 'admin'), 'audit');
  for (const action of ['创建业务会话', '发送会话消息', '修改业务会话设置']) assert.ok(adminAudit.items.some((item) => item.action === action), '审计缺少 ' + action);
  const secretAudit = adminAudit.items.find((item) => item.action === '发送会话消息' && item.target === secretThread.id);
  assert.ok(secretAudit);
  assert.equal(JSON.stringify(secretAudit.detail).includes('900 万元'), false, '审计不应记录机密正文摘要');

  // 保存期限与到期清理
  const db = ctx.server.service.store.db;
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  db.prepare("INSERT INTO comm_threads(id,title,topic_type,topic_id,topic_title,category,visibility,level,status,participants,retention_days,created_by,created,updated) VALUES ('THR-old','到期会话','general','','','业务讨论','participants','内部','open',?,1,'alice',?,?)").run(JSON.stringify(['alice']), old, old);
  db.prepare("INSERT INTO comm_messages(id,thread_id,author,body,kind,link,created) VALUES ('MSG-old','THR-old','alice','过期消息','message','',?)").run(old);
  assert.equal((await ctx.comm({ action: 'purge-expired' }, 'alice')).status, 403);
  const purged = ctx.ok(await ctx.comm({ action: 'purge-expired' }, 'admin'), 'purge');
  assert.ok(purged.removed >= 1);
  assert.equal((await ctx.comm({ action: 'thread-detail', id: 'THR-old' }, 'admin')).status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM comm_messages WHERE thread_id='THR-old'").get().n, 0);
  assert.ok(ctx.ok(await ctx.comm({ action: 'overview' }, 'admin'), 'overview2').groups.length >= 1);
  // 群组删除权限（创建人）
  ctx.ok(await ctx.comm({ action: 'group-delete', id: group.id }), 'group delete');
  overview = ctx.ok(await ctx.comm({ action: 'overview' }), 'overview3');
  assert.ok(!overview.groups.some((item) => item.id === group.id));
});
