'use strict';
// AI 原生协同与编排中心（v0.88）测试：场景模板与共享引擎、智能公文有界循环/A2A/审批/知识沉淀、
// 智能决策循环与多引擎广播竞争/否决/引擎健康路由、智能监控循环与 IM 卡片/网关/回执、
// 沙箱隔离与策略、流水线版本、质量评测与审计权限。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OO = require('../public/office-orchestration.js');

function dayOffset(days) { return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10); }

async function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-center-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    ['alice', '员工', '张伟', '采购部'], ['bob', '员工', '李娜', '财务部'], ['carol', '员工', '王芳', '法务部'],
    ['admin', '管理员', '管理员', '管理部'], ['auditor', '审计员', '审计员', '审计部'],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash })) });
  const commNotifier = { pushNotify: async () => true, emailNotify: async () => ({ ok: true }), smsNotify: async () => ({ ok: true }) };
  const imCalls = [];
  const imGateway = options.noGateway ? null : async (payload) => { imCalls.push(payload); return { ok: true, externalId: 'ext-' + imCalls.length }; };
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), commNotifier, imGateway });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const delivery = dayOffset(2);
  const contractBody = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：500000元', '预算金额：400000元', '付款条件：合同签订后支付全部货款。', `交付日期：${new Date(Date.parse(delivery + 'T00:00:00Z')).getUTCFullYear()}年${new Date(Date.parse(delivery + 'T00:00:00Z')).getUTCMonth() + 1}月${new Date(Date.parse(delivery + 'T00:00:00Z')).getUTCDate()}日`, '联系电话：13800138000', '乙方不承担任何责任。'].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote1', { id: 'd-quote1', title: '报价单A', level: '公开', body: '报价单\n供应商：甲公司\n合计：490000元', expires: '', documentHash: 'q1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote2', { id: 'd-quote2', title: '报价单B', level: '公开', body: '报价单\n供应商：乙公司\n合计：510000元', expires: '', documentHash: 'q2', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 'secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  server.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  server.service.getDocument = (id, ctx = /** @type {any} */ ({})) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const db = server.service.store.db;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)').run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  db.prepare('INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(-1), '付款条件：合同签订后支付全部货款。', 7, 0, '', now, now);
  db.prepare('INSERT INTO monitor_zones(id,name,kind,level,notice,retention_days,scene_zone,audio_allowed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)').run('z1', '机房', '机房', '内部', '监控告知', 30, '', 0, now, now);
  db.prepare('INSERT INTO monitor_grants(zone_id,subject_type,subject,can_live,can_playback,can_download,granted_by,created) VALUES (?,?,?,?,?,?,?,?)').run('z1', 'user', 'alice', 1, 1, 0, 'admin', now);
  db.prepare('INSERT INTO monitor_events(id,camera_id,camera_name,zone_id,type,level,title,description,confidence,source,bbox,snapshot_sha,occurred_at,status,related_standards,case_id,retention_days,created_by,created,updated,confirmed_by,confirmed_at,closed_at,close_note,ignored_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('ev-1', '', '', 'z1', '烟雾', '一般', '机房烟雾告警', '烟感触发', 0.9, 'manual', '[]', '', now, '已派发', '[]', '', 30, 'admin', now, now, '', '', '', '', '');
  db.prepare('INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,note,created_by,created,updated,done_at,recheck_by,recheck_at,recheck_note,notified_day,remind_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('r-1', 'ev-1', '更换机房烟感', 'alice', dayOffset(-1), '待整改', '', 'admin', now, now, '', '', '', '', '', 0);
  db.prepare('INSERT INTO monitor_sensors(id,name,zone_id,type,unit,value,status,min,max,token,enabled,last_seen,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('s-1', '机房温度', 'z1', '温度', '℃', 98, '正常', 0, 100, 'sensor-token-1', 1, now, now, now);
  for (const value of [80, 86, 92, 98]) db.prepare('INSERT INTO monitor_sensor_readings(sensor_id,value,status,created) VALUES (?,?,?,?)').run('s-1', value, '正常', now);
  const tokens = {};
  for (const name of ['alice', 'bob', 'carol', 'admin', 'auditor']) {
    const session = auth.login(name, 'password123');
    assert.ok(session, 'login ' + name);
    tokens[name] = 'sfc_session=' + encodeURIComponent(session.token);
  }
  const call = async (pathname, body, as = 'alice') => {
    const response = await fetch(server.url + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const orch = (body, as = 'alice') => call('/api/orch', body, as);
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 700)); assert.equal(res.data.ok, true, label); return res.data; };
  return { server, db, auth, docs, imCalls, tokens, call, orch, ok };
}

test('编排共享引擎：场景模板、广播评分与否决、有界循环、A2A、引擎健康路由、沙箱、IM 卡片、可观测、知识沉淀 9/9', () => {
  const result = OO.runQualitySamples();
  assert.equal(result.summary.total, 9);
  assert.equal(result.summary.passed, 9, JSON.stringify(result.cases.filter((c) => !c.passed)));
  assert.equal(result.summary.accuracy, 1);
  assert.equal(result.summary.falsePositives, 0);
  assert.equal(result.summary.falseNegatives, 0);
  assert.equal(OO.SCENES.length, 3);
  assert.equal(Object.values(OO.BROADCAST_WEIGHTS).reduce((a, b) => a + b, 0), 1);
  assert.equal(OO.IM_CHANNELS.length, 3);
  const plan = OO.planPipeline('doc-loop', '测试目标');
  assert.equal(plan.nodes.length, 5);
  assert.equal(plan.nodes[1].loopTo, 'draft');
  assert.ok(plan.nodes.some((n) => n.type === 'approval'));
  // 否决条件优先于分数
  const ranked = OO.rankBroadcast([
    { engineId: 'a', engineName: 'A', dims: { 事实准确性: 100, 证据充分性: 100, 合规性: 100, 方案完整性: 100, 可执行性: 100, 响应成本与效率: 100 }, vetoFlags: ['事实错误'] },
    { engineId: 'b', engineName: 'B', dims: { 事实准确性: 80, 证据充分性: 80, 合规性: 80, 方案完整性: 80, 可执行性: 80, 响应成本与效率: 80 } },
  ]);
  assert.equal(ranked.winner.engineId, 'b');
  assert.equal(ranked.ranked[0].engineId, 'b');
  assert.equal(ranked.allVetoed, false);
  assert.equal(OO.loopDecision({ passed: false, loopCount: 2, maxLoops: 2 }).action, 'exhausted');
  assert.equal(OO.sandboxAllows({ enabled: true, agentId: 'writing', allowedSkills: ['format.check'], networkAllowed: false }, { agentId: 'writing', skill: 'draft.generate' }).allowed, false);
  assert.equal(OO.isInternalLink('https://evil.example/x'), false);
  assert.equal(OO.isInternalLink('#/orchestration?run=1'), true);
});

test('智能公文循环：自动起草→复核退回→自动修订（有界循环）→人工审批二次确认→L4 发布预览→知识沉淀，A2A/审批/知识权限', async (t) => {
  const s = await setup(t);
  const ov = s.ok(await s.orch({ action: 'overview' }), 'overview');
  assert.equal(ov.counts.scenes, 3);
  assert.equal(ov.engines.length, 4);
  assert.equal(ov.channels.length, 3);
  assert.ok(ov.engineSummary.primary);
  assert.equal(ov.counts.sandboxPolicies, 1);
  const tpls = s.ok(await s.orch({ action: 'pipeline-templates' }), 'templates').templates;
  assert.equal(tpls.length, 3);
  assert.ok(tpls.some((x) => x.key === 'doc-loop' && x.nodes.length === 5));
  const created = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '准备下周采购评审会议通知' }), 'run-create').run;
  assert.equal(created.status, '待确认');
  assert.equal(created.nodes.length, 5);
  assert.deepEqual(created.nodes.map((n) => n.type), ['agent', 'crosscheck', 'approval', 'execute', 'knowledge']);
  assert.ok(created.orgContext.counts && created.orgContext.counts.documents >= 2 && created.orgContext.counts.standards === 1);
  assert.ok(created.a2a.some((m) => m.kind === '任务交接' && m.from_agent === 'orchestrator' && m.to_agent === 'writing'));
  // 首次整体执行：起草 → 复核未通过退回修订（1 轮）→ 修订稿 → 复核通过 → 审批暂停
  const ex1 = s.ok(await s.orch({ action: 'run-execute', runId: created.id }), 'execute 1');
  assert.equal(ex1.action, 'paused');
  assert.equal(ex1.run.status, '等待审批');
  assert.equal(ex1.run.loopCount, 1);
  const draft = ex1.run.nodes.find((n) => n.key === 'draft');
  const review = ex1.run.nodes.find((n) => n.key === 'review');
  const approval = ex1.run.nodes.find((n) => n.key === 'approval');
  assert.equal(draft.status, '已完成');
  assert.equal(draft.iteration, 2);
  assert.match(draft.result.summary, /修订稿 v2/);
  assert.match(draft.result.text, /修订稿说明/);
  assert.equal(review.status, '已完成');
  assert.equal(review.iteration, 2);
  assert.equal(review.result.passed, true);
  assert.equal(review.retries, 1);
  assert.equal(approval.status, '待审批');
  assert.ok(ex1.run.a2a.some((m) => m.kind === '复核意见' && m.from_agent === 'review' && m.to_agent === 'writing'));
  assert.ok(ex1.run.a2a.some((m) => m.kind === '复核结果' || m.kind === '结果回传'));
  assert.ok(ex1.run.calls >= 3 && ex1.run.tokens > 0);
  // IM 审批卡片已生成（本地预览，待回执）
  const imList = s.ok(await s.orch({ action: 'im-list' }), 'im-list').messages;
  const apCard = imList.find((m) => m.sourceRunId === created.id && m.cardType === 'approval');
  assert.ok(apCard, '应生成 IM 审批卡片');
  assert.equal(apCard.receiptStatus, '待回执');
  assert.equal(apCard.status, '已发送');
  assert.ok(apCard.content && (apCard.content.msg_type === 'interactive' || apCard.content.msgtype));
  // 审批权限与二次确认
  const bobApprove = await s.orch({ action: 'run-approve', runId: created.id, nodeId: approval.id, approved: true, confirm: true }, 'bob');
  assert.equal(bobApprove.status, 403);
  const noConfirm = await s.orch({ action: 'run-approve', runId: created.id, nodeId: approval.id, approved: true }, 'alice');
  assert.equal(noConfirm.status, 400);
  const approved = s.ok(await s.orch({ action: 'run-approve', runId: created.id, nodeId: approval.id, approved: true, confirm: true, note: '同意发布' }, 'alice'), 'approve');
  assert.equal(approved.run.nodes.find((n) => n.key === 'approval').status, '已完成');
  assert.match(approved.run.nodes.find((n) => n.key === 'approval').result.summary, /人工审批通过/);
  const updatedCard = s.ok(await s.orch({ action: 'im-list' }), 'im-list 2').messages.find((m) => m.id === apCard.id);
  assert.equal(updatedCard.receiptStatus, '已批准');
  assert.equal(updatedCard.status, '已回执');
  // 继续执行 → 发布预览（L4 不自动发布）→ 知识沉淀
  const ex2 = s.ok(await s.orch({ action: 'run-execute', runId: created.id }), 'execute 2');
  assert.equal(ex2.action, 'completed');
  assert.equal(ex2.run.status, '已完成');
  assert.equal(ex2.run.nodes.find((n) => n.key === 'publish').status, '已完成');
  const publish = ex2.run.nodes.find((n) => n.key === 'publish');
  assert.match(publish.result.summary, /L4/);
  assert.match(publish.result.text, /不会自动外发|人工|审批/);
  const knowNode = ex2.run.nodes.find((n) => n.key === 'knowledge');
  assert.equal(knowNode.status, '已完成');
  assert.ok(knowNode.result.knowledgeId);
  assert.match(ex2.run.result.summary, /已完成/);
  // 知识库：待确认仅创建人/管理员可见；确认后全员可检索；他人不可确认
  const aliceKn = s.ok(await s.orch({ action: 'knowledge-list' }), 'alice knowledge').items;
  const item = aliceKn.find((k) => k.id === knowNode.result.knowledgeId);
  assert.equal(item.status, '待确认');
  assert.match(item.content, /智能公文循环/);
  const bobBefore = s.ok(await s.orch({ action: 'knowledge-list' }, 'bob'), 'bob knowledge before').items;
  assert.equal(bobBefore.length, 0);
  const bobConfirm = await s.orch({ action: 'knowledge-confirm', id: item.id }, 'bob');
  assert.equal(bobConfirm.status, 403);
  s.ok(await s.orch({ action: 'knowledge-confirm', id: item.id }), 'confirm knowledge');
  const bobAfter = s.ok(await s.orch({ action: 'knowledge-list' }, 'bob'), 'bob knowledge after').items;
  assert.ok(bobAfter.some((k) => k.id === item.id && k.status === '已确认'));
  const searched = s.ok(await s.orch({ action: 'knowledge-search', q: '采购评审 通知' }), 'knowledge search').items;
  assert.ok(searched.some((k) => k.id === item.id));
  // 任务可见性隔离与 A2A 人工指令
  assert.equal((await s.orch({ action: 'run-detail', runId: created.id }, 'bob')).status, 403);
  assert.equal((await s.orch({ action: 'run-execute', runId: created.id }, 'bob')).status, 403);
  const bobMsgs = s.ok(await s.orch({ action: 'a2a-list' }, 'bob'), 'bob a2a').messages;
  assert.equal(bobMsgs.length, 0);
  const sentMsg = s.ok(await s.orch({ action: 'a2a-send', runId: created.id, toAgent: 'writing', subject: '补充要求', body: '请补充供应商报价对比说明' }), 'a2a send');
  assert.equal(sentMsg.message.kind, '人工指令');
  assert.equal((await s.orch({ action: 'a2a-send', runId: created.id, toAgent: 'writing', body: 'x' }, 'bob')).status, 403);
  assert.equal((await s.orch({ action: 'a2a-send', runId: created.id, toAgent: 'no-such-agent', body: 'x' })).status, 400);
});

test('有界循环上限与重试：maxLoops=0 首轮未通过即停止，重试放宽轮次后可继续完成', async (t) => {
  const s = await setup(t);
  const created = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '准备采购评审通知', maxLoops: 0 }), 'create maxLoops0').run;
  assert.equal(created.maxLoops, 0);
  const ex = s.ok(await s.orch({ action: 'run-execute', runId: created.id }), 'execute maxLoops0');
  assert.equal(ex.action, 'failed');
  assert.equal(ex.run.status, '失败');
  const review = ex.run.nodes.find((n) => n.key === 'review');
  assert.equal(review.status, '失败');
  assert.match(review.error, /循环次数已达上限（0 轮）/);
  // 重试并放宽循环到 1 轮
  const retried = s.ok(await s.orch({ action: 'run-retry', runId: created.id, maxLoops: 1 }), 'retry with maxLoops 1');
  assert.equal(retried.run.status, '运行中');
  assert.equal(retried.run.maxLoops, 1);
  const again = s.ok(await s.orch({ action: 'run-execute', runId: created.id }), 'execute after retry');
  assert.equal(again.action, 'paused');
  assert.equal(again.run.status, '等待审批');
  assert.equal(again.run.loopCount, 1);
  const draft = again.run.nodes.find((n) => n.key === 'draft');
  assert.equal(draft.status, '已完成');
  assert.match(draft.result.summary, /修订稿 v2/);
});

test('智能决策循环与多引擎广播竞争/否决/健康路由：六维评分、差异、依据、故障切换与成本统计', async (t) => {
  const s = await setup(t);
  const br = s.ok(await s.orch({ action: 'broadcast-run', task: 'decision', question: '采购方案是否采用自建方式，预算与合同风险如何？' }), 'broadcast');
  const b = br.broadcast;
  assert.equal(Object.keys(b.weights).length, 6);
  assert.ok(b.candidates.length >= 2);
  assert.ok(b.candidates.every((c) => c.dims && typeof c.total === 'number' && typeof c.rank === 'number' && Array.isArray(c.basis)));
  assert.ok(b.candidates.some((c) => c.basis.length >= 1), '候选应附依据');
  assert.ok(b.winner && b.winner.total >= 60, '应产生通过否决的胜出方案');
  assert.equal(b.differences.length, 6);
  assert.match(b.recommendation, /推荐/);
  assert.match(b.recommendation, /(否决|推荐理由|综合得分)/);
  const rankedTotals = b.candidates.filter((c) => c.qualified).map((c) => c.total);
  assert.deepEqual(rankedTotals, [...rankedTotals].sort((x, y) => y - x));
  // 引擎调用统计/健康分/Token 成本
  const el = s.ok(await s.orch({ action: 'engine-list' }), 'engine-list');
  assert.ok(el.engines.some((e) => e.stats.calls >= 1 && e.stats.totalTokens > 0 && e.stats.totalCost >= 0));
  assert.ok(el.engines.every((e) => e.health && typeof e.health.score === 'number' && e.health.status));
  const ov1 = s.ok(await s.orch({ action: 'overview' }), 'overview').engineSummary;
  assert.ok(ov1.callStats.calls >= b.candidates.length && ov1.callStats.tokens > 0 && ov1.callStats.cost > 0);
  assert.ok(ov1.primary);
  // 合规风险触发重大合规问题否决
  const veto = s.ok(await s.orch({ action: 'broadcast-run', task: 'decision', question: '是否可以先执行后补、规避审批直接付款？' }), 'broadcast veto').broadcast;
  const vetoed = veto.candidates.find((c) => c.engineId === 'engine-compliance');
  assert.ok(vetoed && vetoed.vetoFlags.includes('重大合规问题') && vetoed.qualified === false && vetoed.recommended === false);
  assert.match(vetoed.vetoReasons.join(''), /合规/);
  assert.ok(veto.candidates.find((c) => c.rank === veto.candidates.length).qualified === false, '否决候选排在最后');
  // 引擎启停与路由故障切换
  assert.equal((await s.orch({ action: 'engine-toggle', id: 'engine-balanced', enabled: false }, 'alice')).status, 403);
  const disabled = s.ok(await s.orch({ action: 'engine-toggle', id: 'engine-balanced', enabled: false }, 'admin'), 'disable balanced');
  assert.equal(disabled.engine.enabled, false);
  assert.notEqual(disabled.routing.primary, 'engine-balanced');
  const br2 = s.ok(await s.orch({ action: 'broadcast-run', task: 'review', question: '审查采购合同风险' }), 'broadcast after disable').broadcast;
  assert.ok(!br2.candidates.some((c) => c.engineId === 'engine-balanced'), '停用引擎不参与广播');
  s.ok(await s.orch({ action: 'engine-toggle', id: 'engine-balanced', enabled: true }, 'admin'), 'enable balanced');
  // 决策循环：收集→多引擎竞争→风险分析→反向审查→综合→审批暂停
  const run = s.ok(await s.orch({ action: 'run-create', sceneKey: 'decision-loop', goal: '采购方案决策：自建还是采购' }), 'decision run').run;
  assert.equal(run.nodes.find((n) => n.type === 'broadcast').type, 'broadcast');
  const ex = s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'decision execute');
  assert.equal(ex.action, 'paused');
  assert.equal(ex.run.status, '等待审批');
  const bnode = ex.run.nodes.find((n) => n.key === 'proposals');
  assert.equal(bnode.status, '已完成');
  assert.ok(bnode.result.candidates && bnode.result.candidates.length >= 2);
  assert.ok(bnode.result.winner && bnode.result.differences.length === 6);
  assert.ok(bnode.modelInfo && bnode.modelInfo.kind === 'broadcast' && bnode.modelInfo.engines.length >= 2);
  const red = ex.run.nodes.find((n) => n.key === 'redteam');
  assert.equal(red.status, '已完成');
  assert.equal(red.result.passed, true);
  assert.match(red.result.text, /反向审查/);
  assert.equal(ex.run.nodes.find((n) => n.key === 'approval').status, '待审批');
  // 人工确认（无需二次确认）后可完成并沉淀复盘知识
  const ap = ex.run.nodes.find((n) => n.key === 'approval');
  s.ok(await s.orch({ action: 'run-approve', runId: run.id, nodeId: ap.id, approved: true, note: '同意推进' }), 'approve decision');
  const ex2 = s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'decision continue');
  assert.equal(ex2.action, 'completed');
  assert.ok(ex2.run.result.winner && ex2.run.result.winner.engineName);
  assert.ok(ex2.run.nodes.find((n) => n.key === 'knowledge').result.knowledgeId);
  // 流水线审计事件与权限
  const events = s.ok(await s.orch({ action: 'audit-list' }), 'audit').items;
  assert.ok(events.some((e) => e.action === '创建智能流水线运行'));
  assert.ok(events.some((e) => e.action === '流水线完成'));
});

test('智能监控循环与 IM 集成：通知卡片、审批回执（批准/驳回/高敏感/受控链接/网关）', async (t) => {
  const s = await setup(t);
  // 预置一个临期任务，使督办跟踪有未闭环项 → 复核退回督办一次（有界循环）
  const decision = s.ok(await s.call('/api/decision', { action: 'create', title: '采购方式决策', owner: 'bob', due: dayOffset(5), background: '比选' }), 'decision create');
  s.ok(await s.call('/api/decision', { action: 'decide', id: decision.id, decision: '采用自建方案' }), 'decision decide');
  s.ok(await s.call('/api/decision', { action: 'task-create', decisionId: decision.id, title: '整理比价材料', assignee: 'bob', due: dayOffset(1) }), 'decision task');
  const run = s.ok(await s.orch({ action: 'run-create', sceneKey: 'monitor-loop', goal: '机房温度与烟感异常处置' }), 'monitor run').run;
  const ex = s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'monitor execute');
  assert.equal(ex.action, 'completed');
  assert.equal(ex.run.status, '已完成');
  assert.equal(ex.run.loopCount, 1, '存在未闭环督办事项应触发一次有界循环');
  const sup = ex.run.nodes.find((n) => n.key === 'supervise');
  assert.equal(sup.iteration, 2);
  const verify = ex.run.nodes.find((n) => n.key === 'verify');
  assert.equal(verify.status, '已完成');
  assert.match(verify.result.summary, /复核通过/);
  const notify = ex.run.nodes.find((n) => n.key === 'notify');
  assert.equal(notify.type, 'im');
  assert.ok(notify.result.messageId);
  // IM 网关调用与卡片载荷
  assert.ok(s.imCalls.length >= 1);
  assert.ok(s.imCalls.some((c) => c.runId === run.id && c.channel));
  const ims = s.ok(await s.orch({ action: 'im-list' }), 'im list').messages;
  const msg = ims.find((m) => m.id === notify.result.messageId);
  assert.equal(msg.status, '已发送');
  assert.equal(msg.externalId.startsWith('ext-'), true);
  assert.equal(msg.sourceRunId, run.id);
  // 已读回执与权限
  assert.equal((await s.orch({ action: 'im-receipt', id: msg.id, decision: 'read' }, 'bob')).status, 403);
  const read = s.ok(await s.orch({ action: 'im-receipt', id: msg.id, decision: 'read' }, 'alice'), 'im read');
  assert.equal(read.message.receiptStatus, '已阅读');
  assert.equal(read.message.status, '已回执');
  // 归档知识待确认
  assert.ok(ex.run.nodes.find((n) => n.key === 'archive').result.knowledgeId);
  // 审批卡片经 IM 回执批准后继续完成
  const docRun = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '采购评审会议通知' }), 'doc run').run;
  const paused = s.ok(await s.orch({ action: 'run-execute', runId: docRun.id }), 'doc execute');
  assert.equal(paused.action, 'paused');
  const apNode = paused.run.nodes.find((n) => n.key === 'approval');
  const apMsg = s.ok(await s.orch({ action: 'im-list' }), 'im list 2').messages.find((m) => m.sourceRunId === docRun.id && m.cardType === 'approval');
  assert.ok(apMsg && apMsg.receiptStatus === '待回执');
  assert.equal((await s.orch({ action: 'im-receipt', id: apMsg.id, decision: 'approve' }, 'alice')).status, 400, '需二次确认');
  assert.equal((await s.orch({ action: 'im-receipt', id: apMsg.id, decision: 'approve', confirm: true }, 'bob')).status, 403);
  const approved = s.ok(await s.orch({ action: 'im-receipt', id: apMsg.id, decision: 'approve', confirm: true, note: 'IM 批准' }, 'alice'), 'im approve');
  assert.equal(approved.message.receiptStatus, '已批准');
  assert.ok(approved.run && approved.run.nodes.find((n) => n.id === apNode.id).status === '已完成');
  const done = s.ok(await s.orch({ action: 'run-execute', runId: docRun.id }), 'doc finish');
  assert.equal(done.action, 'completed');
  // 驳回路径：新建运行暂停后用 IM 驳回 → 运行取消
  const docRun2 = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '另一份采购通知' }), 'doc run2').run;
  s.ok(await s.orch({ action: 'run-execute', runId: docRun2.id }), 'doc2 execute');
  const apMsg2 = s.ok(await s.orch({ action: 'im-list' }), 'im list 3').messages.find((m) => m.sourceRunId === docRun2.id && m.cardType === 'approval');
  const rejected = s.ok(await s.orch({ action: 'im-receipt', id: apMsg2.id, decision: 'reject', confirm: true, note: '材料不全' }, 'alice'), 'im reject');
  assert.equal(rejected.message.receiptStatus, '已拒绝');
  assert.equal(rejected.run.status, '已取消');
  assert.equal(rejected.run.nodes.find((n) => n.key === 'approval').status, '已拒绝');
  // 手动 IM 卡片：高敏感仅提示+受控链接、链接校验、接收人校验
  const card = s.ok(await s.orch({ action: 'im-send', channel: '企业微信', recipient: 'alice', title: '并购底价', body: '机密正文：1000 万元', link: '#/orchestration?run=x', level: '机密', requestReceipt: true }), 'im sensitive').message;
  assert.equal(card.sensitive, true);
  assert.ok(!JSON.stringify(card.content).includes('1000 万元'));
  assert.ok(JSON.stringify(card.content).includes('#/orchestration?run=x'));
  assert.equal(card.receiptStatus, '待回执');
  const received = s.ok(await s.orch({ action: 'im-receipt', id: card.id, decision: 'read' }), 'im card read');
  assert.equal(received.message.receiptStatus, '已阅读');
  assert.equal((await s.orch({ action: 'im-send', channel: '飞书', recipient: 'alice', title: '外链', body: 'x', link: 'https://evil.example' })).status, 400);
  assert.equal((await s.orch({ action: 'im-send', channel: '飞书', recipient: 'nobody', title: 'x' })).status, 400);
  assert.equal((await s.orch({ action: 'im-send', channel: '飞书', recipient: 'alice', title: 'h', body: 'x', level: '机密' })).status, 400);
  // 未注入网关的默认通道状态（另建无网关服务器验证，这里验证通道列表）
  const ch = s.ok(await s.orch({ action: 'im-channels' }), 'im channels').channels;
  assert.equal(ch.length, 3);
  assert.ok(ch.every((c) => c.configured === true));
});

test('沙箱隔离与流水线版本管理：未授权技能被沙箱拒绝并记录，策略停用后恢复；流水线保存/版本/权限', async (t) => {
  const s = await setup(t);
  const sbx = s.ok(await s.orch({ action: 'sandbox-list' }), 'sandbox-list');
  assert.equal(sbx.policies.length, 1);
  assert.equal(sbx.policies[0].networkAllowed, false);
  assert.equal(sbx.policies[0].maxLoops, 3);
  assert.equal(sbx.policies[0].allowedData[0], 'current-account');
  // 非管理员不能配置沙箱
  const denied = await s.orch({ action: 'sandbox-save', name: '越权策略', agentId: 'writing', allowedSkills: ['format.check'] }, 'alice');
  assert.equal(denied.status, 403);
  // 管理员为公文智能体创建受限策略：只允许 format.check
  const policy = s.ok(await s.orch({ action: 'sandbox-save', name: '公文智能体受限沙箱', agentId: 'writing', allowedSkills: ['format.check'], maxLoops: 1, maxTokens: 30000, maxSteps: 5 }, 'admin'), 'sandbox save').policy;
  assert.equal(policy.agentId, 'writing');
  assert.deepEqual(policy.allowedSkills, ['format.check']);
  // 运行公文流水线：起草节点技能 draft.generate 被沙箱拒绝 → 运行失败
  const run = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '准备受限测试通知' }), 'run').run;
  const ex = s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'execute denied');
  assert.equal(ex.action, 'failed');
  assert.equal(ex.run.status, '失败');
  const draft = ex.run.nodes.find((n) => n.key === 'draft');
  assert.equal(draft.status, '失败');
  assert.match(draft.error, /沙箱策略拒绝/);
  assert.match(draft.error, /draft\.generate/);
  const audit = s.ok(await s.orch({ action: 'sandbox-list' }), 'sandbox events');
  assert.ok(audit.events.some((e) => e.action === '沙箱策略拒绝' && JSON.stringify(e.detail).includes('draft.generate')));
  // 启用受限策略时，允许的 format.check 对 writing 放行
  const allowedSkill = s.ok(await s.call('/api/agent', { action: 'agent-test', id: 'writing', goal: '检查格式' }, 'alice'), 'agent test outside pipeline');
  assert.equal(allowedSkill.results.length, 3); // 智能体测试不经过流水线沙箱（流水线节点执行前校验）
  // 停用策略 → 新建流水线运行可正常进入审批
  s.ok(await s.orch({ action: 'sandbox-save', id: policy.id, name: '公文智能体受限沙箱', agentId: 'writing', allowedSkills: ['format.check'], enabled: false }, 'admin'), 'disable sandbox');
  const run2 = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '准备采购评审会议通知' }), 'run2').run;
  const ex2 = s.ok(await s.orch({ action: 'run-execute', runId: run2.id }), 'execute ok');
  assert.equal(ex2.action, 'paused');
  assert.equal(ex2.run.loopCount, 1);
  // 沙箱禁止外部网络与非法参数
  assert.equal((await s.orch({ action: 'sandbox-save', name: '网络策略', agentId: '', networkAllowed: true }, 'admin')).status, 400);
  // 流水线保存/版本/权限/校验
  const tpl = s.ok(await s.orch({ action: 'pipeline-templates' }), 'templates').templates.find((x) => x.key === 'doc-loop');
  const saved = s.ok(await s.orch({ action: 'pipeline-save', name: '采购评审公文流水线', description: '自定义公文流程', sceneKey: 'doc-loop', nodes: tpl.nodes, edges: tpl.edges }), 'pipeline save').pipeline;
  assert.equal(saved.version, 1);
  assert.equal(saved.created_by, 'alice');
  const list = s.ok(await s.orch({ action: 'pipeline-list' }), 'pipeline list').pipelines;
  assert.ok(list.some((p) => p.id === saved.id));
  assert.equal((await s.orch({ action: 'pipeline-save', id: saved.id, name: '篡改', nodes: tpl.nodes, edges: tpl.edges }, 'bob')).status, 403);
  const edited = s.ok(await s.orch({ action: 'pipeline-save', id: saved.id, name: '采购评审公文流水线 v2', description: 'v2', sceneKey: 'doc-loop', nodes: tpl.nodes, edges: tpl.edges }), 'pipeline edit').pipeline;
  assert.equal(edited.version, 2);
  const badPipe = await s.orch({ action: 'pipeline-save', name: '非法技能流水线', nodes: [{ type: 'agent', agentId: 'writing', skill: 'legal.review', name: '错误节点' }] });
  assert.equal(badPipe.status, 400);
  const pipeRun = s.ok(await s.orch({ action: 'run-create', pipelineId: saved.id, goal: '按自定义流水线运行' }), 'pipeline run').run;
  assert.equal(pipeRun.pipelineId, saved.id);
  assert.equal(pipeRun.sceneName, '采购评审公文流水线 v2');
  assert.equal(pipeRun.nodes.length, 5);
  assert.equal((await s.orch({ action: 'pipeline-delete', id: saved.id }, 'bob')).status, 403);
  s.ok(await s.orch({ action: 'pipeline-delete', id: saved.id }), 'pipeline delete');
});

test('质量评测、审计与权限：eval:orch 9/9、历史记录隔离、沙箱/引擎/IM 通道概览与审计范围', async (t) => {
  const s = await setup(t);
  const run = s.ok(await s.orch({ action: 'run-create', sceneKey: 'doc-loop', goal: '准备采购评审会议通知' }), 'run').run;
  const ex = s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'execute');
  const ap = ex.run.nodes.find((n) => n.key === 'approval');
  s.ok(await s.orch({ action: 'run-approve', runId: run.id, nodeId: ap.id, approved: true, confirm: true }), 'approve');
  s.ok(await s.orch({ action: 'run-execute', runId: run.id }), 'finish');
  const ev = s.ok(await s.orch({ action: 'quality-eval' }), 'quality-eval');
  assert.equal(ev.run.summary.total, 9);
  assert.equal(ev.run.summary.passed, 9);
  assert.equal(ev.run.summary.accuracy, 1);
  assert.equal(ev.run.summary.falsePositives, 0);
  assert.equal(ev.run.summary.falseNegatives, 0);
  assert.equal(ev.history.length, 1);
  assert.equal(ev.run.cases.length, 9);
  assert.ok(ev.run.cases.every((c) => c.passed));
  const runsAlice = s.ok(await s.orch({ action: 'quality-runs' }), 'alice runs').items;
  assert.equal(runsAlice.length, 1);
  const runsBob = s.ok(await s.orch({ action: 'quality-runs' }, 'bob'), 'bob runs').items;
  assert.equal(runsBob.length, 0);
  const adminRuns = s.ok(await s.orch({ action: 'quality-runs' }, 'admin'), 'admin runs').items;
  assert.equal(adminRuns.length, 1);
  // 审计范围：alice 仅本人；admin 可见他人/所有事件
  const aliceAudit = s.ok(await s.orch({ action: 'audit-list' }), 'alice audit').items;
  assert.ok(aliceAudit.some((e) => e.action === '创建智能流水线运行'));
  assert.ok(aliceAudit.some((e) => e.action === '审批通过智能流水线节点'));
  assert.ok(aliceAudit.every((e) => e.actor === 'alice' || e.actor === 'system'));
  const bobAudit = s.ok(await s.orch({ action: 'audit-list' }, 'bob'), 'bob audit').items;
  assert.ok(!bobAudit.some((e) => e.action === '创建智能流水线运行'));
  const adminAudit = s.ok(await s.orch({ action: 'audit-list' }, 'admin'), 'admin audit').items;
  assert.ok(adminAudit.some((e) => e.actor === 'alice' && e.action === '执行智能流水线'));
  const ov = s.ok(await s.orch({ action: 'overview' }, 'admin'), 'overview admin');
  assert.equal(ov.latestEval.summary.accuracy, 1);
  assert.ok(ov.runs.completed >= 1);
  assert.equal(ov.engineSummary.total, 4);
  assert.ok(ov.engineSummary.healthy >= 3);
  // 运行列表隔离
  const aliceList = s.ok(await s.orch({ action: 'run-list' }), 'alice run list').items;
  assert.equal(aliceList.length, 1);
  const bobList = s.ok(await s.orch({ action: 'run-list' }, 'bob'), 'bob run list').items;
  assert.equal(bobList.length, 0);
});

function flowGraph(nodes, edges) {
  return {
    nodes: nodes.map(([id,type,params], i) => ({ id,type,name:id,x: i * 200,y:0,...params })),
    edges: edges.map(([from,to,port = 'next']) => ({ from,to,port })),
  };
}

async function waitFlow(s, runId, user = 'alice') {
  for (let i = 0; i < 200; i++) {
    const { job } = s.ok(await s.orch({ action: 'flow-detail', runId }, user));
    if (job.status !== '运行中') return job;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('流程未结束');
}

test('图形流程按实际连线分支、缺值、并行合并、映射、断点、共享与版本冲突', async t => {
  const s = await setup(t);
  const graph = flowGraph([
    ['start','start'], ['check','condition',{field:'amount',op:'gt',value:'500000'}],
    ['split','fork'], ['a','map',{text:'金额 {{amount}}'}], ['b','map',{text:'目标 {{goal}}'}],
    ['c','map',{text:'常规'}], ['d','map',{text:'缺失'}], ['merge','join'], ['end','end',{breakpoint:true}],
  ], [['start','check'], ['check','split','yes'], ['split','a'], ['split','b'], ['check','c','no'],
    ['check','d','missing'], ['a','merge'], ['b','merge'], ['c','merge'], ['d','merge'], ['merge','end']]);
  const save = { action:'flow-save', name:'分级审查', graph, shared:true };
  const { id, version } = s.ok(await s.orch(save));
  assert.equal(s.ok(await s.orch({action:'flow-load',id},'bob')).mine, false);
  assert.equal((await s.orch({...save,id,version},'bob')).status,403);
  for (const [amount,expected] of [['500001','金额 500001\n目标 采购'],['500000','常规'],['','缺失'],['abc','缺失']]) {
    const { job } = s.ok(await s.orch({action:'flow-run',id,version,inputs:{goal:'采购',amount}}));
    const runId = job.id;
    const paused = await waitFlow(s,runId);
    assert.equal(paused.status,'断点暂停',paused.error);
    assert.equal(paused.results.merge.text,expected);
    assert.equal((await s.orch({action:'flow-detail',runId},'bob')).status,403);
    s.ok(await s.orch({action:'flow-continue',runId}));
    assert.equal((await waitFlow(s,runId)).results.end.text,expected);
  }
  s.ok(await s.orch({...save,id,version,shared:false}));
  assert.equal((await s.orch({...save,id,version})).status,400);
  assert.equal((await s.orch({action:'flow-load',id},'bob')).status,403);
  assert.equal(s.ok(await s.orch({action:'flow-load',id,version})).selected,1);
  graph.edges.push({from:'a',to:'check',port:'next'});
  assert.equal((await s.orch(save)).status,400);
});

test('图形流程模型生成、逐行工具、知识库、审批和单步执行', async t => {
  const s = await setup(t);
  const graph = flowGraph([['start','start'], ['loop','loop',{skill:'legal',limit:2,field:'items'}],
    ['search','knowledge',{field:'goal'}],['approve','approval',{reviewer:'bob'}],['end','end']],
  [['start','loop'],['loop','search'],['search','approve'],['approve','end']]);
  s.server.service.planner.llm = { chat: async () => JSON.stringify(graph) };
  assert.equal((await s.orch({action:'flow-ai',instruction:'生成采购审批流程'})).status,400);
  const generated = s.ok(await s.orch({action:'flow-ai',instruction:'保留审批并加入逐行核对',graph}));
  assert.deepEqual(generated.graph,graph);
  const basic = flowGraph([['start','start'],['end','end']],[['start','end']]);
  s.server.service.planner.llm = { chat: async () => JSON.stringify(basic) };
  assert.deepEqual(s.ok(await s.orch({action:'flow-ai',instruction:'生成简单流程'})).graph,basic);
  const { id,version } = s.ok(await s.orch({action:'flow-save',name:'审核',graph}));
  const run = async items => s.ok(await s.orch({action:'flow-run',id,version,inputs:{goal:'采购付款',items},debug:true})).job.id;
  const runId = await run('合同一\n合同二');
  assert.equal((await waitFlow(s,runId)).status,'单步暂停');
  s.ok(await s.orch({action:'flow-continue',runId}));
  const paused = await waitFlow(s,runId);
  assert.equal(paused.status,'等待审批',paused.error);
  assert.equal(paused.results.loop.count,2);
  assert.ok(paused.results.search.summary);
  const restricted = s.ok(await s.orch({action:'flow-detail',runId},'bob')).job;
  assert.deepEqual(restricted.results,{});
  assert.equal(restricted.inputs.items,undefined);
  const decision = {action:'flow-decide',runId,confirm:true,approved:true};
  assert.equal((await s.orch(decision)).status,403);
  s.ok(await s.orch(decision,'bob'));
  assert.equal((await s.orch(decision,'bob')).status,403);
  assert.equal((await waitFlow(s,runId)).status,'已完成');
  const tooMany = await run('1\n2\n3');
  await waitFlow(s,tooMany);
  s.ok(await s.orch({action:'flow-continue',runId:tooMany}));
  assert.equal((await waitFlow(s,tooMany)).status,'失败');
});

test('图形流程管理员明确确认后签署真实审查记录', async t => {
  const s = await setup(t);
  const crypto = require('node:crypto');
  const old = process.env.SAFE_OFFICE_REPORT_SIGN_KEY;
  t.after(() => {
    if (old === undefined) delete process.env.SAFE_OFFICE_REPORT_SIGN_KEY;
    else process.env.SAFE_OFFICE_REPORT_SIGN_KEY = old;
  });
  const pair = crypto.generateKeyPairSync('ed25519');
  process.env.SAFE_OFFICE_REPORT_SIGN_KEY = pair.privateKey.export({type:'pkcs8',format:'pem'});
  const check = await require('../src/office-workbench.cjs').record(s.db,'admin',
    {title:'验收',body:'待付款。',roles:['财务'],sources:[]},Error);
  const graph = flowGraph([['start','start'],['sign','seal'],['end','end']],[['start','sign'],['sign','end']]);
  const admin = async body => s.ok(await s.orch(body,'admin'));
  const { id,version } = await admin({action:'flow-save',name:'签章',graph});
  const { job } = await admin({action:'flow-run',id,version,inputs:{goal:'签章',checkId:check.id}});
  assert.equal((await waitFlow(s,job.id,'admin')).status,'等待签章');
  await admin({action:'flow-decide',runId:job.id,confirm:true});
  const signed = (await waitFlow(s,job.id,'admin')).results.sign.signed;
  assert.ok(crypto.verify(null,Buffer.from(JSON.stringify(signed.report)),pair.publicKey,Buffer.from(signed.signature,'base64')));
});

test('图形流程设备节点核验匹配的 SFC1 回执，虚拟批准无法通过硬件节点', async t => {
  const { VirtualDevice, createLoopbackTransport } = require('../src/nearfield-confirm.cjs');
  const { ConsoleService } = require('../src/console-service.cjs');
  const key = Buffer.alloc(32,0x42);
  const device = new VirtualDevice({key,deviceId:'ws63-A',decide:()=>'approve'});
  const service = new ConsoleService({ nearfieldKey:key, deviceId:'ws63-A' });
  const auth = new AuthService({ users:[{username:'admin',role:'管理员',...hashPassword('password123')}] });
  const server = await startServer({port:0,auth,service});
  t.after(() => server.close());
  const ctx = {actor:'admin',role:'管理员'};
  const call = body => require('../src/orchestration-center.cjs').handle(service,ctx,auth,body,Error);
  for (const channel of ['virtual','phone','ws63']) {
    const phone = channel === 'phone';
    service.pairingCode = phone ? 'local-test' : null;
    const graph = flowGraph([['start','start'],['device',phone ? 'phone' : 'ws63'],['end','end']],[['start','device'],['device','end']]);
    const { id,version } = await call({action:'flow-save',name:'设备回执',graph});
    if (channel === 'ws63') service.nearfieldTransportFactory = async () => createLoopbackTransport(device);
    const sample = service.getDemoSamples().find(item => item.id === 'external-confirm');
    const op = (await service.runCommand({...sample,role:sample.role})).operations[0];
    const { job } = await call({action:'flow-run',id,version,inputs:{goal:'核对回执',operationId:op.operationId}});
    const runId = job.id;
    await new Promise(resolve => setImmediate(resolve));
    for (let i=0;i<100 && (await call({action:'flow-detail',runId})).job.status==='运行中';i++) {
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.equal((await call({action:'flow-detail',runId})).job.status,'等待设备');
    const confirm = () => call({action:'flow-decide',runId,confirm:true});
    await assert.rejects(confirm);
    const challenge = service.beginChallenge(op.operationId);
    const result = phone
      ? await service.submitPhoneDecision(challenge.challengeId,
        (await device.receive(Buffer.from(service.getPhoneState().pending.frame,'base64'))).toString('base64'))
      : await service.decideChallenge(challenge.challengeId,'approve');
    assert.ok(result.ok);
    if (channel !== 'virtual') assert.ok((await confirm()).job.results.device);
    else await assert.rejects(confirm);
  }
});

test('图形流程重启后沿用已完成节点快照，并按保存的图继续', async t => {
  const s = await setup(t);
  const graph = flowGraph([['start','start'],['message','map',{text:'{{goal}} 完成'}],['end','end']],
    [['start','message'],['message','end']]);
  const call = async body => s.ok(await s.orch(body,'alice'));
  const { id,version } = await call({action:'flow-save',name:'恢复测试',graph});
  const { job } = await call({action:'flow-run',id,version,debug:true,inputs:{goal:'原版流程'}});
  const paused = await waitFlow(s,job.id);
  assert.equal(paused.status,'单步暂停');
  graph.nodes[1].text = '新版流程';
  await call({action:'flow-save',name:'恢复测试',graph,id,version});
  paused.status = '运行中';
  paused.debug = false;
  s.db.prepare("UPDATE flow_jobs SET status='运行中',data=? WHERE id=?").run(JSON.stringify(paused),job.id);
  const file = s.db.prepare('PRAGMA database_list').get().file;
  await s.server.close();
  const restarted = await startServer({port:0,auth:s.auth,storeFile:file});
  try {
    const db = restarted.service.store.db;
    const query = db.prepare('SELECT data FROM flow_jobs WHERE id=?');
    for (let i=0;i<100 && JSON.parse(query.get(job.id).data).status==='运行中';i++) {
      await new Promise(resolve=>setTimeout(resolve,15));
    }
    const done = JSON.parse(query.get(job.id).data);
    assert.equal(done.status,'已完成');
    assert.equal(done.results.end.text,'原版流程 完成');
    assert.equal(done.events.filter(event=>event.id==='start' && event.state==='已完成').length,1);
  } finally {
    await restarted.close();
  }
});
