'use strict';

const { randomUUID } = require('node:crypto');
const agents = require('./agent-center.cjs');
const intel = require('./intel-center.cjs');
const review = require('./review-center.cjs');
const OA = require('../public/office-agent.js');
const OO = require('../public/office-orchestration.js');

/**
 * @typedef {{id:string,type:string,name:string,x:number,y:number,field?:string,op:string,value:string,
 *   text:string,limit:number,skill:string,reviewer:string,breakpoint?:boolean}} FlowNode
 * @typedef {{nodes:FlowNode[],edges:Array<{from:string,to:string,port:string}>}} FlowGraph
 * @typedef {{graph:FlowGraph,owner:string,id:string,status:string,inputs:Record<string,any>,
 *   events:any[],results:Record<string,any>,partial:Record<string,any[]>,active:string[],
 *   passed:string[],tokens:number,debug:boolean,wait?:string,reviewer?:string,error?:string,
 *   boundHash?:string,waitSince?:string}} FlowJob
 */

/** @type {Record<string,string>} */
const labels = {
  start: '开始', condition: '条件判断', map: '变量映射', fork: '并行分发', join: '合并结果',
  loop: '逐行循环', agent: '专业智能体', knowledge: '知识检索', model: '大模型',
  draft: '起草报告', meeting: '会议通知草稿', approval: '人工审批', seal: '报告签章',
  phone: '鸿蒙 / 手机回执', ws63: 'WS63 回执', end: '结束',
};
const operations = {
  gt: '大于', ge: '大于等于', lt: '小于', le: '小于等于', eq: '等于', contains: '包含',
};
/** @type {Record<string,string[]>} */
const skills = {
  legal: ['legal', 'legal.review'], finance: ['finance', 'finance.check'],
  discussion: ['review', 'discussion.run'], verify: ['review', 'evidence.verify'],
  security: ['security', 'security.check'], device: ['monitor', 'device.patrol'],
  draft: ['writing', 'draft.generate'], meeting: ['schedule', 'meeting.notice'],
};
const key = /^[a-z][a-z0-9_]{0,31}$/;
const queue = new WeakSet();

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS flow_versions (
      id TEXT, version INTEGER, owner TEXT NOT NULL, name TEXT NOT NULL,
      graph TEXT NOT NULL, shared INTEGER NOT NULL, created TEXT NOT NULL,
      PRIMARY KEY(id,version)
    );
    CREATE TABLE IF NOT EXISTS flow_jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, reviewer TEXT,
      data TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS flow_jobs_queue ON flow_jobs(status,updated);
  `);
}

/** @param {unknown} ok @param {string} message @returns {asserts ok} */
function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

/** @param {FlowGraph} graph */
function validate(graph) {
  requireValue(graph, '缺少流程定义');
  const { nodes, edges } = graph;
  requireValue(Array.isArray(nodes) && nodes.length >= 2 && nodes.length <= 40 &&
    Array.isArray(edges) && edges.length <= 80 && JSON.stringify(graph).length < 64000, '需要 2 至 40 个节点、最多 80 条连线');
  const ids = new Set();
  for (const n of nodes) {
    requireValue(n && typeof n.id === 'string' && key.test(n.id) && !(n.id in Object.prototype)
      && !ids.has(n.id) && Object.hasOwn(labels, n.type), '节点编号重复或类型无效');
    requireValue(typeof n.name === 'string' && n.name.trim() && n.name.length <= 60 &&
      Number.isFinite(n.x) && Number.isFinite(n.y), '节点名称或坐标无效');
    requireValue(typeof n.type === 'string' && (n.field === undefined || typeof n.field === 'string'), '节点参数无效');
    if (n.type === 'condition') {
      requireValue(typeof n.op === 'string' && Object.hasOwn(operations, n.op) && ['number','string'].includes(typeof n.value) && String(n.value ?? '').trim(), '请配置判断条件');
      if (!['eq', 'contains'].includes(n.op)) requireValue(Number.isFinite(Number(n.value)), '比较阈值必须是数字');
    }
    if (['loop', 'agent'].includes(n.type)) requireValue(typeof n.skill === 'string' && Object.hasOwn(skills, n.skill), '请选择智能体技能');
    if (n.type === 'model') requireValue(n.field === 'goal', '模型节点仅支持公开目标');
    if (n.type === 'loop') requireValue(Number.isInteger(n.limit) && n.limit >= 1 && n.limit <= 10, '循环上限为 1 至 10');
    if (n.type === 'approval') requireValue(typeof n.reviewer === 'string' && n.reviewer.trim(), '请指定审批账号');
    if (n.type === 'map') requireValue(typeof n.text === 'string' && n.text.length <= 4000, '请填写映射模板');
    ids.add(n.id);
  }
  requireValue(nodes.filter(n => n.type === 'start').length === 1 && nodes.some(n => n.type === 'end'), '需要唯一开始和至少一个结束节点');
  const unique = new Set();
  for (const e of edges) {
    const token = [e.from, e.port, e.to].join(':');
    requireValue(ids.has(e.from) && ids.has(e.to) && !unique.has(token), '连线重复或端点不存在');
    unique.add(token);
  }
  const ready = new Set();
  const ancestors = new Map();
  while (ready.size < nodes.length) {
    const node = nodes.find(n => !ready.has(n.id) && edges.filter(e => e.to === n.id).every(e => ready.has(e.from)));
    requireValue(node, '存在循环连线，请使用逐行循环节点');
    const incoming = edges.filter(e => e.to === node.id);
    const outgoing = edges.filter(e => e.from === node.id);
    requireValue(node.type === 'start' ? !incoming.length : incoming.length, node.name + ' 缺少输入或起点有入边');
    const ports = node.type === 'condition' ? ['yes', 'no', 'missing'] : node.type === 'end' ? [] : ['next'];
    requireValue(outgoing.every(e => ports.includes(e.port)) && ports.every(p => outgoing.some(e => e.port === p)),
      node.name + ' 请连接所有出口（条件包含缺值出口）');
    const sources = new Set(incoming.flatMap(e => [e.from, ...ancestors.get(e.from)]));
    const refs = [node.field, ...String(node.text || '').matchAll(/\{\{([^{}]+)\}\}/g)].filter(Boolean);
    for (const ref of refs) {
      if (!ref) continue;
      const path = typeof ref === 'string' ? ref : ref[1];
      requireValue(['goal','amount','risk','items','input'].includes(path) || (sources.has(path.split('.')[0])
        && /^[a-z0-9_]+\.(text|count|summary|branch)$/.test(path)), '变量必须来自上游：' + path);
    }
    ancestors.set(node.id, sources);
    ready.add(node.id);
  }
  return graph;
}

/** @param {FlowNode} n @param {any} value */
function branch(n, value) {
  if (value == null || !String(value).trim()) return 'missing';
  if (n.op === 'eq') return String(value).trim() === String(n.value).trim() ? 'yes' : 'no';
  if (n.op === 'contains') return String(value).includes(n.value) ? 'yes' : 'no';
  const left = Number(value);
  const right = Number(n.value);
  if (!Number.isFinite(left)) return 'missing';
  /** @type {Record<string,boolean>} */
  const matches = { gt: left > right, ge: left >= right, lt: left < right, le: left <= right };
  return matches[n.op] ? 'yes' : 'no';
}

/** @param {FlowJob} job @param {FlowNode} n */
function incoming(job, n) {
  const edges = job.graph.edges.filter(edge => edge.to === n.id);
  const live = edges.filter(edge => {
    const output = job.results[edge.from];
    return output && !output.skipped && (output.branch || 'next') === edge.port;
  });
  const input = live.map(edge => job.results[edge.from].text).filter(Boolean).join('\n');
  function read(/** @type {string} */ path) {
    if (path === 'input') return input;
    if (!path.includes('.')) return job.inputs[path];
    const [id, field] = path.split('.');
    return job.results[id]?.[field];
  }
  return { live, input, read };
}

/** @param {FlowJob} job @param {FlowNode} node @param {string} state */
function trace(job, node, state, detail = '') {
  job.events.push({ id: node.id, name: node.name, state, detail, at: new Date().toISOString() });
}

/** @param {any} db @param {FlowJob} job */
function persist(db, job) {
  const updated = new Date().toISOString();
  db.prepare('UPDATE flow_jobs SET status=?,reviewer=?,data=?,updated=? WHERE id=?')
    .run(job.status, job.reviewer || '', JSON.stringify(job), updated, job.id);
}

/** @param {any} auth @param {string} owner */
function actorOf(auth, owner) {
  const user = auth?.listUsers().find((/** @type {any} */ u) => u.username === owner && !u.disabled);
  requireValue(user && ['管理员','员工','审计员'].includes(user.role), '账号已停用或角色已变更');
  return { actor: owner, role: user.role };
}

/** @param {any} service @param {string} prompt */
async function publicChat(service, prompt) {
  requireValue(typeof prompt === 'string' && prompt.trim() && prompt.length <= 4000, '模型输入须为 1 至 4000 字');
  requireValue(!/1[3-9]\d{9}|\d{16,19}/.test(prompt) &&
    (await service.runtime.jevSemantic?.checkInput(prompt))?.level !== 'block', '请移除敏感信息');
  return (await service.chat([{ role: 'user', content: prompt }])).reply;
}

/** @param {any} service @param {any} auth @param {FlowJob} job @param {FlowNode} n @param {any} ErrorType */
async function execute(service, auth, job, n, ErrorType) {
  const db = service.store.db;
  const ctx = actorOf(auth, job.owner);
  const { input, read } = incoming(job, n);
  const value = read(n.field || 'input');
  const goal = String(value ?? '').trim();
  if (n.type === 'start') return { text: job.inputs.goal };
  if (n.type === 'condition') {
    const route = branch(n, value);
    return { branch: route, text: input, summary: { yes: '满足', no: '否则', missing: '缺少数据' }[route] };
  }
  let mappedSize = 0;
  if (n.type === 'map') return { text: n.text.replace(/\{\{([^{}]+)\}\}/g, (_, field) => {
    const v = read(field);
    requireValue(v !== undefined && v !== '', '映射变量为空：' + field);
    mappedSize += String(v).length;
    requireValue(mappedSize <= 64000, '映射文本过长');
    return String(v);
  }) };
  if (['fork','join','end'].includes(n.type)) return { text: input };
  if (n.type === 'knowledge') {
    /** @type {any} */
    const data = await review.handle(service, ctx, auth, { action: 'search', query: goal }, ErrorType);
    const hits = data.hits.slice(0, 8);
    return { count: hits.length, summary: data.engine + ' · ' + hits.length + ' 条',
      text: hits.map((/** @type {any} */ hit) => hit.title + ' · ' + hit.quote).join('\n') || '未找到授权制度条款' };
  }
  if (n.type === 'model') {
    requireValue(job.inputs.public === true && n.field === 'goal', '模型仅可接收本次明确标为公开的任务目标');
    return { text: await publicChat(service, goal) };
  }
  const [agentId, skill] = skills[['agent','loop'].includes(n.type) ? n.skill : n.type];
  const policy = require('./orchestration-center.cjs').sandboxPolicyFor(db, agentId);
  const lines = n.type === 'loop' ? goal.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [goal];
  requireValue(goal && lines.length, '节点输入为空');
  if (n.type === 'loop') requireValue(lines.length <= Math.min(n.limit, policy?.maxLoops || 10), '输入行数超过循环或沙箱上限');
  const parts = job.partial[n.id] ||= [];
  for (let i = parts.length; i < lines.length; i++) {
    const current = actorOf(auth, job.owner);
    const access = agents.usableAgent(db, agentId, current.role, current.actor);
    const spec = OA.skillOf(skill);
    requireValue(access.ok && access.row.enabled && JSON.parse(access.row.skills).includes(skill) &&
      OA.LEVEL_RANK[access.row.level] >= OA.LEVEL_RANK[spec.levelMin] && spec.risk !== '高', '当前岗位或智能体未获该技能授权');
    const test = OO.sandboxAllows(policy, { agentId, skill, dataScope: 'current-account',
      steps: job.graph.nodes.length, tokens: job.tokens });
    requireValue(test.allowed, test.reasons.join('；'));
    const today = new Date(Date.now() + 28800000).toISOString().slice(0,10);
    const bundle = intel.buildContext(service, current, auth, { today });
    const result = await agents.executeSkill(service, current, auth, skill, access.row, lines[i], bundle, { today });
    const text = String(result.text || result.summary || '').slice(0, 12000);
    job.tokens += OA.estimateTokens(text);
    parts.push({ text, summary: result.summary, count: result.items?.length || 0 });
    if (n.type === 'loop') {
      trace(job, n, '循环', (i + 1) + '/' + lines.length);
      persist(db, job);
    }
  }
  return n.type === 'loop' ? { text: parts.map(p => p.text).join('\n'), count: parts.length } : parts[0];
}

/** @type {Record<string,string>} */
const gates = { approval: '等待审批', seal: '等待签章', ws63: '等待设备', phone: '等待设备' };

/** @param {any} service @param {any} auth @param {FlowJob} job @param {any} ErrorType */
async function advance(service, auth, job, ErrorType) {
  const db = service.store.db;
  const { nodes, edges } = job.graph;
  job.active = [];
  while (true) {
    const pending = nodes.filter(n => !job.results[n.id]);
    if (!pending.length) {
      job.status = '已完成';
      break;
    }
    const ready = pending.filter(n => edges.filter(e => e.to === n.id).every(e => job.results[e.from]));
    requireValue(ready.length, '流程无法继续');
    const skipped = ready.filter(n => n.type !== 'start' && !incoming(job, n).live.length);
    if (skipped.length) {
      for (const n of skipped) {
        job.results[n.id] = { skipped: true };
        trace(job, n, '已跳过');
      }
      continue;
    }
    const stop = ready.find(n => n.breakpoint && !job.passed.includes(n.id));
    if (stop) {
      job.status = '断点暂停';
      job.passed.push(stop.id);
      trace(job, stop, job.status);
      break;
    }
    const gate = ready.find(n => gates[n.type]);
    if (gate) {
      job.status = gates[gate.type];
      job.wait = gate.id;
      job.reviewer = gate.type === 'approval' ? gate.reviewer : job.owner;
      if (gate.type === 'approval') {
        actorOf(auth, job.reviewer);
        requireValue(job.reviewer !== job.owner, '审批人必须与发起人不同');
      }
      if (gate.type === 'seal') {
        requireValue(actorOf(auth, job.owner).role === '管理员' && job.inputs.checkId, '请由管理员指定审查记录编号');
      }
      if (['phone','ws63'].includes(gate.type)) {
        const ctx = actorOf(auth, job.owner);
        const op = service._assertOperationVisible(job.inputs.operationId, ctx.actor, ctx.role);
        requireValue(op.state === 'frozen', '请选择尚待确认的冻结操作');
        job.boundHash = op.operationHash;
        job.waitSince = new Date().toISOString();
      }
      trace(job, gate, job.status);
      break;
    }
    const batch = ready.slice(0, job.debug ? 1 : 4);
    job.active = batch.map(n => n.id);
    for (const n of batch) trace(job, n, '运行中');
    persist(db, job);
    await Promise.all(batch.map(async n => {
      const begin = Date.now();
      try {
        const result = await execute(service, auth, job, n, ErrorType);
        requireValue((result.text || '').length <= 64000, '节点输出超过 64000 字');
        job.results[n.id] = result;
        delete job.partial[n.id];
        trace(job, n, '已完成', (result.summary || '') + ' · ' + (Date.now() - begin) + ' ms');
      } catch (error) {
        job.error = String(error instanceof Error ? error.message : error).slice(0, 300);
        trace(job, n, '失败', job.error);
      }
      job.active = job.active.filter(id => id !== n.id);
      persist(db, job);
    }));
    if (job.error) {
      job.status = '失败';
      break;
    }
    if (job.debug && nodes.some(n => !job.results[n.id])) {
      job.status = '单步暂停';
      break;
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  persist(db, job);
}

/** @param {any} service @param {any} auth @param {any} ErrorType */
async function drain(service, auth, ErrorType) {
  const db = service.store.db;
  if (queue.has(db)) return;
  queue.add(db);
  try {
    while (db.isOpen !== false) {
      const row = db.prepare("SELECT data FROM flow_jobs WHERE status='运行中' ORDER BY updated LIMIT 1").get();
      if (!row) return;
      const job = JSON.parse(row.data);
      try {
        actorOf(auth, job.owner);
        await advance(service, auth, job, ErrorType);
      } catch (error) {
        if (db.isOpen === false) return;
        job.status = '失败';
        job.error = String(error instanceof Error ? error.message : error).slice(0,300);
        job.reviewer = '';
        persist(db, job);
      }
    }
  } finally {
    queue.delete(db);
  }
}

/** @param {any} service @param {any} auth @param {any} ErrorType */
function wake(service, auth, ErrorType) {
  setImmediate(() => drain(service, auth, ErrorType).catch(() => console.warn('图形工作流等待恢复')));
}

// A designated reviewer sees the submitted request and progress, never
// document excerpts, signatures, loop checkpoints or model outputs.
/** @param {FlowJob} job */
function reviewerView(job) {
  return {
    ...job, inputs: { goal: job.inputs.goal, amount: job.inputs.amount, risk: job.inputs.risk },
    results: {}, partial: {}, events: job.events.map(({ id, name, state, at }) => ({ id, name, state, at })),
  };
}

/** @param {any} service @param {any} input */
async function design(service, input) {
  const instruction = String(input.instruction || '').trim();
  requireValue(instruction && instruction.length <= 500, '请用 500 字以内描述流程');
  /** @type {FlowGraph|null} */
  const base = input.graph || null;
  const prompt = [
    '根据用户要求新建或修改办公流程。只输出 JSON，格式 {"nodes":[{"id":"start","name":"开始","type":"start","x":0,"y":0}],"edges":[{"from":"start","port":"next","to":"end"}]}。',
    '有向无环图，唯一 start，至少一个 end，所有路径到达结束。横向每层间距 230，纵向间距 150。id 仅小写字母数字下划线，字母开头。',
    '类型：start,end,condition,map,agent,knowledge,draft,meeting,loop,join,fork。condition 必须连接 yes、no、missing 三出口并提供 field、op(gt/ge/lt/le/eq/contains)、value。其他节点出口 next。',
    'agent、loop 需要 skill(legal/finance/security/discussion/verify/device)，loop 逐行循环 limit 为 1-3。field 可为 goal、amount、risk、items、input 或上游编号.text。map 的 text 用 {{goal}} 引用。不得增加外发或授权。保留未要求修改的节点。',
    '原图：' + JSON.stringify(base), '要求：' + instruction,
  ].join('\n');
  const raw = await publicChat(service, prompt);
  /** @type {FlowGraph} */
  let graph;
  try { graph = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/gi, '')); }
  catch { throw new Error('模型未生成有效流程，请重新描述'); }
  validate(graph);
  for (const n of graph.nodes) {
    if (gates[n.type] || n.type === 'model') {
      requireValue(base?.nodes.some(old => old.id === n.id && old.type === n.type), '审批、签章、设备和模型节点请手动添加');
    }
  }
  for (const n of base?.nodes || []) {
    if (gates[n.type]) requireValue(graph.nodes.some(item => item.id === n.id && item.type === n.type && item.reviewer === n.reviewer), '请手动调整审批节点');
  }
  return { graph };
}

/** @param {any} service @param {any} context @param {any} auth @param {any} input @param {any} ErrorType @param {Function} audit */
async function handle(service, context, auth, input, ErrorType, audit) {
  const db = service.store.db;
  const owner = context.actor;
  const admin = context.role === '管理员';
  const now = new Date().toISOString();
  const latest = (/** @type {string} */ id) => db.prepare('SELECT * FROM flow_versions WHERE id=? ORDER BY version DESC LIMIT 1').get(id);
  const forbid = () => { throw new ErrorType('FORBIDDEN', '无权操作此流程', 403); };
  try {
    if (input.action === 'flow-list') {
      const flows = db.prepare(`SELECT id,owner,name,version,shared FROM flow_versions f
        WHERE (owner=? OR shared=1) AND version=(SELECT max(version) FROM flow_versions WHERE id=f.id)
        ORDER BY created DESC`).all(owner);
      const runs = db.prepare(`SELECT id,status,owner,updated,json_extract(data,'$.name') name FROM flow_jobs
        WHERE owner=? OR reviewer=? ORDER BY updated DESC LIMIT 80`).all(owner,owner);
      const users = auth.listUsers().filter((/** @type {any} */ u) => !u.disabled && ['管理员','员工','审计员'].includes(u.role) && u.username !== owner)
        .map((/** @type {any} */ u) => ({ id: u.username, name: u.displayName || u.username }));
      return { flows, runs, owner, admin, users, labels, operations };
    }
    if (input.action === 'flow-ai') return await design(service, input);
    if (input.action === 'flow-save') {
      const graph = validate(input.graph);
      const name = String(input.name || '').trim().slice(0,80);
      requireValue(name, '请填写流程名称');
      const id = input.id || randomUUID();
      const last = latest(id);
      if (input.id && last?.owner !== owner) forbid();
      requireValue((last?.version || 0) === (input.version || 0), '流程版本已更新，请重新加载');
      const version = (last?.version || 0) + 1;
      db.prepare('INSERT INTO flow_versions VALUES (?,?,?,?,?,?,?)')
        .run(id, version, owner, name, JSON.stringify(graph), Number(input.shared === true), now);
      audit('保存图形流程', { version, shared: input.shared === true }, id);
      return { id, version };
    }
    if (input.action === 'flow-load') {
      const head = latest(input.id);
      if (!head || (head.owner !== owner && !head.shared)) forbid();
      const mine = head.owner === owner;
      const row = mine && input.version ? db.prepare('SELECT * FROM flow_versions WHERE id=? AND version=?').get(input.id,input.version) : head;
      requireValue(row, '找不到指定版本');
      return { ...row, graph: JSON.parse(row.graph), version: head.version, selected: row.version, mine };
    }
    if (input.action === 'flow-run') {
      const row = latest(input.id);
      if (!row || row.owner !== owner) forbid();
      requireValue(row.version === input.version, '请加载最新流程版本');
      const graph = validate(JSON.parse(row.graph));
      const policy = require('./orchestration-center.cjs').sandboxPolicyFor(db, '');
      requireValue(graph.nodes.length <= (policy?.maxSteps || 40), '节点数超过组织沙箱上限');
      /** @type {Record<string,any>} */
      const inputs = {};
      for (const field of ['goal','amount','risk','items','operationId','checkId']) inputs[field] = String(input.inputs?.[field] ?? '').trim();
      inputs.public = input.inputs?.public === true;
      requireValue(inputs.goal && JSON.stringify(inputs).length <= 8000, '请填写目标，输入总长度不得超过 8000 字');
      const job = { id: randomUUID(), owner, name: row.name, flow: row.id, version: row.version,
        graph, inputs, results: {}, events: [], partial: {}, active: [], passed: [], tokens: 0, status: '运行中', debug: input.debug === true };
      db.prepare('INSERT INTO flow_jobs VALUES (?,?,?,?,?,?)').run(job.id,owner,job.status,'',JSON.stringify(job),now);
      audit('启动图形流程', { flow: row.id, version: row.version }, job.id);
      wake(service, auth, ErrorType);
      return { job };
    }
    const row = db.prepare('SELECT * FROM flow_jobs WHERE id=?').get(input.runId || '');
    if (!row || (row.owner !== owner && row.reviewer !== owner)) forbid();
    /** @type {FlowJob} */
    const job = JSON.parse(row.data);
    if (input.action === 'flow-detail') {
      if (row.owner === owner) return { job };
      return { job: reviewerView(job) };
    }
    const n = job.graph.nodes.find(item => item.id === job.wait);
    service.store._transaction(() => {
      if (input.action === 'flow-cancel') {
        if (row.owner !== owner) forbid();
        requireValue(!['已完成','运行中','已取消','已拒绝'].includes(job.status), '只能取消等待中的任务');
        job.status = '已取消';
      } else if (input.action === 'flow-decide') {
        requireValue(n, '无待处理节点');
        if (row.reviewer !== owner || job.status !== gates[n.type]) forbid();
        requireValue(input.confirm === true, '需明确确认');
        let proof;
        if (n.type === 'approval') {
          if (input.approved === false) job.status = '已拒绝';
          else requireValue(input.approved === true, '请选择审批结果');
          proof = { text: incoming(job, n).input, summary: owner + (input.approved ? ' 已批准' : ' 已拒绝') };
        } else if (n.type === 'seal') {
          if (!admin) forbid();
          const signed = review.handle(service, context, auth, { action: 'seal', id: job.inputs.checkId }, ErrorType);
          proof = { text: '审查报告已签章：' + job.inputs.checkId, signed };
        } else {
          const op = service._assertOperationVisible(job.inputs.operationId, owner, context.role);
          requireValue(op.state === 'executed' && op.operationHash === job.boundHash, '对应业务操作尚未执行');
          const receipt = db.prepare(`UPDATE flow_receipts SET used_by=? WHERE operation=? AND hash=? AND transport=?
            AND confirmation=? AND created>=? AND used_by IS NULL`).run(job.id,op.operationId,job.boundHash,n.type,op.confirmationId || '',job.waitSince);
          requireValue(receipt.changes === 1, '尚未收到对应设备的有效确认回执');
          proof = { text: labels[n.type] + ' 已核验 · ' + op.operationId };
        }
        job.results[n.id] = proof;
        trace(job, n, job.status === '已拒绝' ? '已拒绝' : '已完成', proof.summary || proof.text);
        if (job.status !== '已拒绝') job.status = '运行中';
      } else if (input.action === 'flow-continue') {
        if (owner !== row.owner) forbid();
        requireValue(['断点暂停','单步暂停','失败'].includes(job.status), '当前流程不可继续');
        job.debug = input.debug === true;
        job.error = '';
        job.status = '运行中';
      } else throw new Error('未知流程操作');
      job.wait = '';
      job.reviewer = '';
      persist(db, job);
    });
    audit('图形流程' + input.action, { status: job.status, node: n?.id }, job.id);
    if (job.status === '运行中') wake(service, auth, ErrorType);
    return owner === row.owner ? { job } : { decided: true };
  } catch (err) {
    if (err instanceof ErrorType) throw err;
    throw new ErrorType('BAD_REQUEST', err instanceof Error ? err.message : '流程操作失败', 400);
  }
}

module.exports = { prepare, handle, wake };
