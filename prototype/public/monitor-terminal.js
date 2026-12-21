'use strict';
// 监控值守终端页（v0.84）：凭监控终端令牌（?key=）访问，无需登录会话。
// 每 5 秒刷新：未闭环告警、摄像头/传感器/门禁状态、会议室状态；可确认告警（待确认 → 已确认）。
(function () {
  const root = document.getElementById('root');
  const key = new URLSearchParams(location.search).get('key') || '';
  let state = null;
  let error = '';
  let busy = false;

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
  const fmt = (iso) => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); };
  const levelClass = (level) => ({ 紧急: 'danger', 严重: 'danger', 一般: 'warn', 提示: 'info' })[level] || 'info';

  async function refresh() {
    try {
      const response = await fetch('/api/monitor/terminal?key=' + encodeURIComponent(key), { credentials: 'omit', cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error((data.error && data.error.message) || '加载失败');
      state = data; error = ''; render();
    } catch (err) {
      error = err.message || String(err);
      if (!state) render();
    }
  }
  async function ack(eventId) {
    if (busy) return; busy = true; error = ''; render();
    try {
      const response = await fetch('/api/monitor/terminal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, action: 'ack', eventId }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error((data.error && data.error.message) || '确认失败');
      state = data; render();
    } catch (err) { error = err.message || String(err); render(); }
    finally { busy = false; }
  }

  function render() {
    if (!state) {
      root.replaceChildren(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '监控终端不可用' }), h('p', { class: 'm-error', 'data-terminal-error': '', text: error || '正在加载…' })));
      return;
    }
    const counts = state.counts || {};
    const stats = h('section', { class: 'm-card' },
      h('div', { class: 'm-row' }, h('span', { class: 'm-badge info', text: state.name }), h('span', { class: 'm-sub', text: '今日 ' + state.today + ' · 刷新于 ' + new Date(state.now).toLocaleTimeString('zh-CN', { hour12: false }) })),
      h('div', { class: 'm-grid' },
        h('div', { class: 'm-stat', 'data-terminal-pending': '' }, h('strong', { text: String(counts.pending || 0) }), h('span', { class: 'm-sub', text: '待确认告警' })),
        h('div', { class: 'm-stat' }, h('strong', { text: String(counts.open || 0) }), h('span', { class: 'm-sub', text: '未闭环事件' })),
        h('div', { class: 'm-stat' }, h('strong', { text: String(counts.offlineCameras || 0) }), h('span', { class: 'm-sub', text: '离线摄像头' })),
        h('div', { class: 'm-stat' }, h('strong', { text: String(counts.sensorAlarms || 0) }), h('span', { class: 'm-sub', text: '传感器告警' }))));

    const alertList = state.events.length
      ? h('div', {}, state.events.map((ev) => h('div', { class: 'm-item ' + (ev.status === '待确认' ? 'danger' : 'warn'), 'data-terminal-alert': ev.id, 'data-terminal-alert-status': ev.status },
        h('div', {},
          h('div', {}, h('span', { class: 'm-badge ' + levelClass(ev.level), text: ev.level }), h('strong', { text: ev.title })),
          h('div', { class: 'm-sub', text: ev.type + ' · ' + ev.status + ' · ' + fmt(ev.occurredAt) + (ev.zoneName ? ' · ' + ev.zoneName : '') + (ev.cameraName ? ' · ' + ev.cameraName : '') })),
        ev.status === '待确认' ? h('button', { class: 'm-btn m-btn-primary', type: 'button', 'data-terminal-ack': ev.id, disabled: busy, text: busy ? '提交中…' : '确认告警' }) : null)))
      : h('p', { class: 'm-ok', 'data-terminal-empty': '', text: '当前没有未闭环告警。' });
    const alerts = h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '未闭环告警' }), alertList,
      error ? h('p', { class: 'm-error', 'data-terminal-error': '', text: error }) : null);

    const deviceItem = (name, status, ok) => h('div', { class: 'm-item' + (ok ? '' : ' warn') }, h('span', { text: name }), h('span', { class: 'm-badge ' + (ok ? '' : 'danger'), text: status }));
    const cameras = h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '摄像头状态' }),
      state.cameras.length ? state.cameras.map((cam) => deviceItem(cam.name + '（' + (cam.zone_name || cam.zoneName || '') + '）', cam.status === 'online' ? '在线' : '离线', cam.status === 'online')) : h('p', { class: 'm-sub', text: '暂无摄像头' }));
    const sensors = h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '环境传感器' }),
      state.sensors.length ? state.sensors.map((sensor) => deviceItem(sensor.name + ' · ' + sensor.type + ' ' + (sensor.value === null || sensor.value === undefined ? '无读数' : sensor.value + (sensor.unit || '')), sensor.status, sensor.status !== '告警')) : h('p', { class: 'm-sub', text: '暂无传感器' }));
    const doors = h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '门禁状态' }),
      state.doors.length ? state.doors.map((door) => deviceItem(door.name + '（' + (door.zone_name || door.zoneName || '') + '）', door.status, door.status === '关闭')) : h('p', { class: 'm-sub', text: '暂无门禁' }));
    const rooms = h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '会议室状态' }),
      state.rooms.length ? state.rooms.map((room) => deviceItem(room.name, room.status + (room.equipmentOk ? ' · 设备正常' : ' · 设备异常'), room.equipmentOk && room.status !== '使用中')) : h('p', { class: 'm-sub', text: '暂无会议室区域' }));

    root.replaceChildren(stats, alerts, h('div', { class: 'm-two' }, h('div', {}, cameras, sensors), h('div', {}, doors, rooms)),
      h('p', { class: 'm-sub', text: '终端令牌仅用于本监控值守页；请只发给本人并在会后/值班结束后于监控中心撤销。' }));
  }

  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const button = target.closest('[data-terminal-ack]');
    if (button) ack(button.getAttribute('data-terminal-ack'));
  });

  if (!key) {
    root.replaceChildren(h('section', { class: 'm-card' }, h('h2', { class: 'm-h2', text: '缺少监控终端令牌' }), h('p', { class: 'm-sub', text: '请在监控中心「设备与环境」生成监控终端令牌后扫码或复制链接打开。' })));
  } else {
    refresh();
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    window.addEventListener('beforeunload', () => window.clearInterval(timer));
  }
})();
