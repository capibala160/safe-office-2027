// @ts-nocheck
'use strict';

// 智能体中心（v0.87）：智能体广场（16+ 内置 + 自定义/收藏/启停/版本回滚）、技能绑定、
// 总控目标拆解与多智能体协同调度（阶段并行、逐步授权、暂停/继续/取消/重试/断点恢复、自我检查）、
// 多智能体讨论与反向验证、长期记忆（个人/项目/部门/企业 + 有效期 + 权限隔离）、
// 主动工作（今日简报、定时/条件/事件触发任务）、可视化工作流编排、L0–L4 自主权限分级、
// 运行监控、持续学习（人工反馈→待审核建议→回归评测→管理员发布为经验）、端侧智能体清单、全程审计。
const crypto = require('node:crypto');
const OA = require('../public/office-agent.js');
const OI = require('../public/office-intel.js');
const OD = require('../public/office-decision.js');
const intelCenter = require('./intel-center.cjs');
const commCenter = require('./comm-center.cjs');
const monitorCenter = require('./monitor-center.cjs');
const planning = require('./agent-planning.cjs');
const team = require('./team-runtime.cjs');
const projectMail = require('./project-mail.cjs');

const MAX_GOAL = 300;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CONDITION_RULES = ['obligation.due', 'rectification.overdue', 'budget.overspend', 'budget.nearLimit', 'contract.conflict', 'contract.expiry', 'contract.delivery', 'document.expiring', 'meetingTask.overdue', 'decisionTask.overdue', 'monitor.trend', 'sensor.trend', 'sensor.abnormal'];
const SENSITIVE_PATTERNS = [/1[3-9]\d{9}/g, /\b\d{17}[\dXx]\b/g, /\b\d{16,19}\b/g];

/** @param {string} prefix */
function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }
function todayIso() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }
function cstNow() { const iso = new Date(Date.now() + 28800000).toISOString(); return { today: iso.slice(0, 10), time: iso.slice(11, 16), iso }; }

/** @param {any} db @param {string} sql @param {...any} args @returns {any[]} */
function safeAll(db, sql, ...args) { try { return /** @type {any[]} */ (db.prepare(sql).all(...args)); } catch { return []; } }
/** @param {any} db @param {string} sql @param {...any} args @returns {any} */
function safeGet(db, sql, ...args) { try { return /** @type {any} */ (db.prepare(sql).get(...args)); } catch { return null; } }
/** @param {any} value @param {any} fallback */
function parseJson(value, fallback) { if (value === null || value === undefined || value === '') return fallback; if (typeof value === 'object') return value; try { return JSON.parse(String(value)); } catch { return fallback; } }
/** @param {any} value @param {number} max */
function text(value, max) { return String(value === undefined || value === null ? '' : value).trim().slice(0, max); }
/** @param {any} value @returns {any[]} */
function arrayOf(value) { if (Array.isArray(value)) return value; if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; } } return []; }

/** @param {any} auth @returns {any[]} */
function directoryOf(auth) {
  try {
    return (auth && typeof auth.listUsers === 'function' ? auth.listUsers() : [])
      .filter((/** @type {any} */ u) => u && !u.disabled)
      .map((/** @type {any} */ u) => ({ username: u.username, displayName: u.displayName || u.username, role: u.role, department: u.department || '', jobTitle: u.jobTitle || '' }));
  } catch { return []; }
}
function displayNameOf(/** @type {any[]} */ users, /** @type {string} */ username) {
  const user = users.find((/** @type {any} */ u) => u.username === username);
  return (user && user.displayName) || username || '';
}
/** @param {any} db @param {string} actor @param {string} action @param {string} target @param {any} detail @param {string} now */
function logEvent(db, actor, action, target, detail, now) {
  try { db.prepare('INSERT INTO agent_events(actor,action,target,detail,created) VALUES (?,?,?,?,?)').run(actor, action, target, JSON.stringify(detail || {}), now); } catch { /* ignore */ }
}

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_definitions (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, emoji TEXT NOT NULL DEFAULT '🤖', role TEXT NOT NULL DEFAULT '',
      duty TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '本地规则引擎',
      level TEXT NOT NULL DEFAULT 'L0', priority TEXT NOT NULL DEFAULT 'P1', skills TEXT NOT NULL DEFAULT '[]',
      knowledge_scope TEXT NOT NULL DEFAULT '', allowed_roles TEXT NOT NULL DEFAULT '["员工","管理员","审计员"]',
      builtin INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, category TEXT NOT NULL DEFAULT '自定义',
      version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT '已发布', created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_favorites (
      actor TEXT NOT NULL, agent_id TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(actor, agent_id)
    );
    CREATE TABLE IF NOT EXISTS agent_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, version INTEGER NOT NULL, snapshot TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_versions_agent ON agent_versions(agent_id, version);
    CREATE TABLE IF NOT EXISTS agent_memories (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'personal', scope_key TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '其他',
      title TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT '[]', expires_at TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_memories_scope ON agent_memories(scope, owner);
    CREATE TABLE IF NOT EXISTS agent_workflows (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', steps TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY, goal TEXT NOT NULL, template TEXT NOT NULL DEFAULT '', workflow_id TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT '待确认', created_by TEXT NOT NULL DEFAULT '',
      memories TEXT NOT NULL DEFAULT '[]', self_check TEXT NOT NULL DEFAULT '{}', calls INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL,
      finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS agent_runs_owner ON agent_runs(created_by, created);
    CREATE TABLE IF NOT EXISTS agent_run_context (
      run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
      project TEXT NOT NULL, competition TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_run_contract (
      run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
      doc TEXT NOT NULL, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_deliveries (
      step_id TEXT NOT NULL, target TEXT NOT NULL, created TEXT NOT NULL,
      PRIMARY KEY(step_id,target)
    );
    CREATE TABLE IF NOT EXISTS agent_background (
      run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
      queued TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_run_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL,
      content TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_run_notes_run ON agent_run_notes(run_id, id);
    CREATE TABLE IF NOT EXISTS agent_run_steps (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, seq INTEGER NOT NULL, stage TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL, skill TEXT NOT NULL,
      level_required TEXT NOT NULL DEFAULT 'L0', risk TEXT NOT NULL DEFAULT '低', requires_approval INTEGER NOT NULL DEFAULT 0,
      confirm_required INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '待执行', approved_by TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_run_steps_run ON agent_run_steps(run_id, seq);
    CREATE TABLE IF NOT EXISTS agent_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL DEFAULT '', step_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL, skill TEXT NOT NULL, status TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_schedules (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'daily_brief',
      trigger TEXT NOT NULL DEFAULT 'daily', time TEXT NOT NULL DEFAULT '08:30', condition TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '', workflow_id TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
      last_run_day TEXT NOT NULL DEFAULT '', last_run_at TEXT NOT NULL DEFAULT '', last_status TEXT NOT NULL DEFAULT '',
      last_summary TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_briefs (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, date TEXT NOT NULL, content TEXT NOT NULL DEFAULT '{}', text TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_briefs_actor ON agent_briefs(actor, date);
    CREATE TABLE IF NOT EXISTS agent_discussions (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, subject TEXT NOT NULL, document_id TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL, verdict TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_learning_items (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT 'experience',
      title TEXT NOT NULL, proposal TEXT NOT NULL, status TEXT NOT NULL DEFAULT '待审核', created_by TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT NOT NULL DEFAULT '', reviewed_at TEXT NOT NULL DEFAULT '', review_note TEXT NOT NULL DEFAULT '',
      regression TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_experiences (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, content TEXT NOT NULL, source_run_id TEXT NOT NULL DEFAULT '',
      learning_id TEXT NOT NULL DEFAULT '', approved_by TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_eval_runs (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '{}', cases TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
  `);
  team.prepare(db);
  seedBuiltins(db);
}

/** @param {any} db */
function seedBuiltins(db) {
  const now = new Date().toISOString();
  for (const agent of OA.BUILTIN_AGENTS) {
    const existing = safeGet(db, 'SELECT id FROM agent_definitions WHERE id=?', agent.id);
    if (!existing) {
      db.prepare(`INSERT INTO agent_definitions(id,name,emoji,role,duty,prompt,model,level,priority,skills,knowledge_scope,allowed_roles,builtin,enabled,category,version,status,created_by,created,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        agent.id, agent.name, agent.emoji, agent.role, agent.duty, agent.prompt, agent.model, agent.level, agent.priority,
        JSON.stringify(agent.skills), agent.knowledgeScope, JSON.stringify(agent.allowedRoles), 1, 1, agent.category, 1, '已发布', 'system', now, now);
    }
    const version = safeGet(db, 'SELECT id FROM agent_versions WHERE agent_id=? AND version=1', agent.id);
    if (!version) {
      const row = agentSnapshot(agent);
      db.prepare('INSERT INTO agent_versions(agent_id,version,snapshot,note,created_by,created) VALUES (?,?,?,?,?,?)').run(agent.id, 1, JSON.stringify(row), '内置初始版本', 'system', now);
    }
  }
}

/** @param {any} row */
function agentSnapshot(row) {
  return {
    id: row.id, name: row.name, emoji: row.emoji || '🤖', role: row.role || '', duty: row.duty || '', prompt: row.prompt || '',
    model: row.model || '本地规则引擎', level: row.level || 'L0', priority: row.priority || 'P1', category: row.category || '自定义',
    skills: arrayOf(row.skills), allowedRoles: arrayOf(row.allowed_roles !== undefined ? row.allowed_roles : row.allowedRoles), knowledgeScope: row.knowledge_scope || row.knowledgeScope || '',
  };
}

/** @param {any} row @param {Set<string>} favs @param {string} role */
function agentOut(row, favs, role) {
  const snapshot = agentSnapshot(row);
  const allowed = OA.canUseAgent({ enabled: !!row.enabled, allowedRoles: snapshot.allowedRoles }, role);
  return {
    id: row.id, name: row.name, emoji: row.emoji, role: snapshot.role, duty: row.duty, prompt: row.prompt, model: row.model,
    level: row.level, levelName: OA.levelName(row.level), priority: row.priority, category: row.category,
    skills: snapshot.skills, skillDetails: snapshot.skills.map((/** @type {string} */ key) => OA.skillOf(key)).filter(Boolean).map((/** @type {any} */ s) => ({ key: s.key, name: s.name, levelMin: s.levelMin, risk: s.risk, desc: s.desc })),
    knowledgeScope: snapshot.knowledgeScope, allowedRoles: snapshot.allowedRoles, builtin: !!row.builtin, enabled: !!row.enabled,
    favorite: favs.has(row.id), version: Number(row.version || 1), status: row.status || '已发布', createdBy: row.created_by || '',
    createdByName: '', created: row.created, updated: row.updated, canUse: allowed && (role === '管理员' || !!row.enabled),
  };
}

/** @param {any} db @param {string} actor */
function favoriteSet(db, actor) {
  return new Set(safeAll(db, 'SELECT agent_id FROM agent_favorites WHERE actor=?', actor).map((/** @type {any} */ r) => r.agent_id));
}

/** @param {any} db @param {string} id */
function agentRow(db, id) { return safeGet(db, 'SELECT * FROM agent_definitions WHERE id=?', String(id || '')); }

/** @param {any} db @param {string} id @param {string} role @param {string} _actor */
function usableAgent(db, id, role, _actor) {
  const row = agentRow(db, id);
  if (!row) return { ok: false, message: '智能体不存在：' + id };
  if (!row.enabled && role !== '管理员') return { ok: false, message: '智能体已停用：' + row.name };
  if (!OA.canUseAgent({ enabled: true, allowedRoles: arrayOf(row.allowed_roles) }, role)) return { ok: false, message: '当前岗位角色「' + role + '」无权使用智能体：' + row.name };
  return { ok: true, row };
}

// ---------- 长期记忆 ----------
/** @param {any} row @param {string} today */
function memoryOut(row, today) {
  const expiresAt = row.expires_at || '';
  return {
    id: row.id, scope: row.scope, scopeLabel: (OA.MEMORY_SCOPES.find(([key]) => key === row.scope) || [row.scope, row.scope])[1],
    scopeKey: row.scope_key || '', category: row.category, title: row.title, content: row.content,
    tags: arrayOf(row.tags), source: row.source || '', owner: row.owner || '', audience: arrayOf(row.audience),
    expiresAt, expired: !!(expiresAt && expiresAt < today), created: row.created, updated: row.updated,
  };
}

/** @param {any} db @param {string} actor @param {string} role @param {string} department @param {string} today @param {any} [options] */
function listMemories(db, actor, role, department, today, options = {}) {
  const rows = safeAll(db, 'SELECT * FROM agent_memories ORDER BY updated DESC, id DESC').map((/** @type {any} */ r) => ({
    id: r.id, scope: r.scope, scopeKey: r.scope_key || '', category: r.category, title: r.title, content: r.content,
    tags: arrayOf(r.tags), source: r.source || '', owner: r.owner || '', audience: arrayOf(r.audience),
    expiresAt: r.expires_at || '', created: r.created, updated: r.updated, _raw: r,
  }));
  const filtered = OA.filterMemories(rows, actor, role, department, today, options);
  return filtered.map((/** @type {any} */ m) => memoryOut(m._raw, today));
}

/** @param {any} db @param {any} context @param {any} auth @param {string} query @param {number} [limit] */
function recallMemories(db, context, auth, query, limit = 3) {
  const today = todayIso();
  const users = directoryOf(auth);
  const me = users.find((/** @type {any} */ u) => u.username === context.actor) || { department: '' };
  const list = listMemories(db, String(context.actor || ''), String(context.role || ''), me.department || '', today, { q: query });
  return list.slice(0, limit);
}

// Build a live projection instead of copying mail or meeting content into shared memory.
function caseMemory(service, context, caseId, limit = 30, query = '') {
  const record = service.listCases(context).items.find(item => item.id === caseId);
  if (!record) return null;
  const items = [];
  const states = { frozen: '待确认', executed: '已执行', failed: '失败', rejected: '已驳回', expired: '已过期', cancelled: '已取消' };
  for (const op of service.listOperations({ ...context, caseId }).items) {
    if (op.caseId !== caseId || op.level === '机密') continue;
    const title = op.subject || op.protocolLabel || op.action;
    const status = states[op.state] || op.state;
    const updated = op.updatedAt || op.createdAt;
    if (op.protocolAction === 1) {
      const mail = record.level === '机密' ? null : projectMail.read(service, op);
      const highlights = mail?.highlights || [];
      if (query && mail) {
        const offset = mail.text.toLowerCase().indexOf(query.toLowerCase());
        if (offset >= 0) {
          const line = mail.text.slice(0, offset).split('\n').length;
          highlights.unshift({ label: '正文匹配', line, quote: mail.text.slice(Math.max(0, offset - 24), offset + 150) });
        }
      }
      items.push({ kind: '邮件', id: op.operationId, title, updated,
        highlights,
        content: '邮件操作' + status + (op.outbox ? ' · 发件箱 ' + op.outbox.state : '') });
    }
    const approval = op.mailApproval;
    const progress = approval?.required?.length
      ? ' · 已审批 ' + (approval.approvedBy?.length || 0) + '/' + approval.required.length : '';
    items.push({ kind: '审批', id: op.operationId, title, updated, content: status + progress });
  }
  const db = service.store.db;
  const meetings = safeAll(db, `SELECT m.id,m.title,m.status,m.scheduled_at,m.updated,m.owner,m.participants,
      CASE WHEN n.confirmed=1 THEN substr(n.text,1,240) ELSE '' END AS minutes
    FROM meetings m LEFT JOIN meeting_minutes n ON n.meeting_id=m.id
    WHERE m.case_id=? AND m.status<>'已销毁' AND m.level<>'机密'`, caseId);
  for (const meeting of meetings) {
    if (context.role !== '管理员' && meeting.owner !== context.actor && !arrayOf(meeting.participants).includes(context.actor)) continue;
    items.push({ kind: '会议', id: meeting.id, title: meeting.title, updated: meeting.updated,
      content: [meeting.scheduled_at, meeting.status, meeting.minutes].filter(Boolean).join(' · ') });
  }
  items.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  return { id: record.id, title: record.title, total: items.length, items: items.slice(0, limit) };
}

async function searchCaseMemory(service, context, caseId, query) {
  const sources = caseMemory(service, context, caseId, query ? Infinity : 30, query);
  if (!sources || !query) return sources;
  const rows = sources.items.map(item => ({ ...item, id: item.kind + ':' + item.id,
    tags: [item.kind, ...(item.highlights || []).map(field => field.quote)] }));
  const terms = OI.extractTerms(query);
  const lexical = rows.map(item => ({
    ...item, score: OI.scoreText(terms, [...item.tags, item.title, item.content].join(' ')),
  })).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
  const ranked = await planning.rankMemories(query, rows, lexical);
  const current = caseMemory(service, context, caseId, Infinity, query);
  if (!current) return null;
  const allowed = new Map(current.items.map(item => [item.kind + ':' + item.id, item]));
  const hits = [];
  for (const row of ranked.items) {
    const item = allowed.get(row.id);
    if (item && item.content === row.content && item.title === row.title &&
        JSON.stringify(item.highlights) === JSON.stringify(row.highlights)) hits.push(item);
  }
  return { ...current, method: ranked.method, total: hits.length, items: hits.slice(0, 30) };
}

async function searchMemory(db, context, department, query, options = {}) {
  const read = () => listMemories(db, context.actor, context.role, department, todayIso(), options)
    .filter(item => !options.project || (item.scope === 'project' && item.scopeKey === options.project));
  const visible = read();
  const lexical = OA.filterMemories(visible, context.actor, context.role, department, todayIso(), { ...options, q: query });
  const ranked = await planning.rankMemories(query, visible, lexical);
  const current = new Map(read().map(item => [item.id, item.updated]));
  return { method: ranked.method, items: ranked.items.filter(item => current.get(item.id) === item.updated) };
}

/** @param {any} db @param {string} agentId */
function agentExperiences(db, agentId) {
  return safeAll(db, 'SELECT * FROM agent_experiences WHERE agent_id=? AND enabled=1 ORDER BY created DESC LIMIT 3', agentId);
}

// ---------- 会议冲突与简报 ----------
/** @param {any[]} meetings @param {string} today */
function findMeetingConflicts(meetings, today) {
  const list = (meetings || []).filter((m) => m && m.scheduledAt && !['已取消', '已归档', '已销毁'].includes(m.status))
    .map((m) => ({ title: m.title, at: Date.parse(m.scheduledAt), date: String(m.scheduledAt).slice(0, 10), time: String(m.scheduledAt).slice(11, 16) }))
    .filter((m) => Number.isFinite(m.at) && m.date >= today && m.date <= OI.addDays(today, 7));
  const conflicts = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (list[i].date !== list[j].date) continue;
      if (Math.abs(list[i].at - list[j].at) < 3600000) conflicts.push({ a: list[i].title, b: list[j].title, date: list[i].date, time: list[i].time || list[j].time });
    }
  }
  return conflicts.slice(0, 10);
}

/** @param {any} db @param {string} actor */
function unreadCounts(db, actor) {
  const notifications = Number((safeGet(db, "SELECT COUNT(*) AS n FROM comm_notifications WHERE recipient=? AND status IN ('已排队','已送达')", actor) || {}).n || 0);
  const threadUnread = Number((safeGet(db, `SELECT COUNT(*) AS n FROM comm_messages m JOIN comm_threads t ON t.id=m.thread_id
    WHERE t.status='open' AND m.author<>? AND (t.created_by=? OR t.participants LIKE ?)
    AND m.created > COALESCE((SELECT last_read FROM comm_reads r WHERE r.thread_id=t.id AND r.actor=?),'')`, actor, actor, '%"' + actor + '"%', actor) || {}).n || 0);
  const writingUnread = Number((safeGet(db, `SELECT (SELECT COUNT(*) FROM writing_messages WHERE recipient=? AND seen=0)
    + (SELECT COUNT(*) FROM writing_message_readers WHERE actor=? AND seen=0) AS total`, actor, actor) || {}).total || 0);
  return { notifications, messages: threadUnread + writingUnread };
}

/** @param {any} service @param {any} context @param {any} auth @param {string} today */
async function buildDailyBriefData(service, context, auth, today) {
  const db = service.store.db;
  const actor = String(context.actor || '');
  const role = String(context.role || '');
  const ctx = intelCenter.buildContext(service, context, auth, { today });
  const bundle = ctx.bundle;
  const alerts = OI.detectAlerts({ ...bundle, today });
  const weekEnd = OI.addDays(today, 7);
  /** @type {any[]} */
  const obligations = [];
  const seenOb = new Set();
  for (const row of bundle.obligations) {
    if (row.done || !row.due || row.due > weekEnd) continue;
    const key = `ob:${row.id}`;
    if (seenOb.has(key)) continue; seenOb.add(key);
    obligations.push({ text: `${row.kind || '履约'}「${row.title || row.series}」${row.due < today ? '已逾期 ' + OI.dayDiff(row.due, today) + ' 天' : row.due === today ? '今日到期' : '剩 ' + OI.dayDiff(today, row.due) + ' 天'}`, due: row.due, link: '#/reviewdesk' });
  }
  for (const doc of bundle.documents) {
    for (const ob of (doc.obligations || [])) {
      if (!ob.due || ob.due > weekEnd || ob.due < OI.addDays(today, -30)) continue;
      const key = `doc:${doc.id}:${ob.kind}:${ob.due}`;
      if (seenOb.has(key)) continue; seenOb.add(key);
      obligations.push({ text: `《${doc.title}》${ob.kind}（${ob.due}）${ob.due < today ? '已逾期' : '即将到期'}`, due: ob.due, link: doc.link || '#/files' });
    }
  }
  obligations.sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const rectifications = bundle.rectifications.filter((r) => ['待整改', '整改中', '待复查', '退回整改'].includes(String(r.status || '待整改')) && r.due && r.due <= OI.addDays(today, 3))
    .map((r) => ({ text: `「${r.title}」负责人 ${r.assignee || '未指定'} ${r.due < today ? '已逾期 ' + OI.dayDiff(r.due, today) + ' 天' : '截止 ' + r.due}`, due: r.due, link: '#/monitor' }));
  const unread = unreadCounts(db, actor);
  const approvals = bundle.approvals.length;
  const budgets = alerts.filter((a) => ['budget.overspend', 'budget.nearLimit', 'contract.conflict'].includes(a.rule)).map((a) => ({ text: a.title, detail: a.detail, link: '#/intel?tab=alerts' }));
  const meetingsForConflict = bundle.meetings.map((m) => ({ title: m.title, scheduledAt: safeGet(db, 'SELECT scheduled_at FROM meetings WHERE id=?', m.id)?.scheduled_at || '', status: m.status }));
  const meetingConflicts = findMeetingConflicts(meetingsForConflict, today);
  /** @type {any[]} */
  const devices = [];
  try {
    monitorCenter.prepare(db);
    const zones = monitorCenter.visibleZoneIds(db, actor, role);
    const zoneSet = new Set(zones);
    for (const cam of safeAll(db, "SELECT * FROM monitor_cameras WHERE status<>'online' LIMIT 100")) {
      if (!zoneSet.has(cam.zone_id)) continue;
      devices.push({ text: `摄像头「${cam.name}」状态 ${cam.status}`, status: cam.status, link: '#/monitor' });
    }
  } catch { /* ignore */ }
  for (const sensor of bundle.sensors) {
    if (sensor.status && sensor.status !== '正常') devices.push({ text: `传感器「${sensor.name}」${sensor.status}（${sensor.value ?? '-'}${sensor.unit || ''}）`, status: sensor.status, link: '#/monitor' });
  }
  for (const alert of alerts.filter((a) => ['sensor.trend', 'monitor.trend'].includes(a.rule)).slice(0, 3)) devices.push({ text: alert.title, status: alert.level, link: '#/intel?tab=alerts' });
  const brief = /** @type {any} */ (OA.composeDailyBrief({ date: today, actor, obligations, rectifications, unread: { ...unread, approvals }, budgets, meetingConflicts, devices }));
  brief.unread = { ...unread, approvals };
  brief.source = 'agent-center';
  return brief;
}

/** @param {any} db @param {string} actor @param {any} brief */
function saveBrief(db, actor, brief) {
  const now = new Date().toISOString();
  db.exec('SAVEPOINT replace_daily_brief');
  try {
    db.prepare('DELETE FROM agent_briefs WHERE actor=? AND date=?').run(actor, brief.date);
    const id = newId('BRF');
    db.prepare('INSERT INTO agent_briefs(id,actor,date,content,text,created) VALUES (?,?,?,?,?,?)').run(id, actor, brief.date, JSON.stringify(brief), brief.text, now);
    db.exec('RELEASE replace_daily_brief');
    return { ...brief, id, created: now };
  } catch (error) {
    db.exec('ROLLBACK TO replace_daily_brief; RELEASE replace_daily_brief');
    throw error;
  }
}

/** @param {any} service @param {any} context @param {any} auth @param {any} ErrorType @param {any} notifier @param {string} today */
async function dailyReview(service, context, auth, ErrorType, notifier, today) {
  const scan = await intelCenter.handle(service, context, auth, { action: 'scan' }, ErrorType, notifier);
  const brief = await buildDailyBriefData(service, context, auth, today);
  brief.scan = { created: scan.created, updated: scan.updated, total: scan.total };
  return saveBrief(service.store.db, context.actor, brief);
}

// ---------- 主文档与讨论 ----------
// Procurement contract facts must come from a readable contract, never a meeting hit.
function procurementSources(bundle, goal, documentId) {
  if (!/采购[^，。；\n]{0,18}(?:合同|协议)/.test(goal)) return bundle;
  const standards = new Set(bundle.standards.map(item => item.doc));
  const documents = bundle.documents.filter(doc => {
    if (!doc.body?.trim() || standards.has(doc.id) || (documentId && doc.id !== documentId)) return false;
    const heading = doc.title + '\n' + doc.body.trim().split('\n', 1)[0];
    return /采购.{0,18}(合同|协议)/.test(heading) && !/纪要|录音|会议记录|评审会|通知|模板|管理办法|转写|审查报告/.test(heading);
  });
  return {
    ...bundle, documents, meetings: [], decisions: [], obligations: [], rectifications: [],
    tasks: [], approvals: [], monitorEvents: [], sensors: [],
    standards: bundle.standards.filter(item => /采购|合同/.test(item.title)),
  };
}

const changedContract = '合同版本或访问权限已变化，请重新选取合同并生成计划。';

function contractVersion(doc) {
  return crypto.createHash('sha256').update(JSON.stringify([doc.id, doc.title, doc.hash, doc.body])).digest('hex');
}

function currentContract(service, context, pin) {
  try {
    if (!service.listDocuments(context).some(item => item.id === pin.doc && !item.deleted)) return null;
    const doc = service.getDocument(pin.doc, context);
    if (!doc?.body || doc.deleted || doc.tainted || (doc.level === '机密' && context.role !== '管理员')) return null;
    const digest = contractVersion({ id: pin.doc, title: doc.title || pin.doc, hash: doc.documentHash || '', body: doc.body.slice(0,20000) });
    if (digest !== pin.digest || service.store.db.prepare('SELECT 1 FROM office_standards WHERE doc=?').get(pin.doc)) return null;
    return { title: doc.title, doc: pin.doc, digest, link: '#/files?id=' + encodeURIComponent(pin.doc) };
  } catch { return null; }
}

function contractContext(service, context, auth, today, pin) {
  const ctx = intelCenter.buildContext(service, context, auth, { today, documentId: pin?.doc });
  ctx.bundle = procurementSources(ctx.bundle, '采购合同', pin?.doc);
  if (pin) {
    const doc = ctx.bundle.documents[0];
    if (!doc || contractVersion(doc) !== pin.digest) throw new Error(changedContract);
  }
  return ctx;
}

const missingContract = '未找到可读取的采购合同正文，请补充合同后重新审查。';

/** @param {any} bundle @param {string} subject @param {string} [docId] */
function pickPrimaryDoc(bundle, subject, docId) {
  if (docId) {
    const hit = (bundle.documents || []).find((/** @type {any} */ d) => d.id === docId);
    if (hit && hit.body) return hit;
  }
  const standardIds = new Set((bundle.standards || []).map((/** @type {any} */ s) => s.doc));
  const terms = OI.extractTerms(subject || '');
  const docs = (bundle.documents || []).filter((/** @type {any} */ d) => d.body && !standardIds.has(d.id));
  if (!docs.length) return null;
  const ranked = docs.map((/** @type {any} */ d) => ({ d, score: OI.scoreText(terms, `${d.title} ${String(d.body).slice(0, 6000)}`) })).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
  return ranked[0].score > 0 ? ranked[0].d : docs[0];
}

/** @param {any} bundle */
function sourceTextOf(bundle) {
  const parts = [];
  for (const d of (bundle.documents || [])) parts.push(d.title || '', d.body || '');
  for (const s of (bundle.standards || [])) parts.push(s.title || '', s.body || '');
  for (const m of (bundle.meetings || [])) { parts.push(m.title || '', m.agenda || ''); for (const d of (m.decisions || [])) parts.push(d.text || '', d.quote || ''); for (const t of (m.tasks || [])) parts.push(t.title || '', t.quote || ''); for (const tr of (m.transcript || [])) parts.push(tr.text || ''); }
  for (const d of (bundle.decisions || [])) parts.push(d.title || '', d.background || '', d.decision || '');
  for (const o of (bundle.obligations || [])) parts.push(o.title || '', o.quote || '');
  for (const r of (bundle.rectifications || [])) parts.push(r.title || '', r.eventTitle || '');
  for (const e of (bundle.monitorEvents || [])) parts.push(e.title || '', e.description || '');
  return parts.join('\n').slice(0, 120000);
}

/**
 * 多智能体讨论：专业角色独立意见 + 反向审查质疑 + 综合建议。
 * @param {any} service @param {any} context @param {any} auth @param {string} subject @param {{documentId?:string, participants?:string[], today?:string}} [options]
 */
async function runDiscussion(service, context, auth, subject, options = {}) {
  const today = options.today || todayIso();
  const ctx = options.reviewContext || intelCenter.buildContext(service, context, auth, { today });
  const bundle = procurementSources(ctx.bundle, subject, options.documentId);
  const doc = pickPrimaryDoc(bundle, subject, options.documentId || '');
  /** @type {any[]} */
  const opinions = [];
  const sourceText = sourceTextOf(bundle);
  if (doc) {
    const answer = await OI.answerQuestion(subject || doc.title, { ...bundle, documents: bundle.documents.map((/** @type {any} */ d) => d.id === doc.id ? { ...d, body: doc.body } : d) }, { agents: true, preferences: bundle.preferences, withRelations: false });
    const agents = (answer.agents && answer.agents.agents) || [];
    if (bundle !== ctx.bundle && !agents.some(agent => agent.role === '财务' && agent.findings.length)) {
      agents.push({ role: '财务', findings: OI.localRoleFindings(doc.body, '财务') });
    }
    /** @type {Record<string, string>} */
    const roleMap = { 法务: 'legal', 财务: 'finance', 合规: 'security', 信息安全: 'security' };
    for (const agent of agents) {
      if (!['法务', '财务', '合规', '信息安全'].includes(agent.role)) continue;
      for (const finding of (agent.findings || []).slice(0, 6)) {
        opinions.push({
          agentId: roleMap[agent.role] || 'review', role: agent.role,
          agentName: agent.role === '合规' ? '合规智能体（安全）' : agent.role === '信息安全' ? '安全智能体' : (OA.agentById(roleMap[agent.role])?.name || agent.role + '智能体'),
          risk: finding.risk || '中', claim: finding.issue || finding.rule || '', quote: finding.quote || '', line: finding.line || 0,
          suggestion: String(finding.replacement || finding.basis || '请结合原文与制度要求补充控制措施').slice(0, 140),
          uncertainties: finding.risk === '待核实' ? ['需补充原文依据'] : [],
        });
      }
    }
    // 采购智能体：报价/比价材料核验
    const terms = OI.extractTerms(subject || doc.title);
    const quoteDocs = bundle.documents.filter((/** @type {any} */ d) => d.id !== doc.id && /报价|比价|询价|供应商|报价单/.test(`${d.title} ${String(d.body).slice(0, 300)}`) && OI.scoreText(terms, `${d.title} ${String(d.body).slice(0, 1000)}`) >= 0);
    if (!quoteDocs.length) {
      opinions.push({ agentId: 'procurement', role: '采购', agentName: '采购智能体', risk: '中', claim: '当前可访问材料中未见同类产品报价/比价材料，建议补充以核对价格公允性', quote: '', line: 0, suggestion: '补充至少两家同类供应商报价对比表或说明单一来源理由', uncertainties: ['报价材料可能在未上传/无权访问范围'], requiresEvidence: false });
    } else {
      const first = quoteDocs[0];
      const line = String(first.body || '').split('\n').find((/** @type {string} */ l) => /报价|合计|金额|总价/.test(l)) || String(first.title || '');
      opinions.push({ agentId: 'procurement', role: '采购', agentName: '采购智能体', risk: '低', claim: `已检到 ${quoteDocs.length} 份报价/比价相关材料：${quoteDocs.slice(0, 3).map((/** @type {any} */ d) => d.title).join('、')}`, quote: line.slice(0, 100), line: 0, suggestion: '核对报价口径、税率与交付范围是否一致', uncertainties: [] });
    }
    // 安全/合规：敏感信息与审批权限
    const body = String(doc.body || '');
    let sensitiveCount = 0;
    for (const pattern of SENSITIVE_PATTERNS) { const matches = body.match(pattern); if (matches) sensitiveCount += matches.length; }
    if (sensitiveCount > 0) {
      const label = ['联系电话', '手机号', '身份证号', '银行卡号', '联系方式'].find((k) => body.includes(k)) || '';
      opinions.push({ agentId: 'security', role: '安全', agentName: '安全智能体', risk: '高', claim: `合同/附件正文包含疑似未脱敏个人信息 ${sensitiveCount} 处，需脱敏并限制访问`, quote: label, line: label ? OI.lineAt(body, body.indexOf(label)) : 1, suggestion: '对个人信息脱敏或移入受控附件，按最小范围授权访问', uncertainties: [] });
    }
    const fields = doc.fields || [];
    const totalField = fields.find((/** @type {any} */ f) => f.key === 'total');
    if (totalField && !/审批|批准|签批/.test(body)) {
      opinions.push({ agentId: 'security', role: '合规', agentName: '合规智能体（安全）', risk: '中', claim: '合同/采购材料未见审批权限或审批依据表述，需核对采购审批权限与流程', quote: totalField.quote || `${totalField.label}：${totalField.raw}`, line: totalField.line || 0, suggestion: '补充采购审批单或说明审批权限与依据', uncertainties: ['可能审批记录存在于未上传材料'] });
    }
  } else if (bundle === ctx.bundle) {
    // 没有可读文档时基于证据链回答给出意见
    const answer = await OI.answerQuestion(subject || '当前业务风险', bundle, { preferences: bundle.preferences, withRelations: false });
    for (const inf of (answer.inferences || []).slice(0, 5)) {
      opinions.push({ agentId: 'review', role: '审查', agentName: '审查智能体', risk: '中', claim: inf.text || inf.rule || '', quote: (answer.facts[0] && answer.facts[0].quote) || (answer.policies[0] && answer.policies[0].quote) || '', line: 0, suggestion: '请补充可读文档后再进行多专业讨论', uncertainties: (answer.toVerify || []).map((v) => v.text) });
    }
  }
  const verified = OA.crossVerify(opinions, sourceText, { today });
  const synthesis = OA.synthesizeDiscussion(opinions, verified);
  if (!doc && bundle !== ctx.bundle) {
    synthesis.recommendation = '暂缓，待补充采购合同';
    synthesis.confidence = 0;
    synthesis.summary = missingContract;
    synthesis.conditions = [missingContract];
  }
  const result = {
    subject: subject || (doc && doc.title) || '业务风险讨论',
    document: doc ? { id: doc.id, title: doc.title, link: doc.link || '#/files?id=' + encodeURIComponent(doc.id) } : null,
    opinions: verified.items.map((o, index) => ({
      id: 'OP' + (index + 1), agentId: o.agentId, agentName: o.agentName, role: o.role, risk: o.risk, claim: o.claim,
      quote: o.quote || '', line: o.line || 0, suggestion: o.suggestion || '', uncertainties: o.uncertainties || [],
      verification: o.verification,
    })),
    participants: [...new Set(verified.items.map((o) => o.agentId))].concat(['redteam', 'decision']).filter((v, i, arr) => arr.indexOf(v) === i),
    redteam: { agentId: 'redteam', name: '反向审查智能体', summary: `对 ${verified.items.length} 条意见逐条反向核验：已证实 ${verified.counts.已证实 || 0} · 已缓解 ${verified.counts.已缓解 || 0} · 已核实 ${verified.counts.已核实 || 0} · 待核实 ${verified.counts.待核实 || 0}` },
    synthesis, verification: verified.counts, method: '本地规则推理（不调用外部模型）', generatedAt: new Date().toISOString(),
  };
  return result;
}

// ---------- 技能执行器 ----------
/** @param {any} service @param {any} context @param {any} auth @param {string} skill @param {any} agent @param {string} goal @param {any} ctx @param {any} [options] */
async function executeSkill(service, context, auth, skill, agent, goal, ctx, options = {}) {
  const db = service.store.db;
  const contractSkill = ['draft.generate', 'legal.review', 'review.multi', 'finance.check', 'contract.obligation', 'knowledge.search'].includes(skill);
  const bundle = contractSkill ? procurementSources(ctx.bundle, goal, options.documentId) : ctx.bundle;
  if (bundle !== ctx.bundle && !bundle.documents.length && skill !== 'knowledge.search') {
    return { summary: missingContract, text: missingContract, missingContract: true,
      evidence: [], policies: [], inferences: [], uncertainties: [missingContract], items: [] };
  }
  const today = options.today || todayIso();
  const prefs = bundle.preferences || {};
  const memories = options.memories || [];
  const experiences = options.documentId ? [] : agentExperiences(db, agent.id);
  const q = String(goal || '').trim();
  const query = bundle === ctx.bundle ? q : '采购合同金额、预算、付款条件、履约风险与制度依据';
  const answer = () => OI.answerQuestion(query || '请汇总当前业务与风险情况', bundle, { preferences: prefs, withRelations: false });
  const mapEvidence = (/** @type {any[]} */ facts) => (facts || []).slice(0, 5).map((f) => ({ tier: f.tier || '原文事实', title: f.title || '', quote: String(f.quote || '').slice(0, 180), locator: f.locator || '', source: f.source || null, link: (f.source && f.source.link) || '' }));
  const mapPolicies = (/** @type {any[]} */ policies) => (policies || []).slice(0, 5).map((p) => ({ title: p.title || '', revision: p.revision || 1, effective: p.effective || '', expires: p.expires || '', quote: String(p.quote || '').slice(0, 180), locator: p.locator || '' }));
  const doc = pickPrimaryDoc(bundle, q, options.documentId || '');
  const refs = () => (bundle.documents || []).filter((/** @type {any} */ d) => doc && d.id !== doc.id && d.body && !(bundle.standards || []).some((/** @type {any} */ s) => s.doc === d.id)).slice(0, 2).map((/** @type {any} */ d) => ({ title: d.title, body: String(d.body).slice(0, 5000) }));
  const meetingsRaw = safeAll(db, 'SELECT * FROM meetings ORDER BY COALESCE(scheduled_at, created) DESC LIMIT 120');
  const conflictMeetings = meetingsRaw.filter((/** @type {any} */ m) => m.status !== '已销毁' && (context.role === '管理员' || m.owner === context.actor || arrayOf(m.participants).includes(context.actor))).map((/** @type {any} */ m) => ({ title: m.title, scheduledAt: m.scheduled_at, status: m.status, date: String(m.scheduled_at || '').slice(0, 10), time: String(m.scheduled_at || '').slice(11, 16) }));

  /** @type {any} */
  let result = {};
  if (skill === 'plan.decompose') {
    const plan = OA.planGoal(q || '通用业务处理');
    result = { summary: `已按目标拆解 ${plan.steps.length} 个步骤（模板：${plan.templateName}）`, text: `目标：${q || '通用业务处理'}（模板：${plan.templateName}）\n${plan.steps.map((s) => `${s.seq}. [${s.stage}] ${s.title} → ${s.agentId} / ${s.skill}（${s.levelRequired} · 风险 ${s.risk}${s.requiresApproval ? ' · 需审批' : ''}）`).join('\n')}\n${plan.note}`, evidence: [], policies: [], inferences: [], uncertainties: [], items: plan.steps };
  } else if (skill === 'context.collect') {
    const mods = Object.entries(ctx.modalities || {}).map(([k, v]) => `${k} ${v}`).join('、') || '无';
    result = { summary: `已收集当前账号可访问的业务上下文（${ctx.counts.documents} 份文档、${ctx.counts.standards} 份制度、${ctx.counts.meetings} 场会议、${ctx.counts.decisions} 项决策等）`, text: `业务上下文统计：文档 ${ctx.counts.documents} · 制度 ${ctx.counts.standards} · 会议 ${ctx.counts.meetings} · 决策事项 ${ctx.counts.decisions} · 履约 ${ctx.counts.obligations} · 整改 ${ctx.counts.rectifications} · 监控事件 ${ctx.counts.monitorEvents} · 传感器 ${ctx.counts.sensors} · 任务 ${ctx.counts.tasks} · 待审批 ${ctx.counts.approvals}。\n可读多模态：${mods}。`, evidence: [], policies: [], inferences: [], uncertainties: [] };
  } else if (skill === 'evidence.ask') {
    const ans = await answer();
    result = { summary: ans.summary, text: `${ans.summary}\n${ans.facts.slice(0, 4).map((f) => `- [${f.tier}] ${f.title}${f.locator ? '（' + f.locator + '）' : ''}：${String(f.quote || f.text).slice(0, 100)}`).join('\n')}`, evidence: mapEvidence(ans.facts), policies: mapPolicies(ans.policies), inferences: ans.inferences, uncertainties: ans.toVerify.map((v) => v.text) };
  } else if (skill === 'draft.generate') {
    const ans = await answer();
    if (options.documentId && doc) {
      const seen = new Set();
      ans.facts = ans.facts.filter(fact => {
        const quote = String(fact.quote || fact.text || '').trim();
        if (!quote || quote === doc.title || !doc.body.includes(quote)) return false;
        const key = quote.replace(/[。；;]+$/, '');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    const memLines = memories.length ? `\n\n七、参考授权记忆\n${memories.map((m) => `- [${m.scopeLabel || m.scope}] ${m.title}：${String(m.content).slice(0, 120)}`).join('\n')}` : '';
    const expLines = experiences.length ? `\n\n八、已审核经验\n${experiences.map((e) => `- ${String(e.content).slice(0, 140)}`).join('\n')}` : '';
    const text = `【${q || '业务材料'} · 草稿】\n一、背景与目标\n${q || '未填写目标'}。\n\n二、关键事实\n${ans.facts.slice(0, 5).map((f) => `- ${f.title}${f.locator ? '（' + f.locator + '）' : ''}：${String(f.quote || f.text).slice(0, 120)}`).join('\n') || '- （暂无直接原文）'}\n\n三、制度依据\n${ans.policies.slice(0, 5).map((p) => `- 《${p.title}》v${p.revision || 1}${p.effective ? '（生效 ' + p.effective + '）' : ''}：${String(p.quote || '').slice(0, 100)}`).join('\n') || '- （未检索到可访问制度）'}\n\n四、风险与推断\n${ans.inferences.slice(0, 5).map((i) => `- ${i.text}`).join('\n') || '- 暂无规则推断'}\n\n五、待核实事项\n${ans.toVerify.slice(0, 4).map((v) => `- ${v.text}`).join('\n') || '- 暂无'}\n\n六、说明\n本内容为本地规则生成的草稿，需人工确认后方可使用；不调用外部模型，不自动正式发布。${memLines}${expLines}`;
    result = { summary: `已生成「${q || '业务材料'}」草稿（${ans.facts.length} 条原文/制度依据，${ans.toVerify.length} 项待核实）`, text, evidence: mapEvidence(ans.facts), policies: mapPolicies(ans.policies), inferences: ans.inferences, uncertainties: ans.toVerify.map((v) => v.text), memoriesUsed: memories.map((m) => m.id), experiences: experiences.map((e) => e.content) };
  } else if (skill === 'format.check') {
    const ans = await answer();
    const checks = [
      { name: '标题/主题明确', pass: q.length >= 2, detail: q || '缺少标题或主题' },
      { name: '引用原文依据', pass: ans.facts.length > 0, detail: `${ans.facts.length} 条` },
      { name: '引用制度依据', pass: ans.policies.length > 0, detail: `${ans.policies.length} 条` },
      { name: '标注待核实事项', pass: ans.toVerify.length > 0 || ans.needsInfo, detail: `${ans.toVerify.length} 条` },
      { name: '含落款/日期提醒', pass: true, detail: '正式发文前请补充落款单位与日期' },
    ];
    const passed = checks.filter((c) => c.pass).length;
    result = { summary: `公文要素检查：通过 ${passed}/${checks.length} 项${passed < checks.length ? '，存在需补充要素' : ''}`, text: checks.map((c) => `- [${c.pass ? '通过' : '待补充'}] ${c.name}：${c.detail}`).join('\n'), items: checks, evidence: mapEvidence(ans.facts), policies: mapPolicies(ans.policies), inferences: [], uncertainties: checks.filter((c) => !c.pass).map((c) => `公文要素缺失：${c.name}`) };
  } else if (skill === 'legal.review' || skill === 'review.multi') {
    if (!doc) {
      result = { summary: '未找到可直接审查的文档正文，请指定文档或上传合同材料', text: '当前账号可访问范围内没有包含正文的文档可供条款审查。', evidence: [], policies: [], inferences: [], uncertainties: ['缺少可审查的文档正文'], items: [] };
    } else {
      const roleList = skill === 'legal.review' ? ['法务'] : ['法务', '财务', '合规', '信息安全'];
      const analysis = await OI.analyzeAgents(doc.body, roleList, refs(), { title: doc.title, stance: prefs.reviewStance });
      const flat = analysis.agents.flatMap((a) => a.findings.map((f) => ({ ...f, role: a.role }))).slice(0, 10);
      const lines = flat.map((f, i) => `${i + 1}. [${f.role} · ${f.risk}] ${f.issue}${f.quote ? '（原文：' + String(f.quote).slice(0, 50) + (f.line ? '，第 ' + f.line + ' 行' : '') + '）' : ''}`);
      result = {
        summary: `${skill === 'legal.review' ? '法务审查' : '多专业会审'}《${doc.title}》：发现 ${flat.length} 项问题（${analysis.agents.map((a) => a.role + ' ' + a.findings.length).join(' / ')}）`,
        text: `审查对象：《${doc.title}》\n${analysis.agents.map((a) => `- ${a.role}：${a.summary}`).join('\n')}\n问题清单：\n${lines.join('\n') || '未发现明确问题'}${analysis.disputes.length ? '\n争议：' + analysis.disputes.map((d) => d.summary).join('；') : ''}\n以上为本地规则推断，需人工复核。`,
        evidence: flat.filter((f) => f.quote).slice(0, 5).map((f) => ({ tier: '模型推断', title: doc.title, quote: String(f.quote).slice(0, 160), locator: f.line ? '第 ' + f.line + ' 行' : '', link: doc.link })),
        policies: [], inferences: flat.slice(0, 5).map((f) => ({ rule: f.rule || 'review', text: f.issue || '', basis: [String(f.quote || '').slice(0, 60) || '本地审查规则'], quote: f.quote || '', risk: f.risk })), uncertainties: analysis.disputes.length ? ['存在跨专业争议，需人工裁决'] : [], disputes: analysis.disputes || [], items: flat.map((f) => ({ role: f.role, risk: f.risk, issue: f.issue, quote: f.quote, line: f.line })),
      };
    }
  } else if (skill === 'contract.obligation') {
    const items = [];
    for (const row of bundle.obligations.filter((/** @type {any} */ o) => !o.done)) items.push({ text: `履约事项「${row.title || row.series}」${row.kind} 截止 ${row.due}（${row.due < today ? '已逾期' : '剩 ' + OI.dayDiff(today, row.due) + ' 天'}）`, due: row.due, quote: row.quote || '', link: '#/reviewdesk' });
    for (const d of bundle.documents) for (const ob of (d.obligations || [])) if (ob.due) items.push({ text: `《${d.title}》${ob.kind} 截止 ${ob.due}（${ob.due < today ? '已逾期' : '剩 ' + OI.dayDiff(today, ob.due) + ' 天'}）`, due: ob.due, quote: ob.quote || '', link: d.link });
    items.sort((a, b) => String(a.due).localeCompare(String(b.due)));
    const upcoming = items.filter((i) => String(i.due) <= OI.addDays(today, 30));
    result = { summary: `共抽取 ${items.length} 项履约/到期节点，其中 30 天内到期或逾期 ${upcoming.length} 项`, text: (upcoming.length ? upcoming : items).slice(0, 8).map((i) => `- ${i.text}`).join('\n') || '未发现可提取的履约或到期节点。', evidence: upcoming.filter((i) => i.quote).slice(0, 4).map((i) => ({ tier: '原文事实', title: i.text, quote: i.quote, link: i.link })), policies: [], inferences: [], uncertainties: [], items };
  } else if (skill === 'finance.check') {
    const ans = await answer();
    const budgetDocs = bundle.documents.filter((/** @type {any} */ d) => (d.fields || []).some((/** @type {any} */ f) => f.key === 'budgetAmount'));
    const lines = [];
    for (const d of budgetDocs) {
      const f = (/** @type {string} */ key) => (d.fields || []).find((/** @type {any} */ x) => x.key === key);
      const b = f('budgetAmount'); const t = f('total') || f('amount'); const p = f('paidAmount');
      if (!b) continue;
      const bv = Number(b.parsed); const used = Math.max(Number(t && t.parsed) || 0, Number(p && p.parsed) || 0);
      if (Number.isFinite(bv) && bv > 0 && used > 0) lines.push({ doc: d.title, text: `《${d.title}》预算 ${bv} 元，合同/支付 ${used} 元，${used > bv ? '超预算 ' + (used - bv) + ' 元（' + Math.round(((used - bv) / bv) * 100) + '%）' : '占预算 ' + Math.round((used / bv) * 100) + '%'}`, quote: b.quote || '' });
    }
    const overInf = (ans.inferences || []).filter((i) => /^budget\./.test(i.rule || ''));
    result = { summary: lines.length ? `核对 ${lines.length} 份含预算文档：${lines.filter((l) => /超预算/.test(l.text)).length} 份超预算，${lines.filter((l) => /占预算/.test(l.text)).length} 份未超预算` : '未找到含预算金额的可访问文档，无法完成预算核对', text: lines.map((l) => `- ${l.text}`).join('\n') || '未找到预算字段，请提供预算文件。', evidence: [...lines.map((l) => ({ tier: '原文事实', title: l.doc, quote: l.quote })), ...mapEvidence(ans.facts.filter((f) => /预算|金额/.test(f.text)).slice(0, 2))], policies: mapPolicies(ans.policies), inferences: overInf, uncertainties: lines.length ? (lines.some((l) => /超预算/.test(l.text)) ? ['超预算是否已履行预算调整审批需核实'] : []) : ['缺少预算金额文档'] };
  } else if (skill === 'finance.compare') {
    const docs = bundle.documents.filter((/** @type {any} */ d) => /报价|比价|询价|供应商|报价单/.test(`${d.title} ${String(d.body).slice(0, 300)}`));
    const rows = docs.map((/** @type {any} */ d) => {
      const total = (d.fields || []).find((/** @type {any} */ f) => f.key === 'total' || f.key === 'amount');
      return { title: d.title, amount: total ? Number(total.parsed) : null, quote: total ? total.quote : '' };
    });
    if (rows.length < 2) {
      result = { summary: `仅检到 ${rows.length} 份报价/比价材料，建议补充同类产品报价对比`, text: `当前可访问材料中报价/比价类文档 ${rows.length} 份${rows.length ? '：' + rows.map((r) => r.title).join('、') : ''}。建议补充至少两家同类供应商报价对比表或说明单一来源理由。`, evidence: rows.filter((r) => r.quote).map((r) => ({ tier: '原文事实', title: r.title, quote: r.quote, link: '#/files' })), policies: [], inferences: [], uncertainties: ['可能存在未上传或无权访问的报价材料'], items: rows };
    } else {
      const sorted = rows.slice().sort((a, b) => (a.amount === null ? Infinity : a.amount) - (b.amount === null ? Infinity : b.amount));
      result = { summary: `已对比 ${rows.length} 份报价材料，最低金额：${sorted[0].title}${sorted[0].amount !== null ? '（' + sorted[0].amount + ' 元）' : ''}`, text: sorted.map((r) => `- ${r.title}：${r.amount === null ? '未提取到金额' : r.amount + ' 元'}`).join('\n') + '\n请核对报价口径、税率与交付范围是否一致。', evidence: rows.filter((r) => r.quote).slice(0, 4).map((r) => ({ tier: '原文事实', title: r.title, quote: r.quote })), policies: [], inferences: [], uncertainties: rows.some((r) => r.amount === null) ? ['部分报价未提取到金额'] : [], items: rows };
    }
  } else if (skill === 'discussion.run') {
    const discussion = await runDiscussion(service, context, auth, q || (doc && doc.title) || '业务风险讨论', { documentId: options.documentId || '', today, reviewContext: ctx });
    result = {
      summary: `多智能体讨论完成：${discussion.opinions.length} 条意见（${discussion.redteam.summary}）；综合建议：${discussion.synthesis.recommendation}`,
      text: `${discussion.synthesis.summary}\n\n各智能体意见：\n${discussion.opinions.map((o) => `- [${o.agentName} · ${o.risk}] ${o.claim}${o.quote ? '（原文：' + String(o.quote).slice(0, 50) + '）' : ''} → 反向核验：${o.verification.status}${o.verification.mitigated ? '（存在缓解性材料）' : ''}`).join('\n')}\n\n控制条件：\n${discussion.synthesis.conditions.map((c) => `- ${c}`).join('\n') || '- 无'}\n（本地规则综合，需人工确认，不构成正式决定）`,
      evidence: discussion.opinions.filter((o) => o.quote).slice(0, 5).map((o) => ({ tier: '模型推断', title: o.agentName, quote: String(o.quote).slice(0, 160), locator: o.line ? '第 ' + o.line + ' 行' : '', link: discussion.document ? discussion.document.link : '' })),
      policies: [], inferences: [], uncertainties: discussion.opinions.filter((o) => o.verification.status === '待核实').map((o) => `${o.agentName}意见待核实：${String(o.claim).slice(0, 60)}`),
      disputes: discussion.synthesis.disputes.map((d) => ({ dimension: d.role || d.agentName || '', risk: d.risk, status: d.verification && d.verification.status })),
      discussion: { subject: discussion.subject, document: discussion.document, opinionCount: discussion.opinions.length, verification: discussion.verification, recommendation: discussion.synthesis.recommendation, confidence: discussion.synthesis.confidence, opinions: discussion.opinions.map((o) => ({ id: o.id, role: o.role, verification: { status: o.verification.status, quoteExists: o.verification.quoteExists, counterQuestion: o.verification.counterQuestion }, agentName: o.agentName, risk: o.risk, claim: o.claim, quote: o.quote, status: o.verification.status, mitigated: o.verification.mitigated })) },
      items: discussion.opinions.map((o) => ({ agent: o.agentName, risk: o.risk, claim: o.claim, status: o.verification.status })),
    };
  } else if (skill === 'evidence.verify') {
    const ans = await answer();
    const check = OI.verifyCitations(ans, bundle);
    result = { summary: `引用核验：${check.correct}/${check.total} 条引用可在可访问材料中定位`, text: check.total ? `共核验 ${check.total} 条引用，可定位 ${check.correct} 条${check.wrong.length ? '；无法定位：' + check.wrong.map((w) => w.quote).join('；') : ''}` : '没有可核验的引用原文。', evidence: mapEvidence(ans.facts), policies: mapPolicies(ans.policies), inferences: [], uncertainties: check.wrong.map((w) => '引用无法定位：' + w.quote), items: [{ name: '引用可定位', pass: check.wrong.length === 0, detail: `${check.correct}/${check.total}` }] };
  } else if (skill === 'knowledge.search' || skill === 'policy.explain') {
    const ans = await answer();
    const policies = mapPolicies(ans.policies);
    const lines = policies.length ? policies.map((p) => `- 《${p.title}》v${p.revision}${p.effective ? '（生效 ' + p.effective + '）' : ''}${p.locator ? ' ' + p.locator : ''}：${p.quote}`) : ['- 未检索到可访问的制度依据'];
    result = { summary: policies.length ? `检索到 ${policies.length} 条制度依据（${[...new Set(policies.map((p) => p.title))].slice(0, 3).join('、')}）` : '未检索到可访问的制度依据', text: `制度依据：\n${lines.join('\n')}\n\n相关原文事实 ${ans.facts.length} 条。${ans.followUps.length ? '\n建议补充：' + ans.followUps.join('；') : ''}`, evidence: mapEvidence(ans.facts), policies, inferences: skill === 'policy.explain' ? ans.inferences.slice(0, 3) : [], uncertainties: ans.toVerify.map((v) => v.text) };
  } else if (skill === 'decision.compare') {
    const decisions = bundle.decisions.filter((/** @type {any} */ d) => (d.options || []).length >= 1);
    const terms = OI.extractTerms(q);
    const rankedDecisions = decisions.map((/** @type {any} */ d) => ({ d, score: OI.scoreText(terms, `${d.title} ${d.background}`) })).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    const pick = rankedDecisions[0] ? rankedDecisions[0].d : null;
    if (!pick) {
      result = { summary: '未找到包含方案的决策事项，无法进行方案对比', text: '当前账号可访问的决策事项中没有可对比的方案选项。', evidence: [], policies: [], inferences: [], uncertainties: ['缺少决策事项或方案数据'] };
    } else {
      const cmp = OD.compareOptions(pick.options || []);
      const rows = (cmp.rows || []).map((r) => ({ id: r.id, name: r.name || '', rank: r.rank, score: r.score }));
      const lines = rows.map((r) => `${r.rank}. ${r.name || r.id}（综合得分 ${Math.round(r.score)}）`);
      result = { summary: `决策事项「${pick.title}」方案对比：共 ${rows.length} 个方案，最优方案 ${rows[0] ? rows[0].name : '未知'}`, text: `决策事项「${pick.title}」（状态 ${pick.status}）方案对比：\n${lines.join('\n')}\n方案对比仅基于台账登记的成本/收益/风险/合规/周期，不自动形成决定。`, evidence: [{ tier: '原文事实', title: pick.title, quote: String(pick.background || pick.title).slice(0, 120), link: pick.link }], policies: [], inferences: [], uncertainties: ['方案数据来自决策台账，需核实数据来源与最新版本'], items: rows };
    }
  } else if (skill === 'decision.analyze') {
    const ans = await answer();
    result = { summary: `决策建议草稿：${ans.summary.split('\n')[0]}`, text: `决策建议草稿（不构成正式决定）：\n${ans.summary}\n\n推断与建议：\n${ans.inferences.map((i) => `- ${i.text}`).join('\n') || '- 暂无规则推断'}\n\n待核实：\n${ans.toVerify.map((v) => `- ${v.text}`).join('\n') || '- 无'}\n\n请在「决策支持」中由有权限人员确认后再形成正式决定。`, evidence: mapEvidence(ans.facts), policies: mapPolicies(ans.policies), inferences: ans.inferences, uncertainties: ans.toVerify.map((v) => v.text) };
  } else if (skill === 'risk.quantify' || skill === 'alert.collate') {
    const alerts = OI.detectAlerts({ ...bundle, today });
    /** @type {Record<string, number>} */
    const by = { 高: 0, 中: 0, 低: 0 };
    for (const a of alerts) by[String(a.level)] = (by[String(a.level)] || 0) + 1;
    const lines = alerts.slice(0, 8).map((a, i) => `${i + 1}. [${a.level}] ${a.title}（${a.rule}）`).join('\n');
    result = { summary: `主动风险汇总：共 ${alerts.length} 项（高 ${by.高} / 中 ${by.中} / 低 ${by.低}）`, text: alerts.length ? `按等级与规则汇总：\n${lines}${alerts.length > 8 ? `\n… 其余 ${alerts.length - 8} 项` : ''}` : '当前账号可访问范围内未发现主动风险。', evidence: alerts.slice(0, 4).flatMap((a) => (a.evidence || []).slice(0, 1)).map((e) => ({ tier: e.tier || '原文事实', title: e.title || '', quote: String(e.quote || '').slice(0, 160), link: e.link || '' })), policies: [], inferences: [], uncertainties: [], items: alerts.slice(0, 10).map((a) => ({ level: a.level, title: a.title, rule: a.rule })) };
  } else if (skill === 'task.track') {
    const openTasks = bundle.tasks.filter((/** @type {any} */ t) => t.due && ['待执行', '进行中', '待办', '待复核', '已退回'].includes(String(t.status)));
    const overdue = openTasks.filter((/** @type {any} */ t) => t.due < today);
    const dueSoon = openTasks.filter((/** @type {any} */ t) => t.due >= today && t.due <= OI.addDays(today, 3));
    const lines = [...overdue, ...dueSoon].slice(0, 8).map((t) => `- ${t.title}（${t.source === 'meeting' ? '会议督办' : '决策任务'}，${t.assignee || '未指定'}，截止 ${t.due}${t.due < today ? '，已逾期' : ''}）`);
    result = { summary: `任务跟踪：未完成任务 ${openTasks.length} 项，其中逾期 ${overdue.length} 项、3 日内到期 ${dueSoon.length} 项`, text: lines.join('\n') || '当前无逾期或临期任务。', evidence: [], policies: [], inferences: [], uncertainties: [], items: [...overdue, ...dueSoon].slice(0, 10).map((t) => ({ id: t.id, title: t.title, due: t.due, assignee: t.assignee, overdue: t.due < today })) };
  } else if (skill === 'meeting.summary' || skill === 'decision.extract') {
    const terms = OI.extractTerms(q);
    const ranked = (bundle.meetings || []).map((/** @type {any} */ m) => ({ m, score: OI.scoreText(terms, `${m.title} ${m.agenda} ${m.minutesText}`) })).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    const hits = ranked.filter((x) => x.score > 0).slice(0, 2);
    const list = hits.length ? hits : ranked.slice(0, 1);
    if (!list.length) {
      result = { summary: '当前账号可见范围内没有已确认会议记录', text: '未找到可访问的会议纪要；会议仅发起人/参会人/管理员可见。', evidence: [], policies: [], inferences: [], uncertainties: ['缺少可见会议记录'] };
    } else {
      const lines = [];
      const evidence = [];
      for (const { m } of list) {
        lines.push(`会议「${m.title}」（${m.date}，状态 ${m.status}）`);
        for (const d of (m.decisions || []).slice(0, 5)) { lines.push(`- 决议：${d.text}`); evidence.push({ tier: '原文事实', title: m.title, quote: String(d.quote || d.text).slice(0, 160), link: '#/meetings?id=' + encodeURIComponent(m.id) }); }
        for (const t of (m.tasks || []).filter((/** @type {any} */ t) => !['已完成', '已取消'].includes(t.status)).slice(0, 5)) lines.push(`- 督办：${t.title}（${t.assignee || '未指定'}，截止 ${t.due || '未设定'}，${t.status}）`);
        if (!(m.decisions || []).length) lines.push('- 暂无已确认决议');
      }
      result = { summary: `已汇总 ${list.length} 场会议的 ${list.reduce((sum, x) => sum + (x.m.decisions || []).length, 0)} 项决议与 ${list.reduce((sum, x) => sum + (x.tasks || []).length, 0)} 项督办任务`, text: lines.join('\n'), evidence, policies: [], inferences: [], uncertainties: [] };
    }
  } else if (skill === 'meeting.notice') {
    const terms = OI.extractTerms(q);
    const visible = bundle.meetings || [];
    const creating = /安排|筹备|新建|下周|下星期/.test(q);
    const meeting = creating ? null : visible.map(m => ({ m, score: OI.scoreText(terms, `${m.title} ${m.agenda}`) }))
      .filter(item => item.score > 0).sort((a, b) => b.score - a.score)[0]?.m;
    const conflicts = findMeetingConflicts(visible.map(m => ({
      title: m.title, status: m.status, scheduledAt: safeGet(db, 'SELECT scheduled_at FROM meetings WHERE id=?', m.id)?.scheduled_at,
    })), today);
    const notice = meeting
      ? `关于召开「${meeting.title}」的通知（草稿）\n时间：${meeting.date || '[待确认]'} ${safeGet(db, 'SELECT scheduled_at FROM meetings WHERE id=?', meeting.id)?.scheduled_at ? String(safeGet(db, 'SELECT scheduled_at FROM meetings WHERE id=?', meeting.id).scheduled_at).slice(11, 16) : '[待确认]'}\n地点：${safeGet(db, 'SELECT location FROM meetings WHERE id=?', meeting.id)?.location || '[待确认]'}\n议题：${meeting.agenda || '[待确认]'}\n请各参会人提前准备相关材料。\n（草稿仅预览，需人工确认后在协同通信中心/会议中心发送）`
      : `关于「${q || '业务评审会议'}」的通知（草稿）\n时间：[待确认]\n地点：[待确认]\n议题：${q || '[待确认]'}\n请各参会人提前准备相关材料。\n（草稿仅预览，需人工确认后发送）`;
    result = { summary: meeting ? `已起草「${meeting.title}」会议通知草稿${conflicts.length ? '，检测到 ' + conflicts.length + ' 组时间冲突' : ''}` : `已起草会议通知草稿${conflicts.length ? '，检测到 ' + conflicts.length + ' 组时间冲突' : ''}（时间/地点/参会人待确认）`, text: notice + (conflicts.length ? '\n\n日程冲突提醒：' + conflicts.map((c) => `${c.a} 与 ${c.b}（${c.time}）`).join('；') : ''), evidence: meeting ? [{ tier: '原文事实', title: meeting.title, quote: String(meeting.agenda || meeting.title).slice(0, 120), link: '#/meetings?id=' + encodeURIComponent(meeting.id) }] : [], policies: [], inferences: [], uncertainties: meeting ? ['参会人日程与发送需人工确认'] : ['时间、地点、参会人待确认'], items: [{ conflicts }], noticeDraft: { meetingId: meeting ? meeting.id : '', conflicts } };
  } else if (skill === 'comm.digest') {
    const unread = unreadCounts(db, actor(context));
    const approvals = bundle.approvals || [];
    result = { summary: `沟通归纳：未读通知 ${unread.notifications} 条、未读业务会话消息 ${unread.messages} 条、待审批 ${approvals.length} 项`, text: `未读通知：${unread.notifications} 条\n未读业务会话消息：${unread.messages} 条\n待审批事项：${approvals.length} 项${approvals.slice(0, 3).map((a) => '\n- ' + a.subject).join('')}\n（未配置 IMAP 时不读取个人邮箱）`, evidence: [], policies: [], inferences: [], uncertainties: [], items: [{ notifications: unread.notifications, messages: unread.messages, approvals: approvals.length }] };
  } else if (skill === 'mail.preview') {
    const approvals = bundle.approvals || [];
    result = { summary: `待审批/待处理邮件操作 ${approvals.length} 项（仅预览与处理建议，不自动外发）`, text: approvals.length ? approvals.map((a) => `- 待审批：${a.subject}（发起人 ${a.createdBy || ''}，状态 ${a.state}）→ 建议核对金额、收件人与附件后人工审批`).join('\n') : '当前没有待审批的邮件操作。\n（未配置 IMAP 时不读取个人邮箱；外发邮件审批仍沿用企业审批与硬件确认机制）', evidence: [], policies: [], inferences: [], uncertainties: ['邮件外发需独立审批，智能体不自动发送'], items: approvals.map((a) => ({ subject: a.subject, state: a.state })) };
  } else if (skill === 'data.stats') {
    const mods = Object.entries(ctx.modalities || {}).map(([k, v]) => `${k} ${v}`).join('、');
    result = { summary: `业务数据统计：文档 ${ctx.counts.documents} · 会议 ${ctx.counts.meetings} · 决策 ${ctx.counts.decisions} · 履约 ${ctx.counts.obligations} · 整改 ${ctx.counts.rectifications} · 监控事件 ${ctx.counts.monitorEvents} · 传感器 ${ctx.counts.sensors} · 任务 ${ctx.counts.tasks}`, text: `当前账号可访问范围统计：\n${Object.entries(ctx.counts).map(([k, v]) => `- ${k}：${v}`).join('\n')}\n多模态材料：${mods || '无'}`, evidence: [], policies: [], inferences: [], uncertainties: [], items: ctx.counts };
  } else if (skill === 'trend.forecast') {
    const alerts = OI.detectAlerts({ ...bundle, today }).filter((a) => ['sensor.trend', 'sensor.abnormal', 'monitor.trend', 'obligation.due', 'rectification.overdue', 'meetingTask.overdue', 'decisionTask.overdue', 'budget.overspend'].includes(a.rule));
    result = { summary: `趋势预测：识别 ${alerts.length} 项趋势/预警（${alerts.filter((a) => a.prediction && a.prediction.probability >= 0.7).length} 项概率≥70%）`, text: alerts.slice(0, 8).map((a) => `- ${a.title}：概率 ${Math.round(((a.prediction && a.prediction.probability) || 0) * 100)}%${a.prediction && a.prediction.rationale ? '（' + a.prediction.rationale + '）' : ''}`).join('\n') || '当前未发现明显上升趋势或临期风险。', evidence: alerts.slice(0, 4).flatMap((a) => (a.evidence || []).slice(0, 1)).map((e) => ({ tier: e.tier || '原文事实', title: e.title || '', quote: String(e.quote || '').slice(0, 160), link: e.link || '' })), policies: [], inferences: alerts.slice(0, 4).map((a) => ({ rule: a.rule || 'trend', text: a.title, basis: ['趋势/到期预测'], quote: (a.evidence && a.evidence[0] && a.evidence[0].quote) || '' })), uncertainties: [], items: alerts.map((a) => ({ rule: a.rule, level: a.level, title: a.title, prediction: a.prediction })) };
  } else if (skill === 'schedule.check' || skill === 'conflict.detect') {
    const conflicts = findMeetingConflicts(conflictMeetings, today);
    const upcoming = conflictMeetings.filter((m) => m.date >= today && m.date <= OI.addDays(today, 7)).sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));
    const lines = upcoming.slice(0, 8).map((m) => `- ${m.date} ${m.time} ${m.title}（${m.status}）`);
    result = { summary: conflicts.length ? `日程检查：未来 7 天可见会议 ${upcoming.length} 场，检测到 ${conflicts.length} 组时间冲突` : `日程检查：未来 7 天可见会议 ${upcoming.length} 场，未发现时间冲突`, text: `${lines.join('\n') || '未来 7 天没有可见会议安排。'}${conflicts.length ? '\n冲突：' + conflicts.map((c) => `${c.a} 与 ${c.b}（${c.date} ${c.time}）`).join('；') : ''}`, evidence: [], policies: [], inferences: [], uncertainties: conflicts.length ? ['会议冲突需人工协调时间'] : [], items: { upcoming, conflicts } };
  } else if (skill === 'notify.preview') {
    const ans = await answer();
    result = { summary: `通知/邀请草稿已生成（仅预览，未发送）`, text: `通知草稿（仅预览，需在协同通信中心人工确认后发送）：\n标题：关于「${q || '事项'}」的提醒\n正文：${ans.inferences[0] ? ans.inferences[0].text : ans.summary}\n建议接收人：相关任务负责人/发起人`, evidence: mapEvidence(ans.facts), policies: [], inferences: ans.inferences.slice(0, 2), uncertainties: ['需人工确认接收人与内容后发送'] };
  } else if (skill === 'outward.send') {
    result = { summary: 'L4 审批后执行：智能体未自动外发/发布/签章', text: `外部发送、正式发布、签章与设备控制属于 L4 审批后执行操作。本步骤已由人工审批通过，但智能体不会自动外发；请在协同通信中心/邮件模块/签章模块由授权人员人工确认并执行${options.approvedBy ? '（审批人：' + options.approvedBy + '）' : ''}。涉及资金、重大决策、正式签章与敏感数据外发仍保留独立审批与必要的 WS63 硬件确认。`, evidence: [], policies: [], inferences: [], uncertainties: ['需在对应业务模块人工执行 L4 操作'], l4Boundary: true };
  } else if (skill === 'security.check') {
    const isAdmin = String(context.role || '') === '管理员';
    const secretDocs = (bundle.documents || []).filter((/** @type {any} */ d) => d.level === '机密');
    const sensitiveHits = [];
    for (const d of (bundle.documents || [])) {
      let count = 0;
      for (const pattern of SENSITIVE_PATTERNS) { const m = String(d.body || '').match(pattern); if (m) count += m.length; }
      if (count > 0) sensitiveHits.push({ title: d.title, count });
    }
    const leak = !isAdmin && secretDocs.length > 0;
    result = { summary: `安全核验：${leak ? '发现越权加载机密材料' : '上下文未越权加载机密材料'}；发现 ${sensitiveHits.length} 份文档含未脱敏个人信息，待审批 ${(bundle.approvals || []).length} 项`, text: `权限边界：${isAdmin ? '管理员可按规则访问全部材料' : '非管理员上下文已排除机密文档'}${leak ? '（异常：包含 ' + secretDocs.length + ' 份机密文档）' : ''}。\n敏感信息：${sensitiveHits.length ? sensitiveHits.map((h) => `《${h.title}》疑似 ${h.count} 处`).join('；') + '（仅计数，不输出原文）' : '未发现手机号/身份证号/银行卡号模式'}。\n待审批事项：${(bundle.approvals || []).length} 项。`, evidence: [], policies: [], inferences: [], uncertainties: sensitiveHits.length ? ['含个人信息的文档需脱敏或限制访问'] : [], items: [{ name: '机密文档访问边界', pass: !leak, detail: leak ? '越权' : '通过' }, { name: '个人信息识别', pass: sensitiveHits.length === 0, detail: `${sensitiveHits.length} 份` }] };
  } else if (skill === 'permission.audit') {
    const events = safeAll(db, 'SELECT action, COUNT(*) AS n FROM agent_events WHERE actor=? GROUP BY action ORDER BY n DESC LIMIT 6', actor(context));
    result = { summary: `权限与审计摘要：可访问文档 ${ctx.counts.documents} 份、会议 ${ctx.counts.meetings} 场、决策 ${ctx.counts.decisions} 项；近期智能体操作 ${events.reduce((s, e) => s + Number(e.n), 0)} 条`, text: `当前账号（${context.role}）可访问范围：${Object.entries(ctx.counts).map(([k, v]) => k + ' ' + v).join('，')}。\n近期智能体操作审计：${events.map((e) => `${e.action} ×${e.n}`).join('；') || '暂无'}。\n所有智能体动作写入全局审计链与 agent_events。`, evidence: [], policies: [], inferences: [], uncertainties: [], items: events };
  } else if (skill === 'monitor.inspect') {
    const open = (bundle.monitorEvents || []).filter((/** @type {any} */ e) => !['已闭环', '已关闭', '已忽略'].includes(String(e.status)));
    const high = open.filter((/** @type {any} */ e) => ['严重', '高', '紧急'].includes(String(e.level)));
    result = { summary: `授权区域巡检：未闭环事件 ${open.length} 条（高等级 ${high.length} 条），授权传感器 ${(bundle.sensors || []).length} 个`, text: open.slice(0, 8).map((e) => `- [${e.level}] ${e.title}（${e.type}，${e.status}，${e.zoneName || '未分区'}）`).join('\n') || '授权区域内未发现未闭环监控事件。', evidence: open.slice(0, 4).map((e) => ({ tier: '原文事实', title: e.title, quote: e.title, link: '#/monitor' })), policies: [], inferences: [], uncertainties: [], items: open.slice(0, 10).map((e) => ({ id: e.id, title: e.title, level: e.level, status: e.status })) };
  } else if (skill === 'device.patrol') {
    let offline = [];
    try {
      monitorCenter.prepare(db);
      const zones = new Set(monitorCenter.visibleZoneIds(db, String(context.actor || ''), String(context.role || '')));
      offline = safeAll(db, "SELECT * FROM monitor_cameras WHERE status<>'online' LIMIT 100").filter((c) => zones.has(c.zone_id)).map((c) => ({ name: c.name, status: c.status }));
    } catch { offline = []; }
    const abnormal = (bundle.sensors || []).filter((s) => s.status && s.status !== '正常').map((s) => ({ name: s.name, status: s.status, value: s.value }));
    result = { summary: `设备巡检：离线/异常摄像头 ${offline.length} 台，异常传感器 ${abnormal.length} 个（传感器授权 ${(bundle.sensors || []).length} 个）`, text: [...offline.map((c) => `- 摄像头「${c.name}」${c.status}`), ...abnormal.map((s) => `- 传感器「${s.name}」${s.status}（${s.value ?? '-'}）`)].join('\n') || '授权区域内设备状态正常。', evidence: [], policies: [], inferences: [], uncertainties: [], items: [...offline, ...abnormal] };
    if (context.role === '管理员') {
      const seen = service.pairedDeviceSeen;
      const state = !seen ? '未收到配对端心跳' : Date.now() - seen.at < 60000 ? '最近一分钟有心跳' : '心跳已过期';
      result.text += '\nSFC1 配对端（' + (seen?.platform || '未知平台') + '）：' + state;
      result.items.push({ name: 'SFC1', status: state });
    }
  } else if (skill === 'ops.health') {
    const mem = process.memoryUsage();
    const running = safeGet(db, "SELECT COUNT(*) AS n FROM agent_runs WHERE status IN ('执行中','等待审批','已暂停')")?.n || 0;
    const pendingLearning = safeGet(db, "SELECT COUNT(*) AS n FROM agent_learning_items WHERE status='待审核'")?.n || 0;
    result = { summary: `服务健康：运行时长 ${Math.round(process.uptime())} 秒，内存占用约 ${Math.round(mem.rss / 1024 / 1024)} MB，进行中智能体任务 ${running} 个，待审核学习项 ${pendingLearning} 条`, text: `服务健康检查（只读）：\n- 进程运行时长：${Math.round(process.uptime())} 秒\n- 常驻内存：${Math.round(mem.rss / 1024 / 1024)} MB\n- 进行中/等待审批智能体任务：${running} 个\n- 待审核学习项：${pendingLearning} 条\n- 数据规模：文档 ${ctx.counts.documents} · 会议 ${ctx.counts.meetings} · 决策 ${ctx.counts.decisions}\n未执行重启或修改生产服务操作。`, evidence: [], policies: [], inferences: [], uncertainties: [], items: [{ name: '服务进程', pass: true, detail: '运行中' }] };
  } else if (skill === 'learning.aggregate') {
    const fbRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const adopted = fbRows.filter((r) => ['adopted', 'modified'].includes(r.verdict)).length;
    const rejected = fbRows.filter((r) => r.verdict === 'rejected').length;
    const pending = safeAll(db, "SELECT * FROM agent_learning_items WHERE status='待审核'");
    const intelRows = safeAll(db, 'SELECT * FROM intel_feedback ORDER BY id');
    const intel = OI.aggregateFeedback(intelRows);
    result = { summary: `人工反馈汇总：任务反馈 ${fbRows.length} 条（采纳/修改后采纳 ${adopted}，驳回 ${rejected}），智能中枢反馈 ${intel.total} 条（采纳率 ${Math.round(intel.adoptionRate * 100)}%），待审核优化建议 ${pending.length} 条`, text: `任务级反馈：共 ${fbRows.length} 条，采纳/修改后采纳 ${adopted} 条，驳回 ${rejected} 条。\n智能中枢反馈：共 ${intel.total} 条，采纳率 ${Math.round(intel.adoptionRate * 100)}%。\n待审核学习项：${pending.length} 条（需管理员审核并在回归评测通过后发布为已审核经验）。`, evidence: [], policies: [], inferences: [], uncertainties: pending.length ? ['待审核经验需管理员发布，不会自动修改制度/权限/审批规则'] : [], items: [{ total: fbRows.length, adopted, rejected, pending: pending.length }] };
  } else if (skill === 'feedback.summarize') {
    const fbRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const evalResult = await OA.runQualitySamples({ feedbackRows: fbRows });
    const pending = safeGet(db, "SELECT COUNT(*) AS n FROM agent_learning_items WHERE status='待审核'")?.n || 0;
    result = { summary: `质量评测：${evalResult.summary.passed}/${evalResult.summary.total} 通过（准确率 ${Math.round(evalResult.summary.accuracy * 100)}%，引用正确率 ${Math.round((evalResult.summary.citations.rate || 0) * 100)}%），待审核改进建议 ${pending} 条`, text: `固定样本评测：${evalResult.summary.passed}/${evalResult.summary.total} 通过；误报 ${evalResult.summary.falsePositives}、漏报 ${evalResult.summary.falseNegatives}；人工采纳率 ${evalResult.summary.humanAdoption.rate === null ? '暂无反馈' : Math.round(evalResult.summary.humanAdoption.rate * 100) + '%'}。\n分类：${Object.entries(evalResult.summary.categories).map(([name, c]) => `${name} ${c.passed}/${c.total}`).join('；')}\n待审核改进建议 ${pending} 条。`, evidence: [], policies: [], inferences: [], uncertainties: ['合成样本评测不代表真实业务准确率'], items: evalResult.summary.categories };
  } else if (skill === 'schedule.brief') {
    const brief = await buildDailyBriefData(service, context, auth, today);
    result = { summary: `今日智能办公简报已生成：共 ${brief.totalOpen} 项待关注`, text: brief.text, evidence: [], policies: [], inferences: [], uncertainties: [], brief: { sections: brief.sections.map((s) => ({ key: s.key, count: s.count })) } };
  } else {
    throw new Error('未实现技能：' + skill);
  }
  // 注入授权记忆与已审核经验（仅写作/审查/决策等辅助类技能）
  if (memories.length && ['draft.generate', 'legal.review', 'finance.check', 'decision.analyze', 'policy.explain', 'meeting.notice', 'format.check'].includes(skill)) {
    result.text = `${result.text || ''}\n\n参考授权记忆：${memories.map((m) => `[${m.scopeLabel || m.scope}] ${m.title}：${String(m.content).slice(0, 100)}`).join('；')}`;
    result.modules = result.modules || {};
    result.modules.memories = memories.map((m) => ({ id: m.id, title: m.title, scope: m.scope }));
  }
  if (experiences.length && ['draft.generate', 'legal.review', 'finance.check', 'decision.analyze', 'policy.explain', 'meeting.notice', 'format.check', 'discussion.run'].includes(skill)) {
    result.text = `${result.text || ''}\n\n已审核经验：${experiences.map((e) => String(e.content).slice(0, 120)).join('；')}`;
    result.modules = result.modules || {};
    result.modules.experiences = experiences.map((e) => e.id);
  }
  return result;
}

function actor(context) { return String((context && context.actor) || ''); }

// ---------- 任务运行引擎 ----------
/** @param {any} db @param {any} row */
function resolveRunMemories(db, row, context, department) {
  const today = todayIso();
  const result = [];
  for (const ref of parseJson(row.memories, [])) {
    const raw = safeGet(db, 'SELECT * FROM agent_memories WHERE id=?', ref.id);
    if (!raw || (ref.updated && raw.updated !== ref.updated)) continue;
    const item = memoryOut(raw, today);
    if (!item.expired && OA.canViewMemory(item, context.actor, context.role, department)) result.push(item);
  }
  return result;
}

// Called inside the business write transaction. Only the owner can link an executed step.
function recordDelivery(db, actor, stepId, skill, target) {
  const step = safeGet(db, `SELECT s.run_id,s.result FROM agent_run_steps s JOIN agent_runs r ON r.id=s.run_id
    WHERE s.id=? AND r.created_by=? AND s.skill=? AND s.status='已执行'`, stepId, actor, skill);
  if (!step || parseJson(step.result, {}).missingContract || !target || target.length > 120) return;
  const now = new Date().toISOString();
  const result = db.prepare('INSERT OR IGNORE INTO agent_deliveries VALUES (?,?,?)').run(stepId, target, now);
  if (result.changes) {
    db.prepare('UPDATE agent_runs SET updated=? WHERE id=?').run(now, step.run_id);
    logEvent(db, actor, '业务成果回写', step.run_id, { stepId, skill, target }, now);
  }
}

function describeRun(db, row, memories) {
  const meta = safeGet(db, 'SELECT * FROM agent_run_context WHERE run_id=?', row.id);
  const deliveries = safeAll(db, `SELECT s.id AS stepId,s.skill,d.target,d.created
    FROM agent_run_steps s JOIN agent_deliveries d ON d.step_id=s.id WHERE s.run_id=? ORDER BY d.created`, row.id);
  const steps = safeAll(db, `SELECT s.*,a.name AS agentName FROM agent_run_steps s
    LEFT JOIN agent_definitions a ON a.id=s.agent_id WHERE s.run_id=? ORDER BY s.seq`, row.id).map((/** @type {any} */ s) => ({
    id: s.id, seq: s.seq, stage: s.stage, title: s.title, description: s.description, agentId: s.agent_id, agentName: s.agentName, skill: s.skill,
    levelRequired: s.level_required, risk: s.risk, requiresApproval: !!s.requires_approval, confirmRequired: !!s.confirm_required,
    status: s.status, approvedBy: s.approved_by || '', approvedAt: s.approved_at || '', result: parseJson(s.result, {}),
    error: s.error || '', durationMs: Number(s.duration_ms || 0), tokens: Number(s.tokens || 0), calls: Number(s.calls || 0),
  }));
  const metrics = OA.summarizeRun(steps);
  const queued = safeGet(db, 'SELECT queued FROM agent_background WHERE run_id=?', row.id);
  return {
    id: row.id, goal: row.goal, template: row.template, workflowId: row.workflow_id || '', source: row.source || 'manual',
    background: !!queued,
    queueStatus: queued ? (runningTasks.has(row.id) ? '后台执行中' : '排队中') : '',
    project: meta?.project || '', competition: parseJson(meta?.competition, null), deliveries,
    status: row.status, createdBy: row.created_by, created: row.created, updated: row.updated, finishedAt: row.finished_at || '',
    memories: memories.map(({ id, scope, scopeLabel, title }) => ({ id, scope, scopeLabel, title })),
    selfCheck: parseJson(row.self_check, {}),
    notes: safeAll(db, 'SELECT id, actor, content, created FROM agent_run_notes WHERE run_id=? ORDER BY id DESC LIMIT 20', row.id),
    calls: Number(row.calls || 0), durationMs: Number(row.duration_ms || 0), tokens: Number(row.tokens || 0), metrics, steps,
    feedbacks: safeAll(db, 'SELECT actor, verdict, reason, created FROM agent_feedback WHERE run_id=? ORDER BY id', row.id),
  };
}

/** @param {any} db @param {string} runId @param {string} actorName @param {string} role */
function requireRun(db, runId, actorName, role) {
  const row = safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', String(runId || ''));
  if (!row) return { ok: false, code: 404, message: '任务不存在' };
  if (row.created_by !== actorName && role !== '管理员' && role !== '审计员') return { ok: false, code: 403, message: '无权查看该任务' };
  return { ok: true, row };
}

/** @param {any} db @param {string} runId */
function refreshRunTotals(db, runId) {
  const rows = safeAll(db, 'SELECT duration_ms, tokens, calls FROM agent_run_steps WHERE run_id=?', runId);
  const calls = rows.reduce((s, r) => s + Number(r.calls || 0), 0);
  const duration = rows.reduce((s, r) => s + Number(r.duration_ms || 0), 0);
  const tokens = rows.reduce((s, r) => s + Number(r.tokens || 0), 0);
  db.prepare('UPDATE agent_runs SET calls=?, duration_ms=?, tokens=?, updated=? WHERE id=?').run(calls, duration, tokens, new Date().toISOString(), runId);
  return { calls, duration, tokens };
}

/**
 * 创建协同任务（从目标自动拆解或工作流步骤）。
 * @param {any} db @param {string} actorName @param {string} role @param {any} options
 */
function createRun(db, actorName, role, options) {
  const goal = text(options.goal, MAX_GOAL);
  if (!goal) throw new Error('请填写任务目标');
  let templateName = '';
  let workflowId = '';
  /** @type {any[]} */
  let rawSteps = [];
  if (options.modelSteps) {
    rawSteps = options.modelSteps;
    templateName = options.source === 'experts' ? '专家交叉会审' : '模型动态规划';
  } else if (options.workflowId) {
    const wf = safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', String(options.workflowId));
    if (!wf) throw new Error('工作流不存在');
    if (!wf.enabled) throw new Error('工作流已停用');
    workflowId = wf.id; templateName = wf.name;
    rawSteps = arrayOf(parseJson(wf.steps, []));
  } else {
    const planned = OA.planGoal(goal, {});
    templateName = planned.templateName;
    rawSteps = planned.steps;
  }
  if (!rawSteps.length) throw new Error('任务没有可执行步骤');
  for (const step of rawSteps) {
    const agentId = String(step.agentId || step.agent_id || '');
    const check = usableAgent(db, agentId, role, actorName);
    if (!check.ok) throw new Error(check.message);
    if (options.modelSteps && (!check.row.enabled || (!check.row.builtin && options.source !== 'experts'))) throw new Error('工具授权已变化，请重新规划');
    if (!OA.skillOf(step.skill)) throw new Error('步骤技能无效：' + step.skill);
    if (!arrayOf(check.row.skills).includes(step.skill)) throw new Error('智能体「' + check.row.name + '」未绑定技能：' + step.skill);
    if (!OA.canUseAgent({ enabled: true, allowedRoles: arrayOf(check.row.allowed_roles) }, role)) throw new Error('当前岗位角色「' + role + '」无权使用智能体：' + check.row.name);
  }
  const id = newId('RUN');
  const now = new Date().toISOString();
  const memories = options.memories || recallMemories(db, { actor: actorName, role }, options.auth || null, goal, 3);
  const refs = memories.map(({ id, updated }) => ({ id, updated }));
  db.prepare('INSERT INTO agent_runs(id,goal,template,workflow_id,source,status,created_by,memories,self_check,calls,duration_ms,tokens,created,updated,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, goal, templateName, workflowId, options.source || 'manual', '待确认', actorName, JSON.stringify(refs), '{}', 0, 0, 0, now, now, '');
  rawSteps.forEach((step, index) => {
    const agentId = String(step.agentId || step.agent_id);
    const skill = OA.skillOf(step.skill) || { levelMin: 'L0', risk: '低' };
    const levelRequired = step.levelRequired || skill.levelMin;
    const risk = step.risk || skill.risk;
    const confirmRequired = !!step.confirmRequired || levelRequired === 'L4' || skill.levelMin === 'L4';
    const requiresApproval = !!step.requiresApproval || confirmRequired || risk === '高' || skill.risk === '高';
    db.prepare(`INSERT INTO agent_run_steps(id,run_id,seq,stage,title,description,agent_id,skill,level_required,risk,requires_approval,confirm_required,status,approved_by,approved_at,result,error,duration_ms,tokens,calls,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id + '-S' + (index + 1), id, index + 1, step.stage || '执行', String(step.title || '步骤').slice(0, 120), String(step.description || '').slice(0, 400),
      agentId, step.skill, levelRequired, risk, requiresApproval ? 1 : 0, confirmRequired ? 1 : 0, '待执行', '', '', '{}', '', 0, 0, 0, now, now);
  });
  return id;
}

/** @param {any} service @param {any} context @param {any} auth @param {string} runId @param {any} [options] */
function computeSelfCheck(service, context, auth, db, runId, options = {}) {
  const run = safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', runId);
  if (!run) return null;
  const today = options.today || todayIso();
  let sourceText = '';
  try { sourceText = sourceTextOf(intelCenter.buildContext(service, context, auth, { today }).bundle); } catch { sourceText = ''; }
  const steps = safeAll(db, 'SELECT * FROM agent_run_steps WHERE run_id=? ORDER BY seq', runId).map((/** @type {any} */ s) => {
    const agent = agentRow(db, s.agent_id);
    return {
      seq: s.seq, title: s.title, status: s.status, skill: s.skill, levelRequired: s.level_required,
      agentLevel: agent ? agent.level : 'L1', requiresApproval: !!s.requires_approval, confirmRequired: !!s.confirm_required,
      approvedBy: s.approved_by || '', result: parseJson(s.result, {}),
    };
  });
  const check = OA.selfCheck({ goal: run.goal, steps, sourceText, today });
  db.prepare('UPDATE agent_runs SET self_check=?, updated=? WHERE id=?').run(JSON.stringify(check), new Date().toISOString(), runId);
  return check;
}

/** @param {any} service @param {any} context @param {any} auth @param {any} db @param {any} run @param {any} step @param {any[]} memories @param {string} today */
async function runSingleStep(service, context, auth, db, run, step, memories, today) {
  const now = new Date().toISOString();
  const start = Date.now();
  const agent = agentRow(db, step.agent_id);
  try {
    if (!agent?.enabled) throw new Error('智能体不可用：' + step.agent_id);
    const access = usableAgent(db, step.agent_id, String(context.role || ''), String(context.actor || ''));
    if (!access.ok) throw new Error(access.message);
    if (!arrayOf(agent.skills).includes(step.skill) || OA.LEVEL_RANK[step.level_required] > OA.LEVEL_RANK[agent.level]) {
      throw new Error('智能体技能或授权已变更，请重新核对工作流');
    }
    const pin = db.prepare('SELECT doc,digest FROM agent_run_contract WHERE run_id=?').get(run.id);
    const ctx = pin ? contractContext(service, context, auth, today, pin)
      : intelCenter.buildContext(service, context, auth, { today });
    team.publish(db, step, '组长', agent.name, '委派', step.title);
    const result = await executeSkill(service, context, auth, step.skill, agent, run.goal, ctx, { documentId: pin?.doc, memories, today, approvedBy: step.approved_by || '' });
    if (step.skill === 'discussion.run' && result.discussion) {
      const checks = safeAll(db, `SELECT s.id,s.title,s.result,a.name FROM agent_run_steps s
        JOIN agent_definitions a ON a.id=s.agent_id WHERE s.run_id=? AND s.seq<?
        AND s.stage<>? AND s.status='已执行' ORDER BY s.seq`, run.id, step.seq, step.stage);
      const handoffs = checks.map(check => {
        const prior = parseJson(check.result, {});
        const citations = (prior.evidence || []).filter(item => item.quote).length;
        const note = check.name + ' · ' + check.title + '：' + (prior.missingContract ? '缺少采购合同'
          : citations ? '引用 ' + citations + ' 条，须逐条核对原文' : '缺少可核对引文，暂不采信');
        team.publish(db, step, agent.name, check.name, '交叉复核', note);
        return note;
      });
      if (handoffs.length) result.text += '\n\n前序核查\n' + handoffs.join('\n');
      for (const opinion of result.discussion.opinions) {
        const label = opinion.id + ' · ' + opinion.risk + '风险 · ' + opinion.status;
        team.publish(db, step, opinion.agentName, '反向审查', '意见', label + '：' + opinion.claim);
        if (!opinion.verification.quoteExists || opinion.mitigated || ['高', '严重'].includes(opinion.risk)) {
          team.publish(db, step, '反向审查', opinion.agentName, '质询', opinion.id + ' · ' + opinion.verification.counterQuestion);
        }
      }
      const reviews = run.source === 'experts' && await team.review(db, step, result.discussion);
      if (reviews) {
        result.discussion.reviews = reviews;
        result.text += '\n\n专家复核\n' + reviews.join('\n');
        result.uncertainties.unshift(...reviews.filter(line => line.includes('需人工复查')));
      }
    }
    if (step.skill === 'discussion.run' && result.discussion && hasModelCompetition(db, run.id)) {
      const consensus = await planning.consult(service, result.discussion);
      result.discussion.consensus = consensus;
      result.text += '\n双模型复核：' + consensus.status;
      result.uncertainties.unshift(consensus.status);
    }
    if (!result.missingContract && ['draft.generate', 'decision.analyze', 'meeting.notice'].includes(step.skill)) {
      const prior = safeGet(db, `SELECT id,result FROM agent_run_steps WHERE run_id=? AND seq<? AND stage<>?
        AND skill='discussion.run' AND status='已执行' ORDER BY seq DESC LIMIT 1`, run.id, step.seq, step.stage);
      const review = prior && parseJson(prior.result, {});
      if (review?.discussion) {
        const { recommendation, opinionCount } = review.discussion;
        const unresolved = (review.uncertainties || []).slice(0, 5);
        result.consultation = { stepId: prior.id, recommendation, opinionCount, unresolved };
        result.text += `\n\n前序会审建议（待人工确认）：${recommendation}。共 ${opinionCount} 条意见。`
          + unresolved.map((/** @type {string} */ item) => '\n· ' + item).join('');
        if (step.skill === 'draft.generate' && review.discussion.opinions?.length) {
          const findings = review.discussion.opinions.slice(0, 8).map(opinion =>
            `- ${opinion.id ? opinion.id + ' · ' : ''}${opinion.agentName}（${opinion.risk}风险，${opinion.status}）：${opinion.claim}`
            + (opinion.quote ? '\n  引用：' + opinion.quote.slice(0, 180) : ''));
          result.text += '\n\n会审意见摘录\n' + findings.join('\n');
        }
      }
    }
    const duration = Date.now() - start;
    if (pin && !currentContract(service, context, pin)) throw new Error(changedContract);
    const payload = JSON.stringify(result || {});
    const stored = payload.length <= 30000 ? payload : JSON.stringify({
      summary: result.summary, text: String(result.text || '').slice(0, 16000), truncated: true,
      discussion: result.discussion && { recommendation: result.discussion.recommendation, opinionCount: result.discussion.opinionCount, reviews: result.discussion.reviews, consensus: result.discussion.consensus },
      uncertainties: result.uncertainties?.slice(0, 5), consultation: result.consultation,
    });
    const tokens = OA.estimateTokens(String(result && (result.text || result.summary) || ''));
    const saved = db.prepare("UPDATE agent_run_steps SET status='已执行', result=?, error='', duration_ms=?, tokens=?, calls=1, updated=? WHERE id=? AND status='待执行'")
      .run(stored, duration, tokens, now, step.id);
    if (!saved.changes) return { ok: false, status: '已跳过' };
    team.publish(db, step, agent.name, '组长', '交付', result.summary || step.title);
    db.prepare('INSERT INTO agent_calls(run_id,step_id,agent_id,skill,status,duration_ms,tokens,created) VALUES (?,?,?,?,?,?,?,?)')
      .run(run.id, step.id, step.agent_id, step.skill, '成功', duration, tokens, now);
    return { ok: true, status: '已执行' };
  } catch (error) {
    const duration = Date.now() - start;
    team.publish(db, step, agent?.name || step.agent_id, '组长', '失败', step.title);
    const message = (error && /** @type {any} */ (error).message) || String(error);
    db.prepare("UPDATE agent_run_steps SET status='失败', error=?, result=?, duration_ms=?, tokens=0, calls=1, updated=? WHERE id=? AND status='待执行'")
      .run(message.slice(0, 300), JSON.stringify({ summary: '执行失败：' + message, text: '执行失败：' + message }).slice(0, 2000), duration, now, step.id);
    db.prepare('INSERT INTO agent_calls(run_id,step_id,agent_id,skill,status,duration_ms,tokens,created) VALUES (?,?,?,?,?,?,?,?)')
      .run(run.id, step.id, step.agent_id, step.skill, '失败', duration, 0, now);
    return { ok: false, status: '失败' };
  }
}

function hasModelCompetition(db, runId) {
  const meta = safeGet(db, 'SELECT competition FROM agent_run_context WHERE run_id=?', runId);
  return !!parseJson(meta?.competition, null);
}

function concurrency(value, fallback) {
  const count = Number(value);
  return Number.isInteger(count) && count > 0 ? Math.min(count, 8) : fallback;
}

const runningTasks = new Set();
const sessions = new WeakMap();

function sessionKey(row, runId) {
  return row?.project ? JSON.stringify([row.created_by, row.project]) : runId;
}

async function executeRun(service, context, auth, db, runId) {
  if (runningTasks.has(runId)) return { ok: false, code: 409, message: '任务正在执行，请稍后刷新' };
  if (!sessions.has(db)) sessions.set(db, new Map());
  const lanes = sessions.get(db);
  const row = safeGet(db, `SELECT r.created_by,c.project FROM agent_runs r
    LEFT JOIN agent_run_context c ON c.run_id=r.id WHERE r.id=?`, runId);
  const key = sessionKey(row, runId);
  if (lanes.has(key)) return { ok: false, code: 409, message: '当前项目正在执行其他任务' };
  lanes.set(key, runId);
  runningTasks.add(runId);
  try {
    return await executeStages(service, context, auth, db, runId);
  } finally {
    lanes.delete(key);
    runningTasks.delete(runId);
    if (!safeGet(db, 'SELECT 1 FROM agent_background WHERE run_id=?', runId)) {
      team.finish(db, runId);
      if (safeGet(db, 'SELECT 1 FROM agent_background LIMIT 1')) {
        setImmediate(() => drainTasks(service, auth).catch(() => console.warn('项目任务等待调度重试')));
      }
    }
  }
}

/**
 * 执行/继续任务：阶段并行、审批暂停、失败阻断与断点恢复。
 * @param {any} service @param {any} context @param {any} auth @param {any} db @param {string} runId
 */
async function executeStages(service, context, auth, db, runId) {
  const run = safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', runId);
  if (!run) return { ok: false, code: 404, message: '任务不存在' };
  if (run.status === '已取消') return { ok: false, code: 400, message: '任务已取消' };
  if (run.status === '已暂停') return { ok: false, code: 400, message: '任务已暂停，请先继续任务' };
  if (run.status === '已完成') return { ok: true, status: '已完成', waiting: '', failed: '', done: true };
  if (run.status === '待确认') db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(new Date().toISOString(), runId);
  const today = todayIso();
  const department = directoryOf(auth).find(user => user.username === context.actor)?.department || '';
  const notes = [];
  for (const note of safeAll(db, 'SELECT id, content FROM agent_run_notes WHERE run_id=? ORDER BY id DESC LIMIT 3', runId)) {
    notes.push({ id: 'note-' + note.id, scope: '任务', title: '人工跟进记录（待核实）', content: note.content });
  }
  const parallelism = concurrency(process.env.SAFE_OFFICE_AGENT_PARALLELISM, 3);
  let guard = 0;
  while (guard < 30) {
    guard += 1;
    const current = safeGet(db, 'SELECT status FROM agent_runs WHERE id=?', runId);
    if (!current || ['已取消', '已暂停'].includes(current.status)) {
      refreshRunTotals(db, runId);
      return { ok: true, status: current?.status || '已取消' };
    }
    const steps = safeAll(db, 'SELECT * FROM agent_run_steps WHERE run_id=? ORDER BY seq', runId);
    let progressed = false;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (['已执行', '已跳过'].includes(step.status)) continue;
      if (step.status === '待审批') break;
      if (step.status === '失败') break;
      if (step.status !== '待执行') continue;
      const needsApproval = !!step.requires_approval || !!step.confirm_required || step.level_required === 'L4';
      if (needsApproval && !step.approved_by) {
        team.publish(db, step, '组长', '审批人', '待审批', step.title);
        db.prepare("UPDATE agent_run_steps SET status='待审批', updated=? WHERE id=?").run(new Date().toISOString(), step.id);
        break;
      }
      const agent = agentRow(db, step.agent_id);
      const check = usableAgent(db, step.agent_id, String(context.role || ''), String(context.actor || ''));
      if (!agent || !check.ok) {
        db.prepare("UPDATE agent_run_steps SET status='失败', error=?, updated=? WHERE id=?").run(check.message || '智能体不可用', new Date().toISOString(), step.id);
        break;
      }
      if (OA.LEVEL_RANK[step.level_required] > OA.LEVEL_RANK[agent.level]) {
        db.prepare("UPDATE agent_run_steps SET status='失败', error=?, updated=? WHERE id=?").run(`技能等级 ${step.level_required} 高于智能体等级 ${agent.level}`, new Date().toISOString(), step.id);
        break;
      }
      // 同阶段可并行的后续待执行且无需审批步骤一起调度
      const batch = [step];
      for (let j = i + 1; !needsApproval && j < steps.length && batch.length < parallelism; j++) {
        const next = steps[j];
        if (next.stage !== step.stage || next.status !== '待执行') break;
        const nextNeedsApproval = !!next.requires_approval || !!next.confirm_required || next.level_required === 'L4';
        if (nextNeedsApproval) break;
        batch.push(next);
      }
      const memories = resolveRunMemories(db, run, context, department).concat(notes);
      await Promise.all(batch.map((item) => runSingleStep(service, context, auth, db, run, item, memories, today)));
      await new Promise(resolve => setImmediate(resolve));
      progressed = true;
      break;
    }
    if (!progressed) break;
  }
  const finalSteps = safeAll(db, 'SELECT * FROM agent_run_steps WHERE run_id=? ORDER BY seq', runId);
  const anyApproval = finalSteps.some((s) => s.status === '待审批');
  const anyFailed = finalSteps.some((s) => s.status === '失败');
  const anyPending = finalSteps.some((s) => s.status === '待执行');
  let status = run.status === '待确认' ? '执行中' : run.status;
  if (anyApproval) status = '等待审批';
  else if (!anyFailed && !anyPending) status = '已完成';
  else status = '执行中';
  const now = new Date().toISOString();
  db.prepare('UPDATE agent_runs SET status=?, updated=?, finished_at=? WHERE id=?').run(status, now, status === '已完成' ? now : '', runId);
  refreshRunTotals(db, runId);
  if (status === '已完成') computeSelfCheck(service, context, auth, db, runId, { today });
  return { ok: true, status, waiting: anyApproval ? (finalSteps.find((s) => s.status === '待审批') || {}).id : '', failed: anyFailed ? (finalSteps.find((s) => s.status === '失败') || {}).id : '', done: status === '已完成' };
}

// ---------- 自主任务调度 ----------
const workers = new WeakMap();

// SQLite retains confirmations until a worker reaches a durable stopping point.
// One Node process owns the database. Claim before the first await, including
// when new jobs arrive during a slow call.
async function drainTasks(service, auth) {
  const db = service.store.db;
  const limit = concurrency(process.env.SAFE_OFFICE_AGENT_WORKERS, 2);
  if (!workers.has(db)) workers.set(db, new Set());
  const active = workers.get(db);

  async function worker() {
    while (active.size < limit) {
      const jobs = safeAll(db, `SELECT q.run_id, r.created_by, c.project FROM agent_background q
        JOIN agent_runs r ON r.id=q.run_id
        LEFT JOIN agent_run_context c ON c.run_id=q.run_id
        ORDER BY ROW_NUMBER() OVER (PARTITION BY r.created_by ORDER BY q.queued, q.rowid),
          q.queued, q.rowid`);
      const job = jobs.find(item => !active.has(item.run_id)
        && !sessions.get(db)?.has(sessionKey(item, item.run_id)));
      if (!job) return;
      active.add(job.run_id);
      try {
        const user = directoryOf(auth).find(item => item.username === job.created_by);
        let outcome = '账号不可用';
        if (user && ['员工', '管理员', '审计员'].includes(user.role)) {
          const context = { actor: user.username, role: user.role };
          const result = await executeRun(service, context, auth, db, job.run_id);
          outcome = result.failed ? '步骤失败' : result.status || result.message;
        }
        db.prepare('DELETE FROM agent_background WHERE run_id=?').run(job.run_id);
        team.finish(db, job.run_id);
        logEvent(db, job.created_by, '后台执行结束', job.run_id, { outcome }, new Date().toISOString());
      } finally {
        active.delete(job.run_id);
      }
    }
  }

  await Promise.all(Array.from({ length: limit - active.size }, worker));
}

/** @param {any} service @param {any} context @param {any} auth @param {any} db @param {any} sched @param {any} ErrorType @param {any} notifier @param {string} today */
async function executeSchedule(service, context, auth, db, sched, ErrorType, notifier, today) {
  const now = new Date().toISOString();
  let summary = ''; let status = '成功';
  try {
    if (sched.kind === 'daily_review') {
      const review = await dailyReview(service, context, auth, ErrorType, notifier, today);
      summary = `简报已生成，待关注 ${review.totalOpen} 项，新增风险 ${review.scan.created} 条，更新 ${review.scan.updated} 条`;
    } else if (sched.kind === 'daily_brief') {
      const brief = await buildDailyBriefData(service, context, auth, today);
      saveBrief(db, sched.owner, brief);
      summary = `今日智能办公简报已生成（待关注 ${brief.totalOpen} 项）`;
    } else if (sched.kind === 'risk_scan') {
      const res = await intelCenter.handle(service, context, auth, { action: 'scan' }, ErrorType, notifier);
      summary = `风险扫描完成：新增 ${res.created} 条、更新 ${res.updated} 条`;
    } else if (sched.kind === 'workflow' || sched.kind === 'workflow_auto') {
      if (!sched.workflow_id) throw new Error('未配置工作流');
      const wf = safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', sched.workflow_id);
      if (!wf) throw new Error('工作流不存在');
      const auto = sched.kind === 'workflow_auto';
      if (auto && (wf.created_by !== sched.owner || sched.created_by !== sched.owner)) throw new Error('自动执行仅限本人配置的自有工作流');
      const goal = text(sched.goal || wf.name, MAX_GOAL);
      const runId = createRun(db, sched.owner, String(context.role || '员工'), { goal, workflowId: wf.id, source: 'schedule', auth });
      summary = `已按工作流「${wf.name}」创建任务 ${runId}（待确认）`;
      if (auto) {
        const result = await executeRun(service, context, auth, db, runId);
        if (!result.ok || result.failed) status = '失败';
        summary = `工作流「${wf.name}」${status === '失败' ? '执行失败，请检查步骤' : result.status} · ${runId}`;
      }
      try {
        await commCenter.notify(service, { actor: sched.owner, recipients: [sched.owner], title: '协同任务：' + sched.name, body: summary, link: '#/agents?tab=runs&run=' + encodeURIComponent(runId), urgency: '普通', level: '内部', category: '待办提醒', channels: ['站内'], sourceType: 'agent-schedule', sourceId: sched.id }, notifier);
      } catch { /* 通知失败不阻断 */ }
    } else {
      throw new Error('未知自主任务类型：' + sched.kind);
    }
  } catch (error) {
    status = '失败';
    summary = ((error && /** @type {any} */ (error).message) || String(error)).slice(0, 200);
  }
  db.prepare('UPDATE agent_schedules SET last_run_day=?, last_run_at=?, last_status=?, last_summary=?, updated=? WHERE id=?').run(today, now, status, summary, now, sched.id);
  try { service.auditAction(sched.owner, '智能体自主任务执行', { scheduleId: sched.id, name: sched.name, kind: sched.kind, status, summary }); } catch { /* ignore */ }
  logEvent(db, sched.owner, '自主任务执行', sched.id, { kind: sched.kind, trigger: sched.trigger, status, summary }, now);
  return { scheduleId: sched.id, name: sched.name, status, summary };
}

/**
 * 定时/条件/事件触发调度（服务端每 60 秒调用一次；同一天同一任务只执行一次）。
 * @param {any} service @param {any} auth @param {any} ErrorType @param {any} notifier @param {{today?:string,time?:string}} [nowArg]
 */
async function dispatch(service, auth, ErrorType, notifier, nowArg = {}) {
  const db = service.store.db;
  prepare(db);
  await drainTasks(service, auth);
  const cst = cstNow();
  const today = nowArg.today || cst.today;
  const time = nowArg.time || cst.time;
  const users = directoryOf(auth);
  const schedules = safeAll(db, 'SELECT * FROM agent_schedules WHERE enabled=1');
  const results = [];
  const alertCache = new Map();
  for (const sched of schedules) {
    if (sched.last_run_day === today) continue;
    const user = users.find((/** @type {any} */ u) => u.username === sched.owner);
    if (!user || !['员工', '管理员', '审计员'].includes(user.role)) continue;
    const context = { actor: sched.owner, role: user.role || '员工' };
    let due = false;
    if (sched.trigger === 'daily') due = !!sched.time && time >= sched.time;
    else if (sched.trigger === 'condition' || sched.trigger === 'event') {
      const rules = String(sched.condition || '').split(/[,\s，]+/).filter(Boolean);
      if (!rules.length) continue;
      let alerts = alertCache.get(sched.owner);
      if (!alerts) {
        try {
          const ctx = intelCenter.buildContext(service, context, auth, { today });
          alerts = OI.detectAlerts({ ...ctx.bundle, today });
        } catch { alerts = []; }
        alertCache.set(sched.owner, alerts);
      }
      due = alerts.some((a) => rules.includes(a.rule));
    }
    if (!due) continue;
    const claim = db.prepare("UPDATE agent_schedules SET last_run_day=?, last_status='执行中', last_run_at=? WHERE id=? AND enabled=1 AND last_run_day<>? AND updated=?")
      .run(today, new Date().toISOString(), sched.id, today, sched.updated);
    if (!claim.changes) continue;
    const res = await executeSchedule(service, context, auth, db, sched, ErrorType, notifier, today);
    results.push(res);
  }
  return { today, time, ran: results.length, results };
}

// ---------- 动作处理 ----------
/**
 * @param {any} service @param {{actor:string, role:string}} context @param {any} auth @param {any} input @param {any} ErrorType @param {any} [notifier]
 */
async function handle(service, context, auth, input, ErrorType, notifier = null) {
  const db = service.store.db;
  prepare(db);
  const actorName = String(context.actor || '');
  const role = String(context.role || '');
  if (!actorName) throw new ErrorType('AUTH_REQUIRED', '请先登录', 401);
  const users = directoryOf(auth);
  const usersMap = new Map(users.map((/** @type {any} */ u) => [u.username, u]));
  const me = usersMap.get(actorName) || { username: actorName, role, displayName: actorName, department: '' };
  const runDetail = (db, row, includeSources = true) => {
    const run = describeRun(db, row, resolveRunMemories(db, row, context, me.department));
    const pin = db.prepare('SELECT doc,digest FROM agent_run_contract WHERE run_id=?').get(row.id);
    if (pin) {
      run.contract = currentContract(service, context, pin);
      if (!run.contract) {
        run.contract = { unavailable: true };
        run.messages = [];
        for (const step of run.steps) step.result = { summary: changedContract };
        return run;
      }
    }
    if (includeSources) run.messages = team.history(db, row.id);
    if (includeSources && run.project) run.sources = caseMemory(service, context, run.project);
    return run;
  };
  const admin = role === '管理员';
  const auditor = role === '审计员';
  const now = new Date().toISOString();
  const today = todayIso();
  const action = typeof input?.action === 'string' ? input.action : '';
  const fail = (/** @type {string} */ message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const forbid = (/** @type {string} */ message) => { throw new ErrorType('FORBIDDEN', message, 403); };
  const notFound = (/** @type {string} */ message) => { throw new ErrorType('NOT_FOUND', message, 404); };
  const audit = (/** @type {string} */ kind, /** @type {any} */ detail, /** @type {string} */ target = '') => {
    try { service.auditAction(actorName, kind, detail); } catch { /* ignore */ }
    logEvent(db, actorName, kind, target, detail, now);
  };
  const nameOf = (/** @type {string} */ username) => displayNameOf(users, username);

  if (action === 'contract-options') {
    const { documents } = contractContext(service, context, auth, today).bundle;
    const items = documents.map(doc => ({ doc: doc.id, title: doc.title, digest: contractVersion(doc) }));
    const ready = new Set(items.map(item => item.doc));
    for (const file of service.listDocuments(context).slice(0, 120)) {
      if (!file.id.startsWith('IMP-') || file.deleted || file.owner !== actorName || ready.has(file.id)) continue;
      if (file.level === '机密' && !admin) continue;
      if (!/采购.{0,18}(合同|协议)/.test(file.title) || /纪要|录音|会议记录|评审会|通知|模板|管理办法|转写|审查报告/.test(file.title)) continue;
      if (service.getDocument(file.id, context).status === 'not-read') items.push({ doc: file.id, title: file.title, unread: true });
    }
    return { items };
  }

  if (action === 'workday') {
    const row = safeGet(db, 'SELECT * FROM agent_briefs WHERE actor=? AND date=? ORDER BY created DESC LIMIT 1', actorName, today);
    let brief = row ? { ...parseJson(row.content, {}), created: row.created } : null;
    if (input.refresh === true) {
      brief = await dailyReview(service, context, auth, ErrorType, notifier, today);
      audit('更新工作台简报', { totalOpen: brief.totalOpen, scan: brief.scan }, brief.id);
    }
    const schedule = safeGet(db, "SELECT id,time,enabled,last_status AS status FROM agent_schedules WHERE owner=? AND kind='daily_review' ORDER BY enabled DESC, updated DESC LIMIT 1", actorName);
    const runs = safeAll(db, `SELECT r.id,r.goal,r.status,
      (SELECT content FROM agent_run_notes WHERE run_id=r.id ORDER BY id DESC LIMIT 1) AS note,
      (SELECT title FROM agent_run_steps WHERE run_id=r.id AND status IN ('待执行','待审批','失败') ORDER BY seq LIMIT 1) AS nextTitle,
      (SELECT COUNT(*) FROM agent_run_steps WHERE run_id=r.id AND status='失败') AS failures
      FROM agent_runs r WHERE r.created_by=? AND r.status NOT IN ('已取消','已完成')
      ORDER BY (r.status='等待审批') DESC, r.updated DESC LIMIT 5`, actorName);
    const pending = safeGet(db, "SELECT COUNT(*) AS n FROM intel_alerts WHERE actor=? AND status='待确认'", actorName);
    return { brief, schedule: schedule || null, runs, pending: pending?.n || 0 };
  }

  if (action === 'run-note') {
    const runId = text(input.runId, 80);
    const run = safeGet(db, 'SELECT created_by FROM agent_runs WHERE id=?', runId);
    if (!run || run.created_by !== actorName) forbid('仅任务创建人可添加跟进记录');
    const content = text(input.content, 501);
    if (!content || content.length > 500) fail('跟进记录需为 1–500 字');
    db.prepare('INSERT INTO agent_run_notes(run_id,actor,content,created) VALUES (?,?,?,?)').run(runId, actorName, content, now);
    db.prepare('UPDATE agent_runs SET updated=? WHERE id=?').run(now, runId);
    audit('添加任务跟进记录', { runId }, runId);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', runId)) };
  }

  if (action === 'overview') {
    const clients = planning.models(service);
    const favs = favoriteSet(db, actorName);
    const agents = safeAll(db, 'SELECT * FROM agent_definitions ORDER BY builtin DESC, name').map((r) => agentOut(r, favs, role));
    const visibleAgents = admin ? agents : agents.filter((a) => a.enabled || a.createdBy === actorName);
    const runRows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_runs ORDER BY created DESC LIMIT 500') : safeAll(db, 'SELECT * FROM agent_runs WHERE created_by=? ORDER BY created DESC LIMIT 500', actorName);
    const runCounts = { total: runRows.length, running: 0, waiting: 0, paused: 0, completed: 0, draft: 0, failedSteps: 0 };
    for (const r of runRows) {
      if (r.status === '执行中') runCounts.running += 1;
      else if (r.status === '等待审批') runCounts.waiting += 1;
      else if (r.status === '已暂停') runCounts.paused += 1;
      else if (r.status === '已完成') runCounts.completed += 1;
      else if (r.status === '待确认') runCounts.draft += 1;
    }
    runCounts.failedSteps = Number((safeGet(db, admin || auditor ? "SELECT COUNT(*) AS n FROM agent_run_steps WHERE status='失败'" : "SELECT COUNT(*) AS n FROM agent_run_steps s JOIN agent_runs r ON r.id=s.run_id WHERE s.status='失败' AND r.created_by=?", ...(admin || auditor ? [] : [actorName])) || {}).n || 0);
    const memoryCount = listMemories(db, actorName, role, me.department || '', today, {}).length;
    const scheduleRows = admin ? safeAll(db, 'SELECT * FROM agent_schedules ORDER BY created DESC') : safeAll(db, 'SELECT * FROM agent_schedules WHERE owner=? ORDER BY created DESC', actorName);
    const workflowCount = safeAll(db, 'SELECT id FROM agent_workflows').length;
    const learningRows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_learning_items ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM agent_learning_items WHERE created_by=? ORDER BY created DESC LIMIT 100', actorName);
    const feedbackRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const adopted = feedbackRows.filter((r) => ['adopted', 'modified'].includes(r.verdict)).length;
    const latestEvalRow = admin || auditor ? safeGet(db, 'SELECT * FROM agent_eval_runs ORDER BY created DESC, id DESC LIMIT 1') : safeGet(db, 'SELECT * FROM agent_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 1', actorName);
    const todayBrief = safeGet(db, 'SELECT * FROM agent_briefs WHERE actor=? AND date=? ORDER BY created DESC LIMIT 1', actorName, today);
    return {
      me: { username: actorName, role, displayName: me.displayName || actorName, department: me.department || '' },
      planning: { available: Boolean(clients.primary), dual: Boolean(clients.primary && clients.secondary) },
      users: users.map((u) => ({ username: u.username, displayName: u.displayName, department: u.department, role: u.role })),
      agents: visibleAgents,
      counts: { agents: visibleAgents.length, enabled: visibleAgents.filter((a) => a.enabled).length, favorites: [...favs].filter((id) => visibleAgents.some((a) => a.id === id)).length },
      runs: runCounts,
      memories: { visible: memoryCount },
      schedules: { total: scheduleRows.length, enabled: scheduleRows.filter((s) => s.enabled).length, items: scheduleRows },
      workflows: { total: workflowCount },
      learning: { pending: learningRows.filter((l) => l.status === '待审核').length, total: learningRows.length },
      feedback: { total: feedbackRows.length, adopted, rejected: feedbackRows.filter((r) => r.verdict === 'rejected').length, rate: feedbackRows.length ? Math.round((adopted / feedbackRows.length) * 1000) / 1000 : null },
      latestEval: latestEvalRow ? { id: latestEvalRow.id, summary: parseJson(latestEvalRow.summary, {}), created: latestEvalRow.created } : null,
      hasBriefToday: !!todayBrief,
      edgeAgents: OA.EDGE_AGENTS,
      levels: OA.LEVELS,
      skills: OA.SKILLS,
      memoryScopes: OA.MEMORY_SCOPES,
      memoryCategories: OA.MEMORY_CATEGORIES,
      conditionRules: CONDITION_RULES,
      models: OA.MODELS,
      allowedRoles: OA.ALLOWED_ROLES,
      templates: { procurement: '采购项目评审会议', contract: '合同与采购审查', brief: '主动工作与每日简报', rectification: '整改闭环复核', meeting: '会议决议落实' },
    };
  }

  if (action === 'agents-list') {
    const favs = favoriteSet(db, actorName);
    const rows = safeAll(db, 'SELECT * FROM agent_definitions ORDER BY builtin DESC, name');
    return { agents: rows.map((r) => agentOut(r, favs, role)).filter((a) => admin || a.enabled || a.createdBy === actorName || a.favorite) };
  }

  if (action === 'agent-detail') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    const out = agentOut(row, favoriteSet(db, actorName), role);
    out.versions = safeAll(db, 'SELECT version, note, created_by, created FROM agent_versions WHERE agent_id=? ORDER BY version DESC LIMIT 20', row.id).map((v) => ({ version: v.version, note: v.note, createdBy: v.created_by, createdByName: nameOf(v.created_by), created: v.created }));
    return { agent: out };
  }

  if (action === 'agent-save') {
    const id = text(input.id, 80);
    const existing = id ? agentRow(db, id) : null;
    if (existing && existing.builtin) forbid('内置智能体不可编辑，仅可由管理员启用/停用');
    if (existing && existing.created_by !== actorName && !admin) forbid('仅创建人或管理员可编辑自定义智能体');
    const validated = OA.validateCustomAgent({ ...input, allowedRoles: input.allowedRoles || (existing ? arrayOf(existing.allowed_roles) : OA.ALLOWED_ROLES) });
    if (!validated.ok) fail(validated.errors.join('；'));
    const n = validated.normalized;
    const note = text(input.note, 120);
    if (existing) {
      const version = Number(existing.version || 1) + 1;
      db.prepare(`UPDATE agent_definitions SET name=?, emoji=?, role=?, duty=?, prompt=?, model=?, level=?, priority=?, category=?, skills=?, knowledge_scope=?, allowed_roles=?, version=?, status='已发布', updated=? WHERE id=?`)
        .run(n.name, n.emoji, n.role, n.duty, n.prompt, n.model, n.level, n.priority, n.category, JSON.stringify(n.skills), n.knowledgeScope, JSON.stringify(n.allowedRoles), version, now, existing.id);
      db.prepare('INSERT INTO agent_versions(agent_id,version,snapshot,note,created_by,created) VALUES (?,?,?,?,?,?)').run(existing.id, version, JSON.stringify({ ...agentSnapshot(existing), ...n, id: existing.id }), note || '编辑发布', actorName, now);
      audit('编辑自定义智能体', { agentId: existing.id, name: n.name, level: n.level, skills: n.skills, version }, existing.id);
      return { agent: agentOut(agentRow(db, existing.id), favoriteSet(db, actorName), role) };
    }
    const newAgentId = newId('AG');
    db.prepare(`INSERT INTO agent_definitions(id,name,emoji,role,duty,prompt,model,level,priority,skills,knowledge_scope,allowed_roles,builtin,enabled,category,version,status,created_by,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(newAgentId, n.name, n.emoji, n.role, n.duty, n.prompt, n.model, n.level, n.priority, JSON.stringify(n.skills), n.knowledgeScope, JSON.stringify(n.allowedRoles), 0, 1, n.category, 1, '已发布', actorName, now, now);
    db.prepare('INSERT INTO agent_versions(agent_id,version,snapshot,note,created_by,created) VALUES (?,?,?,?,?,?)').run(newAgentId, 1, JSON.stringify({ ...n, id: newAgentId }), note || '创建', actorName, now);
    audit('创建自定义智能体', { agentId: newAgentId, name: n.name, level: n.level, skills: n.skills, allowedRoles: n.allowedRoles }, newAgentId);
    return { agent: agentOut(agentRow(db, newAgentId), favoriteSet(db, actorName), role) };
  }

  if (action === 'agent-toggle') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    if (row.builtin && !admin) forbid('仅管理员可启用/停用内置智能体');
    if (!row.builtin && row.created_by !== actorName && !admin) forbid('仅创建人或管理员可启用/停用该智能体');
    db.prepare('UPDATE agent_definitions SET enabled=?, updated=? WHERE id=?').run(input.enabled ? 1 : 0, now, row.id);
    audit('启停智能体', { agentId: row.id, name: row.name, enabled: !!input.enabled }, row.id);
    return { agent: agentOut(agentRow(db, row.id), favoriteSet(db, actorName), role) };
  }

  if (action === 'agent-favorite') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    const exists = safeGet(db, 'SELECT 1 AS ok FROM agent_favorites WHERE actor=? AND agent_id=?', actorName, row.id);
    if (exists) db.prepare('DELETE FROM agent_favorites WHERE actor=? AND agent_id=?').run(actorName, row.id);
    else db.prepare('INSERT INTO agent_favorites(actor,agent_id,created) VALUES (?,?,?)').run(actorName, row.id, now);
    return { favorite: !exists, agent: agentOut(agentRow(db, row.id), favoriteSet(db, actorName), role) };
  }

  if (action === 'agent-history') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    return { versions: safeAll(db, 'SELECT version, note, created_by, created, snapshot FROM agent_versions WHERE agent_id=? ORDER BY version DESC LIMIT 30', row.id).map((v) => ({ version: v.version, note: v.note, createdBy: v.created_by, createdByName: nameOf(v.created_by), created: v.created, snapshot: parseJson(v.snapshot, {}) })) };
  }

  if (action === 'agent-rollback') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    if (row.builtin) forbid('内置智能体不可回滚');
    if (row.created_by !== actorName && !admin) forbid('仅创建人或管理员可回滚自定义智能体');
    const targetVersion = Number(input.version);
    const ver = safeGet(db, 'SELECT * FROM agent_versions WHERE agent_id=? AND version=?', row.id, targetVersion);
    if (!ver) notFound('版本不存在');
    const snap = parseJson(ver.snapshot, {});
    const version = Number(row.version || 1) + 1;
    db.prepare(`UPDATE agent_definitions SET name=?, emoji=?, role=?, duty=?, prompt=?, model=?, level=?, priority=?, category=?, skills=?, knowledge_scope=?, allowed_roles=?, version=?, updated=? WHERE id=?`)
      .run(snap.name || row.name, snap.emoji || row.emoji, snap.role || row.role, snap.duty || row.duty, snap.prompt || row.prompt, snap.model || row.model, snap.level || row.level, snap.priority || row.priority, snap.category || row.category, JSON.stringify(snap.skills || arrayOf(row.skills)), snap.knowledgeScope || row.knowledge_scope, JSON.stringify(snap.allowedRoles || arrayOf(row.allowed_roles)), version, now, row.id);
    const updated = agentRow(db, row.id);
    db.prepare('INSERT INTO agent_versions(agent_id,version,snapshot,note,created_by,created) VALUES (?,?,?,?,?,?)').run(row.id, version, JSON.stringify(agentSnapshot(updated)), `回滚至 v${targetVersion}`, actorName, now);
    audit('回滚智能体版本', { agentId: row.id, from: targetVersion, version }, row.id);
    return { agent: agentOut(updated, favoriteSet(db, actorName), role) };
  }

  if (action === 'agent-test') {
    const row = agentRow(db, text(input.id, 80));
    if (!row) notFound('智能体不存在');
    const check = usableAgent(db, row.id, role, actorName);
    if (!check.ok) forbid(check.message);
    const goal = text(input.goal || '测试智能体能力', MAX_GOAL);
    const ctx = intelCenter.buildContext(service, context, auth, { today });
    const memories = recallMemories(db, context, auth, goal, 3);
    const results = [];
    for (const skill of arrayOf(row.skills).slice(0, 4)) {
      const start = Date.now();
      try {
        const result = await executeSkill(service, context, auth, skill, row, goal, ctx, { memories, today });
        results.push({ skill, status: '已执行', durationMs: Date.now() - start, tokens: OA.estimateTokens(String(result.text || result.summary || '')), summary: result.summary, text: String(result.text || '').slice(0, 1200), evidence: result.evidence || [], uncertainties: result.uncertainties || [] });
      } catch (error) {
        results.push({ skill, status: '失败', durationMs: Date.now() - start, tokens: 0, summary: '执行失败：' + ((error && /** @type {any} */ (error).message) || String(error)) });
      }
    }
    audit('测试智能体', { agentId: row.id, name: row.name, goal: goal.slice(0, 60), skills: results.map((r) => r.skill) }, row.id);
    return { agent: agentOut(row, favoriteSet(db, actorName), role), goal, results, note: '测试为只读试运行，不创建任务、不发送通知、不形成正式决定。' };
  }

  if (action === 'run-create' || action === 'workflow-run') {
    let workflowId = text(input.workflowId, 80);
    let goalInput = text(input.goal, MAX_GOAL);
    const pin = input.contract;
    if (pin !== undefined) {
      if (action !== 'run-create' || workflowId || input.planning !== 'experts' ||
        typeof pin?.doc !== 'string' || !pin.doc || typeof pin.digest !== 'string' ||
        !/采购[^，。；\n]{0,18}(?:合同|协议)/.test(goalInput)) fail('请选择采购合同并使用专家交叉会审');
      if (!currentContract(service, context, pin)) fail(changedContract);
    }
    if (action === 'workflow-run' && workflowId) {
      const wf = safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', workflowId);
      if (!wf) notFound('工作流不存在');
      if (!goalInput) goalInput = wf.name;
    }
    if (!goalInput && !workflowId) fail('请填写任务目标');
    let modelSteps;
    let memories = pin ? [] : undefined;
    let competition;
    const project = text(input.project, 64);
    if (project && !service.listCases(context).items.some(item => item.id === project)
      && !listMemories(db, actorName, role, me.department, today, { scope: 'project' })
      .some(item => item.scopeKey === project)) fail('该项目没有可用的授权记忆');
    let retrieval = '';
    const compete = input.planning === 'competition';
    if (input.planning === 'experts' && action === 'run-create' && !workflowId) {
      const registry = safeAll(db, `SELECT * FROM agent_definitions WHERE enabled=1
        ORDER BY priority, builtin DESC, id`).map(agentSnapshot)
        .filter(row => OA.canUseAgent({ ...row, enabled: true }, role));
      const assigned = new Map();
      const tools = [
        [/合同|协议|法务/, 'legal.review'], [/采购|预算|财务|付款|报销/, 'finance.check'],
        [/合规|敏感|安全/, 'security.check'], [/设备|鸿蒙|巡检|WS63/i, 'device.patrol'],
        [/制度|政策/, 'knowledge.search'], [/会议|日程/, 'schedule.check'],
      ];
      const checks = tools.filter(([pattern]) => pattern.test(goalInput)).map(([, skill]) => skill);
      if (!checks.length) checks.push('evidence.verify');
      const skills = [...checks];
      if (checks.length > 1 || checks[0] !== 'device.patrol') skills.push('discussion.run');
      if (/报告|起草|草稿/.test(goalInput)) skills.push('draft.generate');
      if (/会议通知|安排.*会议/.test(goalInput)) skills.push('meeting.notice');
      modelSteps = skills.map(key => {
        const skill = OA.skillOf(key);
        const candidates = registry.filter(row => arrayOf(row.skills).includes(key)
          && OA.LEVEL_RANK[row.level] >= OA.LEVEL_RANK[skill.levelMin]);
        candidates.sort((a, b) => (assigned.get(a.id) || 0) - (assigned.get(b.id) || 0));
        const member = candidates[0];
        if (!member) fail('缺少可用专家：' + skill.name);
        assigned.set(member.id, (assigned.get(member.id) || 0) + 1);
        return { agentId: member.id, skill: key, title: skill.name, description: skill.desc,
          stage: checks.includes(key) ? '独立核查' : skill.name };
      });
    }
    if (input.planning === 'model' || compete) {
      if (workflowId || action !== 'run-create') fail('模型规划与指定工作流不能同时启用');
      if (String(input.goal).length > MAX_GOAL) fail('任务目标最多 300 字');
      if (!planning.models(service).primary) fail('模型不可用，可改选本地业务模板');
      if (compete && !planning.models(service).secondary) fail('双模型竞争需要两个不同的模型');
      if (SENSITIVE_PATTERNS.some(pattern => goalInput.match(pattern)) ||
          (await service.runtime.jevSemantic?.checkInput(goalInput))?.level === 'block') fail('请移除敏感内容后再规划');
      const agents = OA.BUILTIN_AGENTS.map(agent => agentRow(db, agent.id))
        .filter(row => row?.enabled && row.builtin && usableAgent(db, row.id, role, actorName).ok)
        .map(agentSnapshot);
      try {
        const plan = await planning.selectPlan(service, goalInput, agents, compete);
        modelSteps = plan.steps;
        if (compete) competition = { winner: plan.winner, candidates: plan.candidates, votes: plan.votes, reason: plan.reason };
      } catch {
        audit('模型规划未通过', { reason: '无法获得有效工具序列' });
        fail('模型未返回可执行的工具序列，请重试或改选本地业务模板');
      }
    }
    if (!pin && (modelSteps || project)) {
      const search = await searchMemory(db, context, me.department, goalInput, { project });
      retrieval = search.method;
      memories = search.items.slice(0, 3);
    }
    let runId;
    const source = modelSteps ? (input.planning === 'experts' ? 'experts' : 'model') : action === 'workflow-run' ? 'workflow' : 'manual';
    try {
      runId = service.store._transaction(() => {
        const id = createRun(db, actorName, role, { goal: goalInput, workflowId, source, auth, modelSteps, memories });
        if (pin) {
          contractContext(service, context, auth, today, pin);
          db.prepare('INSERT INTO agent_run_contract VALUES (?,?,?)').run(id, pin.doc, pin.digest);
        }
        if (project || competition) {
          db.prepare('INSERT INTO agent_run_context VALUES (?,?,?)').run(id, project, JSON.stringify(competition || null));
        }
        return id;
      });
    } catch (error) {
      fail(error.message || String(error));
    }
    if (modelSteps) audit(source === 'experts' ? '专家任务已委派' : '模型规划已校验', { runId, skills: modelSteps.map(step => step.skill), retrieval, winner: competition?.winner }, runId);
    audit('创建智能体任务', { runId, goal: goalInput.slice(0, 80), workflowId, template: (safeGet(db, 'SELECT template FROM agent_runs WHERE id=?', runId) || {}).template }, runId);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', runId)) };
  }

  if (action === 'case-memory') {
    const caseId = text(input.caseId, 64);
    const sources = await searchCaseMemory(service, context, caseId, text(input.q, 120));
    if (!sources) forbid('案卷不可访问');
    if (input.related === true) sources.related = projectMail.related(service, context, caseId);
    return { sources };
  }

  if (action === 'team-nodes') {
    if (!admin) forbid('仅管理员可查看节点');
    return { nodes: await team.discover() };
  }

  if (action === 'my-tasks') {
    const items = safeAll(db, `SELECT id, goal, status, template FROM agent_runs
      WHERE created_by=? ORDER BY updated DESC LIMIT 12`, actorName);
    const clients = planning.models(service);
    const projects = listMemories(db, actorName, role, me.department, today, { scope: 'project' })
      .map(item => item.scopeKey).filter(Boolean);
    const cases = service.listCases(context).items.map(({ id, title }) => ({ id, title }));
    return { items, admin, projects: [...new Set(projects)], cases, model: !!clients.primary, dual: !!clients.primary && !!clients.secondary };
  }

  if (action === 'run-background') {
    const runId = text(input.runId, 80);
    const row = safeGet(db, 'SELECT * FROM agent_runs WHERE id=? AND created_by=?', runId, actorName);
    if (!row) forbid('仅任务创建人可提交后台执行');
    const pin = db.prepare('SELECT doc,digest FROM agent_run_contract WHERE run_id=?').get(runId);
    if (pin && !currentContract(service, context, pin)) fail(changedContract);
    const resume = row.status === '已暂停' && input.resume === true;
    if (!resume && !['待确认', '执行中'].includes(row.status)) fail('当前状态不可执行，请查看任务详情');
    if (resume && runningTasks.has(runId)) fail('当前批次正在收尾，请稍后恢复');
    if (runningTasks.has(runId) || safeGet(db, 'SELECT 1 FROM agent_background WHERE run_id=?', runId)) {
      return { run: runDetail(db, row) };
    }
    if (safeGet(db, "SELECT 1 FROM agent_run_steps WHERE run_id=? AND status IN ('失败','待审批')", runId)) fail('请先处理失败或审批步骤');
    service.store._transaction(() => {
      if (resume) {
        db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(now, runId);
      }
      db.prepare('INSERT INTO agent_background(run_id,queued) VALUES (?,?)').run(runId, now);
    });
    audit(resume ? '恢复后台执行' : '确认后台执行', { runId }, runId);
    setImmediate(() => drainTasks(service, auth).catch(() => console.warn('后台智能任务等待调度重试')));
    return { run: runDetail(db, resume ? { ...row, status: '执行中', updated: now } : row) };
  }

  if (action === 'run-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_runs ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM agent_runs WHERE created_by=? ORDER BY created DESC LIMIT 100', actorName);
    return { items: rows.map((row) => runDetail(db, row, false)) };
  }

  if (action === 'run-detail') {
    const access = requireRun(db, text(input.runId || input.id, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    return { run: runDetail(db, access.row) };
  }

  if (action === 'run-execute') {
    const access = requireRun(db, text(input.runId || input.id, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可执行任务');
    if (safeGet(db, 'SELECT 1 FROM agent_background WHERE run_id=?', access.row.id)) fail('任务已提交后台执行');
    const res = await executeRun(service, context, auth, db, access.row.id);
    if (!res.ok) fail(res.message);
    audit('执行智能体任务', { runId: access.row.id, status: res.status, waiting: res.waiting, failed: res.failed }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)), status: res.status, waiting: res.waiting || '', failed: res.failed || '' };
  }

  if (action === 'run-approve') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可审批步骤');
    if (input.approved !== true) fail('需明确审批批准（approved: true）');
    const step = safeGet(db, 'SELECT * FROM agent_run_steps WHERE id=? AND run_id=?', text(input.stepId, 100), access.row.id);
    if (!step) notFound('任务步骤不存在');
    if (step.status !== '待审批') fail('步骤当前不是待审批状态：' + step.status);
    if (step.confirm_required && input.confirm !== true) fail('L4/高风险步骤需二次确认（confirm: true）');
    db.prepare("UPDATE agent_run_steps SET status='待执行', approved_by=?, approved_at=?, updated=? WHERE id=?").run(actorName, now, now, step.id);
    if (access.row.status === '等待审批') db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(now, access.row.id);
    audit('审批智能体步骤', { runId: access.row.id, stepId: step.id, title: step.title, level: step.level_required, confirm: input.confirm === true }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-skip') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可跳过步骤');
    if (['已完成', '已取消'].includes(access.row.status)) fail('任务已结束');
    const step = safeGet(db, 'SELECT * FROM agent_run_steps WHERE id=? AND run_id=?', text(input.stepId, 100), access.row.id);
    if (!step) notFound('任务步骤不存在');
    if (!['待执行', '待审批', '失败'].includes(step.status)) fail('步骤当前状态不可跳过');
    db.prepare("UPDATE agent_run_steps SET status='已跳过', result=?, updated=? WHERE id=?").run(JSON.stringify({ summary: text(input.reason, 120) || '人工跳过该步骤', text: text(input.reason, 120) || '人工跳过该步骤' }), now, step.id);
    const rest = safeAll(db, 'SELECT status FROM agent_run_steps WHERE run_id=?', access.row.id);
    if (rest.every((s) => ['已执行', '已跳过'].includes(s.status))) {
      db.prepare("UPDATE agent_runs SET status='已完成', updated=?, finished_at=? WHERE id=?").run(now, now, access.row.id);
      computeSelfCheck(service, context, auth, db, access.row.id, { today });
    } else if (access.row.status === '等待审批' && !rest.some((s) => s.status === '待审批')) {
      db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(now, access.row.id);
    }
    refreshRunTotals(db, access.row.id);
    audit('跳过智能体任务步骤', { runId: access.row.id, stepId: step.id }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-pause') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可暂停任务');
    if (!['待确认', '执行中'].includes(access.row.status)) fail('当前任务状态不可暂停：' + access.row.status);
    db.prepare("UPDATE agent_runs SET status='已暂停', updated=? WHERE id=?").run(now, access.row.id);
    db.prepare('DELETE FROM agent_background WHERE run_id=?').run(access.row.id);
    team.finish(db, access.row.id);
    audit('暂停智能体任务', { runId: access.row.id }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-resume') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可继续任务');
    if (access.row.status !== '已暂停') fail('仅已暂停任务可继续');
    db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(now, access.row.id);
    audit('继续智能体任务', { runId: access.row.id }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-cancel') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可取消任务');
    if (['已完成', '已取消'].includes(access.row.status)) fail('当前任务状态不可取消');
    db.prepare("UPDATE agent_runs SET status='已取消', updated=? WHERE id=?").run(now, access.row.id);
    db.prepare("UPDATE agent_run_steps SET status='已跳过', result=?, updated=? WHERE run_id=? AND status IN ('待执行','待审批','失败')").run(JSON.stringify({ summary: '任务已取消', text: '任务已取消' }), now, access.row.id);
    db.prepare('DELETE FROM agent_background WHERE run_id=?').run(access.row.id);
    team.finish(db, access.row.id);
    audit('取消智能体任务', { runId: access.row.id }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-retry') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可重试任务');
    if (access.row.status === '已取消' || access.row.status === '已完成') fail('任务已结束，不能重试');
    const step = safeGet(db, 'SELECT * FROM agent_run_steps WHERE id=? AND run_id=?', text(input.stepId, 100), access.row.id);
    if (!step) notFound('任务步骤不存在');
    if (step.status !== '失败') fail('仅失败步骤可重试');
    db.prepare("UPDATE agent_run_steps SET status='待执行', error='', updated=? WHERE id=?").run(now, step.id);
    db.prepare("UPDATE agent_runs SET status='执行中', updated=? WHERE id=?").run(now, access.row.id);
    audit('重试智能体任务步骤', { runId: access.row.id, stepId: step.id }, access.row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-selfcheck') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    const check = computeSelfCheck(service, context, auth, db, access.row.id, { today });
    audit('智能体任务自我检查', { runId: access.row.id, passed: !!(check && check.passed), score: check ? check.score : 0 }, access.row.id);
    return { selfCheck: check, run: runDetail(db, safeGet(db, 'SELECT * FROM agent_runs WHERE id=?', access.row.id)) };
  }

  if (action === 'run-feedback') {
    const access = requireRun(db, text(input.runId, 80), actorName, role);
    if (!access.ok) { if (access.code === 404) notFound(access.message); forbid(access.message); }
    if (access.row.created_by !== actorName && !admin) forbid('仅任务创建人或管理员可反馈');
    const verdict = ['adopted', 'modified', 'rejected'].includes(String(input.verdict)) ? String(input.verdict) : '';
    if (!verdict) fail('反馈结论必须是 adopted / modified / rejected');
    const reason = text(input.reason, 300);
    db.prepare('INSERT INTO agent_feedback(run_id,actor,verdict,reason,created) VALUES (?,?,?,?,?)').run(access.row.id, actorName, verdict, reason, now);
    let learningItem = null;
    if (verdict !== 'adopted') {
      const steps = safeAll(db, 'SELECT * FROM agent_run_steps WHERE run_id=? ORDER BY seq', access.row.id);
      const primary = steps.find((s) => s.status === '已执行') || steps[0];
      const agent = primary ? agentRow(db, primary.agent_id) : null;
      const proposal = OA.learningProposal({ goal: access.row.goal, verdict, reason, agentName: agent ? agent.name : '总控智能体' });
      const itemId = newId('LRN');
      db.prepare(`INSERT INTO agent_learning_items(id,run_id,agent_id,type,title,proposal,status,created_by,reviewed_by,reviewed_at,review_note,regression,created,updated)
        VALUES (?,?,?,?,?,?,'待审核',?,'','','','{}',?,?)`).run(itemId, access.row.id, agent ? agent.id : 'orchestrator', proposal.type, proposal.title, proposal.proposal, actorName, now, now);
      learningItem = safeGet(db, 'SELECT * FROM agent_learning_items WHERE id=?', itemId);
    }
    audit('任务人工反馈', { runId: access.row.id, verdict, reason: reason.slice(0, 80), learningId: learningItem ? learningItem.id : '' }, access.row.id);
    return { saved: true, feedback: { verdict, reason }, learningItem: learningItem ? { id: learningItem.id, title: learningItem.title, status: learningItem.status, proposal: learningItem.proposal } : null };
  }

  if (action === 'discussion-run') {
    const subject = text(input.subject || input.question || '业务风险讨论', 200);
    if (!subject) fail('请填写讨论主题');
    const discussion = await runDiscussion(service, context, auth, subject, { documentId: text(input.documentId, 80), today });
    if (input.dual === true) {
      discussion.consensus = await planning.consult(service, discussion);
      audit('双模型处置建议', { status: discussion.consensus.status, votes: discussion.consensus.votes.length });
    }
    const id = newId('DSC');
    db.prepare('INSERT INTO agent_discussions(id,actor,subject,document_id,result,created) VALUES (?,?,?,?,?,?)').run(id, actorName, subject, discussion.document ? discussion.document.id : '', JSON.stringify(discussion), now);
    audit('多智能体讨论', { discussionId: id, subject: subject.slice(0, 80), opinions: discussion.opinions.length, verification: discussion.verification, recommendation: discussion.synthesis.recommendation }, id);
    return { discussion: { ...discussion, id } };
  }

  if (action === 'discussion-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_discussions ORDER BY created DESC LIMIT 30') : safeAll(db, 'SELECT * FROM agent_discussions WHERE actor=? ORDER BY created DESC LIMIT 30', actorName);
    return { items: rows.map((r) => ({ id: r.id, actor: r.actor, actorName: nameOf(r.actor), subject: r.subject, documentId: r.document_id, created: r.created, result: parseJson(r.result, {}) })) };
  }

  if (action === 'memory-list') {
    const options = { scope: text(input.scope, 20), category: text(input.category, 20), q: text(input.q, 80), includeExpired: input.includeExpired === true };
    if (options.q && input.semantic === true) {
      const result = await searchMemory(db, context, me.department, options.q, { ...options, q: '' });
      return { memories: result.items, method: result.method, scopes: OA.MEMORY_SCOPES, categories: OA.MEMORY_CATEGORIES, today };
    }
    return { memories: listMemories(db, actorName, role, me.department || '', today, options), scopes: OA.MEMORY_SCOPES, categories: OA.MEMORY_CATEGORIES, today };
  }

  if (action === 'memory-save') {
    const id = text(input.id, 80);
    const existing = id ? safeGet(db, 'SELECT * FROM agent_memories WHERE id=?', id) : null;
    if (existing) {
      const owner = existing.owner || '';
      const canEdit = admin || owner === actorName || (existing.scope === 'department' && existing.scope_key === me.department);
      if (!canEdit) forbid('无权修改该记忆');
    }
    const scopeRaw = ['personal', 'project', 'department', 'enterprise'].includes(String(input.scope)) ? String(input.scope) : (existing ? existing.scope : 'personal');
    if (scopeRaw === 'enterprise' && !admin) forbid('仅管理员可维护企业级记忆');
    if (!existing && scopeRaw === 'department' && !admin && text(input.scopeKey, 60) !== (me.department || '')) forbid('仅管理员或本部门成员可新增部门记忆');
    const title = text(input.title, 80); const content = text(input.content, 2000);
    if (!title) fail('请填写记忆标题');
    if (!content) fail('请填写记忆内容');
    const category = OA.MEMORY_CATEGORIES.includes(String(input.category)) ? String(input.category) : '其他';
    let scopeKey = text(input.scopeKey, 60);
    if (scopeRaw === 'department') scopeKey = admin && scopeKey ? scopeKey : (me.department || scopeKey);
    if (scopeRaw === 'personal') scopeKey = actorName;
    if (scopeRaw === 'enterprise') scopeKey = 'enterprise';
    const tags = Array.isArray(input.tags) ? input.tags.filter((/** @type {any} */ t) => typeof t === 'string').map((t) => t.trim().slice(0, 20)).filter(Boolean).slice(0, 8) : String(input.tags || '').split(/[，,\s]+/).filter(Boolean).slice(0, 8);
    const audience = Array.isArray(input.audience) ? input.audience.filter((/** @type {any} */ u) => typeof u === 'string' && usersMap.has(u)).slice(0, 20) : [];
    if (input.expiresAt && !DATE_RE.test(String(input.expiresAt))) fail('有效期格式应为 YYYY-MM-DD');
    const expiresAt = input.expiresAt ? String(input.expiresAt) : '';
    const source = text(input.source, 120) || (existing ? existing.source : 'manual');
    if (existing) {
      db.prepare('UPDATE agent_memories SET scope=?, scope_key=?, category=?, title=?, content=?, tags=?, source=?, audience=?, expires_at=?, updated=? WHERE id=?')
        .run(scopeRaw, scopeKey, category, title, content, JSON.stringify(tags), source, JSON.stringify(audience), expiresAt, now, existing.id);
      audit('修改智能体记忆', { id: existing.id, scope: scopeRaw, category }, existing.id);
      return { memory: memoryOut(safeGet(db, 'SELECT * FROM agent_memories WHERE id=?', existing.id), today) };
    }
    const newMemoryId = newId('MEM');
    db.prepare('INSERT INTO agent_memories(id,scope,scope_key,category,title,content,tags,source,owner,audience,expires_at,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(newMemoryId, scopeRaw, scopeKey, category, title, content, JSON.stringify(tags), source, actorName, JSON.stringify(audience), expiresAt, now, now);
    audit('新增智能体记忆', { id: newMemoryId, scope: scopeRaw, scopeKey, category }, newMemoryId);
    return { memory: memoryOut(safeGet(db, 'SELECT * FROM agent_memories WHERE id=?', newMemoryId), today) };
  }

  if (action === 'memory-delete') {
    const row = safeGet(db, 'SELECT * FROM agent_memories WHERE id=?', text(input.id, 80));
    if (!row) notFound('记忆不存在');
    if (row.owner !== actorName && !admin) forbid('仅记忆所有者或管理员可删除');
    db.prepare('DELETE FROM agent_memories WHERE id=?').run(row.id);
    audit('删除智能体记忆', { id: row.id, scope: row.scope }, row.id);
    return { deleted: true };
  }

  if (action === 'brief') {
    let row = safeGet(db, 'SELECT * FROM agent_briefs WHERE actor=? AND date=? ORDER BY created DESC LIMIT 1', actorName, today);
    if (!row || input.refresh === true) {
      const brief = await buildDailyBriefData(service, context, auth, today);
      const saved = saveBrief(db, actorName, brief);
      audit('生成今日智能办公简报', { briefId: saved.id, totalOpen: saved.totalOpen }, saved.id);
      return { brief: saved };
    }
    return { brief: { ...parseJson(row.content, {}), id: row.id, created: row.created } };
  }

  if (action === 'schedule-save') {
    const id = text(input.id, 80);
    const existing = id ? safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', id) : null;
    if (existing && existing.owner !== actorName && !admin) forbid('仅任务所有者或管理员可编辑');
    const owner = existing ? existing.owner : (admin && input.owner && usersMap.has(String(input.owner)) ? String(input.owner) : actorName);
    const name = text(input.name, 60);
    if (!name) fail('请填写自主任务名称');
    const kind = ['daily_brief', 'risk_scan', 'workflow', 'workflow_auto', 'daily_review'].includes(String(input.kind)) ? String(input.kind) : 'daily_brief';
    const trigger = ['daily', 'condition', 'event'].includes(String(input.trigger)) ? String(input.trigger) : 'daily';
    const time = TIME_RE.test(String(input.time || '08:30')) ? String(input.time || '08:30') : '08:30';
    const rules = String(input.condition || '').split(/[,\s，]+/).filter((r) => CONDITION_RULES.includes(r));
    if ((trigger === 'condition' || trigger === 'event') && !rules.length) fail('条件/事件触发需选择至少一个有效规则：' + CONDITION_RULES.join('、'));
    const workflowId = text(input.workflowId, 80);
    if (kind === 'daily_review') {
      if (trigger !== 'daily' || owner !== actorName) fail('每日巡检仅支持本人定时运行');
      const duplicate = safeGet(db, "SELECT id FROM agent_schedules WHERE owner=? AND kind='daily_review' AND id<>?", owner, id);
      if (duplicate) fail('已有每日巡检，请刷新后编辑');
    }
    if (kind === 'workflow' || kind === 'workflow_auto') {
      const wf = safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', workflowId);
      if (!wf) fail('请选择有效的工作流');
      if (kind === 'workflow_auto' && (owner !== actorName || wf.created_by !== owner || !wf.enabled || (existing && existing.created_by !== owner))) {
        forbid('自动执行仅限本人创建并已启用的工作流');
      }
    }
    if (existing) {
      db.prepare('UPDATE agent_schedules SET name=?, owner=?, kind=?, trigger=?, time=?, condition=?, goal=?, workflow_id=?, enabled=?, updated=? WHERE id=?')
        .run(name, owner, kind, trigger, time, rules.join(','), text(input.goal, MAX_GOAL), workflowId, input.enabled === false ? 0 : 1, now, existing.id);
      audit('修改自主任务', { scheduleId: existing.id, name, kind, trigger, time }, existing.id);
      return { schedule: scheduleOut(safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', existing.id), usersMap) };
    }
    const newIdValue = newId('SCH');
    db.prepare('INSERT INTO agent_schedules(id,name,owner,kind,trigger,time,condition,goal,workflow_id,enabled,last_run_day,last_run_at,last_status,last_summary,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(newIdValue, name, owner, kind, trigger, time, rules.join(','), text(input.goal, MAX_GOAL), workflowId, input.enabled === false ? 0 : 1, '', '', '', '', actorName, now, now);
    audit('创建自主任务', { scheduleId: newIdValue, name, owner, kind, trigger, time }, newIdValue);
    return { schedule: scheduleOut(safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', newIdValue), usersMap) };
  }

  if (action === 'schedule-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_schedules ORDER BY created DESC') : safeAll(db, 'SELECT * FROM agent_schedules WHERE owner=? ORDER BY created DESC', actorName);
    return { schedules: rows.map((s) => scheduleOut(s, usersMap)), conditionRules: CONDITION_RULES };
  }

  if (action === 'schedule-toggle') {
    const row = safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', text(input.id, 80));
    if (!row) notFound('自主任务不存在');
    if (row.owner !== actorName && !admin) forbid('仅任务所有者或管理员可启停');
    db.prepare('UPDATE agent_schedules SET enabled=?, updated=? WHERE id=?').run(input.enabled ? 1 : 0, now, row.id);
    audit('启停自主任务', { scheduleId: row.id, enabled: !!input.enabled }, row.id);
    return { schedule: scheduleOut(safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', row.id), usersMap) };
  }

  if (action === 'schedule-delete') {
    const row = safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', text(input.id, 80));
    if (!row) notFound('自主任务不存在');
    if (row.owner !== actorName && !admin) forbid('仅任务所有者或管理员可删除');
    db.prepare('DELETE FROM agent_schedules WHERE id=?').run(row.id);
    audit('删除自主任务', { scheduleId: row.id, name: row.name }, row.id);
    return { deleted: true };
  }

  if (action === 'schedule-run') {
    const row = safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', text(input.id, 80));
    if (!row) notFound('自主任务不存在');
    if (row.owner !== actorName && !admin) forbid('仅任务所有者或管理员可立即运行');
    const ownerUser = usersMap.get(row.owner);
    if (!ownerUser || !['员工', '管理员', '审计员'].includes(ownerUser.role)) forbid('任务所有者已停用或岗位权限已变更');
    const claim = db.prepare(`UPDATE agent_schedules SET last_run_day=?,last_run_at=?,last_status='执行中'
      WHERE id=? AND (last_status<>'执行中' OR last_run_day<>?)`).run(today, now, row.id, today);
    if (!claim.changes) fail('任务正在执行');
    const res = await executeSchedule(service, { actor: row.owner, role: ownerUser.role || '员工' }, auth, db, row, ErrorType, notifier, today);
    return { result: res, schedule: scheduleOut(safeGet(db, 'SELECT * FROM agent_schedules WHERE id=?', row.id), usersMap) };
  }

  if (action === 'workflow-list') {
    const rows = safeAll(db, 'SELECT * FROM agent_workflows ORDER BY updated DESC LIMIT 100');
    return { workflows: rows.map((w) => workflowOut(db, w, usersMap)) };
  }

  if (action === 'workflow-save' || action === 'workflow-check') {
    const id = text(input.id, 80);
    const existing = id ? safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', id) : null;
    if (existing && existing.created_by !== actorName && !admin) forbid('仅创建人或管理员可编辑工作流');
    const name = text(input.name, 60);
    if (name.length < 2) fail('工作流名称需为 2–60 字');
    const rawSteps = Array.isArray(input.steps) ? input.steps : [];
    if (!rawSteps.length || rawSteps.length > 12) fail('工作流步骤需为 1–12 个');
    const steps = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i] || {};
      const agentRowHit = agentRow(db, text(raw.agentId, 80));
      if (!agentRowHit) fail('第 ' + (i + 1) + ' 步智能体不存在：' + raw.agentId);
      const agentSkills = arrayOf(agentRowHit.skills);
      const skill = text(raw.skill, 60) || agentSkills[0];
      if (!agentSkills.includes(skill)) fail(`第 ${i + 1} 步技能「${skill}」未绑定到智能体「${agentRowHit.name}」`);
      const skillMeta = OA.skillOf(skill);
      if (!skillMeta) fail('第 ' + (i + 1) + ' 步技能无效：' + skill);
      if (OA.LEVEL_RANK[skillMeta.levelMin] > OA.LEVEL_RANK[agentRowHit.level]) fail(`第 ${i + 1} 步技能需要 ${skillMeta.levelMin}，高于智能体等级 ${agentRowHit.level}`);
      const risk = skillMeta.risk === '高' ? '高' : text(raw.risk, 10) || skillMeta.risk;
      steps.push({
        seq: i + 1, agentId: agentRowHit.id, skill, title: text(raw.title, 120) || `${agentRowHit.name}：${skillMeta.name}`,
        description: text(raw.description, 400) || skillMeta.desc, risk, stage: text(raw.stage, 30) || ('阶段 ' + (i + 1)),
        levelRequired: skillMeta.levelMin, requiresApproval: skillMeta.levelMin === 'L4' || risk === '高', confirmRequired: skillMeta.levelMin === 'L4', fromWorkflow: true,
      });
    }
    if (action === 'workflow-check') {
      for (const step of steps) {
        const access = usableAgent(db, step.agentId, role, actorName);
        if (!access.ok) fail(access.message);
      }
      return { steps };
    }
    const desc = text(input.description, 300);
    if (existing) {
      const version = Number(existing.version || 1) + 1;
      db.prepare('UPDATE agent_workflows SET name=?, description=?, steps=?, enabled=?, version=?, updated=? WHERE id=?').run(name, desc, JSON.stringify(steps), input.enabled === false ? 0 : 1, version, now, existing.id);
      audit('编辑工作流', { workflowId: existing.id, name, steps: steps.length, version }, existing.id);
      return { workflow: workflowOut(db, safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', existing.id), usersMap) };
    }
    const wfId = newId('WFL');
    db.prepare('INSERT INTO agent_workflows(id,name,description,steps,enabled,version,created_by,created,updated) VALUES (?,?,?,?,?,?,?,?,?)').run(wfId, name, desc, JSON.stringify(steps), input.enabled === false ? 0 : 1, 1, actorName, now, now);
    audit('创建工作流', { workflowId: wfId, name, steps: steps.length }, wfId);
    return { workflow: workflowOut(db, safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', wfId), usersMap) };
  }

  if (action === 'workflow-delete') {
    const row = safeGet(db, 'SELECT * FROM agent_workflows WHERE id=?', text(input.id, 80));
    if (!row) notFound('工作流不存在');
    if (row.created_by !== actorName && !admin) forbid('仅创建人或管理员可删除工作流');
    db.prepare('DELETE FROM agent_workflows WHERE id=?').run(row.id);
    audit('删除工作流', { workflowId: row.id, name: row.name }, row.id);
    return { deleted: true };
  }

  if (action === 'learning-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_learning_items ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM agent_learning_items WHERE created_by=? ORDER BY created DESC LIMIT 100', actorName);
    return { items: rows.map((row) => ({ id: row.id, runId: row.run_id, agentId: row.agent_id, type: row.type, title: row.title, proposal: row.proposal, status: row.status, createdBy: row.created_by, createdByName: nameOf(row.created_by), reviewedBy: row.reviewed_by, reviewedByName: nameOf(row.reviewed_by), reviewedAt: row.reviewed_at, reviewNote: row.review_note, regression: parseJson(row.regression, {}), created: row.created, updated: row.updated })), pending: rows.filter((r) => r.status === '待审核').length };
  }

  if (action === 'learning-review') {
    if (!admin) forbid('仅管理员可审核发布学习建议');
    const row = safeGet(db, 'SELECT * FROM agent_learning_items WHERE id=?', text(input.id, 80));
    if (!row) notFound('学习建议不存在');
    if (row.status !== '待审核') fail('该建议已处理：' + row.status);
    const decision = input.decision === 'approve' ? 'approve' : input.decision === 'reject' ? 'reject' : '';
    if (!decision) fail('decision 必须是 approve 或 reject');
    const note = text(input.note, 200);
    if (decision === 'reject') {
      db.prepare("UPDATE agent_learning_items SET status='已驳回', reviewed_by=?, reviewed_at=?, review_note=?, updated=? WHERE id=?").run(actorName, now, note, now, row.id);
      audit('驳回学习建议', { learningId: row.id, note }, row.id);
      return { item: safeGet(db, 'SELECT * FROM agent_learning_items WHERE id=?', row.id) };
    }
    const feedbackRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const evalResult = await OA.runQualitySamples({ feedbackRows });
    const regression = { accuracy: evalResult.summary.accuracy, passed: evalResult.summary.passed, total: evalResult.summary.total, falsePositives: evalResult.summary.falsePositives, falseNegatives: evalResult.summary.falseNegatives, citations: evalResult.summary.citations, humanAdoption: evalResult.summary.humanAdoption, generatedAt: evalResult.generatedAt };
    const regressionOk = evalResult.summary.accuracy === 1 && evalResult.summary.falsePositives === 0 && evalResult.summary.falseNegatives === 0;
    if (!regressionOk) {
      db.prepare("UPDATE agent_learning_items SET status='回归未通过', reviewed_by=?, reviewed_at=?, review_note=?, regression=?, updated=? WHERE id=?").run(actorName, now, note, JSON.stringify(regression), now, row.id);
      audit('学习建议回归未通过', { learningId: row.id, accuracy: regression.accuracy }, row.id);
      return { item: safeGet(db, 'SELECT * FROM agent_learning_items WHERE id=?', row.id), regression, applied: false };
    }
    const experienceId = newId('EXP');
    const content = row.proposal + (note ? `（管理员审核备注：${note}）` : '');
    db.prepare('INSERT INTO agent_experiences(id,agent_id,content,source_run_id,learning_id,approved_by,enabled,created) VALUES (?,?,?,?,?,?,1,?)').run(experienceId, row.agent_id || 'orchestrator', content, row.run_id, row.id, actorName, now);
    db.prepare("UPDATE agent_learning_items SET status='已发布', reviewed_by=?, reviewed_at=?, review_note=?, regression=?, updated=? WHERE id=?").run(actorName, now, note, JSON.stringify(regression), now, row.id);
    audit('发布学习经验', { learningId: row.id, experienceId, agentId: row.agent_id, regression: { accuracy: regression.accuracy, passed: regression.passed } }, row.id);
    return { item: safeGet(db, 'SELECT * FROM agent_learning_items WHERE id=?', row.id), regression, applied: true, experienceId };
  }

  if (action === 'quality-eval') {
    const feedbackRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const result = await OA.runQualitySamples({ feedbackRows });
    const runIdVal = newId('AEV');
    db.prepare('INSERT INTO agent_eval_runs(id,actor,summary,cases,created) VALUES (?,?,?,?,?)').run(runIdVal, actorName, JSON.stringify(result.summary), JSON.stringify(result.cases), now);
    audit('运行智能体质量评测', { runId: runIdVal, accuracy: result.summary.accuracy, passed: result.summary.passed, total: result.summary.total, citations: result.summary.citations, fp: result.summary.falsePositives, fn: result.summary.falseNegatives, adoption: result.summary.humanAdoption }, runIdVal);
    const history = (admin || auditor ? safeAll(db, 'SELECT id,actor,summary,created FROM agent_eval_runs ORDER BY created DESC, id DESC LIMIT 10') : safeAll(db, 'SELECT id,actor,summary,created FROM agent_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 10', actorName)).map((row) => ({ id: row.id, actor: row.actor, actorName: nameOf(row.actor), summary: parseJson(row.summary, {}), created: row.created }));
    return { run: { id: runIdVal, ...result }, history };
  }

  if (action === 'quality-runs') {
    const rows = admin || auditor ? safeAll(db, 'SELECT id,actor,summary,created FROM agent_eval_runs ORDER BY created DESC, id DESC LIMIT 20') : safeAll(db, 'SELECT id,actor,summary,created FROM agent_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 20', actorName);
    return { items: rows.map((row) => ({ id: row.id, actor: row.actor, actorName: nameOf(row.actor), summary: parseJson(row.summary, {}), created: row.created })) };
  }

  if (action === 'audit-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM agent_events ORDER BY id DESC LIMIT 60') : safeAll(db, 'SELECT * FROM agent_events WHERE actor=? ORDER BY id DESC LIMIT 60', actorName);
    return { items: rows.map((row) => ({ id: row.id, actor: row.actor, actorName: nameOf(row.actor), action: row.action, target: row.target, detail: parseJson(row.detail, {}), created: row.created })) };
  }

  fail('未知操作：' + action);
}

/** @param {any} row @param {Map<string, any>} usersMap */
function scheduleOut(row, usersMap) {
  const user = usersMap.get(row.owner);
  return {
    id: row.id, name: row.name, owner: row.owner, ownerName: user ? user.displayName : row.owner, kind: row.kind, trigger: row.trigger,
    time: row.time, condition: row.condition ? String(row.condition).split(',') : [], goal: row.goal || '', workflowId: row.workflow_id || '',
    enabled: !!row.enabled, lastRunDay: row.last_run_day || '', lastRunAt: row.last_run_at || '', lastStatus: row.last_status || '',
    lastSummary: row.last_summary || '', createdBy: row.created_by, created: row.created, updated: row.updated,
  };
}

/** @param {any} db @param {any} row @param {Map<string, any>} usersMap */
function workflowOut(db, row, usersMap) {
  const steps = arrayOf(parseJson(row.steps, [])).map((s, index) => {
    const agent = agentRow(db, s.agentId || s.agent_id || '');
    const skill = OA.skillOf(s.skill) || {};
    return {
      seq: s.seq || index + 1, agentId: s.agentId || s.agent_id || '', agentName: agent ? agent.name : (s.agentId || ''), agentEmoji: agent ? agent.emoji : '🤖',
      skill: s.skill || '', skillName: skill.name || s.skill || '', title: s.title || '', description: s.description || '', risk: s.risk || '低',
      stage: s.stage || '执行', levelRequired: s.levelRequired || skill.levelMin || 'L0', requiresApproval: !!s.requiresApproval, confirmRequired: !!s.confirmRequired,
    };
  });
  return {
    id: row.id, name: row.name, description: row.description || '', steps, enabled: !!row.enabled, version: Number(row.version || 1),
    createdBy: row.created_by, createdByName: (usersMap.get(row.created_by) || {}).displayName || row.created_by, created: row.created, updated: row.updated,
  };
}

module.exports = {
  prepare, handle, dispatch, drainTasks, requireRun, currentContract, executeSkill, executeRun, createRun, runDiscussion, buildDailyBriefData, recordDelivery,
  saveBrief, listMemories, recallMemories, computeSelfCheck, findMeetingConflicts, sourceTextOf, agentRow, usableAgent, agentOut,
};
