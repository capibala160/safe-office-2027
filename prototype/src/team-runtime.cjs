'use strict';

const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const channels = new WeakMap();

/** @param {any} db */
function channel(db) {
  if (!channels.has(db)) channels.set(db, new EventEmitter());
  return channels.get(db);
}

/** @param {any} db */
function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      step TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      kind TEXT NOT NULL, content TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_message_cursor ON agent_messages(run_id,id);
    CREATE TABLE IF NOT EXISTS agent_review_checkpoint (
      step TEXT NOT NULL REFERENCES agent_run_steps(id) ON DELETE CASCADE,
      topic TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(step,topic)
    );
  `);
}

/** @param {any} db @param {{id:string,run_id:string}} step @param {string} sender @param {string} recipient @param {string} kind @param {string} content */
function publish(db, step, sender, recipient, kind, content) {
  const created = new Date().toISOString();
  content = String(content).slice(0, 500);
  const saved = db.prepare(`INSERT INTO agent_messages(run_id,step,sender,recipient,kind,content,created)
    VALUES (?,?,?,?,?,?,?)`).run(step.run_id, step.id, sender, recipient, kind, content, created);
  channel(db).emit(step.run_id, { id: Number(saved.lastInsertRowid), step: step.id, sender, recipient, kind, content, created });
}

/** @param {any} db @param {string} runId @param {number} after */
function history(db, runId, after = 0) {
  return db.prepare(`SELECT id,step,sender,recipient,kind,content,created FROM agent_messages
    WHERE run_id=? AND id>? ORDER BY id LIMIT 500`).all(runId, after);
}

// A short-lived subscription is reopened through the normal authenticated route.
/** @param {any} db @param {string} runId @param {number} after @param {import('node:http').ServerResponse} res @param {(() => boolean) | null} [check] */
function subscribe(db, runId, after, res, check) {
  const bus = channel(db);
  const send = (/** @type {any} */ frame) => {
    if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(frame) + '\n');
  };
  const write = (/** @type {any} */ frame) => {
    if (check && !check()) return close();
    send(frame);
  };
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const close = () => {
    clearTimeout(timer);
    bus.off(runId, write);
    bus.off('end:' + runId, close);
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  const timer = setTimeout(close, 15000);
  res.once('close', close);
  const rows = history(db, runId, after);
  rows.forEach(send);
  if (rows.length === 500 || !db.prepare('SELECT 1 FROM agent_background WHERE run_id=?').get(runId)) return close();
  bus.on(runId, write);
  bus.once('end:' + runId, close);
}

/** @param {any} db @param {string} runId */
function finish(db, runId) {
  channel(db).emit('end:' + runId);
}

const topics = {
  evidence: '证据核查',
  risk: '风险复核',
  dissent: '反向质询',
};

function endpoints() {
  return [...new Set((process.env.SAFE_OFFICE_TEAM_NODES || '').split(',')
    .map(item => item.trim().replace(/\/$/, '')).filter(Boolean))].slice(0, 8);
}

/** @param {string} url @param {object} [assignment] */
async function callNode(url, assignment) {
  const token = process.env.SAFE_OFFICE_AI_TOKEN;
  if (!token) throw new Error('缺少团队节点令牌');
  const response = await fetch(url + '/v1/team', {
    method: assignment ? 'POST' : 'GET', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: assignment && JSON.stringify(assignment), signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('团队节点不可用');
  return response.json();
}

async function discover() {
  return Promise.all(endpoints().map(async (url, index) => {
    const name = '节点 ' + (index + 1);
    const start = Date.now();
    try {
      const data = await callNode(url);
      const skills = Object.keys(topics).filter(key => data.skills.includes(key));
      return { name, online: true, runtime: data.runtime, skills, latency: Date.now() - start };
    } catch {
      return { name, online: false, skills: [] };
    }
  }));
}

/** @param {any} db @param {{id:string,run_id:string}} step @param {{opinions:Array<{id:string,risk:string,verification:{status:string,quoteExists?:boolean},quote:string}>}} discussion */
async function review(db, step, discussion) {
  const nodes = endpoints();
  const findings = discussion.opinions.map(item => ({
    id: item.id, risk: item.risk, status: item.verification.status, cited: item.verification.quoteExists === true,
  }));
  if (!nodes.length || !findings.length) return;
  const digest = createHash('sha256').update(JSON.stringify(discussion.opinions)).digest('hex');
  const tasks = Object.entries(topics).map(async ([topic, name], index) => {
    const cached = db.prepare('SELECT result FROM agent_review_checkpoint WHERE step=? AND topic=? AND digest=?')
      .get(step.id, topic, digest);
    if (cached) {
      publish(db, step, name, '组长', '恢复', cached.result);
      return cached.result;
    }
    publish(db, step, '组长', name, '委派', '复核 ' + findings.length + ' 条意见');
    for (let offset = 0; offset < nodes.length; offset++) {
      const node = (index + offset) % nodes.length;
      const current = db.prepare("SELECT status FROM agent_runs WHERE id=?").get(step.run_id);
      if (current?.status === '已取消') return null;
      let data;
      try {
        data = await callNode(nodes[node], { session: step.run_id, topic, findings });
        if (data.session !== step.run_id || data.member !== topic || !Array.isArray(data.ids)
          || data.ids.length > findings.length || data.ids.some((/** @type {string} */ id) => !findings.some(item => item.id === id))) {
          throw new Error('复核节点返回无效引用');
        }
      } catch {
        publish(db, step, name, '组长', '异常', '节点 ' + (node + 1) + ' 不可用');
        continue;
      }
      const result = name + '：' + (data.ids.length ? '需人工复查 ' + [...new Set(data.ids)].join('、') : '未标记额外意见');
      db.prepare('INSERT OR REPLACE INTO agent_review_checkpoint(step,topic,digest,result) VALUES (?,?,?,?)')
        .run(step.id, topic, digest, result);
      publish(db, step, name, '组长', '节点 ' + (node + 1), result);
      return result;
    }
    return null;
  });
  const results = await Promise.all(tasks);
  if (results.includes(null)) throw new Error('专家复核未完成，请检查团队节点后重试');
  return results;
}

module.exports = { prepare, publish, subscribe, finish, history, discover, review };
