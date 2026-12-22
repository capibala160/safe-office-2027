#!/usr/bin/env node
'use strict';

// 智能中枢持续质量评测（v0.86，固定合成样本、离线可复现）：
// 证据链问答、不确定性处理、业务上下文关联、主动风险发现、预测预警、多智能体分工、
// 任务规划授权、偏好适配、反馈学习；统计整题准确率、误报/漏报、引用正确率与人工采纳率。
// 运行：npm run eval:intel

const OI = require('../public/office-intel.js');

async function main() {
  const result = await OI.runQualitySamples();
  const summary = result.summary;
  const lines = [
    `智能中枢质量评测：${summary.passed}/${summary.total} 通过（准确率 ${(summary.accuracy * 100).toFixed(1)}%）`,
    `误报 ${summary.falsePositives} · 漏报 ${summary.falseNegatives} · 精确率 ${summary.precision ?? '-'} · 召回率 ${summary.recall ?? '-'}`,
    `引用正确率：${summary.citations.correct}/${summary.citations.total}${summary.citations.rate === null ? '' : '（' + (summary.citations.rate * 100).toFixed(1) + '%）'}`,
    `人工采纳率：${summary.humanAdoption.rate === null ? '暂无人工反馈' : (summary.humanAdoption.rate * 100).toFixed(1) + '%（' + summary.humanAdoption.adopted + ' 采纳 / ' + summary.humanAdoption.modified + ' 修改 / ' + summary.humanAdoption.rejected + ' 驳回）'}`,
  ];
  for (const [name, cat] of Object.entries(summary.categories)) {
    lines.push(`- ${name}：${cat.passed}/${cat.total}${cat.citations.rate === null ? '' : '，引用 ' + cat.citations.correct + '/' + cat.citations.total}`);
  }
  const failures = result.cases.filter((c) => !c.passed);
  if (failures.length) {
    lines.push('失败用例：');
    for (const c of failures) lines.push(`  · [${c.id}] ${c.errors.join('；')}`);
  }
  console.log(lines.join('\n'));
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  const ok = summary.accuracy === 1 && summary.citations.rate === 1 && summary.falsePositives === 0 && summary.falseNegatives === 0;
  process.exit(ok ? 0 : 1);
}

main().catch((error) => { console.error(error); process.exit(1); });
