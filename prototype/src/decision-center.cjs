'use strict';

// 决策支持中心（v0.85）：决策事项台账、方案并列对比、证据与依据追溯（文件/制度条款/会议记录/
// 数据来源/审查问题）、决策风险审查（规则确定）、AI 辅助建议（本地规则，列明依据与不确定项，
// 须有权限人员确认后才成为正式决定）、决策转执行任务与进度跟踪、决策复盘；
// 与会议中心（决议导入/关联会议）、审查中心（审查问题作为依据）、知识库文档及协同通信中心打通。
const crypto = require('node:crypto');
const OD = require('../public/office-decision.js');

const LEVELS = ['公开', '内部', '机密'];
const CATEGORIES = ['综合', '采购', '财务', '人事', '技术', '合规', '其他'];
const TASK_STATUSES = ['待执行', '进行中', '已完成', '已取消'];
const FINAL_STATUSES = ['已完成', '已复盘', '已取消'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** @param {string} prefix */
function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }

function cstToday() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }

/** @param {any} value @param {any} fallback */
function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

/** @param {any} db @param {string} sql @param {...any} args @returns {any[]} */
function safeAll(db, sql, ...args) {
  try { return /** @type {any[]} */ (db.prepare(sql).all(...args)); } catch { return []; }
}

/** @param {any} db @param {string} sql @param {...any} args @returns {any} */
function safeGet(db, sql, ...args) {
  try { return /** @type {any} */ (db.prepare(sql).get(...args)); } catch { return null; }
}

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_items (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, background TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '综合',
      owner TEXT NOT NULL DEFAULT '', coordinator TEXT NOT NULL DEFAULT '', due TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT '内部', status TEXT NOT NULL DEFAULT '草稿', decision TEXT NOT NULL DEFAULT '',
      chosen_option_id TEXT NOT NULL DEFAULT '', decided_by TEXT NOT NULL DEFAULT '', decided_at TEXT NOT NULL DEFAULT '',
      case_id TEXT NOT NULL DEFAULT '', meeting_id TEXT NOT NULL DEFAULT '', related_parties TEXT NOT NULL DEFAULT '',
      conflict_note TEXT NOT NULL DEFAULT '', expected TEXT NOT NULL DEFAULT '', actual TEXT NOT NULL DEFAULT '',
      suggestion TEXT NOT NULL DEFAULT '{}', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS decision_options (
      id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
      cost REAL, benefit REAL, risk TEXT NOT NULL DEFAULT '中', compliance TEXT NOT NULL DEFAULT '待核',
      duration_days REAL, recommended INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS decision_evidence (
      id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '', quote TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '', verified INTEGER NOT NULL DEFAULT 0, added_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS decision_reviews (
      id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '', created TEXT NOT NULL,
      findings TEXT NOT NULL DEFAULT '[]', level TEXT NOT NULL DEFAULT '通过', score INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS decision_tasks (
      id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, title TEXT NOT NULL, assignee TEXT NOT NULL DEFAULT '',
      due TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '待执行', progress INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL, completed_at TEXT NOT NULL DEFAULT '', notified_day TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS decision_retrospectives (
      id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '', created TEXT NOT NULL,
      expected TEXT NOT NULL DEFAULT '', actual TEXT NOT NULL DEFAULT '', gap TEXT NOT NULL DEFAULT '',
      lessons TEXT NOT NULL DEFAULT '', rating INTEGER NOT NULL DEFAULT 3
    );
    CREATE TABLE IF NOT EXISTS decision_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS decision_options_decision ON decision_options(decision_id);
    CREATE INDEX IF NOT EXISTS decision_evidence_decision ON decision_evidence(decision_id);
    CREATE INDEX IF NOT EXISTS decision_tasks_decision ON decision_tasks(decision_id);
    CREATE INDEX IF NOT EXISTS decision_tasks_assignee ON decision_tasks(assignee, status);
    CREATE INDEX IF NOT EXISTS decision_events_decision ON decision_events(decision_id);
  `);
  const taskColumns = /** @type {any[]} */ (db.prepare('PRAGMA table_info(decision_tasks)').all()).map((column) => column.name);
  if (!taskColumns.includes('notified_day')) db.exec("ALTER TABLE decision_tasks ADD COLUMN notified_day TEXT NOT NULL DEFAULT ''");
}

/** @param {any} db @param {string} id @param {string} actor @param {string} action @param {string} note @param {string} now */
function logEvent(db, id, actor, action, note, now) {
  db.prepare('INSERT INTO decision_events(decision_id,actor,action,note,created) VALUES (?,?,?,?,?)')
    .run(id, actor || '', action, String(note || '').slice(0, 300), now || new Date().toISOString());
}

/** @param {any} row */
function participantsOf(row) {
  const raw = row && row.participants;
  if (Array.isArray(raw)) return raw.filter((/** @type {any} */ item) => typeof item === 'string');
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed.filter((/** @type {any} */ item) => typeof item === 'string') : []; } catch { return []; }
  }
  return [];
}

/** @param {any} row @param {string} actor @param {string} role */
function canViewDecision(row, actor, role) {
  if (!row) return false;
  if (role === '管理员' || role === '审计员') return true;
  if (row.created_by === actor || row.owner === actor || row.coordinator === actor) return true;
  return row.level !== '机密';
}

/** @param {any} row @param {string} actor @param {string} role */
function canEditDecision(row, actor, role) {
  if (!row) return false;
  return role === '管理员' || row.created_by === actor || row.owner === actor || row.coordinator === actor;
}

/** @param {any} row @param {string} actor @param {string} role */
function canConfirmDecision(row, actor, role) {
  if (!row) return false;
  return role === '管理员' || row.created_by === actor || row.owner === actor;
}

/** @param {any} auth @returns {any[]} */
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

/** @param {Map<string, any>} users @param {string} username */
function nameOf(users, username) {
  const user = users.get(username);
  return (user && (user.displayName || user.username)) || username || '';
}

/** @param {any} row */
function optionOut(row) {
  return {
    id: row.id, decisionId: row.decision_id, name: row.name, summary: row.summary || '',
    cost: row.cost === null || row.cost === undefined ? null : Number(row.cost),
    benefit: row.benefit === null || row.benefit === undefined ? null : Number(row.benefit),
    risk: row.risk || '中', compliance: row.compliance || '待核',
    durationDays: row.duration_days === null || row.duration_days === undefined ? null : Number(row.duration_days),
    recommended: !!row.recommended, created: row.created, updated: row.updated,
  };
}

/** @param {any} row */
function evidenceOut(row) {
  return {
    id: row.id, decisionId: row.decision_id, kind: row.kind, refId: row.ref_id || '', title: row.title || '',
    quote: row.quote || '', source: row.source || '', url: row.url || '', verified: !!row.verified,
    addedBy: row.added_by || '', created: row.created,
  };
}

/** @param {any} row @param {Map<string, any>} users @param {string} today */
function taskOut(row, users, today) {
  const open = row.status !== '已完成' && row.status !== '已取消';
  const overdue = !!(open && row.due && row.due < today);
  return {
    id: row.id, decisionId: row.decision_id, title: row.title, assignee: row.assignee || '', assigneeName: nameOf(users, row.assignee),
    due: row.due || '', status: row.status, progress: Number(row.progress || 0), note: row.note || '', result: row.result || '',
    overdue, createdBy: row.created_by || '', createdByName: nameOf(users, row.created_by), created: row.created, updated: row.updated,
    completedAt: row.completed_at || '',
  };
}

/** @param {any} row @param {Map<string, any>} users */
function reviewOut(row, users) {
  return {
    id: row.id, decisionId: row.decision_id, actor: row.actor || '', actorName: nameOf(users, row.actor), created: row.created,
    findings: parseJson(row.findings, []), level: row.level || '通过', score: Number(row.score || 0),
  };
}

/**
 * 解析决策依据关联文档（供风险审查核验引用与有效期）。
 * @param {any} service @param {{ actor: string, role: string }} context @param {any[]} evidence @param {string} decisionLevel
 */
function resolveDocs(service, context, evidence, decisionLevel) {
  /** @type {Record<string, any>} */
  const docs = {};
  for (const ev of evidence) {
    const refId = ev.ref_id || ev.refId;
    if (!refId || !['文件', '制度条款'].includes(ev.kind)) continue;
    const id = String(refId);
    if (docs[id]) continue;
    try {
      const doc = service.getDocument(id, context);
      if (!doc || doc.deleted || doc.tainted) { docs[id] = { status: 'notFound' }; continue; }
      if (decisionLevel !== '机密' && doc.level === '机密') { docs[id] = { status: 'forbidden', title: doc.title || '' }; continue; }
      docs[id] = { status: 'ok', title: doc.title || '', body: String(doc.body || ''), expires: doc.expires || '', level: doc.level || '' };
    } catch (error) {
      const code = error && /** @type {any} */ (error).code;
      docs[id] = { status: code === 'FORBIDDEN' ? 'forbidden' : 'notFound' };
    }
  }
  return docs;
}

/**
 * @param {any} service @param {{ actor: string, role: string }} context @param {any} auth
 * @param {any} row @param {any} options @param {any} evidence @param {any} tasks @param {string} today
 */
function runRiskReview(service, context, auth, row, options, evidence, tasks, today) {
  const users = directoryOf(auth);
  /** @type {Record<string, any>} */
  const directory = {};
  for (const user of users) directory[user.username] = user;
  const docs = resolveDocs(service, context, evidence, row.level);
  const item = {
    title: row.title, background: row.background, owner: row.owner, coordinator: row.coordinator, due: row.due,
    status: row.status, level: row.level, decision: row.decision, chosenOptionId: row.chosen_option_id,
    relatedParties: row.related_parties, conflictNote: row.conflict_note,
  };
  return OD.reviewRisk({ item, options, evidence, tasks, docs, directory, today });
}

/**
 * @param {any} service @param {{ actor: string, role: string }} context @param {any} auth
 * @param {any} db @param {any} row @param {Map<string, any>} users
 */
function detailOf(service, context, auth, db, row, users) {
  const today = cstToday();
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  const rawOptions = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_options WHERE decision_id=? ORDER BY created, rowid').all(row.id)).map(optionOut);
  const options = OD.scoreOptions(rawOptions);
  const compare = OD.compareOptions(rawOptions);
  const rankById = new Map(compare.rows.map((option) => [option.id, option]));
  const optionsEnriched = options.map((option) => {
    const ranked = rankById.get(option.id);
    return { ...option, score: option.score, rank: ranked ? ranked.rank : 0, breakdown: option.breakdown };
  });
  const rawEvidence = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_evidence WHERE decision_id=? ORDER BY created, rowid').all(row.id)).map(evidenceOut);
  const docs = resolveDocs(service, context, rawEvidence.map((ev) => ({ kind: ev.kind, ref_id: ev.refId })), row.level);
  const evidence = rawEvidence.map((ev) => {
    const doc = ev.refId ? docs[ev.refId] : null;
    return { ...ev, addedByName: nameOf(users, ev.addedBy), docStatus: doc ? doc.status : '', docTitle: doc && doc.title ? doc.title : '' };
  });
  const reviews = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_reviews WHERE decision_id=? ORDER BY created DESC, rowid DESC LIMIT 20').all(row.id)).map((item) => reviewOut(item, users));
  const tasks = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_tasks WHERE decision_id=? ORDER BY created, rowid').all(row.id)).map((item) => taskOut(item, users, today));
  const retrospectives = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_retrospectives WHERE decision_id=? ORDER BY created DESC, rowid DESC').all(row.id)).map((item) => ({
    id: item.id, decisionId: item.decision_id, actor: item.actor, actorName: nameOf(users, item.actor), created: item.created,
    expected: item.expected || '', actual: item.actual || '', gap: item.gap || '', lessons: item.lessons || '', rating: Number(item.rating || 0),
  }));
  const events = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_events WHERE decision_id=? ORDER BY id DESC LIMIT 50').all(row.id)).reverse().map((event) => ({
    id: event.id, actor: event.actor, actorName: nameOf(users, event.actor), action: event.action, note: event.note || '', created: event.created,
  }));
  const suggestionRaw = parseJson(row.suggestion, {});
  const suggestion = suggestionRaw && (suggestionRaw.summary || (Array.isArray(suggestionRaw.basis) && suggestionRaw.basis.length)) ? suggestionRaw : null;
  const openTasks = tasks.filter((task) => task.status !== '已完成' && task.status !== '已取消');
  const item = {
    id: row.id, title: row.title, background: row.background || '', category: row.category || '综合',
    owner: row.owner || '', ownerName: nameOf(users, row.owner), coordinator: row.coordinator || '', coordinatorName: nameOf(users, row.coordinator),
    due: row.due || '', level: row.level || '内部', status: row.status || '草稿', decision: row.decision || '',
    chosenOptionId: row.chosen_option_id || '', decidedBy: row.decided_by || '', decidedByName: nameOf(users, row.decided_by),
    decidedAt: row.decided_at || '', caseId: row.case_id || '', meetingId: row.meeting_id || '',
    relatedParties: row.related_parties || '', conflictNote: row.conflict_note || '',
    expected: row.expected || '', actual: row.actual || '', createdBy: row.created_by || '', createdByName: nameOf(users, row.created_by),
    created: row.created, updated: row.updated,
  };
  return {
    item, options: optionsEnriched,
    compare: { bestId: compare.bestId, winners: compare.winners, ranking: compare.sorted.map((option) => ({ id: option.id, name: option.name, score: option.score, rank: option.rank })) },
    evidence, latestReview: reviews[0] || null, reviews, tasks,
    taskStats: { total: tasks.length, open: openTasks.length, overdue: tasks.filter((task) => task.overdue).length, avgProgress: tasks.length ? Math.round(tasks.reduce((sum, task) => sum + task.progress, 0) / tasks.length) : 0 },
    retrospectives, suggestion, events,
    permissions: { canEdit: canEditDecision(row, actor, role), canConfirm: canConfirmDecision(row, actor, role), isAdmin: role === '管理员' },
  };
}

/**
 * @param {any} db @param {any} row @param {Map<string, any>} users @param {string} today
 */
function summaryOut(db, row, users, today) {
  const options = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_options WHERE decision_id=?').all(row.id));
  const evidenceCount = Number((safeGet(db, 'SELECT COUNT(*) AS n FROM decision_evidence WHERE decision_id=?', row.id) || {}).n || 0);
  const tasks = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_tasks WHERE decision_id=?').all(row.id));
  const openTasks = tasks.filter((task) => task.status !== '已完成' && task.status !== '已取消');
  const overdueTasks = openTasks.filter((task) => task.due && task.due < today).length;
  const review = safeGet(db, 'SELECT * FROM decision_reviews WHERE decision_id=? ORDER BY created DESC, rowid DESC LIMIT 1', row.id);
  const suggestion = parseJson(row.suggestion, {});
  return {
    id: row.id, title: row.title, category: row.category || '综合', status: row.status, level: row.level,
    owner: row.owner || '', ownerName: nameOf(users, row.owner), coordinator: row.coordinator || '', coordinatorName: nameOf(users, row.coordinator),
    due: row.due || '', decision: row.decision || '', chosenOptionId: row.chosen_option_id || '',
    meetingId: row.meeting_id || '', caseId: row.case_id || '',
    optionCount: options.length, evidenceCount, taskCount: tasks.length, openTasks: openTasks.length, overdueTasks,
    avgProgress: tasks.length ? Math.round(tasks.reduce((sum, task) => sum + Number(task.progress || 0), 0) / tasks.length) : 0,
    latestReview: review ? { level: review.level, score: Number(review.score || 0), total: parseJson(review.findings, []).length, created: review.created } : null,
    hasSuggestion: !!(suggestion && suggestion.summary), suggestedOptionName: suggestion && suggestion.recommendedOptionName ? suggestion.recommendedOptionName : '',
    createdBy: row.created_by || '', createdByName: nameOf(users, row.created_by), created: row.created, updated: row.updated,
  };
}

/**
 * 向协同通信中心投递通知；失败不阻断决策流程。
 * @param {any} service @param {any} notifier @param {any} spec
 */
async function dispatchNotice(service, notifier, spec) {
  try {
    const comm = require('./comm-center.cjs');
    await comm.notify(service, spec, notifier);
  } catch { /* 通知失败不阻断决策流程 */ }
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
  if (!actor) throw new ErrorType('UNAUTHORIZED', '请登录后使用决策支持中心', 401);
  if (role === '访客') throw new ErrorType('FORBIDDEN', '访客无决策支持中心权限', 403);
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
  const usersMap = new Map(users.map((user) => [user.username, user]));
  const userName = (/** @type {string} */ username) => nameOf(usersMap, username);
  const audit = (/** @type {string} */ kind, /** @type {any} */ detail) => {
    try { service.auditAction(actor, kind, detail); } catch { /* 审计失败不阻断业务 */ }
  };
  const checkUser = (/** @type {string} */ username, /** @type {string} */ label) => {
    if (!username) return '';
    if (usersMap.size && !usersMap.has(username)) fail(label + '不存在：' + username);
    return username;
  };
  const checkDate = (/** @type {string} */ value, /** @type {string} */ label) => {
    if (!value) return '';
    if (!DATE_RE.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z'))) fail(label + '格式应为 YYYY-MM-DD');
    return value;
  };
  const itemRow = (/** @type {any} */ id) => /** @type {any} */ (db.prepare('SELECT * FROM decision_items WHERE id=?').get(String(id || '')));
  const requireView = (/** @type {any} */ id) => {
    const row = itemRow(id);
    if (!row) notFound('决策事项不存在');
    if (!canViewDecision(row, actor, role)) forbid('无权查看该决策事项');
    return row;
  };
  const requireEdit = (/** @type {any} */ id) => {
    const row = requireView(id);
    if (!canEditDecision(row, actor, role)) forbid('仅决策发起人、负责人、协调人或管理员可修改该事项');
    return row;
  };
  const requireConfirm = (/** @type {any} */ id) => {
    const row = requireView(id);
    if (!canConfirmDecision(row, actor, role)) forbid('仅决策负责人、发起人或管理员可确认形成正式决定');
    return row;
  };
  const optionsOf = (/** @type {string} */ id) => /** @type {any[]} */ (db.prepare('SELECT * FROM decision_options WHERE decision_id=? ORDER BY created, rowid').all(id)).map(optionOut);
  const evidenceOf = (/** @type {string} */ id) => /** @type {any[]} */ (db.prepare('SELECT * FROM decision_evidence WHERE decision_id=? ORDER BY created, rowid').all(id)).map(evidenceOut);
  const tasksOf = (/** @type {string} */ id) => /** @type {any[]} */ (db.prepare('SELECT * FROM decision_tasks WHERE decision_id=? ORDER BY created, rowid').all(id));
  const fullDetail = (/** @type {any} */ row) => detailOf(service, { actor, role }, auth, db, /** @type {any} */ (db.prepare('SELECT * FROM decision_items WHERE id=?').get(row.id)), usersMap);

  if (action === 'detail') {
    const row = requireView(input.id);
    return { detail: fullDetail(row) };
  }

  if (action === 'overview') {
    const rows = /** @type {any[]} */ (db.prepare('SELECT * FROM decision_items ORDER BY updated DESC, created DESC LIMIT 300').all()).filter((row) => canViewDecision(row, actor, role));
    const items = rows.map((row) => summaryOut(db, row, usersMap, today));
    /** @type {Record<string, number>} */
    const byStatus = {};
    for (const status of OD.STATUSES) byStatus[status] = 0;
    for (const item of items) byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    const stats = {
      total: items.length, byStatus,
      highRisk: items.filter((item) => item.latestReview && item.latestReview.level === '高风险').length,
      awaitingConfirm: byStatus['待确认'] || 0,
      decided: (byStatus['已决定'] || 0) + (byStatus['执行中'] || 0),
      completed: (byStatus['已完成'] || 0) + (byStatus['已复盘'] || 0),
      openTasks: items.reduce((sum, item) => sum + item.openTasks, 0),
      overdueTasks: items.reduce((sum, item) => sum + item.overdueTasks, 0),
      retrospected: items.filter((item) => item.status === '已复盘').length,
    };
    const docs = (() => {
      try {
        return service.listDocuments({ actor, role })
          .filter((/** @type {any} */ doc) => doc && !doc.deleted && !doc.tainted && doc.type === 'document' && doc.level !== '机密')
          .slice(0, 100)
          .map((/** @type {any} */ doc) => ({ id: doc.id, title: doc.title || doc.id, level: doc.level || '' }));
      } catch { return []; }
    })();
    const meetings = safeAll(db, 'SELECT * FROM meetings ORDER BY created DESC LIMIT 100')
      .filter((meeting) => admin || role === '审计员' || meeting.owner === actor || participantsOf(meeting).includes(actor))
      .map((meeting) => ({ id: meeting.id, title: meeting.title, status: meeting.status, scheduledAt: meeting.scheduled_at || '' }));
    const reviewIssues = safeAll(db, 'SELECT * FROM review_actions ORDER BY due DESC LIMIT 100')
      .filter((issue) => admin || role === '审计员' || issue.owner === actor || issue.assignee === actor)
      .map((issue) => ({ id: issue.id, title: issue.label || issue.issue || '审查整改事项', state: issue.state || '', due: issue.due || '', series: issue.series || '' }));
    return {
      items, stats, docs, meetings, reviewIssues, today,
      me: { username: actor, displayName: userName(actor), role },
      users: users.map((user) => ({ username: user.username, displayName: user.displayName, department: user.department, role: user.role })),
      options: {
        statuses: OD.STATUSES, optionRisks: OD.OPTION_RISKS, compliance: OD.COMPLIANCE, evidenceKinds: OD.EVIDENCE_KINDS,
        levels: LEVELS, categories: CATEGORIES, taskStatuses: TASK_STATUSES,
      },
    };
  }

  if (action === 'create') {
    const title = text(input.title, 120);
    if (!title) fail('请填写决策事项标题');
    const owner = checkUser(text(input.owner, 40) || actor, '负责人');
    const coordinator = checkUser(text(input.coordinator, 40), '协调人');
    const due = checkDate(text(input.due, 10), '截止日期');
    const level = LEVELS.includes(input.level) ? input.level : '内部';
    const category = CATEGORIES.includes(input.category) ? input.category : '综合';
    const relatedParties = Array.isArray(input.relatedParties) ? input.relatedParties.map((/** @type {any} */ item) => text(item, 60)).filter(Boolean).join('、') : text(input.relatedParties, 300);
    const id = newId('DEC');
    db.prepare(`INSERT INTO decision_items(id,title,background,category,owner,coordinator,due,level,status,decision,chosen_option_id,decided_by,decided_at,case_id,meeting_id,related_parties,conflict_note,expected,actual,suggestion,created_by,created,updated)
      VALUES (?,?,?,?,?,?,?,?,'草稿','','','','',?,?,?,?,?,'','{}',?,?,?)`)
      .run(id, title, text(input.background, 3000), category, owner, coordinator, due, level,
        text(input.caseId, 64), text(input.meetingId, 80), relatedParties, text(input.conflictNote, 500), text(input.expected, 1000), actor, now, now);
    logEvent(db, id, actor, '创建决策事项', `负责人 ${userName(owner)}${due ? ' · 截止 ' + due : ''}`, now);
    audit('创建决策事项', { decisionId: id, title, owner, level });
    return { id, detail: fullDetail({ id }) };
  }

  if (action === 'update') {
    const row = requireEdit(input.id);
    const sets = [];
    const args = [];
    /** @type {Array<[string, number]>} */
    const fields = [
      ['title', 120], ['background', 3000], ['category', 20], ['caseId', 64],
      ['meetingId', 80], ['conflictNote', 500], ['expected', 1000], ['actual', 1000],
    ];
    const rawInput = /** @type {Record<string, any>} */ (input || {});
    for (const [key, max] of fields) {
      if (rawInput[key] === undefined) continue;
      const column = key.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
      let value = text(rawInput[key], max);
      if (key === 'title' && !value) fail('请填写决策事项标题');
      if (key === 'category' && !CATEGORIES.includes(value)) value = '综合';
      sets.push(column + '=?'); args.push(value);
    }
    if (input.owner !== undefined) { sets.push('owner=?'); args.push(checkUser(text(input.owner, 40), '负责人')); }
    if (input.coordinator !== undefined) { sets.push('coordinator=?'); args.push(checkUser(text(input.coordinator, 40), '协调人')); }
    if (input.due !== undefined) { sets.push('due=?'); args.push(checkDate(text(input.due, 10), '截止日期')); }
    if (input.level !== undefined) {
      if (!LEVELS.includes(input.level)) fail('密级无效');
      sets.push('level=?'); args.push(input.level);
    }
    if (input.relatedParties !== undefined) {
      const value = Array.isArray(input.relatedParties) ? input.relatedParties.map((/** @type {any} */ item) => text(item, 60)).filter(Boolean).join('、') : text(input.relatedParties, 300);
      sets.push('related_parties=?'); args.push(value);
    }
    if (!sets.length) fail('没有可更新的字段');
    sets.push('updated=?'); args.push(now); args.push(row.id);
    db.prepare('UPDATE decision_items SET ' + sets.join(',') + ' WHERE id=?').run(...args);
    logEvent(db, row.id, actor, '更新决策事项', sets.filter((item) => !item.startsWith('updated')).map((item) => item.split('=')[0]).join('、'), now);
    audit('更新决策事项', { decisionId: row.id });
    return { detail: fullDetail(row) };
  }

  if (action === 'option-save') {
    const row = requireEdit(input.decisionId);
    if (FINAL_STATUSES.includes(row.status)) fail('事项已结束，不能再修改方案');
    const id = text(input.id, 80);
    const name = text(input.name, 80);
    if (!name) fail('请填写方案名称');
    const numField = (/** @type {any} */ value, /** @type {string} */ label) => {
      if (value === undefined || value === null || value === '') return null;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) fail(label + '必须是非负数字');
      return n;
    };
    const cost = numField(input.cost, '成本');
    const benefit = numField(input.benefit, '预期收益');
    const durationDays = numField(input.durationDays !== undefined ? input.durationDays : input.duration_days, '实施周期');
    const risk = OD.OPTION_RISKS.includes(input.risk) ? input.risk : '中';
    const compliance = OD.COMPLIANCE.includes(input.compliance) ? input.compliance : '待核';
    const recommended = input.recommended === true || input.recommended === 1;
    const summary = text(input.summary, 500);
    let optionId = id;
    if (id) {
      const existing = /** @type {any} */ (db.prepare('SELECT * FROM decision_options WHERE id=? AND decision_id=?').get(id, row.id));
      if (!existing) notFound('方案不存在');
      db.prepare('UPDATE decision_options SET name=?,summary=?,cost=?,benefit=?,risk=?,compliance=?,duration_days=?,recommended=?,updated=? WHERE id=?')
        .run(name, summary, cost, benefit, risk, compliance, durationDays, recommended ? 1 : 0, now, id);
      logEvent(db, row.id, actor, '更新方案', name, now);
      audit('更新决策方案', { decisionId: row.id, optionId: id, name });
    } else {
      optionId = newId('OPT');
      db.prepare('INSERT INTO decision_options(id,decision_id,name,summary,cost,benefit,risk,compliance,duration_days,recommended,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(optionId, row.id, name, summary, cost, benefit, risk, compliance, durationDays, recommended ? 1 : 0, now, now);
      logEvent(db, row.id, actor, '新增方案', name, now);
      audit('新增决策方案', { decisionId: row.id, optionId, name });
    }
    if (recommended) db.prepare('UPDATE decision_options SET recommended=0 WHERE decision_id=? AND id<>?').run(row.id, optionId);
    db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    return { detail: fullDetail(row) };
  }

  if (action === 'option-delete') {
    const row = requireEdit(input.decisionId);
    if (FINAL_STATUSES.includes(row.status)) fail('事项已结束，不能再修改方案');
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM decision_options WHERE id=? AND decision_id=?').get(String(input.id || ''), row.id));
    if (!existing) notFound('方案不存在');
    db.prepare('DELETE FROM decision_options WHERE id=?').run(existing.id);
    if (row.chosen_option_id === existing.id) db.prepare("UPDATE decision_items SET chosen_option_id='', updated=? WHERE id=?").run(now, row.id);
    logEvent(db, row.id, actor, '删除方案', existing.name, now);
    audit('删除决策方案', { decisionId: row.id, optionId: existing.id, name: existing.name });
    return { detail: fullDetail(row) };
  }

  if (action === 'evidence-add') {
    const row = requireEdit(input.decisionId);
    const kind = text(input.kind, 20);
    if (!OD.EVIDENCE_KINDS.includes(kind)) fail('依据类型无效');
    const refId = text(input.refId, 120);
    let title = text(input.title, 150);
    if (!title && refId) {
      if (kind === '文件' || kind === '制度条款') {
        try { const doc = service.getDocument(refId, { actor, role }); if (doc && doc.title) title = String(doc.title); } catch { /* 保留空标题以便审查提示 */ }
      } else if (kind === '会议记录') {
        const meeting = safeGet(db, 'SELECT title FROM meetings WHERE id=?', refId);
        if (meeting) title = String(meeting.title);
      } else if (kind === '审查问题') {
        const issue = safeGet(db, 'SELECT label,issue FROM review_actions WHERE id=?', refId);
        if (issue) title = String(issue.label || issue.issue || '');
      }
    }
    if (!title) fail('请填写依据标题，或选择可访问的文件/会议/审查问题');
    const quote = text(input.quote, 1000);
    const source = text(input.source, 200);
    const url = text(input.url, 300);
    if (url && !/^https?:\/\//i.test(url) && !/^#\//.test(url)) fail('依据链接仅支持 http(s) 或站内链接');
    const verified = input.verified === true ? 1 : 0;
    const id = newId('EVD');
    db.prepare('INSERT INTO decision_evidence(id,decision_id,kind,ref_id,title,quote,source,url,verified,added_by,created) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, row.id, kind, refId, title, quote, source, url, verified, actor, now);
    db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    logEvent(db, row.id, actor, '关联依据', `${kind}：${title}`, now);
    audit('关联决策依据', { decisionId: row.id, evidenceId: id, kind, refId });
    return { detail: fullDetail(row) };
  }

  if (action === 'evidence-verify') {
    const row = requireEdit(input.decisionId);
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM decision_evidence WHERE id=? AND decision_id=?').get(String(input.id || ''), row.id));
    if (!existing) notFound('依据不存在');
    const verified = input.verified === false ? 0 : 1;
    db.prepare('UPDATE decision_evidence SET verified=? WHERE id=?').run(verified, existing.id);
    db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    logEvent(db, row.id, actor, verified ? '核验依据' : '取消依据核验', existing.title, now);
    audit(verified ? '核验决策依据' : '取消核验决策依据', { decisionId: row.id, evidenceId: existing.id });
    return { detail: fullDetail(row) };
  }

  if (action === 'evidence-delete') {
    const row = requireEdit(input.decisionId);
    const existing = /** @type {any} */ (db.prepare('SELECT * FROM decision_evidence WHERE id=? AND decision_id=?').get(String(input.id || ''), row.id));
    if (!existing) notFound('依据不存在');
    db.prepare('DELETE FROM decision_evidence WHERE id=?').run(existing.id);
    db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    logEvent(db, row.id, actor, '移除依据', existing.title, now);
    audit('移除决策依据', { decisionId: row.id, evidenceId: existing.id });
    return { detail: fullDetail(row) };
  }

  if (action === 'risk-review') {
    const row = requireView(input.id);
    const review = runRiskReview(service, context, auth, row, optionsOf(row.id), evidenceOf(row.id), tasksOf(row.id), today);
    const id = newId('REV');
    db.prepare('INSERT INTO decision_reviews(id,decision_id,actor,created,findings,level,score) VALUES (?,?,?,?,?,?,?)')
      .run(id, row.id, actor, now, JSON.stringify(review.findings), review.level, review.score);
    db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    logEvent(db, row.id, actor, '决策风险审查', `${review.level} · ${review.score} 分 · ${review.total} 项`, now);
    audit('决策风险审查', { decisionId: row.id, reviewId: id, level: review.level, score: review.score, total: review.total });
    return { detail: fullDetail(row), review: { id, ...review, actor, actorName: userName(actor), created: now } };
  }

  if (action === 'ai-suggest') {
    const row = requireEdit(input.id);
    if (FINAL_STATUSES.includes(row.status)) fail('事项已结束，无需再生成辅助建议');
    const options = optionsOf(row.id);
    const evidence = evidenceOf(row.id);
    const tasks = tasksOf(row.id);
    const review = runRiskReview(service, context, auth, row, options, evidence, tasks, today);
    const suggestion = OD.suggest({
      item: { title: row.title, background: row.background, owner: row.owner, coordinator: row.coordinator, due: row.due, status: row.status, level: row.level, decision: row.decision, chosenOptionId: row.chosen_option_id, relatedParties: row.related_parties, conflictNote: row.conflict_note },
      options, evidence, review,
    });
    const nextStatus = row.status === '草稿' ? '待确认' : row.status;
    db.prepare('UPDATE decision_items SET suggestion=?, status=?, updated=? WHERE id=?').run(JSON.stringify(suggestion), nextStatus, now, row.id);
    logEvent(db, row.id, actor, '生成 AI 辅助建议（待有权限人员确认）', suggestion.recommendedOptionName ? '推荐：' + suggestion.recommendedOptionName : '暂无推荐方案', now);
    audit('生成决策辅助建议', { decisionId: row.id, recommended: suggestion.recommendedOptionName, uncertainties: suggestion.uncertainties.length, basis: suggestion.basis.length });
    return { detail: fullDetail(row), suggestion };
  }

  if (action === 'accept-suggestion') {
    const row = requireConfirm(input.id);
    if (!['草稿', '待确认'].includes(row.status)) fail('当前状态不可确认辅助建议');
    const suggestionRaw = parseJson(row.suggestion, {});
    if (!suggestionRaw || !suggestionRaw.summary) fail('请先生成 AI 辅助建议');
    let chosenOptionId = text(suggestionRaw.recommendedOptionId, 80);
    if (chosenOptionId) {
      const option = safeGet(db, 'SELECT id FROM decision_options WHERE id=? AND decision_id=?', chosenOptionId, row.id);
      if (!option) chosenOptionId = '';
    }
    const options = optionsOf(row.id);
    if (!chosenOptionId && options.length) fail('辅助建议未对应有效方案，请使用「形成决定」手动选择方案');
    const decisionText = text(input.decision, 2000) || String(suggestionRaw.summary || '');
    if (!decisionText) fail('请填写正式决定内容');
    db.prepare("UPDATE decision_items SET status='已决定', decision=?, chosen_option_id=?, decided_by=?, decided_at=?, updated=? WHERE id=?")
      .run(decisionText, chosenOptionId, actor, now, now, row.id);
    logEvent(db, row.id, actor, '人工确认 AI 建议并形成正式决定', suggestionRaw.recommendedOptionName ? '采用方案：' + suggestionRaw.recommendedOptionName : '', now);
    audit('确认决策辅助建议', { decisionId: row.id, optionId: chosenOptionId, confirmedBy: actor });
    const targets = [...new Set([row.owner, row.coordinator])].filter((username) => username && username !== actor);
    if (targets.length) {
      await dispatchNotice(service, notifier, {
        actor, recipients: targets, title: `决策已形成：${row.title}`,
        body: `「${row.title}」已由 ${userName(actor)} 确认形成正式决定，请前往决策中心查看并落实执行任务。`,
        link: '#/decisions?id=' + encodeURIComponent(row.id), urgency: '重要', level: row.level, category: '决策通知',
        sourceType: 'decision', sourceId: row.id,
      });
    }
    return { detail: fullDetail(row) };
  }

  if (action === 'decide') {
    const row = requireConfirm(input.id);
    if (!['草稿', '待确认'].includes(row.status)) fail('当前状态不可形成正式决定');
    const decisionText = text(input.decision, 2000);
    if (!decisionText) fail('请填写正式决定内容');
    const chosenOptionId = text(input.chosenOptionId, 80);
    const options = optionsOf(row.id);
    if (options.length) {
      if (!chosenOptionId) fail('请选择最终采用的方案');
      if (!options.some((option) => option.id === chosenOptionId)) fail('所选方案不存在');
    } else if (chosenOptionId) {
      fail('所选方案不存在');
    }
    db.prepare("UPDATE decision_items SET status='已决定', decision=?, chosen_option_id=?, decided_by=?, decided_at=?, updated=? WHERE id=?")
      .run(decisionText, chosenOptionId, actor, now, now, row.id);
    logEvent(db, row.id, actor, '形成正式决定', decisionText.slice(0, 120), now);
    audit('形成正式决定', { decisionId: row.id, optionId: chosenOptionId, confirmedBy: actor });
    const targets = [...new Set([row.owner, row.coordinator])].filter((username) => username && username !== actor);
    if (targets.length) {
      await dispatchNotice(service, notifier, {
        actor, recipients: targets, title: `决策已形成：${row.title}`,
        body: `「${row.title}」已由 ${userName(actor)} 确认形成正式决定，请前往决策中心查看并落实执行任务。`,
        link: '#/decisions?id=' + encodeURIComponent(row.id), urgency: '重要', level: row.level, category: '决策通知',
        sourceType: 'decision', sourceId: row.id,
      });
    }
    return { detail: fullDetail(row) };
  }

  if (action === 'task-create') {
    const row = requireEdit(input.decisionId);
    if (!['已决定', '执行中'].includes(row.status)) fail('请先形成正式决定，再拆解执行任务');
    const title = text(input.title, 120);
    if (!title) fail('请填写任务标题');
    const assignee = checkUser(text(input.assignee, 40), '任务负责人');
    const due = checkDate(text(input.due, 10), '任务截止日期');
    const note = text(input.note, 1000);
    const id = newId('DTK');
    db.prepare('INSERT INTO decision_tasks(id,decision_id,title,assignee,due,status,progress,note,result,created_by,created,updated,completed_at) VALUES (?,?,?,?,?,?,0,?,\'\',?,?,?,\'\')')
      .run(id, row.id, title, assignee, due, '待执行', note, actor, now, now);
    if (row.status === '已决定') db.prepare("UPDATE decision_items SET status='执行中', updated=? WHERE id=?").run(now, row.id);
    else db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    logEvent(db, row.id, actor, '创建执行任务', `${title} → ${assignee ? userName(assignee) : '待指派'}${due ? ' · 截止 ' + due : ''}`, now);
    audit('创建决策执行任务', { decisionId: row.id, taskId: id, assignee, due });
    if (assignee && assignee !== actor) {
      let urgency = '普通';
      if (due) { const soon = new Date(Date.parse(today + 'T00:00:00Z') + 2 * 86400000).toISOString().slice(0, 10); if (due <= soon) urgency = '重要'; }
      await dispatchNotice(service, notifier, {
        actor, recipients: [assignee], title: `决策执行任务：${title}`,
        body: `来自决策「${row.title}」的执行任务，${due ? '截止 ' + due + '，' : ''}请前往决策中心更新进度。`,
        link: '#/decisions?id=' + encodeURIComponent(row.id), urgency, level: row.level, category: '待办提醒',
        sourceType: 'decision-task', sourceId: id,
      });
    }
    return { detail: fullDetail(row) };
  }

  if (action === 'task-update') {
    const task = /** @type {any} */ (db.prepare('SELECT * FROM decision_tasks WHERE id=?').get(String(input.id || '')));
    if (!task) notFound('执行任务不存在');
    const row = requireView(task.decision_id);
    const editable = canEditDecision(row, actor, role);
    if (!(editable || task.assignee === actor)) forbid('仅任务负责人、决策负责人或管理员可更新任务');
    const sets = [];
    const args = [];
    let nextStatus = task.status;
    if (input.status !== undefined) {
      if (!TASK_STATUSES.includes(input.status)) fail('任务状态无效');
      nextStatus = input.status;
    }
    let nextProgress = Number(task.progress || 0);
    if (input.progress !== undefined) {
      const progress = Number(input.progress);
      if (!Number.isFinite(progress) || progress < 0 || progress > 100) fail('进度须在 0–100 之间');
      nextProgress = Math.round(progress);
    }
    if (nextStatus === '已完成') nextProgress = 100;
    else if (nextProgress >= 100 && ['待执行', '进行中'].includes(nextStatus)) nextStatus = '已完成';
    sets.push('status=?', 'progress=?'); args.push(nextStatus, nextProgress);
    if (input.note !== undefined) { sets.push('note=?'); args.push(text(input.note, 500)); }
    if (input.result !== undefined) { sets.push('result=?'); args.push(text(input.result, 1000)); }
    if (input.title !== undefined || input.due !== undefined || input.assignee !== undefined) {
      if (!editable) forbid('仅决策负责人或管理员可修改任务标题、截止日期与负责人');
      if (input.title !== undefined) {
        const title = text(input.title, 120);
        if (!title) fail('请填写任务标题');
        sets.push('title=?'); args.push(title);
      }
      if (input.due !== undefined) { sets.push('due=?'); args.push(checkDate(text(input.due, 10), '任务截止日期')); sets.push("notified_day=''"); }
      if (input.assignee !== undefined) { sets.push('assignee=?'); args.push(checkUser(text(input.assignee, 40), '任务负责人')); }
    }
    sets.push('completed_at=?');
    args.push(nextStatus === '已完成' ? (task.completed_at || now) : '');
    sets.push('updated=?'); args.push(now); args.push(task.id);
    db.prepare('UPDATE decision_tasks SET ' + sets.join(',') + ' WHERE id=?').run(...args);
    if (nextStatus === '进行中' && row.status === '已决定') db.prepare("UPDATE decision_items SET status='执行中', updated=? WHERE id=?").run(now, row.id);
    else db.prepare('UPDATE decision_items SET updated=? WHERE id=?').run(now, row.id);
    const changed = [];
    if (nextStatus !== task.status) changed.push('状态 ' + task.status + '→' + nextStatus);
    if (nextProgress !== Number(task.progress || 0)) changed.push('进度 ' + nextProgress + '%');
    logEvent(db, row.id, actor, '更新执行任务', `${task.title}：${changed.join('，') || '备注/结果'}`, now);
    audit('更新决策执行任务', { decisionId: row.id, taskId: task.id, status: nextStatus, progress: nextProgress });
    if (nextStatus === '已完成' && task.status !== '已完成') {
      const targets = [...new Set([row.created_by, row.owner])].filter((username) => username && username !== actor);
      if (targets.length) {
        await dispatchNotice(service, notifier, {
          actor, recipients: targets, title: `决策任务完成：${task.title}`,
          body: `决策「${row.title}」的执行任务「${task.title}」已由 ${userName(actor)} 标记完成，请复核。`,
          link: '#/decisions?id=' + encodeURIComponent(row.id), urgency: '普通', level: row.level, category: '决策通知',
          sourceType: 'decision-task', sourceId: task.id,
        });
      }
    }
    return { detail: fullDetail(row) };
  }

  if (action === 'complete') {
    const row = requireConfirm(input.id);
    if (!['已决定', '执行中'].includes(row.status)) fail('仅已决定或执行中的事项可标记完成');
    const openTasks = tasksOf(row.id).filter((task) => task.status !== '已完成' && task.status !== '已取消');
    if (openTasks.length) fail('仍有 ' + openTasks.length + ' 项执行任务未完成，请先完成或取消后再标记完成');
    db.prepare("UPDATE decision_items SET status='已完成', updated=? WHERE id=?").run(now, row.id);
    logEvent(db, row.id, actor, '标记决策执行完成', text(input.note, 200), now);
    audit('标记决策执行完成', { decisionId: row.id });
    return { detail: fullDetail(row) };
  }

  if (action === 'retrospective-save') {
    const row = requireConfirm(input.id);
    if (!['已完成', '已复盘'].includes(row.status)) fail('请先完成执行并标记完成后，再进行决策复盘');
    const expected = text(input.expected, 1000) || row.expected || '';
    const actual = text(input.actual, 1000) || row.actual || '';
    if (!expected && !actual) fail('请至少填写预期目标或实际结果');
    const rating = Number.isInteger(Number(input.rating)) ? Math.max(1, Math.min(5, Number(input.rating))) : 3;
    const gap = text(input.gap, 1000) || OD.retrospectiveGap(expected, actual);
    const lessons = text(input.lessons, 2000);
    const id = newId('RTR');
    db.prepare('INSERT INTO decision_retrospectives(id,decision_id,actor,created,expected,actual,gap,lessons,rating) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, row.id, actor, now, expected, actual, gap, lessons, rating);
    db.prepare("UPDATE decision_items SET status='已复盘', expected=?, actual=?, updated=? WHERE id=?").run(expected, actual, now, row.id);
    logEvent(db, row.id, actor, '完成决策复盘', `评分 ${rating}/5`, now);
    audit('完成决策复盘', { decisionId: row.id, retrospectiveId: id, rating });
    return { detail: fullDetail(row) };
  }

  if (action === 'import-meeting') {
    const meetingId = text(input.meetingId, 80);
    if (!meetingId) fail('请选择要导入决议的会议');
    const meeting = safeGet(db, 'SELECT * FROM meetings WHERE id=?', meetingId);
    if (!meeting) notFound('会议不存在');
    const visible = admin || role === '审计员' || meeting.owner === actor || participantsOf(meeting).includes(actor);
    if (!visible) forbid('无权访问该会议');
    const decisions = /** @type {any[]} */ (db.prepare("SELECT * FROM meeting_decisions WHERE meeting_id=? AND confirmed=1 AND status='有效' ORDER BY rowid").all(meetingId));
    if (!decisions.length) fail('该会议没有已确认的有效决议，请先在会议中心确认纪要');
    const ids = [];
    for (const decision of decisions) {
      const id = newId('DEC');
      const title = text(decision.text, 120);
      const related = text(decision.text, 120);
      const background = `来源会议：${meeting.title}${meeting.scheduled_at ? '（' + String(meeting.scheduled_at).slice(0, 10) + '）' : ''}` +
        (decision.amount ? ` · 会议记录金额 ${decision.amount} 元` : '');
      db.prepare(`INSERT INTO decision_items(id,title,background,category,owner,coordinator,due,level,status,decision,chosen_option_id,decided_by,decided_at,case_id,meeting_id,related_parties,conflict_note,expected,actual,suggestion,created_by,created,updated)
        VALUES (?,?,?,?,?,'','','内部','草稿','','','','',?,?,?,'','','','{}',?,?,?)`)
        .run(id, title, background, '综合', actor, meeting.case_id || '', meeting.id, related, actor, now, now);
      db.prepare('INSERT INTO decision_evidence(id,decision_id,kind,ref_id,title,quote,source,url,verified,added_by,created) VALUES (?,?,?,?,?,?,?,?,0,?,?)')
        .run(newId('EVD'), id, '会议记录', meeting.id, `会议：${meeting.title}`, String(decision.quote || decision.text).slice(0, 1000), '会议中心已确认决议', '', actor, now);
      logEvent(db, id, actor, '从会议决议导入决策事项', `${meeting.title}`, now);
      ids.push(id);
    }
    audit('从会议导入决策事项', { meetingId, count: ids.length, decisionIds: ids });
    return { ids, id: ids[0], detail: fullDetail({ id: ids[0] }) };
  }

  fail('未知操作：' + action);
}

/**
 * 定时督办：对今日到期或已逾期的未完成任务，每天向任务负责人、决策负责人/协调人与发起人提醒一次。
 * @param {any} service @param {any} notifier @param {string} [todayArg]
 */
async function dispatch(service, notifier, todayArg) {
  const db = service.store.db;
  prepare(db);
  const today = String(todayArg || cstToday()).slice(0, 10);
  const now = new Date().toISOString();
  const rows = /** @type {any[]} */ (db.prepare(`SELECT t.*, d.title AS decision_title, d.level AS decision_level, d.owner, d.coordinator, d.created_by
    FROM decision_tasks t JOIN decision_items d ON d.id=t.decision_id
    WHERE t.status IN ('待执行','进行中') AND t.due<>'' AND t.due<=? AND t.notified_day<>?`).all(today, today));
  let reminded = 0;
  for (const task of rows) {
    const overdue = task.due < today;
    const recipients = [...new Set([task.assignee, task.owner, task.coordinator, task.created_by].map((/** @type {any} */ item) => String(item || '')).filter(Boolean))];
    if (!recipients.length) continue;
    await dispatchNotice(service, notifier, {
      actor: 'system', recipients,
      title: (overdue ? '决策任务逾期提醒：' : '决策任务今日到期提醒：') + task.title,
      body: `决策「${task.decision_title}」的执行任务「${task.title}」${overdue ? '已超过截止日期 ' + task.due : '今日到期（' + task.due + '）'}，请尽快处理并更新进度。`,
      link: '#/decisions?id=' + encodeURIComponent(task.decision_id), urgency: overdue ? '紧急' : '重要', level: task.decision_level, category: '待办提醒',
      sourceType: 'decision-task', sourceId: task.id,
    });
    db.prepare('UPDATE decision_tasks SET notified_day=?, updated=? WHERE id=?').run(today, now, task.id);
    reminded += 1;
  }
  if (reminded) { try { service.auditAction('system', '决策任务到期提醒', { count: reminded, today }); } catch { /* ignore */ } }
  return { reminded, today };
}

module.exports = {
  prepare, handle, dispatch, directoryOf, canViewDecision, canEditDecision, canConfirmDecision,
  resolveDocs, runRiskReview, summaryOut, detailOf,
};
