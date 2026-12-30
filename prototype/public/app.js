'use strict';
// 控制台壳：路由、顶栏、右栏、轮询、命令调用
(function () {
  const { esc, badge, kindClass, summarize, time, toast, errorText } = window.UI;
  const API = window.API;

  // 提交只创建任务，正常很快返回；超时视为“未收到回执”，由页面引导人工核对。
  // 测试可注入 window.SAFE_OFFICE_POST_TIMEOUT_MS / SAFE_OFFICE_POLL_MAX_RETRIES 缩短等待。
  const POST_TIMEOUT_MS = (() => {
    const v = Number(window.SAFE_OFFICE_POST_TIMEOUT_MS);
    return Number.isFinite(v) && v > 0 ? v : 15000;
  })();
  const POLL_MAX_RETRIES = (() => {
    const v = Number(window.SAFE_OFFICE_POLL_MAX_RETRIES);
    return Number.isInteger(v) && v > 0 ? v : 60;
  })();

  const PRIMARY_PAGES = [
    { route: 'dashboard', label: '工作台' },
    { route: 'command', label: '命令台' },
    { route: 'cases', label: '案卷' },
    { route: 'approvals', label: '审批与确认' },
    { route: 'replay', label: '任务回放' },
    { route: 'files', label: '文件' },
    { route: 'reviewdesk', label: '审查工作台' },
    { route: 'writing', label: '智能写作' },
    { route: 'meetings', label: '会议中心' },
    { route: 'monitor', label: '监控中心' },
    { route: 'agents', label: '智能体中心' },
    { route: 'orchestration', label: '智能编排' },
    { route: 'intel', label: '智能中枢' },
    { route: 'decisions', label: '决策支持' },
    { route: 'communications', label: '协同通信' },
    { route: 'minutes', label: '纪要中心' },
    { route: 'mail', label: '邮件' },
    { route: 'calendar', label: '日历' },
    { route: 'contacts', label: '通讯录' },
    { route: 'office', label: '办公现场' },
  ];
  const CAPABILITY_PAGES = [
    { route: 'assistant', label: '办公助手', assistant: true },
    { route: 'device', label: '设备' },
    { route: 'governance', label: '治理审计' },
    { route: 'demo', label: '演示场景' },
  ];
  const TITLES = {
    reviewdesk: '审查工作台', meetings: '智能会议中心', monitor: '智能监控中心',
    agents: '智能体中心', orchestration: '智能编排中心', intel: '智能中枢', decisions: '决策支持中心', communications: '协同通信中心',
    writing: '智能写作',
    dashboard: '工作台', command: '命令台', cases: '案卷', minutes: '纪要中心', mail: '邮件',
    calendar: '日历', contacts: '通讯录', files: '文件', approvals: '审批与确认',
    device: '设备', governance: '治理审计', replay: '任务回放', demo: '演示场景', office: '三维办公场景',
  };

  const store = {
    bootstrap: null,
    state: null,
    role: '员工',
    modelLocation: 'local',
    nearfieldOnline: true,
    autoMode: 'manual',
    autoSafe: null,
    route: 'dashboard',
    authUser: null,
    pendingSample: null,
    pendingCommand: null,
    chat: { messages: [], pending: null, error: '' },
    opFilter: '',
    operationId: null,
    challengeId: null,
    timer: null,
    offline: false,
  };

  const ctx = {
    store,
    setRole(role) {
      store.role = role;
      const el = document.getElementById('role-select');
      if (el) el.value = role;
    },
    setNearfield(value) {
      store.nearfieldOnline = !!value;
      const el = document.getElementById('nearfield-toggle');
      if (el) el.checked = !!value;
    },
    async setAutoMode(mode) {
      const res = await API.post('/api/mode', { mode });
      store.autoMode = res.autoMode;
      store.autoSafe = res.autoSafe;
      const el = document.getElementById('auto-mode');
      if (el) el.value = res.autoMode;
      renderChrome();
      return res;
    },
    async refreshState() {
      const state = await API.get('/api/state');
      store.state = state;
      if (state.autoMode) store.autoMode = state.autoMode;
      if (state.autoSafe) store.autoSafe = state.autoSafe;
      store.offline = false;
      renderChrome();
      return state;
    },
    async refreshBootstrap() {
      const bootstrap = await API.get('/api/bootstrap');
      store.bootstrap = bootstrap;
      store.state = bootstrap.state;
      if (bootstrap.state.autoMode) store.autoMode = bootstrap.state.autoMode;
      if (bootstrap.state.autoSafe) store.autoSafe = bootstrap.state.autoSafe;
      renderRoleOptions();
      renderChrome();
      return bootstrap;
    },
    async runCommand(payload) {
      const body = { ...payload };
      if (body.role === undefined) body.role = store.role;
      if (body.modelLocation === undefined) body.modelLocation = store.modelLocation;
      if (body.nearfieldOnline === undefined) body.nearfieldOnline = store.nearfieldOnline;
      const run = await API.post('/api/commands', body);
      store.lastRun = run;
      try { await ctx.refreshState(); } catch { /* chrome refresh is best-effort */ }
      return run;
    },
    // 异步任务：起跑后轮询阶段，离开页面任务继续跑（runId 存 localStorage）
    async startRun(payload) {
      const body = { ...payload };
      if (body.role === undefined) body.role = store.role;
      if (body.modelLocation === undefined) body.modelLocation = store.modelLocation;
      if (body.nearfieldOnline === undefined) body.nearfieldOnline = store.nearfieldOnline;
      const res = await API.post('/api/commands/async', body, { signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
      store.activeRunId = res.runId;
      try { localStorage.setItem('safe-office.activeRun', res.runId); } catch { /* 隐私模式 */ }
      return res;
    },
    async pollRun(runId, onUpdate, { onRetry, isCurrent = () => true, maxRetries = POLL_MAX_RETRIES } = {}) {
      const path = `/api/commands/${encodeURIComponent(runId)}`;
      let delay = 900;
      let failures = 0;
      while (isCurrent()) {
        let snap;
        try {
          snap = await API.get(path, { signal: AbortSignal.timeout(8000) });
        } catch (err) {
          if (err.code !== 'NETWORK' && ![502, 503, 504].includes(err.status)) throw err;
          if (!isCurrent()) return null;
          failures += 1;
          if (failures > maxRetries) {
            const limit = new Error(`连续 ${failures} 次无法获取任务进度，自动重连已暂停`);
            limit.code = 'RETRY_LIMIT';
            limit.attempts = failures;
            throw limit;
          }
          onRetry?.({ attempt: failures, delay });
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay = Math.min(delay * 2, 5000);
          continue;
        }
        if (!isCurrent()) return null;
        failures = 0;
        delay = 900;
        if (onUpdate) onUpdate(snap);
        if (snap.status !== 'running') {
          if (store.activeRunId === runId) {
            store.activeRunId = null;
            try { localStorage.removeItem('safe-office.activeRun'); } catch { /* ignore */ }
          }
          return snap;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return null;
    },
    async cancelRun(runId) {
      return API.post(`/api/commands/${encodeURIComponent(runId)}/cancel`, {});
    },
    navigate(route) {
      const target = `#/${route}`;
      if (location.hash === target) renderRoute();
      else location.hash = target;
    },
    rerender() { renderRoute(); },
    toast,
    errorText,
  };

  function isProductMode() {
    return Boolean(
      (store.state && store.state.productMode)
      || (store.bootstrap && store.bootstrap.state && store.bootstrap.state.productMode),
    );
  }

  function navHtml(items) {
    return items.map((p) => (p.assistant
      ? `<button class="nav-item" type="button" data-open-assistant><span class="ico" aria-hidden="true">${window.Workspace.icon(p.route)}</span><span>${esc(p.label)}</span></button>`
      : `<a class="nav-item" href="#/${esc(p.route)}"><span class="ico" aria-hidden="true">${window.Workspace.icon(p.route)}</span><span>${esc(p.label)}</span></a>`
    )).join('');
  }

  function renderNav() {
    const primary = document.getElementById('nav-primary');
    if (primary) primary.innerHTML = navHtml(PRIMARY_PAGES);
    const capability = document.getElementById('nav-capability');
    if (capability) {
      capability.innerHTML = navHtml(CAPABILITY_PAGES.filter(
        (page) => !(isProductMode() && page.route === 'demo'),
      ));
    }
    document.querySelectorAll('[data-open-assistant]').forEach((btn) => {
      btn.addEventListener('click', () => openAssistant());
    });
  }

  // ---------- 全局办公助手抽屉（只生成文字，不执行操作） ----------
  const assistant = { messages: [], pending: false, error: '', partial: '', controller: null };
  let assistantVisible = false;

  function renderAssistant() {
    const log = document.getElementById('assistant-log');
    const status = document.getElementById('assistant-status');
    const send = document.getElementById('assistant-send');
    if (!log || !status || !send) return;
    const messages = assistant.partial
      ? [...assistant.messages, { role: 'assistant', content: assistant.partial }] : assistant.messages;
    const rows = messages.map((message) => (
      `<div class="assistant-msg ${message.role}"><span class="assistant-role">${message.role === 'user' ? '你' : '助手'}</span><div>${esc(message.content)}</div></div>`
    )).join('');
    log.innerHTML = rows || '<div class="assistant-empty">问我怎么起草、精简、分条整理办公文字；任务执行请用「新建任务」。</div>';
    if (assistant.pending) {
      status.textContent = '正在生成…';
      status.className = 'assistant-status busy';
    } else if (assistant.error) {
      status.textContent = assistant.error;
      status.className = 'assistant-status error';
    } else {
      status.textContent = '';
      status.className = 'assistant-status';
    }
    send.textContent = assistant.pending ? '停止生成' : '发送';
    log.scrollTop = log.scrollHeight;
  }

  function openAssistant() {
    const drawer = document.getElementById('assistant-drawer');
    const backdrop = document.getElementById('assistant-backdrop');
    if (!drawer || !backdrop) return;
    assistantVisible = true;
    drawer.hidden = false;
    backdrop.hidden = false;
    renderAssistant();
    document.getElementById('assistant-input')?.focus();
  }

  function closeAssistant() {
    const drawer = document.getElementById('assistant-drawer');
    const backdrop = document.getElementById('assistant-backdrop');
    assistantVisible = false;
    if (drawer) drawer.hidden = true;
    if (backdrop) backdrop.hidden = true;
  }

  async function sendAssistant() {
    const input = document.getElementById('assistant-input');
    if (!input || assistant.pending) return;
    const content = String(input.value || '').trim();
    if (!content) return;
    if (content.length > 4000) {
      assistant.error = '单条消息不能超过 4000 字。';
      renderAssistant();
      return;
    }
    assistant.messages.push({ role: 'user', content });
    assistant.pending = true;
    assistant.error = '';
    input.value = '';
    renderAssistant();
    try {
      assistant.controller = new AbortController();
      const res = await API.chat(assistant.messages.slice(-15), assistant.controller.signal, delta => {
        assistant.partial += delta;
        renderAssistant();
      });
      assistant.messages.push({ role: 'assistant', content: String(res.reply || '') });
    } catch (err) {
      assistant.messages.pop();
      if (!input.value) input.value = content;
      assistant.error = assistant.controller.signal.aborted ? '已停止生成' : errorText(err);
    } finally {
      assistant.controller = null;
      assistant.partial = '';
      assistant.pending = false;
      renderAssistant();
    }
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'system'
      ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : theme;
    document.documentElement.dataset.preference = theme;
    try { localStorage.setItem('safe-office.theme', theme); } catch { /* 隐私模式 */ }
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.textContent = { dark: '深色', light: '浅色', system: '系统' }[theme];
      button.title = '切换主题 · 浅色 / 深色 / 跟随系统';
    }
  }

  function setConnection(ok) {
    const el = document.getElementById('conn-status');
    if (!el) return;
    el.classList.toggle('down', !ok);
    const text = el.querySelector('span:last-child');
    if (text) text.textContent = ok ? '服务连接正常' : '服务连接异常';
  }

  async function checkHealth() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      setConnection(res.ok);
    } catch {
      setConnection(false);
    }
  }

  function renderRoleOptions() {
    const select = document.getElementById('role-select');
    if (!select || !store.bootstrap) return;
    const roles = store.bootstrap.roles || [];
    const locked = store.bootstrap.authUser || null;
    if (locked) store.role = locked.role;
    if (!roles.some((r) => r.name === store.role)) store.role = roles[0] ? roles[0].name : '员工';
    select.innerHTML = roles.map((r) => `<option value="${esc(r.name)}" ${r.name === store.role ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
    // 登录后角色由会话绑定，不能靠下拉切换（服务端也会 403）
    select.disabled = !!locked;
    select.title = locked ? `已登录为「${locked.role}」，角色已锁定` : '';
  }

  // 顶栏模型状态以服务端实际部署为准（配置了真实模型就不能再显示"本地 Mock"）
  function modelLabel(model) {
    if (!model) return '未知';
    const who = model.model || model.name || '模型';
    return `${who}（${model.location === 'cloud' ? '云' : '本地'}）`;
  }

  function renderChrome() {
    const state = store.state;
    const resetBtn = document.getElementById('btn-reset');
    if (resetBtn) {
      const role = (state && state.authUser && state.authUser.role)
        || (store.bootstrap && store.bootstrap.authUser && store.bootstrap.authUser.role)
        || null;
      resetBtn.hidden = isProductMode() || (Boolean(role) && role !== '管理员');
    }
    const modeSelect = document.getElementById('auto-mode');
    if (modeSelect) {
      if (isProductMode()) {
        const full = [...modeSelect.options].find((option) => option.value === 'auto-full');
        if (full) full.remove();
        if (store.autoMode === 'auto-full') store.autoMode = 'manual';
      }
      modeSelect.value = store.autoMode;
    }
    const foot = document.querySelector('.studio-foot-note');
    if (foot) {
      foot.textContent = isProductMode()
        ? '企业版 · 邮件真实发送 · 打印/设备按实际适配器执行 · WS63 支持真板（SFC1/HMAC）· 默认仅本机监听 · 不提供距离证明 / 本人身份认证 / 防中继保证'
        : '演示级最小套件：业务动作按配置真实/模拟（SMTP/打印/日历/屏幕共享可真实，录音转写按凭据配置真实/模拟）· WS63 支持虚拟设备与真板（SFC1/HMAC）· 默认监听 127.0.0.1 · 可启用登录（scrypt 会话） · 不提供距离证明 / 本人身份认证 / 防中继保证';
    }
    // 真实模型部署时，顶栏不再显示“本地 Mock / 云端（演示）”这个演示开关
    const modelSelect = document.getElementById('model-select');
    if (modelSelect) modelSelect.closest('label').hidden = Boolean(state && state.model && state.model.location === 'cloud');
    const banner = document.getElementById('mode-banner');
    if (banner) {
      if (store.autoMode === 'auto-full') {
        banner.hidden = false;
        banner.className = 'mode-banner danger';
        banner.textContent = '全自动演示模式：所有转交动作自动批准，设备确认被绕过——仅用于对照演示，不要作为默认模式。';
      } else if (store.autoMode === 'auto-safe') {
        const safe = store.autoSafe || { quota: 3, used: 0, domains: ['partner-example.com'] };
        banner.hidden = false;
        banner.className = 'mode-banner safe';
        banner.textContent = `低风险自动：仅 ${safe.domains.join('、')} 的内部级外发自动确认（配额 ${safe.quota} 次，已用 ${safe.used} 次）；其他高危仍需 WS63。`;
      } else {
        banner.hidden = true;
        banner.textContent = '';
        banner.className = 'mode-banner';
      }
    }
    const top = document.getElementById('top-status');
    if (top) {
      if (!state) {
        top.innerHTML = '<span class="pill warn">连接中…</span>';
      } else {
        const risk = state.risk || {};
        top.innerHTML = [
          `<span class="pill ${risk.frozen ? 'block' : (risk.score > 0 ? 'warn' : 'ok')}">风险 ${esc(risk.score || 0)}/${esc(risk.threshold || 60)}</span>`,
          `<span class="pill ${state.audit && state.audit.verified ? 'ok' : 'block'}">审计链 ${state.audit && state.audit.verified ? '✓' : '异常'} · ${esc(state.counts ? state.counts.audit : 0)}</span>`,
          `<span class="pill ${state.counts && state.counts.pendingOperations ? 'warn' : 'info'}">待确认 ${esc(state.counts ? state.counts.pendingOperations : 0)}</span>`,
          `<span class="pill info" title="${esc(state.model ? state.model.mode : '')}">模型 ${esc(modelLabel(state.model))}</span>`,
          state.mailMock ? '<span class="pill block">邮件本地收件端</span>' : '',
          store.offline ? '<span class="pill block">连接中断</span>' : '',
        ].join('');
      }
    }

    const riskEl = document.getElementById('rail-risk');
    if (riskEl) {
      if (!state) { riskEl.innerHTML = '<h3>风险</h3><div class="empty">加载中…</div>'; return; }
      const risk = state.risk || {};
      riskEl.innerHTML = `<h3>风险</h3>
        <div class="spread"><div class="risk-num">${esc(risk.score || 0)}<span class="sub"> / ${esc(risk.threshold || 60)}</span></div>${risk.frozen ? badge('frozen') : '<span class="badge pass">正常</span>'}</div>
        <div class="risk-bar mt8"><span id="rail-risk-bar"></span></div>
        <div class="sub-text mt8">冻结次数：${esc(risk.freezeCount || 0)}</div>`;
      const bar = document.getElementById('rail-risk-bar');
      if (bar) bar.style.width = `${Math.min(100, Math.round(((risk.score || 0) / (risk.threshold || 60)) * 100))}%`;
    }

    const chainEl = document.getElementById('rail-chain');
    if (chainEl) {
      if (!state) { chainEl.innerHTML = '<h3>链状态</h3><div class="empty">加载中…</div>'; return; }
      chainEl.innerHTML = `<h3>链状态</h3>
        <div class="spread"><span class="sub-text">审计链</span>${state.audit && state.audit.verified ? '<span class="badge pass">校验通过</span>' : '<span class="badge block">异常</span>'}</div>
        <div class="spread mt8"><span class="sub-text">条目</span><span class="mono">${esc(state.counts ? state.counts.audit : 0)}</span></div>
        <div class="spread mt8"><span class="sub-text">待确认挑战</span><span class="mono">${esc(state.counts ? state.counts.pendingChallenges : 0)}</span></div>`;
    }

    const eventsEl = document.getElementById('rail-events');
    if (eventsEl) {
      if (!state) { eventsEl.innerHTML = '<h3>安全事件</h3><div class="empty">加载中…</div>'; return; }
      const events = (state.audit && state.audit.recent) || [];
      eventsEl.innerHTML = `<h3>安全事件</h3>
        <div class="event-list">${events.slice().reverse().slice(0, 4).map((e) => `<div class="event ${kindClass(e.kind, e.detail)}"><div><div class="kind">${esc(e.kind)}</div><div class="detail">${esc(summarize(e.detail))}</div></div><div class="seq">#${esc(e.seq)}<br>${esc(time(e.ts))}</div></div>`).join('') || '<div class="empty">暂无事件</div>'}</div>`;
    }
  }

  function updateCrumbs() {
    const el = document.getElementById('crumbs');
    if (el) el.textContent = TITLES[store.route] || '工作台';
    document.querySelectorAll('.nav-item').forEach((link) => {
      const active = link.getAttribute('href') === `#/${store.route}`;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }

  // 按需加载较大页面脚本（避免低带宽首屏加载全部功能模块）
  const LAZY_ROUTE_SCRIPTS = {
    agents: ['/office-agent.js', '/agent-center.js'],
    orchestration: ['/office-orchestration.js', '/flow-studio.js', '/orchestration-center.js'],
  };
  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      if (Array.from(document.scripts).some((sc) => sc.getAttribute('src') === src)) { resolve(); return; }
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('脚本加载失败：' + src));
      document.body.appendChild(script);
    });
  }
  async function ensureRouteScripts(route) {
    for (const src of LAZY_ROUTE_SCRIPTS[route] || []) await loadScriptOnce(src);
  }

  async function renderRoute() {
    clearInterval(store.timer);
    store.timer = null;
    // 离开页面时停掉屏幕共享（停采集 + 通知服务端写结束审计）
    if (typeof store.screenShareCleanup === 'function') {
      try { await store.screenShareCleanup(); } catch { /* ignore */ }
    }
    store.screenShareCleanup = null;
    const route = (location.hash.replace(/^#\//, '') || 'dashboard').split('?')[0];
    await ensureRouteScripts(route).catch(() => {});
    store.route = window.Views[route] ? route : 'dashboard';
    if (store.teamTransfer?.route !== store.route || store.teamTransfer?.actor !== store.bootstrap?.authUser?.username) {
      delete store.teamTransfer;
    }
    updateCrumbs();
    const root = document.getElementById('view');
    if (!root) return;
    root.parentElement.dataset.route = store.route;
    root.innerHTML = '<div class="empty">加载中…</div>';
    try {
      await window.Views[store.route](root, ctx);
    } catch (err) {
      root.innerHTML = `<div class="notice block"><strong>页面加载失败</strong><div class="sub-text mt8">${esc(errorText(err))}</div></div>`;
      toast(errorText(err), 'error');
    }
  }

  async function resetDemo() {
    if (!window.confirm('重置演示会清空审计、操作和风险，确定吗？')) return;
    try {
      await API.post('/api/reset', {});
      store.chat = { messages: [], pending: null, error: '' };
      await ctx.refreshBootstrap();
      toast('演示已重置', 'ok');
      ctx.navigate('dashboard');
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  // 账号相关请求：失败信息就地显示，不触发 API 的 401 跳转
  async function accountRequest(path, body = {}) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error((data.error && data.error.message) || `HTTP ${res.status}`);
      err.code = data.error && data.error.code;
      throw err;
    }
    return data;
  }

  // 两步验证弹窗：未启用 → 自动生成密钥 + 二维码并确认；已启用 → 密码 + 动态码关闭
  let totpSetupCache = null;
  let totpSetupPromise = null;
  async function openTotpDialog() {
    const dialog = document.getElementById('totp-dialog');
    const body = document.getElementById('totp-body');
    const error = document.getElementById('totp-error');
    if (!dialog || !body || !error) return;
    error.textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const me = await fetch('/api/me', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null));
      const enabled = !!(me && me.user && me.user.totpEnabled);
      if (enabled) { totpSetupCache = null; totpSetupPromise = null; renderTotpState(true, body, error); return; }
      // 未启用：打开即自动生成二维码（不再需要点“生成密钥”）
      if (totpSetupCache) { renderTotpSetup(totpSetupCache, body, error); return; }
      body.innerHTML = '<div class="empty">正在生成绑定二维码…</div>';
      let setup = totpSetupPromise ? await totpSetupPromise.catch(() => null) : null;
      if (!setup) setup = await accountRequest('/api/2fa/setup');
      totpSetupCache = setup;
      totpSetupPromise = null;
      renderTotpSetup(setup, body, error);
    } catch (err) {
      error.textContent = err.message;
    }
  }

  function renderTotpState(enabled, body, error) {
    if (enabled) {
      body.innerHTML = `<div class="sub-text">已启用。关闭需要密码 + 当前动态验证码。</div>
        <label class="label mt12" for="totp-password">密码</label>
        <input class="input" id="totp-password" type="password" autocomplete="current-password">
        <label class="label" for="totp-code">动态验证码</label>
        <input class="input" id="totp-code" inputmode="numeric" maxlength="8" autocomplete="one-time-code">
        <div class="btn-row mt12"><button class="btn danger" id="totp-disable" type="button">关闭两步验证</button></div>`;
      body.querySelector('#totp-disable').addEventListener('click', async () => {
        const button = body.querySelector('#totp-disable');
        button.disabled = true;
        error.textContent = '';
        try {
          await accountRequest('/api/2fa/disable', {
            password: document.getElementById('totp-password').value,
            code: document.getElementById('totp-code').value.trim(),
          });
          store.authUser = { ...(store.authUser || {}), totpEnabled: false };
          totpSetupCache = null;
          totpSetupPromise = null;
          document.getElementById('totp-dialog').close();
          toast('两步验证已关闭', 'ok');
        } catch (err) {
          error.textContent = err.message;
          button.disabled = false;
        }
      });
      return;
    }
    body.innerHTML = `<div class="sub-text">未启用。启用后登录需要密码 + 认证器动态码。</div>
      <div class="btn-row mt12"><button class="btn" id="totp-setup" type="button">重新生成二维码</button></div>`;
    body.querySelector('#totp-setup').addEventListener('click', async () => {
      const button = body.querySelector('#totp-setup');
      button.disabled = true;
      error.textContent = '';
      try {
        const setup = await accountRequest('/api/2fa/setup');
        totpSetupCache = setup;
        renderTotpSetup(setup, body, error);
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
      }
    });
  }

  function renderTotpSetup(setup, body, error) {
    const qr = setup.qr && String(setup.qr).startsWith('data:image/')
      ? `<img id="totp-qr" class="totp-qr" src="${esc(setup.qr)}" alt="TOTP 绑定二维码">`
      : '<div class="notice block">二维码生成失败，请改用下方密钥手动添加。</div>';
    body.innerHTML = `${qr}
      <div class="sub-text mt8">1. 用验证器「扫码/二维码激活」扫上面二维码；无法扫码则手动输入密钥：</div>
      <div class="mono mt8">${esc(setup.secret)}</div>
      <div class="sub-text mt8">或粘贴 otpauth URI：</div>
      <div class="mono mt8">${esc(setup.uri)}</div>
      <label class="label mt12" for="totp-code">2. 输入认证器显示的 6 位码</label>
      <input class="input" id="totp-code" inputmode="numeric" maxlength="8" autocomplete="one-time-code">
      <div class="btn-row mt12"><button class="btn" id="totp-enable" type="button">确认启用</button></div>`;
    body.querySelector('#totp-enable').addEventListener('click', async () => {
      const button = body.querySelector('#totp-enable');
      button.disabled = true;
      error.textContent = '';
      try {
        await accountRequest('/api/2fa/enable', {
          code: document.getElementById('totp-code').value.trim(),
        });
        store.authUser = { ...(store.authUser || {}), totpEnabled: true };
        totpSetupCache = null;
        document.getElementById('totp-dialog').close();
        toast('两步验证已启用；下次登录需要动态验证码', 'ok');
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
      }
    });
  }

  // 改密弹窗：用原生 dialog；失败信息就地显示，不触发 API 的 401 跳转
  function bindPasswordDialog() {
    const dialog = document.getElementById('password-dialog');
    const error = document.getElementById('password-error');
    const save = document.getElementById('password-save');
    const fields = ['old-password', 'new-password', 'confirm-password'];
    if (!dialog || !error || !save) return;
    const value = (id) => document.getElementById(id).value;

    document.getElementById('btn-password').addEventListener('click', () => {
      error.textContent = '';
      for (const id of fields) document.getElementById(id).value = '';
      dialog.showModal();
      document.getElementById('old-password').focus();
      // 每次打开改密弹窗：自动生成一张新的 TOTP 绑定二维码（进入“管理”即直接显示）
      totpSetupCache = null;
      if (!store.authUser || !store.authUser.totpEnabled) {
        totpSetupPromise = accountRequest('/api/2fa/setup').catch(() => null);
      }
    });
    document.getElementById('password-cancel').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    document.getElementById('btn-totp').addEventListener('click', () => {
      dialog.close();
      openTotpDialog();
    });
    document.getElementById('totp-close').addEventListener('click', () => {
      document.getElementById('totp-dialog').close();
    });
    document.getElementById('totp-dialog').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) event.currentTarget.close();
    });

    save.addEventListener('click', async () => {
      const oldPassword = value('old-password');
      const newPassword = value('new-password');
      const confirmPassword = value('confirm-password');
      error.textContent = '';
      if (newPassword.length < 8) { error.textContent = '新密码至少 8 位'; return; }
      if (newPassword !== confirmPassword) { error.textContent = '两次输入的新密码不一致'; return; }
      save.disabled = true;
      try {
        const res = await fetch('/api/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword, newPassword }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
        dialog.close();
        toast('密码已修改；该账号在其他设备上的登录已失效', 'ok');
      } catch (err) {
        error.textContent = err.message;
      } finally {
        save.disabled = false;
      }
    });
  }

  function bindChrome() {
    window.Workspace.bindNavigation();
    document.getElementById('auto-mode').addEventListener('change', async (e) => {
      const mode = e.currentTarget.value;
      try {
        await ctx.setAutoMode(mode);
        toast(
          mode === 'auto-full' ? '已切换到全自动演示模式（危险，仅对照）' : mode === 'auto-safe' ? '已切换到低风险自动' : '已切换回人在环',
          mode === 'auto-full' ? 'error' : 'ok',
        );
        renderRoute();
      } catch (err) {
        toast(errorText(err), 'error');
        e.currentTarget.value = store.autoMode;
      }
    });
    document.getElementById('role-select').addEventListener('change', (e) => { store.role = e.currentTarget.value; });
    document.getElementById('model-select').addEventListener('change', (e) => { store.modelLocation = e.currentTarget.value; renderChrome(); });
    document.getElementById('nearfield-toggle').addEventListener('change', (e) => { store.nearfieldOnline = e.currentTarget.checked; });
    document.getElementById('btn-reset').addEventListener('click', resetDemo);
    // 顶部显示登录用户（未启用登录时隐藏）
    document.getElementById('btn-logout').addEventListener('click', async () => {
      try { await fetch('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      location.href = '/login.html';
    });
    bindPasswordDialog();
    fetch('/api/me', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((data) => {
      if (data && data.user) {
        store.authUser = data.user;
        const who = data.user.displayName || data.user.username;
        const meta = [data.user.department, data.user.jobTitle].filter(Boolean).join(' · ') || data.user.role;
        const accountName = document.getElementById('account-name');
        const accountRole = document.getElementById('account-role');
        const avatar = document.getElementById('account-avatar');
        if (accountName) accountName.textContent = who;
        if (accountRole) accountRole.textContent = meta;
        if (avatar) avatar.textContent = String(who).slice(0, 1).toUpperCase();
        if (['员工', '管理员', '审计员'].includes(data.user.role)) {
          const link = document.createElement('a');
          link.href = '#/writing';
          link.className = 'btn ghost small';
          document.getElementById('current-user').before(link);
          let last = 0;
          const preference = 'writing-notify:' + data.user.username;
          let enabled = localStorage.getItem(preference) === 'on' && 'Notification' in window && Notification.permission === 'granted';
          if ('Notification' in window) {
            const toggle = document.createElement('button');
            toggle.className = 'btn ghost small';
            toggle.textContent = enabled ? '关闭桌面提醒' : '桌面提醒';
            toggle.onclick = async () => {
              enabled = !enabled && await Notification.requestPermission() === 'granted';
              localStorage.setItem(preference, enabled ? 'on' : 'off');
              toggle.textContent = enabled ? '关闭桌面提醒' : '桌面提醒';
              if (!enabled && Notification.permission === 'denied') toast('浏览器已禁用通知', 'error');
            };
            link.after(toggle);
            if (window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window) {
              const offline = document.createElement('button');
              offline.className = 'btn ghost small';
              offline.textContent = '关页提醒';
              toggle.after(offline);
              const path = '/api/writing/push';
              const key = 'office-push:' + data.user.username;
              if (localStorage.getItem(key)) offline.textContent = '关闭关页提醒';
              offline.onclick = async () => {
                offline.disabled = true;
                try {
                  const remove = Boolean(localStorage.getItem(key));
                  if (!remove && await Notification.requestPermission() !== 'granted') throw new Error('浏览器未允许通知');
                  const { publicKey } = await API.get(path);
                  if (!remove && !publicKey) throw new Error('服务器尚未配置 VAPID 推送密钥');
                  await navigator.serviceWorker.register('/office-sw.js');
                  const registration = await navigator.serviceWorker.ready;
                  const manager = registration.pushManager;
                  const previous = await manager.getSubscription();
                  if (remove) {
                    if (previous) {
                      await API.post(path, { endpoint: previous.endpoint, remove: true });
                      await previous.unsubscribe();
                    }
                    localStorage.removeItem(key);
                    offline.textContent = '关页提醒';
                  } else {
                    const subscription = previous || await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
                    await API.post(path, subscription.toJSON());
                    localStorage.setItem(key, 'on');
                    offline.textContent = '关闭关页提醒';
                  }
                } catch (error) { toast(errorText(error), 'error'); }
                finally { offline.disabled = false; }
              };
            }
          }
          const refreshCounts = async () => {
            try {
              const { pending, expired, unread, monitorAlerts, commPending, intelAlerts } = await API.get('/api/writing/counts');
              const alerts = Number(monitorAlerts) || 0;
              const collab = Number(commPending) || 0;
              const intel = Number(intelAlerts) || 0;
              link.textContent = '待办 ' + pending + ' · 未读 ' + unread + (expired ? ' · 已过期 ' + expired : '') + (alerts ? ' · 监控告警 ' + alerts : '') + (collab ? ' · 协同待办 ' + collab : '') + (intel ? ' · 智能提醒 ' + intel : '');
              if (enabled && pending + unread + alerts + collab + intel > last && document.hidden) {
                new Notification('办公消息', { body: link.textContent });
              }
              last = pending + unread + alerts + collab + intel;
            } catch { link.textContent = '消息中心'; }
          };
          refreshCounts();
          setInterval(refreshCounts, 15000);
        }
        const label = document.getElementById('current-user');
        label.textContent = data.user.username;
        label.title = `${who} · ${data.user.role}`;
        label.hidden = false;
        document.getElementById('btn-logout').hidden = false;
        document.getElementById('btn-password').hidden = false;
      }
    }).catch(() => { /* ignore */ });

    // 助手抽屉 / 主题 / 快捷键
    document.getElementById('assistant-open')?.addEventListener('click', () => openAssistant());
    document.getElementById('assistant-task')?.addEventListener('click', () => {
      const input = document.getElementById('assistant-input');
      const goal = input.value.trim();
      if (!goal || goal.length > 300) {
        toast('请在输入框填写 1 至 300 字的任务目标', 'info');
        input.focus();
        return;
      }
      store.pendingCommand = goal;
      store.pendingSample = null;
      store.planFromAssistant = true;
      input.value = '';
      closeAssistant();
      if (store.route === 'dashboard') void renderRoute();
      else ctx.navigate('dashboard');
    });
    document.getElementById('assistant-close')?.addEventListener('click', () => closeAssistant());
    document.getElementById('assistant-backdrop')?.addEventListener('click', () => closeAssistant());
    document.getElementById('assistant-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (assistant.pending) assistant.controller?.abort();
      else sendAssistant();
    });
    document.getElementById('assistant-input')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendAssistant();
      }
    });
    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (assistantVisible) closeAssistant();
        else openAssistant();
      } else if (event.key === 'Escape' && assistantVisible) {
        closeAssistant();
      }
    });
    // 已在命令台时，侧栏「新建任务」清空当前表单并聚焦输入框（否则同 hash 锚点不会触发 hashchange）
    document.getElementById('studio-new-task')?.addEventListener('click', (event) => {
      if (!location.hash.startsWith('#/command')) return;
      event.preventDefault();
      const cmd = document.getElementById('cmd-text');
      if (cmd && !cmd.closest('[hidden]')) {
        cmd.value = '';
        document.querySelectorAll('#cmd-tools input, #cmd-docs input').forEach((box) => { box.checked = false; });
        for (const [id, value] of [['cmd-files', ''], ['cmd-domains', ''], ['cmd-max', ''], ['cmd-case-id', ''], ['cmd-case-title', '']]) {
          const field = document.getElementById(id);
          if (field) field.value = value;
        }
        for (const id of ['cmd-result', 'cmd-preview-result']) {
          const box = document.getElementById(id);
          if (box) box.innerHTML = '';
        }
        cmd.dispatchEvent(new Event('input', { bubbles: true }));
        history.replaceState(null, '', '#/command');
        cmd.focus();
        cmd.scrollIntoView({ block: 'center' });
        toast('已新建空白任务，输入内容后点击「执行」', 'ok');
      } else {
        store.pendingSample = null;
        store.pendingCommand = null;
        if (location.hash === '#/command') renderRoute();
        else location.hash = '#/command';
      }
    });
    document.getElementById('theme-toggle')?.addEventListener('click', () => {
      const next = { dark: 'system', system: 'light', light: 'dark' }[document.documentElement.dataset.preference];
      applyTheme(next);
    });
  }

  async function boot() {
    try {
      const savedTheme = localStorage.getItem('safe-office.theme');
      applyTheme(['dark', 'system'].includes(savedTheme) ? savedTheme : 'light');
    } catch {
      applyTheme('light');
    }
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (document.documentElement.dataset.preference === 'system') applyTheme('system');
    });
    bindChrome();
    checkHealth();
    setInterval(checkHealth, 60 * 1000);
    if (!location.hash) history.replaceState(null, '', '#/dashboard');
    try {
      await ctx.refreshBootstrap();
    } catch (err) {
      toast('无法连接控制台服务：' + errorText(err), 'error');
    }
    renderNav();
    renderChrome();
    await renderRoute();

    let polling = false;
    setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        await ctx.refreshState();
        setConnection(true);
      } catch {
        store.offline = true;
        setConnection(false);
        renderChrome();
      } finally {
        polling = false;
      }
    }, 5000);
  }

  window.addEventListener('hashchange', renderRoute);
  boot().catch((err) => {
    const root = document.getElementById('view');
    if (root) root.innerHTML = `<div class="notice block">启动失败：${esc(errorText(err))}</div>`;
  });
})();
