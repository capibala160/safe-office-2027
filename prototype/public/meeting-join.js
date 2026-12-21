'use strict';
// 手机参会/签到页（v0.83）：凭会议内生成的邀请链接或签到二维码令牌访问，无需登录会话。
// 邀请链接：签到、查看已确认纪要、提交自己的督办任务；签到二维码：选择参会人姓名或以来宾身份签到。
(function () {
  const root = document.getElementById('root');
  const params = new URLSearchParams(location.search);
  const token = { invite: params.get('invite') || '', checkin: params.get('checkin') || '' };
  let state = null;
  let error = '';
  let busy = false;

  const h = (tag, props = {}, ...children) => {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = String(value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  };
  const fmt = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
  const when = (meeting) => String(meeting.scheduledAt || meeting.startedAt || meeting.created || '').slice(0, 16).replace('T', ' ');
  const statusClass = (status) => (status === '进行中' ? 'm-badge' : status === '已结束' || status === '草稿' ? 'm-badge warn' : 'm-badge');

  async function getState() {
    const qs = token.invite ? 'invite=' + encodeURIComponent(token.invite) : 'checkin=' + encodeURIComponent(token.checkin);
    const response = await fetch('/api/meeting/join?' + qs, { credentials: 'omit' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error((data.error && data.error.message) || '加载失败');
    return data;
  }

  async function post(body) {
    if (busy) return;
    busy = true;
    error = '';
    render();
    try {
      const response = await fetch('/api/meeting/join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...token, ...body }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error((data.error && data.error.message) || '操作失败');
      if (data.state) state = data.state;
      else if (data.checkedIn) state = await getState();
    } catch (err) {
      error = err.message || String(err);
    } finally {
      busy = false;
      render();
    }
  }

  function renderMeetingCard(meeting, extra) {
    const card = h('section', { class: 'm-card' },
      h('div', {}, h('span', { class: statusClass(meeting.status), text: meeting.status }), extra || null),
      h('h1', { class: 'm-title', 'data-join-title': '', text: meeting.title }),
      h('p', { class: 'm-sub', text: '时间：' + (when(meeting) || '未定') + (meeting.location ? ' · 地点：' + meeting.location : '') + (meeting.chair ? ' · 主持人：' + meeting.chair : '') }),
      meeting.agenda ? h('p', { class: 'm-sub', text: '议程：' + meeting.agenda.replace(/\n/g, ' / ') }) : null,
      meeting.consentNote ? h('p', { class: 'm-sub', text: '录制告知：' + meeting.consentNote }) : null);
    return card;
  }

  function renderInvite() {
    const meeting = state.meeting;
    const nodes = [];
    nodes.push(renderMeetingCard(meeting, h('span', { class: 'm-badge', text: '邀请 · ' + state.participant.displayName })));
    const checkinCard = h('section', { class: 'm-card' },
      h('h2', { class: 'm-h2', text: '参会签到' }),
      state.checkedIn
        ? h('p', { class: 'm-ok', 'data-join-checked': '', text: `✓ 已签到 ${fmt(state.checkinAt)} · 当前已签到 ${state.checkinCount} 人` })
        : h('p', { class: 'm-sub', text: `尚未签到 · 当前已签到 ${state.checkinCount} 人` }),
      state.checkedIn ? null : h('button', { class: 'm-btn m-btn-primary m-btn-block', type: 'button', 'data-join-checkin': '', disabled: busy, text: busy ? '提交中…' : '扫码签到' }));
    nodes.push(checkinCard);
    if (state.minutes) {
      const decisions = state.minutes.decisions || [];
      nodes.push(h('section', { class: 'm-card', 'data-join-minutes': '' },
        h('h2', { class: 'm-h2', text: '会议纪要（已确认）' }),
        h('p', { class: 'm-sub', text: `确认人：${state.minutes.confirmedBy || '发起人'} · ${fmt(state.minutes.confirmedAt)}` }),
        decisions.length ? h('ul', {}, decisions.map((item) => h('li', { text: item.text + (item.speaker ? '（' + item.speaker + '）' : '') }))) : null,
        h('pre', { class: 'm-pre', text: state.minutes.text })));
    }
    const tasks = state.tasks || [];
    if (tasks.length) {
      nodes.push(h('section', { class: 'm-card' },
        h('h2', { class: 'm-h2', text: '我的督办任务' }),
        h('div', { class: 'm-list' }, tasks.map((task) => h('div', { class: 'm-item' },
          h('div', {}, h('strong', { text: task.title }), h('div', { class: 'm-sub', text: `截止 ${task.due}${task.note ? ' · ' + task.note : ''}` })),
          h('div', { class: 'm-row' },
            h('span', { class: 'm-badge' + (task.overdue ? ' danger' : task.status === '已完成' ? '' : ' warn'), 'data-join-task-status': task.id, text: task.label }),
            task.status === '待办' ? h('button', { class: 'm-btn m-btn-sm m-btn-primary', type: 'button', 'data-join-task-done': task.id, disabled: busy, text: '提交完成' }) : null))))));
    } else {
      nodes.push(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '我的督办任务' }), h('p', { class: 'm-sub', text: '暂无分配给您的督办任务。' })));
    }
    nodes.push(h('p', { class: 'm-sub', text: '邀请令牌仅用于本次会议，有效期至 ' + fmt(state.invite.expires) + '；如非本人操作请忽略。' }));
    return nodes;
  }

  function renderCheckin() {
    const meeting = state.meeting;
    const nodes = [];
    nodes.push(renderMeetingCard(meeting, h('span', { class: 'm-badge', text: '扫码签到' })));
    const participants = state.participants || [];
    nodes.push(h('section', { class: 'm-card' },
      h('h2', { class: 'm-h2', text: '请选择您的姓名完成签到' }),
      h('p', { class: 'm-sub', text: `当前已签到 ${state.checkedCount} 人` }),
      h('div', { class: 'm-list' }, participants.map((person) => h('div', { class: 'm-item' + (person.checked ? ' m-checked' : '') },
        h('strong', { text: person.displayName }),
        person.checked
          ? h('span', { class: 'm-badge', text: '已签到' })
          : h('button', { class: 'm-btn m-btn-sm m-btn-primary', type: 'button', 'data-checkin-name': person.username, disabled: busy, text: '签到' })))),
      h('h2', { class: 'm-h2', text: '不在名单中？以来宾身份签到' }),
      h('input', { class: 'm-input', 'data-checkin-guest': '', maxlength: '30', placeholder: '请输入姓名（至少 2 个字）' }),
      h('button', { class: 'm-btn m-btn-primary m-btn-block', type: 'button', 'data-checkin-guest-btn': '', disabled: busy, text: '来宾签到' })));
    return nodes;
  }

  function render() {
    if (error && !state) {
      root.replaceChildren(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '无法打开参会链接' }), h('p', { class: 'm-error', 'data-join-error': '', text: error })));
      return;
    }
    if (!state) {
      root.replaceChildren(h('p', { class: 'm-sub', text: '正在加载会议信息…' }));
      return;
    }
    const nodes = state.mode === 'invite' ? renderInvite() : renderCheckin();
    if (error) nodes.push(h('p', { class: 'm-error', 'data-join-error': '', text: error }));
    root.replaceChildren(h('div', { 'data-join-mode': state.mode }, ...nodes));
  }

  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || busy) return;
    const node = target.closest('[data-join-checkin],[data-join-task-done],[data-checkin-name],[data-checkin-guest-btn]');
    if (!node) return;
    if (node.hasAttribute('data-join-checkin')) { post({ action: 'checkin' }); return; }
    if (node.hasAttribute('data-join-task-done')) { post({ action: 'task-done', taskId: node.getAttribute('data-join-task-done') }); return; }
    if (node.hasAttribute('data-checkin-name')) { post({ action: 'checkin', username: node.getAttribute('data-checkin-name') }); return; }
    if (node.hasAttribute('data-checkin-guest-btn')) {
      const input = root.querySelector('[data-checkin-guest]');
      const name = (input ? input.value : '').trim();
      if (name.length < 2) { error = '请填写姓名（至少 2 个字）'; render(); return; }
      post({ action: 'checkin', name });
    }
  });

  if (!token.invite && !token.checkin) {
    error = '缺少参会或签到令牌，请重新扫描会议二维码';
    render();
  } else {
    getState().then((data) => { state = data; render(); }).catch((err) => { error = err.message; render(); });
  }
})();
