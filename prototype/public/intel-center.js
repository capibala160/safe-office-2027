'use strict';

// 智能中枢页面（v0.86）：智能问答（带证据链/追问/多智能体/反馈）、主动助手（扫描/确认/忽略）、
// 任务规划（步骤授权与执行/结果可复核）、企业偏好（个人/部门）、持续质量评测。
window.intelCenter = async function intelCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/intel', { action, ...fields });
  const { esc, toast } = window.UI;
  const params = new URLSearchParams(String(location.hash || '').split('?')[1] || '');
  const TABS = [['ask', '智能问答'], ['alerts', '主动助手'], ['plans', '任务规划'], ['prefs', '偏好设置'], ['eval', '质量评测']];
  const state = {
    overview: null, tab: TABS.some(([key]) => key === params.get('tab')) ? params.get('tab') : 'ask',
    context: null, answer: null, question: '', agents: false,
    alerts: null, plans: null, plan: null, evalRun: null, evalHistory: null, feedbackStats: null,
    feedbackMap: {}, busy: false,
  };

  root.innerHTML = '<div class="collab-page intel-page" data-intel-page>'
    + '<section class="card collab-head"><div class="spread"><div><h1>智能中枢</h1><p class="sub-text">理解业务上下文、主动发现风险、给出带证据的回答：结论区分「原文事实 / 制度依据 / 模型推断 / 待核实」，信息不足时主动追问；规划任务逐步授权执行，结果可复核。</p></div>'
    + '<div class="btn-row"><button type="button" class="btn ghost small" data-intel-refresh>刷新</button></div></div>'
    + '<p class="collab-stats" data-intel-stats>正在读取…</p>'
    + '<div class="collab-tabs" role="tablist" data-intel-tabs>' + TABS.map(([key, label]) => '<button type="button" class="collab-tab" data-intel-tab="' + key + '">' + label + '</button>').join('') + '</div></section>'
    + '<div data-intel-body></div></div>';
  const page = root.querySelector('[data-intel-page]');
  const statsEl = page.querySelector('[data-intel-stats]');
  const tabsEl = page.querySelector('[data-intel-tabs]');
  const bodyEl = page.querySelector('[data-intel-body]');
  const find = (sel) => page.querySelector(sel);
  const users = () => (state.overview && state.overview.users) || [];
  const me = () => (state.overview && state.overview.me) || { username: '', role: '', displayName: '', department: '' };
  const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '');
  const badge = (text, tone) => '<span class="badge ' + (tone || 'muted') + '">' + esc(text) + '</span>';
  const tierTone = (tier) => ({ 原文事实: 'pass', 制度依据: 'info', 模型推断: 'warn', 待核实: 'muted' }[tier] || 'muted');
  const levelTone = (level) => ({ 高: 'danger', 中: 'warn', 低: 'muted', 严重: 'danger' }[level] || 'info');
  const statusTone = (status) => ({ 已执行: 'pass', 已授权: 'info', 待授权: 'warn', 失败: 'danger', 已跳过: 'muted', 已完成: 'pass', 已取消: 'muted', 执行中: 'info', 待确认: 'warn', 已确认: 'pass', 已忽略: 'muted' }[status] || 'muted');

  async function act(fn, okMessage) {
    if (state.busy) return null;
    state.busy = true;
    try {
      const result = await fn();
      if (okMessage) toast(okMessage, 'ok');
      return result;
    } catch (error) {
      toast(error.message || String(error), 'error');
      return null;
    } finally { state.busy = false; }
  }

  function renderStats() {
    const ov = state.overview;
    if (!ov) return;
    const evalSummary = (state.evalRun && state.evalRun.summary) || (ov.latestEval && ov.latestEval.summary);
    const fb = (state.feedbackStats || ov.feedback) || {};
    statsEl.textContent = `待确认提醒 ${ov.alerts.pending}（高 ${ov.alerts.highPending}）· 任务规划 ${ov.plans.total}（进行中 ${ov.plans.open}）`
      + ` · 当前偏好模板：${(ov.preferences.effective || {}).template || '通用办公'}`
      + (evalSummary ? ` · 最近评测 ${Math.round(evalSummary.accuracy * 100)}%（引用 ${evalSummary.citations && evalSummary.citations.rate !== null ? Math.round(evalSummary.citations.rate * 100) + '%' : '-'}）` : '')
      + (fb.total ? ` · 人工采纳率 ${Math.round(fb.adoptionRate * 100)}%` : '');
  }

  function renderTabs() {
    tabsEl.querySelectorAll('[data-intel-tab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.intelTab === state.tab));
  }

  // ---------- 智能问答 ----------
  function renderContextHtml() {
    const ctx = state.context;
    if (!ctx) return '';
    const countChips = Object.entries(ctx.counts || {}).map(([key, value]) => `<span class="collab-chip" data-context-count="${esc(key)}">${esc(key)} ${esc(value)}</span>`).join('');
    const modChips = Object.entries(ctx.modalities || {}).map(([key, value]) => `<span class="collab-chip">${esc(key)} ${esc(value)}</span>`).join('') || '<span class="sub-text">暂无可读多模态材料</span>';
    const box = (title, items, render) => '<div class="intel-context-box"><h4>' + esc(title) + '</h4>' + (items && items.length ? '<ul>' + items.map(render).join('') + '</ul>' : '<span class="sub-text">无</span>') + '</div>';
    const boxes = [
      box('文档/表格/PDF 等', ctx.objects.documents, (d) => `<li>${badge(d.modality, 'muted')} ${esc(d.title)} <span class="sub-text">${esc(d.excerpt || '')}</span></li>`),
      box('制度与版本', ctx.objects.standards, (s) => `<li>${esc(s.title)} <span class="sub-text">v${esc(s.revision)} · 生效 ${esc(s.effective || '-')} · 至 ${esc(s.expires || '-')}</span></li>`),
      box('会议与纪要', ctx.objects.meetings, (m) => `<li>${esc(m.title)} <span class="sub-text">${esc(m.date)} · 决议 ${m.decisions} · 督办 ${m.tasks}</span></li>`),
      box('决策事项', ctx.objects.decisions, (d) => `<li>${esc(d.title)} <span class="sub-text">${esc(d.status)} · 方案 ${d.options}</span></li>`),
      box('履约事项', ctx.objects.obligations, (o) => `<li>${esc(o.kind)} ${esc(o.title)} <span class="sub-text">截止 ${esc(o.due)}（${o.daysLeft < 0 ? '逾期 ' + (-o.daysLeft) + ' 天' : '剩 ' + o.daysLeft + ' 天'}）</span></li>`),
      box('整改/监控/传感器', [...(ctx.objects.rectifications || []).map((r) => ({ text: `整改 ${r.title}（${r.assignee}，${r.status}）` })), ...(ctx.objects.monitorEvents || []).map((e) => ({ text: `事件 ${e.title}（${e.level}，${e.status}）` })), ...(ctx.objects.sensors || []).map((s) => ({ text: `传感器 ${s.name} ${s.value ?? '-'}${s.unit || ''}（${s.status}）` }))], (x) => `<li>${esc(x.text)}</li>`),
      box('任务与审批', [...(ctx.objects.tasks || []).map((t) => ({ text: `${t.source === 'meeting' ? '会议督办' : '决策任务'} ${t.title}（${t.assignee || '未指定'}，${t.due || '—'}）` })), ...(ctx.objects.approvals || []).map((a) => ({ text: `待审批 ${a.subject}` }))], (x) => `<li>${esc(x.text)}</li>`),
    ].join('');
    const relations = (ctx.relations || []).length
      ? '<h4>业务对象关联（自动识别）</h4><div class="intel-context-grid">' + ctx.relations.slice(0, 12).map((r) => `<p class="intel-relation">[${esc(r.from.type)}] ${esc(r.from.title)} → [${esc(r.to.type)}] ${esc(r.to.title)} · ${badge(r.via + (r.detail ? '：' + r.detail : ''), 'info')}</p>`).join('') + '</div>'
      : '';
    return '<section class="card collab-section" data-intel-context-panel><div class="spread"><h3>企业级业务上下文（按当前账号权限取用）</h3><span class="sub-text">' + esc(ctx.note || '') + '</span></div>'
      + `<div class="collab-chips">${countChips}</div><div class="intel-meta">可读多模态：${modChips}</div>` + `<div class="intel-context-grid">${boxes}</div>${relations}</section>`;
  }

  function feedbackBox(answerId, item, rule, category) {
    const key = item.id;
    const stateValue = state.feedbackMap[answerId + ':' + key];
    const buttons = [['adopted', '采纳', 'pass'], ['modified', '修改后采纳', 'warn'], ['rejected', '驳回', 'danger']]
      .map(([verdict, label]) => `<button type="button" class="btn ghost small" data-intel-feedback data-answer="${esc(answerId)}" data-item="${esc(key)}" data-rule="${esc(rule)}" data-category="${esc(category)}" data-verdict="${verdict}">${label}</button>`).join('');
    return '<div class="intel-feedback" data-feedback-box>'
      + `<input class="input collab-input-sm" data-feedback-reason="${esc(key)}" maxlength="120" placeholder="反馈理由（可选）">`
      + buttons + (stateValue ? badge('已反馈：' + ({ adopted: '采纳', modified: '修改后采纳', rejected: '驳回' }[stateValue] || stateValue), stateValue === 'rejected' ? 'danger' : 'pass') : '')
      + '</div>';
  }

  function renderAnswerHtml() {
    const a = state.answer;
    if (!a) return '';
    const answerId = a.id || '';
    const factHtml = (a.facts || []).length ? (a.facts || []).map((f) => `<div class="intel-item intel-tier" data-answer-item data-item-id="${esc(f.id)}" data-tier="${esc(f.tier)}">`
      + `<div class="intel-meta">${badge(f.id, 'muted')}${badge(f.tier, tierTone(f.tier))}${badge(f.category || '材料', 'muted')}<span>${esc(f.title || '')}</span>${f.locator ? '<span>' + esc(f.locator) + '</span>' : ''}${f.version ? '<span>' + esc(f.version) + '</span>' : ''}${f.updated ? '<span>更新 ' + esc(String(f.updated).slice(0, 10)) + '</span>' : ''}${f.source && f.source.link ? '<a href="' + esc(f.source.link) + '">查看来源</a>' : ''}</div>`
      + `<p>${esc(f.text || '')}</p>${f.quote ? `<div class="intel-quote">${esc(f.quote)}</div>` : ''}</div>`).join('')
      : '<div class="empty">暂无可回溯的原文事实。</div>';
    const policyHtml = (a.policies || []).length ? (a.policies || []).map((p) => `<div class="intel-item intel-tier" data-answer-item data-item-id="${esc(p.id)}" data-tier="制度依据">`
      + `<div class="intel-meta">${badge(p.id, 'muted')}${badge('制度依据', 'info')}<span>《${esc(p.title)}》</span>${badge('v' + (p.revision || 1), 'info')}${p.authority ? '<span>' + esc(p.authority) + '</span>' : ''}${p.effective ? '<span>生效 ' + esc(p.effective) + '</span>' : ''}${p.expires ? '<span>有效期至 ' + esc(p.expires) + '</span>' : ''}${p.locator ? '<span>' + esc(p.locator) + '</span>' : ''}${p.updated ? '<span>更新 ' + esc(String(p.updated).slice(0, 10)) + '</span>' : ''}${p.source && p.source.link ? '<a href="' + esc(p.source.link) + '">查看制度</a>' : ''}</div>`
      + `<p>${esc(p.text || '')}</p><div class="intel-quote">${esc(p.quote || '')}</div></div>`).join('')
      : '<div class="empty">未检索到可访问的制度依据（如需要请补充制度名称或确认权限）。</div>';
    const inferenceHtml = (a.inferences || []).length ? (a.inferences || []).map((i) => `<div class="intel-item intel-tier${i.downgraded ? ' downgraded' : ''}" data-answer-item data-answer-inference data-item-id="${esc(i.id)}" data-inference-rule="${esc(i.rule || '')}" data-tier="模型推断" data-downgraded="${i.downgraded ? 'true' : 'false'}">`
      + `<div class="intel-meta">${badge(i.id, 'muted')}${badge('模型推断', 'warn')}${i.rule ? badge(i.rule, 'muted') : ''}${i.confidence ? '<span>置信度 ' + esc(i.confidence) + '</span>' : ''}${i.downgraded ? badge('反馈降权 ' + (i.weight ?? ''), 'danger') : ''}${i.basis && i.basis.length ? '<span>依据 ' + esc(i.basis.join('、')) + '</span>' : ''}</div>`
      + `<p>${esc(i.text || '')}</p>${feedbackBox(answerId, i, i.rule || 'inference', '模型推断')}</div>`).join('')
      : '<div class="empty">暂无模型推断（不调用外部模型，仅本地规则推理）。</div>';
    const verifyHtml = (a.toVerify || []).length ? (a.toVerify || []).map((v) => `<div class="intel-item intel-tier" data-answer-item data-item-id="${esc(v.id)}" data-tier="待核实">`
      + `<div class="intel-meta">${badge(v.id, 'muted')}${badge('待核实', 'muted')}</div><p>${esc(v.text || '')}</p>`
      + feedbackBox(answerId, v, v.rule || 'toVerify', '待核实') + '</div>').join('')
      : '<div class="empty">无需核实的补充事项。</div>';
    const followHtml = (a.followUps || []).length ? `<section class="collab-section" data-answer-followups><h3>需要补充信息（主动追问）</h3><ul class="intel-list-plain">${a.followUps.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></section>` : '';
    const agentCardsHtml = ((a.agents && a.agents.agents) || []).map((agent) => {
      const findingsHtml = (agent.findings || []).map((f) => '<li>' + badge(f.risk, levelTone(f.risk)) + ' ' + esc(f.issue || '') + (f.quote ? '<div class="intel-quote">' + esc(f.quote) + (f.line ? '（第 ' + esc(f.line) + ' 行）' : '') + '</div>' : '') + '</li>').join('');
      return '<div class="intel-agent-card" data-agent-role="' + esc(agent.role) + '"><h4>' + esc(agent.role) + ' · ' + badge((agent.findings || []).length + ' 项', (agent.findings || []).length ? 'warn' : 'pass') + '</h4><p class="sub-text">' + esc(agent.summary || '') + '</p>' + (findingsHtml ? '<ul>' + findingsHtml + '</ul>' : '') + '</div>';
    }).join('');
    const consensusHtml = (a.agents && (a.agents.consensus || []).length)
      ? '<ul>' + a.agents.consensus.map((c) => '<li>' + badge(c.kind || '共识', 'info') + ' ' + esc(c.dimension || c.issue || c.rule || '') + '（' + esc((c.roles || []).join('、')) + ' · 最高风险 ' + esc(c.risk || '-') + '）</li>').join('') + '</ul>'
      : '<span class="sub-text">暂无跨角色共识</span>';
    const disputesHtml = (a.agents && (a.agents.disputes || []).length)
      ? '<ul>' + a.agents.disputes.map((d) => '<li>' + esc(d.dimension) + '：' + esc((d.opinions || []).map((o) => o.role + '=' + o.risk).join('，')) + '</li>').join('') + '</ul>'
      : '<span class="sub-text">各角色判断无显著分歧</span>';
    const agentsHtml = a.agents ? '<section class="collab-section" data-answer-agents><h3>多智能体分工（法务 / 财务 / 合规 / 信息安全）</h3>'
      + '<p class="sub-text">分析对象：<a href="' + esc((a.agents.document && a.agents.document.link) || '#/files') + '">' + esc((a.agents.document && a.agents.document.title) || '') + '</a> · 审查立场：' + esc(a.agents.stance || '中立') + ' · 每一步均为本地规则推断，需人工复核。</p>'
      + '<div class="intel-agent-grid">' + agentCardsHtml + '</div>'
      + '<div class="collab-grid2" style="margin-top:8px"><div class="intel-context-box" data-agent-consensus><h4>共识 / 共同关注</h4>' + consensusHtml + '</div>'
      + '<div class="intel-context-box" data-agent-disputes><h4>争议 / 判断分歧</h4>' + disputesHtml + '</div></div></section>' : '';
    const relationHtml = (a.relations || []).length ? `<section class="collab-section" data-answer-relations><h3>业务对象关联</h3><ul class="intel-list-plain">${a.relations.slice(0, 10).map((r) => `<li>[${esc(r.from.type)}] ${esc(r.from.title)} → [${esc(r.to.type)}] ${esc(r.to.title)} · ${esc(r.via)}${r.detail ? '：' + esc(r.detail) : ''}</li>`).join('')}</ul></section>` : '';
    return `<section class="card collab-section intel-answer" data-intel-answer data-answer-id="${esc(answerId)}">`
      + `<div class="spread"><h3>回答 · ${esc(a.question || '')}</h3><div class="collab-item-meta">${a.needsInfo ? badge('信息不足', 'warn') : badge('可回答', 'pass')}<span class="sub-text">${esc(a.method || '')} · ${esc(fmtTime(a.generatedAt))}</span></div></div>`
      + `<div class="intel-summary" data-answer-summary>${esc(a.summary || '')}</div>`
      + followHtml
      + `<section class="collab-section" data-answer-facts><h3>原文事实 <span class="sub-text">（${(a.facts || []).length} 条，附来源/位置/版本/更新时间）</span></h3><div class="collab-findings">${factHtml}</div></section>`
      + `<section class="collab-section" data-answer-policies><h3>制度依据 <span class="sub-text">（${(a.policies || []).length} 条）</span></h3><div class="collab-findings">${policyHtml}</div></section>`
      + `<section class="collab-section" data-answer-inferences><h3>模型推断 <span class="sub-text">（${(a.inferences || []).length} 条，本地规则推理）</span></h3><div class="collab-findings">${inferenceHtml}</div></section>`
      + `<section class="collab-section" data-answer-toVerify><h3>待核实 <span class="sub-text">（${(a.toVerify || []).length} 条）</span></h3><div class="collab-findings">${verifyHtml}</div></section>`
      + agentsHtml + relationHtml + '</section>';
  }

  function renderAskHtml() {
    const quick = ['采购合同的预算金额和合同金额有没有超预算，依据什么制度？', '哪些履约事项快到期？', '上次会议关于采购预算的决议是什么？', '有哪些未闭环整改和过期任务？'];
    return '<section class="card collab-section"><form class="intel-ask-form" data-ask-form>'
      + '<label class="label" for="intel-question">向智能中枢提问（仅使用您有权访问的业务材料，不调用外部模型）</label>'
      + `<textarea class="input" id="intel-question" maxlength="500" placeholder="例如：采购合同的预算金额和合同金额有没有超预算，依据什么制度？">${esc(state.question)}</textarea>`
      + '<div class="intel-ask-row"><label class="collab-check"><input type="checkbox" id="intel-agents"' + (state.agents ? ' checked' : '') + '> 多智能体分工会审（法务/财务/合规/信息安全）</label>'
      + '<div class="btn-row"><button type="button" class="btn ghost small" data-intel-context>查看业务上下文</button><button type="submit" class="btn" id="intel-ask-submit">提问</button></div></div>'
      + `<div class="intel-samples"><span class="sub-text">示例：</span>${quick.map((q) => `<button type="button" class="collab-chip" data-intel-sample="${esc(q)}">${esc(q)}</button>`).join('')}</div>`
      + '</form></section>'
      + renderContextHtml()
      + (state.answer ? renderAnswerHtml() : '<div class="card empty" data-answer-empty>输入问题或选择示例。回答会分列原文事实、制度依据、模型推断与待核实，并附可点击来源；信息不足时会追问而不是猜测。</div>');
  }

  // ---------- 主动助手 ----------
  function renderAlertsHtml() {
    const alerts = state.alerts;
    const cards = alerts ? alerts.map((a) => {
      const options = users().map((u) => `<option value="${esc(u.username)}"${u.username === (a.assignee || me().username) ? ' selected' : ''}>${esc(u.displayName)}（${esc(u.department || u.role)}）</option>`).join('');
      const controls = a.status === '待确认'
        ? `<div class="intel-alert-controls"><label class="collab-check">负责人 <select class="select" data-alert-assignee>${options}</select></label><label class="collab-check">截止 <input class="input" type="date" data-alert-due value="${esc(a.due || '')}"></label><button type="button" class="btn small" data-alert-confirm="${esc(a.id)}">确认并通知负责人</button><button type="button" class="btn ghost small" data-alert-ignore="${esc(a.id)}">忽略</button></div>`
        : `<p class="sub-text">处理：${esc(a.status)} · ${esc(a.handledBy || '')} · ${esc(fmtTime(a.handledAt))}</p>`;
      const evidence = (a.evidence || []).map((e) => `<div class="intel-quote">[${esc(e.tier || '原文事实')}] ${esc(e.title || '')}${e.locator ? '（' + esc(e.locator) + '）' : ''}：${esc(e.quote || '')}${e.link ? ' <a href="' + esc(e.link) + '">查看来源</a>' : ''}</div>`).join('');
      const pred = a.prediction && a.prediction.probability ? `<p class="sub-text" data-alert-prediction>预测：风险概率 ${Math.round(a.prediction.probability * 100)}%${a.prediction.horizonDays !== undefined ? ' · 预计 ' + esc(a.prediction.horizonDays) + ' 天内' : ''}${a.prediction.rationale ? ' · ' + esc(a.prediction.rationale) : ''}</p>` : '';
      return `<article class="intel-alert${a.downgraded ? ' downgraded' : ''}" data-alert-card data-alert-id="${esc(a.id)}" data-alert-rule="${esc(a.rule || '')}" data-alert-level="${esc(a.level)}" data-alert-status="${esc(a.status)}" data-alert-downgraded="${a.downgraded ? 'true' : 'false'}">`
        + `<div class="spread"><div class="collab-item-meta">${badge(a.level, levelTone(a.level))}<span class="collab-chip">${esc(a.kind)}</span><span class="sub-text">${esc(a.rule || '')}</span>${a.downgraded ? badge('反馈降权', 'danger') : ''}</div>${badge(a.status, statusTone(a.status))}</div>`
        + `<strong>${esc(a.title)}</strong><p>${esc(a.detail || '')}</p><p><strong>处理建议：</strong>${esc(a.suggestion || '')}</p>${pred}${evidence}`
        + (a.assignee ? `<p class="sub-text">建议负责人：${esc(a.assignee)}${a.due ? ' · 截止 ' + esc(a.due) : ''}</p>` : '') + controls + '</article>';
    }).join('') : '';
    return '<section class="card collab-section"><div class="spread"><div><h3>主动式工作助手</h3><p class="sub-text">扫描当前账号有权访问的合同/履约到期、预算异常、会议与决策任务、整改未闭环、设备读数趋势；每条提醒附原文证据、处理建议与风险预测，需确认后才通知负责人。</p></div><button type="button" class="btn" data-intel-scan>扫描风险</button></div></section>'
      + (alerts === null ? '<div class="card empty">正在读取风险提醒…</div>'
        : (alerts.length ? `<div class="intel-alert-grid" data-alert-list>${cards}</div>` : '<div class="card empty" data-alert-empty>暂无风险提醒。点击「扫描风险」生成带证据的提醒。</div>'));
  }

  // ---------- 任务规划 ----------
  function renderPlanStep(step, plan) {
    const terminal = ['已执行', '已跳过', '失败'].includes(step.status);
    let actions = '';
    if (!terminal && !['已完成', '已取消'].includes(plan.status)) {
      if (step.status === '待授权') {
        actions += (step.confirmRequired ? `<label class="collab-check"><input type="checkbox" data-step-confirm="${esc(step.id)}"> 我已知悉高风险并二次确认</label>` : '')
          + `<button type="button" class="btn small" data-step-authorize="${esc(step.id)}">授权执行该步骤</button>`;
      }
      if (step.status === '已授权') actions += `<button type="button" class="btn small" data-step-execute="${esc(step.id)}">执行步骤</button>`;
      actions += `<button type="button" class="btn ghost small" data-step-skip="${esc(step.id)}">跳过</button>`;
    }
    return `<article class="intel-plan-step" data-plan-step data-step-id="${esc(step.id)}" data-step-status="${esc(step.status)}" data-step-risk="${esc(step.risk)}" data-step-tool="${esc(step.tool)}">`
      + `<div class="spread"><h4>${step.seq}. ${esc(step.title)}</h4><div class="collab-item-meta">${badge('风险 ' + step.risk, levelTone(step.risk))}${badge(step.tool, 'muted')}${badge(step.status, statusTone(step.status))}</div></div>`
      + `<p class="sub-text">${esc(step.description || '')}</p>`
      + (step.authorizedBy ? `<p class="sub-text">授权：${esc(step.authorizedBy)} · ${esc(fmtTime(step.authorizedAt))}${step.confirmRequired ? '（含二次确认）' : ''}</p>` : '')
      + `<div class="btn-row">${actions}</div>`
      + (step.result ? `<pre class="intel-quote" data-step-result>${esc(step.result)}</pre>` : '')
      + '</article>';
  }

  function renderPlansHtml() {
    const plans = state.plans || [];
    const list = plans.length ? '<div class="intel-plan-list">' + plans.map((p) => `<button type="button" class="collab-item${state.plan && state.plan.id === p.id ? ' active' : ''}" data-plan-open="${esc(p.id)}" style="flex:1 1 220px"><strong>${esc(p.goal)}</strong><span class="sub-text">${esc(p.template)} · ${esc(p.status)} · ${p.progress.done}/${p.progress.total} 已执行</span></button>`).join('') + '</div>' : '<div class="empty">暂无任务规划。输入目标生成步骤草稿；每一步都需要人工授权后才能执行，高风险步骤需二次确认。</div>';
    let detail = '';
    if (state.plan) {
      const p = state.plan;
      const canManage = me().role === '管理员' || p.createdBy === me().username;
      detail = `<section class="card collab-section" data-plan-detail data-plan-id="${esc(p.id)}" data-plan-status="${esc(p.status)}">`
        + `<div class="spread"><div><h3>${esc(p.goal)}</h3><p class="sub-text">模板：${esc(p.template)} · 状态 ${badge(p.status, statusTone(p.status))} · 进度 ${p.progress.done}/${p.progress.total}（待授权 ${p.progress.pending} · 已授权 ${p.progress.authorized} · 跳过 ${p.progress.skipped} · 失败 ${p.progress.failed}）</p></div>`
        + (canManage && !['已完成', '已取消'].includes(p.status) ? `<button type="button" class="btn ghost small" data-plan-cancel="${esc(p.id)}">取消规划</button>` : '') + '</div>'
        + `<p class="sub-text" data-plan-note>${esc(p.note || '')}</p>`
        + `<div class="collab-list">${p.steps.map((st) => renderPlanStep(st, p)).join('')}</div></section>`;
    }
    return '<section class="card collab-section"><h3>任务规划（目标 → 步骤 → 逐步授权 → 执行 → 复核）</h3>'
      + '<form class="collab-inline" data-plan-form><input class="input" id="intel-plan-goal" maxlength="300" placeholder="例如：准备项目评审材料 / 采购合同审查 / 会议决议落实" required><button type="submit" class="btn" id="intel-plan-create">生成规划</button></form>'
      + '<p class="sub-text">执行工具均为本地只读或草稿类能力：读取业务上下文、检索证据、扫描风险、生成材料草稿、多角色审查、决策建议草稿、通知草稿预览；不会自动形成正式决定或对外发送通知。</p></section>'
      + `<section class="collab-section">${list}</section>` + detail;
  }

  // ---------- 偏好设置 ----------
  function renderPrefsHtml() {
    const p = state.overview.preferences;
    const eff = p.effective || {};
    const options = p.options || {};
    const select = (id, label, list, value) => `<div><label class="label" for="${id}">${label}</label><select class="select" id="${id}">${(list || []).map((v) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></div>`;
    const isAdmin = me().role === '管理员';
    const roleChecks = (options.agentRoles || []).map((role) => `<label class="collab-check"><input type="checkbox" data-pref-agent value="${esc(role)}"${(eff.agentRoles || []).includes(role) ? ' checked' : ''}> ${esc(role)}</label>`).join('');
    return '<section class="card collab-section" data-prefs-panel><h3>企业偏好适配</h3>'
      + `<p class="sub-text">当前生效：模板 ${esc(eff.template)} · 写作风格 ${esc(eff.writingStyle)} · 审查立场 ${esc(eff.reviewStance)} · 详略 ${esc(eff.detailLevel)} · 语气 ${esc(eff.tone)} · 参与分工角色 ${esc((eff.agentRoles || []).join('、'))}。部门默认偏好由管理员设置，个人偏好覆盖部门默认。</p>`
      + '<form class="collab-form" data-prefs-form>'
      + (isAdmin ? `<div class="intel-prefs-grid"><div><label class="label" for="intel-pref-scope">保存范围</label><select class="select" id="intel-pref-scope"><option value="user">个人偏好</option><option value="department">部门默认偏好</option></select></div><div><label class="label" for="intel-pref-department">部门（部门偏好时生效）</label><select class="select" id="intel-pref-department">${(p.departments || []).map((d) => `<option value="${esc(d)}"${d === p.myDepartment ? ' selected' : ''}>${esc(d)}</option>`).join('')}</select></div></div>` : '')
      + '<div class="intel-prefs-grid">'
      + select('intel-pref-style', '写作风格', options.writingStyle, eff.writingStyle)
      + select('intel-pref-stance', '审查立场', options.reviewStance, eff.reviewStance)
      + select('intel-pref-detail', '输出详略', options.detailLevel, eff.detailLevel)
      + select('intel-pref-template', '默认模板', options.template, eff.template)
      + select('intel-pref-tone', '语气', options.tone, eff.tone)
      + '</div>'
      + `<div><span class="label">多智能体分工角色</span><div class="collab-checklist">${roleChecks}</div></div>`
      + `<div class="btn-row"><button type="submit" class="btn" id="intel-prefs-save">保存偏好</button></div></form>`
      + `<p class="sub-text">偏好只影响输出风格、详略、模板与审查视角，不改变事实依据、权限范围或授权要求。</p></section>`;
  }

  // ---------- 质量评测 ----------
  function renderEvalHtml() {
    const run = state.evalRun;
    const summary = run ? run.summary : null;
    const fb = state.feedbackStats || (state.overview && state.overview.feedback) || {};
    const kpi = (value, label, attr) => `<div class="intel-kpi"${attr || ''}><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
    const resultHtml = summary ? '<section class="card collab-section" data-eval-result>'
      + '<div class="spread"><h3>本次评测结果</h3><span class="sub-text">' + esc(fmtTime(run.generatedAt)) + ' · ' + esc(summary.method || '') + '</span></div>'
      + '<div class="intel-eval-cards">'
      + kpi(Math.round(summary.accuracy * 100) + '%', `整题准确率（${summary.passed}/${summary.total}）`, ' data-eval-accuracy')
      + kpi(summary.falsePositives, '误报（FP）', ' data-eval-fp')
      + kpi(summary.falseNegatives, '漏报（FN）', ' data-eval-fn')
      + kpi(summary.citations.rate === null ? '-' : Math.round(summary.citations.rate * 100) + '%', `引用正确率（${summary.citations.correct}/${summary.citations.total}）`, ' data-eval-citations')
      + kpi(summary.humanAdoption.rate === null ? '暂无反馈' : Math.round(summary.humanAdoption.rate * 100) + '%', `人工采纳率（${summary.humanAdoption.total} 条反馈）`, ' data-eval-adoption')
      + '</div>'
      + '<div class="table-wrap"><table class="collab-table" data-eval-categories><thead><tr><th>业务类别</th><th>通过/总数</th><th>准确率</th><th>引用正确</th><th>误报/漏报</th></tr></thead><tbody>'
      + Object.entries(summary.categories || {}).map(([name, cat]) => `<tr><td>${esc(name)}</td><td>${cat.passed}/${cat.total}</td><td>${Math.round(cat.accuracy * 100)}%</td><td>${cat.citations.rate === null ? '-' : cat.citations.correct + '/' + cat.citations.total}</td><td>${cat.fp}/${cat.fn}</td></tr>`).join('')
      + '</tbody></table></div>'
      + '<div class="collab-list">' + (run.cases || []).map((c) => `<div class="intel-item${c.passed ? '' : ' downgraded'}" data-eval-case="${esc(c.id)}" data-eval-passed="${c.passed ? 'true' : 'false'}"><div class="intel-meta">${c.passed ? '<span class="intel-pass">通过</span>' : '<span class="intel-fail">失败</span>'}${badge(c.category, 'muted')}<span>${esc(c.title || c.id)}</span><span>引用 ${c.citations.correct}/${c.citations.total}</span></div>`
        + (c.errors && c.errors.length ? `<p>${esc(c.errors.join('；'))}</p>` : '') + '</div>').join('') + '</div></section>'
      : '<div class="card empty" data-eval-empty>尚未运行评测。点击「运行固定样本评测」对 9 类固定样本统计准确率、误报、漏报、引用正确率与人工采纳率。</div>';
    const history = (state.evalHistory || []).length
      ? '<section class="card collab-section"><h3>历史评测记录（最近 10 次）</h3><div class="table-wrap"><table class="collab-table" data-eval-history><thead><tr><th>时间</th><th>评测人</th><th>通过</th><th>准确率</th><th>引用正确率</th><th>人工采纳率</th></tr></thead><tbody>'
        + state.evalHistory.map((row) => `<tr><td>${esc(fmtTime(row.created))}</td><td>${esc(row.actorName || row.actor)}</td><td>${row.summary.passed}/${row.summary.total}</td><td>${Math.round((row.summary.accuracy || 0) * 100)}%</td><td>${row.summary.citations && row.summary.citations.rate !== null ? Math.round(row.summary.citations.rate * 100) + '%' : '-'}</td><td>${row.summary.humanAdoption && row.summary.humanAdoption.rate !== null ? Math.round(row.summary.humanAdoption.rate * 100) + '%' : '-'}</td></tr>`).join('')
        + '</tbody></table></div></section>' : '';
    return '<section class="card collab-section"><div class="spread"><div><h3>持续质量评测</h3><p class="sub-text">固定合成样本集（证据链、不确定性、上下文关联、主动风险、预测预警、多智能体、任务规划、偏好、反馈学习），离线可复现；不代表真实业务准确率。人工采纳率取自真实反馈记录。</p></div><button type="button" class="btn" data-intel-eval-run>运行固定样本评测</button></div>'
      + `<p class="sub-text" data-feedback-summary>人工反馈：共 ${fb.total || 0} 条 · 采纳 ${fb.adopted || 0} · 修改后采纳 ${fb.modified || 0} · 驳回 ${fb.rejected || 0} · 采纳率 ${fb.total ? Math.round(fb.adoptionRate * 100) + '%' : '-'}</p></section>`
      + resultHtml + history;
  }

  function renderBody() {
    if (state.tab === 'ask') bodyEl.innerHTML = renderAskHtml();
    else if (state.tab === 'alerts') bodyEl.innerHTML = renderAlertsHtml();
    else if (state.tab === 'plans') bodyEl.innerHTML = renderPlansHtml();
    else if (state.tab === 'prefs') bodyEl.innerHTML = renderPrefsHtml();
    else if (state.tab === 'eval') bodyEl.innerHTML = renderEvalHtml();
  }

  function renderAll() {
    renderTabs();
    renderStats();
    renderBody();
  }

  async function loadAlerts() { state.alerts = (await api('alerts')).alerts || []; }
  async function loadPlans() { state.plans = (await api('plan-list')).items || []; }
  async function loadEvalMeta() {
    state.evalHistory = (await api('quality-runs')).items || [];
    state.feedbackStats = (await api('feedback-stats')).stats;
  }

  async function switchTab(tab) {
    if (!TABS.some(([key]) => key === tab)) return;
    state.tab = tab;
    await act(async () => {
      if (tab === 'alerts' && state.alerts === null) await loadAlerts();
      if (tab === 'plans' && state.plans === null) await loadPlans();
      if (tab === 'eval' && state.evalHistory === null) await loadEvalMeta();
      if (tab === 'prefs' || tab === 'ask') state.overview = await api('overview');
    });
    renderAll();
  }

  // ---------- 事件 ----------
  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const tab = attr('data-intel-tab');
    if (tab) { await switchTab(tab); return; }
    if (target.closest('[data-intel-refresh]')) {
      await act(async () => {
        state.overview = await api('overview');
        if (state.tab === 'alerts') await loadAlerts();
        if (state.tab === 'plans') { await loadPlans(); if (state.plan) state.plan = (await api('plan-detail', { planId: state.plan.id })).plan; }
        if (state.tab === 'eval') await loadEvalMeta();
      }, '已刷新');
      renderAll();
      return;
    }
    const sample = attr('data-intel-sample');
    if (sample) {
      state.question = sample;
      const box = find('#intel-question');
      if (box) box.value = sample;
      return;
    }
    if (target.closest('[data-intel-context]')) {
      const res = await act(async () => await api('context'));
      if (res) { state.context = res.context; renderBody(); }
      return;
    }
    const feedbackBtn = target.closest('[data-intel-feedback]');
    if (feedbackBtn) {
      const answerId = feedbackBtn.getAttribute('data-answer') || '';
      const itemKey = feedbackBtn.getAttribute('data-item') || '';
      const verdict = feedbackBtn.getAttribute('data-verdict') || '';
      const rule = feedbackBtn.getAttribute('data-rule') || '';
      const category = feedbackBtn.getAttribute('data-category') || '';
      const reasonEl = Array.from(page.querySelectorAll('[data-feedback-reason]')).find((el) => el.getAttribute('data-feedback-reason') === itemKey);
      const res = await act(async () => await api('feedback', { answerId, itemKey, rule, category, verdict, reason: reasonEl ? reasonEl.value : '' }), '');
      if (res) {
        state.feedbackStats = res.stats;
        state.feedbackMap[answerId + ':' + itemKey] = verdict;
        if (state.overview) state.overview.feedback = res.stats;
        if (state.tab === 'eval') state.evalHistory = (await api('quality-runs')).items || [];
        toast('已记录反馈（' + verdict + '）', verdict === 'rejected' ? 'info' : 'ok');
        renderAll();
      }
      return;
    }
    if (target.closest('[data-intel-scan]')) {
      const res = await act(async () => { const r = await api('scan'); state.alerts = r.alerts; state.overview = await api('overview'); return r; }, '');
      if (res) toast(`扫描完成：新增 ${res.created} 条，更新 ${res.updated} 条`, 'ok');
      renderAll();
      return;
    }
    const confirmId = attr('data-alert-confirm');
    if (confirmId) {
      const card = target.closest('[data-alert-card]');
      const assigneeEl = card ? card.querySelector('[data-alert-assignee]') : null;
      const dueEl = card ? card.querySelector('[data-alert-due]') : null;
      const res = await act(async () => {
        const r = await api('alert-confirm', { id: confirmId, assignee: assigneeEl ? assigneeEl.value : '', due: dueEl ? dueEl.value : '' });
        await loadAlerts(); state.overview = await api('overview');
        return r;
      }, '');
      if (res) toast(res.notified ? '已确认并通知负责人' : '已确认提醒', 'ok');
      renderAll();
      return;
    }
    const ignoreId = attr('data-alert-ignore');
    if (ignoreId) {
      const res = await act(async () => { const r = await api('alert-ignore', { id: ignoreId }); await loadAlerts(); state.overview = await api('overview'); return r; }, '提醒已忽略');
      if (res) renderAll();
      return;
    }
    const planOpen = attr('data-plan-open');
    if (planOpen) {
      const res = await act(async () => await api('plan-detail', { planId: planOpen }));
      if (res) { state.plan = res.plan; renderBody(); }
      return;
    }
    const authId = attr('data-step-authorize');
    const execId = attr('data-step-execute');
    const skipId = attr('data-step-skip');
    if ((authId || execId || skipId) && state.plan) {
      const card = target.closest('[data-plan-step]');
      let res = null;
      if (authId) {
        const confirmEl = card ? card.querySelector('[data-step-confirm]') : null;
        res = await act(async () => {
          const r = await api('plan-authorize', { planId: state.plan.id, stepId: authId, approved: true, confirm: !!(confirmEl && confirmEl.checked) });
          state.plan = r.plan; state.plans = (await api('plan-list')).items || []; state.overview = await api('overview');
          return r;
        }, '步骤已授权（尚未执行）');
      } else if (execId) {
        res = await act(async () => {
          const r = await api('plan-execute', { planId: state.plan.id, stepId: execId });
          state.plan = r.plan; state.plans = (await api('plan-list')).items || []; state.overview = await api('overview');
          return r;
        }, '');
        if (res && res.step) toast(res.step.status === '已执行' ? '步骤已执行，结果已记录' : '步骤执行失败：' + String(res.step.result || '').slice(0, 80), res.step.status === '已执行' ? 'ok' : 'error');
      } else if (skipId) {
        res = await act(async () => {
          const r = await api('plan-skip', { planId: state.plan.id, stepId: skipId });
          state.plan = r.plan; state.plans = (await api('plan-list')).items || [];
          return r;
        }, '步骤已跳过');
      }
      if (res) renderAll();
      return;
    }
    const cancelId = attr('data-plan-cancel');
    if (cancelId) {
      const res = await act(async () => {
        const r = await api('plan-cancel', { planId: cancelId });
        state.plan = r.plan; state.plans = (await api('plan-list')).items || []; state.overview = await api('overview');
        return r;
      }, '规划已取消');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-intel-eval-run]')) {
      const res = await act(async () => {
        const r = await api('quality-eval');
        state.evalRun = r.run;
        state.evalHistory = r.history || [];
        state.overview = await api('overview');
        state.feedbackStats = (await api('feedback-stats')).stats;
        return r;
      }, '');
      if (res) toast(`质量评测完成：${res.run.summary.passed}/${res.run.summary.total} 通过，引用正确率 ${Math.round(res.run.summary.citations.rate * 100)}%`, 'ok');
      renderAll();
      return;
    }
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (sel) => { const el = form.querySelector(sel); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-ask-form]')) {
      const question = val('#intel-question');
      const agents = !!(form.querySelector('#intel-agents') || {}).checked;
      if (!question) { toast('请填写要查询的问题', 'error'); return; }
      state.question = question; state.agents = agents;
      const res = await act(async () => await api('ask', { question, agents }));
      if (res) { state.answer = res.answer; state.context = res.context; state.feedbackMap = {}; renderBody(); }
      return;
    }
    if (form.matches('[data-plan-form]')) {
      const goal = val('#intel-plan-goal');
      if (!goal) { toast('请填写规划目标', 'error'); return; }
      const res = await act(async () => {
        const r = await api('plan-create', { goal });
        state.plan = r.plan;
        state.plans = (await api('plan-list')).items || [];
        state.overview = await api('overview');
        return r;
      }, '任务规划已生成（每一步需授权后才能执行）');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-prefs-form]')) {
      const agentRoles = Array.from(form.querySelectorAll('[data-pref-agent]:checked')).map((input) => input.value);
      const payload = {
        writingStyle: val('#intel-pref-style'), reviewStance: val('#intel-pref-stance'), detailLevel: val('#intel-pref-detail'),
        template: val('#intel-pref-template'), tone: val('#intel-pref-tone'), agentRoles,
      };
      const scopeEl = form.querySelector('#intel-pref-scope');
      const scope = scopeEl ? scopeEl.value : 'user';
      const fields = { scope, preferences: payload };
      if (scope === 'department') fields.department = val('#intel-pref-department');
      const res = await act(async () => {
        const r = await api('preferences-save', fields);
        state.overview = await api('overview');
        return r;
      }, '偏好已保存');
      if (res) renderAll();
      return;
    }
  });

  try {
    state.overview = await api('overview');
    if (state.tab === 'alerts') await loadAlerts();
    if (state.tab === 'plans') await loadPlans();
    if (state.tab === 'eval') await loadEvalMeta();
    renderAll();
  } catch (error) {
    bodyEl.innerHTML = '<div class="notice block" data-intel-error>' + esc(error.message || String(error)) + '</div>';
  }
};

window.Views = window.Views || {};
window.Views.intel = async function intelView(root) {
  await window.intelCenter(root);
};
