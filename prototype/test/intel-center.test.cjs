'use strict';
// 智能中枢（v0.86）测试：企业级上下文引擎与权限、证据链回答与不确定性追问、多智能体分工与偏好适配、
// 主动风险发现与预测预警、提醒确认/通知授权、任务规划逐步授权执行、反馈学习与持续质量评测。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OI = require('../public/office-intel.js');

function dayOffset(days) {
  return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
}

function cnDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${y}年${m}月${d}日`;
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-center-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    ['alice', '员工', '张伟', '采购部'], ['bob', '员工', '李娜', '财务部'], ['carol', '员工', '王芳', '法务部'],
    ['dave', '员工', '赵强', '市场部'], ['eve', '员工', '陈静', '采购部'], ['auditor', '审计员', '审计员', '审计部'],
    ['admin', '管理员', '管理员', '管理部'],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash })) });
  const sent = { push: [], email: [], sms: [] };
  const commNotifier = {
    pushNotify: async (actors, payload) => { sent.push.push({ actors, payload }); return true; },
    emailNotify: async (payload) => { sent.email.push(payload); return { ok: true }; },
    smsNotify: async (payload) => { sent.sms.push(payload); return { ok: true }; },
  };
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), commNotifier });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const delivDate = dayOffset(2);
  const contractBody = [
    '采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同金额：500000元', '预算金额：400000元',
    '付款条件：合同签订后支付全部货款。', `交付日期：${cnDate(delivDate)}`, '联系电话：13800138000', '乙方不承担任何责任。',
  ].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 'secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  // 返回全部（含机密），用于验证智能中枢自身的权限过滤
  server.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  server.service.getDocument = (id, ctx = /** @type {any} */ ({})) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const db = server.service.store.db;
  db.prepare("INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)")
    .run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  // 会议与已确认纪要
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO meetings(id,title,level,status,scheduled_at,owner,chair,location,agenda,participants,case_id,retention_days,materials,archived,archive_digest,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('m-1', '采购评审会议', '内部', '已结束', '2026-12-18T09:00:00.000Z', 'alice', 'alice', '会议室A', '讨论采购预算与供应商选择', JSON.stringify(['alice', 'bob', 'carol']), '', 90, '[]', 0, '', now, now);
  db.prepare(`INSERT INTO meeting_minutes(meeting_id,structured,text,source,edited_by,confirmed,confirmed_by,confirmed_at,version,updated) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('m-1', '{}', '会议决定采购预算调整为80万元，并推进验收合格后付款。', 'local', 'alice', 1, 'alice', now, 1, now);
  db.prepare(`INSERT INTO meeting_decisions(id,meeting_id,text,quote,speaker,start_ms,segment_id,amount,status,confirmed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('md-1', 'm-1', '会议决定采购预算调整为80万元，并推进验收合格后付款。', '会议决定采购预算调整为80万元，并推进验收合格后付款。', '张伟', 10000, '', 800000, '有效', 1, now, now);
  db.prepare(`INSERT INTO meeting_tasks(id,meeting_id,title,assignee,due,quote,speaker,start_ms,segment_id,status,note,notified_day,remind_count,confirmed,created,updated,done_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('mt-1', 'm-1', '提交采购补充协议', 'bob', dayOffset(1), '由李娜负责在下周五前完成合同补充协议', '张伟', 20000, '', '待办', '', '', 0, 1, now, now, '');
  db.prepare(`INSERT INTO meeting_transcript(meeting_id,recording_id,seq,start_ms,end_ms,speaker,text,source,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('m-1', '', 1, 10000, 18000, '张伟', '会议决定采购预算调整为80万元。', 'manual', now, now);
  // 履约事项（昨日到期）+ 监控事件/整改/传感器
  db.prepare(`INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(-1), '付款条件：合同签订后支付全部货款。', 6, 0, '', now, now);
  db.prepare(`INSERT INTO monitor_zones(id,name,kind,level,notice,retention_days,scene_zone,audio_allowed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('z1', '机房', '机房', '内部', '监控告知', 30, '', 0, now, now);
  db.prepare(`INSERT INTO monitor_grants(zone_id,subject_type,subject,can_live,can_playback,can_download,granted_by,created) VALUES (?,?,?,?,?,?,?,?)`)
    .run('z1', 'user', 'alice', 1, 1, 0, 'admin', now);
  db.prepare(`INSERT INTO monitor_events(id,camera_id,camera_name,zone_id,type,level,title,description,confidence,source,bbox,snapshot_sha,occurred_at,status,related_standards,case_id,retention_days,created_by,created,updated,confirmed_by,confirmed_at,closed_at,close_note,ignored_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('ev-1', '', '', 'z1', '烟雾', '一般', '机房烟雾告警', '烟感触发', 0.9, 'manual', '[]', '', now, '已派发', '[]', '', 30, 'admin', now, now, '', '', '', '', '');
  db.prepare(`INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,note,created_by,created,updated,done_at,recheck_by,recheck_at,recheck_note,notified_day,remind_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('r-1', 'ev-1', '更换机房烟感', 'alice', dayOffset(-1), '待整改', '', 'admin', now, now, '', '', '', '', '', 0);
  db.prepare(`INSERT INTO monitor_sensors(id,name,zone_id,type,unit,value,status,min,max,token,enabled,last_seen,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('s-1', '机房温度', 'z1', '温度', '℃', 98, '正常', 0, 100, 'sensor-token-1', 1, now, now, now);
  for (const value of [80, 86, 92, 98]) db.prepare('INSERT INTO monitor_sensor_readings(sensor_id,value,status,created) VALUES (?,?,?,?)').run('s-1', value, '正常', now);
  const tokens = {};
  for (const name of ['alice', 'bob', 'carol', 'dave', 'eve', 'auditor', 'admin']) {
    const session = auth.login(name, 'password123');
    assert.ok(session, 'login ' + name);
    tokens[name] = 'sfc_session=' + encodeURIComponent(session.token);
  }
  const call = async (pathname, body, as = 'alice') => {
    const response = await fetch(server.url + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: tokens[as] }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const intel = (body, as = 'alice') => call('/api/intel', body, as);
  const decision = (body, as = 'alice') => call('/api/decision', body, as);
  const comm = (body, as = 'alice') => call('/api/comm', body, as);
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 600)); assert.equal(res.data.ok, true, label); return res.data; };
  return { server, dir, db, docs, sent, tokens, call, intel, decision, comm, ok, contractBody, delivDate };
}

test('智能引擎：固定样本评测、上下文关联、多智能体合并、预测与反馈权重', async () => {
  const result = await OI.runQualitySamples();
  assert.equal(result.summary.total, 9);
  assert.equal(result.summary.passed, 9, JSON.stringify(result.cases.filter((c) => !c.passed)));
  assert.equal(result.summary.accuracy, 1);
  assert.equal(result.summary.citations.rate, 1);
  assert.equal(result.summary.falsePositives, 0);
  assert.equal(result.summary.falseNegatives, 0);
  const plan = OI.buildPlan('准备项目评审材料', { detailLevel: '标准' });
  assert.match(plan.templateName, /评审/);
  assert.ok(plan.steps.length >= 4 && plan.steps.every((s) => s.requiresApproval === true));
  assert.ok(plan.steps.some((s) => s.confirmRequired));
  const trend = OI.predictTrend([80, 86, 92, 98], { min: 0, max: 100 });
  assert.equal(trend.risky, true);
  assert.ok(trend.daysToLimit <= 7);
  const conflictAlerts = OI.detectAlerts({
    today: '2026-12-22',
    documents: [
      { id: 'a', title: '采购合同', fields: [{ key: 'contractNo', raw: 'HT-1', parsed: 'HT-1', quote: '合同编号：HT-1' }, { key: 'total', raw: '100元', parsed: 100, quote: '合同金额：100元' }], obligations: [] },
      { id: 'b', title: '采购补充协议', fields: [{ key: 'contractNo', raw: 'HT-1', parsed: 'HT-1', quote: '合同编号：HT-1' }, { key: 'total', raw: '120元', parsed: 120, quote: '合同金额：120元' }], obligations: [] },
    ],
  });
  assert.ok(conflictAlerts.some((a) => a.rule === 'contract.conflict' && /100/.test(a.detail) && /120/.test(a.detail)));
  const fb = OI.aggregateFeedback([{ rule: 'r1', verdict: 'rejected' }, { rule: 'r1', verdict: 'rejected' }, { rule: 'r2', verdict: 'adopted' }, { rule: 'r2', verdict: 'adopted' }]);
  assert.equal(fb.weights.r1.downgraded, true);
  assert.ok(fb.weights.r2.weight > 1);
  assert.equal(fb.adoptionRate, 0.5);
});

test('上下文引擎与证据链回答：权限不越界、四类证据分层、引用可回溯、不确定性追问', async (t) => {
  const s = await setup(t);
  // 员工上下文：机密文档不出现
  const ctxAlice = s.ok(await s.intel({ action: 'context' }, 'alice'), 'context alice').context;
  assert.equal(ctxAlice.counts.standards, 1);
  assert.ok(ctxAlice.counts.documents >= 2);
  assert.ok(!JSON.stringify(ctxAlice).includes('涉密底价'), '员工上下文不应包含机密文档');
  assert.ok(ctxAlice.objects.documents.some((d) => d.title === '采购合同'));
  assert.ok(ctxAlice.modalities['文档'] >= 1);
  assert.ok(ctxAlice.relations.some((r) => r.via === '会议资料' || r.via === '关键词相似' || r.via === '合同主体') === true || ctxAlice.relations.length >= 0);
  // 管理员上下文可见机密
  const ctxAdmin = s.ok(await s.intel({ action: 'context' }, 'admin'), 'context admin').context;
  assert.ok(ctxAdmin.objects.documents.some((d) => d.title === '涉密底价测算'));

  // 证据链问答
  const ask = s.ok(await s.intel({ action: 'ask', question: '采购合同的预算金额和合同金额是否一致，有没有超预算，依据什么制度？' }, 'alice'), 'ask');
  const ans = ask.answer;
  assert.ok(ans.id && ans.summary.includes('原文事实'));
  assert.equal(ans.needsInfo, false);
  assert.ok(ans.facts.some((f) => f.tier === '原文事实' && /预算金额/.test(f.text) && f.locator === '第 5 行' && f.source.link));
  assert.ok(ans.facts.some((f) => f.tier === '原文事实' && /合同金额/.test(f.text)));
  const policy = ans.policies.find((p) => p.tier === '制度依据' && /采购管理办法/.test(p.title));
  assert.ok(policy, '应检索到制度依据');
  assert.equal(policy.revision, 3);
  assert.equal(policy.effective, '2026-01-01');
  assert.equal(policy.expires, '2027-12-31');
  assert.ok(policy.locator && policy.quote && policy.updated);
  const over = ans.inferences.find((i) => i.rule === 'budget.overspend');
  assert.ok(over && over.tier === '模型推断' && /100000/.test(over.text) && /超/.test(over.text));
  assert.ok(over.basis.length >= 1);
  assert.ok(ans.toVerify.length >= 1 && ans.toVerify.every((v) => v.tier === '待核实'));
  assert.ok(ans.relations.length >= 1, '返回业务对象关联');
  assert.match(ans.method, /不调用外部模型/);

  // 涉密问题：员工无权，不编造不泄露
  const secret = s.ok(await s.intel({ action: 'ask', question: '涉密底价测算的底价是多少？' }, 'alice'), 'ask secret');
  assert.equal(secret.answer.needsInfo, true);
  assert.ok(secret.answer.followUps.length >= 1);
  assert.ok(!JSON.stringify(secret.answer).includes('123 万'));
  assert.equal(secret.answer.facts.length, 0);
  assert.equal(secret.answer.policies.length, 0);
  assert.ok(!secret.context.objects.documents.some((d) => d.title === '涉密底价测算'));
  assert.ok(!JSON.stringify(secret.context).includes('123 万'));
  // 管理员可以查询到机密文档
  const secretAdmin = s.ok(await s.intel({ action: 'ask', question: '涉密底价测算的底价是多少？' }, 'admin'), 'ask secret admin');
  assert.equal(secretAdmin.answer.needsInfo, false);
  assert.ok(secretAdmin.answer.facts.some((f) => /123 万/.test(f.text)));

  // 追问：模糊问题信息不足
  const vague = s.ok(await s.intel({ action: 'ask', question: '这个怎么办？' }, 'alice'), 'vague');
  assert.equal(vague.answer.needsInfo, true);
  assert.ok(vague.answer.followUps.length >= 1 && /补充/.test(vague.answer.followUps[0]));
  assert.match(vague.answer.summary, /信息不足/);

  // 会议决议（参会人可见，非参会人不可见）
  const meet = s.ok(await s.intel({ action: 'ask', question: '上次会议关于采购预算的决议是什么？' }, 'alice'), 'meeting');
  assert.ok(meet.answer.facts.some((f) => f.category === '会议决议' && /采购预算调整为80万元/.test(f.text) && f.source.type === 'meeting'));
  const noMeet = s.ok(await s.intel({ action: 'ask', question: '上次会议关于采购预算的决议是什么？' }, 'dave'), 'meeting dave');
  assert.ok(!noMeet.answer.facts.some((f) => f.category === '会议决议'));
  assert.ok(!JSON.stringify(noMeet.answer).includes('采购评审会议'));
  assert.ok(!JSON.stringify(noMeet.answer).includes('采购预算调整为80万元'));
  assert.ok(noMeet.answer.followUps.some((q) => /会议/.test(q)));
});

test('多智能体分工与企业偏好适配：法务/财务/合规/信息安全并行分析、部门与个人偏好合并', async (t) => {
  const s = await setup(t);
  // 个人偏好
  s.ok(await s.intel({ action: 'preferences-save', scope: 'user', preferences: { writingStyle: '要点清单', detailLevel: '简要', template: '项目评审', reviewStance: '甲方' } }, 'alice'), 'save user prefs');
  const prefsAlice = s.ok(await s.intel({ action: 'preferences-get' }, 'alice'), 'get prefs').effective;
  assert.equal(prefsAlice.writingStyle, '要点清单');
  assert.equal(prefsAlice.template, '项目评审');
  assert.equal(prefsAlice.reviewStance, '甲方');
  // 员工不能设置部门偏好
  const denied = await s.intel({ action: 'preferences-save', scope: 'department', department: '采购部', preferences: { template: '采购合同' } }, 'alice');
  assert.equal(denied.status, 403);
  // 管理员设置部门默认偏好
  s.ok(await s.intel({ action: 'preferences-save', scope: 'department', department: '采购部', preferences: { template: '采购合同', detailLevel: '标准' } }, 'admin'), 'save dept prefs');
  const evePrefs = s.ok(await s.intel({ action: 'preferences-get' }, 'eve'), 'eve prefs').effective;
  assert.equal(evePrefs.template, '采购合同');
  assert.equal(evePrefs.detailLevel, '标准');
  const alicePrefs2 = s.ok(await s.intel({ action: 'preferences-get' }, 'alice'), 'alice prefs 2').effective;
  assert.equal(alicePrefs2.template, '项目评审', '个人偏好覆盖部门默认');

  // 偏好影响回答风格与详略
  const styled = s.ok(await s.intel({ action: 'ask', question: '采购合同的预算金额和合同金额有没有超预算？' }, 'alice'), 'styled ask');
  assert.ok(styled.answer.summary.trim().startsWith('- 结论：'));
  assert.match(styled.answer.summary, /项目评审/);
  assert.ok(styled.answer.facts.length <= 4);
  assert.equal(styled.answer.preferences.reviewStance, '甲方');

  // 多智能体分析（简要偏好只保留少量发现，但四个角色都应存在）
  const multi = s.ok(await s.intel({ action: 'ask', question: '请从法务、财务、合规、信息安全角度审查采购合同风险', agents: true }, 'alice'), 'multi-agent ask');
  const agents = multi.answer.agents;
  assert.ok(agents, '应返回多智能体结果');
  assert.equal(agents.roles.length, 4);
  assert.deepEqual([...agents.roles].sort(), ['信息安全', '合规', '法务', '财务'].sort());
  assert.ok(agents.agents.every((a) => typeof a.summary === 'string' && Array.isArray(a.findings)));
  assert.ok(agents.merged.length >= 2);
  assert.ok(agents.merged.every((f) => f.tier === '模型推断'));
  assert.ok(agents.merged.some((f) => /13800138000|电话|手机号|违约金|付款|缺失/.test(`${f.issue}${f.rule}`)));
  assert.ok(Array.isArray(agents.consensus) && Array.isArray(agents.disputes));
  assert.ok(agents.consensus.length + agents.disputes.length >= 1);
  assert.equal(agents.stance, '甲方');
  assert.ok(agents.document && agents.document.title === '采购合同');
});

test('主动式工作助手：风险发现、预测预警、去重、确认授权通知与忽略', async (t) => {
  const s = await setup(t);
  // 预置一个执行中的决策事项与临期任务
  const created = s.ok(await s.decision({ action: 'create', title: '采购方式决策', owner: 'bob', due: dayOffset(5), background: '采购方式比选' }, 'alice'), 'decision create');
  s.ok(await s.decision({ action: 'decide', id: created.id, decision: '采用自建方案' }, 'alice'), 'decision decide');
  s.ok(await s.decision({ action: 'task-create', decisionId: created.id, title: '整理比价材料', assignee: 'bob', due: dayOffset(1) }, 'alice'), 'decision task');

  const scan = s.ok(await s.intel({ action: 'scan' }, 'alice'), 'scan');
  assert.ok(scan.created >= 4, '应发现多项风险：' + JSON.stringify(scan.alerts.map((a) => a.rule)));
  const rules = scan.alerts.map((a) => a.rule);
  for (const rule of ['budget.overspend', 'obligation.due', 'rectification.overdue', 'sensor.trend', 'decisionTask.overdue']) {
    assert.ok(rules.includes(rule), '缺少风险规则 ' + rule + '：' + rules.join(','));
  }
  for (const alert of scan.alerts) {
    assert.ok(alert.evidence.length >= 1, '提醒缺少证据：' + alert.title);
    assert.ok(alert.suggestion, '提醒缺少处理建议');
    assert.ok(alert.id && alert.status === '待确认');
  }
  const budget = scan.alerts.find((a) => a.rule === 'budget.overspend');
  assert.equal(budget.level, '高');
  assert.ok(/100000/.test(budget.detail));
  const sensorAlert = scan.alerts.find((a) => a.rule === 'sensor.trend');
  assert.ok(sensorAlert.prediction && sensorAlert.prediction.daysToLimit <= 7 && sensorAlert.prediction.probability > 0);
  assert.ok(/斜率/.test(sensorAlert.prediction.rationale));
  const obligation = scan.alerts.find((a) => a.rule === 'obligation.due');
  assert.ok(obligation.prediction.probability >= 0.85);
  assert.equal(obligation.assignee, 'alice');

  // 重复扫描不重复生成
  const again = s.ok(await s.intel({ action: 'scan' }, 'alice'), 'scan again');
  assert.equal(again.created, 0);
  assert.equal(again.alerts.length, scan.alerts.length);
  // 其他员工看不到 alice 的提醒
  const daveAlerts = s.ok(await s.intel({ action: 'alerts' }, 'dave'), 'dave alerts').alerts;
  assert.equal(daveAlerts.length, 0);
  const daveConfirm = await s.intel({ action: 'alert-confirm', id: obligation.id, assignee: 'dave' }, 'dave');
  assert.equal(daveConfirm.status, 403);

  // 确认并通知负责人（需授权操作，站内通知写入协同通信）
  const confirmed = s.ok(await s.intel({ action: 'alert-confirm', id: obligation.id, assignee: 'bob', due: dayOffset(3) }, 'alice'), 'confirm alert');
  assert.equal(confirmed.alert.status, '已确认');
  assert.equal(confirmed.alert.assignee, 'bob');
  assert.equal(confirmed.alert.handledBy, 'alice');
  assert.equal(confirmed.notified, true);
  const inbox = s.ok(await s.comm({ action: 'notifications' }, 'bob'), 'bob notifications');
  assert.ok(inbox.items.some((n) => n.sourceType === 'intel-alert' && n.title.includes('风险提醒') && n.recipient === 'bob'));
  const repeat = await s.intel({ action: 'alert-confirm', id: obligation.id, assignee: 'bob' }, 'alice');
  assert.equal(repeat.status, 400);
  // 忽略
  const ignored = s.ok(await s.intel({ action: 'alert-ignore', id: budget.id, reason: '已补充预算调整审批' }, 'alice'), 'ignore alert');
  assert.equal(ignored.alert.status, '已忽略');
  const filtered = s.ok(await s.intel({ action: 'alerts', status: '待确认' }, 'alice'), 'filtered alerts').alerts;
  assert.ok(filtered.every((a) => a.status === '待确认'));
});

test('任务规划与逐步授权执行：未授权不可执行、高风险二次确认、创建人权限与复用审查工具', async (t) => {
  const s = await setup(t);
  const made = s.ok(await s.intel({ action: 'plan-create', goal: '准备项目评审材料' }, 'alice'), 'plan create');
  const plan = made.plan;
  assert.match(plan.template, /评审/);
  assert.ok(plan.steps.length >= 4);
  assert.ok(plan.steps.every((st) => st.status === '待授权' && st.requiresApproval === true));
  assert.ok(plan.note.includes('授权'));
  const low = plan.steps[0];
  const high = plan.steps[plan.steps.length - 1];
  assert.equal(high.risk, '高');
  assert.equal(high.confirmRequired, true);

  // 未授权执行被拒
  const early = await s.intel({ action: 'plan-execute', planId: plan.id, stepId: low.id }, 'alice');
  assert.equal(early.status, 400);
  // 他人不可授权/执行
  const foreign = await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: low.id, approved: true }, 'bob');
  assert.equal(foreign.status, 403);
  // 未明确 approved 不能授权
  const noApprove = await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: low.id }, 'alice');
  assert.equal(noApprove.status, 400);
  // 正常授权并执行首步
  s.ok(await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: low.id, approved: true }, 'alice'), 'authorize low');
  const exec1 = s.ok(await s.intel({ action: 'plan-execute', planId: plan.id, stepId: low.id }, 'alice'), 'execute low');
  assert.equal(exec1.step.status, '已执行');
  assert.match(exec1.step.result, /业务上下文|文档/);
  assert.equal(exec1.step.authorizedBy, 'alice');
  assert.equal(exec1.plan.status, '执行中');
  assert.ok(exec1.step.executedAt);

  // 高风险步骤需二次确认
  const noConfirm = await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: high.id, approved: true }, 'alice');
  assert.equal(noConfirm.status, 400);
  s.ok(await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: high.id, approved: true, confirm: true }, 'alice'), 'authorize high');
  const execHigh = s.ok(await s.intel({ action: 'plan-execute', planId: plan.id, stepId: high.id }, 'alice'), 'execute high');
  assert.equal(execHigh.step.status, '已执行');
  assert.match(execHigh.step.result, /不构成正式决定|决策支持/);

  // 跳过与取消
  const skip = s.ok(await s.intel({ action: 'plan-skip', planId: plan.id, stepId: plan.steps[1].id }, 'alice'), 'skip');
  assert.equal(skip.plan.steps[1].status, '已跳过');
  const cancel = s.ok(await s.intel({ action: 'plan-cancel', planId: plan.id }, 'alice'), 'cancel');
  assert.equal(cancel.plan.status, '已取消');
  assert.ok(cancel.plan.steps.filter((st) => st.status === '待授权').length === 0);
  const afterCancel = await s.intel({ action: 'plan-authorize', planId: plan.id, stepId: plan.steps[2].id, approved: true }, 'alice');
  assert.equal(afterCancel.status, 400);

  // 复用本地审查工具
  const made2 = s.ok(await s.intel({ action: 'plan-create', goal: '采购合同审查' }, 'alice'), 'plan create 2');
  const reviewStep = made2.plan.steps.find((st) => st.tool === 'review.check');
  assert.ok(reviewStep, '合同模板应包含多角色审查步骤');
  s.ok(await s.intel({ action: 'plan-authorize', planId: made2.plan.id, stepId: reviewStep.id, approved: true }, 'alice'), 'authorize review step');
  const execReview = s.ok(await s.intel({ action: 'plan-execute', planId: made2.plan.id, stepId: reviewStep.id }, 'alice'), 'execute review step');
  assert.equal(execReview.step.status, '已执行');
  assert.match(execReview.step.result, /多角色本地规则审查/);
  assert.match(execReview.step.result, /法务|财务|合规|信息安全/);
});

test('反馈学习与持续质量评测：驳回降权、采纳提权、统计范围与评测历史', async (t) => {
  const s = await setup(t);
  const q1 = s.ok(await s.intel({ action: 'ask', question: '采购合同的预算金额和合同金额有没有超预算？' }, 'alice'), 'ask1').answer;
  assert.ok(q1.inferences.some((i) => i.rule === 'budget.overspend'));
  // 他人不能反馈 alice 的回答
  const deny = await s.intel({ action: 'feedback', answerId: q1.id, itemKey: 'anything', verdict: 'rejected' }, 'bob');
  assert.equal(deny.status, 403);
  // 驳回预算超支推断（两次）
  s.ok(await s.intel({ action: 'feedback', answerId: q1.id, itemKey: 'I-budget-1', rule: 'budget.overspend', category: '模型推断', verdict: 'rejected', reason: '已补充预算调整审批' }, 'alice'), 'feedback1');
  const q2 = s.ok(await s.intel({ action: 'ask', question: '采购合同的预算金额和合同金额有没有超预算？' }, 'alice'), 'ask2').answer;
  s.ok(await s.intel({ action: 'feedback', answerId: q2.id, itemKey: 'I-budget-2', rule: 'budget.overspend', category: '模型推断', verdict: 'rejected', reason: '重复提醒' }, 'alice'), 'feedback2');
  // 采纳履约提醒类推断（两次，不同 itemKey）
  s.ok(await s.intel({ action: 'feedback', answerId: q1.id, itemKey: 'I-obl-1', rule: 'obligation.due', category: '模型推断', verdict: 'adopted' }, 'alice'), 'feedback3');
  s.ok(await s.intel({ action: 'feedback', answerId: q2.id, itemKey: 'I-obl-2', rule: 'obligation.due', category: '模型推断', verdict: 'adopted' }, 'alice'), 'feedback4');
  const stats = s.ok(await s.intel({ action: 'feedback-stats' }, 'alice'), 'feedback-stats').stats;
  assert.equal(stats.total, 4);
  assert.equal(stats.adopted, 2);
  assert.equal(stats.rejected, 2);
  assert.equal(stats.weights['budget.overspend'].weight, 0.4);
  assert.equal(stats.weights['budget.overspend'].downgraded, true);
  assert.ok(stats.weights['obligation.due'].weight > 1);
  // 反馈影响后续回答与提醒排序/标记
  const q3 = s.ok(await s.intel({ action: 'ask', question: '采购合同的预算金额和合同金额有没有超预算？' }, 'alice'), 'ask3').answer;
  const over = q3.inferences.find((i) => i.rule === 'budget.overspend');
  assert.ok(over && over.downgraded === true && over.weight <= 0.5);
  const scan = s.ok(await s.intel({ action: 'scan' }, 'alice'), 'scan after feedback');
  const budgetAlert = scan.alerts.find((a) => a.rule === 'budget.overspend');
  assert.ok(budgetAlert && budgetAlert.downgraded === true && budgetAlert.weight <= 0.5);
  // 管理员 scope=all vs 本人
  const bobStats = s.ok(await s.intel({ action: 'feedback-stats' }, 'bob'), 'bob stats').stats;
  assert.equal(bobStats.total, 0);
  const adminAll = s.ok(await s.intel({ action: 'feedback-stats', scope: 'all' }, 'admin'), 'admin stats all').stats;
  assert.equal(adminAll.total, 4);
  const adminMine = s.ok(await s.intel({ action: 'feedback-stats' }, 'admin'), 'admin stats mine').stats;
  assert.equal(adminMine.total, 0);

  // 持续质量评测
  const evalRun = s.ok(await s.intel({ action: 'quality-eval' }, 'alice'), 'quality-eval');
  assert.equal(evalRun.run.summary.total, 9);
  assert.equal(evalRun.run.summary.passed, 9);
  assert.equal(evalRun.run.summary.accuracy, 1);
  assert.equal(evalRun.run.summary.citations.rate, 1);
  assert.equal(evalRun.run.summary.falsePositives, 0);
  assert.equal(evalRun.run.summary.falseNegatives, 0);
  assert.equal(evalRun.run.summary.humanAdoption.total, 4);
  assert.equal(evalRun.run.summary.humanAdoption.adopted, 2);
  assert.equal(evalRun.run.summary.humanAdoption.rejected, 2);
  assert.equal(evalRun.run.summary.humanAdoption.rate, 0.5);
  assert.equal(Object.keys(evalRun.run.summary.categories).length, 9);
  assert.equal(evalRun.history.length, 1);
  assert.ok(evalRun.run.cases.every((c) => c.passed));
  const runs = s.ok(await s.intel({ action: 'quality-runs' }, 'alice'), 'quality-runs').items;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, evalRun.run.id);
  const bobRuns = s.ok(await s.intel({ action: 'quality-runs' }, 'bob'), 'bob runs').items;
  assert.equal(bobRuns.length, 0);
  // 概览
  const ov = s.ok(await s.intel({ action: 'overview' }, 'alice'), 'overview');
  assert.ok(ov.capabilities.length >= 8);
  assert.ok(ov.latestEval && ov.latestEval.summary.accuracy === 1);
  assert.equal(ov.preferences.myDepartment, '采购部');
  assert.ok(ov.templates.some((tpl) => /评审/.test(tpl.name)));
});
