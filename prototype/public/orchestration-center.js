'use strict';

// 智能编排中心页面（v0.88，Grape 式 AI 原生协同）：
// 实时运行中心（场景模板运行、节点进度/模型/证据/耗时/重试/成本、审批与 IM 回执）、
// A2A 通信总线、模型管理中心（多引擎健康/路由/广播竞争六维评分与否决/质量评测）、
// 场景模板与流水线、项目知识库、IM 与企业沙箱策略。
window.orchestrationCenter = async function orchestrationCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/orch', { action, ...fields });
  const { esc, toast } = window.UI;
  const OO = window.OfficeOrchestration;
  const params = new URLSearchParams(String(location.hash || '').split('?')[1] || '');
  const TABS = [['runs', '实时运行中心'], ['studio', '流程设计器'], ['a2a', 'A2A 通信总线'], ['models', '模型管理中心'], ['templates', '场景与编排'], ['knowledge', '项目知识库'], ['governance', 'IM 与沙箱']];
  const state = {
    overview: null, tab: TABS.some(([key]) => key === params.get('tab')) ? params.get('tab') : 'runs', busy: false,
    runs: null, run: null, selectedScene: 'doc-loop',
    messages: null, agents: [], templates: null, pipelines: null,
    broadcast: null, engines: null, engineRouting: null, broadcastHistory: null, evalRun: null, evalHistory: null,
    knowledge: null, searchResults: null, searchQuery: '',
    imMessages: null, sandbox: null,
  };
  const TYPES = { agent: '专业智能体', broadcast: '多引擎广播竞争', crosscheck: '交叉验证 / 反向审查', approval: '人工审批', execute: '执行预览', knowledge: '知识沉淀', im: 'IM 卡片通知' };
  const SCENE_ICON = { 'doc-loop': '📝', 'decision-loop': '📊', 'monitor-loop': '📹' };

  root.innerHTML = '<div class="collab-page orch-page" data-orch-page>'
    + '<section class="card collab-head"><div class="spread"><div><h1>智能编排中心</h1><p class="sub-text">AI 原生多智能体安全协同：Grape 式智能体流水线 —— 事件驱动 A2A 交接、有界自主循环（自动修订/复审）、多引擎广播竞争（六维评分与否决条件）、人工审批与企业 IM 回执、沙箱隔离、实时可观测与项目知识沉淀。</p></div>'
    + '<div class="btn-row"><button type="button" class="btn ghost small" data-orch-refresh>刷新</button></div></div>'
    + '<p class="collab-stats" data-orch-stats>正在读取…</p>'
    + '<div class="collab-tabs" role="tablist" data-orch-tabs>' + TABS.map(([key, label]) => '<button type="button" class="collab-tab" data-orch-tab="' + key + '">' + label + '</button>').join('') + '</div></section>'
    + '<div data-orch-body></div></div>';
  const page = root.querySelector('[data-orch-page]');
  const statsEl = page.querySelector('[data-orch-stats]');
  const tabsEl = page.querySelector('[data-orch-tabs]');
  const bodyEl = page.querySelector('[data-orch-body]');
  const find = (sel) => page.querySelector(sel);
  const users = () => (state.overview && state.overview.users) || [];
  const me = () => (state.overview && state.overview.me) || { username: '', role: '', displayName: '' };
  const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '');
  const badge = (text, tone) => '<span class="badge ' + (tone || 'muted') + '">' + esc(text) + '</span>';
  const statusTone = (status) => ({ 待确认: 'warn', 待执行: 'muted', 运行中: 'info', 等待审批: 'warn', 待审批: 'warn', 已完成: 'pass', 已跳过: 'muted', 失败: 'danger', 已取消: 'muted', 已拒绝: 'danger', 健康: 'pass', 降级: 'warn', 不可用: 'danger', 已停用: 'muted', 待确认K: 'warn', 待回执: 'warn', 已回执: 'pass' }[status] || 'muted');
  const skillName = (key) => { const s = OO && window.OfficeAgent && window.OfficeAgent.SKILL_MAP && window.OfficeAgent.SKILL_MAP[key]; return s ? s.name : key; };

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
    statsEl.textContent = `引擎 ${ov.engines.length}（健康 ${ov.engineSummary.healthy}，主路由 ${ov.engineSummary.primary || '-'}） · 流水线运行 ${ov.runs.total}（进行中 ${ov.runs.active}，等待审批 ${ov.runs.waiting}，已完成 ${ov.runs.completed}，失败 ${ov.runs.failed}）`
      + ` · A2A ${ov.counts.a2a} · IM 待回执 ${ov.counts.imPendingReceipts}/${ov.counts.im} · 知识条目 ${ov.counts.knowledgeConfirmed}/${ov.counts.knowledge} 已确认 · 广播竞争 ${ov.counts.broadcasts} 次`
      + ` · 引擎调用 ${ov.engineSummary.callStats.calls} 次 / 约 ${ov.engineSummary.callStats.tokens} tokens / 成本 ${ov.engineSummary.callStats.cost}`
      + (evalSummary ? ` · 最近评测 ${Math.round(evalSummary.accuracy * 100)}%` : '');
  }
  function renderTabs() { tabsEl.querySelectorAll('[data-orch-tab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.orchTab === state.tab)); }

  // ---------- 实时运行中心 ----------
  function statusBadgeWithIcon(status) {
    const icon = { 待执行: '⚪', 运行中: '🟢', 待审批: '🟡', 已完成: '✅', 已跳过: '⏭️', 失败: '❌', 已拒绝: '⛔', 已取消: '⛔' }[status] || '⚪';
    return '<span class="badge ' + statusTone(status) + '">' + icon + ' ' + esc(status) + '</span>';
  }

  function renderNodeEvidence(node) {
    const ev = node.evidence || [];
    if (!ev.length) return '<span class="orch-muted">—</span>';
    return `<details><summary>${ev.length} 条</summary>${ev.map((e) => `<div class="intel-quote">[${esc(e.tier || '原文事实')}] ${esc(e.title || '')}：${esc(String(e.quote || '').slice(0, 100))}</div>`).join('')}</details>`;
  }

  function renderBroadcastMini(result) {
    if (!result || !Array.isArray(result.candidates)) return '';
    const candidates = result.candidates.map((c) => `<div class="orch-muted" data-broadcast-node-candidate data-engine-id="${esc(c.engineId)}">#${c.rank} ${esc(c.engineName)} · ${esc(c.total)} 分${c.qualified ? '' : ' · 否决：' + esc((c.vetoFlags || []).join('、'))}${c.recommended ? ' · 推荐' : ''}</div>`).join('');
    return `<details><summary>查看 ${result.candidates.length} 个竞争候选与维度差异</summary>${candidates}<div class="orch-muted" style="margin-top:4px">${esc(result.summary || '')}</div></details>`;
  }

  function renderRunDetail(run) {
    if (!run) return '<div class="card empty">选择左侧流水线运行查看实时状态，或在上方选择场景模板并填写目标创建运行。智能体将按事件驱动 A2A 交接自动流转；未通过复核会退回修订并受最大轮次限制；审批节点会暂停等待人工确认（支持企业 IM 卡片回执）。</div>';
    const m = run.metrics || {};
    const actions = [];
    if (!['已完成', '已取消', '失败'].includes(run.status)) {
      actions.push('<button type="button" class="btn ghost small" data-orch-run-step>单步执行</button>');
      actions.push('<button type="button" class="btn" data-orch-run-execute>运行 / 继续执行</button>');
      actions.push('<button type="button" class="btn ghost small" data-orch-run-cancel>取消运行</button>');
    }
    if (run.status === '失败') actions.push('<button type="button" class="btn small" data-orch-run-retry>重试失败节点</button>');
    const flow = (run.nodes || []).map((n, i) => `<span class="orch-flow-node" data-orch-flow-node data-status="${esc(n.status)}">${n.seq}. ${esc(n.agentEmoji)} ${esc(n.name)}${n.loopTo ? ' ↺' : ''}</span>${i < run.nodes.length - 1 ? '<span class="orch-flow-arrow">→</span>' : ''}`).join('');
    const rows = (run.nodes || []).map((node) => {
      const config = node.config || {};
      const result = node.result || {};
      const mi = node.modelInfo || {};
      let modelText = '';
      if (mi.kind === 'broadcast') modelText = `引擎 ${mi.engines ? mi.engines.length : 0} 个${mi.routing && mi.routing.primary ? ' · 主路由 ' + esc(mi.routing.primary) : ''}`;
      else if (mi.kind === 'agent') modelText = `${esc(mi.agentName || node.agentName)} · ${esc(skillName(node.skill))}`;
      else if (mi.kind === 'crosscheck') modelText = `交叉验证（${esc(mi.mode || config.mode || '')}）`;
      else if (mi.kind === 'knowledge') modelText = `知识条目 ${esc(mi.knowledgeId || '')}`;
      else if (mi.kind === 'im') modelText = `${esc(mi.channel || '')} 卡片 ${esc(mi.messageId || '')}`;
      else modelText = TYPES[node.type] || node.type;
      const controls = [];
      if (node.status === '待审批' && node.type === 'approval') {
        controls.push((config.confirmRequired ? '<label class="collab-check"><input type="checkbox" data-orch-confirm> 我已二次确认</label> ' : '') + '<button type="button" class="btn small" data-orch-approve="' + esc(node.id) + '">批准</button> <button type="button" class="btn ghost small" data-orch-reject="' + esc(node.id) + '">驳回</button>');
      }
      const resultHtml = result && (result.summary || result.text) ? `<div class="orch-node-result"><div>${esc(String(result.summary || '').slice(0, 240))}</div>${result.text ? '<details><summary>完整结果</summary><pre data-node-result-text>' + esc(String(result.text).slice(0, 2000)) + '</pre></details>' : ''}${renderBroadcastMini(result)}</div>` : '';
      return `<tr data-orch-node data-node-key="${esc(node.key)}" data-node-type="${esc(node.type)}" data-node-status="${esc(node.status)}" data-node-progress="${node.progress}" data-node-agent="${esc(node.agentId)}">`
        + `<td><strong>${node.seq}. ${esc(node.name)}</strong><div class="orch-muted">${esc(node.stage)}${node.loopTo ? ' · 循环退回 ' + esc(node.loopTo) + '（最多 ' + node.maxLoops + ' 轮，第 ' + node.iteration + ' 轮）' : ''}</div></td>`
        + `<td>${esc(node.agentEmoji)} ${esc(node.agentName || TYPES[node.type] || node.type)}<div class="orch-muted">${esc(TYPES[node.type] || node.type)} · ${esc(node.description || '')}</div></td>`
        + `<td>${statusBadgeWithIcon(node.status)}<div class="orch-progress" data-node-progress-bar><span style="width:${Math.max(0, Math.min(100, node.progress))}%"></span></div></td>`
        + `<td>${esc(modelText)}${node.skill ? '<div class="orch-muted">' + esc(node.skill) + '</div>' : ''}</td>`
        + `<td>${renderNodeEvidence(node)}</td>`
        + `<td>${node.durationMs}ms<div class="orch-muted">${node.tokens} tokens · 成本 ${node.cost}</div></td>`
        + `<td>${node.retries ? badge('重试 ' + node.retries, 'warn') : '0'}${node.error ? '<div class="orch-badge-no">' + esc(node.error.slice(0, 120)) + '</div>' : ''}${node.approvedBy ? '<div class="orch-muted">审批人 ' + esc(node.approvedBy) + '</div>' : ''}</td>`
        + `<td>${controls.join('')}${resultHtml}</td></tr>`;
    }).join('');
    const orgCtx = run.orgContext || {};
    const a2a = (run.a2a || []).slice(-8).map((msg) => `<div class="orch-muted" data-orch-run-a2a-item data-a2a-kind="${esc(msg.kind)}">[${esc(msg.kind)}] ${esc(msg.from_agent)} → ${esc(msg.to_agent)} · ${esc(msg.subject)}</div>`).join('');
    return `<section class="card collab-section" data-orch-run-detail data-run-id="${esc(run.id)}" data-run-status="${esc(run.status)}">`
      + `<div class="spread"><div><h3>${esc(SCENE_ICON[run.sceneKey] || '🔀')} ${esc(run.goal)}</h3><p class="sub-text">场景：${esc(run.sceneName)} · 状态 ${badge(run.status, statusTone(run.status))} · 循环 ${run.loopCount}/${run.maxLoops} 轮 · 总进度 ${m.progress || 0}% · 调用 ${run.calls} 次 · 耗时 ${run.durationMs}ms · 约 ${run.tokens} tokens · 成本 ${run.cost}</p></div></div>`
      + `<div class="btn-row" data-orch-run-actions>${actions.join('')}</div>`
      + `<div class="orch-flow" data-orch-flow>${flow}</div>`
      + (orgCtx.counts ? `<p class="sub-text" data-orch-context>组织上下文：文档 ${orgCtx.counts.documents || 0} · 制度 ${orgCtx.counts.standards || 0} · 会议 ${orgCtx.counts.meetings || 0} · 决策 ${orgCtx.counts.decisions || 0} · 关联 ${orgCtx.relations || 0} 条 · 召回记忆 ${(orgCtx.memories || []).length} 条</p>` : '')
      + `<div class="orch-table-wrap"><table class="orch-board" data-orch-board><thead><tr><th>节点 / 依赖循环</th><th>智能体 / 类型</th><th>状态 / 进度</th><th>调用模型 / 引擎</th><th>证据来源</th><th>耗时 / Token / 成本</th><th>重试 / 失败原因 / 审批</th><th>操作与结果</th></tr></thead><tbody>${rows}</tbody></table></div>`
      + (run.result && run.result.summary ? `<div class="collab-decision" data-orch-result><strong>最终结果：${esc(run.result.summary)}</strong>${run.result.winner ? `<p class="sub-text">竞争胜出：${esc(run.result.winner.engineName || run.result.winner.engineId)}（${esc(run.result.winner.total)} 分）</p>` : ''}</div>` : '')
      + (a2a ? `<section class="collab-section" data-orch-run-a2a><h4>A2A 交接记录（最近 8 条）</h4>${a2a}</section>` : '')
      + '</section>';
  }

  function renderRunsHtml() {
    const scenes = (state.overview && state.overview.scenes) || [];
    const runs = state.runs || [];
    const list = runs.length ? runs.map((r) => `<button type="button" class="agent-run-card${state.run && state.run.id === r.id ? ' active' : ''}" data-orch-run-open="${esc(r.id)}" data-run-id="${esc(r.id)}" data-run-status="${esc(r.status)}"><span class="spread"><strong>${esc(SCENE_ICON[r.sceneKey] || '🔀')} ${esc(r.goal)}</strong>${badge(r.status, statusTone(r.status))}</span><span class="sub-text">${esc(r.sceneName)} · 循环 ${r.loopCount}/${r.maxLoops} · 进度 ${r.metrics.progress}% · ${esc(fmtTime(r.created))}</span></button>`).join('') : '<div class="empty">暂无流水线运行。</div>';
    return `<section class="card collab-section"><h3>创建流水线运行</h3><form class="collab-inline" data-orch-run-form>`
      + `<select class="select" id="orch-scene">${scenes.map((s) => `<option value="${esc(s.key)}"${state.selectedScene === s.key ? ' selected' : ''}>${esc(SCENE_ICON[s.key] || '')} ${esc(s.name)}（${s.nodes} 节点）</option>`).join('')}</select>`
      + '<input class="input" id="orch-goal" maxlength="300" placeholder="例如：准备下周采购项目评审会议通知 / 采购方案决策 / 机房异常处置" required>'
      + '<label class="collab-check">最大循环轮次 <input class="input collab-input-sm" id="orch-max-loops" type="number" min="0" max="10" value="3" style="width:64px"></label>'
      + '<button type="submit" class="btn" id="orch-run-create">创建流水线</button></form>'
      + '<div class="intel-samples"><span class="sub-text">示例：</span><button type="button" class="collab-chip" data-orch-sample="准备下周采购项目评审会议通知" data-orch-scene="doc-loop">智能公文循环</button><button type="button" class="collab-chip" data-orch-sample="采购方案是否采用自建方式" data-orch-scene="decision-loop">智能决策循环</button><button type="button" class="collab-chip" data-orch-sample="机房温度异常处置" data-orch-scene="monitor-loop">智能监控循环</button></div>'
      + '<p class="sub-text">流水线按场景模板自动流转：交叉验证未通过时自动生成修订稿并复审（受最大轮次与沙箱上限约束）；人工审批节点暂停并生成 IM 审批卡片；L4 发布/外发仅记录审批并提示人工在对应模块执行。</p></section>'
      + `<div class="collab-layout"><aside class="collab-side"><section class="collab-section"><h3>运行列表</h3><div class="collab-list" data-orch-run-list>${list}</div></section></aside><section class="collab-main">${renderRunDetail(state.run)}</section></div>`;
  }

  // ---------- A2A 通信总线 ----------
  function renderA2aHtml() {
    const messages = state.messages || [];
    const runs = state.runs || [];
    const cards = messages.length ? messages.map((m) => `<article class="orch-im-card" data-a2a-message data-a2a-kind="${esc(m.kind)}" data-a2a-run="${esc(m.runId)}"><div class="spread"><div class="collab-item-meta">${badge(m.kind, m.kind === '复核意见' || m.kind === '质询' ? 'warn' : m.kind === '裁决' ? 'danger' : 'info')}<strong>${esc(m.from)} → ${esc(m.to)}</strong><span class="sub-text">${esc(m.subject)}</span></div><span class="sub-text">${esc(fmtTime(m.created))}</span></div>`
      + (m.payload && Object.keys(m.payload).length ? `<p class="sub-text">${esc(JSON.stringify(m.payload).slice(0, 260))}</p>` : '')
      + ((m.evidence || []).length ? `<div>${m.evidence.map((e) => `<div class="intel-quote">[${esc(e.tier || '原文事实')}] ${esc(e.title || '')}：${esc(String(e.quote || '').slice(0, 100))}</div>`).join('')}</div>` : '')
      + `<div class="orch-muted">关联运行 ${esc(m.runId || '—')} · 状态 ${esc(m.status)}</div></article>`).join('') : '<div class="empty" data-a2a-empty>暂无 A2A 消息。创建流水线运行后，总控与专业智能体之间会自动产生任务交接、结果回传、证据、质询、复核意见与裁决消息。</div>';
    return `<section class="card collab-section"><div class="spread"><div><h3>A2A 智能体通信总线（事件驱动自动交接）</h3><p class="sub-text">任务交接、结果回传、证据传递、复核意见/质询、人工裁决与通知均以事件消息记录，供流水线实时追踪与审计追溯。</p></div><button type="button" class="btn ghost small" data-a2a-refresh>刷新</button></div>`
      + '<form class="collab-inline" data-a2a-form><select class="select" id="a2a-run">' + (runs.map((r) => `<option value="${esc(r.id)}">${esc(r.goal.slice(0, 28))}</option>`).join('') || '<option value="">（先创建流水线运行）</option>') + '</select>'
      + '<select class="select" id="a2a-to">' + (state.agents.filter((a) => a.enabled).map((a) => `<option value="${esc(a.id)}">${esc(a.emoji)} ${esc(a.name)}</option>`).join('')) + '</select>'
      + '<input class="input collab-input-md" id="a2a-subject" maxlength="120" placeholder="人工指令标题">'
      + '<input class="input collab-input-md" id="a2a-body" maxlength="500" placeholder="向智能体发送的补充说明/人工指令">'
      + '<button type="submit" class="btn small" id="a2a-send-submit">发送人工指令</button></form></section>'
      + `<section class="collab-section" data-a2a-list>${cards}</section>`;
  }

  // ---------- 模型管理中心 ----------
  function renderBroadcastResult(b) {
    if (!b) return '';
    const weights = Object.entries(b.weights || {}).map(([k, v]) => `<span class="agent-chip" data-weight-dim="${esc(k)}">${esc(k)} ${Math.round(v * 100)}%</span>`).join('');
    const cands = (b.candidates || []).map((c) => {
      const dims = Object.entries(c.dims || {}).map(([k, v]) => `<span class="orch-dim">${esc(k)} ${v}</span>`).join('');
      const basis = (c.basis || []).map((e) => `<div class="intel-quote">[${esc(e.tier)}] ${esc(e.title || '')}${e.locator ? '（' + esc(e.locator) + '）' : ''}：${esc(String(e.quote || '').slice(0, 120))}</div>`).join('');
      return `<article class="orch-candidate${c.recommended ? ' recommended' : ''}${c.qualified ? '' : ' disqualified'}" data-broadcast-candidate data-engine-id="${esc(c.engineId)}" data-qualified="${c.qualified ? 'true' : 'false'}" data-recommended="${c.recommended ? 'true' : 'false'}">`
        + `<div class="spread"><div class="collab-item-meta">${badge('#' + c.rank, c.recommended ? 'pass' : 'muted')}<strong>${esc(c.engineName)}</strong>${badge(c.engineStrategy, 'muted')}${c.recommended ? badge('推荐方案', 'pass') : ''}${c.qualified ? badge('通过否决校验', 'pass') : badge('触发否决', 'danger')}</div><strong>${esc(c.total)} 分</strong></div>`
        + `<div class="orch-dims">${dims}</div>`
        + (c.qualified ? '' : `<p class="orch-badge-no">否决原因：${esc((c.vetoReasons || []).join('；'))}</p>`)
        + `<p>${esc(c.summary || c.recommendation || '')}</p>`
        + (c.text ? `<details><summary>查看方案文本</summary><div class="intel-quote">${esc(c.text)}</div></details>` : '')
        + (basis ? `<details><summary>查看依据（${(c.basis || []).length} 条）</summary>${basis}</details>` : '')
        + `<div class="orch-muted">耗时 ${c.latencyMs}ms · 约 ${c.tokens} tokens · 成本 ${c.cost}</div></article>`;
    }).join('');
    const diffs = (b.differences || []).map((d) => `<tr><td>${esc(d.dimension)}</td><td>${esc(d.spread)}</td><td>${d.best ? esc(d.best.engineName) + '（' + d.best.value + '）' : '-'}</td><td>${d.worst ? esc(d.worst.engineName) + '（' + d.worst.value + '）' : '-'}</td></tr>`).join('');
    return `<section class="card collab-section" data-broadcast-result data-broadcast-id="${esc(b.id)}"><div class="spread"><div><h3>广播竞争结果 · ${esc(b.task === 'review' ? '审查' : '决策')}：${esc(b.question)}</h3><p class="sub-text">${esc(b.method || '')}</p></div>${badge('胜出：' + (b.winner ? b.winner.engineName : '无（全部否决）'), b.winner ? 'pass' : 'danger')}</div>`
      + `<div class="collab-chips" data-broadcast-weights>${weights}</div>`
      + `<div class="collab-decision" data-broadcast-recommendation><strong>推荐理由：</strong>${esc(b.recommendation)}</div>`
      + `<div class="collab-list">${cands}</div>`
      + `<div class="table-wrap"><table class="collab-table" data-broadcast-differences><thead><tr><th>维度</th><th>最大分差</th><th>最高</th><th>最低</th></tr></thead><tbody>${diffs}</tbody></table></div>`
      + (b.routing && b.routing.failedOver && b.routing.failedOver.length ? `<p class="orch-muted">故障切换记录：${esc(b.routing.failedOver.map((f) => f.from + '→' + f.to).join('；'))}</p>` : '')
      + '</section>';
  }

  function renderModelsHtml() {
    const engines = state.engines || (state.overview && state.overview.engines) || [];
    const routing = state.engineRouting || { primary: null, fallbacks: [] };
    const engineCards = engines.map((e) => `<article class="orch-engine-card${e.enabled ? '' : ' disabled'}" data-engine-card data-engine-id="${esc(e.id)}" data-engine-enabled="${e.enabled ? 'true' : 'false'}"><div class="orch-engine-head"><div><strong>${esc(e.name)}</strong><div class="orch-muted">${esc(e.strategy)} · ${esc(e.model)} · 成本 ${e.costPer1k}/1k tokens</div></div><div class="collab-item-meta">${badge(e.health.status, statusTone(e.health.status))}${badge('健康分 ' + e.health.score, e.health.score >= 70 ? 'pass' : e.health.score >= 50 ? 'warn' : 'danger')}</div></div>`
      + `<p>${esc(e.description)}</p><div class="collab-item-meta"><span class="agent-chip">可用性 ${Math.round(e.health.availability * 100)}%</span><span class="agent-chip">质量 ${e.stats.qualityScore}</span><span class="agent-chip">平均延迟 ${e.stats.avgLatencyMs}ms</span><span class="agent-chip">调用 ${e.stats.calls} 次</span><span class="agent-chip">Token ${e.stats.totalTokens}</span><span class="agent-chip">成本 ${e.stats.totalCost}</span></div>`
      + `<div class="btn-row"><button type="button" class="btn ghost small" data-engine-toggle="${esc(e.id)}">${e.enabled ? '停用引擎' : '启用引擎'}</button></div></article>`).join('');
    const evalResult = state.evalRun ? `<section class="card collab-section" data-orch-eval-result><div class="spread"><h3>编排质量评测结果</h3><span class="sub-text">${esc(fmtTime(state.evalRun.generatedAt))}</span></div><div class="orch-kpis"><div class="orch-kpi" data-orch-eval-accuracy><strong>${Math.round(state.evalRun.summary.accuracy * 100)}%</strong><span>整题准确率（${state.evalRun.summary.passed}/${state.evalRun.summary.total}）</span></div><div class="orch-kpi"><strong>${state.evalRun.summary.falsePositives}/${state.evalRun.summary.falseNegatives}</strong><span>误报 / 漏报</span></div><div class="orch-kpi"><strong>${state.evalRun.summary.humanAdoption.rate === null ? '-' : Math.round(state.evalRun.summary.humanAdoption.rate * 100) + '%'}</strong><span>人工采纳率</span></div></div><div class="collab-list">${(state.evalRun.cases || []).map((c) => `<div class="agent-test-result" data-orch-eval-case="${esc(c.id)}" data-eval-passed="${c.passed ? 'true' : 'false'}"><div class="collab-item-meta">${badge(c.passed ? '通过' : '失败', c.passed ? 'pass' : 'danger')}${badge(c.category, 'muted')}<span>${esc(c.title)}</span></div>${(c.errors || []).length ? `<p class="sub-text">${esc(c.errors.join('；'))}</p>` : ''}</div>`).join('')}</div></section>` : '';
    const history = (state.evalHistory || []).length ? `<section class="card collab-section"><h3>历史评测记录</h3><div class="table-wrap"><table class="collab-table" data-orch-eval-history><thead><tr><th>时间</th><th>评测人</th><th>通过</th><th>准确率</th></tr></thead><tbody>${state.evalHistory.map((r) => `<tr><td>${esc(fmtTime(r.created))}</td><td>${esc(r.actorName || r.actor)}</td><td>${r.summary.passed}/${r.summary.total}</td><td>${Math.round((r.summary.accuracy || 0) * 100)}%</td></tr>`).join('')}</tbody></table></div></section>` : '';
    return `<section class="card collab-section"><div class="spread"><div><h3>模型管理中心 · 引擎健康评分与智能路由</h3><p class="sub-text">健康分 = 可用性 45% + 质量 25% + 延迟 20% + 成本 10%；主路由选最高分健康引擎，其余按分数排序作为故障切换后备；停用/不可用引擎不参与路由。当前主路由：${esc(routing.primary ? routing.primary.name : '无')}；后备：${esc((routing.fallbacks || []).map((e) => e.name).join('、') || '无')}</p></div><button type="button" class="btn ghost small" data-engine-refresh>刷新健康</button></div><div class="agent-grid">${engineCards}</div></section>`
      + `<section class="card collab-section"><h3>多引擎广播竞争（Broadcast Mode）</h3><p class="sub-text">同一任务并行交给多个本地规则引擎独立分析，按六维权重评分：事实准确性 30% · 证据充分性 25% · 合规性 20% · 方案完整性 10% · 可执行性 10% · 响应成本与效率 5%；「事实错误 / 权限越界 / 重大合规问题」是否决条件，触发后不参与优胜。系统展示评分、差异、依据与推荐理由。</p>`
      + '<form class="collab-inline" data-broadcast-form><select class="select" id="broadcast-task"><option value="decision">决策方案竞争</option><option value="review">审查意见竞争</option></select><input class="input" id="broadcast-question" maxlength="500" placeholder="例如：采购方案是否采用自建方式 / 审查采购合同风险" required><button type="submit" class="btn" id="broadcast-run">开始广播竞争</button></form></section>'
      + renderBroadcastResult(state.broadcast)
      + `<section class="card collab-section"><div class="spread"><div><h3>持续质量评测</h3><p class="sub-text">固定合成样本覆盖场景模板、广播竞争评分与否决、自主循环、A2A 交接、引擎健康路由、沙箱隔离、IM 卡片与受控链接、流水线可观测、知识沉淀。</p></div><button type="button" class="btn" data-orch-eval-run>运行固定样本评测</button></div></section>`
      + evalResult + history;
  }

  // ---------- 场景与编排 ----------
  function renderTemplatesHtml() {
    const templates = state.templates || [];
    const pipelines = state.pipelines || [];
    const scenes = templates.map((t) => {
      const flow = t.nodes.map((n, i) => `<span class="orch-flow-node">${i + 1}. ${esc(n.name)}${n.loopTo ? ' ↺退回' + esc(n.loopTo) : ''}${n.type === 'approval' ? ' ⛨' : ''}</span>${i < t.nodes.length - 1 ? '<span class="orch-flow-arrow">→</span>' : ''}`).join('');
      return `<article class="orch-scene-card" data-scene-card data-scene-key="${esc(t.key)}"><div class="spread"><div><strong>${esc(SCENE_ICON[t.key] || '🔀')} ${esc(t.name)}</strong> ${badge(t.priority, t.priority === 'P0' ? 'danger' : 'info')}</div><button type="button" class="btn small" data-scene-use="${esc(t.key)}">用此模板创建</button></div><p>${esc(t.description)}</p><div class="orch-flow">${flow}</div></article>`;
    }).join('');
    const pipelineCards = pipelines.length ? pipelines.map((p) => `<article class="orch-scene-card" data-pipeline-card data-pipeline-id="${esc(p.id)}"><div class="spread"><div><strong>${esc(p.name)}</strong> <span class="sub-text">v${p.version} · ${esc(p.sceneKey)}</span></div><div class="btn-row"><button type="button" class="btn small" data-pipeline-run="${esc(p.id)}">运行</button><button type="button" class="btn ghost small" data-pipeline-delete="${esc(p.id)}">删除</button></div></div><p>${esc(p.description || '')}</p><div class="orch-flow">${p.nodes.map((n, i) => `<span class="orch-flow-node">${i + 1}. ${esc(n.name || n.key)}</span>${i < p.nodes.length - 1 ? '<span class="orch-flow-arrow">→</span>' : ''}`).join('')}</div><div class="orch-muted">创建人 ${esc(p.createdByName || p.createdBy)} · 更新 ${esc(fmtTime(p.updated))}</div></article>`).join('') : '<div class="empty" data-pipeline-empty>暂无自定义流水线。可将内置场景模板另存为自定义流水线（版本化保存，可一键运行）。</div>';
    return `<section class="collab-section"><h3>业务场景模板（预置智能体组合与有界循环）</h3><div class="collab-list" data-scene-list>${scenes || '<div class="empty">正在读取场景模板…</div>'}</div></section>`
      + `<section class="card collab-section"><h3>我的流水线（版本管理）</h3><div class="collab-inline" style="margin-bottom:6px"><input class="input" id="pipeline-run-goal" maxlength="300" placeholder="运行自定义流水线的目标（可选，默认使用流水线名称）"></div><form class="collab-inline" data-pipeline-save-form><select class="select" id="pipeline-save-scene">${templates.map((t) => `<option value="${esc(t.key)}">${esc(t.name)}</option>`).join('')}</select><input class="input" id="pipeline-save-name" maxlength="60" placeholder="自定义流水线名称（例如：采购评审公文流水线）"><button type="submit" class="btn small" id="pipeline-save-submit">另存为自定义流水线</button></form><p class="sub-text">另存将保存模板节点、边与版本；可基于流水线一键创建运行。自定义节点编排可通过 /api/orch pipeline-save 扩展（节点校验智能体与技能绑定）。</p><div class="collab-list" data-pipeline-list>${pipelineCards}</div></section>`;
  }

  // ---------- 项目知识库 ----------
  function renderKnowledgeHtml() {
    const items = state.knowledge || [];
    const cards = items.length ? items.map((k) => `<article class="orch-im-card" data-knowledge-item data-knowledge-id="${esc(k.id)}" data-knowledge-status="${esc(k.status)}"><div class="spread"><div class="collab-item-meta">${badge(k.status, k.status === '已确认' ? 'pass' : 'warn')}${badge(k.category, 'muted')}<strong>${esc(k.title)}</strong></div><span class="sub-text">${esc(k.createdByName || k.createdBy)} · ${esc(fmtTime(k.created))}</span></div><p class="sub-text">${esc(k.summary || '')}</p><div class="agent-skills">${(k.tags || []).map((t) => `<span class="agent-chip">${esc(t)}</span>`).join('')}</div><details><summary>查看案例全文</summary><pre class="intel-quote">${esc(String(k.content || '').slice(0, 1800))}</pre></details>${k.status === '待确认' ? `<div class="btn-row"><button type="button" class="btn small" data-knowledge-confirm="${esc(k.id)}">确认并沉淀到项目知识库</button></div>` : `<div class="orch-muted">已确认：${esc(k.confirmedBy || '')} · ${esc(fmtTime(k.confirmedAt))}</div>`}</article>`).join('') : '<div class="empty" data-knowledge-empty>暂无知识条目。流水线完成「知识沉淀」节点后会自动生成待确认案例。</div>';
    const results = state.searchResults ? (state.searchResults.length ? state.searchResults.map((k) => `<div class="orch-im-card" data-knowledge-search-result data-knowledge-id="${esc(k.id)}"><strong>${esc(k.title)}</strong><p class="sub-text">${esc(k.summary || '')}</p><div class="orch-muted">标签：${esc((k.tags || []).join('、'))} · 确认人 ${esc(k.confirmedBy || '')}</div></div>`).join('') : '<div class="empty" data-knowledge-search-empty>未在已确认项目知识库中检索到相关内容。</div>') : '';
    return `<section class="card collab-section"><h3>项目知识库（经确认的业务知识与案例）</h3><p class="sub-text">流水线「知识沉淀」节点自动生成待确认条目；仅人工确认后的条目进入检索与企业共享知识库。知识库按场景、引擎、标签沉淀可复用经验。</p>`
      + `<form class="collab-inline" data-knowledge-search-form><input class="input" id="knowledge-search" maxlength="100" placeholder="检索已确认知识，例如：采购评审 / 决策循环 / 事实核验" value="${esc(state.searchQuery)}"><button type="submit" class="btn small" id="knowledge-search-submit">检索知识库</button></form>`
      + (state.searchResults !== null ? `<div class="collab-section" data-knowledge-results><h4>检索结果</h4><div class="collab-list">${results}</div></div>` : '') + '</section>'
      + `<section class="collab-section" data-knowledge-list>${cards}</section>`;
  }

  // ---------- IM 与沙箱 ----------
  function renderGovernanceHtml() {
    const ov = state.overview;
    const channels = (ov && ov.channels) || [];
    const channelCards = channels.map((c) => `<article class="orch-policy-card" data-im-channel data-channel-code="${esc(c.code)}" data-channel-configured="${c.configured ? 'true' : 'false'}"><div class="spread"><strong>${esc(c.name)}</strong>${c.configured ? badge('已配置网关', 'pass') : badge('未配置（本地预览）', 'muted')}</div><p class="sub-text">${esc(c.desc)}</p><div class="orch-muted">卡片类型 ${esc(c.cardType)} · 环境变量 ${esc(c.env)}</div></article>`).join('');
    const im = state.imMessages || [];
    const imCards = im.length ? im.map((m) => `<article class="orch-im-card" data-im-message data-im-id="${esc(m.id)}" data-im-status="${esc(m.status)}" data-im-receipt="${esc(m.receiptStatus)}" data-im-card-type="${esc(m.cardType)}"><div class="spread"><div class="collab-item-meta">${badge(m.channel, 'info')}${badge(m.cardType === 'approval' ? '审批卡片' : '通知卡片', m.cardType === 'approval' ? 'warn' : 'muted')}${badge('回执：' + m.receiptStatus, m.receiptStatus === '待回执' ? 'warn' : m.receiptStatus === '已拒绝' ? 'danger' : m.receiptStatus === '无需回执' ? 'muted' : 'pass')}<strong>${esc(m.title)}</strong></div><span class="sub-text">${esc(fmtTime(m.created))}</span></div><div class="orch-muted">接收人 ${esc(m.recipientName || m.recipient)} · 发送状态 ${esc(m.status)}${m.sensitive ? ' · 高敏感仅提示与受控链接' : ''}${m.link ? ' · 链接 ' + esc(m.link) : ''}${m.error ? ' · ' + esc(m.error) : ''}</div>`
      + (m.receiptBy ? `<div class="orch-muted">回执人 ${esc(m.receiptByName || m.receiptBy)} · ${esc(fmtTime(m.receiptAt))}${m.receiptNote ? ' · ' + esc(m.receiptNote) : ''}</div>` : '')
      + (m.receiptStatus === '待回执' ? `<div class="btn-row">${m.cardType === 'approval' ? '<label class="collab-check"><input type="checkbox" data-im-confirm> 二次确认</label>' : ''}<button type="button" class="btn small" data-im-receipt-btn="approve" data-im-id="${esc(m.id)}">批准</button><button type="button" class="btn ghost small" data-im-receipt-btn="reject" data-im-id="${esc(m.id)}">驳回</button><button type="button" class="btn ghost small" data-im-receipt-btn="read" data-im-id="${esc(m.id)}">标记已读</button></div>` : '')
      + `<details><summary>卡片载荷（适配器格式）</summary><pre class="intel-quote">${esc(JSON.stringify(m.content || {}).slice(0, 1200))}</pre></details></article>`).join('') : '<div class="empty" data-im-empty>暂无 IM 卡片消息。</div>';
    const sandbox = state.sandbox || { policies: [], events: [], skills: [], agents: [] };
    const policyCards = (sandbox.policies || []).map((p) => `<article class="orch-policy-card" data-sandbox-policy data-policy-id="${esc(p.id)}" data-policy-agent="${esc(p.agentId || '')}"><div class="spread"><div class="collab-item-meta">${badge(p.builtin ? '内置' : '自定义', 'muted')}<strong>${esc(p.name)}</strong>${p.enabled ? badge('启用', 'pass') : badge('停用', 'muted')}</div><span class="sub-text">作用域：${esc(p.agentId || '全局')}</span></div><p class="sub-text">允许技能：${p.allowedSkills.length ? esc(p.allowedSkills.join('、')) : '全部已注册技能'} · 数据范围：${esc(p.allowedData.join('、'))} · 外部网络：禁止 · 最大循环 ${p.maxLoops} 轮 · Token 上限 ${p.maxTokens} · 步骤上限 ${p.maxSteps}</p></article>`).join('');
    const events = (sandbox.events || []).map((e) => `<div class="orch-muted" data-sandbox-event>[${esc(fmtTime(e.created))}] ${esc(e.actor)} 拒绝：${esc(JSON.stringify(e.detail).slice(0, 180))}</div>`).join('');
    const isAdmin = me().role === '管理员';
    const skillChecks = (sandbox.skills || []).map((s) => `<label class="collab-check"><input type="checkbox" data-sandbox-skill value="${esc(s.key)}"> ${esc(s.name)}（${esc(s.key)}）</label>`).join('');
    return `<section class="card collab-section"><h3>企业 IM 集成（飞书 / 企业微信 / 钉钉）</h3><div class="agent-grid">${channelCards}</div>`
      + '<p class="sub-text">适配器生成平台卡片载荷并支持审批回执；未配置 Webhook/网关时只生成本地预览卡片，不实际访问外部网络。高敏感通知只发提示与受控站内链接，正文不进入卡片载荷。</p>'
      + '<form class="collab-form" data-im-form><div class="agent-form-grid"><div><label class="label" for="im-channel">通道</label><select class="select" id="im-channel">' + channels.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('') + '</select></div>'
      + '<div><label class="label" for="im-recipient">接收人</label><select class="select" id="im-recipient">' + users().map((u) => `<option value="${esc(u.username)}">${esc(u.displayName)}（${esc(u.department || u.role)}）</option>`).join('') + '</select></div>'
      + '<div><label class="label" for="im-level">密级</label><select class="select" id="im-level"><option value="内部">内部</option><option value="机密">机密（仅提示+受控链接）</option></select></div></div>'
      + '<label class="label" for="im-title">卡片标题</label><input class="input" id="im-title" maxlength="120" required placeholder="例如：审批请求 / 会议通知">'
      + '<label class="label" for="im-body">卡片正文（高敏感时不进入载荷）</label><textarea class="input" id="im-body" rows="2" maxlength="1000" placeholder="简要说明"></textarea>'
      + '<div class="agent-form-grid"><div><label class="label" for="im-link">站内受控链接（#/… 或 /…）</label><input class="input" id="im-link" maxlength="200" placeholder="#/orchestration"></div><div style="display:flex;align-items:end;padding-bottom:8px"><label class="collab-check"><input type="checkbox" id="im-receipt-request"> 请求审批/回执按钮</label></div></div>'
      + '<div class="btn-row"><button type="submit" class="btn" id="im-send">生成并投递 IM 卡片</button></div></form></section>'
      + `<section class="collab-section" data-im-list>${imCards}</section>`
      + `<section class="card collab-section"><h3>沙箱隔离策略（权限治理）</h3><p class="sub-text">沙箱限制智能体的技能、数据范围（仅当前账号权限上下文）、禁用外部网络，并限制最大循环轮次、Token 预算与步骤上限；流水线节点运行前逐项校验，拒绝会记录事件并停止运行。</p><div class="collab-list">${policyCards}</div>${events ? `<div class="collab-section" data-sandbox-events><h4>近期沙箱拒绝记录</h4>${events}</div>` : ''}`
      + (isAdmin ? `<details class="card collab-create" data-sandbox-form-panel><summary>新增/更新沙箱策略（管理员）</summary><form class="collab-form" data-sandbox-form><input type="hidden" id="sandbox-id" value="">`
        + '<div class="agent-form-grid"><div><label class="label" for="sandbox-name">策略名称</label><input class="input" id="sandbox-name" maxlength="60" required placeholder="例如：公文智能体受限沙箱"></div>'
        + '<div><label class="label" for="sandbox-agent">作用智能体（留空为全局）</label><select class="select" id="sandbox-agent"><option value="">全局</option>' + (sandbox.agents || []).map((a) => `<option value="${esc(a.id)}">${esc(a.emoji)} ${esc(a.name)}</option>`).join('') + '</select></div></div>'
        + `<div><span class="label">允许技能（不勾选=全部已注册技能）</span><div class="agent-checklist">${skillChecks}</div></div>`
        + '<div class="agent-form-grid"><div><label class="label" for="sandbox-loops">最大循环轮次</label><input class="input" id="sandbox-loops" type="number" min="0" max="10" value="3"></div><div><label class="label" for="sandbox-tokens">Token 上限</label><input class="input" id="sandbox-tokens" type="number" min="100" max="200000" value="30000"></div><div><label class="label" for="sandbox-steps">步骤上限</label><input class="input" id="sandbox-steps" type="number" min="1" max="30" value="15"></div></div>'
        + '<div class="btn-row"><button type="submit" class="btn" id="sandbox-save">保存沙箱策略</button></div></form></details>' : '<p class="sub-text">仅管理员可新增/修改沙箱策略。</p>')
      + '</section>';
  }

  function renderBody() {
    page.classList.toggle('studio-open', state.tab === 'studio');
    if (state.tab === 'studio') {
      bodyEl.innerHTML = '<div class="flow-studio"></div>';
      void window.flowStudio(bodyEl.firstChild, api, esc, toast);
    } else if (state.tab === 'runs') bodyEl.innerHTML = renderRunsHtml();
    else if (state.tab === 'a2a') bodyEl.innerHTML = renderA2aHtml();
    else if (state.tab === 'models') bodyEl.innerHTML = renderModelsHtml();
    else if (state.tab === 'templates') bodyEl.innerHTML = renderTemplatesHtml();
    else if (state.tab === 'knowledge') bodyEl.innerHTML = renderKnowledgeHtml();
    else if (state.tab === 'governance') bodyEl.innerHTML = renderGovernanceHtml();
  }
  function renderAll() { renderTabs(); renderStats(); renderBody(); }

  async function loadOverview() {
    state.overview = await api('overview');
    state.engines = state.overview.engines || [];
    state.engineRouting = { primary: state.engines.find((e) => e.name === state.overview.engineSummary.primary) || null, fallbacks: state.engines.filter((e) => state.overview.engineSummary.fallbacks.includes(e.name)) };
  }
  async function loadRuns() { state.runs = (await api('run-list')).items || []; }
  async function loadAgents() { try { state.agents = (await window.API.post('/api/agent', { action: 'agents-list' })).agents || []; } catch { state.agents = []; } }
  async function loadTemplates() { state.templates = (await api('pipeline-templates')).templates || []; state.pipelines = (await api('pipeline-list')).pipelines || []; }
  async function loadMessages() {
    const res = await api('a2a-list');
    state.messages = res.messages || [];
  }
  async function loadKnowledge() { state.knowledge = (await api('knowledge-list')).items || []; }
  async function loadIm() { state.imMessages = (await api('im-list')).messages || []; }
  async function loadSandbox() { state.sandbox = await api('sandbox-list'); }
  async function loadEvalHistory() { state.evalHistory = (await api('quality-runs')).items || []; }

  async function switchTab(tab) {
    if (!TABS.some(([key]) => key === tab)) return;
    state.tab = tab;
    await act(async () => {
      await loadOverview();
      if (tab === 'runs') await loadRuns();
      if (tab === 'a2a') { await Promise.all([loadRuns(), loadAgents(), loadMessages()]); }
      if (tab === 'models') { state.engines = state.overview.engines; state.engineRouting = { primary: state.engines.find((e) => e.name === state.overview.engineSummary.primary) || null, fallbacks: state.engines.filter((e) => state.overview.engineSummary.fallbacks.includes(e.name)) }; await loadEvalHistory(); }
      if (tab === 'templates') await loadTemplates();
      if (tab === 'knowledge') await loadKnowledge();
      if (tab === 'governance') await Promise.all([loadIm(), loadSandbox()]);
    });
    renderAll();
  }

  // ---------- 事件 ----------
  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const tab = attr('data-orch-tab');
    if (tab) { await switchTab(tab); return; }
    if (target.closest('[data-orch-refresh]')) {
      await act(async () => {
        await loadOverview();
        if (state.tab === 'runs') { await loadRuns(); if (state.run) state.run = (await api('run-detail', { runId: state.run.id })).run; }
        if (state.tab === 'a2a') await loadMessages();
        if (state.tab === 'models') await loadEvalHistory();
        if (state.tab === 'templates') await loadTemplates();
        if (state.tab === 'knowledge') await loadKnowledge();
        if (state.tab === 'governance') { await loadIm(); await loadSandbox(); }
      }, '已刷新');
      renderAll();
      return;
    }
    const sample = attr('data-orch-sample');
    if (sample) {
      const scene = attr('data-orch-scene');
      if (scene) { state.selectedScene = scene; renderBody(); }
      const g = find('#orch-goal'); if (g) g.value = sample;
      return;
    }
    const runOpen = attr('data-orch-run-open');
    if (runOpen) {
      const res = await act(async () => await api('run-detail', { runId: runOpen }));
      if (res) { state.run = res.run; renderBody(); }
      return;
    }
    if (target.closest('[data-orch-run-step]') && state.run) {
      const res = await act(async () => { const r = await api('run-step', { runId: state.run.id }); state.run = r.run; await loadRuns(); await loadOverview(); return r; }, '');
      if (res) toast(res.action === 'paused' ? '已到审批节点，等待人工确认' : res.action === 'completed' ? '流水线已完成' : res.action === 'failed' ? '流水线失败或有节点失败' : res.action === 'looped' ? '复核未通过，已自动退回修订（有界循环）' : '已执行一个节点', res.action === 'failed' ? 'error' : 'ok');
      renderAll();
      return;
    }
    if (target.closest('[data-orch-run-execute]') && state.run) {
      const res = await act(async () => { const r = await api('run-execute', { runId: state.run.id }); state.run = r.run; await loadRuns(); await loadOverview(); return r; }, '');
      if (res) toast(res.action === 'paused' ? '流水线暂停：等待人工审批（已生成 IM 审批卡片）' : res.action === 'completed' ? '流水线已完成' : res.action === 'failed' ? '流水线失败，请查看失败节点' : '流水线已执行', res.action === 'failed' ? 'error' : 'ok');
      renderAll();
      return;
    }
    const approveId = attr('data-orch-approve');
    const rejectId = attr('data-orch-reject');
    if ((approveId || rejectId) && state.run) {
      const confirmEl = find('[data-orch-confirm]');
      const res = await act(async () => { const r = await api('run-approve', { runId: state.run.id, nodeId: approveId || rejectId, approved: !!approveId, confirm: !!(confirmEl && confirmEl.checked), note: '' }); state.run = r.run; await loadRuns(); await loadOverview(); return r; }, approveId ? '已批准，可继续运行' : '已驳回');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-orch-run-cancel]') && state.run) {
      const res = await act(async () => { const r = await api('run-cancel', { runId: state.run.id }); state.run = r.run; await loadRuns(); await loadOverview(); return r; }, '流水线已取消');
      if (res) renderAll();
      return;
    }
    if (target.closest('[data-orch-run-retry]') && state.run) {
      const res = await act(async () => { const r = await api('run-retry', { runId: state.run.id }); state.run = r.run; await loadRuns(); await loadOverview(); return r; }, '已重置失败节点，可重新执行');
      if (res) renderAll();
      return;
    }
    // 引擎
    const toggleEngine = attr('data-engine-toggle');
    if (toggleEngine) {
      const engine = (state.engines || []).find((e) => e.id === toggleEngine);
      const res = await act(async () => await api('engine-toggle', { id: toggleEngine, enabled: !(engine && engine.enabled) }), '');
      if (res) { state.engines = res.engines; state.engineRouting = res.routing; toast('引擎已' + (res.engine && res.engine.enabled ? '启用' : '停用'), 'ok'); await loadOverview(); renderAll(); }
      return;
    }
    if (target.closest('[data-engine-refresh]')) {
      const res = await act(async () => await api('engine-list'));
      if (res) { state.engines = res.engines; state.engineRouting = res.routing; await loadOverview(); renderAll(); }
      return;
    }
    if (target.closest('[data-orch-eval-run]')) {
      const res = await act(async () => { const r = await api('quality-eval'); state.evalRun = r.run; state.evalHistory = r.history || []; await loadOverview(); return r; }, '');
      if (res) toast('编排质量评测完成：' + res.run.summary.passed + '/' + res.run.summary.total + ' 通过', 'ok');
      renderAll();
      return;
    }
    // A2A
    if (target.closest('[data-a2a-refresh]')) { await act(async () => { await Promise.all([loadRuns(), loadAgents(), loadMessages()]); }); renderAll(); return; }
    // 模板
    const sceneUse = attr('data-scene-use');
    if (sceneUse) { state.selectedScene = sceneUse; state.tab = 'runs'; await act(async () => { await loadRuns(); }); renderAll(); return; }
    const pipeRun = attr('data-pipeline-run');
    if (pipeRun) {
      const pipe = (state.pipelines || []).find((p) => p.id === pipeRun);
      const goalInput = find('#pipeline-run-goal');
      const goal = (goalInput && goalInput.value.trim()) || (pipe ? pipe.name : '自定义流水线');
      const res = await act(async () => {
        const r = await api('run-create', { pipelineId: pipeRun, goal });
        state.run = r.run; state.tab = 'runs'; await loadRuns(); await loadOverview(); return r;
      }, '已按流水线创建运行（待确认）');
      if (res) renderAll();
      return;
    }
    const pipeDel = attr('data-pipeline-delete');
    if (pipeDel) {
      const res = await act(async () => { await api('pipeline-delete', { id: pipeDel }); await loadTemplates(); await loadOverview(); return true; }, '流水线已删除');
      if (res) renderAll();
      return;
    }
    // 知识
    const knConfirm = attr('data-knowledge-confirm');
    if (knConfirm) {
      const res = await act(async () => { const r = await api('knowledge-confirm', { id: knConfirm }); await loadKnowledge(); await loadOverview(); return r; }, '知识条目已确认并进入企业项目知识库');
      if (res) renderAll();
      return;
    }
    // IM
    const imReceipt = attr('data-im-receipt-btn');
    if (imReceipt) {
      const id = attr('data-im-id');
      const card = target.closest('[data-im-message]');
      const confirmEl = card ? card.querySelector('[data-im-confirm]') : null;
      const res = await act(async () => {
        const r = await api('im-receipt', { id, decision: imReceipt, confirm: !!(confirmEl && confirmEl.checked) });
        await loadIm(); await loadOverview();
        if (r.run) { state.run = r.run; state.tab = 'runs'; await loadRuns(); }
        return r;
      }, '回执已记录');
      if (res) { toast(res.message && res.message.receiptStatus ? '回执状态：' + res.message.receiptStatus : '回执已记录', 'ok'); renderAll(); }
      return;
    }
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (sel) => { const el = form.querySelector(sel); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-orch-run-form]')) {
      const sceneKey = val('#orch-scene'); const goal = val('#orch-goal'); const maxLoops = Number(val('#orch-max-loops'));
      if (!goal) { toast('请填写流水线目标', 'error'); return; }
      const res = await act(async () => {
        const r = await api('run-create', { sceneKey, goal, maxLoops: Number.isFinite(maxLoops) ? maxLoops : 3 });
        state.run = r.run; await loadRuns(); await loadOverview(); return r;
      }, '流水线已创建（待确认）');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-a2a-form]')) {
      const runId = val('#a2a-run'); const toAgent = val('#a2a-to'); const subject = val('#a2a-subject'); const body = val('#a2a-body');
      if (!runId) { toast('请先创建流水线运行', 'error'); return; }
      if (!body) { toast('请填写人工指令内容', 'error'); return; }
      const res = await act(async () => { const r = await api('a2a-send', { runId, toAgent, subject: subject || '人工指令', body }); await loadMessages(); return r; }, '人工指令已投递到 A2A 总线');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-broadcast-form]')) {
      const task = val('#broadcast-task'); const question = val('#broadcast-question');
      if (!question) { toast('请填写方案/任务描述', 'error'); return; }
      const res = await act(async () => { const r = await api('broadcast-run', { task, question }); state.broadcast = r.broadcast; state.engines = r.engines || state.engines; await loadOverview(); state.engines = state.overview.engines; return r; }, '多引擎广播竞争完成');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-pipeline-save-form]')) {
      const sceneKey = val('#pipeline-save-scene'); const name = val('#pipeline-save-name');
      if (!name) { toast('请填写流水线名称', 'error'); return; }
      const tpl = (state.templates || []).find((t) => t.key === sceneKey);
      if (!tpl) { toast('场景模板不存在', 'error'); return; }
      const nodes = tpl.nodes.map((n, i) => ({ seq: i + 1, key: n.key, name: n.name, type: n.type, stage: n.stage, description: n.description, agentId: n.agentId || '', skill: n.skill || '', task: n.task || '', mode: n.mode || '', loopTo: n.loopTo || '', maxLoops: n.maxLoops, confirmRequired: !!n.confirmRequired, channel: n.channel || 'auto' }));
      const res = await act(async () => { const r = await api('pipeline-save', { name, description: tpl.description, sceneKey, nodes, edges: tpl.edges }); await loadTemplates(); await loadOverview(); return r; }, '自定义流水线已保存');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-knowledge-search-form]')) {
      const q = val('#knowledge-search');
      state.searchQuery = q;
      const res = await act(async () => await api('knowledge-search', { q }));
      if (res) { state.searchResults = res.items || []; renderAll(); }
      return;
    }
    if (form.matches('[data-im-form]')) {
      const payload = { action: 'im-send', channel: val('#im-channel'), recipient: val('#im-recipient'), title: val('#im-title'), body: val('#im-body'), link: val('#im-link'), level: val('#im-level'), requestReceipt: !!(form.querySelector('#im-receipt-request') || {}).checked };
      const res = await act(async () => { const r = await api('im-send', payload); await loadIm(); await loadOverview(); return r; }, 'IM 卡片已生成');
      if (res) { toast('卡片状态：' + (res.message.status || '') + '（' + (res.message.receiptStatus || '') + '）', 'ok'); renderAll(); }
      return;
    }
    if (form.matches('[data-sandbox-form]')) {
      const allowedSkills = Array.from(form.querySelectorAll('[data-sandbox-skill]:checked')).map((el) => el.value);
      const payload = { action: 'sandbox-save', id: val('#sandbox-id') || undefined, name: val('#sandbox-name'), agentId: val('#sandbox-agent'), allowedSkills, maxLoops: Number(val('#sandbox-loops')), maxTokens: Number(val('#sandbox-tokens')), maxSteps: Number(val('#sandbox-steps')) };
      const res = await act(async () => { const r = await api('sandbox-save', payload); await loadSandbox(); await loadOverview(); return r; }, '沙箱策略已保存');
      if (res) renderAll();
      return;
    }
  });

  page.addEventListener('change', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('#orch-scene')) { state.selectedScene = target.value; return; }
  });

  try {
    await loadOverview();
    if (state.tab === 'runs') await loadRuns();
    if (state.tab === 'a2a') await Promise.all([loadRuns(), loadAgents(), loadMessages()]);
    if (state.tab === 'models') await loadEvalHistory();
    if (state.tab === 'templates') await loadTemplates();
    if (state.tab === 'knowledge') await loadKnowledge();
    if (state.tab === 'governance') await Promise.all([loadIm(), loadSandbox()]);
    const initialRun = params.get('run');
    if (initialRun) {
      try { state.run = (await api('run-detail', { runId: initialRun })).run; state.tab = 'runs'; } catch { /* ignore */ }
    }
    renderAll();
  } catch (error) {
    bodyEl.innerHTML = '<div class="notice block" data-orch-error>' + esc(error.message || String(error)) + '</div>';
  }
};

window.Views = window.Views || {};
window.Views.orchestration = async function orchestrationView(root) {
  await window.orchestrationCenter(root);
};
