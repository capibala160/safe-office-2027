'use strict';

// 协同通信中心页面（v0.85）：统一消息中心（待办/审批/会议/整改/系统告警聚合）、
// 业务会话（关联业务对象、访问范围与保存期限）、通知与送达状态（已排队/已送达/已读/失败 + 补发）、
// 组织通讯录与群组、通信审计。
window.commCenter = async function commCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/comm', { action, ...fields });
  const { esc, toast } = window.UI;
  const OC = window.OfficeComm;
  const params = new URLSearchParams(String(location.hash || '').split('?')[1] || '');
  const prefill = {
    newTopic: params.get('newTopic') || '', topicId: params.get('topicId') || '', topicTitle: params.get('topicTitle') || '',
    thread: params.get('thread') || '',
  };
  const state = {
    overview: null, inbox: null, notifications: null, threads: [], threadDetail: null, audit: null,
    tab: prefill.thread || prefill.newTopic ? 'threads' : 'inbox', inboxCategory: '',
    notifyFilter: { status: '', channel: '' }, topicOptions: { decision: [], meeting: [], document: [] },
    directoryQuery: '', groupEditing: '', prefill,
  };
  const TABS = [['inbox', '消息中心'], ['threads', '业务会话'], ['directory', '通讯录与群组'], ['audit', '通信审计']];

  root.innerHTML = '<div class="collab-page" data-comm-page>'
    + '<section class="card collab-head center-head"><div class="spread"><div><h1>协同通信中心</h1><p class="sub-text">处理待办、跟进会话和通知送达情况。敏感通知仅展示提示与受控链接。</p></div>'
    + '<div class="btn-row"><a class="btn small" href="#/meetings" data-comm-meeting-link>音视频会议</a><button type="button" class="btn ghost small" data-comm-refresh>刷新</button></div></div>'
    + '<p class="collab-stats" data-comm-stats>正在读取…</p>'
    + '<div class="collab-tabs" role="tablist" data-comm-tabs>' + TABS.map(([key, label]) => '<button type="button" class="collab-tab" data-comm-tab="' + key + '">' + label + '</button>').join('') + '</div></section>'
    + '<div data-comm-body></div></div>';
  const page = root.querySelector('[data-comm-page]');
  const statsEl = page.querySelector('[data-comm-stats]');
  const tabsEl = page.querySelector('[data-comm-tabs]');
  const bodyEl = page.querySelector('[data-comm-body]');
  const meName = () => (state.overview && state.overview.me) || { username: '', displayName: '', role: '' };
  const users = () => (state.overview && state.overview.users) || [];
  const options = () => (state.overview && state.overview.options) || {};
  const find = (sel) => page.querySelector(sel);
  const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '');
  const statusClass = (status) => ({ 已排队: 'warn', 已送达: 'info', 已读: 'pass', 失败: 'danger', 紧急: 'danger', 重要: 'warn', 普通: 'muted', 待确认: 'warn', 进行中: 'info', 待办: 'warn', 待整改: 'warn', 待复核: 'info' })[status] || 'muted';
  const topicOptionsHtml = (topicType, selectedId) => {
    let rows = (state.topicOptions[topicType] || []).slice();
    if (prefill.newTopic === topicType && prefill.topicId && !rows.some((row) => row.id === prefill.topicId)) rows.unshift({ id: prefill.topicId, title: prefill.topicTitle || prefill.topicId });
    if (!rows.length) return '<option value="">（不关联）</option>';
    return '<option value="">（不关联）</option>' + rows.map((row) => '<option value="' + esc(row.id) + '"' + (row.id === selectedId ? ' selected' : '') + '>' + esc(row.title) + '</option>').join('');
  };

  function renderTabs() {
    tabsEl.querySelectorAll('[data-comm-tab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.commTab === state.tab));
  }
  const filterInbox = window.Workspace.listFilter('搜索待办标题或内容', '全部优先级', {
    '紧急': row => row.dataset.inboxUrgency === '紧急',
    '重要': row => row.dataset.inboxUrgency === '重要',
    '已逾期': row => row.dataset.overdue === 'true',
  });
  function renderStats() {
    const inbox = state.inbox || { counts: {}, unreadNotifications: 0 };
    const stats = (state.notifications && state.notifications.stats) || {};
    window.Workspace.metrics(statsEl, [
      ['approvals', '待办', inbox.counts.total || 0, `已逾期 ${inbox.counts.overdue || 0}`],
      ['calendar', '紧急', inbox.counts.urgent || 0, '当前待办中的紧急事项'],
      ['mail', '未读通知', inbox.unreadNotifications || 0, `通知失败 ${stats.失败 || 0}`],
      ['communications', '业务会话', state.threads.length, '当前账号可见'],
    ]);
  }

  // ---------- 消息中心 ----------
  function renderInboxHtml() {
    const inbox = state.inbox || { items: [], counts: { byCategory: {} } };
    const counts = (inbox.counts && inbox.counts.byCategory) || {};
    const chips = [['', '全部 ' + (inbox.counts ? inbox.counts.total : 0)]].concat(Object.entries(counts).map(([category, count]) => [category, category + ' ' + count]))
      .map(([key, label]) => '<button type="button" class="collab-chip' + (state.inboxCategory === key ? ' active' : '') + '" data-inbox-cat="' + esc(key) + '">' + esc(label) + '</button>').join('');
    const items = (inbox.items || []).filter((item) => !state.inboxCategory || item.category === state.inboxCategory);
    const itemHtml = items.length ? items.map((item) => '<article class="collab-inbox-item" data-inbox-item data-inbox-category="' + esc(item.category) + '" data-inbox-urgency="' + esc(item.urgency) + '" data-overdue="' + Boolean(item.overdue) + '">'
      + '<div class="spread"><div class="collab-item-meta"><span class="collab-chip">' + esc(item.category) + '</span><span class="badge ' + statusClass(item.urgency) + '">' + esc(item.urgency) + '</span>' + (item.overdue ? '<span class="badge danger">已逾期</span>' : '') + '</div>'
      + (item.link ? '<a class="btn ghost small" href="' + esc(item.link) + '">前往处理</a>' : '') + '</div>'
      + '<strong>' + esc(item.title) + '</strong><p class="sub-text">' + esc(item.detail || '') + (item.due ? ' · 截止 ' + esc(item.due) : '') + ' · 状态 ' + esc(item.status || '—') + '</p></article>').join('')
      : '<div class="empty" data-inbox-empty>当前没有需要处理的待办事项。</div>';

    const notify = state.notifications || { items: [], stats: {} };
    const opt = options();
    const statusOptions = ['', ...(opt.statuses || OC.NOTIFY_STATUSES)].map((value) => '<option value="' + esc(value) + '"' + (value === state.notifyFilter.status ? ' selected' : '') + '>' + (value || '全部状态') + '</option>').join('');
    const channelOptions = ['', ...(opt.channels || OC.CHANNELS)].map((value) => '<option value="' + esc(value) + '"' + (value === state.notifyFilter.channel ? ' selected' : '') + '>' + (value || '全部渠道') + '</option>').join('');
    const notifyRows = (notify.items || []).map((row) => '<tr data-notify-row data-notify-id="' + esc(row.id) + '" data-notify-status="' + esc(row.status) + '">'
      + '<td>' + esc(row.recipientName || row.recipient) + (row.isCreator ? ' <span class="sub-text">（我发起）</span>' : '') + '</td>'
      + '<td>' + esc(row.channel) + '</td><td>' + esc(row.category) + '<div class="sub-text">' + esc(row.urgency) + ' · ' + esc(row.level) + (row.sensitive ? ' · 高敏感提示' : '') + '</div></td>'
      + '<td><strong>' + esc(row.title) + '</strong>' + (row.body ? '<div class="sub-text">' + esc(row.body.slice(0, 120)) + '</div>' : '') + (row.link ? '<div class="sub-text mono">' + esc(row.link) + '</div>' : '') + '</td>'
      + '<td><span class="badge ' + statusClass(row.status) + '">' + esc(row.status) + '</span>' + (row.error ? '<div class="sub-text">' + esc(row.error) + '</div>' : '') + '<div class="sub-text">尝试 ' + esc(row.attempts) + ' 次</div></td>'
      + '<td class="sub-text">' + esc(fmtTime(row.created)) + '</td>'
      + '<td class="collab-actions">' + (row.mine && row.status !== '已读' ? '<button type="button" class="btn small" data-notify-read="' + esc(row.id) + '">标记已读</button>' : '') + (row.canResend ? '<button type="button" class="btn ghost small" data-notify-resend="' + esc(row.id) + '">补发</button>' : '') + '</td></tr>').join('');
    const notifyTable = (notify.items || []).length
      ? '<div class="table-wrap"><table class="collab-table" data-notify-table><thead><tr><th>接收人</th><th>渠道</th><th>类别/级别</th><th>标题与内容</th><th>送达状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + notifyRows + '</tbody></table></div>'
      : '<div class="empty" data-notify-empty>暂无通知记录。展开「发送通知」可按紧急程度路由到站内、邮件、推送或短信网关。</div>';
    const recipientBoxes = users().map((user) => '<label class="collab-check"><input type="checkbox" value="' + esc(user.username) + '" data-notify-recipient> ' + esc(user.displayName || user.username) + '（' + esc(user.department || '—') + ' · ' + esc(user.username) + '）</label>').join('');
    const levelOptions = (opt.levels || OC.LEVELS).map((level) => '<option>' + esc(level) + '</option>').join('');
    const urgencyOptions = (opt.urgencies || OC.URGENCIES).map((urgency) => '<option' + (urgency === '普通' ? ' selected' : '') + '>' + esc(urgency) + '</option>').join('');
    const categoryOptions = (opt.categories || OC.CATEGORIES).map((category) => '<option>' + esc(category) + '</option>').join('');
    const channelBoxes = (opt.channels || OC.CHANNELS).map((channel) => '<label class="collab-check"><input type="checkbox" value="' + esc(channel) + '" data-notify-channel> ' + esc(channel) + '</label>').join('');
    return '<section class="card collab-section" data-comm-inbox><div class="spread"><h3>统一消息中心</h3><span class="sub-text">汇总待办、审批、会议、整改与系统告警</span></div>'
      + '<div class="collab-chips">' + chips + '</div><div class="collab-inbox-list">' + itemHtml + '</div></section>'
      + '<section class="card collab-section" data-comm-notify><div class="spread"><h3>通知与送达状态</h3><div class="btn-row"><button type="button" class="btn ghost small" data-comm-notify-refresh>刷新</button><button type="button" class="btn ghost small" data-comm-notify-read-all>全部已读</button></div></div>'
      + '<p class="sub-text" data-notify-stats>已排队 ' + esc((notify.stats && notify.stats.已排队) || 0) + ' · 已送达 ' + esc((notify.stats && notify.stats.已送达) || 0) + ' · 已读 ' + esc((notify.stats && notify.stats.已读) || 0) + ' · 失败 ' + esc((notify.stats && notify.stats.失败) || 0) + '</p>'
      + '<div class="collab-toolbar"><label>状态 <select class="select collab-input-sm" id="comm-notify-status">' + statusOptions + '</select></label><label>渠道 <select class="select collab-input-sm" id="comm-notify-channel">' + channelOptions + '</select></label></div>'
      + '<details class="collab-details" data-notify-panel><summary>发送通知</summary><form class="collab-form" data-notify-form>'
      + '<div><span class="label">接收人（可多选）</span><div class="collab-checklist">' + (recipientBoxes || '<span class="sub-text">暂无其他用户</span>') + '</div></div>'
      + '<div class="collab-grid2"><div><label class="label" for="comm-notify-title">标题</label><input class="input" id="comm-notify-title" maxlength="120" required placeholder="例如：决策执行任务提醒"></div>'
      + '<div><label class="label" for="comm-notify-link">受控链接（站内 #/… 或 /…）</label><input class="input" id="comm-notify-link" maxlength="500" placeholder="#/decisions?id=…"></div></div>'
      + '<label class="label" for="comm-notify-body">正文（高敏感通知只发送提示与受控链接，正文不随通知发送）</label><textarea class="input" id="comm-notify-body" rows="2" maxlength="2000" placeholder="通知内容摘要；高敏感材料请只写提示并附链接"></textarea>'
      + '<div class="collab-grid4"><div><label class="label" for="comm-notify-urgency">紧急程度</label><select class="select" id="comm-notify-urgency">' + urgencyOptions + '</select></div>'
      + '<div><label class="label" for="comm-notify-level">密级</label><select class="select" id="comm-notify-level">' + levelOptions + '</select></div>'
      + '<div><label class="label" for="comm-notify-category">类别</label><select class="select" id="comm-notify-category">' + categoryOptions + '</select></div>'
      + '<label class="collab-inline-check"><input type="checkbox" id="comm-notify-hint"> 只发提示（hintOnly）</label></div>'
      + '<div class="collab-toolbar"><span class="sub-text">渠道（不选则按紧急程度自动路由）：</span>' + channelBoxes + '</div>'
      + '<p class="sub-text" data-notify-route-hint>普通 → 站内；重要 → 站内、推送、邮件；紧急 → 站内、推送、邮件、短信；密级「机密」或勾选「只发提示」时仅发送提示与受控链接。</p>'
      + '<div class="btn-row"><button class="btn primary small" type="submit" id="comm-notify-send">发送通知</button></div></form></details>'
      + notifyTable + '</section>';
  }

  // ---------- 业务会话 ----------
  function renderThreadsHtml() {
    const opt = options();
    const topicTypes = opt.topicTypes || OC.TOPIC_TYPES;
    const visibilities = opt.visibilities || OC.VISIBILITIES;
    const levels = opt.levels || OC.LEVELS;
    const pf = state.prefill;
    const createTitle = pf.newTopic && pf.topicTitle ? '关于「' + pf.topicTitle + '」的讨论' : '';
    const topicSelect = Object.entries(topicTypes).map(([key, label]) => '<option value="' + esc(key) + '"' + (key === (pf.newTopic || 'general') ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
    const visSelect = Object.entries(visibilities).map(([key, label]) => '<option value="' + esc(key) + '">' + esc(label) + '</option>').join('');
    const levelSelect = levels.map((level) => '<option' + (level === '内部' ? ' selected' : '') + '>' + esc(level) + '</option>').join('');
    const participantChecks = users().filter((user) => user.username !== meName().username).map((user) => '<label class="collab-check"><input type="checkbox" value="' + esc(user.username) + '" data-thread-participant> ' + esc(user.displayName || user.username) + '（' + esc(user.department || '—') + '）</label>').join('');
    const threadList = state.threads.length ? state.threads.map((thread) => '<button type="button" class="collab-item' + (state.threadDetail && state.threadDetail.id === thread.id ? ' active' : '') + '" data-thread-open="' + esc(thread.id) + '">'
      + '<span class="collab-item-top"><strong>' + esc(thread.title) + '</strong>' + (thread.unread ? '<span class="badge warn">未读 ' + thread.unread + '</span>' : '') + '</span>'
      + '<span class="sub-text">' + esc(thread.topicTypeLabel) + (thread.topicTitle ? ' · ' + esc(thread.topicTitle) : '') + ' · ' + esc(thread.visibilityLabel) + ' · ' + esc(thread.level) + ' · ' + esc(thread.status === 'open' ? '进行中' : thread.status === 'closed' ? '已关闭' : '已归档') + '</span>'
      + '<span class="sub-text">参与 ' + esc(thread.participantNames.join('、') || '—') + (thread.participantCount > thread.participantNames.length ? ' 等 ' + thread.participantCount + ' 人' : '') + ' · 保存至 ' + esc(thread.retentionUntil || '—') + '</span>'
      + (thread.lastMessage ? '<span class="sub-text">最新：' + esc(thread.lastMessage.authorName) + '：' + esc(thread.lastMessage.excerpt) + '</span>' : '<span class="sub-text">暂无消息</span>')
      + '</button>').join('') : '<div class="card empty">暂无可见的业务会话。可在上方新建并关联决策事项、文稿、审查问题或整改任务。</div>';

    let detailHtml;
    const detail = state.threadDetail;
    if (!detail) {
      detailHtml = '<section class="card empty" data-thread-empty><h3>选择一个业务会话</h3><p class="sub-text">业务会话围绕具体文稿、审查问题、决策事项和整改任务讨论，可配置参与范围、密级与保存期限。</p></section>';
    } else {
      const me = meName();
      const canManage = me.role === '管理员' || detail.createdBy === me.username;
      const messages = detail.messages.length ? detail.messages.map((message) => '<article class="collab-message' + (message.mine ? ' mine' : '') + '" data-thread-message data-message-id="' + esc(message.id) + '"><div class="spread"><strong>' + esc(message.authorName) + (message.mine ? '（我）' : '') + '</strong><span class="sub-text">' + esc(fmtTime(message.created)) + '</span></div><p>' + esc(message.body) + '</p>' + (message.link ? '<a class="sub-text mono" href="' + esc(message.link) + '">' + esc(message.link) + '</a>' : '') + '</article>').join('') : '<p class="sub-text" data-thread-no-messages>暂无消息，发送第一条消息开始讨论。</p>';
      const messageForm = detail.canPost
        ? '<form class="collab-form" data-message-form><label class="label" for="comm-message-body">发送消息</label><textarea class="input" id="comm-message-body" rows="2" maxlength="5000" placeholder="输入讨论内容" required></textarea>'
          + '<div class="collab-toolbar"><label class="collab-inline-check"><input type="checkbox" id="comm-message-notify"> 同时站内通知其他参与人</label><button class="btn primary small" type="submit" id="comm-message-send">发送</button></div></form>'
        : '<p class="notice block">会话已关闭或归档，不能继续发送消息。</p>';
      const settings = canManage
        ? '<details class="collab-details" data-thread-settings><summary>会话设置（参与范围 / 密级 / 保存期限 / 状态）</summary><form class="collab-form" data-thread-settings-form>'
          + '<div class="collab-grid2"><div><label class="label" for="comm-thread-edit-title">会话主题</label><input class="input" id="comm-thread-edit-title" maxlength="120" value="' + esc(detail.title) + '" required></div>'
          + '<div><label class="label" for="comm-thread-edit-status">会话状态</label><select class="select" id="comm-thread-edit-status">' + [['open', '进行中'], ['closed', '已关闭'], ['archived', '已归档']].map(([value, label]) => '<option value="' + value + '"' + (value === detail.status ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></div></div>'
          + '<div class="collab-grid4"><div><label class="label" for="comm-thread-edit-visibility">可见范围</label><select class="select" id="comm-thread-edit-visibility">' + Object.entries(visibilities).map(([key, label]) => '<option value="' + esc(key) + '"' + (key === detail.visibility ? ' selected' : '') + '>' + esc(label) + '</option>').join('') + '</select></div>'
          + '<div><label class="label" for="comm-thread-edit-level">密级</label><select class="select" id="comm-thread-edit-level">' + levels.map((level) => '<option' + (level === detail.level ? ' selected' : '') + '>' + esc(level) + '</option>').join('') + '</select></div>'
          + '<div><label class="label" for="comm-thread-edit-retention">保存期限（天）</label><input class="input" id="comm-thread-edit-retention" type="number" min="1" max="3650" value="' + esc(detail.retentionDays) + '"></div></div>'
          + '<div><span class="label">参与人</span><div class="collab-checklist">' + users().map((user) => '<label class="collab-check"><input type="checkbox" value="' + esc(user.username) + '" data-thread-edit-participant' + (detail.participants.includes(user.username) ? ' checked' : '') + (user.username === detail.createdBy ? ' disabled' : '') + '> ' + esc(user.displayName || user.username) + '（' + esc(user.department || '—') + '）</label>').join('') + '</div></div>'
          + '<div class="btn-row"><button class="btn primary small" type="submit" id="comm-thread-settings-save">保存设置</button></div></form></details>'
        : '';
      detailHtml = '<section class="card collab-section" data-thread-detail data-thread-id="' + esc(detail.id) + '">'
        + '<div class="spread"><h3 data-thread-title>' + esc(detail.title) + '</h3><div class="collab-item-meta"><span class="badge info">' + esc(detail.topicTypeLabel) + '</span><span class="badge muted">' + esc(detail.visibilityLabel) + '</span><span class="badge ' + (detail.level === '机密' ? 'danger' : 'info') + '">' + esc(detail.level) + '</span><span class="badge ' + (detail.status === 'open' ? 'pass' : 'muted') + '">' + esc(detail.status === 'open' ? '进行中' : detail.status === 'closed' ? '已关闭' : '已归档') + '</span></div></div>'
        + '<p class="sub-text">' + (detail.topicTitle ? '关联' + esc(detail.topicTypeLabel) + '：' + esc(detail.topicTitle) + (detail.topicLink ? ' <a href="' + esc(detail.topicLink) + '">打开业务对象</a>' : '') + ' · ' : '') + '发起人 ' + esc(detail.createdByName) + ' · 参与人 ' + esc(detail.participantNames.join('、') || '—') + ' · 保存至 ' + esc(detail.retentionUntil || '—') + '</p>'
        + '<div class="collab-messages" data-thread-messages>' + messages + '</div>' + messageForm + settings + '</section>';
    }
    return '<div class="collab-thread-layout"><aside class="collab-side">'
      + '<details class="collab-details collab-create" data-thread-create' + (pf.newTopic ? ' open' : '') + '><summary>新建业务会话</summary><form class="collab-form" data-thread-create-form>'
      + '<label class="label" for="comm-thread-title">会话主题</label><input class="input" id="comm-thread-title" maxlength="120" required value="' + esc(createTitle) + '" placeholder="例如：关于采购方式决策的讨论">'
      + '<div class="collab-grid2"><div><label class="label" for="comm-thread-topic">关联对象类型</label><select class="select" id="comm-thread-topic">' + topicSelect + '</select></div>'
      + '<div><label class="label" for="comm-thread-topic-ref">关联对象</label><select class="select" id="comm-thread-topic-ref">' + topicOptionsHtml(pf.newTopic || 'general', pf.topicId) + '</select></div></div>'
      + '<div class="collab-grid2"><div><label class="label" for="comm-thread-visibility">可见范围</label><select class="select" id="comm-thread-visibility">' + visSelect + '</select></div>'
      + '<div><label class="label" for="comm-thread-level">密级</label><select class="select" id="comm-thread-level">' + levelSelect + '</select></div></div>'
      + '<label class="label" for="comm-thread-retention">保存期限（天）</label><input class="input" id="comm-thread-retention" type="number" min="1" max="3650" value="90">'
      + '<div><span class="label">参与人（发起人自动加入；机密会话仅参与人可见）</span><div class="collab-checklist">' + (participantChecks || '<span class="sub-text">暂无其他用户</span>') + '</div></div>'
      + '<label class="label" for="comm-thread-first">首条消息（可选）</label><textarea class="input" id="comm-thread-first" rows="2" maxlength="5000" placeholder="说明讨论背景与需要确认的问题"></textarea>'
      + '<div class="btn-row"><button class="btn primary small" type="submit" id="comm-thread-create-submit">创建会话</button></div></form></details>'
      + '<div class="collab-list" data-thread-list>' + threadList + '</div></aside>'
      + '<section class="collab-main" data-thread-main>' + detailHtml + '</section></div>';
  }

  // ---------- 通讯录与群组 ----------
  function renderDirectoryHtml() {
    const q = state.directoryQuery.trim().toLowerCase();
    const groups = (state.overview && state.overview.groups) || [];
    const groupNamesOf = (username) => groups.filter((group) => (group.members || []).includes(username)).map((group) => group.name);
    const list = users().filter((user) => !q || [user.displayName, user.username, user.department, user.jobTitle, user.role].join(' ').toLowerCase().includes(q));
    const rows = list.length ? list.map((user) => '<tr data-directory-row data-directory-search="' + esc([user.displayName, user.username, user.department, user.jobTitle, user.role].join(' ')) + '"><td><strong>' + esc(user.displayName || user.username) + '</strong></td><td class="mono">' + esc(user.username) + '</td><td>' + esc(user.department || '—') + '</td><td>' + esc(user.jobTitle || '—') + '</td><td>' + esc(user.role) + '</td><td>' + esc(groupNamesOf(user.username).join('、') || '—') + '</td></tr>').join('') : '<tr><td colspan="6" class="sub-text">没有匹配的人员。</td></tr>';
    const groupRows = groups.length ? groups.map((group) => '<article class="collab-group" data-group-row data-group-id="' + esc(group.id) + '"><div class="spread"><div><strong>' + esc(group.name) + '</strong> <span class="sub-text">' + esc(group.department || '—') + ' · ' + esc(group.memberNames.join('、') || '无成员') + '</span></div><div class="btn-row"><button type="button" class="btn ghost small" data-group-edit="' + esc(group.id) + '">编辑</button><button type="button" class="btn danger small" data-group-delete="' + esc(group.id) + '">删除</button></div></div>' + (group.description ? '<p class="sub-text">' + esc(group.description) + '</p>' : '') + '</article>').join('') : '<div class="empty" data-groups-empty>暂无群组。可按部门、项目或角色建立讨论群组，新建会话时可快速勾选成员。</div>';
    const editing = state.groupEditing ? groups.find((group) => group.id === state.groupEditing) : null;
    const memberChecks = users().map((user) => '<label class="collab-check"><input type="checkbox" value="' + esc(user.username) + '" data-group-member' + (editing && (editing.members || []).includes(user.username) ? ' checked' : '') + '> ' + esc(user.displayName || user.username) + '（' + esc(user.department || '—') + '）</label>').join('');
    return '<section class="card collab-section" data-comm-directory><div class="spread"><h3>组织通讯录</h3><input class="input collab-input-md" id="comm-directory-search" placeholder="按姓名、部门、岗位或角色查找" value="' + esc(state.directoryQuery) + '"></div>'
      + '<p class="sub-text">通讯录只含显示名、部门、岗位与角色，不含任何凭据；可按部门/角色查找人员。</p>'
      + '<div class="table-wrap"><table class="collab-table" data-directory-table><thead><tr><th>姓名</th><th>账号</th><th>部门</th><th>岗位</th><th>角色</th><th>所在群组</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>'
      + '<section class="card collab-section" data-comm-groups><div class="spread"><h3>群组与讨论范围</h3><span class="sub-text">' + groups.length + ' 个群组</span></div>' + groupRows
      + '<details class="collab-details" data-group-panel' + (state.groupEditing ? ' open' : '') + '><summary>' + (editing ? '编辑群组' : '新建群组') + '</summary><form class="collab-form" data-group-form>'
      + '<input type="hidden" id="comm-group-id" value="' + esc(editing ? editing.id : '') + '">'
      + '<div class="collab-grid2"><div><label class="label" for="comm-group-name">群组名称</label><input class="input" id="comm-group-name" maxlength="60" required value="' + esc(editing ? editing.name : '') + '"></div>'
      + '<div><label class="label" for="comm-group-dept">所属部门（可选）</label><input class="input" id="comm-group-dept" maxlength="40" value="' + esc(editing ? editing.department : '') + '"></div></div>'
      + '<label class="label" for="comm-group-desc">说明</label><input class="input" id="comm-group-desc" maxlength="300" value="' + esc(editing ? editing.description : '') + '">'
      + '<div><span class="label">成员</span><div class="collab-checklist">' + (memberChecks || '<span class="sub-text">暂无用户</span>') + '</div></div>'
      + '<div class="btn-row"><button class="btn primary small" type="submit" id="comm-group-save">' + (editing ? '保存群组' : '创建群组') + '</button>' + (editing ? '<button class="btn ghost small" type="button" data-group-cancel>取消编辑</button>' : '') + '</div></form></details></section>';
  }

  // ---------- 通信审计 ----------
  function renderAuditHtml() {
    if (!state.audit) return '<section class="card collab-section" data-comm-audit><div class="empty">正在读取通信审计…</div></section>';
    const me = meName();
    const items = state.audit.items || [];
    const rows = items.length ? items.map((item) => {
      const detail = Object.entries(item.detail || {}).filter(([, value]) => value !== '' && value !== null && value !== undefined).map(([key, value]) => key + '=' + (typeof value === 'object' ? JSON.stringify(value) : String(value))).join(' · ');
      return '<tr data-audit-row data-audit-action="' + esc(item.action) + '"><td class="sub-text">' + esc(fmtTime(item.created)) + '</td><td>' + esc(item.actorName || item.actor) + '</td><td><span class="collab-chip">' + esc(item.action) + '</span></td><td class="mono sub-text">' + esc(item.target || '—') + '</td><td class="sub-text">' + esc(detail) + '</td></tr>';
    }).join('') : '<tr><td colspan="5" class="sub-text">暂无通信审计记录。</td></tr>';
    const opinions = (state.audit.approvalOpinions || []).map((item) => '<article class="collab-inbox-item" data-approval-opinion><div class="spread"><strong>' + esc(item.title) + '</strong><span class="badge ' + (item.decision === '已通过' ? 'pass' : 'warn') + '">' + esc(item.decision) + '</span></div><p class="sub-text">提交人 ' + esc(item.ownerName) + ' · 审查人 ' + esc(item.reviewerName) + ' · ' + esc(fmtTime(item.created)) + '</p>' + (item.comment ? '<p>' + esc(item.comment) + '</p>' : '') + '</article>').join('');
    return '<section class="card collab-section" data-comm-audit><div class="spread"><h3>通信审计</h3><div class="btn-row"><span class="sub-text">范围：' + (state.audit.scope === 'all' ? '全部（管理员/审计员）' : '仅当前账号') + '</span><button type="button" class="btn ghost small" data-comm-audit-refresh>刷新</button>' + (me.role === '管理员' ? '<button type="button" class="btn danger small" data-comm-purge-expired>清理到期会话</button>' : '') + '</div></div>'
      + '<p class="sub-text">记录业务通知、会话消息与重要沟通；机密会话消息不记录正文摘要，高敏感通知不保存正文。</p>'
      + '<div class="table-wrap"><table class="collab-table" data-audit-table><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>摘要</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      + ((state.audit.approvalOpinions && state.audit.approvalOpinions.length) ? '<h4>审批意见记录</h4><div class="collab-inbox-list" data-approval-opinions>' + opinions + '</div>' : '') + '</section>';
  }

  function applyBarWidths() {
    bodyEl.querySelectorAll('[data-bar-width]').forEach((el) => { el.style.width = Math.max(0, Math.min(100, Number(el.dataset.barWidth) || 0)) + '%'; });
  }

  function renderBody() {
    renderTabs();
    if (state.tab === 'inbox') bodyEl.innerHTML = renderInboxHtml();
    else if (state.tab === 'threads') bodyEl.innerHTML = renderThreadsHtml();
    else if (state.tab === 'directory') bodyEl.innerHTML = renderDirectoryHtml();
    else bodyEl.innerHTML = renderAuditHtml();
    filterInbox(bodyEl.querySelector('[data-inbox-item]')?.parentElement);
    applyBarWidths();
  }
  function renderAll() { renderTabs(); renderStats(); renderBody(); }

  async function loadNotifications() {
    state.notifications = await api('notifications', { status: state.notifyFilter.status || undefined, channel: state.notifyFilter.channel || undefined });
  }
  async function loadThreads() {
    const res = await api('thread-list');
    state.threads = res.items || [];
  }
  async function loadInbox() {
    state.inbox = await api('inbox');
  }
  async function loadAudit() {
    state.audit = await api('audit-list');
  }
  async function loadTopics() {
    const opts = { decision: [], meeting: [], document: [], review: [], rectification: [], task: [] };
    try { const res = await window.API.post('/api/decision', { action: 'overview' }); opts.decision = (res.items || []).map((item) => ({ id: item.id, title: item.title })); } catch { /* 决策中心不可用时不阻塞 */ }
    try { const res = await window.API.post('/api/meeting', { action: 'list' }); opts.meeting = (res.items || []).map((item) => ({ id: item.id, title: item.title })); } catch { /* 会议中心不可用时忽略 */ }
    try { const res = await window.API.get('/api/documents'); opts.document = (res.items || []).filter((doc) => doc && !doc.deleted && doc.type === 'document').map((doc) => ({ id: doc.id, title: doc.title || doc.id })); } catch { /* 文档不可用时忽略 */ }
    state.topicOptions = opts;
  }
  async function refreshAll() {
    await Promise.all([loadInbox(), loadNotifications(), loadThreads()]);
    renderAll();
  }
  async function act(fn, okMessage) {
    if (state.busy) return null;
    state.busy = true;
    try {
      const result = await fn();
      if (okMessage) toast(okMessage, 'ok');
      return result;
    } catch (error) {
      toast(error.message || String(error), 'error');
      return null;
    } finally { state.busy = false; }
  }

  function updateNotifyHint() {
    const hint = find('[data-notify-route-hint]');
    const urgencyEl = find('#comm-notify-urgency');
    const levelEl = find('#comm-notify-level');
    const hintEl = find('#comm-notify-hint');
    const channels = Array.from(page.querySelectorAll('[data-notify-channel]:checked')).map((input) => input.value);
    if (!hint) return;
    const route = channels.length ? channels.join('、') : OC.routeChannels(urgencyEl ? urgencyEl.value : '普通').join('、');
    const sensitive = OC.isSensitive(levelEl ? levelEl.value : '内部', !!(hintEl && hintEl.checked));
    hint.textContent = '预计路由渠道：' + route + (sensitive ? '（高敏感通知只发送提示与受控链接，必须填写站内受控链接）' : '；密级「机密」或勾选「只发提示」时仅发送提示与受控链接。');
  }

  function syncTopicRef() {
    const typeEl = find('#comm-thread-topic');
    const refEl = find('#comm-thread-topic-ref');
    if (!typeEl || !refEl) return;
    const type = typeEl.value;
    refEl.innerHTML = topicOptionsHtml(type, '');
  }

  // ---------- 事件 ----------
  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const tab = attr('data-comm-tab');
    if (tab) {
      state.tab = tab;
      renderTabs();
      if (tab === 'audit' && !state.audit) { renderBody(); await act(loadAudit); }
      renderBody();
      return;
    }
    if (target.closest('[data-comm-refresh]')) { await act(async () => { await refreshAll(); if (state.threadDetail) { const res = await api('thread-detail', { id: state.threadDetail.id }); state.threadDetail = res.detail; } renderAll(); }, '已刷新'); return; }
    const cat = target.closest('[data-inbox-cat]');
    if (cat) { state.inboxCategory = cat.getAttribute('data-inbox-cat') || ''; renderBody(); return; }
    const openThread = attr('data-thread-open');
    if (openThread) {
      if (state.threadDetail && state.threadDetail.id === openThread) return;
      await act(async () => {
        const res = await api('thread-detail', { id: openThread });
        state.threadDetail = res.detail;
        await loadThreads();
        renderAll();
      });
      return;
    }
    const readId = attr('data-notify-read');
    if (readId) {
      await act(async () => { await api('notify-read', { id: readId }); await Promise.all([loadInbox(), loadNotifications()]); renderAll(); }, '已标记已读');
      return;
    }
    if (target.closest('[data-comm-notify-read-all]')) {
      const res = await act(async () => { const r = await api('notify-read-all'); await Promise.all([loadInbox(), loadNotifications()]); renderAll(); return r; }, '');
      if (res) toast('已标记 ' + res.updated + ' 条通知为已读', 'ok');
      return;
    }
    const resendId = attr('data-notify-resend');
    if (resendId) {
      const res = await act(async () => { const r = await api('notify-resend', { id: resendId }); await Promise.all([loadInbox(), loadNotifications()]); renderAll(); return r; }, '');
      if (res && res.notification) toast('补发结果：' + res.notification.status + (res.notification.error ? '（' + res.notification.error + '）' : ''), res.notification.status === '失败' ? 'error' : 'ok');
      return;
    }
    if (target.closest('[data-comm-notify-refresh]')) { await act(async () => { await loadNotifications(); renderAll(); }, '通知列表已刷新'); return; }
    if (target.closest('[data-comm-audit-refresh]')) { await act(async () => { await loadAudit(); renderAll(); }, '通信审计已刷新'); return; }
    if (target.closest('[data-comm-purge-expired]')) {
      if (!window.confirm('清理超过保存期限的业务会话及其消息？')) return;
      const res = await act(async () => { const r = await api('purge-expired'); await Promise.all([loadThreads(), loadAudit()]); if (state.threadDetail && !state.threads.some((t) => t.id === state.threadDetail.id)) state.threadDetail = null; renderAll(); return r; }, '');
      if (res) toast('已清理 ' + res.removed + ' 个到期会话', 'ok');
      return;
    }
    const groupEdit = attr('data-group-edit');
    if (groupEdit) {
      state.groupEditing = groupEdit;
      renderBody();
      const panel = find('[data-group-panel]'); if (panel) { panel.open = true; panel.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    if (target.closest('[data-group-cancel]')) { state.groupEditing = ''; renderBody(); return; }
    const groupDelete = attr('data-group-delete');
    if (groupDelete) {
      if (!window.confirm('删除该群组？')) return;
      await act(async () => { await api('group-delete', { id: groupDelete }); state.overview = await api('overview'); if (state.groupEditing === groupDelete) state.groupEditing = ''; renderAll(); }, '群组已删除');
      return;
    }
  });

  page.addEventListener('change', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('#comm-notify-status')) { state.notifyFilter.status = target.value; await act(async () => { await loadNotifications(); renderBody(); }); return; }
    if (target.matches('#comm-notify-channel')) { state.notifyFilter.channel = target.value; await act(async () => { await loadNotifications(); renderBody(); }); return; }
    if (target.matches('#comm-thread-topic')) { syncTopicRef(); return; }
    if (target.matches('#comm-notify-urgency, #comm-notify-level, #comm-notify-hint, [data-notify-channel]')) { updateNotifyHint(); return; }
  });

  page.addEventListener('input', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.matches('#comm-directory-search')) {
      state.directoryQuery = target.value || '';
      const q = state.directoryQuery.trim().toLowerCase();
      page.querySelectorAll('[data-directory-row]').forEach((row) => { row.hidden = !!q && !String(row.getAttribute('data-directory-search') || '').toLowerCase().includes(q); });
    }
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (sel) => { const el = form.querySelector(sel); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-notify-form]')) {
      const recipients = Array.from(form.querySelectorAll('[data-notify-recipient]:checked')).map((input) => input.value);
      const channels = Array.from(form.querySelectorAll('[data-notify-channel]:checked')).map((input) => input.value);
      const payload = {
        action: 'notify-send', recipients, title: val('#comm-notify-title'), body: val('#comm-notify-body'), link: val('#comm-notify-link'),
        urgency: val('#comm-notify-urgency'), level: val('#comm-notify-level'), category: val('#comm-notify-category'),
        hintOnly: !!(form.querySelector('#comm-notify-hint') || {}).checked,
      };
      if (channels.length) payload.channels = channels;
      const res = await act(async () => { const r = await api(payload.action, payload); await Promise.all([loadInbox(), loadNotifications()]); renderAll(); return r; }, '');
      if (res) {
        const okCount = (res.notifications || []).filter((item) => item.status === '已送达' || item.status === '已排队').length;
        const failCount = (res.notifications || []).filter((item) => item.status === '失败').length;
        toast('通知已发送：' + okCount + ' 条成功/排队' + (failCount ? '，' + failCount + ' 条失败（可补发）' : ''), failCount ? 'info' : 'ok');
      }
      return;
    }
    if (form.matches('[data-thread-create-form]')) {
      const topicType = val('#comm-thread-topic');
      const topicId = val('#comm-thread-topic-ref');
      const participants = Array.from(form.querySelectorAll('[data-thread-participant]:checked')).map((input) => input.value);
      const payload = {
        action: 'thread-create', title: val('#comm-thread-title'), topicType, topicId,
        topicTitle: topicId && topicId === prefill.topicId ? prefill.topicTitle : '',
        visibility: val('#comm-thread-visibility'), level: val('#comm-thread-level'), retentionDays: Number(val('#comm-thread-retention')) || 90,
        participants, firstMessage: val('#comm-thread-first'),
      };
      const res = await act(async () => {
        const r = await api(payload.action, payload);
        state.threadDetail = r.detail;
        state.prefill = { newTopic: '', topicId: '', topicTitle: '', thread: '' };
        await Promise.all([loadThreads(), loadInbox(), loadNotifications()]);
        state.overview = await api('overview');
        return r;
      }, '业务会话已创建');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-message-form]')) {
      const detail = state.threadDetail;
      if (!detail) return;
      const payload = { action: 'message-post', id: detail.id, body: val('#comm-message-body'), notify: !!(form.querySelector('#comm-message-notify') || {}).checked };
      const res = await act(async () => {
        const r = await api(payload.action, payload);
        state.threadDetail = r.detail;
        await Promise.all([loadThreads(), loadInbox(), loadNotifications()]);
        return r;
      }, '消息已发送');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-thread-settings-form]')) {
      const detail = state.threadDetail;
      if (!detail) return;
      const participants = Array.from(form.querySelectorAll('[data-thread-edit-participant]:checked')).map((input) => input.value);
      const payload = {
        action: 'thread-update', id: detail.id, title: val('#comm-thread-edit-title'), visibility: val('#comm-thread-edit-visibility'),
        level: val('#comm-thread-edit-level'), retentionDays: Number(val('#comm-thread-edit-retention')) || detail.retentionDays,
        status: val('#comm-thread-edit-status'), participants,
      };
      const res = await act(async () => {
        const r = await api(payload.action, payload);
        state.threadDetail = r.detail;
        await loadThreads();
        return r;
      }, '会话设置已保存');
      if (res) renderAll();
      return;
    }
    if (form.matches('[data-group-form]')) {
      const members = Array.from(form.querySelectorAll('[data-group-member]:checked')).map((input) => input.value);
      const payload = { action: 'group-save', id: val('#comm-group-id') || undefined, name: val('#comm-group-name'), department: val('#comm-group-dept'), description: val('#comm-group-desc'), members };
      const res = await act(async () => {
        const r = await api(payload.action, payload);
        state.groupEditing = '';
        state.overview = await api('overview');
        return r;
      }, '群组已保存');
      if (res) renderAll();
      return;
    }
  });

  try {
    const [overview, inbox, notifications, threadList] = await Promise.all([api('overview'), api('inbox'), api('notifications'), api('thread-list')]);
    state.overview = overview;
    state.inbox = inbox;
    state.notifications = notifications;
    state.threads = threadList.items || [];
    await loadTopics();
    if (prefill.thread) {
      try {
        const res = await api('thread-detail', { id: prefill.thread });
        state.threadDetail = res.detail;
      } catch { /* 会话不存在或无权访问时留空 */ }
    }
    renderAll();
  } catch (error) {
    bodyEl.innerHTML = '<div class="notice block" data-comm-error>' + esc(error.message || String(error)) + '</div>';
  }
};

window.Views = window.Views || {};
window.Views.communications = async function communicationsView(root) {
  await window.commCenter(root);
};
