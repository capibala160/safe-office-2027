// @ts-nocheck
'use strict';

// AI 原生协同与编排共享引擎（v0.88，Grape 式智能体流水线）：
// 场景模板（智能公文循环/智能决策循环/智能监控循环）、事件驱动 A2A 交接消息、
// 多引擎广播竞争评分（含否决条件与维度差异）、有界自主循环控制、引擎健康评分与路由/故障切换、
// 沙箱策略判定、IM 消息卡片（飞书/企业微信/钉钉）与受控链接、流水线可观测汇总、项目知识沉淀与固定样本评测。
(function () {
  const BROADCAST_WEIGHTS = Object.freeze({
    事实准确性: 0.30, 证据充分性: 0.25, 合规性: 0.20, 方案完整性: 0.10, 可执行性: 0.10, 响应成本与效率: 0.05,
  });
  const DIMENSIONS = Object.keys(BROADCAST_WEIGHTS);
  const VETO_FLAGS = ['事实错误', '权限越界', '重大合规问题'];
  const IM_CHANNELS = [
    { code: 'feishu', name: '飞书', cardType: 'interactive', env: 'SAFE_OFFICE_IM_FEISHU_WEBHOOK', desc: '消息卡片 + 审批按钮回调（需配置机器人 Webhook / 网关）' },
    { code: 'wecom', name: '企业微信', cardType: 'template_card', env: 'SAFE_OFFICE_IM_WECOM_WEBHOOK', desc: '模板卡片 + 审批回执（需配置群机器人 / 应用网关）' },
    { code: 'dingtalk', name: '钉钉', cardType: 'actionCard', env: 'SAFE_OFFICE_IM_DINGTALK_WEBHOOK', desc: 'ActionCard 卡片 + 审批回执（需配置机器人 Webhook / 网关）' },
  ];

  /** 场景模板：节点类型 agent / broadcast / crosscheck / approval / execute / knowledge / im。 */
  const SCENES = [
    {
      key: 'doc-loop', name: '智能公文循环', priority: 'P0',
      description: '自动起草 → 多智能体审查 → 未通过自动生成修订稿（有界循环，默认最多 3 轮）→ 人工审批（支持 IM 卡片回执）→ 发布预览（L4 不自动发布）→ 项目知识沉淀。',
      nodes: [
        { key: 'draft', name: '自动起草', type: 'agent', agentId: 'writing', skill: 'draft.generate', stage: '起草', description: '公文智能体基于组织上下文与授权记忆生成草稿', confirmRequired: false },
        { key: 'review', name: '多智能体审查', type: 'crosscheck', mode: 'draft', agentId: 'review', skill: 'discussion.run', stage: '审查', loopTo: 'draft', maxLoops: 3, description: '审查智能体多专业会审；发现未回应事项或高风险时自动生成修订稿并复审（限制循环次数）' },
        { key: 'approval', name: '人工审批', type: 'approval', stage: '审批', confirmRequired: true, description: '创建人或管理员确认；可通过站内或飞书/企业微信/钉钉审批卡片回执批准或驳回' },
        { key: 'publish', name: '发布预览', type: 'execute', agentId: 'comm', skill: 'outward.send', stage: '执行', confirmRequired: true, description: 'L4 审批后执行：智能体不自动发布/外发，仅记录审批并提示人工在对应模块发布' },
        { key: 'knowledge', name: '知识沉淀', type: 'knowledge', stage: '沉淀', description: '自动生成待确认项目知识条目，人工确认后进入企业项目知识库' },
      ],
      edges: [['draft', 'review'], ['review', 'approval'], ['approval', 'publish'], ['publish', 'knowledge']],
    },
    {
      key: 'decision-loop', name: '智能决策循环', priority: 'P0',
      description: '组织上下文收集 → 多引擎广播竞争（事实优先/合规优先/平衡决策/方案创新独立生成方案并综合评价择优）→ 财务成本风险分析 → 反向审查质疑（验证未通过退回重新竞争，有界循环）→ 决策智能体综合建议 → 人工确认 → 执行预览 → 复盘与知识沉淀。',
      nodes: [
        { key: 'collect', name: '收集组织上下文', type: 'agent', agentId: 'knowledge', skill: 'knowledge.search', stage: '收集', description: '知识智能体按权限检索企业制度、项目资料、会议与历史决策' },
        { key: 'proposals', name: '多引擎竞争方案', type: 'broadcast', task: 'decision', engines: 'all', stage: '竞争', description: '多个本地规则引擎独立生成方案，按六维权重评分并执行否决校验' },
        { key: 'analysis', name: '成本/风险/收益分析', type: 'agent', agentId: 'finance', skill: 'risk.quantify', stage: '分析', description: '财务智能体量化预算、风险等级与涉及金额' },
        { key: 'redteam', name: '反向审查质疑', type: 'crosscheck', mode: 'decision', agentId: 'redteam', skill: 'discussion.run', stage: '复核', loopTo: 'proposals', maxLoops: 2, description: '反向审查智能体检查竞争胜出方案是否有否决项与证据缺口；未通过则退回重新竞争（限制轮次）' },
        { key: 'synthesis', name: '决策综合建议', type: 'agent', agentId: 'decision', skill: 'decision.analyze', stage: '建议', description: '决策智能体汇总竞争评分、风险与反向审查意见形成建议（不构成正式决定）' },
        { key: 'approval', name: '人工确认', type: 'approval', stage: '确认', confirmRequired: false, description: '由负责人/创建人/管理员人工确认；支持 IM 卡片回执' },
        { key: 'execute', name: '执行与复盘准备', type: 'execute', agentId: 'supervision', skill: 'task.track', stage: '执行', description: '审批后生成执行跟进建议与复盘要点（不自动创建正式任务）' },
        { key: 'knowledge', name: '经验沉淀', type: 'knowledge', stage: '沉淀', description: '将已确认决策与竞争差异沉淀为项目知识案例（待确认）' },
      ],
      edges: [['collect', 'proposals'], ['proposals', 'analysis'], ['analysis', 'redteam'], ['redteam', 'synthesis'], ['synthesis', 'approval'], ['approval', 'execute'], ['execute', 'knowledge']],
    },
    {
      key: 'monitor-loop', name: '智能监控循环', priority: 'P0',
      description: '监控智能体发现异常 → 安全智能体判断风险等级 → 知识智能体匹配制度 → 通信智能体通过 IM 卡片通知责任人 → 督办智能体跟踪整改 → 复核智能体验证整改结果（未闭环时循环跟踪，有界）→ 事件统一归档沉淀。',
      nodes: [
        { key: 'detect', name: '发现异常', type: 'agent', agentId: 'monitor', skill: 'monitor.inspect', stage: '发现', description: '监控智能体在授权区域巡检未闭环事件与设备异常' },
        { key: 'grade', name: '风险等级判断', type: 'agent', agentId: 'security', skill: 'security.check', stage: '定级', description: '安全智能体核验权限边界、敏感信息与风险等级' },
        { key: 'policy', name: '匹配制度依据', type: 'agent', agentId: 'knowledge', skill: 'knowledge.search', stage: '制度', description: '知识智能体匹配相关制度条款与版本' },
        { key: 'notify', name: '通知责任人', type: 'im', channel: 'auto', stage: '通知', description: '通信智能体生成 IM 卡片并通知责任人（高敏感只发提示与受控链接）' },
        { key: 'supervise', name: '跟踪整改', type: 'agent', agentId: 'supervision', skill: 'task.track', stage: '督办', description: '督办智能体跟踪整改任务进度与逾期' },
        { key: 'verify', name: '复核验证', type: 'crosscheck', mode: 'monitor', agentId: 'review', skill: 'evidence.verify', stage: '复核', loopTo: 'supervise', maxLoops: 2, description: '复核智能体验证整改结果；存在未闭环事项时退回督办继续跟踪（限制轮次）' },
        { key: 'archive', name: '事件归档', type: 'knowledge', stage: '归档', description: '将事件处置过程归档为待确认项目知识案例' },
      ],
      edges: [['detect', 'grade'], ['grade', 'policy'], ['policy', 'notify'], ['notify', 'supervise'], ['supervise', 'verify'], ['verify', 'archive']],
    },
  ];

  /** @param {string} sceneKey */
  function sceneOf(sceneKey) { return SCENES.find((s) => s.key === sceneKey) || null; }

  /**
   * 生成流水线运行节点（含顺序、依赖、最大循环轮次）。
   * @param {string} sceneKey @param {string} goal @param {{maxLoops?:number}} [options]
   */
  function planPipeline(sceneKey, goal, options = {}) {
    const scene = sceneOf(sceneKey);
    if (!scene) return null;
    const edges = (scene.edges || []).map(([from, to]) => ({ from, to }));
    const nodes = scene.nodes.map((node, index) => {
      const prev = scene.edges.find(([, to]) => to === node.key);
      return {
        seq: index + 1, key: node.key, name: node.name, type: node.type, stage: node.stage || '执行', description: node.description || '',
        agentId: node.agentId || '', skill: node.skill || '', task: node.task || '', mode: node.mode || '', channel: node.channel || '',
        loopTo: node.loopTo || '', maxLoops: node.maxLoops !== undefined ? node.maxLoops : 3,
        confirmRequired: !!node.confirmRequired, engines: node.engines || '', dependsOn: prev ? [prev[0]] : [],
      };
    });
    const requestedLoops = Number(options.maxLoops);
    const maxLoops = Number.isFinite(requestedLoops) && requestedLoops >= 0 && requestedLoops <= 10 ? Math.floor(requestedLoops) : Math.min(3, Math.max(...nodes.map((n) => n.maxLoops || 0), 0) || 3);
    return { sceneKey: scene.key, sceneName: scene.name, goal: String(goal || '').trim(), description: scene.description, nodes, edges, maxLoops };
  }

  // ---------- A2A 消息 ----------
  /** @param {{from:string,to:string,kind:string,subject:string,payload?:any,evidence?:any[],correlationId?:string,runId?:string}} spec */
  function makeA2aMessage(spec) {
    return {
      from: String(spec.from || 'orchestrator'), to: String(spec.to || 'orchestrator'),
      kind: ['任务交接', '结果回传', '证据', '质询', '复核请求', '复核意见', '复核结果', '通知', '裁决', '人工指令'].includes(spec.kind) ? spec.kind : '通知',
      subject: String(spec.subject || '').slice(0, 160),
      payload: spec.payload && typeof spec.payload === 'object' ? spec.payload : {},
      evidence: Array.isArray(spec.evidence) ? spec.evidence.slice(0, 6) : [],
      correlationId: String(spec.correlationId || spec.runId || ''),
      runId: String(spec.runId || ''),
    };
  }

  // ---------- 多引擎广播竞争评分 ----------
  /** @param {any} candidate */
  function scoreCandidate(candidate) {
    const dims = (candidate && candidate.dims) || {};
    const vetoFlags = Array.isArray(candidate && candidate.vetoFlags) ? candidate.vetoFlags.filter((f) => VETO_FLAGS.includes(f)) : (candidate && candidate.vetoFlag && VETO_FLAGS.includes(candidate.vetoFlag) ? [candidate.vetoFlag] : []);
    let total = 0;
    /** @type {Record<string, number>} */
    const breakdown = {};
    for (const key of DIMENSIONS) {
      const raw = Number(dims[key]);
      const score = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0;
      const weighted = Math.round(score * (BROADCAST_WEIGHTS[key] || 0) * 100) / 100;
      breakdown[key] = weighted;
      total += score * (BROADCAST_WEIGHTS[key] || 0);
    }
    total = Math.round(total * 100) / 100;
    const qualified = vetoFlags.length === 0;
    return { total, breakdown, vetoFlags, qualified, veto: !qualified };
  }

  /** @param {string[]} [vetoFlags] @param {{complianceIssue?:string}} [info] */
  function vetoReasonsOf(vetoFlags, info = {}) {
    const reasons = [];
    for (const flag of (vetoFlags || [])) {
      if (flag === '事实错误') reasons.push('存在无法在可访问材料中定位或相互矛盾的事实引用');
      else if (flag === '权限越界') reasons.push('方案要求访问或操作超出当前账号权限范围的数据/接口');
      else if (flag === '重大合规问题') reasons.push(info.complianceIssue || '触发重大合规风险（如规避审批/个人账户/敏感数据外发）');
      else reasons.push(String(flag));
    }
    return reasons;
  }

  /**
   * 广播竞争排名：否决候选不参与优胜，展示评分、维度差异、依据与推荐理由。
   * @param {any[]} candidates
   */
  function rankBroadcast(candidates) {
    const list = (candidates || []).map((cand, index) => {
      const scored = scoreCandidate(cand);
      return {
        ...cand, index, ...scored,
        vetoReasons: vetoReasonsOf(scored.vetoFlags, cand),
        rank: 0, recommended: false,
      };
    });
    const qualified = list.filter((c) => c.qualified).sort((a, b) => b.total - a.total || a.index - b.index);
    const disqualified = list.filter((c) => !c.qualified).sort((a, b) => b.total - a.total || a.index - b.index);
    const ranked = [...qualified, ...disqualified];
    ranked.forEach((c, i) => { c.rank = i + 1; c.recommended = i === 0 && c.qualified; });
    const winner = qualified[0] || null;
    const validity = qualified.length ? qualified : [];
    const differences = DIMENSIONS.map((dimension) => {
      const values = validity.map((c) => ({ engineId: c.engineId, engineName: c.engineName, value: Number((c.dims || {})[dimension]) || 0 })).sort((a, b) => b.value - a.value);
      const best = values[0] || null;
      const worst = values[values.length - 1] || null;
      return { dimension, spread: best && worst ? Math.round((best.value - worst.value) * 100) / 100 : 0, best, worst };
    });
    const allVetoed = qualified.length === 0;
    const recommendation = allVetoed
      ? '全部候选触发否决条件，不推荐直接采用；请补充依据/完成审批后重新竞争或人工决策。'
      : `推荐「${winner.engineName}」方案：综合得分 ${winner.total}（${DIMENSIONS.map((d) => d + ' ' + ((winner.dims || {})[d] || 0)).join(' / ')}）。` + (disqualified.length ? ` 另有 ${disqualified.length} 个候选触发否决（${disqualified.map((c) => c.engineName + '：' + c.vetoFlags.join('、')).join('；')}）。` : '');
    return { ranked, winner, differences, allVetoed, recommendation, weights: { ...BROADCAST_WEIGHTS }, vetoFlags: VETO_FLAGS.slice() };
  }

  // ---------- 自主循环控制 ----------
  /**
   * 有界循环决策：通过 / 退回修订 / 达到上限需人工。
   * @param {{passed:boolean, loopCount:number, maxLoops:number}} state
   */
  function loopDecision(state) {
    const passed = !!(state && state.passed);
    const loopCount = Math.max(0, Number(state && state.loopCount) || 0);
    const maxLoops = Math.max(0, Number(state && state.maxLoops) || 0);
    if (passed) return { action: 'pass', loopCount, maxLoops };
    if (loopCount < maxLoops) return { action: 'revise', loopCount: loopCount + 1, maxLoops };
    return { action: 'exhausted', loopCount, maxLoops };
  }

  // ---------- 引擎健康评分与路由 ----------
  /**
   * 引擎健康评分 = 可用性 45% + 质量 25% + 延迟 20% + 成本 10%。
   * @param {{enabled?:boolean,calls?:number,success?:number,avgLatencyMs?:number,quality?:number,costPerCall?:number}} stat
   */
  function scoreEngineHealth(stat) {
    const s = stat || {};
    if (s.enabled === false) return { score: 0, status: '已停用', availability: 0, latencyScore: 0, quality: 0, costScore: 0 };
    const calls = Number(s.calls) || 0;
    const availability = calls > 0 ? Math.max(0, Math.min(1, (Number(s.success) || 0) / calls)) : 1;
    const quality = calls > 0 && Number.isFinite(Number(s.quality)) ? Math.max(0, Math.min(1, Number(s.quality))) : 0.75;
    const latencyMs = Math.max(0, Number(s.avgLatencyMs) || 0);
    const latencyScore = Math.max(0, Math.min(1, 1 - latencyMs / 5000));
    const cost = Math.max(0, Number(s.costPerCall) || 0);
    const costScore = Math.max(0, Math.min(1, 1 - cost / 0.5));
    const score = Math.round((availability * 0.45 + quality * 0.25 + latencyScore * 0.20 + costScore * 0.10) * 100);
    let status = '健康';
    if (availability < 0.5 || score < 50) status = '不可用';
    else if (availability < 0.8 || score < 70) status = '降级';
    return { score, status, availability: Math.round(availability * 1000) / 1000, latencyScore: Math.round(latencyScore * 1000) / 1000, quality: Math.round(quality * 1000) / 1000, costScore: Math.round(costScore * 1000) / 1000 };
  }

  /**
   * 按健康分排序引擎并生成路由链（主引擎 + 故障切换后备）。
   * @param {any[]} engines
   */
  function rankEngines(engines) {
    const list = (engines || []).map((e) => {
      const health = e.health || scoreEngineHealth(e);
      return { ...e, health };
    });
    const usable = list.filter((e) => e.enabled !== false && e.health.status !== '已停用' && e.health.status !== '不可用').sort((a, b) => b.health.score - a.health.score || String(a.id).localeCompare(String(b.id)));
    const degraded = list.filter((e) => e.enabled !== false && e.health.status === '降级');
    return { primary: usable[0] || null, fallbacks: [...usable.slice(1), ...degraded].filter((e, i, arr) => arr.findIndex((x) => x.id === e.id) === i), all: list };
  }

  /** @param {any[]} engines @param {number} [count] */
  function chooseEngines(engines, count = 3) {
    const ranked = rankEngines(engines);
    const chain = [ranked.primary, ...ranked.fallbacks].filter(Boolean);
    const unique = chain.filter((e, i, arr) => arr.findIndex((x) => x.id === e.id) === i);
    return { selected: unique.slice(0, Math.max(1, count)), failover: unique.slice(Math.max(1, count)), routing: { primary: unique[0] ? unique[0].id : '', fallbacks: unique.slice(1).map((e) => e.id), scores: Object.fromEntries(unique.map((e) => [e.id, e.health.score])) } };
  }

  // ---------- 沙箱策略 ----------
  /**
   * @param {any} policy @param {{agentId?:string, skill?:string, dataScope?:string, network?:boolean, tokens?:number, steps?:number}} request
   */
  function sandboxAllows(policy, request) {
    if (!policy || policy.enabled === false || policy.enabled === 0) return { allowed: true, reasons: [] };
    const reasons = [];
    const agent = String(request.agentId || '');
    if (policy.agentId || policy.agent_id) {
      if (String(policy.agentId || policy.agent_id) !== agent) return { allowed: true, reasons: [] };
    }
    const skills = Array.isArray(policy.allowedSkills) ? policy.allowedSkills : (Array.isArray(policy.allowed_skills) ? policy.allowed_skills : []);
    if (skills.length && request.skill && !skills.includes(request.skill)) reasons.push(`技能「${request.skill}」不在沙箱允许列表（${skills.join('、')}）`);
    const data = Array.isArray(policy.allowedData) ? policy.allowedData : (Array.isArray(policy.allowed_data) ? policy.allowed_data : ['current-account']);
    if (request.dataScope && !data.includes(request.dataScope)) reasons.push(`数据范围「${request.dataScope}」不在沙箱允许列表（${data.join('、')}）`);
    const networkAllowed = !!(policy.networkAllowed || policy.network_allowed);
    if (request.network === true && !networkAllowed) reasons.push('沙箱禁止访问外部网络');
    const maxTokens = Number(policy.maxTokens || policy.max_tokens || 0);
    if (maxTokens > 0 && Number(request.tokens || 0) > maxTokens) reasons.push(`Token 预算 ${request.tokens} 超出沙箱上限 ${maxTokens}`);
    const maxSteps = Number(policy.maxSteps || policy.max_steps || 0);
    if (maxSteps > 0 && Number(request.steps || 0) > maxSteps) reasons.push(`步骤数 ${request.steps} 超出沙箱上限 ${maxSteps}`);
    return { allowed: reasons.length === 0, reasons };
  }

  // ---------- IM 卡片与受控链接 ----------
  /** @param {string} link */
  function isInternalLink(link) {
    const value = String(link || '');
    if (!value) return true;
    if (/[\r\n]/.test(value)) return false;
    if (value.startsWith('//')) return false;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
    return value.startsWith('#/') || value.startsWith('/');
  }

  /**
   * 构建 IM 消息卡片（飞书 / 企业微信 / 钉钉适配载荷）。高敏感只保留提示文案与受控链接。
   * @param {string} channel @param {any} spec
   */
  function buildImCard(channel, spec) {
    const s = spec || {};
    const sensitive = s.sensitive === true;
    const title = String(s.title || '协同通知').slice(0, 120);
    const body = sensitive ? '【高敏感提示】内容请在授权系统内查看：' + (s.link ? String(s.link) : '') : String(s.body || '').slice(0, 1000);
    const link = isInternalLink(s.link || '') ? String(s.link || '') : '';
    const base = { title, body, link, urgency: s.urgency || '普通', receipt: s.requestReceipt === true, runId: s.runId || '', nodeId: s.nodeId || '' };
    if (channel === '飞书' || channel === 'feishu') {
      return { msg_type: 'interactive', card: { config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: title }, template: s.urgency === '紧急' ? 'red' : s.urgency === '重要' ? 'orange' : 'blue' }, elements: [{ tag: 'div', text: { tag: 'lark_md', content: body } }, ...(link ? [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '在授权系统内查看' }, type: 'primary', url: link }] }] : []), ...(base.receipt ? [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '批准' }, type: 'primary', value: { decision: 'approve', runId: base.runId, nodeId: base.nodeId } }, { tag: 'button', text: { tag: 'plain_text', content: '驳回' }, type: 'danger', value: { decision: 'reject', runId: base.runId, nodeId: base.nodeId } }] }] : [])] } };
    }
    if (channel === '企业微信' || channel === 'wecom') {
      return { msgtype: 'template_card', template_card: { card_type: 'button_interaction', main_title: { title, desc: s.urgency || '普通' }, sub_title_text: body, ...(link ? { jump_list: [{ type: 1, url: link, title: '在授权系统内查看' }] } : []), ...(base.receipt ? { button_list: [{ text: '批准', style: 1, key: `approve:${base.runId}:${base.nodeId}` }, { text: '驳回', style: 2, key: `reject:${base.runId}:${base.nodeId}` }] } : []) } };
    }
    if (channel === '钉钉' || channel === 'dingtalk') {
      return { msgtype: 'actionCard', actionCard: { title, text: body, singleTitle: link ? '在授权系统内查看' : '', singleURL: link, ...(base.receipt ? { btns: [{ title: '批准', actionURL: link || '#/orchestration', color: '1' }, { title: '驳回', actionURL: link || '#/orchestration', color: '2' }] } : []) } };
    }
    return { text: `${title}\n${body}${link ? '\n' + link : ''}` };
  }

  // ---------- 流水线可观测 ----------
  /** @param {string} status */
  function progressOf(status) {
    return { 待执行: 0, 待审批: 40, 运行中: 60, 已完成: 100, 已跳过: 100, 失败: 100, 已拒绝: 100 }[status] ?? 0;
  }
  /** @param {{nodes?:any[], calls?:number, durationMs?:number, tokens?:number, cost?:number}} run */
  function summarizePipeline(run) {
    const nodes = (run && run.nodes) || [];
    const counts = { 待执行: 0, 待审批: 0, 运行中: 0, 已完成: 0, 已跳过: 0, 失败: 0, 已拒绝: 0 };
    for (const node of nodes) counts[node.status] = (counts[node.status] || 0) + 1;
    const total = nodes.length;
    const progress = total ? Math.round(nodes.reduce((sum, n) => sum + (n.progress !== undefined ? Number(n.progress) : progressOf(n.status)), 0) / total) : 0;
    const durationMs = Number(run && run.durationMs) || nodes.reduce((s, n) => s + Number(n.durationMs || 0), 0);
    const tokens = Number(run && run.tokens) || nodes.reduce((s, n) => s + Number(n.tokens || 0), 0);
    const cost = Number(run && run.cost) || Math.round(nodes.reduce((s, n) => s + Number(n.cost || 0), 0) * 10000) / 10000;
    const retries = nodes.reduce((s, n) => s + Number(n.retries || 0), 0);
    return { total, counts, progress, durationMs, tokens, cost, retries, done: (counts.已完成 || 0) + (counts.已跳过 || 0) };
  }

  /** @param {any} run */
  function buildKnowledgeEntry(run) {
    const r = run || {};
    const nodes = r.nodes || [];
    const summaryParts = nodes.map((n) => `【${n.name} · ${n.agentName || n.agentId || n.type}】${(n.result && (n.result.summary || n.result.text)) || ''}`).filter(Boolean);
    const title = `案例：${String(r.goal || r.sceneName || '协同任务').slice(0, 60)}`;
    const content = [`场景模板：${r.sceneName || r.sceneKey || ''}`, `目标：${r.goal || ''}`, `循环轮次：${r.loopCount || 0}`, ...summaryParts].join('\n').slice(0, 6000);
    const tags = [r.sceneKey || 'pipeline', ...(r.enginesUsed || []).slice(0, 4)].filter(Boolean);
    return { title, summary: summaryParts[0] ? summaryParts[0].slice(0, 300) : String(r.goal || '').slice(0, 200), content, tags, status: '待确认' };
  }

  // ---------- 固定样本质量评测 ----------
  /** @param {{feedbackRows?:any[]}} [options] */
  function runQualitySamples(options = {}) {
    /** @type {any[]} */
    const cases = [];
    let citationTotal = 0; let citationCorrect = 0; let overallFp = 0; let overallFn = 0; let overallTp = 0;
    const record = (id, category, title, checks, info = {}) => {
      const errors = checks.filter((c) => !c.pass).map((c) => c.name + (c.detail ? '：' + c.detail : ''));
      const cit = info.citations || { total: 0, correct: 0 };
      citationTotal += cit.total; citationCorrect += cit.correct;
      overallTp += Number(info.tp || 0); overallFp += Number(info.fp || 0); overallFn += Number(info.fn || 0);
      cases.push({ id, category, title, passed: checks.every((c) => c.pass), checks, errors, citations: { total: cit.total, correct: cit.correct }, tp: Number(info.tp || 0), fp: Number(info.fp || 0), fn: Number(info.fn || 0) });
    };

    // 1) 场景模板
    {
      const doc = planPipeline('doc-loop', '准备评审会议通知');
      const decision = planPipeline('decision-loop', '采购方案决策');
      const monitor = planPipeline('monitor-loop', '机房异常处置');
      record('scenes', '场景模板', '三类场景模板包含自主循环/广播/审批/IM/归档节点', [
        { name: '公文循环含 起草→审查(退回起草)→审批→发布预览→知识沉淀', pass: !!doc && doc.nodes.map((n) => n.type).join(',') === 'agent,crosscheck,approval,execute,knowledge' && doc.nodes[1].loopTo === 'draft' && doc.nodes[1].maxLoops <= 3 },
        { name: '决策循环含 多引擎广播竞争 与 反向审查循环', pass: !!decision && decision.nodes.some((n) => n.type === 'broadcast' && n.task === 'decision') && decision.nodes.some((n) => n.type === 'crosscheck' && n.loopTo === 'proposals') },
        { name: '监控循环含 IM 通知、督办、复核循环与归档', pass: !!monitor && monitor.nodes.some((n) => n.type === 'im') && monitor.nodes.some((n) => n.type === 'crosscheck' && n.loopTo === 'supervise') && monitor.nodes[monitor.nodes.length - 1].type === 'knowledge' },
        { name: '运行最大循环轮次受限且可按参数收紧', pass: planPipeline('doc-loop', 'x', { maxLoops: 1 }).maxLoops === 1 && doc.maxLoops <= 3 },
      ]);
    }

    // 2) 多引擎广播竞争评分与否决
    {
      const candidates = [
        { engineId: 'e1', engineName: '事实核验引擎', dims: { 事实准确性: 95, 证据充分性: 88, 合规性: 82, 方案完整性: 76, 可执行性: 72, 响应成本与效率: 85 } },
        { engineId: 'e2', engineName: '合规审查引擎', dims: { 事实准确性: 84, 证据充分性: 92, 合规性: 96, 方案完整性: 70, 可执行性: 68, 响应成本与效率: 80 } },
        { engineId: 'e3', engineName: '方案创新引擎', dims: { 事实准确性: 72, 证据充分性: 65, 合规性: 60, 方案完整性: 92, 可执行性: 90, 响应成本与效率: 74 }, vetoFlags: ['重大合规问题'] },
      ];
      const ranked = rankBroadcast(candidates);
      const expected = [candidates[0], candidates[1]].map((c) => Math.round(DIMENSIONS.reduce((sum, d) => sum + c.dims[d] * BROADCAST_WEIGHTS[d], 0) * 100) / 100);
      record('broadcast', '多引擎广播竞争', '六维加权评分、否决条件与维度差异', [
        { name: '权重合计为 100% 且六维完整', pass: DIMENSIONS.length === 6 && Object.values(BROADCAST_WEIGHTS).reduce((a, b) => a + b, 0) === 1 },
        { name: '加权总分计算正确', pass: Math.abs(ranked.ranked[0].total - Math.max(...expected)) < 0.02 && Math.abs(ranked.ranked[1].total - Math.min(...expected)) < 0.02 },
        { name: '触发否决的候选不参与优胜', pass: ranked.winner.engineId === 'e1' && ranked.ranked.find((c) => c.engineId === 'e3').qualified === false && ranked.recommendation.includes('否决') },
        { name: '展示维度差异与推荐理由', pass: ranked.differences.length === 6 && ranked.differences.some((d) => d.dimension === '合规性' && d.best.engineId === 'e2') && /推荐/.test(ranked.recommendation) },
        { name: '全部否决时不推荐', pass: rankBroadcast([{ engineId: 'x', engineName: 'X', dims: { 事实准确性: 20 }, vetoFlags: ['事实错误'] }]).allVetoed === true },
      ]);
    }

    // 3) 有界自主循环
    {
      const seq = [];
      let state = { passed: false, loopCount: 0, maxLoops: 3 };
      for (let i = 0; i < 6; i++) { const d = loopDecision(state); seq.push(d.action); if (d.action !== 'revise') break; state = { ...state, loopCount: d.loopCount }; }
      const exhausted = loopDecision({ passed: false, loopCount: 2, maxLoops: 2 });
      const pass = loopDecision({ passed: true, loopCount: 1, maxLoops: 3 });
      record('loop', '自主循环控制', '未通过自动修订并严格限制循环次数', [
        { name: '未通过时返回修订并累加轮次', pass: seq[0] === 'revise' && seq[1] === 'revise' },
        { name: '达到上限后停止（不再循环）', pass: exhausted.action === 'exhausted' && exhausted.loopCount === 2 },
        { name: '通过时立即结束循环', pass: pass.action === 'pass' },
        { name: 'maxLoops=0 时首轮未通过即停止', pass: loopDecision({ passed: false, loopCount: 0, maxLoops: 0 }).action === 'exhausted' },
      ]);
    }

    // 4) A2A 事件交接
    {
      const msg = makeA2aMessage({ from: 'writing', to: 'review', kind: '结果回传', subject: '起草完成，移交审查', payload: { node: 'draft', iteration: 1 }, evidence: [{ quote: '依据原文' }], runId: 'RUN-1' });
      const fallback = makeA2aMessage({ from: 'review', to: 'writing', kind: '未知类型', subject: '复核意见', runId: 'RUN-1' });
      record('a2a', 'A2A 通信交接', '事件驱动消息含发送方/接收方/类型/载荷/证据/关联', [
        { name: '字段完整且截断证据数量', pass: msg.from === 'writing' && msg.to === 'review' && msg.kind === '结果回传' && msg.evidence.length === 1 && msg.runId === 'RUN-1' && msg.correlationId === 'RUN-1' },
        { name: '未知类型降级为通知', pass: fallback.kind === '通知' },
        { name: '人工指令类型合法', pass: makeA2aMessage({ from: 'user', to: 'writing', kind: '人工指令', subject: '补充要求' }).kind === '人工指令' },
      ]);
    }

    // 5) 引擎健康评分与路由/故障切换
    {
      const healthy = scoreEngineHealth({ enabled: true, calls: 10, success: 10, avgLatencyMs: 100, quality: 0.9, costPerCall: 0.01 });
      const broken = scoreEngineHealth({ enabled: true, calls: 10, success: 4, avgLatencyMs: 800, quality: 0.5, costPerCall: 0.05 });
      const disabled = scoreEngineHealth({ enabled: false });
      const engines = [
        { id: 'a', name: 'A', enabled: true, health: broken },
        { id: 'b', name: 'B', enabled: true, health: healthy },
        { id: 'c', name: 'C', enabled: true, health: { score: 72, status: '降级' } },
        { id: 'd', name: 'D', enabled: false, health: disabled },
      ];
      const chosen = chooseEngines(engines, 2);
      record('engines', '引擎健康与路由', '按可用性/延迟/质量/成本评分、路由与故障切换', [
        { name: '健康引擎分数高于故障引擎', pass: healthy.score > broken.score && healthy.status === '健康' },
        { name: '故障引擎标记不可用且停用引擎分数为 0', pass: broken.status === '不可用' && disabled.score === 0 && disabled.status === '已停用' },
        { name: '主引擎选健康者、故障切换按分数排序', pass: chosen.routing.primary === 'b' && chosen.routing.fallbacks[0] === 'c' && !chosen.selected.some((e) => e.id === 'a') },
        { name: '停用引擎不参与路由', pass: chosen.selected.every((e) => e.id !== 'd') && chosen.failover.every((e) => e.id !== 'd') },
      ]);
    }

    // 6) 沙箱隔离
    {
      const policy = { enabled: true, agentId: 'writing', allowedSkills: ['format.check'], allowedData: ['current-account'], networkAllowed: false, maxTokens: 1000, maxSteps: 4 };
      const denied = sandboxAllows(policy, { agentId: 'writing', skill: 'draft.generate', dataScope: 'current-account', tokens: 500, steps: 3 });
      const network = sandboxAllows(policy, { agentId: 'writing', skill: 'format.check', network: true });
      const allow = sandboxAllows(policy, { agentId: 'writing', skill: 'format.check', dataScope: 'current-account', tokens: 500, steps: 3 });
      const other = sandboxAllows(policy, { agentId: 'legal', skill: 'legal.review' });
      record('sandbox', '沙箱隔离策略', '按智能体限制技能、数据范围、网络、Token 与步骤上限', [
        { name: '未授权技能被拒绝', pass: denied.allowed === false && /draft\.generate/.test(denied.reasons.join('')) },
        { name: '禁止外部网络访问', pass: network.allowed === false && /网络/.test(network.reasons.join('')) },
        { name: '授权技能+当前账号数据范围+预算内允许', pass: allow.allowed === true },
        { name: '仅作用于策略指定智能体', pass: other.allowed === true },
        { name: '超 Token / 超步骤被拒绝', pass: sandboxAllows(policy, { agentId: 'writing', skill: 'format.check', tokens: 2000 }).allowed === false && sandboxAllows(policy, { agentId: 'writing', skill: 'format.check', steps: 9 }).allowed === false },
      ]);
    }

    // 7) IM 卡片与受控链接
    {
      const spec = { title: '审批请求：采购评审', body: '请确认是否推进发布', link: '#/orchestration?run=RUN-1', urgency: '重要', requestReceipt: true, runId: 'RUN-1', nodeId: 'approval', sensitive: false };
      const feishu = buildImCard('飞书', spec);
      const wecom = buildImCard('企业微信', spec);
      const ding = buildImCard('钉钉', spec);
      const secret = buildImCard('飞书', { title: '机密事项', body: '机密正文不得外发', link: '#/orchestration?run=RUN-2', sensitive: true });
      const badLink = isInternalLink('https://evil.example/x') || isInternalLink('//evil.example') || isInternalLink('javascript:alert(1)');
      record('im', '企业 IM 集成', '三平台卡片载荷、审批按钮、高敏感最小披露与受控链接', [
        { name: '飞书/企业微信/钉钉卡片结构正确', pass: feishu.msg_type === 'interactive' && wecom.msgtype === 'template_card' && ding.msgtype === 'actionCard' && ding.actionCard.btns.length === 2 },
        { name: '审批卡片含批准/驳回动作', pass: JSON.stringify(feishu).includes('"decision":"approve"') && JSON.stringify(feishu).includes('"decision":"reject"') },
        { name: '高敏感只发提示与受控链接，不携带正文', pass: !JSON.stringify(secret).includes('机密正文不得外发') && JSON.stringify(secret).includes('#/orchestration?run=RUN-2') },
        { name: '拒绝外链/协议相对/javascript 链接', pass: badLink === false && isInternalLink('#/orchestration') === true },
      ]);
    }

    // 8) 流水线可观测
    {
      const summary = summarizePipeline({ nodes: [
        { status: '已完成', progress: 100, durationMs: 120, tokens: 80, cost: 0.01, retries: 0 },
        { status: '运行中', progress: 60, durationMs: 50, tokens: 40, cost: 0.005, retries: 1 },
        { status: '待审批', progress: 40, durationMs: 10, tokens: 10, cost: 0.001, retries: 0 },
        { status: '待执行', progress: 0, durationMs: 0, tokens: 0, cost: 0, retries: 0 },
      ] });
      record('observability', '流水线可观测', '进度、状态计数、耗时、Token、成本与重试汇总', [
        { name: '状态计数与总进度正确', pass: summary.total === 4 && summary.counts.已完成 === 1 && summary.counts.运行中 === 1 && summary.counts.待审批 === 1 && summary.progress === 50 },
        { name: '耗时/Token/成本/重试汇总正确', pass: summary.durationMs === 180 && summary.tokens === 130 && Math.abs(summary.cost - 0.016) < 0.0001 && summary.retries === 1 },
        { name: '进度映射：待执行 0 / 运行中 60 / 已完成 100', pass: progressOf('待执行') === 0 && progressOf('运行中') === 60 && progressOf('已完成') === 100 },
      ]);
    }

    // 9) 知识沉淀
    {
      const entry = buildKnowledgeEntry({ goal: '采购评审会议材料', sceneKey: 'decision-loop', sceneName: '智能决策循环', loopCount: 1, enginesUsed: ['engine-fact', 'engine-balanced'], nodes: [
        { name: '多引擎竞争方案', agentName: '总控智能体', result: { summary: '推荐事实核验引擎方案（总分 86）' } },
        { name: '人工确认', agentName: '', result: { summary: '已批准' } },
      ] });
      record('knowledge', '项目知识沉淀', '任务完成后生成待确认知识条目，含摘要/内容/标签/来源', [
        { name: '标题/摘要/内容包含场景与结果', pass: /采购评审会议材料/.test(entry.title) && /多引擎竞争方案/.test(entry.summary) && /推荐事实核验引擎方案/.test(entry.content) && /智能决策循环/.test(entry.content) },
        { name: '标签含场景与使用引擎', pass: entry.tags.includes('decision-loop') && entry.tags.includes('engine-fact') },
        { name: '新知识默认待人工确认', pass: entry.status === '待确认' },
      ]);
    }

    const humanRows = (options.feedbackRows || []).filter((r) => r && ['adopted', 'modified', 'rejected'].includes(r.verdict));
    const adoptedExact = humanRows.filter((r) => r.verdict === 'adopted').length;
    const modifiedCount = humanRows.filter((r) => r.verdict === 'modified').length;
    const rejectedCount = humanRows.filter((r) => r.verdict === 'rejected').length;
    /** @type {Record<string, any>} */
    const categories = {};
    for (const c of cases) {
      let cat = categories[c.category];
      if (!cat) cat = categories[c.category] = { total: 0, passed: 0, accuracy: 0, citations: { total: 0, correct: 0, rate: null }, tp: 0, fp: 0, fn: 0 };
      cat.total += 1; if (c.passed) cat.passed += 1;
      cat.citations.total += c.citations.total; cat.citations.correct += c.citations.correct;
      cat.tp += c.tp; cat.fp += c.fp; cat.fn += c.fn;
    }
    for (const key of Object.keys(categories)) {
      const cat = categories[key];
      cat.accuracy = Math.round((cat.passed / cat.total) * 1000) / 1000;
      cat.citations.rate = cat.citations.total ? Math.round((cat.citations.correct / cat.citations.total) * 1000) / 1000 : null;
    }
    const passed = cases.filter((c) => c.passed).length;
    const precision = overallTp + overallFp ? overallTp / (overallTp + overallFp) : null;
    const recall = overallTp + overallFn ? overallTp / (overallTp + overallFn) : null;
    const summary = {
      total: cases.length, passed, accuracy: Math.round((passed / cases.length) * 1000) / 1000,
      falsePositives: overallFp, falseNegatives: overallFn, tp: overallTp,
      precision: precision === null ? null : Math.round(precision * 1000) / 1000,
      recall: recall === null ? null : Math.round(recall * 1000) / 1000,
      citations: { total: citationTotal, correct: citationCorrect, rate: citationTotal ? Math.round((citationCorrect / citationTotal) * 1000) / 1000 : null },
      humanAdoption: { total: humanRows.length, adopted: adoptedExact, modified: modifiedCount, rejected: rejectedCount, accepted: adoptedExact + modifiedCount, rate: humanRows.length ? Math.round(((adoptedExact + modifiedCount) / humanRows.length) * 1000) / 1000 : null },
      categories, method: '固定合成样本 + 本地规则推理（离线可复现，不代表真实业务准确率）',
    };
    return { generatedAt: new Date().toISOString(), summary, cases };
  }

  const api = {
    BROADCAST_WEIGHTS, DIMENSIONS, VETO_FLAGS, IM_CHANNELS, SCENES,
    sceneOf, planPipeline, makeA2aMessage, scoreCandidate, vetoReasonsOf, rankBroadcast, loopDecision,
    scoreEngineHealth, rankEngines, chooseEngines, sandboxAllows, isInternalLink, buildImCard,
    progressOf, summarizePipeline, buildKnowledgeEntry, runQualitySamples,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeOrchestration = api;
})();
