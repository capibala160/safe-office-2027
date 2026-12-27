'use strict';
// FastAPI 向量服务桥接专项测试（v0.89.x 第一阶段）。
// 1) worker ↔ 假 FastAPI：请求契约、分词一致、缓存、打分、校验与故障回退（需要本地 BGE 模型）；
// 2) bridge.cjs 子进程：逐行 JSON 推理协议（需要本地 BGE 模型）；
// 3) 真 FastAPI 服务：入参校验、并发与向量一致性（设置 SAFE_OFFICE_AI_TEST_URL 才运行）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { listenSafe } = require('./support/listen-safe.cjs');
const bge = require('../src/bge.cjs');

const ROOT = path.join(__dirname, '..');
const MODEL_DIR = path.join(ROOT, 'models/bge-small-zh-v1.5');
const WORKER = require.resolve('../src/bge-worker.cjs');
const BRIDGE = path.join(ROOT, 'ai/bridge.cjs');
const DIGEST = '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a';
const DIMENSIONS = 512;
const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

const hasTokenizer = fs.existsSync(path.join(MODEL_DIR, 'tokenizer.json')) &&
  fs.existsSync(path.join(MODEL_DIR, 'tokenizer_config.json'));
const hasModel = fs.existsSync(path.join(MODEL_DIR, 'model.onnx'));
const skipWorker = hasTokenizer && hasModel && bge.available ? false : '本地 BGE 模型/内存不可用';

const serviceUrl = process.env.SAFE_OFFICE_AI_TEST_URL?.trim().replace(/\/+$/, '');
const skipService = serviceUrl ? false : '未设置 SAFE_OFFICE_AI_TEST_URL';

let localState;
/** 本地分词器 + ONNX 引擎：仅在有模型时惰性加载，用于对照与回退期望值。 */
function local() {
  if (localState) return localState;
  const { Tokenizer } = require('@huggingface/tokenizers');
  const tokenizer = new Tokenizer(
    require('../models/bge-small-zh-v1.5/tokenizer.json'),
    require('../models/bge-small-zh-v1.5/tokenizer_config.json'),
  );
  const onnx = require('../src/bge-onnx.cjs');
  const vectors = new Map();
  const state = {
    ids(text) {
      const { ids } = tokenizer.encode(text);
      if (ids.length > 512) ids.splice(511, ids.length - 512);
      return ids;
    },
    async vector(text) {
      if (vectors.has(text)) return vectors.get(text);
      if (!state.session) state.session = await onnx.load();
      const vector = await onnx.encode(state.session, state.ids(text));
      vectors.set(text, vector);
      return vector;
    },
  };
  localState = state;
  return state;
}

function unit(index = 0) {
  const vector = new Array(DIMENSIONS).fill(0);
  vector[index] = 1;
  return vector;
}

function assertClose(actual, expected, eps = 1e-5) {
  assert.equal(actual.length, expected.length);
  let max = 0;
  for (let i = 0; i < expected.length; i += 1) {
    const delta = Math.abs(actual[i] - expected[i]);
    if (delta > max) max = delta;
  }
  assert.ok(max <= eps, `向量最大偏差 ${max} 超过 ${eps}`);
}

function assertUnit(vector) {
  assert.ok(Array.isArray(vector) || ArrayBuffer.isView(vector), '向量应为数组');
  assert.equal(vector.length, DIMENSIONS);
  const norm = Math.hypot(...vector);
  assert.ok(Number.isFinite(norm) && Math.abs(norm - 1) <= 1e-4, `向量范数 ${norm}`);
}

function startFake(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try { body = JSON.parse(raw); } catch { body = undefined; }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, raw });
      handler(req, res);
    });
  });
  return listenSafe(server).then(port => ({
    server,
    requests,
    url: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections?.();
      return new Promise(resolve => server.close(() => resolve()));
    },
  }));
}

function replyJson(res, status, payload) {
  const raw = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
  res.end(raw);
}

function embedOk(res, vector) {
  replyJson(res, 200, { digest: DIGEST, vector });
}

function openWorker(endpoint, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (endpoint === undefined) delete env.SAFE_OFFICE_BGE_URL;
  else env.SAFE_OFFICE_BGE_URL = endpoint;
  const worker = new Worker(WORKER, { env });
  const queue = [];
  const waiters = [];
  let failure;
  const failAll = error => {
    if (!failure) failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  worker.on('message', value => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(value);
    else queue.push(value);
  });
  worker.on('error', failAll);
  worker.on('exit', code => { if (code !== 0) failAll(new Error(`worker 提前退出（${code}）`)); });
  return {
    push(message) { worker.postMessage(message); },
    next(timeoutMs = 10000) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker 响应超时')), timeoutMs);
        waiters.push({
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); },
        });
      });
    },
    async close() { await worker.terminate(); },
  };
}

async function once(endpoint, message, options = {}) {
  const worker = openWorker(endpoint, options.env);
  try {
    worker.push(message);
    return await worker.next(options.timeout || 10000);
  } finally {
    await worker.close();
  }
}

/** 远端失败：断言确实请求过假服务，且返回的是本地 ONNX 模型的向量。 */
async function expectFallback(t, handler, text, env) {
  const fake = await startFake(handler);
  t.after(() => fake.close());
  const expected = await local().vector(text);
  const value = await once(fake.url, { query: null, passages: [text] }, { timeout: 12000, env });
  assert.ok(fake.requests.length >= 1, '远端未被调用');
  assert.equal(value.length, 1);
  assert.ok(value[0] instanceof Float32Array);
  assertUnit(value[0]);
  assertClose(value[0], expected, 1e-5);
  return { fake, value };
}

// ---------------------------------------------------------------- 远端协议

test('远端协议：POST /v1/embed，JSON 请求头，请求体仅含合法分词编号', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => embedOk(res, unit(0)));
  t.after(() => fake.close());
  const value = await once(fake.url, { query: null, passages: ['报销标准'] });
  assert.equal(fake.requests.length, 1);
  const [request] = fake.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/embed');
  assert.match(request.headers['content-type'], /^application\/json/);
  assert.deepEqual(Object.keys(request.body), ['ids']);
  assert.ok(Array.isArray(request.body.ids));
  assert.ok(request.body.ids.length >= 2 && request.body.ids.length <= 512);
  for (const id of request.body.ids) assert.ok(Number.isInteger(id) && id >= 0 && id < 21128);
  assert.equal(value.length, 1);
});

test('资料编码：分词编号与本地分词器一致，返回 512 维 Float32 单位向量', { skip: skipWorker }, async t => {
  const text = '员工出差住宿费限额为每天五百元。';
  const fake = await startFake((req, res) => embedOk(res, unit(5)));
  t.after(() => fake.close());
  const value = await once(fake.url, { query: null, passages: [text] });
  assert.deepEqual(fake.requests[0].body.ids, local().ids(text));
  assert.ok(value[0] instanceof Float32Array);
  assertUnit(value[0]);
  assert.equal(value[0][5], 1);
});

test('检索打分：查询与资料分别经远端编码，返回余弦相似度', { skip: skipWorker }, async t => {
  let calls = 0;
  const fake = await startFake((req, res) => {
    calls += 1;
    embedOk(res, calls === 3 ? unit(1) : unit(0));
  });
  t.after(() => fake.close());
  const value = await once(fake.url, { query: '报销', passages: ['甲', '乙'] });
  assert.equal(fake.requests.length, 3);
  assert.equal(value.length, 2);
  assert.ok(Math.abs(value[0] - 1) < 1e-6);
  assert.ok(Math.abs(value[1]) < 1e-6);
});

test('查询编码：短查询带检索指令前缀，返回一个查询向量', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => embedOk(res, unit(2)));
  t.after(() => fake.close());
  const value = await once(fake.url, { query: '报销标准', passages: [], embed: true });
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(fake.requests[0].body.ids, local().ids(QUERY_PREFIX + '报销标准'));
  assert.notDeepEqual(fake.requests[0].body.ids, local().ids('报销标准'));
  assert.equal(value.length, 1);
  assert.ok(value[0] instanceof Float32Array);
  assert.equal(value[0][2], 1);
});

test('查询编码：超过 416 字的长查询分段编码（2 段 → 2 次远端请求）', { skip: skipWorker }, async t => {
  let calls = 0;
  const fake = await startFake((req, res) => {
    calls += 1;
    embedOk(res, unit(calls - 1));
  });
  t.after(() => fake.close());
  const value = await once(fake.url, { query: '问'.repeat(450), passages: [], embed: true });
  assert.equal(fake.requests.length, 2);
  assert.equal(value.length, 2);
  assertUnit(value[0]);
  assertUnit(value[1]);
});

test('缓存：相同文本第二次编码不再请求远端', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => embedOk(res, unit(4)));
  t.after(() => fake.close());
  const worker = openWorker(fake.url);
  try {
    const message = { query: null, passages: ['重复的文本'] };
    worker.push(message);
    const first = await worker.next();
    worker.push(message);
    const second = await worker.next();
    assert.equal(fake.requests.length, 1);
    assert.deepEqual(Array.from(first[0]), Array.from(second[0]));
  } finally {
    await worker.close();
  }
});

test('地址归一：SAFE_OFFICE_BGE_URL 末尾斜杠被去掉，请求路径仍为 /v1/embed', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => embedOk(res, unit(0)));
  t.after(() => fake.close());
  const value = await once(fake.url + '/', { query: null, passages: ['归一'] });
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].url, '/v1/embed');
  assert.equal(value.length, 1);
});

test('业务端链路：bge.cjs → worker → FastAPI，打分使用远端向量', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => embedOk(res, unit(0)));
  t.after(() => fake.close());
  const entry = JSON.stringify(path.join(ROOT, 'src/bge.cjs'));
  const script = `const bge=require(${entry});bge.score('报销标准',['甲','乙']).then(scores=>console.log('RESULT:'+JSON.stringify(scores)),error=>{console.error(error);process.exit(1);});`;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: { ...process.env, SAFE_OFFICE_BGE_URL: fake.url },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const line = stdout.split(/\r?\n/).find(item => item.startsWith('RESULT:'));
  assert.ok(line, `缺少结果输出：${stdout}`);
  const scores = JSON.parse(line.slice('RESULT:'.length));
  assert.equal(fake.requests.length, 3);
  assert.ok(Math.abs(scores[0] - 1) < 1e-6);
  assert.ok(Math.abs(scores[1] - 1) < 1e-6);
});

// ---------------------------------------------------------------- 校验与回退

test('回退：响应 digest 不匹配 → 拒绝远端结果并回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 200, { digest: '0'.repeat(64), vector: unit(9) }), '摘要不符');
  assert.equal(fake.requests.length, 1);
});

test('回退：向量长度不是 512 → 拒绝并回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 200, { digest: DIGEST, vector: unit(0).slice(0, 511) }), '维度不符');
  assert.equal(fake.requests.length, 1);
});

test('回退：向量含非有限值 → 拒绝并回退本地模型', { skip: skipWorker }, async t => {
  const broken = unit(0).map((value, index) => (index === 3 ? null : value));
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 200, { digest: DIGEST, vector: broken }), '非有限值');
  assert.equal(fake.requests.length, 1);
});

test('回退：向量未归一化 → 拒绝并回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 200, { digest: DIGEST, vector: new Array(DIMENSIONS).fill(0.05) }), '未归一化');
  assert.equal(fake.requests.length, 1);
});

test('回退：响应不是 JSON → 拒绝并回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('not json'); }, '非JSON');
  assert.equal(fake.requests.length, 1);
});

test('回退：HTTP 500 → 回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 500, { detail: 'boom' }), '服务错误');
  assert.equal(fake.requests.length, 1);
});

test('回退：HTTP 422 → 回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => replyJson(res, 422, { detail: 'Invalid token id' }), '入参被拒');
  assert.equal(fake.requests.length, 1);
});

test('回退：响应超时（3 秒中止）→ 回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t, () => { /* 永不响应 */ }, '超时回退');
  assert.equal(fake.requests.length, 1);
});

test('回退：302 重定向被拒绝 → 回退本地模型', { skip: skipWorker }, async t => {
  const { fake } = await expectFallback(t,
    (req, res) => { res.writeHead(302, { Location: '/elsewhere' }); res.end(); }, '重定向');
  assert.equal(fake.requests.length, 1);
});

test('冷却：回退后冷却期内不再请求远端', { skip: skipWorker }, async t => {
  const fake = await startFake((req, res) => replyJson(res, 500, { detail: 'down' }));
  t.after(() => fake.close());
  const worker = openWorker(fake.url, { SAFE_OFFICE_BGE_RETRY_MS: '60000' });
  try {
    worker.push({ query: null, passages: ['冷却甲'] });
    const first = await worker.next();
    assertClose(first[0], await local().vector('冷却甲'), 1e-5);
    worker.push({ query: null, passages: ['冷却乙'] });
    const second = await worker.next();
    assertClose(second[0], await local().vector('冷却乙'), 1e-5);
    assert.equal(fake.requests.length, 1);
  } finally {
    await worker.close();
  }
});

test('恢复：冷却期过后重新请求远端，成功时返回远端向量', { skip: skipWorker }, async t => {
  let healthy = false;
  const fake = await startFake((req, res) => {
    if (healthy) embedOk(res, unit(11));
    else replyJson(res, 503, { detail: 'starting' });
  });
  t.after(() => fake.close());
  const worker = openWorker(fake.url, { SAFE_OFFICE_BGE_RETRY_MS: '80' });
  try {
    worker.push({ query: null, passages: ['恢复前'] });
    const before = await worker.next();
    assertClose(before[0], await local().vector('恢复前'), 1e-5);
    healthy = true;
    await new Promise(resolve => setTimeout(resolve, 200));
    worker.push({ query: null, passages: ['恢复后'] });
    const after = await worker.next();
    assert.equal(fake.requests.length, 2);
    assert.ok(after[0] instanceof Float32Array);
    assert.equal(after[0][11], 1);
    assert.equal(after[0][0], 0);
  } finally {
    await worker.close();
  }
});

// ---------------------------------------------------------------- bridge 子进程

function runBridge(input) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BRIDGE], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('bridge 子进程：单行 ids 返回与本地 ONNX 一致的 512 维单位向量', { skip: skipWorker }, async () => {
  const text = '桥接测试';
  const { code, stdout, stderr } = await runBridge(JSON.stringify(local().ids(text)) + '\n');
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const vector = JSON.parse(lines[0]);
  assertUnit(vector);
  assertClose(vector, await local().vector(text), 1e-5);
});

test('bridge 子进程：多行输入逐行返回，输入结束后正常退出', { skip: skipWorker }, async () => {
  const texts = ['第一段', '第二段'];
  const input = texts.map(text => JSON.stringify(local().ids(text))).join('\n') + '\n';
  const { code, stdout, stderr } = await runBridge(input);
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  for (let i = 0; i < texts.length; i += 1) {
    assertClose(JSON.parse(lines[i]), await local().vector(texts[i]), 1e-5);
  }
});

// ---------------------------------------------------------------- 真 FastAPI 服务（可选）

async function health() {
  const response = await fetch(serviceUrl + '/health');
  assert.equal(response.status, 200);
  return response.json();
}

async function embed(ids) {
  const response = await fetch(serviceUrl + '/v1/embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); } catch { body = raw; }
  return { status: response.status, body };
}

test('FastAPI /health：返回模型名、向量维度、引擎与已完成推理计数', { skip: skipService }, async () => {
  const body = await health();
  assert.equal(body.model, 'bge-small-zh-v1.5');
  assert.equal(body.dimensions, DIMENSIONS);
  assert.ok(typeof body.engine === 'string' && body.engine.length > 0);
  assert.ok(Number.isInteger(body.completed) && body.completed >= 0);
});

test('FastAPI /v1/embed：合法分词编号返回 digest 与单位向量，completed 递增', { skip: skipService }, async () => {
  const before = (await health()).completed;
  const { status, body } = await embed([101, 102]);
  assert.equal(status, 200);
  assert.equal(body.digest, DIGEST);
  assertUnit(body.vector);
  assert.equal((await health()).completed, before + 1);
});

test('FastAPI 向量与本地 ONNX 引擎一致（3 组文本）', { skip: skipService || skipWorker }, async () => {
  for (const text of ['报销标准', '差旅费用管理办法', '员工出差住宿费限额为每天五百元。']) {
    const { status, body } = await embed(local().ids(text));
    assert.equal(status, 200, text);
    assert.equal(body.digest, DIGEST, text);
    assertClose(body.vector, await local().vector(text), 1e-4);
  }
});

test('FastAPI 入参校验：少于 2 个或超过 512 个 token 返回 422', { skip: skipService }, async () => {
  for (const ids of [[101], new Array(513).fill(101)]) {
    const { status, body } = await embed(ids);
    assert.equal(status, 422);
    assert.equal(body.detail, 'Invalid token sequence');
  }
});

test('FastAPI 入参校验：非整数 token 返回 422', { skip: skipService }, async () => {
  for (const ids of [[101, '102'], [101, 102.5], [101, true], [101, null]]) {
    const { status, body } = await embed(ids);
    assert.equal(status, 422, JSON.stringify(ids));
    assert.equal(body.detail, 'Invalid token sequence');
  }
});

test('FastAPI 入参校验：负数或超出词表的 token id 返回 422', { skip: skipService }, async () => {
  for (const ids of [[-1, 102], [101, 21128], [101, 999999]]) {
    const { status, body } = await embed(ids);
    assert.equal(status, 422, JSON.stringify(ids));
    assert.equal(body.detail, 'Invalid token id');
  }
});

test('FastAPI 入参校验：缺少 ids 或非法 JSON 返回 422', { skip: skipService }, async () => {
  const missing = await fetch(serviceUrl + '/v1/embed', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(missing.status, 422);
  assert.equal((await missing.json()).detail, 'Invalid token sequence');
  const malformed = await fetch(serviceUrl + '/v1/embed', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
  });
  assert.equal(malformed.status, 422);
  assert.equal((await malformed.json()).detail, 'Invalid token sequence');
});

test('FastAPI 并发：16 个并发推理请求全部成功', { skip: skipService }, async () => {
  const before = (await health()).completed;
  const results = await Promise.all(Array.from({ length: 16 }, (_, index) => embed([101, 102 + (index % 10)])));
  for (const { status, body } of results) {
    assert.equal(status, 200);
    assert.equal(body.digest, DIGEST);
    assertUnit(body.vector);
  }
  assert.equal((await health()).completed - before, 16);
});

test('FastAPI 文档端点关闭：/openapi.json、/docs、/redoc 均返回 404', { skip: skipService }, async () => {
  for (const pathname of ['/openapi.json', '/docs', '/redoc']) {
    const response = await fetch(serviceUrl + pathname);
    assert.equal(response.status, 404, pathname);
  }
});
