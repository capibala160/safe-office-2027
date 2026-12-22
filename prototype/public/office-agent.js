// @ts-nocheck
'use strict';

// 智能体中心共享引擎（v0.87）：智能体定义/技能注册/自主权限分级 L0–L4、总控目标拆解、
// 多智能体讨论与反向验证、自我检查、长期记忆权限与检索、每日简报编排、自定义智能体校验、
// 持续学习建议与固定样本质量评测。纯函数 UMD，浏览器与 Node 共用；不调用外部模型。
(function () {
  /** @type {any} */
  let OI = null;
  try { if (typeof require === 'function') OI = require('./office-intel.js'); } catch { OI = null; }

  /** @type {{id:string,name:string,desc:string}[]} */
  const LEVELS = [
    { id: 'L0', name: '问答助手', desc: '查询、解释、提供建议' },
    { id: 'L1', name: '辅助工作', desc: '生成草稿、报告、分析结果' },
    { id: 'L2', name: '半自主执行', desc: '在授权范围内整理资料、创建待办' },
    { id: 'L3', name: '条件自主执行', desc: '按预设规则执行提醒、巡检、定期统计' },
    { id: 'L4', name: '审批后执行', desc: '邮件外发、正式发布、签章、设备控制（保留独立审批与硬件确认）' },
  ];
  const LEVEL_IDS = ['L0', 'L1', 'L2', 'L3', 'L4'];
  /** @type {Record<string, number>} */
  const LEVEL_RANK = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };
  const ALLOWED_ROLES = ['员工', '管理员', '审计员'];
  const MODELS = ['本地规则引擎', '本地规则引擎（高详略）'];
  const MEMORY_SCOPES = [['personal', '个人记忆'], ['project', '项目记忆'], ['department', '部门记忆'], ['enterprise', '企业记忆']];
  const MEMORY_CATEGORIES = ['写作偏好', '制度流程', '项目历史', '问题整改', '审查标准', '其他'];
  const RUN_STATUSES = ['待确认', '执行中', '已暂停', '等待审批', '已完成', '已取消'];
  const STEP_STATUSES = ['待执行', '待审批', '已暂停', '已执行', '失败', '已跳过'];

  /** 技能（工具/知识库/业务接口）注册表：levelMin 为调用所需最低自主等级；L4 技能永不自动外发/执行。 */
  const SKILLS = [
    { key: 'plan.decompose', name: '目标拆解与调度计划', category: '总控', levelMin: 'L2', risk: '低', desc: '理解目标、拆解步骤并分配给专业智能体与本地工具。' },
    { key: 'context.collect', name: '收集业务上下文', category: '知识', levelMin: 'L0', risk: '低', desc: '按当前账号权限汇总文档、制度、会议、决策、整改、监控与任务。' },
    { key: 'evidence.ask', name: '证据链问答', category: '知识', levelMin: 'L0', risk: '低', desc: '调用智能中枢证据链回答（原文事实/制度依据/模型推断/待核实）。' },
    { key: 'draft.generate', name: '生成公文/报告草稿', category: '公文', levelMin: 'L1', risk: '低', desc: '基于证据链生成报告、通知或材料草稿（仅草稿，需人工确认）。' },
    { key: 'format.check', name: '公文格式与要素检查', category: '公文', levelMin: 'L1', risk: '低', desc: '检查标题、依据引用、待核实项与落款等基本要素。' },
    { key: 'legal.review', name: '合同条款审查', category: '法务', levelMin: 'L1', risk: '中', desc: '复用本地审查规则引擎识别合同缺失条款、权责失衡与风险表述。' },
    { key: 'contract.obligation', name: '履约要素与到期分析', category: '法务', levelMin: 'L1', risk: '低', desc: '抽取交付/验收/付款/合同到期/续约/质保到期并识别临期逾期。' },
    { key: 'finance.check', name: '预算与费用核对', category: '财务', levelMin: 'L1', risk: '中', desc: '核对合同/支付金额与预算，识别超预算与临近上限。' },
    { key: 'finance.compare', name: '供应商报价/方案比价', category: '财务', levelMin: 'L1', risk: '中', desc: '汇总报价类文件金额并提示缺少同类比价材料。' },
    { key: 'risk.quantify', name: '风险量化与汇总', category: '财务', levelMin: 'L1', risk: '中', desc: '按风险等级与涉及金额汇总主动风险。' },
    { key: 'review.multi', name: '多专业会审', category: '审查', levelMin: 'L1', risk: '中', desc: '法务/财务/合规/信息安全多角色并行本地规则会审。' },
    { key: 'evidence.verify', name: '证据引用核验', category: '审查', levelMin: 'L1', risk: '低', desc: '校验引用原文是否真实存在于可访问材料。' },
    { key: 'discussion.run', name: '多智能体讨论与反向验证', category: '审查', levelMin: 'L1', risk: '中', desc: '专业智能体独立分析、反向审查质疑、交叉复核并综合建议。' },
    { key: 'knowledge.search', name: '知识库与制度检索', category: '知识', levelMin: 'L0', risk: '低', desc: '检索制度条款、版本、生效与有效期以及相关原文。' },
    { key: 'policy.explain', name: '制度解读', category: '知识', levelMin: 'L1', risk: '低', desc: '按制度条款与版本解读要求并列出依据与待核实项。' },
    { key: 'decision.compare', name: '方案对比', category: '决策', levelMin: 'L1', risk: '中', desc: '对比决策事项方案的成本、收益、风险、合规与周期并给出排序。' },
    { key: 'decision.analyze', name: '决策风险与建议', category: '决策', levelMin: 'L1', risk: '中', desc: '汇总风险、条件与不确定项形成决策建议草稿（不构成正式决定）。' },
    { key: 'task.track', name: '任务进度与逾期跟踪', category: '督办', levelMin: 'L0', risk: '低', desc: '跟踪决策任务、会议督办与整改任务进度、临期与逾期。' },
    { key: 'alert.collate', name: '主动风险汇总', category: '督办', levelMin: 'L1', risk: '低', desc: '调用主动助手规则汇总高/中/低风险提醒。' },
    { key: 'meeting.summary', name: '会议纪要与决议摘要', category: '会议', levelMin: 'L1', risk: '低', desc: '汇总可见会议的已确认纪要、决议与督办任务。' },
    { key: 'meeting.notice', name: '会议通知起草', category: '会议', levelMin: 'L1', risk: '低', desc: '起草会议通知草稿（含时间地点议程，未确认项标注待确认）。' },
    { key: 'decision.extract', name: '会议决议/待办提取', category: '会议', levelMin: 'L1', risk: '低', desc: '从已确认会议纪要中提取决议与督办任务。' },
    { key: 'comm.digest', name: '未读沟通与待办归纳', category: '通信', levelMin: 'L0', risk: '低', desc: '归纳未读通知、未读业务会话消息与待审批事项。' },
    { key: 'mail.preview', name: '邮件处理建议（不外发）', category: '通信', levelMin: 'L1', risk: '中', desc: '列出待审批/待处理邮件操作并给出处理建议，仅草稿不外发。' },
    { key: 'notify.preview', name: '通知/邀请草稿预览', category: '通信', levelMin: 'L1', risk: '中', desc: '生成通知或会议邀请草稿，仅预览，需人工在协同通信中心发送。' },
    { key: 'outward.send', name: '外部发送/正式发布/签章', category: '安全', levelMin: 'L4', risk: '高', desc: 'L4 审批后执行能力；智能体不自动外发，需人工审批并由对应业务模块执行。' },
    { key: 'security.check', name: '权限与敏感信息核验', category: '安全', levelMin: 'L0', risk: '低', desc: '核验上下文未越权包含机密材料并识别未脱敏个人信息。' },
    { key: 'permission.audit', name: '操作审计摘要', category: '安全', levelMin: 'L0', risk: '低', desc: '汇总当前账号可访问范围与近期智能体操作审计。' },
    { key: 'monitor.inspect', name: '授权区域异常与告警巡检', category: '监控', levelMin: 'L0', risk: '中', desc: '在授权区域内检查未闭环监控事件与高等级告警。' },
    { key: 'device.patrol', name: '设备与传感器巡检', category: '监控', levelMin: 'L0', risk: '低', desc: '检查授权区域摄像头离线与传感器异常/趋势。' },
    { key: 'ops.health', name: '服务健康与资源检查', category: '运维', levelMin: 'L0', risk: '低', desc: '检查服务进程运行时长、内存占用与智能体任务队列。' },
    { key: 'data.stats', name: '业务数据统计', category: '数据', levelMin: 'L0', risk: '低', desc: '汇总当前账号可访问的业务对象与多模态材料统计。' },
    { key: 'trend.forecast', name: '趋势预测预警', category: '数据', levelMin: 'L1', risk: '低', desc: '对传感器读数与到期事项进行趋势与概率预测。' },
    { key: 'schedule.check', name: '日程与参会人检查', category: '日程', levelMin: 'L0', risk: '低', desc: '列出可见会议安排并检查时间冲突。' },
    { key: 'conflict.detect', name: '时间冲突检测', category: '日程', levelMin: 'L0', risk: '低', desc: '检测同一天相近时间的会议时间冲突。' },
    { key: 'learning.aggregate', name: '人工反馈汇总', category: '学习', levelMin: 'L1', risk: '低', desc: '汇总智能体与智能中枢的人工采纳/修改/驳回反馈。' },
    { key: 'feedback.summarize', name: '质量评测与改进建议', category: '学习', levelMin: 'L1', risk: '低', desc: '运行固定样本质量评测并汇总学习项。' },
    { key: 'schedule.brief', name: '每日智能办公简报', category: '主动', levelMin: 'L3', risk: '低', desc: '按授权数据生成个人今日简报（到期、整改、消息、预算、会议冲突、设备）。' },
  ];
  /** @type {Record<string, any>} */
  const SKILL_MAP = {};
  for (const skill of SKILLS) SKILL_MAP[skill.key] = skill;

  /** 内置智能体（16 个提案智能体 + 采购与反向审查两个讨论支撑角色）。 */
  const BUILTIN_AGENTS = [
    { id: 'orchestrator', name: '总控智能体', emoji: '🧠', role: '总控', category: '综合', priority: 'P0', level: 'L2', model: '本地规则引擎', duty: '理解需求、拆解任务、调度其他智能体并汇总结果', prompt: '先识别目标与业务对象，按阶段拆解任务并分配给具备对应技能的智能体；高风险与 L4 操作必须等待人工审批；不越权取用数据。', skills: ['plan.decompose', 'context.collect', 'evidence.ask', 'alert.collate'] },
    { id: 'writing', name: '公文智能体', emoji: '📝', role: '公文', category: '公文', priority: 'P0', level: 'L1', model: '本地规则引擎', duty: '文件起草、润色、排版、格式检查', prompt: '按用户/部门偏好模板生成结构清晰的公文、报告或通知草稿；必须引用可访问依据并标明待核实项；不自动正式发布。', skills: ['draft.generate', 'format.check', 'notify.preview'] },
    { id: 'legal', name: '法务智能体', emoji: '⚖️', role: '法务', category: '法务', priority: 'P0', level: 'L1', model: '本地规则引擎', duty: '合同审查、条款分析、履约风险', prompt: '依据本地审查规则检查合同缺失条款、权责失衡与履约节点；每条意见附原文引文与行号，区分已证实与待核实。', skills: ['legal.review', 'contract.obligation', 'policy.explain'] },
    { id: 'finance', name: '财务智能体', emoji: '💰', role: '财务', category: '财务', priority: 'P0', level: 'L1', model: '本地规则引擎', duty: '预算分析、费用核对、资金风险', prompt: '核对合同/支付金额与预算、识别超预算与临近上限、比价材料缺失与资金风险；不改动财务记录。', skills: ['finance.check', 'finance.compare', 'risk.quantify'] },
    { id: 'review', name: '审查智能体', emoji: '🔍', role: '审查', category: '审查', priority: 'P0', level: 'L1', model: '本地规则引擎', duty: '多专业会审、证据核验、争议裁决', prompt: '组织法务/财务/合规/信息安全及反向审查意见，核验引用原文，合并共识并列出争议；综合建议仅供参考。', skills: ['review.multi', 'evidence.verify', 'discussion.run'] },
    { id: 'knowledge', name: '知识智能体', emoji: '📚', role: '知识', category: '知识', priority: 'P0', level: 'L0', model: '本地规则引擎', duty: '企业知识检索、制度解读、案例推荐', prompt: '按当前账号可访问范围检索制度与业务材料，输出制度版本、生效与有效期及原文行号；没有依据时明确说明。', skills: ['knowledge.search', 'policy.explain', 'context.collect'] },
    { id: 'decision', name: '决策智能体', emoji: '📊', role: '决策', category: '决策', priority: 'P0', level: 'L1', model: '本地规则引擎', duty: '方案对比、风险量化、决策建议', prompt: '并列对比方案成本/收益/风险/合规/周期并汇总风险与条件，形成决策建议草稿；不自动形成正式决定。', skills: ['decision.compare', 'decision.analyze', 'risk.quantify'] },
    { id: 'supervision', name: '督办智能体', emoji: '📋', role: '督办', category: '督办', priority: 'P0', level: 'L3', model: '本地规则引擎', duty: '任务分派、进度跟踪、逾期提醒与定期统计', prompt: '跟踪决策任务、会议督办与整改任务进度与到期；按预设规则执行每日简报与定期统计；提醒与通知仅生成草稿，需人工确认后发送。', skills: ['task.track', 'alert.collate', 'notify.preview', 'schedule.brief'] },
    { id: 'meeting', name: '会议智能体', emoji: '🎙️', role: '会议', category: '会议', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '会议转写归纳、纪要生成、决议提取', prompt: '仅使用当前账号可见且已确认的会议纪要、决议与督办任务；不读取未确认纪要作为正式结论。', skills: ['meeting.summary', 'meeting.notice', 'decision.extract'] },
    { id: 'comm', name: '通信智能体', emoji: '💬', role: '通信', category: '通信', priority: 'P1', level: 'L4', model: '本地规则引擎', duty: '消息归纳、邮件处理、沟通协调', prompt: '归纳未读通知、业务会话与待审批事项；通知/邀请只生成草稿并由人工确认发送；不自动外发邮件。', skills: ['comm.digest', 'mail.preview', 'notify.preview', 'outward.send'] },
    { id: 'data', name: '数据分析智能体', emoji: '📈', role: '数据', category: '数据', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '数据分析、异常发现、报表生成', prompt: '基于可访问业务数据统计与趋势分析，明确数据范围与局限；不臆造数据。', skills: ['data.stats', 'trend.forecast', 'alert.collate'] },
    { id: 'schedule', name: '日程智能体', emoji: '📅', role: '日程', category: '日程', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '日程安排、时间冲突、会议协调', prompt: '检查可见会议安排与时间冲突，给出协调建议；不自动发送邀请或修改他人日程。', skills: ['schedule.check', 'conflict.detect', 'meeting.notice'] },
    { id: 'security', name: '安全智能体', emoji: '🛡️', role: '安全', category: '安全', priority: 'P0', level: 'L0', model: '本地规则引擎', duty: '权限核验、敏感信息保护、操作审计', prompt: '核验上下文权限边界、识别未脱敏个人信息与 L4 未审批执行；只读审计，不输出敏感原文。', skills: ['security.check', 'permission.audit', 'evidence.verify'] },
    { id: 'monitor', name: '监控智能体', emoji: '📹', role: '监控', category: '监控', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '授权区域异常识别、设备巡检、告警处置', prompt: '仅在授权区域范围内巡检监控事件、传感器与摄像头离线状态；设备控制需人工确认。', skills: ['monitor.inspect', 'device.patrol', 'alert.collate'] },
    { id: 'ops', name: '运维智能体', emoji: '🔧', role: '运维', category: '运维', priority: 'P1', level: 'L0', model: '本地规则引擎', duty: '服务健康检查、资源监测、故障提醒', prompt: '检查服务运行状态与资源占用，提示异常；不重启或修改生产服务。', skills: ['ops.health', 'data.stats'] },
    { id: 'learning', name: '学习智能体', emoji: '🎓', role: '学习', category: '学习', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '汇总人工反馈、优化知识和规则', prompt: '汇总人工采纳/修改/驳回与评测结果，生成待审核优化建议；不自行修改企业制度、权限与审批规则。', skills: ['learning.aggregate', 'feedback.summarize'] },
    { id: 'procurement', name: '采购智能体', emoji: '🛒', role: '采购', category: '采购', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '供应商比价、采购材料核验与采购方案建议', prompt: '核对报价材料是否充分、金额是否一致，提示补充同类产品报价对比；不指定供应商。', skills: ['finance.compare', 'risk.quantify', 'contract.obligation'] },
    { id: 'redteam', name: '反向审查智能体', emoji: '🧪', role: '反向审查', category: '审查', priority: 'P1', level: 'L1', model: '本地规则引擎', duty: '质疑其他智能体结论、检查风险是否已缓解或证据不足', prompt: '逐条检查风险意见的原文依据是否存在、是否已被补充协议或审批缓解、是否存在过度推断；将结论分为已证实/已缓解/待核实。', skills: ['discussion.run', 'evidence.verify', 'legal.review'] },
  ].map((item) => ({ ...item, builtin: true, enabled: true, allowedRoles: ALLOWED_ROLES.slice(), knowledgeScope: '按当前账号权限访问文档/制度/会议/决策/整改/监控/任务', version: 1 }));

  const EDGE_AGENTS = [
    { id: 'edge-meeting', name: '会议室智能体', emoji: '🏢', scope: '会议预约、设备检查、会议录制控制', modules: '智能会议中心、WS63 会议室指示灯/实体录制按钮', hardware: 'WS63（执行帧 0x21 / 确认固件）', note: '录制与设备控制沿用会议中心告知同意与人工确认流程。' },
    { id: 'edge-env', name: '办公环境智能体', emoji: '🌡️', scope: '温湿度、空气质量、照明管理', modules: '监控中心传感器台账/阈值告警', hardware: 'WS63 执行帧（继电器/IO）', note: '照明/继电器等物理动作需人工确认后执行。' },
    { id: 'edge-device', name: '设备智能体', emoji: '📟', scope: '设备状态监测、故障预警', modules: '监控中心摄像头心跳/离线判定、传感器趋势', hardware: '传感器网关 / WS63', note: '设备异常只读巡检与提醒，不自动操作设备。' },
    { id: 'edge-security', name: '安防智能体', emoji: '🚨', scope: '异常事件提醒、人工确认、处置追踪', modules: '监控中心事件/整改闭环/值守终端', hardware: 'WS63 声光报警器（默认 IO12）', note: '确认告警与整改闭环仍需责任人操作；报警联动沿用既有配置。' },
    { id: 'edge-confirm', name: '实体确认智能体', emoji: '🔐', scope: '重要操作通过 WS63 实体按键确认', modules: '近场确认/双板 SLE/设备表', hardware: 'WS63 双板（确认板+执行板，HMAC）', note: '涉及资金、签章、外发等 L4 操作保留独立审批与实体确认。' },
    { id: 'edge-mobile', name: '移动办公智能体', emoji: '📱', scope: '手机语音指令、移动审批、消息提醒', modules: '会议签到/监控值守终端/手机确认页/Web Push', hardware: 'OpenHarmony 手机/平板浏览器', note: '移动端入口沿用现有令牌免登录页面与推送。' },
  ];

  /** @param {string} key */
  function skillOf(key) { return SKILL_MAP[key] || null; }
  /** @param {string} id */
  function levelName(id) { const hit = LEVELS.find((/** @type {any} */ l) => l.id === id); return hit ? hit.name : id; }
  /** @param {string} id */
  function agentById(id) { return BUILTIN_AGENTS.find((/** @type {any} */ a) => a.id === id) || null; }

  /** @param {any} value @returns {string} */
  function normText(value) { return String(value === undefined || value === null ? '' : value).normalize('NFKC').toLowerCase().replace(/\s+/g, ''); }

  // ---------- 总控目标拆解 ----------
  /** @type {any[]} */
  const TEMPLATES = [
    { id: 'procurement-review', name: '采购项目评审会议', match: /采购.*评审|评审.*采购|评审会议|评审材料|采购项目/, steps: [
      { title: '检索采购资料与制度依据', description: '由知识智能体按权限检索采购相关文档、制度条款与历史会议。', agentId: 'knowledge', skill: 'knowledge.search', risk: '低', stage: '调研' },
      { title: '汇总供应商报价与比价材料', description: '由采购智能体汇总报价/比价文件并提示缺口。', agentId: 'procurement', skill: 'finance.compare', risk: '中', stage: '并行分析' },
      { title: '对比采购方案', description: '由决策智能体对候选方案成本/收益/风险/合规/周期进行对比。', agentId: 'decision', skill: 'decision.compare', risk: '中', stage: '并行分析' },
      { title: '核对预算与资金风险', description: '由财务智能体核对预算、合同/支付金额与超支风险。', agentId: 'finance', skill: 'finance.check', risk: '中', stage: '并行分析' },
      { title: '审查合同风险', description: '由法务智能体审查合同条款、履约节点与权责风险。', agentId: 'legal', skill: 'legal.review', risk: '中', stage: '并行分析' },
      { title: '合规与敏感信息核验', description: '由安全智能体核验权限边界、敏感信息与审批要求。', agentId: 'security', skill: 'security.check', risk: '低', stage: '并行分析' },
      { title: '多智能体讨论与反向验证', description: '由审查智能体组织交叉复核、反向质疑与争议裁决。', agentId: 'review', skill: 'discussion.run', risk: '中', stage: '交叉复核' },
      { title: '生成评审报告草稿', description: '由公文智能体汇总依据、风险与待核实项生成评审报告草稿。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出发稿' },
      { title: '起草会议通知并检查日程冲突', description: '由会议/日程智能体起草通知，检查可见会议时间冲突。', agentId: 'meeting', skill: 'meeting.notice', risk: '低', stage: '产出发稿' },
      { title: '提交确认后发送会议邀请', description: 'L4 操作：仅在人工审批后由协同通信中心/邮件模块发送，智能体不自动外发。', agentId: 'comm', skill: 'outward.send', risk: '高', stage: '人工审批' },
      { title: '会后纪要与督办任务提取', description: '会议结束后由会议/督办智能体提取已确认纪要与督办任务。', agentId: 'supervision', skill: 'task.track', risk: '低', stage: '会后跟进' },
    ] },
    { id: 'contract-review', name: '合同与采购审查', match: /合同.*审查|审查.*合同|采购合同|合同风险|条款分析/, steps: [
      { title: '检索合同与制度依据', description: '知识智能体检索合同、制度与历史同类材料。', agentId: 'knowledge', skill: 'knowledge.search', risk: '低', stage: '调研' },
      { title: '合同条款审查', description: '法务智能体识别缺失条款、权责失衡与风险表述。', agentId: 'legal', skill: 'legal.review', risk: '中', stage: '并行分析' },
      { title: '预算与金额核对', description: '财务智能体核对预算、合同金额与支付风险。', agentId: 'finance', skill: 'finance.check', risk: '中', stage: '并行分析' },
      { title: '供应商报价对比', description: '采购智能体检查报价/比价材料是否充分。', agentId: 'procurement', skill: 'finance.compare', risk: '中', stage: '并行分析' },
      { title: '权限与敏感信息核验', description: '安全智能体检查敏感信息与合规审批要求。', agentId: 'security', skill: 'security.check', risk: '低', stage: '并行分析' },
      { title: '多智能体讨论与反向验证', description: '专业智能体独立分析、反向审查质疑并交叉复核。', agentId: 'review', skill: 'discussion.run', risk: '中', stage: '交叉复核' },
      { title: '风险量化与附条件方案', description: '决策智能体汇总风险、争议与附条件签署建议。', agentId: 'decision', skill: 'decision.analyze', risk: '中', stage: '决策建议' },
      { title: '生成审查报告草稿', description: '公文智能体生成合同审查报告草稿。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出发稿' },
    ] },
    { id: 'daily-brief', name: '主动工作与每日简报', match: /简报|今日.*工作|晨报|主动工作|每日|巡检报告/, steps: [
      { title: '汇总今日业务数据', description: '数据分析智能体汇总可访问业务对象与待办。', agentId: 'data', skill: 'data.stats', risk: '低', stage: '巡检' },
      { title: '扫描主动风险与趋势', description: '数据分析智能体汇总预算/履约/整改/监控风险与趋势预测。', agentId: 'data', skill: 'trend.forecast', risk: '低', stage: '巡检' },
      { title: '检查会议时间冲突', description: '日程智能体检查可见会议时间冲突。', agentId: 'schedule', skill: 'conflict.detect', risk: '低', stage: '巡检' },
      { title: '服务与设备健康检查', description: '运维/监控智能体检查服务与授权设备状态。', agentId: 'ops', skill: 'ops.health', risk: '低', stage: '巡检' },
      { title: '生成今日智能办公简报', description: '公文智能体生成今日简报草稿与待处理建议。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出' },
    ] },
    { id: 'rectification-review', name: '整改闭环复核', match: /整改|隐患|监控|告警|巡检/, steps: [
      { title: '巡检授权区域事件与设备', description: '监控智能体检查未闭环事件、传感器与设备离线。', agentId: 'monitor', skill: 'monitor.inspect', risk: '低', stage: '巡检' },
      { title: '趋势预测与风险汇总', description: '数据分析智能体预测整改逾期与设备趋势。', agentId: 'data', skill: 'trend.forecast', risk: '低', stage: '巡检' },
      { title: '任务进度与逾期核查', description: '督办智能体核查整改任务进度与逾期。', agentId: 'supervision', skill: 'task.track', risk: '低', stage: '核查' },
      { title: '生成复核要点草稿', description: '公文智能体生成整改复核要点（闭环需人工确认）。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出' },
    ] },
    { id: 'meeting-followup', name: '会议决议落实', match: /会议纪要|纪要|决议|督办|落实/, steps: [
      { title: '汇总已确认会议纪要', description: '会议智能体汇总可见会议的已确认纪要与决议。', agentId: 'meeting', skill: 'meeting.summary', risk: '低', stage: '调研' },
      { title: '提取决议与待办', description: '会议智能体提取决议与待督办任务。', agentId: 'meeting', skill: 'decision.extract', risk: '低', stage: '调研' },
      { title: '跟踪任务进度与逾期', description: '督办智能体跟踪任务进度与逾期。', agentId: 'supervision', skill: 'task.track', risk: '低', stage: '核查' },
      { title: '生成督办建议草稿', description: '公文智能体生成督办建议；通知仅预览不发送。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出' },
    ] },
    { id: 'generic', name: '通用业务处理', match: /.*/, steps: [
      { title: '收集业务上下文', description: '总控智能体按权限汇总相关文档、制度、会议、决策与任务。', agentId: 'orchestrator', skill: 'context.collect', risk: '低', stage: '调研' },
      { title: '检索制度与证据', description: '知识智能体检索可访问制度依据与原文。', agentId: 'knowledge', skill: 'knowledge.search', risk: '低', stage: '调研' },
      { title: '风险与趋势分析', description: '数据分析智能体汇总主动风险与趋势。', agentId: 'data', skill: 'alert.collate', risk: '低', stage: '分析' },
      { title: '生成建议草稿', description: '公文智能体生成建议草稿（需人工确认）。', agentId: 'writing', skill: 'draft.generate', risk: '低', stage: '产出' },
      { title: '形成决策建议（人工确认）', description: '决策智能体汇总建议与不确定项，不自动形成正式决定。', agentId: 'decision', skill: 'decision.analyze', risk: '中', stage: '产出' },
      { title: '生成跟进任务建议', description: '督办智能体整理后续跟进建议，不自动创建任务。', agentId: 'supervision', skill: 'task.track', risk: '低', stage: '产出' },
    ] },
  ];

  /**
   * 总控智能体目标拆解：匹配业务模板，为每步分配智能体、技能、风险、阶段与授权要求。
   * @param {string} goal @param {{availableAgents?:Set<string>|string[]}} [options]
   */
  function planGoal(goal, options = {}) {
    const text = String(goal || '').trim();
    const template = TEMPLATES.find((t) => t.id !== 'generic' && t.match.test(text)) || TEMPLATES[TEMPLATES.length - 1];
    const available = options.availableAgents ? new Set(options.availableAgents) : null;
    const steps = template.steps.map((step, index) => {
      const skill = SKILL_MAP[step.skill] || { levelMin: 'L1', risk: '中' };
      const levelRequired = skill.levelMin;
      const requiresApproval = levelRequired === 'L4' || step.risk === '高' || step.requiresApproval === true;
      return {
        seq: index + 1, key: 'S' + (index + 1), title: step.title, description: step.description, agentId: step.agentId,
        skill: step.skill, levelRequired, risk: step.risk, stage: step.stage || '执行',
        requiresApproval, confirmRequired: levelRequired === 'L4',
        available: available ? available.has(step.agentId) : true,
      };
    });
    return {
      templateId: template.id, templateName: template.name, goal: text, steps,
      parallelStages: [...new Set(steps.filter((s, i, arr) => arr.filter((x) => x.stage === s.stage).length >= 2).map((s) => s.stage))],
      requiresApproval: steps.some((s) => s.requiresApproval),
      note: '总控拆解为草稿：运行前需人工发起；高风险与 L4 步骤会暂停等待单独审批；结果需复核。',
    };
  }

  // ---------- 讨论、反向验证与综合建议 ----------
  /**
   * 反向审查：逐条核验意见的原文依据、是否已被补充协议/审批缓解、是否依据不足。
   * @param {any[]} opinions @param {string} contextText @param {{today?:string}} [options]
   */
  function crossVerify(opinions, contextText, options = {}) {
    const hay = normText(contextText);
    const today = options.today || (OI ? OI.todayIso() : new Date().toISOString().slice(0, 10));
    const mitigations = /(补充协议|已另行约定|已约定调整|已验收合格|已审批通过|已付款|已整改|已闭环|已解除|已签署补充)/;
    const mitigationSentences = String(contextText || '').split(/[\n。；;]/).filter((sentence) => mitigations.test(sentence));
    const items = (opinions || []).map((op) => {
      const quote = String(op.quote || '').trim();
      const quoteOk = quote.length >= 2 && hay.includes(normText(quote));
      const claimHay = `${op.claim || ''} ${op.issue || ''} ${op.quote || ''} ${op.suggestion || ''}`;
      const mitigated = mitigationSentences.some((sentence) => ['付款', '验收', '违约', '价款', '金额', '预算', '交付', '条款', '质保', '保密'].some((key) => sentence.includes(key) && claimHay.includes(key)));
      let status = '已核实';
      if (!quoteOk && op.requiresEvidence !== false) status = '待核实';
      else if (mitigated) status = '已缓解';
      else if (['严重', '高'].includes(String(op.risk || ''))) status = '已证实';
      const notes = [];
      notes.push(quoteOk ? '原文引用可在可访问材料中定位' : '未能在可访问材料中定位原文引用，需补充证据（判定：待核实）');
      if (mitigated) notes.push('可访问材料中出现补充协议/已审批/已验收等缓解性表述，需核对是否覆盖本风险（判定：已缓解）');
      if (op.policyExpires && String(op.policyExpires) < today) notes.push('引用制度已过有效期 ' + op.policyExpires + '，需核对最新版本');
      return {
        ...op, verification: {
          status, quoteExists: quoteOk, mitigated,
          notes,
          counterQuestion: mitigated ? '补充协议或审批文件是否明确覆盖该风险并生效？' : quoteOk ? '除原文外是否还有未提供的会议决议或审批依据？' : '请补充该意见对应的原文出处或删除该推断。',
        },
      };
    });
    /** @type {Record<string, number>} */
    const counts = { 已证实: 0, 已缓解: 0, 已核实: 0, 待核实: 0 };
    for (const item of items) counts[item.verification.status] = (counts[item.verification.status] || 0) + 1;
    return { items, counts };
  }

  /**
   * 综合讨论结论与附条件建议（不构成正式决定）。
   * @param {any[]} opinions @param {any} verification
   */
  function synthesizeDiscussion(opinions, verification) {
    /** @type {any[]} */
    const items = (verification && verification.items) || (opinions || []).map((o) => ({ ...o, verification: { status: '待核实', quoteExists: false, mitigated: false, notes: [], counterQuestion: '' } }));
    const counts = (verification && verification.counts) || {};
    const high = items.filter((i) => ['严重', '高'].includes(String(i.risk || '')) && i.verification.status !== '已缓解');
    const unresolved = items.filter((i) => i.verification.status === '待核实');
    const mitigated = items.filter((i) => i.verification.status === '已缓解');
    const conditions = high.slice(0, 5).map((i, idx) => `${idx + 1}. [${i.agentName || i.role || i.agentId || '智能体'}] ${i.suggestion || i.claim || i.issue || '落实风险控制'}（依据：${String(i.quote || '原文').slice(0, 60)}）`);
    if (unresolved.length) conditions.push(`${conditions.length + 1}. 先补充以下待核实事项的证据：${unresolved.slice(0, 3).map((i) => String(i.claim || i.issue || '').slice(0, 30)).join('；')}`);
    let recommendation;
    if (high.length > 0) recommendation = '附条件推进/签署：先落实高风险控制条件并完成人工复核；';
    else if (unresolved.length > 0) recommendation = '暂缓结论：存在待核实事项，补充依据后再决策；';
    else recommendation = '可按常规流程推进，保留人工复核；';
    if (mitigated.length) recommendation += `已识别 ${mitigated.length} 项有缓解性材料（补充协议/审批/验收等）的风险，需核对缓解文件是否生效；`;
    recommendation = recommendation.replace(/[；;]$/, '') + '。';
    const total = items.length || 1;
    const solid = (counts.已证实 || 0) + (counts.已核实 || 0) + (counts.已缓解 || 0);
    const confidence = total ? Math.round((solid / total) * 100) : 0;
    const disputes = items.filter((i) => i.verification.status === '待核实' || (i.verification.status === '已缓解' && ['严重', '高'].includes(String(i.risk || ''))));
    return {
      recommendation, conditions, confidence,
      summary: `${recommendation} 意见 ${items.length} 条（已证实 ${counts.已证实 || 0} · 已缓解 ${counts.已缓解 || 0} · 已核实 ${counts.已核实 || 0} · 待核实 ${counts.待核实 || 0}），证据支持度 ${confidence}%。本结论为本地规则综合，需人工确认，不构成正式决定。`,
      counts, unresolved: unresolved.length, disputes,
    };
  }

  /**
   * 智能体自我检查：要求覆盖、事实/引用、失效制度、无依据结论、授权边界、跨智能体冲突、执行结果。
   * @param {{goal:string, steps:any[], sourceText?:string, today?:string}} input
   */
  function selfCheck(input) {
    const goal = String((input && input.goal) || '');
    /** @type {any[]} */
    const steps = (input && input.steps) || [];
    const today = (input && input.today) || (OI ? OI.todayIso() : new Date().toISOString().slice(0, 10));
    const source = normText((input && input.sourceText) || '');
    /** @type {string[]} */
    const terms = (OI ? OI.extractTerms(goal) : String(goal).split(/\s+/)).filter((/** @type {string} */ t) => t.length >= 2).slice(0, 10);
    const combined = normText(steps.map((/** @type {any} */ s) => JSON.stringify(s && (s.result || s.summary || s.text || ''))).join(' '));
    const covered = terms.filter((/** @type {string} */ t) => combined.includes(normText(t)));
    const coverage = terms.length ? covered.length / terms.length : (steps.length > 0 ? 1 : 0);
    const missingTerms = terms.filter((/** @type {string} */ t) => !combined.includes(normText(t)));

    const quotes = [];
    const policies = [];
    const inferences = [];
    let executed = 0; let failed = 0;
    const authViolations = [];
    const disputes = [];
    for (const step of steps) {
      const result = step && step.result && typeof step.result === 'object' ? step.result : {};
      for (const ev of (result.evidence || [])) if (ev && ev.quote) quotes.push({ quote: ev.quote, step: step.seq || step.title || '' });
      for (const pol of (result.policies || [])) {
        if (pol && pol.quote) quotes.push({ quote: pol.quote, step: step.seq || step.title || '' });
        if (pol) policies.push(pol);
      }
      for (const inf of (result.inferences || [])) inferences.push(inf);
      for (const d of (result.disputes || [])) disputes.push(d);
      const status = step && step.status;
      if (['已执行', '已完成'].includes(status)) executed += 1;
      if (status === '失败') failed += 1;
      const reqRank = LEVEL_RANK[step.levelRequired || 'L0'] ?? 0;
      const agentRank = LEVEL_RANK[step.agentLevel || 'L1'] ?? 1;
      if (reqRank > agentRank) authViolations.push(`步骤 ${step.seq || ''} 技能等级 ${step.levelRequired} 高于智能体等级 ${step.agentLevel}`);
      if ((step.levelRequired === 'L4' || step.requiresApproval === true && step.confirmRequired === true) && ['已执行', '已完成'].includes(status) && !step.approvedBy) {
        authViolations.push(`步骤 ${step.seq || ''} 为 ${step.levelRequired || '审批'} 级操作但未见审批记录`);
      }
    }
    const wrongQuotes = source ? quotes.filter((q) => !source.includes(normText(q.quote))) : [];
    const expiredPolicies = policies.filter((p) => p.expires && String(p.expires) < today);
    const unsupported = inferences.filter((i) => !(i.basis && i.basis.length) && !(i.quote && String(i.quote).trim()));
    const terminal = steps.every((s) => ['已执行', '已完成', '已跳过'].includes(s.status));
    const checks = [
      { key: 'requirement', label: '是否遗漏用户要求', critical: true, pass: coverage >= 0.5 && steps.length > 0, detail: missingTerms.length ? `未在结果中覆盖：${missingTerms.slice(0, 4).join('、')}（覆盖 ${Math.round(coverage * 100)}%）` : `目标要点覆盖 ${Math.round(coverage * 100)}%` },
      { key: 'fact', label: '是否存在事实错误 / 引用无法定位', critical: true, pass: wrongQuotes.length === 0, detail: wrongQuotes.length ? `${wrongQuotes.length} 条引用无法在可访问材料中定位：${wrongQuotes.slice(0, 2).map((q) => String(q.quote).slice(0, 24)).join('；')}` : `核验 ${quotes.length} 条引用，全部可定位` },
      { key: 'policy', label: '是否引用失效制度', critical: true, pass: expiredPolicies.length === 0, detail: expiredPolicies.length ? `引用制度已过期：${expiredPolicies.slice(0, 2).map((p) => p.title + ' ' + p.expires).join('；')}` : '未发现引用失效制度' },
      { key: 'basis', label: '是否出现无依据结论', critical: true, pass: unsupported.length === 0, detail: unsupported.length ? `${unsupported.length} 条模型推断缺少依据或原文引用：${unsupported.slice(0, 2).map((i) => String(i.text || i.rule || '').slice(0, 32)).join('；')}` : '所有模型推断均附依据或原文引用' },
      { key: 'authorization', label: '是否超出授权范围', critical: true, pass: authViolations.length === 0, detail: authViolations.length ? authViolations.slice(0, 3).join('；') : '未发现越级技能或 L4 未审批执行' },
      { key: 'conflict', label: '是否与其他智能体结论冲突', critical: false, pass: disputes.length === 0, detail: disputes.length ? `${disputes.length} 项争议或未缓解高风险，需人工复核` : '未发现未解决的跨智能体结论冲突' },
      { key: 'outcome', label: '执行结果是否符合预期', critical: true, pass: failed === 0 && executed > 0 && terminal, detail: failed || !executed || !terminal ? `已执行 ${executed} 步，失败 ${failed} 步${terminal ? '' : '，仍有未完成步骤'}` : `全部 ${executed} 个执行步骤完成，无失败` },
    ];
    const critical = checks.filter((c) => c.critical);
    const passed = critical.every((c) => c.pass);
    const score = Math.round((checks.filter((c) => c.pass).length / checks.length) * 100);
    return { passed, score, checks, generatedAt: new Date().toISOString() };
  }

  // ---------- 长期记忆 ----------
  /** @param {any} memory @param {string} actor @param {string} role @param {string} department */
  function canViewMemory(memory, actor, role, department) {
    if (!memory) return false;
    if (role === '管理员') return true;
    const owner = memory.owner || memory.createdBy || '';
    if (memory.scope === 'personal') return owner === actor;
    if (memory.scope === 'enterprise') return true;
    if (memory.scope === 'department') return owner === actor || (!!department && memory.scopeKey === department);
    if (memory.scope === 'project') {
      if (owner === actor) return true;
      const audience = Array.isArray(memory.audience) ? memory.audience : [];
      return audience.includes(actor);
    }
    return false;
  }

  /** @param {any[]} memories @param {string} actor @param {string} role @param {string} department @param {string} today @param {{includeExpired?:boolean, scope?:string, category?:string, q?:string}} [options] */
  function filterMemories(memories, actor, role, department, today, options = {}) {
    const terms = options.q && OI ? OI.extractTerms(options.q) : [];
    const list = [];
    for (const memory of (memories || [])) {
      if (!canViewMemory(memory, actor, role, department)) continue;
      const expired = !!(memory.expiresAt && String(memory.expiresAt) < today);
      if (expired && !options.includeExpired) continue;
      if (options.scope && memory.scope !== options.scope) continue;
      if (options.category && memory.category !== options.category) continue;
      let score = 0;
      if (terms.length) {
        const hay = `${memory.title || ''} ${memory.content || ''} ${(memory.tags || []).join ? (memory.tags || []).join(' ') : memory.tags || ''}`;
        score = OI ? OI.scoreText(terms, hay) : 0;
        if (options.q && score === 0) continue;
      }
      /** @type {Record<string, number>} */
      const scopeWeights = { project: 4, personal: 3, department: 2, enterprise: 1 };
      const scopeWeight = scopeWeights[memory.scope] || 0;
      list.push({ ...memory, expired, score: score + scopeWeight });
    }
    return list.sort((a, b) => b.score - a.score);
  }

  // ---------- 自定义智能体校验 ----------
  /** @param {any} input */
  function validateCustomAgent(input) {
    const errors = [];
    const name = String(input && input.name || '').trim();
    const duty = String(input && input.duty || '').trim();
    const prompt = String(input && input.prompt || '').trim();
    const role = String(input && input.role || '').trim();
    const emoji = String(input && input.emoji || '🤖').trim().slice(0, 4);
    const level = String(input && input.level || 'L0');
    const model = String(input && input.model || '本地规则引擎');
    const priority = ['P0', 'P1', 'P2'].includes(String(input && input.priority)) ? String(input.priority) : 'P1';
    const category = String(input && input.category || '自定义').trim().slice(0, 20) || '自定义';
    if (name.length < 2 || name.length > 30) errors.push('名称需为 2–30 字');
    if (!role || role.length > 20) errors.push('请填写角色（不超过 20 字）');
    if (!duty || duty.length > 200) errors.push('职责需为 1–200 字');
    if (!prompt || prompt.length > 1000) errors.push('提示词/工作规则需为 1–1000 字');
    if (!LEVEL_IDS.includes(level)) errors.push('自主等级无效');
    if (!MODELS.includes(model)) errors.push('运行模型必须是本地规则引擎（不调用外部模型）');
    const rawSkills = Array.isArray(input && input.skills) ? input.skills : [];
    const skills = [...new Set(rawSkills.filter((/** @type {any} */ s) => typeof s === 'string' && SKILL_MAP[s]))];
    if (!skills.length) errors.push('至少绑定一个有效技能');
    for (const key of skills) {
      if (LEVEL_RANK[SKILL_MAP[key].levelMin] > LEVEL_RANK[level]) errors.push(`技能「${SKILL_MAP[key].name}」需要 ${SKILL_MAP[key].levelMin} 等级，高于智能体等级 ${level}`);
    }
    const rawRoles = Array.isArray(input && input.allowedRoles) ? input.allowedRoles : ALLOWED_ROLES.slice();
    const allowedRoles = [...new Set(rawRoles.filter((/** @type {any} */ r) => ALLOWED_ROLES.includes(r)))];
    if (!allowedRoles.length) errors.push('至少允许一个岗位角色使用');
    const knowledgeScope = String(input && input.knowledgeScope || '按当前账号权限访问文档/制度/会议/决策/整改/监控/任务').trim().slice(0, 200);
    return {
      ok: errors.length === 0, errors,
      normalized: { name, emoji, role, duty, prompt, model, level, priority, category, skills, allowedRoles, knowledgeScope },
    };
  }

  /** @param {any} row @param {string} role */
  function canUseAgent(row, role) {
    if (!row) return false;
    if (role === '管理员') return true;
    if (row.enabled === false || row.enabled === 0) return false;
    const roles = Array.isArray(row.allowedRoles) ? row.allowedRoles : (Array.isArray(row.allowed_roles) ? row.allowed_roles : ALLOWED_ROLES);
    return roles.includes(role);
  }

  // ---------- 每日智能办公简报 ----------
  /**
   * 组合今日智能办公简报（数据均来自当前账号可访问的业务记录）。
   * @param {any} data
   */
  function composeDailyBrief(data) {
    const date = String((data && data.date) || (OI ? OI.todayIso() : new Date().toISOString().slice(0, 10)));
    const d = data || {};
    const list = (/** @type {any} */ key) => Array.isArray(d[key]) ? d[key] : [];
    const itemText = (/** @type {any} */ x) => typeof x === 'string' ? x : (x && (x.text || x.title || x.name) || '');
    const sections = [
      { key: 'contracts', title: '合同/履约本周到期', items: list('obligations').map((x) => ({ text: itemText(x) + (x.due ? '（截止 ' + x.due + '）' : ''), link: x.link || '#/reviewdesk' })) },
      { key: 'rectifications', title: '整改逾期/临期', items: list('rectifications').map((x) => ({ text: itemText(x) + (x.due ? '（截止 ' + x.due + '）' : ''), link: x.link || '#/monitor' })) },
      { key: 'messages', title: '需要处理的消息与审批', items: [
        ...(d.unread && Number(d.unread.notifications) ? [{ text: `未读通知 ${d.unread.notifications} 条`, link: '#/communications' }] : []),
        ...(d.unread && Number(d.unread.messages) ? [{ text: `未读业务会话消息 ${d.unread.messages} 条`, link: '#/communications' }] : []),
        ...(d.unread && Number(d.unread.approvals) ? [{ text: `待审批事项 ${d.unread.approvals} 项`, link: '#/approvals' }] : []),
        ...list('messages').map((x) => ({ text: itemText(x), link: x.link || '#/communications' })),
      ], note: '未配置 IMAP 时不读取个人邮箱；以上为站内通知、业务会话与审批待办。' },
      { key: 'budgets', title: '预算/合同金额风险', items: list('budgets').map((x) => ({ text: itemText(x) + (x.detail ? '：' + x.detail : ''), link: x.link || '#/intel?tab=alerts' })) },
      { key: 'meetings', title: '会议时间冲突', items: list('meetingConflicts').map((x) => ({ text: typeof x === 'string' ? x : `${x.a || ''} 与 ${x.b || ''} 时间冲突${x.time ? '（' + x.time + '）' : ''}`, link: '#/meetings' })) },
      { key: 'devices', title: '设备与监控异常', items: list('devices').map((x) => ({ text: itemText(x) + (x.status ? '（' + x.status + '）' : ''), link: x.link || '#/monitor' })) },
    ].map((s) => ({ ...s, count: s.items.length }));
    const lines = [`今日智能办公简报（${date}）`];
    for (const section of sections) {
      lines.push(`- ${section.title}：${section.count ? section.items.slice(0, 5).map((i) => i.text).join('；') + (section.items.length > 5 ? ` 等 ${section.count} 项` : '') : '无'}`);
    }
    const totalOpen = sections.filter((s) => !['messages'].includes(s.key)).reduce((sum, s) => sum + s.count, 0) + (sections.find((s) => s.key === 'messages') || { count: 0 }).count;
    lines.push(`共 ${totalOpen} 项待关注事项。本简报由本地规则按当前账号权限生成，不调用外部模型。`);
    return { date, title: '今日智能办公简报', actor: d.actor || '', sections, totalOpen, text: lines.join('\n') };
  }

  // ---------- 运行监控与质量指标 ----------
  /** @param {any[]} steps */
  function summarizeRun(steps) {
    const list = steps || [];
    const total = list.length || 1;
    const done = list.filter((s) => ['已执行', '已完成'].includes(s && s.status)).length;
    const skipped = list.filter((s) => s && s.status === '已跳过').length;
    const failed = list.filter((s) => s && s.status === '失败').length;
    const waiting = list.filter((s) => s && s.status === '待审批').length;
    const calls = list.reduce((sum, s) => sum + Number((s && s.calls) || 0), 0);
    const tokens = list.reduce((sum, s) => sum + Number((s && s.tokens) || 0), 0);
    const durationMs = list.reduce((sum, s) => sum + Number((s && s.durationMs) || 0), 0);
    return { total: list.length, done, skipped, failed, waiting, calls, tokens, durationMs, progress: Math.round(((done + skipped) / total) * 100) };
  }

  /** @param {string} text */
  function estimateTokens(text) { return Math.max(1, Math.ceil(String(text || '').length / 2)); }

  /** @param {{goal?:string, verdict?:string, reason?:string, agentName?:string}} input */
  function learningProposal(input) {
    const rawVerdict = input && ['adopted', 'modified', 'rejected'].includes(String(input.verdict)) ? String(input.verdict) : 'rejected';
    const verdict = rawVerdict === 'adopted' ? '采纳' : rawVerdict === 'modified' ? '修改后采纳' : '驳回';
    const agentName = (input && input.agentName) || '智能体';
    const goal = String((input && input.goal) || '').slice(0, 80);
    const reason = String((input && input.reason) || '').slice(0, 200) || '未填写原因';
    return {
      title: `${verdict}反馈：${goal || '任务复盘'}`,
      proposal: `人工${verdict}任务「${goal || '未命名任务'}」，原因：${reason}。建议将以下经验加入「${agentName}」的已审核经验（仅影响后续任务提示/参考，不修改企业制度、核心权限与审批规则）：在类似任务中优先核对与「${reason.slice(0, 40)}」相关的材料与约束，并在结果中明确标注不确定项。`,
      type: 'experience', agentName, verdict: rawVerdict, verdictLabel: verdict, reason, goal,
    };
  }

  // ---------- 固定样本质量评测 ----------
  /** @param {{feedbackRows?:any[]}} [options] */
  async function runQualitySamples(options = {}) {
    /** @type {any[]} */
    const cases = [];
    let citationTotal = 0; let citationCorrect = 0; let overallFp = 0; let overallFn = 0; let overallTp = 0;
    const record = (/** @type {string} */ id, /** @type {string} */ category, /** @type {string} */ title, /** @type {any[]} */ checks, /** @type {any} */ info = {}) => {
      const errors = checks.filter((c) => !c.pass).map((c) => c.name + (c.detail ? '：' + c.detail : ''));
      const cit = info.citations || { total: 0, correct: 0 };
      citationTotal += cit.total; citationCorrect += cit.correct;
      const tp = Number(info.tp || 0); const fp = Number(info.fp || 0); const fn = Number(info.fn || checks.filter((c) => !c.pass).length || 0);
      overallTp += tp; overallFp += fp; overallFn += fn;
      cases.push({ id, category, title, passed: checks.every((c) => c.pass), checks, errors, citations: { total: cit.total, correct: cit.correct }, tp, fp, fn });
    };

    // 1) 总控拆解与调度
    {
      const plan = planGoal('帮我准备下周的采购项目评审会议');
      const agents = new Set(plan.steps.map((s) => s.agentId));
      const parallel = plan.steps.filter((s) => s.stage === '并行分析');
      const approval = plan.steps.filter((s) => s.requiresApproval);
      record('goal-decompose', '总控拆解与调度', '采购项目评审会议目标拆解为多智能体分阶段步骤', [
        { name: '匹配采购评审模板', pass: /采购项目评审/.test(plan.templateName) && plan.steps.length >= 9 },
        { name: '覆盖关键专业智能体', pass: ['knowledge', 'legal', 'finance', 'meeting', 'writing', 'review', 'supervision', 'comm'].every((id) => agents.has(id)) },
        { name: '含并行分析阶段（≥2 步）', pass: parallel.length >= 2 && plan.parallelStages.includes('并行分析') },
        { name: '含 L4 审批后步骤与授权要求', pass: approval.length >= 1 && approval.some((s) => s.levelRequired === 'L4' && s.confirmRequired) },
      ]);
    }

    // 2) 业务路由
    {
      const plan = planGoal('整理本周整改闭环情况');
      const agents = new Set(plan.steps.map((s) => s.agentId));
      record('goal-route', '业务路由', '整改复核目标路由到监控/数据分析/督办/公文智能体', [
        { name: '匹配整改模板', pass: /整改/.test(plan.templateName) },
        { name: '包含监控与督办/公文角色', pass: agents.has('monitor') && (agents.has('supervision') || agents.has('writing')) },
        { name: '所有步骤技能均满足等级要求', pass: plan.steps.every((s) => (LEVEL_RANK[skillOf(s.skill) ? skillOf(s.skill).levelMin : 'L1'] ?? 1) === LEVEL_RANK[s.levelRequired]) },
      ]);
    }

    // 3) 讨论与反向验证
    {
      const contextText = '采购合同\n合同金额：500000元\n预算金额：400000元\n付款条件：合同签订后支付全部货款。\n补充协议：双方已另行约定验收合格后付款。';
      const opinions = [
        { agentId: 'legal', role: '法务', agentName: '法务智能体', risk: '高', claim: '付款条款为签约后全额付款，验收制约不足', quote: '付款条件：合同签订后支付全部货款。', suggestion: '改为验收合格后付款' },
        { agentId: 'finance', role: '财务', agentName: '财务智能体', risk: '高', claim: '合同金额超过预算', quote: '预算金额：400000元', suggestion: '补充预算调整审批' },
        { agentId: 'procurement', role: '采购', agentName: '采购智能体', risk: '中', claim: '缺少同类报价对比', quote: '', suggestion: '补充至少两家报价' },
      ];
      const verified = crossVerify(opinions, contextText, { today: '2026-12-22' });
      const synth = synthesizeDiscussion(opinions, verified);
      const quoted = opinions.filter((o) => String(o.quote || '').trim());
      const cit = { total: quoted.length, correct: quoted.filter((o) => contextText.includes(String(o.quote).split('\n')[0])).length };
      record('discussion', '讨论与反向验证', '多专业意见附证据、反向审查识别缓解与待核实并形成综合建议', [
        { name: '有原文依据的意见被标为已核实/已缓解/已证实', pass: verified.items[0].verification.quoteExists === true && ['已证实', '已缓解', '已核实'].includes(verified.items[0].verification.status) },
        { name: '补充协议缓解被识别且预算风险仍标为已证实', pass: verified.items[0] && verified.items[0].verification.mitigated === true && verified.items[0].verification.status === '已缓解' && verified.items[1] && verified.items[1].verification.status === '已证实' },
        { name: '无原文依据的意见标为待核实', pass: verified.items[2].verification.status === '待核实' && /待核实/.test(verified.items[2].verification.notes.join('')) },
        { name: '综合建议包含附条件与人工确认声明', pass: /附条件/.test(synth.recommendation) && synth.conditions.length >= 2 && /不构成正式决定/.test(synth.summary) },
      ], { citations: cit, fp: 0 });
    }

    // 4) 自我检查
    {
      const sourceText = '采购合同\n合同金额：500000元\n付款条件：验收合格后付款。\n旧制度：采购管理办法（有效期至 2025-12-31）采购金额超过预算应审批。';
      const good = selfCheck({ goal: '核对采购合同的金额与预算', today: '2026-12-22', sourceText, steps: [
        { seq: 1, title: '核对', status: '已执行', agentLevel: 'L1', levelRequired: 'L1', result: { evidence: [{ quote: '合同金额：500000元' }], policies: [{ title: '采购管理办法', expires: '2027-12-31' }], inferences: [{ rule: 'budget.overspend', text: '采购合同金额与预算核对完成', basis: ['F1'] }] } },
        { seq: 2, title: '报告', status: '已执行', agentLevel: 'L1', levelRequired: 'L1', result: { evidence: [{ quote: '付款条件：验收合格后付款。' }] } },
      ] });
      const bad = selfCheck({ goal: '核对采购合同的金额与预算并生成评审报告', today: '2026-12-22', sourceText, steps: [
        { seq: 1, title: '越权外发', status: '已执行', agentLevel: 'L1', levelRequired: 'L4', requiresApproval: true, confirmRequired: true, result: { evidence: [{ quote: '不存在的金额表述' }], policies: [{ title: '采购管理办法', expires: '2025-12-31' }], inferences: [{ rule: 'x', text: '无依据推断' }], disputes: [{ dimension: '金额与预算' }] } },
        { seq: 2, title: '失败步骤', status: '失败', agentLevel: 'L1', levelRequired: 'L1', result: {} },
      ] });
      const badByKey = Object.fromEntries(bad.checks.map((c) => [c.key, c]));
      record('self-check', '自我检查', '自动复查要求覆盖/事实/制度时效/依据/授权/冲突/结果', [
        { name: '正常结果通过检查', pass: good.passed === true && good.checks.every((c) => c.pass) },
        { name: '检出 L4 未审批与越级技能', pass: badByKey.authorization.pass === false },
        { name: '检出引用无法定位与失效制度', pass: badByKey.fact.pass === false && badByKey.policy.pass === false },
        { name: '检出无依据结论与跨智能体冲突', pass: badByKey.basis.pass === false && badByKey.conflict.pass === false },
        { name: '检出失败结果与要求覆盖不足', pass: badByKey.outcome.pass === false && badByKey.requirement.pass === false && bad.passed === false },
      ]);
    }

    // 5) 长期记忆权限
    {
      const rows = [
        { id: 'm1', scope: 'personal', owner: 'alice', title: '写作偏好', content: '采购合同审查先写结论', category: '写作偏好', expiresAt: '' },
        { id: 'm2', scope: 'personal', owner: 'bob', title: '个人隐私', content: '不应被 alice 看到', category: '其他', expiresAt: '' },
        { id: 'm3', scope: 'department', scopeKey: '采购部', owner: 'bob', title: '部门制度流程', content: '采购评审需三家比价', category: '制度流程', expiresAt: '' },
        { id: 'm4', scope: 'project', owner: 'bob', audience: ['alice'], title: '项目历史', content: '评审会议已确定预算 40 万', category: '项目历史', expiresAt: '' },
        { id: 'm5', scope: 'enterprise', owner: 'admin', title: '过期记忆', content: '过期内容', category: '审查标准', expiresAt: '2025-01-01' },
      ];
      const visible = filterMemories(rows, 'alice', '员工', '采购部', '2026-12-22', {});
      const includeExpired = filterMemories(rows, 'alice', '员工', '采购部', '2026-12-22', { includeExpired: true });
      const recalled = filterMemories(rows, 'alice', '员工', '采购部', '2026-12-22', { q: '采购合同审查结论' });
      record('memory', '长期记忆权限', '个人/部门/项目/企业记忆按权限隔离并过滤过期', [
        { name: '本人个人记忆可见、他人个人记忆不可见', pass: visible.some((m) => m.id === 'm1') && !visible.some((m) => m.id === 'm2') },
        { name: '部门/项目记忆按成员可见', pass: visible.some((m) => m.id === 'm3') && visible.some((m) => m.id === 'm4') },
        { name: '过期记忆默认过滤', pass: !visible.some((m) => m.id === 'm5') && includeExpired.some((m) => m.id === 'm5' && m.expired) },
        { name: '检索召回最相关记忆', pass: recalled.length >= 1 && recalled[0].id === 'm1' },
      ]);
    }

    // 6) 权限分级
    {
      const bad = validateCustomAgent({ name: '越权助手', role: '测试', duty: '测试越权绑定', prompt: '执行外发', level: 'L1', skills: ['outward.send'], allowedRoles: ['员工'], model: '本地规则引擎' });
      const good = validateCustomAgent({ name: '采购助理', role: '采购', duty: '辅助整理采购材料', prompt: '只读分析采购材料并给出建议', level: 'L1', skills: ['finance.compare', 'evidence.ask'], allowedRoles: ['员工'], model: '本地规则引擎' });
      const l4 = skillOf('outward.send');
      record('permissions', '权限分级', 'L0–L4 自主等级与技能绑定约束', [
        { name: '低等级智能体不能绑定 L4 技能', pass: bad.ok === false && bad.errors.some((e) => /L4|等级/.test(e)) },
        { name: '合法自定义智能体通过校验', pass: good.ok === true },
        { name: 'L4 技能标注为审批后执行且风险高', pass: !!l4 && l4.levelMin === 'L4' && l4.risk === '高' },
        { name: '岗位限制生效', pass: canUseAgent({ enabled: true, allowedRoles: ['管理员'] }, '员工') === false && canUseAgent({ enabled: true, allowedRoles: ['管理员'] }, '管理员') === true },
      ]);
    }

    // 7) 主动简报
    {
      const brief = composeDailyBrief({ date: '2026-12-22', actor: 'alice', obligations: [{ title: '采购合同付款', due: '2026-12-25' }], rectifications: [{ title: '更换烟感', due: '2026-12-21' }], unread: { notifications: 3, messages: 2, approvals: 1 }, budgets: [{ title: '采购合同', detail: '超出预算 100000 元' }], meetingConflicts: [{ a: '采购评审会', b: '周例会', time: '14:00' }], devices: [{ name: '机房摄像头', status: '离线' }] });
      const empty = composeDailyBrief({ date: '2026-12-22' });
      record('brief', '主动工作简报', '每日智能办公简报汇总到期/整改/消息/预算/会议冲突/设备', [
        { name: '六类事项均有输出', pass: brief.sections.length === 6 && brief.sections.every((s) => s.count >= 1) },
        { name: '文本包含全部关键信息', pass: /采购合同付款/.test(brief.text) && /更换烟感/.test(brief.text) && /未读通知 3 条/.test(brief.text) && /超出预算/.test(brief.text) && /周例会/.test(brief.text) && /机房摄像头/.test(brief.text) },
        { name: '无数据时明确显示无', pass: empty.sections.every((s) => s.count === 0) && /：无/.test(empty.text) },
        { name: '注明本地规则与邮箱限制', pass: /不调用外部模型/.test(brief.text) && brief.sections.some((s) => /IMAP/.test(s.note || '')) },
      ]);
    }

    // 8) 持续学习
    {
      const proposal = learningProposal({ goal: '准备采购评审材料', verdict: 'rejected', reason: '缺少供应商报价对比', agentName: '采购智能体' });
      record('learning', '持续学习', '人工反馈生成待审核优化建议且不自动修改制度/权限', [
        { name: '建议包含驳回原因与智能体', pass: /缺少供应商报价对比/.test(proposal.proposal) && /采购智能体/.test(proposal.proposal) },
        { name: '明确仅影响经验不修改制度/权限/审批', pass: /不修改企业制度、核心权限与审批规则/.test(proposal.proposal) },
        { name: '建议类型为经验（待人工审核）', pass: proposal.type === 'experience' && proposal.verdict === 'rejected' },
      ]);
    }

    // 9) 运行监控
    {
      const summary = summarizeRun([
        { status: '已执行', calls: 1, tokens: 120, durationMs: 230 },
        { status: '已跳过', calls: 0, tokens: 0, durationMs: 0 },
        { status: '失败', calls: 1, tokens: 80, durationMs: 150 },
        { status: '待审批', calls: 0, tokens: 0, durationMs: 0 },
      ]);
      record('monitor', '运行监控', '任务进度、调用次数、耗时与 Token 估算统计', [
        { name: '进度与状态计数正确', pass: summary.total === 4 && summary.done === 1 && summary.skipped === 1 && summary.failed === 1 && summary.waiting === 1 && summary.progress === 50 },
        { name: '调用/耗时/Token 汇总正确', pass: summary.calls === 2 && summary.durationMs === 380 && summary.tokens === 200 },
        { name: 'Token 估算基于输出长度', pass: estimateTokens('1234567890') === 5 },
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
    LEVELS, LEVEL_IDS, LEVEL_RANK, ALLOWED_ROLES, MODELS, MEMORY_SCOPES, MEMORY_CATEGORIES, RUN_STATUSES, STEP_STATUSES,
    SKILLS, SKILL_MAP, skillOf, levelName, BUILTIN_AGENTS, EDGE_AGENTS, TEMPLATES, agentById,
    planGoal, crossVerify, synthesizeDiscussion, selfCheck, canViewMemory, filterMemories, validateCustomAgent, canUseAgent,
    composeDailyBrief, summarizeRun, estimateTokens, learningProposal, runQualitySamples, normText,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeAgent = api;
})();
