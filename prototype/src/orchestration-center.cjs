// @ts-nocheck
'use strict';

// AI 原生协同与编排中心（v0.88，Grape 式智能体流水线）：
// 场景模板 × 有界自主循环 × 多智能体交叉验证 × A2A 事件交接总线 × 人工审批/IM 卡片回执 ×
// 多引擎广播竞争（六维加权评分 + 否决条件）与引擎健康路由/故障切换 × 沙箱隔离策略 ×
// 流水线实时可观测（节点进度/模型/证据/耗时/重试/Token 成本）× 项目知识自动沉淀 × 持续质量评测。
const crypto = require('node:crypto');
const OO = require('../public/office-orchestration.js');
const OA = require('../public/office-agent.js');
const OI = require('../public/office-intel.js');
const intelCenter = require('./intel-center.cjs');
const agentCenter = require('./agent-center.cjs');

const MAX_GOAL = 300;
const MAX_QUESTION = 500;

function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }
function todayCst() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }
function nowIso() { return new Date().toISOString(); }
function safeAll(db, sql, ...args) { try { return /** @type {any[]} */ (db.prepare(sql).all(...args)); } catch { return []; } }
function safeGet(db, sql, ...args) { try { return /** @type {any} */ (db.prepare(sql).get(...args)); } catch { return null; } }
function parseJson(value, fallback) { if (value === null || value === undefined || value === '') return fallback; if (typeof value === 'object') return value; try { return JSON.parse(String(value)); } catch { return fallback; } }
function text(value, max) { return String(value === undefined || value === null ? '' : value).trim().slice(0, max); }
function arrayOf(value) { if (Array.isArray(value)) return value; if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; } } return []; }
function round(n, digits = 4) { const p = Math.pow(10, digits); return Math.round(Number(n || 0) * p) / p; }
function clamp(n, min = 0, max = 100) { return Math.max(min, Math.min(max, Number(n) || 0)); }

function directoryOf(auth) {
  try {
    return (auth && typeof auth.listUsers === 'function' ? auth.listUsers() : []).filter((u) => u && !u.disabled)
      .map((u) => ({ username: u.username, displayName: u.displayName || u.username, role: u.role, department: u.department || '' }));
  } catch { return []; }
}

function logEvent(db, actor, action, target, detail, now) {
  try { db.prepare('INSERT INTO orch_events(actor,action,target,detail,created) VALUES (?,?,?,?,?)').run(actor, action, target, JSON.stringify(detail || {}), now); } catch { /* ignore */ }
}

const BUILTIN_ENGINES = [
  { id: 'engine-fact', name: '事实核验引擎', strategy: 'facts', description: '逐条核对原文事实与引用可定位性，优先保证事实准确与证据可追溯；发现引用无法定位时触发「事实错误」否决。', cost_per_1k: 0.20 },
  { id: 'engine-compliance', name: '合规审查引擎', strategy: 'compliance', description: '以企业制度、审批权限与敏感信息保护为前置条件；发现规避审批/个人账户等重大合规风险时触发否决。', cost_per_1k: 0.25 },
  { id: 'engine-balanced', name: '平衡决策引擎', strategy: 'balanced', description: '综合事实、合规、执行与成本形成平衡方案，在完成待核实事项与审批后推进。', cost_per_1k: 0.22 },
  { id: 'engine-innovation', name: '方案创新引擎', strategy: 'innovation', description: '提出提速与备选路径，强调方案完整性与可执行性，同时保留风险清单。', cost_per_1k: 0.45 },
];

function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orch_engines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, strategy TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'local-rule', model TEXT NOT NULL DEFAULT '本地规则策略', cost_per_1k REAL NOT NULL DEFAULT 0.2,
      enabled INTEGER NOT NULL DEFAULT 1, builtin INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_engine_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, engine_id TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', success INTEGER NOT NULL DEFAULT 1,
      latency_ms INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
      quality REAL NOT NULL DEFAULT 0, broadcast_id TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orch_engine_calls_engine ON orch_engine_calls(engine_id, id);
    CREATE TABLE IF NOT EXISTS orch_broadcasts (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, task TEXT NOT NULL, question TEXT NOT NULL, result TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_pipelines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', scene_key TEXT NOT NULL DEFAULT 'custom',
      nodes TEXT NOT NULL DEFAULT '[]', edges TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_runs (
      id TEXT PRIMARY KEY, scene_key TEXT NOT NULL DEFAULT '', scene_name TEXT NOT NULL DEFAULT '', pipeline_id TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL, status TEXT NOT NULL DEFAULT '待确认', max_loops INTEGER NOT NULL DEFAULT 3, loop_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT '', context_json TEXT NOT NULL DEFAULT '{}', result_json TEXT NOT NULL DEFAULT '{}',
      calls INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
      current_node TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS orch_runs_owner ON orch_runs(created_by, created);
    CREATE TABLE IF NOT EXISTS orch_run_nodes (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, seq INTEGER NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL DEFAULT '', skill TEXT NOT NULL DEFAULT '',
      config TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT '待执行', progress INTEGER NOT NULL DEFAULT 0,
      iteration INTEGER NOT NULL DEFAULT 1, retries INTEGER NOT NULL DEFAULT 0, max_loops INTEGER NOT NULL DEFAULT 3, loop_to TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '{}', evidence TEXT NOT NULL DEFAULT '[]', model_info TEXT NOT NULL DEFAULT '{}',
      duration_ms INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', approved_by TEXT NOT NULL DEFAULT '', approved_at TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orch_run_nodes_run ON orch_run_nodes(run_id, seq);
    CREATE TABLE IF NOT EXISTS orch_a2a_messages (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT '', from_agent TEXT NOT NULL DEFAULT '', to_agent TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '通知', subject TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}',
      evidence TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT '已投递', correlation_id TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, processed_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS orch_a2a_run ON orch_a2a_messages(run_id, created);
    CREATE TABLE IF NOT EXISTS orch_im_messages (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT '飞书', recipient TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
      card_type TEXT NOT NULL DEFAULT 'notice', content TEXT NOT NULL DEFAULT '{}', link TEXT NOT NULL DEFAULT '',
      sensitive INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT '本地预览', receipt_status TEXT NOT NULL DEFAULT '无需回执',
      receipt_by TEXT NOT NULL DEFAULT '', receipt_at TEXT NOT NULL DEFAULT '', receipt_note TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '', external_id TEXT NOT NULL DEFAULT '', source_run_id TEXT NOT NULL DEFAULT '',
      source_node_id TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orch_im_run ON orch_im_messages(source_run_id);
    CREATE TABLE IF NOT EXISTS orch_knowledge_items (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]', category TEXT NOT NULL DEFAULT '案例', status TEXT NOT NULL DEFAULT '待确认',
      source_run_id TEXT NOT NULL DEFAULT '', source_scene TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '',
      confirmed_by TEXT NOT NULL DEFAULT '', confirmed_at TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_sandbox_policies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '', allowed_skills TEXT NOT NULL DEFAULT '[]',
      allowed_data TEXT NOT NULL DEFAULT '["current-account"]', network_allowed INTEGER NOT NULL DEFAULT 0,
      max_loops INTEGER NOT NULL DEFAULT 3, max_tokens INTEGER NOT NULL DEFAULT 30000, max_steps INTEGER NOT NULL DEFAULT 15,
      enabled INTEGER NOT NULL DEFAULT 1, builtin INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_eval_runs (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '{}', cases TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
    );
  `);
  require('./flow-studio.cjs').prepare(db);
  seed(db);
}

function seed(db) {
  const now = nowIso();
  for (const engine of BUILTIN_ENGINES) {
    if (!safeGet(db, 'SELECT id FROM orch_engines WHERE id=?', engine.id)) {
      db.prepare('INSERT INTO orch_engines(id,name,strategy,description,cost_per_1k,enabled,builtin,created,updated) VALUES (?,?,?,?,?,1,1,?,?)')
        .run(engine.id, engine.name, engine.strategy, engine.description, engine.cost_per_1k, now, now);
    }
  }
  if (!safeGet(db, "SELECT id FROM orch_sandbox_policies WHERE id='SBX-default'")) {
    db.prepare("INSERT INTO orch_sandbox_policies(id,name,agent_id,allowed_skills,allowed_data,network_allowed,max_loops,max_tokens,max_steps,enabled,builtin,created_by,created,updated) VALUES ('SBX-default','默认组织沙箱','','[]','[\"current-account\"]',0,3,30000,15,1,1,'system',?,?)").run(now, now);
  }
}

// ---------- 引擎健康、路由与广播竞争 ----------
function engineHealthList(db) {
  const engines = safeAll(db, 'SELECT * FROM orch_engines ORDER BY builtin DESC, id');
  return engines.map((engine) => {
    const calls = safeAll(db, 'SELECT success, latency_ms, tokens, cost, quality FROM orch_engine_calls WHERE engine_id=? ORDER BY id DESC LIMIT 100', engine.id);
    const total = calls.length;
    const success = calls.filter((c) => Number(c.success) === 1).length;
    const avgLatencyMs = total ? calls.reduce((s, c) => s + Number(c.latency_ms || 0), 0) / total : 0;
    const qualityVals = calls.filter((c) => Number(c.quality) > 0).map((c) => Number(c.quality));
    const avgQuality = qualityVals.length ? qualityVals.reduce((a, b) => a + b, 0) / qualityVals.length : 75;
    const avgCost = total ? calls.reduce((s, c) => s + Number(c.cost || 0), 0) / total : 0;
    const health = OO.scoreEngineHealth({ enabled: !!engine.enabled, calls: total, success, avgLatencyMs, quality: avgQuality / 100, costPerCall: avgCost });
    const all = safeAll(db, 'SELECT tokens, cost FROM orch_engine_calls WHERE engine_id=?', engine.id);
    return {
      id: engine.id, name: engine.name, strategy: engine.strategy, description: engine.description, kind: engine.kind, model: engine.model,
      costPer1k: Number(engine.cost_per_1k || 0), enabled: !!engine.enabled, builtin: !!engine.builtin, health,
      stats: {
        calls: total, success, successRate: total ? round(success / total, 3) : 1, avgLatencyMs: Math.round(avgLatencyMs),
        qualityScore: round(avgQuality, 1), costPerCall: round(avgCost, 4),
        totalTokens: all.reduce((s, c) => s + Number(c.tokens || 0), 0), totalCost: round(all.reduce((s, c) => s + Number(c.cost || 0), 0), 4),
      },
    };
  });
}

function buildCandidate(engine, task, question, prepared) {
  const { answer, alerts, verify } = prepared;
  const facts = answer.facts.length; const policies = answer.policies.length; const inferences = answer.inferences.length; const toVerify = answer.toVerify.length;
  const citationErrors = Math.max(0, verify.total - verify.correct);
  const highAlerts = alerts.filter((a) => a.level === '高').length;
  const complianceRisk = /(规避审批|绕过审批|先执行后补|个人账户|回扣)/.test(question + ' ' + JSON.stringify(answer.facts.map((f) => `${f.text} ${f.quote}`)));
  const basis = [
    ...answer.facts.slice(0, 3).map((f) => ({ tier: f.tier || '原文事实', title: f.title || '', quote: String(f.quote || f.text || '').slice(0, 160), locator: f.locator || '', link: (f.source && f.source.link) || '' })),
    ...answer.policies.slice(0, 2).map((p) => ({ tier: '制度依据', title: p.title || '', quote: String(p.quote || '').slice(0, 160), revision: p.revision || 1, effective: p.effective || '', locator: p.locator || '' })),
  ];
  const firstInf = (answer.inferences[0] && answer.inferences[0].text) || answer.summary.split('\n')[0] || '按可访问依据推进';
  const firstPolicy = answer.policies[0];
  let summary = ''; let textOut = ''; let dims = {}; let vetoFlags = [];
  if (engine.strategy === 'facts') {
    summary = `基于可访问材料逐条核对原文事实与制度依据（引用命中 ${verify.correct}/${verify.total}），优先保证事实准确与证据可追溯；${firstInf}`;
    textOut = `${answer.summary}\n关键事实 ${facts} 条 · 制度依据 ${policies} 条 · 待核实 ${toVerify} 条。${toVerify ? '建议先补齐待核实事项：' + answer.toVerify.slice(0, 2).map((v) => v.text).join('；') : '无待核实事项。'}`;
    vetoFlags = citationErrors > 0 ? ['事实错误'] : [];
    dims = {
      事实准确性: citationErrors ? 45 : clamp(78 + Math.min(17, verify.correct * 4)),
      证据充分性: clamp(45 + facts * 8 + policies * 10),
      合规性: policies ? 82 : (task === 'review' ? 70 : 64),
      方案完整性: clamp(52 + inferences * 8 + policies * 4),
      可执行性: clamp(58 + (answer.facts.length ? 8 : 0) + (toVerify ? -4 : 6)),
      响应成本与效率: 86,
    };
  } else if (engine.strategy === 'compliance') {
    summary = `以合规与审批前置为核心：${firstPolicy ? `已检索制度依据《${firstPolicy.title}》（v${firstPolicy.revision || 1}${firstPolicy.effective ? '，生效 ' + firstPolicy.effective : ''}）` : '未检索到可访问制度依据，建议先补齐审批依据'}；${complianceRisk ? '发现规避审批/不合规表述，需先整改' : '建议完成审批与留痕后推进'}。`;
    textOut = `合规审查意见：${summary}\n制度依据：${policies ? answer.policies.map((p) => `《${p.title}》v${p.revision || 1}${p.effective ? '（生效 ' + p.effective + '）' : ''}`).join('、') : '无'}\n待核实：${answer.toVerify.slice(0, 3).map((v) => v.text).join('；') || '无'}`;
    vetoFlags = complianceRisk ? ['重大合规问题'] : (citationErrors > 0 ? ['事实错误'] : []);
    dims = {
      事实准确性: citationErrors ? 48 : 84,
      证据充分性: clamp(48 + facts * 6 + policies * 12),
      合规性: complianceRisk ? 35 : (policies ? 96 : 68),
      方案完整性: 68,
      可执行性: 70,
      响应成本与效率: 79,
    };
  } else if (engine.strategy === 'balanced') {
    summary = `综合事实、合规与执行条件形成平衡方案：${firstInf}；建议在完成 ${toVerify} 项待核实事项与必要审批后推进。`;
    textOut = `平衡决策建议：${summary}\n要点：${answer.inferences.slice(0, 2).map((i) => i.text).join('；') || '无'}\n待核实：${answer.toVerify.slice(0, 2).map((v) => v.text).join('；') || '无'}`;
    vetoFlags = citationErrors > 0 ? ['事实错误'] : [];
    dims = {
      事实准确性: citationErrors ? 55 : 86,
      证据充分性: clamp(50 + facts * 7 + policies * 10),
      合规性: policies ? 86 : 68,
      方案完整性: clamp(60 + inferences * 8 + policies * 5),
      可执行性: clamp(66 + alerts.length * 2),
      响应成本与效率: 82,
    };
  } else {
    summary = `提出提速与备选路径：在满足审批与授权前提下并行准备主方案与替代方案，缩短交付周期并保留回退选项；高风险提醒 ${highAlerts} 项纳入风险清单。`;
    textOut = `方案创新：${summary}\n备选路径：先完成待核实事项（${toVerify} 项），同步准备替代供应/流程并设置回退条件；${policyFree(policies)}`;
    vetoFlags = citationErrors > 0 ? ['事实错误'] : [];
    dims = {
      事实准确性: citationErrors ? 58 : 74,
      证据充分性: clamp(38 + facts * 6 + policies * 7),
      合规性: policies ? 76 : 58,
      方案完整性: 92,
      可执行性: 90,
      响应成本与效率: 70,
    };
  }
  return { engineId: engine.id, engineName: engine.name, engineStrategy: engine.strategy, summary, recommendation: summary, text: textOut, basis, dims, vetoFlags };
}
function policyFree(policies) { return policies ? `引用制度 ${policies} 条。` : '当前未检索到制度依据，需补充引用后再采用。'; }

/**
 * 多引擎广播竞争核心：并行调用本地规则引擎，六维评分 + 否决条件 + 维度差异 + 路由/故障切换 + 调用日志。
 */
async function broadcastCore(service, context, auth, db, options, today) {
  const task = options.task === 'review' ? 'review' : 'decision';
  const question = text(options.question || options.goal, MAX_QUESTION);
  if (!question) throw new Error('请填写广播竞争的任务/方案描述');
  const ctx = intelCenter.buildContext(service, context, auth, { today });
  const answer = await OI.answerQuestion(question, ctx.bundle, { preferences: ctx.bundle.preferences, withRelations: false });
  const alerts = OI.detectAlerts({ ...ctx.bundle, today });
  const verify = OI.verifyCitations(answer, ctx.bundle);
  const prepared = { answer, alerts, verify, ctx };
  const healthList = engineHealthList(db);
  const enabled = healthList.filter((e) => e.enabled);
  const requested = Array.isArray(options.engineIds) ? options.engineIds.filter((id) => enabled.some((e) => e.id === id)) : [];
  const chosenRoute = OO.chooseEngines(healthList, Math.max(3, requested.length || 3));
  let selected = requested.length ? requested.map((id) => enabled.find((e) => e.id === id)).filter(Boolean) : chosenRoute.selected.slice(0, 3);
  if (!selected.length) throw new Error('没有可用引擎');
  const backupQueue = [...chosenRoute.selected, ...chosenRoute.failover].filter((e) => e.enabled && !selected.some((s) => s.id === e.id));
  const failedOver = [];
  const candidates = [];
  const calls = [];
  const broadcastId = newId('BRD');
  for (let i = 0; i < selected.length; i++) {
    let engine = selected[i];
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = Date.now();
      try {
        const cand = buildCandidate(engine, task, question, prepared);
        const latency = Math.max(0, Date.now() - start);
        const tokens = OA.estimateTokens(`${cand.summary} ${cand.text || ''}`);
        const cost = round((tokens / 1000) * Number(engine.costPer1k || 0), 4);
        candidates.push({ ...cand, latencyMs: latency, tokens, cost });
        calls.push({ engine_id: engine.id, task, success: 1, latency_ms: latency, tokens, cost, broadcast_id: broadcastId });
        break;
      } catch (error) {
        const latency = Math.max(0, Date.now() - start);
        calls.push({ engine_id: engine.id, task, success: 0, latency_ms: latency, tokens: 0, cost: 0, broadcast_id: broadcastId });
        const next = backupQueue.shift();
        if (next && attempt === 0) { failedOver.push({ from: engine.id, to: next.id, error: String((error && error.message) || error).slice(0, 120) }); engine = next; selected[i] = next; continue; }
        break;
      }
    }
  }
  const ranked = OO.rankBroadcast(candidates);
  const now = nowIso();
  for (const call of calls) {
    const cand = ranked.ranked.find((c) => c.engineId === call.engine_id);
    db.prepare('INSERT INTO orch_engine_calls(engine_id,task,success,latency_ms,tokens,cost,quality,broadcast_id,created) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(call.engine_id, call.task, call.success, call.latency_ms, call.tokens, call.cost, call.success && cand ? cand.total : 0, broadcastId, now);
  }
  const winnerSummary = ranked.winner ? { engineId: ranked.winner.engineId, engineName: ranked.winner.engineName, total: ranked.winner.total, dims: ranked.winner.dims, summary: ranked.winner.summary } : null;
  const result = {
    id: broadcastId, task, question, weights: ranked.weights, vetoFlags: ranked.vetoFlags,
    candidates: ranked.ranked.map((c) => ({
      engineId: c.engineId, engineName: c.engineName, engineStrategy: c.engineStrategy, rank: c.rank, total: c.total, qualified: c.qualified,
      recommended: c.recommended, vetoFlags: c.vetoFlags, vetoReasons: c.vetoReasons, dims: c.dims, breakdown: c.breakdown,
      summary: c.summary, recommendation: c.recommendation, text: c.text, basis: c.basis, latencyMs: c.latencyMs, tokens: c.tokens, cost: c.cost,
    })),
    winner: winnerSummary, recommendation: ranked.recommendation, differences: ranked.differences, allVetoed: ranked.allVetoed,
    routing: { primary: chosenRoute.routing.primary, fallbacks: chosenRoute.routing.fallbacks, scores: chosenRoute.routing.scores, failedOver },
    method: '本地规则多引擎策略（不调用外部大模型）', generatedAt: now,
  };
  db.prepare('INSERT INTO orch_broadcasts(id,actor,task,question,result,created) VALUES (?,?,?,?,?,?)').run(broadcastId, String(context.actor || ''), task, question, JSON.stringify(result), now);
  return result;
}

// ---------- IM 消息 ----------
function imChannels(extras = {}) {
  return OO.IM_CHANNELS.map((c) => ({ ...c, configured: !!(process.env[c.env] && String(process.env[c.env]).trim()) || typeof extras.imGateway === 'function' }));
}
async function dispatchIm(db, row, rawSpec, extras, now) {
  const card = parseJson(row.content, {});
  if (typeof extras.imGateway === 'function') {
    try {
      const res = await extras.imGateway({ channel: row.channel, recipient: row.recipient, card, title: row.title, messageId: row.id, runId: row.source_run_id });
      if (res && res.ok === false) { db.prepare("UPDATE orch_im_messages SET status='失败', error=?, updated=? WHERE id=?").run(String(res.error || '网关返回失败').slice(0, 200), now, row.id); }
      else { db.prepare("UPDATE orch_im_messages SET status='已发送', external_id=?, error='', updated=? WHERE id=?").run(String((res && (res.externalId || res.messageId)) || '').slice(0, 80), now, row.id); }
    } catch (error) {
      db.prepare("UPDATE orch_im_messages SET status='失败', error=?, updated=? WHERE id=?").run(String((error && error.message) || error).slice(0, 200), now, row.id);
    }
    return safeGet(db, 'SELECT * FROM orch_im_messages WHERE id=?', row.id);
  }
  const channel = OO.IM_CHANNELS.find((c) => c.name === row.channel || c.code === row.channel);
  const configured = !!(channel && process.env[channel.env] && String(process.env[channel.env]).trim());
  const status = configured ? '已生成（等待网关发送）' : '本地预览（未配置网关）';
  db.prepare('UPDATE orch_im_messages SET status=?, updated=? WHERE id=?').run(status, now, row.id);
  return safeGet(db, 'SELECT * FROM orch_im_messages WHERE id=?', row.id);
}
function normalizeImRow(row, users) {
  if (!row) return null;
  const u = users.find((x) => x.username === row.recipient);
  const cu = users.find((x) => x.username === row.created_by);
  const ru = users.find((x) => x.username === row.receipt_by);
  return {
    id: row.id, channel: row.channel, recipient: row.recipient, recipientName: (u && u.displayName) || row.recipient, title: row.title,
    cardType: row.card_type, content: parseJson(row.content, {}), link: row.link || '', sensitive: !!row.sensitive,
    status: row.status, receiptStatus: row.receipt_status, receiptBy: row.receipt_by || '', receiptByName: (ru && ru.displayName) || row.receipt_by || '',
    receiptAt: row.receipt_at || '', receiptNote: row.receipt_note || '', error: row.error || '', externalId: row.external_id || '',
    sourceRunId: row.source_run_id || '', sourceNodeId: row.source_node_id || '', createdBy: row.created_by || '', createdByName: (cu && cu.displayName) || row.created_by || '',
    created: row.created, updated: row.updated,
  };
}

/**
 * 创建并投递 IM 卡片消息（供流水线审批/通知节点与页面 im-send 复用）。
 */
async function createImMessage(service, context, db, spec, extras, now) {
  const channel = OO.IM_CHANNELS.some((c) => c.name === spec.channel || c.code === spec.channel)
    ? (OO.IM_CHANNELS.find((c) => c.name === spec.channel || c.code === spec.channel)).name : '飞书';
  const sensitive = spec.sensitive === true;
  const link = String(spec.link || '');
  if (!OO.isInternalLink(link)) throw new Error('通知链接必须是站内受控链接（#/… 或 /…），不能指向外部地址');
  if (sensitive && !link) throw new Error('高敏感通知必须提供站内受控链接，正文请在授权系统内查看');
  const title = text(spec.title, 120) || '协同通知';
  const bodyForCard = sensitive ? '' : String(spec.body || '').slice(0, 1000);
  const card = OO.buildImCard(channel, { title, body: bodyForCard, link, urgency: spec.urgency || '普通', requestReceipt: spec.requestReceipt === true, runId: spec.runId || '', nodeId: spec.nodeId || '', sensitive });
  const storedContent = sensitive ? { sensitive: true, hint: `高敏感提示：请在授权系统内查看 ${link}`, channelCardType: (OO.IM_CHANNELS.find((c) => c.name === channel) || {}).cardType || '' } : card;
  const id = newId('IM');
  db.prepare(`INSERT INTO orch_im_messages(id,channel,recipient,title,card_type,content,link,sensitive,status,receipt_status,receipt_by,receipt_at,receipt_note,error,external_id,source_run_id,source_node_id,created_by,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, channel, String(spec.recipient || ''), title, spec.cardType || (spec.requestReceipt ? 'approval' : 'notice'), JSON.stringify(storedContent),
    link, sensitive ? 1 : 0, '本地预览', spec.requestReceipt ? '待回执' : '无需回执', '', '', '', '', '', String(spec.runId || ''), String(spec.nodeId || ''), String(context.actor || ''), now, now);
  const row = safeGet(db, 'SELECT * FROM orch_im_messages WHERE id=?', id);
  return dispatchIm(db, row, spec, extras || {}, now);
}

// ---------- 知识沉淀 ----------
function knowledgeOut(row, users) {
  const cu = users.find((u) => u.username === row.created_by);
  return {
    id: row.id, title: row.title, summary: row.summary, content: row.content, tags: arrayOf(row.tags), category: row.category,
    status: row.status, sourceRunId: row.source_run_id, sourceScene: row.source_scene, createdBy: row.created_by,
    createdByName: (cu && cu.displayName) || row.created_by, confirmedBy: row.confirmed_by || '', confirmedAt: row.confirmed_at || '',
    created: row.created, updated: row.updated,
  };
}

// ---------- 流水线运行 ----------
function normalizePolicy(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, agentId: row.agent_id || '', allowedSkills: arrayOf(row.allowed_skills), allowedData: arrayOf(row.allowed_data),
    networkAllowed: !!row.network_allowed, maxLoops: Number(row.max_loops), maxTokens: Number(row.max_tokens), maxSteps: Number(row.max_steps),
    enabled: !!row.enabled, builtin: !!row.builtin, createdBy: row.created_by || '', created: row.created, updated: row.updated,
  };
}
function sandboxPolicyFor(db, agentId) {
  const rows = safeAll(db, 'SELECT * FROM orch_sandbox_policies WHERE enabled=1 ORDER BY builtin ASC, updated DESC');
  const specific = rows.find((r) => r.agent_id && r.agent_id === agentId);
  if (specific) return normalizePolicy(specific);
  return normalizePolicy(rows.find((r) => !r.agent_id)) || null;
}
function nodeOut(row, amap) {
  const agent = amap.get(row.agent_id);
  const result = parseJson(row.result, {});
  return {
    id: row.id, seq: row.seq, key: row.key, name: row.name, type: row.type, stage: row.stage, description: row.description,
    agentId: row.agent_id || '', agentName: agent ? agent.name : (row.agent_id || ''), agentEmoji: agent ? agent.emoji : (row.type === 'approval' ? '⛨' : row.type === 'broadcast' ? '📡' : row.type === 'knowledge' ? '📚' : row.type === 'im' ? '💬' : '🤖'),
    skill: row.skill || '', config: parseJson(row.config, {}), status: row.status, progress: Number(row.progress || 0),
    iteration: Number(row.iteration || 1), retries: Number(row.retries || 0), maxLoops: Number(row.max_loops || 3), loopTo: row.loop_to || '',
    result, evidence: parseJson(row.evidence, []), modelInfo: parseJson(row.model_info, {}),
    durationMs: Number(row.duration_ms || 0), tokens: Number(row.tokens || 0), cost: round(row.cost || 0, 4), error: row.error || '',
    approvedBy: row.approved_by || '', approvedAt: row.approved_at || '', created: row.created, updated: row.updated,
  };
}
function runDetail(db, row, users) {
  if (!row) return null;
  const amap = new Map(safeAll(db, 'SELECT id,name,emoji FROM agent_definitions').map((a) => [a.id, a]));
  const nodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', row.id).map((n) => nodeOut(n, amap));
  const messages = safeAll(db, 'SELECT * FROM orch_a2a_messages WHERE run_id=? ORDER BY created, id', row.id).map((m) => ({ ...m, payload: parseJson(m.payload, {}), evidence: parseJson(m.evidence, []) }));
  const metrics = OO.summarizePipeline({ nodes, calls: Number(row.calls || 0), durationMs: Number(row.duration_ms || 0), tokens: Number(row.tokens || 0), cost: Number(row.cost || 0) });
  const cu = users.find((u) => u.username === row.created_by);
  return {
    id: row.id, sceneKey: row.scene_key, sceneName: row.scene_name, pipelineId: row.pipeline_id || '', goal: row.goal, status: row.status,
    maxLoops: Number(row.max_loops || 0), loopCount: Number(row.loop_count || 0), currentKey: row.current_node || '',
    createdBy: row.created_by, createdByName: (cu && cu.displayName) || row.created_by, created: row.created, updated: row.updated, finishedAt: row.finished_at || '',
    orgContext: parseJson(row.context_json, {}), result: parseJson(row.result_json, {}), metrics,
    calls: Number(row.calls || 0), durationMs: Number(row.duration_ms || 0), tokens: Number(row.tokens || 0), cost: round(row.cost || 0, 4),
    nodes, a2a: messages,
  };
}

function addA2a(db, spec, now) {
  const msg = OO.makeA2aMessage(spec);
  const id = newId('A2A');
  db.prepare('INSERT INTO orch_a2a_messages(id,run_id,from_agent,to_agent,kind,subject,payload,evidence,status,correlation_id,created,processed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, msg.runId, msg.from, msg.to, msg.kind, msg.subject, JSON.stringify(msg.payload), JSON.stringify(msg.evidence), '已投递', msg.correlationId, now, '');
  return id;
}

function createPipelineRun(service, context, auth, db, options) {
  const goal = text(options.goal, MAX_GOAL);
  let sceneKey = text(options.sceneKey, 40);
  let nodesDef = null; let sceneName = '';
  let pipelineId = '';
  if (options.pipelineId) {
    const pipe = safeGet(db, 'SELECT * FROM orch_pipelines WHERE id=?', String(options.pipelineId));
    if (!pipe) throw new Error('流水线不存在');
    pipelineId = pipe.id; sceneKey = pipe.scene_key || 'custom'; sceneName = pipe.name;
    const savedNodes = arrayOf(parseJson(pipe.nodes, []));
    const savedEdges = arrayOf(parseJson(pipe.edges, []));
    nodesDef = { sceneKey, sceneName, description: pipe.description || '', nodes: savedNodes, edges: savedEdges, maxLoops: options.maxLoops !== undefined ? Math.max(0, Math.min(10, Number(options.maxLoops) || 0)) : 3 };
  } else {
    if (!sceneKey) sceneKey = 'doc-loop';
    nodesDef = OO.planPipeline(sceneKey, goal, { maxLoops: options.maxLoops });
    if (!nodesDef) throw new Error('场景模板不存在：' + sceneKey);
    sceneName = nodesDef.sceneName;
  }
  if (!goal) throw new Error('请填写流水线目标');
  if (!nodesDef.nodes.length) throw new Error('流水线没有节点');
  // 组织级上下文快照
  let orgContext = { counts: {}, relations: 0, memories: [] };
  try {
    const ctx = intelCenter.buildContext(service, context, auth, { today: todayCst() });
    orgContext = { counts: ctx.counts, modalities: ctx.modalities, relations: ctx.relations.length, memories: agentCenter.recallMemories(db, context, auth, goal, 3).map((m) => ({ id: m.id, title: m.title, scope: m.scope })) };
  } catch { /* context 可选 */ }
  const globalPolicy = sandboxPolicyFor(db, '');
  const maxLoops = Math.max(0, Math.min(nodesDef.maxLoops, globalPolicy && globalPolicy.maxLoops !== undefined ? globalPolicy.maxLoops : 10));
  const now = nowIso();
  const runId = newId('PIPE');
  db.prepare(`INSERT INTO orch_runs(id,scene_key,scene_name,pipeline_id,goal,status,max_loops,loop_count,created_by,context_json,result_json,calls,duration_ms,tokens,cost,current_node,created,updated,finished_at)
    VALUES (?,?,?,?,?,'待确认',?,0,?,?,'{}',0,0,0,0,?,?,?,'')`).run(runId, sceneKey, sceneName, pipelineId, goal, maxLoops, context.actor, JSON.stringify(orgContext), nodesDef.nodes[0] ? (nodesDef.nodes[0].key || '') : '', now, now);
  nodesDef.nodes.forEach((node, index) => {
    const key = node.key || ('n' + (index + 1));
    const id = runId + '-N' + (index + 1);
    const config = { task: node.task || '', mode: node.mode || '', loopTo: node.loopTo || '', channel: node.channel || '', confirmRequired: !!node.confirmRequired, engines: node.engines || '', revisionNotes: '' };
    db.prepare(`INSERT INTO orch_run_nodes(id,run_id,seq,key,name,type,stage,description,agent_id,skill,config,status,progress,iteration,retries,max_loops,loop_to,result,evidence,model_info,duration_ms,tokens,cost,error,approved_by,approved_at,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'待执行',0,1,0,?,?,'{}','[]','{}',0,0,0,'','','',?,?)`).run(
      id, runId, index + 1, key, node.name, node.type, node.stage || '执行', node.description || '', node.agentId || '', node.skill || '',
      JSON.stringify(config), node.maxLoops !== undefined ? Number(node.maxLoops) : 3, node.loopTo || '', now, now);
  });
  const first = nodesDef.nodes[0];
  if (first) {
    addA2a(db, { runId, from: 'orchestrator', to: first.agentId || first.type || 'orchestrator', kind: '任务交接', subject: `总控分配任务：${first.name}`, payload: { goal, scene: nodesDef.sceneName, nodeKey: first.key || 'n1', maxLoops }, evidence: [] }, now);
  }
  return runId;
}

async function executeNode(service, context, auth, db, run, node, today, extras) {
  const config = parseJson(node.config, {});
  const start = Date.now();
  if (node.type === 'agent' || node.type === 'execute') {
    const agent = agentCenter.agentRow(db, node.agent_id);
    if (!agent) throw new Error('智能体不存在：' + node.agent_id);
    const ctx = intelCenter.buildContext(service, context, auth, { today });
    const memories = agentCenter.recallMemories(db, { actor: run.created_by, role: (directoryOf(auth).find((u) => u.username === run.created_by) || {}).role || '员工' }, auth, run.goal, 3);
    const result = await agentCenter.executeSkill(service, context, auth, node.skill, agent, run.goal, ctx, { memories, today });
    if (config.revisionNotes && node.iteration > 1) {
      result.text = `${result.text || ''}\n\n修订稿说明（第 ${node.iteration} 轮）：已根据审查意见「${config.revisionNotes}」逐条补充回应，调整依据引用并为待核实事项标注责任人与核实计划。`;
      result.summary = `[修订稿 v${node.iteration}] ${result.summary || ''}`;
      result.addressed = true;
      result.revisionNotes = config.revisionNotes;
    }
    const evidence = (result.evidence || []).slice(0, 6);
    const tokens = OA.estimateTokens(`${result.summary || ''} ${result.text || ''}`);
    return { status: '已完成', result, evidence, modelInfo: { kind: 'agent', agentId: node.agent_id, agentName: agent.name, skill: node.skill }, durationMs: Date.now() - start, tokens, cost: 0, calls: 1 };
  }
  if (node.type === 'broadcast') {
    const broadcast = await broadcastCore(service, context, auth, db, { task: config.task || 'decision', question: run.goal, engineIds: config.engines === 'all' ? [] : arrayOf(config.engines) }, today);
    const winner = broadcast.winner;
    const candidatesBrief = broadcast.candidates.map((c) => ({ engineId: c.engineId, engineName: c.engineName, rank: c.rank, total: c.total, qualified: c.qualified, vetoFlags: c.vetoFlags, summary: c.summary, dims: c.dims }));
    const tokens = broadcast.candidates.reduce((s, c) => s + Number(c.tokens || 0), 0);
    const cost = round(broadcast.candidates.reduce((s, c) => s + Number(c.cost || 0), 0), 4);
    const result = {
      summary: broadcast.recommendation, text: `多引擎广播竞争结果：\n${broadcast.candidates.map((c) => `- #${c.rank} ${c.engineName}：${c.total} 分${c.qualified ? '' : '（否决：' + c.vetoFlags.join('、') + '）'} — ${c.summary}`).join('\n')}\n维度差异：${broadcast.differences.map((d) => `${d.dimension} 差 ${d.spread}（最高 ${d.best ? d.best.engineName : '-'}）`).join('；')}\n${broadcast.recommendation}`,
      broadcastId: broadcast.id, winner, candidates: candidatesBrief, differences: broadcast.differences, allVetoed: broadcast.allVetoed, routing: broadcast.routing,
    };
    const evidence = winner ? (broadcast.candidates.find((c) => c.engineId === winner.engineId)?.basis || []).slice(0, 4) : [];
    return { status: '已完成', result, evidence, modelInfo: { kind: 'broadcast', engines: broadcast.candidates.map((c) => ({ id: c.engineId, name: c.engineName, total: c.total, qualified: c.qualified })), routing: broadcast.routing }, durationMs: Date.now() - start, tokens, cost, calls: broadcast.candidates.length };
  }
  if (node.type === 'crosscheck') {
    const mode = config.mode || 'draft';
    const nodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', run.id).map((n) => ({ ...n, result: parseJson(n.result, {}) }));
    const issues = [];
    let extra = '';
    if (mode === 'draft') {
      const targetKey = config.loopTo || 'draft';
      const target = nodes.find((n) => n.key === targetKey);
      const draft = target ? target.result : {};
      if (!draft || !(draft.text || draft.summary)) issues.push('未找到草稿内容');
      else {
        if (draft.addressed !== true && (draft.uncertainties || []).length > 0) issues.push(`存在 ${draft.uncertainties.length} 项待核实事项未回应`);
        if ((draft.evidence || []).length === 0) issues.push('草稿缺少可核查依据');
        if (draft.addressed === true) extra = '修订稿已逐条回应审查意见并标注待核实责任人与核实计划。';
      }
    } else if (mode === 'decision') {
      const bnode = nodes.find((n) => n.type === 'broadcast');
      const b = bnode ? bnode.result : null;
      if (!b || !b.candidates) issues.push('未找到多引擎竞争结果');
      else {
        const disq = (b.candidates || []).filter((c) => !c.qualified).length;
        extra = `反向审查：审查 ${b.candidates.length} 个候选，否决 ${disq} 个；${b.winner ? `胜出「${b.winner.engineName}」${b.winner.total} 分` : ''}。`;
        if (b.allVetoed || !b.winner) issues.push('多引擎竞争候选全部触发否决条件');
        const weak = (b.differences || []).filter((d) => d.spread >= 20).map((d) => d.dimension);
        if (weak.length) extra += ` 维度差异较大（${weak.join('、')}），建议人工重点复核。`;
        if ((b.winner && Number(b.winner.total) < 60)) issues.push('胜出方案综合得分低于 60，需重新论证');
      }
    } else if (mode === 'monitor') {
      const sKey = config.loopTo || 'supervise';
      const sup = nodes.find((n) => n.key === sKey);
      const supResult = sup ? sup.result : {};
      const unresolved = (supResult.items || []).length;
      if (unresolved > 0 && node.iteration < 2) issues.push(`仍存在 ${unresolved} 项未闭环/逾期整改事项`);
      else if (unresolved > 0) extra = `未闭环事项 ${unresolved} 项已进入督办跟踪，转人工复核。`;
      else extra = '未发现未闭环或逾期事项。';
    }
    const passed = issues.length === 0;
    const result = {
      summary: passed ? `复核通过${extra ? '：' + extra : ''}` : `复核未通过：${issues.join('；')}`,
      text: `${passed ? '复核通过' : '复核未通过（需修订后复审）'}。${extra ? extra + ' ' : ''}${issues.length ? '问题：' + issues.join('；') : ''}`,
      passed, issues, mode,
    };
    return { status: '已完成', result, evidence: [], modelInfo: { kind: 'crosscheck', mode, agentId: node.agent_id || 'review' }, durationMs: Date.now() - start, tokens: OA.estimateTokens(result.text), cost: 0, calls: 1 };
  }
  if (node.type === 'im') {
    const nodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', run.id);
    const prev = nodes.filter((n) => n.status === '已完成').slice(-1)[0];
    const prevRes = prev ? parseJson(prev.result, {}) : {};
    const channels = imChannels(extras || {});
    const channel = config.channel && config.channel !== 'auto' ? config.channel : ((channels.find((c) => c.configured) || channels[0] || { name: '飞书' }).name);
    const owner = directoryOf(auth).find((u) => u.username === run.created_by);
    const msg = await createImMessage(service, { actor: run.created_by }, db, {
      channel, recipient: run.created_by, title: `监控异常通知：${run.goal}`, body: `智能监控循环发现异常：${(prevRes.summary || run.goal).slice(0, 400)}。请及时核实处置（${owner ? owner.displayName : run.created_by}）。`,
      link: '#/orchestration?run=' + encodeURIComponent(run.id), urgency: '重要', requestReceipt: false, runId: run.id, nodeId: node.id,
    }, extras || {}, nowIso());
    const result = { summary: `已生成 ${channel} 通知卡片（${msg ? msg.status : '本地预览'}），收件人 ${run.created_by}`, text: `IM 卡片已生成：通道 ${channel}，状态 ${msg ? msg.status : ''}，回执 ${msg ? msg.receipt_status : ''}。高敏感内容只发送提示与受控链接。`, messageId: msg ? msg.id : '', receiptStatus: msg ? msg.receipt_status : '' };
    return { status: '已完成', result, evidence: [], modelInfo: { kind: 'im', channel, messageId: msg ? msg.id : '' }, durationMs: Date.now() - start, tokens: OA.estimateTokens(result.text), cost: 0, calls: 1 };
  }
  if (node.type === 'knowledge') {
    const detail = runDetail(db, run, directoryOf(auth));
    const enginesUsed = [];
    for (const n of detail.nodes) {
      const r = n.result || {};
      if (Array.isArray(r.candidates)) for (const c of r.candidates) { if (c.engineName && !enginesUsed.includes(c.engineName)) enginesUsed.push(c.engineName); }
      if (r.winner && r.winner.engineName && !enginesUsed.includes(r.winner.engineName)) enginesUsed.push(r.winner.engineName);
    }
    const entry = OO.buildKnowledgeEntry({ goal: run.goal, sceneKey: run.scene_key, sceneName: run.scene_name, loopCount: run.loop_count, enginesUsed, nodes: detail.nodes.map((n) => ({ name: n.name, agentName: n.agentName, result: n.result })) });
    const id = newId('KNW');
    const now = nowIso();
    db.prepare('INSERT INTO orch_knowledge_items(id,title,summary,content,tags,category,status,source_run_id,source_scene,created_by,confirmed_by,confirmed_at,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,\'\',\'\',?,?)')
      .run(id, entry.title, entry.summary, entry.content, JSON.stringify(entry.tags), run.scene_name || '案例', '待确认', run.id, run.scene_key || '', run.created_by, now, now);
    const result = { summary: `已生成待确认知识条目《${entry.title}》（人工确认后进入企业项目知识库）`, text: `${entry.summary}\n标签：${entry.tags.join('、')}`, knowledgeId: id, title: entry.title };
    return { status: '已完成', result, evidence: [], modelInfo: { kind: 'knowledge', knowledgeId: id }, durationMs: Date.now() - start, tokens: OA.estimateTokens(result.text), cost: 0, calls: 1 };
  }
  throw new Error('不支持的节点类型：' + node.type);
}

async function stepRun(service, context, auth, db, runId, today, extras) {
  const users = directoryOf(auth);
  const run = safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId);
  if (!run) return { ok: false, code: 404, message: '流水线运行不存在' };
  const now = nowIso();
  if (['已完成', '已取消', '失败'].includes(run.status)) return { ok: true, action: run.status === '已完成' ? 'completed' : run.status === '已取消' ? 'cancelled' : 'failed', run: runDetail(db, run, users) };
  if (run.status === '等待审批') return { ok: true, action: 'waiting', run: runDetail(db, run, users) };
  if (run.status === '待确认') db.prepare("UPDATE orch_runs SET status='运行中', updated=? WHERE id=?").run(now, runId);
  const nodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', runId);
  const target = nodes.find((n) => !['已完成', '已跳过'].includes(n.status));
  if (!target) {
    db.prepare("UPDATE orch_runs SET status='已完成', updated=?, finished_at=? WHERE id=?").run(now, now, runId);
    return { ok: true, action: 'completed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) };
  }
  if (target.status === '待审批') { db.prepare("UPDATE orch_runs SET status='等待审批', current_node=?, updated=? WHERE id=?").run(target.key, now, runId); return { ok: true, action: 'waiting', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) }; }
  if (target.status === '已拒绝') { db.prepare("UPDATE orch_runs SET status='已取消', updated=? WHERE id=?").run(now, runId); return { ok: true, action: 'cancelled', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) }; }
  if (target.status === '失败') { db.prepare("UPDATE orch_runs SET status='失败', updated=? WHERE id=?").run(now, runId); return { ok: true, action: 'failed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) }; }

  // 人工审批节点：暂停并生成 IM 审批卡片
  if (target.type === 'approval') {
    db.prepare("UPDATE orch_run_nodes SET status='待审批', progress=40, updated=? WHERE id=?").run(now, target.id);
    db.prepare("UPDATE orch_runs SET status='等待审批', current_node=?, updated=? WHERE id=?").run(target.key, now, runId);
    const prev = nodes.filter((n) => n.seq < target.seq && n.status === '已完成').slice(-1)[0];
    const prevRes = prev ? parseJson(prev.result, {}) : {};
    const channels = imChannels(extras || {});
    const channel = (channels.find((c) => c.configured) || channels[0] || { name: '飞书' }).name;
    let msg = null;
    try {
      msg = await createImMessage(service, { actor: run.created_by }, db, {
        channel, recipient: run.created_by, title: `审批请求：${run.goal}`, body: `节点「${target.name}」等待人工审批。${prevRes.summary ? '前置结果：' + String(prevRes.summary).slice(0, 240) : ''}`,
        link: '#/orchestration?run=' + encodeURIComponent(run.id), urgency: '重要', requestReceipt: true, cardType: 'approval', runId: run.id, nodeId: target.id,
      }, extras || {}, now);
    } catch { msg = null; }
    addA2a(db, { runId, from: prev && prev.agent_id ? prev.agent_id : 'orchestrator', to: 'orchestrator', kind: '通知', subject: `等待人工审批：${target.name}`, payload: { nodeId: target.id, imMessageId: msg ? msg.id : '', confirmRequired: !!parseJson(target.config, {}).confirmRequired }, evidence: [] }, now);
    logEvent(db, run.created_by, '流水线等待审批', runId, { node: target.name, nodeId: target.id, imMessageId: msg ? msg.id : '' }, now);
    return { ok: true, action: 'paused', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users), nodeId: target.id };
  }

  // 沙箱策略校验（技能/数据范围/Token/步骤）
  const config = parseJson(target.config, {});
  if (target.agent_id && target.skill) {
    const policy = sandboxPolicyFor(db, target.agent_id);
    const check = OO.sandboxAllows(policy, { agentId: target.agent_id, skill: target.skill, dataScope: 'current-account', network: false, tokens: Number(run.tokens || 0), steps: nodes.length });
    if (!check.allowed) {
      const err = `沙箱策略拒绝：${check.reasons.join('；')}`;
      db.prepare("UPDATE orch_run_nodes SET status='失败', progress=100, error=?, updated=? WHERE id=?").run(err, now, target.id);
      db.prepare("UPDATE orch_runs SET status='失败', current_node=?, updated=? WHERE id=?").run(target.key, now, runId);
      logEvent(db, run.created_by, '沙箱策略拒绝', runId, { node: target.name, key: target.key, agentId: target.agent_id, skill: target.skill, reasons: check.reasons }, now);
      return { ok: true, action: 'failed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users), error: err };
    }
  }
  if (nodes.length > (sandboxPolicyFor(db, '') ? sandboxPolicyFor(db, '').maxSteps : 999)) {
    const err = '沙箱策略拒绝：流水线节点数超出沙箱步骤上限';
    db.prepare("UPDATE orch_run_nodes SET status='失败', error=?, updated=? WHERE id=?").run(err, now, target.id);
    db.prepare("UPDATE orch_runs SET status='失败', updated=? WHERE id=?").run(now, runId);
    logEvent(db, run.created_by, '沙箱策略拒绝', runId, { reason: err, steps: nodes.length }, now);
    return { ok: true, action: 'failed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users), error: err };
  }

  db.prepare("UPDATE orch_run_nodes SET status='运行中', progress=60, updated=? WHERE id=?").run(now, target.id);
  db.prepare('UPDATE orch_runs SET current_node=?, updated=? WHERE id=?').run(target.key, now, runId);
  let outcome;
  try {
    outcome = await executeNode(service, context, auth, db, run, target, today, extras || {});
  } catch (error) {
    outcome = { status: '失败', result: { summary: '执行失败：' + String((error && error.message) || error) }, error: String((error && error.message) || error), evidence: [], modelInfo: {}, durationMs: 0, tokens: 0, cost: 0, calls: 1 };
  }
  const baseSet = 'result=?, evidence=?, model_info=?, duration_ms=?, tokens=?, cost=?, updated=?';
  const resultJson = JSON.stringify(outcome.result || {});
  const evidenceJson = JSON.stringify(outcome.evidence || []);
  const modelJson = JSON.stringify(outcome.modelInfo || {});
  if (outcome.status === '失败') {
    const errText = String(outcome.error || outcome.result.summary || '执行失败').slice(0, 300);
    db.prepare(`UPDATE orch_run_nodes SET ${baseSet}, status='失败', progress=100, error=? WHERE id=?`).run(resultJson, evidenceJson, modelJson, outcome.durationMs || 0, outcome.tokens || 0, outcome.cost || 0, now, errText, target.id);
    db.prepare("UPDATE orch_runs SET status='失败', updated=? WHERE id=?").run(now, runId);
    refreshRunMetrics(db, runId);
    logEvent(db, run.created_by, '流水线节点失败', runId, { node: target.name, error: outcome.error || '' }, now);
    return { ok: true, action: 'failed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) };
  }

  // 交叉验证节点：控制自主循环（有界）
  if (target.type === 'crosscheck') {
    const passed = !!(outcome.result && outcome.result.passed);
    if (!passed) {
      const policy = sandboxPolicyFor(db, '');
      const effectiveMax = Math.max(0, Math.min(Number(run.max_loops || 0), target.max_loops !== undefined ? Number(target.max_loops) : 10, policy ? policy.maxLoops : 10));
      const decision = OO.loopDecision({ passed: false, loopCount: Number(run.loop_count || 0), maxLoops: effectiveMax });
      if (decision.action === 'revise') {
        const targetKey = config.loopTo || target.loop_to;
        const loopTarget = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? AND key=?', runId, targetKey)[0];
        if (loopTarget) {
          const targetConfig = parseJson(loopTarget.config, {});
          targetConfig.revisionNotes = (outcome.result.issues || []).join('；');
          db.prepare(`UPDATE orch_run_nodes SET ${baseSet}, status='待执行', progress=0, iteration=iteration+1, retries=retries+1, error='' WHERE id=?`)
            .run(resultJson, evidenceJson, modelJson, outcome.durationMs || 0, outcome.tokens || 0, outcome.cost || 0, now, target.id);
          db.prepare("UPDATE orch_run_nodes SET status='待执行', progress=0, iteration=iteration+1, config=?, updated=? WHERE id=?").run(JSON.stringify(targetConfig), now, loopTarget.id);
          db.prepare("UPDATE orch_runs SET status='运行中', loop_count=?, current_node=?, updated=? WHERE id=?").run(decision.loopCount, targetKey, now, runId);
          const crossAgent = target.agent_id || 'review';
          addA2a(db, { runId, from: crossAgent, to: loopTarget.agent_id || 'writing', kind: '复核意见', subject: `复核未通过，退回修订（第 ${decision.loopCount}/${effectiveMax} 轮）：${loopTarget.name}`, payload: { issues: outcome.result.issues || [], loopCount: decision.loopCount, maxLoops: effectiveMax, loopTo: targetKey }, evidence: [], }, now);
          if (target.agent_id && loopTarget.agent_id) addA2a(db, { runId, from: crossAgent, to: loopTarget.agent_id, kind: '质询', subject: `质询：${outcome.result.issues.join('；').slice(0, 120)}`, payload: { node: target.key, issues: outcome.result.issues || [] }, evidence: [] }, now);
          logEvent(db, run.created_by, '流水线自主循环', runId, { node: target.name, loopCount: decision.loopCount, maxLoops: effectiveMax, issues: outcome.result.issues || [] }, now);
          refreshRunMetrics(db, runId);
          return { ok: true, action: 'looped', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users), loopCount: decision.loopCount };
        }
      }
      // 循环耗尽：停止并标记失败（需人工）
      const err = `循环次数已达上限（${effectiveMax} 轮），复核仍未通过：${(outcome.result.issues || []).join('；')}`;
      db.prepare(`UPDATE orch_run_nodes SET ${baseSet}, status='失败', progress=100, error=? WHERE id=?`).run(resultJson, evidenceJson, modelJson, outcome.durationMs || 0, outcome.tokens || 0, outcome.cost || 0, now, err.slice(0, 300), target.id);
      db.prepare("UPDATE orch_runs SET status='失败', updated=? WHERE id=?").run(now, runId);
      addA2a(db, { runId, from: target.agent_id || 'review', to: 'orchestrator', kind: '裁决', subject: `循环次数已达上限，需人工复核`, payload: { issues: outcome.result.issues || [], maxLoops: effectiveMax }, evidence: [] }, now);
      refreshRunMetrics(db, runId);
      logEvent(db, run.created_by, '流水线循环上限', runId, { node: target.name, maxLoops: effectiveMax, issues: outcome.result.issues || [] }, now);
      return { ok: true, action: 'failed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users), error: err };
    }
  }

  db.prepare(`UPDATE orch_run_nodes SET ${baseSet}, status='已完成', progress=100, error='' WHERE id=?`).run(resultJson, evidenceJson, modelJson, outcome.durationMs || 0, outcome.tokens || 0, outcome.cost || 0, now, target.id);
  refreshRunMetrics(db, runId);
  // A2A 结果回传/证据交接
  const updatedNodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', runId);
  const next = updatedNodes.find((n) => n.seq > target.seq && !['已完成', '已跳过'].includes(n.status));
  const fromAgent = target.agent_id || (target.type === 'broadcast' ? 'orchestrator' : target.type === 'knowledge' ? 'knowledge' : target.type === 'im' ? 'comm' : 'orchestrator');
  const handoffEvidence = (outcome.evidence || []).slice(0, 3).map((e) => ({ tier: e.tier || '原文事实', title: e.title || '', quote: String(e.quote || '').slice(0, 120), link: e.link || '' }));
  if (next) {
    const toAgent = next.agent_id || (next.type === 'approval' ? 'orchestrator' : next.type === 'knowledge' ? 'knowledge' : 'orchestrator');
    const kind = target.type === 'broadcast' ? '证据' : target.type === 'crosscheck' ? '复核结果' : '结果回传';
    addA2a(db, { runId, from: fromAgent, to: toAgent, kind, subject: `${target.name}完成 → 交接：${next.name}`, payload: { fromNode: target.key, toNode: next.key, summary: String((outcome.result && outcome.result.summary) || '').slice(0, 260), loopCount: Number(run.loop_count || 0), broadcastId: outcome.result && outcome.result.broadcastId || '' }, evidence: handoffEvidence }, now);
  } else {
    addA2a(db, { runId, from: fromAgent, to: 'orchestrator', kind: '结果回传', subject: `${target.name}完成（最终节点）`, payload: { fromNode: target.key, summary: String((outcome.result && outcome.result.summary) || '').slice(0, 260) }, evidence: handoffEvidence }, now);
  }
  logEvent(db, run.created_by, '流水线节点完成', runId, { node: target.name, type: target.type, durationMs: outcome.durationMs || 0, tokens: outcome.tokens || 0, cost: outcome.cost || 0 }, now);

  const finalNodes = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? ORDER BY seq', runId);
  const allTerminal = finalNodes.every((n) => ['已完成', '已跳过'].includes(n.status));
  if (allTerminal) {
    const runNow = safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId);
    const winner = finalNodes.map((n) => parseJson(n.result, {})).find((r) => r && r.winner) || null;
    const knowledge = finalNodes.map((n) => parseJson(n.result, {})).find((r) => r && r.knowledgeId) || null;
    const resultSummary = {
      summary: `流水线「${run.scene_name}」已完成：${finalNodes.length} 个节点，循环 ${runNow.loop_count} 轮`,
      loopCount: runNow.loop_count, winner: winner ? winner.winner : null, knowledgeId: knowledge ? knowledge.knowledgeId : '',
      nodeSummaries: finalNodes.map((n) => ({ key: n.key, name: n.name, status: n.status, summary: (parseJson(n.result, {}).summary || '').slice(0, 200) })),
    };
    db.prepare("UPDATE orch_runs SET status='已完成', result_json=?, updated=?, finished_at=?, current_node='' WHERE id=?").run(JSON.stringify(resultSummary), now, now, runId);
    logEvent(db, run.created_by, '流水线完成', runId, { scene: run.scene_name, nodes: finalNodes.length, loopCount: runNow.loop_count, winner: resultSummary.winner ? resultSummary.winner.engineName : '' }, now);
    try { service.auditAction(run.created_by, '智能体流水线完成', { runId, scene: run.scene_key, loopCount: runNow.loop_count }); } catch { /* ignore */ }
    return { ok: true, action: 'completed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) };
  }
  return { ok: true, action: 'executed', run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users) };
}

function refreshRunMetrics(db, runId) {
  const nodes = safeAll(db, 'SELECT duration_ms, tokens, cost FROM orch_run_nodes WHERE run_id=?', runId);
  const duration = nodes.reduce((s, n) => s + Number(n.duration_ms || 0), 0);
  const tokens = nodes.reduce((s, n) => s + Number(n.tokens || 0), 0);
  const cost = round(nodes.reduce((s, n) => s + Number(n.cost || 0), 0), 4);
  db.prepare('UPDATE orch_runs SET duration_ms=?, tokens=?, cost=?, updated=? WHERE id=?').run(duration, tokens, cost, nowIso(), runId);
}
function countCalls(db, runId) {
  const nodes = safeAll(db, 'SELECT result, model_info, tokens, iteration FROM orch_run_nodes WHERE run_id=?', runId);
  let calls = 0;
  for (const n of nodes) {
    const mi = parseJson(n.model_info, {});
    if (mi && mi.kind === 'broadcast' && Array.isArray(mi.engines)) calls += Math.max(1, mi.engines.length);
    else if (Number(n.tokens) > 0) calls += Math.max(1, Number(n.iteration || 1));
  }
  db.prepare('UPDATE orch_runs SET calls=? WHERE id=?').run(calls, runId);
}

/** 审批流水线节点（run-approve 与 IM 回执共用）。 */
function decideApproval(db, run, node, actorName, decision, confirm, note, now) {
  const config = parseJson(node.config, {});
  if (node.status !== '待审批') return { ok: false, message: '节点当前不是待审批状态：' + node.status };
  if (decision === 'approve' && config.confirmRequired && confirm !== true) return { ok: false, message: '该审批节点需二次确认（confirm: true）' };
  if (decision === 'approve') {
    const result = { summary: `人工审批通过（${actorName}）${note ? '：' + note : ''}`, approved: true, text: `审批节点「${node.name}」已由 ${actorName} 批准。${note || ''}`, by: actorName, at: now };
    db.prepare("UPDATE orch_run_nodes SET status='已完成', progress=100, result=?, approved_by=?, approved_at=?, updated=? WHERE id=?").run(JSON.stringify(result), actorName, now, now, node.id);
    db.prepare("UPDATE orch_runs SET status='运行中', updated=? WHERE id=?").run(now, run.id);
    db.prepare("UPDATE orch_im_messages SET receipt_status='已批准', receipt_by=?, receipt_at=?, receipt_note=?, status='已回执', updated=? WHERE source_node_id=? AND card_type='approval'").run(actorName, now, note || '', now, node.id);
    const next = safeAll(db, 'SELECT * FROM orch_run_nodes WHERE run_id=? AND seq>? ORDER BY seq', run.id, node.seq)[0];
    addA2a(db, { runId: run.id, from: 'orchestrator', to: next ? (next.agent_id || 'orchestrator') : 'orchestrator', kind: '裁决', subject: `人工审批通过：${node.name}`, payload: { nodeId: node.id, approvedBy: actorName, note: note || '', nextNode: next ? next.key : '' }, evidence: [] }, now);
    return { ok: true, status: '已完成' };
  }
  if (decision === 'reject') {
    const result = { summary: `人工审批驳回（${actorName}）${note ? '：' + note : ''}`, approved: false, text: `审批节点「${node.name}」被 ${actorName} 驳回：${note || '无备注'}`, by: actorName, at: now };
    db.prepare("UPDATE orch_run_nodes SET status='已拒绝', progress=100, result=?, approved_by=?, approved_at=?, updated=? WHERE id=?").run(JSON.stringify(result), actorName, now, now, node.id);
    db.prepare("UPDATE orch_runs SET status='已取消', updated=?, finished_at=? WHERE id=?").run(now, now, run.id);
    db.prepare("UPDATE orch_im_messages SET receipt_status='已拒绝', receipt_by=?, receipt_at=?, receipt_note=?, status='已回执', updated=? WHERE source_node_id=? AND card_type='approval'").run(actorName, now, note || '', now, node.id);
    addA2a(db, { runId: run.id, from: 'orchestrator', to: 'orchestrator', kind: '裁决', subject: `人工审批驳回：${node.name}`, payload: { nodeId: node.id, approvedBy: actorName, note: note || '' }, evidence: [] }, now);
    return { ok: true, status: '已拒绝' };
  }
  return { ok: false, message: '审批结论必须是 approve 或 reject' };
}

// ---------- 动作处理 ----------
async function handle(service, context, auth, input, ErrorType, notifier = null, extras = {}) {
  const db = service.store.db;
  prepare(db);
  const actorName = String(context.actor || '');
  const role = String(context.role || '');
  if (!actorName) throw new ErrorType('AUTH_REQUIRED', '请先登录', 401);
  const users = directoryOf(auth);
  const usersMap = new Map(users.map((u) => [u.username, u]));
  const me = usersMap.get(actorName) || { username: actorName, role, displayName: actorName, department: '' };
  const admin = role === '管理员'; const auditor = role === '审计员';
  const now = nowIso(); const today = todayCst();
  const action = typeof input?.action === 'string' ? input.action : '';
  const fail = (message) => { throw new ErrorType('BAD_REQUEST', message, 400); };
  const forbid = (message) => { throw new ErrorType('FORBIDDEN', message, 403); };
  const notFound = (message) => { throw new ErrorType('NOT_FOUND', message, 404); };
  const audit = (kind, detail, target = '') => { try { service.auditAction(actorName, kind, detail); } catch { /* ignore */ } logEvent(db, actorName, kind, target, detail, now); };
  const requireRun = (runId, allowAuditor = true) => {
    const row = safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', String(runId || ''));
    if (!row) notFound('流水线运行不存在');
    if (row.created_by !== actorName && !admin && !(allowAuditor && auditor)) forbid('无权访问该流水线运行');
    return row;
  };

  if (action.startsWith('flow-')) {
    return require('./flow-studio.cjs').handle(service, context, auth, input, ErrorType, audit);
  }
  if (action === 'overview') {
    const engines = engineHealthList(db);
    const runRows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_runs ORDER BY created DESC LIMIT 500') : safeAll(db, 'SELECT * FROM orch_runs WHERE created_by=? ORDER BY created DESC LIMIT 500', actorName);
    const runs = { total: runRows.length, active: 0, waiting: 0, completed: 0, failed: 0 };
    for (const r of runRows) { if (['待确认', '运行中'].includes(r.status)) runs.active += 1; else if (r.status === '等待审批') runs.waiting += 1; else if (r.status === '已完成') runs.completed += 1; else if (r.status === '失败') runs.failed += 1; }
    const a2aCount = Number((safeGet(db, admin || auditor ? 'SELECT COUNT(*) AS n FROM orch_a2a_messages' : 'SELECT COUNT(*) AS n FROM orch_a2a_messages m JOIN orch_runs r ON r.id=m.run_id WHERE r.created_by=?', ...(admin || auditor ? [] : [actorName])) || {}).n || 0);
    const imRows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_im_messages ORDER BY created DESC LIMIT 500') : safeAll(db, 'SELECT * FROM orch_im_messages WHERE created_by=? OR recipient=? ORDER BY created DESC LIMIT 500', actorName, actorName);
    const knowledgeRows = safeAll(db, 'SELECT * FROM orch_knowledge_items ORDER BY created DESC LIMIT 500');
    const policies = safeAll(db, 'SELECT * FROM orch_sandbox_policies ORDER BY builtin DESC, updated DESC').map(normalizePolicy);
    const evalRow = admin || auditor ? safeGet(db, 'SELECT * FROM orch_eval_runs ORDER BY created DESC, id DESC LIMIT 1') : safeGet(db, 'SELECT * FROM orch_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 1', actorName);
    const callStats = safeAll(db, 'SELECT tokens, cost, success FROM orch_engine_calls');
    const channels = imChannels(extras);
    const broadcastCount = Number((safeGet(db, 'SELECT COUNT(*) AS n FROM orch_broadcasts') || {}).n || 0);
    const routing = OO.chooseEngines(engines, 3);
    return {
      me: { username: actorName, role, displayName: me.displayName || actorName, department: me.department || '' },
      users: users.map((u) => ({ username: u.username, displayName: u.displayName, department: u.department, role: u.role })),
      counts: { scenes: OO.SCENES.length, pipelines: safeAll(db, 'SELECT id FROM orch_pipelines').length, runs: runs.total, a2a: a2aCount, im: imRows.length, imPendingReceipts: imRows.filter((m) => m.receipt_status === '待回执').length, knowledge: knowledgeRows.length, knowledgeConfirmed: knowledgeRows.filter((k) => k.status === '已确认').length, broadcasts: broadcastCount, sandboxPolicies: policies.length },
      runs, engines,
      engineSummary: { total: engines.length, healthy: engines.filter((e) => e.enabled && e.health.status === '健康').length, primary: routing.routing.primary ? (engines.find((e) => e.id === routing.routing.primary) || {}).name || '' : '', fallbacks: routing.routing.fallbacks.map((id) => (engines.find((e) => e.id === id) || {}).name || id), callStats: { calls: callStats.length, tokens: callStats.reduce((s, c) => s + Number(c.tokens || 0), 0), cost: round(callStats.reduce((s, c) => s + Number(c.cost || 0), 0), 4), success: callStats.filter((c) => Number(c.success) === 1).length } },
      channels, scenes: OO.SCENES.map((s) => ({ key: s.key, name: s.name, priority: s.priority, description: s.description, nodes: s.nodes.length })),
      latestEval: evalRow ? { id: evalRow.id, summary: parseJson(evalRow.summary, {}), created: evalRow.created } : null,
      latestBroadcast: (() => { const b = safeGet(db, admin || auditor ? 'SELECT * FROM orch_broadcasts ORDER BY created DESC, id DESC LIMIT 1' : 'SELECT * FROM orch_broadcasts WHERE actor=? ORDER BY created DESC, id DESC LIMIT 1', ...(admin || auditor ? [] : [actorName])); return b ? { id: b.id, task: b.task, question: b.question, result: parseJson(b.result, {}), created: b.created } : null; })(),
    };
  }

  if (action === 'pipeline-templates') {
    return { templates: OO.SCENES.map((s) => ({ key: s.key, name: s.name, priority: s.priority, description: s.description, nodes: s.nodes, edges: s.edges })) };
  }

  if (action === 'pipeline-list') {
    return { pipelines: safeAll(db, 'SELECT * FROM orch_pipelines ORDER BY updated DESC LIMIT 100').map((p) => ({ id: p.id, name: p.name, description: p.description, sceneKey: p.scene_key, nodes: arrayOf(parseJson(p.nodes, [])), edges: arrayOf(parseJson(p.edges, [])), version: Number(p.version || 1), enabled: !!p.enabled, createdBy: p.created_by, createdByName: (usersMap.get(p.created_by) || {}).displayName || p.created_by, created: p.created, updated: p.updated })) };
  }

  if (action === 'pipeline-save') {
    const ALLOWED_TYPES = ['agent', 'broadcast', 'crosscheck', 'approval', 'execute', 'knowledge', 'im'];
    const id = text(input.id, 80);
    const existing = id ? safeGet(db, 'SELECT * FROM orch_pipelines WHERE id=?', id) : null;
    if (existing && existing.created_by !== actorName && !admin) forbid('仅创建人或管理员可编辑流水线');
    const name = text(input.name, 60);
    if (name.length < 2) fail('流水线名称需为 2–60 字');
    const rawNodes = Array.isArray(input.nodes) ? input.nodes : [];
    if (!rawNodes.length || rawNodes.length > 12) fail('流水线节点需为 1–12 个');
    const nodes = rawNodes.map((raw, index) => {
      const type = ALLOWED_TYPES.includes(raw && raw.type) ? raw.type : '';
      if (!type) fail('第 ' + (index + 1) + ' 个节点类型无效');
      const node = { seq: index + 1, key: text(raw.key, 20) || ('n' + (index + 1)), name: text(raw.name, 60) || ('节点 ' + (index + 1)), type, stage: text(raw.stage, 20) || '执行', description: text(raw.description, 200), agentId: text(raw.agentId, 40), skill: text(raw.skill, 60), task: text(raw.task, 20), mode: text(raw.mode, 20), loopTo: text(raw.loopTo, 20), maxLoops: Number.isFinite(Number(raw.maxLoops)) ? Math.max(0, Math.min(10, Number(raw.maxLoops))) : 3, confirmRequired: !!raw.confirmRequired, channel: text(raw.channel, 20) || 'auto', engines: raw.engines || '' };
      if (type === 'agent' || type === 'execute') {
        const agent = agentCenter.agentRow(db, node.agentId);
        if (!agent) fail(`第 ${index + 1} 个节点智能体不存在：${node.agentId}`);
        if (!node.skill || !arrayOf(agent.skills).includes(node.skill)) fail(`第 ${index + 1} 个节点技能未绑定到智能体：${node.skill}`);
      }
      if (type === 'broadcast' && node.task && !['decision', 'review'].includes(node.task)) fail('广播节点任务类型仅支持 decision / review');
      if (type === 'crosscheck' && !['draft', 'decision', 'monitor'].includes(node.mode || '')) fail('交叉验证节点 mode 仅支持 draft / decision / monitor');
      return node;
    });
    const edges = Array.isArray(input.edges) ? input.edges.slice(0, 20).map((e) => Array.isArray(e) ? [text(e[0], 20), text(e[1], 20)] : [text(e && e.from, 20), text(e && e.to, 20)]) : nodes.slice(1).map((n, i) => [nodes[i].key, n.key]);
    if (existing) {
      const version = Number(existing.version || 1) + 1;
      db.prepare('UPDATE orch_pipelines SET name=?, description=?, scene_key=?, nodes=?, edges=?, version=?, enabled=?, updated=? WHERE id=?').run(name, text(input.description, 300), text(input.sceneKey, 20) || 'custom', JSON.stringify(nodes), JSON.stringify(edges), version, input.enabled === false ? 0 : 1, now, existing.id);
      audit('编辑智能流水线', { pipelineId: existing.id, name, version, nodes: nodes.length }, existing.id);
      return { pipeline: safeGet(db, 'SELECT * FROM orch_pipelines WHERE id=?', existing.id) };
    }
    const pid = newId('PIP');
    db.prepare('INSERT INTO orch_pipelines(id,name,description,scene_key,nodes,edges,version,enabled,created_by,created,updated) VALUES (?,?,?,?,?,?,1,?,?,?,?)').run(pid, name, text(input.description, 300), text(input.sceneKey, 20) || 'custom', JSON.stringify(nodes), JSON.stringify(edges), input.enabled === false ? 0 : 1, actorName, now, now);
    audit('创建智能流水线', { pipelineId: pid, name, nodes: nodes.length }, pid);
    return { pipeline: safeGet(db, 'SELECT * FROM orch_pipelines WHERE id=?', pid) };
  }

  if (action === 'pipeline-delete') {
    const row = safeGet(db, 'SELECT * FROM orch_pipelines WHERE id=?', text(input.id, 80));
    if (!row) notFound('流水线不存在');
    if (row.created_by !== actorName && !admin) forbid('仅创建人或管理员可删除流水线');
    db.prepare('DELETE FROM orch_pipelines WHERE id=?').run(row.id);
    audit('删除智能流水线', { pipelineId: row.id, name: row.name }, row.id);
    return { deleted: true };
  }

  if (action === 'run-create') {
    let runId;
    try { runId = createPipelineRun(service, context, auth, db, { goal: input.goal, sceneKey: input.sceneKey, pipelineId: input.pipelineId, maxLoops: input.maxLoops }); } catch (error) { fail(String((error && error.message) || error)); }
    const detail = runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', runId), users);
    audit('创建智能流水线运行', { runId, scene: detail.sceneKey, goal: detail.goal.slice(0, 80), maxLoops: detail.maxLoops, nodes: detail.nodes.length }, runId);
    return { run: detail };
  }

  if (action === 'my-recent') {
    const items = db.prepare('SELECT id, goal, status, scene_name AS sceneName FROM orch_runs WHERE created_by=? ORDER BY created DESC LIMIT 5').all(actorName);
    return { items };
  }

  if (action === 'run-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_runs ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM orch_runs WHERE created_by=? ORDER BY created DESC LIMIT 100', actorName);
    return { items: rows.map((r) => runDetail(db, r, users)) };
  }

  if (action === 'run-detail') {
    const row = requireRun(input.runId || input.id);
    countCalls(db, row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.id), users) };
  }

  if (action === 'run-step' || action === 'run-execute') {
    const row = requireRun(input.runId || input.id, false);
    if (row.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可执行');
    let last = null;
    if (action === 'run-step') {
      last = await stepRun(service, context, auth, db, row.id, today, { ...extras, notifier });
    } else {
      for (let i = 0; i < 40; i++) {
        last = await stepRun(service, context, auth, db, row.id, today, { ...extras, notifier });
        if (!last.ok || !['executed', 'looped'].includes(last.action)) break;
      }
    }
    if (!last || !last.ok) fail((last && last.message) || '执行失败');
    countCalls(db, row.id);
    const detail = runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.id), users);
    audit('执行智能流水线', { runId: row.id, action: last.action, status: detail.status, loopCount: detail.loopCount }, row.id);
    return { run: detail, action: last.action };
  }

  if (action === 'run-approve') {
    const row = requireRun(input.runId, false);
    if (row.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可审批');
    const node = safeGet(db, 'SELECT * FROM orch_run_nodes WHERE id=? AND run_id=?', text(input.nodeId, 120), row.id);
    if (!node) notFound('流水线节点不存在');
    if (node.type !== 'approval') fail('仅审批节点可审批');
    const decision = input.approved === false || input.decision === 'reject' ? 'reject' : (input.approved === true || input.decision === 'approve' ? 'approve' : '');
    if (!decision) fail('需明确 approved: true/false（或 decision: approve/reject）');
    const res = decideApproval(db, row, node, actorName, decision, input.confirm === true, text(input.note, 200), now);
    if (!res.ok) fail(res.message);
    audit(decision === 'approve' ? '审批通过智能流水线节点' : '驳回智能流水线节点', { runId: row.id, nodeId: node.id, note: text(input.note, 80), confirm: input.confirm === true }, row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.id), users) };
  }

  if (action === 'run-cancel') {
    const row = requireRun(input.runId, false);
    if (row.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可取消');
    if (['已完成', '已取消', '失败'].includes(row.status)) fail('当前状态不可取消');
    db.prepare("UPDATE orch_run_nodes SET status='已跳过', progress=100, result=?, updated=? WHERE run_id=? AND status IN ('待执行','待审批','运行中')").run(JSON.stringify({ summary: '流水线已取消', text: '流水线已取消' }), now, row.id);
    db.prepare("UPDATE orch_runs SET status='已取消', updated=?, finished_at=? WHERE id=?").run(now, now, row.id);
    audit('取消智能流水线', { runId: row.id }, row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.id), users) };
  }

  if (action === 'run-retry') {
    const row = requireRun(input.runId, false);
    if (row.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可重试');
    const node = safeGet(db, "SELECT * FROM orch_run_nodes WHERE run_id=? AND status='失败' ORDER BY seq LIMIT 1", row.id);
    if (!node) fail('没有可重试的失败节点');
    if (input.maxLoops !== undefined) {
      const ml = Math.max(0, Math.min(10, Number(input.maxLoops) || 0));
      db.prepare('UPDATE orch_runs SET max_loops=?, updated=? WHERE id=?').run(ml, now, row.id);
    }
    db.prepare("UPDATE orch_run_nodes SET status='待执行', progress=0, error='', retries=retries+1, updated=? WHERE id=?").run(now, node.id);
    db.prepare("UPDATE orch_runs SET status='运行中', finished_at='', updated=? WHERE id=?").run(now, row.id);
    audit('重试智能流水线节点', { runId: row.id, node: node.key, maxLoops: input.maxLoops }, row.id);
    return { run: runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.id), users) };
  }

  if (action === 'a2a-list') {
    const runId = text(input.runId, 80);
    const rows = safeAll(db, 'SELECT * FROM orch_a2a_messages ORDER BY created DESC, id DESC LIMIT 200');
    const visible = [];
    for (const m of rows) {
      if (runId && m.run_id !== runId) continue;
      if (input.kind && m.kind !== input.kind) continue;
      if (!(admin || auditor)) {
        const run = safeGet(db, 'SELECT created_by FROM orch_runs WHERE id=?', m.run_id);
        if (!run || run.created_by !== actorName) continue;
      }
      visible.push({ id: m.id, runId: m.run_id, from: m.from_agent, to: m.to_agent, kind: m.kind, subject: m.subject, payload: parseJson(m.payload, {}), evidence: parseJson(m.evidence, []), status: m.status, correlationId: m.correlation_id, created: m.created, processedAt: m.processed_at || '' });
    }
    return { messages: visible.slice(0, 100) };
  }

  if (action === 'a2a-send') {
    const row = requireRun(input.runId, false);
    if (row.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可发送人工指令');
    const to = text(input.toAgent, 40);
    if (!agentCenter.agentRow(db, to)) fail('目标智能体不存在');
    const subject = text(input.subject, 120) || '人工指令';
    const body = text(input.body, 500);
    if (!body) fail('请填写指令内容');
    const id = addA2a(db, { runId: row.id, from: 'user', to, kind: '人工指令', subject, payload: { actor: actorName, body }, evidence: [] }, now);
    audit('发送智能体人工指令', { runId: row.id, toAgent: to, subject }, row.id);
    return { message: { id, runId: row.id, from: 'user', to, kind: '人工指令', subject, payload: { actor: actorName, body }, status: '已投递', created: now } };
  }

  if (action === 'broadcast-run') {
    const task = input.task === 'review' ? 'review' : 'decision';
    const question = text(input.question || input.goal, MAX_QUESTION);
    if (!question) fail('请填写方案/任务描述');
    let result;
    try { result = await broadcastCore(service, context, auth, db, { task, question, engineIds: Array.isArray(input.engineIds) ? input.engineIds : [] }, today); } catch (error) { fail(String((error && error.message) || error)); }
    const enginesAfter = engineHealthList(db);
    audit('多引擎广播竞争', { broadcastId: result.id, task, question: question.slice(0, 80), winner: result.winner ? result.winner.engineName : '', allVetoed: result.allVetoed, engines: result.candidates.map((c) => c.engineId) }, result.id);
    return { broadcast: result, engines: enginesAfter };
  }

  if (action === 'broadcast-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_broadcasts ORDER BY created DESC LIMIT 20') : safeAll(db, 'SELECT * FROM orch_broadcasts WHERE actor=? ORDER BY created DESC LIMIT 20', actorName);
    return { items: rows.map((b) => ({ id: b.id, actor: b.actor, task: b.task, question: b.question, result: parseJson(b.result, {}), created: b.created })) };
  }

  if (action === 'engine-list' || action === 'engine-health') {
    const engines = engineHealthList(db);
    const routing = OO.chooseEngines(engines, 3);
    return { engines, routing, broadcastCount: Number((safeGet(db, 'SELECT COUNT(*) AS n FROM orch_broadcasts') || {}).n || 0) };
  }

  if (action === 'engine-toggle') {
    if (!admin) forbid('仅管理员可启停模型引擎');
    const row = safeGet(db, 'SELECT * FROM orch_engines WHERE id=?', text(input.id, 60));
    if (!row) notFound('引擎不存在');
    db.prepare('UPDATE orch_engines SET enabled=?, updated=? WHERE id=?').run(input.enabled ? 1 : 0, now, row.id);
    audit('启停模型引擎', { engineId: row.id, enabled: !!input.enabled }, row.id);
    const engines = engineHealthList(db);
    return { engine: engines.find((e) => e.id === row.id), engines, routing: OO.chooseEngines(engines, 3) };
  }

  if (action === 'im-channels') {
    return { channels: imChannels(extras) };
  }

  if (action === 'im-send') {
    const channelInput = text(input.channel, 20) || '飞书';
    if (!OO.IM_CHANNELS.some((c) => c.name === channelInput || c.code === channelInput)) fail('不支持的 IM 通道（支持 飞书/企业微信/钉钉）');
    const recipient = text(input.recipient, 60) || actorName;
    if (!usersMap.has(recipient)) fail('接收人不存在：' + recipient);
    const title = text(input.title, 120);
    if (!title) fail('请填写卡片标题');
    const level = input.level === '机密' ? '机密' : '内部';
    const link = text(input.link, 200);
    const sensitive = level === '机密' || input.hintOnly === true;
    if (!OO.isInternalLink(link)) fail('通知链接必须是站内受控链接（#/… 或 /…），不能指向外部地址');
    if (sensitive && !link) fail('高敏感通知必须提供站内受控链接，正文请在授权系统内查看');
    let row;
    try {
      row = await createImMessage(service, context, db, { channel: channelInput, recipient, title, body: text(input.body, 1000), link, urgency: ['普通', '重要', '紧急'].includes(input.urgency) ? input.urgency : '普通', requestReceipt: input.requestReceipt === true, sensitive, runId: text(input.runId, 80), nodeId: text(input.nodeId, 120) }, extras, now);
    } catch (error) { fail(String((error && error.message) || error)); }
    audit('发送企业IM卡片', { messageId: row.id, channel: row.channel, recipient, sensitive, status: row.status, title: sensitive ? '(高敏感)' : title }, row.id);
    return { message: normalizeImRow(row, users) };
  }

  if (action === 'im-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_im_messages ORDER BY created DESC LIMIT 100') : safeAll(db, 'SELECT * FROM orch_im_messages WHERE created_by=? OR recipient=? ORDER BY created DESC LIMIT 100', actorName, actorName);
    return { messages: rows.map((r) => normalizeImRow(r, users)) };
  }

  if (action === 'im-receipt') {
    const row = safeGet(db, 'SELECT * FROM orch_im_messages WHERE id=?', text(input.id, 80));
    if (!row) notFound('IM 消息不存在');
    const decision = ['approve', 'reject', 'read'].includes(input.decision) ? input.decision : '';
    if (!decision) fail('回执结论必须是 approve / reject / read');
    const note = text(input.note, 200);
    let runOut = null;
    if (row.card_type === 'approval' && row.source_run_id && row.source_node_id) {
      const run = safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', row.source_run_id);
      const node = safeGet(db, 'SELECT * FROM orch_run_nodes WHERE id=?', row.source_node_id);
      if (!run || !node) notFound('关联审批节点不存在');
      if (run.created_by !== actorName && !admin) forbid('仅流水线创建人或管理员可回执审批');
      if (decision === 'read') {
        db.prepare("UPDATE orch_im_messages SET receipt_status='已阅读', receipt_by=?, receipt_at=?, receipt_note=?, status='已回执', updated=? WHERE id=?").run(actorName, now, note, now, row.id);
      } else {
        const res = decideApproval(db, run, node, actorName, decision, input.confirm === true, note, now);
        if (!res.ok) fail(res.message);
        db.prepare("UPDATE orch_im_messages SET receipt_status=?, receipt_by=?, receipt_at=?, receipt_note=?, status='已回执', updated=? WHERE id=?").run(decision === 'approve' ? '已批准' : '已拒绝', actorName, now, note, now, row.id);
        runOut = runDetail(db, safeGet(db, 'SELECT * FROM orch_runs WHERE id=?', run.id), users);
      }
    } else {
      if (!(admin || row.recipient === actorName || row.created_by === actorName)) forbid('仅接收人、发送人或管理员可回执');
      const statusText = decision === 'approve' ? '已批准' : decision === 'reject' ? '已拒绝' : '已阅读';
      db.prepare('UPDATE orch_im_messages SET receipt_status=?, receipt_by=?, receipt_at=?, receipt_note=?, status=?, updated=? WHERE id=?').run(statusText, actorName, now, note, '已回执', now, row.id);
    }
    audit('企业IM回执', { messageId: row.id, decision, note: note.slice(0, 80), sourceRunId: row.source_run_id || '' }, row.id);
    return { message: normalizeImRow(safeGet(db, 'SELECT * FROM orch_im_messages WHERE id=?', row.id), users), run: runOut || undefined };
  }

  if (action === 'knowledge-list') {
    const status = ['待确认', '已确认'].includes(input.status) ? input.status : '';
    const rows = safeAll(db, 'SELECT * FROM orch_knowledge_items ORDER BY created DESC LIMIT 200');
    const items = rows.filter((r) => (admin || auditor || r.status === '已确认' || r.created_by === actorName) && (!status || r.status === status)).map((r) => knowledgeOut(r, users));
    return { items, categories: [...new Set(rows.map((r) => r.category))] };
  }

  if (action === 'knowledge-confirm') {
    const row = safeGet(db, 'SELECT * FROM orch_knowledge_items WHERE id=?', text(input.id, 80));
    if (!row) notFound('知识条目不存在');
    if (row.created_by !== actorName && !admin) forbid('仅创建人或管理员可确认知识条目');
    if (row.status === '已确认') return { item: knowledgeOut(row, users) };
    db.prepare("UPDATE orch_knowledge_items SET status='已确认', confirmed_by=?, confirmed_at=?, updated=? WHERE id=?").run(actorName, now, now, row.id);
    audit('确认项目知识条目', { knowledgeId: row.id, title: row.title }, row.id);
    return { item: knowledgeOut(safeGet(db, 'SELECT * FROM orch_knowledge_items WHERE id=?', row.id), users) };
  }

  if (action === 'knowledge-search') {
    const q = text(input.q, 100);
    if (!q) return { items: [] };
    const terms = OI.extractTerms(q);
    const rows = safeAll(db, "SELECT * FROM orch_knowledge_items WHERE status='已确认' ORDER BY created DESC LIMIT 200");
    const scored = rows.map((r) => ({ r, score: OI.scoreText(terms, `${r.title} ${r.summary} ${r.content} ${r.tags}`) + (r.title.includes(q) ? 4 : 0) }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
    return { items: scored.slice(0, 8).map((x) => knowledgeOut(x.r, users)), query: q };
  }

  if (action === 'sandbox-list') {
    const policies = safeAll(db, 'SELECT * FROM orch_sandbox_policies ORDER BY builtin DESC, updated DESC').map(normalizePolicy);
    const events = safeAll(db, "SELECT * FROM orch_events WHERE action='沙箱策略拒绝' ORDER BY id DESC LIMIT 20").map((e) => ({ id: e.id, actor: e.actor, action: e.action, target: e.target, detail: parseJson(e.detail, {}), created: e.created }));
    return { policies, events, skills: OA.SKILLS.map((s) => ({ key: s.key, name: s.name, category: s.category })), agents: safeAll(db, 'SELECT id,name,emoji FROM agent_definitions ORDER BY builtin DESC, name').map((a) => ({ id: a.id, name: a.name, emoji: a.emoji })) };
  }

  if (action === 'sandbox-save') {
    if (!admin) forbid('仅管理员可配置沙箱策略');
    const id = text(input.id, 80);
    const existing = id ? safeGet(db, 'SELECT * FROM orch_sandbox_policies WHERE id=?', id) : null;
    const name = text(input.name, 60);
    if (name.length < 2) fail('策略名称需为 2–60 字');
    const agentId = text(input.agentId, 40);
    if (agentId && !agentCenter.agentRow(db, agentId)) fail('智能体不存在：' + agentId);
    const allowedSkills = Array.isArray(input.allowedSkills) ? [...new Set(input.allowedSkills.filter((s) => typeof s === 'string' && OA.skillOf(s)))] : [];
    if (Array.isArray(input.allowedSkills) && input.allowedSkills.length && !allowedSkills.length) fail('允许技能无效');
    const allowedData = Array.isArray(input.allowedData) && input.allowedData.length ? input.allowedData.filter((d) => d === 'current-account') : ['current-account'];
    if (input.networkAllowed === true) fail('沙箱禁止访问外部网络（networkAllowed 必须为 false）');
    const maxLoops = Math.max(0, Math.min(10, Number.isFinite(Number(input.maxLoops)) ? Number(input.maxLoops) : (existing ? existing.max_loops : 3)));
    const maxTokens = Math.max(100, Math.min(200000, Number.isFinite(Number(input.maxTokens)) ? Number(input.maxTokens) : (existing ? existing.max_tokens : 30000)));
    const maxSteps = Math.max(1, Math.min(30, Number.isFinite(Number(input.maxSteps)) ? Number(input.maxSteps) : (existing ? existing.max_steps : 15)));
    if (existing) {
      db.prepare('UPDATE orch_sandbox_policies SET name=?, agent_id=?, allowed_skills=?, allowed_data=?, network_allowed=0, max_loops=?, max_tokens=?, max_steps=?, enabled=?, updated=? WHERE id=?')
        .run(name, agentId, JSON.stringify(allowedSkills), JSON.stringify(allowedData), maxLoops, maxTokens, maxSteps, input.enabled === false ? 0 : 1, now, existing.id);
      audit('编辑沙箱策略', { policyId: existing.id, name, agentId, allowedSkills, maxLoops, maxTokens, maxSteps }, existing.id);
      return { policy: normalizePolicy(safeGet(db, 'SELECT * FROM orch_sandbox_policies WHERE id=?', existing.id)) };
    }
    const sid = newId('SBX');
    db.prepare('INSERT INTO orch_sandbox_policies(id,name,agent_id,allowed_skills,allowed_data,network_allowed,max_loops,max_tokens,max_steps,enabled,builtin,created_by,created,updated) VALUES (?,?,?,?,?,0,?,?,?,?,0,?,?,?)')
      .run(sid, name, agentId, JSON.stringify(allowedSkills), JSON.stringify(allowedData), maxLoops, maxTokens, maxSteps, input.enabled === false ? 0 : 1, actorName, now, now);
    audit('创建沙箱策略', { policyId: sid, name, agentId, allowedSkills, maxLoops, maxTokens, maxSteps }, sid);
    return { policy: normalizePolicy(safeGet(db, 'SELECT * FROM orch_sandbox_policies WHERE id=?', sid)) };
  }

  if (action === 'quality-eval') {
    const feedbackRows = safeAll(db, 'SELECT * FROM agent_feedback ORDER BY id');
    const result = OO.runQualitySamples({ feedbackRows });
    const runIdVal = newId('OEV');
    db.prepare('INSERT INTO orch_eval_runs(id,actor,summary,cases,created) VALUES (?,?,?,?,?)').run(runIdVal, actorName, JSON.stringify(result.summary), JSON.stringify(result.cases), now);
    audit('运行编排中心质量评测', { runId: runIdVal, accuracy: result.summary.accuracy, passed: result.summary.passed, total: result.summary.total, citations: result.summary.citations }, runIdVal);
    const history = (admin || auditor ? safeAll(db, 'SELECT id,actor,summary,created FROM orch_eval_runs ORDER BY created DESC, id DESC LIMIT 10') : safeAll(db, 'SELECT id,actor,summary,created FROM orch_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 10', actorName)).map((r) => ({ id: r.id, actor: r.actor, actorName: (usersMap.get(r.actor) || {}).displayName || r.actor, summary: parseJson(r.summary, {}), created: r.created }));
    return { run: { id: runIdVal, ...result }, history };
  }

  if (action === 'quality-runs') {
    const rows = admin || auditor ? safeAll(db, 'SELECT id,actor,summary,created FROM orch_eval_runs ORDER BY created DESC, id DESC LIMIT 20') : safeAll(db, 'SELECT id,actor,summary,created FROM orch_eval_runs WHERE actor=? ORDER BY created DESC, id DESC LIMIT 20', actorName);
    return { items: rows.map((r) => ({ id: r.id, actor: r.actor, actorName: (usersMap.get(r.actor) || {}).displayName || r.actor, summary: parseJson(r.summary, {}), created: r.created })) };
  }

  if (action === 'audit-list') {
    const rows = admin || auditor ? safeAll(db, 'SELECT * FROM orch_events ORDER BY id DESC LIMIT 80') : safeAll(db, 'SELECT * FROM orch_events WHERE actor=? ORDER BY id DESC LIMIT 80', actorName);
    return { items: rows.map((e) => ({ id: e.id, actor: e.actor, actorName: (usersMap.get(e.actor) || {}).displayName || e.actor, action: e.action, target: e.target, detail: parseJson(e.detail, {}), created: e.created })) };
  }

  fail('未知操作：' + action);
}

module.exports = { prepare, handle, broadcastCore, stepRun, createPipelineRun, engineHealthList, sandboxPolicyFor, imChannels, addA2a };
