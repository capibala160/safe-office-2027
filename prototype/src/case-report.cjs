'use strict';
// 案卷报告文本渲染：只输出摘要与可核对字段，不复制正文，便于归档与复核。

/** @param {any} status @returns {string} */
function caseStatusLabel(status) {
  return status === 'closed' ? '已结案' : status === 'archived' ? '已归档' : '进行中';
}

/** @param {any} report @returns {string} */
function renderCaseReport(report) {
  const summary = report.summary || {};
  const counts = summary.counts || {};
  const lines = [
    `案卷报告：${report.case?.title || '未命名案卷'}`,
    `案卷编号：${report.case?.id || '—'}`,
    `案卷状态：${caseStatusLabel(report.case?.status)}`,
    `负责人：${report.case?.owner || '—'} · 部门：${report.case?.department || '—'} · 密级：${report.case?.level || '—'}`,
    `生成时间：${summary.generatedAt || '—'}`,
    `生成人：${summary.generatedBy || '—'}`,
    `操作总数：${summary.operations || 0}`,
    `状态：待审批 ${counts.frozen || 0} · 已执行 ${counts.executed || 0} · 已拒绝 ${counts.rejected || 0} · 失败 ${counts.failed || 0}`,
    '',
    '一、操作',
  ];
  for (const op of report.operations || []) {
    lines.push(`- ${op.operationId}`);
    lines.push(`  动作：${op.protocolLabel || op.action} / ${op.action} · 状态：${op.state}`);
    lines.push(`  目标：${op.recipient || '—'} · 主题：${op.subject || '—'} · 密级：${op.level || '—'}`);
    lines.push(`  发起人：${op.createdBy || '—'} · 创建时间：${op.createdAt || '—'}`);
    if (op.policyId) lines.push(`  审批策略：${op.policyId}${op.mailApproval?.policyName ? `（${op.mailApproval.policyName}）` : ''} · ${op.policyHash || ''}`);
    if (op.mailApproval) {
      lines.push(`  审批：${op.mailApproval.mode} · 已批准 ${(op.mailApproval.approvedBy || []).join('、') || '—'} · 当前 ${op.mailApproval.currentApprover || '—'}`);
    }
    if (op.sourceDocIds?.length) lines.push(`  来源资料：${op.sourceDocIds.join('、')}`);
    if (op.attachments?.length) {
      lines.push(`  附件：${op.attachments.map((/** @type {any} */ a) => a.name).join('、')}`);
    }
    lines.push(`  operationHash：${op.operationHash || '—'}`);
    lines.push(`  发件回执：${op.outbox ? `${op.outbox.state}${op.outbox.messageId ? ` · ${op.outbox.messageId}` : ''}` : '—'}`);
    lines.push('');
  }
  lines.push('二、审计（按案卷相关操作/任务筛选，最多 500 条）');
  for (const entry of report.audit || []) {
    const actor = entry.actorProfile?.displayName
      ? `${entry.actorProfile.displayName}（${entry.actor}）`
      : (entry.actor || '系统');
    lines.push(`#${entry.seq} ${entry.kind} · ${actor} · ${entry.ts || ''}`);
  }
  if (!(report.audit || []).length) lines.push('（无）');
  lines.push('');
  lines.push('三、边界');
  lines.push('- 本报告为系统导出，状态以导出时点为准，不构成外部审计证明。');
  lines.push('- 报告不包含邮件正文/附件内容，仅保留可核对标识与哈希。');
  lines.push('- 案卷状态（进行中/已结案/已归档）来自案卷记录；可见范围仍按操作可见性收敛。');
  return `${lines.join('\n')}\n`;
}

/** @param {any} value @returns {string} */
function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch] || ch));
}

/**
 * 可打印的案卷报告（独立 HTML；Word 也能打开）。
 * @param {any} report
 * @returns {string}
 */
function renderCaseReportHtml(report) {
  const summary = report.summary || {};
  const counts = summary.counts || {};
  const rows = (report.operations || []).map((/** @type {any} */ op) => `<tr>
    <td class="mono">${escapeHtml(op.operationId)}</td>
    <td>${escapeHtml(op.protocolLabel || op.action)}<br><span class="muted">${escapeHtml(op.state)}</span></td>
    <td>${escapeHtml(op.recipient || '—')}<br><span class="muted">${escapeHtml(op.subject || '')}</span></td>
    <td>${escapeHtml(op.level || '—')}</td>
    <td>${escapeHtml(op.createdBy || '—')}<br><span class="muted">${escapeHtml(op.createdAt || '')}</span></td>
    <td>${escapeHtml(op.policyId || '—')}<br><span class="muted">${escapeHtml((op.policyHash || '').slice(0, 24))}</span></td>
    <td class="mono">${escapeHtml((op.operationHash || '').slice(0, 24))}…</td>
  </tr>`).join('');
  const auditRows = (report.audit || []).map((/** @type {any} */ entry) => {
    const actor = entry.actorProfile?.displayName
      ? `${entry.actorProfile.displayName}（${entry.actor}）`
      : (entry.actor || '系统');
    return `<tr><td class="mono">#${escapeHtml(entry.seq)}</td><td>${escapeHtml(entry.kind)}</td><td>${escapeHtml(actor)}</td><td>${escapeHtml(entry.ts || '')}</td></tr>`;
  }).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>案卷报告 - ${escapeHtml(report.case?.title || '未命名案卷')}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 28px; font: 13px/1.6 "Segoe UI", "Microsoft YaHei", sans-serif; color: #172033; background: #fff; }
  h1 { margin: 0 0 6px; font-size: 24px; letter-spacing: -.02em; }
  h2 { margin: 24px 0 10px; font-size: 16px; border-bottom: 1px solid #e4e8f0; padding-bottom: 6px; }
  .meta { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin: 14px 0 4px; }
  .meta div { border: 1px solid #e4e8f0; border-radius: 8px; padding: 10px 12px; }
  .meta span { display: block; color: #697386; font-size: 11px; }
  .meta strong { font-size: 18px; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th, td { text-align: left; vertical-align: top; padding: 7px 8px; border-bottom: 1px solid #e8ecf3; }
  th { background: #f5f7fb; color: #697386; font-weight: 600; }
  .mono { font-family: "Cascadia Code", Consolas, "Courier New", monospace; font-size: 11px; word-break: break-all; }
  .muted { color: #697386; }
  .foot { margin-top: 22px; color: #697386; font-size: 11px; border-top: 1px solid #e4e8f0; padding-top: 10px; }
  .brand { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .brand small { color: #697386; }
  @media print { body { padding: 0; } .no-print { display: none; } table { page-break-inside: auto; } tr { page-break-inside: avoid; } }
</style>
</head>
<body>
  <div class="brand"><h1>案卷报告 · ${escapeHtml(report.case?.title || '未命名案卷')}</h1><small>安全智慧办公 · 系统导出</small></div>
  <div class="muted">案卷编号 ${escapeHtml(report.case?.id || '—')} · 案卷状态 ${escapeHtml(caseStatusLabel(report.case?.status))} · 负责人 ${escapeHtml(report.case?.owner || '—')} · 部门 ${escapeHtml(report.case?.department || '—')} · 生成时间 ${escapeHtml(summary.generatedAt || '—')} · 生成人 ${escapeHtml(summary.generatedBy || '—')}</div>
  <div class="meta">
    <div><span>操作总数</span><strong>${escapeHtml(summary.operations || 0)}</strong></div>
    <div><span>待审批</span><strong>${escapeHtml(counts.frozen || 0)}</strong></div>
    <div><span>已执行</span><strong>${escapeHtml(counts.executed || 0)}</strong></div>
    <div><span>已拒绝 / 失败</span><strong>${escapeHtml((counts.rejected || 0) + '/' + (counts.failed || 0))}</strong></div>
  </div>
  <h2>操作</h2>
  <table><thead><tr><th>操作</th><th>动作/状态</th><th>目标/主题</th><th>密级</th><th>发起人/时间</th><th>策略</th><th>operationHash</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="muted">无操作</td></tr>'}</tbody></table>
  <h2>审计</h2>
  <table><thead><tr><th>序号</th><th>事件</th><th>操作人</th><th>时间</th></tr></thead><tbody>${auditRows || '<tr><td colspan="4" class="muted">无审计</td></tr>'}</tbody></table>
  <div class="foot">本报告为系统导出，状态以导出时点为准，不构成外部审计证明；报告不含邮件正文与附件内容。案卷状态来自案卷记录，可见范围仍按操作可见性收敛。</div>
  <p class="no-print muted">可直接用浏览器「打印 → 另存为 PDF」；Word 打开本文件也可保留表格。</p>
</body>
</html>
`;
}

module.exports = { renderCaseReport, renderCaseReportHtml };
