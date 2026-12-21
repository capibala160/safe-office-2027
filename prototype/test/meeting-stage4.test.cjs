'use strict';
// 智能会议中心第四阶段与边界补强（v0.83）：会议邀请/手机扫码签到/会议终端、视频会议信令、
// 离线转写适配器、云端 ASR 端点成功路径（本地桩）、WS63 设备联动（注入适配器）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const asrLocal = require('../src/meeting-asr-local.cjs');
const deviceModule = require('../src/meeting-device.cjs');

function cstToday() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }

function makeWav(seconds = 1, rate = 8000) {
  const data = Buffer.alloc(rate * seconds, 0x80);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

async function setup(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-s4-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'carol', role: '员工', displayName: '王芳', department: '法务部', salt, hash },
    { username: 'dave', role: '员工', displayName: '赵强', department: '市场部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), ...extra });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tokens = {};
  for (const [index, name] of ['alice', 'bob', 'carol', 'dave', 'admin'].entries()) {
    const response = await fetch(server.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.13.0.' + (index + 1) }, body: JSON.stringify({ username: name, password: 'password123' }) });
    assert.equal(response.status, 200);
    tokens[name] = String(response.headers.get('set-cookie')).split(';')[0];
  }
  const post = async (body, as = 'alice') => {
    const response = await fetch(server.url + '/api/meeting', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const join = async (query, body) => {
    if (body) {
      const response = await fetch(server.url + '/api/meeting/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...query, ...body }) });
      return { status: response.status, data: await response.json().catch(() => ({})) };
    }
    const qs = new URLSearchParams(query).toString();
    const response = await fetch(server.url + '/api/meeting/join?' + qs);
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  return { server, dir, tokens, post, join };
}

async function createLiveMeeting(post, extra = {}) {
  const created = await post({ action: 'create', title: '采购预算调整专题会', level: '内部', scheduledAt: cstToday(), agenda: '采购预算调整\n付款安排', participants: ['bob', 'carol'], ...extra });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.id;
  assert.equal((await post({ action: 'start', id })).status, 200);
  for (const user of ['alice', 'bob', 'carol']) assert.equal((await post({ action: 'consent-confirm', id }, user)).status, 200);
  return id;
}

async function uploadWav(post, meetingId) {
  const rec = (await post({ action: 'recording-start', meetingId, kind: 'audio', mime: 'audio/wav', name: '本地录音.wav' })).data.recording;
  const wav = makeWav(2, 8000);
  await post({ action: 'recording-chunk', recordingId: rec.id, seq: 0, data: wav.subarray(0, 1000).toString('base64') });
  await post({ action: 'recording-chunk', recordingId: rec.id, seq: 1, data: wav.subarray(1000).toString('base64') });
  const finished = await post({ action: 'recording-finish', recordingId: rec.id });
  assert.equal(finished.status, 200, JSON.stringify(finished.data));
  return rec.id;
}

test('会议邀请、手机扫码签到、会议终端与手机端任务提交', async (t) => {
  const { server, post, join } = await setup(t);
  const id = await createLiveMeeting(post);
  await post({ action: 'transcript-import', meetingId: id, text: '[00:00:05] 张伟：会议决定采购预算调整为80万元。\n[00:00:20] 张伟：由李娜负责在12月30日前提交付款申请，并跟进供应商确认。' });
  await post({ action: 'minutes-generate', meetingId: id });
  await post({ action: 'minutes-confirm', meetingId: id });
  const detail = (await post({ action: 'detail', id })).data;
  assert.ok(detail.join && detail.join.checkinQr.startsWith('data:image/'), '应生成签到二维码');
  assert.match(detail.join.checkinUrl, /\/meeting-join\.html\?checkin=/);
  assert.match(detail.join.terminalUrl, /\/meeting-terminal\.html\?key=/);
  assert.ok(detail.join.terminalQr.startsWith('data:image/'));
  assert.equal(detail.device.light.configured, false);
  assert.equal(detail.device.button.configured, false);
  const checkinToken = new URL(detail.join.checkinUrl, 'http://x').searchParams.get('checkin');
  const terminalToken = new URL(detail.join.terminalUrl, 'http://x').searchParams.get('key');
  const gen = await post({ action: 'invite-create', meetingId: id });
  assert.equal(gen.status, 200, JSON.stringify(gen.data));
  assert.equal(gen.data.created, 3, '发起人 + 两位参会人各生成一个邀请');
  const invites = gen.data.detail.join.invites;
  const bobInvite = invites.find((item) => item.username === 'bob');
  const aliceInvite = invites.find((item) => item.username === 'alice');
  assert.ok(bobInvite && aliceInvite);
  assert.match(bobInvite.url, /\/meeting-join\.html\?invite=/);
  assert.ok(bobInvite.qr.startsWith('data:image/'));
  // 重复生成不重复创建
  assert.equal((await post({ action: 'invite-create', meetingId: id })).data.created, 0);
  // 邀请令牌：无登录可访问，返回已确认纪要、本人任务
  const bobToken = new URL(bobInvite.url, 'http://x').searchParams.get('invite');
  const state = await join({ invite: bobToken });
  assert.equal(state.status, 200);
  assert.equal(state.data.mode, 'invite');
  assert.equal(state.data.participant.displayName, '李娜');
  assert.equal(state.data.meeting.title, '采购预算调整专题会');
  assert.equal(state.data.checkedIn, false);
  assert.ok(state.data.minutes && state.data.minutes.confirmed);
  assert.ok(state.data.minutes.text.includes('采购预算调整为80万元'));
  assert.equal(state.data.tasks.length, 1);
  assert.equal(state.data.tasks[0].assignee, 'bob');
  // 邀请签到
  const checked = await join({ invite: bobToken }, { action: 'checkin' });
  assert.equal(checked.status, 200);
  assert.equal(checked.data.state.checkedIn, true);
  assert.equal(checked.data.state.invite.status, 'accepted');
  assert.equal(checked.data.state.checkinCount, 1);
  // 手机端提交本人任务；非本人任务拒绝
  const taskId = state.data.tasks[0].id;
  const aliceToken = new URL(aliceInvite.url, 'http://x').searchParams.get('invite');
  const forbidden = await join({ invite: aliceToken }, { action: 'task-done', taskId });
  assert.equal(forbidden.status, 403);
  const done = await join({ invite: bobToken }, { action: 'task-done', taskId, note: '手机端已提交' });
  assert.equal(done.status, 200);
  assert.equal(done.data.state.tasks[0].status, '待复核');
  // 签到二维码（无需登录）：选择参会人 / 来宾签到
  const qrState = await join({ checkin: checkinToken });
  assert.equal(qrState.status, 200);
  assert.equal(qrState.data.mode, 'checkin');
  assert.ok(qrState.data.participants.some((item) => item.username === 'bob' && item.checked));
  assert.ok(qrState.data.participants.some((item) => item.username === 'carol' && !item.checked));
  assert.equal((await join({ checkin: checkinToken }, { action: 'checkin', username: 'dave' })).status, 400, '非参会人不能冒用名单');
  const carolCheck = await join({ checkin: checkinToken }, { action: 'checkin', username: 'carol' });
  assert.equal(carolCheck.status, 200);
  assert.equal(carolCheck.data.state.checkedCount, 2);
  const guest = await join({ checkin: checkinToken }, { action: 'checkin', name: '外部嘉宾陈总' });
  assert.equal(guest.status, 200);
  assert.equal(guest.data.state.checkedCount, 3);
  // 会议终端视图（无需登录）
  const terminal = await join({ key: terminalToken });
  assert.equal(terminal.status, 200);
  assert.equal(terminal.data.mode, 'terminal');
  assert.equal(terminal.data.meeting.title, '采购预算调整专题会');
  assert.ok(terminal.data.checkinQr.startsWith('data:image/'));
  assert.equal(terminal.data.checkinCount, 3);
  assert.equal(terminal.data.expectedCount, 3);
  assert.equal(terminal.data.minutes.confirmed, true);
  assert.ok(terminal.data.checkins.some((item) => item.name === '外部嘉宾陈总'));
  // 手机页面静态资源（无登录可访问）
  for (const page of ['/meeting-join.html', '/meeting-join.js', '/meeting-terminal.html', '/meeting-terminal.js', '/meeting-mobile.css']) {
    const response = await fetch(server.url + page);
    assert.equal(response.status, 200, page);
  }
  assert.equal((await join({ invite: 'invalid-token' })).status, 404);
  // 邀请撤销与过期
  const revoke = await post({ action: 'invite-revoke', id: bobInvite.id });
  assert.equal(revoke.status, 200);
  assert.equal((await join({ invite: bobToken })).status, 404, '撤销后的邀请不可用');
  server.service.store.db.prepare("UPDATE meeting_invites SET expires='2020-01-01T00:00:00.000Z' WHERE id=?").run(aliceInvite.id);
  assert.equal((await join({ invite: aliceToken })).status, 404, '过期邀请不可用');
  // 详情回显签到；归档导出包含签到
  const after = (await post({ action: 'detail', id })).data;
  assert.equal(after.checkins.length, 3);
  assert.equal((await post({ action: 'end', id })).status, 200);
  const archived = await post({ action: 'archive', meetingId: id });
  assert.equal(archived.status, 200);
  const exported = await post({ action: 'archive-export', meetingId: id, format: 'text' });
  assert.match(exported.data.content, /签到：/);
  assert.match(exported.data.content, /外部嘉宾陈总/);
  const auditKinds = server.service.audit.entries.map((entry) => entry.kind);
  assert.ok(auditKinds.includes('生成会议邀请'));
  assert.ok(auditKinds.includes('手机扫码签到'));
  assert.ok(auditKinds.includes('手机提交会议督办完成'));
});

test('视频会议信令：同意门禁、加入/轮询/转发信令、媒体状态与离开清理', async (t) => {
  const { server, post } = await setup(t);
  const created = await post({ action: 'create', title: '视频会议测试', level: '内部', scheduledAt: cstToday(), participants: ['bob'] });
  const id = created.data.id;
  // 未开始/未全部同意不能加入
  assert.equal((await post({ action: 'live-join', meetingId: id })).status, 400, '草稿状态不能加入');
  await post({ action: 'start', id });
  const denied = await post({ action: 'live-join', meetingId: id });
  assert.equal(denied.status, 409, '未完成告知同意不能加入');
  assert.match(denied.data.error.message, /告知同意/);
  await post({ action: 'consent-confirm', id }, 'alice');
  await post({ action: 'consent-confirm', id }, 'bob');
  // alice 与 bob 加入
  const a = await post({ action: 'live-join', meetingId: id }, 'alice');
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.peers.length, 0);
  const b = await post({ action: 'live-join', meetingId: id }, 'bob');
  assert.equal(b.status, 200);
  assert.equal(b.data.peers.length, 1);
  assert.equal(b.data.peers[0].username, 'alice');
  // 非参会人不能加入/轮询
  assert.equal((await post({ action: 'live-join', meetingId: id }, 'dave')).status, 403);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: b.data.peerId }, 'dave')).status, 403);
  // bob 向 alice 发 offer，alice 轮询收到；alice 回 answer，bob 收到
  const offer = await post({ action: 'live-signal', meetingId: id, peerId: b.data.peerId, to: a.data.peerId, kind: 'offer', payload: { type: 'offer', sdp: 'v=0-test' } }, 'bob');
  assert.equal(offer.status, 200);
  assert.equal(offer.data.delivered, true);
  const aPoll = await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice');
  assert.equal(aPoll.status, 200);
  assert.equal(aPoll.data.signals.length, 1);
  assert.equal(aPoll.data.signals[0].kind, 'offer');
  assert.equal(aPoll.data.signals[0].from, b.data.peerId);
  assert.equal(aPoll.data.signals[0].payload.sdp, 'v=0-test');
  assert.equal(aPoll.data.peers.length, 1);
  assert.equal(aPoll.data.peers[0].username, 'bob');
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.signals.length, 0, '已消费信令不重复返回');
  assert.equal((await post({ action: 'live-signal', meetingId: id, peerId: a.data.peerId, to: b.data.peerId, kind: 'answer', payload: { type: 'answer', sdp: 'v=0-answer' } }, 'alice')).status, 200);
  const bPoll = await post({ action: 'live-poll', meetingId: id, peerId: b.data.peerId }, 'bob');
  assert.equal(bPoll.data.signals[0].kind, 'answer');
  // 媒体状态（静音/关摄像头/共享屏幕）
  assert.equal((await post({ action: 'live-media', meetingId: id, peerId: b.data.peerId, mic: false, cam: false, screen: true }, 'bob')).status, 200);
  const aPoll2 = await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice');
  assert.deepEqual({ mic: aPoll2.data.peers[0].mic, cam: aPoll2.data.peers[0].cam, screen: aPoll2.data.peers[0].screen }, { mic: false, cam: false, screen: true });
  // 他人不能改 bob 的媒体状态或冒用其 peerId 发信令
  await post({ action: 'live-media', meetingId: id, peerId: b.data.peerId, mic: true, cam: true, screen: false }, 'alice');
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.peers[0].mic, false);
  assert.equal((await post({ action: 'live-signal', meetingId: id, peerId: b.data.peerId, to: a.data.peerId, kind: 'bye', payload: {} }, 'alice')).status, 400);
  // 信令校验
  assert.equal((await post({ action: 'live-signal', meetingId: id, peerId: a.data.peerId, to: b.data.peerId, kind: 'evil', payload: {} }, 'alice')).status, 400);
  assert.equal((await post({ action: 'live-signal', meetingId: id, peerId: a.data.peerId, to: b.data.peerId, kind: 'offer', payload: { sdp: 'x'.repeat(72000) } }, 'alice')).status, 400);
  // 轮询过期清理：bob last_seen 60 秒前
  server.service.store.db.prepare('UPDATE meeting_live_peers SET last_seen=? WHERE peer_id=?').run(new Date(Date.now() - 60000).toISOString(), b.data.peerId);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.peers.length, 0);
  // 重新加入并离开
  const bobAgain = await post({ action: 'live-join', meetingId: id }, 'bob');
  assert.equal(bobAgain.status, 200);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.peers.length, 1);
  assert.equal((await post({ action: 'live-leave', meetingId: id, peerId: bobAgain.data.peerId }, 'bob')).status, 200);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.peers.length, 0);
  // 同一账号重复加入替换旧 peer
  const bobSecond = await post({ action: 'live-join', meetingId: id }, 'bob');
  const bobThird = await post({ action: 'live-join', meetingId: id }, 'bob');
  assert.notEqual(bobSecond.data.peerId, bobThird.data.peerId);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: bobSecond.data.peerId }, 'bob')).data.gone, true);
  // 结束会议清理在线 peer
  assert.equal((await post({ action: 'end', id })).status, 200);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: bobThird.data.peerId }, 'bob')).data.gone, true);
  assert.equal((await post({ action: 'live-poll', meetingId: id, peerId: a.data.peerId }, 'alice')).data.gone, true);
});

test('离线转写适配器：SRT/VTT/JSON/文本解析与命令调用', () => {
  const json = asrLocal.parseOfflineAsr(JSON.stringify({ segments: [{ start: 1.25, end: 3, text: '张伟：第一句' }, { startMs: 4000, endMs: 5200, speaker: '李娜', text: '第二句' }] }));
  assert.equal(json.length, 2);
  assert.equal(json[0].startMs, 1250); assert.equal(json[0].endMs, 3000); assert.equal(json[0].speaker, '张伟'); assert.equal(json[0].text, '第一句'); assert.equal(json[0].source, 'asr-local');
  assert.equal(json[1].startMs, 4000); assert.equal(json[1].speaker, '李娜');
  const srt = asrLocal.parseOfflineAsr('1\n00:00:01,500 --> 00:00:04,000\n[王芳] 请核对合同。\n\n2\n00:00:05,000 --> 00:00:07,200\n李娜: 已核对。\n');
  assert.equal(srt.length, 2);
  assert.equal(srt[0].startMs, 1500); assert.equal(srt[0].endMs, 4000); assert.equal(srt[0].speaker, '王芳'); assert.equal(srt[0].text, '请核对合同。');
  assert.equal(srt[1].speaker, '李娜'); assert.equal(srt[1].startMs, 5000);
  const vtt = asrLocal.parseOfflineAsr('WEBVTT\n\n00:01.000 --> 00:03.000\n同意按80万元执行。\n');
  assert.equal(vtt.length, 1); assert.equal(vtt[0].startMs, 1000); assert.equal(vtt[0].speaker, '发言人1');
  const plain = asrLocal.parseOfflineAsr('[00:05] 张伟：预算由50万元调整为80万元。');
  assert.equal(plain[0].startMs, 5000); assert.equal(plain[0].speaker, '张伟');
  assert.equal(asrLocal.parseClockMs('01:02:03,450'), 3723450);
  // 使用真实子进程夹具调用
  const fixture = path.join(__dirname, '..', 'scripts', 'fixtures', 'fake-meeting-asr.cjs');
  const offline = asrLocal.createOfflineAsr({ cmd: process.execPath, argsTemplate: `"${fixture}" {input} {output}`, language: 'zh' });
  const result = offline.transcribeBuffer(makeWav(1, 8000), 'wav');
  assert.equal(result.segments.length, 3);
  assert.equal(result.segments[0].startMs, 1500);
  assert.equal(result.segments[0].speaker, '张伟');
  assert.equal(result.segments[2].speaker, '王芳');
  assert.match(result.engine, /^local-cli:/);
  assert.equal(asrLocal.createOfflineAsrFromEnv({}), null);
  assert.equal(asrLocal.createOfflineAsrFromEnv({ SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD: 'whisper-cli' }).command, 'whisper-cli');
});

test('离线转写 HTTP 路径（含机密会议）与转写来源标注', async (t) => {
  const fixture = path.join(__dirname, '..', 'scripts', 'fixtures', 'fake-meeting-asr.cjs');
  const saved = { cmd: process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD, args: process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS };
  process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD = process.execPath;
  process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS = `"${fixture}" {input} {output}`;
  t.after(() => {
    if (saved.cmd === undefined) delete process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD; else process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD = saved.cmd;
    if (saved.args === undefined) delete process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS; else process.env.SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS = saved.args;
  });
  const { server, post } = await setup(t);
  const id = await createLiveMeeting(post);
  const detail0 = (await post({ action: 'detail', id })).data;
  assert.equal(detail0.asr.offlineConfigured, true);
  const recId = await uploadWav(post, id);
  const result = await post({ action: 'transcribe', recordingId: recId, mode: 'offline' });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.mode, 'offline');
  assert.equal(result.data.segments, 3);
  const after = (await post({ action: 'detail', id })).data;
  const localSegs = after.transcript.filter((seg) => seg.source === 'asr-local');
  assert.equal(localSegs.length, 3);
  assert.equal(localSegs[0].startMs, 1500);
  assert.equal(localSegs[0].speaker, '张伟');
  assert.match(localSegs[0].text, /采购预算调整为80万元/);
  assert.ok(server.service.audit.entries.some((entry) => entry.kind === '会议离线转写'));
  // 机密会议：云端转写仍被禁止，离线转写允许
  const secret = await post({ action: 'create', title: '机密会议', level: '机密', scheduledAt: cstToday(), participants: ['bob'] });
  const secretId = secret.data.id;
  await post({ action: 'start', id: secretId });
  await post({ action: 'consent-confirm', id: secretId });
  await post({ action: 'consent-confirm', id: secretId }, 'bob');
  const secretRec = await uploadWav(post, secretId);
  assert.equal((await post({ action: 'transcribe', recordingId: secretRec, mode: 'cloud' })).status, 403);
  const offlineSecret = await post({ action: 'transcribe', recordingId: secretRec, mode: 'offline' });
  assert.equal(offlineSecret.status, 200);
  assert.equal(offlineSecret.data.segments, 3);
});

test('云端转写成功路径（本地桩端点验证请求与结果入库）', async (t) => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ action: req.headers['x-tc-action'], auth: req.headers.authorization || '', timestamp: req.headers['x-tc-timestamp'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Response: { Result: '会议决定采购预算调整为八十万元。', RequestId: 'stub-request-001' } }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const port = stub.address().port;
  const saved = { asr: process.env.SAFE_OFFICE_ASR, id: process.env.TENCENT_ASR_SECRET_ID, key: process.env.TENCENT_ASR_SECRET_KEY, endpoint: process.env.SAFE_OFFICE_ASR_ENDPOINT };
  process.env.SAFE_OFFICE_ASR = '1';
  process.env.TENCENT_ASR_SECRET_ID = 'AKIDSTUBTEST';
  process.env.TENCENT_ASR_SECRET_KEY = 'stub-secret-key';
  process.env.SAFE_OFFICE_ASR_ENDPOINT = `http://127.0.0.1:${port}/stub`;
  t.after(() => {
    stub.close();
    if (saved.asr === undefined) delete process.env.SAFE_OFFICE_ASR; else process.env.SAFE_OFFICE_ASR = saved.asr;
    if (saved.id === undefined) delete process.env.TENCENT_ASR_SECRET_ID; else process.env.TENCENT_ASR_SECRET_ID = saved.id;
    if (saved.key === undefined) delete process.env.TENCENT_ASR_SECRET_KEY; else process.env.TENCENT_ASR_SECRET_KEY = saved.key;
    if (saved.endpoint === undefined) delete process.env.SAFE_OFFICE_ASR_ENDPOINT; else process.env.SAFE_OFFICE_ASR_ENDPOINT = saved.endpoint;
  });
  const { server, post } = await setup(t);
  const id = await createLiveMeeting(post);
  const detail0 = (await post({ action: 'detail', id })).data;
  assert.equal(detail0.asr.configured, true);
  const recId = await uploadWav(post, id);
  const result = await post({ action: 'transcribe', recordingId: recId, mode: 'cloud' });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.mode, 'cloud');
  assert.equal(result.data.text, '会议决定采购预算调整为八十万元。');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'SentenceRecognition');
  assert.match(seen[0].auth, /^TC3-HMAC-SHA256 Credential=AKIDSTUBTEST\//);
  const payload = JSON.parse(seen[0].body);
  assert.equal(payload.EngSerViceType, '16k_zh');
  assert.equal(payload.VoiceFormat, 'wav');
  assert.equal(payload.DataLen, 16044);
  const detail = (await post({ action: 'detail', id })).data;
  const cloudSeg = detail.transcript.find((seg) => seg.source === 'asr');
  assert.ok(cloudSeg && cloudSeg.text.includes('八十万元'));
  assert.ok(server.service.audit.entries.some((entry) => entry.kind === '会议云端转写'));
});

test('会议室设备联动：录制状态驱动指示灯、手动开关、WS63 实体按键与失败不阻断', async (t) => {
  const lightCalls = [];
  const buttonCalls = [];
  let lightOk = true;
  const fakeDevice = {
    describe: () => ({ light: { configured: true, port: 'COM11', device: 'ws63-A', pin: 13, error: '' }, button: { configured: true, port: 'COM12', device: 'ws63-B', ttlSec: 30, error: '' } }),
    setLight: async (on) => { lightCalls.push(on); return lightOk ? { ok: true, on, pin: 13, level: on ? 1 : 0 } : { ok: false, configured: true, on, error: 'COM11 Access denied' }; },
    pressButton: async (purpose) => {
      buttonCalls.push(purpose);
      return purpose === 'stop'
        ? { approved: false, configured: true, summary: 'REC STOP', purpose, method: '用户在板端取消' }
        : { approved: true, configured: true, summary: 'REC ' + purpose.toUpperCase(), purpose, method: 'WS63 真板（SFC1）', proof: { confirmationId: 'ws63-test' } };
    },
    close: async () => {},
  };
  const { server, post } = await setup(t, { meetingDevice: fakeDevice });
  const created = await post({ action: 'create', title: '设备联动测试', level: '内部', scheduledAt: cstToday(), participants: [] });
  const id = created.data.id;
  const detail0 = (await post({ action: 'detail', id })).data;
  assert.equal(detail0.device.light.configured, true);
  assert.equal(detail0.device.button.port, 'COM12');
  assert.equal((await post({ action: 'start', id })).status, 200);
  await post({ action: 'consent-confirm', id });
  // 实体按键 start 批准（返回结果）
  const btnStart = await post({ action: 'device-button', meetingId: id, purpose: 'start' });
  assert.equal(btnStart.status, 200);
  assert.equal(btnStart.data.result.approved, true);
  assert.equal(btnStart.data.result.summary, 'REC START');
  // 录制开始 → 指示灯亮；暂停 → 灭；继续 → 亮；结束 → 灭
  const rec = (await post({ action: 'recording-start', meetingId: id, kind: 'audio', mime: 'audio/webm', name: '设备联动录音.webm' })).data.recording;
  assert.deepEqual(lightCalls, [true]);
  const chunk = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 1)]);
  await post({ action: 'recording-chunk', recordingId: rec.id, seq: 0, data: chunk.toString('base64') });
  assert.equal((await post({ action: 'recording-pause', recordingId: rec.id })).status, 200);
  assert.deepEqual(lightCalls, [true, false]);
  assert.equal((await post({ action: 'recording-resume', recordingId: rec.id })).status, 200);
  assert.deepEqual(lightCalls, [true, false, true]);
  assert.equal((await post({ action: 'recording-finish', recordingId: rec.id })).status, 200);
  assert.deepEqual(lightCalls, [true, false, true, false]);
  // 手动开关指示灯
  const manual = await post({ action: 'device-light', meetingId: id, on: true });
  assert.equal(manual.status, 200);
  assert.equal(manual.data.result.pin, 13);
  assert.equal((await post({ action: 'device-light', meetingId: id, on: false })).status, 200);
  assert.deepEqual(lightCalls.slice(-2), [true, false]);
  // 实体按键：pause/resume/stop（stop 被板端取消）
  assert.equal((await post({ action: 'device-button', meetingId: id, purpose: 'pause' })).data.result.approved, true);
  assert.equal((await post({ action: 'device-button', meetingId: id, purpose: 'resume' })).data.result.approved, true);
  const stop = await post({ action: 'device-button', meetingId: id, purpose: 'stop' });
  assert.equal(stop.status, 200);
  assert.equal(stop.data.result.approved, false);
  assert.match(stop.data.result.method, /板端取消/);
  assert.equal((await post({ action: 'device-button', meetingId: id, purpose: 'evil' })).status, 400);
  assert.equal((await post({ action: 'device-button', meetingId: id, purpose: 'start' }, 'dave')).status, 403, '非发起人不能触发实体按键');
  // 指示灯失败：手动开关返回 502 并写审计；自动联动失败不阻断录制
  lightOk = false;
  assert.equal((await post({ action: 'device-light', meetingId: id, on: true })).status, 502);
  const rec2 = (await post({ action: 'recording-start', meetingId: id, kind: 'audio', mime: 'audio/webm' })).data.recording;
  await post({ action: 'recording-chunk', recordingId: rec2.id, seq: 0, data: chunk.toString('base64') });
  assert.equal((await post({ action: 'recording-finish', recordingId: rec2.id })).status, 200, '设备失败不应阻断录制保存');
  const events = (await post({ action: 'detail', id })).data.events.map((event) => event.action + ' ' + event.note);
  assert.ok(events.some((line) => line.includes('设备联动') && line.includes('失败')));
  const auditKinds = server.service.audit.entries.map((entry) => entry.kind);
  assert.ok(auditKinds.includes('会议室设备联动'));
  assert.ok(auditKinds.includes('会议室实体按键'));
  assert.ok(buttonCalls.includes('start') && buttonCalls.includes('stop'));
});

test('设备适配器构造：默认未配置、环境变量装配指示灯映射与实体按键占位', async () => {
  const none = deviceModule.createMeetingDeviceFromEnv({});
  assert.equal(none.describe().light.configured, false);
  assert.equal(none.describe().button.configured, false);
  const lightResult = await none.setLight(true);
  assert.equal(lightResult.ok, false);
  assert.equal(lightResult.configured, false);
  const denied = await none.pressButton('start');
  assert.equal(denied.approved, false);
  assert.equal(denied.configured, false);
  await assert.rejects(() => none.pressButton('evil'), /用途无效/);
  // 环境变量装配：注入假 key/执行器/传输工厂
  const captured = {};
  const env = {
    SAFE_OFFICE_MEETING_LIGHT_PORT: 'COM11', SAFE_OFFICE_MEETING_LIGHT_DEVICE: 'ws63-A', SAFE_OFFICE_MEETING_LIGHT_PIN: '12',
    SAFE_OFFICE_MEETING_BUTTON_PORT: 'COM12', SAFE_OFFICE_MEETING_BUTTON_DEVICE: 'ws63-B', SAFE_OFFICE_MEETING_BUTTON_TTL_SEC: '20',
  };
  const device = deviceModule.createMeetingDeviceFromEnv(env, {
    keyResolver: (label) => { captured['key_' + label] = Buffer.alloc(32, label.endsWith('A') ? 1 : 2); return captured['key_' + label]; },
    actuatorFactory: (options) => {
      captured.lightOptions = options;
      return { actuate: async ({ device: dev, op }) => { captured.lastOp = [dev, op]; const target = options.map(dev, op); return { status: 0, pin: target.pin, level: target.level, at: '2026-12-21T00:00:00.000Z' }; } };
    },
    transportFactoryBuilder: (port) => ({ port, close: async () => {} }),
  });
  const info = device.describe();
  assert.equal(info.light.configured, true);
  assert.equal(info.light.pin, 12);
  assert.equal(info.light.port, 'COM11');
  assert.equal(info.button.configured, true);
  assert.equal(info.button.ttlSec, 20);
  assert.equal(info.button.device, 'ws63-B');
  assert.equal(captured.lightOptions.portPath, 'COM11');
  const on = await device.setLight(true);
  assert.equal(on.ok, true);
  assert.equal(on.pin, 12);
  assert.equal(on.level, 1);
  await device.setLight(false);
  assert.deepEqual(captured.lastOp, ['ws63-A', 'off']);
  assert.equal(captured.lightOptions.map('ws63-A', 'on').level, 1);
  assert.equal(captured.lightOptions.map('ws63-A', 'off').level, 0);
  assert.equal(captured.lightOptions.map('ws63-A', 'other'), null);
  await device.close();
  // 密钥解析失败时记录到 describe.error，不抛启动错误
  const broken = deviceModule.createMeetingDeviceFromEnv(env, { keyResolver: () => { throw new Error('缺少密钥'); } });
  assert.equal(broken.describe().light.configured, false);
  assert.match(broken.describe().light.error, /配置失败/);
});
