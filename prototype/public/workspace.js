'use strict';

window.Workspace = (() => {
  const paths = {
    brand: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6Z M7 13l4-5 3 5 3-3',
    menu: 'M3 5h18M3 12h18M3 19h18',
    settings: 'M3 7h4m5 0h9M3 17h9m5 0h4M7 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M12 17a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
    arrow: 'M4 12h16m-6-6 6 6-6 6',
    dashboard: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    command: 'M3 4h18v16H3zM7 9l3 3-3 3m6 0h4',
    cases: 'M3 7h18v13H3zM8 7V4h8v3M3 12h18m-9 0v2',
    approvals: 'M5 4h14v17H5zM9 3h6v3H9zM8 13l3 3 5-6',
    replay: 'M3 10a9 9 0 1 1 1 7M3 5v5h5m4-3v6l4 2',
    files: 'M2 5h8l2 3h10v12H2zM2 11h20',
    reviewdesk: 'M11 20H4V3h11l4 4v3M8 8h5m-5 4h2m2 3a4 4 0 1 0 8 0 4 4 0 1 0-8 0m7 3 3 3',
    writing: 'M13 4H4v16h16v-9M9 15l1-4 9-9 3 3-9 9z',
    meetings: 'M2 6h13v12H2zM15 10l7-4v12l-7-4',
    monitor: 'M2 4h20v14H2zM8 21h8m-4-3v3M5 12h3l2-4 4 6 2-3h3',
    agents: 'M3 7h18v13H3zM12 3v4M8 12v2m8-2v2m-6 3h4',
    orchestration: 'M3 3h6v6H3zM15 15h6v6h-6zM9 6h9v9M6 9v9h9',
    intel: 'M12 2 2 8l10 6 10-6zM2 12l10 6 10-6M2 16l10 6 10-6',
    decisions: 'M3 20h18M5 16v-5m7 5V4m7 12V8',
    communications: 'M3 4h18v13H9l-6 4zM7 9h10M7 13h6',
    minutes: 'M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h4',
    mail: 'M2 5h20v14H2zM2 6l10 8L22 6',
    calendar: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18m-14 5h2m4 0h2',
    contacts: 'M8 8a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21a8 6 0 0 1 16 0',
    office: 'M4 21V3h11v18m0-12h5v12H2M8 8h3m-3 4h3m-3 4h3',
    assistant: 'M10 3Q10 12 2 13q8 1 8 9 1-8 9-9-8-1-9-10M19 2v6m-3-3h6',
    device: 'M6 2h12v20H6zM11 18h2',
    governance: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6Z M8 12l3 3 5-6',
    demo: 'M6 3v18l14-9z',
  };

  function icon(name) {
    return `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  }

  function bindNavigation() {
    document.querySelectorAll('[data-symbol]').forEach(el => { el.innerHTML = icon(el.dataset.symbol); });
    const nav = document.querySelector('#workspace-nav');
    const shade = document.querySelector('#nav-shade');
    const toggle = document.querySelector('#nav-toggle');
    const search = document.querySelector('#nav-search');
    const settings = document.querySelector('#workspace-settings');
    function showNav(open) {
      nav.classList.toggle('expanded', open);
      shade.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      document.querySelector('.studio-main').inert = open;
      if (open) search.focus();
      else toggle.focus();
    }
    toggle.onclick = () => showNav(true);
    shade.onclick = () => showNav(false);
    nav.addEventListener('click', event => {
      if (!shade.hidden && event.target.closest('a,button')) showNav(false);
    });
    document.addEventListener('keydown', event => {
      if (!shade.hidden && event.key === 'Escape') showNav(false);
    });
    window.matchMedia('(max-width: 900px)').addEventListener('change', () => {
      if (!shade.hidden) showNav(false);
    });
    search.oninput = () => {
      const term = search.value.trim();
      nav.querySelectorAll('.nav-item').forEach(item => { item.hidden = !item.textContent.includes(term); });
      nav.querySelectorAll('.studio-nav-section').forEach(section => {
        section.hidden = !section.querySelector('.nav-item:not([hidden])');
      });
      document.querySelector('#nav-empty').hidden = Boolean(nav.querySelector('.nav-item:not([hidden])'));
    };
    document.querySelector('#settings-toggle').onclick = () => settings.showModal();
    settings.addEventListener('click', event => {
      if (event.target.closest('a')) settings.close();
    });
  }

  function workday(panel, context, esc) {
    const request = (action, fields) => window.API.post('/api/agent', { action, ...fields });
    const runLink = id => '#/agents?tab=runs&run=' + encodeURIComponent(id);
    const destinations = {
      contracts: '#/reviewdesk', rectifications: '#/monitor?tab=events', budgets: '#/intel?tab=alerts',
      devices: '#/monitor', meetings: '#/meetings', messages: '#/communications',
    };
    let busy = false;
    let schedule;
    function draw(data) {
      const { brief, pending, runs } = data;
      schedule = data.schedule;
      const pulse = panel.parentElement.querySelector('office-pulse');
      if (pulse) pulse.setAttribute('snapshot', JSON.stringify({ pending, runs }));
      const sections = (brief?.sections || []).filter(section => section.count);
      const summary = brief ? `${esc(brief.date)} · ${brief.totalOpen} 项待关注` : '汇总履约、整改、审批、预算、会议和设备动态';
      panel.innerHTML = `<div class="spread"><div class="workday-title">${icon('assistant')}<h2>今日简报</h2><span class="sub-text">${summary}</span></div>
        <div class="btn-row">
          <a href="#/intel?tab=alerts">待确认风险 ${pending}</a>
          <button class="btn ghost small" data-day-refresh>${brief ? '重新扫描' : '扫描风险并生成简报'}</button>
        </div></div>
        <div class="workday-grid">
          ${sections.map(section => `<details><summary>${esc(section.title)} · ${section.count}</summary>
            ${section.items.map(item => `<a href="${item.link === '#/approvals' ? '#/approvals' : destinations[section.key]}">${esc(item.text)}</a>`).join('')}</details>`).join('')}
        </div>
        ${brief?.scan ? `<p class="sub-text">本次扫描命中 ${brief.scan.total} 条风险，新增 ${brief.scan.created} 条，更新 ${brief.scan.updated} 条。</p>` : ''}
        ${runs.length ? `<h3>继续跟进</h3>${runs.map(run => `<a class="day-run" href="${runLink(run.id)}">
          <div><strong>${esc(run.goal)}</strong><small>${esc(run.note || run.nextTitle || '')}</small></div>
          <span>${run.failures ? '有步骤失败' : esc(run.status)}</span>${icon('arrow')}</a>`).join('')}` : ''}
        <div class="spread day-settings">
          <div class="btn-row"><label>每日巡检 · 北京时间 <input type="time" required value="${esc(schedule?.time || '08:30')}" aria-label="每日巡检时间"></label>
          <button class="btn small ghost" data-day-save>${schedule?.enabled ? '保存时间' : '开启每日巡检'}</button>
          ${schedule?.enabled ? '<button class="btn small ghost" data-day-stop>停用</button>' : ''}
          ${schedule?.status ? `<small>上次${esc(schedule.status)}</small>` : ''}</div>
          <a href="#/agents?tab=proactive">管理自主任务</a>
        </div>`;
    }
    async function load(button) {
      if (busy) return;
      busy = true;
      if (button) button.disabled = true;
      try {
        if (button?.hasAttribute('data-day-save')) {
          const time = panel.querySelector('input');
          if (!time.reportValidity()) return;
          await request('schedule-save', { id: schedule?.id, name: '每日风险巡检与简报', kind: 'daily_review', trigger: 'daily', time: time.value, enabled: true });
        }
        if (button?.hasAttribute('data-day-stop')) await request('schedule-toggle', { id: schedule.id, enabled: false });
        const data = await request('workday', { refresh: Boolean(button?.hasAttribute('data-day-refresh')) });
        if (panel.isConnected) draw(data);
      } catch (err) {
        if (!panel.isConnected) return;
        if (!panel.children.length) panel.innerHTML = '<button class="btn ghost small">重新加载今日简报</button>';
        window.UI.toast(context.errorText(err), 'error');
      } finally {
        busy = false;
        if (button) button.disabled = false;
      }
    }
    panel.onclick = event => {
      const button = event.target.closest('button');
      if (button) void load(button);
    };
    void load();
  }

  function teamDesk(root, context, esc, scene, input, submit) {
    const desk = root.querySelector('#team-desk');
    const project = root.querySelector('#team-project');
    const request = (action, fields) => window.API.post('/api/agent', { action, ...fields });
    let items = [];
    let run;
    let selected;
    let busy = false;
    let poll;
    let stream;
    let admin = false;
    const active = () => desk.isConnected && context.store.route === 'dashboard';

    async function history() {
      const data = await request('my-tasks');
      items = data.items;
      admin = data.admin;
      const model = scene.querySelector('[value="model"]');
      model.disabled = !data.model;
      model.textContent = data.model ? '自主 · 模型规划' : '自主 · 模型未配置';
      const competition = scene.querySelector('[value="competition"]');
      competition.disabled = !data.dual;
      competition.textContent = data.dual ? '自主 · 双模型竞争' : '自主 · 双模型未配置';
      const previous = project.value;
      const projects = new Map((data.projects || []).map(name => [name, name]));
      for (const item of data.cases || []) projects.set(item.id, item.title + ' · ' + item.id);
      project.innerHTML = '<option value="">自动召回</option>' + [...projects]
        .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
      if (projects.has(previous)) project.value = previous;
    }

    function comparePlans(competition) {
      if (!competition) return '';
      const valid = competition.candidates.filter(plan => plan.score !== null);
      return `<details class="team-comparison" open>
        <summary>${valid.length === 1 ? '仅一份有效方案' : '双模型比选'} · ${esc(competition.winner)}</summary>
        ${competition.candidates.map(plan => `<div>
          <strong>${esc(plan.model)}</strong>
          ${plan.score === null ? '未返回有效计划' : `
            <span>${plan.total ? '覆盖 ' + plan.covered + '/' + plan.total : '未识别评分项'} · ${plan.score} 分</span>
            <p>${esc((plan.titles || plan.skills).join(' → '))}</p>
            ${plan.missing?.length ? `<p class="notice warn">未覆盖：${esc(plan.missing.join('、'))}</p>` : ''}
            ${plan.lateReview ? '<small>审查排在起草之后</small>' : ''}`}
        </div>`).join('')}
        ${competition.reason ? `<p>${esc(competition.reason)}</p>` : ''}
        ${competition.votes?.length ? `<p>匿名比选结果 · ${esc(competition.votes.join(' / '))}</p>` : ''}
        <p>规则分每覆盖一项需求加 10 分，每步扣 1 分，起草后才审查扣 15 分。规则分相同时优先主模型。</p>
      </details>`;
    }

    function projectTimeline(sources, query = '', expanded = false) {
      if (!sources) return '';
      return `<details class="team-comparison" data-project-timeline ${expanded ? 'open' : ''}>
        <summary>${esc(sources.title)} · ${query ? '匹配' : '案卷动态'} ${sources.total} 条</summary>
        <form class="btn-row" data-case-search>
          <input class="input" type="search" aria-label="检索案卷动态" maxlength="120" value="${esc(query)}" placeholder="邮件正文、审批状态、会议纪要">
          <button class="btn small" type="submit">检索</button>
          <button type="reset">刷新全部</button>
          <button type="submit" name="related">跨项目核对合同</button>
        </form>
        ${sources.related ? `<section data-related-cases><strong>同编号邮件关联 · ${sources.related.length} 条</strong>
          ${sources.related.map(pair => `<div><strong>${esc(pair.source.contract)} · ${esc(pair.reason)}</strong>
            ${[pair.source, pair.other].map(ref => `<p>${esc(ref.project)} · ${esc(ref.subject)}${ref.amount === null ? '' : ' · ' + esc(ref.amount) + ' 元'}</p>
              <button type="button" data-case-operations="${esc(ref.caseId)}">查看 ${esc(ref.caseId)} 审批</button>`).join('')}</div>`).join('')}
        </section>` : ''}
        <p>${esc(sources.method || '按更新时间排序')} · 最多显示 30 条</p>
        ${sources.items.map(item => `<div><strong>${esc(item.kind)} · ${esc(item.title)}</strong>
          <small>${esc(String(item.updated || '').slice(0, 10))}</small>
          <p>${esc(item.content)}</p>
          ${item.highlights?.length ? `<details><summary>邮件原文要点 · ${item.highlights.length} 条</summary>
            ${item.highlights.map(field => `<p>${esc(field.label)} · 第 ${field.line} 行<br>${esc(field.quote)}</p>`).join('')}</details>` : ''}
          ${item.kind === '会议' ? '<a href="#/meetings?id=' + encodeURIComponent(item.id) + '">查看会议</a>'
            : '<button type="button" data-case-operations>查看案卷审批</button>'}</div>`).join('')}
      </details>`;
    }

    function activity(message) {
      return `<li data-feed-step="${esc(message.step)}"><small>${esc(message.sender)} → ${esc(message.recipient)} · ${esc(message.kind)}</small>
        <div>${esc(message.content)}</div></li>`;
    }

    async function follow(task) {
      const controller = new AbortController();
      stream = controller;
      try {
        const response = await fetch('/api/agent', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run-stream', runId: task.id, after: task.messages.at(-1)?.id || 0 }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('读取协作动态失败');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        while (active() && run === task && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            if (!line || run !== task || controller.signal.aborted) continue;
            const message = JSON.parse(line);
            task.messages.push(message);
            const list = desk.querySelector('[data-team-feed]');
            list.insertAdjacentHTML('beforeend', activity(message));
            if (desk.querySelector('[data-team-filter]')?.checked) filterFeed();
            list.scrollTop = list.scrollHeight;
            const row = [...desk.querySelectorAll('[data-team-step]')].find(item => item.dataset.teamStep === message.step);
            if (row && ['委派', '交付', '失败'].includes(message.kind)) {
              row.querySelector('small').textContent = message.kind === '委派' ? '执行中' : message.kind;
            }
          }
        }
      } catch {
        // Reconcile with the durable run snapshot after a disconnect.
      } finally {
        if (!controller.signal.aborted && run === task && active()) {
          poll = setTimeout(() => {
            if (active()) void open('run-detail', { runId: task.id });
          }, 450);
        }
        controller.abort();
      }
    }

    function filterFeed() {
      const filter = desk.querySelector('[data-team-filter]');
      for (const item of desk.querySelectorAll('[data-feed-step]')) {
        item.hidden = !!filter?.checked && item.dataset.feedStep !== selected;
      }
    }

    function showStep(step) {
      selected = step.id;
      const filter = desk.querySelector('[data-team-filter]');
      if (filter?.checked) filterFeed();
      const panel = desk.querySelector('[data-team-output]');
      const result = step.result || {};
      const evidence = [...(result.evidence || []), ...(result.policies || [])];
      const report = step.skill === 'draft.generate';
      const notice = step.skill === 'meeting.notice';
      const verifyContract = report && !result.missingContract && step.status === '已执行' && /采购合同/.test(run.goal)
        && !(result.evidence || []).some(item => /采购合同/.test(item.title));
      const deliveries = (run.deliveries || []).filter(item => item.stepId === step.id);
      panel.innerHTML = `<h3>${esc(step.title)}</h3>
        <p class="sub-text">${esc(step.stage)} · ${esc(step.levelRequired)} · ${esc(step.risk)}风险</p>
        ${verifyContract ? '<p class="notice warn" data-team-check>当前原文引用的标题中未见“采购合同”。请核对合同原文和项目归属，会议材料仅供参考。</p>' : ''}
        ${result.missingContract ? '<a href="#/files" data-team-check>前往文件管理补充采购合同</a>' : ''}
        ${deliveries.map(item => `<p data-team-receipt>${report ? '写作草稿已保存' : '会议草稿已创建'} · ${esc(new Date(item.created).toLocaleString())}</p>`).join('')}
        ${step.status === '已执行' && result.text && !result.missingContract && (report || notice)
          ? `<button class="btn small" data-team-transfer>${report ? (deliveries.length ? '打开写作草稿' : '保存到写作草稿') : (deliveries.length ? '另建会议' : '填写会议安排')} ${icon('arrow')}</button>` : ''}
        <pre>${esc(step.error || result.text || result.summary || step.description)}</pre>
        ${evidence.length ? '<h4>依据与引用</h4>' : ''}
        ${evidence.map(item => {
          const label = esc(item.title || item.tier || '依据');
          const link = String(item.link || '');
          return `<blockquote>${link.startsWith('#/') ? `<a href="${esc(link)}">${label}</a>` : label}
            <small>${esc(item.locator || '')}</small><p>${esc(item.quote || '')}</p></blockquote>`;
        }).join('')}`;
      desk.querySelectorAll('[data-team-step]').forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.teamStep === step.id));
      });
    }

    function draw() {
      desk.hidden = false;
      const blocked = run?.steps.some(step => ['失败', '待审批'].includes(step.status));
      const canStart = run && !run.contract?.unavailable && !run.background && !blocked && ['待确认', '执行中'].includes(run.status);
      desk.innerHTML = `<aside><h3>最近任务</h3>
        ${items.map(item => `<button data-team-run="${esc(item.id)}" aria-pressed="${item.id === run?.id}">
          <strong>${esc(item.goal)}</strong><small>${esc(item.id === run?.id ? run.status : item.status)}</small></button>`).join('') || '<p>暂无协作任务</p>'}
        <a href="#/agents?tab=runs">全部协作任务</a>
        ${admin ? '<button data-team-health>检查会审节点</button><div data-team-nodes role="status"></div>' : ''}</aside>
        ${run ? `<div class="team-plan">
          <div class="spread"><h3>${esc(run.template)}</h3><span>${esc(run.queueStatus || run.status)}</span></div>
          <p>${esc(run.goal)}</p>
          ${run.contract?.unavailable ? '<div class="notice warn">合同版本或权限发生变化，原结果已隐藏。<button type="button" data-reselect>重新选取合同</button></div>'
            : run.contract ? `<div class="contract-bound">${icon('files')}<div><a href="${esc(run.contract.link)}">${esc(run.contract.title)}</a>
              <small>指定原文 · 版本 ${esc(run.contract.digest.slice(0,10))}</small></div></div>` : ''}
          ${run.project ? `<p class="sub-text">项目记忆 · ${esc(run.project)} · ${run.memories.length} 条</p>` : ''}
          ${projectTimeline(run.sources)}
          ${run.memories.length ? `<details><summary>已召回记忆</summary>${run.memories.map(item => `<p>${esc(item.title)}</p>`).join('')}</details>` : ''}
          ${comparePlans(run.competition)}
          <progress max="100" value="${esc(run.metrics.progress)}" aria-label="完成进度"></progress>
          <div class="btn-row">
            ${run.background ? '<button class="btn small ghost" data-team-pause>暂停任务</button>' : ''}
            ${run.status === '已暂停' && !blocked && !run.contract?.unavailable ? '<button class="btn small" data-team-resume>恢复后台执行</button>' : ''}
            ${canStart ? '<button class="btn small" data-team-confirm>确认并后台执行</button>' : ''}
            <a href="#/agents?tab=runs&run=${encodeURIComponent(run.id)}">${run.status === '等待审批' ? '查看待审批步骤' : blocked ? '处理失败步骤' : '任务详情与跟进'}</a>
          </div>
          ${run.background || run.messages?.length ? `<section class="team-activity">
            <div class="spread"><strong>协作动态</strong>
              <label><input type="checkbox" data-team-filter> 仅看当前步骤</label>
            </div><ol data-team-feed aria-live="polite">${(run.messages || []).map(activity).join('')}</ol>
          </section>` : ''}
          ${run.steps.map(step => `<button data-team-step="${esc(step.id)}">
            <span class="team-dot" data-state="${esc(step.status)}"></span>
            <strong>${esc(step.title)}<span class="step-owner">${esc(step.agentName || step.agentId || step.skill)} · ${esc(step.stage || step.skill)}</span></strong><small>${esc(step.status)}</small></button>`).join('')}
        </div><article data-team-output></article>` : ''}`;
      if (!run) return;
      const step = run.steps.find(item => item.id === selected)
        || run.steps.find(item => item.skill === 'draft.generate' && item.status === '已执行')
        || run.steps.find(item => item.status === '失败') || run.steps[0];
      desk.querySelector('[data-team-filter]')?.addEventListener('change', filterFeed);
      if (step) showStep(step);
    }

    async function open(action, fields = {}) {
      if (busy) return;
      busy = true;
      clearTimeout(poll);
      stream?.abort();
      submit.disabled = scene.disabled = project.disabled = true;
      desk.hidden = false;
      const creating = action === 'run-create';
      const previous = run;
      if (creating) desk.innerHTML = '<p role="status">正在规划任务并核对工具权限…</p>';
      try {
        if (action === 'history') {
          await history();
          run = items.length ? (await request('run-detail', { runId: items[0].id })).run : null;
        } else {
          run = (await request(action, fields)).run;
        }
        if (!active()) return;
        if (creating && !fields.contract && input.value.trim() === fields.goal) {
          input.value = '';
          context.store.pendingCommand = null;
        }
        if (run && (creating || !run.background)) {
          items = [run, ...items.filter(item => item.id !== run.id)].slice(0, 12);
        }
        if (previous?.id !== run?.id) selected = null;
        draw();
        if (creating || action === 'history') desk.scrollIntoView({ block: 'nearest' });
        if (run?.background) void follow(run);
        const list = desk.querySelector('[data-team-feed]');
        if (list) list.scrollTop = list.scrollHeight;
      } catch (err) {
        if (!active()) return;
        draw();
        if (run?.background && action !== 'run-detail') void follow(run);
        window.UI.toast(context.errorText(err), 'error');
      } finally {
        busy = false;
        submit.disabled = scene.disabled = project.disabled = false;
      }
    }

    async function findSources(event) {
      const form = event.target.closest('[data-case-search]');
      if (!form) return;
      event.preventDefault();
      const timeline = form.closest('[data-project-timeline]');
      const query = event.type === 'reset' ? '' : form.querySelector('input').value.trim();
      const caseId = run.sources.id;
      form.querySelectorAll('button').forEach(button => { button.disabled = true; });
      try {
        const { sources } = await request('case-memory', { caseId, q: query, related: event.submitter?.name === 'related' });
        if (timeline.isConnected) timeline.outerHTML = projectTimeline(sources, query, true);
      } catch (err) {
        if (timeline.isConnected) {
          timeline.remove();
          window.UI.toast(context.errorText(err), 'error');
        }
      }
    }
    desk.onsubmit = findSources;
    desk.onreset = findSources;
    desk.onclick = async event => {
      const button = event.target.closest('button');
      if (!button || busy) return;
      if (button.hasAttribute('data-reselect')) return chooseContract();
      if (button.hasAttribute('data-case-operations')) {
        context.store.caseFilter = button.dataset.caseOperations || run.sources.id;
        return context.navigate('approvals');
      }
      if (button.hasAttribute('data-team-health')) {
        const panel = desk.querySelector('[data-team-nodes]');
        panel.textContent = '正在检测…';
        request('team-nodes').then(({ nodes }) => {
          panel.textContent = nodes.map(node => node.name + ' · ' + (node.online
            ? '在线 ' + node.latency + ' ms · ' + node.skills.length + ' 项能力' : '离线')).join(' / ') || '未配置远程节点';
        }).catch(err => { panel.textContent = context.errorText(err); });
        return;
      }
      if (button.dataset.teamRun) return open('run-detail', { runId: button.dataset.teamRun });
      if (button.hasAttribute('data-team-pause')) return open('run-pause', { runId: run.id });
      if (button.hasAttribute('data-team-resume')) return open('run-background', { runId: run.id, resume: true });
      if (button.hasAttribute('data-team-confirm')) return open('run-background', { runId: run.id });
      if (button.dataset.teamStep) {
        showStep(run.steps.find(step => step.id === button.dataset.teamStep));
        if (window.innerWidth < 760) desk.querySelector('article').scrollIntoView({ block: 'start' });
      }
      if (button.hasAttribute('data-team-transfer')) {
        if (run.contract) {
          const previous = run;
          await open('run-detail', { runId: previous.id });
          if (!active() || run === previous || run?.id !== previous.id || run.contract?.unavailable) return;
        }
        const step = run.steps.find(item => item.id === selected);
        const route = step.skill === 'draft.generate' ? 'writing' : 'meetings';
        context.store.teamTransfer = { route, actor: context.store.bootstrap.authUser.username, step, goal: run.goal, caseId: run.sources?.id };
        context.navigate(route);
      }
    };
    const picker = root.querySelector('.contract-picker');
    const query = picker.querySelector('input');
    const choices = picker.querySelector('[data-contract-list]');
    const plan = picker.querySelector('[data-contract-plan]');
    const status = picker.querySelector('[role=status]');
    let contracts = [];
    let pickerRevision = 0;

    function filterContracts() {
      const term = query.value.trim().toLowerCase();
      const rows = contracts.filter(item => (item.title + ' ' + item.doc).toLowerCase().includes(term));
      plan.disabled = true;
      plan.textContent = '生成会审计划';
      status.textContent = rows.length ? `共 ${rows.length} 份 · 选择一份原文，由法务、财务交叉复核后起草报告`
        : contracts.length ? '没有匹配的合同' : '最近 120 份文件中没有可读取的采购合同，请先导入合同原文。';
      choices.innerHTML = rows.map(item => `<label>
        <input type="radio" name="contract" value="${esc(item.doc)}">
        <span><strong>${esc(item.title)}</strong><small>${esc(item.doc)} · ${item.unread ? '待授权读取' : '版本 ' + esc(item.digest.slice(0,10))}</small></span>
      </label>`).join('');
    }

    async function chooseContract() {
      if (busy) return;
      const revision = ++pickerRevision;
      contracts = [];
      choices.replaceChildren();
      query.value = '';
      plan.disabled = query.disabled = true;
      status.textContent = '正在核对合同权限与版本…';
      picker.showModal();
      try {
        const data = await request('contract-options');
        if (!active() || !picker.open || revision !== pickerRevision) return;
        contracts = data.items;
        query.disabled = false;
        filterContracts();
        query.focus();
      } catch (err) {
        if (revision === pickerRevision) status.textContent = context.errorText(err);
      }
    }
    query.oninput = filterContracts;
    const selection = () => contracts.find(row => row.doc === choices.querySelector(':checked')?.value);
    choices.onchange = () => {
      const item = selection();
      plan.disabled = !item;
      plan.textContent = item?.unread ? '授权读取原文' : '生成会审计划';
    };
    picker.querySelector('a').onclick = () => picker.close();
    plan.onclick = async () => {
      const item = selection();
      if (!item || busy) return;
      if (item.unread) {
        const revision = pickerRevision;
        plan.disabled = query.disabled = true;
        choices.querySelectorAll('input').forEach(field => { field.disabled = true; });
        status.textContent = '正在本地读取并核对原文…';
        try {
          await context.runCommand({ command: '会审读取：' + item.doc, modelLocation: 'local',
            tools: ['readDoc'], documentIds: [item.doc] });
          const data = await request('contract-options');
          if (!active() || !picker.open || revision !== pickerRevision) return;
          contracts = data.items;
          filterContracts();
          const selected = Array.from(choices.querySelectorAll('input')).find(field => field.value === item.doc);
          if (!selected || contracts.find(row => row.doc === item.doc)?.unread) {
            status.textContent = '未能核对合同正文，请检查文件内容、读取权限和安全审计。';
          } else {
            selected.click();
            status.textContent = '已读取原文，请核对名称与版本后生成计划。';
          }
        } catch (err) {
          if (revision === pickerRevision) {
            filterContracts();
            status.textContent = context.errorText(err);
          }
        } finally {
          if (revision === pickerRevision) query.disabled = false;
        }
        return;
      }
      picker.close();
      return open('run-create', {
        goal: '采购合同法务与财务交叉会审并生成风险报告 · ' + item.digest.slice(0,10), planning: 'experts',
        contract: { doc: item.doc, digest: item.digest },
      });
    };
    root.querySelector('[data-contract-open]').onclick = chooseContract;
    root.querySelector('[data-team-history]').onclick = () => open('history');
    root.querySelector('[data-team-example]').onclick = () => {
      if (busy) return;
      scene.value = 'team';
      scene.onchange();
      input.value = '检查最近的采购合同，找出风险，整理一份报告，并安排下周评审会议';
      context.store.pendingCommand = input.value;
      input.focus();
    };
    void history().catch(() => { /* The history button retries on demand. */ });
    return goal => open('run-create', { goal, planning: scene.value === 'team' ? 'local' : scene.value, project: project.value });
  }

  function connect(root, context, esc) {
    workday(root.querySelector('#workday'), context, esc);
    const scene = root.querySelector('#dash-scene');
    const input = root.querySelector('#dash-command');
    const send = root.querySelector('#dash-send');
    const submit = root.querySelector('#dash-start');
    const output = root.querySelector('#flow-result');
    const recent = root.querySelector('#flow-recent');
    const normalHint = input.placeholder;
    const createTeam = teamDesk(root, context, esc, scene, input, submit);
    const teamSelected = () => ['team', 'experts', 'model', 'competition'].includes(scene.value);
    const prompts = {
      'doc-loop': '例如：起草下周采购项目评审会议通知',
      'decision-loop': '例如：比较自建与采购两种实施方案',
      'monitor-loop': '例如：分析机房温度异常并整理处置建议',
    };
    const request = (action, fields) => window.API.post('/api/orch', { action, ...fields });
    const href = id => '#/orchestration?run=' + encodeURIComponent(id);
    const active = () => scene.isConnected && context.store.route === 'dashboard';
    let generation = 0;
    let busy = false;

    function changeScene() {
      send.hidden = Boolean(scene.value);
      input.placeholder = prompts[scene.value] || normalHint;
      const hint = root.querySelector('#team-hint');
      root.querySelector('#team-options').hidden = !teamSelected();
      hint.textContent = scene.value === 'experts'
        ? '按目标匹配可用专家，独立检查后交叉复核。已配置的会审节点仅接收意见编号、风险、核验状态及有无引文。'
        : scene.value === 'team'
        ? '本地匹配业务模板，确认后可关闭网页，遇到审批将暂停。'
        : (scene.value === 'competition' ? '两款模型将分别接收目标并生成计划。会审时仅发送意见编号、角色、风险与核验状态供复核。' : '目标将发送至配置的模型。')
          + '请仅输入可公开内容。项目记忆仅在本地检索。';
      const chatHint = root.querySelector('#dash-chat-hint');
      if (chatHint) chatHint.hidden = Boolean(scene.value);
      submit.innerHTML = (teamSelected() ? '生成计划' : scene.value ? '执行至审批或结束' : '开始任务') + icon('arrow');
      context.store.pendingSample = null;
      delete input.dataset.sampleId;
    }
    scene.onchange = changeScene;
    if (context.store.planFromAssistant) {
      context.store.planFromAssistant = false;
      scene.value = 'team';
      changeScene();
      input.focus();
    }

    async function refresh() {
      const ticket = ++generation;
      try {
        const { items } = await request('my-recent');
        if (!active() || ticket !== generation) return;
        recent.hidden = !items.length;
        recent.innerHTML = `<div class="card-head"><h2>我的智能任务</h2><a href="#/orchestration">全部编排</a></div>` +
          items.map(item => `<button class="flow-row" data-flow="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            <span>${esc(item.sceneName)}</span><strong>${esc(item.goal)}</strong><span>${esc(item.status)}</span>${icon('arrow')}</button>`).join('');
      } catch {
        if (!active() || ticket !== generation) return;
        recent.hidden = false;
        recent.innerHTML = '<a href="#/orchestration">近期智能任务加载失败，前往智能编排查看</a>';
      }
    }

    function display(run) {
      const canContinue = ['待确认', '运行中'].includes(run.status);
      output.hidden = false;
      output.innerHTML = `<div class="spread"><strong>${esc(run.goal)}</strong>
        <span>${esc(run.status)} · ${esc(run.metrics.progress)}%</span></div>
        <progress max="100" value="${esc(run.metrics.progress)}"></progress>
        ${run.nodes.map(node => {
          const body = node.error || node.result?.text || node.result?.summary;
          const title = esc(node.name) + ' · ' + esc(node.status);
          return body ? `<details><summary>${title}</summary><pre>${esc(body)}</pre></details>` : `<div>${title}</div>`;
        }).join('')}
        <div class="btn-row">
          ${busy ? '正在执行，离开后可从我的智能任务继续' : canContinue ? '<button class="btn small" id="flow-next">继续执行</button>' : ''}
          <a href="${href(run.id)}">${run.status === '等待审批' ? '查看并审批' : '任务详情'}</a>
        </div>`;
      const next = output.querySelector('#flow-next');
      if (next) next.onclick = () => operate(run.id, true);
    }

    async function operate(runId, execute, goal) {
      if (busy) return;
      output.hidden = false;
      if (goal?.length > 300) {
        output.textContent = '智能任务目标最多 300 字，请精简后再试。';
        return;
      }
      busy = true;
      submit.disabled = scene.disabled = true;
      recent.querySelectorAll('button').forEach(button => { button.disabled = true; });
      output.textContent = runId ? '正在读取任务…' : '正在创建任务…';
      let run;
      let error = '';
      try {
        const response = runId ? await request('run-detail', { runId })
          : await request('run-create', { sceneKey: scene.value, goal, maxLoops: 3 });
        run = response.run;
        if (!active()) return;
        if (!runId && input.value.trim() === goal) {
          input.value = '';
          context.store.pendingCommand = null;
        }
        for (let step = 0; execute && step < 40 && active(); step++) {
          if (!['运行中', '待确认'].includes(run.status)) break;
          display(run);
          const result = await request('run-step', { runId: run.id });
          run = result.run;
          if (!['executed', 'looped'].includes(result.action)) break;
        }
      } catch (err) {
        error = context.errorText(err);
      } finally {
        busy = false;
        if (active()) {
          submit.disabled = scene.disabled = false;
          if (run) display(run);
          else output.textContent = '';
          if (error) {
            const message = document.createElement('p');
            message.textContent = error;
            output.append(message);
          }
          void refresh();
        }
      }
    }
    recent.onclick = event => {
      const row = event.target.closest('[data-flow]');
      if (row) void operate(row.dataset.flow, false);
    };
    void refresh();
    return {
      selected: () => Boolean(scene.value),
      start: goal => {
        if (!teamSelected()) return operate(null, true, goal);
        if (goal.length > 300) return window.UI.toast('任务目标最多 300 字', 'error');
        output.hidden = true;
        return createTeam(goal);
      },
      reset() { scene.value = ''; changeScene(); },
    };
  }

  function metrics(container, entries) {
    const { esc } = window.UI;
    container.classList.add('center-metrics');
    if (window.OfficeUI) return window.OfficeUI.metrics(container, entries);
    container.innerHTML = entries.map(([symbol, title, value, detail]) =>
      `<span class="metric"><i>${icon(symbol)}</i><span>${esc(title)} <strong>${esc(value)}</strong></span><small>${esc(detail)}</small></span>`
    ).join('');
  }

  // Keep the controls when a favorite, category or selected record changes.
  function listFilter(placeholder, allLabel, filters) {
    const bar = document.createElement('div');
    bar.className = 'center-filter';
    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'input';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    const select = document.createElement('select');
    select.className = 'select';
    select.setAttribute('aria-label', allLabel);
    select.add(new Option(allLabel, ''));
    for (const label of Object.keys(filters)) select.add(new Option(label, label));
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'btn ghost small';
    clear.textContent = '重置';
    const count = document.createElement('output');
    bar.append(input, select, clear, count);
    let rows = [];
    function update() {
      const term = input.value.trim().toLowerCase();
      const matches = filters[select.value];
      let visible = 0;
      for (const row of rows) {
        row.hidden = Boolean((matches && !matches(row)) || (term && !row.textContent.toLowerCase().includes(term)));
        if (!row.hidden) visible++;
      }
      clear.hidden = !term && !matches;
      count.textContent = visible ? `${visible} / ${rows.length}` : '无匹配结果';
    }
    input.oninput = select.onchange = update;
    clear.onclick = () => {
      input.value = select.value = '';
      update();
      input.focus();
    };
    return list => {
      bar.remove();
      rows = list ? [...list.children] : [];
      if (!rows.length) return;
      list.before(bar);
      update();
    };
  }

  return { bindNavigation, connect, icon, metrics, listFilter };
})();
