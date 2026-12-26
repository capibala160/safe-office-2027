'use strict';

// 智能会议中心页面（v0.82/v0.83）：会议管理、录制（录音/录像/录屏/上传）、转写与回放联动、
// AI/本地纪要（人工确认）、会议智能审查、任务督办、跨会议知识查询、归档与脱敏分享；
// v0.83 增加多人视频会议（WebRTC + 轮询信令）、屏幕共享、参会邀请/签到/会议终端、离线转写与 WS63 设备联动。
window.meetingCenter = async function meetingCenter(root) {
  const api = (action, fields = {}) => window.API.post('/api/meeting', { action, ...fields });
  const ui = window.UI;
  const toast = (message, kind) => ui.toast(message, kind);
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
  const state = { list: null, detail: null, selected: '', docs: [], localRec: null, player: { id: '', el: null }, liveRecognition: null, search: null,
    live: { joined: false, meetingId: '', peerId: '', localStream: null, screenStream: null, camTrack: null, micEnabled: true, camEnabled: true, pcMap: new Map(), remoteStreams: new Map(), peerInfo: new Map(), pollTimer: null, pollBusy: false, pollMs: 800 } };
  const find = (sel) => root.querySelector(sel);
  const mmss = (ms) => window.OfficeMeeting.formatTime(ms || 0);
  const kb = (bytes) => (Number(bytes || 0) / 1024).toFixed(1) + ' KB';
  const fileExt = (name) => { const m = /\.[A-Za-z0-9]+$/.exec(String(name || '')); return m ? m[0].toLowerCase() : ''; };
  const guessMime = (name, type) => {
    const base = String(type || '').split(';')[0].trim();
    if (base) return base;
    const ext = fileExt(name);
    return ({ '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.webm': 'video/webm', '.mp4': 'video/mp4' })[ext] || '';
  };
  const readBase64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(blob);
  });
  const downloadText = (filename, content, mime) => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], { type: mime || 'text/plain;charset=utf-8' }));
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  };

  // ---------- 骨架 ----------
  root.innerHTML = '<div class="meeting-page">' +
    '<section class="card meeting-head center-head"><div class="spread"><h1>智能会议中心</h1><button class="btn" data-start-meeting>＋ 新建会议</button></div>' +
    '<p class="sub-text">录制前需全员同意，内容分片加密保存。机密会议禁用云端转写与云端 AI 纪要。AI 决议和待办经人工确认后生效。</p><div data-meeting-stats>正在读取…</div></section>' +
    '<div class="meeting-layout"><aside class="meeting-side">' +
    '<details class="card meeting-create" data-create-box><summary>新建会议</summary>' +
    '<form data-create-form class="meeting-form">' +
    '<label class="label" for="meeting-title">会议主题</label><input class="input" id="meeting-title" maxlength="120" required placeholder="例如：采购预算调整专题会">' +
    '<div class="meeting-grid2"><div><label class="label" for="meeting-level">会议密级</label><select class="select" id="meeting-level"><option>内部</option><option>公开</option><option>机密</option></select></div>' +
    '<div><label class="label" for="meeting-date">会议时间</label><input class="input" id="meeting-date" type="datetime-local"></div></div>' +
    '<div class="meeting-grid2"><div><label class="label" for="meeting-chair">主持人</label><input class="input" id="meeting-chair" maxlength="60" placeholder="默认发起人"></div>' +
    '<div><label class="label" for="meeting-location">地点</label><input class="input" id="meeting-location" maxlength="120" placeholder="三楼会议室"></div></div>' +
    '<label class="label" for="meeting-agenda">会议议程（每行一项）</label><textarea class="input" id="meeting-agenda" rows="3" placeholder="采购预算调整&#10;付款安排"></textarea>' +
    '<label class="label">参会人员（勾选）</label><div class="meeting-checks" data-create-participants></div>' +
    '<label class="label">关联会议资料（用于智能审查对照）</label><div class="meeting-checks" data-create-materials></div>' +
    '<label class="label" for="meeting-consent-note">录制告知说明</label><input class="input" id="meeting-consent-note" maxlength="300" value="会议将录音录像并用于纪要整理，请全体参会人确认同意">' +
    '<div class="meeting-grid2"><div><label class="label" for="meeting-retention">媒体保存天数</label><input class="input" id="meeting-retention" type="number" min="1" max="3650" value="90"></div>' +
    '<div><label class="label" for="meeting-case">关联案卷（可选）</label><input class="input" id="meeting-case" maxlength="64" placeholder="CASE-2026-001"></div></div>' +
    '<div class="btn-row mt12"><button class="btn" type="submit" id="meeting-create-submit">创建会议</button></div></form></details>' +
    '<div data-meeting-list class="meeting-list"></div></aside>' +
    '<section class="meeting-main"><div class="card meeting-player-card"><div class="spread"><strong data-player-title>回放</strong><span class="sub" data-player-state></span></div>' +
    '<div data-player class="meeting-player"></div><div class="btn-row mt8" data-player-recordings></div></div>' +
    '<div data-player-extra></div><div data-live-stage class="card meeting-live-stage" data-live-stage hidden></div><div data-meeting-detail></div></section></div></div>';

  const statsEl = find('[data-meeting-stats]');
  find('[data-start-meeting]').onclick = () => {
    find('[data-create-box]').open = true;
    find('#meeting-title').focus();
  };
  const filterMeetings = window.Workspace.listFilter('搜索会议主题、日期或发起人', '全部会议', {
    '进行中': row => row.dataset.active === 'true',
    '纪要待确认': row => row.dataset.pending === 'true',
    '有逾期督办': row => row.dataset.overdue === 'true',
    '已归档': row => row.dataset.archived === 'true',
  });
  const listEl = find('[data-meeting-list]');
  const detailEl = find('[data-meeting-detail]');
  const playerEl = find('[data-player]');
  const playerTitle = find('[data-player-title]');
  const playerState = find('[data-player-state]');
  const recButtonsEl = find('[data-player-recordings]');
  const playerExtra = find('[data-player-extra]');
  const dateInput = find('#meeting-date');
  if (dateInput) {
    const now = new Date(Date.now() + 28800000 - new Date().getTimezoneOffset() * 60000);
    dateInput.value = now.toISOString().slice(0, 16);
  }

  try {
    const [list, docs] = await Promise.all([api('list'), window.API.get('/api/documents').catch(() => ({ items: [] }))]);
    state.list = list;
    state.docs = (docs.items || []).filter((doc) => doc && !doc.deleted && doc.type === 'document' && doc.level !== '机密');
    renderCreateChoices();
    if (!state.selected && list.items[0]) state.selected = list.items[0].id;
    renderStats();
    renderSide();
    if (state.selected) await openMeeting(state.selected);
    else renderEmpty();
  } catch (error) {
    detailEl.replaceChildren(h('div', { class: 'notice block', text: error.message }));
  }

  // ---------- 侧栏 / 统计 ----------
  function renderStats() {
    if (!state.list) return;
    const s = state.list.stats || {};
    window.Workspace.metrics(statsEl, [
      ['calendar', '可见会议', s.total || 0, '已归档 ' + (s.archived || 0)],
      ['meetings', '进行中', s.active || 0, '当前会议'],
      ['minutes', '待确认纪要', s.pendingConfirm || 0, '待人工核对'],
      ['approvals', '未完成督办', s.openTasks || 0, '逾期 ' + (s.overdueTasks || 0)],
    ]);
  }

  function renderCreateChoices() {
    const users = state.list?.users || [];
    const pBox = find('[data-create-participants]');
    pBox.replaceChildren(...users.filter((user) => user.username !== (state.list?.actor || '')).map((user) => h('label', { class: 'meeting-check' },
      h('input', { type: 'checkbox', value: user.username, 'data-create-user': '' }), ' ' + (user.displayName || user.username) + (user.department ? '（' + user.department + '）' : ''))));
    if (!pBox.children.length) pBox.textContent = '暂无其他可选参会人';
    const mBox = find('[data-create-materials]');
    mBox.replaceChildren(...state.docs.map((doc) => h('label', { class: 'meeting-check' }, h('input', { type: 'checkbox', value: doc.id, 'data-create-material': '' }), ' ' + (doc.title || doc.id))));
    if (!mBox.children.length) mBox.textContent = '暂无可用资料（可在「文件」页导入制度/合同）';
  }

  function renderSide() {
    if (!state.list) return;
    const items = state.list.items || [];
    if (!items.length) {
      filterMeetings(null);
      listEl.replaceChildren(h('div', { class: 'card empty', text: '暂无会议记录' }));
      return;
    }
    listEl.replaceChildren(...items.map((item) => {
      const btn = h('button', { type: 'button', class: 'meeting-item' + (item.id === state.selected ? ' active' : ''), 'data-meeting-open': item.id },
        h('span', { class: 'meeting-item-top' }, h('strong', { text: item.title }), h('span', { class: 'meeting-badge', text: item.status })),
        h('span', { class: 'sub-text', text: `${item.scheduledAt || item.created.slice(0, 10)} · ${item.level} · ${item.ownerName}` }),
        h('span', { class: 'sub-text', text: `录制 ${item.counts.recordings} · 转写 ${item.counts.transcript} · 决议 ${item.counts.decisions} · 待办 ${item.counts.openTasks}${item.counts.overdueTasks ? '（逾期 ' + item.counts.overdueTasks + '）' : ''}${item.minutes ? (item.minutes.confirmed ? ' · 纪要已确认' : ' · 纪要待确认') : ''}` }));
      btn.dataset.active = String(item.status === '进行中');
      btn.dataset.pending = String(Boolean(item.minutes && !item.minutes.confirmed));
      btn.dataset.overdue = String(item.counts.overdueTasks > 0);
      btn.dataset.archived = String(Boolean(item.archived));
      return btn;
    }));
    filterMeetings(listEl);
  }

  function markActiveSide() {
    root.querySelectorAll('[data-meeting-open]').forEach((btn) => btn.classList.toggle('active', btn.dataset.meetingOpen === state.selected));
  }

  function renderEmpty() {
    detailEl.replaceChildren(h('div', { class: 'card empty', text: '请选择或创建一场会议。' }));
    renderPlayer();
  }

  // ---------- 数据刷新 ----------
  async function refreshList() {
    try {
      state.list = await api('list');
      renderStats();
      renderSide();
    } catch { /* 列表刷新失败不阻断当前详情 */ }
  }

  function applyDetail(result) {
    if (result && result.detail) {
      state.detail = result.detail;
      state.selected = state.detail.meeting.id;
      if (state.player.id && !state.detail.recordings.some((rec) => rec.id === state.player.id && rec.status === 'ready')) {
        state.player.id = '';
        state.player.el = null;
      }
      renderPlayer();
      renderDetail();
      markActiveSide();
    }
    refreshList();
  }

  async function openMeeting(id) {
    if (state.live.joined) { try { await leaveLive(true); } catch { /* ignore */ } }
    if (state.localRec) { try { await stopNativeRecording(true); } catch { /* ignore */ } }
    const detail = await api('detail', { id });
    state.detail = detail;
    state.selected = id;
    state.player.id = '';
    state.player.el = null;
    state.search = null;
    playerEl.replaceChildren();
    renderPlayer();
    renderDetail();
    markActiveSide();
  }

  // ---------- 回放器 ----------
  function readyRecordings() {
    return (state.detail?.recordings || []).filter((rec) => rec.status === 'ready');
  }

  function renderPlayer() {
    const recs = readyRecordings();
    let rec = recs.find((item) => item.id === state.player.id);
    if (!rec) rec = recs.find((item) => item.kind === 'audio') || recs[0] || null;
    if (!rec) {
      state.player.id = '';
      state.player.el = null;
      playerTitle.textContent = '回放';
      playerState.textContent = '暂无已完成录制';
      playerEl.replaceChildren(h('p', { class: 'sub-text', text: '暂无录音/录像/录屏。开始录制或上传音视频文件后可在此回放并与转写时间轴联动。' }));
      recButtonsEl.replaceChildren();
      renderPlayerExtra();
      return;
    }
    playerTitle.textContent = `回放 · ${rec.kindLabel}：${rec.name}`;
    playerState.textContent = `${mmss(rec.durationMs)} · ${kb(rec.size)}${state.detail.meeting.level === '机密' ? ' · 机密（仅授权访问并记审计）' : ''}`;
    if (state.player.id !== rec.id || !state.player.el || !playerEl.contains(state.player.el)) {
      state.player.id = rec.id;
      const el = rec.kind === 'audio' ? h('audio', { controls: true, preload: 'metadata', 'data-meeting-player': '' }) : h('video', { controls: true, preload: 'metadata', 'data-meeting-player': '' });
      el.src = rec.mediaUrl;
      playerEl.replaceChildren(el);
      state.player.el = el;
    }
    recButtonsEl.replaceChildren(...recs.map((item) => h('button', {
      type: 'button', class: 'btn ghost small' + (item.id === state.player.id ? ' active' : ''), 'data-rec-play': item.id,
      text: `${item.kindLabel} · ${item.name.slice(0, 24)}（${mmss(item.durationMs)}）`,
    })));
    renderPlayerExtra();
  }

  function renderPlayerExtra() {
    const active = (state.detail?.recordings || []).filter((rec) => rec.status !== 'ready');
    const nodes = [];
    for (const rec of active) {
      nodes.push(h('div', { class: 'notice block meeting-rec-active', 'data-active-rec': rec.id },
        h('strong', { text: `● ${rec.kindLabel}待结束：${rec.name}` }),
        h('span', { class: 'sub-text', text: rec.status === 'paused' ? '已暂停' : '录制中' }),
        h('span', { class: 'sub-text', text: `断点已保存 ${rec.chunks?.count || 0} 个分片（${kb(rec.chunks?.bytes)}）` }),
        h('div', { class: 'btn-row mt8' },
          h('button', { type: 'button', class: 'btn small', 'data-rec-continue': rec.id, 'data-rec-kind': rec.kind, text: '继续录制（断点续存）' }),
          h('button', { type: 'button', class: 'btn ghost small', 'data-rec-finish': rec.id, text: '结束并保存已上传分片' }),
          h('button', { type: 'button', class: 'btn danger small', 'data-rec-abort': rec.id, text: '放弃' }))));
    }
    playerExtra.replaceChildren(...nodes);
  }

  async function seek(recordingId, ms) {
    const recs = readyRecordings();
    let rec = recs.find((item) => item.id === recordingId) || recs.find((item) => item.id === state.player.id) || recs.find((item) => item.kind === 'audio') || recs[0];
    if (!rec) { toast('该会议暂无可用录音/录像，无法回听', 'error'); return; }
    if (state.player.id !== rec.id || !state.player.el) {
      state.player.id = rec.id;
      renderPlayer();
    }
    const el = state.player.el;
    if (!el) return;
    const target = Math.max(0, (Number(ms) || 0) / 1000);
    const apply = () => { try { el.currentTime = target; } catch { /* ignore */ } };
    if (el.readyState >= 1) apply(); else el.addEventListener('loadedmetadata', apply, { once: true });
    try { await el.play(); } catch { /* 自动播放策略拦截时仅定位 */ }
    highlightSegment(ms);
  }

  function highlightSegment(ms) {
    root.querySelectorAll('[data-seg-ms]').forEach((node) => {
      const value = Number(node.dataset.segMs);
      node.classList.toggle('active', value === Number(ms));
    });
  }

  // ---------- 录制 ----------
  async function uploadBlobChunk(recordingId, seq, blob) {
    const buffer = await blob.arrayBuffer();
    const base64 = window.btoa(Array.from(new Uint8Array(buffer), (byte) => String.fromCharCode(byte)).join(''));
    await api('recording-chunk', { recordingId, seq, data: base64 });
  }

  function recorderMimeCandidates(kind) {
    if (!window.MediaRecorder) return [];
    // 优先 VP8：部分环境下 VP9 编码器初始化缓慢，会拖到停止时才触发 start 并产出空文件
    const list = kind === 'audio' ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'] : ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];
    const supported = list.filter((item) => window.MediaRecorder.isTypeSupported(item));
    return supported.length ? supported : [''];
  }

  function pickRecorderMime(kind) {
    return recorderMimeCandidates(kind)[0] || '';
  }

  // 启动并等待 MediaRecorder 的 start 事件；启动抛错或迟迟不触发时换编码/重试
  async function openStartedRecorder(stream, kind, onData) {
    const candidates = recorderMimeCandidates(kind);
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const mimeType = candidates[Math.min(attempt, candidates.length - 1)];
      let recorder;
      try {
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      recorder.ondataavailable = onData;
      let timer = null;
      const started = new Promise((resolve, reject) => {
        recorder.addEventListener('start', () => { clearTimeout(timer); resolve(); }, { once: true });
        recorder.addEventListener('error', (event) => { clearTimeout(timer); reject((event && event.error) || new Error('MediaRecorder 启动失败')); }, { once: true });
        timer = setTimeout(() => reject(new Error('MediaRecorder 启动超时')), 2500);
      });
      try {
        recorder.start(2000);
        await started;
        return recorder;
      } catch (error) {
        lastError = error;
        clearTimeout(timer);
        started.catch(() => { /* 已同步失败，忽略未决 Promise */ });
        recorder.ondataavailable = null;
        try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    throw lastError || new Error('无法启动录制');
  }

  async function startNativeRecording(kind, resume) {
    const meeting = state.detail?.meeting;
    if (!meeting) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      throw new Error('当前浏览器不支持实时录制，请使用「上传音视频文件」');
    }
    let stream;
    if (kind === 'screen') {
      if (!navigator.mediaDevices.getDisplayMedia) throw new Error('当前浏览器不支持屏幕录制');
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } else if (kind === 'video') stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    else stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    let recording;
    if (resume) {
      if (resume.status === 'paused') {
        const resumed = await api('recording-resume', { recordingId: resume.id });
        applyDetail(resumed);
      }
      recording = { id: resume.id, kind: resume.kind, name: resume.name };
    } else {
      const mime = pickRecorderMime(kind) || (kind === 'audio' ? 'audio/webm' : 'video/webm');
      const started = await api('recording-start', { meetingId: meeting.id, kind, mime, name: `${kind === 'audio' ? '录音' : kind === 'video' ? '录像' : '录屏'}-${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '-')}.webm` });
      recording = started.recording;
      applyDetail(started);
    }
    const rec = { recordingId: recording.id, kind, stream, recorder: null, seq: resume ? Number(resume.chunks?.nextSeq || 0) : 0, pending: Promise.resolve(), error: '', startedAt: Date.now(), pausedMs: 0, pauseStarted: 0 };
    let recorder;
    try {
      recorder = await openStartedRecorder(stream, kind, (event) => {
        if (!event.data || !event.data.size) return;
        const blob = event.data;
        const seq = rec.seq++;
        rec.pending = rec.pending.then(async () => {
          try { await uploadBlobChunk(rec.recordingId, seq, blob); } catch (error) { rec.error = error.message; }
        });
      });
    } catch (error) {
      for (const track of stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
      if (!resume) { try { await api('recording-abort', { recordingId: recording.id }); applyDetail(await api('detail', { id: meeting.id })); } catch { /* ignore */ } }
      throw error;
    }
    rec.recorder = recorder;
    const tracks = kind === 'screen' ? stream.getVideoTracks() : [];
    for (const track of tracks) track.addEventListener('ended', () => { if (state.localRec && state.localRec.recordingId === rec.recordingId) stopNativeRecording(true).catch((error) => toast(error.message, 'error')); });
    state.localRec = rec;
    renderDetail();
    toast(resume ? '已继续录制，分片将续传到原录制' : '开始' + (kind === 'audio' ? '录音' : kind === 'video' ? '录像' : '录屏') + '，分片每 2 秒上传保存', 'ok');
  }

  function stopNativeRecording(save) {
    const rec = state.localRec;
    if (!rec) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = async () => {
        try {
          await rec.pending;
          if (rec.error && save) throw new Error('部分分片上传失败：' + rec.error);
          for (const track of rec.stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
          let result;
          if (save) {
            const elapsed = Math.max(0, Date.now() - rec.startedAt - rec.pausedMs);
            result = await api('recording-finish', { recordingId: rec.recordingId, durationMs: rec.startedAt && rec.resumed ? 0 : elapsed });
            state.localRec = null;
            state.player.id = '';
            state.player.el = null;
            applyDetail(result);
            toast('录制已保存并加密存储', 'ok');
          } else {
            result = await api('recording-abort', { recordingId: rec.recordingId });
            state.localRec = null;
            applyDetail(result);
            toast('已放弃本次录制', 'ok');
          }
        } catch (error) {
          state.localRec = null;
          toast(error.message, 'error');
          try { applyDetail(await api('detail', { id: state.detail.meeting.id })); } catch { /* ignore */ }
        }
        resolve();
      };
      if (rec.recorder && rec.recorder.state !== 'inactive') {
        rec.recorder.onstop = finish;
        try { rec.recorder.stop(); } catch { finish(); }
      } else finish();
    });
  }

  async function uploadMediaFile(file) {
    if (!file) return;
    const mime = guessMime(file.name, file.type);
    const kind = /^audio\//.test(mime) ? 'audio' : (/^video\//.test(mime) ? 'video' : '');
    if (!kind) throw new Error('请选择音频（wav/mp3/m4a/ogg/webm）或视频（mp4/webm/ogg）文件');
    const started = await api('recording-start', { meetingId: state.detail.meeting.id, kind, mime, name: file.name });
    const recordingId = started.recording.id;
    applyDetail(started);
    const chunkSize = 1024 * 1024;
    let seq = 0;
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const blob = file.slice(offset, offset + chunkSize);
      await api('recording-chunk', { recordingId, seq, data: await readBase64(blob) });
      seq++;
      const status = find('[data-upload-status]');
      if (status) status.textContent = `正在上传 ${file.name}：${Math.min(seq * chunkSize, file.size)} / ${file.size} 字节（${seq} 个分片）`;
    }
    const finished = await api('recording-finish', { recordingId });
    const status = find('[data-upload-status]');
    if (status) status.textContent = `已保存：${file.name}（${kb(file.size)}）`;
    state.player.id = '';
    state.player.el = null;
    applyDetail(finished);
    toast('音视频已保存并加密存储', 'ok');
  }

  // ---------- 实时语音识别（浏览器能力，可选） ----------
  function liveState(text) { const el = find('[data-live-state]'); if (el) el.textContent = text; }

  function toggleLiveRecognition(enable) {
    if (state.liveRecognition) {
      try { state.liveRecognition.stop(); } catch { /* ignore */ }
      state.liveRecognition = null;
      liveState('已停止');
      return;
    }
    if (!enable) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      liveState('当前浏览器不支持实时语音识别，请导入转写稿');
      toast('当前浏览器不支持实时语音识别，请使用「导入转写稿」', 'error');
      const cb = find('[data-live-transcribe]');
      if (cb) cb.checked = false;
      return;
    }
    const recognition = new SR();
    recognition.lang = 'zh-CN';
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = async (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result.isFinal) continue;
        const text = String(result[0]?.transcript || '').trim();
        if (!text) continue;
        const speaker = (find('[data-live-speaker]')?.value || '').trim() || '发言人1';
        const startMs = state.player.el ? Math.round((state.player.el.currentTime || 0) * 1000) : 0;
        try {
          const saved = await api('transcript-append', { meetingId: state.detail.meeting.id, recordingId: state.player.id || '', startMs, speaker, text, source: 'realtime' });
          applyDetail(saved);
        } catch (error) { toast(error.message, 'error'); }
      }
    };
    recognition.onerror = () => liveState('识别异常（可改用导入转写稿）');
    recognition.onend = () => {
      if (state.liveRecognition === recognition) {
        state.liveRecognition = null;
        liveState('已停止');
        const cb = find('[data-live-transcribe]');
        if (cb) cb.checked = false;
      }
    };
    try {
      recognition.start();
      state.liveRecognition = recognition;
      liveState('实时识别中…（浏览器语音识别）');
    } catch {
      liveState('无法启动实时识别');
      const cb = find('[data-live-transcribe]');
      if (cb) cb.checked = false;
    }
  }

  async function pauseLocalRecording() {
    const rec = state.localRec; if (!rec || rec.pauseStarted) return;
    rec.pauseStarted = Date.now();
    try { rec.recorder.pause(); } catch { /* ignore */ }
    applyDetail(await api('recording-pause', { recordingId: rec.recordingId }));
    const st = find('[data-rec-state]'); if (st) st.textContent = '已暂停录制';
  }

  async function resumeLocalRecording() {
    const rec = state.localRec; if (!rec) return;
    if (rec.pauseStarted) { rec.pausedMs += Date.now() - rec.pauseStarted; rec.pauseStarted = 0; }
    try { rec.recorder.resume(); } catch { /* ignore */ }
    applyDetail(await api('recording-resume', { recordingId: rec.recordingId }));
    const st = find('[data-rec-state]'); if (st) st.textContent = '● 录制中';
  }

  async function pressDeviceButton(purpose) {
    const status = find('[data-device-state]'); if (status) status.textContent = '等待 WS63 板端按键（短按批准 / 长按取消）…';
    const result = await api('device-button', { meetingId: state.detail.meeting.id, purpose });
    const info = result.result || {};
    if (!info.approved) {
      toast('板端未批准：' + (info.method || '用户取消或超时'), 'error');
      if (state.detail) renderDetail();
      return;
    }
    applyDetail(result);
    if (purpose === 'start') await startNativeRecording('audio');
    else if (purpose === 'pause') await pauseLocalRecording();
    else if (purpose === 'resume') await resumeLocalRecording();
    else if (purpose === 'stop') await stopNativeRecording(true);
  }

  // ---------- 多人视频会议（WebRTC 网格 + HTTP 信令轮询） ----------
  function liveStage() { return find('[data-live-stage]'); }
  function setLiveStatusText(text) { const el = find('[data-live-status]'); if (el) el.textContent = text; }

  function ensureLiveStage(self) {
    const stage = liveStage(); if (!stage) return;
    stage.hidden = false;
    stage.replaceChildren();
    const local = h('div', { class: 'meeting-live-tile', 'data-live-self': '' },
      h('video', { class: 'meeting-live-video', 'data-live-local': '', muted: true, autoplay: true, playsinline: true }),
      h('span', { class: 'sub-text', 'data-live-self-label': '', text: (self.displayName || '我') + '（我）' }));
    const remote = h('div', { class: 'meeting-live-remote', 'data-live-remote': '' });
    stage.append(local, remote);
    const el = local.querySelector('video');
    el.muted = true; el.autoplay = true; el.playsInline = true;
    el.srcObject = state.live.localStream;
    el.play().catch(() => { /* 自动播放被拦截时静音预览 */ });
  }

  function ensureRemoteTile(peerId, stream) {
    const remote = liveStage()?.querySelector('[data-live-remote]'); if (!remote) return;
    let tile = remote.querySelector('[data-live-peer="' + peerId + '"]');
    if (!tile) {
      tile = h('div', { class: 'meeting-live-tile', 'data-live-peer': peerId },
        h('video', { class: 'meeting-live-video', 'data-live-remote-video': '', autoplay: true, playsinline: true }),
        h('span', { class: 'sub-text', 'data-live-peer-label': peerId, text: '参会人' }));
      remote.append(tile);
      tile.addEventListener('click', () => { const video = tile.querySelector('video'); if (video && video.muted) { video.muted = false; playRemoteVideo(tile, video); } });
    }
    const video = tile.querySelector('video');
    video.autoplay = true; video.playsInline = true;
    // 新轨道（如后到的视频轨）加入同一 MediaStream 后，重新绑定以便元素开始渲染
    video.srcObject = null;
    video.srcObject = stream;
    playRemoteVideo(tile, video);
    const info = state.live.peerInfo.get(peerId);
    const label = tile.querySelector('[data-live-peer-label]');
    if (label && info) label.textContent = info.displayName + (info.screen ? ' · 共享屏幕' : '');
  }

  function playRemoteVideo(tile, video) {
    const attempt = video.play();
    if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {
      // 浏览器拦截带声音的自动播放时，先静音播放画面；点击画面即可开启声音
      video.muted = true;
      const label = tile.querySelector('[data-live-peer-label]');
      if (label && !label.textContent.includes('点击画面开启声音')) label.textContent += ' · 点击画面开启声音';
      const retry = video.play();
      if (retry && typeof retry.catch === 'function') retry.catch(() => { /* 忽略 */ });
    });
  }

  function createPeer(peerId) {
    const live = state.live;
    let entry = live.pcMap.get(peerId);
    if (entry) return entry;
    const pc = new RTCPeerConnection({ iceServers: [] });
    entry = { pc, pendingIce: [], makingOffer: false };
    live.pcMap.set(peerId, entry);
    if (live.localStream) for (const track of live.localStream.getTracks()) { try { pc.addTrack(track, live.localStream); } catch { /* ignore */ } }
    pc.onicecandidate = (event) => {
      if (event.candidate) sendLiveSignal(peerId, 'ice', { candidate: typeof event.candidate.toJSON === 'function' ? event.candidate.toJSON() : event.candidate }).catch(() => {});
    };
    pc.ontrack = (event) => {
      let stream = live.remoteStreams.get(peerId);
      if (!stream) { stream = new MediaStream(); live.remoteStreams.set(peerId, stream); }
      if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
      ensureRemoteTile(peerId, stream);
    };
    pc.onconnectionstatechange = () => {
      const peers = [...live.peerInfo.values()];
      const connected = [...live.pcMap.values()].filter((item) => item.pc.connectionState === 'connected').length;
      if (live.joined) setLiveStatusText('已加入视频会议 · 已连接 ' + connected + ' / ' + peers.length + ' 人');
      if (pc.connectionState === 'failed') closePeer(peerId);
    };
    return entry;
  }

  function closePeer(peerId) {
    const live = state.live;
    const entry = live.pcMap.get(peerId);
    if (entry) { try { entry.pc.close(); } catch { /* ignore */ } live.pcMap.delete(peerId); }
    live.remoteStreams.delete(peerId);
    const tile = liveStage()?.querySelector('[data-live-peer="' + peerId + '"]');
    if (tile) tile.remove();
  }

  async function sendLiveSignal(to, kind, payload) {
    return api('live-signal', { meetingId: state.live.meetingId, peerId: state.live.peerId, to, kind, payload });
  }

  async function makeOffer(peerId) {
    const entry = createPeer(peerId);
    if (entry.makingOffer || entry.pc.signalingState !== 'stable') return;
    entry.makingOffer = true;
    try {
      const offer = await entry.pc.createOffer();
      await entry.pc.setLocalDescription(offer);
      await sendLiveSignal(peerId, 'offer', { type: offer.type, sdp: offer.sdp });
    } finally { entry.makingOffer = false; }
  }

  async function handleLiveSignal(signal) {
    const live = state.live;
    const from = signal.from;
    if (!from || from === live.peerId) return;
    if (signal.kind === 'bye') { closePeer(from); return; }
    const entry = createPeer(from);
    const payload = signal.payload || {};
    if (signal.kind === 'offer') {
      if (typeof payload.sdp !== 'string') return;
      await entry.pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
      for (const ice of entry.pendingIce.splice(0)) { try { await entry.pc.addIceCandidate(ice); } catch { /* ignore */ } }
      const answer = await entry.pc.createAnswer();
      await entry.pc.setLocalDescription(answer);
      await sendLiveSignal(from, 'answer', { type: answer.type, sdp: answer.sdp });
      return;
    }
    if (signal.kind === 'answer') {
      if (typeof payload.sdp !== 'string' || entry.pc.signalingState !== 'have-local-offer') return;
      await entry.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
      for (const ice of entry.pendingIce.splice(0)) { try { await entry.pc.addIceCandidate(ice); } catch { /* ignore */ } }
      return;
    }
    if (signal.kind === 'ice') {
      const candidate = payload.candidate;
      if (!candidate) return;
      if (entry.pc.remoteDescription && entry.pc.remoteDescription.type) { try { await entry.pc.addIceCandidate(candidate); } catch { /* ignore */ } }
      else entry.pendingIce.push(candidate);
    }
  }

  function updateLivePeers(peers) {
    const live = state.live;
    live.peerInfo = new Map(peers.map((peer) => [peer.peerId, peer]));
    const el = find('[data-live-peers]');
    if (el) el.textContent = peers.length
      ? '在线：' + peers.map((peer) => peer.displayName + (peer.screen ? '（共享屏幕）' : '') + (peer.mic ? '' : '（静音）') + (peer.cam ? '' : '（关摄像头）')).join('、')
      : '等待其他参会人加入…';
    for (const [peerId, info] of live.peerInfo) {
      const label = find('[data-live-peer-label="' + peerId + '"]');
      if (label) label.textContent = info.displayName + (info.screen ? ' · 共享屏幕' : '');
    }
    const connected = [...live.pcMap.values()].filter((entry) => entry.pc.connectionState === 'connected').length;
    if (live.joined) setLiveStatusText('已加入视频会议 · 已连接 ' + connected + ' / ' + peers.length + ' 人');
  }

  async function pollLive() {
    const live = state.live;
    if (!live.joined || live.pollBusy) return;
    live.pollBusy = true;
    try {
      const result = await api('live-poll', { meetingId: live.meetingId, peerId: live.peerId });
      if (!live.joined) return;
      if (result.gone) {
        await leaveLive(true, false);
        if (state.detail) renderDetail();
        toast('视频会议已结束或已断开', 'error');
        return;
      }
      for (const signal of result.signals || []) { try { await handleLiveSignal(signal); } catch { /* ignore */ } }
      const peers = result.peers || [];
      live.peerInfo = new Map(peers.map((peer) => [peer.peerId, peer]));
      for (const peerId of [...live.pcMap.keys()]) { if (!live.peerInfo.has(peerId)) closePeer(peerId); }
      updateLivePeers(peers);
    } finally { live.pollBusy = false; }
  }

  async function joinLive() {
    if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('当前浏览器不支持 WebRTC 视频会议');
    const detail = state.detail; if (!detail) return;
    if (!detail.consentComplete) throw new Error('请先完成全体参会人录制告知同意');
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 10, max: 15 } } }); }
    catch (first) { try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { throw first; } }
    let joined;
    try { joined = await api('live-join', { meetingId: detail.meeting.id }); }
    catch (error) { for (const track of stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } } throw error; }
    const live = state.live;
    live.joined = true; live.meetingId = detail.meeting.id; live.peerId = joined.peerId;
    live.localStream = stream; live.camTrack = stream.getVideoTracks()[0] || null;
    live.camEnabled = !!live.camTrack; live.micEnabled = true; live.screenStream = null;
    if (live.camTrack) live.camTrack.addEventListener('ended', () => { if (state.live.localStream && state.live.joined) { state.live.camEnabled = false; setLiveStatusText('摄像头轨道已结束（继续音频会议）'); } });
    live.pcMap = new Map(); live.remoteStreams = new Map(); live.peerInfo = new Map(peers0(joined.peers)); live.pollBusy = false;
    live.pollMs = Number(joined.pollMs) || 800;
    ensureLiveStage(joined.self || { displayName: '我' });
    updateLivePeers(joined.peers || []);
    live.pollTimer = setInterval(() => { pollLive().catch(() => { /* 下一轮重试 */ }); }, live.pollMs);
    renderDetail();
    for (const peer of joined.peers || []) { try { await makeOffer(peer.peerId); } catch { /* 单个对端失败不影响其他 */ } }
    pollLive().catch(() => { /* ignore */ });
    toast('已加入视频会议（WebRTC 网格连接）', 'ok');
    function peers0(list) { return (list || []).map((peer) => [peer.peerId, peer]); }
  }

  async function leaveLive(silent, notifyServer = true) {
    const live = state.live;
    const wasJoined = live.joined; const meetingId = live.meetingId; const peerId = live.peerId;
    live.joined = false;
    if (live.pollTimer) { clearInterval(live.pollTimer); live.pollTimer = null; }
    for (const entry of live.pcMap.values()) { try { entry.pc.close(); } catch { /* ignore */ } }
    live.pcMap.clear(); live.remoteStreams.clear(); live.peerInfo = new Map();
    if (live.localStream) { for (const track of live.localStream.getTracks()) { try { track.stop(); } catch { /* ignore */ } } }
    live.localStream = null;
    if (live.screenStream) { for (const track of live.screenStream.getTracks()) { try { track.stop(); } catch { /* ignore */ } } }
    live.screenStream = null; live.camTrack = null; live.peerId = ''; live.meetingId = ''; live.micEnabled = true; live.camEnabled = true;
    const stage = liveStage(); if (stage) { stage.hidden = true; stage.replaceChildren(); }
    if (wasJoined && notifyServer && peerId && meetingId) { try { await api('live-leave', { meetingId, peerId }); } catch { /* ignore */ } }
    if (!silent) { toast('已离开视频会议', 'ok'); if (state.detail) renderDetail(); }
  }

  async function stopScreenShare() {
    const live = state.live; if (!live.screenStream) return;
    const display = live.screenStream; live.screenStream = null;
    for (const track of display.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
    for (const entry of live.pcMap.values()) {
      const sender = entry.pc.getSenders().find((item) => item.track === null || (item.track && item.track.kind === 'video'));
      if (sender) { try { await sender.replaceTrack(live.camTrack || null); } catch { /* ignore */ } }
    }
    try { await api('live-media', { meetingId: live.meetingId, peerId: live.peerId, mic: live.micEnabled, cam: live.camEnabled, screen: false }); } catch { /* ignore */ }
    renderDetail();
    toast('已停止共享屏幕', 'ok');
  }

  async function toggleScreenShare() {
    const live = state.live; if (!live.joined) return;
    if (live.screenStream) { await stopScreenShare(); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) throw new Error('当前浏览器不支持屏幕共享');
    const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const screenTrack = display.getVideoTracks()[0];
    live.screenStream = display;
    for (const [peerId, entry] of [...live.pcMap.entries()]) {
      const sender = entry.pc.getSenders().find((item) => item.track && item.track.kind === 'video');
      if (sender) { await sender.replaceTrack(screenTrack); }
      else { entry.pc.addTrack(screenTrack, display); await makeOffer(peerId); }
    }
    screenTrack.addEventListener('ended', () => { if (state.live.screenStream === display) stopScreenShare().catch(() => { /* ignore */ }); });
    try { await api('live-media', { meetingId: live.meetingId, peerId: live.peerId, mic: live.micEnabled, cam: live.camEnabled, screen: true }); } catch { /* ignore */ }
    renderDetail();
    toast('正在共享屏幕', 'ok');
  }

  async function toggleMic() {
    const live = state.live; if (!live.localStream) return;
    const track = live.localStream.getAudioTracks()[0]; if (!track) return;
    track.enabled = !track.enabled; live.micEnabled = track.enabled;
    try { await api('live-media', { meetingId: live.meetingId, peerId: live.peerId, mic: live.micEnabled, cam: live.camEnabled, screen: !!live.screenStream }); } catch { /* ignore */ }
    renderDetail();
  }

  async function toggleCam() {
    const live = state.live; if (!live.localStream) return;
    const tracks = live.localStream.getVideoTracks(); if (!tracks.length) return;
    const next = !tracks[0].enabled;
    for (const track of tracks) track.enabled = next;
    live.camEnabled = next;
    try { await api('live-media', { meetingId: live.meetingId, peerId: live.peerId, mic: live.micEnabled, cam: live.camEnabled, screen: !!live.screenStream }); } catch { /* ignore */ }
    renderDetail();
  }

  // ---------- 详情渲染 ----------
  function currentActor() {
    return state.list?.actor || state.detail?.meeting?.owner || '';
  }

  function button(label, attrs, cls) {
    return h('button', { type: 'button', class: cls || 'btn ghost small', ...attrs, text: label });
  }

  function renderDetail() {
    const detail = state.detail;
    if (!detail) { renderEmpty(); return; }
    const meeting = detail.meeting;
    const actor = currentActor();
    const nodes = [];

    // 概览
    const overviewButtons = [];
    if (detail.canManage && meeting.status === '草稿') overviewButtons.push(button('开始会议', { id: 'meeting-start', 'data-meeting-start': '' }, 'btn small'));
    if (detail.canManage && meeting.status === '进行中') overviewButtons.push(button('结束会议', { id: 'meeting-end', 'data-meeting-end': '' }, 'btn ghost small'));
    if (detail.canManage && meeting.status === '已结束' && !meeting.archived) overviewButtons.push(button('归档会议', { id: 'meeting-archive', 'data-meeting-archive': '' }, 'btn small'));
    if (meeting.archived) {
      overviewButtons.push(button('导出归档 JSON', { 'data-meeting-export': 'json' }));
      overviewButtons.push(button('导出归档文本', { 'data-meeting-export': 'text' }));
    }
    if (detail.minutes && detail.minutes.confirmed) overviewButtons.push(button('生成脱敏分享稿', { 'data-meeting-share': 'text' }));
    if (meeting.expired && detail.canManage) overviewButtons.push(button('清理到期媒体', { 'data-meeting-purge': '' }, 'btn danger small'));
    nodes.push(h('section', { class: 'card meeting-overview' },
      h('div', { class: 'spread' }, h('h2', { 'data-meeting-title': '', text: meeting.title }),
        h('span', { class: 'meeting-badge', 'data-meeting-status': '', text: meeting.status + ' · ' + meeting.level })),
      h('p', { class: 'sub-text', text: `日期 ${meeting.scheduledAt || meeting.created.slice(0, 10)} · 发起人 ${meeting.ownerName} · 主持人 ${meeting.chair || meeting.ownerName} · 参会 ${meeting.participantNames.join('、') || '仅发起人'} · 保存至 ${meeting.retentionUntil}` + (meeting.archived ? ' · 已归档（内容只读）' : '') }),
      meeting.agenda ? h('p', { class: 'meeting-agenda', text: '议程：' + meeting.agenda.replace(/\n/g, ' / ') }) : null,
      meeting.caseId ? h('p', { class: 'sub-text', text: '关联案卷：' + meeting.caseId + ' · 关联资料 ' + meeting.materials.length + ' 份' }) : null,
      overviewButtons.length ? h('div', { class: 'btn-row mt8' }, overviewButtons) : null,
      detail.archive ? h('p', { class: 'sub-text', text: `归档时间 ${detail.archive.created} · 摘要 ${detail.archive.digest.slice(0, 24)}…` }) : null));

    // 录制告知同意
    const consentedCount = detail.consents.filter((item) => item.consented).length;
    const mine = detail.consents.find((item) => item.username === actor);
    const consentBox = h('details', { class: 'card', 'data-consent-panel': '' },
      h('summary', { text: `录制告知与同意（${consentedCount}/${detail.consents.length}）` }),
      h('p', { class: 'sub-text', text: '告知说明：' + (meeting.consentNote || '（未填写）') }),
      h('div', { class: 'meeting-consents' }, detail.consents.map((item) => h('span', { class: 'meeting-consent' + (item.consented ? ' ok' : ''), text: `${item.consented ? '✓' : '○'} ${item.displayName}（${item.role}）${item.consented ? ' ' + item.consentedAt.slice(11, 16) : ' 待确认'}` }))),
      mine && !mine.consented ? h('div', { class: 'btn-row mt8' }, button('我已知情并同意录音录像', { id: 'meeting-consent-confirm', 'data-consent-confirm': '' }, 'btn small')) : null);
    if (!detail.consentComplete) consentBox.open = true;
    nodes.push(consentBox);

    // 录制
    const recPanel = h('details', { class: 'card', 'data-record-panel': '' },
      h('summary', { text: `录音 / 录像 / 录屏与上传（${detail.recordings.length} 个）` }),
      h('p', { class: 'meeting-rec-state', 'data-rec-state': '', role: 'status', text: state.localRec ? '● ' + (state.localRec.recorder?.state === 'paused' ? '已暂停录制' : '录制中') + '：' + (state.localRec.kind === 'audio' ? '录音' : state.localRec.kind === 'video' ? '录像' : '录屏') : (detail.consentComplete ? '未在录制（已满足告知同意）' : '未在录制（请先完成全体参会人同意）') }));
    if (detail.canRecord && !state.localRec) {
      recPanel.append(h('div', { class: 'btn-row mt8' },
        button('开始录音', { id: 'rec-audio', 'data-rec-start': 'audio' }, 'btn small'),
        button('开始录像', { id: 'rec-video', 'data-rec-start': 'video' }, 'btn small'),
        button('开始录屏', { id: 'rec-screen', 'data-rec-start': 'screen' }, 'btn small'),
        h('label', { class: 'btn ghost small meeting-upload-label' }, '上传音视频文件', h('input', { type: 'file', accept: 'audio/*,video/*', 'data-meeting-upload': '', class: 'meeting-file-input' }))),
        h('p', { class: 'sub-text', text: '录音/录像/录屏会在浏览器请求麦克风、摄像头或屏幕权限；分片每 2 秒上传保存，刷新页面后可继续（断点续存）。上传文件每片 1 MB，自动加密入库。' }),
        h('p', { class: 'sub-text', 'data-upload-status': '', role: 'status' }));
    } else if (detail.canRecord && state.localRec) {
      recPanel.append(h('div', { class: 'btn-row mt8' },
        button('暂停', { id: 'rec-pause', 'data-rec-pause': '' }, 'btn ghost small'),
        button('继续', { id: 'rec-resume', 'data-rec-resume': '' }, 'btn ghost small'),
        button('结束并保存', { id: 'rec-stop', 'data-rec-stop': '' }, 'btn small'),
        button('放弃', { id: 'rec-cancel', 'data-rec-cancel': '' }, 'btn danger small')));
    } else if (detail.meeting.status !== '进行中' && detail.canManage && !meeting.archived) {
      recPanel.append(h('p', { class: 'sub-text', text: '提示：开始会议后才能开始录制。' }));
    }
    if (detail.recordings.length) {
      recPanel.append(h('div', { class: 'meeting-reclist' }, detail.recordings.map((rec) => h('div', { class: 'meeting-recrow' },
        h('span', { text: `${rec.kindLabel} · ${rec.name} · ${kb(rec.size)} · ${mmss(rec.durationMs)} · ${rec.status === 'ready' ? '已保存' : rec.status === 'paused' ? '已暂停' : '录制中'}` }),
        h('span', { class: 'btn-row' },
          rec.status === 'ready' ? button('播放', { 'data-rec-play': rec.id }) : null,
          rec.status === 'ready' ? h('a', { class: 'btn ghost small', href: rec.mediaUrl + '?download=1', 'data-rec-download': rec.id, text: '下载' }) : null,
          rec.status === 'ready' && detail.canManage ? button('删除', { 'data-rec-delete': rec.id }, 'btn danger small') : null)))));
    }
    if (!detail.consentComplete && detail.canRecord) recPanel.open = true;
    nodes.push(recPanel);

    // 会议室设备联动（WS63 指示灯 / 实体按键）
    const dev = detail.device || { light: { configured: false, port: '', device: '', pin: null, error: '未配置' }, button: { configured: false, port: '', device: '', ttlSec: 0, error: '未配置' } };
    const devicePanel = h('details', { class: 'card', 'data-device-panel': '' },
      h('summary', { text: `会议室设备联动（WS63 指示灯${dev.light.configured ? '已配置' : '未配置'} / 实体按键${dev.button.configured ? '已配置' : '未配置'}）` }),
      h('p', { class: 'sub-text', text: '录制指示灯：录制开始/继续点亮（默认 IO13 板载 LED，可配 SAFE_OFFICE_MEETING_LIGHT_PIN=12 改 IO12 继电器），暂停/结束/放弃/结束会议熄灭。实体按键：复用已烧录的 WS63 确认固件（OLED 显示 REC START/PAUSE/RESUME/STOP，KEY2 短按批准 / 长按取消）；WS63 没有麦克风，音频仍由电脑浏览器采集。' }),
      h('p', { class: 'sub-text', text: `指示灯：${dev.light.configured ? dev.light.device + ' @ ' + dev.light.port + ' · IO' + dev.light.pin : (dev.light.error || '未配置')}` }),
      h('p', { class: 'sub-text', text: `实体按键：${dev.button.configured ? dev.button.device + ' @ ' + dev.button.port + ' · TTL ' + dev.button.ttlSec + 's' : (dev.button.error || '未配置')}` }),
      h('p', { class: 'sub-text', 'data-device-state': '', role: 'status', text: '设备状态：' + (dev.light.configured || dev.button.configured ? '已配置（硬件未插入时操作会返回串口错误并记入审计）' : '未配置设备（在 config.env 设置 SAFE_OFFICE_MEETING_LIGHT_PORT / SAFE_OFFICE_MEETING_BUTTON_PORT）') }));
    if (detail.canManage) {
      devicePanel.append(h('div', { class: 'btn-row mt8' },
        button('打开录制指示灯', { 'data-device-light': 'on', disabled: !dev.light.configured }, 'btn ghost small'),
        button('关闭录制指示灯', { 'data-device-light': 'off', disabled: !dev.light.configured }, 'btn ghost small'),
        h('span', { class: 'sub-text', text: '手动测试指示灯' })));
      if (meeting.status === '进行中') {
        const purpose = state.localRec ? (state.localRec.recorder?.state === 'paused' ? 'resume' : 'pause') : 'start';
        const labels = { start: '等待 WS63 按键开始录音', pause: '等待 WS63 按键暂停录制', resume: '等待 WS63 按键继续录制', stop: '等待 WS63 按键结束并保存' };
        devicePanel.append(h('div', { class: 'btn-row mt8' },
          button(labels[purpose], { 'data-device-button': purpose, disabled: !dev.button.configured }, 'btn small'),
          state.localRec ? button(labels.stop, { 'data-device-button': 'stop', disabled: !dev.button.configured }, 'btn ghost small') : null,
          h('span', { class: 'sub-text', text: '点击后等待板端 KEY2 短按批准（长按取消），批准后在浏览器执行对应录制动作' })));
      }
    }
    nodes.push(devicePanel);

    // 视频会议与屏幕共享
    const liveActive = state.live.joined && state.live.meetingId === meeting.id;
    const livePanel = h('details', { class: 'card', 'data-live-panel': '' },
      h('summary', { text: `视频会议与屏幕共享（在线 ${detail.livePeers || 0} 人）` }));
    if (!detail.consentComplete) livePanel.append(h('p', { class: 'sub-text', text: '完成全体参会人录制告知同意并开始会议后，可加入多人视频会议。' }));
    else if (meeting.status !== '进行中') livePanel.append(h('p', { class: 'sub-text', text: '会议进行中时可加入多人视频会议。' }));
    else {
      livePanel.append(h('p', { class: 'sub-text', text: '多人音视频通话采用浏览器 WebRTC 网格连接（最多 8 人，演示级，无媒体服务器）：音视频点对点传输；需要摄像头/麦克风授权，也可共享屏幕。' }));
      if (!liveActive) livePanel.append(h('div', { class: 'btn-row mt8' }, button('加入视频会议', { id: 'live-join', 'data-live-join': '' }, 'btn small')));
      else livePanel.append(h('div', { class: 'btn-row mt8' },
        button(state.live.micEnabled ? '关闭麦克风' : '打开麦克风', { 'data-live-mic': '' }),
        button(state.live.camEnabled ? '关闭摄像头' : '打开摄像头', { 'data-live-cam': '' }),
        button(state.live.screenStream ? '停止共享屏幕' : '共享屏幕', { id: 'live-screen', 'data-live-screen': '' }, 'btn small'),
        button('离开视频会议', { 'data-live-leave': '' }, 'btn danger small')));
      livePanel.append(h('p', { class: 'sub-text', 'data-live-status': '', role: 'status', text: liveActive ? '已加入视频会议' : '未加入' }),
        h('p', { class: 'sub-text', 'data-live-peers': '', text: liveActive ? (detail.livePeers > 1 ? '正在获取参会人…' : '等待其他参会人加入…') : '' }));
    }
    nodes.push(livePanel);

    // 参会邀请、扫码签到与会议终端
    const joinInfo = detail.join;
    const invitePanel = h('details', { class: 'card', 'data-join-panel': '' },
      h('summary', { text: `参会邀请、扫码签到与会议终端（已签到 ${detail.checkins.length} 人）` }));
    if (joinInfo && joinInfo.checkinQr) {
      invitePanel.append(h('div', { class: 'meeting-join-grid' },
        h('div', {}, h('h3', { text: '手机扫码签到' }),
          h('img', { class: 'meeting-qr', 'data-checkin-qr': '', alt: '会议签到二维码', src: joinInfo.checkinQr }),
          h('p', { class: 'sub-text meeting-url', 'data-checkin-url': '', text: joinInfo.checkinUrl }),
          h('p', { class: 'sub-text', text: '手机需与电脑在同一局域网；以 npm run start:lan 启动后二维码自动使用局域网地址。' })),
        h('div', {}, h('h3', { text: '会议终端（大屏 / OpenHarmony 平板）' }),
          h('img', { class: 'meeting-qr', 'data-terminal-qr': '', alt: '会议终端二维码', src: joinInfo.terminalQr }),
          h('p', { class: 'sub-text meeting-url', 'data-terminal-url': '', text: joinInfo.terminalUrl }))));
      invitePanel.append(h('div', { class: 'btn-row mt8' },
        button('生成全员参会邀请', { 'data-invite-create': '' }, 'btn small'),
        h('span', { class: 'sub-text', text: '为发起人和参会人生成个人邀请链接/二维码（签到、查看已确认纪要、提交本人督办任务），有效期至后天。' })));
      if ((joinInfo.invites || []).length) {
        invitePanel.append(h('h3', { text: '个人邀请' }), h('div', { 'data-invite-list': '' }, joinInfo.invites.map((inv) => h('div', { class: 'meeting-recrow', 'data-invite-item': inv.id },
          h('span', { text: `${inv.name} · ${inv.status === 'accepted' ? '已接受' : '待接受'} · 有效至 ${String(inv.expires).slice(0, 10)}` }),
          h('span', { class: 'btn-row' },
            inv.qr ? h('details', { class: 'meeting-invite-qr' }, h('summary', { text: '二维码' }), h('img', { class: 'meeting-qr meeting-qr-sm', src: inv.qr, alt: '参会邀请二维码' }), h('p', { class: 'sub-text meeting-url', text: inv.url })) : null,
            button('撤销', { 'data-invite-revoke': inv.id }, 'btn danger small'))))));
      }
    } else if (joinInfo && joinInfo.inviteUrl) {
      invitePanel.append(h('div', { 'data-invite-self': '' }, h('p', { class: 'sub-text', text: '我的参会邀请：' }),
        joinInfo.inviteQr ? h('img', { class: 'meeting-qr', src: joinInfo.inviteQr, alt: '我的参会邀请二维码' }) : null,
        h('p', { class: 'sub-text meeting-url', text: joinInfo.inviteUrl })));
    }
    invitePanel.append(h('h3', { text: `已签到（${detail.checkins.length}）` }),
      h('div', { 'data-checkin-list': '' }, detail.checkins.length
        ? detail.checkins.map((item) => h('p', { class: 'sub-text', text: `${item.name}${item.username ? '（' + item.username + '）' : ''} · ${({ qr: '扫码', invite: '邀请链接', manual: '手动' })[item.via] || item.via} · ${item.created.slice(11, 16)}` }))
        : h('p', { class: 'sub-text', text: '暂无签到。参会人扫描上方二维码或打开个人邀请链接即可签到。' })));
    nodes.push(invitePanel);

    // 转写
    const transcriptPanel = h('details', { class: 'card', 'data-transcript-panel': '' },
      h('summary', { text: `语音转文字与时间轴回放（${detail.transcript.length} 段）` }));
    const hasReadyRecording = detail.recordings.some((rec) => rec.status === 'ready');
    if (detail.canManage && hasReadyRecording && (detail.asr.offlineConfigured || detail.asr.configured)) {
      const ready = readyRecordings();
      const cloudDisabled = meeting.level === '机密' || !ready.some((rec) => /\.(wav|mp3|m4a)$/i.test(rec.name));
      const transcribeRow = h('div', { class: 'btn-row mt8' });
      if (detail.asr.offlineConfigured) transcribeRow.append(button('离线转写当前录音（本机命令，音频不出端）', { id: 'transcribe-offline', 'data-transcribe-offline': '' }, 'btn small'));
      if (detail.asr.configured) transcribeRow.append(button(cloudDisabled ? '云端转写（当前录音不支持或为机密会议）' : '云端转写当前录音（音频将发送至云端 ASR）', { id: 'transcribe-cloud', 'data-transcribe-cloud': '', disabled: cloudDisabled }, 'btn ghost small'));
      transcriptPanel.append(transcribeRow);
      if (detail.asr.offlineConfigured) transcriptPanel.append(h('p', { class: 'sub-text', text: '离线转写：调用本机 SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD（如 whisper.cpp），音频不出端；模型权重需自行准备。默认可直接导入本地转写稿。' }));
      else transcriptPanel.append(h('p', { class: 'sub-text', text: '默认本地转写：可粘贴本地工具/人工转写稿，音频不出端。' }));
    } else {
      transcriptPanel.append(h('p', { class: 'sub-text', text: meeting.level === '机密' ? '机密会议：禁用云端转写，请使用本地转写稿导入' + (detail.asr.offlineConfigured ? '或本机离线转写命令' : '') + '。' : '本地转写：粘贴本地工具或人工转写稿（音频不出端）。未配置云端 ASR / 离线转写命令时不提供自动转写。' }));
    }
    if (detail.canManage) {
      transcriptPanel.append(h('div', { class: 'btn-row mt8' },
        h('label', { class: 'meeting-check' }, h('input', { type: 'checkbox', 'data-live-transcribe': '' }), ' 实时转写（浏览器语音识别）'),
        h('input', { class: 'input meeting-input-sm', 'data-live-speaker': '', placeholder: '当前发言人', value: detail.consents.find((item) => item.username === actor)?.displayName || '发言人1' }),
        h('span', { class: 'sub-text', 'data-live-state': '', role: 'status', text: '未开启' })));
      transcriptPanel.append(h('label', { class: 'label mt12', for: 'transcript-text' }, '导入转写稿（支持 [00:01:23] 发言人：内容）'));
      const ta = h('textarea', { class: 'input', id: 'transcript-text', 'data-transcript-text': '', rows: '3', placeholder: '[00:00:12] 李娜：这个项目预算由50万元调整为80万元，下周直接付款。' });
      transcriptPanel.append(ta, h('div', { class: 'btn-row mt8' },
        h('button', { type: 'button', class: 'btn small', id: 'transcript-import', 'data-transcript-import': '', text: '导入转写稿' }),
        h('span', { class: 'sub-text', text: '无发言人标签时按轮次区分为 发言人A / 发言人B；无时间戳按语速估算。' })));
      transcriptPanel.append(h('div', { class: 'btn-row mt8' },
        h('input', { class: 'input meeting-input-sm', 'data-seg-time': '', placeholder: '时间 mm:ss（留空=当前播放位置）' }),
        h('input', { class: 'input meeting-input-sm', 'data-seg-speaker': '', placeholder: '发言人' }),
        h('input', { class: 'input meeting-input-sm meeting-input-wide', 'data-seg-text': '', placeholder: '手写一条发言…' }),
        h('button', { type: 'button', class: 'btn small', 'data-seg-add': '', text: '添加发言' })));
      transcriptPanel.append(h('div', { class: 'btn-row mt8' },
        h('input', { class: 'input meeting-input-sm', 'data-relabel-from': '', placeholder: '原发言人' }),
        h('input', { class: 'input meeting-input-sm', 'data-relabel-to': '', placeholder: '新发言人' }),
        h('button', { type: 'button', class: 'btn ghost small', 'data-relabel': '', text: '重命名发言人' })));
    }
    const segList = h('div', { class: 'meeting-segs', 'data-transcript-list': '' });
    if (!detail.transcript.length) segList.append(h('p', { class: 'sub-text', text: '暂无转写。导入转写稿或添加发言后，点击任意一段可跳转到录音/录像对应位置。' }));
    for (const seg of detail.transcript) {
      const row = h('button', { type: 'button', class: 'meeting-seg', 'data-seg-id': seg.id, 'data-seg-ms': seg.startMs, 'data-seg-rec': seg.recordingId || '' },
        h('span', { class: 'mono', text: '[' + mmss(seg.startMs) + ']' }),
        h('strong', { text: seg.speaker + '：' }),
        h('span', { text: seg.text }),
        h('small', { class: 'sub-text', text: ' ' + ({ manual: '手写', asr: '云端转写', 'asr-local': '离线转写', import: '导入', realtime: '实时' })[seg.source] || seg.source }));
      if (detail.canManage) {
        const del = h('button', { type: 'button', class: 'btn ghost small', 'data-seg-del': seg.id, text: '删' });
        row.append(' ', del);
      }
      segList.append(row);
    }
    transcriptPanel.append(segList);
    nodes.push(transcriptPanel);

    // 纪要
    const minutes = detail.minutes;
    const minutesPanel = h('details', { class: 'card', 'data-minutes-panel': '' },
      h('summary', { text: `AI 会议纪要（${minutes ? (minutes.confirmed ? '已确认生效' : '待人工确认') + ' · v' + minutes.version : '未生成'}）` }));
    if (detail.canManage && !meeting.archived) {
      minutesPanel.append(h('div', { class: 'btn-row mt8' },
        button('生成纪要（本地规则）', { id: 'minutes-generate', 'data-minutes-generate': '' }, 'btn small'),
        button(detail.llm.cloud && meeting.level !== '机密' ? 'AI 生成（真实模型）' : 'AI 生成（未配置/机密不可用）', { id: 'minutes-ai', 'data-minutes-ai': '', disabled: !detail.llm.cloud || meeting.level === '机密' }),
        h('span', { class: 'sub-text', 'data-minutes-status': '', role: 'status', text: minutes ? (minutes.confirmed ? `已人工确认生效（${minutes.confirmedBy} · ${minutes.confirmedAt.slice(0, 16).replace('T', ' ')}）` : '待人工确认：决议与待办尚未生效，不进入知识库与催办') : '尚未生成纪要' })));
    } else {
      minutesPanel.append(h('p', { class: 'sub-text', 'data-minutes-status': '', role: 'status', text: minutes ? (minutes.confirmed ? '已人工确认生效' : '待人工确认') : '尚未生成纪要' }));
    }
    if (minutes) {
      const structured = minutes.structured || {};
      const topicsBox = h('div', { class: 'meeting-topics' });
      for (const topic of structured.topics || []) {
        topicsBox.append(h('div', { class: 'meeting-topic' }, h('strong', { text: topic.title }),
          h('ul', {}, (topic.points || []).map((point) => h('li', {}, h('button', { type: 'button', class: 'meeting-link', 'data-seek-ms': point.startMs || 0, 'data-seek-rec': '', text: point.speaker ? `${point.speaker}（${mmss(point.startMs)}）：` : '' }), point.text)))));
      }
      minutesPanel.append(h('h3', { text: '议题与讨论要点' }), topicsBox);
      const decBox = h('div', { 'data-min-decisions': '' });
      (detail.decisions || []).forEach((item, index) => {
        if (detail.canManage && !minutes.confirmed && !meeting.archived) {
          decBox.append(h('div', { class: 'btn-row meeting-editrow' },
            h('input', { class: 'input meeting-input-wide', 'data-min-dec': index, value: item.text }),
            h('button', { type: 'button', class: 'btn ghost small', 'data-min-dec-del': index, text: '移除' })));
        } else {
          decBox.append(h('p', {}, h('button', { type: 'button', class: 'meeting-link', 'data-seek-ms': item.startMs || 0, 'data-seek-rec': '', text: `[${mmss(item.startMs)}] ` }), item.text + (item.status !== '有效' ? '（' + item.status + '）' : '')));
        }
      });
      minutesPanel.append(h('h3', { text: '会议决议' + (minutes.confirmed ? '' : '（草稿，待确认）') }), decBox.children.length ? decBox : h('p', { class: 'sub-text', text: '暂无决议' }));
      const taskBox = h('div', { 'data-min-tasks': '' });
      (detail.tasks || []).forEach((task, index) => {
        if (detail.canManage && !minutes.confirmed && !meeting.archived) {
          const select = h('select', { class: 'select meeting-input-sm', 'data-min-task-assignee': index },
            h('option', { value: '', text: '待指定' }),
            (detail.users || []).map((user) => h('option', { value: user.username, text: user.displayName || user.username })));
          select.value = task.assignee || '';
          taskBox.append(h('div', { class: 'btn-row meeting-editrow' },
            h('input', { class: 'input meeting-input-wide', 'data-min-task-title': index, value: task.title }),
            select,
            h('input', { class: 'input meeting-input-sm', type: 'date', 'data-min-task-due': index, value: task.due }),
            h('button', { type: 'button', class: 'btn ghost small', 'data-min-task-del': index, text: '移除' })));
        } else {
          taskBox.append(h('p', { class: 'sub-text', text: `责任人 ${task.assigneeName || '待指定'} · 截止 ${task.due} · ${task.title}` }));
        }
      });
      minutesPanel.append(h('h3', { text: '待办事项' }), taskBox.children.length ? taskBox : h('p', { class: 'sub-text', text: '暂无待办' }));
      if (detail.canManage && !minutes.confirmed && !meeting.archived) {
        minutesPanel.append(h('div', { class: 'btn-row mt8' },
          button('添加决议', { 'data-min-dec-add': '' }),
          button('添加待办', { 'data-min-task-add': '' }),
          button('保存修改', { 'data-minutes-save': '' }),
          button('确认决议与待办生效', { id: 'minutes-confirm', 'data-minutes-confirm': '' }, 'btn small')));
      }
      const raw = h('details', { class: 'meeting-raw' }, h('summary', { text: '查看纪要全文' }), h('pre', { 'data-minutes-text': '', text: minutes.text }));
      minutesPanel.append(raw);
    }
    nodes.push(minutesPanel);

    // 会议智能审查
    const latestReview = (detail.reviews || [])[0] || null;
    const reviewPanel = h('details', { class: 'card', 'data-review-panel': '' },
      h('summary', { text: `会议智能审查（${latestReview ? latestReview.findings.length + ' 项 · 评分 ' + latestReview.score + ' ' + (latestReview.summary?.level || '') : '未审查'}）` }));
    reviewPanel.append(h('div', { class: 'btn-row mt8' },
      button('运行智能审查', { id: 'meeting-review', 'data-meeting-review': '' }, 'btn small'),
      h('span', { class: 'sub-text', text: '检查金额变动、审批依据、付款条件、合规风险、跨会议决议冲突与原始发言依据；对照会议关联资料与既有决议。' })));
    if (latestReview) {
      const list = h('div', { class: 'meeting-findings', 'data-review-findings': '' });
      for (const finding of latestReview.findings) {
        const riskClass = ({ 严重: 'critical', 高: 'high', 中: 'mid', 低: 'low', 提示: 'info' })[finding.risk] || 'info';
        const evidence = (finding.evidence || []).map((item) => h('li', { text: `${item.kind || '依据'} · ${item.title || item.meetingTitle || ''}${item.date ? '（' + item.date + '）' : ''}${item.quote ? '：“' + item.quote + '”' : ''}` }));
        list.append(h('article', { class: 'meeting-finding risk-' + riskClass, 'data-finding-rule': finding.rule, 'data-finding-risk': finding.risk },
          h('div', { class: 'meeting-finding-head' }, h('strong', { text: `${finding.risk} · ${finding.category} · ${finding.label}` }),
            finding.startMs || finding.speaker ? h('button', { type: 'button', class: 'btn ghost small', 'data-seek-ms': finding.startMs || 0, 'data-seek-rec': '', 'data-seek-source': 'finding', text: `回听 ${mmss(finding.startMs)}${finding.speaker ? ' · ' + finding.speaker : ''}` }) : null),
          h('p', { text: finding.detail }),
          finding.quote ? h('blockquote', { class: 'meeting-quote', text: '“' + finding.quote + '”' }) : null,
          evidence.length ? h('ul', { class: 'meeting-evidence' }, evidence) : null,
          finding.action ? h('p', { class: 'sub-text', text: '建议：' + finding.action }) : null));
      }
      if (!latestReview.findings.length) list.append(h('p', { class: 'sub-text', text: '未发现明显风险。' }));
      reviewPanel.append(list, h('p', { class: 'sub-text', text: `审查时间 ${latestReview.created.slice(0, 16).replace('T', ' ')} · ${latestReview.actor} · 评分 ${latestReview.score}（${latestReview.summary?.label || ''}）` }));
    }
    nodes.push(reviewPanel);

    // 督办
    const openTasks = detail.tasks.filter((task) => task.status !== '已完成' && task.status !== '已取消').length;
    const taskPanel = h('details', { class: 'card', 'data-tasks-panel': '' },
      h('summary', { text: `会议任务督办（未完成 ${openTasks} / 共 ${detail.tasks.length}）` }));
    if (detail.notices.length) {
      taskPanel.append(h('div', { class: 'meeting-notices', 'data-task-notices': '' }, detail.notices.slice().reverse().map((notice) => h('p', { class: 'sub-text', text: `${notice.created.slice(0, 16).replace('T', ' ')} · ${notice.kind} → ${notice.assignee}：${notice.message}` }))));
    } else {
      taskPanel.append(h('p', { class: 'sub-text', 'data-task-notices': '', text: '暂无催办/到期提醒记录（到期前 3 天、当日、逾期每日推送一次，需配置 VAPID 推送）。' }));
    }
    if (!detail.tasks.length) taskPanel.append(h('p', { class: 'sub-text', text: '暂无督办任务（确认纪要后从待办生成）。' }));
    for (const task of detail.tasks) {
      const statusClass = task.status === '已完成' ? 'ok' : task.overdue ? 'overdue' : task.dueSoon ? 'soon' : '';
      const controls = [];
      if (task.confirmed && task.status === '待办' && (task.assignee === actor || detail.canManage)) controls.push(button('提交完成', { 'data-task-done': task.id }, 'btn small'));
      if (task.confirmed && task.status === '待复核' && detail.canManage) {
        controls.push(button('确认完成', { 'data-task-confirm': task.id }, 'btn small'));
        controls.push(button('退回', { 'data-task-return': task.id }, 'btn ghost small'));
      }
      if (task.confirmed && task.status === '待办' && detail.canManage) controls.push(button('催办', { 'data-task-remind': task.id }, 'btn ghost small'));
      taskPanel.append(h('div', { class: 'meeting-task', 'data-task-id': task.id },
        h('div', { class: 'meeting-task-head' },
          h('strong', { text: task.title }),
          h('span', { class: 'meeting-task-status ' + statusClass, 'data-task-status': task.id, text: `${task.label}${task.confirmed ? '' : ' · 未确认'}` })),
        h('p', { class: 'sub-text', text: `责任人 ${task.assigneeName || '待指定'} · 截止 ${task.due} · 催办 ${task.remindCount} 次${task.note ? ' · 备注：' + task.note : ''}` }),
        controls.length || task.startMs ? h('div', { class: 'btn-row' },
          controls,
          task.startMs ? h('button', { type: 'button', class: 'btn ghost small', 'data-seek-ms': task.startMs, 'data-seek-rec': '', text: '回听 ' + mmss(task.startMs) }) : null) : null));
    }
    nodes.push(taskPanel);

    // 知识查询
    const searchPanel = h('details', { class: 'card', 'data-knowledge-panel': '' },
      h('summary', { text: '跨会议智能查询' }),
      h('div', { class: 'btn-row mt8' },
        h('input', { class: 'input meeting-input-wide', 'data-meeting-query': '', id: 'meeting-query', placeholder: '例如：上次会议确定的采购预算是多少？' }),
        h('button', { type: 'button', class: 'btn small', id: 'meeting-search', 'data-meeting-search': '', text: '查询' })),
      h('div', { class: 'btn-row mt8' },
        button('上次会议确定的采购预算是多少？', { 'data-query-preset': '上次会议确定的采购预算是多少？' }),
        button('哪次会议同意修改合同？', { 'data-query-preset': '哪次会议同意修改合同？' }),
        button('上个月有哪些会议决议尚未完成？', { 'data-query-preset': '上个月有哪些会议决议尚未完成？' }),
        button('本次会议决定与之前的决定是否冲突？', { 'data-query-preset': '本次会议决定与之前的决定是否冲突？' })),
      h('p', { class: 'meeting-answer', 'data-search-answer': '', role: 'status', text: '回答附带会议日期、原始发言、时间戳与回放入口。' }),
      h('div', { 'data-search-hits': '' }));
    if (state.search) renderSearchResults(searchPanel);
    nodes.push(searchPanel);

    // 附件、归档、时间线
    const attachPanel = h('details', { class: 'card', 'data-archive-panel': '' },
      h('summary', { text: `附件、归档与时间线（${detail.attachments.length} 个附件）` }),
      h('p', { class: 'sub-text', text: `媒体与附件加密存储；保存期限至 ${meeting.retentionUntil}${meeting.expired ? '（已到期，可清理）' : ''}。下载与访问均写入审计链。` }));
    if (detail.canManage && !meeting.archived) {
      attachPanel.append(h('div', { class: 'btn-row mt8' }, h('label', { class: 'btn ghost small meeting-upload-label' }, '上传会议附件（≤2 MB）', h('input', { type: 'file', accept: '.pdf,.png,.jpg,.jpeg,.gif,.webp,.txt,.md,.csv,.docx,.xlsx,.pptx,.zip', 'data-attach-file': '', class: 'meeting-file-input' }))));
    }
    for (const att of detail.attachments) {
      attachPanel.append(h('div', { class: 'meeting-recrow' }, h('span', { text: `${att.name} · ${kb(att.size)}` }),
        h('span', { class: 'btn-row' }, h('a', { class: 'btn ghost small', href: att.url, 'data-attach-download': att.id, text: '下载' }),
          detail.canManage && !meeting.archived ? button('删除', { 'data-attach-delete': att.id }, 'btn danger small') : null)));
    }
    if (!detail.attachments.length) attachPanel.append(h('p', { class: 'sub-text', text: '暂无会议附件。' }));
    attachPanel.append(h('h3', { text: '会议时间线' }), h('div', { class: 'meeting-events' }, (detail.events || []).slice(-10).reverse().map((event) => h('p', { class: 'sub-text', text: `${event.created.slice(0, 16).replace('T', ' ')} · ${event.actor} · ${event.action}${event.note ? ' · ' + event.note : ''}` }))));
    nodes.push(attachPanel);

    detailEl.replaceChildren(...nodes);
  }

  function renderSearchResults(panel) {
    const result = state.search;
    const answer = panel.querySelector('[data-search-answer]');
    const box = panel.querySelector('[data-search-hits]');
    if (!answer || !box) return;
    answer.textContent = result.answer || '';
    const nodes = [];
    for (const hit of result.hits || []) {
      const line = h('div', { class: 'meeting-hit' },
        h('strong', { text: `${hit.type || '结果'} · ${hit.date || ''}《${hit.meetingTitle || ''}》 ` }),
        h('span', { text: hit.text || '' }),
        h('span', { class: 'sub-text', text: (hit.speaker ? ` · ${hit.speaker}（${mmss(hit.startMs)}）` : '') + (hit.due ? ` · 截止 ${hit.due}` : '') }),
        hit.meetingId && (hit.recordingId || hit.startMs) ? h('button', { type: 'button', class: 'btn ghost small', 'data-search-play': hit.meetingId, 'data-search-rec': hit.recordingId || '', 'data-search-ms': hit.startMs || 0, text: '回听' }) : null);
      if (hit.detail) line.append(h('p', { class: 'sub-text', text: hit.detail }));
      nodes.push(line);
    }
    if (!nodes.length) nodes.push(h('p', { class: 'sub-text', text: '没有匹配的已确认会议记录。' }));
    box.replaceChildren(...nodes);
  }

  // ---------- 动作分派 ----------
  async function act(buttonEl, fn) {
    if (buttonEl) buttonEl.disabled = true;
    try { await fn(); } catch (error) { toast(error.message, 'error'); }
    finally { if (buttonEl && buttonEl.isConnected) buttonEl.disabled = false; }
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    if (!q) throw new Error('请输入要查询的会议内容');
    const result = await api('search', { query: q, meetingId: state.detail?.meeting?.id || '' });
    state.search = result;
    const panel = find('[data-knowledge-panel]');
    if (panel) renderSearchResults(panel);
  }

  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const hit = (selector) => target.closest(selector);
    let node;
    if ((node = hit('[data-meeting-open]'))) {
      const id = node.dataset.meetingOpen;
      if (id && id !== state.selected) openMeeting(id).catch((error) => toast(error.message, 'error'));
      return;
    }
    if ((node = hit('[data-meeting-start]'))) { act(node, async () => applyDetail(await api('start', { id: state.detail.meeting.id }))); return; }
    if ((node = hit('[data-meeting-end]'))) { act(node, async () => { if (state.live.joined) await leaveLive(true); applyDetail(await api('end', { id: state.detail.meeting.id })); }); return; }
    if ((node = hit('[data-consent-confirm]'))) { act(node, async () => applyDetail(await api('consent-confirm', { id: state.detail.meeting.id }))); return; }
    if ((node = hit('[data-meeting-review]'))) { act(node, async () => { const result = await api('review', { meetingId: state.detail.meeting.id }); applyDetail(result); toast(`审查完成：${result.findings.length} 项 · 评分 ${result.score}`, result.findings.length ? 'ok' : 'ok'); }); return; }
    if ((node = hit('[data-meeting-archive]'))) { act(node, async () => { const result = await api('archive', { meetingId: state.detail.meeting.id }); applyDetail(result); toast('会议已归档，内容转为只读', 'ok'); }); return; }
    if ((node = hit('[data-meeting-export]'))) {
      const format = node.dataset.meetingExport === 'text' ? 'text' : 'json';
      act(node, async () => { const result = await api('archive-export', { meetingId: state.detail.meeting.id, format }); downloadText(result.filename, result.content, result.mime); toast('已导出归档', 'ok'); });
      return;
    }
    if ((node = hit('[data-meeting-share]'))) {
      const format = node.dataset.meetingShare === 'json' ? 'json' : 'text';
      act(node, async () => { const result = await api('share', { meetingId: state.detail.meeting.id, format }); downloadText(result.filename, result.content, result.mime); const total = result.redactions.reduce((sum, item) => sum + item.count, 0); toast(total ? `已生成脱敏分享稿（脱敏 ${total} 处）` : '已生成分享稿（无敏感信息）', 'ok'); });
      return;
    }
    if ((node = hit('[data-meeting-purge]'))) {
      if (!window.confirm('清理后该会议的录音录像、转写、纪要、决议、任务与附件将不可恢复，确定清理？')) return;
      act(node, async () => { const result = await api('purge', { meetingId: state.detail.meeting.id }); applyDetail(result); toast('到期会议媒体与记录已清理', 'ok'); });
      return;
    }
    if ((node = hit('[data-rec-start]'))) { const kind = node.dataset.recStart; act(node, async () => { await startNativeRecording(kind); }); return; }
    if ((node = hit('[data-rec-pause]'))) { act(node, async () => { await pauseLocalRecording(); }); return; }
    if ((node = hit('[data-rec-resume]'))) { act(node, async () => { await resumeLocalRecording(); }); return; }
    if ((node = hit('[data-rec-stop]'))) { act(node, async () => { await stopNativeRecording(true); }); return; }
    if ((node = hit('[data-rec-cancel]'))) { act(node, async () => { await stopNativeRecording(false); }); return; }
    if ((node = hit('[data-rec-continue]'))) {
      const recording = (state.detail.recordings || []).find((rec) => rec.id === node.dataset.recContinue);
      if (!recording) return;
      act(node, async () => { await startNativeRecording(recording.kind, recording); });
      return;
    }
    if ((node = hit('[data-rec-finish]'))) {
      act(node, async () => { applyDetail(await api('recording-finish', { recordingId: node.dataset.recFinish })); toast('录制已保存', 'ok'); });
      return;
    }
    if ((node = hit('[data-rec-abort]'))) {
      act(node, async () => { applyDetail(await api('recording-abort', { recordingId: node.dataset.recAbort })); });
      return;
    }
    if ((node = hit('[data-rec-play]'))) {
      state.player.id = node.dataset.recPlay;
      state.player.el = null;
      renderPlayer();
      return;
    }
    if ((node = hit('[data-rec-delete]'))) {
      if (!window.confirm('删除该录制及其媒体内容（仍被其他会议引用时保留底层内容）？')) return;
      act(node, async () => { const result = await api('recording-delete', { recordingId: node.dataset.recDelete }); state.player.id = ''; state.player.el = null; applyDetail(result); });
      return;
    }
    if ((node = hit('[data-transcript-import]'))) {
      const text = find('[data-transcript-text]')?.value || '';
      act(node, async () => {
        const result = await api('transcript-import', { meetingId: state.detail.meeting.id, recordingId: state.player.id || '', text });
        applyDetail(result);
        toast(`已导入 ${result.added} 段转写（${result.speakers.join('、')}）`, 'ok');
      });
      return;
    }
    if ((node = hit('[data-seg-add]'))) {
      const timeText = (find('[data-seg-time]')?.value || '').trim();
      const speaker = (find('[data-seg-speaker]')?.value || '').trim();
      const text = (find('[data-seg-text]')?.value || '').trim();
      let startMs = window.OfficeMeeting.parseClock(timeText);
      if (startMs === null && timeText) { toast('时间格式应为 mm:ss 或 hh:mm:ss', 'error'); return; }
      if (startMs === null) startMs = state.player.el ? Math.round((state.player.el.currentTime || 0) * 1000) : 0;
      act(node, async () => {
        const result = await api('transcript-append', { meetingId: state.detail.meeting.id, recordingId: state.player.id || '', segments: [{ startMs, speaker: speaker || '发言人A', text, source: 'manual' }] });
        applyDetail(result);
        const box = find('[data-seg-text]'); if (box) box.value = '';
      });
      return;
    }
    if ((node = hit('[data-seg-del]'))) {
      act(node, async () => { applyDetail(await api('transcript-delete', { id: node.dataset.segDel })); });
      return;
    }
    if ((node = hit('[data-seg-id]'))) {
      if (target.closest('[data-seg-del]')) return;
      seek(node.dataset.segRec, Number(node.dataset.segMs) || 0);
      return;
    }
    if ((node = hit('[data-seek-ms]'))) {
      event.preventDefault();
      seek(node.dataset.seekRec || '', Number(node.dataset.seekMs) || 0);
      return;
    }
    if ((node = hit('[data-relabel]'))) {
      const from = (find('[data-relabel-from]')?.value || '').trim();
      const to = (find('[data-relabel-to]')?.value || '').trim();
      act(node, async () => { const result = await api('transcript-relabel', { meetingId: state.detail.meeting.id, from, to }); applyDetail(result); toast(`已更新 ${result.updated} 段`, 'ok'); });
      return;
    }
    if ((node = hit('[data-transcribe-cloud]'))) {
      act(node, async () => {
        if (!window.confirm('云端转写会把当前录音音频发送到第三方 ASR 服务，确定继续？')) return;
        const result = await api('transcribe', { recordingId: state.player.id, mode: 'cloud' });
        applyDetail(result);
        toast('云端转写完成：' + String(result.text || '').slice(0, 30), 'ok');
      });
      return;
    }
    if ((node = hit('[data-transcribe-offline]'))) {
      act(node, async () => {
        const result = await api('transcribe', { recordingId: state.player.id, mode: 'offline' });
        applyDetail(result);
        toast('离线转写完成：' + result.segments + ' 段（' + (result.engine || 'local') + '）', 'ok');
      });
      return;
    }
    if ((node = hit('[data-invite-create]'))) {
      act(node, async () => {
        const result = await api('invite-create', { meetingId: state.detail.meeting.id });
        applyDetail(result);
        toast(result.created ? `已生成 ${result.created} 个参会邀请` : '参会邀请已存在（未重复生成）', 'ok');
      });
      return;
    }
    if ((node = hit('[data-invite-revoke]'))) {
      act(node, async () => {
        const result = await api('invite-revoke', { id: node.dataset.inviteRevoke });
        applyDetail(result);
        toast('已撤销邀请', 'ok');
      });
      return;
    }
    if ((node = hit('[data-device-light]'))) {
      const on = node.dataset.deviceLight === 'on';
      act(node, async () => {
        const result = await api('device-light', { meetingId: state.detail.meeting.id, on });
        applyDetail(result);
        toast('录制指示灯已' + (on ? '打开' : '关闭'), 'ok');
      });
      return;
    }
    if ((node = hit('[data-device-button]'))) {
      const purpose = node.dataset.deviceButton;
      act(node, async () => { await pressDeviceButton(purpose); });
      return;
    }
    if ((node = hit('[data-live-join]'))) { act(node, async () => { await joinLive(); }); return; }
    if ((node = hit('[data-live-leave]'))) { act(node, async () => { await leaveLive(false); }); return; }
    if ((node = hit('[data-live-mic]'))) { act(node, async () => { await toggleMic(); }); return; }
    if ((node = hit('[data-live-cam]'))) { act(node, async () => { await toggleCam(); }); return; }
    if ((node = hit('[data-live-screen]'))) { act(node, async () => { await toggleScreenShare(); }); return; }
    if ((node = hit('[data-minutes-generate]'))) {
      act(node, async () => { const result = await api('minutes-generate', { meetingId: state.detail.meeting.id }); applyDetail(result); toast(`已生成纪要草稿：${result.detail.decisions.length} 项决议 / ${result.detail.tasks.length} 项待办（待确认）`, 'ok'); });
      return;
    }
    if ((node = hit('[data-minutes-ai]'))) {
      act(node, async () => { const result = await api('minutes-ai', { meetingId: state.detail.meeting.id }); applyDetail(result); toast(result.note || 'AI 纪要已生成（待确认）', 'ok'); });
      return;
    }
    if ((node = hit('[data-min-dec-add]'))) {
      const box = find('[data-min-decisions]');
      const index = box?.querySelectorAll('[data-min-dec]').length || 0;
      box?.append(h('div', { class: 'btn-row meeting-editrow' }, h('input', { class: 'input meeting-input-wide', 'data-min-dec': index, value: '' }), h('button', { type: 'button', class: 'btn ghost small', 'data-min-dec-del': index, text: '移除' })));
      return;
    }
    if ((node = hit('[data-min-task-add]'))) {
      const box = find('[data-min-tasks]');
      const index = box?.querySelectorAll('[data-min-task-title]').length || 0;
      const select = h('select', { class: 'select meeting-input-sm', 'data-min-task-assignee': index }, h('option', { value: '', text: '待指定' }), (state.detail.users || []).map((user) => h('option', { value: user.username, text: user.displayName || user.username })));
      box?.append(h('div', { class: 'btn-row meeting-editrow' }, h('input', { class: 'input meeting-input-wide', 'data-min-task-title': index, value: '' }), select, h('input', { class: 'input meeting-input-sm', type: 'date', 'data-min-task-due': index, value: '' }), h('button', { type: 'button', class: 'btn ghost small', 'data-min-task-del': index, text: '移除' })));
      return;
    }
    if ((node = hit('[data-min-dec-del]'))) { node.closest('.meeting-editrow')?.remove(); return; }
    if ((node = hit('[data-min-task-del]'))) { node.closest('.meeting-editrow')?.remove(); return; }
    if ((node = hit('[data-minutes-save]'))) {
      act(node, async () => {
        const structured = JSON.parse(JSON.stringify(state.detail.minutes?.structured || {}));
        const oldDecisions = state.detail.minutes?.structured?.decisions || [];
        structured.decisions = [...root.querySelectorAll('[data-min-dec]')].map((input, index) => ({ ...(oldDecisions[index] || {}), text: input.value.trim(), quote: oldDecisions[index]?.quote || input.value.trim() })).filter((item) => item.text);
        structured.tasks = [...root.querySelectorAll('[data-min-task-title]')].map((input, index) => {
          const row = input.closest('.meeting-editrow');
          const old = (state.detail.minutes?.structured?.tasks || [])[index] || {};
          return { ...old, title: input.value.trim(), assignee: row?.querySelector('[data-min-task-assignee]')?.value || '', due: row?.querySelector('[data-min-task-due]')?.value || '' };
        }).filter((item) => item.title);
        const result = await api('minutes-save', { meetingId: state.detail.meeting.id, structured });
        applyDetail(result);
        toast('已保存纪要草稿（需重新确认后生效）', 'ok');
      });
      return;
    }
    if ((node = hit('[data-minutes-confirm]'))) {
      act(node, async () => { const result = await api('minutes-confirm', { meetingId: state.detail.meeting.id }); applyDetail(result); toast('决议与待办已人工确认并生效', 'ok'); });
      return;
    }
    if ((node = hit('[data-task-done]'))) { act(node, async () => { applyDetail(await api('task-done', { id: node.dataset.taskDone })); toast('已提交，等待发起人复核', 'ok'); }); return; }
    if ((node = hit('[data-task-confirm]'))) { act(node, async () => { applyDetail(await api('task-confirm', { id: node.dataset.taskConfirm })); toast('任务已完成', 'ok'); }); return; }
    if ((node = hit('[data-task-return]'))) { act(node, async () => { applyDetail(await api('task-return', { id: node.dataset.taskReturn })); toast('已退回责任人', 'ok'); }); return; }
    if ((node = hit('[data-task-remind]'))) { act(node, async () => { applyDetail(await api('task-remind', { id: node.dataset.taskRemind })); toast('已记录催办并推送', 'ok'); }); return; }
    if ((node = hit('[data-meeting-search]'))) { act(node, async () => { await runSearch(find('[data-meeting-query]')?.value || ''); }); return; }
    if ((node = hit('[data-query-preset]'))) {
      const query = node.dataset.queryPreset;
      const input = find('[data-meeting-query]');
      if (input) input.value = query;
      act(node, async () => { await runSearch(query); });
      return;
    }
    if ((node = hit('[data-search-play]'))) {
      const meetingId = node.dataset.searchPlay;
      const recordingId = node.dataset.searchRec || '';
      const ms = Number(node.dataset.searchMs) || 0;
      act(node, async () => {
        if (meetingId && meetingId !== state.selected) await openMeeting(meetingId);
        else if (meetingId) await seek(recordingId, ms);
        if (meetingId !== state.selected) return;
        await seek(recordingId, ms);
      });
      return;
    }
    if ((node = hit('[data-attach-delete]'))) {
      if (!window.confirm('删除该会议附件？')) return;
      act(node, async () => { applyDetail(await api('attachment-delete', { meetingId: state.detail.meeting.id, id: node.dataset.attachDelete })); });
      return;
    }
  });

  root.addEventListener('submit', (event) => {
    const form = event.target instanceof Element ? event.target.closest('[data-create-form]') : null;
    if (!form) return;
    event.preventDefault();
    const submit = form.querySelector('#meeting-create-submit');
    act(submit, async () => {
      const title = (find('#meeting-title')?.value || '').trim();
      if (!title) throw new Error('请填写会议主题');
      const participants = [...root.querySelectorAll('[data-create-user]:checked')].map((input) => input.value);
      const materials = [...root.querySelectorAll('[data-create-material]:checked')].map((input) => input.value);
      const payload = {
        action: 'create', title, agentStep: form.dataset.agentStep,
        level: find('#meeting-level')?.value || '内部',
        scheduledAt: find('#meeting-date')?.value || '',
        chair: find('#meeting-chair')?.value || '',
        location: find('#meeting-location')?.value || '',
        agenda: find('#meeting-agenda')?.value || '',
        participants, materials,
        consentNote: find('#meeting-consent-note')?.value || '',
        retentionDays: Number(find('#meeting-retention')?.value) || 90,
        caseId: find('#meeting-case')?.value || '',
      };
      const result = await api('create', payload);
      delete form.dataset.agentStep;
      find('#meeting-date').required = false;
      const titleInput = find('#meeting-title'); if (titleInput) titleInput.value = '';
      const agendaInput = find('#meeting-agenda'); if (agendaInput) agendaInput.value = '';
      root.querySelectorAll('[data-create-user]:checked,[data-create-material]:checked').forEach((input) => { input.checked = false; });
      const box = find('[data-create-box]'); if (box) box.open = false;
      await refreshList();
      await openMeeting(result.id);
      toast('会议已创建', 'ok');
    });
  });

  root.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.matches('[data-meeting-upload]')) {
      const file = target.files && target.files[0];
      act(null, async () => { try { await uploadMediaFile(file); } finally { if (target.isConnected) target.value = ''; } });
      return;
    }
    if (target.matches('[data-attach-file]')) {
      const file = target.files && target.files[0];
      if (!file) return;
      act(null, async () => {
        if (file.size > 2 * 1024 * 1024) throw new Error('会议附件上限 2 MB');
        try {
          const content = await readBase64(file);
          const result = await api('attach', { meetingId: state.detail.meeting.id, name: file.name, mime: file.type || 'application/octet-stream', content });
          applyDetail(result);
          toast('附件已上传', 'ok');
        } finally { if (target.isConnected) target.value = ''; }
      });
      return;
    }
    if (target.matches('[data-live-transcribe]')) {
      toggleLiveRecognition(target.checked);
    }
  });

  // 离开页面：本地录制仍在进行时尝试保存已完成分片，服务端保留断点
  window.addEventListener('hashchange', () => {
    if (!root.isConnected) return;
    if (location.hash.replace(/^#\//, '').split('?')[0] !== 'meetings' && state.localRec) {
      stopNativeRecording(true).catch(() => { /* ignore */ });
    }
    if (state.liveRecognition) { try { state.liveRecognition.stop(); } catch { /* ignore */ } state.liveRecognition = null; }
    if (location.hash.replace(/^#\//, '').split('?')[0] !== 'meetings' && state.live.joined) leaveLive(true).catch(() => { /* ignore */ });
  });
};

window.Views = window.Views || {};
window.Views.meetings = async function meetingsView(root, { store } = {}) {
  await window.meetingCenter(root);
  if (store?.route !== 'meetings' || store.teamTransfer?.route !== 'meetings') return;
  const { goal, step, caseId } = store.teamTransfer;
  delete store.teamTransfer;
  const review = step.result.consultation;
  root.querySelector('[data-create-form]').dataset.agentStep = step.id;
  if (caseId) root.querySelector('#meeting-case').value = caseId;
  root.querySelector('[data-create-box]').open = true;
  root.querySelector('#meeting-title').value = /采购.*评审/.test(goal) ? '采购项目评审会议' : goal.slice(0, 120);
  root.querySelector('#meeting-agenda').value = [
    goal,
    ...(review ? ['核对会审意见（待确认）：' + review.recommendation, ...review.unresolved] : []),
  ].join('\n');
  const date = root.querySelector('#meeting-date');
  date.value = '';
  date.required = true;
  date.focus();
};
