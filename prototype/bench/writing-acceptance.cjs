'use strict';

// 隔离验收：临时端口和数据库，仅在本机运行，不调用外部模型或发件服务。
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { startServer } = require('../server.cjs');
const { docxToText } = require('../src/ingest.cjs');

const clients = 8;
const rounds = 20;
const endpoint = '/api/writing/space';

async function request(server, route, input) {
  const options = input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  };
  const response = await fetch(server.url + route, { ...options, signal: AbortSignal.timeout(30000) });
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
}

async function load(server) {
  const response = await request(server, endpoint);
  assert.equal(response.status, 200);
  return JSON.parse(response.data.toString());
}

function summarize(label, times) {
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(label, 'count', sorted.length, 'p95_ms', p95.toFixed(1), 'max_ms', sorted.at(-1).toFixed(1));
}

async function exercise(server) {
  const drafts = Array.from({ length: 500 }, (_, index) => ({
    title: '验收文稿 ' + index, body: '例会材料及进展。'.repeat(40), history: [], sources: [],
  }));
  assert.equal((await request(server, endpoint, { version: 0, drafts })).status, 200);
  const writes = [];
  const reads = [];
  const start = performance.now();
  for (let version = 1; version <= rounds; version++) {
    const results = await Promise.all(Array.from({ length: clients }, async (_, index) => {
      const changes = drafts.map((draft, position) => position === index
        ? { ...draft, body: '轮次 ' + version + ' 客户端 ' + index } : position);
      const began = performance.now();
      const result = await request(server, endpoint, { changes, version });
      writes.push(performance.now() - began);
      return { status: result.status, index, draft: changes[index] };
    }));
    const accepted = results.filter(item => item.status === 200);
    assert.equal(accepted.length, 1);
    assert.equal(results.filter(item => item.status === 409).length, clients - 1);
    const winner = accepted[0];
    drafts[winner.index] = winner.draft;
    await Promise.all(Array.from({ length: clients }, async () => {
      const began = performance.now();
      const data = await load(server);
      reads.push(performance.now() - began);
      assert.equal(data.version, version + 1);
      assert.deepEqual(data.drafts, drafts);
    }));
  }
  console.log('elapsed_ms', (performance.now() - start).toFixed(1), 'commits', rounds, 'expected_conflicts', (clients - 1) * rounds);
  summarize('writes_including_conflicts', writes);
  summarize('reads', reads);
  return drafts;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-writing-acceptance-'));
  const launch = () => startServer({
    host: '127.0.0.1', port: 0, allowVirtualConfirm: false,
    storeFile: path.join(dir, 'operations.db'), auditFile: path.join(dir, 'audit.jsonl'),
  });
  try {
    const first = await launch();
    let expected;
    try {
      expected = await exercise(first);
    } finally {
      await first.close();
    }
    const second = await launch();
    try {
      const state = await load(second);
      assert.equal(state.version, rounds + 1);
      assert.deepEqual(state.drafts, expected);
      assert.equal(second.service.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const body = '中文验收正文：周三在青竹厅开会。';
      for (const format of ['docx', 'pdf']) {
        const start = performance.now();
        const result = await request(second, '/api/writing/export', { title: '验收', body, format, sources: [] });
        assert.equal(result.status, 200);
        if (format === 'docx') assert.ok(docxToText(result.data).includes(body));
        else {
          assert.equal(result.data.subarray(0, 5).toString(), '%PDF-');
          assert.ok(result.data.subarray(-64).includes('%%EOF'));
        }
        console.log(format, 'bytes', result.data.length, 'elapsed_ms', (performance.now() - start).toFixed(1));
      }
      console.log('restart, integrity and exports OK');
    } finally {
      await second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
