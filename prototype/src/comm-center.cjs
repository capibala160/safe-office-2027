'use strict';

// 协同通信中心（v0.85）：统一消息中心（待办/审批/会议/整改/系统告警聚合）、业务会话（关联业务对象、
// 访问范围与保存期限）、通知送达状态（已排队/已送达/已读/失败 + 补发）、多渠道通知（站内/邮件/推送/短信
// 按紧急程度路由）、组织通讯录与群组、通信审计、到期清理。高敏感通知只发提示与受控链接。
const crypto = require('node:crypto');
const OC = require('../public/office-comm.js');

const MAX_TITLE = 120;
const MAX_BODY = 5000;
const MAX_RECIPIENTS = 100;

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS comm_threads (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, topic_type TEXT NOT NULL DEFAULT 'general', topic_id TEXT NOT NULL DEFAULT '',
      topic_title TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '业务讨论', visibility TEXT NOT NULL DEFAULT 'participants',
      level TEXT NOT NULL DEFAULT '内部', status TEXT NOT NULL DEFAULT 'open', participants TEXT NOT NULL DEFAULT '[]',
      retention_days INTEGER NOT NULL DEFAULT 90, created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comm_messages (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'message',
      link TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comm_messages_thread ON comm_messages(thread_id, created);
    CREATE TABLE IF NOT EXISTS comm_reads (
      thread_id TEXT NOT NULL, actor TEXT NOT NULL, last_read TEXT NOT NULL, PRIMARY KEY(thread_id, actor)
    );
    CREATE TABLE IF NOT EXISTS comm_notifications (
      id TEXT PRIMARY KEY, recipient TEXT NOT NULL, channel TEXT NOT NULL, category TEXT NOT NULL DEFAULT '业务通知',
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', urgency TEXT NOT NULL DEFAULT '普通',
      level TEXT NOT NULL DEFAULT '内部', sensitive INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '已排队',
      error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, source_type TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, delivered_at TEXT NOT NULL DEFAULT '', read_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS comm_notifications_recipient ON comm_notifications(recipient, status);
    CREATE INDEX IF NOT EXISTS comm_notifications_created ON comm_notifications(created);
    CREATE TABLE IF NOT EXISTS comm_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', department TEXT NOT NULL DEFAULT '',
      members TEXT NOT NULL DEFAULT '[]', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comm_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comm_audit_created ON comm_audit(created);
  `);
}

/** @param {any} value @returns {string[]} */
function arrayOf(value) {
  if (Array.isArray(value)) return value.filter((/** @type {any} */ item) => typeof item === 'string');
  if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((/** @type {any} */ item) => typeof item === 'string') : []; } catch { return []; } }
  return [];
}

/** @param {string} prefix */
function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }

function cstToday() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }

/** @param {string} iso @param {number} days */
function addDays(iso, days) {
  const base = Date.parse(String(iso || '').slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(base)) return '';
  return new Date(base + days * 86400000).toISOString().slice(0, 10);
}

/** @param {any} db @param {string} sql @param {...any} args @returns {any[]} */
function safeAll(db, sql, ...args) {
  try { return /** @type {any[]} */ (db.prepare(sql).all(...args)); } catch { return []; }
}

/** @param {any} db @param {string} sql @param {...any} args @returns {any} */
function safeGet(db, sql, ...args) {
  try { return /** @type {any} */ (db.prepare(sql).get(...args)); } catch { return null; }
}

/** @param {any} db @param {string} actor @param {string} action @param {string} target @param {any} detail @param {string} now */
function logComm(db, actor, action, target, detail, now) {
  try {
    db.prepare('INSERT INTO comm_audit(actor,action,target,detail,created) VALUES (?,?,?,?,?)')
      .run(String(actor || ''), action, String(target || '').slice(0, 120), JSON.stringify(detail || {}).slice(0, 1200), now || new Date().toISOString());
  } catch { /* 审计写入失败不阻断业务 */ }
}

/** @param {any} auth */
function directoryOf(auth) {
  try {
    return (auth && typeof auth.listUsers === 'function' ? auth.listUsers() : [])
      .filter((/** @type {any} */ user) => user && !user.disabled)
      .map((/** @type {any} */ user) => ({
        username: user.username, displayName: user.displayName || user.username, role: user.role,
        department: user.department || '', jobTitle: user.jobTitle || '',
      }));
  } catch { return []; }
}

function userMapOf(/** @type {any[]} */ users) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const user of users) map.set(user.username, user);
  return map;
}

/** @param {Map<string, any>} users @param {string} username */
function displayNameOf(users, username) {
  const user = users.get(username);
  return (user && (user.displayName || user.username)) || username || '';
}

/** @param {any} db @param {string} actor */
function unreadNotifyCount(db, actor) {
  const row = safeGet(db, "SELECT COUNT(*) AS n FROM comm_notifications WHERE recipient=? AND status IN ('已排队','已送达')", actor);
  return row ? Number(row.n || 0) : 0;
}

/** @param {any} row @param {Map<string, any>} users @param {string} actor @param {boolean} admin */
function notificationOut(row, users, actor, admin) {
  const canManage = admin || (row.created_by && row.created_by === actor);
  return {
    id: row.id, recipient: row.recipient, recipientName: displayNameOf(users, row.recipient), channel: row.channel,
    category: row.category, title: row.title, body: row.body, link: row.link, urgency: row.urgency, level: row.level,
    sensitive: !!row.sensitive, status: row.status, error: row.error || '', attempts: Number(row.attempts || 0),
    sourceType: row.source_type || '', sourceId: row.source_id || '',
    createdBy: row.created_by || '', createdByName: displayNameOf(users, row.created_by),
    created: row.created, updated: row.updated, deliveredAt: row.delivered_at || '', readAt: row.read_at || '',
    mine: row.recipient === actor, canResend: !!canManage, isCreator: !!row.created_by && row.created_by === actor,
  };
}

/**
 * 解析通知通道返回：true/对象 ok → 已送达；{queued:true} → 已排队；false/{ok:false}/抛错 → 失败。
 * @param {any} result
 */
function interpretDelivery(result) {
  if (result === undefined || result === null || result === false) {
    return { status: '失败', error: '通道未配置或发送失败' };
  }
  if (typeof result === 'object') {
    if (result.ok === false) return { status: '失败', error: String(result.error || result.message || '通道返回失败') };
    if (result.queued === true) return { status: '已排队', error: '' };
  }
  return { status: '已送达', error: '' };
}

/**
 * 对一条通知记录执行一次投递尝试并更新状态。
 * @param {any} db @param {any} row @param {any} notifier @param {string} now
 */
async function deliverOne(db, row, notifier, now) {
  const base = { status: '失败', error: '' };
  try {
    if (row.channel === '站内') {
      base.status = '已送达';
    } else {
      const title = row.sensitive ? OC.hintText(row.title) : row.title;
      const body = row.sensitive
        ? OC.hintText(row.title) + (row.link ? '\n查看：' + row.link : '')
        : String(row.body || '') + (row.link ? '\n查看：' + row.link : '');
      let result;
      if (row.channel === '推送') {
        if (!notifier || typeof notifier.pushNotify !== 'function') throw new Error('未配置推送通道');
        result = await notifier.pushNotify([row.recipient], { title, body, link: row.link, urgency: row.urgency, level: row.level });
      } else if (row.channel === '邮件') {
        if (!notifier || typeof notifier.emailNotify !== 'function') throw new Error('未配置邮件通道');
        result = await notifier.emailNotify({ recipient: row.recipient, subject: '[' + row.category + '][' + row.urgency + '] ' + title, body, link: row.link });
      } else if (row.channel === '短信') {
        if (!notifier || typeof notifier.smsNotify !== 'function') throw new Error('未配置短信网关');
        result = await notifier.smsNotify({ recipient: row.recipient, text: title + (row.link ? ' ' + row.link : '') });
      } else {
        throw new Error('不支持的通道：' + row.channel);
      }
      const outcome = interpretDelivery(result);
      base.status = outcome.status;
      base.error = outcome.error;
    }
  } catch (error) {
    const err = /** @type {any} */ (error);
    base.status = '失败';
    base.error = (err && err.message) ? err.message : String(error);
  }
  db.prepare(`UPDATE comm_notifications SET status=?, error=?, attempts=attempts+1,
      delivered_at=CASE WHEN ?='已送达' THEN ? ELSE delivered_at END, updated=? WHERE id=?`)
    .run(base.status, base.error.slice(0, 300), base.status, now, now, row.id);
  return /** @type {any} */ (db.prepare('SELECT * FROM comm_notifications WHERE id=?').get(row.id));
}

/**
 * 创建并投递通知（供本模块动作与决策中心复用）。高敏感通知只保存/发送提示与受控链接。
 * @param {any} service @param {any} spec @param {any} notifier
 */
async function notify(service, spec, notifier) {
  const db = service.store.db;
  prepare(db);
  const now = new Date().toISOString();
  const actor = String(spec.actor || '');
  const recipients = [...new Set((Array.isArray(spec.recipients) ? spec.recipients : []).map((/** @type {any} */ item) => String(item || '').trim()).filter(Boolean))];
  const urgency = OC.URGENCIES.includes(spec.urgency) ? spec.urgency : '普通';
  const level = OC.LEVELS.includes(spec.level) ? spec.level : '内部';
  const category = OC.CATEGORIES.includes(spec.category) ? spec.category : '业务通知';
  const channelsWanted = Array.isArray(spec.channels) && spec.channels.length ? spec.channels : OC.routeChannels(urgency);
  const channels = [...new Set(channelsWanted.filter((/** @type {any} */ ch) => OC.CHANNELS.includes(ch)))];
  if (!channels.length) channels.push('站内');
  const sensitive = OC.isSensitive(level, spec.hintOnly === true);
  const link = OC.validateInternalLink(spec.link || '');
  const title = String(spec.title || '').trim().slice(0, MAX_TITLE) || '协同通知';
  const bodyText = String(spec.body || '').slice(0, 2000);
  const storedBody = sensitive ? OC.hintText(title) : bodyText;
  const createdRows = [];
  for (const recipient of recipients) {
    for (const channel of channels) {
      const id = newId('NTF');
      db.prepare(`INSERT INTO comm_notifications(id,recipient,channel,category,title,body,link,urgency,level,sensitive,status,error,attempts,source_type,source_id,created_by,created,updated,delivered_at,read_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'已排队','',0,?,?,?,?,?,'','')`)
        .run(id, recipient, channel, category, title, storedBody, link || '', urgency, level, sensitive ? 1 : 0,
          String(spec.sourceType || '').slice(0, 40), String(spec.sourceId || '').slice(0, 120), actor, now, now);
      let row = /** @type {any} */ (db.prepare('SELECT * FROM comm_notifications WHERE id=?').get(id));
      row = await deliverOne(db, row, notifier, now);
      createdRows.push(row);
    }
  }
  logComm(db, actor, '发送业务通知', createdRows.map((row) => row.id).join(',').slice(0, 120), {
    count: createdRows.length, recipients: recipients.length, channels, urgency, level, sensitive, category,
    title: sensitive ? '(高敏感)' : title, sourceType: spec.sourceType || '', sourceId: spec.sourceId || '',
  }, now);
  try {
    if (actor && service && typeof service.auditAction === 'function') {
      service.auditAction(actor, '发送协同通知', { category, urgency, level, recipients: recipients.length, channels, sensitive, title: sensitive ? '(高敏感)' : title });
    }
  } catch { /* 审计失败不阻断通知 */ }
  return { notifications: createdRows, sensitive, channels };
}

/** @param {any} row */
function topicLinkOf(row) {
  const id = encodeURIComponent(row.topic_id || '');
  switch (row.topic_type) {
    case 'decision': return '#/decisions?id=' + id;
    case 'document': return '#/files';
    case 'review': return '#/reviewdesk';
    case 'rectification': return '#/monitor?tab=events&event=' + id;
    case 'meeting': return '#/meetings';
    case 'task': return '#/decisions?id=' + id;
    default: return '';
  }
}

/** @param {Map<string, any>} users @param {string} actor @param {string} role @param {any} row */
function canSeeThread(users, actor, role, row) {
  if (!row) return false;
  if (role === '管理员' || role === '审计员') return true;
  if (row.created_by === actor || arrayOf(row.participants).includes(actor)) return true;
  if (row.visibility === 'organization') return true;
  if (row.visibility === 'department') {
    const me = users.get(actor);
    const creator = users.get(row.created_by);
    return !!(me && creator && me.department && me.department === creator.department);
  }
  return false;
}

/** @param {any} db @param {any} row @param {Map<string, any>} users @param {string} actor @param {string} role */
function threadDetail(db, row, users, actor, role) {
  const participants = arrayOf(row.participants);
  const messages = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_messages WHERE thread_id=? ORDER BY created, rowid').all(row.id)).map((msg) => ({
    id: msg.id, author: msg.author, authorName: displayNameOf(users, msg.author), body: msg.body, kind: msg.kind,
    link: msg.link || '', created: msg.created, mine: msg.author === actor,
  }));
  const lastRead = safeGet(db, 'SELECT last_read FROM comm_reads WHERE thread_id=? AND actor=?', row.id, actor);
  const lastReadAt = lastRead ? String(lastRead.last_read || '') : '';
  const unread = messages.filter((msg) => msg.author !== actor && (!lastReadAt || msg.created > lastReadAt)).length;
  return {
    id: row.id, title: row.title, topicType: row.topic_type, topicTypeLabel: (/** @type {any} */ (OC.TOPIC_TYPES))[row.topic_type] || row.topic_type,
    topicId: row.topic_id || '', topicTitle: row.topic_title || '', topicLink: topicLinkOf(row), category: row.category || '业务讨论',
    visibility: row.visibility, visibilityLabel: (/** @type {any} */ (OC.VISIBILITIES))[row.visibility] || row.visibility, level: row.level, status: row.status,
    participants, participantNames: participants.map((username) => displayNameOf(users, username)),
    retentionDays: Number(row.retention_days || 0), retentionUntil: OC.retentionUntil(row.created, Number(row.retention_days || 0)),
    createdBy: row.created_by, createdByName: displayNameOf(users, row.created_by), created: row.created, updated: row.updated,
    messages, unread, canPost: row.status === 'open' || role === '管理员',
  };
}

/**
 * @param {any} db @param {any} row
 * @param {Map<string, any>} users @param {string} actor @param {string} role
 */
function threadSummary(db, row, users, actor, role) {
  const participants = arrayOf(row.participants);
  const last = /** @type {any} */ (db.prepare('SELECT * FROM comm_messages WHERE thread_id=? ORDER BY created DESC, rowid DESC LIMIT 1').get(row.id));
  const lastRead = safeGet(db, 'SELECT last_read FROM comm_reads WHERE thread_id=? AND actor=?', row.id, actor);
  const lastReadAt = lastRead ? String(lastRead.last_read || '') : '';
  const unreadRow = safeGet(db, 'SELECT COUNT(*) AS n FROM comm_messages WHERE thread_id=? AND author<>? AND created>?', row.id, actor, lastReadAt || '0000');
  return {
    id: row.id, title: row.title, topicType: row.topic_type, topicTypeLabel: (/** @type {any} */ (OC.TOPIC_TYPES))[row.topic_type] || row.topic_type,
    topicId: row.topic_id || '', topicTitle: row.topic_title || '', topicLink: topicLinkOf(row), category: row.category,
    visibility: row.visibility, visibilityLabel: (/** @type {any} */ (OC.VISIBILITIES))[row.visibility] || row.visibility, level: row.level, status: row.status,
    participantCount: participants.length, participantNames: participants.slice(0, 4).map((username) => displayNameOf(users, username)),
    retentionDays: Number(row.retention_days || 0), retentionUntil: OC.retentionUntil(row.created, Number(row.retention_days || 0)),
    messageCount: Number((safeGet(db, 'SELECT COUNT(*) AS n FROM comm_messages WHERE thread_id=?', row.id) || {}).n || 0),
    unread: unreadRow ? Number(unreadRow.n || 0) : 0,
    lastMessage: last ? { author: last.author, authorName: displayNameOf(users, last.author), excerpt: String(last.body || '').slice(0, 80), created: last.created } : null,
    createdBy: row.created_by, createdByName: displayNameOf(users, row.created_by), created: row.created, updated: row.updated,
    canManage: role === '管理员' || row.created_by === actor,
  };
}

/** @param {any} row @param {Map<string, any>} users */
function groupOut(row, users) {
  const members = arrayOf(row.members);
  return {
    id: row.id, name: row.name, description: row.description || '', department: row.department || '',
    members, memberNames: members.map((username) => displayNameOf(users, username)),
    createdBy: row.created_by, createdByName: displayNameOf(users, row.created_by), created: row.created, updated: row.updated,
  };
}

/**
 * 统一消息中心聚合：待办、审批、会议、审查整改、监控整改、系统告警与文稿审查。
 * @param {any} service @param {any} context @param {any} db @param {Map<string, any>} users @param {string} today
 */
function buildInbox(service, context, db, users, today) {
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  /** @type {any[]} */
  const items = [];
  const soon = addDays(today, 2);
  const dueMeta = (/** @type {string} */ due) => {
    if (!due) return { overdue: false, urgency: '普通' };
    const day = String(due).slice(0, 10);
    return { overdue: day < today, urgency: day < today ? '紧急' : day <= soon ? '重要' : '普通' };
  };

  // 1) 决策执行任务
  for (const task of safeAll(db, "SELECT t.*, d.title AS decision_title, d.level AS decision_level FROM decision_tasks t JOIN decision_items d ON d.id=t.decision_id WHERE t.assignee=? AND t.status IN ('待执行','进行中') ORDER BY t.due", actor)) {
    const meta = dueMeta(task.due);
    items.push({
      id: 'decision-task:' + task.id, category: '决策执行', sourceType: 'decision-task', sourceId: task.id,
      title: task.title, detail: `决策：${task.decision_title} · 状态 ${task.status}` + (task.due ? ` · 截止 ${task.due}` : ''),
      status: task.status, due: task.due || '', ...meta, level: task.decision_level || '内部',
      link: '#/decisions?id=' + encodeURIComponent(task.decision_id), created: task.created, updated: task.updated,
    });
  }
  // 2) 会议督办任务
  for (const task of safeAll(db, "SELECT t.*, m.title AS meeting_title FROM meeting_tasks t JOIN meetings m ON m.id=t.meeting_id WHERE t.assignee=? AND t.confirmed=1 AND t.status NOT IN ('已完成','已取消') AND m.archived=0 ORDER BY t.due", actor)) {
    const meta = dueMeta(task.due);
    items.push({
      id: 'meeting-task:' + task.id, category: '会议督办', sourceType: 'meeting-task', sourceId: task.id,
      title: task.title, detail: `会议：${task.meeting_title} · 状态 ${task.status}` + (task.due ? ` · 截止 ${task.due}` : ''),
      status: task.status, due: task.due || '', ...meta, level: '内部',
      link: '#/meetings', created: task.created, updated: task.updated,
    });
  }
  // 3) 会议（进行中或今日预约）
  for (const meeting of safeAll(db, "SELECT * FROM meetings WHERE archived=0 AND (status='进行中' OR (status='草稿' AND scheduled_at LIKE ?)) ORDER BY scheduled_at", today + '%')) {
    const participants = arrayOf(meeting.participants);
    if (!(role === '管理员' || role === '审计员' || meeting.owner === actor || participants.includes(actor))) continue;
    items.push({
      id: 'meeting:' + meeting.id, category: '会议', sourceType: 'meeting', sourceId: meeting.id,
      title: (meeting.status === '进行中' ? '会议进行中：' : '今日会议：') + meeting.title,
      detail: `${meeting.status} · ${meeting.level || '内部'}${meeting.location ? ' · ' + meeting.location : ''}` + (meeting.agenda ? ' · 议程：' + String(meeting.agenda).replace(/\n/g, ' / ').slice(0, 60) : ''),
      status: meeting.status, due: String(meeting.scheduled_at || '').slice(0, 10), overdue: false,
      urgency: meeting.status === '进行中' ? '重要' : '普通', level: meeting.level || '内部',
      link: '#/meetings', created: meeting.created, updated: meeting.updated,
    });
  }
  // 4) 监控整改任务
  for (const rect of safeAll(db, "SELECT r.*, e.title AS event_title, e.level AS event_level FROM monitor_rectifications r JOIN monitor_events e ON e.id=r.event_id WHERE r.assignee=? AND r.status<>'已完成' ORDER BY r.due", actor)) {
    const meta = dueMeta(rect.due);
    items.push({
      id: 'rectification:' + rect.id, category: '整改任务', sourceType: 'rectification', sourceId: rect.id,
      title: rect.title, detail: `告警：${rect.event_title}（${rect.event_level}） · 状态 ${rect.status}` + (rect.due ? ` · 截止 ${rect.due}` : ''),
      status: rect.status, due: rect.due || '', ...meta, level: '内部',
      link: '#/monitor?tab=events&event=' + encodeURIComponent(rect.event_id), created: rect.created, updated: rect.updated,
    });
  }
  // 5) 审查整改任务
  for (const task of safeAll(db, "SELECT * FROM review_actions WHERE (assignee=? OR owner=?) AND state<>'已关闭' ORDER BY due", actor, actor)) {
    const meta = dueMeta(task.due);
    items.push({
      id: 'review-action:' + task.id, category: '审查整改', sourceType: 'review-action', sourceId: task.id,
      title: task.label || task.issue || '审查整改事项',
      detail: `状态 ${task.state || '待整改'} · 审查记录 ${task.check_id || ''}` + (task.due ? ` · 截止 ${task.due}` : ''),
      status: task.state || '待整改', due: task.due || '', ...meta, level: '内部',
      link: '#/reviewdesk', created: task.updated, updated: task.updated,
    });
  }
  // 6) 待审批（外发邮件审批）
  try {
    const ops = service.listOperations({ ...context });
    for (const op of (ops.items || [])) {
      if (op.state !== 'frozen') continue;
      const approval = op.mailApproval || {};
      const required = Array.isArray(approval.required) ? approval.required : [];
      const approvedBy = Array.isArray(approval.approvedBy) ? approval.approvedBy : [];
      if (!required.includes(actor) || approvedBy.includes(actor)) continue;
      const expiresMs = Date.parse(op.expiresAt || '');
      const soonMs = Number.isFinite(expiresMs) && expiresMs - Date.now() <= 2 * 3600 * 1000;
      items.push({
        id: 'approval:' + op.operationId, category: '审批待办', sourceType: 'approval', sourceId: op.operationId,
        title: `待审批：${op.subject || op.action || '外发操作'}`,
        detail: `操作 ${op.protocolLabel || op.action || ''} · 收件人 ${op.recipient || '—'} · 级别 ${op.level || '内部'}`,
        status: '待审批', due: String(op.expiresAt || '').slice(0, 10), overdue: !!op.expired,
        urgency: op.expired ? '紧急' : soonMs ? '重要' : '普通', level: op.level || '内部',
        link: '#/approvals', created: op.createdAt || '', updated: op.updatedAt || '',
      });
    }
  } catch { /* 操作列表不可用时跳过审批聚合 */ }
  // 7) 文稿审查待处理
  for (const review of safeAll(db, "SELECT * FROM writing_reviews WHERE decision IS NULL AND (reviewer=? OR id IN (SELECT review_id FROM writing_editors WHERE actor=?)) ORDER BY created DESC LIMIT 50", actor, actor)) {
    items.push({
      id: 'writing-review:' + review.id, category: '文稿审查', sourceType: 'writing-review', sourceId: review.id,
      title: `待审查：${review.title}`, detail: `提交人 ${displayNameOf(users, review.owner)} · 待给出审查意见`,
      status: '待审查', due: '', overdue: false, urgency: '普通', level: '内部', link: '#/writing', created: review.created, updated: review.created,
    });
  }
  // 8) 系统告警（监控待确认事件）
  try {
    const monitorCenter = require('./monitor-center.cjs');
    monitorCenter.prepare(db);
    const events = monitorCenter.listEvents(db, actor, role, { status: '待确认', limit: 100 });
    for (const ev of events) {
      items.push({
        id: 'monitor-alert:' + ev.id, category: '系统告警', sourceType: 'monitor-event', sourceId: ev.id,
        title: `${ev.level} · ${ev.title}`, detail: `${ev.type}${ev.zoneName ? ' · ' + ev.zoneName : ''} · ${ev.occurredAt || ev.occurred_at || ''} · ${ev.status}`,
        status: ev.status, due: '', overdue: false,
        urgency: ev.level === '紧急' ? '紧急' : ev.level === '严重' ? '重要' : '普通', level: '内部',
        link: '#/monitor?tab=events&event=' + encodeURIComponent(ev.id), created: ev.created || ev.occurredAt || '', updated: ev.updated || ev.occurredAt || '',
      });
    }
  } catch { /* 监控模块不可用时跳过告警聚合 */ }

  const sorted = OC.sortInbox(items);
  /** @type {Record<string, number>} */
  const byCategory = {};
  for (const item of sorted) byCategory[item.category] = (byCategory[item.category] || 0) + 1;
  return {
    items: sorted,
    counts: {
      total: sorted.length, byCategory, urgent: sorted.filter((item) => item.urgency === '紧急').length,
      overdue: sorted.filter((item) => item.overdue).length,
    },
  };
}

/**
 * @param {any} service @param {{ actor: string, role: string }} context @param {any} auth
 * @param {any} input @param {any} ErrorType @param {any} [notifier]
 */
async function handle(service, context, auth, input, ErrorType, notifier = null) {
  const db = service.store.db;
  prepare(db);
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  const admin = role === '管理员';
  const auditor = role === '审计员';
  const manager = admin || auditor;
  if (!actor) throw new ErrorType('UNAUTHORIZED', '请登录后使用协同通信中心', 401);
  if (role === '访客') throw new ErrorType('FORBIDDEN', '访客无协同通信中心权限', 403);
  const now = new Date().toISOString();
  const today = cstToday();
  const action = typeof input?.action === 'string' ? input.action : '';
  /** @param {string} message @returns {never} */
  const fail = (message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  /** @param {string} message @returns {never} */
  const forbid = (message) => { throw new ErrorType('FORBIDDEN', message, 403); };
  /** @param {string} message @returns {never} */
  const notFound = (message) => { throw new ErrorType('NOT_FOUND', message, 404); };
  const text = (/** @type {any} */ value, /** @type {number} */ max = 200) => String(value === undefined || value === null ? '' : value).trim().slice(0, max);
  const users = directoryOf(auth);
  const usersMap = userMapOf(users);
  const userName = (/** @type {string} */ username) => displayNameOf(usersMap, username);
  const audit = (/** @type {string} */ kind, /** @type {any} */ detail) => {
    logComm(db, actor, kind, detail && (detail.threadId || detail.notificationId || detail.groupId || ''), detail, now);
    try { service.auditAction(actor, kind, detail); } catch { /* 审计失败不阻断只读查询 */ }
  };
  const threadById = (/** @type {any} */ id) => /** @type {any} */ (db.prepare('SELECT * FROM comm_threads WHERE id=?').get(String(id || '')));
  const requireThread = (/** @type {any} */ id) => {
    const row = threadById(id);
    if (!row) notFound('业务会话不存在');
    if (!canSeeThread(usersMap, actor, role, row)) forbid('无权访问该业务会话');
    return row;
  };

  if (action === 'overview') {
    const groups = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_groups ORDER BY created DESC').all()).map((row) => groupOut(row, usersMap));
    const threads = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_threads ORDER BY updated DESC').all()).filter((row) => canSeeThread(usersMap, actor, role, row));
    const notifyBase = manager ? "SELECT status FROM comm_notifications" : "SELECT status FROM comm_notifications WHERE recipient=? OR created_by=?";
    const notifyRows = /** @type {any[]} */ (manager ? db.prepare(notifyBase).all() : db.prepare(notifyBase).all(actor, actor));
    /** @type {Record<string, number>} */
    const notifyStats = { 已排队: 0, 已送达: 0, 已读: 0, 失败: 0, unread: 0 };
    for (const row of notifyRows) {
      notifyStats[row.status] = (notifyStats[row.status] || 0) + 1;
      if (row.status === '已排队' || row.status === '已送达') notifyStats.unread += 1;
    }
    return {
      me: { username: actor, displayName: userName(actor), role, department: (usersMap.get(actor) || {}).department || '' },
      users, groups, threadCount: threads.length, notifyStats,
      options: {
        channels: OC.CHANNELS, urgencies: OC.URGENCIES, levels: OC.LEVELS, categories: OC.CATEGORIES,
        statuses: OC.NOTIFY_STATUSES, topicTypes: OC.TOPIC_TYPES, visibilities: OC.VISIBILITIES,
      },
    };
  }

  if (action === 'inbox') {
    const inbox = buildInbox(service, { actor, role }, db, usersMap, today);
    const notifyRows = /** @type {any[]} */ (db.prepare('SELECT status FROM comm_notifications WHERE recipient=?').all(actor));
    /** @type {Record<string, number>} */
    const notifyStats = { 已排队: 0, 已送达: 0, 已读: 0, 失败: 0 };
    for (const row of notifyRows) notifyStats[row.status] = (notifyStats[row.status] || 0) + 1;
    return { ...inbox, notifyStats, unreadNotifications: notifyStats.已排队 + notifyStats.已送达, today };
  }

  if (action === 'thread-list') {
    const topicType = text(input.topicType, 20);
    const topicId = text(input.topicId, 80);
    const q = text(input.q, 60);
    const rows = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_threads ORDER BY updated DESC').all())
      .filter((row) => canSeeThread(usersMap, actor, role, row))
      .filter((row) => !topicType || row.topic_type === topicType)
      .filter((row) => !topicId || row.topic_id === topicId)
      .filter((row) => !q || String(row.title).includes(q) || String(row.topic_title).includes(q));
    return { items: rows.map((row) => threadSummary(db, row, usersMap, actor, role)) };
  }

  if (action === 'thread-detail') {
    const row = requireThread(input.id);
    db.prepare('INSERT INTO comm_reads(thread_id,actor,last_read) VALUES (?,?,?) ON CONFLICT(thread_id,actor) DO UPDATE SET last_read=excluded.last_read')
      .run(row.id, actor, now);
    return { detail: threadDetail(db, row, usersMap, actor, role) };
  }

  if (action === 'thread-create') {
    const title = text(input.title, MAX_TITLE);
    if (!title) fail('请填写会话主题');
    const topicType = OC.TOPIC_TYPE_KEYS.includes(input.topicType) ? input.topicType : 'general';
    const topicId = text(input.topicId, 80);
    const visibility = OC.VISIBILITY_KEYS.includes(input.visibility) ? input.visibility : 'participants';
    const level = OC.LEVELS.includes(input.level) ? input.level : '内部';
    if (level === '机密' && visibility !== 'participants') fail('高敏感会话仅允许参与人可见');
    const retentionDays = Math.max(1, Math.min(3650, Number(input.retentionDays) || 90));
    const rawParticipants = Array.isArray(input.participants) ? input.participants : [];
    if (rawParticipants.length > MAX_RECIPIENTS) fail('参与人数过多');
    const participants = [...new Set([actor, ...rawParticipants.map((/** @type {any} */ item) => String(item || '').trim())])].filter(Boolean);
    for (const username of participants) if (!usersMap.has(username)) fail('参会人不存在：' + username);
    let topicTitle = text(input.topicTitle, 120);
    if (!topicTitle && topicId) {
      if (topicType === 'decision') { const row = safeGet(db, 'SELECT title FROM decision_items WHERE id=?', topicId); if (row) topicTitle = String(row.title); }
      else if (topicType === 'meeting') { const row = safeGet(db, 'SELECT title FROM meetings WHERE id=?', topicId); if (row) topicTitle = String(row.title); }
      else if (topicType === 'review') { const row = safeGet(db, 'SELECT label,issue FROM review_actions WHERE id=?', topicId); if (row) topicTitle = String(row.label || row.issue || ''); }
      else if (topicType === 'rectification') { const row = safeGet(db, 'SELECT title FROM monitor_events WHERE id=?', topicId); if (row) topicTitle = String(row.title); }
      else if (topicType === 'task') { const row = safeGet(db, 'SELECT title FROM decision_tasks WHERE id=?', topicId); if (row) topicTitle = String(row.title); }
      else if (topicType === 'document') {
        try {
          const doc = service.getDocument(topicId, { actor, role });
          if (doc && doc.title) topicTitle = String(doc.title);
        } catch { /* 无权或不存在时保留手工标题 */ }
      }
    }
    const id = newId('THR');
    db.prepare('INSERT INTO comm_threads(id,title,topic_type,topic_id,topic_title,category,visibility,level,status,participants,retention_days,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, title, topicType, topicId, topicTitle, text(input.category, 30) || '业务讨论', visibility, level, 'open', JSON.stringify(participants), retentionDays, actor, now, now);
    const firstMessage = text(input.firstMessage, MAX_BODY);
    if (firstMessage) {
      db.prepare('INSERT INTO comm_messages(id,thread_id,author,body,kind,link,created) VALUES (?,?,?,?,?,?,?)')
        .run(newId('MSG'), id, actor, firstMessage, 'message', '', now);
    }
    audit('创建业务会话', { threadId: id, topicType, topicId, visibility, level, retentionDays, participants: participants.length });
    return { id, detail: threadDetail(db, threadById(id), usersMap, actor, role) };
  }

  if (action === 'thread-update') {
    const row = requireThread(input.id);
    if (!(admin || row.created_by === actor)) forbid('仅会话发起人或管理员可修改会话设置');
    const sets = [];
    const args = [];
    if (input.title !== undefined) {
      const title = text(input.title, MAX_TITLE);
      if (!title) fail('请填写会话主题');
      sets.push('title=?'); args.push(title);
    }
    if (input.visibility !== undefined) {
      if (!OC.VISIBILITY_KEYS.includes(input.visibility)) fail('可见范围无效');
      sets.push('visibility=?'); args.push(input.visibility);
    }
    if (input.level !== undefined) {
      if (!OC.LEVELS.includes(input.level)) fail('会话密级无效');
      sets.push('level=?'); args.push(input.level);
    }
    if (input.retentionDays !== undefined) {
      const days = Number(input.retentionDays);
      if (!Number.isFinite(days) || days < 1 || days > 3650) fail('保存期限须在 1–3650 天之间');
      sets.push('retention_days=?'); args.push(Math.floor(days));
    }
    if (input.status !== undefined) {
      if (!OC.THREAD_STATUSES.includes(input.status)) fail('会话状态无效');
      sets.push('status=?'); args.push(input.status);
    }
    if (input.participants !== undefined) {
      if (!Array.isArray(input.participants) || input.participants.length > MAX_RECIPIENTS) fail('参与人列表无效');
      const participants = [...new Set([row.created_by, ...input.participants.map((/** @type {any} */ item) => String(item || '').trim())])].filter(Boolean);
      for (const username of participants) if (!usersMap.has(username)) fail('参与人不存在：' + username);
      sets.push('participants=?'); args.push(JSON.stringify(participants));
    }
    const nextLevel = input.level !== undefined ? input.level : row.level;
    const nextVisibility = input.visibility !== undefined ? input.visibility : row.visibility;
    if (nextLevel === '机密' && nextVisibility !== 'participants') fail('高敏感会话仅允许参与人可见');
    if (!sets.length) fail('没有可更新的字段');
    sets.push('updated=?'); args.push(now); args.push(row.id);
    db.prepare('UPDATE comm_threads SET ' + sets.join(',') + ' WHERE id=?').run(...args);
    audit('修改业务会话设置', { threadId: row.id, fields: sets.filter((item) => item !== 'updated=?').map((item) => item.split('=')[0]) });
    return { detail: threadDetail(db, threadById(row.id), usersMap, actor, role) };
  }

  if (action === 'message-post') {
    const row = requireThread(input.id);
    if (row.status !== 'open' && !admin) fail('会话已关闭或归档，不能继续发送消息');
    const body = text(input.body, MAX_BODY);
    if (!body) fail('请填写消息内容');
    if (body.length > MAX_BODY) fail('消息内容过长');
    const kind = ['message', 'note', 'decision'].includes(input.kind) ? input.kind : 'message';
    const link = OC.validateInternalLink(input.link || '');
    if (link === null) fail('链接必须是站内受控链接（#/… 或 /…）');
    const id = newId('MSG');
    db.prepare('INSERT INTO comm_messages(id,thread_id,author,body,kind,link,created) VALUES (?,?,?,?,?,?,?)')
      .run(id, row.id, actor, body, kind, link || '', now);
    db.prepare('UPDATE comm_threads SET updated=? WHERE id=?').run(now, row.id);
    db.prepare('INSERT INTO comm_reads(thread_id,actor,last_read) VALUES (?,?,?) ON CONFLICT(thread_id,actor) DO UPDATE SET last_read=excluded.last_read')
      .run(row.id, actor, now);
    const excerpt = row.level === '机密' ? '' : body.slice(0, 80);
    logComm(db, actor, '发送会话消息', row.id, { threadId: row.id, messageId: id, level: row.level, excerpt }, now);
    try { service.auditAction(actor, '发送业务会话消息', { threadId: row.id, messageId: id, level: row.level, length: body.length }); } catch { /* ignore */ }
    if (input.notify === true) {
      const recipients = [...new Set([row.created_by, ...arrayOf(row.participants)])].filter((username) => username && username !== actor && usersMap.has(username));
      if (recipients.length) {
        await notify(service, {
          actor, recipients, title: '业务会话：' + row.title,
          body: `${userName(actor)} 在「${row.title}」中发送了新消息，请前往查看。`,
          link: '#/communications?thread=' + encodeURIComponent(row.id), urgency: '普通', level: row.level,
          category: '业务通知', channels: ['站内'], sourceType: 'thread', sourceId: row.id,
        }, notifier);
      }
    }
    return { detail: threadDetail(db, threadById(row.id), usersMap, actor, role) };
  }

  if (action === 'notifications') {
    const scopeAll = manager && input.scope !== 'mine';
    const filters = [];
    const args = [];
    if (!scopeAll) { filters.push('(recipient=? OR created_by=?)'); args.push(actor, actor); }
    if (input.status && OC.NOTIFY_STATUSES.includes(input.status)) { filters.push('status=?'); args.push(input.status); }
    if (input.channel && OC.CHANNELS.includes(input.channel)) { filters.push('channel=?'); args.push(input.channel); }
    if (text(input.q, 60)) { filters.push('(title LIKE ? OR body LIKE ? OR recipient LIKE ?)'); const like = '%' + text(input.q, 60) + '%'; args.push(like, like, like); }
    const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    const rows = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_notifications' + where + ' ORDER BY created DESC, rowid DESC LIMIT 300').all(...args));
    const baseWhere = scopeAll ? '' : ' WHERE recipient=? OR created_by=?';
    const baseRows = /** @type {any[]} */ (scopeAll ? db.prepare('SELECT status FROM comm_notifications').all() : db.prepare('SELECT status FROM comm_notifications' + baseWhere).all(actor, actor));
    /** @type {Record<string, number>} */
    const stats = { total: baseRows.length, 已排队: 0, 已送达: 0, 已读: 0, 失败: 0, unread: 0 };
    for (const row of baseRows) {
      stats[row.status] = (stats[row.status] || 0) + 1;
      if ((row.status === '已排队' || row.status === '已送达')) stats.unread += 1;
    }
    return { items: rows.map((row) => notificationOut(row, usersMap, actor, manager)), stats, scope: scopeAll ? 'all' : 'mine' };
  }

  if (action === 'notify-send') {
    const recipientsRaw = Array.isArray(input.recipients) ? input.recipients : [];
    if (!recipientsRaw.length) fail('请选择通知接收人');
    if (recipientsRaw.length > MAX_RECIPIENTS) fail('单次通知接收人不能超过 ' + MAX_RECIPIENTS + ' 人');
    const recipients = [...new Set(recipientsRaw.map((/** @type {any} */ item) => String(item || '').trim()).filter(Boolean))];
    for (const username of recipients) if (!usersMap.has(username)) fail('接收人不存在：' + username);
    const title = text(input.title, MAX_TITLE);
    if (!title) fail('请填写通知标题');
    const bodyRaw = String(input.body === undefined || input.body === null ? '' : input.body).trim();
    if (bodyRaw.length > 2000) fail('通知正文不能超过 2000 字');
    const link = OC.validateInternalLink(input.link || '');
    if (link === null) fail('通知链接必须是站内受控链接（#/… 或 /…），不能指向外部地址');
    const urgency = OC.URGENCIES.includes(input.urgency) ? input.urgency : '普通';
    const level = OC.LEVELS.includes(input.level) ? input.level : '内部';
    const category = OC.CATEGORIES.includes(input.category) ? input.category : '业务通知';
    const sensitive = OC.isSensitive(level, input.hintOnly === true);
    if (sensitive && !link) fail('高敏感通知必须提供站内受控链接，正文请在授权系统内查看');
    let channels;
    if (Array.isArray(input.channels) && input.channels.length) {
      channels = input.channels.filter((/** @type {any} */ channel) => OC.CHANNELS.includes(channel));
      if (!channels.length) fail('通知渠道无效');
    } else {
      channels = OC.routeChannels(urgency);
    }
    const result = await notify(service, { actor, recipients, title, body: bodyRaw, link: link || '', urgency, level, category, channels, hintOnly: input.hintOnly === true, sourceType: text(input.sourceType, 40) || 'manual', sourceId: text(input.sourceId, 120) }, notifier);
    return { notifications: result.notifications.map((row) => notificationOut(row, usersMap, actor, manager)), channels: result.channels, sensitive: result.sensitive };
  }

  if (action === 'notify-resend') {
    const row = /** @type {any} */ (db.prepare('SELECT * FROM comm_notifications WHERE id=?').get(String(input.id || '')));
    if (!row) notFound('通知不存在');
    if (!(manager || row.created_by === actor || row.recipient === actor)) forbid('无权补发该通知');
    const updated = await deliverOne(db, row, notifier, now);
    audit('补发协同通知', { notificationId: row.id, recipient: row.recipient, channel: row.channel, status: updated.status });
    return { notification: notificationOut(updated, usersMap, actor, manager) };
  }

  if (action === 'notify-read') {
    const row = /** @type {any} */ (db.prepare('SELECT * FROM comm_notifications WHERE id=?').get(String(input.id || '')));
    if (!row) notFound('通知不存在');
    if (row.recipient !== actor) forbid('仅接收人可标记已读');
    if (row.status !== '已读') {
      db.prepare("UPDATE comm_notifications SET status='已读', read_at=?, updated=? WHERE id=?").run(now, now, row.id);
    }
    return { notification: notificationOut(/** @type {any} */ (db.prepare('SELECT * FROM comm_notifications WHERE id=?').get(row.id)), usersMap, actor, manager) };
  }

  if (action === 'notify-read-all') {
    const result = db.prepare("UPDATE comm_notifications SET status='已读', read_at=?, updated=? WHERE recipient=? AND status IN ('已排队','已送达')").run(now, now, actor);
    return { updated: Number(result.changes || 0) };
  }

  if (action === 'group-save') {
    const id = text(input.id, 80);
    const name = text(input.name, 60);
    if (!name) fail('请填写群组名称');
    const description = text(input.description, 300);
    const department = text(input.department, 40);
    const rawMembers = Array.isArray(input.members) ? input.members : [];
    if (rawMembers.length > 200) fail('群组成员过多');
    const members = [...new Set(rawMembers.map((/** @type {any} */ item) => String(item || '').trim()).filter(Boolean))];
    for (const username of members) if (!usersMap.has(username)) fail('成员不存在：' + username);
    if (id) {
      const row = /** @type {any} */ (db.prepare('SELECT * FROM comm_groups WHERE id=?').get(id));
      if (!row) notFound('群组不存在');
      if (!(admin || row.created_by === actor)) forbid('仅群组创建人或管理员可修改群组');
      db.prepare('UPDATE comm_groups SET name=?,description=?,department=?,members=?,updated=? WHERE id=?').run(name, description, department, JSON.stringify(members), now, id);
      audit('修改通讯群组', { groupId: id, name, members: members.length });
    } else {
      const gid = newId('GRP');
      db.prepare('INSERT INTO comm_groups(id,name,description,department,members,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?)')
        .run(gid, name, description, department, JSON.stringify(members), actor, now, now);
      audit('创建通讯群组', { groupId: gid, name, members: members.length });
      return { id: gid, group: groupOut(/** @type {any} */ (db.prepare('SELECT * FROM comm_groups WHERE id=?').get(gid)), usersMap) };
    }
    return { group: groupOut(/** @type {any} */ (db.prepare('SELECT * FROM comm_groups WHERE id=?').get(id)), usersMap) };
  }

  if (action === 'group-delete') {
    const row = /** @type {any} */ (db.prepare('SELECT * FROM comm_groups WHERE id=?').get(String(input.id || '')));
    if (!row) notFound('群组不存在');
    if (!(admin || row.created_by === actor)) forbid('仅群组创建人或管理员可删除群组');
    db.prepare('DELETE FROM comm_groups WHERE id=?').run(row.id);
    audit('删除通讯群组', { groupId: row.id, name: row.name });
    return { ok: true };
  }

  if (action === 'audit-list') {
    const rows = manager
      ? /** @type {any[]} */ (db.prepare('SELECT * FROM comm_audit ORDER BY id DESC LIMIT 200').all())
      : /** @type {any[]} */ (db.prepare('SELECT * FROM comm_audit WHERE actor=? ORDER BY id DESC LIMIT 200').all(actor));
    const items = rows.map((row) => {
      let detail = {};
      try { detail = JSON.parse(row.detail || '{}'); } catch { detail = {}; }
      return { id: row.id, actor: row.actor, actorName: userName(row.actor), action: row.action, target: row.target, detail, created: row.created };
    });
    const approvalOpinions = manager
      ? safeAll(db, "SELECT id,title,owner,reviewer,decision,comment,suggestion,created FROM writing_reviews WHERE decision IS NOT NULL AND decision<>'' ORDER BY created DESC LIMIT 100")
        .map((row) => ({ id: row.id, title: row.title, owner: row.owner, ownerName: userName(row.owner), reviewer: row.reviewer, reviewerName: userName(row.reviewer), decision: row.decision, comment: row.comment || '', created: row.created }))
      : [];
    return { items, approvalOpinions, scope: manager ? 'all' : 'mine' };
  }

  if (action === 'purge-expired') {
    if (!admin) forbid('仅管理员可清理到期通信记录');
    const rows = /** @type {any[]} */ (db.prepare('SELECT * FROM comm_threads').all()).filter((row) => {
      const until = OC.retentionUntil(row.created, Number(row.retention_days || 0));
      return until && until < today;
    });
    for (const row of rows) {
      db.prepare('DELETE FROM comm_messages WHERE thread_id=?').run(row.id);
      db.prepare('DELETE FROM comm_reads WHERE thread_id=?').run(row.id);
      db.prepare('DELETE FROM comm_threads WHERE id=?').run(row.id);
    }
    if (rows.length) audit('清理到期业务会话', { removed: rows.length, threadIds: rows.slice(0, 10).map((row) => row.id) });
    return { removed: rows.length, today };
  }

  fail('未知操作：' + action);
}

module.exports = {
  prepare, handle, notify, buildInbox, directoryOf, unreadNotifyCount, interpretDelivery, deliverOne,
};
