#!/usr/bin/env node
'use strict';

// 智能写作长时间隔离负载 + 停服备份恢复演练（本机临时数据库，不调用外部模型或发件服务）。
// 用法：node bench/writing-soak.cjs [--minutes=10] [--drafts=500] [--clients=8]
// 结果写入 out/bench/writing-soak-<时间>.json（out 已 gitignore）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { createBackup, verifyBackup, restoreBackup } = require('../src/backup.cjs');

function argNumber(name, fallback) {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const value = Number(hit.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} 必须是正数`);
  return value;
}

const minutes = argNumber('minutes', 10);
const durationMs = argNumber('seconds', minutes * 60) * 1000;
const draftCount = Math.floor(argNumber('drafts', 500));
const clients = Math.floor(argNumber('clients', 8));
const endpoint = '/api/writing/space';
const maxSamples = 50000;

async function request(server, route, input) {
  const options = input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  };
  const response = await fetch(server.url + route, { ...options, signal: AbortSignal.timeout(60000) });
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
}

async function load(server) {
  const response = await request(server, endpoint);
  assert.equal(response.status, 200);
  return JSON.parse(response.data.toString());
}

function record(samples, value) {
  if (samples.length < maxSamples) samples.push(value);
  else samples[Math.floor(Math.random() * samples.length)] = value;
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function summarize(times) {
  const sorted = [...times].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: Number(percentile(sorted, 0.5).toFixed(1)),
    p95: Number(percentile(sorted, 0.95).toFixed(1)),
    p99: Number(percentile(sorted, 0.99).toFixed(1)),
    max: Number((sorted.at(-1) || 0).toFixed(1)),
  };
}

function mb(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(1));
}

function directoryBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? directoryBytes(full) : fs.statSync(full).size;
  }
  return total;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-writing-soak-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const launch = (dir) => startServer({
    host: '127.0.0.1', port: 0, allowVirtualConfirm: false,
    storeFile: path.join(dir, 'operations.db'), auditFile: path.join(dir, 'audit.jsonl'),
  });
  const writes = [];
  const reads = [];
  const rssSamples = [process.memoryUsage().rss];
  const sampler = setInterval(() => rssSamples.push(process.memoryUsage().rss), 5000);
  if (typeof sampler.unref === 'function') sampler.unref();
  let server;
  try {
    server = await launch(dataDir);
    const drafts = Array.from({ length: draftCount }, (_, index) => ({
      title: '长时负载文稿 ' + index, body: '例会材料及进展。'.repeat(40), history: [], sources: [],
    }));
    const created = await request(server, endpoint, { version: 0, drafts });
    assert.equal(created.status, 200);

    const startedAt = new Date().toISOString();
    const began = performance.now();
    const deadline = began + durationMs;
    let version = 1;
    let rounds = 0;
    let commits = 0;
    let conflicts = 0;
    let readCount = 0;
    let lastReport = began;

    while (performance.now() < deadline) {
      const next = version;
      const results = await Promise.all(Array.from({ length: clients }, async (_, index) => {
        const changes = drafts.map((draft, position) => position === index
          ? { ...draft, body: `轮次 ${next} 客户端 ${index}` } : position);
        const t0 = performance.now();
        const result = await request(server, endpoint, { changes, version: next });
        record(writes, performance.now() - t0);
        return { status: result.status, index, draft: changes[index] };
      }));
      const accepted = results.filter(item => item.status === 200);
      const rejected = results.filter(item => item.status === 409);
      if (accepted.length !== 1 || rejected.length !== clients - 1) {
        throw new Error(`第 ${rounds + 1} 轮写竞争结果异常：200=${accepted.length} 409=${rejected.length}`);
      }
      conflicts += rejected.length;
      commits += accepted.length;
      version += 1;
      drafts[accepted[0].index] = accepted[0].draft;

      await Promise.all(Array.from({ length: clients }, async () => {
        const t0 = performance.now();
        const data = await load(server);
        record(reads, performance.now() - t0);
        readCount += 1;
        assert.equal(data.version, version);
        assert.deepEqual(data.drafts, drafts);
      }));
      rounds += 1;

      if (performance.now() - lastReport >= 60000) {
        lastReport = performance.now();
        const integrity = server.service.store.db.prepare('PRAGMA integrity_check').get().integrity_check;
        console.log('progress', JSON.stringify({
          elapsed_s: Math.round((performance.now() - began) / 1000),
          rounds, commits, conflicts, reads: readCount,
          write_p95_ms: summarize(writes).p95, read_p95_ms: summarize(reads).p95,
          rss_mb: mb(process.memoryUsage().rss), integrity,
        }));
      }
    }

    const elapsedMs = performance.now() - began;
    const writeSummary = summarize(writes);
    const readSummary = summarize(reads);
    const integrityBefore = server.service.store.db.prepare('PRAGMA integrity_check').get().integrity_check;
    await server.close();
    server = null;

    // 停服后备份 → 校验 → 恢复到新目录 → 重启核对正文、版本与完整性
    const backup = createBackup({ dataDir, outDir: path.join(root, 'backup') });
    const verified = verifyBackup(backup.dir);
    assert.equal(verified.ok, true);
    const restoredDir = path.join(root, 'restored');
    const restored = restoreBackup({ backupDir: backup.dir, dataDir: restoredDir, force: true });
    assert.equal(restored.ok, true);
    server = await launch(restoredDir);
    const after = await load(server);
    assert.equal(after.version, version);
    assert.deepEqual(after.drafts, drafts);
    const integrityAfter = server.service.store.db.prepare('PRAGMA integrity_check').get().integrity_check;
    assert.equal(integrityAfter, 'ok');
    const auditLines = fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length;
    assert.ok(auditLines > 0);
    await server.close();
    server = null;

    const summary = {
      ok: true,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationSec: Number((elapsedMs / 1000).toFixed(1)),
      drafts: draftCount, clients, rounds, commits, conflicts, reads: readCount,
      writeLatencyMs: writeSummary,
      readLatencyMs: readSummary,
      rssStartMb: mb(rssSamples[0]),
      rssPeakMb: mb(Math.max(...rssSamples)),
      rssEndMb: mb(rssSamples.at(-1)),
      dbBytesBeforeBackup: mb(directoryBytes(dataDir)),
      auditLines,
      backup: { files: backup.files.length, bytes: backup.bytes, verified: verified.ok },
      restore: { restored: restored.restored, versionMatch: true, draftsMatch: true, integrityBefore, integrityAfter },
    };
    const outDir = path.join(__dirname, '..', 'out', 'bench');
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outFile = path.join(outDir, `writing-soak-${stamp}.json`);
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    console.log('saved', outFile);
  } finally {
    clearInterval(sampler);
    if (server) await server.close().catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
  }
}

main().catch(error => { console.error(error); process.exit(1); });
