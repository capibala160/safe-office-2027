'use strict';
// 会议终端页（v0.83）：会议室大屏 / OpenHarmony 平板与终端浏览器使用；
// 凭会议发起人生成的终端令牌（?key=）读取该会议范围信息并每 3 秒刷新：签到二维码、已签到名单、议程、纪要确认与视频会议状态。
(function () {
  const root = document.getElementById('root');
  const key = new URLSearchParams(location.search).get('key') || '';
  let timer = null;
  let last = null;

  const h = (tag, props = {}, ...children) => {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (name === 'class') el.className = value;
      else if (name === 'text') el.textContent = String(value);
      else if (value === true) el.setAttribute(name, '');
      else el.setAttribute(name, String(value));
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  };
  const fmt = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
  const when = (meeting) => String(meeting.scheduledAt || meeting.startedAt || '').slice(0, 16).replace('T', ' ');

  function render(data) {
    const meeting = data.meeting;
    const minutes = data.minutes;
    const minutesText = !minutes ? '尚未生成纪要' : minutes.confirmed ? `已由 ${minutes.confirmedBy || '发起人'} 确认（${fmt(minutes.confirmedAt)} · v${minutes.version}）` : '待发起人确认（尚未生效）';
    const left = h('section', { class: 'm-card' },
      h('div', { class: 'm-row' }, h('span', { class: 'm-badge', text: meeting.status }), h('span', { class: 'm-sub', text: when(meeting) + (meeting.location ? ' · ' + meeting.location : '') })),
      h('h1', { class: 'm-title', 'data-terminal-title': '', text: meeting.title }),
      h('p', { class: 'm-sub', text: '主持人：' + (meeting.chair || '未填写') }),
      h('h2', { class: 'm-h2', text: '手机扫码签到' }),
      data.checkinQr ? h('img', { class: 'm-qr', 'data-terminal-qr': '', alt: '会议签到二维码', src: data.checkinQr }) : h('p', { class: 'm-error', text: '二维码生成失败' }),
      h('p', { class: 'm-url', 'data-terminal-url': '', text: data.checkinUrl }),
      h('p', { class: 'm-sub', text: '用手机扫码或打开链接：选择姓名或以来宾身份签到。' }));
    const checkinList = h('div', { class: 'm-list', 'data-terminal-checkins': '' },
      data.checkins.length
        ? data.checkins.map((item) => h('div', { class: 'm-item' }, h('strong', { text: item.name }), h('span', { class: 'm-sub', text: fmt(item.created) + (item.via === 'invite' ? ' · 邀请链接' : ' · 扫码') })))
        : h('p', { class: 'm-sub', text: '暂无签到，请参会人扫描左侧二维码。' }));
    const right = h('section', { class: 'm-card' },
      h('h2', { class: 'm-h2', text: '签到进度' }),
      h('p', { class: 'm-title', 'data-terminal-count': '', text: `${data.checkinCount} / ${data.expectedCount}` }),
      h('p', { class: 'm-sub', text: '已签到人数 / 应到人数' }),
      checkinList,
      h('h2', { class: 'm-h2', text: '会议议程' }),
      h('p', { class: 'm-sub', 'data-terminal-agenda': '', text: meeting.agenda ? meeting.agenda.replace(/\n/g, ' / ') : '未填写议程' }),
      h('h2', { class: 'm-h2', text: '纪要确认状态' }),
      h('p', { class: 'm-sub', 'data-terminal-minutes': '', text: minutesText }),
      h('h2', { class: 'm-h2', text: '实时状态' }),
      h('p', { class: 'm-sub', text: `视频会议在线 ${data.livePeers} 人 · 刷新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` }));
    root.replaceChildren(h('div', { class: 'm-terminal-grid', 'data-terminal-mode': '' }, left, right));
  }

  async function refresh() {
    try {
      const response = await fetch('/api/meeting/join?key=' + encodeURIComponent(key), { credentials: 'omit', cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error((data.error && data.error.message) || '加载失败');
      last = data;
      render(data);
    } catch (error) {
      if (!last) root.replaceChildren(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '会议终端不可用' }), h('p', { class: 'm-error', 'data-terminal-error': '', text: error.message || String(error) })));
    }
  }

  if (!key) {
    root.replaceChildren(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '缺少会议终端令牌' }), h('p', { class: 'm-sub', text: '请在会议中心「会议邀请与签到」面板复制会议终端链接或扫码打开。' })));
  } else {
    refresh();
    timer = setInterval(refresh, 3000);
    window.addEventListener('beforeunload', () => clearInterval(timer));
  }
})();
