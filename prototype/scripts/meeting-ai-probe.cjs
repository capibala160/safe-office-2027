'use strict';
// 会议 AI 纪要真实模型探针（v0.83，手动运行，不进入 CI）：
//   node scripts/meeting-ai-probe.cjs
// 读取 prototype/config.env 中的真实模型配置（SAFE_OFFICE_LLM_ENDPOINT / _KEY / _MODEL），
// 在内存库中走一遍 创建会议 → 同意 → 导入转写 → AI 纪要（真实模型）→ 会议智能审查，输出耗时与结构化结果。
// 不打印任何密钥；不写业务数据目录。
const path = require('node:path');
const { loadConfigFile } = require('../src/load-config.cjs');
const { createLlmFromEnv } = require('../src/llm.cjs');
const { ConsoleService } = require('../src/console-service.cjs');
const { MeetingMediaStore } = require('../src/meeting-media.cjs');
const meetingCenter = require('../src/meeting-center.cjs');

loadConfigFile(path.join(__dirname, '..', 'config.env'));

const SAMPLE = [
  '[00:00:05] 张伟：今天我们讨论采购项目预算调整和付款安排。',
  '[00:00:12] 李娜：这个项目预算由50万元调整为80万元，下周直接付款。',
  '[00:00:20] 张伟：预算增加30万元，需要核实预算调整审批是否完成。请核对合同付款条件和验收材料。',
  '[00:00:30] 李娜：同意按80万元执行，由王芳负责在下周五前完成合同补充协议，并跟进供应商确认。',
  '[00:00:42] 张伟：会议决定采购预算调整为80万元，由李娜负责在12月30日前提交付款申请，请大家跟进。',
].join('\n');

async function main() {
  let llm;
  try { llm = createLlmFromEnv(); } catch (error) {
    console.log(JSON.stringify({ ok: false, skipped: true, reason: '模型配置错误：' + (error instanceof Error ? error.message : String(error)) }));
    process.exitCode = 2;
    return;
  }
  if (!llm || llm.deployment !== 'cloud' || typeof llm.chat !== 'function') {
    console.log(JSON.stringify({ ok: false, skipped: true, reason: '未配置真实云端模型（SAFE_OFFICE_LLM_ENDPOINT / SAFE_OFFICE_LLM_KEY）' }));
    process.exitCode = 2;
    return;
  }
  const service = new ConsoleService({ llm, storeFile: ':memory:' });
  const media = new MeetingMediaStore(':memory:');
  const users = [{ username: 'probe', role: '管理员', displayName: '真实模型探针', department: '管理部' }];
  const auth = { listUsers: () => users };
  const context = { actor: 'probe', role: '管理员' };
  const call = (input) => meetingCenter.handle(service, context, auth, input, class ProbeError extends Error {}, media, null);
  try {
    const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
    const created = await call({ action: 'create', title: '采购预算调整专题会', level: '内部', scheduledAt: today, agenda: '采购预算调整\n付款安排', participants: [], consentNote: '探针演示' });
    const id = created.id;
    await call({ action: 'start', id });
    await call({ action: 'consent-confirm', id });
    await call({ action: 'transcript-import', meetingId: id, text: SAMPLE });
    const started = Date.now();
    const ai = await call({ action: 'minutes-ai', meetingId: id });
    const elapsedMs = Date.now() - started;
    const detail = (await call({ action: 'detail', id })).detail;
    const review = await call({ action: 'review', meetingId: id });
    const model = service.getState(context).model || {};
    console.log(JSON.stringify({
      ok: true,
      model: model.model || llm.model || null,
      elapsedMs,
      source: ai.source,
      note: ai.note,
      decisions: (ai.detail.decisions || []).map((item) => ({ text: item.text, speaker: item.speaker, startMs: item.startMs, confirmed: item.confirmed })),
      tasks: (ai.detail.tasks || []).map((item) => ({ title: item.title, assignee: item.assignee, assigneeName: item.assigneeName, due: item.due, confirmed: item.confirmed })),
      minutesPreview: String(ai.detail.minutes?.text || '').slice(0, 400),
      review: { score: review.score, level: review.level, rules: [...new Set((review.findings || []).map((item) => item.rule))] },
    }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  } finally {
    try { media.close(); } catch { /* ignore */ }
    try { if (typeof service.close === 'function') service.close(); } catch { /* ignore */ }
  }
}

main();
