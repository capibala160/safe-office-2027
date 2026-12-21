'use strict';
// 智能会议中心引擎（v0.82）：转写解析、发言人区分、决议/待办抽取、纪要生成、会议智能审查、脱敏。
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../public/office-meeting.js');

const SAMPLE = [
  '[00:00:05] 张伟：今天我们讨论采购项目预算调整和付款安排。',
  '[00:00:12] 李娜：这个项目预算由50万元调整为80万元，下周直接付款。',
  '[00:00:20] 张伟：预算增加30万元，需要核实预算调整审批是否完成。请核对合同付款条件和验收材料。',
  '[00:00:30] 李娜：同意按80万元执行，由王芳负责在下周五前完成合同补充协议，并跟进供应商确认。',
  '[00:00:42] 张伟：会议决定采购预算调整为80万元，由李娜负责在12月30日前提交付款申请，请大家跟进。',
].join('\n');

test('转写稿解析：时间戳、发言人、无标签轮次区分与续行合并', () => {
  const segments = M.parseTranscript(SAMPLE);
  assert.equal(segments.length, 5);
  assert.deepEqual(segments.map((s) => s.speaker), ['张伟', '李娜', '张伟', '李娜', '张伟']);
  assert.equal(segments[1].startMs, 12000);
  assert.ok(segments[1].endMs > segments[1].startMs);
  assert.equal(segments[0].text, '今天我们讨论采购项目预算调整和付款安排。');
  // 无发言人标签：按轮次区分为 发言人A / 发言人B，无时间戳按语速估算
  const auto = M.parseTranscript('我们开始讨论预算。\n这个项目预算由50万元调整为80万元。\n同意这个安排。');
  assert.deepEqual(auto.map((s) => s.speaker), ['发言人A', '发言人B', '发言人A']);
  assert.equal(auto[0].startMs, 0);
  assert.ok(auto[1].startMs > auto[0].startMs && auto[2].startMs > auto[1].startMs);
  // 明确发言人的续行合并
  const cont = M.parseTranscript('[00:05] 张三：第一段。\n续行内容\n[00:10] 李四：第二段。');
  assert.equal(cont.length, 2);
  assert.equal(cont[0].text, '第一段。续行内容');
  assert.equal(cont[1].speaker, '李四');
  assert.equal(M.formatTime(65300), '01:05');
});

test('决议与待办抽取：责任人、相对日期与数值', () => {
  const segments = M.parseTranscript(SAMPLE);
  const decisions = M.extractDecisions(segments);
  assert.ok(decisions.some((d) => d.text.includes('由50万元调整为80万元')));
  assert.ok(decisions.some((d) => d.text.includes('会议决定采购预算调整为80万元')));
  assert.ok(decisions.every((d) => d.startMs >= 0 && typeof d.quote === 'string'));
  const tasks = M.extractTasks(segments, { meetingDate: '2026-12-21' });
  const fang = tasks.find((t) => t.assignee === '王芳');
  const na = tasks.find((t) => t.assignee === '李娜');
  assert.ok(fang, '应抽取王芳的待办');
  assert.equal(fang.due, '2027-01-01', '2026-12-21（周一）的下周五是 2027-01-01');
  assert.equal(fang.dueText, '下周五前');
  assert.equal(na.due, '2026-12-30');
  // 更多日期格式
  const due = (sentence) => M.extractDue(sentence, '2026-12-21');
  assert.equal(due('由张三负责在本周三前完成').due, '2026-12-23');
  assert.equal(due('由张三负责在本周五前完成').due, '2026-12-25');
  assert.equal(due('由张三负责在本月底前完成').due, '2026-12-31');
  assert.equal(due('由张三负责在3个工作日内完成').due, '2026-12-24');
  assert.equal(due('由张三负责在5日内完成').due, '2026-12-26');
  assert.equal(due('由张三负责在1月5日前完成').due, '2027-01-05');
  assert.equal(due('由张三负责在2027-02-01前完成').due, '2027-02-01');
  assert.equal(M.extractOwner('请李四跟进供应商确认'), '李四');
  assert.equal(M.extractOwner('由王芳负责合同补充协议'), '王芳');
  assert.equal(M.extractOwner('大家跟进一下'), '');
});

test('本地纪要：议题归类、讨论要点、决议、待办与文本渲染', () => {
  const segments = M.parseTranscript(SAMPLE);
  const meeting = { title: '采购预算调整专题会', agenda: '采购预算调整\n付款安排', chair: '张伟', location: '三楼会议室', participants: ['张伟', '李娜', '王芳'], scheduledAt: '2026-12-21' };
  const structured = M.buildMinutes(segments, { meeting, meetingDate: '2026-12-21' });
  assert.equal(structured.header.title, '采购预算调整专题会');
  assert.equal(structured.header.date, '2026-12-21');
  assert.ok(structured.topics.length >= 2);
  assert.ok(structured.topics.every((topic) => Array.isArray(topic.points)));
  const budget = structured.topics.find((topic) => topic.title === '采购预算调整');
  assert.ok(budget.points.length >= 2, '预算相关发言应归入对应议题');
  assert.ok(budget.points.every((point) => point.startMs >= 0));
  assert.equal(structured.decisions.length, 3);
  assert.equal(structured.tasks.length, 2);
  assert.ok(structured.tasks.some((task) => task.assignee === '王芳' && task.due === '2027-01-01'));
  const text = M.renderMinutesText(structured, { participantsText: '张伟、李娜、王芳' });
  assert.match(text, /会议纪要/);
  assert.match(text, /二、会议决议/);
  assert.match(text, /三、待办事项/);
  assert.match(text, /责任人：王芳；截止：2027-01-01/);
  assert.match(text, /人工确认后生效/);
});

test('会议智能审查：预算 50 万→80 万、直接付款、审批依据、对照材料与回听位置', () => {
  const segments = M.parseTranscript(SAMPLE).map((segment, index) => ({ ...segment, id: 's' + index }));
  const decisions = M.extractDecisions(segments);
  const materials = [
    { title: '采购合同', body: '采购合同\n合同金额：500000元\n付款条件：验收合格后付款。' },
    { title: '预算批复', body: '预算批复\n预算金额：50万元' },
  ];
  const result = M.reviewMeeting({ meetingId: 'm1', decisions, segments, materials });
  const byRule = Object.fromEntries(result.findings.map((finding) => [finding.rule, finding]));
  const change = byRule['decision.amountChange'];
  assert.ok(change, '应识别金额调整');
  assert.equal(change.risk, '高');
  assert.match(change.label, /50万元 → 80万元/);
  assert.match(change.detail, /增加30万元/);
  assert.match(change.detail, /增幅60%/);
  assert.match(change.detail, /预算调整审批是否完成/);
  assert.match(change.detail, /合同付款条件和验收材料/);
  assert.equal(change.startMs, 12000, '定位到原始发言时间（下周一题）');
  assert.equal(change.speaker, '李娜');
  assert.ok(byRule['decision.paymentBasis'], '应提示付款缺少验收/审批依据');
  assert.match(byRule['decision.paymentBasis'].detail, /合同付款条件/);
  assert.ok(byRule['decision.approvalMissing'], '应提示审批依据待核实');
  assert.match(byRule['decision.approvalMissing'].detail, /审批/);
  assert.ok(byRule['decision.budgetExceed'], '调整后金额超过预算批复');
  assert.equal(byRule['decision.budgetExceed'].evidence[0].title, '预算批复');
  assert.ok(byRule['decision.exceedsContract'], '超过合同金额');
  assert.equal(byRule['decision.exceedsContract'].evidence[0].title, '采购合同');
  assert.ok(byRule['decision.paymentConflict'], '与合同验收合格后付款约定冲突');
  assert.ok(result.findings.every((f) => f.risk && f.rule && typeof f.detail === 'string'));
  assert.equal(result.score, result.findings.length ? 100 - (result.counts['严重'] * 25 + result.counts['高'] * 12 + result.counts['中'] * 6 + result.counts['低'] * 2 + result.counts['提示'] * 0.5) : 100);
  assert.ok(result.score >= 0);
});

test('会议智能审查：跨会议决议冲突、合规风险与缺少原始依据的数字', () => {
  const segments = M.parseTranscript(SAMPLE);
  const decisions = M.extractDecisions(segments);
  const prior = [{ meetingId: 'old', meetingTitle: '年度预算会', date: '2026-11-20', text: '会议决定采购预算为50万元', quote: '会议决定采购预算为50万元', startMs: 5000, speaker: '王总' }];
  const result = M.reviewMeeting({ meetingId: 'm1', decisions, segments, priorDecisions: prior });
  const conflicts = result.findings.filter((f) => f.category === '决议冲突');
  assert.ok(conflicts.length >= 1, '应与既有决议金额不一致');
  assert.equal(conflicts[0].risk, '高');
  assert.match(conflicts[0].detail, /年度预算会/);
  assert.equal(conflicts[0].evidence[0].meetingId, 'old');
  // 方向相反
  const reversed = M.reviewMeeting({ meetingId: 'm2', decisions: [{ text: '会议决定取消采购项目', quote: '会议决定取消采购项目', startMs: 1000 }], segments: [], priorDecisions: [{ meetingId: 'old2', meetingTitle: '启动会', date: '2026-10-01', text: '会议同意采购项目实施', quote: '会议同意采购项目实施', startMs: 0 }] });
  assert.ok(reversed.findings.some((f) => f.rule === 'conflict.polarity'));
  // 合规关键词
  const compliance = M.reviewMeeting({ meetingId: 'm3', decisions: [{ text: '同意向供应商支付回扣并转入个人账户', quote: '同意向供应商支付回扣并转入个人账户', startMs: 100 }], segments: [] });
  const rules = compliance.findings.map((f) => f.rule);
  assert.ok(rules.includes('compliance.bribe'));
  assert.ok(rules.includes('compliance.personalAccount'));
  assert.ok(compliance.findings.some((f) => f.risk === '严重'));
  // 决议中的数字在转写中找不到依据
  const unsupported = M.reviewMeeting({ meetingId: 'm4', decisions: [{ text: '会议决定采购预算调整为120万元', quote: '会议决定采购预算调整为120万元', source: 'ai' }], segments: [{ id: 's1', startMs: 0, speaker: '张伟', text: '会议决定采购预算调整为80万元' }] });
  const missing = unsupported.findings.find((f) => f.rule === 'evidence.unsupportedNumber');
  assert.ok(missing);
  assert.match(missing.detail, /120万元/);
  assert.equal(unsupported.score, M.scoreFindings(unsupported.findings).score);
});

test('敏感信息识别与脱敏分享', () => {
  const raw = '联系人张三 13800138000，邮箱 zhangsan@example.com，身份证 510101199001011234，银行卡 6222020202020202020，座机 028-12345678。';
  const redacted = M.redactSensitive(raw);
  assert.doesNotMatch(redacted.text, /13800138000/);
  assert.doesNotMatch(redacted.text, /zhangsan@example\.com/);
  assert.doesNotMatch(redacted.text, /510101199001011234/);
  assert.doesNotMatch(redacted.text, /6222020202020202020/);
  assert.match(redacted.text, /138\*\*\*\*8000/);
  assert.match(redacted.text, /z\*\*\*@example\.com/);
  assert.match(redacted.text, /5101\*+1234/);
  const types = Object.fromEntries(redacted.items.map((item) => [item.type, item.count]));
  assert.deepEqual(types, { 邮箱: 1, 身份证号: 1, 手机号: 1, 座机号: 1, 银行卡号: 1 });
  const clean = M.redactSensitive('本周例会正常召开，无金额变动。');
  assert.equal(clean.items.length, 0);
  assert.equal(clean.text, '本周例会正常召开，无金额变动。');
});
