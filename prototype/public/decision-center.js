'use strict';

// 决策支持中心页面（v0.85）：决策事项台账、方案并列对比、证据与依据追溯、决策风险审查、
// AI 辅助建议（展示依据与不确定项，需有权限人员确认）、决策转执行任务与进度跟踪、决策复盘。
window.decisionCenter = async function decisionCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/decision', { action, ...fields });
  const { esc, toast } = window.UI;
  const OD = window.OfficeDecision;
  const params = new URLSearchParams(String(location.hash || '').split('?')[1] || '');
  const initialId = params.get('id') || '';
  const state = { overview: null, selected: '', detail: null, busy: false };

  root.innerHTML = '<div class="collab-page" data-decision-page>'
    + '<section class="card collab-head center-head"><div class="spread"><div><h1>决策支持中心</h1><p class="sub-text">比较方案与风险，跟踪执行进度。正式决定需由授权人员确认。</p></div>'
    + '<div class="btn-row"><button type="button" class="btn ghost small" data-decision-refresh>刷新</button><a class="btn ghost small" href="#/communications">协同通信中心</a></div></div>'
    + '<p class="collab-stats" data-decision-stats>正在读取…</p></section>'
    + '<div class="collab-layout"><aside class="collab-side">'
    + '<details class="card collab-create" data-decision-create><summary>新建决策事项</summary>'
    + '<form class="collab-form" data-decision-create-form>'
    + '<label class="label" for="decision-title">议题标题</label><input class="input" id="decision-title" maxlength="120" required placeholder="例如：采购方式选择">'
    + '<div class="collab-grid2"><div><label class="label" for="decision-category">分类</label><select class="select" id="decision-category"></select></div>'
    + '<div><label class="label" for="decision-level">密级</label><select class="select" id="decision-level"></select></div></div>'
    + '<div class="collab-grid2"><div><label class="label" for="decision-owner">负责人</label><select class="select" id="decision-owner"></select></div>'
    + '<div><label class="label" for="decision-coordinator">协调人（可选）</label><select class="select" id="decision-coordinator"></select></div></div>'
    + '<div class="collab-grid2"><div><label class="label" for="decision-due">截止日期</label><input class="input" id="decision-due" type="date"></div>'
    + '<div><label class="label" for="decision-meeting">来源会议（可选）</label><select class="select" id="decision-meeting"></select></div></div>'
    + '<label class="label" for="decision-background">背景与问题</label><textarea class="input" id="decision-background" rows="3" maxlength="3000" placeholder="要解决什么问题、约束条件与目标"></textarea>'
    + '<div class="collab-grid2"><div><label class="label" for="decision-related">关联方（可选）</label><input class="input" id="decision-related" maxlength="300" placeholder="如：供应商名称、负责人姓名"></div>'
    + '<div><label class="label" for="decision-conflict">利益冲突说明（可选）</label><input class="input" id="decision-conflict" maxlength="500" placeholder="回避安排或说明"></div></div>'
    + '<label class="label" for="decision-expected">预期目标（用于复盘对照）</label><input class="input" id="decision-expected" maxlength="1000" placeholder="如：成本降低 10 万元">'
    + '<div class="btn-row mt8"><button class="btn" type="submit" id="decision-create-submit">创建决策事项</button></div></form>'
    + '<form class="collab-import" data-decision-import-form><label class="label" for="decision-import-meeting">从已确认的会议决议导入</label><div class="collab-inline"><select class="select" id="decision-import-meeting"></select><button class="btn ghost small" type="submit" id="decision-import-meeting-btn">导入为决策草稿</button></div></form>'
    + '</details><div data-decision-list class="collab-list"></div></aside>'
    + '<section class="collab-main" data-decision-detail></section></div></div>';
  const page = root.querySelector('[data-decision-page]');
  const statsEl = page.querySelector('[data-decision-stats]');
  const listEl = page.querySelector('[data-decision-list]');
  const detailEl = page.querySelector('[data-decision-detail]');
  const find = (sel) => page.querySelector(sel);
  const userOptions = (selected = '', includeEmpty = false) => {
    const users = (state.overview && state.overview.users) || [];
    const rows = includeEmpty ? ['<option value="">（不指定）</option>'] : [];
    for (const user of users) rows.push('<option value="' + esc(user.username) + '"' + (user.username === selected ? ' selected' : '') + '>' + esc(user.displayName || user.username) + (user.department ? '（' + esc(user.department) + '）' : '') + '</option>');
    return rows.join('');
  };
  const badgeClass = (status) => ({ 草稿: 'muted', 待确认: 'warn', 已决定: 'info', 执行中: 'info', 已完成: 'pass', 已复盘: 'pass', 已取消: 'muted', 待执行: 'warn', 进行中: 'info' })[status] || 'info';
  const riskClass = (level) => ({ 高风险: 'danger', 需补充: 'warn', 通过: 'pass' })[level] || 'info';
  const severityClass = (severity) => ({ 高: 'danger', 中: 'warn', 低: 'info', 提示: 'muted' })[severity] || 'info';

  async function reloadOverview() {
    state.overview = await api('overview');
    renderStats();
    renderSide();
  }

  const filterDecisions = window.Workspace.listFilter('搜索议题或负责人', '全部决策', {
    '待确认': row => row.dataset.awaiting === 'true',
    '高风险': row => row.dataset.high === 'true',
    '有逾期任务': row => row.dataset.overdue === 'true',
    '有未完成任务': row => row.dataset.open === 'true',
  });
  function renderStats() {
    if (!state.overview) return;
    const s = state.overview.stats || {};
    window.Workspace.metrics(statsEl, [
      ['cases', '决策事项', s.total || 0, `已复盘 ${s.retrospected || 0}`],
      ['approvals', '待确认', s.awaitingConfirm || 0, `已决定或执行中 ${s.decided || 0}`],
      ['reviewdesk', '高风险', s.highRisk || 0, '按最近一次审查统计'],
      ['calendar', '未完成任务', s.openTasks || 0, `逾期 ${s.overdueTasks || 0}`],
    ]);
  }

  function renderSide() {
    const items = (state.overview && state.overview.items) || [];
    if (!items.length) {
      filterDecisions(null);
      listEl.replaceChildren();
      return;
    }
    listEl.innerHTML = items.map((item) => {
      const review = item.latestReview ? `<span class="badge ${riskClass(item.latestReview.level)}">${esc(item.latestReview.level)} ${esc(item.latestReview.score)} 分</span>` : '<span class="sub-text">未审查</span>';
      const overdue = item.overdueTasks ? `<span class="badge danger">逾期任务 ${item.overdueTasks}</span>` : '';
      return `<button type="button" class="collab-item${item.id === state.selected ? ' active' : ''}" data-decision-open="${esc(item.id)}"
        data-awaiting="${item.status === '待确认'}" data-high="${item.latestReview?.level === '高风险'}"
        data-overdue="${item.overdueTasks > 0}" data-open="${item.openTasks > 0}">`
        + '<span class="collab-item-top"><strong>' + esc(item.title) + '</strong><span class="badge ' + badgeClass(item.status) + '">' + esc(item.status) + '</span></span>'
        + '<span class="sub-text">' + esc(item.category) + ' · 负责人 ' + esc(item.ownerName || '未指定') + (item.due ? ' · 截止 ' + esc(item.due) : '') + '</span>'
        + '<span class="sub-text">方案 ' + item.optionCount + ' · 依据 ' + item.evidenceCount + ' · 任务 ' + item.openTasks + '/' + item.taskCount + (item.hasSuggestion ? ' · 有辅助建议' : '') + '</span>'
        + (item.taskCount ? `<progress aria-label="任务完成进度" max="${Number(item.taskCount)}" value="${item.taskCount - item.openTasks}"></progress>` : '')
        + '<span class="collab-item-meta">' + review + overdue + '</span></button>';
    }).join('');
    filterDecisions(listEl);
  }

  function renderEmpty() {
    detailEl.innerHTML = '<section class="card empty" data-decision-empty><h3>决策台账</h3><p class="sub-text">新建议题或导入已确认的会议决议，添加备选方案后即可对比风险和依据。</p><button type="button" class="btn" data-start-decision>创建或导入议题</button></section>';
    detailEl.querySelector('[data-start-decision]').onclick = () => {
      find('[data-decision-create]').open = true;
      find('#decision-title').focus();
    };
  }

  function syncEvidenceRefs() {
    const kindEl = find('#decision-evidence-kind');
    const refBox = find('[data-evidence-ref-box]');
    if (!kindEl || !refBox) return;
    const kind = kindEl.value;
    const ov = state.overview || {};
    /** @type {Array<{id:string,title:string}>} */
    let rows = [];
    if (kind === '文件' || kind === '制度条款') rows = (ov.docs || []).map((doc) => ({ id: doc.id, title: doc.title || doc.id }));
    else if (kind === '会议记录') rows = (ov.meetings || []).map((meeting) => ({ id: meeting.id, title: meeting.title }));
    else if (kind === '审查问题') rows = (ov.reviewIssues || []).map((issue) => ({ id: issue.id, title: issue.title + (issue.due ? '（截止 ' + issue.due + '）' : '') }));
    if (!rows.length) {
      refBox.innerHTML = '<label class="label" for="decision-evidence-ref">关联对象</label><select class="select" id="decision-evidence-ref"><option value="">（暂无可选对象，可手工填写标题）</option></select>';
    } else {
      refBox.innerHTML = '<label class="label" for="decision-evidence-ref">关联对象</label><select class="select" id="decision-evidence-ref"><option value="">（不关联，手工填写标题）</option>' + rows.map((row) => '<option value="' + esc(row.id) + '">' + esc(row.title) + '</option>').join('') + '</select>';
    }
  }

  function renderDetail() {
    const detail = state.detail;
    if (!detail) { renderEmpty(); return; }
    const item = detail.item;
    const perms = detail.permissions;
    const ov = state.overview || {};
    const options = ov.options || {};
    const compare = detail.compare || { winners: {} };
    const bestId = compare.bestId;
    const chosen = detail.options.find((option) => option.id === item.chosenOptionId);
    const me = (ov.me && ov.me.username) || '';

    // ---------- 概览 ----------
    const overviewHtml = '<section class="card collab-section" data-decision-overview>'
      + '<div class="spread"><h2 data-decision-title>' + esc(item.title) + '</h2><div class="collab-item-meta"><span class="badge ' + badgeClass(item.status) + '" data-decision-status>' + esc(item.status) + '</span><span class="badge info" data-decision-level>' + esc(item.level) + '</span></div></div>'
      + '<p class="sub-text">' + esc(item.category) + ' · 发起人 ' + esc(item.createdByName) + ' · 负责人 ' + esc(item.ownerName || '未指定') + (item.coordinator ? ' · 协调人 ' + esc(item.coordinatorName) : '') + ' · 截止 ' + esc(item.due || '未设置') + (item.meetingId ? ' · 来源会议 ' + esc(item.meetingId) : '') + (item.caseId ? ' · 关联案卷 ' + esc(item.caseId) : '') + '</p>'
      + (item.background ? '<p class="collab-text" data-decision-background>' + esc(item.background) + '</p>' : '')
      + (item.decision ? '<div class="collab-decision" data-decision-formal><div class="spread"><strong>正式决定</strong><span class="sub-text">' + esc(item.decidedByName) + ' · ' + esc(item.decidedAt ? item.decidedAt.replace('T', ' ').slice(0, 19) : '') + '</span></div><p>' + esc(item.decision) + '</p>' + (chosen ? '<p class="sub-text">采用方案：' + esc(chosen.name) + '（综合得分 ' + esc(chosen.score) + '）</p>' : '') + '</div>' : '')
      + (item.relatedParties ? '<p class="sub-text">关联方：' + esc(item.relatedParties) + (item.conflictNote ? ' · 利益冲突说明：' + esc(item.conflictNote) : ' · 尚未填写利益冲突说明') + '</p>' : '')
      + (item.expected ? '<p class="sub-text">预期目标：' + esc(item.expected) + '</p>' : '')
      + '<div class="btn-row mt8"><a class="btn ghost small" data-decision-discuss href="#/communications?newTopic=decision&topicId=' + encodeURIComponent(item.id) + '&topicTitle=' + encodeURIComponent(item.title) + '">在协同通信中发起讨论</a>'
      + (perms.canConfirm && ['已决定', '执行中'].includes(item.status) ? '<button type="button" class="btn small" id="decision-complete" data-decision-complete>标记事项完成</button>' : '')
      + '</div></section>';

    // ---------- 方案对比 ----------
    const optionRows = detail.options.length ? detail.options.map((option) => {
      const flags = [];
      if (compare.winners) {
        if (compare.winners.cheapest === option.id) flags.push('成本最低');
        if (compare.winners.highestBenefit === option.id) flags.push('收益最高');
        if (compare.winners.shortest === option.id) flags.push('周期最短');
        if (compare.winners.lowestRisk === option.id) flags.push('风险最低');
        if (compare.winners.compliant === option.id) flags.push('合规符合');
      }
      return '<tr data-option-row data-option-id="' + esc(option.id) + '"' + (option.id === bestId ? ' data-option-best' : '') + '>'
        + '<td><strong>' + esc(option.name) + '</strong>' + (option.recommended ? ' <span class="badge info">标记推荐</span>' : '') + (option.id === item.chosenOptionId ? ' <span class="badge pass">已采用</span>' : '')
        + (option.summary ? '<div class="sub-text">' + esc(option.summary) + '</div>' : '') + (flags.length ? '<div class="collab-item-meta">' + flags.map((flag) => '<span class="collab-chip">' + esc(flag) + '</span>').join('') + '</div>' : '') + '</td>'
        + '<td>' + esc(OD.fmtNumber(option.cost)) + '</td><td>' + esc(OD.fmtNumber(option.benefit)) + '</td>'
        + '<td>' + esc(option.risk) + '</td><td>' + esc(option.compliance) + '</td><td>' + esc(OD.fmtNumber(option.durationDays)) + '</td>'
        + '<td><strong data-option-score>' + esc(option.score) + '</strong> <span class="sub-text">第 ' + esc(option.rank) + ' 名</span></td>'
        + '<td class="collab-actions">' + (perms.canEdit && !['已完成', '已复盘', '已取消'].includes(item.status) ? '<button type="button" class="btn ghost small" data-decision-option-edit="' + esc(option.id) + '">编辑</button><button type="button" class="btn danger small" data-decision-option-delete="' + esc(option.id) + '">删除</button>' : '') + '</td></tr>';
    }).join('') : '';
    const optionTable = detail.options.length
      ? '<div class="table-wrap"><table class="collab-table" data-option-table><thead><tr><th>方案</th><th>成本(万元)</th><th>预期收益(万元)</th><th>风险</th><th>合规性</th><th>周期(天)</th><th>综合得分</th><th>操作</th></tr></thead><tbody>' + optionRows + '</tbody></table></div>'
        + '<p class="sub-text">综合得分权重：成本 25%、风险 25%、收益 20%、合规性 20%、周期 10%（各项相对最优 100、最差 60；单项一致时 80）。当前最优：' + esc((detail.options.find((option) => option.id === bestId) || {}).name || '—') + '</p>'
      : '<p class="sub-text" data-options-empty>尚未录入方案。请至少添加 2 个方案并填写成本、预期收益、风险、合规性与实施周期，便于并列比较。</p>';
    const optionForm = perms.canEdit && !['已完成', '已复盘', '已取消'].includes(item.status)
      ? '<details class="collab-details" data-option-panel><summary>添加 / 编辑方案</summary><form class="collab-form" data-option-form>'
        + '<input type="hidden" id="decision-option-id">'
        + '<div class="collab-grid2"><div><label class="label" for="decision-option-name">方案名称</label><input class="input" id="decision-option-name" maxlength="80" required placeholder="例如：自建 / 采购"></div>'
        + '<div><label class="label" for="decision-option-summary">方案说明（含风险缓释）</label><input class="input" id="decision-option-summary" maxlength="500" placeholder="实施方式、风险缓释或应急预案"></div></div>'
        + '<div class="collab-grid4"><div><label class="label" for="decision-option-cost">成本（万元）</label><input class="input" id="decision-option-cost" type="number" min="0" step="0.01"></div>'
        + '<div><label class="label" for="decision-option-benefit">预期收益（万元）</label><input class="input" id="decision-option-benefit" type="number" min="0" step="0.01"></div>'
        + '<div><label class="label" for="decision-option-duration">实施周期（天）</label><input class="input" id="decision-option-duration" type="number" min="0" step="1"></div>'
        + '<div><label class="label" for="decision-option-risk">风险</label><select class="select" id="decision-option-risk">' + (options.optionRisks || OD.OPTION_RISKS).map((risk) => '<option>' + esc(risk) + '</option>').join('') + '</select></div></div>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-option-compliance">合规性</label><select class="select" id="decision-option-compliance">' + (options.compliance || OD.COMPLIANCE).map((value) => '<option>' + esc(value) + '</option>').join('') + '</select></div>'
        + '<label class="collab-inline-check"><input type="checkbox" id="decision-option-recommended"> 标记为推荐方案</label></div>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="decision-option-save">保存方案</button><button class="btn ghost small" type="reset">清空</button></div></form></details>'
      : '';
    const compareHtml = '<section class="card collab-section" data-decision-compare><div class="spread"><h3>方案对比</h3><span class="sub-text">' + detail.options.length + ' 个方案</span></div>' + optionTable + optionForm + '</section>';

    // ---------- 依据追溯 ----------
    const evidenceRows = detail.evidence.length ? detail.evidence.map((ev) => '<tr data-evidence-row data-evidence-id="' + esc(ev.id) + '">'
      + '<td>' + esc(ev.kind) + '</td><td><strong>' + esc(ev.title) + '</strong>'
      + (ev.refId ? '<div class="sub-text mono">关联 ' + esc(ev.refId) + '</div>' : '')
      + (ev.quote ? '<div class="collab-quote">' + esc(ev.quote) + '</div>' : '')
      + ((ev.source || ev.url) ? '<div class="sub-text">' + esc([ev.source, ev.url].filter(Boolean).join(' · ')) + '</div>' : '')
      + (ev.docStatus === 'notFound' ? '<div class="badge warn">关联文件不可用</div>' : ev.docStatus === 'forbidden' ? '<div class="badge danger">关联文件无权引用</div>' : '')
      + '</td><td><span class="badge ' + (ev.verified ? 'pass' : 'warn') + '" data-evidence-status>' + (ev.verified ? '已核验' : '未核验') + '</span></td>'
      + '<td class="collab-actions">' + (perms.canEdit ? '<button type="button" class="btn small ' + (ev.verified ? 'ghost' : '') + '" data-decision-evidence-verify="' + esc(ev.id) + '" data-verified="' + (ev.verified ? '0' : '1') + '">' + (ev.verified ? '取消核验' : '核验') + '</button><button type="button" class="btn danger small" data-decision-evidence-delete="' + esc(ev.id) + '">移除</button>' : '') + '</td></tr>').join('') : '';
    const evidenceTable = detail.evidence.length
      ? '<div class="table-wrap"><table class="collab-table" data-evidence-table><thead><tr><th>类型</th><th>依据内容与引用</th><th>核验</th><th>操作</th></tr></thead><tbody>' + evidenceRows + '</tbody></table></div>'
      : '<p class="sub-text" data-evidence-empty>尚未关联依据。可关联文件、制度条款、会议记录、审查问题或数据来源，并填写引用原文。</p>';
    const evidenceForm = perms.canEdit
      ? '<details class="collab-details" data-evidence-panel><summary>关联依据</summary><form class="collab-form" data-evidence-form>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-evidence-kind">依据类型</label><select class="select" id="decision-evidence-kind">' + (options.evidenceKinds || OD.EVIDENCE_KINDS).map((kind) => '<option>' + esc(kind) + '</option>').join('') + '</select></div>'
        + '<div data-evidence-ref-box></div></div>'
        + '<label class="label" for="decision-evidence-title">依据标题（未选关联对象时必填）</label><input class="input" id="decision-evidence-title" maxlength="150" placeholder="例如：采购合同 / 预算测算表">'
        + '<label class="label" for="decision-evidence-quote">引用原文 / 数据摘录（可选）</label><textarea class="input" id="decision-evidence-quote" rows="2" maxlength="1000" placeholder="引用制度条款或合同原文，风险审查会核对是否与关联文件一致"></textarea>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-evidence-source">来源说明（可选）</label><input class="input" id="decision-evidence-source" maxlength="200" placeholder="如：财务系统 2026 年 11 月报表"></div>'
        + '<div><label class="label" for="decision-evidence-url">链接（可选，http(s) 或站内）</label><input class="input" id="decision-evidence-url" maxlength="300"></div></div>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="decision-evidence-add">添加依据</button></div></form></details>'
      : '';
    const evidenceHtml = '<section class="card collab-section" data-decision-evidence><div class="spread"><h3>证据与依据追溯</h3><span class="sub-text">' + detail.evidence.length + ' 项依据</span></div>' + evidenceTable + evidenceForm + '</section>';

    // ---------- 风险审查与 AI 建议 ----------
    const latest = detail.latestReview;
    const findingsHtml = latest
      ? '<div class="collab-review" data-risk-review><div class="spread"><strong>最新风险审查</strong><span class="badge ' + riskClass(latest.level) + '" data-review-level>' + esc(latest.level) + ' · ' + esc(latest.score) + ' 分 · ' + latest.findings.length + ' 项</span></div>'
        + '<p class="sub-text">审查人 ' + esc(latest.actorName) + ' · ' + esc(latest.created ? latest.created.replace('T', ' ').slice(0, 19) : '') + '</p>'
        + (latest.findings.length ? '<div class="collab-findings">' + latest.findings.map((finding) => '<article class="collab-finding" data-finding data-finding-rule="' + esc(finding.rule) + '"><div class="spread"><strong>' + esc(finding.title) + '</strong><span class="badge ' + severityClass(finding.severity) + '">' + esc(finding.severity) + '</span></div><p>' + esc(finding.detail) + '</p><p class="sub-text">建议：' + esc(finding.suggestion) + '</p></article>').join('') + '</div>' : '<p class="sub-text">未发现明显风险项。</p>')
        + '</div>'
      : '<p class="sub-text" data-risk-review-empty>尚未运行风险审查。审查会检查事实与依据不足、引用不符、利益冲突、制度/付款冲突与执行风险。</p>';
    const suggestion = detail.suggestion;
    const suggestionHtml = suggestion
      ? '<div class="collab-suggestion" data-suggestion><div class="spread"><strong>AI 辅助建议</strong><span class="badge info">' + esc(suggestion.source || '本地规则推理') + '</span></div>'
        + (suggestion.recommendedOptionName ? '<p class="collab-text">推荐方案：<strong>' + esc(suggestion.recommendedOptionName) + '</strong></p>' : '')
        + '<p class="collab-text" data-suggestion-summary>' + esc(suggestion.summary) + '</p>'
        + (suggestion.rationale && suggestion.rationale.length ? '<h4>判断理由</h4><ul>' + suggestion.rationale.map((line) => '<li>' + esc(line) + '</li>').join('') + '</ul>' : '')
        + '<h4>依据</h4><ul data-suggestion-basis>' + (suggestion.basis || []).map((entry) => '<li><span class="collab-chip">' + esc(entry.kind) + '</span> ' + esc(entry.title) + (entry.quote ? '：' + esc(entry.quote) : '') + (entry.verified ? ' <span class="badge pass">已核验</span>' : '') + '</li>').join('') + (suggestion.basis && suggestion.basis.length ? '' : '<li class="sub-text">暂无可核验依据</li>') + '</ul>'
        + '<h4>不确定项与风险提示</h4><ul data-suggestion-uncertainties>' + (suggestion.uncertainties || []).map((line) => '<li>' + esc(line) + '</li>').join('') + '</ul>'
        + '<p class="sub-text">AI 辅助建议不自动生效，须由有权限人员确认后才转为正式决定。</p>'
        + (perms.canConfirm && ['草稿', '待确认'].includes(item.status) ? '<div class="btn-row mt8"><button type="button" class="btn" id="decision-accept-suggestion" data-decision-accept-suggestion>确认建议并形成正式决定</button></div>' : '')
        + '</div>'
      : '<p class="sub-text" data-suggestion-empty>尚未生成 AI 辅助建议。生成后会展示推荐方案、依据与不确定项，不会自动生效。</p>';
    const decideForm = perms.canConfirm && ['草稿', '待确认'].includes(item.status)
      ? '<form class="collab-form collab-decide" data-decide-form><h4>人工形成正式决定</h4>'
        + (detail.options.length ? '<label class="label" for="decision-decide-option">采用方案</label><select class="select" id="decision-decide-option">' + detail.options.map((option) => '<option value="' + esc(option.id) + '"' + (suggestion && suggestion.recommendedOptionId === option.id ? ' selected' : '') + '>' + esc(option.name) + '（' + esc(option.score) + ' 分）</option>').join('') + '</select>' : '')
        + '<label class="label" for="decision-decision-text">决定内容</label><textarea class="input" id="decision-decision-text" rows="2" maxlength="2000" placeholder="写明最终决定、范围与执行要求" required></textarea>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="decision-decide-submit">确认并形成正式决定</button></div></form>'
      : '';
    const riskHtml = '<section class="card collab-section" data-decision-risk><div class="spread"><h3>决策风险审查与 AI 辅助建议</h3><div class="btn-row">'
      + '<button type="button" class="btn small" id="decision-risk-review" data-decision-risk-review>运行风险审查</button>'
      + (perms.canEdit && !['已完成', '已复盘', '已取消'].includes(item.status) ? '<button type="button" class="btn ghost small" id="decision-ai-suggest" data-decision-ai-suggest>生成 AI 辅助建议</button>' : '')
      + '</div></div>' + findingsHtml + suggestionHtml + decideForm + '</section>';

    // ---------- 执行跟踪 ----------
    const taskRows = detail.tasks.length ? detail.tasks.map((task) => {
      const editable = perms.canEdit || task.assignee === me;
      const statusOptions = (options.taskStatuses || ['待执行', '进行中', '已完成', '已取消']).map((status) => '<option' + (status === task.status ? ' selected' : '') + '>' + esc(status) + '</option>').join('');
      const updateForm = editable
        ? '<form class="collab-task-form" data-task-update-form data-task-id="' + esc(task.id) + '">'
          + '<select class="select collab-input-sm" data-task-status-select aria-label="任务状态">' + statusOptions + '</select>'
          + '<input class="input collab-input-sm" type="number" min="0" max="100" value="' + esc(task.progress) + '" data-task-progress-input aria-label="进度">'
          + '<input class="input collab-input-md" maxlength="1000" value="' + esc(task.result) + '" data-task-result-input placeholder="交付结果" aria-label="交付结果">'
          + '<input class="input collab-input-md" maxlength="500" value="' + esc(task.note) + '" data-task-note-input placeholder="备注" aria-label="备注">'
          + '<button class="btn small" type="submit" data-task-save>保存</button></form>'
        : '';
      return '<article class="collab-task" data-task-row data-task-id="' + esc(task.id) + '" data-task-status="' + esc(task.status) + '">'
        + '<div class="spread"><div><strong>' + esc(task.title) + '</strong> <span class="badge ' + badgeClass(task.status) + '" data-task-status-text>' + esc(task.status) + '</span>' + (task.overdue ? ' <span class="badge danger">已逾期</span>' : '') + '</div><span class="sub-text">负责人 ' + esc(task.assigneeName || '未指派') + (task.due ? ' · 截止 ' + esc(task.due) : '') + '</span></div>'
        + '<div class="collab-progress"><div class="collab-progress-bar"><span data-task-progress-bar data-bar-width="' + Math.max(0, Math.min(100, Number(task.progress) || 0)) + '"></span></div><span class="sub-text">' + esc(task.progress) + '%</span></div>'
        + (task.note ? '<p class="sub-text">备注：' + esc(task.note) + '</p>' : '') + (task.result ? '<p class="sub-text">结果：' + esc(task.result) + '</p>' : '') + updateForm + '</article>';
    }).join('') : '<p class="sub-text" data-tasks-empty>' + (['已决定', '执行中'].includes(item.status) ? '尚未创建执行任务。请将决定拆解为可执行任务并指派负责人与截止时间。' : '形成正式决定后可将决定拆解为执行任务并跟踪进度。') + '</p>';
    const taskCreateForm = perms.canEdit && ['已决定', '执行中'].includes(item.status)
      ? '<details class="collab-details" data-task-panel><summary>新增执行任务</summary><form class="collab-form" data-task-create-form>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-task-title">任务标题</label><input class="input" id="decision-task-title" maxlength="120" required placeholder="例如：完成供应商比价与评审"></div>'
        + '<div><label class="label" for="decision-task-assignee">任务负责人</label><select class="select" id="decision-task-assignee">' + userOptions(me) + '</select></div></div>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-task-due">截止日期</label><input class="input" id="decision-task-due" type="date"></div>'
        + '<div><label class="label" for="decision-task-note">任务说明（可选）</label><input class="input" id="decision-task-note" maxlength="1000" placeholder="交付物与验收要求"></div></div>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="decision-task-create">创建执行任务</button></div></form></details>'
      : '';
    const taskStats = detail.taskStats || { total: 0, open: 0, overdue: 0, avgProgress: 0 };
    const tasksHtml = '<section class="card collab-section" data-decision-tasks><div class="spread"><h3>决策执行跟踪</h3><span class="sub-text">任务 ' + taskStats.total + ' · 未完成 ' + taskStats.open + ' · 逾期 ' + taskStats.overdue + ' · 平均进度 ' + taskStats.avgProgress + '%</span></div>' + taskRows + taskCreateForm + '</section>';

    // ---------- 复盘 ----------
    const retroItems = detail.retrospectives.length ? detail.retrospectives.map((retro) => '<article class="collab-retro" data-retro-item><div class="spread"><strong>复盘评分 ' + esc(retro.rating) + ' / 5</strong><span class="sub-text">' + esc(retro.actorName) + ' · ' + esc(retro.created ? retro.created.replace('T', ' ').slice(0, 19) : '') + '</span></div><p class="sub-text">预期：' + esc(retro.expected || '—') + ' · 实际：' + esc(retro.actual || '—') + '</p><p>' + esc(retro.gap) + '</p>' + (retro.lessons ? '<p class="collab-text">经验：' + esc(retro.lessons) + '</p>' : '') + '</article>').join('') : '';
    const retroForm = perms.canConfirm && ['已完成', '已复盘'].includes(item.status)
      ? '<form class="collab-form" data-retro-form>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-retro-expected">预期目标</label><input class="input" id="decision-retro-expected" maxlength="1000" value="' + esc(item.expected || '') + '" placeholder="当初的目标"></div>'
        + '<div><label class="label" for="decision-retro-actual">实际结果</label><input class="input" id="decision-retro-actual" maxlength="1000" value="' + esc(item.actual || '') + '" placeholder="实际达成的结果"></div></div>'
        + '<div class="collab-grid2"><div><label class="label" for="decision-retro-rating">复盘评分</label><select class="select" id="decision-retro-rating">' + [5, 4, 3, 2, 1].map((n) => '<option value="' + n + '"' + (n === 3 ? ' selected' : '') + '>' + n + ' / 5</option>').join('') + '</select></div>'
        + '<div><label class="label" for="decision-retro-lessons">经验与改进</label><input class="input" id="decision-retro-lessons" maxlength="2000" placeholder="可沉淀的案例经验与改进措施"></div></div>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="decision-retro-save">保存复盘</button></div></form>'
      : '<p class="sub-text">' + (['已完成', '已复盘'].includes(item.status) ? '仅事项负责人、发起人或管理员可填写复盘。' : '事项完成并标记「已完成」后，可对照预期与实际结果填写决策复盘。') + '</p>';
    const retroHtml = '<section class="card collab-section" data-decision-retro><div class="spread"><h3>决策复盘</h3><span class="sub-text">' + detail.retrospectives.length + ' 条复盘</span></div>' + (retroItems || '') + retroForm + '</section>';

    // ---------- 操作记录 ----------
    const eventsHtml = detail.events.length
      ? '<section class="card collab-section" data-decision-events><h3>操作记录</h3><ul class="collab-timeline">' + detail.events.slice().reverse().map((event) => '<li><span class="sub-text">' + esc(event.created ? event.created.replace('T', ' ').slice(0, 19) : '') + '</span> ' + esc(event.actorName || event.actor) + ' · ' + esc(event.action) + (event.note ? '：' + esc(event.note) : '') + '</li>').join('') + '</ul></section>'
      : '';

    detailEl.innerHTML = overviewHtml + compareHtml + evidenceHtml + riskHtml + tasksHtml + retroHtml + eventsHtml;
    syncEvidenceRefs();
    applyBarWidths();
  }

  function applyBarWidths() {
    detailEl.querySelectorAll('[data-bar-width]').forEach((el) => { el.style.width = Math.max(0, Math.min(100, Number(el.dataset.barWidth) || 0)) + '%'; });
  }

  async function openDecision(id) {
    const res = await api('detail', { id });
    state.detail = res.detail;
    state.selected = res.detail.item.id;
    renderSide();
    renderDetail();
  }

  async function refreshAll() {
    await reloadOverview();
    if (state.selected && state.overview.items.some((item) => item.id === state.selected)) await openDecision(state.selected);
    else if (state.overview.items[0]) await openDecision(state.overview.items[0].id);
    else { state.detail = null; state.selected = ''; renderEmpty(); }
  }

  async function applyMutation(promise, okMessage) {
    if (state.busy) return null;
    state.busy = true;
    try {
      const res = await promise;
      if (res && res.detail) {
        state.detail = res.detail;
        state.selected = res.detail.item.id;
        await reloadOverview();
        renderDetail();
      } else {
        await refreshAll();
      }
      if (okMessage) toast(okMessage, 'ok');
      return res;
    } catch (error) {
      toast(error.message || String(error), 'error');
      return null;
    } finally {
      state.busy = false;
    }
  }

  // ---------- 事件 ----------
  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const openId = attr('data-decision-open');
    if (openId) { try { await openDecision(openId); } catch (error) { toast(error.message || String(error), 'error'); } return; }
    if (target.closest('[data-decision-refresh]')) { await refreshAll(); toast('已刷新', 'ok'); return; }
    const optEdit = attr('data-decision-option-edit');
    if (optEdit) {
      const option = state.detail && state.detail.options.find((item) => item.id === optEdit);
      if (!option) return;
      const panel = find('[data-option-panel]'); if (panel) panel.open = true;
      const set = (sel, val) => { const el = find(sel); if (el) el.value = val === null || val === undefined ? '' : String(val); };
      set('#decision-option-id', option.id); set('#decision-option-name', option.name); set('#decision-option-summary', option.summary);
      set('#decision-option-cost', option.cost); set('#decision-option-benefit', option.benefit); set('#decision-option-duration', option.durationDays);
      set('#decision-option-risk', option.risk); set('#decision-option-compliance', option.compliance);
      const rec = find('#decision-option-recommended'); if (rec) rec.checked = !!option.recommended;
      if (panel) panel.scrollIntoView({ block: 'nearest' });
      return;
    }
    const optDel = attr('data-decision-option-delete');
    if (optDel) {
      if (!window.confirm('删除该方案？')) return;
      await applyMutation(api('option-delete', { decisionId: state.detail.item.id, id: optDel }), '方案已删除');
      return;
    }
    const evVerify = attr('data-decision-evidence-verify');
    if (evVerify) {
      const verified = target.closest('[data-decision-evidence-verify]').getAttribute('data-verified') === '1';
      await applyMutation(api('evidence-verify', { decisionId: state.detail.item.id, id: evVerify, verified }), verified ? '依据已核验' : '已取消核验');
      return;
    }
    const evDelete = attr('data-decision-evidence-delete');
    if (evDelete) {
      if (!window.confirm('移除该依据？')) return;
      await applyMutation(api('evidence-delete', { decisionId: state.detail.item.id, id: evDelete }), '依据已移除');
      return;
    }
    if (target.closest('[data-decision-risk-review]')) {
      await applyMutation(api('risk-review', { id: state.detail.item.id }), '风险审查已完成');
      return;
    }
    if (target.closest('[data-decision-ai-suggest]')) {
      await applyMutation(api('ai-suggest', { id: state.detail.item.id }), '已生成 AI 辅助建议，待有权限人员确认');
      return;
    }
    if (target.closest('[data-decision-accept-suggestion]')) {
      await applyMutation(api('accept-suggestion', { id: state.detail.item.id }), '已人工确认，形成正式决定');
      return;
    }
    if (target.closest('[data-decision-complete]')) {
      await applyMutation(api('complete', { id: state.detail.item.id }), '事项已标记完成');
      return;
    }
  });

  page.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('#decision-evidence-kind')) syncEvidenceRefs();
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (sel) => { const el = form.querySelector(sel); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-decision-create-form]')) {
      const payload = {
        action: 'create', title: val('#decision-title'), category: val('#decision-category'), level: val('#decision-level'),
        owner: val('#decision-owner'), coordinator: val('#decision-coordinator'), due: val('#decision-due'),
        meetingId: val('#decision-meeting'), background: val('#decision-background'),
        relatedParties: val('#decision-related'), conflictNote: val('#decision-conflict'), expected: val('#decision-expected'),
      };
      const result = await applyMutation(api(payload.action, payload), '决策事项已创建');
      if (result) {
        for (const sel of ['#decision-title', '#decision-background', '#decision-related', '#decision-conflict', '#decision-expected']) { const el = form.querySelector(sel); if (el) el.value = ''; }
        const box = find('[data-decision-create]'); if (box) box.open = false;
      }
      return;
    }
    if (form.matches('[data-decision-import-form]')) {
      const meetingId = val('#decision-import-meeting');
      if (!meetingId) { toast('请选择会议', 'error'); return; }
      const res = await applyMutation(api('import-meeting', { meetingId }), '');
      if (res) toast('已导入 ' + res.ids.length + ' 项会议决议为决策草稿', 'ok');
      return;
    }
    if (form.matches('[data-option-form]')) {
      const payload = {
        action: 'option-save', id: val('#decision-option-id') || undefined, decisionId: state.detail.item.id,
        name: val('#decision-option-name'), summary: val('#decision-option-summary'),
        cost: val('#decision-option-cost'), benefit: val('#decision-option-benefit'), durationDays: val('#decision-option-duration'),
        risk: val('#decision-option-risk'), compliance: val('#decision-option-compliance'),
        recommended: !!(form.querySelector('#decision-option-recommended') || {}).checked,
      };
      const res = await applyMutation(api(payload.action, payload), '方案已保存');
      if (res) {
        for (const sel of ['#decision-option-id', '#decision-option-name', '#decision-option-summary', '#decision-option-cost', '#decision-option-benefit', '#decision-option-duration']) { const el = form.querySelector(sel); if (el) el.value = ''; }
        const rec = form.querySelector('#decision-option-recommended'); if (rec) rec.checked = false;
        const panel = find('[data-option-panel]'); if (panel) panel.open = false;
      }
      return;
    }
    if (form.matches('[data-evidence-form]')) {
      const payload = {
        action: 'evidence-add', decisionId: state.detail.item.id, kind: val('#decision-evidence-kind'),
        refId: val('#decision-evidence-ref'), title: val('#decision-evidence-title'), quote: val('#decision-evidence-quote'),
        source: val('#decision-evidence-source'), url: val('#decision-evidence-url'),
      };
      const res = await applyMutation(api(payload.action, payload), '依据已关联');
      if (res) {
        for (const sel of ['#decision-evidence-title', '#decision-evidence-quote', '#decision-evidence-source', '#decision-evidence-url']) { const el = form.querySelector(sel); if (el) el.value = ''; }
        const panel = find('[data-evidence-panel]'); if (panel) panel.open = false;
      }
      return;
    }
    if (form.matches('[data-decide-form]')) {
      const chosen = val('#decision-decide-option');
      const payload = { action: 'decide', id: state.detail.item.id, decision: val('#decision-decision-text') };
      if (chosen) payload.chosenOptionId = chosen;
      await applyMutation(api(payload.action, payload), '已形成正式决定');
      return;
    }
    if (form.matches('[data-task-create-form]')) {
      const payload = { action: 'task-create', decisionId: state.detail.item.id, title: val('#decision-task-title'), assignee: val('#decision-task-assignee'), due: val('#decision-task-due'), note: val('#decision-task-note') };
      const res = await applyMutation(api(payload.action, payload), '执行任务已创建');
      if (res) {
        for (const sel of ['#decision-task-title', '#decision-task-note']) { const el = form.querySelector(sel); if (el) el.value = ''; }
        const panel = find('[data-task-panel]'); if (panel) panel.open = false;
      }
      return;
    }
    if (form.matches('[data-task-update-form]')) {
      const id = form.getAttribute('data-task-id');
      const statusEl = form.querySelector('[data-task-status-select]');
      const progressEl = form.querySelector('[data-task-progress-input]');
      const resultEl = form.querySelector('[data-task-result-input]');
      const noteEl = form.querySelector('[data-task-note-input]');
      const payload = { action: 'task-update', id, status: statusEl ? statusEl.value : undefined, progress: progressEl ? Number(progressEl.value) : undefined, result: resultEl ? resultEl.value : undefined, note: noteEl ? noteEl.value : undefined };
      await applyMutation(api(payload.action, payload), '任务进度已更新');
      return;
    }
    if (form.matches('[data-retro-form]')) {
      const payload = { action: 'retrospective-save', id: state.detail.item.id, expected: val('#decision-retro-expected'), actual: val('#decision-retro-actual'), rating: Number(val('#decision-retro-rating')) || 3, lessons: val('#decision-retro-lessons'), gap: val('#decision-retro-gap') };
      await applyMutation(api(payload.action, payload), '决策复盘已保存');
      return;
    }
  });

  try {
    state.overview = await api('overview');
    const ov = state.overview;
    const options = ov.options || {};
    const setOptions = (sel, values) => { const el = find(sel); if (el) el.innerHTML = values.map((value) => '<option>' + esc(value) + '</option>').join(''); };
    setOptions('#decision-category', options.categories || []);
    setOptions('#decision-level', options.levels || ['公开', '内部', '机密']);
    const ownerEl = find('#decision-owner'); if (ownerEl) ownerEl.innerHTML = userOptions(ov.me && ov.me.username);
    const coordEl = find('#decision-coordinator'); if (coordEl) coordEl.innerHTML = userOptions('', true);
    const meetingEl = find('#decision-meeting'); if (meetingEl) meetingEl.innerHTML = '<option value="">（不关联）</option>' + (ov.meetings || []).map((meeting) => '<option value="' + esc(meeting.id) + '">' + esc(meeting.title) + '</option>').join('');
    const importEl = find('#decision-import-meeting'); if (importEl) importEl.innerHTML = '<option value="">（选择会议）</option>' + (ov.meetings || []).map((meeting) => '<option value="' + esc(meeting.id) + '">' + esc(meeting.title) + (meeting.status ? '（' + esc(meeting.status) + '）' : '') + '</option>').join('');
    renderStats();
    renderSide();
    const selected = (initialId && ov.items.find((item) => item.id === initialId)) || ov.items[0];
    if (selected) { state.selected = selected.id; await openDecision(selected.id); } else renderEmpty();
  } catch (error) {
    detailEl.innerHTML = '<div class="notice block" data-decision-error>' + esc(error.message || String(error)) + '</div>';
  }
};

window.Views = window.Views || {};
window.Views.decisions = async function decisionsView(root) {
  await window.decisionCenter(root);
};
