'use strict';
// 审批策略（v0.63）：按部门 / 密级 / 动作解析审批链。
// 策略只决定「谁按什么顺序审批」；操作草稿的完整性仍由 operationHash 保证。
// 文件格式：JSON 数组，或 { policies: [...] }。
const fs = require('node:fs');
const crypto = require('node:crypto');

const MODES = new Set(['any', 'all', 'sequential']);
const MAX_APPROVERS = 10;

/** @param {any} message @returns {any} */
function policyError(message) {
  const err = /** @type {any} */ (new Error(message));
  err.code = 'BAD_POLICY';
  return err;
}

/**
 * @param {any} value
 * @param {string} name
 * @param {number} max
 * @returns {string}
 */
function text(value, name, max) {
  const out = String(value === undefined || value === null ? '' : value).trim();
  if (out.length > max) throw policyError(`${name} 超过 ${max} 字符`);
  return out;
}

/** @param {any} raw @param {number} index */
function normalizePolicy(raw, index = 0) {
  if (!raw || typeof raw !== 'object') throw policyError(`第 ${index + 1} 条策略必须是对象`);
  const id = text(raw.id || `policy-${index + 1}`, 'id', 64);
  const name = text(raw.name || id, 'name', 80);
  const department = text(raw.department || '*', 'department', 32) || '*';
  const levels = Array.isArray(raw.levels)
    ? raw.levels.map((/** @type {any} */ level) => text(level, 'levels[]', 16)).filter(Boolean)
    : (raw.level ? [text(raw.level, 'level', 16)] : ['*']);
  const action = text(raw.action || 'sendExternalEmail', 'action', 64) || 'sendExternalEmail';
  const mode = MODES.has(raw.mode) ? raw.mode : 'any';
  const approvers = [...new Set(
    (Array.isArray(raw.approvers) ? raw.approvers : [])
      .map((/** @type {any} */ item) => text(item, 'approvers[]', 64)).filter(Boolean),
  )].slice(0, MAX_APPROVERS);
  const escalationApprover = raw.escalationApprover
    ? text(raw.escalationApprover, 'escalationApprover', 64) : null;
  const slaRaw = Number(raw.slaMinutes);
  const slaMinutes = Number.isFinite(slaRaw) && slaRaw > 0 ? Math.round(slaRaw) : null;
  const priorityRaw = Number(raw.priority);
  const priority = Number.isFinite(priorityRaw) ? priorityRaw : 0;
  const enabled = raw.enabled !== false;
  if (!approvers.length) throw policyError(`策略「${id}」至少需要一名审批人`);
  if ((mode === 'all' || mode === 'sequential') && approvers.length < 2) {
    throw policyError(`策略「${id}」的 ${mode} 模式至少需要两名审批人`);
  }
  if (levels.length === 0) throw policyError(`策略「${id}」至少要有一个密级`);
  return {
    id, name, enabled, department, levels, action, mode, approvers,
    escalationApprover, slaMinutes, priority,
  };
}

/** @param {string | null | undefined} file */
function loadPolicies(file) {
  if (!file || !fs.existsSync(file)) return [];
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (errRaw) {
    const err = /** @type {any} */ (errRaw);
    throw policyError(`审批策略文件解析失败：${err.message}`);
  }
  const list = Array.isArray(data) ? data : data && data.policies;
  if (!Array.isArray(list)) throw policyError('审批策略文件必须是数组或 { policies: [...] }');
  return list.map((item, index) => normalizePolicy(item, index));
}

/** @param {any} policy @param {{ department?: string, level?: string, action?: string }} context */
function matchScore(policy, { department = '', level = '', action = '' }) {
  if (!policy.enabled) return -1;
  if (policy.action !== '*' && policy.action !== action) return -1;
  const deptExact = policy.department !== '*' && policy.department === department;
  if (policy.department !== '*' && !deptExact) return -1;
  const levelWildcard = policy.levels.includes('*');
  if (!levelWildcard && !policy.levels.includes(level)) return -1;
  const specificity = (deptExact ? 4 : 0) + (levelWildcard ? 0 : 2) + (policy.action === '*' ? 0 : 1);
  return policy.priority * 100 + specificity;
}

/**
 * @param {any[]} policies
 * @param {{ department?: string, level?: string, action?: string }} context
 */
function resolvePolicy(policies, context) {
  if (!Array.isArray(policies) || !policies.length) return null;
  let best = null;
  let bestScore = -1;
  for (const policy of policies) {
    const score = matchScore(policy, context);
    if (score > bestScore) {
      best = policy;
      bestScore = score;
    }
  }
  return bestScore >= 0 ? best : null;
}

/**
 * 策略快照：只保留决策相关字段，避免把备注/UI 文案带进哈希。
 * @param {any} policy
 */
function snapshotPolicy(policy) {
  return {
    id: policy.id,
    name: policy.name,
    department: policy.department,
    levels: [...policy.levels],
    action: policy.action,
    mode: policy.mode,
    approvers: [...policy.approvers],
    escalationApprover: policy.escalationApprover || null,
    slaMinutes: policy.slaMinutes || null,
  };
}

/** @param {any} snapshot */
function hashSnapshot(snapshot) {
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

/** @param {any} policy */
function policyHash(policy) {
  return hashSnapshot(snapshotPolicy(policy));
}

/**
 * 环境变量回退策略：保持 v0.61 行为，也给它一个稳定快照。
 * @param {{ mode?: 'any' | 'all' | 'sequential', approvers?: string[], escalationApprover?: string | null, slaMinutes?: number | null }} [options]
 */
function envFallbackPolicy({
  mode = 'any', approvers = [], escalationApprover = null, slaMinutes = null,
} = {}) {
  return normalizePolicy({
    id: 'env-default',
    name: '默认审批链',
    department: '*',
    levels: ['*'],
    action: '*',
    mode,
    approvers: approvers.length ? approvers : ['unconfigured'],
    escalationApprover,
    slaMinutes,
    priority: -1000,
    enabled: true,
  }, 0);
}

module.exports = {
  MODES,
  normalizePolicy,
  loadPolicies,
  resolvePolicy,
  snapshotPolicy,
  policyHash,
  hashSnapshot,
  envFallbackPolicy,
  policyError,
};
