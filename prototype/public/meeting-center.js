'use strict';

// 智能会议中心页面（v0.82）：会议管理、录制（录音/录像/录屏/上传）、转写与回放联动、
// AI/本地纪要（人工确认）、会议智能审查、任务督办、跨会议知识查询、归档与脱敏分享。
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
  const state = { list: null, detail: null, selected: '', docs: [], localRec: null, player: { id: '', el: null }, liveRecognition: null, search: null };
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
    '<section class="card meeting-head"><div class="spread"><h1>智能会议中心</h1><span class="sub" data-meeting-stats>正在读取…</span></div>' +
    '<p class="sub-text">录音/录像/录屏需先取得全体参会人同意；录制内容分片加密存储；会议密级为「机密」时禁用云端转写与云端 AI 纪要；AI 生成的决议与待办经人工确认后生效。</p></section>' +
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
    '<div data-player-extra></div><div data-meeting-detail></div></section></div></div>';

  const statsEl = find('[data-meeting-stats]');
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
    statsEl.textContent = `可见会议 ${s.total || 0} · 进行中 ${s.active || 0} · 待确认纪要 ${s.pendingConfirm || 0} · 未完成督办 ${s.openTasks || 0} · 逾期 ${s.overdueTasks || 0} · 已归档 ${s.archived || 0}`;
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
      listEl.replaceChildren(h('div', { class: 'card empty', text: '暂无会议。展开「新建会议」创建第一场会议。' }));
      return;
    }
    listEl.replaceChildren(...items.map((item) => {
      const btn = h('button', { type: 'button', class: 'meeting-item' + (item.id === state.selected ? ' active' : ''), 'data-meeting-open': item.id },
        h('span', { class: 'meeting-item-top' }, h('strong', { text: item.title }), h('span', { class: 'meeting-badge', text: item.status })),
        h('span', { class: 'sub-text', text: `${item.scheduledAt || item.created.slice(0, 10)} · ${item.level} · ${item.ownerName}` }),
        h('span', { class: 'sub-text', text: `录制 ${item.counts.recordings} · 转写 ${item.counts.transcript} · 决议 ${item.counts.decisions} · 待办 ${item.counts.openTasks}${item.counts.overdueTasks ? '（逾期 ' + item.counts.overdueTasks + '）' : ''}${item.minutes ? (item.minutes.confirmed ? ' · 纪要已确认' : ' · 纪要待确认') : ''}` }));
      return btn;
    }));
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
    const recs = readyRecordings();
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

  function pickRecorderMime(kind) {
    if (!window.MediaRecorder) return '';
    const list = kind === 'audio' ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'] : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    return list.find((item) => window.MediaRecorder.isTypeSupported(item)) || '';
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
    const mimeType = pickRecorderMime(kind);
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const rec = { recordingId: recording.id, kind, stream, recorder, seq: resume ? Number(resume.chunks?.nextSeq || 0) : 0, pending: Promise.resolve(), error: '', startedAt: Date.now(), pausedMs: 0, pauseStarted: 0 };
    recorder.ondataavailable = (event) => {
      if (!event.data || !event.data.size) return;
      const blob = event.data;
      const seq = rec.seq++;
      rec.pending = rec.pending.then(async () => {
        try { await uploadBlobChunk(rec.recordingId, seq, blob); } catch (error) { rec.error = error.message; }
      });
    };
    const tracks = kind === 'screen' ? stream.getVideoTracks() : [];
    for (const track of tracks) track.addEventListener('ended', () => { if (state.localRec && state.localRec.recordingId === rec.recordingId) stopNativeRecording(true).catch((error) => toast(error.message, 'error')); });
    recorder.start(2000);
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

    // 转写
    const transcriptPanel = h('details', { class: 'card', 'data-transcript-panel': '' },
      h('summary', { text: `语音转文字与时间轴回放（${detail.transcript.length} 段）` }));
    if (detail.canManage && detail.recordings.some((rec) => rec.status === 'ready') && detail.asr.configured) {
      const ready = readyRecordings();
      const cloudDisabled = meeting.level === '机密' || !ready.some((rec) => /\.(wav|mp3|m4a)$/i.test(rec.name));
      transcriptPanel.append(h('div', { class: 'btn-row mt8' },
        button(cloudDisabled ? '云端转写（当前录音不支持或为机密会议）' : '云端转写当前录音（音频将发送至云端 ASR）', { 'data-transcribe-cloud': '', disabled: cloudDisabled }),
        h('span', { class: 'sub-text', text: '默认本地转写：可粘贴本地工具/人工转写稿，音频不出端。' })));
    } else {
      transcriptPanel.append(h('p', { class: 'sub-text', text: meeting.level === '机密' ? '机密会议：禁用云端转写，请使用本地转写稿导入。' : '本地转写：粘贴本地工具或人工转写稿（音频不出端）。未配置云端 ASR 时不提供云端转写。' }));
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
        h('small', { class: 'sub-text', text: ' ' + ({ manual: '手写', asr: '云端转写', import: '导入', realtime: '实时' })[seg.source] || seg.source }));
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
    if ((node = hit('[data-meeting-end]'))) { act(node, async () => applyDetail(await api('end', { id: state.detail.meeting.id }))); return; }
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
    if ((node = hit('[data-rec-pause]'))) {
      act(node, async () => {
        const rec = state.localRec; if (!rec) return;
        if (rec.pauseStarted) return;
        rec.pauseStarted = Date.now();
        try { rec.recorder.pause(); } catch { /* ignore */ }
        applyDetail(await api('recording-pause', { recordingId: rec.recordingId }));
        const st = find('[data-rec-state]'); if (st) st.textContent = '已暂停录制';
      });
      return;
    }
    if ((node = hit('[data-rec-resume]'))) {
      act(node, async () => {
        const rec = state.localRec; if (!rec) return;
        if (rec.pauseStarted) { rec.pausedMs += Date.now() - rec.pauseStarted; rec.pauseStarted = 0; }
        try { rec.recorder.resume(); } catch { /* ignore */ }
        applyDetail(await api('recording-resume', { recordingId: rec.recordingId }));
        const st = find('[data-rec-state]'); if (st) st.textContent = '● 录制中';
      });
      return;
    }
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
        const result = await api('transcribe', { recordingId: state.player.id });
        applyDetail(result);
        toast('云端转写完成', 'ok');
      });
      return;
    }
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
        action: 'create', title,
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
  });
};

window.Views = window.Views || {};
window.Views.meetings = async function meetingsView(root) {
  await window.meetingCenter(root);
};
