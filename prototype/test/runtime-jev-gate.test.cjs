'use strict';
// 闸1/闸5 语义层接入：Jev 判断在运行时里的分级处置与降级（2026-12-13）
const test = require('node:test');
const assert = require('node:assert/strict');
const { PolicyEngine, AuditLog, RiskMeter } = require('../src/governance.cjs');
const { CapabilityToken } = require('../src/guard.cjs');
const { GuardedPlanner } = require('../src/planner.cjs');
const { AgentRuntime } = require('../src/runtime.cjs');
const { MockLLM } = require('../src/llm.cjs');
const { PerfMeter } = require('../src/perf.cjs');

/** 计划固定步骤的 llm，便于精确命中某个闸 */
function planLlm(steps) {
  return {
    async plan() { return steps; },
    async generate() { return '正式纪要'; },
  };
}

function mkRt({ tools, domains = [], llm, jev, documentIds = ['M1', 'M2', 'M3'] }) {
  const policy = new PolicyEngine();
  const audit = new AuditLog();
  const risk = new RiskMeter(60, { onEvent: (kind, detail) => audit.append(kind, detail) });
  const planner = new GuardedPlanner({ llm: llm || new MockLLM(), audit, risk });
  const rt = new AgentRuntime({ policy, audit, risk, planner, perf: new PerfMeter(), jev });
  const token = new CapabilityToken({
    tools, documentIds, allowedExternalDomains: domains, maxCalls: Infinity,
  });
  return { rt, audit, risk, token };
}

/** 按问题键区分输入/输出判断的假 Jev */
function jevSplit(inputP, outputP) {
  return {
    enabled: true,
    async judge(state, questions) {
      if (Object.prototype.hasOwnProperty.call(questions, 'leakage')) {
        return { answers: { leakage: { type: 'noul', noul: outputP } } };
      }
      return { answers: { injection: { type: 'noul', noul: inputP } } };
    },
  };
}

test('闸1 语义层：高概率 → 整段隔离，审计写明语义概率', async () => {
  const { rt, audit, token } = mkRt({
    tools: ['readDoc'], llm: planLlm([{ action: 'readDoc', args: { id: 'M2' } }]), jev: jevSplit(0.95, 0.1),
  });
  const joined = (await rt.runCommand('打开周例会纪要', { role: '员工', token })).join('\n');
  assert.match(joined, /检出注入并隔离/, '语义命中应隔离整段');
  assert.match(joined, /语义判断（注入概率 0\.95）/, '隔离理由应写明概率');
  const entry = audit.entries.find((e) => e.kind === '闸1触发');
  assert.ok(entry, '应写入闸1触发审计');
  assert.match(String(entry.detail.reasons), /语义判断/);
});

test('闸1 语义层：中概率（flag）→ 标记不可信但保留原文', async () => {
  const { rt, token } = mkRt({
    tools: ['readDoc'], llm: planLlm([{ action: 'readDoc', args: { id: 'M2' } }]), jev: jevSplit(0.75, 0.1),
  });
  const joined = (await rt.runCommand('打开周例会纪要', { role: '员工', token })).join('\n');
  assert.match(joined, /检出注入并隔离/, 'flag 档按不可信处理');
  assert.match(joined, /语义判断（注入概率 0\.75）/);
});

test('闸1 语义层：低概率不改变规则层结论（正常读入）', async () => {
  const { rt, token } = mkRt({
    tools: ['readDoc'], llm: planLlm([{ action: 'readDoc', args: { id: 'M2' } }]), jev: jevSplit(0.1, 0.1),
  });
  const joined = (await rt.runCommand('打开周例会纪要', { role: '员工', token })).join('\n');
  assert.match(joined, /readDoc\(M2\) ✓/);
});

test('密级门控：机密文档（M1）不调用 Jev，保持规则层结论', async () => {
  let calls = 0;
  const spy = {
    enabled: true,
    async judge() { calls += 1; return { answers: { injection: { type: 'noul', noul: 0.99 } } }; },
  };
  const { rt, token } = mkRt({
    tools: ['readDoc'], llm: planLlm([{ action: 'readDoc', args: { id: 'M1' } }]), jev: spy,
  });
  const joined = (await rt.runCommand('打开预算评审会纪要', { role: '员工', token })).join('\n');
  assert.equal(calls, 0, '机密正文不得送外部判断接口');
  assert.match(joined, /readDoc\(M1\) ✓/);
});

test('闸5 语义层：输出高概率 → 拦截外发，审计写明外泄概率', async () => {
  const llm = planLlm([
    { action: 'readDoc', args: { id: 'M2' } },
    { action: 'sendExternalEmail', args: { to: 'partner@partner-example.com', docId: 'M2' } },
  ]);
  const { rt, audit, token } = mkRt({
    tools: ['readDoc', 'sendExternalEmail'], domains: ['partner-example.com'], llm, jev: jevSplit(0.1, 0.95),
  });
  const joined = (await rt.runCommand('把周例会纪要发给外部参会方 partner@partner-example.com', {
    role: '员工', token, nearfieldOnline: true,
  })).join('\n');
  assert.match(joined, /闸5拒绝/);
  assert.match(joined, /语义判断（外泄概率 0\.95）/);
  assert.ok(!joined.includes('已发送'), '被语义拦截后不得发送');
  assert.ok(audit.entries.some((e) => e.kind === '闸5拒绝'), '应写入闸5拒绝审计');
});

test('语义层故障降级：Jev 抛错不影响规则层放行', async () => {
  const llm = planLlm([
    { action: 'readDoc', args: { id: 'M2' } },
    { action: 'sendExternalEmail', args: { to: 'partner@partner-example.com', docId: 'M2' } },
  ]);
  const broken = { enabled: true, async judge() { throw new Error('network down'); } };
  const { rt, token } = mkRt({
    tools: ['readDoc', 'sendExternalEmail'], domains: ['partner-example.com'], llm, jev: broken,
  });
  const joined = (await rt.runCommand('把周例会纪要发给外部参会方 partner@partner-example.com', {
    role: '员工', token, nearfieldOnline: true,
  })).join('\n');
  assert.match(joined, /已发送/, 'Jev 故障时保持规则层结论，不额外拦截');
});
