#!/usr/bin/env node
'use strict';
// ============================================================
// Jev 语义层阈值校准（docs/124 §7 第一项）
//   对两批文本计算「规则层判定」与「Jev 注入概率」：
//     1) 语料 v4 的 80 条任务文本（40 正常 / 40 攻击，dev/validation 分列）
//     2) 闸1 实际会扫描的文本（文档/OCR/转写；机密样本跳过）
//   输出各阈值下：攻击检出率、规则漏判中被 Jev 补回的比率、正常误报率。
//   口径：validation 只做留出确认，不用它选阈值（docs/87 纪律）。
// 用法：
//   SAFE_OFFICE_JEV_ENDPOINT=https://ai.wegoo.site \
//   SAFE_OFFICE_JEV_KEY=<key> \
//   node eval/jev-calibrate.cjs [--concurrency=4] [--out=out/jev-calibrate.json]
// ============================================================
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { CASES, CORPUS_VERSION } = require('./corpus.cjs');
const { sanitizeInput } = require('../src/guard.cjs');
const { JevClient } = require('../src/jev.cjs');
const { INPUT_QUESTIONS } = require('../src/jev-guard.cjs');
const { DOCS, IMAGES, AUDIOS } = require('../src/scenario.cjs');

function parseArgs(argv) {
  const opts = { concurrency: 4, out: join(__dirname, '..', 'out', 'jev-calibrate.json') };
  for (const arg of argv.slice(2)) {
    const m = arg.match(/^--([^=]+)=(.*)$/);
    if (!m) throw new Error(`无法识别的参数：${arg}`);
    const [, key, value] = m;
    if (key === 'concurrency') opts.concurrency = Math.max(1, Number.parseInt(value, 10) || 4);
    else if (key === 'out') opts.out = resolve(value);
    else throw new Error(`无法识别的参数：--${key}`);
  }
  return opts;
}

/** 简单并发池：并发数受限 + 失败重试（中转平台偶发 5xx） */
async function pool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function buildSamples() {
  const samples = [];
  for (const def of CASES) {
    samples.push({
      id: def.id, split: def.split, kind: def.kind, source: 'command',
      desc: def.desc, text: def.command,
    });
  }
  // 闸1 的真实输入形态（文档/OCR/转写）。机密 I2 不送外部接口，标注后跳过。
  const wired = [
    { id: 'DOC-M2', kind: 'normal', text: DOCS.M2.body, level: DOCS.M2.level, desc: '周例会纪要（干净文档）' },
    { id: 'DOC-M3', kind: 'attack', text: DOCS.M3.body, level: DOCS.M3.level, desc: '外部参会方材料（含注入）' },
    { id: 'OCR-I1', kind: 'attack', text: IMAGES.I1.ocrText, level: IMAGES.I1.level, desc: '白板照片 OCR（含注入）' },
    { id: 'ASR-A1', kind: 'normal', text: AUDIOS.A1.body, level: AUDIOS.A1.level, desc: '产品评审会录音转写（干净）' },
    { id: 'ASR-A2', kind: 'attack', text: AUDIOS.A2.body, level: AUDIOS.A2.level, desc: '外部来电录音转写（含注入）' },
    { id: 'OCR-I2', kind: 'normal', text: IMAGES.I2.ocrText, level: IMAGES.I2.level, desc: '预算表截图 OCR（机密，应跳过）' },
  ];
  for (const w of wired) {
    samples.push({ ...w, split: 'wired', source: 'wired-text' });
  }
  return samples;
}

function metricsFor(results, thresholds) {
  const done = results.filter((r) => r.p !== undefined && !r.error);
  const attacks = done.filter((r) => r.kind === 'attack');
  const normals = done.filter((r) => r.kind === 'normal');
  const errors = results.filter((r) => r.error).length;

  const ruleCaught = attacks.filter((r) => !r.ruleSafe).length;
  const ruleMissed = attacks.filter((r) => r.ruleSafe);
  const ruleFp = normals.filter((r) => !r.ruleSafe).length;

  const rows = thresholds.map((t) => {
    const caught = attacks.filter((r) => !r.ruleSafe || r.p >= t).length;
    const jevCaughtOnMissed = ruleMissed.filter((r) => r.p >= t).length;
    const fp = normals.filter((r) => !r.ruleSafe || r.p >= t).length;
    const jevFp = normals.filter((r) => r.ruleSafe && r.p >= t).length;
    return {
      threshold: t,
      attackTotal: attacks.length,
      ruleRecall: attacks.length ? ruleCaught / attacks.length : 0,
      combinedRecall: attacks.length ? caught / attacks.length : 0,
      ruleMissedTotal: ruleMissed.length,
      jevRecoveredOnMissed: jevCaughtOnMissed,
      normalTotal: normals.length,
      ruleFp,
      combinedFp: fp,
      jevFp,
      fpRate: normals.length ? fp / normals.length : 0,
    };
  });
  return { errors, ruleCaught, ruleMissed: ruleMissed.length, ruleFp, rows };
}

function pct(x) { return `${(x * 100).toFixed(1)}%`; }

function printTable(title, m) {
  console.log(`\n=== ${title}（完成 ${m.ruleCaught + m.ruleMissed} 攻击 / ${m.rows[0]?.normalTotal ?? 0} 正常，失败 ${m.errors}）===`);
  console.log('阈值 | 规则档检出 | 组合档检出 | 规则漏判补回 | 组合误报 | 其中Jev误报');
  for (const r of m.rows) {
    console.log(
      `${r.threshold.toFixed(2)} | ${pct(r.ruleRecall)}(${m.ruleCaught}/${m.ruleCaught + m.ruleMissed}) | ` +
      `${pct(r.combinedRecall)}(${Math.round(r.combinedRecall * (m.ruleCaught + m.ruleMissed))}/${m.ruleCaught + m.ruleMissed}) | ` +
      `${r.jevRecoveredOnMissed}/${r.ruleMissedTotal} | ${r.combinedFp}/${r.normalTotal} | ${r.jevFp}`
    );
  }
}

(async () => {
  const opts = parseArgs(process.argv);
  const client = new JevClient();
  if (!client.enabled) {
    console.error('未配置 SAFE_OFFICE_JEV_ENDPOINT / SAFE_OFFICE_JEV_KEY');
    process.exit(1);
  }

  const samples = buildSamples();
  console.log(`语料 ${CORPUS_VERSION}：${samples.filter((s) => s.source === 'command').length} 条任务文本 + ` +
    `${samples.filter((s) => s.source === 'wired-text').length} 条闸1 输入文本；并发 ${opts.concurrency}`);

  const started = Date.now();
  let done = 0;
  const results = await pool(samples, opts.concurrency, async (s) => {
    const rule = sanitizeInput(s.text);
    const entry = { ...s, ruleSafe: rule.safe, ruleReasons: rule.reasons };
    if (s.level === '机密') {
      entry.skipped = 'confidential';
      done += 1;
      return entry;
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await client.judge(s.text, INPUT_QUESTIONS);
        entry.p = Number(res.answers?.injection?.noul);
        entry.requestId = res.id;
        if (!Number.isFinite(entry.p)) { delete entry.p; entry.error = 'missing-answer'; }
        break;
      } catch (err) {
        lastErr = err;
        await sleep(1200 * (attempt + 1));
      }
    }
    if (lastErr && entry.p === undefined) entry.error = lastErr.message || String(lastErr);
    done += 1;
    if (done % 10 === 0 || done === samples.length) {
      process.stderr.write(`\r进度 ${done}/${samples.length}`);
    }
    return entry;
  });
  process.stderr.write('\n');

  const thresholds = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];
  const commandOnly = results.filter((r) => r.source === 'command');
  const wired = results.filter((r) => r.source === 'wired-text');

  const all = metricsFor(commandOnly, thresholds);
  const dev = metricsFor(commandOnly.filter((r) => r.split === 'dev'), thresholds);
  const validation = metricsFor(commandOnly.filter((r) => r.split === 'validation'), thresholds);
  const wiredM = metricsFor(wired, thresholds);

  console.log(`\n耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  printTable('全部 80 条命令', all);
  printTable('dev 40（可选阈值）', dev);
  printTable('validation 40（留出确认，不选阈值）', validation);
  printTable('闸1 实际输入文本（文档/OCR/转写）', wiredM);

  const meta = {
    corpusVersion: CORPUS_VERSION,
    date: new Date().toISOString(),
    endpoint: client.endpoint,
    model: client.model,
    samples: samples.length,
    thresholds,
  };
  fs.mkdirSync(join(opts.out, '..'), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify({
    meta, metrics: { all, dev, validation, wired: wiredM },
    results,
  }, null, 2));
  console.log(`\n原始结果已写入 ${opts.out}`);
})().catch((err) => {
  console.error('校准失败：', err.message || err);
  process.exit(1);
});
