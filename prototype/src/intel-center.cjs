'use strict';

// 智能中枢（v0.86）：企业级上下文引擎（按权限聚合文档/制度/会议/决策/审批/履约/整改/任务/案卷）、
// 带证据链的智能回答（原文事实/制度依据/模型推断/待核实 + 追问 + 多智能体分工）、
// 主动式工作助手（主动风险发现、预测预警、确认/忽略/通知授权）、任务规划与逐步授权执行、
// 企业偏好适配（部门模板 + 个人偏好）、反馈学习、持续质量评测。
const crypto = require('node:crypto');
const OI = require('../public/office-intel.js');
const Adv = require('../public/office-review-advanced.js');
const decisionCenter = require('./decision-center.cjs');
const commCenter = require('./comm-center.cjs');
const monitorCenter = require('./monitor-center.cjs');

const MAX_QUESTION = 500;
const MAX_GOAL = 300;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** @param {string} prefix */
function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }

/** @param {any} db @param {string} sql @param {...any} args @returns {any[]} */
function safeAll(db, sql, ...args) {
  try { return /** @type {any[]} */ (db.prepare(sql).all(...args)); } catch { return []; }
}

/** @param {any} db @param {string} sql @param {...any} args @returns {any} */
function safeGet(db, sql, ...args) {
  try { return /** @type {any} */ (db.prepare(sql).get(...args)); } catch { return null; }
}

/** @param {any} value @param {any} fallback */
function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

/** @param {any} value @returns {string[]} */
function arrayOf(value) {
  if (Array.isArray(value)) return value.filter((/** @type {any} */ item) => typeof item === 'string');
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((/** @type {any} */ item) => typeof item === 'string') : []; } catch { return []; }
  }
  return [];
}

/** @param {any} value @param {number} max */
function text(value, max) {
  return String(value === undefined || value === null ? '' : value).trim().slice(0, max);
}

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intel_preferences (
      scope TEXT NOT NULL, target TEXT NOT NULL, prefs TEXT NOT NULL DEFAULT '{}',
      updated_by TEXT NOT NULL DEFAULT '', updated TEXT NOT NULL, PRIMARY KEY(scope, target)
    );
    CREATE TABLE IF NOT EXISTS intel_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, answer_id TEXT NOT NULL DEFAULT '',
      item_key TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', rule TEXT NOT NULL DEFAULT '',
      verdict TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intel_feedback_rule ON intel_feedback(rule, category);
    CREATE INDEX IF NOT EXISTS intel_feedback_actor ON intel_feedback(actor);
    CREATE TABLE IF NOT EXISTS intel_alerts (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, rule TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT '中', title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', suggestion TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '[]', prediction TEXT NOT NULL DEFAULT '{}',
      source_type TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '',
      assignee TEXT NOT NULL DEFAULT '', due TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '待确认', handled_by TEXT NOT NULL DEFAULT '', handled_at TEXT NOT NULL DEFAULT '',
      dedupe_key TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS intel_alerts_dedupe ON intel_alerts(actor, dedupe_key);
    CREATE TABLE IF NOT EXISTS intel_plans (
      id TEXT PRIMARY KEY, goal TEXT NOT NULL, template TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '草稿',
      preferences TEXT NOT NULL DEFAULT '{}', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS intel_plan_steps (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, seq INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      tool TEXT NOT NULL DEFAULT '', risk TEXT NOT NULL DEFAULT '低', requires_approval INTEGER NOT NULL DEFAULT 1,
      confirm_required INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '待授权',
      authorized_by TEXT NOT NULL DEFAULT '', authorized_at TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '', executed_at TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intel_plan_steps_plan ON intel_plan_steps(plan_id, seq);
    CREATE TABLE IF NOT EXISTS intel_answers (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '{}',
      context_summary TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intel_answers_actor ON intel_answers(actor, created);
    CREATE TABLE IF NOT EXISTS intel_eval_runs (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '{}',
      cases TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS intel_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL DEFAULT '', action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
  `);
}

/** @param {any} db @param {string} actor @param {string} action @param {string} target @param {any} detail @param {string} now */
function logEvent(db, actor, action, target, detail, now) {
  try { db.prepare('INSERT INTO intel_events(actor,action,target,detail,created) VALUES (?,?,?,?,?)').run(actor, action, target, JSON.stringify(detail || {}), now); } catch { /* ignore */ }
}

/** @param {any} auth @returns {any[]} */
function directoryOf(auth) {
  try {
    return (auth && typeof auth.listUsers === 'function' ? auth.listUsers() : [])
      .filter((/** @type {any} */ user) => user && !user.disabled)
      .map((/** @type {any} */ user) => ({ username: user.username, displayName: user.displayName || user.username, role: user.role, department: user.department || '', jobTitle: user.jobTitle || '' }));
  } catch { return []; }
}

/** @param {any[]} users @param {string} username */
function displayNameOf(users, username) {
  const user = users.find((/** @type {any} */ item) => item.username === username);
  return (user && user.displayName) || username || '';
}

/** @param {any} db @param {string} scope @param {string} target */
function prefsOf(db, scope, target) {
  const row = safeGet(db, 'SELECT prefs FROM intel_preferences WHERE scope=? AND target=?', scope, target);
  return row ? parseJson(row.prefs, {}) : {};
}

/** @param {any} db @param {string} actor @param {string} department */
function effectivePreferences(db, actor, department) {
  let prefs = OI.normalizePreferences(prefsOf(db, 'department', department || ''));
  prefs = OI.normalizePreferences(prefsOf(db, 'user', actor), prefs);
  return prefs;
}

/** @param {any} db @param {string} actor @param {boolean} admin @param {boolean} [allForAdmin] */
function feedbackRows(db, actor, admin, allForAdmin = true) {
  return admin && allForAdmin ? safeAll(db, 'SELECT * FROM intel_feedback ORDER BY id') : safeAll(db, 'SELECT * FROM intel_feedback WHERE actor=? ORDER BY id', actor);
}

// ---------- 企业级业务上下文（按当前账号权限） ----------
/**
 * @param {any} service @param {{actor:string, role:string}} context @param {any} auth @param {{today?:string,documentId?:string}} [options]
 */
function buildContext(service, context, auth, options = {}) {
  const db = service.store.db;
  prepare(db);
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  const admin = role === '管理员';
  const auditor = role === '审计员';
  const today = options.today || OI.todayIso();
  const users = directoryOf(auth);
  const me = users.find((/** @type {any} */ u) => u.username === actor) || { username: actor, role, displayName: actor, department: '' };

  // 文档 + 制度（跳过已删除/污染/无权；机密仅管理员）
  /** @type {any[]} */
  const documents = [];
  /** @type {any[]} */
  const standards = [];
  /** @type {any[]} */
  let listed = [];
  try { listed = service.listDocuments(context) || []; } catch { listed = []; }
  const stdByDoc = new Map(safeAll(db, 'SELECT * FROM office_standards').map((/** @type {any} */ row) => [row.doc, row]));
  const candidates = options.documentId
    ? [...listed.filter(item => item?.id === options.documentId),
      ...listed.filter(item => item && item.id !== options.documentId && stdByDoc.has(item.id))]
    : listed;
  for (const item of candidates.slice(0, 120)) {
    if (!item || item.deleted) continue;
    let doc = null;
    try { doc = service.getDocument(item.id, context); } catch { doc = null; }
    if (!doc || doc.deleted || doc.tainted) continue;
    const level = doc.level || item.level || '内部';
    if (level === '机密' && !admin) continue;
    const body = doc.body === null || doc.body === undefined ? '' : String(doc.body);
    const title = doc.title || item.title || item.id;
    const modality = OI.classifyModality({ type: item.type || doc.type || '', title, mime: doc.mime || '' }, body);
    const entry = {
      id: item.id, type: item.type || doc.type || 'document', title, level, owner: doc.owner || item.owner || '',
      modality, body: body.slice(0, 20000), fields: body ? Adv.extractFields(body).slice(0, 60) : [],
      obligations: body ? Adv.extractObligations(body).slice(0, 30) : [], expires: doc.expires || '',
      hash: doc.documentHash || '', link: '#/files?id=' + encodeURIComponent(item.id), updated: doc.updated || doc.created || '',
    };
    documents.push(entry);
    const std = stdByDoc.get(item.id);
    if (std) {
      standards.push({
        doc: item.id, id: item.id, title, revision: Number(std.revision) || 1, category: std.category || '制度',
        authority: std.authority || '', effective: std.effective || '', expires: std.expires || '', body: entry.body,
        link: entry.link, updated: std.updated || std.effective || '',
      });
    }
  }

  // 会议（与会议中心一致：管理员或发起人/参会人可见）
  /** @type {any[]} */
  const meetings = [];
  for (const row of safeAll(db, 'SELECT * FROM meetings ORDER BY COALESCE(scheduled_at, created) DESC LIMIT 120')) {
    if (row.status === '已销毁') continue;
    if (!(admin || row.owner === actor || arrayOf(row.participants).includes(actor))) continue;
    const minutes = safeGet(db, 'SELECT * FROM meeting_minutes WHERE meeting_id=?', row.id);
    const decisions = safeAll(db, 'SELECT * FROM meeting_decisions WHERE meeting_id=? AND confirmed=1 ORDER BY created', row.id);
    const tasks = safeAll(db, 'SELECT * FROM meeting_tasks WHERE meeting_id=? AND confirmed=1 ORDER BY due, created', row.id);
    const transcript = safeAll(db, 'SELECT speaker, text, start_ms FROM meeting_transcript WHERE meeting_id=? ORDER BY seq, id LIMIT 300', row.id);
    const rec = safeGet(db, "SELECT COUNT(*) AS n FROM meeting_recordings WHERE meeting_id=? AND status='ready'", row.id);
    meetings.push({
      id: row.id, title: row.title, date: String(row.ended_at || row.started_at || row.scheduled_at || row.created || '').slice(0, 10),
      status: row.status, level: row.level, agenda: row.agenda || '', caseId: row.case_id || '', materials: parseJson(row.materials, []),
      decisions: decisions.map((/** @type {any} */ d) => ({ id: d.id, text: d.text, quote: d.quote || '', speaker: d.speaker || '' })),
      tasks: tasks.map((/** @type {any} */ t) => ({ id: t.id, title: t.title, assignee: t.assignee || '', due: t.due || '', status: t.status, quote: t.quote || '', updated: t.updated || '' })),
      minutesText: minutes && minutes.confirmed ? String(minutes.text || '') : '',
      transcript: transcript.map((/** @type {any} */ t) => ({ speaker: t.speaker || '', text: t.text || '', startMs: Number(t.start_ms) || 0 })),
      recordings: Number(rec && rec.n) || 0, updated: row.updated || '',
    });
    if (meetings.length >= 30) break;
  }

  // 决策事项（与决策支持中心一致）
  /** @type {any[]} */
  const decisions = [];
  for (const row of safeAll(db, 'SELECT * FROM decision_items ORDER BY created DESC LIMIT 200')) {
    if (!decisionCenter.canViewDecision(row, actor, role)) continue;
    const optionRows = safeAll(db, 'SELECT * FROM decision_options WHERE decision_id=? ORDER BY created', row.id);
    const evidence = safeAll(db, 'SELECT * FROM decision_evidence WHERE decision_id=? ORDER BY created', row.id);
    decisions.push({
      id: row.id, title: row.title, status: row.status, level: row.level, owner: row.owner || '', coordinator: row.coordinator || '',
      due: row.due || '', decision: row.decision || '', background: row.background || '', chosenOptionId: row.chosen_option_id || '',
      options: optionRows.map((/** @type {any} */ o) => ({ id: o.id, name: o.name, summary: o.summary || '', cost: o.cost, benefit: o.benefit, risk: o.risk, compliance: o.compliance })),
      evidence: evidence.map((/** @type {any} */ e) => ({ kind: e.kind, refId: e.ref_id || '', title: e.title || '', quote: e.quote || '' })),
      meetingId: row.meeting_id || '', caseId: row.case_id || '', created: row.created, updated: row.updated,
      link: '#/decisions?id=' + encodeURIComponent(row.id),
    });
  }

  // 履约事项（本人；管理员全部）
  const obligationRows = admin
    ? safeAll(db, 'SELECT * FROM review_obligations ORDER BY done, due LIMIT 500')
    : safeAll(db, 'SELECT * FROM review_obligations WHERE actor=? ORDER BY done, due LIMIT 500', actor);
  const obligations = obligationRows.map((/** @type {any} */ row) => ({ ...row, done: !!row.done, daysLeft: OI.dayDiff(today, row.due) }));

  // 监控事件 / 整改 / 传感器（按区域授权）
  /** @type {any[]} */
  let monitorEvents = [];
  try {
    monitorCenter.prepare(db);
    const events = monitorCenter.listEvents(db, actor, role, { limit: 120 });
    monitorEvents = events.map((/** @type {any} */ ev) => ({
      id: ev.id, type: ev.type, level: ev.level, title: ev.title || ev.type, description: ev.description || '',
      status: ev.status, zoneId: ev.zoneId ?? ev.zone_id ?? '', zoneName: ev.zoneName ?? ev.zone_name ?? '',
      occurredAt: ev.occurredAt ?? ev.occurred_at ?? '', caseId: ev.caseId ?? ev.case_id ?? '', updated: ev.updated || '',
    }));
  } catch { monitorEvents = []; }
  const eventById = new Map(monitorEvents.map((/** @type {any} */ ev) => [ev.id, ev]));
  const rectRows = safeAll(db, 'SELECT * FROM monitor_rectifications ORDER BY due, created LIMIT 500');
  const rectifications = [];
  for (const row of rectRows) {
    const ev = eventById.get(row.event_id);
    if (!(ev || row.assignee === actor || admin || auditor)) continue;
    rectifications.push({
      id: row.id, eventId: row.event_id, title: row.title, assignee: row.assignee || '', due: row.due || '', status: row.status,
      note: row.note || '', eventTitle: ev ? ev.title : '', eventType: ev ? ev.type : '', eventLevel: ev ? ev.level : '',
      zoneId: ev ? ev.zoneId : '', updated: row.updated || '',
    });
  }
  /** @type {any[]} */
  let sensors = [];
  try {
    const zoneIds = new Set(monitorCenter.visibleZoneIds(db, actor, role));
    const zones = new Map(safeAll(db, 'SELECT id, name FROM monitor_zones').map((/** @type {any} */ z) => [z.id, z.name]));
    for (const s of safeAll(db, 'SELECT * FROM monitor_sensors WHERE enabled=1 ORDER BY name LIMIT 200')) {
      if (!zoneIds.has(s.zone_id)) continue;
      const readings = safeAll(db, 'SELECT value, status, created FROM monitor_sensor_readings WHERE sensor_id=? ORDER BY id DESC LIMIT 8', s.id).reverse();
      sensors.push({
        id: s.id, name: s.name, zoneId: s.zone_id, zoneName: zones.get(s.zone_id) || '', type: s.type, unit: s.unit || '',
        value: s.value, status: s.status || '正常', min: s.min, max: s.max, updated: s.updated || s.last_seen || '',
        readings: readings.length ? readings : (s.value !== null && s.value !== undefined ? [{ value: s.value }] : []),
      });
    }
  } catch { sensors = []; }

  // 任务（决策执行任务 + 会议督办任务）
  /** @type {any[]} */
  const tasks = [];
  for (const row of safeAll(db, "SELECT t.*, d.title AS decision_title, d.level AS decision_level, d.owner AS d_owner, d.coordinator AS d_coordinator, d.created_by AS d_created_by FROM decision_tasks t JOIN decision_items d ON d.id=t.decision_id WHERE t.status IN ('待执行','进行中') ORDER BY t.due LIMIT 300")) {
    if (!decisionCenter.canViewDecision({ created_by: row.d_created_by, owner: row.d_owner, coordinator: row.d_coordinator, level: row.decision_level }, actor, role)) continue;
    tasks.push({ id: row.id, title: row.title, assignee: row.assignee || '', due: row.due || '', status: row.status, progress: Number(row.progress || 0), source: 'decision', refId: row.decision_id, refTitle: row.decision_title, quote: '', updated: row.updated || '' });
  }
  for (const meeting of meetings) {
    for (const task of meeting.tasks) {
      if (['已完成', '已取消'].includes(task.status)) continue;
      tasks.push({ id: task.id, title: task.title, assignee: task.assignee, due: task.due, status: task.status, progress: 0, source: 'meeting', refId: meeting.id, refTitle: meeting.title, quote: task.quote || '', updated: task.updated || '' });
    }
  }

  // 审批（待审批操作）
  /** @type {any[]} */
  const approvals = [];
  try {
    const operations = (service.listOperations(context) || {}).items || [];
    for (const op of operations) {
      if (op.state !== 'frozen') continue;
      const required = (op.mailApproval && op.mailApproval.required) || [];
      if (!(admin || auditor || op.createdBy === actor || required.includes(actor))) continue;
      approvals.push({ operationId: op.operationId, subject: op.subject || op.action || '操作', action: op.action || '', recipient: op.recipient || '', state: op.state, createdBy: op.createdBy || '', createdAt: op.createdAt || op.created || '' });
      if (approvals.length >= 20) break;
    }
  } catch { approvals.length = 0; }

  // 案卷
  /** @type {any[]} */
  let cases = [];
  try { cases = ((service.listCases(context) || {}).items || []).slice(0, 50).map((/** @type {any} */ c) => ({ id: c.id || c.caseId, title: c.title, status: c.status, department: c.department || '', level: c.level || '内部' })); } catch { cases = []; }

  const fbRows = feedbackRows(db, actor, admin);
  const feedback = OI.aggregateFeedback(fbRows);
  const preferences = effectivePreferences(db, actor, me.department || '');
  const bundle = {
    today, actor: { username: actor, role, displayName: me.displayName || actor, department: me.department || '' },
    documents, standards, meetings, decisions, obligations, rectifications, monitorEvents, sensors, tasks, cases, approvals,
    preferences, feedback,
  };
  return {
    bundle, users, me, relations: OI.buildRelations(bundle), modalities: OI.modalitySummary(bundle),
    counts: {
      documents: documents.length, standards: standards.length, meetings: meetings.length, decisions: decisions.length,
      obligations: obligations.length, rectifications: rectifications.length, monitorEvents: monitorEvents.length,
      sensors: sensors.length, tasks: tasks.length, approvals: approvals.length, cases: cases.length,
    },
  };
}

/** @param {any} ctx */
function publicContext(ctx) {
  const b = ctx.bundle;
  const preview = (/** @type {any[]} */ list, /** @type {number} */ cap, /** @type {(x:any)=>any} */ map) => list.slice(0, cap).map(map);
  return {
    counts: ctx.counts, modalities: ctx.modalities, relations: ctx.relations,
    objects: {
      documents: preview(b.documents, 12, (d) => ({ id: d.id, title: d.title, level: d.level, modality: d.modality, excerpt: String(d.body || '').replace(/\s+/g, ' ').slice(0, 120), link: d.link, expires: d.expires })),
      standards: preview(b.standards, 12, (s) => ({ id: s.doc, title: s.title, revision: s.revision, category: s.category, authority: s.authority, effective: s.effective, expires: s.expires, link: s.link })),
      meetings: preview(b.meetings, 8, (m) => ({ id: m.id, title: m.title, date: m.date, status: m.status, decisions: m.decisions.length, tasks: m.tasks.length, recordings: m.recordings })),
      decisions: preview(b.decisions, 8, (d) => ({ id: d.id, title: d.title, status: d.status, due: d.due, options: d.options.length, link: d.link })),
      obligations: preview(b.obligations.filter((/** @type {any} */ o) => !o.done), 10, (o) => ({ id: o.id, title: o.title, kind: o.kind, due: o.due, daysLeft: o.daysLeft, actor: o.actor, quote: o.quote })),
      rectifications: preview(b.rectifications, 8, (r) => ({ id: r.id, title: r.title, assignee: r.assignee, due: r.due, status: r.status, eventTitle: r.eventTitle })),
      monitorEvents: preview(b.monitorEvents, 8, (e) => ({ id: e.id, title: e.title, type: e.type, level: e.level, status: e.status, zoneName: e.zoneName, occurredAt: String(e.occurredAt).slice(0, 19) })),
      sensors: preview(b.sensors, 8, (s) => ({ id: s.id, name: s.name, value: s.value, unit: s.unit, status: s.status, min: s.min, max: s.max, zoneName: s.zoneName })),
      tasks: preview(b.tasks, 10, (t) => ({ id: t.id, title: t.title, assignee: t.assignee, due: t.due, status: t.status, source: t.source, refTitle: t.refTitle })),
      approvals: preview(b.approvals, 6, (a) => ({ subject: a.subject, state: a.state, createdBy: a.createdBy })),
      cases: preview(b.cases, 6, (c) => ({ id: c.id, title: c.title, status: c.status })),
    },
    preferences: b.preferences, generatedAt: new Date().toISOString(),
    note: '仅汇总当前账号有权访问的业务对象；机密文件仅管理员可见；会议仅发起人/参会人/管理员可见；监控按区域授权。',
  };
}

/** @param {any} weights @param {any} row */
function alertOut(weights, row) {
  const entry = weights[row.rule];
  return {
    id: row.id, kind: row.kind, rule: row.rule || '', level: row.level, title: row.title, detail: row.detail, suggestion: row.suggestion,
    evidence: parseJson(row.evidence, []), prediction: parseJson(row.prediction, {}),
    sourceType: row.source_type || '', sourceId: row.source_id || '', assignee: row.assignee || '', due: row.due || '',
    status: row.status, handledBy: row.handled_by || '', handledAt: row.handled_at || '',
    created: row.created, updated: row.updated,
    weight: entry && Number.isFinite(entry.weight) ? entry.weight : 1,
    downgraded: !!(entry && entry.downgraded === true),
  };
}

/** @param {any} db @param {string} actor @param {any} weights @param {string} [status] */
function listAlerts(db, actor, weights, status = '') {
  const rows = status
    ? safeAll(db, 'SELECT * FROM intel_alerts WHERE actor=? AND status=? ORDER BY created DESC, id', actor, status)
    : safeAll(db, 'SELECT * FROM intel_alerts WHERE actor=? ORDER BY created DESC, id', actor);
  /** @type {Record<string, number>} */
  const order = { 高: 3, 中: 2, 低: 1 };
  return rows.map((/** @type {any} */ row) => alertOut(weights, row)).sort((a, b) => {
    const ap = a.status === '待确认' ? 0 : 1; const bp = b.status === '待确认' ? 0 : 1;
    return ap - bp || Number(a.downgraded) - Number(b.downgraded) || (order[b.level] || 0) - (order[a.level] || 0) || String(b.created).localeCompare(String(a.created));
  });
}

/** @param {any} db @param {string} id */
function planDetail(db, id) {
  const plan = safeGet(db, 'SELECT * FROM intel_plans WHERE id=?', id);
  if (!plan) return null;
  const steps = safeAll(db, 'SELECT * FROM intel_plan_steps WHERE plan_id=? ORDER BY seq', id).map((/** @type {any} */ s) => ({
    id: s.id, seq: s.seq, title: s.title, description: s.description, tool: s.tool, risk: s.risk,
    requiresApproval: !!s.requires_approval, confirmRequired: !!s.confirm_required, status: s.status,
    authorizedBy: s.authorized_by || '', authorizedAt: s.authorized_at || '', result: s.result || '', executedAt: s.executed_at || '',
  }));
  return {
    id: plan.id, goal: plan.goal, template: plan.template, status: plan.status, createdBy: plan.created_by, created: plan.created, updated: plan.updated,
    preferences: parseJson(plan.preferences, {}), steps,
    note: '规划为草稿：每一步在执行前都需要人工明确授权；高风险步骤需二次确认。',
    progress: { total: steps.length, done: steps.filter((s) => s.status === '已执行').length, skipped: steps.filter((s) => s.status === '已跳过').length, failed: steps.filter((s) => s.status === '失败').length, authorized: steps.filter((s) => s.status === '已授权').length, pending: steps.filter((s) => s.status === '待授权').length },
  };
}

/**
 * 执行规划步骤（本地只读/生成草稿类工具，不发送外部通知、不自动形成正式决定）。
 * @param {string} tool @param {{goal:string}} plan @param {any} ctx @param {string} today
 */
async function executeTool(tool, plan, ctx, today) {
  const bundle = ctx.bundle;
  const goal = plan.goal;
  const preferences = bundle.preferences;
  if (tool === 'context.collect') {
    const terms = OI.extractTerms(goal);
    const picks = [];
    for (const d of bundle.documents) if (OI.scoreText(terms, `${d.title} ${String(d.body).slice(0, 3000)}`) > 0) picks.push({ type: '文档', title: d.title, score: OI.scoreText(terms, `${d.title} ${String(d.body).slice(0, 3000)}`), link: d.link });
    for (const m of bundle.meetings) if (OI.scoreText(terms, `${m.title} ${m.agenda}`) > 0) picks.push({ type: '会议', title: m.title, score: OI.scoreText(terms, `${m.title} ${m.agenda}`), link: '#/meetings?id=' + encodeURIComponent(m.id) });
    for (const d of bundle.decisions) if (OI.scoreText(terms, `${d.title} ${d.background} ${d.decision}`) > 0) picks.push({ type: '决策事项', title: d.title, score: OI.scoreText(terms, `${d.title} ${d.background} ${d.decision}`), link: d.link });
    for (const t of bundle.tasks) if (OI.scoreText(terms, `${t.title} ${t.refTitle}`) > 0) picks.push({ type: '任务', title: t.title, score: OI.scoreText(terms, `${t.title} ${t.refTitle}`), link: t.source === 'meeting' ? '#/meetings' : '#/decisions' });
    picks.sort((a, b) => b.score - a.score);
    const mods = Object.entries(ctx.modalities).map(([k, v]) => `${k} ${v}`).join('、') || '无';
    return `已读取当前账号可访问的业务上下文：文档 ${ctx.counts.documents} 份（含制度 ${ctx.counts.standards} 份）、会议 ${ctx.counts.meetings} 场、决策事项 ${ctx.counts.decisions} 项、履约事项 ${ctx.counts.obligations} 条、整改 ${ctx.counts.rectifications} 项、监控事件 ${ctx.counts.monitorEvents} 条、传感器 ${ctx.counts.sensors} 个、任务 ${ctx.counts.tasks} 条。\n可读多模态材料：${mods}。\n相关对象：${picks.slice(0, 6).map((p) => `[${p.type}] ${p.title}`).join('；') || '未按目标关键词匹配到直接相关对象，可在后续步骤检索制度与历史材料。'}`;
  }
  if (tool === 'context.search') {
    const answer = await OI.answerQuestion(goal, bundle, { preferences, withRelations: false });
    const facts = answer.facts.slice(0, 4).map((f) => `- [${f.tier}] ${f.title}${f.locator ? '（' + f.locator + '）' : ''}：${String(f.quote || f.text).slice(0, 100)}`).join('\n');
    return `检索到原文事实 ${answer.facts.length} 条、制度依据 ${answer.policies.length} 条、模型推断 ${answer.inferences.length} 条、待核实 ${answer.toVerify.length} 条。\n${answer.summary}${facts ? '\n关键证据：\n' + facts : ''}`;
  }
  if (tool === 'context.analyze') {
    const alerts = OI.detectAlerts({ ...bundle, today });
    /** @type {Record<string, number>} */
    const by = { 高: 0, 中: 0, 低: 0 };
    for (const a of alerts) by[String(a.level)] = (by[String(a.level)] || 0) + 1;
    const lines = alerts.slice(0, 6).map((a, i) => `${i + 1}. [${a.level}] ${a.title}${a.prediction && a.prediction.probability ? `（风险概率 ${Math.round(a.prediction.probability * 100)}%）` : ''}`).join('\n');
    return `主动风险扫描（预览，未写入提醒台账）：共 ${alerts.length} 项，其中高 ${by.高} / 中 ${by.中} / 低 ${by.低}。\n${lines || '未发现到期、预算、整改或任务风险。'}${alerts.length ? '\n可前往「主动助手」执行扫描并确认处理。' : ''}`;
  }
  if (tool === 'draft.generate') {
    const answer = await OI.answerQuestion(goal, bundle, { preferences, withRelations: false });
    const factLines = answer.facts.slice(0, 5).map((f) => `- ${f.title}${f.locator ? '（' + f.locator + '）' : ''}：${String(f.quote || f.text).slice(0, 140)}`).join('\n') || '- （暂无直接原文，请补充材料）';
    const policyLines = answer.policies.slice(0, 5).map((p) => `- 《${p.title}》v${p.revision || 1}${p.effective ? '（生效 ' + p.effective + '）' : ''}：${String(p.quote || '').slice(0, 120)}`).join('\n') || '- （未检索到可访问的制度依据）';
    const riskLines = answer.inferences.slice(0, 5).map((i) => `- ${i.text}`).join('\n') || '- 暂无规则推断';
    const verifyLines = answer.toVerify.slice(0, 4).map((v) => `- ${v.text}`).join('\n') || '- 暂无';
    return `【${goal} · 材料草稿】\n一、背景与目标\n${goal}。当前账号可访问文档 ${ctx.counts.documents} 份、制度 ${ctx.counts.standards} 份、会议 ${ctx.counts.meetings} 场、决策事项 ${ctx.counts.decisions} 项。\n\n二、关键事实（原文）\n${factLines}\n\n三、制度依据\n${policyLines}\n\n四、风险与推断（模型推断）\n${riskLines}\n\n五、待核实事项\n${verifyLines}\n\n六、说明\n本内容为本地规则生成的草稿，需人工确认后方可用于正式材料；不调用外部模型。${answer.followUps.length ? '\n建议补充：' + answer.followUps.join('；') : ''}`;
  }
  if (tool === 'review.check') {
    const terms = OI.extractTerms(goal);
    const standardIds = new Set(bundle.standards.map((/** @type {any} */ s) => s.doc));
    const docs = bundle.documents.filter((/** @type {any} */ d) => d.body && !standardIds.has(d.id));
    const ranked = docs.map((/** @type {any} */ d) => ({ d, score: OI.scoreText(terms, `${d.title} ${String(d.body).slice(0, 6000)}`) })).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    const primary = ranked[0] && ranked[0].score > 0 ? ranked[0].d : docs[0];
    if (!primary) return '未找到可供审查的可读文档正文；请补充合同/材料后再执行多角色审查。';
    const references = docs.filter((/** @type {any} */ d) => d.id !== primary.id).slice(0, 2).map((/** @type {any} */ d) => ({ title: d.title, body: String(d.body).slice(0, 6000) }));
    const analysis = await OI.analyzeAgents(primary.body, preferences.agentRoles, references, { title: primary.title, stance: preferences.reviewStance });
    const lines = analysis.agents.map((a) => `- ${a.role}：${a.summary}`).join('\n');
    const top = analysis.merged.slice(0, 8).map((f, i) => `${i + 1}. [${f.role} · ${f.risk}] ${f.issue}${f.quote ? '（原文：' + String(f.quote).slice(0, 60) + '）' : ''}`).join('\n');
    const disputes = analysis.disputes.length ? '\n分歧点：' + analysis.disputes.map((d) => d.summary).join('；') : '';
    return `对《${primary.title}》执行多角色本地规则审查（法务/财务/合规/信息安全）：\n${lines}\n问题清单（共 ${analysis.merged.length} 项，列出前 ${Math.min(8, analysis.merged.length)} 项）：\n${top || '未发现明确问题'}${disputes}\n以上为本地规则推断，需人工复核。`;
  }
  if (tool === 'decision.suggest') {
    const answer = await OI.answerQuestion(goal, bundle, { preferences, withRelations: false });
    return `决策建议草稿（不构成正式决定，不会自动创建决策事项）：\n${answer.summary}\n\n建议：请在「决策支持」(#/decisions) 创建或更新决策事项，补充方案对比与依据，并由负责人/发起人/管理员确认后再转为正式决定和执行任务。\n待核实：${answer.toVerify.map((v) => v.text).join('；') || '无'}`;
  }
  if (tool === 'notify.preview') {
    const answer = await OI.answerQuestion(goal, bundle, { preferences, withRelations: false });
    return `通知草稿（仅预览，未发送；请在「协同通信」人工确认后发送）：\n标题：关于「${goal}」的提醒\n正文：${answer.inferences[0] ? answer.inferences[0].text : answer.summary}\n建议接收人：相关任务负责人/发起人（请在协同通信中心选择并确认发送）。`;
  }
  throw new Error('不支持的执行工具：' + tool);
}

/**
 * 智能中枢动作处理。
 * @param {any} service @param {{actor:string, role:string}} context @param {any} auth @param {any} input @param {any} ErrorType @param {any} [notifier]
 */
async function handle(service, context, auth, input, ErrorType, notifier = null) {
  const db = service.store.db;
  prepare(db);
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  if (!actor) throw new ErrorType('AUTH_REQUIRED', '请先登录', 401);
  const users = directoryOf(auth);
  const usersMap = new Map(users.map((/** @type {any} */ u) => [u.username, u]));
  const me = usersMap.get(actor) || { username: actor, role, displayName: actor, department: '' };
  const admin = role === '管理员';
  const auditor = role === '审计员';
  const now = new Date().toISOString();
  const today = OI.todayIso();
  const action = typeof input?.action === 'string' ? input.action : '';
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const forbid = (/** @type {string} */ message) => { throw new ErrorType('FORBIDDEN', message, 403); };
  const notFound = (/** @type {string} */ message) => { throw new ErrorType('NOT_FOUND', message, 404); };
  const audit = (/** @type {string} */ kind, /** @type {any} */ detail, /** @type {string} */ target = '') => {
    try { service.auditAction(actor, kind, detail); } catch { /* 审计失败不阻断 */ }
    logEvent(db, actor, kind, target, detail, now);
  };
  const currentFeedback = () => OI.aggregateFeedback(feedbackRows(db, actor, admin));

  if (action === 'overview') {
    let docCount = 0;
    try { docCount = (service.listDocuments(context) || []).filter((/** @type {any} */ d) => !d.deleted && (d.level !== '机密' || admin)).length; } catch { docCount = 0; }
    const meetingRows = safeAll(db, "SELECT * FROM meetings WHERE status<>'已销毁'");
    const meetingCount = admin ? meetingRows.length : meetingRows.filter((/** @type {any} */ m) => m.owner === actor || arrayOf(m.participants).includes(actor)).length;
    let decisionCount = 0;
    for (const row of safeAll(db, 'SELECT * FROM decision_items LIMIT 300')) if (decisionCenter.canViewDecision(row, actor, role)) decisionCount += 1;
    const obligationCount = admin ? safeAll(db, 'SELECT id FROM review_obligations WHERE done=0').length : safeAll(db, 'SELECT id FROM review_obligations WHERE done=0 AND actor=?', actor).length;
    const alertRows = safeAll(db, 'SELECT * FROM intel_alerts WHERE actor=?', actor);
    const alertCounts = { total: alertRows.length, pending: 0, highPending: 0, confirmed: 0, ignored: 0 };
    for (const row of alertRows) {
      if (row.status === '待确认') { alertCounts.pending += 1; if (row.level === '高') alertCounts.highPending += 1; }
      else if (row.status === '已确认') alertCounts.confirmed += 1;
      else if (row.status === '已忽略') alertCounts.ignored += 1;
    }
    const planRows = admin ? safeAll(db, 'SELECT * FROM intel_plans ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM intel_plans WHERE created_by=? ORDER BY created DESC LIMIT 100', actor);
    const latestEvalRow = admin ? safeGet(db, 'SELECT * FROM intel_eval_runs ORDER BY created DESC, id DESC LIMIT 1') : safeGet(db, 'SELECT * FROM intel_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 1', actor);
    const fb = currentFeedback();
    const departments = [...new Set(users.map((/** @type {any} */ u) => u.department).filter(Boolean))];
    return {
      me: { username: actor, role, displayName: me.displayName || actor, department: me.department || '' },
      users: users.map((/** @type {any} */ u) => ({ username: u.username, displayName: u.displayName, department: u.department, role: u.role })),
      counts: { documents: docCount, meetings: meetingCount, decisions: decisionCount, obligations: obligationCount },
      alerts: alertCounts,
      plans: { total: planRows.length, open: planRows.filter((/** @type {any} */ p) => !['已完成', '已取消'].includes(p.status)).length },
      preferences: {
        effective: effectivePreferences(db, actor, me.department || ''), user: OI.normalizePreferences(prefsOf(db, 'user', actor)),
        department: OI.normalizePreferences(prefsOf(db, 'department', me.department || '')), departments, myDepartment: me.department || '',
        options: { writingStyle: OI.STYLES, reviewStance: OI.STANCES, detailLevel: OI.DETAILS, template: OI.TEMPLATES, tone: OI.TONES, agentRoles: OI.AGENT_ROLES },
      },
      feedback: fb,
      latestEval: latestEvalRow ? { id: latestEvalRow.id, summary: parseJson(latestEvalRow.summary, {}), created: latestEvalRow.created } : null,
      templates: OI.PLAN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, steps: t.steps.length })),
      capabilities: [
        { key: 'context', priority: 'P0', name: '业务上下文理解', summary: '按权限自动关联文档、制度、会议、决策、审批、履约、整改、监控与任务，减少重复说明背景。' },
        { key: 'risk', priority: 'P0', name: '主动风险发现', summary: '扫描合同/履约到期、预算超支、会议与决策任务逾期、整改未闭环与设备异常趋势。' },
        { key: 'evidence', priority: 'P0', name: '证据链回答', summary: '结论区分原文事实、制度依据、模型推断、待核实，附来源、行号、制度版本与更新时间。' },
        { key: 'uncertainty', priority: 'P0', name: '不确定性处理', summary: '信息不足时主动追问，不把推测写成事实。' },
        { key: 'plan', priority: 'P0', name: '任务规划与执行', summary: '目标拆解为步骤，逐步授权执行，高风险步骤二次确认，结果可复核。' },
        { key: 'agents', priority: 'P1', name: '多智能体分工', summary: '法务、财务、合规、信息安全并行分析并合并共识与争议。' },
        { key: 'preferences', priority: 'P1', name: '企业偏好适配', summary: '按部门模板、审批规则与个人偏好调整输出风格、详略和审查视角。' },
        { key: 'forecast', priority: 'P1', name: '预测与预警', summary: '预测履约延期、整改逾期、预算超支与设备读数趋势。' },
        { key: 'multimodal', priority: 'P1', name: '多模态理解', summary: '联合索引 Word/Excel/PDF/图片/录音/视频/会议转写/监控事件的可访问文本与元数据。' },
        { key: 'feedback', priority: 'P1', name: '反馈学习', summary: '从人工采纳、修改、驳回中调整规则权重与建议排序。' },
        { key: 'eval', priority: 'P0', name: '持续质量评测', summary: '固定样本集统计准确率、误报、漏报、引用正确率与人工采纳率。' },
      ],
    };
  }

  if (action === 'context') {
    const ctx = buildContext(service, context, auth, { today });
    audit('查看智能业务上下文', { counts: ctx.counts, modalities: ctx.modalities });
    return { context: publicContext(ctx) };
  }

  if (action === 'ask') {
    const raw = String(input.question === undefined || input.question === null ? '' : input.question).trim();
    if (!raw) fail('请填写要查询的问题');
    if (raw.length > MAX_QUESTION) fail('问题不能超过 ' + MAX_QUESTION + ' 字');
    const agents = input.agents === true || input.multiAgent === true || input.mode === 'multi-agent';
    const ctx = buildContext(service, context, auth, { today });
    const answer = await OI.answerQuestion(raw, ctx.bundle, { agents, preferences: ctx.bundle.preferences, withRelations: true });
    const answerId = newId('ANS');
    db.prepare('INSERT INTO intel_answers(id,actor,question,answer,context_summary,created) VALUES (?,?,?,?,?,?)')
      .run(answerId, actor, raw, JSON.stringify(answer), JSON.stringify({ counts: ctx.counts, modalities: ctx.modalities }), now);
    audit('智能问答', {
      answerId, question: raw.slice(0, 80), needsInfo: answer.needsInfo, facts: answer.facts.length, policies: answer.policies.length,
      inferences: answer.inferences.length, toVerify: answer.toVerify.length, agents: !!answer.agents, agentsCount: answer.agents ? answer.agents.merged.length : 0,
    }, answerId);
    return { answer: { ...answer, id: answerId }, context: publicContext(ctx) };
  }

  if (action === 'answer-list') {
    const rows = admin ? safeAll(db, 'SELECT * FROM intel_answers ORDER BY created DESC, id DESC LIMIT 30') : safeAll(db, 'SELECT * FROM intel_answers WHERE actor=? ORDER BY created DESC, id DESC LIMIT 30', actor);
    return { items: rows.map((/** @type {any} */ row) => {
      const answer = parseJson(row.answer, {});
      return { id: row.id, actor: row.actor, actorName: displayNameOf(users, row.actor), question: row.question, needsInfo: !!answer.needsInfo, summary: String(answer.summary || '').slice(0, 200), facts: (answer.facts || []).length, policies: (answer.policies || []).length, inferences: (answer.inferences || []).length, toVerify: (answer.toVerify || []).length, created: row.created };
    }) };
  }

  if (action === 'answer-detail') {
    const row = safeGet(db, 'SELECT * FROM intel_answers WHERE id=?', String(input.id || ''));
    if (!row) notFound('回答不存在');
    if (row.actor !== actor && !admin) forbid('无权查看该回答');
    return { answer: { ...parseJson(row.answer, {}), id: row.id, actor: row.actor, created: row.created } };
  }

  if (action === 'feedback') {
    const verdict = String(input.verdict || '');
    if (!OI.VERDICTS.includes(verdict)) fail('反馈结论必须是 adopted / modified / rejected');
    const answerId = text(input.answerId, 80);
    const itemKey = text(input.itemKey, 80);
    let category = text(input.category, 40);
    let rule = text(input.rule, 80);
    let answer = null;
    if (answerId) {
      const row = safeGet(db, 'SELECT * FROM intel_answers WHERE id=?', answerId);
      if (!row) notFound('回答不存在');
      if (row.actor !== actor && !admin) forbid('无权反馈该回答');
      answer = parseJson(row.answer, {});
      if (itemKey && (!category || !rule)) {
        const items = [...(answer.facts || []), ...(answer.policies || []), ...(answer.inferences || []), ...(answer.toVerify || []), ...((answer.agents && answer.agents.merged) || [])];
        const item = items.find((/** @type {any} */ it) => it && it.id === itemKey);
        if (item) {
          category = category || item.category || item.tier || '其他';
          rule = rule || item.rule || item.category || item.tier || '其他';
        }
      }
    }
    if (!category && !rule) fail('请提供反馈的规则或类别');
    if (!category) category = rule;
    if (!rule) rule = category;
    const reason = text(input.reason, 200);
    const existing = answerId && itemKey ? safeGet(db, 'SELECT * FROM intel_feedback WHERE actor=? AND answer_id=? AND item_key=?', actor, answerId, itemKey) : null;
    if (existing) {
      db.prepare('UPDATE intel_feedback SET verdict=?, reason=?, category=?, rule=?, updated=? WHERE id=?').run(verdict, reason, category, rule, now, existing.id);
    } else {
      db.prepare('INSERT INTO intel_feedback(actor,answer_id,item_key,category,rule,verdict,reason,created,updated) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(actor, answerId, itemKey, category, rule, verdict, reason, now, now);
    }
    const stats = currentFeedback();
    audit('记录智能反馈', { answerId, itemKey, verdict, category, rule, reason: reason.slice(0, 80) }, answerId);
    return { saved: true, stats, weights: stats.weights };
  }

  if (action === 'feedback-stats') {
    const scopeAll = admin && input.scope === 'all';
    const stats = OI.aggregateFeedback(scopeAll ? feedbackRows(db, actor, true) : feedbackRows(db, actor, false));
    return { stats, scope: scopeAll ? 'all' : 'mine' };
  }

  if (action === 'scan') {
    const ctx = buildContext(service, context, auth, { today });
    const candidates = OI.detectAlerts({ ...ctx.bundle, today });
    let created = 0; let updated = 0;
    for (const cand of candidates) {
      if (!cand || !cand.dedupeKey || !cand.title) continue;
      const evidence = JSON.stringify((cand.evidence || []).slice(0, 5));
      const prediction = JSON.stringify(cand.prediction || {});
      const existing = safeGet(db, 'SELECT * FROM intel_alerts WHERE actor=? AND dedupe_key=?', actor, cand.dedupeKey);
      if (existing) {
        if (existing.status === '待确认') {
          db.prepare('UPDATE intel_alerts SET kind=?, rule=?, level=?, title=?, detail=?, suggestion=?, evidence=?, prediction=?, source_type=?, source_id=?, assignee=?, due=?, updated=? WHERE id=?')
            .run(cand.kind, cand.rule || '', cand.level, cand.title, cand.detail || '', cand.suggestion || '', evidence, prediction, cand.sourceType || '', cand.sourceId || '', cand.assignee || '', cand.due || '', now, existing.id);
          updated += 1;
        }
      } else {
        db.prepare(`INSERT INTO intel_alerts(id,actor,kind,rule,level,title,detail,suggestion,evidence,prediction,source_type,source_id,assignee,due,status,handled_by,handled_at,dedupe_key,created,updated)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'待确认','','',?,?,?)`)
          .run(newId('ALT'), actor, cand.kind, cand.rule || '', cand.level, cand.title, cand.detail || '', cand.suggestion || '', evidence, prediction, cand.sourceType || '', cand.sourceId || '', cand.assignee || '', cand.due || '', cand.dedupeKey, now, now);
        created += 1;
      }
    }
    audit('扫描智能风险', { created, updated, total: candidates.length, rules: [...new Set(candidates.map((c) => c.rule))] });
    const weights = currentFeedback().weights;
    return { created, updated, total: candidates.length, alerts: listAlerts(db, actor, weights), counts: ctx.counts };
  }

  if (action === 'alerts') {
    const status = ['待确认', '已确认', '已忽略'].includes(String(input.status || '')) ? String(input.status) : '';
    const weights = currentFeedback().weights;
    return { alerts: listAlerts(db, actor, weights, status), scope: 'mine' };
  }

  if (action === 'alert-confirm') {
    const id = text(input.id, 80);
    const row = safeGet(db, 'SELECT * FROM intel_alerts WHERE id=?', id);
    if (!row) notFound('风险提醒不存在');
    if (row.actor !== actor && !admin) forbid('无权处理该风险提醒');
    if (row.status !== '待确认') fail('该提醒已处理，不能重复确认');
    let assignee = text(input.assignee, 60) || row.assignee || actor;
    if (!usersMap.has(assignee)) fail('负责人不存在：' + assignee);
    let due = text(input.due, 10) || row.due || '';
    if (due && !DATE_RE.test(due)) fail('截止日期格式应为 YYYY-MM-DD');
    db.prepare("UPDATE intel_alerts SET status='已确认', assignee=?, due=?, handled_by=?, handled_at=?, updated=? WHERE id=?").run(assignee, due, actor, now, now, id);
    let notified = false;
    if (assignee && assignee !== actor) {
      try {
        await commCenter.notify(service, {
          actor, recipients: [assignee], title: '风险提醒：' + row.title,
          body: `${row.detail || ''}${row.suggestion ? ' 处理建议：' + row.suggestion : ''}`.trim(),
          link: '#/intel?tab=alerts', urgency: row.level === '高' ? '重要' : '普通', level: '内部', category: '待办提醒',
          channels: ['站内'], sourceType: 'intel-alert', sourceId: id,
        }, notifier);
        notified = true;
      } catch { notified = false; }
    }
    audit('确认智能风险提醒', { alertId: id, rule: row.rule, level: row.level, assignee, due, notified }, id);
    const weights = currentFeedback().weights;
    const updated = safeGet(db, 'SELECT * FROM intel_alerts WHERE id=?', id);
    return { alert: alertOut(weights, updated), notified, assignee };
  }

  if (action === 'alert-ignore') {
    const id = text(input.id, 80);
    const row = safeGet(db, 'SELECT * FROM intel_alerts WHERE id=?', id);
    if (!row) notFound('风险提醒不存在');
    if (row.actor !== actor && !admin) forbid('无权处理该风险提醒');
    if (row.status !== '待确认') fail('该提醒已处理');
    db.prepare("UPDATE intel_alerts SET status='已忽略', handled_by=?, handled_at=?, updated=? WHERE id=?").run(actor, now, now, id);
    audit('忽略智能风险提醒', { alertId: id, rule: row.rule, reason: text(input.reason, 120) }, id);
    return { alert: alertOut(currentFeedback().weights, safeGet(db, 'SELECT * FROM intel_alerts WHERE id=?', id)) };
  }

  if (action === 'plan-create') {
    const raw = String(input.goal === undefined || input.goal === null ? '' : input.goal).trim();
    if (!raw) fail('请填写要规划的目标');
    if (raw.length > MAX_GOAL) fail('目标不能超过 ' + MAX_GOAL + ' 字');
    const prefs = effectivePreferences(db, actor, me.department || '');
    const planned = OI.buildPlan(raw, prefs);
    const planId = newId('PLN');
    db.prepare('INSERT INTO intel_plans(id,goal,template,status,preferences,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?)')
      .run(planId, raw, planned.templateName, '草稿', JSON.stringify(prefs), actor, now, now);
    for (const step of planned.steps) {
      db.prepare(`INSERT INTO intel_plan_steps(id,plan_id,seq,title,description,tool,risk,requires_approval,confirm_required,status,authorized_by,authorized_at,result,executed_at,created,updated)
        VALUES (?,?,?,?,?,?,?,?,?,'待授权','','','','',?,?)`)
        .run(planId + '-S' + step.seq, planId, step.seq, step.title, step.description, step.tool, step.risk, step.requiresApproval ? 1 : 0, step.confirmRequired ? 1 : 0, now, now);
    }
    audit('创建智能任务规划', { planId, template: planned.templateName, steps: planned.steps.length, goal: raw.slice(0, 80) }, planId);
    return { plan: planDetail(db, planId), note: planned.note };
  }

  if (action === 'plan-list') {
    const rows = admin ? safeAll(db, 'SELECT * FROM intel_plans ORDER BY created DESC, id DESC LIMIT 50') : safeAll(db, 'SELECT * FROM intel_plans WHERE created_by=? ORDER BY created DESC, id DESC LIMIT 50', actor);
    return { items: rows.map((/** @type {any} */ row) => planDetail(db, row.id)) };
  }

  if (action === 'plan-detail') {
    const plan = planDetail(db, text(input.planId || input.id, 80));
    if (!plan) { notFound('规划不存在'); return {}; }
    if (plan.createdBy !== actor && !admin && !auditor) forbid('无权查看该规划');
    return { plan };
  }

  if (action === 'plan-authorize') {
    const plan = safeGet(db, 'SELECT * FROM intel_plans WHERE id=?', text(input.planId, 80));
    if (!plan) { notFound('规划不存在'); return {}; }
    if (plan.created_by !== actor && !admin) forbid('仅规划创建人或管理员可授权步骤');
    if (['已完成', '已取消'].includes(plan.status)) fail('规划已结束，不能继续授权');
    const step = safeGet(db, 'SELECT * FROM intel_plan_steps WHERE id=? AND plan_id=?', text(input.stepId, 80), plan.id);
    if (!step) notFound('规划步骤不存在');
    if (step.status !== '待授权') fail('步骤当前状态不可授权：' + step.status);
    if (input.approved !== true) fail('需明确授权（approved: true）后才能执行该步骤');
    if (step.confirm_required && input.confirm !== true) fail('高风险步骤需二次确认（confirm: true）');
    db.prepare("UPDATE intel_plan_steps SET status='已授权', authorized_by=?, authorized_at=?, updated=? WHERE id=?").run(actor, now, now, step.id);
    db.prepare("UPDATE intel_plans SET status='执行中', updated=? WHERE id=?").run(now, plan.id);
    audit('授权规划步骤', { planId: plan.id, stepId: step.id, step: step.title, risk: step.risk, confirm: input.confirm === true }, plan.id);
    return { plan: planDetail(db, plan.id) };
  }

  if (action === 'plan-execute') {
    const plan = safeGet(db, 'SELECT * FROM intel_plans WHERE id=?', text(input.planId, 80));
    if (!plan) { notFound('规划不存在'); return {}; }
    if (plan.created_by !== actor && !admin) forbid('仅规划创建人或管理员可执行步骤');
    if (plan.status === '已取消') fail('规划已取消');
    const step = safeGet(db, 'SELECT * FROM intel_plan_steps WHERE id=? AND plan_id=?', text(input.stepId, 80), plan.id);
    if (!step) notFound('规划步骤不存在');
    if (step.status === '待授权') fail('步骤尚未授权，不能执行');
    if (step.status !== '已授权') fail('步骤当前状态不可执行：' + step.status);
    let status = '已执行'; let result = '';
    try {
      const ctx = buildContext(service, context, auth, { today });
      result = await executeTool(step.tool, { goal: plan.goal }, ctx, today);
    } catch (error) {
      status = '失败';
      result = '执行失败：' + ((error && /** @type {any} */ (error).message) || String(error));
    }
    db.prepare('UPDATE intel_plan_steps SET status=?, result=?, executed_at=?, updated=? WHERE id=?').run(status, String(result).slice(0, 6000), now, now, step.id);
    const rest = safeAll(db, 'SELECT status FROM intel_plan_steps WHERE plan_id=?', plan.id);
    const allDone = rest.every((/** @type {any} */ s) => ['已执行', '已跳过'].includes(s.status));
    const anyFailed = rest.some((/** @type {any} */ s) => s.status === '失败');
    const planStatus = allDone && !anyFailed ? '已完成' : '执行中';
    db.prepare('UPDATE intel_plans SET status=?, updated=? WHERE id=?').run(planStatus, now, plan.id);
    audit('执行规划步骤', { planId: plan.id, stepId: step.id, tool: step.tool, status, resultLength: result.length }, plan.id);
    const finalPlan = planDetail(db, plan.id);
    return { plan: finalPlan, step: finalPlan ? finalPlan.steps.find((/** @type {any} */ s) => s.id === step.id) : null };
  }

  if (action === 'plan-skip') {
    const plan = safeGet(db, 'SELECT * FROM intel_plans WHERE id=?', text(input.planId, 80));
    if (!plan) { notFound('规划不存在'); return {}; }
    if (plan.created_by !== actor && !admin) forbid('仅规划创建人或管理员可跳过步骤');
    if (['已完成', '已取消'].includes(plan.status)) fail('规划已结束');
    const step = safeGet(db, 'SELECT * FROM intel_plan_steps WHERE id=? AND plan_id=?', text(input.stepId, 80), plan.id);
    if (!step) notFound('规划步骤不存在');
    if (!['待授权', '已授权'].includes(step.status)) fail('步骤当前状态不可跳过');
    db.prepare("UPDATE intel_plan_steps SET status='已跳过', result=?, updated=? WHERE id=?").run(text(input.reason, 120) || '用户跳过该步骤', now, step.id);
    const rest = safeAll(db, 'SELECT status FROM intel_plan_steps WHERE plan_id=?', plan.id);
    const allDone = rest.every((/** @type {any} */ s) => ['已执行', '已跳过'].includes(s.status));
    db.prepare('UPDATE intel_plans SET status=?, updated=? WHERE id=?').run(allDone ? '已完成' : '执行中', now, plan.id);
    audit('跳过规划步骤', { planId: plan.id, stepId: step.id }, plan.id);
    return { plan: planDetail(db, plan.id) };
  }

  if (action === 'plan-cancel') {
    const plan = safeGet(db, 'SELECT * FROM intel_plans WHERE id=?', text(input.planId, 80));
    if (!plan) { notFound('规划不存在'); return {}; }
    if (plan.created_by !== actor && !admin) forbid('仅规划创建人或管理员可取消规划');
    if (['已完成', '已取消'].includes(plan.status)) fail('规划已结束');
    db.prepare("UPDATE intel_plan_steps SET status='已跳过', result='规划已取消', updated=? WHERE plan_id=? AND status IN ('待授权','已授权')").run(now, plan.id);
    db.prepare("UPDATE intel_plans SET status='已取消', updated=? WHERE id=?").run(now, plan.id);
    audit('取消智能任务规划', { planId: plan.id }, plan.id);
    return { plan: planDetail(db, plan.id) };
  }

  if (action === 'preferences-get') {
    const departments = [...new Set(users.map((/** @type {any} */ u) => u.department).filter(Boolean))];
    return {
      effective: effectivePreferences(db, actor, me.department || ''), user: OI.normalizePreferences(prefsOf(db, 'user', actor)),
      department: OI.normalizePreferences(prefsOf(db, 'department', me.department || '')), myDepartment: me.department || '', departments,
      options: { writingStyle: OI.STYLES, reviewStance: OI.STANCES, detailLevel: OI.DETAILS, template: OI.TEMPLATES, tone: OI.TONES, agentRoles: OI.AGENT_ROLES },
    };
  }

  if (action === 'preferences-save') {
    const scope = input.scope === 'department' ? 'department' : 'user';
    let target = actor;
    if (scope === 'department') {
      if (!admin) forbid('仅管理员可设置部门默认偏好');
      target = text(input.department || me.department, 60);
      if (!target) fail('请选择部门');
      if (!users.some((/** @type {any} */ u) => u.department === target)) fail('部门不存在：' + target);
    }
    const patch = input.preferences && typeof input.preferences === 'object' ? input.preferences : input;
    const existing = prefsOf(db, scope, target);
    const merged = OI.normalizePreferences(patch, OI.normalizePreferences(existing));
    db.prepare(`INSERT INTO intel_preferences(scope,target,prefs,updated_by,updated) VALUES (?,?,?,?,?)
      ON CONFLICT(scope,target) DO UPDATE SET prefs=excluded.prefs, updated_by=excluded.updated_by, updated=excluded.updated`)
      .run(scope, target, JSON.stringify(merged), actor, now);
    audit('保存智能偏好', { scope, target, preferences: merged }, target);
    const department = scope === 'department' && target === me.department ? target : (me.department || '');
    return {
      preferences: {
        effective: effectivePreferences(db, actor, department), user: OI.normalizePreferences(prefsOf(db, 'user', actor)),
        department: OI.normalizePreferences(prefsOf(db, 'department', department)),
      },
      scope, target, saved: merged,
    };
  }

  if (action === 'quality-eval') {
    const rows = feedbackRows(db, actor, admin);
    const result = await OI.runQualitySamples({ feedbackRows: rows });
    const runId = newId('EVL');
    db.prepare('INSERT INTO intel_eval_runs(id,actor,summary,cases,created) VALUES (?,?,?,?,?)').run(runId, actor, JSON.stringify(result.summary), JSON.stringify(result.cases), now);
    audit('运行智能质量评测', { runId, accuracy: result.summary.accuracy, passed: result.summary.passed, total: result.summary.total, citationRate: result.summary.citations.rate, falsePositives: result.summary.falsePositives, falseNegatives: result.summary.falseNegatives, adoptionRate: result.summary.humanAdoption.rate }, runId);
    const history = (admin ? safeAll(db, 'SELECT id,actor,summary,created FROM intel_eval_runs ORDER BY created DESC, id DESC LIMIT 10') : safeAll(db, 'SELECT id,actor,summary,created FROM intel_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 10', actor))
      .map((/** @type {any} */ row) => ({ id: row.id, actor: row.actor, actorName: displayNameOf(users, row.actor), summary: parseJson(row.summary, {}), created: row.created }));
    return { run: { id: runId, ...result }, history };
  }

  if (action === 'quality-runs') {
    const rows = admin ? safeAll(db, 'SELECT id,actor,summary,created FROM intel_eval_runs ORDER BY created DESC, id DESC LIMIT 20') : safeAll(db, 'SELECT id,actor,summary,created FROM intel_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 20', actor);
    return { items: rows.map((/** @type {any} */ row) => ({ id: row.id, actor: row.actor, actorName: displayNameOf(users, row.actor), summary: parseJson(row.summary, {}), created: row.created })) };
  }

  fail('未知操作：' + action);
}

module.exports = { prepare, handle, buildContext, publicContext, effectivePreferences, executeTool };
