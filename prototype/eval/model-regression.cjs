#!/usr/bin/env node
'use strict';

// 模型质量持续回归（v0.81）：对比基线/候选两次评测结果，检查准确率、误报率、漏报率与细分指标是否回退。
// 用法：node eval/model-regression.cjs <baseline.json> <candidate.json> [--accuracy-drop=0.01] [--fpr-rise=0.02] [--fnr-rise=0.02] [--fine-drop=0.01]
// 输入可为 eval/review-live.cjs 的 summary.json、eval/review.cjs 的输出或 eval/review-quality.cjs 的报告。

const fs = require('node:fs');

/** @param {any} input */
function metricOf(input) {
  if (!input || typeof input !== 'object') return {};
  const overall = input.overall || input;
  const flat = {
    accuracy: overall.accuracy,
    falsePositiveRate: overall.falsePositiveRate,
    falseNegativeRate: overall.falseNegativeRate,
    recall: overall.recall,
  };
  const fine = input.fine || {
    clauseAccuracy: input.clause?.caseAccuracy,
    clausePrecision: input.clause?.precision,
    clauseRecall: input.clause?.recall,
    citationAccuracy: input.citations?.accuracy,
    suggestionAccuracy: input.suggestions?.accuracy,
    severeRecall: input.severeRecall?.recall,
  };
  return { ...flat, ...Object.fromEntries(Object.entries(fine || {}).filter(([, value]) => typeof value === 'number')) };
}

/**
 * @param {any} baseline @param {any} candidate
 * @param {{accuracyDrop?:number, fprRise?:number, fnrRise?:number, fineDrop?:number}} [gates]
 */
function compare(baseline, candidate, gates = {}) {
  const limits = { accuracyDrop: 0.01, fprRise: 0.02, fnrRise: 0.02, fineDrop: 0.01, ...gates };
  const b = metricOf(baseline);
  const c = metricOf(candidate);
  /** @type {Record<string, number>} */
  const deltas = {};
  const regressions = [];
  const checks = [];
  const add = (/** @type {string} */ name, /** @type {'higher'|'lower'} */ kind, /** @type {number} */ limit) => {
    if (typeof b[name] !== 'number' || typeof c[name] !== 'number') return;
    const delta = Number((c[name] - b[name]).toFixed(4));
    deltas[name] = delta;
    const pass = kind === 'higher' ? delta >= -limit : delta <= limit;
    checks.push({ metric: name, baseline: b[name], candidate: c[name], delta, limit, kind, pass });
    if (!pass) {
      regressions.push(name + (kind === 'higher' ? ' 下降 ' : ' 上升 ') + Math.abs(delta * 100).toFixed(1) + ' 个百分点（允许 ' + (limit * 100).toFixed(1) + '）');
    }
  };
  add('accuracy', 'higher', limits.accuracyDrop);
  add('falsePositiveRate', 'lower', limits.fprRise);
  add('falseNegativeRate', 'lower', limits.fnrRise);
  for (const name of ['clauseAccuracy', 'clausePrecision', 'clauseRecall', 'citationAccuracy', 'suggestionAccuracy', 'severeRecall']) {
    add(name, 'higher', limits.fineDrop);
  }
  return { pass: regressions.length === 0 && checks.length > 0, compared: checks.length, limits, checks, deltas, regressions };
}

/** @param {string[]} args */
function parseGates(args) {
  /** @type {{accuracyDrop?:number, fprRise?:number, fnrRise?:number, fineDrop?:number}} */
  const gates = {};
  const keys = { 'accuracy-drop': 'accuracyDrop', 'fpr-rise': 'fprRise', 'fnr-rise': 'fnrRise', 'fine-drop': 'fineDrop' };
  for (const arg of args) {
    const match = /^--([a-z-]+)=([\d.]+)$/.exec(arg);
    if (!match) continue;
    const key = keys[/** @type {keyof typeof keys} */ (match[1])];
    if (key) gates[key] = Number(match[2]);
  }
  return gates;
}

function main() {
  const [baselineFile, candidateFile, ...rest] = process.argv.slice(2);
  if (!baselineFile || !candidateFile) {
    console.error('用法：node eval/model-regression.cjs <baseline.json> <candidate.json> [--accuracy-drop=0.01] [--fpr-rise=0.02] [--fnr-rise=0.02] [--fine-drop=0.01]');
    process.exitCode = 2;
    return;
  }
  const result = compare(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), JSON.parse(fs.readFileSync(candidateFile, 'utf8')), parseGates(rest));
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { compare, metricOf, parseGates };
