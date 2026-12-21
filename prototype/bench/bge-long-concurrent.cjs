#!/usr/bin/env node
'use strict';

// 万篇长文档检索并发基准：
//   node bench/bge-long-concurrent.cjs [--docs=10000] [--users=12] [--rounds=3] [--tag=24]
// 说明：本地 CPU 上 1 万篇长文档（约 6 万条向量）全量真实编码按小样本测得约 17–20 ms/向量，
// 估算约 20 分钟；本基准按真实分段规则生成 10,000 篇 800–1200 字文档的段落槽位，
// 对目标/个人文档使用真实 BGE 向量，其余文档写入确定性归一化合成向量，用于隔离测量
// “万篇长文档规模下的检索并发路径”（SQLite 向量加载、BGE 查询编码、点积排序、权限过滤、
// 并发延迟）。真实编码吞吐在结果中单独以小样本测量并给出外推估计。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');
const bge = require('../src/bge.cjs');
const index = require('../src/bge-index.cjs');
const { handle } = require('../src/review-center.cjs');

function argNumber(name, fallback) {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const value = Number(hit.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} 必须是正数`);
  return Math.floor(value);
}
const DOCS = argNumber('docs', 10000);
const USERS = argNumber('users', 12);
const ROUNDS = argNumber('rounds', 3);
const TAG = (process.argv.find(arg => arg.startsWith('--tag=')) || '').slice(6).replace(/[^A-Za-z0-9_-]/g, '');
const { targets, queries, makeLongDoc, syntheticVector, percentile } = require('./long-corpus.cjs');

async function main() {
  assert.ok(bge.available, '本地 BGE 模型不可用或内存不足');
  const actors = Array.from({ length: USERS }, (_, i) => 'actor' + i);
  const docs = [];
  for (const [id, title, body] of targets) docs.push({ id, title, body, level: '公开' });
  for (const actor of actors) docs.push({ id: actor, title: '个人差旅制度', body: '差旅住宿报销限额 ' + actor, level: '公开' });
  for (let i = 0; docs.length < DOCS + targets.length + actors.length; i++) {
    const long = makeLongDoc(i);
    docs.push({ id: 'D' + i, title: long.title, body: long.body, level: '公开' });
  }
  // 只保留 DOCS 篇公共文档 + USERS 篇个人文档
  const publicLong = docs.slice(targets.length + actors.length, targets.length + actors.length + DOCS);
  const allDocs = [...targets.map(([id, title, body]) => ({ id, title, body, level: '公开' })),
    ...actors.map(actor => ({ id: actor, title: '个人差旅制度', body: '差旅住宿报销限额 ' + actor, level: '公开' })),
    ...publicLong];
  const byId = new Map(allDocs.map(doc => [doc.id, { ...doc, documentHash: doc.id }]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-bge-long-'));
  const storeFile = path.join(dir, 'long.sqlite');
  const originalStart = index.start;
  index.start = () => () => {};
  const server = await startServer({ port: 0, storeFile });
  try {
    const service = server.service;
    const db = service.store.db;
    db.exec('UPDATE bge_control SET paused=1');
    service.listDocuments = ({ actor } = {}) => allDocs.filter(doc => !actors.includes(doc.id) || doc.id === actor);
    service.getDocument = id => byId.get(id);
    const insert = db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',1,'admin')");
    db.exec('BEGIN IMMEDIATE');
    for (const doc of allDocs) insert.run(doc.id, doc.id);
    db.exec('COMMIT');
    const syncStarted = performance.now();
    index.sync(service);
    const syncMs = Math.round(performance.now() - syncStarted);
    const realIds = new Set([...targets.map(t => t[0]), ...actors]);
    const realStarted = performance.now();
    const realTexts = [];
    const realTasks = [];
    for (const id of realIds) {
      const input = byId.get(id);
      for (const [hash, text] of index.passages(input)) { realTasks.push({ id, hash }); realTexts.push(text); }
    }
    let realVectors = [];
    for (let i = 0; i < realTexts.length; i += 24) realVectors.push(...await bge.score(null, realTexts.slice(i, i + 24)));
    const save = db.prepare('UPDATE bge_segments SET vector=? WHERE doc=? AND hash=? AND vector IS NULL');
    db.exec('BEGIN IMMEDIATE');
    for (const [i, task] of realTasks.entries()) {
      const v = realVectors[i];
      save.run(Buffer.from(v.buffer, v.byteOffset, v.byteLength), task.id, task.hash);
    }
    db.exec('COMMIT');
    const realEncodeMs = Math.round(performance.now() - realStarted);
    // 其余长文档使用确定性合成向量，隔离检索并发路径
    const fillStarted = performance.now();
    const pending = db.prepare('SELECT doc,hash FROM bge_segments WHERE vector IS NULL').all();
    db.exec('BEGIN IMMEDIATE');
    for (const [i, row] of pending.entries()) {
      const v = syntheticVector(i + 1);
      save.run(Buffer.from(v.buffer, v.byteOffset, v.byteLength), row.doc, row.hash);
    }
    db.exec('COMMIT');
    const syntheticFillMs = Math.round(performance.now() - fillStarted);
    const state = index.status(db);
    assert.equal(state.ready, state.total);

    // 用 10 个公开目标问题测 Top1
    const targetRuns = [];
    for (const [query, expected] of queries) {
      const started = performance.now();
      const result = await handle(service, { actor: 'probe', role: '员工' }, null, { action: 'search', query }, Error);
      targetRuns.push({ query, expected, ms: Math.round(performance.now() - started), engine: result.engine,
        missing: result.missing, topDoc: result.hits[0]?.doc || null, hitAt1: result.hits[0]?.doc === expected });
    }
    assert.ok(targetRuns.every(run => run.hitAt1), JSON.stringify(targetRuns));

    const rounds = [];
    async function probe(users) {
      const started = performance.now();
      const results = await Promise.all(actors.slice(0, users).map(async actor => {
        const t0 = performance.now();
        const result = await handle(service, { actor, role: '员工' }, null,
          { action: 'search', query: '差旅住宿报销限额 ' + actor }, Error);
        assert.ok(result.hits.every(hit => !actors.includes(hit.doc) || hit.doc === actor), '可见性异常');
        assert.ok(result.hits.some(hit => hit.doc === actor), '缺少本人制度');
        return { ms: Math.round(performance.now() - t0), fallback: result.engine !== 'bge-small-zh-v1.5', missing: result.missing };
      }));
      const times = results.map(item => item.ms).sort((a, b) => a - b);
      const row = { users, wallMs: Math.round(performance.now() - started), p50: percentile(times, 0.5), p95: percentile(times, 0.95),
        max: times[times.length - 1], fallback: results.filter(item => item.fallback).length,
        missing: Math.max(...results.map(item => item.missing ?? 0)) };
      rounds.push(row);
      console.log(JSON.stringify(row));
      assert.equal(row.fallback, 0);
      assert.equal(row.missing, 0);
      return row;
    }
    for (const users of [1, 4, 8, 12, 24].filter(users => users <= USERS)) {
      for (let i = 0; i < ROUNDS; i++) await probe(users);
    }
    const report = {
      kind: 'benchmark-retrieval-with-synthetic-bulk-vectors',
      note: '目标/个人文档使用真实 BGE 向量；其余长文档使用确定性归一化合成向量，仅验证万篇长文档检索并发路径，不代表全量真实编码耗时',
      docs: allDocs.length, longDocs: publicLong.length, vectors: state.ready, segmentsPerLongDocAvg: Number(((state.total - (targets.length + actors.length) * 2) / publicLong.length).toFixed(2)),
      syncMs, realEncodeMs, realVectors: realTasks.length, syntheticFillMs,
      rssMB: Number((process.memoryUsage().rss / 1048576).toFixed(1)),
      maxRssMB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
      targetHitAt1: targetRuns.filter(run => run.hitAt1).length, targetQueries: targetRuns.length,
      targetRuns, rounds,
    };
    fs.mkdirSync(path.resolve(__dirname, '../out/bench'), { recursive: true });
    fs.writeFileSync(path.resolve(__dirname, '../out/bench/bge-long-concurrent' + (TAG ? '-' + TAG : '') + '.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, targetRuns: undefined, rounds: undefined }));
  } finally {
    index.start = originalStart;
    await server.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(storeFile + suffix, { force: true });
    fs.rmdirSync(dir);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
