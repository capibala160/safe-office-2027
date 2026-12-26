'use strict';

// 智能监控中心页面（v0.84）：实时预览/多画面分屏、录像回放、告警中心与整改闭环、
// 环境传感器、门禁、会议室监控、智能巡检、事件分析、三维空间联动与对话式监控查询。
window.monitorCenter = async function monitorCenter(root) {
  const { esc, toast } = window.UI;
  const api = (action, fields = {}) => window.API.post('/api/monitor', { action, ...fields });
  const OM = window.OfficeMonitor;
  const TABS = [
    ['live', '实时监控'], ['records', '录像回放'], ['events', '告警事件'], ['env', '设备与环境'],
    ['patrol', '巡检与分析'], ['space', '空间联动'], ['query', '对话查询'],
  ];
  const state = {
    data: null, tab: 'live', layout: 4, cameraPage: 0,
    liveStreams: new Map(), recorder: null,
    recordings: [], eventDetail: null, events: [], tileMessages: new Map(),
    eventFilter: { status: '', type: '' },
    query: { result: null, busy: false },
    frame: null, busy: false, seenPending: null,
    focusCamera: '', focusEvent: '', playerId: '',
  };

  const hashQuery = () => {
    const q = String(location.hash || '').split('?')[1] || '';
    const params = new URLSearchParams(q);
    return { tab: params.get('tab') || '', camera: params.get('camera') || '', event: params.get('event') || '' };
  };
  const initial = hashQuery();
  if (TABS.some(([key]) => key === initial.tab)) state.tab = initial.tab;
  state.focusCamera = initial.camera;
  state.focusEvent = initial.event;

  root.innerHTML = '<div class="monitor-page" data-monitor-page><div class="empty">正在加载监控中心…</div></div>';
  const page = root.querySelector('[data-monitor-page]');

  const findCam = (id) => (state.data ? state.data.cameras.find((cam) => cam.id === id) : null);
  const findZone = (id) => (state.data ? state.data.zones.find((zone) => zone.id === id) : null);
  const fmt = (iso) => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); };
  const escapeAttr = (value) => esc(value).replace(/\s+/g, ' ');
  const levelClass = (level) => ({ 紧急: 'danger', 严重: 'danger', 一般: 'warn', 提示: 'info' })[level] || 'info';
  const statusClass = (status) => ({ 待确认: 'warn', 已确认: 'info', 已派发: 'warn', 待复查: 'info', 已闭环: 'pass', 已忽略: 'muted', online: 'pass', offline: 'danger' })[status] || 'info';
  const protoLabel = (protocol) => (state.data && state.data.options.protocols[protocol]) || protocol;

  // ---------- 数据加载 ----------
  async function loadOverview({ silent = false } = {}) {
    const data = await api('overview');
    state.data = data;
    const pendingIds = new Set(data.events.filter((ev) => ev.status === '待确认').map((ev) => ev.id));
    if (state.seenPending === null) state.seenPending = pendingIds;
    else {
      const fresh = [...pendingIds].filter((id) => !state.seenPending.has(id));
      state.seenPending = pendingIds;
      if (fresh.length && !silent) {
        const ev = data.events.find((item) => item.id === fresh[0]);
        if (ev) {
          toast('新监控告警：' + ev.level + ' · ' + ev.title, 'warning');
          try { if (window.Notification && Notification.permission === 'granted') new Notification('监控告警 · ' + ev.level, { body: ev.title }); } catch { /* ignore */ }
        }
      }
    }
    return data;
  }
  async function loadEvents() {
    const res = await api('event-list', state.eventFilter);
    state.events = res.items || [];
    return res;
  }
  async function loadRecordings() {
    const res = await api('record-list');
    state.recordings = res.items || [];
    return res;
  }
  async function loadEventDetail(id) {
    if (!id) { state.eventDetail = null; return null; }
    const res = await api('event-detail', { id });
    state.eventDetail = res.event;
    return res.event;
  }
  async function refreshAll() {
    await loadOverview({ silent: true });
    if (state.tab === 'events') await loadEvents();
    if (state.tab === 'records') await loadRecordings();
    renderAll();
  }

  // ---------- 实时流与录制 ----------
  const tileEl = (cameraId) => page.querySelector('[data-camera-tile][data-camera-id="' + (window.CSS && CSS.escape ? CSS.escape(cameraId) : cameraId) + '"]');
  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer); let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  function setTileState(cameraId, text) {
    state.tileMessages.set(cameraId, text);
    const tile = tileEl(cameraId); const el = tile && tile.querySelector('[data-cam-state]');
    if (el) el.textContent = text;
  }
  function stopPreview(cameraId) {
    const entry = state.liveStreams.get(cameraId);
    if (!entry) return;
    for (const track of entry.stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
    state.liveStreams.delete(cameraId);
    state.tileMessages.delete(cameraId);
  }
  async function startPreview(cameraId) {
    const cam = findCam(cameraId); if (!cam) return;
    if (!cam.caps.live) { toast('无该区域实时查看授权', 'error'); return; }
    if (cam.protocol !== 'browser') { toast('网络摄像头需配置网关预览地址（preview_url）后在画面区域查看', 'info'); return; }
    if (state.liveStreams.has(cameraId)) { stopPreview(cameraId); renderBody(); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('当前浏览器不支持摄像头预览', 'error'); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false }); }
    catch (err) { toast('无法打开摄像头：' + (err.message || err), 'error'); return; }
    state.liveStreams.set(cameraId, { stream, startedAt: Date.now() });
    bindStream(cameraId);
    try { await api('camera-heartbeat', { cameraId }); } catch { /* 心跳失败不阻断预览 */ }
    setTileState(cameraId, '实时预览中（环境音频采集已关闭）');
    renderBody();
  }
  function bindStream(cameraId) {
    const entry = state.liveStreams.get(cameraId); if (!entry) return;
    const tile = tileEl(cameraId); if (!tile) return;
    const video = tile.querySelector('video[data-cam-video]'); if (!video) return;
    if (video.srcObject !== entry.stream) video.srcObject = entry.stream;
    video.muted = true; video.autoplay = true; video.playsInline = true;
    video.play().catch(() => { /* 自动播放可能被拦截，用户再点即可 */ });
  }
  function captureFrame(video, masks) {
    const vw = video.videoWidth || 640; const vh = video.videoHeight || 480;
    const canvas = document.createElement('canvas');
    const width = Math.min(1280, vw); const height = Math.max(1, Math.round(width * vh / vw));
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    ctx.drawImage(video, 0, 0, width, height);
    if (Array.isArray(masks) && masks.length) {
      ctx.fillStyle = '#000';
      for (const mask of masks) ctx.fillRect(mask.x * width, mask.y * height, mask.w * width, mask.h * height);
    }
    return canvas.toDataURL('image/jpeg', 0.72);
  }
  async function detectFrame(cameraId) {
    const cam = findCam(cameraId); const tile = tileEl(cameraId);
    if (!tile || !state.liveStreams.has(cameraId)) { toast('请先开启实时预览再抓拍检测', 'error'); return; }
    if (!state.data.detector.configured) { toast('未配置 AI 检测服务（SAFE_OFFICE_MONITOR_DETECTOR_URL 或 _CMD）', 'error'); return; }
    const video = tile.querySelector('video[data-cam-video]');
    let image;
    try { image = captureFrame(video, cam ? cam.privacyMasks : []); } catch (err) { toast('抓拍失败：' + (err.message || err), 'error'); return; }
    setTileState(cameraId, '正在 AI 检测…');
    try {
      const res = await api('analyze-frame', { cameraId, image });
      const names = (res.detections || []).map((item) => item.type).filter((v, i, arr) => arr.indexOf(v) === i);
      if (names.length) toast('AI 检测到 ' + names.join('、') + '，已生成监控告警', 'warning');
      else if ((res.duplicates || []).length) toast('同类事件已在冷却期内，未重复告警', 'info');
      else toast('未检测到异常（引擎：' + res.engine + '）', 'ok');
      await loadOverview({ silent: true });
      if (state.tab === 'events') await loadEvents();
      renderAll();
    } catch (err) { toast(err.message || String(err), 'error'); renderBody(); }
  }
  // 启动并等待 MediaRecorder 的 start 事件；偶发启动失败或迟迟不触发时重试
  async function openMonitorRecorder(stream, onData) {
    const list = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
    const supported = list.filter((type) => MediaRecorder.isTypeSupported(type));
    const candidates = supported.length ? supported : [''];
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const mime = candidates[Math.min(attempt, candidates.length - 1)];
      let recorder;
      try { recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 150)); continue; }
      recorder.ondataavailable = onData;
      let timer = null;
      const started = new Promise((resolve, reject) => {
        recorder.addEventListener('start', () => { clearTimeout(timer); resolve(); }, { once: true });
        recorder.addEventListener('error', (event) => { clearTimeout(timer); reject((event && event.error) || new Error('MediaRecorder 启动失败')); }, { once: true });
        timer = setTimeout(() => reject(new Error('MediaRecorder 启动超时')), 2500);
      });
      try { recorder.start(2000); await started; return recorder; }
      catch (error) {
        lastError = error;
        clearTimeout(timer);
        started.catch(() => { /* 已同步失败，忽略未决 Promise */ });
        recorder.ondataavailable = null;
        try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    throw lastError || new Error('无法启动录像');
  }
  async function startRecording(cameraId) {
    if (state.recorder) { toast('已有进行中的录像，请先结束', 'error'); return; }
    if (!state.liveStreams.has(cameraId)) { toast('请先开启实时预览再录像', 'error'); return; }
    if (typeof window.MediaRecorder !== 'function') { toast('当前浏览器不支持 MediaRecorder 录像', 'error'); return; }
    if (state.busy) return; state.busy = true;
    let recId = '';
    try {
      const entry = state.liveStreams.get(cameraId);
      const started = await api('record-start', { cameraId, kind: 'manual', mime: 'video/webm' });
      recId = started.recording.id;
      const holder = { uploading: Promise.resolve(), seq: 0 };
      const recorder = await openMonitorRecorder(entry.stream, (event) => {
        if (!event.data || !event.data.size) return;
        const blob = event.data; const seq = holder.seq++;
        holder.uploading = holder.uploading.then(async () => {
          const buffer = await blob.arrayBuffer();
          await api('record-chunk', { recordingId: recId, seq, data: arrayBufferToBase64(buffer) });
        }).catch((err) => { toast('录像分片上传失败：' + (err.message || err), 'error'); });
      });
      state.recorder = { cameraId, recId, recorder, startedAt: Date.now(), holder };
      setTileState(cameraId, '● 录像中（加密分片上传）…');
      renderBody();
    } catch (err) {
      if (recId) { try { await api('record-discard', { recordingId: recId }); } catch { /* ignore */ } }
      toast(err.message || String(err), 'error');
    }
    finally { state.busy = false; }
  }
  async function stopRecording() {
    const rec = state.recorder; if (!rec) return;
    state.recorder = null;
    await new Promise((resolve) => { rec.recorder.onstop = () => resolve(); try { rec.recorder.stop(); } catch { resolve(); } });
    await rec.holder.uploading;
    try {
      const res = await api('record-finish', { recordingId: rec.recId, durationMs: Date.now() - rec.startedAt });
      toast('录像已保存（' + OM.formatBytes(res.recording ? res.recording.size : 0) + '）', 'ok');
      setTileState(rec.cameraId, '录像已保存');
    } catch (err) { toast('保存录像失败：' + (err.message || String(err)), 'error'); setTileState(rec.cameraId, '录像保存失败'); }
    if (state.tab === 'records') { try { await loadRecordings(); } catch { /* ignore */ } }
    renderBody();
  }
  async function stopAllLive() {
    if (state.recorder) { try { await stopRecording(); } catch { /* ignore */ } }
    for (const cameraId of [...state.liveStreams.keys()]) stopPreview(cameraId);
  }

  // ---------- 操作 ----------
  async function act(fn, okMessage) {
    if (state.busy) return; state.busy = true;
    try { const result = await fn(); if (okMessage) toast(okMessage, 'ok'); return result; }
    catch (err) { toast(err.message || String(err), 'error'); return null; }
    finally { state.busy = false; }
  }
  async function afterMutation({ events = false, detail = '' } = {}) {
    await loadOverview({ silent: true });
    if (state.tab === 'events' || events) { try { await loadEvents(); } catch { /* ignore */ } }
    if (detail) { try { await loadEventDetail(detail); } catch { state.eventDetail = null; } }
    renderAll();
  }

  // ---------- 渲染：头部、KPI、标签 ----------
  function renderAll() {
    if (!state.data || !page) return;
    renderHeader();
    renderTabs();
    renderBody();
  }
  function renderHeader() {
    const data = state.data;
    const summary = '当前账号：' + esc(data.me.displayName || data.me.actor) + '（' + esc(data.me.role) + '） · 摄像头 ' + data.cameras.length + ' 路 · 可见区域 ' + data.zones.length + ' 个' + (data.detector.configured ? ' · AI 检测：' + esc(data.detector.engine || data.detector.kind) : ' · AI 检测未配置');
    const alarm = data.device && data.device.alarm ? data.device.alarm : { configured: false };
    page.innerHTML = ''
      + '<section class="card center-head"><div class="monitor-head"><div><h1>智能监控中心</h1><p class="sub-text" data-monitor-summary>' + summary + '</p></div>'
      + '<div class="btn-row">'
      + (data.me.manage ? '<button class="btn ghost small" type="button" data-alarm-quick="on"' + (alarm.configured ? '' : ' disabled title="未配置声光报警器"') + '>鸣响报警器</button><button class="btn ghost small" type="button" data-alarm-quick="off"' + (alarm.configured ? '' : ' disabled title="未配置声光报警器"') + '>关闭报警器</button>' : '')
      + '<button class="btn small" type="button" data-monitor-refresh>刷新</button></div></div>'
      + '<div class="monitor-kpis" data-monitor-kpis>' + renderKpis() + '</div>'
      + '<div class="monitor-tabs" role="tablist">' + TABS.map(([key, label]) => '<button type="button" class="monitor-tab' + (state.tab === key ? ' active' : '') + '" role="tab" aria-selected="' + (state.tab === key) + '" data-monitor-tab="' + key + '">' + esc(label) + '</button>').join('') + '</div>'
      + '</section><div class="monitor-body" data-monitor-body></div>';
  }
  function kpi(label, value, key, extra = '') {
    return `<button type="button" class="monitor-kpi ${extra}" data-monitor-kpi="${key}">
      <span class="monitor-kpi-label">${esc(label)}</span><span class="monitor-kpi-value">${esc(value)}</span>
      ${window.Workspace.icon('arrow')}</button>`;
  }
  function renderKpis() {
    const s = state.data.stats;
    return kpi('今日新增事件', s.todayNew, 'today')
      + kpi('待确认告警', s.pendingConfirm, 'pending', s.pendingConfirm ? 'warn' : '')
      + kpi('未闭环事件', s.openTotal, 'open', s.openTotal ? 'warn' : '')
      + kpi('整改中', s.rectifying, 'rectifying')
      + kpi('整改逾期', s.overdue, 'overdue', s.overdue ? 'danger' : '')
      + kpi('摄像头在线', s.onlineCameras + ' / ' + s.totalCameras, 'cameras')
      + kpi('环境告警', s.sensorAlerts, 'sensor', s.sensorAlerts ? 'danger' : '');
  }
  function renderTabs() {
    page.querySelectorAll('[data-monitor-tab]').forEach((button) => {
      const active = button.getAttribute('data-monitor-tab') === state.tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
  }
  function renderBody() {
    const body = page.querySelector('[data-monitor-body]');
    if (!body) return;
    const html = state.tab === 'live' ? liveHtml()
      : state.tab === 'records' ? recordsHtml()
      : state.tab === 'events' ? eventsHtml()
      : state.tab === 'env' ? envHtml()
      : state.tab === 'patrol' ? patrolHtml()
      : state.tab === 'space' ? spaceHtml()
      : queryHtml();
    body.innerHTML = html;
    postRender(body);
  }
  function postRender(body) {
    body.querySelectorAll('[data-bar-width]').forEach((el) => { el.style.width = Math.max(0, Math.min(100, Number(el.dataset.barWidth) || 0)) + '%'; });
    body.querySelectorAll('[data-bar-height]').forEach((el) => { el.style.height = Math.max(2, Math.min(100, Number(el.dataset.barHeight) || 0)) + '%'; });
    body.querySelectorAll('[data-mask-src]').forEach((layer) => {
      const masks = JSON.parse(layer.dataset.maskSrc || '[]');
      const parent = layer.parentElement;
      if (!parent) return;
      for (const mask of masks) {
        const div = document.createElement('span');
        div.className = 'monitor-mask-block';
        div.style.left = (mask.x * 100) + '%'; div.style.top = (mask.y * 100) + '%';
        div.style.width = (mask.w * 100) + '%'; div.style.height = (mask.h * 100) + '%';
        layer.append(div);
      }
    });
    if (state.tab === 'live') for (const cameraId of state.liveStreams.keys()) bindStream(cameraId);
    if (state.tab === 'records' && state.playerId) {
      const player = body.querySelector('[data-rec-player]');
      if (player && !player.getAttribute('src')) { player.setAttribute('src', '/api/monitor/media/recording/' + encodeURIComponent(state.playerId)); }
    }
  }

  // ---------- 实时监控 ----------
  function tileHtml(camera) {
    const zone = findZone(camera.zoneId);
    const masks = JSON.stringify(camera.privacyMasks || []);
    const hasStream = state.liveStreams.has(camera.id);
    const recording = state.recorder && state.recorder.cameraId === camera.id;
    const focused = state.focusCamera === camera.id;
    const videoHtml = camera.protocol === 'browser'
      ? '<video class="monitor-video" data-cam-video muted autoplay playsinline></video>'
      : (camera.previewUrl
        ? '<video class="monitor-video" data-cam-remote controls muted playsinline src="' + esc(camera.previewUrl) + '"></video>'
        : '<div class="monitor-remote-placeholder" data-remote-placeholder>网络摄像头（' + esc(protoLabel(camera.protocol)) + '）需经 MediaMTX / ZLMediaKit 网关转 WebRTC/HLS 后填写预览地址方可在浏览器播放；录像/事件可通过检测服务令牌上报。</div>');
    return '<article class="monitor-tile' + (focused ? ' focused' : '') + '" data-camera-tile data-camera-id="' + esc(camera.id) + '">'
      + '<div class="monitor-tile-head"><strong>' + esc(camera.name) + '</strong><span class="badge ' + statusClass(camera.status) + '" data-cam-status>' + (camera.status === 'online' ? '在线' : '离线') + '</span>'
      + '<span class="sub-text">' + esc(zone ? zone.name : '') + ' · ' + esc(protoLabel(camera.protocol)) + ' · ' + esc((state.data.options.recordModes[camera.recordMode] || camera.recordMode)) + '</span></div>'
      + '<div class="monitor-video-wrap">' + videoHtml
      + '<div class="monitor-mask-layer" data-mask-src="' + escapeAttr(masks) + '"></div>'
      + '<div class="monitor-rec-dot' + (recording ? ' on' : '') + '" aria-hidden="true"></div>'
      + '</div>'
      + '<div class="btn-row monitor-tile-actions">'
      + (camera.protocol === 'browser'
        ? '<button class="btn small' + (hasStream ? ' ghost' : '') + '" type="button" data-cam-preview' + (camera.caps.live ? '' : ' disabled') + '>' + (hasStream ? '停止预览' : '开启实时预览') + '</button>'
          + '<button class="btn small ghost" type="button" data-cam-detect' + (camera.caps.live ? '' : ' disabled') + '>抓拍 AI 检测</button>'
          + '<button class="btn small' + (recording ? ' danger' : '') + '" type="button" data-cam-record' + (camera.caps.live && (hasStream || recording) ? '' : ' disabled') + '>' + (recording ? '停止录像' : '开始录像') + '</button>'
        : '')
      + (state.data.me.manage ? '<button class="btn small ghost" type="button" data-cam-report>上报事件</button><button class="btn small ghost" type="button" data-cam-edit>编辑</button>' : '')
      + '</div>'
      + '<p class="sub-text" data-cam-state>' + esc(state.tileMessages.get(camera.id) || (recording ? '● 录像中（加密分片上传）…' : hasStream ? '实时预览中（环境音频采集已关闭）' : (camera.caps.live ? '点击「开启实时预览」' : '无该区域实时查看授权'))) + '</p>'
      + (camera.notice ? '<p class="sub-text monitor-notice">' + esc(camera.notice) + '</p>' : '')
      + '</article>';
  }
  function liveHtml() {
    const data = state.data;
    const cams = data.cameras;
    const perPage = state.layout;
    const pages = Math.max(1, Math.ceil(cams.length / perPage));
    const current = Math.min(state.cameraPage, pages - 1);
    const slice = cams.slice(current * perPage, current * perPage + perPage);
    const toolbar = '<div class="monitor-toolbar"><div class="btn-row" role="group" aria-label="分屏布局">'
      + [1, 2, 4, 9].map((n) => '<button type="button" class="btn small' + (state.layout === n ? ' primary' : ' ghost') + '" data-layout="' + n + '">' + n + ' 分屏</button>').join('')
      + (pages > 1 ? '<button class="btn small ghost" type="button" data-cam-page="-1">上一组</button><button class="btn small ghost" type="button" data-cam-page="1">下一组</button><span class="sub-text" data-cam-page-info>第 ' + (current + 1) + ' / ' + pages + ' 组</span>' : '')
      + '</div>'
      + (state.data.me.manage ? '<details class="monitor-details" data-camera-create><summary>接入摄像头</summary>' + cameraFormHtml() + '</details>' : '')
      + '</div>';
    const grid = cams.length
      ? '<div class="monitor-grid monitor-grid-' + state.layout + '" data-monitor-grid>' + slice.map(tileHtml).join('') + '</div>'
      : '<div class="monitor-empty" data-cameras-empty><h3>尚未接入摄像头</h3><p class="sub-text">' + (state.data.me.manage ? '在「接入摄像头」中新增：浏览器摄像头可在本页直接实时预览与录像；RTSP/ONVIF/GB28181 网络摄像头需配置网关预览地址（preview_url）或由外部服务通过令牌上报事件。' : '请联系管理员或设备助手接入摄像头并授予区域查看权限。') + '</p></div>';
    return toolbar + grid + '<p class="sub-text monitor-hint">默认关闭环境音频采集；隐私遮挡区域在抓拍上传前由画布涂黑，实时预览上以黑色遮罩显示（本地浏览器录制原始视频流，未做服务端像素级遮挡）。</p>';
  }
  function cameraFormHtml() {
    const zones = state.data.zones;
    const opts = state.data.options;
    return '<form class="monitor-form" data-camera-form data-camera-form-zone="0">'
      + '<input type="hidden" name="id" id="mon-cam-id">'
      + '<div class="monitor-form-grid">'
      + '<label>摄像头名称<input class="input" id="mon-cam-name" maxlength="60" placeholder="如：机房入口" required></label>'
      + '<label>所在区域<select class="input" id="mon-cam-zone">' + zones.map((zone) => '<option value="' + esc(zone.id) + '">' + esc(zone.name) + '</option>').join('') + '</select></label>'
      + '<label>接入协议<select class="input" id="mon-cam-protocol">' + Object.entries(opts.protocols).map(([key, label]) => '<option value="' + esc(key) + '">' + esc(label) + '</option>').join('') + '</select></label>'
      + '<label>视频流地址（RTSP/ONVIF/GB28181，可选）<input class="input" id="mon-cam-stream" maxlength="500" placeholder="rtsp://…（仅展示与网关配置）"></label>'
      + '<label>浏览器预览地址（网关转出 HLS/WebRTC，可选）<input class="input" id="mon-cam-preview" maxlength="500" placeholder="https://…"></label>'
      + '<label>录像模式<select class="input" id="mon-cam-record-mode">' + Object.entries(opts.recordModes).map(([key, label]) => '<option value="' + esc(key) + '">' + esc(label) + '</option>').join('') + '</select></label>'
      + '<label>定时录像开始<input class="input" id="mon-cam-record-start" placeholder="HH:MM"></label>'
      + '<label>定时录像结束<input class="input" id="mon-cam-record-end" placeholder="HH:MM"></label>'
      + '<label>保存天数（0=沿用区域）<input class="input" id="mon-cam-retention" type="number" min="0" max="3650" value="0"></label>'
      + '<label>隐私遮挡（JSON 矩形，0–1）<input class="input" id="mon-cam-masks" placeholder=\'[{"x":0.05,"y":0.6,"w":0.2,"h":0.3}]\'></label>'
      + '</div>'
      + '<label class="monitor-wide">监控告知<textarea class="input" id="mon-cam-notice" rows="2" maxlength="300" placeholder="默认沿用区域告知说明"></textarea></label>'
      + '<div class="btn-row"><button class="btn primary small" type="submit" id="mon-camera-save">保存摄像头</button><button class="btn ghost small" type="reset">清空</button></div>'
      + '</form>';
  }

  // ---------- 录像回放 ----------
  function recordsHtml() {
    const rows = state.recordings;
    const player = state.playerId ? '<div class="card monitor-player-box" data-rec-player-box><div class="spread"><strong>录像回放</strong><button class="btn ghost small" type="button" data-rec-close>关闭</button></div><video class="monitor-player" data-rec-player controls playsinline></video></div>' : '';
    const table = rows.length
      ? '<table class="monitor-table" data-records-table><thead><tr><th>开始时间</th><th>摄像头 / 区域</th><th>类型</th><th>时长</th><th>大小</th><th>状态</th><th>操作</th></tr></thead><tbody>'
        + rows.map((rec) => '<tr data-recording-row data-rec-id="' + esc(rec.id) + '">'
          + '<td>' + esc(fmt(rec.startedAt)) + '</td><td>' + esc(rec.cameraName) + '<span class="sub-text"> · ' + esc(rec.zoneName) + '</span></td>'
          + '<td>' + esc(rec.kindLabel) + (rec.eventId ? ' <span class="badge warn">关联事件</span>' : '') + '</td>'
          + '<td>' + esc(OM.formatTime(rec.durationMs)) + '</td><td>' + esc(OM.formatBytes(rec.size)) + '</td>'
          + '<td><span class="badge ' + (rec.status === 'ready' ? 'pass' : 'warn') + '">' + (rec.status === 'ready' ? '已保存' : '录制中') + '</span></td>'
          + '<td class="monitor-actions">'
          + (rec.status === 'ready' && rec.canPlay ? '<button class="btn small" type="button" data-rec-play="' + esc(rec.id) + '">播放</button>' : '')
          + (rec.status === 'ready' && rec.canDownload ? '<a class="btn small ghost" data-rec-download href="/api/monitor/media/recording/' + encodeURIComponent(rec.id) + '?download=1">下载</a>' : '')
          + (rec.status === 'ready' && !rec.canPlay && !rec.canDownload ? '<span class="sub-text">无回放/下载授权</span>' : '')
          + (state.data.me.manage && rec.status !== 'recording' ? '<button class="btn small ghost" type="button" data-rec-delete="' + esc(rec.id) + '">删除</button>' : '')
          + '</td></tr>').join('')
        + '</tbody></table>'
      : '<div class="empty">暂无录像。在「实时监控」开启预览后点击「开始录像」即可录制。</div>';
    return '<div class="monitor-toolbar"><p class="sub-text">录像经 AES-256-GCM 加密存储；播放/下载分别校验区域授权并记审计，支持 Range 拖动。事件发生时段内的录像自动标记为「事件录像」。</p><button class="btn small" type="button" data-records-refresh>刷新</button></div>'
      + player + table;
  }

  // ---------- 告警事件 ----------
  function eventsHtml() {
    const data = state.data;
    const statuses = [['open','未闭环'], ['today','今日新增'], ['rectifying','整改中'], ['overdue','整改逾期'],
      ...data.options.statuses.map(status => [status, status])];
    const filters = statuses.map(([value, label]) => `<option value="${esc(value)}"${state.eventFilter.status === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
    const typeOpts = data.options.types.map((t) => '<option value="' + esc(t) + '"' + (state.eventFilter.type === t ? ' selected' : '') + '>' + esc(t) + '</option>').join('');
    const filterBar = '<div class="monitor-toolbar"><div class="btn-row">'
      + '<select class="input monitor-inline" data-event-filter-status aria-label="按状态筛选"><option value="">全部状态</option>' + filters + '</select>'
      + '<select class="input monitor-inline" data-event-filter-type aria-label="按类型筛选"><option value="">全部类型</option>' + typeOpts + '</select>'
      + '<button class="btn small" type="button" data-events-refresh>刷新</button></div>'
      + (data.me.manage ? '<details class="monitor-details" data-event-create><summary>人工上报事件</summary>'
        + '<form class="monitor-form" data-event-form><div class="monitor-form-grid">'
        + '<label>摄像头<select class="input" id="mon-event-camera"><option value="">（按区域上报）</option>' + data.cameras.map((cam) => '<option value="' + esc(cam.id) + '">' + esc(cam.name) + '（' + esc(cam.zoneName) + '）</option>').join('') + '</select></label>'
        + '<label>区域<select class="input" id="mon-event-zone"><option value="">（跟随摄像头）</option>' + data.zones.map((zone) => '<option value="' + esc(zone.id) + '">' + esc(zone.name) + '</option>').join('') + '</select></label>'
        + '<label>事件类型<select class="input" id="mon-event-type">' + data.options.types.map((t) => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('') + '</select></label>'
        + '<label>等级<select class="input" id="mon-event-level">' + data.options.levels.map((l) => '<option value="' + esc(l) + '"' + (l === '一般' ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></label>'
        + '<label class="monitor-wide">标题<input class="input" id="mon-event-title" maxlength="160" placeholder="如：消防通道被物品占用"></label>'
        + '<label class="monitor-wide">说明<input class="input" id="mon-event-description" maxlength="800" placeholder="现场情况描述"></label>'
        + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-event-create-submit">提交事件</button></div></form></details>' : '')
      + '</div>';
    const detail = state.eventDetail ? eventDetailHtml(state.eventDetail) : '';
    const list = state.events.length
      ? '<div class="monitor-event-list">' + state.events.map((ev) => '<article class="monitor-event-card' + (state.eventDetail && state.eventDetail.id === ev.id ? ' selected' : '') + '" data-event-item data-event-id="' + esc(ev.id) + '" data-event-type="' + esc(ev.type) + '" data-event-level="' + esc(ev.level) + '" data-event-status="' + esc(ev.status) + '">'
        + '<div class="monitor-event-top"><span class="badge ' + levelClass(ev.level) + '">' + esc(ev.level) + '</span><strong>' + esc(ev.title) + '</strong><span class="badge ' + statusClass(ev.status) + '" data-event-status-badge>' + esc(ev.status) + '</span></div>'
        + '<div class="sub-text">' + esc(ev.type) + ' · ' + esc(fmt(ev.occurredAt)) + (ev.zoneName ? ' · ' + esc(ev.zoneName) : '') + (ev.cameraName ? ' · ' + esc(ev.cameraName) : '') + (ev.confidence ? ' · 置信度 ' + Math.round(ev.confidence * 100) + '%' : '') + (ev.rectification ? ' · 责任人 ' + esc(ev.rectification.assignee) + ' · 截止 ' + esc(ev.rectification.due) : '') + '</div>'
        + '<div class="btn-row"><button class="btn small ghost" type="button" data-event-open="' + esc(ev.id) + '">查看详情与处置</button></div>'
        + '</article>').join('') + '</div>'
      : '<div class="empty">当前筛选条件下没有事件。</div>';
    return filterBar + detail + list;
  }
  function eventDetailHtml(ev) {
    const p = ev.permissions || {};
    const rect = ev.rectification;
    const snapshot = ev.hasSnapshot && p.canViewSnapshot
      ? '<figure class="monitor-snapshot"><img data-event-snapshot alt="事件抓拍" src="/api/monitor/media/snapshot/' + encodeURIComponent(ev.id) + '"><div class="monitor-mask-layer" data-mask-src="' + escapeAttr(JSON.stringify(ev.privacyMasks || [])) + '"></div></figure>'
      : (ev.hasSnapshot ? '<p class="sub-text">无该区域抓拍查看授权</p>' : '');
    const clip = ev.clip
      ? (ev.clip.canPlay
        ? '<div class="monitor-clip"><strong class="sub-text">事件录像片段</strong><video class="monitor-player" controls playsinline src="/api/monitor/media/recording/' + encodeURIComponent(ev.clip.id) + '"></video>' + (ev.clip.canDownload ? '<a class="btn small ghost" href="/api/monitor/media/recording/' + encodeURIComponent(ev.clip.id) + '?download=1" data-event-clip-download>下载片段</a>' : '') + '</div>'
        : '<p class="sub-text">关联录像片段（无回放授权）</p>')
      : '';
    const standards = ev.standards && ev.standards.length
      ? '<div class="monitor-standards"><h4>关联企业安全制度</h4><ul>' + ev.standards.map((s) => '<li data-standard-hit><strong>' + esc(s.title) + '</strong>：' + esc(s.snippet) + ' <span class="sub-text">（命中：' + esc((s.matched || []).join('、')) + '）</span></li>').join('') + '</ul></div>'
      : '<p class="sub-text">制度库中暂无匹配条目（在审查工作台发布安全管理制度后自动关联）。</p>';
    let rectBlock = '';
    if (rect) {
      rectBlock = '<div class="monitor-rect" data-event-rectification><h4>整改任务</h4>'
        + '<p class="sub-text">责任人：' + esc(rect.assignee) + ' · 截止：' + esc(rect.due) + ' · 状态：<strong data-rect-status>' + esc(rect.status) + '</strong> · 已提醒 ' + esc(rect.remindCount) + ' 次</p>'
        + (rect.note ? '<p class="sub-text">整改说明：' + esc(rect.note) + '</p>' : '')
        + (rect.recheckNote ? '<p class="sub-text">复查意见：' + esc(rect.recheckNote) + '（' + esc(rect.recheckBy) + ' · ' + esc(fmt(rect.recheckAt)) + '）</p>' : '')
        + '</div>';
    }
    let actions = '';
    if (p.canConfirm) actions += '<button class="btn primary small" type="button" data-event-confirm>确认风险</button>';
    if (p.canIgnore) actions += '<button class="btn ghost small" type="button" data-event-ignore>标记误报忽略</button>';
    if (p.canAssign) {
      const tomorrow = new Date(Date.now() + 8 * 3600 * 1000 + 86400 * 1000).toISOString().slice(0, 10);
      actions += '<form class="monitor-form monitor-assign-form" data-assign-form><div class="monitor-form-grid">'
        + '<label>整改责任人<select class="input" id="mon-assign-assignee">' + state.data.assignees.map((u) => '<option value="' + esc(u.username) + '">' + esc(u.displayName) + '（' + esc(u.role) + '）</option>').join('') + '</select></label>'
        + '<label>截止日期<input class="input" id="mon-assign-due" type="date" value="' + tomorrow + '"></label>'
        + '<label class="monitor-wide">整改要求<input class="input" id="mon-assign-note" maxlength="300" placeholder="如：立即清理消防通道并拍照回复"></label>'
        + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-event-assign-submit">分派整改任务</button></div></form>';
    }
    if (p.canSubmit) actions += '<div class="monitor-form"><label>整改说明<textarea class="input" id="mon-rectify-note" rows="2" maxlength="500" placeholder="说明整改完成情况"></textarea></label><div class="btn-row"><button class="btn primary small" type="button" data-rectify-submit>提交整改</button></div></div>';
    if (p.canRecheck) actions += '<div class="monitor-form"><label>复查意见<textarea class="input" id="mon-recheck-note" rows="2" maxlength="500" placeholder="复查结果说明"></textarea></label><div class="btn-row"><button class="btn primary small" type="button" data-recheck-pass>复查通过并闭环</button><button class="btn danger small" type="button" data-recheck-fail>退回整改</button></div></div>';
    const logs = (ev.logs || []).map((log) => '<li>' + esc(fmt(log.created)) + ' · <strong>' + esc(log.actor || 'system') + '</strong> ' + esc(log.action) + (log.note ? '：' + esc(log.note) : '') + '</li>').join('');
    const notices = (ev.notices || []).map((n) => '<li>' + esc(fmt(n.created)) + ' · ' + esc(({ web: '网页', push: '手机推送', email: '邮件', alarm: '声光报警器' })[n.kind] || n.kind) + ' → ' + esc(n.target || '—') + ' · ' + (n.ok ? '成功' : '未成功') + (n.message ? '（' + esc(n.message) + '）' : '') + '</li>').join('');
    return '<section class="card monitor-detail" data-event-detail data-event-detail-id="' + esc(ev.id) + '">'
      + '<div class="spread"><h3><span class="badge ' + levelClass(ev.level) + '">' + esc(ev.level) + '</span> ' + esc(ev.title) + '</h3>'
      + (p.canDownload && ev.hasSnapshot ? '<a class="btn small ghost" href="/api/monitor/media/snapshot/' + encodeURIComponent(ev.id) + '?download=1" data-event-snapshot-download>下载抓拍</a>' : '') + '</div>'
      + '<p class="sub-text">' + esc(ev.type) + ' · <strong data-detail-status>' + esc(ev.status) + '</strong> · ' + esc(fmt(ev.occurredAt)) + (ev.zoneName ? ' · ' + esc(ev.zoneName) : '') + (ev.cameraName ? ' · ' + esc(ev.cameraName) : '') + ' · 来源 ' + esc(ev.source) + (ev.confidence ? ' · 置信度 ' + Math.round(ev.confidence * 100) + '%' : '') + '</p>'
      + (ev.description ? '<p>' + esc(ev.description) + '</p>' : '')
      + snapshot + clip + standards + rectBlock
      + '<div class="monitor-actions-box" data-event-actions>' + actions + '</div>'
      + (logs ? '<div><h4>事件时间线</h4><ul class="monitor-logs">' + logs + '</ul></div>' : '')
      + (notices ? '<div><h4>通知记录</h4><ul class="monitor-logs">' + notices + '</ul></div>' : '')
      + '<div class="btn-row"><button class="btn ghost small" type="button" data-event-close>收起详情</button></div>'
      + '</section>';
  }

  // ---------- 设备与环境 ----------
  function envHtml() {
    const data = state.data;
    const manage = data.me.manage;
    const admin = data.me.admin;
    const det = data.detector;
    const alarm = data.device && data.device.alarm ? data.device.alarm : {};
    const media = data.mediaStatus || { mediaCount: 0, mediaBytes: 0, chunkBytes: 0 };
    const used = Number(media.mediaBytes || 0) + Number(media.chunkBytes || 0);
    const status = '<div class="monitor-env-status">'
      + '<div class="card"><h4>AI 异常检测</h4><p>' + (det.configured ? '已配置：<strong>' + esc(det.engine || det.kind) + '</strong> · 置信度阈值 ' + esc(det.threshold) : '未配置（设置 SAFE_OFFICE_MONITOR_DETECTOR_URL 或 SAFE_OFFICE_MONITOR_DETECTOR_CMD）') + '</p><p class="sub-text">检测类型：烟火 / 烟雾 / 区域入侵 / 通道堵塞 / 异常滞留；结果需人工确认。</p></div>'
      + '<div class="card"><h4>WS63 声光报警器</h4><p>' + (alarm.configured ? '已配置：<strong>' + esc(alarm.device) + ' @ ' + esc(alarm.port) + ' · IO' + esc(alarm.pin) + '</strong> · 当前' + (data.settings.alarmOn ? '开启' : '关闭') : '未配置（设置 SAFE_OFFICE_MONITOR_ALARM_PORT / _ALARM_DEVICE / _ALARM_PIN）') + '</p>'
      + (manage ? '<div class="btn-row"><button class="btn small" type="button" data-alarm-on' + (alarm.configured ? '' : ' disabled') + '>测试开启</button><button class="btn small ghost" type="button" data-alarm-off' + (alarm.configured ? '' : ' disabled') + '>测试关闭</button></div>' : '') + '</p></div>'
      + '<div class="card"><h4>录像存储</h4><p>已用 <strong>' + esc(OM.formatBytes(used)) + '</strong> / 上限 ' + esc(data.storageLimitMb) + ' MB · 媒体 ' + esc(media.mediaCount || 0) + ' 个' + (media.encrypted ? ' · AES-256-GCM 加密' : '') + '</p>'
      + (admin ? '<button class="btn small ghost" type="button" data-purge-expired>清理到期记录</button>' : '') + '<p class="sub-text">告警邮件通知：' + (data.emailConfigured ? '已配置' : '未配置（SAFE_OFFICE_MONITOR_ALERT_EMAILS + SMTP）') + '</p></div>'
      + '</div>';

    const zoneRows = data.zones.map((zone) => '<tr data-zone-row data-zone-id="' + esc(zone.id) + '"><td>' + esc(zone.name) + '</td><td>' + esc(zone.kind) + '</td><td>' + esc(zone.level) + '</td><td>' + esc(zone.sceneZone || '—') + '</td><td>' + esc(zone.retentionDays) + ' 天</td><td class="sub-text">' + esc(zone.notice) + '</td><td>' + (admin ? '<button class="btn small ghost" type="button" data-zone-delete="' + esc(zone.id) + '">删除</button>' : '') + '</td></tr>').join('');
    const zonesSection = '<section class="monitor-section"><h3>监控区域（按区域授权与告知）</h3>'
      + (zoneRows ? '<table class="monitor-table"><thead><tr><th>区域</th><th>类型</th><th>密级</th><th>三维场景映射</th><th>保存期限</th><th>监控告知</th><th></th></tr></thead><tbody>' + zoneRows + '</tbody></table>' : '<div class="empty">暂无监控区域。</div>')
      + (admin ? '<details class="monitor-details" data-zone-create><summary>新建监控区域</summary><form class="monitor-form" data-zone-form><div class="monitor-form-grid">'
        + '<label>区域名称<input class="input" id="mon-zone-name" maxlength="60" placeholder="如：机房" required></label>'
        + '<label>区域类型<select class="input" id="mon-zone-kind">' + data.options.zoneKinds.map((k) => '<option value="' + esc(k) + '">' + esc(k) + '</option>').join('') + '</select></label>'
        + '<label>密级<select class="input" id="mon-zone-level">' + data.options.zoneLevels.map((l) => '<option value="' + esc(l) + '"' + (l === '内部' ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></label>'
        + '<label>映射三维场景区域<select class="input" id="mon-zone-scene"><option value="">（不映射）</option>' + data.options.sceneZones.map((z) => '<option value="' + esc(z) + '">' + esc(z) + '</option>').join('') + '</select></label>'
        + '<label>保存期限（天）<input class="input" id="mon-zone-retention" type="number" min="1" max="3650" value="30"></label>'
        + '<label class="monitor-wide">监控告知说明<input class="input" id="mon-zone-notice" maxlength="300" placeholder="本区域已安装视频监控，请注意行为规范"></label>'
        + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-zone-save">保存区域</button></div></form></details>' : '')
      + '</section>';

    const grantsSection = admin ? '<section class="monitor-section"><h3>区域授权（实时查看 / 历史回放 / 录像下载 分别授权）</h3>'
      + (data.grants.length ? '<table class="monitor-table"><thead><tr><th>区域</th><th>对象</th><th>实时查看</th><th>历史回放</th><th>录像下载</th><th></th></tr></thead><tbody>'
        + data.grants.map((g) => '<tr data-grant-row><td>' + esc(g.zoneName) + '</td><td>' + esc(g.subjectName || g.subject) + '（' + (g.subjectType === 'user' ? '用户' : '角色') + '）</td><td>' + (g.live ? '✓' : '—') + '</td><td>' + (g.playback ? '✓' : '—') + '</td><td>' + (g.download ? '✓' : '—') + '</td><td><button class="btn small ghost" type="button" data-grant-revoke="' + esc(g.zoneId) + '" data-grant-type="' + esc(g.subjectType) + '" data-grant-subject="' + esc(g.subject) + '">撤销</button></td></tr>').join('')
        + '</tbody></table>' : '<p class="sub-text">暂无显式授权。管理员/审计员默认具备全部区域的查看、回放与下载；设备助手默认仅实时查看；员工/实习生需按区域授权。</p>')
      + '<form class="monitor-form" data-grant-form><div class="monitor-form-grid">'
      + '<label>区域<select class="input" id="mon-grant-zone">' + data.zones.map((zone) => '<option value="' + esc(zone.id) + '">' + esc(zone.name) + '</option>').join('') + '</select></label>'
      + '<label>对象类型<select class="input" id="mon-grant-type-select"><option value="user">用户</option><option value="role">角色</option></select></label>'
      + '<label>用户/角色<input class="input" id="mon-grant-subject" maxlength="60" placeholder="用户名或角色名（如 alice / 员工）"></label>'
      + '<label class="monitor-check"><input type="checkbox" id="mon-grant-live" checked> 实时查看</label>'
      + '<label class="monitor-check"><input type="checkbox" id="mon-grant-playback"> 历史回放</label>'
      + '<label class="monitor-check"><input type="checkbox" id="mon-grant-download"> 录像下载</label>'
      + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-grant-save">授予/更新授权</button></div></form></section>' : '';

    const sensorRows = data.sensors.map((sensor) => '<tr data-sensor-row data-sensor-id="' + esc(sensor.id) + '"><td><strong>' + esc(sensor.name) + '</strong><div class="sub-text">' + esc(sensor.zoneName) + ' · ' + esc(sensor.type) + '</div></td>'
      + '<td data-sensor-value>' + (sensor.value === null ? '—' : esc(sensor.value) + ' ' + esc(sensor.unit)) + '</td><td><span class="badge ' + (sensor.status === '告警' ? 'danger' : 'pass') + '" data-sensor-status>' + esc(sensor.status) + '</span></td>'
      + '<td>' + (sensor.min === null ? '—' : esc(sensor.min)) + ' – ' + (sensor.max === null ? '—' : esc(sensor.max)) + ' ' + esc(sensor.unit) + '</td>'
      + '<td class="sub-text">' + esc(sensor.lastSeen ? fmt(sensor.lastSeen) : '暂无上报') + '</td>'
      + '<td class="monitor-actions">' + (manage ? '<input class="input monitor-inline" data-sensor-input="' + esc(sensor.id) + '" placeholder="模拟读数" inputmode="decimal"><button class="btn small ghost" type="button" data-sensor-simulate="' + esc(sensor.id) + '" data-sensor-token="' + esc(sensor.token) + '">演示上报</button><button class="btn small ghost" type="button" data-sensor-delete="' + esc(sensor.id) + '">删除</button>' : '') + '</td></tr>'
      + (manage ? '<tr class="monitor-token-row"><td colspan="6" class="sub-text">令牌上报：<code>POST /api/monitor/ingest</code> JSON <code>{"token":"' + esc(sensor.token) + '","kind":"sensor","value":38}</code></td></tr>' : '')).join('');
    const sensorSection = '<section class="monitor-section"><h3>环境传感器（温湿度 / 烟雾 / 水浸 / 空气质量）</h3>'
      + (sensorRows ? '<table class="monitor-table"><thead><tr><th>传感器</th><th>最新读数</th><th>状态</th><th>阈值</th><th>最近上报</th><th>操作</th></tr></thead><tbody>' + sensorRows + '</tbody></table>' : '<p class="sub-text">暂无传感器。传感器通过设备令牌上报读数，超阈值自动生成「环境异常」告警。</p>')
      + (manage ? '<details class="monitor-details" data-sensor-create><summary>新增传感器</summary><form class="monitor-form" data-sensor-form><div class="monitor-form-grid">'
        + '<label>名称<input class="input" id="mon-sensor-name" maxlength="60" placeholder="如：机房温度" required></label>'
        + '<label>区域<select class="input" id="mon-sensor-zone">' + data.zones.map((zone) => '<option value="' + esc(zone.id) + '">' + esc(zone.name) + '</option>').join('') + '</select></label>'
        + '<label>类型<select class="input" id="mon-sensor-type">' + data.options.sensorTypes.map((t) => '<option value="' + esc(t.name) + '">' + esc(t.name) + '（默认 ' + esc(t.min) + '–' + esc(t.max) + ' ' + esc(t.unit) + '）</option>').join('') + '</select></label>'
        + '<label>阈值下限（可选）<input class="input" id="mon-sensor-min" inputmode="decimal"></label>'
        + '<label>阈值上限（可选）<input class="input" id="mon-sensor-max" inputmode="decimal"></label>'
        + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-sensor-save">保存传感器</button></div></form></details>' : '')
      + '</section>';

    const doorRows = data.doors.map((door) => '<tr data-door-row data-door-id="' + esc(door.id) + '"><td><strong>' + esc(door.name) + '</strong><div class="sub-text">' + esc(door.zoneName) + '</div></td>'
      + '<td><span class="badge ' + (door.status === '关闭' ? 'pass' : 'danger') + '" data-door-status>' + esc(door.status) + '</span></td>'
      + '<td class="sub-text">' + esc(door.lastActivity ? fmt(door.lastActivity) : '—') + '</td>'
      + '<td class="monitor-actions">' + (manage ? '<input class="input monitor-inline" data-door-person="' + esc(door.id) + '" placeholder="姓名" maxlength="30"><select class="input monitor-inline" data-door-result="' + esc(door.id) + '"><option value="通过">通过</option><option value="拒绝">拒绝</option></select><button class="btn small ghost" type="button" data-door-simulate="' + esc(door.id) + '">演示通行</button><button class="btn small ghost" type="button" data-door-toggle="' + esc(door.id) + '" data-door-token="' + esc(door.token) + '" data-door-state="' + (door.status === '关闭' ? 'open' : 'closed') + '">' + (door.status === '关闭' ? '模拟开门' : '模拟关门') + '</button><button class="btn small ghost" type="button" data-door-delete="' + esc(door.id) + '">删除</button>' : '') + '</td></tr>'
      + (manage ? '<tr class="monitor-token-row"><td colspan="4" class="sub-text">令牌上报：<code>POST /api/monitor/ingest</code> JSON <code>{"token":"' + esc(door.token) + '","kind":"access","person":"张三","method":"刷卡","result":"通过"}</code>；门磁 <code>{"token":"' + esc(door.token) + '","kind":"door","state":"open"}</code>；授权名单：' + esc(door.authorized.length ? door.authorized.join('、') : '（空=不启用人名白名单）') + '</td></tr>' : '')).join('');
    const accessRows = data.accessLogs.slice(0, 20).map((log) => '<tr data-access-row><td>' + esc(fmt(log.at)) + '</td><td>' + esc(log.doorName) + '</td><td>' + esc(log.person) + '</td><td>' + esc(log.method) + '</td><td><span class="badge ' + (log.result === '通过' ? 'pass' : 'danger') + '">' + esc(log.result) + '</span></td><td class="sub-text">' + esc(log.reason) + '</td></tr>').join('');
    const doorSection = '<section class="monitor-section"><h3>门禁联动（授权通行记录 / 异常开门提醒）</h3>'
      + (doorRows ? '<table class="monitor-table"><thead><tr><th>门禁</th><th>状态</th><th>最近活动</th><th>操作</th></tr></thead><tbody>' + doorRows + '</tbody></table>' : '<p class="sub-text">暂未纳管门禁。通过设备令牌上报通行记录（拒绝/名单外/强制 → 自动生成门禁异常告警）与门磁状态（长时间开启由调度告警）。</p>')
      + (manage ? '<details class="monitor-details" data-door-create><summary>新增门禁</summary><form class="monitor-form" data-door-form><div class="monitor-form-grid">'
        + '<label>名称<input class="input" id="mon-door-name" maxlength="60" placeholder="如：机房门" required></label>'
        + '<label>区域<select class="input" id="mon-door-zone">' + data.zones.map((zone) => '<option value="' + esc(zone.id) + '">' + esc(zone.name) + '</option>').join('') + '</select></label>'
        + '<label class="monitor-wide">授权名单（逗号分隔，可留空）<input class="input" id="mon-door-authorized" placeholder="张三,李四"></label>'
        + '</div><div class="btn-row"><button class="btn primary small" type="submit" id="mon-door-save">保存门禁</button></div></form></details>' : '')
      + (accessRows ? '<h4>最近通行记录</h4><table class="monitor-table"><thead><tr><th>时间</th><th>门禁</th><th>人员</th><th>方式</th><th>结果</th><th>原因</th></tr></thead><tbody>' + accessRows + '</tbody></table>' : '')
      + '</section>';

    const camRows = manage ? data.cameras.map((cam) => '<tr data-cam-manage-row data-cam-id="' + esc(cam.id) + '"><td>' + esc(cam.name) + '</td><td>' + esc(cam.zoneName) + '</td><td>' + esc(protoLabel(cam.protocol)) + '</td><td><span class="badge ' + statusClass(cam.status) + '">' + (cam.status === 'online' ? '在线' : '离线') + '</span></td><td class="sub-text">' + esc(cam.lastSeen ? fmt(cam.lastSeen) : '—') + '</td><td class="sub-text"><code>' + esc(cam.token) + '</code></td><td class="monitor-actions"><button class="btn small ghost" type="button" data-camera-token="' + esc(cam.id) + '">重置令牌</button><button class="btn small ghost" type="button" data-camera-delete="' + esc(cam.id) + '">删除</button></td></tr>').join('') : '';
    const cameraSection = manage ? '<section class="monitor-section"><h3>摄像头与设备上报令牌</h3><table class="monitor-table"><thead><tr><th>名称</th><th>区域</th><th>协议</th><th>状态</th><th>最近心跳</th><th>上报令牌</th><th>操作</th></tr></thead><tbody>' + (camRows || '<tr><td colspan="7" class="sub-text">暂无摄像头</td></tr>') + '</tbody></table><p class="sub-text">摄像头上报：<code>POST /api/monitor/ingest</code> JSON <code>{"token":"&lt;令牌&gt;","kind":"heartbeat"}</code> 或 <code>{"token":"…","kind":"detection","type":"fire","confidence":0.92}</code>（可选 snapshot base64）。</p></section>' : '';

    const roomSection = renderRooms(data.rooms);

    const terminalSection = admin ? '<section class="monitor-section"><h3>监控值守终端（OpenHarmony / 手机浏览器 · 告警确认）</h3>'
      + (data.terminalTokens.length ? '<table class="monitor-table"><thead><tr><th>名称</th><th>状态</th><th>终端链接</th><th>创建</th><th></th></tr></thead><tbody>'
        + data.terminalTokens.map((token) => '<tr data-terminal-row><td>' + esc(token.name) + '</td><td>' + (token.revoked ? '已撤销' : '有效') + '</td><td class="sub-text">' + (token.url ? '<a data-terminal-url href="' + esc(token.url) + '" target="_blank" rel="noopener">' + esc(token.url) + '</a>' : '—') + '</td><td class="sub-text">' + esc(fmt(token.created)) + '</td><td>' + (token.revoked ? '' : '<button class="btn small ghost" type="button" data-terminal-revoke="' + esc(token.id) + '">撤销</button>') + '</td></tr>').join('')
        + '</tbody></table>' : '<p class="sub-text">尚未生成终端令牌。终端页凭令牌查看未闭环告警/设备/传感器状态并确认告警，无需登录会话。</p>')
      + '<form class="monitor-form monitor-inline-form" data-terminal-form><label>终端名称<input class="input monitor-inline" id="mon-terminal-name" maxlength="60" placeholder="如：安保室大屏"></label><button class="btn primary small" type="submit" id="mon-terminal-create">生成终端令牌</button></form></section>' : '';

    return status + zonesSection + grantsSection + sensorSection + doorSection + cameraSection + roomSection + terminalSection;
  }
  function renderRooms(rooms) {
    if (!rooms || !rooms.length) return '<section class="monitor-section"><h3>会议室监控</h3><p class="sub-text">暂无类型为「会议室」的监控区域；新建该类型区域后可关联会议预约与设备状态。会议室预约数据复用会议中心。</p></section>';
    return '<section class="monitor-section"><h3>会议室监控（空闲状态 / 设备运行 / 预约联动）</h3><div class="monitor-rooms">'
      + rooms.map((room) => '<article class="monitor-room" data-room="' + esc(room.name) + '"><div class="spread"><strong>' + esc(room.name) + '</strong><span class="badge ' + (room.inUse ? 'warn' : 'pass') + '">' + esc(room.status) + '</span></div>'
        + '<p class="sub-text">今日会议：' + (room.meetingsToday.length ? room.meetingsToday.map((m) => esc(m.title) + (m.time ? ' ' + esc(m.time) : '') + '（' + esc(m.status) + '）').join('；') : '无预约') + '</p>'
        + '<p class="sub-text">设备：摄像头 ' + room.cameras.online + '/' + room.cameras.total + ' 在线 · 传感器告警 ' + room.sensors.alarm + ' · 门禁开启 ' + room.doors.open + ' · <span class="badge ' + (room.equipmentOk ? 'pass' : 'danger') + '">' + (room.equipmentOk ? '设备正常' : '设备异常') + '</span></p></article>').join('')
      + '</div></section>';
  }

  // ---------- 巡检与分析 ----------
  function patrolHtml() {
    const data = state.data;
    const s = data.stats;
    const maxType = Math.max(1, ...s.byType.map((item) => item.count));
    const maxTrend = Math.max(1, ...s.trend.map((item) => Math.max(item.count, item.closed)));
    const maxLevel = Math.max(1, ...s.byLevel.map((item) => item.count));
    const typeBars = s.byType.length
      ? s.byType.map((item) => '<div class="monitor-bar-row"><span class="monitor-bar-label">' + esc(item.type) + '</span><div class="monitor-bar-track"><div class="monitor-bar-fill" data-bar-width="' + Math.round(item.count / maxType * 100) + '"></div></div><span class="monitor-bar-value">' + item.count + '</span></div>').join('')
      : '<p class="sub-text">暂无事件。</p>';
    const levelBars = s.byLevel.map((item) => '<div class="monitor-bar-row"><span class="monitor-bar-label">' + esc(item.level) + '</span><div class="monitor-bar-track"><div class="monitor-bar-fill level-' + esc(item.level) + '" data-bar-width="' + Math.round(item.count / maxLevel * 100) + '"></div></div><span class="monitor-bar-value">' + item.count + '</span></div>').join('');
    const trendBars = s.trend.map((item) => '<div class="monitor-trend-col"><div class="monitor-trend-bars"><div class="monitor-trend-bar new" title="新增 ' + item.count + '" data-bar-height="' + Math.round(item.count / maxTrend * 100) + '"></div><div class="monitor-trend-bar closed" title="闭环 ' + item.closed + '" data-bar-height="' + Math.round(item.closed / maxTrend * 100) + '"></div></div><span class="sub-text">' + esc(item.date.slice(5)) + '</span><span class="sub-text">' + item.count + '/' + item.closed + '</span></div>').join('');
    const statsSection = '<section class="monitor-section"><div class="spread"><h3>事件分析与风险趋势</h3><div class="btn-row"><button class="btn small ghost" type="button" data-export-events>导出事件 JSON</button><button class="btn small ghost" type="button" data-export-rectifications>导出未闭环清单</button></div></div>'
      + '<div class="monitor-analysis-grid">'
      + '<div class="card"><h4>按类型分布</h4>' + typeBars + '</div>'
      + '<div class="card"><h4>未闭环事件等级</h4>' + levelBars + '</div>'
      + '<div class="card"><h4>近 7 天趋势（新增 / 闭环）</h4><div class="monitor-trend">' + trendBars + '</div></div>'
      + '<div class="card"><h4>处置指标</h4><p>平均闭环时长：<strong>' + esc(s.avgResolveHours || 0) + ' 小时</strong></p><p>今日闭环：<strong>' + esc(s.closedToday) + '</strong></p><p>摄像头在线：<strong>' + esc(s.onlineCameras) + ' / ' + esc(s.totalCameras) + '</strong></p><p>传感器告警：<strong>' + esc(s.sensorAlerts) + '</strong> · 门禁未关：<strong>' + esc(s.openDoors) + '</strong></p></div>'
      + '</div></section>';
    const patrolRows = data.patrols.map((patrol) => '<tr data-patrol-row data-patrol-id="' + esc(patrol.id) + '"><td><strong>' + esc(patrol.name) + '</strong><div class="sub-text">' + esc(patrol.timeOfDay) + ' 每日 · ' + (patrol.zoneIds.length ? '区域 ' + patrol.zoneIds.length + ' 个' : '全部区域') + '</div></td>'
      + '<td>' + esc(patrol.lastRunDay || '未执行') + '</td><td><span class="badge ' + (patrol.enabled ? 'pass' : 'muted') + '">' + (patrol.enabled ? '启用' : '停用') + '</span></td>'
      + '<td class="monitor-actions">' + (data.me.manage ? '<button class="btn small" type="button" data-patrol-run="' + esc(patrol.id) + '">立即巡检</button><button class="btn small ghost" type="button" data-patrol-delete="' + esc(patrol.id) + '">删除</button>' : '') + '</td></tr>').join('');
    const zoneChecks = data.zones.map((zone) => '<label class="monitor-check"><input type="checkbox" data-patrol-zone value="' + esc(zone.id) + '"> ' + esc(zone.name) + '</label>').join('');
    const patrolSection = '<section class="monitor-section"><h3>智能巡检（定时检查设备及重点区域）</h3>'
      + (patrolRows ? '<table class="monitor-table"><thead><tr><th>计划</th><th>最近执行</th><th>状态</th><th>操作</th></tr></thead><tbody>' + patrolRows + '</tbody></table>' : '<p class="sub-text">暂无巡检计划。巡检会检查所选区域（不选=全部区域）的摄像头在线、传感器告警、门禁状态与未闭环事件。</p>')
      + (data.me.manage ? '<details class="monitor-details" data-patrol-create><summary>新建巡检计划</summary><form class="monitor-form" data-patrol-form><div class="monitor-form-grid">'
        + '<label>计划名称<input class="input" id="mon-patrol-name" maxlength="60" placeholder="如：每日安全巡检" required></label>'
        + '<label>每日执行时间<input class="input" id="mon-patrol-time" type="time" value="09:00"></label>'
        + '</div><div class="monitor-checks">重点区域（不选=全部）：' + (zoneChecks || '（暂无区域）') + '</div>'
        + '<div class="btn-row"><button class="btn primary small" type="submit" id="mon-patrol-save">保存巡检计划</button></div></form></details>' : '')
      + '</section>';
    const runs = data.patrolRuns || [];
    const runRows = runs.map((run) => '<div class="monitor-run" data-patrol-run-row data-run-status="' + esc(run.status) + '"><div class="spread"><strong>' + esc(run.patrolName || '巡检') + '</strong><span class="badge ' + (run.status === '正常' ? 'pass' : 'warn') + '">' + esc(run.status) + '</span></div>'
      + '<div class="sub-text">' + esc(fmt(run.started)) + ' · ' + (run.trigger === 'auto' ? '定时触发' : '立即巡检') + ' · ' + esc(run.actor) + '</div>'
      + ((run.findings || []).length ? '<ul class="monitor-logs">' + run.findings.map((f) => '<li>' + esc(f.message) + '</li>').join('') + '</ul>' : '') + '</div>').join('');
    return statsSection + patrolSection + '<section class="monitor-section"><h3>巡检记录</h3>' + (runRows || '<p class="sub-text">暂无巡检记录。</p>') + '</section>';
  }

  // ---------- 空间联动 ----------
  function spaceHtml() {
    const zones = state.data.zones;
    const data = state.data;
    // 以 zone 列表推演空间卡片（与服务端 scene 结构一致：设备与未闭环事件取自 overview.events / cameras / sensors / doors）
    const cards = zones.map((zone) => {
      const cams = data.cameras.filter((cam) => cam.zoneId === zone.id);
      const sensors = data.sensors.filter((sensor) => sensor.zoneId === zone.id);
      const doors = data.doors.filter((door) => door.zoneId === zone.id);
      const openEvents = data.events.filter((ev) => ev.zoneId === zone.id && OM.OPEN_STATUSES.includes(ev.status));
      const deviceHtml = cams.map((cam) => '<a class="monitor-chip' + (cam.status === 'online' ? '' : ' alarm') + '" href="#/monitor?tab=live&camera=' + encodeURIComponent(cam.id) + '" data-space-camera="' + esc(cam.id) + '">摄像头 ' + esc(cam.name) + ' · ' + (cam.status === 'online' ? '在线' : '离线') + '</a>').join('')
        + sensors.map((sensor) => '<span class="monitor-chip' + (sensor.status === '告警' ? ' alarm' : '') + '">' + esc(sensor.name) + ' · ' + (sensor.value === null ? '无读数' : esc(sensor.value) + esc(sensor.unit)) + '</span>').join('')
        + doors.map((door) => '<span class="monitor-chip' + (door.status === '关闭' ? '' : ' alarm') + '">门禁 ' + esc(door.name) + ' · ' + esc(door.status) + '</span>').join('');
      const eventHtml = openEvents.map((ev) => '<button type="button" class="monitor-chip event level-' + esc(ev.level) + '" data-space-event="' + esc(ev.id) + '">' + esc(ev.level) + ' · ' + esc(ev.title) + '</button>').join('');
      return '<article class="monitor-space-card" data-space-zone="' + esc(zone.id) + '"><div class="spread"><strong>' + esc(zone.name) + '</strong><span class="badge ' + (zone.openEvents ? 'warn' : 'pass') + '">未闭环 ' + zone.openEvents + '</span></div>'
        + '<p class="sub-text">' + esc(zone.kind) + (zone.sceneZone ? ' · 三维映射：' + esc(zone.sceneZone) : ' · 未映射三维场景') + '</p>'
        + '<div class="monitor-chips">' + (deviceHtml || '<span class="sub-text">暂无设备</span>') + '</div>'
        + (eventHtml ? '<div class="monitor-chips">' + eventHtml + '</div>' : '')
        + '</article>';
    }).join('');
    const roomHtml = data.rooms.length
      ? '<div class="monitor-rooms">' + data.rooms.map((room) => '<article class="monitor-room" data-space-room="' + esc(room.name) + '"><div class="spread"><strong>' + esc(room.name) + '</strong><span class="badge ' + (room.inUse ? 'warn' : 'pass') + '">' + esc(room.status) + '</span></div><p class="sub-text">' + (room.meetingsToday.length ? room.meetingsToday.map((m) => esc(m.title) + (m.time ? ' ' + esc(m.time) : '')).join('；') : '今日无预约') + ' · 设备' + (room.equipmentOk ? '正常' : '异常') + '</p></article>').join('') + '</div>'
      : '<p class="sub-text">暂无会议室区域。</p>';
    return '<section class="monitor-section"><div class="spread"><h3>三维空间联动</h3><a class="btn small" href="#/office">打开三维办公场景（设备与告警标记）</a></div>'
      + '<p class="sub-text">以下为按区域汇总的设备与未闭环事件；「办公现场」三维场景中会同步显示摄像头、传感器、门禁与告警标记，点击标记可跳转到对应画面或事件。</p>'
      + '<div class="monitor-space-grid">' + (cards || '<p class="sub-text">暂无监控区域。</p>') + '</div></section>'
      + '<section class="monitor-section"><h3>会议室状态</h3>' + roomHtml + '</section>';
  }

  // ---------- 对话查询 ----------
  function queryHtml() {
    const presets = ['今天有哪些异常事件？', '哪些摄像头已经离线？', '昨晚机房有没有发生告警？', '哪些安全隐患尚未整改？'];
    const result = state.query.result;
    const answer = result
      ? '<div class="card monitor-query-result" data-query-result><p class="monitor-query-answer" data-query-answer>' + esc(result.answer) + '</p>'
        + (result.items && result.items.length ? '<div class="monitor-chips">' + result.items.map((item) => item.kind === 'event'
          ? '<button type="button" class="monitor-chip event level-' + esc(item.level) + '" data-query-event="' + esc(item.id) + '">' + esc(item.title) + ' · ' + esc(item.status) + '</button>'
          : '<span class="monitor-chip alarm" data-query-camera="' + esc(item.id) + '">' + esc(item.title) + ' · ' + esc(item.zone || '') + ' · ' + esc(item.status) + '</span>').join('') + '</div>' : '')
        + '<p class="sub-text">意图：' + esc(result.intent) + ' · 时间范围：' + esc(result.timeScope) + ' · 结果 ' + esc(result.total) + ' 条（仅检索当前账号有权查看的区域）</p></div>'
      : '';
    return '<section class="monitor-section"><h3>对话式监控查询</h3>'
      + '<p class="sub-text">用自然语言查询已授权的监控信息（确定性规则解析，不调用外部模型）：回答附带可点击的事件/摄像头。</p>'
      + '<div class="monitor-chips">' + presets.map((text) => '<button type="button" class="monitor-chip" data-query-preset="' + esc(text) + '">' + esc(text) + '</button>').join('') + '</div>'
      + '<form class="monitor-form monitor-query-form" data-query-form><input class="input" id="monitor-query-input" maxlength="300" placeholder="例如：昨晚机房有没有发生告警？"><button class="btn primary" type="submit" id="monitor-query-send"' + (state.query.busy ? ' disabled' : '') + '>' + (state.query.busy ? '查询中…' : '查询') + '</button></form>'
      + answer + '</section>';
  }

  // ---------- 事件处理 ----------
  async function handleClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const attr = (name) => { const hit = target.closest('[' + name + ']'); return hit ? hit.getAttribute(name) : null; };
    const tab = attr('data-monitor-tab');
    const metric = attr('data-monitor-kpi');
    if (metric) {
      if (metric === 'cameras') return switchTab('live');
      if (metric === 'sensor') return switchTab('env');
      state.eventFilter = { status: metric === 'pending' ? '待确认' : metric, type: '' };
      state.eventDetail = null;
      state.events = [];
      return switchTab('events');
    }
    if (tab) { switchTab(tab); return; }
    if (target.closest('[data-monitor-refresh]')) { await act(() => refreshAll(), '已刷新'); return; }
    const alarmQuick = attr('data-alarm-quick');
    if (alarmQuick) { const res = await act(() => api('alarm-test', { on: alarmQuick === 'on' }), alarmQuick === 'on' ? '声光报警器已开启' : '声光报警器已关闭'); if (res) await loadOverview(); renderAll(); return; }
    if (target.closest('[data-alarm-on]')) { const res = await act(() => api('alarm-test', { on: true }), '声光报警器已开启'); if (res) { await loadOverview(); renderAll(); } return; }
    if (target.closest('[data-alarm-off]')) { const res = await act(() => api('alarm-test', { on: false }), '声光报警器已关闭'); if (res) { await loadOverview(); renderAll(); } return; }
    if (target.closest('[data-purge-expired]')) { const res = await act(() => api('purge-expired'), '到期清理完成'); if (res) { await loadOverview(); renderAll(); } return; }
    const layout = attr('data-layout');
    if (layout) { state.layout = Number(layout); state.cameraPage = 0; renderBody(); return; }
    const pageStep = attr('data-cam-page');
    if (pageStep) { state.cameraPage = Math.max(0, state.cameraPage + Number(pageStep)); renderBody(); return; }
    const tileBtn = target.closest('[data-camera-tile]');
    const cameraId = tileBtn ? tileBtn.getAttribute('data-camera-id') : '';
    if (target.closest('[data-cam-preview]')) { await startPreview(cameraId); return; }
    if (target.closest('[data-cam-detect]')) { await detectFrame(cameraId); return; }
    if (target.closest('[data-cam-record]')) {
      if (state.recorder && state.recorder.cameraId === cameraId) await stopRecording();
      else await startRecording(cameraId);
      return;
    }
    if (target.closest('[data-cam-report]')) { openEventCreate(cameraId); return; }
    if (target.closest('[data-cam-edit]')) { fillCameraForm(cameraId); return; }
    const recPlay = attr('data-rec-play');
    if (recPlay) { state.playerId = recPlay; renderBody(); return; }
    if (target.closest('[data-rec-close]')) { state.playerId = ''; renderBody(); return; }
    const recDel = attr('data-rec-delete');
    if (recDel) { const res = await act(() => api('record-delete', { id: recDel }), '录像已删除'); if (res) { await loadRecordings(); await loadOverview(); renderAll(); } return; }
    if (target.closest('[data-records-refresh]')) { await act(() => loadRecordings().then(() => renderBody()), '已刷新'); return; }
    if (target.closest('[data-events-refresh]')) { await act(() => Promise.all([loadEvents(), loadOverview()]).then(() => renderAll()), ''); return; }
    const openId = attr('data-event-open');
    if (openId) { await act(() => loadEventDetail(openId).then(() => { if (state.tab !== 'events') state.tab = 'events'; renderAll(); })); return; }
    if (target.closest('[data-event-close]')) { state.eventDetail = null; renderBody(); return; }
    if (state.eventDetail) {
      const id = state.eventDetail.id;
      if (target.closest('[data-event-confirm]')) { const res = await act(() => api('event-confirm', { id }), '已确认风险'); if (res) await afterMutation({ events: true, detail: id }); return; }
      if (target.closest('[data-event-ignore]')) { const res = await act(() => api('event-ignore', { id, reason: '人工判定为误报' }), '已忽略事件'); if (res) await afterMutation({ events: true, detail: id }); return; }
      if (target.closest('[data-rectify-submit]')) { const note = (page.querySelector('#mon-rectify-note') || {}).value || ''; const res = await act(() => api('rectify-submit', { id, note }), '已提交整改'); if (res) await afterMutation({ events: true, detail: id }); return; }
      if (target.closest('[data-recheck-pass]')) { const note = (page.querySelector('#mon-recheck-note') || {}).value || ''; const res = await act(() => api('rectify-recheck', { id, pass: true, note }), '复查通过，事件已闭环'); if (res) await afterMutation({ events: true, detail: id }); return; }
      if (target.closest('[data-recheck-fail]')) { const note = (page.querySelector('#mon-recheck-note') || {}).value || ''; const res = await act(() => api('rectify-recheck', { id, pass: false, note }), '已退回整改'); if (res) await afterMutation({ events: true, detail: id }); return; }
    }
    const zoneDel = attr('data-zone-delete');
    if (zoneDel) { const res = await act(() => api('zone-delete', { id: zoneDel }), '区域已删除'); if (res) await afterMutation(); return; }
    const grantRevoke = attr('data-grant-revoke');
    if (grantRevoke) { const res = await act(() => api('grant-revoke', { zoneId: grantRevoke, subjectType: target.closest('[data-grant-revoke]').getAttribute('data-grant-type'), subject: target.closest('[data-grant-revoke]').getAttribute('data-grant-subject') }), '授权已撤销'); if (res) await afterMutation(); return; }
    const sensorSim = attr('data-sensor-simulate');
    if (sensorSim) {
      const input = page.querySelector('[data-sensor-input="' + (window.CSS && CSS.escape ? CSS.escape(sensorSim) : sensorSim) + '"]');
      const value = Number(input ? input.value : '');
      if (!Number.isFinite(value)) { toast('请输入模拟读数', 'error'); return; }
      const res = await act(() => api('sensor-simulate', { id: sensorSim, value }));
      if (res) { toast('已上报读数：' + res.status + (res.eventId ? '（已生成告警）' : ''), res.status === '告警' ? 'warning' : 'ok'); await afterMutation(); }
      return;
    }
    const sensorDel = attr('data-sensor-delete');
    if (sensorDel) { const res = await act(() => api('sensor-delete', { id: sensorDel }), '传感器已删除'); if (res) await afterMutation(); return; }
    const doorSim = attr('data-door-simulate');
    if (doorSim) {
      const personInput = page.querySelector('[data-door-person="' + (window.CSS && CSS.escape ? CSS.escape(doorSim) : doorSim) + '"]');
      const resultSelect = page.querySelector('[data-door-result="' + (window.CSS && CSS.escape ? CSS.escape(doorSim) : doorSim) + '"]');
      const res = await act(() => api('door-simulate', { id: doorSim, person: personInput ? personInput.value : '访客', method: '刷卡', result: resultSelect ? resultSelect.value : '通过' }));
      if (res) { toast(res.abnormal ? '已生成门禁异常告警' : '通行记录已写入', res.abnormal ? 'warning' : 'ok'); await afterMutation(); }
      return;
    }
    if (target.closest('[data-door-toggle]')) {
      const node = target.closest('[data-door-toggle]');
      try {
        const response = await fetch('/api/monitor/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: node.getAttribute('data-door-token'), kind: 'door', state: node.getAttribute('data-door-state') }) });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) throw new Error((data.error && data.error.message) || '门磁上报失败');
        toast('门禁状态：' + (data.status || ''), 'ok'); await afterMutation();
      } catch (err) { toast(err.message || String(err), 'error'); }
      return;
    }
    const doorDel = attr('data-door-delete');
    if (doorDel) { const res = await act(() => api('door-delete', { id: doorDel }), '门禁已删除'); if (res) await afterMutation(); return; }
    const camDel = attr('data-camera-delete');
    if (camDel) { const res = await act(() => api('camera-delete', { id: camDel }), '摄像头已删除'); if (res) await afterMutation(); return; }
    const camToken = attr('data-camera-token');
    if (camToken) { const res = await act(() => api('camera-token', { id: camToken }), '摄像头令牌已重置'); if (res) await afterMutation(); return; }
    const terminalRevoke = attr('data-terminal-revoke');
    if (terminalRevoke) { const res = await act(() => api('terminal-token-revoke', { id: terminalRevoke }), '终端令牌已撤销'); if (res) await afterMutation(); return; }
    const patrolRun = attr('data-patrol-run');
    if (patrolRun) { const res = await act(() => api('patrol-run', { id: patrolRun })); if (res) { toast('巡检完成：' + res.run.status + '（发现 ' + res.run.findings.length + ' 项）', res.run.findings.length ? 'warning' : 'ok'); await afterMutation(); } return; }
    const patrolDel = attr('data-patrol-delete');
    if (patrolDel) { const res = await act(() => api('patrol-delete', { id: patrolDel }), '巡检计划已删除'); if (res) await afterMutation(); return; }
    if (target.closest('[data-export-events]')) { await exportEvents(''); return; }
    if (target.closest('[data-export-rectifications]')) { await exportEvents('open'); return; }
    const preset = attr('data-query-preset');
    if (preset) { const input = page.querySelector('#monitor-query-input'); if (input) input.value = preset; await sendQuery(preset); return; }
    const queryEvent = attr('data-query-event');
    if (queryEvent) { state.tab = 'events'; await act(() => loadEvents().then(() => loadEventDetail(queryEvent)).then(() => renderAll())); return; }
    if (target.closest('[data-space-event]')) {
      const id = target.closest('[data-space-event]').getAttribute('data-space-event');
      state.tab = 'events'; await act(() => loadEvents().then(() => loadEventDetail(id)).then(() => renderAll()));
      return;
    }
  }
  async function handleChange(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('[data-event-filter-status]')) { state.eventFilter.status = target.value; await act(() => loadEvents().then(() => renderBody())); return; }
    if (target.matches('[data-event-filter-type]')) { state.eventFilter.type = target.value; await act(() => loadEvents().then(() => renderBody())); return; }
  }
  async function handleSubmit(event) {
    const form = event.target instanceof Element ? event.target.closest('form') : null;
    if (!form) return;
    event.preventDefault();
    const val = (selector) => { const el = form.querySelector(selector); return el ? String(el.value || '').trim() : ''; };
    if (form.matches('[data-zone-form]')) {
      const payload = { action: 'zone-save', name: val('#mon-zone-name'), kind: val('#mon-zone-kind'), level: val('#mon-zone-level'), sceneZone: val('#mon-zone-scene'), retentionDays: Number(val('#mon-zone-retention')) || 30, notice: val('#mon-zone-notice') };
      const res = await act(() => api(payload.action, payload), '监控区域已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-camera-form]')) {
      let masks = []; const masksRaw = val('#mon-cam-masks');
      if (masksRaw) { try { masks = JSON.parse(masksRaw); } catch { toast('隐私遮挡 JSON 格式无效', 'error'); return; } }
      const payload = { action: 'camera-save', id: val('#mon-cam-id') || undefined, name: val('#mon-cam-name'), zoneId: val('#mon-cam-zone'), protocol: val('#mon-cam-protocol'), streamUrl: val('#mon-cam-stream'), previewUrl: val('#mon-cam-preview'), recordMode: val('#mon-cam-record-mode'), recordStart: val('#mon-cam-record-start'), recordEnd: val('#mon-cam-record-end'), retentionDays: Number(val('#mon-cam-retention')) || 0, privacyMasks: masks, notice: val('#mon-cam-notice') };
      const res = await act(() => api(payload.action, payload), '摄像头已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-grant-form]')) {
      const payload = { action: 'grant-set', zoneId: val('#mon-grant-zone'), subjectType: val('#mon-grant-type-select'), subject: val('#mon-grant-subject'), live: !!form.querySelector('#mon-grant-live').checked, playback: !!form.querySelector('#mon-grant-playback').checked, download: !!form.querySelector('#mon-grant-download').checked };
      const res = await act(() => api(payload.action, payload), '区域授权已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-sensor-form]')) {
      const payload = { action: 'sensor-save', name: val('#mon-sensor-name'), zoneId: val('#mon-sensor-zone'), type: val('#mon-sensor-type') };
      if (val('#mon-sensor-min') !== '') payload.min = Number(val('#mon-sensor-min'));
      if (val('#mon-sensor-max') !== '') payload.max = Number(val('#mon-sensor-max'));
      const res = await act(() => api(payload.action, payload), '传感器已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-door-form]')) {
      const payload = { action: 'door-save', name: val('#mon-door-name'), zoneId: val('#mon-door-zone'), authorized: val('#mon-door-authorized').split(/[,，]/).map((item) => item.trim()).filter(Boolean) };
      const res = await act(() => api(payload.action, payload), '门禁已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-terminal-form]')) {
      const res = await act(() => api('terminal-token-create', { name: val('#mon-terminal-name') || '监控值守终端' }), '终端令牌已生成'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-patrol-form]')) {
      const zoneIds = Array.from(form.querySelectorAll('[data-patrol-zone]:checked')).map((box) => box.value);
      const payload = { action: 'patrol-save', name: val('#mon-patrol-name'), timeOfDay: val('#mon-patrol-time') || '09:00', zoneIds };
      const res = await act(() => api(payload.action, payload), '巡检计划已保存'); if (res) await afterMutation(); return;
    }
    if (form.matches('[data-event-form]')) {
      const payload = { action: 'event-create', cameraId: val('#mon-event-camera'), zoneId: val('#mon-event-zone'), type: val('#mon-event-type'), level: val('#mon-event-level'), title: val('#mon-event-title'), description: val('#mon-event-description') };
      const res = await act(() => api(payload.action, payload), '事件已上报');
      if (res) { if (res.event) state.eventDetail = res.detail || res.event; await afterMutation({ events: true, detail: res.event && res.event.id }); }
      return;
    }
    if (form.matches('[data-assign-form]')) {
      const id = state.eventDetail && state.eventDetail.id; if (!id) return;
      const payload = { action: 'event-assign', id, assignee: val('#mon-assign-assignee'), due: val('#mon-assign-due'), note: val('#mon-assign-note') };
      const res = await act(() => api(payload.action, payload), '整改任务已分派'); if (res) await afterMutation({ events: true, detail: id }); return;
    }
    if (form.matches('[data-query-form]')) {
      const text = val('#monitor-query-input'); if (!text) return;
      await sendQuery(text); return;
    }
  }
  function fillCameraForm(cameraId) {
    const cam = findCam(cameraId); if (!cam) return;
    const form = page.querySelector('[data-camera-form]');
    const details = form ? form.closest('details') : null;
    if (details) details.open = true;
    const set = (selector, value) => { const el = page.querySelector(selector); if (el) el.value = value === undefined || value === null ? '' : value; };
    set('#mon-cam-id', cam.id); set('#mon-cam-name', cam.name); set('#mon-cam-zone', cam.zoneId); set('#mon-cam-protocol', cam.protocol); set('#mon-cam-stream', cam.streamUrl || '');
    set('#mon-cam-preview', cam.previewUrl || ''); set('#mon-cam-record-mode', cam.recordMode || 'manual'); set('#mon-cam-record-start', cam.recordStart || ''); set('#mon-cam-record-end', cam.recordEnd || '');
    set('#mon-cam-retention', cam.retentionDays || 0); set('#mon-cam-masks', JSON.stringify(cam.privacyMasks || [])); set('#mon-cam-notice', cam.notice || '');
    toast('已载入摄像头信息，可修改后保存', 'info');
  }
  function openEventCreate(cameraId) {
    state.tab = 'events';
    renderAll();
    const details = page.querySelector('[data-event-create]');
    if (details) details.open = true;
    const camSelect = page.querySelector('#mon-event-camera');
    if (camSelect) camSelect.value = cameraId;
    const title = page.querySelector('#mon-event-title');
    if (title) title.focus();
  }
  async function exportEvents(status) {
    const res = await act(() => api('event-export', { status }), '');
    if (!res) return;
    try {
      const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = 'monitor-events-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '') + '.json';
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('已导出 ' + res.count + ' 条事件（记审计）', 'ok');
    } catch (err) { toast('导出失败：' + (err.message || err), 'error'); }
  }
  async function sendQuery(text) {
    if (state.query.busy) return;
    state.query.busy = true; renderBody();
    try {
      const result = await api('query', { text });
      state.query.result = result;
    } catch (err) { toast(err.message || String(err), 'error'); }
    finally { state.query.busy = false; renderBody(); }
  }
  async function switchTab(tab) {
    if (!TABS.some(([key]) => key === tab)) return;
    state.tab = tab;
    try {
      if (tab === 'events') await loadEvents();
      if (tab === 'records') await loadRecordings();
    } catch (err) { toast(err.message || String(err), 'error'); }
    renderAll();
    if (tab === 'live' && state.focusCamera) {
      const tile = tileEl(state.focusCamera);
      if (tile) tile.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // ---------- 挂载 ----------
  page.addEventListener('click', (event) => { handleClick(event).catch((err) => toast(err.message || String(err), 'error')); });
  page.addEventListener('change', (event) => { handleChange(event).catch((err) => toast(err.message || String(err), 'error')); });
  page.addEventListener('submit', (event) => { handleSubmit(event).catch((err) => toast(err.message || String(err), 'error')); });

  try {
    await loadOverview();
    if (state.tab === 'events') await loadEvents();
    if (state.tab === 'records') await loadRecordings();
    if (state.focusEvent) {
      try { await loadEventDetail(state.focusEvent); state.tab = 'events'; await loadEvents(); } catch { /* 事件不存在时忽略 */ }
    }
    renderAll();
  } catch (err) {
    page.innerHTML = '<div class="notice block"><strong>监控中心加载失败</strong><div class="sub-text mt8">' + esc(err.message || String(err)) + '</div></div>';
    return;
  }

  // 网页告警轮询（新告警：页面提示 + 浏览器通知）+ 实时流心跳
  const pollTimer = window.setInterval(async () => {
    if (!root.isConnected) { window.clearInterval(pollTimer); window.clearInterval(heartbeatTimer); await stopAllLive(); return; }
    try {
      const before = state.seenPending ? state.seenPending.size : 0;
      await loadOverview();
      for (const cameraId of state.liveStreams.keys()) { api('camera-heartbeat', { cameraId }).catch(() => {}); }
      if (state.tab === 'events') await loadEvents();
      if (state.seenPending.size !== before) { renderAll(); }
    } catch { /* 网络抖动忽略，下轮再试 */ }
  }, 15000);
  const heartbeatTimer = window.setInterval(() => {
    if (!root.isConnected) return;
    for (const cameraId of state.liveStreams.keys()) api('camera-heartbeat', { cameraId }).catch(() => {});
  }, 20000);
  // 离开页面路由时清理（MutationObserver 观察 root 内容被替换）
  const observer = new MutationObserver(() => {
    if (page.isConnected) return;
    observer.disconnect();
    window.clearInterval(pollTimer); window.clearInterval(heartbeatTimer);
    stopAllLive().catch(() => {});
  });
  observer.observe(root, { childList: true });
};

window.Views = window.Views || {};
window.Views.monitor = async function monitorView(root) {
  await window.monitorCenter(root);
};
