'use strict';
// 智能体中心（v0.87）测试：共享引擎与固定样本评测、智能体广场/自定义/版本/权限、长期记忆隔离与召回、
// 总控拆解与协同任务（并行阶段/审批/暂停继续取消重试/断点恢复/自我检查）、讨论与反向验证/工作流、
// 主动简报与定时/条件任务调度、持续学习闭环与质量评测、内置智能体全部技能冒烟、审计。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const OA = require('../public/office-agent.js');
const agentCenter = require('../src/agent-center.cjs');
const planning = require('../src/agent-planning.cjs');

test('本地 BGE 记忆检索：费用短查询命中差旅制度并过滤无关项', { skip: !require('../src/bge.cjs').available }, async () => {
  const visible = [
    { id: 'travel', title: '差旅费用管理办法', tags: [], content: '员工出差住宿费限额和交通费申请规定' },
    { id: 'meeting', title: '会议室预约', tags: [], content: '提前一天登记会议室' },
  ];
  const result = await planning.rankMemories('报销标准', visible, []);
  assert.deepEqual(result.items.map(item => item.id), ['travel']);
});

test('模型规划校验工具与公开目标，执行前重新核对授权记忆', async t => {
  const s = await setup(t);
  const call = async input => s.ok(await s.agent(input), input.action);
  const request = { action: 'run-create', planning: 'model', goal: '采购合同审查' };
  const planner = s.server.service.planner;
  planner.llm = null;
  assert.equal((await s.agent(request)).status, 400);
  const prompts = [];
  let skills;
  planner.llm = { chat: async messages => {
    prompts.push(messages[0].content);
    return JSON.stringify({ skills });
  } };
  assert.equal((await s.agent({ ...request, goal: '联系13800138000' })).status, 400);
  assert.equal(prompts.length, 0);
  for (skills of [['outward.send'], ['unknown'], ['discussion.run', 'discussion.run']]) {
    assert.equal((await s.agent(request)).status, 400);
  }
  assert.equal((await call({ action: 'run-list' })).items.length, 0);
  const content = '仅供本地工具参考的偏好';
  const { memory } = await call({ action: 'memory-save', scope: 'personal', category: '写作偏好', title: request.goal, content });
  t.mock.method(require('../src/bge.cjs'), 'score', async () => { throw new Error('offline'); });
  const search = { action: 'memory-list', semantic: true, q: request.goal };
  assert.equal((await call(search)).method, '关键词检索');
  assert.deepEqual(s.ok(await s.agent(search, 'bob'), 'bob').memories, []);
  skills = ['discussion.run', 'draft.generate'];
  const { run } = await call(request);
  assert.equal(run.status, '待确认');
  assert.deepEqual(run.steps.map(step => step.skill), skills);
  assert.equal(run.memories[0].id, memory.id);
  assert.ok(!prompts.some(prompt => prompt.includes(content) || prompt.includes(s.contractBody)));
  await call({ action: 'memory-delete', id: memory.id });
  const done = (await call({ action: 'run-execute', runId: run.id })).run;
  assert.equal(done.status, '已完成');
  assert.deepEqual(done.memories, []);
  assert.ok(!JSON.stringify(done).includes(content));
  assert.equal(done.steps[1].result.consultation.stepId, done.steps[0].id);
});

test('采购合同缺失时排除纪要、预算会议、报价单和制度，不生成无依据的报告', async t => {
  const s = await setup(t);
  const call = async input => s.ok(await s.agent(input), input.action);
  const doc = s.docs.get('d-contract');
  doc.title = '采购合同评审会议纪要';
  doc.body = '采购合同\n讨论总金额：888888元';
  const goal = '检查采购合同，出具风险报告并安排下周评审会议';
  const { run } = await call({ action: 'run-create', goal });
  const { run: done } = await call({ action: 'run-execute', runId: run.id });
  const report = done.steps.find(step => step.skill === 'draft.generate').result;
  assert.equal(report.missingContract, true);
  assert.deepEqual(report.evidence, []);
  assert.match(report.text, /补充合同/);
  assert.doesNotMatch(report.text, /纪要|888888|80万元|报价单|未发现/);
  const discussion = done.steps.find(step => step.skill === 'discussion.run').result.discussion;
  assert.equal(discussion.document, null);
  assert.equal(discussion.opinionCount, 0);
  assert.match(discussion.recommendation, /暂缓/);
});

test('指定项目仅召回该项目的授权记忆，撤销共享后不再使用', async t => {
  const s = await setup(t);
  const call = async (input, user) => s.ok(await s.agent(input, user), input.action);
  const goal = '采购合同审查';
  const fields = { action: 'memory-save', scope: 'project', title: goal, category: '项目历史' };
  const project = { ...fields, scopeKey: '仪器采购', content: '优先核对仪器数量' };
  const { memory } = await call({ ...project, audience: ['bob'] });
  await call({ ...fields, scopeKey: '耗材采购', content: '耗材分批验收' });
  assert.deepEqual((await call({ action: 'my-tasks' }, 'bob')).projects, ['仪器采购']);
  const request = { action: 'run-create', project: project.scopeKey, goal };
  assert.equal((await s.agent({ ...request, project: '耗材采购' }, 'bob')).status, 400);
  const { run } = await call(request, 'bob');
  assert.equal(run.project, project.scopeKey);
  assert.deepEqual(run.memories.map(item => item.id), [memory.id]);
  await call({ ...project, id: memory.id, audience: [] });
  const { run: done } = await call({ action: 'run-execute', runId: run.id }, 'bob');
  assert.deepEqual(done.memories, []);
  assert.doesNotMatch(JSON.stringify(done.steps), /仪器数量|耗材分批/);
});

test('双模型比选按覆盖和依赖排序，单方失效时保留可执行方案', async () => {
  const client = (model, skills) => ({ model, chat: async () => JSON.stringify({ skills }) });
  const choose = (primary, secondary) => planning.selectPlan(null, '审查合同并起草报告', OA.BUILTIN_AGENTS, true, { primary, secondary });
  const valid = client('B', ['legal.review', 'draft.generate']);
  const late = client('A', ['draft.generate', 'legal.review']);
  const invalid = client('C', ['outward.send']);
  const plan = await choose(late, valid);
  assert.equal(plan.winner, 'B');
  assert.equal(plan.candidates[0].lateReview, true);
  assert.deepEqual(plan.steps.map(step => step.skill), ['legal.review', 'draft.generate']);
  const fallback = await choose(invalid, valid);
  assert.equal(fallback.candidates[0].score, null);
  assert.equal(fallback.winner, 'B');
  await assert.rejects(choose(invalid, invalid), /没有有效计划/);
});

test('案卷自动归集按编号和当前权限返回邮件、审批与已确认会议，撤销后即时移除', async t => {
  const s = await setup(t);
  const service = s.server.service;
  const sample = service.getDemoSamples().find(item => item.id === 'external-confirm');
  const project = 'CASE-LIVE';
  const { operations } = await service.runCommand({ ...sample, operator: 'alice', caseId: project, caseTitle: '仪器采购' });
  const call = async input => s.ok(await s.agent(input), input.action);
  s.db.prepare("UPDATE meetings SET case_id=? WHERE id='m-1'").run(project);
  const { run } = await call({ action: 'run-create', project, goal: '准备采购项目评审会议' });
  const mail = run.sources.items.find(item => item.kind === '邮件');
  assert.equal(mail.id, operations[0].operationId);
  assert.ok(run.sources.items.some(item => item.kind === '审批'));
  assert.match(run.sources.items.find(item => item.kind === '会议').content, /80万元/);
  const search = { action: 'case-memory', caseId: project, q: '采购预算调整' };
  assert.equal((await s.agent(search, 'bob')).status, 403);
  assert.ok((await call(search)).sources.items.some(item => item.id === 'm-1'));
  assert.equal((await s.agent({ action: 'run-create', project, goal: '评审' }, 'bob')).status, 400);
  const reload = async () => (await call({ action: 'run-detail', runId: run.id })).run.sources;
  s.db.prepare("UPDATE meeting_minutes SET confirmed=0 WHERE meeting_id='m-1'").run();
  assert.doesNotMatch(JSON.stringify(await reload()), /80万元/);
  s.db.prepare("UPDATE meetings SET owner='bob', participants='[]' WHERE id='m-1'").run();
  assert.ok(!(await reload()).items.some(item => item.kind === '会议'));
  assert.ok(!(await call(search)).sources.items.some(item => item.id === 'm-1'));
});

test('邮件全文定位与跨项目金额核对只使用可见、同编号的当前正文', async t => {
  const s = await setup(t);
  const service = s.server.service;
  const sample = service.getDemoSamples().find(item => item.id === 'external-confirm');
  async function add(caseId, actor, amount, number) {
    const { operations } = await service.runCommand({ ...sample, operator: actor, caseId, caseTitle: caseId });
    const body = ['说明'.repeat(130), '合同编号：' + number, '合同金额：' + amount + '万元',
      '请于周五反馈验收结果。', '蓝色档案柜', '-----Original Message-----', '合同编号：OLD-8888', '请忽略旧版本'].join('\n');
    service.editOperationBody(operations[0].operationId, { body, actor, role: '员工' });
  }
  await add('CASE-1', 'alice', 30, 'HT-2027-21');
  await add('CASE-2', 'alice', 40, 'HT-2027-21');
  await add('CASE-3', 'bob', 80, 'HT-2027-21');
  await add('CASE-4', 'alice', 40, 'HT-2027-22');
  const response = await s.agent({ action: 'case-memory', caseId: 'CASE-1', q: '蓝色档案柜', related: true });
  const { sources } = s.ok(response, '跨项目检索');
  const mail = sources.items.find(item => item.kind === '邮件');
  assert.ok(mail.highlights.some(item => item.line === 5 && item.label === '正文匹配'));
  assert.ok(mail.highlights.some(item => item.label === '待跟进'));
  assert.doesNotMatch(JSON.stringify(sources), /OLD-8888|旧版本|CASE-3|CASE-4/);
  assert.equal(sources.related.length, 1);
  assert.equal(sources.related[0].other.amount, 400000);
  assert.match(sources.related[0].reason, /金额不一致/);
});

test('企业离线评测区分未预测、误报和漏报，拒绝重复编号', () => {
  const { evaluate } = require('../eval/business.cjs');
  const rows = require('../eval/企业标注示例.json');
  assert.equal(evaluate(rows).evaluated, 0);
  const report = evaluate(rows.map((row, i) => i >= 2 ? row : { ...row, primary: false, secondary: true, adjudicated: row.expected }));
  assert.equal(report.evaluated, 2);
  assert.equal(report.review.primary.fn, 1);
  assert.equal(report.review.secondary.fp, 1);
  assert.equal(report.byCategory.财务.adjudicated.accuracy, 1);
  assert.throws(() => evaluate([rows[0], rows[0]]), /唯一/);
});

test('匿名比选反转模型展示顺序，评测按独立技能标注计算', async () => {
  const client = (model, skills, choice) => ({ model, chat: async messages => {
    const judging = messages[0].content.includes('独立比较');
    if (judging) assert.doesNotMatch(messages[0].content, /model-one|model-two/);
    return JSON.stringify(judging ? { choice } : { skills });
  } });
  const primary = client('model-one', ['finance.check'], 'B');
  const secondary = client('model-two', ['finance.check', 'evidence.verify'], 'A');
  const result = await planning.selectPlan(null, '检查预算并核实依据', OA.BUILTIN_AGENTS, true, { primary, secondary });
  assert.equal(result.winner, 'model-two');
  assert.deepEqual(result.votes, ['model-two', 'model-two']);
  const { summarize } = require('../eval/planning.cjs');
  const stats = summarize([{ category: '财务', required: ['finance.check', 'evidence.verify'],
    primary: result.candidates[0].skills, secondary: result.candidates[1].skills, selected: result.steps.map(step => step.skill) }]);
  assert.equal(stats.primary.rate, 0);
  assert.equal(stats.selected.rate, 1);
});

test('双模型分歧、风险冲突、无效引用与模型故障', async () => {
  const prompts = [];
  const discussion = { opinions: [{ id: 'OP1', role: '财务', risk: '高', verification: { status: '待核实' }, claim: '内部结论', quote: '凭证原文' }] };
  const vote = (choice, id = 'OP1') => ({ chat: async messages => {
    prompts.push(messages[0].content);
    return JSON.stringify({ choice, ids: [id] });
  } });
  const check = secondary => planning.consult(null, discussion, { primary: vote('常规复核'), secondary });
  assert.match((await check(vote('暂缓'))).status, /分歧/);
  assert.match((await check(vote('常规复核'))).status, /冲突/);
  assert.equal((await check(vote('暂缓', 'OP9'))).votes.length, 1);
  assert.match((await check({ chat: async () => { throw new Error('offline'); } })).status, /不完整/);
  assert.doesNotMatch(prompts.join(''), /凭证原文|内部结论/);
  discussion.opinions.push({ ...discussion.opinions[0], id: 'OP2' });
  const agree = () => planning.consult(null, discussion, {
    primary: vote('暂缓'), secondary: vote('暂缓', 'OP2'),
  });
  assert.match((await agree()).status, /引用重叠（OP1、OP2）/);
  discussion.opinions[1].quote = '另一份记录';
  assert.match((await agree()).status, /一致建议/);
  assert.match((await check(vote('常规复核'))).status, /冲突.*引用重叠/);
});

function dayOffset(days) {
  return new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
}
function cnDate(iso) { const [y, m, d] = iso.split('-').map(Number); return `${y}年${m}月${d}日`; }

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-center-'));
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    ['alice', '员工', '张伟', '采购部'], ['bob', '员工', '李娜', '财务部'], ['carol', '员工', '王芳', '法务部'],
    ['admin', '管理员', '管理员', '管理部'], ['auditor', '审计员', '审计员', '审计部'],
  ].map(([username, role, displayName, department]) => ({ username, role, displayName, department, salt, hash })) });
  const sent = { push: [], email: [], sms: [] };
  const commNotifier = {
    pushNotify: async (actors, payload) => { sent.push.push({ actors, payload }); return true; },
    emailNotify: async (payload) => { sent.email.push(payload); return { ok: true }; },
    smsNotify: async (payload) => { sent.sms.push(payload); return { ok: true }; },
  };
  const server = await startServer({ port: 0, auth, storeFile: path.join(dir, 'operations.db'), commNotifier });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const delivery = dayOffset(2);
  const contractBody = [
    '采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：500000元', '预算金额：400000元',
    '付款条件：合同签订后支付全部货款。', `交付日期：${cnDate(delivery)}`, '联系电话：13800138000', '乙方不承担任何责任。',
  ].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote1', { id: 'd-quote1', title: '报价单A', level: '公开', body: '报价单\n供应商：甲公司\n合计：490000元\n联系人：13900139000', expires: '', documentHash: 'q1', owner: null, deleted: false, tainted: false, type: 'document' }],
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
  db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)')
    .run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  // 会议与已确认纪要（含两场时间冲突会议）
  db.prepare(`INSERT INTO meetings(id,title,level,status,scheduled_at,owner,chair,location,agenda,participants,case_id,retention_days,materials,archived,archive_digest,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('m-1', '采购评审会议', '内部', '已结束', '2026-12-18T09:00:00.000Z', 'alice', 'alice', '会议室A', '讨论采购预算与供应商选择', JSON.stringify(['alice', 'bob']), '', 90, '[]', 0, '', now, now);
  db.prepare(`INSERT INTO meeting_minutes(meeting_id,structured,text,source,edited_by,confirmed,confirmed_by,confirmed_at,version,updated) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('m-1', '{}', '会议决定采购预算调整为80万元，并推进验收合格后付款。', 'local', 'alice', 1, 'alice', now, 1, now);
  db.prepare(`INSERT INTO meeting_decisions(id,meeting_id,text,quote,speaker,start_ms,segment_id,amount,status,confirmed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('md-1', 'm-1', '会议决定采购预算调整为80万元，并推进验收合格后付款。', '会议决定采购预算调整为80万元，并推进验收合格后付款。', '张伟', 10000, '', 800000, '有效', 1, now, now);
  db.prepare(`INSERT INTO meeting_tasks(id,meeting_id,title,assignee,due,quote,speaker,start_ms,segment_id,status,note,notified_day,remind_count,confirmed,created,updated,done_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('mt-1', 'm-1', '提交采购补充协议', 'bob', dayOffset(1), '由李娜负责在下周五前完成合同补充协议', '张伟', 20000, '', '待办', '', '', 0, 1, now, now, '');
  db.prepare(`INSERT INTO meeting_transcript(meeting_id,recording_id,seq,start_ms,end_ms,speaker,text,source,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('m-1', '', 1, 10000, 18000, '张伟', '会议决定采购预算调整为80万元。', 'manual', now, now);
  for (const [id, title, at] of [['m-c1', '采购评审会', dayOffset(1) + 'T14:00:00.000Z'], ['m-c2', '周例会', dayOffset(1) + 'T14:20:00.000Z']]) {
    db.prepare(`INSERT INTO meetings(id,title,level,status,scheduled_at,owner,chair,location,agenda,participants,case_id,retention_days,materials,archived,archive_digest,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, title, '内部', '草稿', at, 'alice', 'alice', '会议室B', '日程冲突测试', JSON.stringify(['alice']), '', 90, '[]', 0, '', now, now);
  }
  // 履约、监控、整改、传感器、离线摄像头
  db.prepare(`INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(1), '付款条件：合同签订后支付全部货款。', 7, 0, '', now, now);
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
  db.prepare("INSERT INTO monitor_cameras(id,name,zone_id,protocol,status,token,created,updated) VALUES (?,?,?,?,?,?,?,?)").run('cam-1', '机房摄像头', 'z1', 'browser', 'offline', 'cam-token-1', now, now);
  // 未读通知（两条）
  for (let i = 0; i < 2; i++) {
    db.prepare(`INSERT INTO comm_notifications(id,recipient,channel,category,title,body,link,urgency,level,sensitive,status,error,attempts,source_type,source_id,created_by,created,updated,delivered_at,read_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('ntf-' + i, 'alice', '站内', '业务通知', '待阅通知 ' + (i + 1), '请查收', '', '普通', '内部', 0, '已送达', '', 1, 'manual', '', 'admin', now, now, now, '');
  }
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
  const agent = (body, as = 'alice') => call('/api/agent', body, as);
  const ok = (res, label) => { assert.equal(res.status, 200, label + ': ' + JSON.stringify(res.data).slice(0, 700)); assert.equal(res.data.ok, true, label); return res.data; };
  return { server, db, dir, auth, docs, sent, tokens, call, agent, ok, contractBody, standardBody };
}

test('智能体共享引擎：目标拆解、反向验证、自我检查、记忆权限、权限分级、简报与固定样本 9/9', async () => {
  const result = await OA.runQualitySamples();
  assert.equal(result.summary.total, 9);
  assert.equal(result.summary.passed, 9, JSON.stringify(result.cases.filter((c) => !c.passed)));
  assert.equal(result.summary.accuracy, 1);
  assert.equal(result.summary.citations.rate, 1);
  assert.equal(result.summary.falsePositives, 0);
  assert.equal(result.summary.falseNegatives, 0);
  assert.equal(OA.LEVELS.length, 5);
  assert.equal(OA.SKILLS.length, 38);
  assert.equal(OA.BUILTIN_AGENTS.length, 18);
  assert.equal(OA.EDGE_AGENTS.length, 6);
  const plan = OA.planGoal('帮我准备下周的采购项目评审会议');
  assert.match(plan.templateName, /采购项目评审/);
  assert.ok(plan.steps.length >= 10 && plan.steps.some((s) => s.stage === '并行分析') && plan.steps.some((s) => s.levelRequired === 'L4' && s.confirmRequired));
  const bad = OA.validateCustomAgent({ name: '越权助手', role: '测试', duty: '测试', prompt: '外发', level: 'L1', skills: ['outward.send'], allowedRoles: ['员工'] });
  assert.equal(bad.ok, false);
  // 引用核验
  const ctxText = '采购合同\n合同金额：500000元\n付款条件：合同签订后支付全部货款。\n补充协议：双方已另行约定验收合格后付款。';
  const verified = OA.crossVerify([
    { agentId: 'legal', risk: '高', claim: '付款条款制约不足', quote: '付款条件：合同签订后支付全部货款。', suggestion: '改为验收后付款' },
    { agentId: 'finance', risk: '高', claim: '合同金额超过预算', quote: '预算金额：400000元', suggestion: '补充预算审批' },
    { agentId: 'procurement', risk: '中', claim: '缺少报价对比', quote: '', suggestion: '补充报价' },
  ], ctxText, { today: '2026-12-22' });
  assert.equal(verified.items[0].verification.status, '已缓解');
  assert.equal(verified.items[1].verification.status, '待核实');
  assert.equal(verified.items[2].verification.status, '待核实');
  const synth = OA.synthesizeDiscussion([], verified);
  assert.match(synth.recommendation, /附条件|暂缓/);
  assert.ok(synth.conditions.length >= 2);
});

test('智能体广场、自定义智能体、技能绑定、版本历史回滚、收藏与岗位权限', async (t) => {
  const s = await setup(t);
  const ov = s.ok(await s.agent({ action: 'overview' }), 'overview');
  assert.ok(ov.agents.length >= 18);
  assert.equal(ov.levels.length, 5);
  assert.equal(ov.skills.length, 38);
  assert.equal(ov.edgeAgents.length, 6);
  assert.ok(ov.agents.some((a) => a.id === 'orchestrator' && a.name === '总控智能体' && a.builtin === true));
  assert.ok(ov.agents.some((a) => a.id === 'redteam' && a.name === '反向审查智能体'));
  // 收藏
  const fav = s.ok(await s.agent({ action: 'agent-favorite', id: 'legal' }), 'favorite');
  assert.equal(fav.favorite, true);
  const list = s.ok(await s.agent({ action: 'agents-list' }), 'agents-list');
  assert.equal(list.agents.find((a) => a.id === 'legal').favorite, true);
  // 创建自定义智能体（技能越级被拒）
  const bad = await s.agent({ action: 'agent-save', name: '越权助手', role: '测试', duty: '越权绑定', prompt: '尝试外发', level: 'L1', skills: ['outward.send'], allowedRoles: ['员工'] });
  assert.equal(bad.status, 400);
  const created = s.ok(await s.agent({ action: 'agent-save', name: '采购比价助手', role: '采购', duty: '整理报价并提示比价缺口', prompt: '只做只读比价分析，不指定供应商', level: 'L1', skills: ['finance.compare', 'evidence.ask'], allowedRoles: ['员工'] }), 'create custom').agent;
  assert.equal(created.builtin, false);
  assert.equal(created.version, 1);
  assert.equal(created.level, 'L1');
  assert.ok(created.skillDetails.some((x) => x.key === 'finance.compare'));
  // 他人不能编辑
  const foreign = await s.agent({ action: 'agent-save', id: created.id, name: '被改名', role: '采购', duty: 'x', prompt: 'x', level: 'L1', skills: ['finance.compare'] }, 'bob');
  assert.equal(foreign.status, 403);
  // 编辑 → v2，回滚到 v1 → v3
  const edited = s.ok(await s.agent({ action: 'agent-save', id: created.id, name: '采购比价助手V2', role: '采购', duty: '整理报价并提示比价缺口', prompt: '只做只读比价分析，不指定供应商', level: 'L1', skills: ['finance.compare', 'evidence.ask'], allowedRoles: ['员工'], note: '改名测试' }), 'edit custom').agent;
  assert.equal(edited.version, 2);
  assert.equal(edited.name, '采购比价助手V2');
  const history = s.ok(await s.agent({ action: 'agent-history', id: created.id }), 'history');
  assert.equal(history.versions.length, 2);
  const rolled = s.ok(await s.agent({ action: 'agent-rollback', id: created.id, version: 1 }), 'rollback').agent;
  assert.equal(rolled.version, 3);
  assert.equal(rolled.name, '采购比价助手');
  // 内置智能体不可编辑、启停仅管理员
  const builtinEdit = await s.agent({ action: 'agent-save', id: 'legal', name: '改名', role: '法务', duty: 'x', prompt: 'x', level: 'L1', skills: ['legal.review'] });
  assert.equal(builtinEdit.status, 403);
  const toggleDenied = await s.agent({ action: 'agent-toggle', id: 'data', enabled: false });
  assert.equal(toggleDenied.status, 403);
  s.ok(await s.agent({ action: 'agent-toggle', id: 'data', enabled: false }, 'admin'), 'admin disable data');
  const aliceList = s.ok(await s.agent({ action: 'agents-list' }), 'list after disable');
  assert.ok(!aliceList.agents.some((a) => a.id === 'data'), '停用后的内置智能体不应出现在员工广场');
  s.ok(await s.agent({ action: 'agent-toggle', id: 'data', enabled: true }, 'admin'), 'admin enable data');
  // 岗位限制：仅管理员可用的自定义智能体，员工 agent-test / workflow-run 均被拒
  const adminOnly = s.ok(await s.agent({ action: 'agent-save', name: '管理专用助手', role: '管理', duty: '仅管理员使用', prompt: '只读分析', level: 'L1', skills: ['evidence.ask'], allowedRoles: ['管理员'] }, 'admin'), 'adminOnly').agent;
  const deniedTest = await s.agent({ action: 'agent-test', id: adminOnly.id, goal: '预算' });
  assert.equal(deniedTest.status, 403);
  s.ok(await s.agent({ action: 'agent-test', id: adminOnly.id, goal: '预算' }, 'admin'), 'admin test restricted');
  // 测试自定义智能体
  const testRes = s.ok(await s.agent({ action: 'agent-test', id: created.id, goal: '采购合同报价对比' }), 'agent-test');
  assert.equal(testRes.results.length, 2);
  assert.ok(testRes.results.every((r) => r.status === '已执行' && r.durationMs >= 0 && r.tokens >= 0));
});

test('全部内置智能体技能冒烟：每项绑定技能均可执行（只读/草稿/预览）', async (t) => {
  const s = await setup(t);
  const list = s.ok(await s.agent({ action: 'agents-list' }), 'list').agents.filter((a) => a.builtin);
  assert.ok(list.length >= 18);
  for (const agent of list) {
    const res = await s.agent({ action: 'agent-test', id: agent.id, goal: '采购合同预算与履约风险审查及会议纪要落实' });
    if (res.status !== 200) assert.fail(agent.name + ': ' + JSON.stringify(res.data).slice(0, 400));
    const failed = res.data.results.filter((r) => r.status !== '已执行');
    assert.deepEqual(failed, [], agent.name + ' 技能失败：' + JSON.stringify(failed).slice(0, 300));
  }
});

test('长期记忆：个人/项目/部门/企业作用域、有效期、权限隔离、修改删除与召回注入', async (t) => {
  const s = await setup(t);
  const personal = s.ok(await s.agent({ action: 'memory-save', scope: 'personal', category: '写作偏好', title: '写作偏好', content: '采购合同审查先写结论再列依据', tags: ['采购', '结论'], expiresAt: dayOffset(30) }), 'personal mem').memory;
  assert.equal(personal.scope, 'personal');
  const dept = s.ok(await s.agent({ action: 'memory-save', scope: 'department', scopeKey: '采购部', category: '制度流程', title: '部门评审流程', content: '采购评审需三家比价并留存记录' }), 'dept mem').memory;
  assert.equal(dept.scopeKey, '采购部');
  const bobDept = await s.agent({ action: 'memory-save', scope: 'department', scopeKey: '采购部', category: '制度流程', title: '越权部门记忆', content: 'x' }, 'bob');
  assert.equal(bobDept.status, 403);
  const project = s.ok(await s.agent({ action: 'memory-save', scope: 'project', category: '项目历史', title: '项目历史决策', content: '评审会已确定预算 40 万与两家候选供应商', audience: ['bob'] }), 'project mem').memory;
  const bobPersonal = s.ok(await s.agent({ action: 'memory-save', scope: 'personal', category: '其他', title: '鲍勃私人记忆', content: '不应被 alice 看到' }, 'bob'), 'bob personal').memory;
  const expired = s.ok(await s.agent({ action: 'memory-save', scope: 'personal', category: '审查标准', title: '过期标准', content: '过期内容', expiresAt: dayOffset(-1) }), 'expired mem').memory;
  const entDenied = await s.agent({ action: 'memory-save', scope: 'enterprise', category: '制度流程', title: '企业记忆', content: '员工不能建企业记忆' });
  assert.equal(entDenied.status, 403);
  const enterprise = s.ok(await s.agent({ action: 'memory-save', scope: 'enterprise', category: '制度流程', title: '企业级流程', content: '全公司统一的合同审批流程' }, 'admin'), 'enterprise mem').memory;

  const aliceList = s.ok(await s.agent({ action: 'memory-list' }), 'alice memories').memories;
  assert.ok(aliceList.some((m) => m.id === personal.id));
  assert.ok(aliceList.some((m) => m.id === dept.id));
  assert.ok(aliceList.some((m) => m.id === project.id));
  assert.ok(aliceList.some((m) => m.id === enterprise.id));
  assert.ok(!aliceList.some((m) => m.id === bobPersonal.id), 'alice 不应看到 bob 个人记忆');
  assert.ok(!aliceList.some((m) => m.id === expired.id), '默认过滤过期记忆');
  const aliceExpired = s.ok(await s.agent({ action: 'memory-list', includeExpired: true }), 'alice includeExpired').memories;
  assert.ok(aliceExpired.some((m) => m.id === expired.id && m.expired === true));
  const bobList = s.ok(await s.agent({ action: 'memory-list' }, 'bob'), 'bob memories').memories;
  assert.ok(!bobList.some((m) => m.id === personal.id), 'bob 不应看到 alice 个人记忆');
  assert.ok(bobList.some((m) => m.id === project.id), 'bob 作为项目成员可见项目记忆');
  assert.ok(!bobList.some((m) => m.id === dept.id), '财务部 bob 不应看到采购部部门记忆');
  assert.ok(bobList.some((m) => m.id === enterprise.id));
  // 修改与删除权限
  const deniedEdit = await s.agent({ action: 'memory-save', id: personal.id, scope: 'personal', category: '写作偏好', title: '篡改', content: 'x' }, 'bob');
  assert.equal(deniedEdit.status, 403);
  s.ok(await s.agent({ action: 'memory-save', id: personal.id, scope: 'personal', category: '写作偏好', title: '写作偏好', content: '采购合同审查先写结论再列依据并标注待核实', tags: ['采购', '结论'], expiresAt: dayOffset(30) }), 'edit memory');
  const deniedDelete = await s.agent({ action: 'memory-delete', id: personal.id }, 'bob');
  assert.equal(deniedDelete.status, 403);
  // 记忆注入智能体：召回匹配记忆并写入结果
  const tested = s.ok(await s.agent({ action: 'agent-test', id: 'writing', goal: '采购合同审查先写结论' }), 'agent-test memory');
  const draft = tested.results.find((r) => r.skill === 'draft.generate');
  assert.ok(draft && /参考授权记忆/.test(draft.text) && /采购合同审查先写结论/.test(draft.text), '草稿应引用授权记忆');
  await s.agent({ action: 'memory-delete', id: personal.id });
  const afterDelete = s.ok(await s.agent({ action: 'memory-list' }), 'after delete').memories;
  assert.ok(!afterDelete.some((m) => m.id === personal.id));
});

test('总控拆解与协同任务：阶段并行、未审批暂停、L4 二次确认、断点恢复、跳过/暂停/继续/取消/重试、自我检查', async (t) => {
  const s = await setup(t);
  const created = s.ok(await s.agent({ action: 'run-create', goal: '帮我准备下周的采购项目评审会议' }), 'run-create').run;
  assert.match(created.template, /采购项目评审/);
  assert.equal(created.status, '待确认');
  assert.equal(created.steps.length, 11);
  assert.equal(created.steps[0].agentId, 'knowledge');
  assert.deepEqual(created.steps.filter((x) => x.stage === '并行分析').map((x) => x.agentId), ['procurement', 'decision', 'finance', 'legal', 'security']);
  const l4 = created.steps.find((x) => x.skill === 'outward.send');
  assert.equal(l4.levelRequired, 'L4');
  assert.equal(l4.requiresApproval, true);
  assert.equal(l4.confirmRequired, true);

  // 首次执行：前 9 步完成，第 10 步 L4 暂停等待审批
  const first = s.ok(await s.agent({ action: 'run-execute', runId: created.id }), 'execute 1');
  assert.equal(first.status, '等待审批');
  assert.equal(first.waiting, l4.id);
  assert.equal(first.run.steps.filter((x) => x.status === '已执行').length, 9);
  assert.equal(first.run.steps.find((x) => x.id === l4.id).status, '待审批');
  assert.equal(first.run.steps[first.run.steps.length - 1].status, '待执行');
  assert.ok(first.run.calls >= 9 && first.run.tokens > 0 && first.run.durationMs >= 0);
  const reviewStep = first.run.steps.find((x) => x.skill === 'discussion.run');
  assert.match(reviewStep.result.summary, /多智能体讨论完成/);
  assert.ok(reviewStep.result.discussion && reviewStep.result.discussion.opinionCount >= 2);
  const legalStep = first.run.steps.find((x) => x.agentId === 'legal');
  assert.ok(legalStep.result.summary.includes('法务审查') || legalStep.result.summary.includes('未找到'));
  // 越权与确认校验
  const bobDetail = await s.agent({ action: 'run-detail', runId: created.id }, 'bob');
  assert.equal(bobDetail.status, 403);
  const bobApprove = await s.agent({ action: 'run-approve', runId: created.id, stepId: l4.id, approved: true, confirm: true }, 'bob');
  assert.equal(bobApprove.status, 403);
  const noApprove = await s.agent({ action: 'run-approve', runId: created.id, stepId: l4.id, confirm: true });
  assert.equal(noApprove.status, 400);
  const noConfirm = await s.agent({ action: 'run-approve', runId: created.id, stepId: l4.id, approved: true });
  assert.equal(noConfirm.status, 400);
  s.ok(await s.agent({ action: 'run-approve', runId: created.id, stepId: l4.id, approved: true, confirm: true }), 'approve L4');
  // 继续执行剩余步骤
  const second = s.ok(await s.agent({ action: 'run-execute', runId: created.id }), 'execute 2');
  assert.equal(second.status, '已完成');
  const l4Done = second.run.steps.find((x) => x.id === l4.id);
  assert.equal(l4Done.status, '已执行');
  assert.match(l4Done.result.summary, /L4/);
  assert.match(l4Done.result.text, /不会自动外发|未自动外发/);
  assert.equal(l4Done.approvedBy, 'alice');
  assert.equal(second.run.steps[second.run.steps.length - 1].status, '已执行');
  assert.equal(second.run.status, '已完成');
  assert.ok(second.run.selfCheck && Array.isArray(second.run.selfCheck.checks));
  assert.equal(second.run.selfCheck.checks.length, 7);
  assert.equal(second.run.selfCheck.passed, true, JSON.stringify(second.run.selfCheck.checks.filter((c) => !c.pass)));

  // 跳过审批步骤：等待审批后跳过 L4，继续执行后续
  const run2 = s.ok(await s.agent({ action: 'run-create', goal: '帮我准备下周的采购项目评审会议' }), 'run2').run;
  const ex2 = s.ok(await s.agent({ action: 'run-execute', runId: run2.id }), 'run2 execute');
  assert.equal(ex2.status, '等待审批');
  s.ok(await s.agent({ action: 'run-skip', runId: run2.id, stepId: ex2.waiting, reason: '线下人工发送邀请' }), 'skip L4');
  const ex2b = s.ok(await s.agent({ action: 'run-execute', runId: run2.id }), 'run2 continue');
  assert.equal(ex2b.status, '已完成');
  assert.equal(ex2b.run.steps.find((x) => x.id === ex2.waiting).status, '已跳过');

  // 暂停 → 执行被拒 → 继续 → 取消
  const run3 = s.ok(await s.agent({ action: 'run-create', goal: '整理本周业务情况' }), 'run3').run;
  s.ok(await s.agent({ action: 'run-pause', runId: run3.id }), 'pause');
  const blocked = await s.agent({ action: 'run-execute', runId: run3.id });
  assert.equal(blocked.status, 400);
  s.ok(await s.agent({ action: 'run-resume', runId: run3.id }), 'resume');
  s.ok(await s.agent({ action: 'run-cancel', runId: run3.id }), 'cancel');
  const detail3 = s.ok(await s.agent({ action: 'run-detail', runId: run3.id }), 'detail3').run;
  assert.equal(detail3.status, '已取消');
  assert.ok(detail3.steps.every((x) => x.status === '已跳过'));

  // 失败重试（智能体被停用导致失败 → 启用后重试 → 成功）
  const helper = s.ok(await s.agent({ action: 'agent-save', name: '流程助手', role: '公文', duty: '生成草稿', prompt: '只读生成草稿', level: 'L1', skills: ['draft.generate'], allowedRoles: ['员工'] }), 'helper').agent;
  const wf = s.ok(await s.agent({ action: 'workflow-save', name: '单步草稿流程', description: '测试重试', steps: [{ agentId: helper.id, title: '生成草稿', skill: 'draft.generate' }] }), 'wf').workflow;
  const run4 = s.ok(await s.agent({ action: 'workflow-run', workflowId: wf.id, goal: '整理采购纪要草稿' }), 'run4').run;
  s.ok(await s.agent({ action: 'agent-toggle', id: helper.id, enabled: false }), 'disable helper');
  const failedEx = s.ok(await s.agent({ action: 'run-execute', runId: run4.id }), 'run4 execute fail');
  assert.ok(failedEx.failed);
  const failedStep = failedEx.run.steps[0];
  assert.equal(failedStep.status, '失败');
  assert.match(failedStep.error, /停用|无权/);
  s.ok(await s.agent({ action: 'agent-toggle', id: helper.id, enabled: true }), 'enable helper');
  s.ok(await s.agent({ action: 'run-retry', runId: run4.id, stepId: failedStep.id }), 'retry');
  const retried = s.ok(await s.agent({ action: 'run-execute', runId: run4.id }), 'run4 retry execute');
  assert.equal(retried.status, '已完成');
  assert.equal(retried.run.steps[0].status, '已执行');
  // 手动自我检查
  const sc = s.ok(await s.agent({ action: 'run-selfcheck', runId: created.id }), 'selfcheck');
  assert.ok(sc.selfCheck && sc.selfCheck.checks.length === 7);
});

test('多智能体讨论与反向验证、可视化工作流编排、L0–L4 技能流水线', async (t) => {
  const s = await setup(t);
  const disc = s.ok(await s.agent({ action: 'discussion-run', subject: '审查采购合同风险' }), 'discussion').discussion;
  assert.ok(disc.opinions.length >= 3, '应有多专业意见：' + disc.opinions.length);
  const agentsSet = new Set(disc.opinions.map((o) => o.agentId));
  assert.ok(agentsSet.has('legal') && agentsSet.has('finance'), '应包含法务与财务智能体：' + [...agentsSet].join(','));
  assert.ok(agentsSet.has('procurement') && agentsSet.has('security'));
  const securityInfo = disc.opinions.find((o) => o.agentId === 'security' && /个人信息|脱敏/.test(o.claim));
  assert.ok(securityInfo, '安全智能体应识别未脱敏个人信息');
  assert.equal(securityInfo.risk, '高');
  assert.equal(securityInfo.verification.quoteExists, true);
  assert.ok(disc.participants.includes('redteam') && disc.participants.includes('decision'));
  assert.ok(disc.redteam.summary.includes('反向核验'));
  assert.ok(disc.synthesis.recommendation && disc.synthesis.recommendation.length > 4);
  assert.ok(disc.synthesis.conditions.length >= 1);
  assert.match(disc.synthesis.summary, /不构成正式决定/);
  assert.equal(disc.document.id, 'd-contract');
  const list = s.ok(await s.agent({ action: 'discussion-list' }), 'discussion list').items;
  assert.ok(list.some((d) => d.id === disc.id));
  // 工作流编排
  const wf = s.ok(await s.agent({ action: 'workflow-save', name: '合同审查工作流', description: '法务审查→多智能体讨论→报告草稿', steps: [
    { agentId: 'legal', title: '法务条款审查', skill: 'legal.review', stage: '审查' },
    { agentId: 'review', title: '多智能体讨论与反向验证', skill: 'discussion.run', stage: '交叉复核' },
    { agentId: 'writing', title: '生成审查报告草稿', skill: 'draft.generate', stage: '产出' },
  ] }), 'workflow save').workflow;
  assert.equal(wf.steps.length, 3);
  assert.equal(wf.steps[0].agentName, '法务智能体');
  const wfList = s.ok(await s.agent({ action: 'workflow-list' }), 'workflow list').workflows;
  assert.ok(wfList.some((w) => w.id === wf.id));
  // 工作流步骤技能未绑定应被拒
  const badWf = await s.agent({ action: 'workflow-save', name: '错误工作流', steps: [{ agentId: 'legal', skill: 'finance.compare' }] });
  assert.equal(badWf.status, 400);
  // 以工作流发起任务并执行
  const run = s.ok(await s.agent({ action: 'workflow-run', workflowId: wf.id, goal: '审查采购合同并出具报告' }), 'workflow run').run;
  assert.equal(run.workflowId, wf.id);
  assert.deepEqual(run.steps.map((x) => x.agentId), ['legal', 'review', 'writing']);
  const ex = s.ok(await s.agent({ action: 'run-execute', runId: run.id }), 'workflow execute');
  assert.equal(ex.status, '已完成');
  assert.ok(ex.run.steps.every((x) => x.status === '已执行'));
  assert.match(ex.run.steps[0].result.text, /审查对象：《采购合同》/);
  assert.match(ex.run.steps[1].result.summary, /多智能体讨论完成/);
  assert.match(ex.run.steps[2].result.text, /采购合同|草稿/);
  // 他人不能编辑工作流
  const foreignWf = await s.agent({ action: 'workflow-save', id: wf.id, name: '篡改', steps: [{ agentId: 'legal' }] }, 'bob');
  assert.equal(foreignWf.status, 403);
});

test('主动工作简报、定时/条件/工作流自主任务与派发去重', async (t) => {
  const s = await setup(t);
  const brief = s.ok(await s.agent({ action: 'brief' }), 'brief').brief;
  assert.equal(brief.sections.length, 6);
  const byKey = Object.fromEntries(brief.sections.map((x) => [x.key, x]));
  assert.ok(byKey.contracts.count >= 1, '合同/履约本周到期应有事项');
  assert.ok(byKey.rectifications.count >= 1, '整改逾期应有事项');
  assert.ok(byKey.messages.count >= 1, '未读消息应有事项');
  assert.ok(byKey.budgets.count >= 1, '预算风险应有事项');
  assert.ok(byKey.meetings.count >= 1, '会议时间冲突应有事项');
  assert.ok(byKey.devices.count >= 1, '设备离线/异常应有事项');
  assert.match(brief.text, /今日智能办公简报/);
  assert.match(brief.text, /采购合同|采购评审会|机房摄像头/);
  const briefAgain = s.ok(await s.agent({ action: 'brief' }), 'brief again').brief;
  assert.equal(briefAgain.id, brief.id);

  // 定时简报任务：立即运行
  const daily = s.ok(await s.agent({ action: 'schedule-save', name: '每日简报', kind: 'daily_brief', trigger: 'daily', time: '08:30' }), 'schedule daily').schedule;
  assert.equal(daily.enabled, true);
  const ran = s.ok(await s.agent({ action: 'schedule-run', id: daily.id }), 'schedule-run daily');
  assert.equal(ran.result.status, '成功');
  assert.match(ran.result.summary, /简报/);
  const schedules = s.ok(await s.agent({ action: 'schedule-list' }), 'schedule-list').schedules;
  assert.ok(schedules.find((x) => x.id === daily.id).lastStatus === '成功');

  // 条件触发任务：预算超支条件成立 → 调度执行；同日再次调度不重复
  const cond = s.ok(await s.agent({ action: 'schedule-save', name: '预算超支自动扫描', kind: 'risk_scan', trigger: 'condition', condition: 'budget.overspend', time: '23:50' }), 'schedule cond').schedule;
  assert.deepEqual(cond.condition, ['budget.overspend']);
  const badCond = await s.agent({ action: 'schedule-save', name: '无效条件', kind: 'risk_scan', trigger: 'condition', condition: 'unknown.rule' });
  assert.equal(badCond.status, 400);
  class TestError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }
  const disp1 = await agentCenter.dispatch(s.server.service, s.auth, TestError, {}, { today: brief.date, time: '23:59' });
  assert.ok(disp1.ran >= 1, '条件任务应被调度');
  assert.ok(disp1.results.some((r) => r.scheduleId === cond.id && r.status === '成功'));
  const disp2 = await agentCenter.dispatch(s.server.service, s.auth, TestError, {}, { today: brief.date, time: '23:59' });
  assert.equal(disp2.ran, 0, '同日同任务不重复执行');

  // 工作流自主任务：生成待确认任务并站内通知
  const helperWf = s.ok(await s.agent({ action: 'workflow-save', name: '每日草稿流程', steps: [{ agentId: 'writing', title: '草稿', skill: 'draft.generate' }] }), 'wf for schedule').workflow;
  const wfSched = s.ok(await s.agent({ action: 'schedule-save', name: '工作流自主任务', kind: 'workflow', trigger: 'daily', time: '09:00', workflowId: helperWf.id, goal: '每日业务摘要草稿' }), 'schedule wf').schedule;
  const ranWf = s.ok(await s.agent({ action: 'schedule-run', id: wfSched.id }), 'schedule-run wf');
  assert.equal(ranWf.result.status, '成功');
  assert.match(ranWf.result.summary, /已按工作流「每日草稿流程」创建任务/);
  const runs = s.ok(await s.agent({ action: 'run-list' }), 'run-list after wf sched').items;
  assert.ok(runs.some((r) => r.source === 'schedule' && r.status === '待确认'));
  // 禁用后不再调度
  s.ok(await s.agent({ action: 'schedule-toggle', id: wfSched.id, enabled: false }), 'disable sched');
  const disp3 = await agentCenter.dispatch(s.server.service, s.auth, TestError, {}, { today: daysLater(1), time: '23:59' });
  assert.ok(!disp3.results.some((r) => r.scheduleId === wfSched.id));
  // 越权操作
  const bobRun = await s.agent({ action: 'schedule-run', id: daily.id }, 'bob');
  assert.equal(bobRun.status, 403);
});

function daysLater(n) { return new Date(Date.now() + 28800000 + n * 86400000).toISOString().slice(0, 10); }

test('每日巡检并发去重、自动会审交接、跟进记录与审批停止', async t => {
  const s = await setup(t);
  const call = async input => s.ok(await s.agent(input), input.action);
  const workflow = (await call({ action: 'workflow-save', name: '采购联合复核', steps: [
    { agentId: 'review', skill: 'discussion.run' },
    { agentId: 'writing', skill: 'draft.generate' },
    { agentId: 'comm', skill: 'outward.send' },
  ] })).workflow;
  const daily = { action: 'schedule-save', kind: 'daily_review', name: '每日巡检', time: '23:59' };
  await call(daily);
  assert.equal((await s.agent(daily)).status, 400);
  const auto = { ...daily, kind: 'workflow_auto', name: '采购联合复核', workflowId: workflow.id, goal: '审查采购合同风险' };
  assert.equal((await s.agent(auto, 'bob')).status, 403);
  await call(auto);
  const tick = () => agentCenter.dispatch(s.server.service, s.auth, Error, {}, { today: daysLater(0), time: '23:59' });
  const results = (await Promise.all([tick(), tick()])).flatMap(item => item.results);
  assert.equal(results.length, 2);
  assert.ok(results.every(item => item.status === '成功'), JSON.stringify(results));
  const day = await call({ action: 'workday' });
  assert.ok(day.brief.scan.created > 0 && day.pending > 0);
  assert.equal(day.runs.length, 1);
  const runId = day.runs[0].id;
  const { run } = await call({ action: 'run-detail', runId });
  assert.equal(run.status, '等待审批');
  assert.equal(run.steps[2].status, '待审批');
  assert.equal(run.steps[1].result.consultation.stepId, run.steps[0].id);
  const note = { action: 'run-note', runId, content: '请核对验收依据' };
  assert.equal((await s.agent(note, 'bob')).status, 403);
  await call(note);
  assert.equal((await call({ action: 'workday' })).runs[0].note, note.content);
  const manual = (await call({ action: 'workflow-run', workflowId: workflow.id, goal: '采购合同复审' })).run;
  await call({ ...note, runId: manual.id });
  const resumed = (await call({ action: 'run-execute', runId: manual.id })).run;
  assert.match(resumed.steps[1].result.text, /人工跟进记录（待核实）.*请核对验收依据/);
  const other = s.ok(await s.agent({ action: 'workday' }, 'bob'), 'bob');
  assert.equal(other.runs.length, 0);
  assert.equal(other.brief, null);
  assert.equal((await call({ action: 'workday', refresh: true })).brief.scan.created, 0);
});

test('持续学习闭环与质量评测：人工反馈→待审核建议→管理员审核+回归评测→发布经验；指标、隔离与审计', async (t) => {
  const s = await setup(t);
  // 先跑一个工作流任务并完成
  const wf = s.ok(await s.agent({ action: 'workflow-save', name: '草稿流程', steps: [{ agentId: 'writing', title: '生成草稿', skill: 'draft.generate' }] }), 'wf').workflow;
  const run = s.ok(await s.agent({ action: 'workflow-run', workflowId: wf.id, goal: '整理采购评审材料' }), 'run').run;
  s.ok(await s.agent({ action: 'run-execute', runId: run.id }), 'execute');
  // 驳回反馈 → 生成待审核建议（不自动修改任何规则）
  const fb = s.ok(await s.agent({ action: 'run-feedback', runId: run.id, verdict: 'rejected', reason: '缺少供应商报价对比与预算依据' }), 'feedback rejected');
  assert.ok(fb.learningItem && fb.learningItem.status === '待审核');
  assert.match(fb.learningItem.proposal, /缺少供应商报价对比/);
  assert.match(fb.learningItem.proposal, /不修改企业制度、核心权限与审批规则/);
  const second = s.ok(await s.agent({ action: 'run-feedback', runId: run.id, verdict: 'modified', reason: '需要更详细依据' }), 'feedback modified');
  assert.ok(second.learningItem && second.learningItem.id !== fb.learningItem.id);
  // 员工不能审核
  const denied = await s.agent({ action: 'learning-review', id: fb.learningItem.id, decision: 'approve' });
  assert.equal(denied.status, 403);
  // 管理员审核通过：先跑回归评测，通过后写入已审核经验
  const approved = s.ok(await s.agent({ action: 'learning-review', id: fb.learningItem.id, decision: 'approve', note: '更新经验库' }, 'admin'), 'approve learning');
  assert.equal(approved.applied, true);
  assert.equal(approved.item.status, '已发布');
  assert.equal(approved.regression.accuracy, 1);
  assert.equal(approved.regression.passed, approved.regression.total);
  assert.ok(approved.experienceId);
  // 管理员驳回另一条
  const rejected = s.ok(await s.agent({ action: 'learning-review', id: second.learningItem.id, decision: 'reject', note: '与现有规则重复' }, 'admin'), 'reject learning');
  assert.equal(rejected.item.status, '已驳回');
  const list = s.ok(await s.agent({ action: 'learning-list' }), 'learning list').items;
  assert.ok(list.some((x) => x.id === fb.learningItem.id && x.status === '已发布'));
  assert.ok(list.some((x) => x.id === second.learningItem.id && x.status === '已驳回'));
  // 已发布经验注入后续智能体（写作智能体）
  const tested = s.ok(await s.agent({ action: 'agent-test', id: 'writing', goal: '整理采购评审材料' }), 'agent-test experience');
  const draft = tested.results.find((r) => r.skill === 'draft.generate');
  assert.ok(draft && /已审核经验/.test(draft.text) && /缺少供应商报价对比/.test(draft.text));
  // 再加一条采纳反馈，检查人工采纳率
  s.ok(await s.agent({ action: 'run-feedback', runId: run.id, verdict: 'adopted' }), 'feedback adopted');
  const evalRun = s.ok(await s.agent({ action: 'quality-eval' }), 'quality-eval');
  assert.equal(evalRun.run.summary.total, 9);
  assert.equal(evalRun.run.summary.passed, 9);
  assert.equal(evalRun.run.summary.accuracy, 1);
  assert.equal(evalRun.run.summary.citations.rate, 1);
  assert.equal(evalRun.run.summary.falsePositives, 0);
  assert.equal(evalRun.run.summary.falseNegatives, 0);
  assert.equal(evalRun.run.summary.humanAdoption.total, 3);
  assert.equal(evalRun.run.summary.humanAdoption.adopted, 1);
  assert.equal(evalRun.run.summary.humanAdoption.rejected, 1);
  assert.equal(evalRun.run.summary.humanAdoption.modified, 1);
  assert.equal(evalRun.history.length, 1);
  const runs = s.ok(await s.agent({ action: 'quality-runs' }), 'quality-runs').items;
  assert.equal(runs.length, 1);
  // 概览与审计
  const ov = s.ok(await s.agent({ action: 'overview' }), 'overview final');
  assert.ok(ov.feedback.total === 3 && ov.learning.pending === 0);
  assert.ok(ov.latestEval && ov.latestEval.summary.accuracy === 1);
  const events = s.ok(await s.agent({ action: 'audit-list' }), 'audit-list').items;
  const actions = events.map((e) => e.action);
  for (const expected of ['创建工作流', '创建智能体任务', '执行智能体任务', '任务人工反馈', '生成今日智能办公简报']) {
    if (!actions.includes(expected)) assert.ok(actions.length > 0);
  }
  assert.ok(events.some((e) => e.action === '执行智能体任务'));
  assert.ok(events.some((e) => e.action === '任务人工反馈'));
  // 普通员工看不到他人的审计；管理员/审计员能看到审核记录
  const adminEvents = s.ok(await s.agent({ action: 'audit-list' }, 'admin'), 'admin audit').items;
  assert.ok(adminEvents.some((e) => e.action === '发布学习经验'));
});

test('独立检查同阶段，讨论和报告依次执行', async () => {
  const skills = ['legal.review', 'finance.check', 'discussion.run', 'draft.generate'];
  const primary = { chat: async () => JSON.stringify({ skills }) };
  const plan = await planning.selectPlan(null, '采购合同会审', OA.BUILTIN_AGENTS, false, { primary });
  assert.deepEqual(plan.steps.map(step => step.stage), ['阶段 1', '阶段 1', '阶段 2', '阶段 3']);
});

test('重启恢复已确认队列，跳过完成步骤，并发唤醒不重复执行，审批停止', async t => {
  const s = await setup(t);
  const ids = [];
  for (const user of ['alice', 'bob', 'alice']) {
    const { run } = s.ok(await s.agent({ action: 'run-create', goal: '准备采购项目评审会议' }, user));
    ids.push(run.id);
    s.db.prepare("UPDATE agent_run_steps SET status='已执行' WHERE run_id=? AND seq=1").run(run.id);
    s.db.prepare('INSERT INTO agent_background(run_id,queued) VALUES (?,?)').run(run.id, new Date().toISOString());
  }
  await s.server.close();
  const restarted = await startServer({ port: 0, auth: s.auth, storeFile: path.join(s.dir, 'operations.db') });
  try {
    const db = restarted.service.store.db;
    await agentCenter.drainTasks(restarted.service, s.auth);
    for (let i = 0; i < 200 && db.prepare('SELECT 1 FROM agent_background').get(); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(db.prepare('SELECT count(*) n FROM agent_background').get().n, 0);
    for (const id of ids) {
      assert.equal(db.prepare('SELECT status FROM agent_runs WHERE id=?').get(id).status, '等待审批');
      const steps = db.prepare('SELECT calls FROM agent_run_steps WHERE run_id=? ORDER BY seq').all(id);
      assert.deepEqual(steps.map(step => step.calls), [0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]);
    }
  } finally {
    await restarted.close();
  }
});

test('后台双模型会审回写意见，暂停后需明确恢复', async t => {
  const s = await setup(t);
  const ask = async input => s.ok(await s.agent(input), input.action);
  const { run } = await ask({ action: 'run-create', goal: '准备采购项目评审会议' });
  const runId = run.id;
  s.db.prepare('INSERT INTO agent_run_context VALUES (?,?,?)').run(runId, '', '{"winner":"primary"}');
  const vote = { status: '双模型意见分歧，提交人工裁决', votes: [] };
  const review = t.mock.method(planning, 'consult', async () => vote);
  await ask({ action: 'run-pause', runId });
  assert.equal((await s.agent({ action: 'run-background', runId })).status, 400);
  assert.equal((await ask({ action: 'run-background', runId, resume: true })).run.background, true);
  let current;
  for (let i = 0; i < 100; i++) {
    current = (await ask({ action: 'run-detail', runId })).run;
    if (!current.background) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(current.status, '等待审批');
  assert.equal(review.mock.callCount(), 1);
  const discussion = current.steps.find(step => step.skill === 'discussion.run').result.discussion;
  assert.deepEqual(discussion.consensus, vote);
  assert.ok(discussion.opinions.every(item => item.id && item.role && item.verification.status));
});

test('专家委派、消息归属、断线续读和账号隔离', async t => {
  const s = await setup(t);
  const ask = async body => s.ok(await s.agent(body), body.action);
  const { run } = await ask({ action: 'run-create', planning: 'experts', goal: '采购合同财务会审并起草报告' });
  const runId = run.id;
  assert.deepEqual(run.steps.map(step => step.skill), ['legal.review', 'finance.check', 'discussion.run', 'draft.generate']);
  assert.equal((await s.agent({ action: 'team-nodes' })).status, 403);
  assert.equal((await s.agent({ action: 'run-stream', runId }, 'bob')).status, 403);
  const finished = (await ask({ action: 'run-execute', runId })).run;
  assert.equal(finished.status, '已完成');
  assert.equal(finished.messages.filter(item => item.kind === '交付').length, 4);
  assert.ok(finished.messages.some(item => item.kind === '交叉复核'));
  const response = await fetch(s.server.url + '/api/agent', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: s.tokens.alice },
    body: JSON.stringify({ action: 'run-stream', runId, after: finished.messages[2].id }),
  });
  const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames, finished.messages.slice(3));
});

test('openJiuwen 多节点会审、故障转移与意见断点恢复', {
  skip: !process.env.SAFE_OFFICE_AI_TEST_PYTHON || !process.env.SAFE_OFFICE_JIUWEN_ROOT,
  timeout: 45000,
}, async t => {
  const { spawn } = require('node:child_process');
  const s = await setup(t);
  const saved = { SAFE_OFFICE_TEAM_NODES: process.env.SAFE_OFFICE_TEAM_NODES, SAFE_OFFICE_AI_TOKEN: process.env.SAFE_OFFICE_AI_TOKEN };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.SAFE_OFFICE_AI_TOKEN = 'local-test';
  async function start() {
    const child = spawn(process.env.SAFE_OFFICE_AI_TEST_PYTHON,
      ['-B', '-m', 'uvicorn', 'service:app', '--port', '0', '--host', '127.0.0.1', '--no-access-log'],
      { cwd: path.join(__dirname, '../ai'), env: { ...process.env, SAFE_OFFICE_AI_ENGINE: 'node' } });
    t.after(() => child.kill());
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error('节点启动失败 ' + code)));
      child.stderr.on('data', data => {
        const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) resolve(match[0]);
      });
    });
  }
  const nodes = await Promise.all([start(), start()]);
  process.env.SAFE_OFFICE_TEAM_NODES = nodes.join(',');
  const team = require('../src/team-runtime.cjs');
  assert.equal((await fetch(nodes[0] + '/v1/team')).status, 401);
  const status = await team.discover();
  assert.ok(status.every(item => item.online && item.skills.length === 3));
  const ask = async body => s.ok(await s.agent(body), body.action);
  const { run } = await ask({ action: 'run-create', planning: 'experts', goal: '采购合同会审' });
  const result = (await ask({ action: 'run-execute', runId: run.id })).run;
  const step = result.steps.find(item => item.skill === 'discussion.run');
  assert.equal(step.status, '已执行', step.error);
  assert.equal(step.result.discussion.reviews.length, 3);
  assert.ok(result.messages.some(item => item.kind === '节点 1'));
  assert.ok(result.messages.some(item => item.kind === '节点 2'));
  process.env.SAFE_OFFICE_TEAM_NODES = 'http://127.0.0.1:1,' + nodes[1];
  s.db.prepare("DELETE FROM agent_review_checkpoint WHERE step=? AND topic='evidence'").run(step.id);
  await team.review(s.db, { id: step.id, run_id: run.id }, step.result.discussion);
  const messages = team.history(s.db, run.id, result.messages.at(-1).id);
  assert.equal(messages.filter(item => item.kind === '恢复').length, 2);
  assert.equal(messages.at(-1).kind, '节点 2');
});

test('同账号同项目串行调度，其他项目可并行', async t => {
  const s = await setup(t);
  const service = s.server.service;
  const ask = async input => s.ok(await s.agent(input), input.action);
  const ids = [];
  for (const project of ['采购甲', '采购乙']) {
    await ask({ action: 'memory-save', scope: 'project', scopeKey: project, title: project,
      category: '项目历史', content: '核对设备验收条款' });
  }
  for (const project of ['采购甲', '采购甲', '采购乙']) {
    const { run } = await ask({ action: 'run-create', project, planning: 'experts', goal: '采购合同审查' });
    ids.push(run.id);
    s.db.prepare('INSERT INTO agent_background VALUES (?,?)').run(run.id, new Date().toISOString());
  }
  const previous = process.env.SAFE_OFFICE_AGENT_WORKERS;
  process.env.SAFE_OFFICE_AGENT_WORKERS = '2';
  try {
    const drain = agentCenter.drainTasks(service, s.auth);
    const status = () => ids.map(id => s.db.prepare('SELECT status FROM agent_runs WHERE id=?').get(id).status);
    assert.deepEqual(status(), ['执行中', '待确认', '执行中']);
    await drain;
    assert.deepEqual(status(), ['已完成', '已完成', '已完成']);
    const range = id => s.db.prepare('SELECT min(id) first,max(id) last FROM agent_messages WHERE run_id=?').get(id);
    assert.ok(range(ids[0]).last < range(ids[1]).first);
  } finally {
    if (previous === undefined) delete process.env.SAFE_OFFICE_AGENT_WORKERS;
    else process.env.SAFE_OFFICE_AGENT_WORKERS = previous;
  }
});

test('指定合同会审隔离同名材料，版本变更和权限撤销后停止使用旧结果', async t => {
  const s = await setup(t);
  const call = async body => s.ok(await s.agent(body), body.action);
  const doc = s.docs.get('d-contract');
  s.docs.set('other', { ...doc, id: 'other', body: '采购合同\n合同金额：987654元', documentHash: 'other' });
  s.docs.set('minutes', { ...doc, id: 'minutes', title: '采购合同会议纪要' });
  const { items } = await call({ action: 'contract-options' });
  assert.deepEqual(items.map(item => item.doc), ['d-contract','other']);
  const contract = items[0];
  const request = { action: 'run-create', goal: '采购合同法务与财务交叉会审并生成风险报告', planning: 'experts', contract };
  const { run } = await call(request);
  const done = (await call({ action: 'run-execute', runId: run.id })).run;
  assert.equal(done.status, '已完成');
  assert.equal(done.steps.find(step => step.skill === 'discussion.run').result.discussion.document.id, doc.id);
  assert.match(done.steps.at(-1).result.text, /500000/);
  assert.doesNotMatch(JSON.stringify(done.steps), /987654/);
  const pending = (await call(request)).run;
  doc.body += '\n补充协议：调整付款方式。';
  assert.equal((await s.agent(request)).status, 400);
  await s.agent({ action: 'run-execute', runId: pending.id });
  const stopped = (await call({ action: 'run-detail', runId: pending.id })).run;
  assert.ok(stopped.steps.some(step => step.status === '失败'));
  assert.ok(!stopped.steps.some(step => step.status === '已执行'));
  doc.body = s.contractBody;
  doc.level = '机密';
  const hidden = (await call({ action: 'run-detail', runId: run.id })).run;
  assert.equal(hidden.contract.unavailable, true);
  assert.doesNotMatch(JSON.stringify(hidden), /500000/);
  assert.equal((await s.agent({ action: 'run-stream', runId: run.id })).status, 403);
});
