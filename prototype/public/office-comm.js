'use strict';

// 协同通信中心引擎（v0.85，浏览器与 Node 共用，UMD）：
//   通知渠道路由、高敏感提示（只发提示与受控链接）、站内受控链接校验、业务会话主题/可见范围字典、
//   统一消息中心条目排序、会话保存期限计算。纯函数，不访问网络与存储。
(function () {
  const CHANNELS = ['站内', '邮件', '推送', '短信'];
  const URGENCIES = ['普通', '重要', '紧急'];
  const NOTIFY_STATUSES = ['已排队', '已送达', '已读', '失败'];
  const LEVELS = ['公开', '内部', '机密'];
  const TOPIC_TYPES = {
    general: '一般讨论',
    document: '文稿',
    review: '审查问题',
    decision: '决策事项',
    rectification: '整改任务',
    meeting: '会议',
    task: '执行任务',
  };
  const TOPIC_TYPE_KEYS = Object.keys(TOPIC_TYPES);
  const VISIBILITIES = {
    participants: '仅参与人',
    department: '同部门可见',
    organization: '全员可见',
  };
  const VISIBILITY_KEYS = Object.keys(VISIBILITIES);
  const CATEGORIES = ['业务通知', '决策通知', '待办提醒', '审批通知', '会议通知', '整改通知', '系统告警', '其他'];
  const THREAD_STATUSES = ['open', 'closed', 'archived'];
  /** @type {Record<string, number>} */
  const URGENCY_WEIGHT = { 紧急: 3, 重要: 2, 普通: 1 };

  /** 按紧急程度路由通知渠道。 @param {string} urgency */
  function routeChannels(urgency) {
    if (urgency === '紧急') return ['站内', '推送', '邮件', '短信'];
    if (urgency === '重要') return ['站内', '推送', '邮件'];
    return ['站内'];
  }

  /** 高敏感材料通知只发提示和受控链接，正文留在授权系统内。 @param {string} level @param {boolean} [hintOnly] */
  function isSensitive(level, hintOnly) {
    return level === '机密' || hintOnly === true;
  }

  /** @param {string} title */
  function hintText(title) {
    const name = String(title || '').trim();
    return '高敏感通知' + (name ? '：' + name : '') + '。正文不随通知发送，请登录授权系统查看。';
  }

  /**
   * 站内受控链接：只允许空、站内 hash（#/…）或站内绝对路径（/…，不能是 // 或外链）。
   * 返回规范化字符串；非法返回 null。 @param {any} link
   */
  function validateInternalLink(link) {
    const value = String(link === undefined || link === null ? '' : link).trim();
    if (!value) return '';
    if (value.length > 500 || /[\r\n\t]/.test(value)) return null;
    if (value.startsWith('#/')) return value;
    if (value.startsWith('/') && !value.startsWith('//')) return value;
    return null;
  }

  /**
   * 统一消息中心条目排序：紧急优先、已逾期优先，其次按截止日期升序，再按创建时间倒序。
   * @param {any[]} items
   */
  function sortInbox(items) {
    return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
      const ua = URGENCY_WEIGHT[a.urgency] || 0;
      const ub = URGENCY_WEIGHT[b.urgency] || 0;
      if (ua !== ub) return ub - ua;
      if (!!a.overdue !== !!b.overdue) return a.overdue ? -1 : 1;
      if (a.due && b.due && a.due !== b.due) return String(a.due).localeCompare(String(b.due));
      if (a.due && !b.due) return -1;
      if (!a.due && b.due) return 1;
      return String(b.created || '').localeCompare(String(a.created || ''));
    });
  }

  /** 保存期限截止日期（YYYY-MM-DD，UTC 算术）。 @param {string} createdIso @param {number} days */
  function retentionUntil(createdIso, days) {
    const base = Date.parse(String(createdIso || '').slice(0, 10) + 'T00:00:00Z');
    const n = Number(days);
    if (!Number.isFinite(base) || !Number.isFinite(n) || n <= 0) return '';
    return new Date(base + Math.floor(n) * 86400000).toISOString().slice(0, 10);
  }

  const api = {
    CHANNELS, URGENCIES, NOTIFY_STATUSES, LEVELS, TOPIC_TYPES, TOPIC_TYPE_KEYS, VISIBILITIES, VISIBILITY_KEYS,
    CATEGORIES, THREAD_STATUSES, routeChannels, isSensitive, hintText, validateInternalLink, sortInbox, retentionUntil,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeComm = api;
})();
