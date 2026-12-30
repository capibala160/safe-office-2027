'use strict';

// 智能体中心页面（v0.87）：智能体广场（16+ 内置 + 自定义/收藏/启停/版本回滚/测试/技能绑定）、
// 协同任务（总控目标拆解、阶段并行、逐步审批、暂停/继续/取消/重试、自我检查、人工反馈）、
// 多智能体讨论与反向验证、长期记忆、主动工作（简报/定时/条件/工作流任务）、工作流编排、学习与评测、端侧智能体。
window.agentCenter = async function agentCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/agent', { action, ...fields });
  const { esc, toast } = window.UI;
  const OA = window.OfficeAgent;
  const params = new URLSearchParams(String(location.hash || '').split('?')[1] || '');
  const TABS = [['plaza', '智能体广场'], ['runs', '协同任务'], ['memory', '长期记忆'], ['proactive', '主动工作'], ['workflows', '工作流编排'], ['learning', '学习与评测']];
  const state = {
    overview: null, tab: TABS.some(([key]) => key === params.get('tab')) ? params.get('tab') : 'plaza', busy: false,
    agents: [], showAgentForm: false, editingAgent: null, selectedAgent: '', agentDetail: null, agentTest: null, lastLearning: null,
    runs: null, run: null, discussion: null, workflows: null, workflowOptions: null,
    memories: null, memoryEditing: null, memoryFilter: { scope: '', includeExpired: false },
    brief: null, schedules: null,
    wfDraft: { name: '', description: '', editingId: '', steps: [] },
    learning: null, evalRun: null, evalHistory: null,
  };

  root.innerHTML = '<div class="collab-page agent-page" data-agent-page>'
    + '<section class="card collab-head center-head"><div class="spread"><div><h1>智能体中心</h1><p class="sub-text">按职责选择智能体，或发起协同任务。高风险与 L4 操作需人工审批。</p></div>'
    + '<div class="btn-row"><button type="button" class="btn ghost small" data-agent-refresh>刷新</button></div></div>'
    + '<p class="collab-stats" data-agent-stats>正在读取…</p>'
    + '<div class="collab-tabs" role="tablist" data-agent-tabs>' + TABS.map(([key, label]) => '<button type="button" class="collab-tab" data-agent-tab="' + key + '">' + label + '</button>').join('') + '</div></section>'
    + '<div data-agent-body></div></div>';
  const page = root.querySelector('[data-agent-page]');
  const statsEl = page.querySelector('[data-agent-stats]');
  const tabsEl = page.querySelector('[data-agent-tabs]');
  const bodyEl = page.querySelector('[data-agent-body]');
  const find = (sel) => page.querySelector(sel);
  const me = () => (state.overview && state.overview.me) || { username: '', role: '', displayName: '', department: '' };
  const agents = () => (state.overview && state.overview.agents) || [];
  const agentMap = () => new Map(agents().map((a) => [a.id, a]));
  const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '');
  const badge = (text, tone) => '<span class="badge ' + (tone || 'muted') + '">' + esc(text) + '</span>';
  const levelTone = (level) => ({ L4: 'danger', L3: 'warn', L2: 'info', L1: 'info', L0: 'muted' }[level] || 'muted');
  const statusTone = (status) => ({ 待确认: 'warn', 待执行: 'warn', 执行中: 'info', 已暂停: 'warn', 等待审批: 'warn', 待审批: 'warn', 已完成: 'pass', 已执行: 'pass', 已跳过: 'muted', 已取消: 'muted', 失败: 'danger', 待审核: 'warn', 已发布: 'pass', 已驳回: 'muted' }[status] || 'muted');
  const resultText = (result) => {
    if (!result) return '';
    if (typeof result === 'string') return result;
    return String(result.text || result.summary || JSON.stringify(result));
  };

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

  const filterAgents = window.Workspace.listFilter('搜索名称、职责或技能', '全部智能体', {
    '我的收藏': row => row.dataset.favorite === 'true',
    '当前可用': row => row.dataset.available === 'true',
    '自定义': row => row.dataset.agentBuiltin === 'false',
  });
  function renderStats() {
    const ov = state.overview;
    if (!ov) return;
    const evalSummary = (state.evalRun && state.evalRun.summary) || (ov.latestEval && ov.latestEval.summary);
    const rate = ov.feedback.rate === null ? '—' : Math.round(ov.feedback.rate * 100) + '%';
    window.Workspace.metrics(statsEl, [
      ['agents', '智能体', ov.counts.agents, `启用 ${ov.counts.enabled} · 收藏 ${ov.counts.favorites}`],
      ['cases', '协同任务', ov.runs.total, `进行中 ${ov.runs.running} · 已完成 ${ov.runs.completed}`],
      ['approvals', '等待审批', ov.runs.waiting, `待审核学习项 ${ov.learning.pending}`],
      ['decisions', '人工采纳率', rate, evalSummary ? `最近评测 ${Math.round(evalSummary.accuracy * 100)}%` : '暂无评测结果'],
    ]);
    tabsEl.querySelector('[data-agent-tab="memory"]').textContent = '长期记忆 ' + ov.memories.visible;
    tabsEl.querySelector('[data-agent-tab="proactive"]').textContent = '主动工作 ' + ov.schedules.enabled;
    tabsEl.querySelector('[data-agent-tab="workflows"]').textContent = '工作流编排 ' + ov.workflows.total;
  }
  function renderTabs() { tabsEl.querySelectorAll('[data-agent-tab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.agentTab === state.tab)); }

  // ---------- 智能体广场 ----------
  function renderAgentForm() {
    if (!state.showAgentForm) return '';
    const editing = state.editingAgent || {};
    const level = editing.level || 'L1';
    const skills = editing.skills || [];
    const roles = editing.allowedRoles || ['员工', '管理员', '审计员'];
    const levels = (state.overview && state.overview.levels) || [];
    const allSkills = (state.overview && state.overview.skills) || [];
    const skillChecks = allSkills.map((s) => `<label class="collab-check"><input type="checkbox" data-agent-skill value="${esc(s.key)}"${skills.includes(s.key) ? ' checked' : ''}> ${esc(s.name)}（${esc(s.levelMin)}）</label>`).join('');
    const roleChecks = ((state.overview && state.overview.allowedRoles) || ['员工', '管理员', '审计员']).map((role) => `<label class="collab-check"><input type="checkbox" data-agent-role value="${esc(role)}"${roles.includes(role) ? ' checked' : ''}> ${esc(role)}</label>`).join('');
    return `<details class="card collab-create" data-agent-form-panel open${state.editingAgent ? ' data-agent-editing="' + esc(editing.id || '') + '"' : ''}><summary>${editing.id ? '编辑自定义智能体：' + esc(editing.name) : '新建自定义智能体'}</summary>`
      + '<form class="collab-form" data-agent-form>'
      + '<div class="agent-form-grid">'
      + `<div><label class="label" for="agent-form-name">名称</label><input class="input" id="agent-form-name" maxlength="30" required value="${esc(editing.name || '')}" placeholder="例如：采购比价助手"></div>`
      + `<div><label class="label" for="agent-form-emoji">图标（emoji）</label><input class="input" id="agent-form-emoji" maxlength="4" value="${esc(editing.emoji || '🤖')}"></div>`
      + `<div><label class="label" for="agent-form-role">角色</label><input class="input" id="agent-form-role" maxlength="20" required value="${esc(editing.role || '')}" placeholder="如：采购"></div>`
      + `<div><label class="label" for="agent-form-level">自主权限等级</label><select class="select" id="agent-form-level">${levels.map((l) => `<option value="${esc(l.id)}"${l.id === level ? ' selected' : ''}>${esc(l.id)} ${esc(l.name)} — ${esc(l.desc)}</option>`).join('')}</select></div>`
      + `<div><label class="label" for="agent-form-priority">优先级</label><select class="select" id="agent-form-priority">${['P0', 'P1', 'P2'].map((p) => `<option value="${p}"${(editing.priority || 'P1') === p ? ' selected' : ''}>${p}</option>`).join('')}</select></div>`
      + `<div><label class="label" for="agent-form-model">运行模型</label><select class="select" id="agent-form-model">${((state.overview && state.overview.models) || ['本地规则引擎']).map((m) => `<option value="${esc(m)}"${(editing.model || '本地规则引擎') === m ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></div>`
      + '</div>'
      + `<label class="label" for="agent-form-duty">职责</label><input class="input" id="agent-form-duty" maxlength="200" required value="${esc(editing.duty || '')}" placeholder="说明该智能体负责什么">`
      + `<label class="label" for="agent-form-prompt">提示词 / 工作规则</label><textarea class="input" id="agent-form-prompt" rows="3" maxlength="1000" required placeholder="描述工作边界：只读分析 / 生成草稿 / 不自动外发 / 需人工确认等">${esc(editing.prompt || '')}</textarea>`
      + `<label class="label" for="agent-form-scope">知识/数据范围说明</label><input class="input" id="agent-form-scope" maxlength="200" value="${esc(editing.knowledgeScope || '按当前账号权限访问文档/制度/会议/决策/整改/监控/任务')}">`
      + `<div><span class="label">绑定技能（工具/知识库/业务接口，技能等级不得高于智能体等级）</span><div class="agent-checklist">${skillChecks}</div></div>`
      + `<div><span class="label">允许使用的岗位角色</span><div class="agent-checklist">${roleChecks}</div></div>`
      + `<label class="label" for="agent-form-note">版本说明（可选）</label><input class="input" id="agent-form-note" maxlength="120" placeholder="例如：补充比价技能 / 限制岗位">`
      + `<div class="btn-row"><button type="submit" class="btn" id="agent-save-submit">${editing.id ? '保存并发布新版本' : '创建并发布'}</button><button type="button" class="btn ghost small" data-agent-form-cancel>取消</button></div>`
      + '</form></details>';
  }

  function renderPlazaHtml() {
    const ov = state.overview;
    const list = state.agents.length ? state.agents : agents();
    const levels = ov.levels.map((l) => {
      const count = ov.skills.filter((s) => s.levelMin === l.id).length;
      return `<div class="agent-level-row" data-agent-level="${esc(l.id)}">${badge(l.id, levelTone(l.id))}<strong>${esc(l.name)}</strong><span class="sub-text">${esc(l.desc)}</span><span class="sub-text">技能 ${count} 个</span></div>`;
    }).join('');
    const cards = list.map((a) => {
      const selected = state.selectedAgent === a.id;
      const canManage = me().role === '管理员' || (!a.builtin && a.createdBy === me().username);
      return `<article class="agent-card${a.enabled ? '' : ' disabled'}${selected ? ' selected' : ''}" data-agent-card data-agent-id="${esc(a.id)}" data-agent-builtin="${a.builtin ? 'true' : 'false'}" data-agent-enabled="${a.enabled ? 'true' : 'false'}" data-favorite="${Boolean(a.favorite)}" data-available="${Boolean(a.canUse && a.enabled)}">`
        + `<div class="agent-card-head"><div><span class="agent-emoji">${esc(a.emoji || '🤖')}</span><div><div class="agent-name">${esc(a.name)}</div><div class="sub-text">${esc([...new Set([a.role, a.category])].join(' · '))} · ${esc(a.priority)} · v${a.version}${a.builtin ? ' · 内置' : ' · 自定义'}</div></div></div>`
        + `<div class="collab-item-meta">${badge(a.level, levelTone(a.level))}${a.enabled ? badge('启用', 'pass') : badge('停用', 'muted')}</div></div>`
        + `<p class="agent-duty">${esc(a.duty)}</p><small class="agent-engine">${esc(a.model)} · ${a.enabled && a.canUse ? '可调用' : '当前不可调用'}</small>`
        + `<div class="agent-skills">${a.skillDetails.map((s) => `<span class="agent-chip" title="${esc(s.desc)}">${esc(s.name)} · ${esc(s.levelMin)}</span>`).join('')}</div>`
        + `<div class="collab-item-meta"><span class="sub-text">可用岗位：${esc(a.allowedRoles.join('、'))}</span>${a.favorite ? badge('★ 已收藏', 'warn') : ''}${a.canUse ? '' : badge('当前岗位不可用', 'muted')}</div>`
        + `<div class="btn-row"><button type="button" class="btn ghost small" data-agent-favorite="${esc(a.id)}">${a.favorite ? '★ 取消收藏' : '☆ 收藏'}</button>`
        + `<button type="button" class="btn ghost small" data-agent-test-open="${esc(a.id)}">测试</button>`
        + (canManage ? `<button type="button" class="btn ghost small" data-agent-toggle="${esc(a.id)}">${a.enabled ? '停用' : '启用'}</button>` : '')
        + (!a.builtin ? `<button type="button" class="btn ghost small" data-agent-edit="${esc(a.id)}">编辑</button>` : '')
        + `<button type="button" class="btn ghost small" data-agent-detail="${esc(a.id)}">版本/详情</button></div></article>`;
    }).join('');
    const detail = state.agentDetail ? `<section class="card collab-section" data-agent-detail-panel data-agent-detail-id="${esc(state.agentDetail.id)}"><div class="spread"><h3>${esc(state.agentDetail.emoji)} ${esc(state.agentDetail.name)} · 版本历史</h3><button type="button" class="btn ghost small" data-agent-detail-close>关闭</button></div>`
      + `<p class="sub-text">当前 v${state.agentDetail.version} · ${esc(state.agentDetail.level)} ${esc(state.agentDetail.levelName)} · 技能：${esc(state.agentDetail.skills.join('、'))}</p>`
      + (state.agentDetail.versions || []).map((v) => `<div class="agent-version" data-agent-version="${v.version}"><span>v${v.version} · ${esc(v.note || '')} · ${esc(v.createdByName || v.createdBy || '')} · ${esc(fmtTime(v.created))}</span>`
        + (!state.agentDetail.builtin && state.agentDetail.version !== v.version ? `<button type="button" class="btn ghost small" data-agent-rollback="${esc(state.agentDetail.id)}:${v.version}">回滚到此版本</button>` : '') + '</div>').join('')
      + '</section>' : '';
    const testResult = state.agentTest ? `<section class="card collab-section" data-agent-test-result data-test-agent="${esc(state.agentTest.agent.id)}"><div class="spread"><h3>${esc(state.agentTest.agent.emoji)} ${esc(state.agentTest.agent.name)} · 测试结果</h3><span class="sub-text">只读试运行 · 目标：${esc(state.agentTest.goal)}</span></div><p class="sub-text">${esc(state.agentTest.note || '')}</p>`
      + state.agentTest.results.map((r) => `<div class="agent-test-result" data-agent-test-skill="${esc(r.skill)}" data-test-status="${esc(r.status)}"><div class="collab-item-meta">${badge(r.status, statusTone(r.status))}${badge(r.skill, 'muted')}<span class="sub-text">${r.durationMs}ms · 约 ${r.tokens} tokens</span></div><p>${esc(r.summary || '')}</p>${r.text ? `<pre>${esc(String(r.text).slice(0, 800))}</pre>` : ''}</div>`).join('') + '</section>' : '';
    return `<div class="collab-layout"><aside class="collab-side">`
      + `<section class="card collab-section"><div class="spread"><h3>智能体广场</h3><button type="button" class="btn small" data-agent-new>新建自定义智能体</button></div>`
      + '<label class="label" for="agent-test-goal">智能体测试目标（可选）</label><input class="input" id="agent-test-goal" maxlength="300" placeholder="例如：采购合同预算与报价对比"></section>'
      + `<section class="card collab-section" data-agent-levels><h3>自主权限分级 L0–L4</h3>${levels}<p class="sub-text">涉及资金、重大决策、正式签章、敏感数据外发的 L4 操作保留独立审批与必要的 WS63 硬件确认，智能体不会自动外发。</p></section>`
      + `<section class="card collab-section" data-agent-events-mini><h3>端侧智能体（OpenHarmony × WS63）</h3><div class="collab-list">${ov.edgeAgents.map((e) => `<div class="agent-edge-card" data-edge-agent="${esc(e.id)}"><strong>${esc(e.emoji)} ${esc(e.name)}</strong><div class="sub-text">${esc(e.scope)}</div><div class="sub-text">复用：${esc(e.modules)}</div><div class="sub-text">${esc(e.hardware)} · ${esc(e.note)}</div></div>`).join('')}</div></section>`
      + '</aside><section class="collab-main">' + renderAgentForm() + detail + testResult
      + (cards ? `<div class="agent-grid" data-agent-grid>${cards}</div>` : '<div class="empty">暂无可查看的智能体。</div>') + '</section></div>';
  }

  // ---------- 协同任务 ----------
  function renderDiscussionHtml() {
    const d = state.discussion;
    if (!d) return '';
    const opinions = d.opinions.map((o) => `<div class="agent-discussion-opinion" data-discussion-opinion data-agent-id="${esc(o.agentId)}" data-opinion-status="${esc(o.verification.status)}"><strong>${esc(o.id)}</strong>`
      + `<div class="collab-item-meta">${badge(o.agentName, 'info')}${badge(o.risk, levelTone(o.risk))}${badge('反向核验：' + o.verification.status, o.verification.status === '待核实' ? 'danger' : o.verification.status === '已缓解' ? 'warn' : 'pass')}${o.verification.mitigated ? badge('存在缓解性材料', 'warn') : ''}</div>`
      + `<p>${esc(o.claim)}</p>${o.quote ? `<div class="intel-quote">原文：${esc(o.quote)}${o.line ? '（第 ' + o.line + ' 行）' : ''}</div>` : ''}<p class="sub-text">建议：${esc(o.suggestion)}${o.verification.notes && o.verification.notes.length ? ' · 核验：' + esc(o.verification.notes.join('；')) : ''}</p></div>`).join('');
    return `<section class="card collab-section" data-discussion-result data-discussion-subject="${esc(d.subject)}"><div class="spread"><h3>多智能体讨论：${esc(d.subject)}</h3>${badge('本地规则推理', 'muted')}</div>`
      + (d.document ? `<p class="sub-text">讨论对象：<a href="${esc(d.document.link)}">${esc(d.document.title)}</a></p>` : '')
      + `<div class="collab-findings">${opinions}</div>`
      + (d.consensus ? `<div class="run-journal" data-model-consensus><strong>${esc(d.consensus.status)}</strong>
        ${d.consensus.votes.map(v => `<p>${esc(v.model)} · ${esc(v.choice)} · 依据 ${esc(v.ids.join('、'))}</p>`).join('')}</div>` : '')
      + `<div class="intel-context-box" data-redteam><h4>🧪 反向审查智能体</h4><p>${esc(d.redteam.summary)}</p></div>`
      + `<div class="collab-decision" data-discussion-synthesis><strong>综合建议（本地规则）：${esc(d.synthesis.recommendation)}</strong><p class="sub-text">证据支持度 ${d.synthesis.confidence}% · ${esc(d.synthesis.summary)}</p><ul>${d.synthesis.conditions.map((c) => `<li>${esc(c)}</li>`).join('') || '<li>无附加条件</li>'}</ul></div></section>`;
  }

  function renderRunDetailHtml(run) {
    if (!run) return '<div class="card empty">选择左侧任务查看详情，或在上方输入目标创建新任务。总控智能体将按业务模板拆解步骤、分配专业智能体并阶段并行执行；高风险与 L4 步骤会暂停等待单独审批。</div>';
    const amap = agentMap();
    const steps = run.steps.map((step) => {
      const agent = amap.get(step.agentId) || { emoji: '🤖', name: step.agentId };
      const result = step.result || {};
      let controls = '';
      if (step.status === '待审批') {
        controls += (step.confirmRequired ? `<label class="collab-check"><input type="checkbox" data-step-confirm="${esc(step.id)}"> 我已知悉该步骤为 L4/高风险操作并二次确认</label>` : '')
          + `<button type="button" class="btn small" data-run-approve="${esc(step.id)}">批准执行</button>`;
      }
      if (['待执行', '待审批', '失败'].includes(step.status) && !['已完成', '已取消'].includes(run.status)) controls += `<button type="button" class="btn ghost small" data-run-skip="${esc(step.id)}">跳过</button>`;
      if (step.status === '失败' && !['已完成', '已取消'].includes(run.status)) controls += `<button type="button" class="btn small" data-run-retry="${esc(step.id)}">重试步骤</button>`;
      const review = result.consultation;
      const handoff = review ? `<div class="run-journal"><strong>前序会审 · ${esc(review.recommendation)}</strong>
        <p>共 ${review.opinionCount} 条意见，需人工确认</p>${review.unresolved.map(item => `<p>${esc(item)}</p>`).join('')}</div>` : '';
      const resultOut = result.summary || result.text || step.error ? `<p class="sub-text">${esc(result.summary || step.error || '')}</p>${handoff}<details><summary>查看结果${result.truncated ? '（节选）' : ''}</summary><pre data-step-result>${esc(resultText(result))}</pre></details>` : '';
      return `<article class="agent-run-step" data-run-step data-step-id="${esc(step.id)}" data-step-seq="${step.seq}" data-step-status="${esc(step.status)}" data-step-agent="${esc(step.agentId)}" data-step-skill="${esc(step.skill)}">`
        + `<div class="spread"><strong>${step.seq}. ${esc(step.title)}</strong><div class="collab-item-meta">${badge(agent.emoji + ' ' + agent.name, 'info')}${badge(step.stage, 'muted')}${badge('L ' + step.levelRequired, levelTone(step.levelRequired))}${badge('风险 ' + step.risk, levelTone(step.risk === '高' ? 'L4' : step.risk === '中' ? 'L3' : 'L0'))}${step.requiresApproval ? badge('需审批', 'warn') : ''}${badge(step.status, statusTone(step.status))}</div></div>`
        + `<p class="sub-text">${esc(step.description)} · 技能 ${esc(step.skill)}${step.approvedBy ? ' · 审批人 ' + esc(step.approvedBy) : ''}${step.durationMs ? ' · ' + step.durationMs + 'ms' : ''}${step.tokens ? ' · 约 ' + step.tokens + ' tokens' : ''}</p>`
        + (controls ? `<div class="btn-row">${controls}</div>` : '') + resultOut + '</article>';
    }).join('');
    const sc = run.selfCheck && Array.isArray(run.selfCheck.checks) ? `<section class="collab-section" data-selfcheck data-selfcheck-passed="${run.selfCheck.passed ? 'true' : 'false'}"><h3>智能体自我检查 ${badge(run.selfCheck.passed ? '通过' : '需复核', run.selfCheck.passed ? 'pass' : 'warn')} <span class="sub-text">得分 ${run.selfCheck.score}</span></h3><div class="collab-findings">`
      + run.selfCheck.checks.map((c) => `<div class="agent-test-result" data-selfcheck-check data-check-key="${esc(c.key)}" data-check-pass="${c.pass ? 'true' : 'false'}"><div class="collab-item-meta">${badge(c.pass ? '通过' : '未通过', c.pass ? 'pass' : (c.critical ? 'danger' : 'warn'))}<strong>${esc(c.label)}</strong></div><p class="sub-text">${esc(c.detail || '')}</p></div>`).join('') + '</div></section>' : '';
    const feedback = run.status === '已完成' ? `<section class="collab-section" data-run-feedback-box><h3>结果复核与人工反馈</h3><p class="sub-text">反馈将进入学习闭环：驳回/修改会生成待审核优化建议，管理员审核且回归评测通过后才会发布为已审核经验；不会自动修改企业制度、核心权限与审批规则。</p>`
      + '<div class="collab-inline"><input class="input" data-run-feedback-reason maxlength="200" placeholder="反馈理由/修改原因（可选）">'
      + '<button type="button" class="btn small" data-run-feedback="adopted">采纳</button><button type="button" class="btn ghost small" data-run-feedback="modified">修改后采纳</button><button type="button" class="btn ghost small" data-run-feedback="rejected">驳回</button></div>'
      + (state.lastLearning ? `<p class="sub-text" data-learning-created>已生成待审核学习建议：${esc(state.lastLearning.title)}（${esc(state.lastLearning.status)}）</p>` : '')
      + '</section>' : '';
    const actions = [];
    if (['待确认', '执行中', '等待审批'].includes(run.status)) actions.push('<button type="button" class="btn" data-run-execute>执行 / 继续执行</button>');
    if (['待确认', '执行中'].includes(run.status)) actions.push('<button type="button" class="btn ghost small" data-run-pause>暂停</button>');
    if (run.status === '已暂停') { actions.push('<button type="button" class="btn" data-run-resume>继续任务</button>'); actions.push('<button type="button" class="btn ghost small" data-run-execute>恢复并执行</button>'); }
    if (!['已完成', '已取消'].includes(run.status)) actions.push('<button type="button" class="btn ghost small" data-run-cancel>取消任务</button>');
    actions.push('<button type="button" class="btn ghost small" data-run-selfcheck>运行自我检查</button>');
    const m = run.metrics || {};
    return `<section class="card collab-section" data-run-detail data-run-id="${esc(run.id)}" data-run-status="${esc(run.status)}"><div class="spread"><div><h3>${esc(run.goal)}</h3><p class="sub-text">模板：${esc(run.template)}${run.workflowId ? ' · 工作流任务' : ''} · 状态 ${badge(run.status, statusTone(run.status))} · 进度 ${m.done || 0}/${m.total || 0}（${m.progress || 0}%） · 调用 ${run.calls} 次 · 耗时 ${run.durationMs}ms · 约 ${run.tokens} tokens</p></div></div>`
      + `<div class="btn-row" data-run-actions>${actions.join('')}</div><div data-crew></div>`
      + (run.workflowId ? `<details class="run-journal" data-workflow-replay>
          <summary>工作流回放 · ${run.steps.length} 步</summary>
          <div class="wf-map">${run.steps.map((step, index) => `<div class="wf-stage">
            <small>${esc(step.stage)}</small>
            <button type="button" data-replay-step="${index}"><strong>${step.seq}. ${esc(step.title)}</strong>
              ${badge(step.status, statusTone(step.status))}</button></div>`).join('<span class="wf-link">→</span>')}</div>
          <div data-replay-result>选择节点查看保存的执行记录。</div></details>` : '')
      + (run.project ? `<p class="sub-text">项目记忆 · ${esc(run.project)}</p>` : '')
      + (run.deliveries || []).map(item => `<p class="sub-text">${item.skill === 'draft.generate' ? '写作草稿已保存' : '会议草稿已创建'} · ${esc(fmtTime(item.created))}</p>`).join('')
      + `<details class="run-journal" data-journal><summary>任务跟进记录 · ${run.notes?.length || 0}</summary>
        ${run.createdBy === me().username ? `<form class="collab-inline" data-run-note>
          <input class="input" maxlength="500" required aria-label="跟进记录" placeholder="记录待核实事项或下一步">
          <button class="btn small">保存记录</button></form>
          <p class="sub-text">任务可见人员可查阅。后续写作、审查和决策步骤会参考最近三条记录的前 100 字。</p>` : ''}
        ${(run.notes || []).map(note => `<p><small>${esc(note.actor)} · ${esc(new Date(note.created).toLocaleString())}</small><br>${esc(note.content)}</p>`).join('')}
        </details>`
      + (run.memories && run.memories.length ? `<p class="sub-text" data-run-memories>本次任务召回授权记忆：${esc(run.memories.map((m2) => '[' + (m2.scopeLabel || m2.scope) + '] ' + m2.title).join('；'))}</p>` : '')
      + `<div class="collab-list">${steps}</div>` + sc + feedback + '</section>';
  }

  function renderRunsHtml() {
    const runs = state.runs || [];
    const options = (state.workflowOptions || state.workflows || []).map((w) => `<option value="${esc(w.id)}">${esc(w.name)}（v${w.version}）</option>`).join('');
    const list = runs.length ? runs.map((r) => `<button type="button" class="agent-run-card${state.run && state.run.id === r.id ? ' active' : ''}" data-run-open="${esc(r.id)}"><span class="spread"><strong>${esc(r.goal)}</strong>${badge(r.status, statusTone(r.status))}</span><span class="sub-text">${esc(r.template)}${r.workflowId ? ' · 工作流' : ''} · ${r.metrics.done}/${r.metrics.total} 步 · ${fmtTime(r.created)}</span></button>`).join('') : '<div class="empty">暂无协同任务。</div>';
    return `<section class="card collab-section"><h3>总控智能体 · 目标拆解与协同调度</h3>`
      + '<form class="collab-inline" data-run-form><input class="input" id="agent-run-goal" maxlength="300" placeholder="例如：帮我准备下周的采购项目评审会议 / 审查采购合同风险" required>'
      + `<select class="select" id="agent-run-workflow" aria-label="规划方式"><option value="">本地业务模板</option>
        <option value="model" ${state.overview.planning?.available ? '' : 'disabled'}>模型自主规划${state.overview.planning?.available ? '' : '（未配置）'}</option>${options}</select>
        <button type="submit" class="btn" id="agent-run-create">创建协同任务</button></form>
        <p class="sub-text" data-planning-hint hidden>任务目标将发送至配置的模型。请仅输入可公开的目标，核对工具清单后再执行。</p>`
      + '<div class="intel-samples"><span class="sub-text">示例：</span>' + ['帮我准备下周的采购项目评审会议', '审查采购合同风险', '整理本周整改闭环情况', '汇总会议决议落实'].map((g) => `<button type="button" class="collab-chip" data-run-sample="${esc(g)}">${esc(g)}</button>`).join('') + '</div>'
      + '<p class="sub-text">任务创建后为「待确认」，点击「执行」按阶段并行调度专业智能体；遇到高风险或 L4 步骤会暂停等待单独审批；支持暂停/继续/取消/失败重试与断点恢复。</p></section>'
      + `<section class="card collab-section"><h3>多智能体讨论与反向验证</h3><form class="collab-inline" data-discussion-form><input class="input" id="agent-discussion-subject" maxlength="200" placeholder="例如：审查采购合同风险" required>
        <label class="collab-check"><input type="checkbox" id="agent-dual" ${state.overview.planning?.dual ? '' : 'disabled'}>双模型复核${state.overview.planning?.dual ? '' : '（需配置两个模型）'}</label>
        <button type="submit" class="btn" id="agent-discussion-submit">发起协同讨论</button></form><p class="sub-text">本地核验原文与引用。双模型分别依据意见编号、专业角色、风险等级和核验状态提出建议，分歧交人工裁决。</p></section>`
      + renderDiscussionHtml()
      + `<div class="collab-layout"><aside class="collab-side"><section class="collab-section"><h3>任务列表</h3><div class="collab-list" data-run-list>${list}</div></section></aside><section class="collab-main">${renderRunDetailHtml(state.run)}</section></div>`;
  }

  // ---------- 长期记忆 ----------
  function renderMemoryForm() {
    const e = state.memoryEditing || {};
    const scopes = (state.overview && state.overview.memoryScopes) || [];
    const cats = (state.overview && state.overview.memoryCategories) || [];
    return `<form class="collab-form" data-memory-form>`
      + (e.id ? `<input type="hidden" data-memory-edit-id value="${esc(e.id)}">` : '')
      + `<div class="agent-form-grid"><div><label class="label" for="memory-scope">记忆作用域</label><select class="select" id="memory-scope">${scopes.map(([key, label]) => `<option value="${key}"${(e.scope || 'personal') === key ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></div>`
      + `<div><label class="label" for="memory-scope-key">作用域标识（部门名/项目名；个人留空）</label><input class="input" id="memory-scope-key" maxlength="60" value="${esc(e.scopeKey || '')}" placeholder="部门记忆填部门名，如：采购部"></div>`
      + `<div><label class="label" for="memory-category">类别</label><select class="select" id="memory-category">${cats.map((c) => `<option value="${esc(c)}"${(e.category || '其他') === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></div>`
      + `<div><label class="label" for="memory-expires">有效期至（可选）</label><input class="input" id="memory-expires" type="date" value="${esc(e.expiresAt || '')}"></div></div>`
      + `<label class="label" for="memory-title">记忆标题</label><input class="input" id="memory-title" maxlength="80" required value="${esc(e.title || '')}" placeholder="例如：采购合同审查写作偏好">`
      + `<label class="label" for="memory-content">记忆内容</label><textarea class="input" id="memory-content" rows="2" maxlength="2000" required placeholder="智能体在授权范围内可记住的内容">${esc(e.content || '')}</textarea>`
      + `<div class="agent-form-grid"><div><label class="label" for="memory-tags">标签（逗号分隔）</label><input class="input" id="memory-tags" maxlength="200" value="${esc((e.tags || []).join('，'))}"></div>`
      + `<div><label class="label" for="memory-audience">项目可见成员（账号逗号分隔，可选）</label><input class="input" id="memory-audience" maxlength="300" value="${esc((e.audience || []).join(','))}" placeholder="bob,carol"></div></div>`
      + `<div class="btn-row"><button type="submit" class="btn" id="memory-save">${e.id ? '保存修改' : '新增记忆'}</button>${e.id ? '<button type="button" class="btn ghost small" data-memory-cancel>取消编辑</button>' : ''}</div></form>`;
  }

  function renderMemoryCards() {
    const list = state.memories || [];
    const cards = list.length ? list.map((m) => `<article class="agent-memory-card${m.expired ? ' expired' : ''}" data-memory-card data-memory-id="${esc(m.id)}" data-memory-scope="${esc(m.scope)}" data-memory-expired="${m.expired ? 'true' : 'false'}">`
      + `<div class="collab-item-meta">${badge(m.scopeLabel, 'info')}${m.scopeKey ? '<span class="sub-text">' + esc(m.scopeKey) + '</span>' : ''}${badge(m.category, 'muted')}${m.expired ? badge('已过期', 'danger') : ''}${m.audience && m.audience.length ? '<span class="sub-text">可见成员：' + esc(m.audience.join('、')) + '</span>' : ''}</div>`
      + `<strong>${esc(m.title)}</strong><p class="sub-text">${esc(m.content)}</p>`
      + `<div class="collab-item-meta"><span class="sub-text">所有者 ${esc(m.owner)} · 更新 ${esc(fmtTime(m.updated))}${m.expiresAt ? ' · 有效期至 ' + esc(m.expiresAt) : ''}</span>${(m.tags || []).map((t) => `<span class="agent-chip">${esc(t)}</span>`).join('')}</div>`
      + `<div class="btn-row"><button type="button" class="btn ghost small" data-memory-edit="${esc(m.id)}">编辑</button><button type="button" class="btn ghost small" data-memory-delete="${esc(m.id)}">删除</button></div></article>`).join('')
      : '<div class="empty">暂无可见记忆。可新增个人写作偏好、部门流程、项目历史或企业制度记忆。</div>';
    return cards;
  }

  function memorySummary() {
    return (state.memoryMethod || '可见记忆') + ' · ' + (state.memories || []).length + ' 条';
  }

  function renderMemoryHtml() {
    return `<section class="card collab-section" data-memory-panel><h3>智能体长期记忆</h3><p class="sub-text">个人记忆仅本人可见；项目记忆仅创建人与指定成员可见；部门记忆仅本部门成员可见；企业记忆由管理员维护、全员可用；过期记忆默认不参与召回。智能体在授权范围内按检索相关度召回并标注引用。</p>${renderMemoryForm()}</section>`
      + `<section class="card collab-section"><div class="collab-inline"><label class="collab-check">作用域 <select class="select" id="memory-filter-scope"><option value="">全部</option>${((state.overview && state.overview.memoryScopes) || []).map(([key, label]) => `<option value="${key}"${state.memoryFilter.scope === key ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label><label class="collab-check"><input type="checkbox" id="memory-filter-expired"${state.memoryFilter.includeExpired ? ' checked' : ''}> 显示已过期</label></div>`
      + `<form class="collab-inline" data-memory-search><input class="input" type="search" maxlength="80" placeholder="按含义、关键词或标签查找记忆" value="${esc(state.memoryFilter.q || '')}">
        <button class="btn small">检索记忆</button><span class="sub-text" data-memory-summary role="status">${esc(memorySummary())}</span></form>
        <div class="collab-list" data-memory-list>${renderMemoryCards()}</div></section>`;
  }

  // ---------- 主动工作 ----------
  function renderBriefHtml() {
    const b = state.brief;
    if (!b) return '<div class="card empty" data-brief-empty>点击「生成 / 刷新今日简报」，按当前账号权限汇总合同/履约到期、整改、消息、预算、会议冲突与设备异常。</div>';
    return `<section class="card collab-section" data-brief data-brief-date="${esc(b.date)}"><div class="spread"><h3>${esc(b.title || '今日智能办公简报')} · ${esc(b.date)}</h3><span class="sub-text">共 ${b.totalOpen || 0} 项待关注</span></div>`
      + `<pre class="intel-summary" data-brief-text>${esc(b.text || '')}</pre>`
      + `<div class="intel-context-grid">${(b.sections || []).map((s) => `<div class="intel-context-box" data-brief-section="${esc(s.key)}" data-section-count="${s.count}"><h4>${esc(s.title)} ${badge(s.count + ' 项', s.count ? 'warn' : 'muted')}</h4>${s.items.length ? '<ul>' + s.items.slice(0, 5).map((i) => `<li><a href="${esc(i.link || '#')}">${esc(i.text)}</a></li>`).join('') + '</ul>' : '<span class="sub-text">无</span>'}${s.note ? '<div class="sub-text">' + esc(s.note) + '</div>' : ''}</div>`).join('')}</div></section>`;
  }

  function renderProactiveHtml() {
    const schedules = state.schedules || [];
    const kinds = { daily_brief: '今日简报', daily_review: '每日巡检与简报', risk_scan: '风险扫描', workflow: '创建协同任务', workflow_auto: '自动执行工作流' };
    const wfOptions = (state.workflowOptions || state.workflows || []).map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('');
    const rules = ((state.overview && state.overview.conditionRules) || []).map((r) => `<label class="collab-check"><input type="checkbox" data-schedule-rule value="${esc(r)}"> ${esc(r)}</label>`).join('');
    const cards = schedules.length ? schedules.map((s) => `<article class="agent-memory-card" data-schedule-card data-schedule-id="${esc(s.id)}" data-schedule-kind="${esc(s.kind)}" data-schedule-enabled="${s.enabled ? 'true' : 'false'}">`
      + `<div class="spread"><div class="collab-item-meta">${badge(kinds[s.kind] || s.kind, 'info')}${badge(s.trigger === 'daily' ? '定时 ' + s.time : s.trigger === 'condition' ? '条件触发' : '事件触发', 'muted')}${s.enabled ? badge('启用', 'pass') : badge('停用', 'muted')}${s.lastStatus ? badge('最近：' + s.lastStatus, s.lastStatus === '成功' ? 'pass' : 'danger') : ''}</div><span class="sub-text">${esc(s.ownerName || s.owner)}</span></div>`
      + `<strong>${esc(s.name)}</strong><p class="sub-text">${esc(s.lastSummary || '尚未执行')}${s.lastRunAt ? ' · ' + esc(fmtTime(s.lastRunAt)) : ''}${s.condition.length ? ' · 条件：' + esc(s.condition.join('、')) : ''}${s.goal ? ' · 目标：' + esc(s.goal) : ''}</p>`
      + `<div class="btn-row"><button type="button" class="btn small" data-schedule-run="${esc(s.id)}">立即运行</button><button type="button" class="btn ghost small" data-schedule-toggle="${esc(s.id)}">${s.enabled ? '停用' : '启用'}</button><button type="button" class="btn ghost small" data-schedule-delete="${esc(s.id)}">删除</button></div></article>`).join('') : '<div class="empty">暂无自主任务。</div>';
    return `<section class="card collab-section"><div class="spread"><div><h3>主动工作 · 每日智能办公简报</h3><p class="sub-text">每天自动/手动生成个人简报：合同与履约到期、整改逾期、未读通知/消息/审批、预算风险、会议时间冲突、设备与监控异常。未配置 IMAP 时不读取个人邮箱。</p></div><button type="button" class="btn" data-brief-load>生成 / 刷新今日简报</button></div></section>`
      + renderBriefHtml()
      + `<details class="card collab-create" data-schedule-form-panel><summary>新建自主任务（定时 / 条件 / 事件触发）</summary><form class="collab-form" data-schedule-form>`
      + `<div class="agent-form-grid"><div><label class="label" for="schedule-name">任务名称</label><input class="input" id="schedule-name" maxlength="60" required placeholder="例如：每日简报 / 预算超支巡检"></div>`
      + `<div><label class="label" for="schedule-kind">执行类型</label><select class="select" id="schedule-kind"><option value="daily_brief">生成今日简报</option><option value="daily_review">每日风险巡检与简报</option><option value="risk_scan">主动风险扫描（写入提醒）</option><option value="workflow">按工作流创建协同任务</option><option value="workflow_auto">自动执行本人工作流，遇审批暂停</option></select></div>`
      + `<div><label class="label" for="schedule-trigger">触发方式</label><select class="select" id="schedule-trigger"><option value="daily">每日定时</option><option value="condition">条件触发</option><option value="event">事件触发</option></select></div>`
      + `<div><label class="label" for="schedule-time">时间（HH:MM，CST）</label><input class="input" id="schedule-time" value="08:30" maxlength="5"></div></div>`
      + `<div><span class="label">条件/事件规则（条件/事件触发时选择）</span><div class="agent-checklist">${rules}</div></div>`
      + `<div class="agent-form-grid"><div><label class="label" for="schedule-goal">目标（留空使用工作流名称）</label><input class="input" id="schedule-goal" maxlength="300" placeholder="例如：每日业务摘要草稿"></div>`
      + `<div><label class="label" for="schedule-workflow">工作流（工作流类型必填）</label><select class="select" id="schedule-workflow"><option value="">（不选择）</option>${wfOptions}</select></div></div>`
      + '<div class="btn-row"><button type="submit" class="btn" id="schedule-save">保存自主任务</button></div></form></details>'
      + `<section class="collab-section"><h3>自主任务列表</h3><div class="collab-list" data-schedule-list>${cards}</div></section>`;
  }

  // ---------- 工作流编排 ----------
  function stageName(step, index) {
    return step.stage?.trim() || '阶段 ' + (index + 1);
  }

  function workflowMap() {
    const groups = [];
    const directory = agentMap();
    state.wfDraft.steps.forEach((step, index) => {
      const stage = stageName(step, index);
      if (groups.at(-1)?.stage !== stage) groups.push({ stage, nodes: [] });
      const skill = OA.SKILL_MAP[step.skill];
      const approval = skill?.levelMin === 'L4' ? '审批与二次确认' : (step.risk || skill?.risk) === '高' ? '需审批' : '';
      groups.at(-1).nodes.push(`<button type="button" data-wf-jump="${index}" draggable="true">
        <strong>${index + 1}. ${esc(directory.get(step.agentId)?.name || step.agentId)}</strong>
        <span>${esc(skill?.name || step.skill)}</span>${approval ? badge(approval, 'warn') : ''}</button>`);
    });
    return groups.map(group => `<div class="wf-stage"><small>${esc(group.stage)}${group.nodes.length > 1 ? ' · 同阶段' : ''}</small>${group.nodes.join('')}</div>`)
      .join('<span class="wf-link" aria-hidden="true">→</span>');
  }

  function moveStep(from, to) {
    const steps = state.wfDraft.steps;
    if (!steps[from] || !steps[to] || from === to) return;
    const [step] = steps.splice(from, 1);
    steps.splice(to, 0, step);
    renderBody();
    find(`[data-wf-jump="${to}"]`)?.focus();
  }

  let draggedNode = null;
  page.addEventListener('dragstart', event => {
    const node = event.target.closest('[data-wf-jump]');
    if (!node) return;
    draggedNode = node;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', node.textContent);
  });
  page.addEventListener('dragover', event => {
    if (draggedNode?.isConnected && event.target.closest('[data-wf-jump]')) event.preventDefault();
  });
  page.addEventListener('drop', event => {
    const target = event.target.closest('[data-wf-jump]');
    if (!draggedNode?.isConnected || !target) return;
    event.preventDefault();
    moveStep(Number(draggedNode.dataset.wfJump), Number(target.dataset.wfJump));
    draggedNode = null;
  });
  page.addEventListener('dragend', () => { draggedNode = null; });

  function renderWorkflowEditor() {
    const draft = state.wfDraft;
    const amap = agentMap();
    const palette = agents().filter(a => a.enabled && a.canUse && a.skills.length).map((a) => `<button type="button" class="agent-chip" data-wf-add="${esc(a.id)}" title="${esc(a.duty)}"${draft.steps.length >= 12 ? ' disabled' : ''}>${esc(a.emoji)} ${esc(a.name)}</button>`).join('');
    const stepHtml = draft.steps.map((step, index) => {
      const agent = amap.get(step.agentId) || { emoji: '🤖', name: step.agentId, skills: [] };
      const skillOptions = (agent.skills || []).map((s) => `<option value="${esc(s)}"${s === step.skill ? ' selected' : ''}>${esc((OA.SKILL_MAP[s] && OA.SKILL_MAP[s].name) || s)}（${esc((OA.SKILL_MAP[s] && OA.SKILL_MAP[s].levelMin) || '')}）</option>`).join('');
      return `<div class="agent-wf-step" data-wf-step data-index="${index}"><div class="spread"><div class="collab-item-meta">${badge('步骤 ' + (index + 1), 'muted')}<strong>${esc(agent.emoji)} ${esc(agent.name)}</strong></div><div class="btn-row"><button type="button" class="btn ghost small" data-wf-up="${index}"${index === 0 ? ' disabled' : ''}>↑</button><button type="button" class="btn ghost small" data-wf-down="${index}"${index === draft.steps.length - 1 ? ' disabled' : ''}>↓</button><button type="button" class="btn ghost small" data-wf-remove="${index}">移除</button></div></div>`
        + `<label class="label">步骤标题<input class="input" data-wf-title value="${esc(step.title || '')}" maxlength="120"></label>`
        + `<label class="label">调用技能<select class="select" data-wf-skill>${agent.skills.includes(step.skill) ? '' : '<option value="" selected disabled>原技能不可用，请重新选择</option>'}${skillOptions}</select></label>`
        + `<label class="label">执行阶段<input class="input" data-wf-stage maxlength="30" value="${esc(step.stage || '')}" placeholder="阶段 ${index + 1}"></label></div>`;
    });
    const canvas = stepHtml.length ? stepHtml.join('<div class="agent-wf-arrow">↓</div>') : '<div class="empty" data-wf-empty>点击左侧智能体加入流程步骤，形成可视化协同链路。</div>';
    return `<section class="card collab-section" data-workflow-editor><div class="spread"><h3>${draft.editingId ? '编辑工作流' : '可视化工作流编排'}</h3>${draft.editingId ? '<button type="button" class="btn ghost small" data-wf-cancel>取消编辑</button>' : ''}</div>`
      + `<div class="agent-form-grid"><div><label class="label" for="workflow-name">工作流名称</label><input class="input" id="workflow-name" maxlength="60" value="${esc(draft.name)}" placeholder="例如：采购合同会审流程"></div>`
      + `<div><label class="label" for="workflow-desc">说明</label><input class="input" id="workflow-desc" maxlength="300" value="${esc(draft.description)}" placeholder="流程用途与边界说明"></div></div>`
      + `<div class="spread"><strong>执行顺序 · ${draft.steps.length} / 12</strong><span class="sub-text">拖动节点排序，点击定位。相邻步骤填写相同阶段名可同阶段调度。</span></div>
        <div class="wf-map" data-wf-map>${workflowMap()}</div>
        <div class="agent-wf-layout"><div><span class="label">点击添加智能体</span><div class="agent-wf-palette" data-wf-palette>${palette || '<span class="sub-text">暂无可用智能体</span>'}</div></div>`
      + `<div><span class="label">步骤配置</span><div class="collab-list" data-wf-canvas>${canvas}</div></div></div>`
      + '<div class="btn-row mt8"><button type="button" class="btn ghost" id="workflow-check">检查流程</button><button type="button" class="btn" id="workflow-save">保存工作流</button></div><div data-workflow-check role="status"></div>'
      + '<p class="sub-text">编排仅组合已启用智能体与其已绑定技能；L4 技能步骤自动标记为需审批+二次确认；保存后可一键发起工作流任务。</p></section>';
  }

  function renderWorkflowsHtml() {
    const list = state.workflows || [];
    const cards = list.length ? list.map((w) => `<article class="agent-memory-card" data-workflow-card data-workflow-id="${esc(w.id)}"><div class="spread"><div><strong>${esc(w.name)}</strong> <span class="sub-text">v${w.version}${w.enabled ? '' : ' · 已停用'}</span></div><span class="sub-text">${esc(w.createdByName || w.createdBy)}</span></div>`
      + `<p class="sub-text">${esc(w.description || '')}</p><div class="agent-skills">${w.steps.map((s, i) => `<span class="agent-chip">${i + 1}. ${esc(s.agentEmoji)} ${esc(s.agentName)} · ${esc(s.skillName)}${s.requiresApproval ? ' · 需审批' : ''}</span>`).join('')}</div>`
      + `<div class="btn-row"><button type="button" class="btn small" data-workflow-run="${esc(w.id)}">运行工作流</button><button type="button" class="btn ghost small" data-workflow-edit="${esc(w.id)}">编辑</button><button type="button" class="btn ghost small" data-workflow-delete="${esc(w.id)}">删除</button></div></article>`).join('') : '<div class="empty">暂无工作流。可用上方画布点击添加智能体并保存。</div>';
    return renderWorkflowEditor() + `<section class="collab-section"><h3>已保存工作流</h3><div class="collab-list" data-workflow-list>${cards}</div></section>`;
  }

  // ---------- 学习与评测 ----------
  function renderLearningHtml() {
    const ov = state.overview;
    const fb = ov.feedback || {};
    const ev = state.evalRun;
    const summary = ev ? ev.summary : null;
    const learning = state.learning || [];
    const evalHistory = state.evalHistory || [];
    const kpi = (value, label, attr) => `<div class="agent-kpi"${attr || ''}><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
    const evalBlock = summary ? `<section class="card collab-section" data-agent-eval-result><div class="spread"><h3>本次质量评测结果</h3><span class="sub-text">${esc(fmtTime(ev.generatedAt))} · ${esc(summary.method || '')}</span></div><div class="agent-kpis">`
      + kpi(Math.round(summary.accuracy * 100) + '%', `整题准确率（${summary.passed}/${summary.total}）`, ' data-agent-eval-accuracy')
      + kpi(summary.falsePositives, '误报（FP）', ' data-agent-eval-fp')
      + kpi(summary.falseNegatives, '漏报（FN）', ' data-agent-eval-fn')
      + kpi(summary.citations.rate === null ? '-' : Math.round(summary.citations.rate * 100) + '%', `引用正确率（${summary.citations.correct}/${summary.citations.total}）`, ' data-agent-eval-citations')
      + kpi(summary.humanAdoption.rate === null ? '暂无反馈' : Math.round(summary.humanAdoption.rate * 100) + '%', `人工采纳率（${summary.humanAdoption.total} 条）`, ' data-agent-eval-adoption')
      + '</div>'
      + '<div class="table-wrap"><table class="collab-table" data-agent-eval-categories><thead><tr><th>类别</th><th>通过/总数</th><th>准确率</th><th>引用正确</th></tr></thead><tbody>'
      + Object.entries(summary.categories || {}).map(([name, cat]) => `<tr><td>${esc(name)}</td><td>${cat.passed}/${cat.total}</td><td>${Math.round(cat.accuracy * 100)}%</td><td>${cat.citations.rate === null ? '-' : cat.citations.correct + '/' + cat.citations.total}</td></tr>`).join('')
      + '</tbody></table></div>'
      + `<div class="collab-list">${(ev.cases || []).map((c) => `<div class="agent-test-result" data-agent-eval-case="${esc(c.id)}" data-eval-passed="${c.passed ? 'true' : 'false'}"><div class="collab-item-meta">${badge(c.passed ? '通过' : '失败', c.passed ? 'pass' : 'danger')}${badge(c.category, 'muted')}<span>${esc(c.title)}</span></div>${c.errors.length ? `<p class="sub-text">${esc(c.errors.join('；'))}</p>` : ''}</div>`).join('')}</div></section>` : '<div class="card empty" data-agent-eval-empty>尚未运行评测。点击「运行固定样本评测」统计 9 类样本的准确率、误报/漏报、引用正确率与人工采纳率。</div>';
    const history = evalHistory.length ? `<section class="card collab-section"><h3>历史评测记录</h3><div class="table-wrap"><table class="collab-table" data-agent-eval-history><thead><tr><th>时间</th><th>评测人</th><th>通过</th><th>准确率</th><th>引用正确率</th></tr></thead><tbody>${evalHistory.map((r) => `<tr><td>${esc(fmtTime(r.created))}</td><td>${esc(r.actorName || r.actor)}</td><td>${r.summary.passed}/${r.summary.total}</td><td>${Math.round((r.summary.accuracy || 0) * 100)}%</td><td>${r.summary.citations && r.summary.citations.rate !== null ? Math.round(r.summary.citations.rate * 100) + '%' : '-'}</td></tr>`).join('')}</tbody></table></div></section>` : '';
    const isAdmin = me().role === '管理员';
    const learningCards = learning.length ? learning.map((item) => `<article class="agent-memory-card" data-learning-item data-learning-id="${esc(item.id)}" data-learning-status="${esc(item.status)}"><div class="spread"><div class="collab-item-meta">${badge(item.status, statusTone(item.status))}${badge('经验建议', 'muted')}<span class="sub-text">${esc(item.createdByName || item.createdBy)} · ${esc(fmtTime(item.created))}</span></div></div>`
      + `<strong>${esc(item.title)}</strong><p class="sub-text">${esc(item.proposal)}</p>`
      + (item.regression && item.regression.total ? `<p class="sub-text">回归评测：${item.regression.passed}/${item.regression.total} 通过（准确率 ${Math.round((item.regression.accuracy || 0) * 100)}%）</p>` : '')
      + (item.reviewNote ? `<p class="sub-text">审核备注：${esc(item.reviewNote)}${item.reviewedByName ? '（' + esc(item.reviewedByName) + '）' : ''}</p>` : '')
      + (isAdmin && item.status === '待审核' ? `<div class="collab-inline"><input class="input collab-input-sm" data-learning-note maxlength="200" placeholder="审核备注（可选）"><button type="button" class="btn small" data-learning-approve="${esc(item.id)}">审核通过并发布经验</button><button type="button" class="btn ghost small" data-learning-reject="${esc(item.id)}">驳回</button></div>` : '')
      + '</article>').join('') : '<div class="empty">暂无学习建议。任务完成后驳回/修改会生成待审核优化建议。</div>';
    const edges = (ov.edgeAgents || []).map((e) => `<div class="agent-edge-card" data-edge-agent="${esc(e.id)}"><strong>${esc(e.emoji)} ${esc(e.name)}</strong><div class="sub-text">${esc(e.scope)}</div><div class="sub-text">复用：${esc(e.modules)}</div><div class="sub-text">硬件：${esc(e.hardware)} · ${esc(e.note)}</div></div>`).join('');
    return `<section class="card collab-section"><div class="spread"><div><h3>运行监控与质量评测</h3><p class="sub-text">固定合成样本覆盖总控拆解、业务路由、讨论与反向验证、自我检查、长期记忆权限、权限分级、主动简报、持续学习、运行监控；人工采纳率来自真实任务反馈。</p></div><button type="button" class="btn" data-agent-eval-run>运行固定样本评测</button></div>`
      + `<div class="agent-kpis">${kpi(fb.total || 0, '任务人工反馈')}${kpi(fb.rate === null || fb.rate === undefined ? '-' : Math.round(fb.rate * 100) + '%', '人工采纳率')}${kpi(ov.learning.pending, '待审核学习建议')}${kpi(ov.runs.failedSteps || 0, '失败步骤')}</div></section>`
      + `<section class="card collab-section"><h3>学习建议（人工反馈 → 待审核 → 回归评测 → 管理员发布）</h3><p class="sub-text">智能体不会自行修改企业制度、核心权限和审批规则；仅管理员审核通过且回归评测通过后，才会把建议发布为「已审核经验」供后续任务参考。</p><div class="collab-list" data-learning-list>${learningCards}</div></section>`
      + evalBlock + history
      + `<section class="card collab-section"><h3>端侧智能体（OpenHarmony × WS63 协同）</h3><div class="intel-context-grid">${edges}</div></section>`;
  }

  function renderBody() {
    if (state.tab === 'plaza') bodyEl.innerHTML = renderPlazaHtml();
    else if (state.tab === 'runs') bodyEl.innerHTML = renderRunsHtml();
    else if (state.tab === 'memory') bodyEl.innerHTML = renderMemoryHtml();
    else if (state.tab === 'proactive') bodyEl.innerHTML = renderProactiveHtml();
    else if (state.tab === 'workflows') bodyEl.innerHTML = renderWorkflowsHtml();
    else if (state.tab === 'learning') bodyEl.innerHTML = renderLearningHtml();
    const crew = bodyEl.querySelector('[data-crew]');
    if (crew && state.run?.steps.length) {
      window.OfficeUI?.team(crew, state.run.steps, agents(), id => {
        const step = Array.from(bodyEl.querySelectorAll('[data-run-step]')).find(row => row.dataset.stepId === id);
        if (!step) return;
        step.tabIndex = -1;
        step.focus({ preventScroll: true });
        step.scrollIntoView({ block: 'center' });
      });
    }
    filterAgents(bodyEl.querySelector('[data-agent-grid]'));
  }
  function renderAll() { renderTabs(); renderStats(); renderBody(); }

  async function loadWorkflows() {
    const res = await api('workflow-list');
    state.workflows = res.workflows || [];
    state.workflowOptions = state.workflows;
  }
  async function loadRuns() { state.runs = (await api('run-list')).items || []; }
  async function loadMemories() {
    const res = await api('memory-list', { ...state.memoryFilter, semantic: true });
    state.memoryMethod = res.method || '可见记忆';
    state.memories = res.memories || [];
  }
  async function filterMemories() {
    const summary = find('[data-memory-summary]');
    if (state.busy || !summary) return;
    summary.textContent = '检索中…';
    const controls = page.querySelectorAll('[data-memory-search] button, #memory-filter-scope, #memory-filter-expired');
    controls.forEach(control => { control.disabled = true; });
    await act(loadMemories);
    controls.forEach(control => { control.disabled = false; });
    if (!summary.isConnected) return;
    summary.textContent = memorySummary();
    find('[data-memory-list]').innerHTML = renderMemoryCards();
  }
  async function loadSchedules() { state.schedules = (await api('schedule-list')).schedules || []; }
  async function loadLearning() {
    state.learning = (await api('learning-list')).items || [];
    state.evalHistory = (await api('quality-runs')).items || [];
  }
  async function refreshOverview() {
    state.overview = await api('overview');
    state.agents = state.overview.agents || [];
  }

  async function switchTab(tab) {
    if (!TABS.some(([key]) => key === tab)) return;
    state.tab = tab;
    await act(async () => {
      if (tab === 'plaza') await refreshOverview();
      if (tab === 'runs') { await refreshOverview(); await Promise.all([loadRuns(), loadWorkflows()]); }
      if (tab === 'memory') { await refreshOverview(); await loadMemories(); }
      if (tab === 'proactive') { await refreshOverview(); await loadWorkflows(); await loadSchedules(); if (state.brief === null && state.overview.hasBriefToday) state.brief = (await api('brief')).brief; }
      if (tab === 'workflows') { await refreshOverview(); await loadWorkflows(); }
      if (tab === 'learning') { await refreshOverview(); await loadLearning(); }
    });
    renderAll();
  }

  // ---------- 事件 ----------
  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const tab = attr('data-agent-tab');
    if (tab) { await switchTab(tab); return; }
    if (target.closest('[data-agent-refresh]')) {
      await act(async () => { await refreshOverview(); if (state.tab === 'runs') { await loadRuns(); if (state.run) state.run = (await api('run-detail', { runId: state.run.id })).run; } if (state.tab === 'memory') await loadMemories(); if (state.tab === 'proactive') { await loadSchedules(); if (state.brief) state.brief = (await api('brief')).brief; } if (state.tab === 'workflows') await loadWorkflows(); if (state.tab === 'learning') await loadLearning(); }, '已刷新');
      renderAll();
      return;
    }
    // ---------- 广场动作 ----------
    if (target.closest('[data-agent-new]')) { state.showAgentForm = true; state.editingAgent = null; renderBody(); const el = find('[data-agent-form-panel]'); if (el) el.scrollIntoView({ block: 'nearest' }); return; }
    if (target.closest('[data-agent-form-cancel]')) { state.showAgentForm = false; state.editingAgent = null; renderBody(); return; }
    if (target.closest('[data-agent-detail-close]')) { state.selectedAgent = ''; state.agentDetail = null; renderBody(); return; }
    const editId = attr('data-agent-edit');
    if (editId) { const agent = agents().find((a) => a.id === editId); if (agent) { state.editingAgent = agent; state.showAgentForm = true; renderBody(); } return; }
    const favId = attr('data-agent-favorite');
    if (favId) {
      await act(async () => { await api('agent-favorite', { id: favId }); await refreshOverview(); });
      renderAll();
      return;
    }
    const toggleId = attr('data-agent-toggle');
    if (toggleId) {
      const agent = agents().find((a) => a.id === toggleId);
      await act(async () => { await api('agent-toggle', { id: toggleId, enabled: !(agent && agent.enabled) }); await refreshOverview(); if (state.selectedAgent === toggleId) state.agentDetail = (await api('agent-detail', { id: toggleId })).agent; }, agent && agent.enabled ? '已停用' : '已启用');
      renderAll();
      return;
    }
    const testId = attr('data-agent-test-open');
    if (testId) {
      const goalInput = find('#agent-test-goal');
      const res = await act(async () => await api('agent-test', { id: testId, goal: goalInput && goalInput.value.trim() ? goalInput.value.trim() : '采购合同预算与报价对比' }));
      if (res) { state.agentTest = res; renderAll(); const panel = find('[data-agent-test-result]'); if (panel) panel.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    const detailId = attr('data-agent-detail');
    if (detailId) {
      const res = await act(async () => await api('agent-detail', { id: detailId }));
      if (res) { state.selectedAgent = detailId; state.agentDetail = res.agent; renderBody(); const panel = find('[data-agent-detail-panel]'); if (panel) panel.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    const rollback = attr('data-agent-rollback');
    if (rollback) {
      const [id, version] = rollback.split(':');
      const res = await act(async () => await api('agent-rollback', { id, version: Number(version) }), '已回滚并生成新版本');
      if (res) { await refreshOverview(); state.agentDetail = (await api('agent-detail', { id })).agent; renderAll(); }
      return;
    }
    // ---------- 协同任务 ----------
    const sample = attr('data-run-sample');
    if (sample) { const input = find('#agent-run-goal'); if (input) input.value = sample; return; }
    const runOpen = attr('data-run-open');
    if (runOpen) {
      const res = await act(async () => await api('run-detail', { runId: runOpen }));
      if (res) { state.run = res.run; state.lastLearning = null; renderBody(); }
      return;
    }
    if (target.closest('[data-run-execute]') && state.run) {
      const res = await act(async () => { const r = await api('run-execute', { runId: state.run.id }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '');
      if (res) toast(res.status === '等待审批' ? '已执行到需审批步骤，等待人工批准' : res.failed ? '存在失败步骤，可重试或跳过' : res.status === '已完成' ? '任务已完成，已生成自我检查' : '任务已执行', res.failed ? 'error' : 'ok');
      renderAll();
      return;
    }
    if (target.closest('[data-run-pause]') && state.run) {
      const res = await act(async () => { const r = await api('run-pause', { runId: state.run.id }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '任务已暂停');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-run-resume]') && state.run) {
      const res = await act(async () => { const r = await api('run-resume', { runId: state.run.id }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '任务已继续');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-run-cancel]') && state.run) {
      const res = await act(async () => { const r = await api('run-cancel', { runId: state.run.id }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '任务已取消');
      if (res) renderAll();
      return;
    }
    const approveId = attr('data-run-approve');
    if (approveId && state.run) {
      const cb = Array.from(page.querySelectorAll('[data-step-confirm]')).find((el) => el.getAttribute('data-step-confirm') === approveId);
      const res = await act(async () => { const r = await api('run-approve', { runId: state.run.id, stepId: approveId, approved: true, confirm: !!(cb && cb.checked) }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '已批准该步骤（尚未执行）');
      if (res) renderAll();
      return;
    }
    const skipId = attr('data-run-skip');
    if (skipId && state.run) {
      const res = await act(async () => { const r = await api('run-skip', { runId: state.run.id, stepId: skipId }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '步骤已跳过');
      if (res) renderAll();
      return;
    }
    const retryId = attr('data-run-retry');
    if (retryId && state.run) {
      const res = await act(async () => { const r = await api('run-retry', { runId: state.run.id, stepId: retryId }); state.run = r.run; await loadRuns(); await refreshOverview(); return r; }, '已重置失败步骤，可再次执行');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-run-selfcheck]') && state.run) {
      const res = await act(async () => await api('run-selfcheck', { runId: state.run.id }), '');
      if (res) { state.run = res.run; toast(`自我检查：${res.selfCheck && res.selfCheck.passed ? '通过' : '需复核'}（${res.selfCheck ? res.selfCheck.score : '-'} 分）`, res.selfCheck && res.selfCheck.passed ? 'ok' : 'info'); renderAll(); }
      return;
    }
    const feedback = attr('data-run-feedback');
    if (feedback && state.run) {
      const reasonEl = find('[data-run-feedback-reason]');
      const res = await act(async () => { const r = await api('run-feedback', { runId: state.run.id, verdict: feedback, reason: reasonEl ? reasonEl.value : '' }); state.run = (await api('run-detail', { runId: state.run.id })).run; await refreshOverview(); return r; }, '已记录人工反馈');
      if (res) { state.lastLearning = res.learningItem || null; if (res.learningItem) toast('已生成待审核学习建议，需管理员审核', 'info'); renderAll(); }
      return;
    }
    // ---------- 记忆 ----------
    const memEdit = attr('data-memory-edit');
    if (memEdit) { state.memoryEditing = (state.memories || []).find((m) => m.id === memEdit) || null; renderBody(); const form = find('[data-memory-form]'); if (form) form.scrollIntoView({ block: 'nearest' }); return; }
    if (target.closest('[data-memory-cancel]')) { state.memoryEditing = null; renderBody(); return; }
    const memDel = attr('data-memory-delete');
    if (memDel) {
      const res = await act(async () => { await api('memory-delete', { id: memDel }); await loadMemories(); await refreshOverview(); return true; }, '记忆已删除');
      if (res) { if (state.memoryEditing && state.memoryEditing.id === memDel) state.memoryEditing = null; renderAll(); }
      return;
    }
    // ---------- 主动工作 ----------
    if (target.closest('[data-brief-load]')) {
      const res = await act(async () => await api('brief', { refresh: true }), '今日简报已准备');
      if (res) { state.brief = res.brief; await refreshOverview(); renderAll(); }
      return;
    }
    const schedRun = attr('data-schedule-run');
    if (schedRun) {
      const res = await act(async () => { const r = await api('schedule-run', { id: schedRun }); await loadSchedules(); await refreshOverview(); return r; }, '');
      if (res) {
        toast('自主任务运行结果：' + res.result.status + ' · ' + res.result.summary, res.result.status === '成功' ? 'ok' : 'error');
        if (res.result.status === '成功' && ['daily_review', 'daily_brief'].includes(res.schedule?.kind) && res.schedule.owner === me().username) {
          const latest = await act(() => api('brief'));
          if (latest) state.brief = latest.brief;
        }
      }
      renderAll();
      return;
    }
    const schedToggle = attr('data-schedule-toggle');
    if (schedToggle) {
      const sched = (state.schedules || []).find((s) => s.id === schedToggle);
      await act(async () => { await api('schedule-toggle', { id: schedToggle, enabled: !(sched && sched.enabled) }); await loadSchedules(); await refreshOverview(); });
      renderAll();
      return;
    }
    const schedDel = attr('data-schedule-delete');
    if (schedDel) {
      await act(async () => { await api('schedule-delete', { id: schedDel }); await loadSchedules(); await refreshOverview(); }, '自主任务已删除');
      renderAll();
      return;
    }
    // ---------- 工作流 ----------
    const jump = attr('data-wf-jump');
    if (jump !== null) {
      const field = find(`[data-wf-step][data-index="${jump}"] [data-wf-title]`);
      field.focus();
      field.scrollIntoView({ block: 'center' });
      return;
    }
    const wfAdd = attr('data-wf-add');
    if (wfAdd) {
      const agent = agentMap().get(wfAdd);
      if (agent) {
        const skill = agent.skills[0] || '';
        state.wfDraft.steps.push({ agentId: agent.id, title: agent.name + '：' + ((OA.SKILL_MAP[skill] && OA.SKILL_MAP[skill].name) || skill), skill });
        renderBody();
      }
      return;
    }
    const wfUp = attr('data-wf-up'); const wfDown = attr('data-wf-down'); const wfRemove = attr('data-wf-remove');
    if (wfUp !== null || wfDown !== null || wfRemove !== null) {
      const idx = Number(wfUp ?? wfDown ?? wfRemove);
      if (wfRemove !== null) state.wfDraft.steps.splice(idx, 1);
      else return moveStep(idx, idx + (wfUp !== null ? -1 : 1));
      renderBody();
      return;
    }
    if (target.closest('[data-wf-cancel]')) { state.wfDraft = { name: '', description: '', editingId: '', steps: [] }; renderBody(); return; }
    const replay = attr('data-replay-step');
    if (replay !== null) {
      const step = state.run.steps[Number(replay)];
      const panel = find('[data-replay-result]');
      panel.innerHTML = `<strong>${esc(step.title)} · ${esc(step.status)}</strong>
        <p>${esc(step.skill)} · ${step.durationMs} ms · 调用 ${step.calls} 次${step.approvedBy ? ' · 审批人 ' + esc(step.approvedBy) : ''}</p>
        <pre>${esc(step.error || step.result?.text || step.result?.summary || '该步骤尚无执行结果')}</pre>`;
      return;
    }
    if (target.closest('#workflow-save, #workflow-check')) {
      const steps = Array.from(page.querySelectorAll('[data-wf-step]')).map((el) => {
        const idx = Number(el.getAttribute('data-index'));
        const draftStep = state.wfDraft.steps[idx] || {};
        const titleEl = el.querySelector('[data-wf-title]'); const skillEl = el.querySelector('[data-wf-skill]');
        return { ...draftStep, title: titleEl ? titleEl.value.trim() : draftStep.title, skill: skillEl ? skillEl.value : draftStep.skill, stage: stageName(draftStep, idx) };
      });
      if (steps.some(step => !step.skill)) return toast('请为每个步骤选择可用技能', 'error');
      const nameEl = find('#workflow-name'); const descEl = find('#workflow-desc');
      const fields = { id: state.wfDraft.editingId || undefined, name: nameEl.value.trim(), description: descEl.value.trim(), steps };
      if (target.closest('#workflow-check')) {
        const panel = find('[data-workflow-check]');
        panel.textContent = '正在核对岗位、技能与审批要求…';
        const check = await act(() => api('workflow-check', fields));
        if (!panel.textContent) return;
        if (!check) { panel.textContent = '检查未完成，请核对配置。'; return; }
        const gates = check.steps.filter(step => step.requiresApproval);
        const review = check.steps.findIndex(step => step.skill === 'discussion.run');
        const draft = check.steps.findIndex(step => step.skill === 'draft.generate');
        const conflict = review >= 0 && draft >= 0 && (review > draft || check.steps[review].stage === check.steps[draft].stage);
        panel.innerHTML = `<div class="run-journal"><strong>权限与技能检查通过 · ${check.steps.length} 步 · ${gates.length} 处审批</strong>
          ${gates.map(step => `<p>第 ${step.seq} 步 · ${esc(step.title)} · ${step.confirmRequired ? '审批与二次确认' : '需要审批'}</p>`).join('')}
          ${conflict ? '<p>报告无法接收会审意见，请把起草放在会审之后的独立阶段。</p>' : ''}</div>`;
        return;
      }
      const res = await act(async () => { const r = await api('workflow-save', fields); await loadWorkflows(); await refreshOverview(); return r; }, '工作流已保存');
      if (res) { state.wfDraft = { name: '', description: '', editingId: '', steps: [] }; renderAll(); }
      return;
    }
    const wfEdit = attr('data-workflow-edit');
    if (wfEdit) {
      const wf = (state.workflows || []).find((w) => w.id === wfEdit);
      if (wf) {
        state.wfDraft = { name: wf.name, description: wf.description, editingId: wf.id,
          steps: wf.steps.map(({ agentId, title, skill, stage, risk, description }) => ({ agentId, title, skill, stage, risk, description })) };
        renderBody();
        find('[data-workflow-editor]')?.scrollIntoView({ block: 'start' });
      }
      return;
    }
    const wfRun = attr('data-workflow-run');
    if (wfRun) {
      const res = await act(async () => { const r = await api('workflow-run', { workflowId: wfRun }); await loadRuns(); await refreshOverview(); return r; }, '已按工作流创建协同任务（待确认）');
      if (res) { state.run = res.run; state.tab = 'runs'; renderAll(); }
      return;
    }
    const wfDel = attr('data-workflow-delete');
    if (wfDel) {
      const res = await act(async () => { await api('workflow-delete', { id: wfDel }); await loadWorkflows(); await refreshOverview(); return true; }, '工作流已删除');
      if (res) renderAll();
      return;
    }
    // ---------- 学习与评测 ----------
    if (target.closest('[data-agent-eval-run]')) {
      const res = await act(async () => { const r = await api('quality-eval'); state.evalRun = r.run; state.evalHistory = r.history || []; await refreshOverview(); return r; }, '');
      if (res) toast('智能体质量评测完成：' + res.run.summary.passed + '/' + res.run.summary.total + ' 通过', 'ok');
      renderAll();
      return;
    }
    const approve = attr('data-learning-approve'); const reject = attr('data-learning-reject');
    if (approve || reject) {
      const id = approve || reject;
      const card = target.closest('[data-learning-item]');
      const noteEl = card ? card.querySelector('[data-learning-note]') : null;
      const res = await act(async () => { const r = await api('learning-review', { id, decision: approve ? 'approve' : 'reject', note: noteEl ? noteEl.value : '' }); await loadLearning(); await refreshOverview(); return r; }, '');
      if (res) toast(approve ? (res.applied ? '回归评测通过，已发布为已审核经验' : '回归评测未通过，未发布') : '学习建议已驳回', approve ? (res.applied ? 'ok' : 'error') : 'info');
      renderAll();
      return;
    }
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (sel) => { const el = form.querySelector(sel); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-agent-form]')) {
      const skills = Array.from(form.querySelectorAll('[data-agent-skill]:checked')).map((el) => el.value);
      const allowedRoles = Array.from(form.querySelectorAll('[data-agent-role]:checked')).map((el) => el.value);
      const payload = { action: 'agent-save', id: state.editingAgent ? state.editingAgent.id : undefined, name: val('#agent-form-name'), emoji: val('#agent-form-emoji'), role: val('#agent-form-role'), duty: val('#agent-form-duty'), prompt: val('#agent-form-prompt'), level: val('#agent-form-level'), priority: val('#agent-form-priority'), model: val('#agent-form-model'), knowledgeScope: val('#agent-form-scope'), skills, allowedRoles, note: val('#agent-form-note') };
      const res = await act(async () => { const r = await api('agent-save', payload); await refreshOverview(); state.showAgentForm = false; state.editingAgent = null; state.selectedAgent = r.agent.id; state.agentDetail = (await api('agent-detail', { id: r.agent.id })).agent; return r; }, '自定义智能体已保存');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-run-note]')) {
      const runId = state.run.id;
      const res = await act(() => api('run-note', { runId, content: val('input') }), '跟进记录已保存');
      if (res && state.run?.id === runId && state.tab === 'runs') {
        state.run = res.run;
        renderBody();
        find('[data-journal]').open = true;
      }
      return;
    }
    if (form.matches('[data-memory-search]')) {
      state.memoryFilter.q = val('input');
      await filterMemories();
      return;
    }
    if (form.matches('[data-run-form]')) {
      const goal = val('#agent-run-goal'); const workflowId = val('#agent-run-workflow');
      if (!goal && !workflowId) { toast('请填写任务目标或选择工作流', 'error'); return; }
      const button = find('#agent-run-create');
      if (state.busy) return;
      button.disabled = true;
      button.textContent = '正在规划…';
      const fields = workflowId === 'model' ? { planning: 'model' } : { workflowId };
      const res = await act(() => api('run-create', { goal, ...fields }), '协同任务已创建（待确认）');
      button.textContent = '创建协同任务';
      button.disabled = false;
      if (res) {
        state.run = res.run;
        state.lastLearning = null;
        await act(() => Promise.all([loadRuns(), refreshOverview()]));
        renderAll();
        find('[data-run-detail]')?.scrollIntoView({ block: 'start' });
      }
      return;
    }
    if (form.matches('[data-discussion-form]')) {
      const subject = val('#agent-discussion-subject');
      if (!subject) { toast('请填写讨论主题', 'error'); return; }
      if (state.busy) return;
      const button = find('#agent-discussion-submit');
      button.disabled = true;
      button.textContent = '正在会审…';
      const res = await act(() => api('discussion-run', { subject, dual: find('#agent-dual').checked }), '多智能体讨论完成');
      button.disabled = false;
      button.textContent = '发起协同讨论';
      if (res) { state.discussion = res.discussion; renderBody(); }
      return;
    }
    if (form.matches('[data-memory-form]')) {
      const editId = val('[data-memory-edit-id]');
      const payload = { action: 'memory-save', id: editId || undefined, scope: val('#memory-scope'), scopeKey: val('#memory-scope-key'), category: val('#memory-category'), title: val('#memory-title'), content: val('#memory-content'), tags: val('#memory-tags'), audience: val('#memory-audience').split(/[，,\s]+/).filter(Boolean), expiresAt: val('#memory-expires') };
      const res = await act(async () => { const r = await api('memory-save', payload); state.memoryEditing = null; await loadMemories(); await refreshOverview(); return r; }, editId ? '记忆已更新' : '记忆已新增');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-schedule-form]')) {
      const condition = Array.from(form.querySelectorAll('[data-schedule-rule]:checked')).map((el) => el.value).join(',');
      const payload = { action: 'schedule-save', name: val('#schedule-name'), kind: val('#schedule-kind'), trigger: val('#schedule-trigger'), time: val('#schedule-time'), condition, goal: val('#schedule-goal'), workflowId: val('#schedule-workflow') || undefined };
      const res = await act(async () => { const r = await api('schedule-save', payload); await loadSchedules(); await refreshOverview(); return r; }, '自主任务已保存');
      if (res) renderAll();
      return;
    }
  });

  page.addEventListener('input', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('[data-workflow-editor]')) find('[data-workflow-check]').textContent = '';
    if (target.matches('#workflow-name')) { state.wfDraft.name = target.value; return; }
    if (target.matches('#workflow-desc')) { state.wfDraft.description = target.value; return; }
    if (target.matches('[data-wf-stage]')) {
      state.wfDraft.steps[Number(target.closest('[data-wf-step]').dataset.index)].stage = target.value;
      find('[data-wf-map]').innerHTML = workflowMap();
      return;
    }
    if (target.matches('[data-wf-title]')) {
      const stepEl = target.closest('[data-wf-step]');
      const idx = stepEl ? Number(stepEl.getAttribute('data-index')) : -1;
      if (idx >= 0 && state.wfDraft.steps[idx]) state.wfDraft.steps[idx].title = target.value;
    }
  });

  page.addEventListener('change', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('#agent-run-workflow')) {
      find('[data-planning-hint]').hidden = target.value !== 'model';
      return;
    }
    if (target.matches('[data-wf-skill]')) {
      const stepEl = target.closest('[data-wf-step]');
      const idx = stepEl ? Number(stepEl.getAttribute('data-index')) : -1;
      const step = state.wfDraft.steps[idx];
      if (step) {
        const prefix = agentMap().get(step.agentId)?.name + '：';
        if (step.title === prefix + OA.SKILL_MAP[step.skill]?.name) {
          step.title = prefix + OA.SKILL_MAP[target.value].name;
          stepEl.querySelector('[data-wf-title]').value = step.title;
        }
        step.skill = target.value;
        delete step.description;
        delete step.risk;
        find('[data-wf-map]').innerHTML = workflowMap();
      }
      return;
    }
    if (target.matches('#memory-filter-scope')) { state.memoryFilter.scope = target.value; await filterMemories(); return; }
    if (target.matches('#memory-filter-expired')) { state.memoryFilter.includeExpired = target.checked; await filterMemories(); return; }
  });

  try {
    await refreshOverview();
    if (state.tab === 'runs') {
      await Promise.all([loadRuns(), loadWorkflows()]);
      const runId = params.get('run');
      if (runId) state.run = (await api('run-detail', { runId })).run;
    }
    if (state.tab === 'memory') await loadMemories();
    if (state.tab === 'proactive') { await loadWorkflows(); await loadSchedules(); if (state.overview.hasBriefToday) state.brief = (await api('brief')).brief; }
    if (state.tab === 'workflows') await loadWorkflows();
    if (state.tab === 'learning') await loadLearning();
    renderAll();
    if (state.run) find('[data-run-detail]')?.scrollIntoView({ block: 'start' });
  } catch (error) {
    bodyEl.innerHTML = '<div class="notice block" data-agent-error>' + esc(error.message || String(error)) + '</div>';
  }
};

window.Views = window.Views || {};
window.Views.agents = async function agentsView(root) {
  await window.agentCenter(root);
};
