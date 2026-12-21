'use strict';
// 智能监控中心（v0.84）测试：区域/授权、录像加密与 Range、AI 检测适配器、告警整改闭环、
// WS63 声光报警联动、传感器与门禁令牌上报、调度（离线/存储/门长开/巡检/催办/清理）、
// 智能巡检、对话式查询、会议室监控、监控终端、三维场景标记与知识图谱。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OM = require('../public/office-monitor.js');
const monitorCenter = require('../src/monitor-center.cjs');
const detectorModule = require('../src/monitor-detector.cjs');
const deviceModule = require('../src/monitor-device.cjs');
const knowledgeGraph = require('../src/knowledge-graph.cjs');

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG = Buffer.concat([PNG_HEAD, Buffer.alloc(96, 5)]);
const PNG_DATA = 'data:image/png;base64,' + PNG.toString('base64');
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

function cstToday() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }
function shiftToday(days) { return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10); }

function fakeDevice(calls = [], opts = {}) {
  return {
    describe: () => ({ alarm: { configured: true, port: 'COM9', device: 'ws63-A', pin: 12, error: '' } }),
    setAlarm: async (on) => { calls.push(on); if (opts.fail) return { ok: false, configured: true, on, error: opts.fail }; return { ok: true, configured: true, on, pin: 12, level: on ? 1 : 0 }; },
    close: async () => {},
  };
}

function fakeDetector(impl) {
  const calls = [];
  return {
    calls,
    describe: () => ({ kind: 'fake', engine: 'fake-yolo', threshold: 0.6 }),
    analyze: async (input) => {
      calls.push(input);
      if (impl) return impl(input);
      return { engine: 'fake-yolo', detections: [{ type: '烟火', level: '紧急', confidence: 0.92, bbox: [0.1, 0.2, 0.2, 0.2], description: '检测到明火' }] };
    },
  };
}

async function setup(t, options = {}) {
  const dir = options.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-center-'));
  const { salt, hash } = hashPassword('password123');
  const users = [
    ['admin', '管理员', '管理员', '管理部'], ['guard', '设备助手', '值守员', '安保部'], ['auditor', '审计员', '审计员', '审计部'],
    ['alice', '员工', '张伟', '行政部'], ['bob', '员工', '李娜', '财务部'], ['guest', '访客', '访客', ''],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash }));
  const auth = new AuthService({ users: users.concat(options.extraUsers || []) });
  const pushNotify = options.pushNotify || (async () => true);
  const emailNotify = options.emailNotify === undefined ? null : options.emailNotify;
  const server = await startServer({
    port: 0, auth, storeFile: path.join(dir, 'operations.db'),
    monitorDetector: options.detector === undefined ? null : options.detector,
    monitorDevice: options.device === undefined ? fakeDevice() : options.device,
    monitorNotifier: { pushNotify, emailNotify },
  });
  t.after(async () => { await server.close(); if (!options.dir) fs.rmSync(dir, { recursive: true, force: true }); });
  const tokens = {};
  for (const name of ['admin', 'guard', 'auditor', 'alice', 'bob', 'guest']) {
    const session = auth.login(name, 'password123');
    assert.ok(session, 'login ' + name);
    tokens[name] = 'sfc_session=' + encodeURIComponent(session.token);
  }
  const post = async (body, as = 'admin') => {
    const response = await fetch(server.url + '/api/monitor', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const ingest = async (body) => {
    const response = await fetch(server.url + '/api/monitor/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const terminal = async (key, body) => {
    if (body) {
      const response = await fetch(server.url + '/api/monitor/terminal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, ...body }) });
      return { status: response.status, data: await response.json().catch(() => ({})) };
    }
    const response = await fetch(server.url + '/api/monitor/terminal?key=' + encodeURIComponent(key));
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const audit = async (kind) => {
    const response = await fetch(server.url + '/api/audit?limit=500&kind=' + encodeURIComponent(kind), { headers: { Cookie: tokens.admin } });
    const data = await response.json();
    return data.items || [];
  };
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 300)); assert.equal(res.data.ok, true, label); return res.data; };
  return { server, dir, tokens, post, ingest, terminal, audit, ok, auth };
}

async function createZoneCamera(ctx, extra = {}) {
  const zone = ctx.ok(await ctx.post({ action: 'zone-save', name: extra.zoneName || '机房', kind: extra.zoneKind || '机房', ...(extra.zone || {}) }));
  const cam = ctx.ok(await ctx.post({ action: 'camera-save', name: extra.cameraName || '机房入口', zoneId: zone.id, protocol: 'browser', ...(extra.camera || {}) }));
  return { zoneId: zone.id, cameraId: cam.id, cameraToken: cam.camera.token };
}

test('共享纯函数：类型归一化、检测过滤、传感器阈值、制度匹配与查询意图', () => {
  assert.equal(OM.normalizeType('fire'), '烟火');
  assert.equal(OM.normalizeType('消防通道占用'), '通道堵塞');
  assert.equal(OM.normalizeType('loitering'), '异常滞留');
  assert.equal(OM.normalizeLevel('烟火'), '紧急');
  assert.equal(OM.normalizeType('不认识的类型'), '其他');
  const dets = OM.normalizeDetections({ detections: [
    { label: 'fire', confidence: 0.93, bbox: [0.1, 0.2, 0.3, 0.4] },
    { label: 'smoke', score: 0.4 },
    { type: 'blocked', confidence: 0.8, box: { x: 0.3, y: 0.4, w: 0.2, h: 0.1 } },
  ] }, { threshold: 0.6 });
  assert.equal(dets.length, 2);
  assert.equal(dets[0].type, '烟火');
  assert.equal(dets[1].type, '通道堵塞');
  assert.deepEqual(dets[1].bbox, [0.3, 0.4, 0.2, 0.1]);
  assert.equal(OM.sensorStatus({ type: '温度', min: 0, max: 35 }, 20), '正常');
  assert.equal(OM.sensorStatus({ type: '温度', min: 0, max: 35 }, 36), '告警');
  assert.equal(OM.sensorStatus({ type: '水浸', min: 0, max: 0 }, 1), '告警');
  assert.equal(OM.sensorAlarmLevel('水浸', 1, 0), '紧急');
  assert.equal(OM.sensorAlarmLevel('烟雾', 120, 100), '严重');
  const hits = OM.matchStandards({ type: '通道堵塞', title: '消防通道被占用' }, [
    { id: 'S1', title: '消防通道管理办法', text: '禁止占用、堵塞消防通道和疏散通道。' },
    { id: 'S2', title: '会议室使用规定', text: '会议室内禁止吸烟。' },
  ], 3);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'S1');
  assert.ok(hits[0].matched.includes('消防通道'));
  assert.equal(OM.parseQuery('今天有哪些异常事件？', { zones: [] }).intent, 'events');
  assert.equal(OM.parseQuery('今天有哪些异常事件？', { zones: [] }).timeScope, 'today');
  assert.equal(OM.parseQuery('哪些摄像头已经离线？', { zones: [] }).intent, 'offline');
  assert.equal(OM.parseQuery('哪些安全隐患尚未整改？', { zones: [] }).intent, 'unresolved');
  const q = OM.parseQuery('昨晚机房有没有发生告警？', { zones: [{ name: '机房' }] });
  assert.equal(q.timeScope, 'lastNight');
  assert.deepEqual(q.zoneNames, ['机房']);
  const range = OM.timeScopeRange('lastNight', '2026-12-21');
  assert.equal(range.from, new Date('2026-12-20T18:00:00.000+08:00').toISOString());
  assert.equal(range.to, new Date('2026-12-21T06:00:00.000+08:00').toISOString());
  assert.equal(OM.formatBytes(2048), '2.0 KB');
});

test('区域/摄像头接入与按区域分别授权（实时查看/历史回放/录像下载），越小权限被拒绝', async (t) => {
  const ctx = await setup(t);
  const zoneA = ctx.ok(await ctx.post({ action: 'zone-save', name: '机房', kind: '机房', retentionDays: 15 }));
  ctx.ok(await ctx.post({ action: 'zone-save', name: '会议室', kind: '会议室', sceneZone: '会议室' }));
  const cam = ctx.ok(await ctx.post({ action: 'camera-save', name: '机房入口', zoneId: zoneA.id, protocol: 'browser', privacyMasks: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.2 }] }));
  assert.ok(cam.camera.token);
  assert.equal(cam.camera.privacyMasks.length, 1);
  // 员工未授权：看不到任何区域/摄像头/事件
  let aliceView = ctx.ok(await ctx.post({ action: 'overview' }, 'alice'));
  assert.equal(aliceView.zones.length, 0);
  assert.equal(aliceView.cameras.length, 0);
  assert.equal(ctx.ok(await ctx.post({ action: 'event-list' }, 'alice')).items.length, 0);
  // 访客禁止；审计员只读；设备助手可管设备但不能授权
  assert.equal((await ctx.post({ action: 'overview' }, 'guest')).status, 403);
  assert.equal((await ctx.post({ action: 'zone-save', name: 'x' }, 'auditor')).status, 403);
  assert.equal(ctx.ok(await ctx.post({ action: 'overview' }, 'auditor')).zones.length, 2);
  assert.equal((await ctx.post({ action: 'grant-set', zoneId: zoneA.id, subjectType: 'user', subject: 'alice', live: true }, 'guard')).status, 403);
  assert.equal(ctx.ok(await ctx.post({ action: 'overview' }, 'guard')).cameras.length, 1);
  // 仅实时查看
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId: zoneA.id, subjectType: 'user', subject: 'alice', live: true }));
  aliceView = ctx.ok(await ctx.post({ action: 'overview' }, 'alice'));
  assert.equal(aliceView.zones.length, 1);
  assert.deepEqual(aliceView.cameras[0].caps, { live: true, playback: false, download: false });
  assert.equal(aliceView.cameras[0].token, '');
  // 生成一条录像
  const rec = ctx.ok(await ctx.post({ action: 'record-start', cameraId: cam.id, mime: 'video/webm' }));
  ctx.ok(await ctx.post({ action: 'record-chunk', recordingId: rec.recording.id, seq: 0, data: Buffer.concat([WEBM_MAGIC, Buffer.from('hello-video')]).toString('base64') }));
  const finished = ctx.ok(await ctx.post({ action: 'record-finish', recordingId: rec.recording.id, durationMs: 2000 }));
  const recId = finished.recording.id;
  // 无回放授权：列表可见但没有播放/下载权限，媒体接口 403
  let list = ctx.ok(await ctx.post({ action: 'record-list' }, 'alice'));
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].canPlay, false);
  assert.equal(list.items[0].canDownload, false);
  let media = await fetch(ctx.server.url + '/api/monitor/media/recording/' + recId, { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(media.status, 403);
  // 仅回放授权：可回放，下载 403
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId: zoneA.id, subjectType: 'user', subject: 'alice', playback: true }));
  media = await fetch(ctx.server.url + '/api/monitor/media/recording/' + recId, { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(media.status, 200);
  assert.equal(Buffer.from(await media.arrayBuffer()).subarray(0, 4).toString('latin1'), '\u001aE\u00df\u00a3');
  media = await fetch(ctx.server.url + '/api/monitor/media/recording/' + recId + '?download=1', { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(media.status, 403);
  // 增加下载授权：下载成功且带 attachment
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId: zoneA.id, subjectType: 'user', subject: 'alice', download: true }));
  media = await fetch(ctx.server.url + '/api/monitor/media/recording/' + recId + '?download=1', { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(media.status, 200);
  assert.match(String(media.headers.get('content-disposition')), /^attachment;/);
  assert.ok((await ctx.audit('回放监控录像')).length >= 1);
  assert.ok((await ctx.audit('下载监控录像')).length >= 1);
  // 撤销授权后立即失效
  ctx.ok(await ctx.post({ action: 'grant-revoke', zoneId: zoneA.id, subjectType: 'user', subject: 'alice' }));
  media = await fetch(ctx.server.url + '/api/monitor/media/recording/' + recId, { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(media.status, 403);
  // 录制参数校验
  assert.equal((await ctx.post({ action: 'camera-save', name: 'bad', zoneId: zoneA.id, streamUrl: 'ftp://x' })).status, 400);
  assert.equal((await ctx.post({ action: 'zone-save', name: '临时', kind: '机房' })).status, 200);
  assert.equal((await ctx.post({ action: 'zone-delete', id: zoneA.id })).status, 409); // 区域下仍有摄像头/录像
});

test('录像分片加密落盘、Range 回放与到期清理', async (t) => {
  const ctx = await setup(t);
  const { cameraId, zoneId } = await createZoneCamera(ctx, { zone: { retentionDays: 30 } });
  const marker = 'PLAINTEXT-RECORDING-MARKER-' + Date.now();
  const rec = ctx.ok(await ctx.post({ action: 'record-start', cameraId, kind: 'manual', mime: 'video/webm' }));
  ctx.ok(await ctx.post({ action: 'record-chunk', recordingId: rec.recording.id, seq: 0, data: Buffer.concat([WEBM_MAGIC, Buffer.from(marker)]).toString('base64') }));
  ctx.ok(await ctx.post({ action: 'record-chunk', recordingId: rec.recording.id, seq: 1, data: Buffer.concat([Buffer.from(marker), Buffer.alloc(64, 9)]).toString('base64') }));
  assert.equal((await ctx.post({ action: 'record-start', cameraId })).status, 409, '同摄像头已有进行中录像');
  const finished = ctx.ok(await ctx.post({ action: 'record-finish', recordingId: rec.recording.id, durationMs: 3500 }));
  assert.equal(finished.recording.status, 'ready');
  assert.ok(finished.recording.size > marker.length * 2);
  // 磁盘上的监控媒体库不包含明文
  const raw = fs.readFileSync(path.join(ctx.dir, 'monitor-media.db'));
  assert.equal(raw.includes(Buffer.from(marker)), false, '录像内容应加密落盘');
  // Range 回放
  const ranged = await fetch(ctx.server.url + '/api/monitor/media/recording/' + finished.recording.id, { headers: { Cookie: ctx.tokens.admin, Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 0-3/' + finished.recording.size);
  assert.equal(Buffer.from(await ranged.arrayBuffer()).subarray(0, 4).toString('latin1'), '\u001aE\u00df\u00a3');
  const badRange = await fetch(ctx.server.url + '/api/monitor/media/recording/' + finished.recording.id, { headers: { Cookie: ctx.tokens.admin, Range: 'bytes=999999-' } });
  assert.equal(badRange.status, 416);
  // 到期清理：把录像与事件时间改到 40 天前，执行清理
  const db = ctx.server.service.store.db;
  db.prepare("UPDATE monitor_recordings SET started_at=? WHERE id=?").run(new Date(Date.now() - 40 * 86400000).toISOString(), finished.recording.id);
  const ev = ctx.ok(await ctx.post({ action: 'event-create', zoneId, type: '异常滞留', title: '滞留事件', snapshot: PNG_DATA }));
  db.prepare('UPDATE monitor_events SET occurred_at=? WHERE id=?').run(new Date(Date.now() - 40 * 86400000).toISOString(), ev.event.id);
  const purged = ctx.ok(await ctx.post({ action: 'purge-expired' }));
  assert.ok(purged.purged >= 2);
  assert.equal((await ctx.post({ action: 'event-detail', id: ev.event.id })).status, 404);
  const list = ctx.ok(await ctx.post({ action: 'record-list' }));
  assert.equal(list.items.length, 0);
  assert.ok((await ctx.audit('监控到期清理')).length >= 1);
});

test('AI 帧检测（注入检测器）：生成事件与加密抓拍、冷却去重与抓拍权限', async (t) => {
  const detector = fakeDetector();
  const pushCalls = [];
  const emailCalls = [];
  const ctx = await setup(t, {
    detector,
    pushNotify: async (actors) => { pushCalls.push(actors); return true; },
    emailNotify: async (input) => { emailCalls.push(input.event.id); return { ok: true, target: 'security@example.com', message: '已发送' }; },
  });
  const { zoneId, cameraId } = await createZoneCamera(ctx);
  // 未配置检测器时在另一个实例上验证 409 —— 这里先验证正常路径
  const res = ctx.ok(await ctx.post({ action: 'analyze-frame', cameraId, image: PNG_DATA }));
  assert.equal(res.detections.length, 1);
  assert.equal(res.detections[0].type, '烟火');
  assert.equal(res.events.length, 1);
  assert.equal(detector.calls.length, 1);
  assert.equal(detector.calls[0].cameraId, cameraId);
  const detail = ctx.ok(await ctx.post({ action: 'event-detail', id: res.events[0] })).event;
  assert.equal(detail.type, '烟火');
  assert.equal(detail.level, '紧急');
  assert.equal(detail.source, 'ai-detector');
  assert.equal(detail.status, '待确认');
  assert.equal(detail.hasSnapshot, true);
  assert.equal(detail.permissions.canConfirm, true);
  // 冷却期内再次检测：不重复建事件
  const again = ctx.ok(await ctx.post({ action: 'analyze-frame', cameraId, image: PNG_DATA }));
  assert.equal(again.events.length, 0);
  assert.equal(again.duplicates.length, 1);
  // 抓拍权限：员工未授权 → 403；授予实时查看后可看；下载需 download 授权
  let hit = await fetch(ctx.server.url + '/api/monitor/media/snapshot/' + detail.id, { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(hit.status, 403);
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId, subjectType: 'user', subject: 'alice', live: true }));
  hit = await fetch(ctx.server.url + '/api/monitor/media/snapshot/' + detail.id, { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('content-type'), 'image/png');
  hit = await fetch(ctx.server.url + '/api/monitor/media/snapshot/' + detail.id + '?download=1', { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(hit.status, 403);
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId, subjectType: 'user', subject: 'alice', live: true, download: true }));
  hit = await fetch(ctx.server.url + '/api/monitor/media/snapshot/' + detail.id + '?download=1', { headers: { Cookie: ctx.tokens.alice } });
  assert.equal(hit.status, 200);
  assert.match(String(hit.headers.get('content-disposition')), /^attachment;/);
  assert.ok((await ctx.audit('查看监控抓拍')).length >= 1);
  assert.ok((await ctx.audit('下载监控抓拍')).length >= 1);
  // 通知记录：网页 + 推送 + 邮件；值班人为管理员与设备助手；邮件通知器收到事件
  assert.ok(pushCalls.length >= 1);
  assert.ok(pushCalls[0].includes('admin') && pushCalls[0].includes('guard'));
  assert.deepEqual(emailCalls, [detail.id]);
  assert.ok(detail.notices.some((n) => n.kind === 'web' && n.ok));
  assert.ok(detail.notices.some((n) => n.kind === 'push'));
  assert.ok(detail.notices.some((n) => n.kind === 'email' && n.ok));
  // 无效抓拍被拒
  assert.equal((await ctx.post({ action: 'analyze-frame', cameraId, image: 'data:image/png;base64,AAAA' })).status, 400);
  // 未配置检测器 → 409
  const ctx2 = await setup(t);
  const z2 = await createZoneCamera(ctx2);
  const none = await ctx2.post({ action: 'analyze-frame', cameraId: z2.cameraId, image: PNG_DATA });
  assert.equal(none.status, 409);
});

test('检测适配器：本机命令夹具与 HTTP 服务桩', async (t) => {
  const fixture = path.join(__dirname, '..', 'scripts', 'fixtures', 'fake-monitor-detector.cjs');
  const local = detectorModule.createLocalDetector({ cmd: process.execPath, argsTemplate: '"' + fixture + '" {input} {output}', threshold: 0.6 });
  const out = local.analyze({ cameraId: 'cam-1', buffer: PNG, mime: 'image/png' });
  assert.equal(out.detections.length, 2);
  assert.deepEqual(out.detections.map((d) => d.type).sort(), ['烟火', '通道堵塞'].sort());
  assert.match(out.engine, /^local-cli:/);
  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ detections: [{ type: 'intrusion', confidence: payload.cameraId === 'cam-http' ? 0.88 : 0.1, bbox: [0.4, 0.4, 0.2, 0.2] }], sawImage: payload.image.length > 0 }));
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const url = 'http://127.0.0.1:' + httpServer.address().port + '/detect';
  const httpDetector = detectorModule.createHttpDetector({ url, threshold: 0.6 });
  const httpOut = await httpDetector.analyze({ cameraId: 'cam-http', buffer: PNG, mime: 'image/png' });
  assert.equal(httpOut.detections.length, 1);
  assert.equal(httpOut.detections[0].type, '区域入侵');
  assert.equal(httpOut.engine, 'http');
  const filtered = await httpDetector.analyze({ cameraId: 'other', buffer: PNG, mime: 'image/png' });
  assert.equal(filtered.detections.length, 0);
  const broken = detectorModule.createHttpDetector({ url: 'http://127.0.0.1:1/detect' });
  await assert.rejects(() => broken.analyze({ cameraId: 'x', buffer: PNG, mime: 'image/png' }), /检测服务请求失败/);
  assert.equal(detectorModule.createDetectorFromEnv({}), null);
  assert.equal(detectorModule.createDetectorFromEnv({ SAFE_OFFICE_MONITOR_DETECTOR_URL: url }).kind, 'http');
  assert.equal(detectorModule.createDetectorFromEnv({ SAFE_OFFICE_MONITOR_DETECTOR_CMD: process.execPath }).kind, 'local');
});

test('告警整改闭环：确认→分派→提交→复查退回→通过闭环、制度关联、通知与越权', async (t) => {
  const pushCalls = [];
  const emailCalls = [];
  const ctx = await setup(t, {
    pushNotify: async (actors) => { pushCalls.push(actors); return true; },
    emailNotify: async (input) => { emailCalls.push(input.event.id); return { ok: true, target: 'safety@example.com', message: '已发送' }; },
  });
  const { zoneId, cameraId } = await createZoneCamera(ctx);
  // 发布一条企业安全制度（制度库 office_standards），事件创建时应自动关联
  ctx.server.service.store.db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,?,?,?,?)')
    .run('消防通道管理办法', 'digest-1', '安全制度', '2099-12-31', 1, 'admin');
  const created = ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '通道堵塞', title: '消防通道被物品占用', description: '东侧消防通道被纸箱占用' }));
  const id = created.event.id;
  assert.equal(created.event.level, '严重');
  assert.equal(created.event.status, '待确认');
  assert.equal(created.event.standards.length, 1);
  assert.equal(created.event.standards[0].id, '消防通道管理办法');
  assert.ok(created.event.standards[0].matched.includes('消防通道'));
  assert.ok(emailCalls.includes(id));
  // 未确认不能分派；审计员/员工不能确认；访客不可访问
  assert.equal((await ctx.post({ action: 'event-assign', id, assignee: 'alice', due: shiftToday(1) })).status, 409);
  assert.equal((await ctx.post({ action: 'event-confirm', id }, 'auditor')).status, 403);
  assert.equal((await ctx.post({ action: 'event-confirm', id }, 'alice')).status, 403);
  assert.equal((await ctx.post({ action: 'event-detail', id }, 'guest')).status, 403);
  // 设备助手可确认
  const confirmed = ctx.ok(await ctx.post({ action: 'event-confirm', id, note: '现场核实属实' }, 'guard'));
  assert.equal(confirmed.event.status, '已确认');
  // 分派：期限不能早于今天；责任人必须有效
  assert.equal((await ctx.post({ action: 'event-assign', id, assignee: 'alice', due: shiftToday(-1) })).status, 400);
  assert.equal((await ctx.post({ action: 'event-assign', id, assignee: 'ghost', due: shiftToday(1) })).status, 400);
  const assigned = ctx.ok(await ctx.post({ action: 'event-assign', id, assignee: 'alice', due: shiftToday(1), note: '立即清理并拍照' }));
  assert.equal(assigned.event.status, '已派发');
  assert.equal(assigned.event.rectification.assignee, 'alice');
  assert.equal(assigned.event.rectification.status, '待整改');
  assert.equal((await ctx.post({ action: 'event-assign', id, assignee: 'alice', due: shiftToday(1) })).status, 409, '重复分派');
  // 责任人可见自己被分派的事件（即使没有区域授权），其他人提交 403
  const aliceDetail = ctx.ok(await ctx.post({ action: 'event-detail', id }, 'alice')).event;
  assert.equal(aliceDetail.permissions.canSubmit, true);
  assert.equal(aliceDetail.permissions.canRecheck, false);
  assert.equal((await ctx.post({ action: 'rectify-submit', id, note: 'x' }, 'bob')).status, 403);
  assert.equal((await ctx.post({ action: 'rectify-recheck', id, pass: true }, 'admin')).status, 409, '未提交不能复查');
  const submitted = ctx.ok(await ctx.post({ action: 'rectify-submit', id, note: '已清理并拍照' }, 'alice'));
  assert.equal(submitted.event.status, '待复查');
  // 责任人不能复查自己的整改；设备助手退回后再次提交并复查通过
  assert.equal((await ctx.post({ action: 'rectify-recheck', id, pass: true }, 'alice')).status, 403);
  const back = ctx.ok(await ctx.post({ action: 'rectify-recheck', id, pass: false, note: '现场仍有杂物' }, 'guard'));
  assert.equal(back.event.status, '已派发');
  assert.equal(back.event.rectification.status, '待整改');
  ctx.ok(await ctx.post({ action: 'rectify-submit', id, note: '已再次清理' }, 'alice'));
  const closed = ctx.ok(await ctx.post({ action: 'rectify-recheck', id, pass: true, note: '复查通过' }, 'admin'));
  assert.equal(closed.event.status, '已闭环');
  assert.equal(closed.event.rectification.status, '已完成');
  assert.ok(closed.event.closedAt);
  const actions = closed.event.logs.map((log) => log.action).join('|');
  for (const expected of ['生成事件', '人工确认风险', '分派整改', '提交整改', '复查退回', '复查通过']) assert.ok(actions.includes(expected), '缺少日志：' + expected);
  assert.ok(pushCalls.some((targets) => targets.includes('alice')));
  assert.ok(closed.event.notices.some((n) => n.kind === 'push' && n.target === 'alice'));
  // 忽略误报
  const ev2 = ctx.ok(await ctx.post({ action: 'event-create', zoneId, type: '异常滞留', title: '误报测试' })).event;
  const ignored = ctx.ok(await ctx.post({ action: 'event-ignore', id: ev2.id, reason: '清洁人员短暂停留' }));
  assert.equal(ignored.event.status, '已忽略');
  assert.equal(ignored.event.ignoredReason, '清洁人员短暂停留');
  // 导出写审计
  const exported = ctx.ok(await ctx.post({ action: 'event-export', status: 'open' }));
  assert.equal(exported.count, 0);
  assert.ok((await ctx.audit('导出监控事件')).length >= 1);
});

test('WS63 声光报警器联动：严重/紧急事件自动开启、闭环/忽略后关闭、手动测试与失败不阻断', async (t) => {
  const calls = [];
  const ctx = await setup(t, { device: fakeDevice(calls) });
  const { cameraId } = await createZoneCamera(ctx);
  // 一般事件不触发报警器
  const minor = ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '异常滞留', level: '一般', title: '短暂停留' })).event;
  assert.equal(calls.length, 0);
  // 紧急事件 → 报警器开启
  const urgent = ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '烟火', title: '检测到明火' })).event;
  assert.deepEqual(calls, [true]);
  // 忽略紧急事件后无其他严重事件 → 关闭
  ctx.ok(await ctx.post({ action: 'event-ignore', id: urgent.id, reason: '误报' }));
  assert.deepEqual(calls, [true, false]);
  // 手动测试
  ctx.ok(await ctx.post({ action: 'alarm-test', on: true }));
  assert.deepEqual(calls, [true, false, true]);
  const ov = ctx.ok(await ctx.post({ action: 'overview' }));
  assert.equal(ov.device.alarm.configured, true);
  assert.equal(ov.device.alarm.pin, 12);
  // 忽略一般事件不改变报警器状态
  ctx.ok(await ctx.post({ action: 'event-ignore', id: minor.id, reason: '误报' }));
  assert.deepEqual(calls, [true, false, true]);
  // 设备动作失败：事件仍创建成功，通知记录记失败
  const failing = await setup(t, { device: fakeDevice([], { fail: '串口打开失败' }) });
  const c2 = await createZoneCamera(failing);
  failing.ok(await failing.post({ action: 'event-create', cameraId: c2.cameraId, type: '烟火', title: '失败设备测试' }));
  const alarmNotice = failing.server.service.store.db.prepare("SELECT * FROM monitor_notices WHERE kind='alarm' ORDER BY id DESC LIMIT 1").get();
  assert.equal(alarmNotice.ok, 0);
  assert.match(alarmNotice.message, /串口打开失败/);
  // 未配置设备：alarm-test 409
  const none = await setup(t, { device: null });
  assert.equal((await none.post({ action: 'alarm-test', on: true })).status, 409);
});

test('环境传感器与门禁令牌上报：阈值告警、状态恢复、授权名单与异常通行', async (t) => {
  const ctx = await setup(t);
  const { zoneId } = await createZoneCamera(ctx, { camera: {} });
  const sensor = ctx.ok(await ctx.post({ action: 'sensor-save', name: '机房温度', zoneId, type: '温度' }));
  const sensorToken = sensor.sensor.token;
  assert.ok(sensorToken);
  let res = ctx.ok(await ctx.ingest({ token: sensorToken, kind: 'sensor', value: 22 }));
  assert.equal(res.status, '正常');
  assert.equal(res.eventId, '');
  res = ctx.ok(await ctx.ingest({ token: sensorToken, kind: 'sensor', value: 48 }));
  assert.equal(res.status, '告警');
  assert.ok(res.eventId);
  let ev = ctx.ok(await ctx.post({ action: 'event-detail', id: res.eventId })).event;
  assert.equal(ev.type, '环境异常');
  assert.equal(ev.level, '严重');
  assert.equal(ev.source, 'sensor');
  assert.match(ev.title, /机房温度 温度告警：48℃/);
  // 持续告警不重复建事件；恢复后正常
  res = ctx.ok(await ctx.ingest({ token: sensorToken, kind: 'sensor', value: 50 }));
  assert.equal(res.eventId, '');
  res = ctx.ok(await ctx.ingest({ token: sensorToken, kind: 'sensor', value: 23 }));
  assert.equal(res.status, '正常');
  const readings = ctx.ok(await ctx.post({ action: 'sensor-readings', id: sensor.sensor.id }));
  assert.equal(readings.items.length, 4);
  // 水浸：任何 >0 即紧急
  const water = ctx.ok(await ctx.post({ action: 'sensor-save', name: '机房水浸', zoneId, type: '水浸' }));
  res = ctx.ok(await ctx.ingest({ token: water.sensor.token, kind: 'sensor', value: 1 }));
  assert.equal(res.status, '告警');
  ev = ctx.ok(await ctx.post({ action: 'event-detail', id: res.eventId })).event;
  assert.equal(ev.level, '紧急');
  // 无效令牌 / 停用传感器
  assert.equal((await ctx.ingest({ token: 'nope', kind: 'sensor', value: 1 })).status, 404);
  ctx.ok(await ctx.post({ action: 'sensor-save', id: water.sensor.id, name: '机房水浸', zoneId, type: '水浸', enabled: false }));
  assert.equal((await ctx.ingest({ token: water.sensor.token, kind: 'sensor', value: 0 })).status, 409);
  // 门禁：授权名单与异常判定
  const door = ctx.ok(await ctx.post({ action: 'door-save', name: '机房门', zoneId, authorized: ['alice'] }));
  const doorToken = door.door.token;
  res = ctx.ok(await ctx.ingest({ token: doorToken, kind: 'access', person: 'alice', method: '刷卡', result: '通过' }));
  assert.equal(res.abnormal, false);
  res = ctx.ok(await ctx.ingest({ token: doorToken, kind: 'access', person: 'bob', method: '刷卡', result: '通过' }));
  assert.equal(res.abnormal, true);
  ev = ctx.ok(await ctx.post({ action: 'event-detail', id: res.eventId })).event;
  assert.equal(ev.type, '门禁异常');
  assert.equal(ev.level, '严重');
  assert.match(ev.title, /机房门 异常通行：bob/);
  res = ctx.ok(await ctx.ingest({ token: doorToken, kind: 'access', person: '陌生人', method: '按钮', result: '拒绝', reason: '强制进入' }));
  ev = ctx.ok(await ctx.post({ action: 'event-detail', id: res.eventId })).event;
  assert.equal(ev.level, '紧急');
  // 门磁：开启后超过阈值调度告警，关门自动闭环
  ctx.ok(await ctx.ingest({ token: doorToken, kind: 'door', state: 'open' }));
  const future = new Date(Date.now() + 6 * 60 * 1000).toISOString();
  await monitorCenter.dispatch(ctx.server.service.store.db, {
    now: future, service: ctx.server.service, auth: ctx.auth, media: ctx.server.monitorMedia,
    pushNotify: async () => true,
  });
  const openEvents = ctx.ok(await ctx.post({ action: 'event-list', type: '门禁异常' })).items.filter((item) => /门长时间开启/.test(item.title));
  assert.equal(openEvents.length, 1);
  ctx.ok(await ctx.ingest({ token: doorToken, kind: 'door', state: 'closed' }));
  const afterClose = ctx.ok(await ctx.post({ action: 'event-detail', id: openEvents[0].id })).event;
  assert.equal(afterClose.status, '已闭环');
  assert.match(afterClose.closeNote, /门已关闭/);
  const logs = ctx.ok(await ctx.post({ action: 'access-list' }));
  assert.ok(logs.items.length >= 2);
});

test('定时调度：摄像头离线与恢复、存储不足、巡检到期、整改催办（每日一次）', async (t) => {
  const ctx = await setup(t);
  const { zoneId, cameraId, cameraToken } = await createZoneCamera(ctx);
  const db = ctx.server.service.store.db;
  const svc = ctx.server.service;
  const base = Date.now() + 5 * 60 * 1000;
  // 1) 离线：超过 offlineSec 无心跳 → 设备离线事件（仅一次）
  const now1 = new Date(base + 120 * 1000).toISOString();
  let result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 60, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.offline, 1);
  let events = ctx.ok(await ctx.post({ action: 'event-list', type: '设备离线' })).items;
  assert.equal(events.length, 1);
  assert.match(events[0].title, /摄像头离线：机房入口/);
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 60, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.offline, 0);
  // 心跳恢复：在线并自动闭环
  const hb = ctx.ok(await ctx.ingest({ token: cameraToken, kind: 'heartbeat' }));
  assert.ok(hb.recovered);
  assert.equal(ctx.ok(await ctx.post({ action: 'event-detail', id: events[0].id })).event.status, '已闭环');
  // 2) 存储不足：放入 >1MB 抓拍，dispatch 上限 1MB
  const bigPng = Buffer.concat([PNG_HEAD, Buffer.alloc(1100 * 1024, 1)]);
  ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '异常滞留', title: '大抓拍', snapshot: 'data:image/png;base64,' + bigPng.toString('base64') }));
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 3600, storageLimitMb: 1, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.storage, 1);
  const storageEvents = ctx.ok(await ctx.post({ action: 'event-list', type: '存储不足' })).items;
  assert.equal(storageEvents.length, 1);
  assert.equal(storageEvents[0].level, '严重');
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 3600, storageLimitMb: 1, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.storage, 0, '未闭环存储不足事件不重复告警');
  // 3) 巡检到期：time_of_day=00:00 的启用计划，每日自动执行一次
  const patrol = ctx.ok(await ctx.post({ action: 'patrol-save', name: '每日巡检', timeOfDay: '00:00', zoneIds: [zoneId] }));
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 3600, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.patrolRuns, 1);
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 3600, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.patrolRuns, 0);
  assert.ok(patrol.id);
  // 4) 整改到期催办（今日到期）：每日一次
  const reminders = [];
  const ev = ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '异常滞留', level: '提示', title: '催办测试' })).event;
  ctx.ok(await ctx.post({ action: 'event-confirm', id: ev.id }));
  ctx.ok(await ctx.post({ action: 'event-assign', id: ev.id, assignee: 'alice', due: cstToday() }));
  result = await monitorCenter.dispatch(db, { now: now1, offlineSec: 3600, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async (targets) => { reminders.push(targets); return true; } });
  assert.equal(result.reminders, 1);
  assert.deepEqual(reminders[0], ['alice']);
  result = await monitorCenter.dispatch(db, { now: new Date(base + 80 * 1000).toISOString(), offlineSec: 3600, service: svc, auth: ctx.auth, media: ctx.server.monitorMedia, pushNotify: async () => true });
  assert.equal(result.reminders, 0, '同日不重复催办');
  const detail = ctx.ok(await ctx.post({ action: 'event-detail', id: ev.id })).event;
  assert.equal(detail.rectification.remindCount, 1);
  assert.ok(detail.notices.some((n) => n.kind === 'push' && n.target === 'alice' && /今日到期/.test(n.message)));
});

test('智能巡检：立即巡检发现离线摄像头/传感器告警/未闭环事件/门禁异常，并生成记录', async (t) => {
  const ctx = await setup(t);
  const { zoneId, cameraId } = await createZoneCamera(ctx);
  const db = ctx.server.service.store.db;
  db.prepare("UPDATE monitor_cameras SET status='offline' WHERE id=?").run(cameraId);
  const sensor = ctx.ok(await ctx.post({ action: 'sensor-save', name: '仓库烟雾', zoneId, type: '烟雾', max: 50 }));
  ctx.ok(await ctx.ingest({ token: sensor.sensor.token, kind: 'sensor', value: 80 }));
  ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '异常滞留', title: '未闭环事件X' }));
  ctx.ok(await ctx.post({ action: 'door-save', name: '后门', zoneId }));
  ctx.ok(await ctx.post({ action: 'access-list' }));
  const door = ctx.ok(await ctx.post({ action: 'overview' })).doors[0];
  await ctx.ingest({ token: door.token, kind: 'door', state: 'open' });
  const patrol = ctx.ok(await ctx.post({ action: 'patrol-save', name: '重点区域巡检', timeOfDay: '09:30', zoneIds: [zoneId] }));
  const run = ctx.ok(await ctx.post({ action: 'patrol-run', id: patrol.id }, 'guard')).run;
  assert.equal(run.status, '发现问题');
  const kinds = new Set(run.findings.map((f) => f.kind));
  assert.ok(kinds.has('camera'));
  assert.ok(kinds.has('sensor'));
  assert.ok(kinds.has('event'));
  assert.ok(kinds.has('door'));
  const runs = ctx.ok(await ctx.post({ action: 'patrol-runs' })).items;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, 'manual');
  assert.equal(runs[0].actor, 'guard');
  // 普通员工不能巡检/管理计划
  assert.equal((await ctx.post({ action: 'patrol-run', id: patrol.id }, 'alice')).status, 403);
  assert.equal((await ctx.post({ action: 'patrol-save', name: 'x' }, 'alice')).status, 403);
  // 区域全部正常时巡检结果正常
  ctx.ok(await ctx.post({ action: 'patrol-delete', id: patrol.id }));
  db.prepare("UPDATE monitor_cameras SET status='online' WHERE id=?").run(cameraId);
  db.prepare("UPDATE monitor_sensors SET status='正常' WHERE id=?").run(sensor.sensor.id);
  db.prepare("UPDATE monitor_events SET status='已闭环' WHERE status IN ('待确认','已确认')").run();
  db.prepare("UPDATE monitor_doors SET status='关闭' WHERE zone_id=?").run(zoneId);
  const patrol2 = ctx.ok(await ctx.post({ action: 'patrol-save', name: '正常巡检', timeOfDay: '10:00', zoneIds: [zoneId] }));
  const run2 = ctx.ok(await ctx.post({ action: 'patrol-run', id: patrol2.id })).run;
  assert.equal(run2.status, '正常');
  assert.equal(run2.findings.length, 0);
});

test('对话式监控查询与事件统计：意图识别、时间/区域过滤、授权范围隔离', async (t) => {
  const ctx = await setup(t);
  const zoneA = ctx.ok(await ctx.post({ action: 'zone-save', name: '机房', kind: '机房' }));
  const zoneB = ctx.ok(await ctx.post({ action: 'zone-save', name: '会议室', kind: '会议室' }));
  const camA = ctx.ok(await ctx.post({ action: 'camera-save', name: '机房入口', zoneId: zoneA.id, protocol: 'browser' }));
  const camB = ctx.ok(await ctx.post({ action: 'camera-save', name: '会议室摄像头', zoneId: zoneB.id, protocol: 'rtsp', streamUrl: 'rtsp://10.0.0.5/live' }));
  const yesterdayEvening = new Date(yesterday() + 'T20:30:00+08:00').toISOString();
  function yesterday() { return shiftToday(-1); }
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  // 今天：机房 烟火；会议室 异常滞留
  const e1 = ctx.ok(await ctx.post({ action: 'event-create', cameraId: camA.id, type: '烟火', title: '机房烟火告警', occurredAt: new Date().toISOString() })).event;
  ctx.ok(await ctx.post({ action: 'event-create', cameraId: camB.id, type: '异常滞留', title: '会议室滞留', occurredAt: new Date().toISOString() }));
  // 昨晚机房：通道堵塞
  ctx.ok(await ctx.post({ action: 'event-create', cameraId: camA.id, type: '通道堵塞', title: '机房通道堵塞', occurredAt: yesterdayEvening }));
  // 40 天前：老事件
  ctx.ok(await ctx.post({ action: 'event-create', cameraId: camA.id, type: '异常滞留', title: '四十天前事件', occurredAt: old }));
  const q1 = ctx.ok(await ctx.post({ action: 'query', text: '今天有哪些异常事件？' }));
  assert.equal(q1.intent, 'events');
  assert.equal(q1.timeScope, 'today');
  assert.equal(q1.total, 2);
  assert.ok(q1.items.some((item) => item.title === '机房烟火告警'));
  assert.ok(!q1.items.some((item) => item.title === '机房通道堵塞'));
  assert.match(q1.answer, /今天.*2 条/);
  // 昨晚机房
  const q2 = ctx.ok(await ctx.post({ action: 'query', text: '昨晚机房有没有发生告警？' }));
  assert.equal(q2.timeScope, 'lastNight');
  assert.equal(q2.total, 1);
  assert.equal(q2.items[0].title, '机房通道堵塞');
  // 离线摄像头
  ctx.server.service.store.db.prepare("UPDATE monitor_cameras SET status='offline' WHERE id=?").run(camA.id);
  const q3 = ctx.ok(await ctx.post({ action: 'query', text: '哪些摄像头已经离线？' }));
  assert.equal(q3.intent, 'offline');
  assert.equal(q3.total, 1);
  assert.match(q3.answer, /机房入口/);
  // 未整改隐患
  const q4 = ctx.ok(await ctx.post({ action: 'query', text: '哪些安全隐患尚未整改？' }));
  assert.equal(q4.intent, 'unresolved');
  assert.ok(q4.total >= 3);
  assert.match(q4.answer, /尚未整改闭环/);
  // 授权隔离：alice 仅被授予会议室实时查看
  ctx.ok(await ctx.post({ action: 'grant-set', zoneId: zoneB.id, subjectType: 'user', subject: 'alice', live: true }));
  const a1 = ctx.ok(await ctx.post({ action: 'query', text: '今天有哪些异常事件？' }, 'alice'));
  assert.equal(a1.total, 1);
  assert.equal(a1.items[0].title, '会议室滞留');
  const a2 = ctx.ok(await ctx.post({ action: 'query', text: '哪些安全隐患尚未整改？' }, 'alice'));
  assert.ok(a2.items.every((item) => item.zone === '会议室'));
  const a3 = ctx.ok(await ctx.post({ action: 'query', text: '哪些摄像头已经离线？' }, 'alice'));
  assert.equal(a3.total, 0);
  const a4 = ctx.ok(await ctx.post({ action: 'query', text: '昨晚机房有没有发生告警？' }, 'alice'));
  assert.equal(a4.total, 0);
  // 统计
  const stats = ctx.ok(await ctx.post({ action: 'stats' })).stats;
  assert.equal(stats.total, 4);
  assert.equal(stats.trend.length, 7);
  assert.ok(stats.byType.some((item) => item.type === '烟火' && item.count === 1));
  assert.ok(stats.pendingConfirm >= 4);
  assert.equal(stats.onlineCameras, 1);
  assert.equal(stats.totalCameras, 2);
  const alerts = ctx.ok(await ctx.post({ action: 'alert-count' }));
  assert.ok(alerts.pendingConfirm >= 4);
  assert.ok(Array.isArray(alerts.latest));
  // 确认事件后 stats.pendingConfirm 减少
  ctx.ok(await ctx.post({ action: 'event-confirm', id: e1.id }));
  assert.equal(ctx.ok(await ctx.post({ action: 'stats' })).stats.pendingConfirm, stats.pendingConfirm - 1);
});

test('会议室监控：预约联动（进行中=使用中）、设备状态与会议结束恢复空闲', async (t) => {
  const ctx = await setup(t);
  const zone = ctx.ok(await ctx.post({ action: 'zone-save', name: '会议室', kind: '会议室', sceneZone: '会议室' }));
  const cam = ctx.ok(await ctx.post({ action: 'camera-save', name: '会议室摄像头', zoneId: zone.id, protocol: 'browser' }));
  const meetingPost = async (body) => {
    const response = await fetch(ctx.server.url + '/api/meeting', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ctx.tokens.admin }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const created = ctx.ok(await meetingPost({ action: 'create', title: '周例会', scheduledAt: cstToday(), location: '会议室', agenda: '例会' }));
  ctx.ok(await meetingPost({ action: 'start', id: created.id }));
  let ov = ctx.ok(await ctx.post({ action: 'overview' }));
  let room = ov.rooms.find((item) => item.zoneId === zone.id);
  assert.equal(room.inUse, true);
  assert.equal(room.status, '使用中');
  assert.ok(room.meetingsToday.some((item) => item.title === '周例会' && item.status === '进行中'));
  assert.equal(room.equipmentOk, true);
  // 摄像头离线 → 设备异常
  ctx.server.service.store.db.prepare("UPDATE monitor_cameras SET status='offline' WHERE id=?").run(cam.id);
  ov = ctx.ok(await ctx.post({ action: 'overview' }));
  room = ov.rooms.find((item) => item.zoneId === zone.id);
  assert.equal(room.equipmentOk, false);
  assert.equal(room.cameras.online, 0);
  // 结束会议 → 空闲
  ctx.ok(await meetingPost({ action: 'end', id: created.id }));
  ov = ctx.ok(await ctx.post({ action: 'overview' }));
  room = ov.rooms.find((item) => item.zoneId === zone.id);
  assert.equal(room.inUse, false);
  assert.equal(room.status, '空闲');
  // 终端页也能看到会议室状态
  const token = ctx.ok(await ctx.post({ action: 'terminal-token-create', name: '会议室大屏' }));
  const key = token.url.split('key=')[1];
  const state = ctx.ok(await ctx.terminal(key));
  assert.ok(state.rooms.some((item) => item.name === '会议室' && item.status === '空闲'));
});

test('监控值守终端：令牌状态、确认告警与撤销（无需登录会话）', async (t) => {
  const ctx = await setup(t);
  const { zoneId, cameraId } = await createZoneCamera(ctx);
  const ev = ctx.ok(await ctx.post({ action: 'event-create', cameraId, type: '区域入侵', title: '非授权进入机房', description: '夜间检测到人员' })).event;
  const token = ctx.ok(await ctx.post({ action: 'terminal-token-create', name: '安保室终端' }));
  assert.match(token.url, /\/monitor-terminal\.html\?key=/);
  const key = token.url.split('key=')[1];
  // 未知令牌 404
  assert.equal((await ctx.terminal('bad-key')).status, 404);
  const state = ctx.ok(await ctx.terminal(key));
  assert.equal(state.mode, 'terminal');
  assert.equal(state.name, '安保室终端');
  assert.equal(state.counts.pending, 1);
  assert.equal(state.events[0].id, ev.id);
  assert.ok(state.events[0].snapshotAvailable === undefined);
  assert.ok(Array.isArray(state.cameras) && state.cameras.length === 1);
  assert.equal(state.cameras[0].token, undefined, '终端不返回设备令牌');
  const acked = ctx.ok(await ctx.terminal(key, { action: 'ack', eventId: ev.id }));
  assert.equal(acked.events.find((item) => item.id === ev.id).status, '已确认');
  assert.equal(acked.counts.pending, 0);
  const detail = ctx.ok(await ctx.post({ action: 'event-detail', id: ev.id })).event;
  assert.equal(detail.confirmedBy, 'terminal:安保室终端');
  assert.ok(detail.logs.some((log) => log.action === '终端确认告警'));
  // 已确认事件再次 ack 幂等；已忽略等状态返回 409
  ctx.ok(await ctx.terminal(key, { action: 'ack', eventId: ev.id }));
  const ev2 = ctx.ok(await ctx.post({ action: 'event-create', zoneId, type: '异常滞留', title: '已忽略事件' })).event;
  ctx.ok(await ctx.post({ action: 'event-ignore', id: ev2.id, reason: '误报' }));
  assert.equal((await ctx.terminal(key, { action: 'ack', eventId: ev2.id })).status, 409);
  // 撤销后失效
  ctx.ok(await ctx.post({ action: 'terminal-token-revoke', id: token.id }));
  assert.equal((await ctx.terminal(key)).status, 404);
  // 只有管理员能生成/撤销终端令牌
  assert.equal((await ctx.post({ action: 'terminal-token-create', name: 'x' }, 'guard')).status, 403);
});

test('三维场景标记与知识图谱：摄像头/传感器/门禁/告警位置、权限隔离与图谱节点', async (t) => {
  const ctx = await setup(t);
  const zone = ctx.ok(await ctx.post({ action: 'zone-save', name: '会议室', kind: '会议室', sceneZone: '会议室' }));
  const cam = ctx.ok(await ctx.post({ action: 'camera-save', name: '会议室摄像头', zoneId: zone.id, protocol: 'browser' }));
  const sensor = ctx.ok(await ctx.post({ action: 'sensor-save', name: '会议室温度', zoneId: zone.id, type: '温度' }));
  await ctx.post({ action: 'door-save', name: '会议室门', zoneId: zone.id });
  await ctx.post({ action: 'event-create', cameraId: cam.id, type: '区域入侵', title: '会议室夜间入侵' });
  await ctx.ingest({ token: sensor.sensor.token, kind: 'sensor', value: 40 });
  const scene = ctx.ok(await ctx.post({ action: 'scene' }));
  const kinds = scene.markers.map((m) => m.kind);
  assert.ok(kinds.includes('camera'));
  assert.ok(kinds.includes('sensor'));
  assert.ok(kinds.includes('door'));
  assert.ok(kinds.includes('event'));
  const cameraMarker = scene.markers.find((m) => m.kind === 'camera');
  assert.match(cameraMarker.href, /^#\/monitor\?tab=live&camera=/);
  const eventMarker = scene.markers.find((m) => m.kind === 'event');
  assert.match(eventMarker.href, /^#\/monitor\?tab=events&event=/);
  assert.equal(scene.spatial[0].inScene, true);
  assert.equal(scene.spatial[0].openEvents.length >= 1, true);
  assert.equal(scene.spatial[0].sensors[0].status, '告警');
  // 未授权员工看不到任何标记与空间区域
  const aliceScene = ctx.ok(await ctx.post({ action: 'scene' }, 'alice'));
  assert.equal(aliceScene.markers.length, 0);
  assert.equal(aliceScene.spatial.length, 0);
  // 知识图谱：包含监控区域/摄像头/环境传感器/门禁/监控事件节点与关系
  const graph = knowledgeGraph.build(ctx.server.service, { users: ctx.auth.listUsers(), context: { actor: 'admin', role: '管理员' }, actor: 'admin', admin: true, today: cstToday() });
  const types = new Set(graph.nodes.map((node) => node.type));
  for (const expected of ['监控区域', '摄像头', '环境传感器', '门禁', '监控事件']) assert.ok(types.has(expected), '图谱缺少节点类型：' + expected);
  assert.ok(graph.edges.some((edge) => edge.type === '位于'));
  assert.ok(graph.edges.some((edge) => edge.type === '发生区域'));
});

test('设备适配器：声光报警器环境变量装配、引脚映射与未配置降级', async () => {
  const none = deviceModule.createMonitorDeviceFromEnv({});
  assert.equal(none.describe().alarm.configured, false);
  const resNone = await none.setAlarm(true);
  assert.equal(resNone.configured, false);
  assert.equal(resNone.ok, false);
  const calls = [];
  const pinned = deviceModule.createMonitorDeviceFromEnv({
    SAFE_OFFICE_MONITOR_ALARM_PORT: 'COM9', SAFE_OFFICE_MONITOR_ALARM_DEVICE: 'ws63-A', SAFE_OFFICE_MONITOR_ALARM_PIN: '13',
  }, {
    keyResolver: () => Buffer.alloc(32, 7),
    actuatorFactory: (options) => ({
      actuate: async ({ device, op }) => {
        calls.push({ device, op, mapped: options.map(device, op), relayPin: options.relayPin });
        const target = options.map(device, op);
        return { pin: target.pin, level: target.level, at: '2026-12-21T00:00:00.000Z' };
      },
    }),
  });
  assert.equal(pinned.describe().alarm.configured, true);
  assert.equal(pinned.describe().alarm.pin, 13);
  const on = await pinned.setAlarm(true);
  assert.deepEqual({ ok: on.ok, pin: on.pin, level: on.level }, { ok: true, pin: 13, level: 1 });
  const off = await pinned.setAlarm(false);
  assert.deepEqual({ ok: off.ok, pin: off.pin, level: off.level }, { ok: true, pin: 13, level: 0 });
  assert.equal(calls[0].op, 'on');
  const def = deviceModule.createMonitorDeviceFromEnv({ SAFE_OFFICE_ACTUATOR_PORT: 'COM11', SAFE_OFFICE_ACTUATOR_DEVICE: 'ws63-B' }, {
    keyResolver: () => Buffer.alloc(32, 3),
    actuatorFactory: (options) => ({ actuate: async ({ device, op }) => ({ ...options.map(device, op), at: 'now' }) }),
  });
  assert.equal(def.describe().alarm.pin, 12);
  assert.equal(def.describe().alarm.port, 'COM11');
  assert.equal(def.describe().alarm.device, 'ws63-B');
  // 串口失败：返回 ok=false 带错误，不抛错
  const failing = deviceModule.createMonitorDevice({ alarm: { actuator: { actuate: async () => { throw new Error('串口打开失败'); } }, device: 'ws63-A', port: 'COM9', pin: 12 } });
  const failed = await failing.setAlarm(true);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /串口打开失败/);
});
