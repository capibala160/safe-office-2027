'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { HttpLLM } = require('../src/llm.cjs');

const python = process.env.SAFE_OFFICE_AI_TEST_PYTHON;
test('FastAPI 网关：模型白名单、独立凭据、双模型、断流和取消', {
  skip: !python, timeout: 30000,
}, async t => {
  const seen = [];
  let disconnected;
  const closed = new Promise(resolve => { disconnected = resolve; });
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const request = JSON.parse(body);
    seen.push({ model: request.model, auth: req.headers.authorization });
    if (!request.stream) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ choices: [{ message: { content: request.model } }] }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
    const command = request.messages.at(-1).content;
    if (command === '停止') res.on('close', disconnected);
    else res.end(command === '中断' ? '' : 'data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const child = spawn(python, ['-B', '-m', 'uvicorn', 'service:app', '--host', '127.0.0.1',
    '--port', '0', '--no-access-log'], {
    cwd: path.join(__dirname, '../ai'),
    env: {
      ...process.env, SAFE_OFFICE_AI_ENGINE: 'node', SAFE_OFFICE_AI_TOKEN: 'internal',
      SAFE_OFFICE_AI_UPSTREAM_ENDPOINT: 'http://127.0.0.1:' + upstream.address().port,
      SAFE_OFFICE_AI_UPSTREAM_KEY: 'external', SAFE_OFFICE_LLM_MODEL: 'primary',
      SAFE_OFFICE_REVIEW_MODEL: 'secondary', SAFE_OFFICE_AI_CONCURRENCY: '1',
      NO_PROXY: '127.0.0.1',
    },
  });
  t.after(() => child.kill());
  const endpoint = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => reject(new Error('启动失败 ' + code)));
    child.stderr.on('data', data => {
      const address = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (address) resolve(address[0] + '/v1');
    });
  });
  const client = (model, apiKey = 'internal') => new HttpLLM({ model, apiKey, endpoint });
  const messages = content => [{ role: 'user', content }];
  await assert.rejects(client('primary', 'wrong').chat(messages('测试')), /401/);
  await assert.rejects(client('unknown').chat(messages('测试')), /403/);
  const primary = client('primary');
  assert.deepEqual(await Promise.all([primary.chat(messages('测试')),
    client('secondary').chat(messages('测试'))]), ['primary', 'secondary']);
  const chunks = [];
  const onDelta = chunk => chunks.push(chunk);
  assert.equal(await primary.chat(messages('正常'), { onDelta }), '第一段');
  assert.deepEqual(chunks, ['第一段']);
  await assert.rejects(primary.chat(messages('中断'), { onDelta }), /中断/);
  const controller = new AbortController();
  await assert.rejects(primary.chat(messages('停止'), {
    signal: controller.signal, onDelta: () => controller.abort(),
  }), { name: 'AbortError' });
  await closed;
  assert.equal(await primary.chat(messages('恢复')), 'primary');
  assert.equal(seen.length, 6);
  assert.ok(seen.every(entry => entry.auth === 'Bearer external'));
});
