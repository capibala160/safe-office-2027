#!/usr/bin/env node
'use strict';

// AI 原生协同与编排质量评测（v0.88，固定合成样本、离线可复现）：
// 场景模板、多引擎广播竞争评分与否决、自主循环控制、A2A 交接、引擎健康与路由/故障切换、
// 沙箱隔离、企业 IM 卡片与受控链接、流水线可观测、项目知识沉淀。
// 运行：npm run eval:orch

const OO = require('../public/office-orchestration.js');

function main() {
  const result = OO.runQualitySamples();
  const summary = result.summary;
  const lines = [
    `智能编排中心质量评测：${summary.passed}/${summary.total} 通过（准确率 ${(summary.accuracy * 100).toFixed(1)}%）`,
    `误报 ${summary.falsePositives} · 漏报 ${summary.falseNegatives}`,
    `人工采纳率：${summary.humanAdoption.rate === null ? '暂无人工反馈' : (summary.humanAdoption.rate * 100).toFixed(1) + '%'}`,
  ];
  for (const [name, cat] of Object.entries(summary.categories)) lines.push(`- ${name}：${cat.passed}/${cat.total}`);
  const failures = result.cases.filter((c) => !c.passed);
  if (failures.length) {
    lines.push('失败用例：');
    for (const c of failures) lines.push(`  · [${c.id}] ${c.errors.join('；')}`);
  }
  console.log(lines.join('\n'));
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  const ok = summary.accuracy === 1 && summary.falsePositives === 0 && summary.falseNegatives === 0;
  process.exit(ok ? 0 : 1);
}

main();
