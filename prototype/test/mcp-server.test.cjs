'use strict';
// MCP 真实联调：仓库内最小 server ↔ McpClient ↔ ToolRegistry
const test = require('node:test');
const assert = require('node:assert');
const { startMcpServer } = require('../mcp-server.cjs');
const { McpClient, createHttpTransport, registerMcpTools } = require('../src/mcp-adapter.cjs');
const { ToolRegistry } = require('../src/tool-registry.cjs');
const { PolicyEngine } = require('../src/governance.cjs');

test('MCP：initialize / tools/list / tools/call 真实 HTTP 链路', async (t) => {
  const started = await startMcpServer({ port: 0 });
  t.after(() => started.close());
  const transport = createHttpTransport({ url: started.url });
  const client = new McpClient({ transport });

  const init = await client.initialize();
  assert.equal(init.serverInfo.name, 'safe-office-minimal-mcp');
  const tools = await client.listTools();
  assert.ok(tools.some((x) => x.name === 'wordCount'));
  const result = await client.callTool('wordCount', { text: 'ab\nc' });
  assert.match(result.content[0].text, /字符数=4/);
});

test('MCP：注册到 ToolRegistry，策略+沙箱显式声明后 executor 可调用', async (t) => {
  const started = await startMcpServer({ port: 0 });
  t.after(() => started.close());
  const transport = createHttpTransport({ url: started.url });
  const client = new McpClient({ transport });
  const registry = new ToolRegistry();
  const policy = new PolicyEngine();

  const result = await registerMcpTools({
    registry, client, policy,
    defaults: {
      namePrefix: 'mcp_', capability: 'MCP 演示', level: 'L1',
      sandbox: { local: true }, policies: [{ role: '员工', decision: 'allow' }],
    },
  });
  assert.deepEqual(result.registered.sort(), ['mcp_echo', 'mcp_wordCount']);
  const output = await registry.get('mcp_wordCount').executor({ args: { text: 'hello' } });
  assert.match(output, /字符数=5/);
  assert.equal(policy.decide('员工', 'mcp_wordCount'), 'allow');
});

test('MCP：token 不匹配 → 401，客户端不会拿到工具', async (t) => {
  const started = await startMcpServer({ port: 0, token: 'secret-token' });
  t.after(() => started.close());
  const bad = createHttpTransport({ url: started.url });
  await assert.rejects(() => new McpClient({ transport: bad }).initialize(), /401/);

  const good = createHttpTransport({ url: started.url, headers: { 'x-mcp-token': 'secret-token' } });
  const tools = await new McpClient({ transport: good }).listTools();
  assert.ok(Array.isArray(tools));
});

test('MCP：非对象 JSON（null / 数字 / 数组）返回 400，进程不崩溃', async (t) => {
  const started = await startMcpServer({ port: 0 });
  t.after(() => started.close());
  for (const body of ['null', '5', '[]', '"x"']) {
    const res = await fetch(started.url, { method: 'POST', body });
    assert.equal(res.status, 400, `body=${body}`);
    const data = await res.json();
    assert.equal(data.error.code, -32600);
  }
  // 服务仍可用
  const ok = await new McpClient({ transport: createHttpTransport({ url: started.url }) }).listTools();
  assert.ok(ok.some((x) => x.name === 'echo'));
});

test('MCP：多字节字符跨 TCP 块边界不被破坏；超限请求体返回 413', async (t) => {
  const net = require('node:net');
  const started = await startMcpServer({ port: 0 });
  t.after(() => started.close());
  const { port } = started;
  const payload = Buffer.from(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: '中文测试' } },
  }));
  const cut = payload.indexOf(0xe4) + 1; // 切在第一个汉字的第 1 字节之后
  const head = Buffer.from(`POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`);
  const reply = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let out = '';
    sock.on('data', (d) => { out += d; });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
    sock.write(Buffer.concat([head, payload.subarray(0, cut)]));
    setTimeout(() => { sock.write(payload.subarray(cut)); }, 50);
  });
  assert.match(reply, /中文测试/);

  const big = 'a'.repeat(1024 * 1024 + 10);
  const res = await fetch(started.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x', params: { big } }) });
  assert.equal(res.status, 413);
});
