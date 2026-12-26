'use strict';

// 智能监控中心（v0.84）：
//   摄像头/区域/授权、实时预览（浏览器 MediaRecorder 分片上传，加密媒体库）、
//   录像回放（Range）、AI 异常检测（可插拔检测服务/本机命令）、告警中心与通知、
//   环境传感器、门禁、会议室监控、智能巡检、事件统计与整改闭环、对话式监控查询、
//   三维空间联动标记、WS63 声光报警器联动。
// 边界：不内置 ONVIF/RTSP 网关与视觉模型；浏览器不能直接播放 RTSP，需经 MediaMTX/ZLMediaKit 网关
//       给出 preview_url；检测服务与传感器/门禁上报通过 HTTP 接口接入，未在真机/真摄像头验证。
const crypto = require('node:crypto');
const OM = require('../public/office-monitor.js');

const ZONE_LEVELS = OM.ZONE_LEVELS;
const CAMERA_PROTOCOLS = Object.keys(OM.CAMERA_PROTOCOLS);
const RECORD_KINDS = /** @type {Record<string, string>} */ ({ manual: '手动录像', continuous: '定时录像', event: '事件录像' });
const RECORD_MIMES = /** @type {Record<string, string>} */ ({ 'video/webm': 'webm', 'video/mp4': 'mp4', 'video/ogg': 'ogg' });
const SNAPSHOT_MIMES = /** @type {Record<string, string>} */ ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' });
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const OPEN_STATUSES = OM.OPEN_STATUSES;
const ASSIGN_ROLES = ['员工', '管理员', '设备助手'];
const TERMINAL_ROLES = ['管理员', '审计员', '设备助手', '员工', '实习生', '访客'];
const SCENE_CENTERS = /** @type {Record<string, number[]>} */ ({
  开放工位: [-3, -1.6], 会议室: [3, -1.8], 休息区: [-3, 2.2], 前台: [4.2, 1.5], 卫生间: [1.2, 3.3],
});

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS monitor_zones (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT '办公区', level TEXT NOT NULL DEFAULT '内部',
      notice TEXT NOT NULL DEFAULT '', retention_days INTEGER NOT NULL DEFAULT 30, scene_zone TEXT NOT NULL DEFAULT '',
      audio_allowed INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_cameras (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, zone_id TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'browser',
      stream_url TEXT NOT NULL DEFAULT '', preview_url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'online',
      last_seen TEXT NOT NULL DEFAULT '', token TEXT NOT NULL UNIQUE, privacy_masks TEXT NOT NULL DEFAULT '[]',
      audio INTEGER NOT NULL DEFAULT 0, record_mode TEXT NOT NULL DEFAULT 'manual', record_start TEXT NOT NULL DEFAULT '',
      record_end TEXT NOT NULL DEFAULT '', retention_days INTEGER NOT NULL DEFAULT 0, notice TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monitor_cameras_zone ON monitor_cameras(zone_id);
    CREATE TABLE IF NOT EXISTS monitor_recordings (
      id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, zone_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'manual',
      event_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT 'video/webm',
      size INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'recording', started_at TEXT NOT NULL, ended_at TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monitor_recordings_camera ON monitor_recordings(camera_id, started_at);
    CREATE TABLE IF NOT EXISTS monitor_events (
      id TEXT PRIMARY KEY, camera_id TEXT NOT NULL DEFAULT '', camera_name TEXT NOT NULL DEFAULT '', zone_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL, level TEXT NOT NULL DEFAULT '一般', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'manual', bbox TEXT NOT NULL DEFAULT '[]',
      snapshot_sha TEXT NOT NULL DEFAULT '', occurred_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT '待确认',
      related_standards TEXT NOT NULL DEFAULT '[]', case_id TEXT NOT NULL DEFAULT '', retention_days INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL,
      confirmed_by TEXT NOT NULL DEFAULT '', confirmed_at TEXT NOT NULL DEFAULT '', closed_at TEXT NOT NULL DEFAULT '',
      close_note TEXT NOT NULL DEFAULT '', ignored_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS monitor_events_occurred ON monitor_events(occurred_at);
    CREATE INDEX IF NOT EXISTS monitor_events_status ON monitor_events(status);
    CREATE TABLE IF NOT EXISTS monitor_event_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monitor_event_logs_event ON monitor_event_logs(event_id);
    CREATE TABLE IF NOT EXISTS monitor_rectifications (
      id TEXT PRIMARY KEY, event_id TEXT NOT NULL, title TEXT NOT NULL, assignee TEXT NOT NULL, due TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '待整改', note TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL, done_at TEXT NOT NULL DEFAULT '', recheck_by TEXT NOT NULL DEFAULT '',
      recheck_at TEXT NOT NULL DEFAULT '', recheck_note TEXT NOT NULL DEFAULT '', notified_day TEXT NOT NULL DEFAULT '',
      remind_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS monitor_rectifications_event ON monitor_rectifications(event_id);
    CREATE TABLE IF NOT EXISTS monitor_notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL DEFAULT 1, message TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_sensors (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, zone_id TEXT NOT NULL, type TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '',
      value REAL, status TEXT NOT NULL DEFAULT '正常', min REAL, max REAL, token TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1, last_seen TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_sensor_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sensor_id TEXT NOT NULL, value REAL NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monitor_sensor_readings_sensor ON monitor_sensor_readings(sensor_id, id);
    CREATE TABLE IF NOT EXISTS monitor_doors (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, zone_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT '关闭',
      authorized TEXT NOT NULL DEFAULT '[]', token TEXT NOT NULL UNIQUE, last_activity TEXT NOT NULL DEFAULT '',
      opened_at TEXT NOT NULL DEFAULT '', open_alerted INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_access_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, door_id TEXT NOT NULL, zone_id TEXT NOT NULL DEFAULT '',
      person TEXT NOT NULL DEFAULT '', method TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '通过',
      reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_grants (
      zone_id TEXT NOT NULL, subject_type TEXT NOT NULL DEFAULT 'user', subject TEXT NOT NULL,
      can_live INTEGER NOT NULL DEFAULT 0, can_playback INTEGER NOT NULL DEFAULT 0, can_download INTEGER NOT NULL DEFAULT 0,
      granted_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, PRIMARY KEY (zone_id, subject_type, subject)
    );
    CREATE TABLE IF NOT EXISTS monitor_patrols (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, time_of_day TEXT NOT NULL DEFAULT '09:00', zone_ids TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, last_run_day TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_patrol_runs (
      id TEXT PRIMARY KEY, patrol_id TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'manual', actor TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL, findings TEXT NOT NULL DEFAULT '[]', started TEXT NOT NULL, finished TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_terminal_tokens (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL DEFAULT '',
      revoked INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
  `);
  try { require('./meeting-center.cjs').prepare(db); } catch { /* 会议模块不可用时会议室监控为空 */ }
}

// ---------- 基础工具 ----------

/** @param {any} value @returns {string[]} */
function arrayOf(value) {
  if (Array.isArray(value)) return value.filter((/** @type {any} */ item) => typeof item === 'string');
  if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((/** @type {any} */ item) => typeof item === 'string') : []; } catch { return []; } }
  return [];
}

/** @param {any} value @param {any} fallback */
function parseJson(value, fallback) {
  try { const parsed = JSON.parse(value); return parsed === null || parsed === undefined ? fallback : parsed; } catch { return fallback; }
}

/** @param {any} value @param {number} [max] */
function textValue(value, max = 200) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

/** @param {any} input @param {string} key @param {number} fallback */
function intValue(input, key, fallback) {
  const value = Number(input?.[key]);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

/** @param {Date} [date] */
function cstToday(date = new Date()) { return new Date(date.getTime() + 28800000).toISOString().slice(0, 10); }

/** @param {string} iso */
function cstDateOf(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 28800000).toISOString().slice(0, 10) : '';
}

/** @param {Date} [date] */
function cstClock(date = new Date()) { return new Date(date.getTime() + 28800000).toISOString().slice(11, 16); }

/** @param {string} dateStr @param {number} days */
function shiftDate(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** @param {string} today */
function cstDayBounds(today) {
  return {
    from: new Date(today + 'T00:00:00.000+08:00').toISOString(),
    to: new Date(today + 'T23:59:59.999+08:00').toISOString(),
  };
}

/** @param {any} iso */
function validIso(iso) {
  const text = typeof iso === 'string' ? iso.trim() : '';
  if (!text) return '';
  const t = Date.parse(text);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toISOString();
}

/** @param {string} prefix */
function newId(prefix = '') { return (prefix ? prefix + '-' : '') + crypto.randomUUID(); }

function newToken() { return crypto.randomBytes(18).toString('base64url'); }

/** @param {any} db @param {string} key @param {string} fallback */
function getSetting(db, key, fallback = '') {
  const row = /** @type {any} */ (db.prepare('SELECT value FROM monitor_settings WHERE key=?').get(key));
  return row ? String(row.value) : fallback;
}

/** @param {any} db @param {string} key @param {string} value */
function setSetting(db, key, value) {
  db.prepare('INSERT INTO monitor_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

/** @param {Buffer | null | undefined} buffer @param {string} mime @returns {boolean} */
function imageMagicOk(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return false;
  if (/jpe?g/i.test(mime)) return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (/png/i.test(mime)) return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (/webp/i.test(mime)) return buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}

/** @param {any} input @param {string} [fallbackMime] @returns {{ buffer: Buffer, mime: string } | null} */
function decodeImageInput(input, fallbackMime = 'image/jpeg') {
  const raw = typeof input === 'string' ? input : (input && typeof input.base64 === 'string' ? input.base64 : '');
  if (!raw) return null;
  let mime = String((input && typeof input === 'object' && input.mime) || fallbackMime).toLowerCase();
  let base64 = raw;
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(raw);
  if (match) { mime = match[1].toLowerCase(); base64 = match[2]; }
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) return null;
  if (buffer.length > MAX_IMAGE_BYTES) return { buffer: Buffer.alloc(0), mime };
  if (!imageMagicOk(buffer, mime)) return { buffer: Buffer.alloc(0), mime };
  return { buffer, mime };
}

// ---------- 权限 ----------

/** @param {string} role */
function baseCaps(role) {
  if (role === '管理员') return { live: true, playback: true, download: true, manage: true, admin: true };
  if (role === '审计员') return { live: true, playback: true, download: true, manage: false, admin: false };
  if (role === '设备助手') return { live: true, playback: false, download: false, manage: true, admin: false };
  return { live: false, playback: false, download: false, manage: false, admin: false };
}

/**
 * 区域能力 = 角色基础能力 ∪ 该区域显式授权（用户/角色）。
 * @param {any} db @param {string} zoneId @param {string} actor @param {string} role
 */
function zoneCaps(db, zoneId, actor, role) {
  const out = baseCaps(role);
  if (!zoneId) return out;
  const grants = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_grants WHERE zone_id=? AND ((subject_type=? AND subject=?) OR (subject_type=? AND subject=?))').all(zoneId, 'user', actor, 'role', role));
  for (const grant of grants) {
    if (grant.can_live) out.live = true;
    if (grant.can_playback) out.playback = true;
    if (grant.can_download) out.download = true;
  }
  return out;
}

/** @param {any} db @param {string} actor @param {string} role @returns {any[]} */
function visibleZoneList(db, actor, role) {
  const zones = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_zones ORDER BY created, name').all());
  return zones.map((zone) => ({ ...zone, caps: zoneCaps(db, zone.id, actor, role) }))
    .filter((zone) => zone.caps.live || zone.caps.playback || zone.caps.download);
}

/** @param {any} db @param {string} actor @param {string} role @returns {string[]} */
function visibleZoneIds(db, actor, role) {
  return visibleZoneList(db, actor, role).map((zone) => zone.id);
}

/** @param {any} db @param {any} event @param {string} actor @param {string} role */
function eventVisible(db, event, actor, role) {
  if (!event) return false;
  // 被分派整改的责任人可查看自己负责的事件（即使没有该区域的实时查看授权）
  if (actor && db.prepare('SELECT 1 AS ok FROM monitor_rectifications WHERE event_id=? AND assignee=?').get(event.id, actor)) return true;
  if (!event.zone_id) return baseCaps(role).manage || role === '审计员';
  const caps = zoneCaps(db, event.zone_id, actor, role);
  return caps.live || caps.playback || caps.download;
}

// ---------- 上下文 / 事件 ----------

/**
 * @param {any} options
 */
function wrapContext(options) {
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  return {
    db: options.db,
    service: options.service || null,
    media: options.media || null,
    device: options.device || null,
    auth: options.auth || null,
    pushNotify: typeof options.pushNotify === 'function' ? options.pushNotify : null,
    emailNotify: typeof options.emailNotify === 'function' ? options.emailNotify : null,
    auditFn: typeof options.audit === 'function' ? options.audit : null,
    now: nowFn,
  };
}

/** @param {any} ctx @param {string} kind @param {any} detail */
function auditCtx(ctx, kind, detail) {
  if (!ctx) return;
  try { if (ctx.auditFn) ctx.auditFn(kind, detail); } catch { /* ignore */ }
}

/** @param {any} ctx */
function managerRecipients(ctx) {
  const users = ctx.auth && typeof ctx.auth.listUsers === 'function' ? ctx.auth.listUsers() : [];
  return users.filter((/** @type {any} */ user) => !user.disabled && ['管理员', '设备助手'].includes(user.role)).map((/** @type {any} */ user) => String(user.username));
}

/** @param {any} db @param {string} eventId @param {string} actor @param {string} action @param {string} note @param {string} now */
function addLog(db, eventId, actor, action, note, now) {
  db.prepare('INSERT INTO monitor_event_logs(event_id,actor,action,note,created) VALUES (?,?,?,?,?)').run(eventId, actor || '', action, note || '', now);
}

/**
 * 异步通知：网页（事件列表/轮询即告警） + Web Push + 邮件（可选）。
 * @param {any} ctx @param {any} event
 */
async function notifyEvent(ctx, event) {
  if (!event || OM.levelWeight(event.level) < OM.LEVEL_WEIGHT['一般']) return;
  const db = ctx.db;
  const now = ctx.now();
  const insert = db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)');
  insert.run(event.id, 'web', '值班台', 1, '页面告警：' + event.title, now);
  const targets = managerRecipients(ctx);
  if (targets.length) {
    let ok = false;
    if (ctx.pushNotify) { try { ok = !!(await ctx.pushNotify(targets)); } catch { ok = false; } }
    insert.run(event.id, 'push', targets.join(','), ok ? 1 : 0, ok ? '已投递网页推送' : '未投递（未配置 VAPID 或值班人员未订阅）', now);
  }
  if (ctx.emailNotify) {
    try {
      const result = await ctx.emailNotify({ event, title: event.title, description: event.description, level: event.level, type: event.type });
      insert.run(event.id, 'email', String(result?.target || ''), result?.ok ? 1 : 0, String(result?.message || ''), now);
    } catch (error) {
      insert.run(event.id, 'email', '', 0, '邮件通知失败：' + (error instanceof Error ? error.message : String(error)).slice(0, 120), now);
    }
  }
}

/** @param {any} service @param {any} db @param {{ type: string, title: string, description: string }} ev @param {string} actor */
function matchStandards(service, db, ev, actor) {
  /** @type {{ id: string, title: string, text: string, category: string }[]} */
  const standards = [];
  let rows = [];
  try { rows = /** @type {any[]} */ (db.prepare('SELECT * FROM office_standards ORDER BY doc LIMIT 80').all()); } catch { rows = []; }
  for (const row of rows) {
    let title = String(row.doc || '');
    let text = '';
    try {
      const file = service && typeof service.getDocument === 'function' ? service.getDocument(row.doc, { actor: row.editor || actor || 'system', role: '管理员' }) : null;
      if (file) { if (file.title) title = String(file.title); text = String(file.body || ''); }
    } catch { /* 制度文档不可读时只用编号 */ }
    standards.push({ id: String(row.doc), title, text, category: String(row.category || '') });
  }
  return OM.matchStandards(ev, standards, 3);
}

/** @param {string} source */
function sourceLabel(source) {
  return ({ manual: '人工上报', 'ai-detector': 'AI 检测', 'ai-service': '外部检测服务', sensor: '环境传感器', access: '门禁', system: '系统巡检' })[source] || source || '未知';
}

/**
 * 找到事件时刻正在录制的录像并标记为事件录像。
 * @param {any} db @param {string} eventId @param {string} cameraId @param {string} occurredAt @param {string} now */
function linkRecordingForEvent(db, eventId, cameraId, occurredAt, now) {
  if (!cameraId) return null;
  const rec = /** @type {any} */ (db.prepare("SELECT * FROM monitor_recordings WHERE camera_id=? AND event_id='' AND started_at<=? AND (status='recording' OR ended_at>=?) ORDER BY started_at DESC LIMIT 1").get(cameraId, now, occurredAt));
  if (!rec) return null;
  db.prepare("UPDATE monitor_recordings SET kind='event', event_id=?, updated=? WHERE id=?").run(eventId, now, rec.id);
  return rec.id;
}

/**
 * 创建事件（不负责事务）。会写日志、匹配制度、关联录像、通知并同步声光报警器。
 * @param {any} ctx
 * @param {{ cameraId?: string, zoneId?: string, type: string, level?: string, title?: string, description?: string, confidence?: number, source?: string, bbox?: any, snapshot?: Buffer | null, snapshotMime?: string, occurredAt?: string, actor?: string, retentionDays?: number, allowNoZone?: boolean }} input
 */
async function createEvent(ctx, input) {
  const db = ctx.db;
  const now = ctx.now();
  const camera = input.cameraId ? /** @type {any} */ (db.prepare('SELECT * FROM monitor_cameras WHERE id=?').get(String(input.cameraId))) : null;
  const zoneId = String(input.zoneId || (camera ? camera.zone_id : '') || '');
  const zone = zoneId ? /** @type {any} */ (db.prepare('SELECT * FROM monitor_zones WHERE id=?').get(zoneId)) : null;
  if (zoneId && !zone) throw new Error('监控区域不存在');
  if (!zoneId && !input.allowNoZone) throw new Error('事件缺少监控区域');
  const type = OM.normalizeType(input.type);
  const level = OM.normalizeLevel(type, input.level);
  const actor = input.actor || 'system';
  const title = textValue(input.title, 160) || ((camera ? camera.name : (zone ? zone.name : '监控')) + ' · ' + type);
  const description = textValue(input.description, 800);
  const source = textValue(input.source, 30) || 'manual';
  const occurredAt = validIso(input.occurredAt) || now;
  let snapshotSha = '';
  if (input.snapshot && Buffer.isBuffer(input.snapshot) && input.snapshot.length) {
    const mime = SNAPSHOT_MIMES[String(input.snapshotMime || '').toLowerCase()] ? String(input.snapshotMime).toLowerCase() : 'image/jpeg';
    if (!ctx.media) throw new Error('监控媒体库不可用，无法保存抓拍');
    const stored = ctx.media.put(input.snapshot, { name: 'snapshot-' + type + '-' + now.slice(0, 19).replace(/[:T]/g, '') + '.' + SNAPSHOT_MIMES[mime], mime });
    snapshotSha = stored.sha256;
  }
  const standards = (() => { try { return matchStandards(ctx.service, db, { type, title, description }, actor); } catch { return []; } })();
  const retention = Number(input.retentionDays) > 0 ? Number(input.retentionDays) : (zone ? Number(zone.retention_days) || 30 : 30);
  const id = newId('EV');
  db.prepare(`INSERT INTO monitor_events(id,camera_id,camera_name,zone_id,type,level,title,description,confidence,source,bbox,snapshot_sha,occurred_at,status,related_standards,case_id,retention_days,created_by,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, camera ? camera.id : '', camera ? camera.name : '', zoneId, type, level, title, description,
    Math.max(0, Math.min(1, Number(input.confidence) || 0)), source, JSON.stringify(OM.normalizeBbox(input.bbox)), snapshotSha,
    occurredAt, '待确认', JSON.stringify(standards), '', retention, actor, now, now,
  );
  addLog(db, id, actor, '生成事件', type + ' · ' + level + ' · 来源 ' + sourceLabel(source), now);
  linkRecordingForEvent(db, id, camera ? camera.id : '', occurredAt, now);
  const event = getEventRow(db, id);
  auditCtx(ctx, '监控事件生成', { eventId: id, type, level, zoneId, cameraId: camera ? camera.id : '', source });
  await notifyEvent(ctx, event);
  await syncAlarm(ctx);
  return event;
}

/** @param {any} db @param {string} id */
function getEventRow(db, id) {
  return /** @type {any} */ (db.prepare('SELECT e.*, z.name AS zone_name FROM monitor_events e LEFT JOIN monitor_zones z ON z.id=e.zone_id WHERE e.id=?').get(String(id || '')));
}

/**
 * 同步声光报警器：存在未闭环的严重/紧急事件时开启，全部闭环/忽略后关闭。
 * @param {any} ctx
 */
async function syncAlarm(ctx) {
  const db = ctx.db;
  const active = /** @type {any} */ (db.prepare("SELECT COUNT(*) AS n FROM monitor_events WHERE status IN ('待确认','已确认','已派发','待复查') AND level IN ('严重','紧急')").get());
  const desired = Number(active?.n || 0) > 0;
  const current = getSetting(db, 'alarm_on', '0') === '1';
  if (desired === current) return null;
  setSetting(db, 'alarm_on', desired ? '1' : '0');
  const info = ctx.device && typeof ctx.device.describe === 'function' ? ctx.device.describe() : null;
  let result = { ok: false, configured: false, on: desired, error: '未配置声光报警器' };
  if (ctx.device && typeof ctx.device.setAlarm === 'function' && info && info.alarm && info.alarm.configured) {
    try { result = await ctx.device.setAlarm(desired); } catch (error) { result = { ok: false, configured: true, on: desired, error: error instanceof Error ? error.message : String(error) }; }
    db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)').run('', 'alarm', info.alarm.device || '', result.ok ? 1 : 0, '声光报警器' + (desired ? '开启' : '关闭') + (result.ok ? '成功' : '失败：' + (result.error || '未知错误')), ctx.now());
    auditCtx(ctx, '监控声光报警联动', { on: desired, ok: !!result.ok, device: info.alarm.device || '', pin: info.alarm.pin, error: result.error || '' });
  }
  return result;
}

/** @param {any} ctx @param {any} camera */
function cameraHeartbeat(ctx, camera) {
  const db = ctx.db;
  const now = ctx.now();
  const wasOffline = camera.status !== 'online';
  db.prepare("UPDATE monitor_cameras SET status='online', last_seen=?, updated=? WHERE id=?").run(now, now, camera.id);
  let recovered = '';
  if (wasOffline) {
    const openEv = /** @type {any} */ (db.prepare("SELECT * FROM monitor_events WHERE camera_id=? AND type='设备离线' AND status IN ('待确认','已确认') ORDER BY occurred_at DESC LIMIT 1").get(camera.id));
    if (openEv) {
      db.prepare("UPDATE monitor_events SET status='已闭环', closed_at=?, close_note='设备恢复在线', updated=? WHERE id=?").run(now, now, openEv.id);
      addLog(db, openEv.id, 'system', '设备恢复在线', camera.name, now);
      recovered = openEv.id;
    }
    auditCtx(ctx, '监控设备恢复在线', { cameraId: camera.id, eventId: recovered });
  }
  return { status: 'online', recovered };
}

/** @param {any} ctx @param {any} sensor @param {number} value @param {string} at */
async function applySensorReading(ctx, sensor, value, at) {
  const db = ctx.db;
  const now = at || ctx.now();
  const status = OM.sensorStatus(sensor, value);
  const prev = sensor.status;
  db.prepare('UPDATE monitor_sensors SET value=?, status=?, last_seen=?, updated=? WHERE id=?').run(value, status, now, now, sensor.id);
  db.prepare('INSERT INTO monitor_sensor_readings(sensor_id,value,status,created) VALUES (?,?,?,?)').run(sensor.id, value, status, now);
  db.prepare('DELETE FROM monitor_sensor_readings WHERE sensor_id=? AND id NOT IN (SELECT id FROM monitor_sensor_readings WHERE sensor_id=? ORDER BY id DESC LIMIT 200)').run(sensor.id, sensor.id);
  let eventId = '';
  if (status === '告警' && prev !== '告警') {
    const defaults = OM.SENSOR_TYPES[sensor.type] || { unit: '', min: 0, max: 100 };
    const unit = sensor.unit || defaults.unit || '';
    const min = sensor.min != null ? Number(sensor.min) : defaults.min;
    const max = sensor.max != null ? Number(sensor.max) : defaults.max;
    const level = OM.sensorAlarmLevel(sensor.type, value, max);
    const zone = /** @type {any} */ (db.prepare('SELECT name FROM monitor_zones WHERE id=?').get(sensor.zone_id));
    const ev = await createEvent(ctx, {
      zoneId: sensor.zone_id, type: '环境异常', level,
      title: sensor.name + ' ' + sensor.type + '告警：' + value + unit,
      description: '读数超出阈值（' + min + '–' + max + unit + '），位置：' + (zone ? zone.name : '未分区'),
      source: 'sensor', occurredAt: now, actor: 'system',
    });
    eventId = ev.id;
  }
  auditCtx(ctx, '监控传感器上报', { sensorId: sensor.id, value, status, eventId });
  return { status, eventId, value };
}

/** @param {any} ctx @param {any} door @param {any} input @param {string} at */
async function applyAccess(ctx, door, input, at) {
  const db = ctx.db;
  const now = at || ctx.now();
  const person = textValue(input.person, 60) || '未知人员';
  const method = textValue(input.method, 20) || '未知';
  const rawResult = textValue(input.result, 20) || '通过';
  const result = ['通过', '拒绝', '异常'].includes(rawResult) ? rawResult : '异常';
  const reason = textValue(input.reason, 120);
  const authorized = arrayOf(door.authorized);
  const unauthorized = authorized.length > 0 && result === '通过' && !authorized.includes(person);
  const abnormal = result !== '通过' || unauthorized || /强制|非法|未授权|撬|暴力/.test(reason);
  db.prepare('INSERT INTO monitor_access_logs(door_id,zone_id,person,method,result,reason,at,created) VALUES (?,?,?,?,?,?,?,?)').run(door.id, door.zone_id, person, method, result, reason, now, now);
  db.prepare('UPDATE monitor_doors SET last_activity=?, updated=? WHERE id=?').run(now, now, door.id);
  let eventId = '';
  if (abnormal) {
    const level = /强制|非法|撬|暴力/.test(reason) ? '紧急' : '严重';
    const parts = [];
    if (result === '通过') parts.push(unauthorized ? '名单外人员通行' : '通行异常');
    else parts.push('通行被' + result);
    if (reason) parts.push(reason);
    parts.push('方式：' + method);
    const ev = await createEvent(ctx, {
      zoneId: door.zone_id, type: '门禁异常', level, title: door.name + ' 异常通行：' + person,
      description: parts.join('；'), source: 'access', occurredAt: now, actor: 'system',
    });
    eventId = ev.id;
  }
  return { person, method, result, reason, abnormal, eventId, at: now };
}

/** @param {any} ctx @param {any} door @param {string} state @param {string} at */
async function applyDoorState(ctx, door, state, at) {
  const db = ctx.db;
  const now = at || ctx.now();
  if (state === 'open') {
    const openedAt = door.status === '开启' && door.opened_at ? door.opened_at : now;
    db.prepare("UPDATE monitor_doors SET status='开启', opened_at=?, open_alerted=0, last_activity=?, updated=? WHERE id=?").run(openedAt, now, now, door.id);
    return { status: '开启' };
  }
  if (state === 'closed') {
    db.prepare("UPDATE monitor_doors SET status='关闭', opened_at='', open_alerted=0, last_activity=?, updated=? WHERE id=?").run(now, now, door.id);
    const evs = /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_events WHERE zone_id=? AND type='门禁异常' AND title LIKE ? AND status IN ('待确认','已确认','已派发','待复查')").all(door.zone_id, '门长时间开启：' + door.name + '%'));
    for (const ev of evs) {
      db.prepare("UPDATE monitor_events SET status='已闭环', closed_at=?, close_note='门已关闭', updated=? WHERE id=?").run(now, now, ev.id);
      addLog(db, ev.id, 'system', '门已关闭', door.name, now);
    }
    if (evs.length) await syncAlarm(ctx);
    return { status: '关闭' };
  }
  return { status: door.status };
}

// ---------- 列表输出 ----------

/** @param {any} db @param {any} row @param {{ detail?: boolean }} [options] @returns {any} */
function eventOut(db, row, { detail = false } = {}) {
  if (!row) return null;
  /** @type {any} */
  const out = {
    id: row.id, cameraId: row.camera_id || '', cameraName: row.camera_name || '', zoneId: row.zone_id || '',
    zoneName: row.zone_name || '', type: row.type, level: row.level, title: row.title,
    description: row.description || '', confidence: Number(row.confidence || 0), source: row.source,
    bbox: parseJson(row.bbox, []), occurredAt: row.occurred_at, status: row.status,
    standards: parseJson(row.related_standards, []), caseId: row.case_id || '',
    createdBy: row.created_by || '', created: row.created, updated: row.updated,
    confirmedBy: row.confirmed_by || '', confirmedAt: row.confirmed_at || '',
    closedAt: row.closed_at || '', closeNote: row.close_note || '', ignoredReason: row.ignored_reason || '',
    hasSnapshot: !!row.snapshot_sha, rectification: null,
  };
  const rect = /** @type {any} */ (db.prepare('SELECT * FROM monitor_rectifications WHERE event_id=? ORDER BY created DESC LIMIT 1').get(row.id));
  if (rect) {
    out.rectification = {
      id: rect.id, title: rect.title, assignee: rect.assignee, due: rect.due, status: rect.status, note: rect.note || '',
      createdBy: rect.created_by || '', created: rect.created, updated: rect.updated, doneAt: rect.done_at || '',
      recheckBy: rect.recheck_by || '', recheckAt: rect.recheck_at || '', recheckNote: rect.recheck_note || '',
      remindCount: Number(rect.remind_count || 0),
    };
  }
  if (detail) {
    out.logs = /** @type {any[]} */ (db.prepare('SELECT id,actor,action,note,created FROM monitor_event_logs WHERE event_id=? ORDER BY id').all(row.id));
    out.notices = /** @type {any[]} */ (db.prepare('SELECT id,kind,target,ok,message,created FROM monitor_notices WHERE event_id=? ORDER BY id').all(row.id))
      .map((item) => ({ ...item, ok: !!item.ok }));
  }
  return out;
}

/**
 * 按可见区域与过滤条件查询事件。
 * @param {any} db @param {string} actor @param {string} role @param {any} [filters]
 */
function listEvents(db, actor, role, filters = {}) {
  const zones = visibleZoneList(db, actor, role).map((zone) => zone.id);
  const includeEmpty = baseCaps(role).manage || role === '审计员';
  const clauses = [];
  const args = [];
  const visParts = [];
  if (zones.length) { visParts.push('e.zone_id IN (' + zones.map(() => '?').join(',') + ')'); args.push(...zones); }
  if (includeEmpty) visParts.push("e.zone_id=''");
  if (actor) { visParts.push('e.id IN (SELECT event_id FROM monitor_rectifications WHERE assignee=?)'); args.push(actor); }
  if (!visParts.length) return [];
  clauses.push('(' + visParts.join(' OR ') + ')');
  if (filters.zoneId) {
    if (!zones.includes(filters.zoneId) && !(includeEmpty && filters.zoneId === '')) return [];
    clauses.push('e.zone_id=?'); args.push(filters.zoneId);
  }
  if (filters.cameraId) { clauses.push('e.camera_id=?'); args.push(String(filters.cameraId)); }
  if (filters.status === 'open') { clauses.push("e.status IN ('待确认','已确认','已派发','待复查')"); }
  else if (filters.status === 'rectifying') { clauses.push("e.status IN ('已派发','待复查')"); }
  else if (filters.status === 'overdue') {
    clauses.push("EXISTS (SELECT 1 FROM monitor_rectifications r WHERE r.event_id=e.id AND r.status<>'已完成' AND r.due<>'' AND r.due<?)");
    args.push(cstToday());
  }
  else if (filters.status === 'today') {
    const { from, to } = cstDayBounds(cstToday());
    clauses.push('e.occurred_at BETWEEN ? AND ?');
    args.push(from, to);
  }
  else if (filters.status) { clauses.push('e.status=?'); args.push(String(filters.status)); }
  if (filters.type) { clauses.push('e.type=?'); args.push(String(filters.type)); }
  if (filters.level) { clauses.push('e.level=?'); args.push(String(filters.level)); }
  if (filters.from) { clauses.push('e.occurred_at>=?'); args.push(String(filters.from)); }
  if (filters.to) { clauses.push('e.occurred_at<=?'); args.push(String(filters.to)); }
  if (filters.q) {
    clauses.push('(e.title LIKE ? OR e.description LIKE ? OR e.camera_name LIKE ? OR e.type LIKE ?)');
    const like = '%' + String(filters.q).slice(0, 60) + '%';
    args.push(like, like, like, like);
  }
  const limit = Math.max(1, Math.min(500, Number(filters.limit) || 200));
  const sql = 'SELECT e.*, z.name AS zone_name FROM monitor_events e LEFT JOIN monitor_zones z ON z.id=e.zone_id WHERE '
    + clauses.join(' AND ') + ' ORDER BY e.occurred_at DESC LIMIT ' + limit;
  return /** @type {any[]} */ (db.prepare(sql).all(...args)).map((row) => eventOut(db, row));
}

/** @param {any} db @param {string} actor @param {string} role @param {string} [todayArg] */
function statsFor(db, actor, role, todayArg) {
  const today = todayArg || cstToday();
  const zones = visibleZoneList(db, actor, role);
  const zoneIds = zones.map((zone) => zone.id);
  const includeEmpty = baseCaps(role).manage || role === '审计员';
  let zoneClause = '0=1';
  /** @type {any[]} */
  let zoneArgs = [];
  if (zoneIds.length) {
    zoneClause = includeEmpty ? '(zone_id IN (' + zoneIds.map(() => '?').join(',') + ") OR zone_id='')" : 'zone_id IN (' + zoneIds.map(() => '?').join(',') + ')';
    zoneArgs = zoneIds;
  } else if (includeEmpty) zoneClause = "zone_id=''";
  const events = zoneIds.length || includeEmpty ? /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_events WHERE ' + zoneClause).all(...zoneArgs)) : [];
  const { from: todayFrom, to: todayTo } = cstDayBounds(today);
  const nowMs = Date.now();
  const byType = new Map();
  const byLevel = new Map();
  const trendMap = new Map();
  const days = [];
  for (let i = 6; i >= 0; i -= 1) { const day = shiftDate(today, -i); days.push(day); trendMap.set(day, { date: day, count: 0, closed: 0 }); }
  let todayNew = 0; let pendingConfirm = 0; let openTotal = 0; let rectifying = 0; let overdue = 0; let closedToday = 0;
  let resolveHoursSum = 0; let resolveCount = 0;
  const rectByEvent = new Map();
  if (events.length) {
    const ids = events.map((ev) => ev.id);
    const rects = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_rectifications WHERE event_id IN (' + ids.map(() => '?').join(',') + ')').all(...ids));
    for (const rect of rects) if (!rectByEvent.has(rect.event_id)) rectByEvent.set(rect.event_id, rect);
  }
  for (const ev of events) {
    byType.set(ev.type, (byType.get(ev.type) || 0) + 1);
    if (ev.status === '待确认') pendingConfirm += 1;
    if (OPEN_STATUSES.includes(ev.status)) { openTotal += 1; byLevel.set(ev.level, (byLevel.get(ev.level) || 0) + 1); }
    if (ev.status === '已派发' || ev.status === '待复查') rectifying += 1;
    const rect = rectByEvent.get(ev.id);
    if (rect && rect.status !== '已完成' && rect.due && rect.due < today) overdue += 1;
    if (ev.occurred_at >= todayFrom && ev.occurred_at <= todayTo) todayNew += 1;
    if (ev.closed_at && ev.closed_at >= todayFrom && ev.closed_at <= todayTo) closedToday += 1;
    const cdate = cstDateOf(ev.occurred_at);
    if (trendMap.has(cdate)) trendMap.get(cdate).count += 1;
    if (ev.closed_at) {
      const closeDate = cstDateOf(ev.closed_at);
      if (trendMap.has(closeDate)) trendMap.get(closeDate).closed += 1;
      const delta = (Date.parse(ev.closed_at) - Date.parse(ev.occurred_at)) / 3600000;
      if (Number.isFinite(delta) && delta >= 0) { resolveHoursSum += delta; resolveCount += 1; }
    }
  }
  const camClause = zoneIds.length ? 'WHERE zone_id IN (' + zoneIds.map(() => '?').join(',') + ')' : 'WHERE 0=1';
  const cameras = zoneIds.length ? /** @type {any[]} */ (db.prepare('SELECT status, COUNT(*) AS n FROM monitor_cameras ' + camClause + ' GROUP BY status').all(...zoneIds)) : [];
  let totalCameras = 0; let onlineCameras = 0;
  for (const row of cameras) { totalCameras += Number(row.n); if (row.status === 'online') onlineCameras += Number(row.n); }
  const sensorAlerts = zoneIds.length ? Number(/** @type {any} */ (db.prepare("SELECT COUNT(*) AS n FROM monitor_sensors WHERE status='告警' AND zone_id IN (" + zoneIds.map(() => '?').join(',') + ')').get(...zoneIds))?.n || 0) : 0;
  const openDoors = zoneIds.length ? Number(/** @type {any} */ (db.prepare("SELECT COUNT(*) AS n FROM monitor_doors WHERE status<>'关闭' AND zone_id IN (" + zoneIds.map(() => '?').join(',') + ')').get(...zoneIds))?.n || 0) : 0;
  return {
    today, generatedAt: new Date(nowMs).toISOString(), todayNew, pendingConfirm, openTotal, rectifying, overdue, closedToday,
    total: events.length, byType: [...byType.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    byLevel: OM.LEVELS.slice().reverse().map((level) => ({ level, count: byLevel.get(level) || 0 })),
    trend: days.map((day) => trendMap.get(day)),
    avgResolveHours: resolveCount ? Math.round((resolveHoursSum / resolveCount) * 10) / 10 : 0,
    onlineCameras, totalCameras, sensorAlerts, openDoors,
  };
}

/**
 * 会议室监控：以区域（类型=会议室）为中心，关联会议预约、进行中状态与设备状态。
 * @param {any} db @param {any[]} zones @param {string} today
 */
function roomsFor(db, zones, today) {
  const rooms = [];
  let meetings = [];
  try {
    meetings = /** @type {any[]} */ (db.prepare("SELECT * FROM meetings WHERE status<>'已销毁' AND (status='进行中' OR substr(scheduled_at,1,10)=?)").all(today));
  } catch { meetings = []; }
  for (const zone of zones) {
    if (zone.kind !== '会议室') continue;
    const matches = meetings.filter((/** @type {any} */ meeting) => {
      const location = String(meeting.location || '');
      if (!location) return false;
      return location.includes(zone.name) || zone.name.includes(location) || /会议室/.test(location);
    });
    const inUse = matches.some((/** @type {any} */ meeting) => meeting.status === '进行中');
    const cams = /** @type {any[]} */ (db.prepare('SELECT status FROM monitor_cameras WHERE zone_id=?').all(zone.id));
    const sensors = /** @type {any[]} */ (db.prepare('SELECT status FROM monitor_sensors WHERE zone_id=?').all(zone.id));
    const doors = /** @type {any[]} */ (db.prepare('SELECT status FROM monitor_doors WHERE zone_id=?').all(zone.id));
    const offline = cams.filter((cam) => cam.status !== 'online').length;
    const sensorAlarms = sensors.filter((sensor) => sensor.status === '告警').length;
    rooms.push({
      zoneId: zone.id, name: zone.name, sceneZone: zone.scene_zone || '', inUse, status: inUse ? '使用中' : '空闲',
      meetingsToday: matches.map((/** @type {any} */ meeting) => ({
        id: meeting.id, title: meeting.title, time: String(meeting.scheduled_at || '').slice(11, 16),
        scheduledAt: meeting.scheduled_at, status: meeting.status, owner: meeting.owner || '',
      })),
      cameras: { total: cams.length, online: cams.length - offline, offline },
      sensors: { total: sensors.length, alarm: sensorAlarms },
      doors: { total: doors.length, open: doors.filter((door) => door.status !== '关闭').length },
      equipmentOk: offline === 0 && sensorAlarms === 0 && doors.every((door) => door.status === '关闭'),
    });
  }
  return rooms;
}

// ---------- 巡检 / 归档清理 / 调度 ----------

/** @param {any} ctx @param {any} patrol @param {string} trigger @param {string} actor */
function runPatrol(ctx, patrol, trigger, actor) {
  const db = ctx.db;
  const now = ctx.now();
  const today = cstToday(new Date(now));
  const zoneIds = arrayOf(patrol.zone_ids);
  const zones = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_zones').all());
  const targetZones = zoneIds.length ? zones.filter((zone) => zoneIds.includes(zone.id)) : zones;
  /** @type {{ kind: string, ref: string, name: string, message: string }[]} */
  const findings = [];
  for (const zone of targetZones) {
    for (const cam of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_cameras WHERE zone_id=?').all(zone.id))) {
      if (cam.status !== 'online') findings.push({ kind: 'camera', ref: cam.id, name: cam.name, message: '摄像头离线：' + cam.name + '（' + zone.name + '）' });
    }
    for (const sensor of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_sensors WHERE zone_id=?').all(zone.id))) {
      if (sensor.status === '告警') findings.push({ kind: 'sensor', ref: sensor.id, name: sensor.name, message: '传感器告警：' + sensor.name + ' ' + sensor.type + ' ' + sensor.value + (sensor.unit || '') + '（' + zone.name + '）' });
    }
    for (const door of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_doors WHERE zone_id=?').all(zone.id))) {
      if (door.status !== '关闭') findings.push({ kind: 'door', ref: door.id, name: door.name, message: '门禁未关闭：' + door.name + '（' + door.status + '）' });
    }
    for (const ev of /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_events WHERE zone_id=? AND status IN ('待确认','已确认','已派发','待复查')").all(zone.id))) {
      findings.push({ kind: 'event', ref: ev.id, name: ev.title, message: '未闭环事件：' + ev.title + '（' + ev.status + '）' });
    }
  }
  // 不在任何目标区域内的事件（如存储不足）由管理员巡检时一并检查
  if (!zoneIds.length) {
    for (const ev of /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_events WHERE zone_id='' AND status IN ('待确认','已确认','已派发','待复查')").all())) {
      findings.push({ kind: 'event', ref: ev.id, name: ev.title, message: '系统事件未闭环：' + ev.title + '（' + ev.status + '）' });
    }
  }
  const status = findings.length ? '发现问题' : '正常';
  const run = { id: newId('PR'), patrolId: patrol.id, trigger, actor: actor || 'system', status, findings, started: now, finished: now };
  db.prepare('INSERT INTO monitor_patrol_runs(id,patrol_id,trigger,actor,status,findings,started,finished) VALUES (?,?,?,?,?,?,?,?)')
    .run(run.id, patrol.id, trigger, run.actor, status, JSON.stringify(findings), now, now);
  db.prepare('UPDATE monitor_patrols SET last_run_day=?, updated=? WHERE id=?').run(today, now, patrol.id);
  auditCtx(ctx, '智能巡检', { patrolId: patrol.id, runId: run.id, trigger, status, findings: findings.length });
  return run;
}

/** @param {any} ctx */
function purgeExpired(ctx) {
  const db = ctx.db;
  const nowMs = Date.parse(ctx.now());
  let purged = 0;
  const recordings = /** @type {any[]} */ (db.prepare('SELECT r.*, c.retention_days AS c_ret, c.zone_id AS c_zone FROM monitor_recordings r LEFT JOIN monitor_cameras c ON c.id=r.camera_id').all());
  for (const rec of recordings) {
    const zone = rec.c_zone ? /** @type {any} */ (db.prepare('SELECT retention_days FROM monitor_zones WHERE id=?').get(rec.c_zone)) : null;
    const days = Number(rec.c_ret) > 0 ? Number(rec.c_ret) : (Number(zone && zone.retention_days) || 30);
    if (!(Date.parse(rec.started_at) < nowMs - days * 86400000)) continue;
    if (rec.sha256) {
      const others = Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_recordings WHERE sha256=? AND id<>?').get(rec.sha256, rec.id))?.n || 0);
      if (!others && ctx.media && typeof ctx.media.delete === 'function') { try { ctx.media.delete(rec.sha256); } catch { /* ignore */ } }
    }
    if (rec.status === 'recording' && ctx.media && typeof ctx.media.dropChunks === 'function') { try { ctx.media.dropChunks(rec.id); } catch { /* ignore */ } }
    db.prepare('DELETE FROM monitor_recordings WHERE id=?').run(rec.id);
    purged += 1;
  }
  const events = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_events').all());
  for (const ev of events) {
    const zone = ev.zone_id ? /** @type {any} */ (db.prepare('SELECT retention_days FROM monitor_zones WHERE id=?').get(ev.zone_id)) : null;
    const days = Number(ev.retention_days) > 0 ? Number(ev.retention_days) : (Number(zone && zone.retention_days) || 30);
    if (!(Date.parse(ev.occurred_at) < nowMs - days * 86400000)) continue;
    if (ev.snapshot_sha) {
      const others = Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_events WHERE snapshot_sha=? AND id<>?').get(ev.snapshot_sha, ev.id))?.n || 0);
      if (!others && ctx.media && typeof ctx.media.delete === 'function') { try { ctx.media.delete(ev.snapshot_sha); } catch { /* ignore */ } }
    }
    db.prepare('DELETE FROM monitor_event_logs WHERE event_id=?').run(ev.id);
    db.prepare('DELETE FROM monitor_notices WHERE event_id=?').run(ev.id);
    db.prepare('DELETE FROM monitor_rectifications WHERE event_id=?').run(ev.id);
    db.prepare('DELETE FROM monitor_events WHERE id=?').run(ev.id);
    purged += 1;
  }
  if (purged) auditCtx(ctx, '监控到期清理', { purged });
  return purged;
}

/**
 * 定时调度（60 秒一次）：摄像头离线、存储不足、门长时间开启、巡检到期、整改催办、到期清理。
 * @param {any} db
 * @param {any} [options]
 */
async function dispatch(db, options = {}) {
  if (!db) return { offline: 0, storage: 0, doorOpen: 0, patrolRuns: 0, reminders: 0, purged: 0 };
  prepare(db);
  const nowDate = options.now ? new Date(options.now) : new Date();
  const now = nowDate.toISOString();
  const today = cstToday(nowDate);
  const clock = cstClock(nowDate);
  const ctx = wrapContext({
    db, service: options.service, media: options.media, device: options.device, auth: options.auth,
    pushNotify: options.pushNotify, emailNotify: options.emailNotify,
    audit: options.audit || (options.service && typeof options.service.auditAction === 'function' ? (/** @type {string} */ kind, /** @type {any} */ detail) => { try { options.service.auditAction('system', kind, detail); } catch { /* ignore */ } } : null),
    now: () => now,
  });
  const result = { offline: 0, storage: 0, doorOpen: 0, patrolRuns: 0, reminders: 0, purged: 0 };
  // 1) 摄像头离线
  const offlineSec = Math.max(30, Number(options.offlineSec !== undefined ? options.offlineSec : (process.env.SAFE_OFFICE_MONITOR_OFFLINE_SEC || 180)) || 180);
  for (const camera of /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_cameras WHERE status='online'").all())) {
    const last = Date.parse(camera.last_seen || '');
    if (!Number.isFinite(last) || nowDate.getTime() - last <= offlineSec * 1000) continue;
    db.prepare("UPDATE monitor_cameras SET status='offline', updated=? WHERE id=?").run(now, camera.id);
    const open = /** @type {any} */ (db.prepare("SELECT id FROM monitor_events WHERE camera_id=? AND type='设备离线' AND status IN ('待确认','已确认') LIMIT 1").get(camera.id));
    if (!open) {
      await createEvent(ctx, { cameraId: camera.id, type: '设备离线', title: '摄像头离线：' + camera.name, description: '超过 ' + offlineSec + ' 秒未收到心跳', source: 'system', occurredAt: now, actor: 'system' });
      result.offline += 1;
    }
  }
  // 2) 存储不足
  const limitMb = Math.max(1, Number(options.storageLimitMb !== undefined ? options.storageLimitMb : (process.env.SAFE_OFFICE_MONITOR_STORAGE_MB || 1024)) || 1024);
  let usedBytes = 0;
  if (ctx.media && typeof ctx.media.status === 'function') {
    try { const st = ctx.media.status(); usedBytes = Number(st.mediaBytes || 0) + Number(st.chunkBytes || 0); } catch { usedBytes = 0; }
  }
  if (usedBytes > limitMb * 1024 * 1024) {
    const recent = /** @type {any} */ (db.prepare("SELECT id FROM monitor_events WHERE type='存储不足' AND status IN ('待确认','已确认') LIMIT 1").get());
    if (!recent) {
      await createEvent(ctx, { zoneId: '', allowNoZone: true, type: '存储不足', level: '严重', title: '监控存储空间不足', description: '已使用 ' + (usedBytes / 1048576).toFixed(1) + ' MB，超过上限 ' + limitMb + ' MB', source: 'system', occurredAt: now, actor: 'system' });
      result.storage += 1;
    }
  }
  // 3) 门长时间开启（默认 5 分钟）
  const doorOpenSec = Math.max(10, Number(options.doorOpenSec !== undefined ? options.doorOpenSec : (process.env.SAFE_OFFICE_MONITOR_DOOR_OPEN_SEC || 300)) || 300);
  for (const door of /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_doors WHERE status='开启' AND opened_at<>'' AND open_alerted=0").all())) {
    if (nowDate.getTime() - Date.parse(door.opened_at) <= doorOpenSec * 1000) continue;
    db.prepare('UPDATE monitor_doors SET open_alerted=1, updated=? WHERE id=?').run(now, door.id);
    await createEvent(ctx, { zoneId: door.zone_id, type: '门禁异常', level: '严重', title: '门长时间开启：' + door.name, description: '已持续开启超过 ' + Math.round(doorOpenSec / 60) + ' 分钟', source: 'system', occurredAt: now, actor: 'system' });
    result.doorOpen += 1;
  }
  // 4) 定时巡检
  for (const patrol of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_patrols WHERE enabled=1').all())) {
    if (String(patrol.time_of_day || '') > clock || patrol.last_run_day === today) continue;
    runPatrol(ctx, patrol, 'auto', 'system');
    result.patrolRuns += 1;
  }
  // 5) 整改到期催办（到期前三天/当日/逾期，每日一次）
  const rects = /** @type {any[]} */ (db.prepare("SELECT r.*, e.title AS event_title, e.zone_id AS zone_id FROM monitor_rectifications r JOIN monitor_events e ON e.id=r.event_id WHERE r.status<>'已完成' AND r.notified_day<>?").all(today));
  for (const rect of rects) {
    if (!rect.due) continue;
    const daysLeft = Math.round((Date.parse(rect.due + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
    if (daysLeft > 3) continue;
    let ok = false;
    if (ctx.pushNotify) { try { ok = !!(await ctx.pushNotify([rect.assignee])); } catch { ok = false; } }
    db.prepare('UPDATE monitor_rectifications SET notified_day=?, remind_count=remind_count+1, updated=? WHERE id=?').run(today, now, rect.id);
    db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)')
      .run(rect.event_id, 'push', rect.assignee, ok ? 1 : 0, '整改' + (daysLeft < 0 ? '已逾期 ' : daysLeft === 0 ? '今日到期 ' : daysLeft + ' 天后到期 ') + rect.event_title, now);
    addLog(db, rect.event_id, 'system', daysLeft < 0 ? '整改逾期催办' : '整改到期提醒', rect.assignee + ' · ' + rect.due, now);
    result.reminders += 1;
  }
  // 6) 到期清理
  result.purged += purgeExpired(ctx);
  return result;
}

// ---------- 令牌入口：设备上报 / 监控终端 ----------

/**
 * 设备令牌上报（无需登录会话）：摄像头心跳/检测、传感器读数、门禁通行/门磁状态。
 * @param {any} service @param {any} input @param {any} ErrorType @param {any} media
 * @param {any} [device]
 * @param {any} [options]
 */
async function ingestHandle(service, input, ErrorType, media, device, options = {}) {
  const db = service.store.db;
  prepare(db);
  const nowDate = options.now ? new Date(options.now) : new Date();
  const now = nowDate.toISOString();
  const ctx = wrapContext({
    db, service, media, device, auth: options.auth || null, pushNotify: options.pushNotify, emailNotify: options.emailNotify,
    audit: (/** @type {string} */ kind, /** @type {any} */ detail) => { try { service.auditAction('monitor-ingest', kind, detail); } catch { /* ignore */ } },
    now: () => now,
  });
  const token = textValue(input.token, 200);
  if (!token) throw new ErrorType('BAD_REQUEST', '缺少设备令牌', 400);
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const camera = /** @type {any} */ (db.prepare('SELECT * FROM monitor_cameras WHERE token=?').get(token));
  if (camera) {
    const kind = textValue(input.kind, 30) || 'heartbeat';
    if (kind === 'heartbeat') {
      const res = cameraHeartbeat(ctx, camera);
      await syncAlarm(ctx);
      return { ok: true, kind: 'heartbeat', camera: { id: camera.id, name: camera.name, status: 'online' }, recovered: res.recovered || '' };
    }
    if (kind === 'detection') {
      const threshold = Math.max(0.05, Math.min(0.99, Number(options.detectThreshold !== undefined ? options.detectThreshold : (process.env.SAFE_OFFICE_MONITOR_DETECT_THRESHOLD || 0.6)) || 0.6));
      const cooldownSec = Math.max(0, Number(options.detectCooldownSec !== undefined ? options.detectCooldownSec : (process.env.SAFE_OFFICE_MONITOR_DETECT_COOLDOWN_SEC || 120)) || 120);
      const rawList = Array.isArray(input.detections) ? input.detections : [input];
      const detections = OM.normalizeDetections(rawList, { threshold });
      let snapshot = null; let snapshotMime = '';
      if (input.snapshot) {
        const decoded = decodeImageInput(input.snapshot, 'image/jpeg');
        if (decoded && decoded.buffer.length) { snapshot = decoded.buffer; snapshotMime = decoded.mime; }
      }
      const events = []; const duplicates = [];
      for (const det of detections) {
        const dup = cooldownSec > 0 ? /** @type {any} */ (db.prepare("SELECT id FROM monitor_events WHERE camera_id=? AND type=? AND status='待确认' AND occurred_at>=? ORDER BY occurred_at DESC LIMIT 1").get(camera.id, det.type, new Date(nowDate.getTime() - cooldownSec * 1000).toISOString())) : null;
        if (dup) { duplicates.push(dup.id); continue; }
        const ev = await createEvent(ctx, {
          cameraId: camera.id, type: det.type, level: det.level, title: det.type + '：' + camera.name, description: det.description || ('外部检测服务上报（置信度 ' + det.confidence + '）'),
          confidence: det.confidence, source: 'ai-service', bbox: det.bbox, snapshot, snapshotMime, occurredAt: validIso(input.occurredAt) || now, actor: 'monitor-ingest',
        });
        events.push(ev.id);
      }
      return { ok: true, kind: 'detection', detections: detections.length, events, duplicates };
    }
    fail('不支持的摄像头上报类型');
  }
  const sensor = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE token=?').get(token));
  if (sensor) {
    if (sensor.enabled === 0) throw new ErrorType('CONFLICT', '传感器已停用', 409);
    const value = Number(input.value);
    if (!Number.isFinite(value)) fail('传感器读数无效');
    const res = await applySensorReading(ctx, sensor, value, now);
    return { ok: true, kind: 'sensor', sensorId: sensor.id, status: res.status, value, eventId: res.eventId || '' };
  }
  const door = /** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE token=?').get(token));
  if (door) {
    const kind = textValue(input.kind, 30) || (input.person || input.result ? 'access' : 'door');
    if (kind === 'access') {
      const res = await applyAccess(ctx, door, input, validIso(input.at) || now);
      return { ok: true, kind: 'access', abnormal: res.abnormal, eventId: res.eventId || '' };
    }
    if (kind === 'door') {
      const state = textValue(input.state, 10);
      if (!['open', 'closed'].includes(state)) fail('门磁状态只能是 open 或 closed');
      const res = await applyDoorState(ctx, door, state, now);
      return { ok: true, kind: 'door', status: res.status };
    }
    fail('不支持的门禁上报类型');
  }
  throw new ErrorType('NOT_FOUND', '设备令牌无效', 404);
}

/**
 * 监控值守终端（令牌即凭据）：查看未闭环告警与设备状态，确认告警。
 * @param {any} service @param {any} input @param {any} ErrorType @param {any} [options]
 */
function terminalHandle(service, input, ErrorType, options = {}) {
  const db = service.store.db;
  prepare(db);
  const now = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const today = cstToday(new Date(now));
  const token = textValue(input.key || input.token, 200);
  if (!token) throw new ErrorType('BAD_REQUEST', '缺少监控终端令牌', 400);
  const row = /** @type {any} */ (db.prepare('SELECT * FROM monitor_terminal_tokens WHERE token=? AND revoked=0').get(token));
  if (!row) throw new ErrorType('NOT_FOUND', '监控终端令牌无效或已撤销', 404);
  const action = typeof input.action === 'string' ? input.action : '';
  if (action === 'ack') {
    const ev = /** @type {any} */ (db.prepare('SELECT * FROM monitor_events WHERE id=?').get(String(input.eventId || '')));
    if (!ev) throw new ErrorType('NOT_FOUND', '事件不存在', 404);
    if (ev.status === '待确认') {
      db.prepare("UPDATE monitor_events SET status='已确认', confirmed_by=?, confirmed_at=?, updated=? WHERE id=?").run('terminal:' + row.name, now, now, ev.id);
      addLog(db, ev.id, 'terminal:' + row.name, '终端确认告警', row.name, now);
      try { service.auditAction('terminal:' + row.name, '监控终端确认告警', { eventId: ev.id, terminal: row.name }); } catch { /* ignore */ }
    } else if (ev.status !== '已确认') {
      throw new ErrorType('CONFLICT', '当前状态不可确认（仅待确认告警可确认）', 409);
    }
  } else if (action && action !== 'state') {
    throw new ErrorType('BAD_REQUEST', '未知的终端操作', 400);
  }
  const events = /** @type {any[]} */ (db.prepare("SELECT e.*, z.name AS zone_name FROM monitor_events e LEFT JOIN monitor_zones z ON z.id=e.zone_id WHERE e.status IN ('待确认','已确认','已派发','待复查') ORDER BY CASE e.level WHEN '紧急' THEN 0 WHEN '严重' THEN 1 WHEN '一般' THEN 2 ELSE 3 END, e.occurred_at DESC LIMIT 50").all())
    .map((ev) => eventOut(db, ev));
  const cameras = /** @type {any[]} */ (db.prepare('SELECT c.id,c.name,c.status,c.protocol,c.zone_id,z.name AS zone_name FROM monitor_cameras c LEFT JOIN monitor_zones z ON z.id=c.zone_id ORDER BY z.name, c.name').all());
  const sensors = /** @type {any[]} */ (db.prepare('SELECT s.id,s.name,s.type,s.value,s.unit,s.status,s.zone_id,z.name AS zone_name FROM monitor_sensors s LEFT JOIN monitor_zones z ON z.id=s.zone_id ORDER BY z.name, s.name').all());
  const doors = /** @type {any[]} */ (db.prepare('SELECT d.id,d.name,d.status,d.zone_id,z.name AS zone_name FROM monitor_doors d LEFT JOIN monitor_zones z ON z.id=d.zone_id ORDER BY z.name, d.name').all());
  const rooms = roomsFor(db, /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_zones').all()), today).map((room) => ({ name: room.name, status: room.status, equipmentOk: room.equipmentOk }));
  return {
    mode: 'terminal', name: row.name, today, now, events, cameras, sensors, doors, rooms,
    counts: { open: events.length, pending: events.filter((ev) => ev.status === '待确认').length, offlineCameras: cameras.filter((cam) => cam.status !== 'online').length, sensorAlarms: sensors.filter((sensor) => sensor.status === '告警').length },
  };
}

// ---------- 媒体访问 ----------

/**
 * 录像回放/下载与事件抓拍的访问控制（分别校验 playback / download 授权并写审计）。
 * @param {any} service @param {any} context @param {any} media @param {string} kind @param {string} id @param {boolean} download @param {any} ErrorType
 */
function mediaAccess(service, context, media, kind, id, download, ErrorType) {
  const db = service.store.db;
  prepare(db);
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  if (!actor) throw new ErrorType('UNAUTHORIZED', '请登录后访问监控媒体', 401);
  if (!media) throw new ErrorType('CONFLICT', '监控媒体库不可用', 409);
  if (kind === 'recording') {
    const rec = /** @type {any} */ (db.prepare('SELECT r.*, c.zone_id AS camera_zone FROM monitor_recordings r LEFT JOIN monitor_cameras c ON c.id=r.camera_id WHERE r.id=?').get(String(id || '')));
    if (!rec) throw new ErrorType('NOT_FOUND', '录像不存在', 404);
    const zoneId = rec.zone_id || rec.camera_zone || '';
    const caps = zoneId ? zoneCaps(db, zoneId, actor, role) : baseCaps(role);
    if (download) { if (!caps.download) throw new ErrorType('FORBIDDEN', '无该区域录像下载授权', 403); }
    else if (!caps.playback) throw new ErrorType('FORBIDDEN', '无该区域历史回放授权', 403);
    if (rec.status !== 'ready' || !rec.sha256) throw new ErrorType('CONFLICT', '录像尚未完成', 409);
    const stored = media.get(rec.sha256);
    if (!stored) throw new ErrorType('NOT_FOUND', '录像内容不存在', 404);
    try { service.auditAction(actor, download ? '下载监控录像' : '回放监控录像', { recordingId: rec.id, cameraId: rec.camera_id, sha256: rec.sha256 }); } catch { /* ignore */ }
    return { content: stored.content, mime: rec.mime || stored.mime, filename: rec.name || stored.name, recording: rec };
  }
  if (kind === 'snapshot') {
    const ev = /** @type {any} */ (db.prepare('SELECT * FROM monitor_events WHERE id=?').get(String(id || '')));
    if (!ev) throw new ErrorType('NOT_FOUND', '事件不存在', 404);
    if (!eventVisible(db, ev, actor, role)) throw new ErrorType('FORBIDDEN', '无权访问该区域监控抓拍', 403);
    const caps = ev.zone_id ? zoneCaps(db, ev.zone_id, actor, role) : baseCaps(role);
    if (download) { if (!caps.download) throw new ErrorType('FORBIDDEN', '无该区域抓拍下载授权', 403); }
    else if (!caps.live && !caps.playback) throw new ErrorType('FORBIDDEN', '无该区域实时查看授权', 403);
    if (!ev.snapshot_sha) throw new ErrorType('NOT_FOUND', '该事件没有抓拍图', 404);
    const stored = media.get(ev.snapshot_sha);
    if (!stored) throw new ErrorType('NOT_FOUND', '抓拍内容不存在', 404);
    try { service.auditAction(actor, download ? '下载监控抓拍' : '查看监控抓拍', { eventId: ev.id, sha256: ev.snapshot_sha }); } catch { /* ignore */ }
    return { content: stored.content, mime: stored.mime, filename: stored.name, event: ev };
  }
  throw new ErrorType('BAD_REQUEST', '媒体类型无效', 400);
}

// ---------- 对话式查询 ----------

/** @param {string} text */
function stripQuestion(text) { return String(text || '').replace(/[？?！!。，,、\s]+/g, ''); }

/**
 * @param {any} ctx @param {{ actor: string, role: string }} who @param {string} text
 */
function answerQuery(ctx, who, text) {
  const db = ctx.db;
  const zones = visibleZoneList(db, who.actor, who.role);
  const today = cstToday(new Date(ctx.now()));
  const parsed = OM.parseQuery(text, { zones, today });
  auditCtx(ctx, '监控对话查询', { intent: parsed.intent, timeScope: parsed.timeScope, types: parsed.types, zones: parsed.zoneNames.length });
  const zoneIdsByName = zones.filter((zone) => parsed.zoneNames.includes(zone.name)).map((zone) => zone.id);
  const base = { intent: parsed.intent, timeScope: parsed.timeScope, filters: { zoneNames: parsed.zoneNames, types: parsed.types, statusOpen: parsed.statusOpen, keyword: parsed.keyword } };
  if (!stripQuestion(text)) {
    return { ...base, intent: 'help', answer: '可以这样问我：今天有哪些异常事件？哪些摄像头已经离线？昨晚机房有没有发生告警？哪些安全隐患尚未整改？', items: [], total: 0 };
  }
  if (parsed.intent === 'offline') {
    let cams = /** @type {any[]} */ (db.prepare("SELECT c.*, z.name AS zone_name FROM monitor_cameras c JOIN monitor_zones z ON z.id=c.zone_id WHERE c.status<>'online' ORDER BY z.name, c.name").all())
      .filter((cam) => zones.some((zone) => zone.id === cam.zone_id));
    if (parsed.zoneNames.length) cams = cams.filter((cam) => parsed.zoneNames.includes(cam.zone_name));
    const items = cams.map((cam) => ({ kind: 'camera', id: cam.id, title: cam.name, zone: cam.zone_name, status: cam.status === 'offline' ? '离线' : cam.status, occurredAt: cam.last_seen || '' }));
    const answer = items.length ? '当前有 ' + items.length + ' 路摄像头离线：' + items.map((item) => item.title + '（' + item.zone + '）').join('、') + '。' : '当前没有离线摄像头，全部摄像头在线。';
    return { ...base, answer, items, total: items.length };
  }
  if (parsed.intent === 'unresolved') {
    const rows = listEvents(db, who.actor, who.role, { status: 'open', limit: 200 })
      .filter((ev) => !parsed.zoneNames.length || parsed.zoneNames.includes(ev.zoneName));
    const items = rows.map((ev) => ({
      kind: 'event', id: ev.id, title: ev.title, type: ev.type, level: ev.level, status: ev.status, occurredAt: ev.occurredAt,
      zone: ev.zoneName, assignee: ev.rectification ? ev.rectification.assignee : '', due: ev.rectification ? ev.rectification.due : '',
      overdue: !!(ev.rectification && ev.rectification.status !== '已完成' && ev.rectification.due && ev.rectification.due < today),
    }));
    const answer = items.length
      ? '目前有 ' + items.length + ' 项安全隐患尚未整改闭环：' + items.slice(0, 5).map((item) => item.title + '（' + item.status + (item.assignee ? ' · 责任人 ' + item.assignee : '') + (item.due ? ' · 截止 ' + item.due : '') + '）').join('；') + (items.length > 5 ? ' 等' : '') + '。'
      : '当前没有未整改闭环的安全隐患。';
    return { ...base, answer, items, total: items.length };
  }
  const range = OM.timeScopeRange(parsed.timeScope, today);
  const filters = { from: range ? range.from : '', to: range ? range.to : '', types: parsed.types, statusOpen: parsed.statusOpen, keyword: parsed.keyword };
  let rows = listEvents(db, who.actor, who.role, { from: filters.from, to: filters.to, status: parsed.statusOpen ? 'open' : '', q: parsed.keyword, limit: 200 });
  if (parsed.types.length) rows = rows.filter((ev) => parsed.types.includes(ev.type));
  if (zoneIdsByName.length) rows = rows.filter((ev) => zoneIdsByName.includes(ev.zoneId));
  const items = rows.slice(0, 50).map((ev) => ({ kind: 'event', id: ev.id, title: ev.title, type: ev.type, level: ev.level, status: ev.status, occurredAt: ev.occurredAt, zone: ev.zoneName, camera: ev.cameraName }));
  if (parsed.intent === 'stats') {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const ev of rows) counts[ev.type] = (counts[ev.type] || 0) + 1;
    const detail = Object.entries(counts).map(([type, count]) => type + ' ' + count + ' 条').join('、');
    const answer = (range ? range.label : '近 7 天') + '（' + parsed.zoneNames.join('、') + (parsed.zoneNames.length ? '；' : '') + '所有可见区域）共 ' + rows.length + ' 条告警事件' + (detail ? '：' + detail + '。' : '。');
    return { ...base, answer, items, total: rows.length };
  }
  const scopeLabel = (range ? range.label : '近 7 天') + (parsed.zoneNames.length ? ' · ' + parsed.zoneNames.join('、') : '') + (parsed.types.length ? ' · ' + parsed.types.join('/') : '');
  const answer = items.length
    ? scopeLabel + '共找到 ' + rows.length + ' 条相关事件：' + items.slice(0, 5).map((item) => item.title + '（' + item.level + ' · ' + item.status + '）').join('；') + (items.length > 5 ? ' 等' : '') + '。'
    : scopeLabel + '没有找到符合条件的监控事件。';
  return { ...base, answer, items, total: rows.length };
}

// ---------- 主要动作处理 ----------

/**
 * @param {any} service @param {any} context @param {any} auth @param {any} input @param {any} ErrorType
 * @param {any} [media] @param {any} [device] @param {any} [detector] @param {any} [notify] 可选 { pushNotify, emailNotify, options }
 */
async function handle(service, context, auth, input, ErrorType, media = null, device = null, detector = null, notify = {}) {
  const db = service.store.db;
  prepare(db);
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  const admin = role === '管理员' && !!actor;
  const manage = !!actor && (role === '管理员' || role === '设备助手');
  const now = new Date().toISOString();
  const today = cstToday();
  const action = typeof input?.action === 'string' ? input.action : '';
  /** @param {string} message @returns {never} */
  const fail = (message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  /** @param {string} message @returns {never} */
  const forbid = (message) => { throw new ErrorType('FORBIDDEN', message, 403); };
  /** @param {string} message @returns {never} */
  const notFound = (message) => { throw new ErrorType('NOT_FOUND', message, 404); };
  /** @param {string} message @returns {never} */
  const conflict = (message) => { throw new ErrorType('CONFLICT', message, 409); };
  if (action === 'overview' || action === 'bootstrap') {
    // 只读引导需要登录用户；下面统一要求 actor
  }
  if (!actor) throw new ErrorType('UNAUTHORIZED', '请登录后使用监控中心', 401);
  if (role === '访客') forbid('访客无监控中心权限');
  const users = (auth?.listUsers?.() || []).filter((/** @type {any} */ user) => !user.disabled);
  const userName = (/** @type {string} */ username) => users.find((/** @type {any} */ user) => user.username === username)?.displayName || username;
  const ctx = wrapContext({
    db, service, media, device, auth,
    pushNotify: notify.pushNotify, emailNotify: notify.emailNotify,
    audit: (/** @type {string} */ kind, /** @type {any} */ detail) => { try { service.auditAction(actor, kind, detail); } catch { /* 审计失败不阻断只读查询 */ } },
    now: () => now,
  });
  const zoneById = (/** @type {string} */ id) => /** @type {any} */ (db.prepare('SELECT * FROM monitor_zones WHERE id=?').get(String(id || '')));
  const cameraById = (/** @type {string} */ id) => /** @type {any} */ (db.prepare('SELECT * FROM monitor_cameras WHERE id=?').get(String(id || '')));
  const requireZone = (/** @type {string} */ id) => { const zone = zoneById(id); if (!zone) notFound('监控区域不存在'); return zone; };
  const requireCamera = (/** @type {string} */ id) => { const cam = cameraById(id); if (!cam) notFound('摄像头不存在'); return cam; };
  const requireCameraCap = (/** @type {any} */ cam, /** @type {'live' | 'playback' | 'download'} */ cap) => {
    const caps = zoneCaps(db, cam.zone_id, actor, role);
    if (!caps[cap]) forbid(cap === 'live' ? '无该区域实时查看授权' : cap === 'playback' ? '无该区域历史回放授权' : '无该区域录像下载授权');
    return caps;
  };
  const requireZoneCap = (/** @type {string} */ zoneId, /** @type {'live' | 'playback' | 'download'} */ cap) => {
    if (!zoneId) { if (baseCaps(role).manage || role === '审计员') return baseCaps(role); forbid('无权访问该系统事件'); }
    const caps = zoneCaps(db, zoneId, actor, role);
    if (!caps[cap]) forbid(cap === 'live' ? '无该区域实时查看授权' : cap === 'playback' ? '无该区域历史回放授权' : '无该区域录像下载授权');
    return caps;
  };
  const originOf = () => {
    const fallback = typeof context.origin === 'string' && context.origin ? context.origin : 'http://127.0.0.1:7812';
    return fallback.replace(/\/+$/, '');
  };
  const cameraOut = (/** @type {any} */ cam, /** @type {any} */ zone) => {
    const caps = zone ? zoneCaps(db, zone.id, actor, role) : baseCaps(role);
    return {
      id: cam.id, name: cam.name, zoneId: cam.zone_id, zoneName: zone ? zone.name : '', protocol: cam.protocol, status: cam.status,
      lastSeen: cam.last_seen || '', previewUrl: cam.preview_url || '', hasStream: !!cam.stream_url,
      streamUrl: manage ? cam.stream_url || '' : '', token: manage ? cam.token : '',
      privacyMasks: parseJson(cam.privacy_masks, []), audio: !!cam.audio, recordMode: cam.record_mode || 'manual',
      recordStart: cam.record_start || '', recordEnd: cam.record_end || '', retentionDays: Number(cam.retention_days || 0),
      notice: cam.notice || '', created: cam.created, updated: cam.updated,
      caps: { live: caps.live, playback: caps.playback, download: caps.download },
      activeRecording: /** @type {any} */ (db.prepare("SELECT id FROM monitor_recordings WHERE camera_id=? AND status='recording' LIMIT 1").get(cam.id))?.id || '',
    };
  };
  const sensorOut = (/** @type {any} */ sensor, /** @type {any} */ zone) => ({
    id: sensor.id, name: sensor.name, zoneId: sensor.zone_id, zoneName: zone ? zone.name : '', type: sensor.type, unit: sensor.unit || '',
    value: sensor.value === null || sensor.value === undefined ? null : Number(sensor.value), status: sensor.status,
    min: sensor.min === null || sensor.min === undefined ? null : Number(sensor.min), max: sensor.max === null || sensor.max === undefined ? null : Number(sensor.max),
    enabled: !!sensor.enabled, lastSeen: sensor.last_seen || '', token: manage ? sensor.token : '', created: sensor.created,
  });
  const doorOut = (/** @type {any} */ door, /** @type {any} */ zone) => ({
    id: door.id, name: door.name, zoneId: door.zone_id, zoneName: zone ? zone.name : '', status: door.status,
    lastActivity: door.last_activity || '', openedAt: door.opened_at || '', authorized: manage ? arrayOf(door.authorized) : [],
    token: manage ? door.token : '', created: door.created,
  });
  const visibleZones = visibleZoneList(db, actor, role);
  const visibleIds = new Set(visibleZones.map((zone) => zone.id));
  const eventOrFail = (/** @type {string} */ id) => {
    const row = getEventRow(db, id);
    if (!row) notFound('事件不存在');
    if (!eventVisible(db, row, actor, role)) forbid('无权访问该区域监控事件');
    return row;
  };

  // ---------- 概览 ----------
  if (action === 'overview' || action === 'bootstrap') {
    const zones = visibleZones.map((zone) => ({
      id: zone.id, name: zone.name, kind: zone.kind, level: zone.level, notice: zone.notice || '', retentionDays: Number(zone.retention_days || 30),
      sceneZone: zone.scene_zone || '', audioAllowed: !!zone.audio_allowed, caps: { live: zone.caps.live, playback: zone.caps.playback, download: zone.caps.download, manage: zone.caps.manage },
      cameraCount: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_cameras WHERE zone_id=?').get(zone.id))?.n || 0),
      sensorCount: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_sensors WHERE zone_id=?').get(zone.id))?.n || 0),
      doorCount: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_doors WHERE zone_id=?').get(zone.id))?.n || 0),
      openEvents: Number(/** @type {any} */ (db.prepare("SELECT COUNT(*) AS n FROM monitor_events WHERE zone_id=? AND status IN ('待确认','已确认','已派发','待复查')").get(zone.id))?.n || 0),
      created: zone.created,
    }));
    const allZones = admin || manage ? /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_zones ORDER BY created, name').all()) : visibleZones;
    const cameras = allZones.filter((zone) => visibleIds.has(zone.id)).flatMap((zone) => /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_cameras WHERE zone_id=? ORDER BY created, name').all(zone.id)).map((cam) => cameraOut(cam, zone)));
    const sensors = allZones.filter((zone) => visibleIds.has(zone.id)).flatMap((zone) => /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_sensors WHERE zone_id=? ORDER BY created, name').all(zone.id)).map((sensor) => sensorOut(sensor, zone)));
    const doors = allZones.filter((zone) => visibleIds.has(zone.id)).flatMap((zone) => /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_doors WHERE zone_id=? ORDER BY created, name').all(zone.id)).map((door) => doorOut(door, zone)));
    const accessLogs = visibleIds.size ? /** @type {any[]} */ (db.prepare('SELECT l.*, d.name AS door_name, z.name AS zone_name FROM monitor_access_logs l LEFT JOIN monitor_doors d ON d.id=l.door_id LEFT JOIN monitor_zones z ON z.id=l.zone_id WHERE l.zone_id IN (' + [...visibleIds].map(() => '?').join(',') + ') ORDER BY l.id DESC LIMIT 50').all(...visibleIds)) : [];
    const events = listEvents(db, actor, role, { limit: 100 });
    const stats = statsFor(db, actor, role, today);
    const rooms = roomsFor(db, visibleZones, today);
    const patrols = (admin || manage || role === '审计员') ? /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_patrols ORDER BY created DESC').all()).map((p) => ({ id: p.id, name: p.name, timeOfDay: p.time_of_day, zoneIds: arrayOf(p.zone_ids), enabled: !!p.enabled, lastRunDay: p.last_run_day || '', createdBy: p.created_by || '', created: p.created })) : [];
    const patrolRuns = (admin || manage || role === '审计员') ? /** @type {any[]} */ (db.prepare('SELECT r.*, p.name AS patrol_name FROM monitor_patrol_runs r LEFT JOIN monitor_patrols p ON p.id=r.patrol_id ORDER BY r.started DESC LIMIT 30').all()).map((run) => ({ id: run.id, patrolId: run.patrol_id, patrolName: run.patrol_name || '', trigger: run.trigger, actor: run.actor, status: run.status, findings: parseJson(run.findings, []), started: run.started, finished: run.finished })) : [];
    const grants = admin ? /** @type {any[]} */ (db.prepare('SELECT g.*, z.name AS zone_name FROM monitor_grants g LEFT JOIN monitor_zones z ON z.id=g.zone_id ORDER BY z.name, g.subject_type, g.subject').all()).map((g) => ({ zoneId: g.zone_id, zoneName: g.zone_name || '', subjectType: g.subject_type, subject: g.subject, subjectName: g.subject_type === 'user' ? userName(g.subject) : g.subject, live: !!g.can_live, playback: !!g.can_playback, download: !!g.can_download, grantedBy: g.granted_by || '', created: g.created })) : [];
    const terminalTokens = admin ? /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_terminal_tokens ORDER BY created DESC').all()).map((t) => ({ id: t.id, name: t.name, token: t.revoked ? '' : t.token, revoked: !!t.revoked, createdBy: t.created_by || '', created: t.created, url: t.revoked ? '' : originOf() + '/monitor-terminal.html?key=' + encodeURIComponent(t.token) })) : [];
    const assignees = manage ? users.filter((/** @type {any} */ user) => ASSIGN_ROLES.includes(user.role)).map((/** @type {any} */ user) => ({ username: user.username, displayName: user.displayName || user.username, role: user.role, department: user.department || '' })) : [];
    const mediaStatus = media && typeof media.status === 'function' ? media.status() : null;
    const storageLimitMb = Math.max(1, Number(process.env.SAFE_OFFICE_MONITOR_STORAGE_MB || 1024) || 1024);
    const settings = { alarmOn: getSetting(db, 'alarm_on', '0') === '1' };
    return {
      me: { actor, role, displayName: userName(actor), admin, manage, caps: { live: baseCaps(role).live, playback: baseCaps(role).playback, download: baseCaps(role).download } },
      zones, allZoneNames: /** @type {any[]} */ (db.prepare('SELECT id,name FROM monitor_zones ORDER BY name').all()).filter((z) => admin || manage || visibleIds.has(z.id)),
      cameras, sensors, doors, accessLogs: accessLogs.map((l) => ({ id: l.id, doorId: l.door_id, doorName: l.door_name || '', zoneName: l.zone_name || '', person: l.person, method: l.method, result: l.result, reason: l.reason, at: l.at })),
      events, stats, rooms, patrols, patrolRuns, grants, terminalTokens, assignees,
      settings, mediaStatus, storageLimitMb, emailConfigured: !!notify.emailNotify,
      detector: detector && typeof detector.describe === 'function' ? { configured: true, ...detector.describe() } : { configured: false, kind: '', engine: '', threshold: 0 },
      device: device && typeof device.describe === 'function' ? device.describe() : { alarm: { configured: false, port: '', device: '', pin: null, error: '未配置声光报警器' } },
      options: {
        types: OM.EVENT_TYPES, levels: OM.LEVELS, statuses: OM.STATUSES, zoneKinds: OM.ZONE_KINDS, zoneLevels: ZONE_LEVELS,
        sensorTypes: Object.entries(OM.SENSOR_TYPES).map(([name, spec]) => ({ name, unit: spec.unit, min: spec.min, max: spec.max })),
        protocols: OM.CAMERA_PROTOCOLS, sceneZones: OM.SCENE_ZONES, recordModes: { manual: '仅手动/事件录像', continuous: '定时录像（持续）', worktime: '定时录像（时间段）' },
        recordKinds: RECORD_KINDS, roles: TERMINAL_ROLES,
      },
      today, now, origin: originOf(),
    };
  }

  // ---------- 区域 ----------
  if (action === 'zone-save') {
    if (!admin) forbid('仅管理员可维护监控区域');
    const name = textValue(input.name, 60);
    if (!name) fail('请填写区域名称');
    const kind = OM.ZONE_KINDS.includes(input.kind) ? input.kind : '办公区';
    const level = ZONE_LEVELS.includes(input.level) ? input.level : '内部';
    const notice = textValue(input.notice, 300) || '本区域已安装视频监控，请注意行为规范';
    const retentionDays = Math.max(1, Math.min(3650, intValue(input, 'retentionDays', 30)));
    const sceneZone = OM.SCENE_ZONES.includes(input.sceneZone) ? input.sceneZone : '';
    const audioAllowed = input.audioAllowed === true && String(process.env.SAFE_OFFICE_MONITOR_ALLOW_AUDIO || '') === '1' ? 1 : 0;
    const id = typeof input.id === 'string' && input.id ? String(input.id) : newId('ZN');
    const existing = typeof input.id === 'string' && input.id ? zoneById(input.id) : null;
    if (existing) {
      db.prepare('UPDATE monitor_zones SET name=?, kind=?, level=?, notice=?, retention_days=?, scene_zone=?, audio_allowed=?, updated=? WHERE id=?')
        .run(name, kind, level, notice, retentionDays, sceneZone, audioAllowed, now, id);
      auditCtx(ctx, '更新监控区域', { zoneId: id, name });
    } else {
      db.prepare('INSERT INTO monitor_zones(id,name,kind,level,notice,retention_days,scene_zone,audio_allowed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, name, kind, level, notice, retentionDays, sceneZone, audioAllowed, now, now);
      auditCtx(ctx, '新建监控区域', { zoneId: id, name, kind });
    }
    return { id };
  }
  if (action === 'zone-delete') {
    if (!admin) forbid('仅管理员可删除监控区域');
    const zone = requireZone(textValue(input.id, 60));
    const counts = {
      cameras: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_cameras WHERE zone_id=?').get(zone.id))?.n || 0),
      sensors: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_sensors WHERE zone_id=?').get(zone.id))?.n || 0),
      doors: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_doors WHERE zone_id=?').get(zone.id))?.n || 0),
      events: Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_events WHERE zone_id=?').get(zone.id))?.n || 0),
    };
    if (counts.cameras || counts.sensors || counts.doors || counts.events) conflict('该区域下仍有摄像头/传感器/门禁/事件，无法删除');
    db.prepare('DELETE FROM monitor_grants WHERE zone_id=?').run(zone.id);
    db.prepare('DELETE FROM monitor_zones WHERE id=?').run(zone.id);
    auditCtx(ctx, '删除监控区域', { zoneId: zone.id, name: zone.name });
    return { ok: true };
  }

  // ---------- 摄像头 ----------
  if (action === 'camera-save') {
    if (!manage) forbid('仅管理员或设备助手可维护摄像头');
    const name = textValue(input.name, 60);
    if (!name) fail('请填写摄像头名称');
    const zone = requireZone(textValue(input.zoneId, 60));
    const protocol = CAMERA_PROTOCOLS.includes(input.protocol) ? input.protocol : 'browser';
    const streamUrl = textValue(input.streamUrl, 500);
    if (streamUrl && !/^(rtsp|rtsps|https?):\/\//i.test(streamUrl)) fail('视频流地址需为 rtsp://、rtsps:// 或 http(s):// 开头');
    const previewUrl = textValue(input.previewUrl, 500);
    if (previewUrl && !/^https?:\/\//i.test(previewUrl)) fail('预览地址需为 http(s):// 开头（如网关转出的 HLS/WebRTC 地址）');
    if (protocol === 'browser' && streamUrl) fail('浏览器摄像头不需要 RTSP 流地址');
    const rawMasks = Array.isArray(input.privacyMasks) ? input.privacyMasks : [];
    if (rawMasks.length > 10) fail('隐私遮挡区域最多 10 个');
    const masks = rawMasks.map((/** @type {any} */ mask) => {
      const x = Number(mask && mask.x); const y = Number(mask && mask.y); const w = Number(mask && mask.w); const h = Number(mask && mask.h);
      if (![x, y, w, h].every((v) => Number.isFinite(v) && v >= 0 && v <= 1) || w <= 0 || h <= 0) fail('隐私遮挡区域需为 0–1 之间的 x/y/w/h');
      return { x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, w: Math.round(w * 1000) / 1000, h: Math.round(h * 1000) / 1000 };
    });
    if (input.audio === true && String(process.env.SAFE_OFFICE_MONITOR_ALLOW_AUDIO || '') !== '1') fail('环境音频采集默认关闭（需 SAFE_OFFICE_MONITOR_ALLOW_AUDIO=1 且区域允许）');
    const audio = input.audio === true && zone.audio_allowed ? 1 : 0;
    const recordMode = ['manual', 'continuous', 'worktime'].includes(input.recordMode) ? input.recordMode : 'manual';
    const recordStart = textValue(input.recordStart, 5); const recordEnd = textValue(input.recordEnd, 5);
    if (recordMode === 'worktime' && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(recordStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(recordEnd) || recordStart >= recordEnd)) fail('定时录像时间段无效（HH:MM，开始早于结束）');
    const retentionDays = Math.max(0, Math.min(3650, intValue(input, 'retentionDays', 0)));
    const notice = textValue(input.notice, 300) || zone.notice || '';
    const id = typeof input.id === 'string' && input.id ? String(input.id) : newId('CAM');
    const existing = typeof input.id === 'string' && input.id ? cameraById(input.id) : null;
    if (existing) {
      db.prepare('UPDATE monitor_cameras SET name=?, zone_id=?, protocol=?, stream_url=?, preview_url=?, privacy_masks=?, audio=?, record_mode=?, record_start=?, record_end=?, retention_days=?, notice=?, updated=? WHERE id=?')
        .run(name, zone.id, protocol, streamUrl, previewUrl, JSON.stringify(masks), audio, recordMode, recordStart, recordEnd, retentionDays, notice, now, id);
      auditCtx(ctx, '更新监控摄像头', { cameraId: id, name, zoneId: zone.id, protocol });
    } else {
      const token = newToken();
      db.prepare('INSERT INTO monitor_cameras(id,name,zone_id,protocol,stream_url,preview_url,status,last_seen,token,privacy_masks,audio,record_mode,record_start,record_end,retention_days,notice,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, name, zone.id, protocol, streamUrl, previewUrl, 'online', now, token, JSON.stringify(masks), audio, recordMode, recordStart, recordEnd, retentionDays, notice, now, now);
      auditCtx(ctx, '接入监控摄像头', { cameraId: id, name, zoneId: zone.id, protocol });
    }
    return { id, camera: cameraOut(requireCamera(id), zone) };
  }
  if (action === 'camera-delete') {
    if (!manage) forbid('仅管理员或设备助手可删除摄像头');
    const cam = requireCamera(textValue(input.id, 60));
    for (const rec of /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_recordings WHERE camera_id=? AND status='recording'").all(cam.id))) {
      if (media && typeof media.dropChunks === 'function') { try { media.dropChunks(rec.id); } catch { /* ignore */ } }
    }
    db.prepare('DELETE FROM monitor_recordings WHERE camera_id=?').run(cam.id);
    db.prepare('DELETE FROM monitor_cameras WHERE id=?').run(cam.id);
    auditCtx(ctx, '删除监控摄像头', { cameraId: cam.id, name: cam.name });
    return { ok: true };
  }
  if (action === 'camera-token') {
    if (!manage) forbid('仅管理员或设备助手可重置摄像头令牌');
    const cam = requireCamera(textValue(input.id, 60));
    const token = newToken();
    db.prepare('UPDATE monitor_cameras SET token=?, updated=? WHERE id=?').run(token, now, cam.id);
    auditCtx(ctx, '重置摄像头令牌', { cameraId: cam.id });
    return { token };
  }
  if (action === 'camera-heartbeat') {
    const cam = requireCamera(textValue(input.cameraId || input.id, 60));
    requireCameraCap(cam, 'live');
    const res = cameraHeartbeat(ctx, cam);
    if (res.recovered) await syncAlarm(ctx);
    return { ok: true, status: res.status, recovered: res.recovered || '' };
  }

  // ---------- 录像 ----------
  if (action === 'record-start') {
    const cam = requireCamera(textValue(input.cameraId, 60));
    requireCameraCap(cam, 'live');
    const kind = ['manual', 'continuous', 'event'].includes(input.kind) ? input.kind : 'manual';
    const mime = RECORD_MIMES[String(input.mime || 'video/webm').toLowerCase()] ? String(input.mime || 'video/webm').toLowerCase() : 'video/webm';
    const active = /** @type {any} */ (db.prepare("SELECT id FROM monitor_recordings WHERE camera_id=? AND status='recording' LIMIT 1").get(cam.id));
    if (active) conflict('该摄像头已有进行中的录像，请先结束');
    const id = newId('REC');
    db.prepare("INSERT INTO monitor_recordings(id,camera_id,zone_id,kind,name,mime,status,started_at,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, cam.id, cam.zone_id, kind, '监控录像-' + cam.name + '-' + now.slice(0, 19).replace(/[:T]/g, '') + '.' + RECORD_MIMES[mime], mime, 'recording', now, actor, now, now);
    auditCtx(ctx, '开始监控录像', { recordingId: id, cameraId: cam.id, kind });
    return { recording: { id, cameraId: cam.id, kind, mime, status: 'recording', startedAt: now } };
  }
  if (action === 'record-chunk') {
    const rec = /** @type {any} */ (db.prepare('SELECT * FROM monitor_recordings WHERE id=?').get(String(input.recordingId || '')));
    if (!rec) notFound('录像不存在');
    if (rec.status !== 'recording') conflict('录像已结束');
    const cam = cameraById(rec.camera_id);
    if (!cam) notFound('摄像头不存在');
    requireCameraCap(cam, 'live');
    if (rec.created_by && rec.created_by !== actor && !manage) forbid('仅录像发起人可上传分片');
    const seq = Number(input.seq);
    if (!Number.isInteger(seq) || seq < 0 || seq > 100000) fail('分片序号无效');
    const buffer = Buffer.from(String(input.data || ''), 'base64');
    if (!buffer.length) fail('分片内容为空');
    if (buffer.length > MAX_CHUNK_BYTES) fail('单个分片不能超过 2 MB');
    if (!media) conflict('监控媒体库不可用');
    const before = media.chunkInfo(rec.id);
    if (Number(before.bytes || 0) + buffer.length > 200 * 1024 * 1024) fail('录像超过 200 MB 上限');
    const info = media.putChunk(rec.id, seq, buffer, now);
    db.prepare('UPDATE monitor_recordings SET updated=? WHERE id=?').run(now, rec.id);
    return { chunks: info };
  }
  if (action === 'record-finish') {
    const rec = /** @type {any} */ (db.prepare('SELECT * FROM monitor_recordings WHERE id=?').get(String(input.recordingId || '')));
    if (!rec) notFound('录像不存在');
    if (rec.status !== 'recording') conflict('录像已结束');
    const cam = cameraById(rec.camera_id);
    if (!cam) notFound('摄像头不存在');
    requireCameraCap(cam, 'live');
    if (rec.created_by && rec.created_by !== actor && !manage) forbid('仅录像发起人可结束录像');
    if (!media) conflict('监控媒体库不可用');
    const buffer = media.assembleChunks(rec.id);
    if (!buffer || !buffer.length) { conflict('没有收到录像分片'); }
    const mime = RECORD_MIMES[rec.mime] ? rec.mime : 'video/webm';
    const stored = media.put(buffer, { name: rec.name, mime });
    const durationMs = Math.max(0, Math.min(86400000, Number(input.durationMs) || 0));
    db.prepare("UPDATE monitor_recordings SET status='ready', sha256=?, size=?, duration_ms=?, ended_at=?, updated=? WHERE id=?")
      .run(stored.sha256, buffer.length, durationMs, now, now, rec.id);
    // 事件录像：录像时间段内有该摄像头事件且尚未关联录像 → 关联为事件录像
    const ev = /** @type {any} */ (db.prepare("SELECT * FROM monitor_events WHERE camera_id=? AND occurred_at>=? AND occurred_at<=? AND id NOT IN (SELECT event_id FROM monitor_recordings WHERE event_id<>'') ORDER BY occurred_at LIMIT 1").get(cam.id, rec.started_at, now));
    if (ev) {
      db.prepare("UPDATE monitor_recordings SET kind='event', event_id=?, updated=? WHERE id=?").run(ev.id, now, rec.id);
      addLog(db, ev.id, actor, '关联事件录像', rec.id, now);
    }
    auditCtx(ctx, '保存监控录像', { recordingId: rec.id, cameraId: cam.id, bytes: buffer.length, sha256: stored.sha256, eventId: ev ? ev.id : '' });
    const row = /** @type {any} */ (db.prepare('SELECT * FROM monitor_recordings WHERE id=?').get(rec.id));
    return { recording: recordingOut(row, cam) };
  }
  if (action === 'record-discard') {
    const rec = /** @type {any} */ (db.prepare('SELECT * FROM monitor_recordings WHERE id=?').get(String(input.recordingId || '')));
    if (!rec) notFound('录像不存在');
    if (rec.status !== 'recording') conflict('录像已结束');
    if (rec.created_by && rec.created_by !== actor && !manage) forbid('仅录像发起人可放弃录像');
    if (media && typeof media.dropChunks === 'function') { try { media.dropChunks(rec.id); } catch { /* ignore */ } }
    db.prepare('DELETE FROM monitor_recordings WHERE id=?').run(rec.id);
    auditCtx(ctx, '放弃监控录像', { recordingId: rec.id, cameraId: rec.camera_id });
    return { ok: true };
  }
  if (action === 'record-list') {
    const filterCam = textValue(input.cameraId, 60);
    const rows = /** @type {any[]} */ (db.prepare('SELECT r.*, c.name AS camera_name, c.zone_id AS camera_zone, z.name AS zone_name FROM monitor_recordings r LEFT JOIN monitor_cameras c ON c.id=r.camera_id LEFT JOIN monitor_zones z ON z.id=COALESCE(NULLIF(r.zone_id,\'\'), c.zone_id) ORDER BY r.started_at DESC LIMIT 200').all());
    const out = [];
    for (const row of rows) {
      const zoneId = row.zone_id || row.camera_zone || '';
      if (zoneId && !visibleIds.has(zoneId)) continue;
      if (!zoneId && !(manage || role === '审计员')) continue;
      if (filterCam && row.camera_id !== filterCam) continue;
      const caps = zoneId ? zoneCaps(db, zoneId, actor, role) : baseCaps(role);
      if (!caps.live && !caps.playback && !caps.download) continue;
      out.push(recordingOut(row, { id: row.camera_id, name: row.camera_name || '' }, caps, zoneId));
    }
    return { items: out };
  }
  if (action === 'record-delete') {
    if (!manage) forbid('仅管理员或设备助手可删除录像');
    const rec = /** @type {any} */ (db.prepare('SELECT * FROM monitor_recordings WHERE id=?').get(String(input.id || '')));
    if (!rec) notFound('录像不存在');
    if (rec.status === 'recording') conflict('请先结束录像');
    if (rec.sha256) {
      const others = Number(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM monitor_recordings WHERE sha256=? AND id<>?').get(rec.sha256, rec.id))?.n || 0);
      if (!others && media && typeof media.delete === 'function') { try { media.delete(rec.sha256); } catch { /* ignore */ } }
    }
    db.prepare('DELETE FROM monitor_recordings WHERE id=?').run(rec.id);
    auditCtx(ctx, '删除监控录像', { recordingId: rec.id, cameraId: rec.camera_id });
    return { ok: true };
  }

  // ---------- 事件 ----------
  if (action === 'event-list') {
    const items = listEvents(db, actor, role, {
      status: ['open', 'today', 'overdue', 'rectifying'].includes(input.status) || OM.STATUSES.includes(input.status) ? input.status : '',
      type: OM.EVENT_TYPES.includes(input.type) ? input.type : '',
      level: OM.LEVELS.includes(input.level) ? input.level : '',
      zoneId: textValue(input.zoneId, 60), cameraId: textValue(input.cameraId, 60),
      from: validIso(input.from), to: validIso(input.to), q: textValue(input.q, 60),
      limit: intValue(input, 'limit', 200),
    });
    return { items, total: items.length };
  }
  if (action === 'alert-count') {
    const events = listEvents(db, actor, role, { limit: 200 });
    const open = events.filter((ev) => OPEN_STATUSES.includes(ev.status));
    return { pendingConfirm: open.filter((ev) => ev.status === '待确认').length, open: open.length, todayNew: events.filter((ev) => cstDateOf(ev.occurredAt) === today).length, latest: open.slice(0, 8) };
  }
  if (action === 'event-detail') {
    const row = eventOrFail(textValue(input.id, 60));
    const out = eventOut(db, row, { detail: true });
    const zoneId = row.zone_id || '';
    const caps = zoneId ? zoneCaps(db, zoneId, actor, role) : baseCaps(role);
    const rect = out.rectification;
    out.permissions = {
      canConfirm: row.status === '待确认' && (manage || (!!row.zone_id && caps.live && role !== '审计员')),
      canIgnore: ['待确认', '已确认'].includes(row.status) && manage,
      canAssign: row.status === '已确认' && manage,
      canSubmit: !!rect && rect.assignee === actor && rect.status === '待整改',
      canRecheck: !!rect && rect.status === '待复核' && manage && rect.assignee !== actor,
      canDownload: caps.download,
      canViewSnapshot: caps.live || caps.playback,
    };
    const clip = /** @type {any} */ (db.prepare('SELECT id, name, mime, size, duration_ms, status FROM monitor_recordings WHERE event_id=? ORDER BY started_at DESC LIMIT 1').get(row.id));
    out.clip = clip ? { id: clip.id, name: clip.name, mime: clip.mime, size: Number(clip.size || 0), durationMs: Number(clip.duration_ms || 0), canPlay: caps.playback, canDownload: caps.download } : null;
    const cam = row.camera_id ? cameraById(row.camera_id) : null;
    out.privacyMasks = cam ? parseJson(cam.privacy_masks, []) : [];
    return { event: out, camera: cam ? { id: cam.id, name: cam.name, zoneId: cam.zone_id } : null };
  }
  if (action === 'event-create') {
    if (!manage) forbid('仅管理员或设备助手可人工上报事件');
    const cam = input.cameraId ? requireCamera(textValue(input.cameraId, 60)) : null;
    if (cam) requireCameraCap(cam, 'live');
    const zoneId = cam ? cam.zone_id : textValue(input.zoneId, 60);
    if (!zoneId) fail('请选择摄像头或区域');
    requireZone(zoneId);
    const type = OM.normalizeType(input.type);
    if (type === '其他' && !textValue(input.title, 160)) fail('请填写事件标题');
    let snapshot = null; let snapshotMime = '';
    if (input.snapshot) {
      const decoded = decodeImageInput(input.snapshot, 'image/jpeg');
      if (!decoded || !decoded.buffer.length) fail('抓拍图无效或超过 2 MB（仅支持 JPEG/PNG/WebP）');
      snapshot = decoded.buffer; snapshotMime = decoded.mime;
    }
    const ev = await createEvent(ctx, {
      cameraId: cam ? cam.id : '', zoneId, type, level: OM.normalizeLevel(type, input.level),
      title: textValue(input.title, 160), description: textValue(input.description, 800),
      confidence: Number(input.confidence) || 0, source: 'manual', bbox: input.bbox, snapshot, snapshotMime,
      occurredAt: validIso(input.occurredAt) || now, actor,
    });
    return { event: eventOut(db, ev), detail: eventOut(db, ev, { detail: true }) };
  }
  if (action === 'analyze-frame') {
    const cam = requireCamera(textValue(input.cameraId, 60));
    requireCameraCap(cam, 'live');
    if (!detector || typeof detector.analyze !== 'function') conflict('未配置 AI 检测服务（SAFE_OFFICE_MONITOR_DETECTOR_URL 或 SAFE_OFFICE_MONITOR_DETECTOR_CMD）');
    const decoded = decodeImageInput(input.image, 'image/jpeg');
    if (!decoded || !decoded.buffer.length) fail('抓拍图无效或超过 2 MB（仅支持 JPEG/PNG/WebP）');
    let result;
    try {
      result = await Promise.resolve().then(() => detector.analyze({ cameraId: cam.id, buffer: decoded.buffer, mime: decoded.mime }));
    } catch (error) {
      auditCtx(ctx, '监控 AI 检测失败', { cameraId: cam.id, message: (error instanceof Error ? error.message : String(error)).slice(0, 120) });
      throw new ErrorType('BAD_GATEWAY', 'AI 检测失败：' + (error instanceof Error ? error.message : String(error)).slice(0, 160), 502);
    }
    const detections = OM.normalizeDetections(Array.isArray(result?.detections) ? result.detections : [], { threshold: 0 });
    const engine = String(result?.engine || 'detector');
    const cooldownSec = Math.max(0, Number(process.env.SAFE_OFFICE_MONITOR_DETECT_COOLDOWN_SEC || 120) || 120);
    const events = []; const duplicates = [];
    for (const det of detections) {
      const dup = cooldownSec > 0 ? /** @type {any} */ (db.prepare("SELECT id FROM monitor_events WHERE camera_id=? AND type=? AND status='待确认' AND occurred_at>=? ORDER BY occurred_at DESC LIMIT 1").get(cam.id, det.type, new Date(Date.now() - cooldownSec * 1000).toISOString())) : null;
      if (dup) { duplicates.push(dup.id); continue; }
      const ev = await createEvent(ctx, {
        cameraId: cam.id, type: det.type, level: det.level || OM.normalizeLevel(det.type), title: det.type + '：' + cam.name,
        description: det.description || ('AI 检测（' + engine + '，置信度 ' + det.confidence + '）'), confidence: det.confidence,
        source: 'ai-detector', bbox: det.bbox, snapshot: decoded.buffer, snapshotMime: decoded.mime, occurredAt: now, actor,
      });
      events.push(ev.id);
    }
    auditCtx(ctx, '监控 AI 视频检测', { cameraId: cam.id, engine, detections: detections.length, events: events.length, duplicates: duplicates.length });
    return { engine, detections, events, duplicates, items: events.map((id) => eventOut(db, getEventRow(db, id))) };
  }
  if (action === 'event-confirm') {
    const row = eventOrFail(textValue(input.id, 60));
    const confirmCaps = row.zone_id ? zoneCaps(db, row.zone_id, actor, role) : baseCaps(role);
    if (!manage && (!row.zone_id || !confirmCaps.live || role === '审计员')) forbid('无该区域实时查看授权或管理权限（审计员只读）');
    if (row.status !== '待确认') conflict('仅待确认事件可确认');
    db.prepare("UPDATE monitor_events SET status='已确认', confirmed_by=?, confirmed_at=?, updated=? WHERE id=?").run(actor, now, now, row.id);
    addLog(db, row.id, actor, '人工确认风险', textValue(input.note, 200), now);
    auditCtx(ctx, '监控事件人工确认', { eventId: row.id, type: row.type, level: row.level });
    return { event: eventOut(db, getEventRow(db, row.id), { detail: true }) };
  }
  if (action === 'event-ignore') {
    const row = eventOrFail(textValue(input.id, 60));
    if (!manage) forbid('仅管理员或设备助手可忽略事件');
    if (!['待确认', '已确认'].includes(row.status)) conflict('当前状态不可忽略');
    const reason = textValue(input.reason, 200) || '人工判定为误报';
    db.prepare("UPDATE monitor_events SET status='已忽略', ignored_reason=?, updated=? WHERE id=?").run(reason, now, row.id);
    addLog(db, row.id, actor, '忽略事件', reason, now);
    auditCtx(ctx, '忽略监控事件', { eventId: row.id, reason });
    await syncAlarm(ctx);
    return { event: eventOut(db, getEventRow(db, row.id), { detail: true }) };
  }
  if (action === 'event-assign') {
    if (!manage) forbid('仅管理员或设备助手可分派整改任务');
    const row = eventOrFail(textValue(input.id, 60));
    if (row.status !== '已确认') conflict('请先确认风险后再分派整改任务');
    const assignee = textValue(input.assignee, 60);
    const target = users.find((/** @type {any} */ user) => user.username === assignee);
    if (!target || !ASSIGN_ROLES.includes(target.role)) fail('请选择有效的整改责任人（员工/管理员/设备助手）');
    const due = textValue(input.due, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || !Number.isFinite(Date.parse(due)) || new Date(due + 'T00:00:00Z').toISOString().slice(0, 10) !== due) fail('请指定有效期限（YYYY-MM-DD）');
    if (due < today) fail('整改期限不能早于今天');
    const activeRect = /** @type {any} */ (db.prepare("SELECT id FROM monitor_rectifications WHERE event_id=? AND status<>'已完成'").get(row.id));
    if (activeRect) conflict('该事件已有进行中的整改任务');
    const note = textValue(input.note, 300) || ('请整改：' + row.title);
    const id = newId('RT');
    db.prepare("INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,note,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(id, row.id, row.title, assignee, due, '待整改', note, actor, now, now);
    db.prepare("UPDATE monitor_events SET status='已派发', case_id=?, updated=? WHERE id=?").run(textValue(input.caseId, 64) || row.case_id || '', now, row.id);
    addLog(db, row.id, actor, '分派整改', assignee + ' · ' + due + (note ? ' · ' + note : ''), now);
    auditCtx(ctx, '分派监控整改任务', { eventId: row.id, rectificationId: id, assignee, due });
    let pushOk = false;
    if (ctx.pushNotify) { try { pushOk = !!(await ctx.pushNotify([assignee])); } catch { pushOk = false; } }
    db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)').run(row.id, 'push', assignee, pushOk ? 1 : 0, '整改任务：' + row.title + '（截止 ' + due + '）', now);
    return { rectification: { id, assignee, due, status: '待整改', title: row.title }, event: eventOut(db, getEventRow(db, row.id), { detail: true }) };
  }
  if (action === 'rectify-submit') {
    const row = eventOrFail(textValue(input.id, 60));
    const rect = /** @type {any} */ (db.prepare("SELECT * FROM monitor_rectifications WHERE event_id=? AND status<>'已完成' ORDER BY created DESC LIMIT 1").get(row.id));
    if (!rect) notFound('该事件没有进行中的整改任务');
    if (rect.assignee !== actor) forbid('仅整改责任人可提交整改');
    if (rect.status !== '待整改') conflict('当前整改状态不可提交');
    const note = textValue(input.note, 500) || '已完成整改';
    db.prepare("UPDATE monitor_rectifications SET status='待复核', note=?, done_at=?, updated=? WHERE id=?").run(note, now, now, rect.id);
    db.prepare("UPDATE monitor_events SET status='待复查', updated=? WHERE id=?").run(now, row.id);
    addLog(db, row.id, actor, '提交整改', note, now);
    auditCtx(ctx, '提交监控整改', { eventId: row.id, rectificationId: rect.id });
    return { event: eventOut(db, getEventRow(db, row.id), { detail: true }) };
  }
  if (action === 'rectify-recheck') {
    if (!manage) forbid('仅管理员或设备助手可复查整改');
    const row = eventOrFail(textValue(input.id, 60));
    const rect = /** @type {any} */ (db.prepare("SELECT * FROM monitor_rectifications WHERE event_id=? AND status<>'已完成' ORDER BY created DESC LIMIT 1").get(row.id));
    if (!rect) notFound('该事件没有待复查的整改任务');
    if (rect.assignee === actor) forbid('整改责任人与复查人不能是同一人');
    if (rect.status !== '待复核') conflict('当前整改状态不可复查');
    const pass = input.pass === true;
    const note = textValue(input.note, 500) || (pass ? '复查通过' : '复查未通过');
    if (pass) {
      db.prepare("UPDATE monitor_rectifications SET status='已完成', recheck_by=?, recheck_at=?, recheck_note=?, updated=? WHERE id=?").run(actor, now, note, now, rect.id);
      db.prepare("UPDATE monitor_events SET status='已闭环', closed_at=?, close_note=?, updated=? WHERE id=?").run(now, note, now, row.id);
      addLog(db, row.id, actor, '复查通过 · 事件闭环', note, now);
      auditCtx(ctx, '监控整改复查闭环', { eventId: row.id, rectificationId: rect.id, assignee: rect.assignee });
      await syncAlarm(ctx);
    } else {
      db.prepare("UPDATE monitor_rectifications SET status='待整改', recheck_by=?, recheck_at=?, recheck_note=?, updated=? WHERE id=?").run(actor, now, note, now, rect.id);
      db.prepare("UPDATE monitor_events SET status='已派发', updated=? WHERE id=?").run(now, row.id);
      addLog(db, row.id, actor, '复查退回', note, now);
      auditCtx(ctx, '监控整改复查退回', { eventId: row.id, rectificationId: rect.id });
      let pushOk = false;
      if (ctx.pushNotify) { try { pushOk = !!(await ctx.pushNotify([rect.assignee])); } catch { pushOk = false; } }
      db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)').run(row.id, 'push', rect.assignee, pushOk ? 1 : 0, '整改被退回：' + row.title + '（' + note + '）', now);
    }
    return { event: eventOut(db, getEventRow(db, row.id), { detail: true }) };
  }
  if (action === 'event-export') {
    const items = listEvents(db, actor, role, { status: input.status === 'open' || OM.STATUSES.includes(input.status) ? input.status : '', type: OM.EVENT_TYPES.includes(input.type) ? input.type : '', zoneId: textValue(input.zoneId, 60), limit: 500 });
    auditCtx(ctx, '导出监控事件', { count: items.length, status: input.status || '', type: input.type || '' });
    return { exportedAt: now, count: items.length, items };
  }

  // ---------- 传感器 ----------
  if (action === 'sensor-save') {
    if (!manage) forbid('仅管理员或设备助手可维护传感器');
    const name = textValue(input.name, 60);
    if (!name) fail('请填写传感器名称');
    const zone = requireZone(textValue(input.zoneId, 60));
    const type = Object.prototype.hasOwnProperty.call(OM.SENSOR_TYPES, input.type) ? input.type : '';
    if (!type) fail('请选择有效的传感器类型');
    const spec = OM.SENSOR_TYPES[type];
    const min = Number.isFinite(Number(input.min)) && input.min !== '' && input.min !== null && input.min !== undefined ? Number(input.min) : spec.min;
    const max = Number.isFinite(Number(input.max)) && input.max !== '' && input.max !== null && input.max !== undefined ? Number(input.max) : spec.max;
    if (min > max) fail('阈值下限不能大于上限');
    const unit = textValue(input.unit, 12) || spec.unit || '';
    const enabled = input.enabled === false ? 0 : 1;
    const id = typeof input.id === 'string' && input.id ? String(input.id) : newId('SEN');
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(id));
    if (existing) {
      db.prepare('UPDATE monitor_sensors SET name=?, zone_id=?, type=?, unit=?, min=?, max=?, enabled=?, updated=? WHERE id=?').run(name, zone.id, type, unit, min, max, enabled, now, id);
      auditCtx(ctx, '更新监控传感器', { sensorId: id, name, type });
    } else {
      const token = newToken();
      db.prepare('INSERT INTO monitor_sensors(id,name,zone_id,type,unit,value,status,min,max,token,enabled,last_seen,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, name, zone.id, type, unit, null, '正常', min, max, token, enabled, '', now, now);
      auditCtx(ctx, '新增监控传感器', { sensorId: id, name, zoneId: zone.id, type });
    }
    return { id, sensor: sensorOut(/** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(id)), zone) };
  }
  if (action === 'sensor-delete') {
    if (!manage) forbid('仅管理员或设备助手可删除传感器');
    const sensor = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(String(input.id || '')));
    if (!sensor) notFound('传感器不存在');
    db.prepare('DELETE FROM monitor_sensor_readings WHERE sensor_id=?').run(sensor.id);
    db.prepare('DELETE FROM monitor_sensors WHERE id=?').run(sensor.id);
    auditCtx(ctx, '删除监控传感器', { sensorId: sensor.id, name: sensor.name });
    return { ok: true };
  }
  if (action === 'sensor-token') {
    if (!manage) forbid('仅管理员或设备助手可重置传感器令牌');
    const sensor = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(String(input.id || '')));
    if (!sensor) notFound('传感器不存在');
    const token = newToken();
    db.prepare('UPDATE monitor_sensors SET token=?, updated=? WHERE id=?').run(token, now, sensor.id);
    auditCtx(ctx, '重置传感器令牌', { sensorId: sensor.id });
    return { token };
  }
  if (action === 'sensor-readings') {
    const sensor = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(String(input.id || '')));
    if (!sensor) notFound('传感器不存在');
    requireZoneCap(sensor.zone_id, 'live');
    const items = /** @type {any[]} */ (db.prepare('SELECT id,value,status,created FROM monitor_sensor_readings WHERE sensor_id=? ORDER BY id DESC LIMIT 100').all(sensor.id));
    return { items, sensor: sensorOut(sensor, zoneById(sensor.zone_id)) };
  }
  if (action === 'sensor-simulate') {
    // 仅非产品模式且具备管理权限的演示上报（正常接入走 /api/monitor/ingest 令牌）
    if (!manage) forbid('仅管理员或设备助手可模拟上报');
    if (String(process.env.SAFE_OFFICE_PRODUCT_MODE || '') === '1' || service.isProductMode?.()) forbid('产品模式不提供演示上报');
    const sensor = /** @type {any} */ (db.prepare('SELECT * FROM monitor_sensors WHERE id=?').get(String(input.id || '')));
    if (!sensor) notFound('传感器不存在');
    const value = Number(input.value);
    if (!Number.isFinite(value)) fail('读数无效');
    const res = await applySensorReading(ctx, sensor, value, now);
    return { ok: true, ...res };
  }

  // ---------- 门禁 ----------
  if (action === 'door-save') {
    if (!manage) forbid('仅管理员或设备助手可维护门禁');
    const name = textValue(input.name, 60);
    if (!name) fail('请填写门禁名称');
    const zone = requireZone(textValue(input.zoneId, 60));
    const authorized = arrayOf(input.authorized).map((item) => item.trim().slice(0, 60)).filter(Boolean).slice(0, 50);
    const id = typeof input.id === 'string' && input.id ? String(input.id) : newId('DOOR');
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE id=?').get(id));
    if (existing) {
      db.prepare('UPDATE monitor_doors SET name=?, zone_id=?, authorized=?, updated=? WHERE id=?').run(name, zone.id, JSON.stringify(authorized), now, id);
      auditCtx(ctx, '更新监控门禁', { doorId: id, name });
    } else {
      const token = newToken();
      db.prepare('INSERT INTO monitor_doors(id,name,zone_id,status,authorized,token,last_activity,opened_at,open_alerted,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, name, zone.id, '关闭', JSON.stringify(authorized), token, '', '', 0, now, now);
      auditCtx(ctx, '新增监控门禁', { doorId: id, name, zoneId: zone.id });
    }
    return { id, door: doorOut(/** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE id=?').get(id)), zone) };
  }
  if (action === 'door-delete') {
    if (!manage) forbid('仅管理员或设备助手可删除门禁');
    const door = /** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE id=?').get(String(input.id || '')));
    if (!door) notFound('门禁不存在');
    db.prepare('DELETE FROM monitor_access_logs WHERE door_id=?').run(door.id);
    db.prepare('DELETE FROM monitor_doors WHERE id=?').run(door.id);
    auditCtx(ctx, '删除监控门禁', { doorId: door.id, name: door.name });
    return { ok: true };
  }
  if (action === 'door-token') {
    if (!manage) forbid('仅管理员或设备助手可重置门禁令牌');
    const door = /** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE id=?').get(String(input.id || '')));
    if (!door) notFound('门禁不存在');
    const token = newToken();
    db.prepare('UPDATE monitor_doors SET token=?, updated=? WHERE id=?').run(token, now, door.id);
    auditCtx(ctx, '重置门禁令牌', { doorId: door.id });
    return { token };
  }
  if (action === 'door-simulate') {
    if (!manage) forbid('仅管理员或设备助手可模拟通行');
    if (String(process.env.SAFE_OFFICE_PRODUCT_MODE || '') === '1' || service.isProductMode?.()) forbid('产品模式不提供演示通行');
    const door = /** @type {any} */ (db.prepare('SELECT * FROM monitor_doors WHERE id=?').get(String(input.id || '')));
    if (!door) notFound('门禁不存在');
    const res = await applyAccess(ctx, door, input, now);
    return { ok: true, ...res };
  }
  if (action === 'access-list') {
    let rows = [];
    if (visibleIds.size) {
      rows = /** @type {any[]} */ (db.prepare('SELECT l.*, d.name AS door_name, z.name AS zone_name FROM monitor_access_logs l LEFT JOIN monitor_doors d ON d.id=l.door_id LEFT JOIN monitor_zones z ON z.id=l.zone_id WHERE l.zone_id IN (' + [...visibleIds].map(() => '?').join(',') + ') ORDER BY l.id DESC LIMIT 100').all(...visibleIds));
    }
    return { items: rows.map((l) => ({ id: l.id, doorId: l.door_id, doorName: l.door_name || '', zoneName: l.zone_name || '', person: l.person, method: l.method, result: l.result, reason: l.reason, at: l.at })) };
  }

  // ---------- 区域授权 ----------
  if (action === 'grant-set') {
    if (!admin) forbid('仅管理员可设置监控区域授权');
    const zone = requireZone(textValue(input.zoneId, 60));
    const subjectType = input.subjectType === 'role' ? 'role' : 'user';
    const subject = textValue(input.subject, 60);
    if (!subject) fail('请选择授权对象');
    if (subjectType === 'user' && !users.some((/** @type {any} */ user) => user.username === subject)) fail('用户不存在或已禁用');
    if (subjectType === 'role' && !TERMINAL_ROLES.includes(subject)) fail('角色无效');
    const live = input.live === true ? 1 : 0; const playback = input.playback === true ? 1 : 0; const download = input.download === true ? 1 : 0;
    if (!live && !playback && !download) fail('请至少勾选一项授权（实时查看/历史回放/录像下载）');
    db.prepare('INSERT INTO monitor_grants(zone_id,subject_type,subject,can_live,can_playback,can_download,granted_by,created) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(zone_id,subject_type,subject) DO UPDATE SET can_live=excluded.can_live,can_playback=excluded.can_playback,can_download=excluded.can_download,granted_by=excluded.granted_by,created=excluded.created')
      .run(zone.id, subjectType, subject, live, playback, download, actor, now);
    auditCtx(ctx, '设置监控区域授权', { zoneId: zone.id, subjectType, subject, live: !!live, playback: !!playback, download: !!download });
    return { ok: true };
  }
  if (action === 'grant-revoke') {
    if (!admin) forbid('仅管理员可撤销监控区域授权');
    const zone = requireZone(textValue(input.zoneId, 60));
    const subjectType = input.subjectType === 'role' ? 'role' : 'user';
    const subject = textValue(input.subject, 60);
    db.prepare('DELETE FROM monitor_grants WHERE zone_id=? AND subject_type=? AND subject=?').run(zone.id, subjectType, subject);
    auditCtx(ctx, '撤销监控区域授权', { zoneId: zone.id, subjectType, subject });
    return { ok: true };
  }

  // ---------- 巡检 ----------
  if (action === 'patrol-save') {
    if (!manage) forbid('仅管理员或设备助手可维护巡检计划');
    const name = textValue(input.name, 60);
    if (!name) fail('请填写巡检计划名称');
    const timeOfDay = textValue(input.timeOfDay, 5) || '09:00';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) fail('巡检时间格式无效（HH:MM）');
    const zoneIds = arrayOf(input.zoneIds).filter((id) => !!zoneById(id)).slice(0, 50);
    const enabled = input.enabled === false ? 0 : 1;
    const id = typeof input.id === 'string' && input.id ? String(input.id) : newId('PT');
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM monitor_patrols WHERE id=?').get(id));
    if (existing) {
      db.prepare('UPDATE monitor_patrols SET name=?, time_of_day=?, zone_ids=?, enabled=?, updated=? WHERE id=?').run(name, timeOfDay, JSON.stringify(zoneIds), enabled, now, id);
      auditCtx(ctx, '更新巡检计划', { patrolId: id, name });
    } else {
      db.prepare('INSERT INTO monitor_patrols(id,name,time_of_day,zone_ids,enabled,last_run_day,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?)').run(id, name, timeOfDay, JSON.stringify(zoneIds), enabled, '', actor, now, now);
      auditCtx(ctx, '新建巡检计划', { patrolId: id, name, timeOfDay });
    }
    return { id };
  }
  if (action === 'patrol-delete') {
    if (!manage) forbid('仅管理员或设备助手可删除巡检计划');
    const patrol = /** @type {any} */ (db.prepare('SELECT * FROM monitor_patrols WHERE id=?').get(String(input.id || '')));
    if (!patrol) notFound('巡检计划不存在');
    db.prepare('DELETE FROM monitor_patrol_runs WHERE patrol_id=?').run(patrol.id);
    db.prepare('DELETE FROM monitor_patrols WHERE id=?').run(patrol.id);
    auditCtx(ctx, '删除巡检计划', { patrolId: patrol.id, name: patrol.name });
    return { ok: true };
  }
  if (action === 'patrol-run') {
    if (!manage) forbid('仅管理员或设备助手可执行巡检');
    const patrol = /** @type {any} */ (db.prepare('SELECT * FROM monitor_patrols WHERE id=?').get(String(input.id || '')));
    if (!patrol) notFound('巡检计划不存在');
    const run = runPatrol(ctx, patrol, 'manual', actor);
    return { run };
  }
  if (action === 'patrol-runs') {
    const items = (admin || manage || role === '审计员') ? /** @type {any[]} */ (db.prepare('SELECT r.*, p.name AS patrol_name FROM monitor_patrol_runs r LEFT JOIN monitor_patrols p ON p.id=r.patrol_id ORDER BY r.started DESC LIMIT 50').all()).map((run) => ({ id: run.id, patrolId: run.patrol_id, patrolName: run.patrol_name || '', trigger: run.trigger, actor: run.actor, status: run.status, findings: parseJson(run.findings, []), started: run.started, finished: run.finished })) : [];
    return { items };
  }

  // ---------- 扫描终端令牌 ----------
  if (action === 'terminal-token-create') {
    if (!admin) forbid('仅管理员可生成监控终端令牌');
    const name = textValue(input.name, 60) || '监控值守终端';
    const token = crypto.randomBytes(24).toString('base64url');
    const id = newId('TT');
    db.prepare('INSERT INTO monitor_terminal_tokens(id,name,token,created_by,revoked,created) VALUES (?,?,?,?,0,?)').run(id, name, token, actor, now);
    auditCtx(ctx, '生成监控终端令牌', { tokenId: id, name });
    return { id, name, url: originOf() + '/monitor-terminal.html?key=' + encodeURIComponent(token), token };
  }
  if (action === 'terminal-token-revoke') {
    if (!admin) forbid('仅管理员可撤销监控终端令牌');
    const row = /** @type {any} */ (db.prepare('SELECT * FROM monitor_terminal_tokens WHERE id=?').get(String(input.id || '')));
    if (!row) notFound('终端令牌不存在');
    db.prepare('UPDATE monitor_terminal_tokens SET revoked=1 WHERE id=?').run(row.id);
    auditCtx(ctx, '撤销监控终端令牌', { tokenId: row.id, name: row.name });
    return { ok: true };
  }

  // ---------- 声光报警器测试 / 清理 / 统计 / 查询 / 空间 ----------
  if (action === 'alarm-test') {
    if (!manage) forbid('仅管理员或设备助手可测试声光报警器');
    const on = input.on === true;
    const info = device && typeof device.describe === 'function' ? device.describe() : null;
    if (!device || !info || !info.alarm || !info.alarm.configured) conflict('未配置声光报警器设备（SAFE_OFFICE_MONITOR_ALARM_PORT / SAFE_OFFICE_ACTUATOR_PORT）');
    const result = await device.setAlarm(on);
    db.prepare('INSERT INTO monitor_notices(event_id,kind,target,ok,message,created) VALUES (?,?,?,?,?,?)').run('', 'alarm', info.alarm.device || '', result.ok ? 1 : 0, '手动测试声光报警器' + (on ? '开启' : '关闭') + (result.ok ? '成功' : '失败：' + (result.error || '')), now);
    auditCtx(ctx, '监控声光报警器测试', { on, ok: !!result.ok, error: result.error || '' });
    if (!result.ok) throw new ErrorType('BAD_GATEWAY', result.error || '声光报警器动作失败', 502);
    return { result };
  }
  if (action === 'purge-expired') {
    if (!admin) forbid('仅管理员可执行到期清理');
    const purged = purgeExpired(ctx);
    return { purged };
  }
  if (action === 'stats') {
    const stats = statsFor(db, actor, role, today);
    const mediaStatus = media && typeof media.status === 'function' ? media.status() : null;
    const storageLimitMb = Math.max(1, Number(process.env.SAFE_OFFICE_MONITOR_STORAGE_MB || 1024) || 1024);
    return { stats, mediaStatus, storageLimitMb };
  }
  if (action === 'query') {
    return answerQuery(ctx, { actor, role }, textValue(input.text, 300));
  }
  if (action === 'scene') {
    const zones = visibleZones;
    /** @type {any[]} */
    const markers = [];
    /** @type {any[]} */
    const spatial = [];
    for (const zone of zones) {
      const center = SCENE_CENTERS[zone.scene_zone] || null;
      const cams = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_cameras WHERE zone_id=? ORDER BY created').all(zone.id));
      const sensors = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_sensors WHERE zone_id=? ORDER BY created').all(zone.id));
      const doors = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_doors WHERE zone_id=? ORDER BY created').all(zone.id));
      const events = /** @type {any[]} */ (db.prepare("SELECT * FROM monitor_events WHERE zone_id=? AND status IN ('待确认','已确认','已派发','待复查') ORDER BY occurred_at DESC LIMIT 20").all(zone.id));
      const jitter = (/** @type {number} */ index, /** @type {number} */ span) => ((index % 3) - 1) * span;
      cams.forEach((cam, index) => {
        if (!center) return;
        markers.push({ key: 'camera:' + cam.id, kind: 'camera', id: cam.id, label: cam.name, zone: zone.name, status: cam.status, level: '', text: cam.name + (cam.status === 'online' ? ' · 在线' : ' · 离线'), x: center[0] + jitter(index, 0.55), z: center[1] + 0.15 * Math.floor(index / 3) - 0.1, elevation: 1.1, href: '#/monitor?tab=live&camera=' + encodeURIComponent(cam.id) });
      });
      sensors.forEach((sensor, index) => {
        if (!center) return;
        markers.push({ key: 'sensor:' + sensor.id, kind: 'sensor', id: sensor.id, label: sensor.name, zone: zone.name, status: sensor.status === '告警' ? 'alarm' : 'ok', level: '', text: sensor.name + ' · ' + (sensor.value === null || sensor.value === undefined ? '无读数' : sensor.value + (sensor.unit || '')), x: center[0] + 0.25 + jitter(index, 0.5), z: center[1] - 0.3, elevation: 0.45, href: '#/monitor?tab=env' });
      });
      doors.forEach((door, index) => {
        if (!center) return;
        markers.push({ key: 'door:' + door.id, kind: 'door', id: door.id, label: door.name, zone: zone.name, status: door.status === '关闭' ? 'ok' : 'alarm', level: '', text: door.name + ' · ' + door.status, x: center[0] - 0.25 + jitter(index, 0.45), z: center[1] + 0.35, elevation: 0.2, href: '#/monitor?tab=env' });
      });
      events.slice(0, 3).forEach((ev, index) => {
        if (!center) return;
        markers.push({ key: 'event:' + ev.id, kind: 'event', id: ev.id, label: ev.title, zone: zone.name, status: 'alarm', level: ev.level, text: ev.title + ' · ' + ev.level, x: center[0] + (index - 1) * 0.45, z: center[1] + 0.65, elevation: 0.05, href: '#/monitor?tab=events&event=' + encodeURIComponent(ev.id) });
      });
      spatial.push({
        id: zone.id, name: zone.name, kind: zone.kind, sceneZone: zone.scene_zone || '',
        inScene: !!center, cameras: cams.map((cam) => ({ id: cam.id, name: cam.name, status: cam.status })), sensors: sensors.map((s) => ({ id: s.id, name: s.name, type: s.type, value: s.value, unit: s.unit, status: s.status })), doors: doors.map((d) => ({ id: d.id, name: d.name, status: d.status })),
        openEvents: events.map((ev) => ({ id: ev.id, title: ev.title, level: ev.level, status: ev.status, type: ev.type })),
        openEventCount: events.length,
      });
    }
    return { markers, spatial, rooms: roomsFor(db, zones, today) };
  }
  fail('未知的监控操作');
}

/** @param {any} row @param {{ id: string, name: string }} camera @param {any} [caps] @param {string} [zoneId] */
function recordingOut(row, camera, caps = null, zoneId = '') {
  const c = caps || { live: true, playback: true, download: true };
  return {
    id: row.id, cameraId: row.camera_id, cameraName: camera ? camera.name : '', zoneId: zoneId || row.zone_id || '', zoneName: row.zone_name || '',
    kind: row.kind, kindLabel: RECORD_KINDS[row.kind] || row.kind, eventId: row.event_id || '', name: row.name, mime: row.mime,
    size: Number(row.size || 0), durationMs: Number(row.duration_ms || 0), status: row.status, startedAt: row.started_at,
    endedAt: row.ended_at || '', createdBy: row.created_by || '', canPlay: !!c.playback, canDownload: !!c.download,
  };
}

/** 延迟创建的监控媒体库（AES-256-GCM，独立 SQLite 文件；密钥优先 SAFE_OFFICE_MONITOR_KEY，其次会议/附件密钥，否则生成 .key） */
/** @param {string} file */
function createLazyMonitorMedia(file) {
  const { createLazyMeetingMedia } = require('./meeting-media.cjs');
  const { parseKey } = require('./meeting-media.cjs');
  let explicit = null;
  try { explicit = parseKey(process.env.SAFE_OFFICE_MONITOR_KEY || null); } catch { explicit = null; }
  return createLazyMeetingMedia(file, explicit ? { key: explicit } : {});
}

module.exports = {
  prepare, handle, dispatch, ingestHandle, terminalHandle, mediaAccess, createLazyMonitorMedia,
  visibleZoneIds, visibleZoneList, zoneCaps, baseCaps, statsFor, listEvents, eventOut, cstToday, cstDateOf,
};
