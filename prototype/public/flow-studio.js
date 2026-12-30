'use strict';

window.flowStudio = async function flowStudio(root, api, esc, toast) {
  const $ = selector => root.querySelector(selector);
  const request = (action, data = {}) => api('flow-' + action, data);
  const text = value => esc(String(value ?? ''));
  const button = (action, label, style = '') => `<button type="button" data-action="${action}" class="fs-btn ${style}">${label}</button>`;
  const options = (entries, value) => Object.entries(entries).map(([id, label]) =>
    `<option value="${text(id)}" ${id === value ? 'selected' : ''}>${text(label)}</option>`).join('');
  let catalog;
  try { catalog = await request('list'); }
  catch (error) { root.textContent = error.message; return; }
  const { labels, operations, users, owner } = catalog;
  const skillNames = { legal: '法务 · 合同审查', finance: '财务 · 金额核查', security: '安全 · 敏感检查',
    discussion: '审查 · 专家会审', verify: '审查 · 证据核验', device: '监控 · 设备巡检',
    draft: '公文 · 起草报告', meeting: '日程 · 会议通知' };
  const colors = { start: '#098672', end: '#098672', condition: '#b66b12', approval: '#c25c32', seal: '#c25c32',
    agent: '#7454c5', model: '#7454c5', knowledge: '#0b8595', ws63: '#b35c67', phone: '#b35c67' };
  const icons = { start: '▶', end: '■', condition: '⑂', map: '𝑥', fork: '⇉', join: '⇥', loop: '↻', agent: '◎',
    knowledge: '▤', model: '✦', draft: '✎', meeting: '▥', approval: '✓', seal: '印', phone: '▯', ws63: '⌁' };
  const groups = { '流程控制': ['start','condition','map','fork','join','loop','end'],
    '智能办公': ['agent','knowledge','model','draft','meeting'], '审批与设备': ['approval','seal','phone','ws63'] };
  const ports = n => n.type === 'condition' ? { yes: '满足', no: '否则', missing: '缺值' } : n.type === 'end' ? {} : { next: '输出' };
  const find = id => graph.nodes.find(n => n.id === id);
  let graph;
  let id;
  let version;
  let job;
  let timer;
  let selected;
  let linking;
  let dirty = false;
  let busy = false;
  let zoom = 1;
  let x = 30;
  let y = 30;
  let drag;
  let clipboard;
  const group = new Set();
  let replay = null;
  let replayTimer;
  let inputs = { goal: '审查采购合同并生成风险报告', amount: '', items: '', risk: '' };
  let aiBackup;
  const undo = [];
  const redo = [];

  root.innerHTML = `
    <header class="fs-bar">
      ${button('shelf','节点库')}${button('side','属性')}${button('full','全屏')}
      <input aria-label="流程名称" class="fs-name" maxlength="80">
      <span class="fs-ver"></span>
      <select aria-label="打开流程" class="fs-library"></select>
      ${button('new','新建')}${button('save','保存版本')}${button('history','运行记录')}
      ${button('test','调试')}${button('run','▶ 运行','primary')}
    </header>
    <div class="fs-grid">
      <aside class="fs-shelf"><input type="search" class="fs-search" placeholder="搜索节点" aria-label="搜索节点">
        ${Object.entries(groups).map(([name, types]) => `<h4>${name}</h4>` + types.map(type =>
          `<button type="button" draggable="true" data-type="${type}"><b>${icons[type]}</b>${labels[type]}</button>`).join('')).join('')}
      </aside>
      <div class="fs-plane" tabindex="0" aria-label="流程画布">
        <canvas></canvas><svg class="fs-stream" aria-hidden="true"><g></g></svg><div class="fs-world"></div>
        <div class="fs-tools">${button('arrange','排列')}${button('undo','撤销')}${button('redo','重做')}${button('minus','−')}
          ${button('fit','适应')}${button('plus','＋')}<span class="fs-scale"></span></div>
        <div class="fs-hint"></div>
        <canvas class="fs-map" width="300" height="176" title="点击定位"></canvas>
        <div class="fs-box" hidden></div>
      </div>
      <aside class="fs-side"></aside>
    </div>
    <footer class="fs-ai"><input aria-label="AI 流程要求" placeholder="用公开信息描述新流程，或说明要修改的步骤" maxlength="500">
      ${button('generate','✦ AI 生成')}${button('modify','AI 修改')}</footer>
    <dialog class="fs-dialog"></dialog>`;
  const plane = $('.fs-plane');
  const world = $('.fs-world');
  const canvas = $('canvas');
  const map = $('.fs-map');
  const box = $('.fs-box');
  $('.fs-search').oninput = event => {
    const query = event.target.value.trim().toLowerCase();
    for (const item of root.querySelectorAll('.fs-shelf button')) {
      item.hidden = !item.textContent.toLowerCase().includes(query) && !item.dataset.type.includes(query);
    }
  };
  const side = $('.fs-side');
  const dialog = $('dialog');
  const name = $('.fs-name');

  const library = $('.fs-library');
  const hint = message => { $('.fs-hint').textContent = message; };
  const selectedNode = () => find(selected);
  const editable = () => !job && !busy;

  function node(type, index, left, top, extra = {}) {
    const item = { id: 'n' + index, type, name: labels[type], x: Math.round(left), y: Math.round(top) };
    if (type === 'condition') Object.assign(item, { field: 'amount', op: 'gt', value: '500000' });
    if (type === 'map') item.text = '{{goal}}\n{{input}}';
    if (type === 'agent' || type === 'loop') item.skill = 'legal';
    if (type === 'loop') Object.assign(item, { field: 'items', limit: 3 });
    if (type === 'approval') item.reviewer = users[0]?.id || '';
    if (['agent','model','knowledge','draft','meeting'].includes(type)) item.field = 'goal';
    return Object.assign(item, extra);
  }

  function sample(kind) {
    const nodes = [];
    const edges = [];
    function put(type, col, row, extra) {
      const item = node(type, nodes.length + 1, col * 228, row * 145, extra);
      nodes.push(item);
      return item.id;
    }
    function wire(from, to, port = 'next') { edges.push({ from, port, to }); }
    const start = put('start', 0, 1);
    if (kind === 'purchase') {
      const check = put('condition', 1, 1, { name: '合同金额判断' });
      const team = put('agent', 2, 0, { skill: 'discussion', name: '多专业会审' });
      const legal = put('agent', 2, 1, { name: '常规法务审查' });
      const missing = put('map', 2, 2, { name: '补充材料', text: '未提供有效金额，请补充合同金额后重试。' });
      const end = put('end', 3, 1);
      wire(start, check);
      wire(check, team, 'yes');
      wire(check, legal, 'no');
      wire(check, missing, 'missing');
      for (const from of [team,legal,missing]) wire(from, end);
    } else if (kind === 'parallel') {
      const fork = put('fork', 1, 1);
      const join = put('join', 3, 1);
      wire(start, fork);
      for (const [i, skill] of ['legal','finance'].entries()) {
        const expert = put('agent', 2, i + 0.5, { skill, name: skillNames[skill] });
        wire(fork, expert);
        wire(expert, join);
      }
      wire(join, put('end', 4, 1));
    } else {
      wire(start, put('end', 1, 1));
    }
    return { nodes, edges };
  }

  function updateList() {
    library.innerHTML = '<option value="">打开 / 模板市场</option><optgroup label="内置模板"><option value="purchase">采购分级审查</option><option value="parallel">法务与财务并审</option></optgroup>'
      + [true,false].map(mine => `<optgroup label="${mine ? '我的流程' : '企业共享'}">`
      + catalog.flows.filter(f => (f.owner === owner) === mine).map(f =>
        `<option value="${text(f.id)}">${text(f.name)} · v${f.version}${mine ? '' : ' / ' + text(f.owner)}</option>`).join('') + '</optgroup>').join('');
  }

  function mark() {
    dirty = true;
    $('.fs-ver').textContent = '未保存';
  }
  function remember() {
    undo.push(JSON.stringify(graph));
    if (undo.length > 50) undo.shift();
    redo.length = 0;
    mark();
  }
  function reset(data, title, flowId = '', rev = 0, run = null) {
    clearTimeout(timer);
    clearInterval(replayTimer);
    replay = null;
    job = run;
    id = flowId;
    version = rev;
    name.value = title;
    name.disabled = !!job;
    graph = structuredClone(data);
    group.clear();
    clipboard = null;
    if (job) root.classList.remove('fs-no-side');
    root.classList.toggle('fs-view', !!job);
    selected = graph.nodes.find(n => n.type === 'condition')?.id || graph.nodes[0].id;
    dirty = false;
    undo.length = redo.length = 0;
    linking = null;
    $('.fs-ver').textContent = version ? 'v' + version : '草稿';
    layout();
    render();
  }
  function layout(fitAll = false) {
    const current = selectedNode();
    if (!fitAll && current && plane.clientWidth < 500) {
      zoom = 1;
      x = plane.clientWidth / 2 - current.x - 85;
      y = plane.clientHeight / 2 - current.y - 50;
      return;
    }
    const left = Math.min(...graph.nodes.map(n => n.x), graph.nodes[0]?.x ?? 0);
    const top = Math.min(...graph.nodes.map(n => n.y), graph.nodes[0]?.y ?? 0);
    const width = Math.max(...graph.nodes.map(n => n.x + 170), left + 170) - left;
    const height = Math.max(...graph.nodes.map(n => n.y + 115), top + 115) - top;
    zoom = Math.min(1.1, Math.max(.3, (plane.clientWidth - 48) / width), Math.max(.3, (plane.clientHeight - 100) / height));
    x = (plane.clientWidth - width * zoom) / 2 - left * zoom;
    y = (plane.clientHeight - height * zoom) / 2 - top * zoom;
  }
  function overview(w, h) {
    if (!map.clientWidth) return;
    const left = Math.min(-x / zoom, ...graph.nodes.map(n => n.x));
    const top = Math.min(-y / zoom, ...graph.nodes.map(n => n.y));
    const right = Math.max((w-x)/zoom, ...graph.nodes.map(n => n.x+170));
    const bottom = Math.max((h-y)/zoom, ...graph.nodes.map(n => n.y+115));
    const k = Math.min(284 / (right-left), 160 / (bottom-top));
    const ctx = map.getContext('2d');
    ctx.resetTransform();
    ctx.clearRect(0,0,map.width,map.height);
    ctx.setTransform(k,0,0,k,8-left*k,8-top*k);
    for (const n of graph.nodes) {
      ctx.fillStyle = n.id === selected ? '#087f73' : '#92a6b9';
      ctx.fillRect(n.x,n.y,170,84);
    }
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = 3/k;
    ctx.strokeRect(-x/zoom,-y/zoom,w/zoom,h/zoom);
    map.onclick = event => {
      x = w/2 - (left + (event.offsetX*map.width/map.clientWidth-8)/k)*zoom;
      y = h/2 - (top + (event.offsetY*map.height/map.clientHeight-8)/k)*zoom;
      draw();
    };
  }
  function arrange() {
    const remaining = new Set(graph.nodes.map(n => n.id));
    const columns = [];
    while (remaining.size) {
      const ready = graph.nodes.filter(n => remaining.has(n.id) &&
        !graph.edges.some(e => e.to === n.id && remaining.has(e.from)));
      if (!ready.length) throw new Error('请先移除循环连线');
      columns.push(ready);
      for (const n of ready) remaining.delete(n.id);
    }
    remember();
    columns.forEach((column,i) => column.forEach((n,j) => {
      n.x = i*244;
      n.y = (j-(column.length-1)/2)*158;
    }));
    layout();
    cards();
  }
  function draw() {
    const w = plane.clientWidth;
    const h = plane.clientHeight;
    overview(w,h);
    const ratio = window.devicePixelRatio || 1;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio * zoom, 0, 0, ratio * zoom, x * ratio, y * ratio);
    world.style.transform = `translate(${x}px,${y}px) scale(${zoom})`;
    plane.style.backgroundPosition = x + 'px ' + y + 'px';
    plane.style.backgroundSize = 22 * zoom + 'px ' + 22 * zoom + 'px';
    $('.fs-scale').textContent = Math.round(zoom * 100) + '%';
    const stream = $('.fs-stream g');
    stream.setAttribute('transform', `translate(${x} ${y}) scale(${zoom})`);
    const states = new Map((job?.events || []).slice(0,replay ?? undefined).map(event => [event.id,event.state]));
    const paths = [];
    for (const edge of graph.edges) {
      const a = find(edge.from);
      const b = find(edge.to);
      const ax = a.x + 170;
      const ay = a.y + (a.type === 'condition' ? { yes: 43, no: 68, missing: 93 }[edge.port] : 42);
      const bx = b.x;
      const by = b.y + 42;
      const bend = Math.max(28, Math.abs(bx - ax) / 2);
      const output = job?.results[a.id];
      const active = output && !output.skipped && (output.branch || 'next') === edge.port &&
        (replay === null || states.get(a.id) === '已完成');
      if (active && (states.get(b.id) === '运行中' || replay !== null && !states.has(b.id))) {
        const path = document.createElementNS('http://www.w3.org/2000/svg','path');
        path.setAttribute('d', `M${ax} ${ay} C${ax+bend} ${ay} ${bx-bend} ${by} ${bx} ${by}`);
        paths.push(path);
      }
      ctx.strokeStyle = active ? '#0a9879' : selected === a.id ? '#487ceb' : '#95a9c1';
      ctx.lineWidth = 2 / zoom;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.bezierCurveTo(ax + bend, ay, bx - bend, by, bx, by);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(bx - 11, by - 5);
      ctx.lineTo(bx - 4, by);
      ctx.lineTo(bx - 11, by + 5);
      ctx.stroke();
    }
    stream.replaceChildren(...paths);
  }
  function scale(factor, px = plane.clientWidth / 2, py = plane.clientHeight / 2) {
    const next = Math.min(2, Math.max(.2, zoom * factor));
    x = px - (px - x) * next / zoom;
    y = py - (py - y) * next / zoom;
    zoom = next;
    draw();
  }
  function subtitle(n) {
    if (n.type === 'condition') return (n.field === 'amount' ? '金额' : n.field) + ' ' + operations[n.op] + ' ' + n.value;
    if (n.skill) return skillNames[n.skill];
    if (n.type === 'approval') return n.reviewer || '请选择审批人';
    return { start: '手动输入', end: '汇总输出', map: n.text, draft: '生成可编辑文本', knowledge: '企业制度 · BGE',
      model: '公开目标', fork: '同时启动', join: '等待上游完成' }[n.type] || labels[n.type];
  }
  function cards() {
    const states = new Map((job?.events || []).slice(0, replay ?? undefined).map(e => [e.id, e.state]));
    world.innerHTML = graph.nodes.map(n => {
      const state = states.get(n.id);
      const details = n.type === 'condition' ? [n.name, subtitle(n)].join(' · ') : n.name;
      return `<div class="fs-node ${selected === n.id || group.has(n.id) ? 'current' : ''}" data-id="${n.id}" data-state="${text(state)}"
        title="${text(details)}">
        <strong><b>${icons[n.type]}</b>${text(n.name)}</strong>
        <small>${n.breakpoint ? '● ' : ''}${text(state || subtitle(n))}</small>
        ${n.type === 'start' ? '' : '<button class="fs-in" title="输入端"></button>'}
        ${Object.entries(ports(n)).map(([port,label]) => `<button class="fs-port" data-port="${port}" title="连接${label}">${port === 'next' ? '' : label}</button>`).join('')}
      </div>`;
    }).join('');
    for (const card of world.children) {
      const n = find(card.dataset.id);
      card.style.left = n.x + 'px';
      card.style.top = n.y + 'px';
      card.style.setProperty('--ink', colors[n.type] || '#356bba');
    }
    draw();
  }

  function properties() {
    const n = selectedNode();
    if (job) {
      const result = n && job.results[n.id];
      const waiting = job.wait && job.reviewer === owner && !job.error;
      const ended = ['已完成','已拒绝','已取消'].includes(job.status);
      const paused = ['断点暂停','单步暂停','失败'].includes(job.status);
      const events = job.events.slice(0, replay ?? undefined);
      side.innerHTML = `<h3>${replay === null ? text(job.status) : '回放 ' + replay + '/' + job.events.length}</h3>
        <p>${text(job.inputs.goal)}</p>
        ${job.inputs.amount ? '<p>金额 · ' + text(job.inputs.amount) + ' 元</p>' : ''}
        ${job.inputs.risk ? '<p>风险 · ' + text(job.inputs.risk) + '</p>' : ''}
        ${job.error ? '<p class="fs-error">' + text(job.error) + '</p>' : ''}
        ${job.wait ? '<p>' + text(find(job.wait)?.name) + ' · ' + text(job.reviewer) + '</p>' : ''}
        ${job.status === '等待设备' ? '<p>请在原业务确认页完成操作 ' + text(job.inputs.operationId) + '，再核验回执。</p>' : ''}
        ${job.status === '等待签章' ? '<p>签章对象为审查记录 ' + text(job.inputs.checkId) + '</p>' : ''}
        <div class="fs-row">
        ${waiting ? button('approve', job.status === '等待审批' ? '批准' : job.status === '等待签章' ? '确认签章' : '核验回执','primary') : ''}
        ${waiting && job.status === '等待审批' ? button('reject','驳回') : ''}
        ${paused ? button('continue','继续','primary') + button('step','单步') : ''}
        ${!ended && job.status !== '运行中' && owner === job.owner ? button('cancel','取消运行') : ''}
        ${job.status !== '运行中' ? button('replay', replay === null ? '回放' : '结束回放') : ''}
        ${button('back','返回设计')}</div>
        <h4>${text(n?.name || '节点')} · 输出</h4>
        <pre>${text(result && replay === null ? result.skipped ? '已跳过' : result.text || result.summary : '—')}</pre>
        ${result?.signed ? button('download','下载签章报告') : ''}
        <h4>执行记录</h4>${events.slice().reverse().map(e => `<button class="fs-event" data-event="${e.id}">${text(e.name)} · ${text(e.state)}<small>${text(e.at.slice(11,19))} UTC ${text(e.detail)}</small></button>`).join('')}`;
      return;
    }
    if (!n) { side.innerHTML = '<h3>节点属性</h3><p>点选节点配置参数。</p>'; return; }
    const field = (key, title, choices) => `<label>${title}${choices
      ? `<select data-field="${key}">${options(choices,n[key])}</select>`
      : `<input data-field="${key}" value="${text(n[key])}" maxlength="60">`}</label>`;
    const vars = { goal: '任务目标', amount: '金额', risk: '风险等级', items: '逐行数据', input: '上游文本' };
    const upstream = new Set();
    function visit(id) {
      for (const e of graph.edges.filter(e => e.to === id)) {
        if (upstream.has(e.from)) continue;
        upstream.add(e.from);
        visit(e.from);
      }
    }
    visit(n.id);
    for (const from of upstream) {
      vars[from + '.text'] = find(from).name + ' · 正文';
      vars[from + '.count'] = find(from).name + ' · 数量';
    }
    const outgoing = graph.edges.map((e,i) => e.from === n.id
      ? `<button class="fs-event" data-remove="${i}">${ports(n)[e.port]} → ${text(find(e.to).name)} ×</button>` : '').join('');
    side.innerHTML = `<h3>节点属性</h3><small>${text(labels[n.type])} · ${n.id}</small>
      ${field('name','节点名称')}
      ${['condition','agent','draft','meeting','knowledge','loop'].includes(n.type) ? field('field','输入变量',vars) : ''}
      ${n.type === 'condition' ? field('op','比较方式',operations) + field('value','比较值') : ''}
      ${n.type === 'approval' ? field('reviewer','审批人',Object.fromEntries(users.map(u => [u.id,u.name + ' · ' + u.id]))) : ''}
      ${['loop','agent'].includes(n.type) ? field('skill','智能体技能',skillNames) : ''}
      ${n.type === 'loop' ? field('limit','循环上限（按行）') : ''}
      ${n.type === 'map' ? `<label>文本模板<textarea data-field="text">${text(n.text)}</textarea></label>
        <small>可用 {{goal}}、{{input}} 或 {{节点编号.text}}</small>` : ''}
      ${n.type === 'model' ? '<p>仅向模型发送标为公开的任务目标。</p>' : ''}
      <label class="fs-check"><input type="checkbox" data-field="breakpoint" ${n.breakpoint ? 'checked' : ''}> 执行前暂停</label>
      <h4>出口连线</h4>${outgoing || '<small>暂无连线</small>'}
      <div class="fs-row">${button('delete','删除节点')}</div>
      <h4>流程管理</h4>
      <div class="fs-row">${button('copy','另存副本')}${id ? button('versions','历史版本') + button('share','共享管理') : ''}</div>`;
  }
  function render() {
    cards();
    properties();
    const help = plane.clientWidth < 500 ? '拖动画布浏览 · 点适应查看全图' : '点出口连线 · Shift 框选 · Ctrl C / V 复制粘贴';
    hint(job ? '点击节点查看输出' : linking ? '请选择目标节点 · Esc 取消' : help);
  }
  function add(type, left, top) {
    if (!editable() || !Object.hasOwn(labels,type)) return;
    remember();
    let i = 1;
    while (find('n' + i)) i++;
    group.clear();
    const n = node(type,i,left,top);
    graph.nodes.push(n);
    selected = n.id;
    render();
  }
  function point(event) {
    const rect = plane.getBoundingClientRect();
    return [(event.clientX - rect.left - x) / zoom, (event.clientY - rect.top - y) / zoom];
  }
  plane.onwheel = e => {
    e.preventDefault();
    const rect = plane.getBoundingClientRect();
    scale(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - rect.left, e.clientY - rect.top);
  };
  plane.onpointerdown = e => {
    if (e.target.closest('.fs-tools,.fs-map') || e.button !== 0) return;
    plane.focus({ preventScroll: true });
    const card = e.target.closest('[data-id]');
    const port = e.target.closest('[data-port]');
    if (card) {
      const n = find(card.dataset.id);
      if (!group.has(n.id) || port || linking) group.clear();
      selected = n.id;
      if (editable() && port) {
        linking = { from: n.id, port: port.dataset.port };
        render();
        return;
      }
      if (editable() && linking) {
        if (linking.from !== n.id && n.type !== 'start' && !graph.edges.some(edge =>
          edge.from === linking.from && edge.port === linking.port && edge.to === n.id)) {
          remember();
          graph.edges.push({ ...linking, to: n.id });
        }
        linking = null;
        render();
        return;
      }
      if (editable()) drag = { node: n, positions: graph.nodes.filter(item => item === n || group.has(item.id))
        .map(item => ({ item, left: item.x, top: item.y })) };
      render();
    } else {
      linking = null;
      group.clear();
      cards();
      drag = { left: x, top: y, box: editable() && e.shiftKey, origin: point(e) };
    }
    if (drag) {
      plane.setPointerCapture(e.pointerId);
      drag.start = [e.clientX, e.clientY];
    }
  };
  plane.onpointermove = e => {
    if (!drag) return;
    const dx = e.clientX - drag.start[0];
    const dy = e.clientY - drag.start[1];
    if (drag.box) {
      const [a,b] = drag.origin;
      const [c,d] = point(e);
      const left = Math.min(a,c);
      const top = Math.min(b,d);
      box.hidden = false;
      Object.assign(box.style, { left: x+left*zoom+'px', top: y+top*zoom+'px', width: Math.abs(dx)+'px', height: Math.abs(dy)+'px' });
      group.clear();
      for (const n of graph.nodes) {
        if (n.x+170 >= left && n.y+84 >= top && n.x <= Math.max(a,c) && n.y <= Math.max(b,d)) group.add(n.id);
      }
      selected = group.values().next().value;
      render();
    } else if (drag.node) {
      if (!drag.moved) remember();
      drag.moved = true;
      for (const { item, left, top } of drag.positions) {
        item.x = Math.round(left + dx / zoom);
        item.y = Math.round(top + dy / zoom);
      }
      cards();
    } else {
      x = drag.left + dx;
      y = drag.top + dy;
      draw();
    }
  };
  plane.onlostpointercapture = plane.onpointercancel = plane.onpointerup = () => { drag = null; box.hidden = true; };
  plane.onkeydown = event => {
    if (event.key === 'Escape') { group.clear(); linking = null; render(); }
    if (!editable() || !(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 'c') {
      event.preventDefault();
      const nodes = graph.nodes.filter(n => n.type !== 'start' && (group.has(n.id) || n.id === selected));
      const ids = new Set(nodes.map(n => n.id));
      clipboard = structuredClone({ nodes, edges: graph.edges.filter(e => ids.has(e.from) && ids.has(e.to)) });
      hint(nodes.length ? '已复制 ' + nodes.length + ' 个节点及内部连线' : '请选择开始节点以外的节点');
    }
    if (event.key.toLowerCase() !== 'v' || !clipboard?.nodes.length) return;
    event.preventDefault();
    if (graph.nodes.length + clipboard.nodes.length > 40) return hint('最多 40 个节点');
    remember();
    group.clear();
    const ids = new Map();
    let index = 1;
    for (const n of clipboard.nodes) {
      while (find('n'+index)) index++;
      ids.set(n.id, 'n'+index++);
    }
    const remap = path => path.replace(/^[^.]+(?=\.)/, key => ids.get(key) || key);
    for (const n of clipboard.nodes) {
      const copy = { ...n, id: ids.get(n.id), x: n.x+40, y: n.y+124 };
      if (n.field) copy.field = remap(n.field);
      if (n.text) copy.text = n.text.replace(/\{\{([^{}]+)\}\}/g, (_,path) => '{{'+remap(path)+'}}');
      graph.nodes.push(copy);
      group.add(copy.id);
    }
    for (const e of clipboard.edges) graph.edges.push({ ...e, from: ids.get(e.from), to: ids.get(e.to) });
    selected = group.values().next().value;
    linking = null;
    layout();
    render();
  };
  root.onkeydown = e => {
    if (e.key === 'Escape' && !dialog.open && root.classList.contains('fs-full')) {
      root.classList.remove('fs-full');
      $('[data-action=full]').textContent = '全屏';
    }
  };
  root.ondragstart = e => {
    const source = e.target.closest('[data-type]');
    if (source) e.dataTransfer.setData('application/office-node', source.dataset.type);
  };
  plane.ondragover = e => e.preventDefault();
  plane.ondrop = e => {
    e.preventDefault();
    const [left,top] = point(e);
    add(e.dataTransfer.getData('application/office-node'),left - 85,top - 40);
  };
  side.oninput = event => {
    const el = event.target;
    if (!editable() || !el.dataset.field) return;
    remember();
    const field = el.dataset.field;
    selectedNode()[field] = el.type === 'checkbox' ? el.checked : field === 'limit' ? Number(el.value) : el.value;
    cards();
  };
  name.oninput = mark;

  function modal(title, html) {
    dialog.innerHTML = `<div class="fs-row"><h3>${title}</h3>${button('close','关闭')}</div>${html}`;
    if (!dialog.open) dialog.showModal();
  }
  async function refresh() {
    catalog = await request('list');
    updateList();
  }
  async function save(copy = false, shared) {
    const item = catalog.flows.find(f => f.id === id);
    if (!copy && item?.shared && shared === undefined && !window.confirm('该模板已共享，保存将更新企业可见版本，确认发布？')) {
      throw new Error('已取消发布');
    }
    const data = await request('save', { id: copy ? '' : id, version: copy ? 0 : version, name: name.value,
      graph, shared: copy ? false : shared ?? !!item?.shared });
    id = data.id;
    version = data.version;
    dirty = false;
    $('.fs-ver').textContent = 'v' + version;
    await refresh();
    properties();
  }
  async function load(flowId, revision) {
    if (['purchase','parallel','blank'].includes(flowId)) {
      reset(sample(flowId), { purchase: '采购分级审查', parallel: '法务与财务并审', blank: '新建流程' }[flowId]);
      return;
    }
    const data = await request('load', { id: flowId, version: revision });
    reset(data.graph, data.name, data.mine ? data.id : '', data.mine ? data.version : 0);
    if (data.selected !== data.version) mark();
  }
  function showRun(current) {
    if (job?.id === current.id) {
      job = current;
    } else {
      reset(current.graph,current.name,current.flow,current.version,current);
    }
    selected = current.wait || current.events.at(-1)?.id || selected;
    render();
    if (job.status === '运行中') timer = setTimeout(async () => {
      if (!root.isConnected || job !== current) return;
      try {
        const data = await request('detail', { runId: current.id });
        if (job === current) showRun(data.job);
      } catch (error) { if (job === current) toast(error.message,'error'); }
    }, 650);
  }
  function runForm(debug) {
    const uses = type => graph.nodes.some(n => n.type === type);
    const entry = (key, title) => `<label>${title}<input name="${key}" value="${text(inputs[key])}"></label>`;
    modal(debug ? '单步调试' : '运行流程', `<label>任务目标<textarea name="goal" maxlength="3500">${text(inputs.goal)}</textarea></label>
      ${entry('amount','金额（元）')}${entry('risk','风险等级')}
      <label>逐行数据<textarea name="items">${text(inputs.items)}</textarea></label>
      ${uses('approval') ? '<p>审批人将收到流程定义、目标、金额与风险等级，请核对审批账号。</p>' : ''}
      ${uses('seal') ? entry('checkId','签章对象 · 审查记录编号') : ''}
      ${uses('ws63') || uses('phone') ? entry('operationId','待确认的冻结操作编号') : ''}
      ${uses('model') ? '<label class="fs-check"><input type="checkbox" name="public">确认任务目标可发给配置的模型</label>' : ''}
      ${button(debug ? 'debug' : 'launch','确认并后台运行','primary')}`);
  }

  const discard = () => !dirty || window.confirm('放弃未保存的更改？');
  async function perform(action, el) {
    if (action === 'close') { dialog.close(); return; }
    if (action === 'full') {
      el.textContent = root.classList.toggle('fs-full') ? '退出全屏' : '全屏';
      return;
    }
    if (action === 'shelf' || action === 'side') {
      el.setAttribute('aria-pressed', String(!root.classList.toggle('fs-no-' + action)));
      return;
    }
    if (action === 'arrange' && !job) return arrange();
    if (action === 'fit') { layout(true); draw(); return; }
    if (action === 'plus' || action === 'minus') { scale(action === 'plus' ? 1.2 : 1/1.2); return; }
    if (action === 'history') {
      await refresh();
      modal('运行记录与待审批', catalog.runs.map(r =>
        `<button class="fs-event" data-action="openRun" data-run="${r.id}">${text(r.name)} · ${text(r.status)}
        <small>${text(r.owner)} · ${text(new Date(r.updated).toLocaleString())}</small></button>`).join('') || '暂无记录');
      return;
    }
    if (action === 'openRun') {
      if (!discard()) return;
      const data = await request('detail', { runId: el.dataset.run });
      dialog.close();
      showRun(data.job);
      return;
    }
    if (action === 'new') { if (discard()) await load('blank'); return; }
    if (job) {
      if (action === 'back') return load(job.owner === owner ? job.flow : 'purchase');
      if (action === 'download') {
        const anchor = document.createElement('a');
        anchor.href = URL.createObjectURL(new Blob([JSON.stringify(job.results[selected].signed)], { type: 'application/json' }));
        anchor.download = '审查报告签章.json';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
        return;
      }
      if (action === 'replay') {
        if (replay !== null) {
          clearInterval(replayTimer);
          replay = null;
          render();
          return;
        }
        replay = 0;
        replayTimer = setInterval(() => {
          if (!root.isConnected || replay >= job.events.length) {
            clearInterval(replayTimer);
            replay = null;
          } else selected = job.events[replay++].id;
          render();
        }, 600);
        return;
      }
      if (!['approve','reject','continue','step','cancel'].includes(action)) return;
      const decide = ['approve','reject'].includes(action);
      if (decide && !window.confirm('确认' + el.textContent + '？')) return;
      const result = await request(decide ? 'decide' : action === 'cancel' ? 'cancel' : 'continue',
        { runId: job.id, approved: action === 'approve', confirm: true, debug: action === 'step' });
      if (job.owner !== owner) {
        await load('purchase');
        toast('审批结果已记录','ok');
      } else showRun(result.job);
      return;
    }
    if (action === 'undo' || action === 'redo') {
      const [from,to] = action === 'undo' ? [undo,redo] : [redo,undo];
      if (!from.length) return;
      to.push(JSON.stringify(graph));
      graph = JSON.parse(from.pop());
      group.clear();
      if (!find(selected)) selected = graph.nodes[0]?.id;
      linking = null;
      mark();
      render();
    } else if (action === 'delete') {
      remember();
      graph.nodes = graph.nodes.filter(n => n.id !== selected);
      graph.edges = graph.edges.filter(e => e.from !== selected && e.to !== selected);
      linking = null;
      selected = graph.nodes[0]?.id;
      render();
    } else if (action === 'save' || action === 'copy') {
      await save(action === 'copy');
      toast('已保存 v' + version,'ok');
    } else if (action === 'share') {
      const shared = !!catalog.flows.find(f => f.id === id)?.shared;
      modal('企业模板', `<p>共享内容包含流程配置、节点文本和审批账号。运行数据仅供任务相关人员查看。</p>
        ${button(shared ? 'unpublish' : 'publish', shared ? '停止共享' : '发布当前版本','primary')}`);
    } else if (action === 'publish' || action === 'unpublish') {
      await save(false, action === 'publish');
      dialog.close();
    } else if (action === 'versions') {
      modal('加载旧版本后可另存或保存为新版', Array.from({ length: version }, (_,i) =>
        `<button class="fs-event" data-action="restore" data-version="${version-i}">版本 ${version-i}</button>`).join(''));
    } else if (action === 'restore') {
      if (!discard()) return;
      await load(id, Number(el.dataset.version));
      dialog.close();
    } else if (action === 'test' || action === 'run') {
      if (!id || dirty) await save();
      runForm(action === 'test');
    } else if (action === 'launch' || action === 'debug') {
      inputs = {};
      for (const field of dialog.querySelectorAll('[name]')) inputs[field.name] = field.type === 'checkbox' ? field.checked : field.value;
      const data = await request('run', { id, version, inputs, debug: action === 'debug' });
      dialog.close();
      showRun(data.job);
    } else if (action === 'generate' || action === 'modify') {
      const instruction = $('.fs-ai input').value.trim();
      if (!instruction) throw new Error('请填写 AI 流程要求');
      if (!window.confirm(action === 'modify' ? '确认流程定义与要求均可发给配置的模型？' : '确认要求可发给配置的模型？')) return;
      hint('模型正在设计流程…');
      const data = await request('ai', { instruction, graph: action === 'modify' ? graph : null });
      aiBackup = data.graph;
      const diff = aiBackup.nodes.map(n => {
        const old = find(n.id);
        return (old ? JSON.stringify(n) === JSON.stringify(old) ? '保留' : '修改' : '新增') + ' · ' + n.name;
      });
      for (const old of graph.nodes) if (!aiBackup.nodes.some(n => n.id === old.id)) diff.push('删除 · ' + old.name);
      modal('预览 AI 方案', `<pre>${text(diff.join('\n'))}</pre><p>连线 ${graph.edges.length} → ${aiBackup.edges.length}</p>
        <details><summary>查看完整配置</summary><pre>${text(JSON.stringify(aiBackup,null,2))}</pre></details>
        ${button('apply','应用到画布','primary')}`);
      hint('等待确认方案');
    } else if (action === 'apply') {
      remember();
      group.clear();
      graph = aiBackup;
      selected = graph.nodes[0].id;
      linking = null;
      dialog.close();
      layout();
      render();
    }
  }
  library.onchange = async () => {
    const target = library.value;
    library.value = '';
    if (busy || !target || !discard()) return;
    try { await load(target); } catch (error) { toast(error.message,'error'); }
  };
  root.onclick = async event => {
    const el = event.target.closest('button');
    if (!el || busy) return;
    if (el.dataset.type) {
      const left = (plane.clientWidth/2-x)/zoom - 85;
      let top = (plane.clientHeight/2-y)/zoom - 40;
      while (graph.nodes.some(n => Math.abs(n.x-left)<170 && Math.abs(n.y-top)<105)) top += 125;
      add(el.dataset.type,left,top);
      return;
    }
    if (el.dataset.event) { selected = el.dataset.event; render(); return; }
    if (el.dataset.remove && editable()) {
      remember();
      graph.edges.splice(Number(el.dataset.remove),1);
      render();
      return;
    }
    if (!el.dataset.action) return;
    busy = true;
    try { await perform(el.dataset.action, el); }
    catch (error) {
      hint(error.message);
      toast(error.message,'error');
      if (dialog.open) {
        dialog.querySelector('.fs-error')?.remove();
        const message = document.createElement('p');
        message.className = 'fs-error';
        message.textContent = error.message;
        dialog.append(message);
      }
    } finally { busy = false; }
  };
  const resize = new ResizeObserver(() => {
    if (!plane.isConnected) resize.disconnect();
    else {
      layout();
      draw();
    }
  });
  for (const item of root.querySelectorAll('[data-type]')) item.style.setProperty('--ink', colors[item.dataset.type] || '#356bba');
  updateList();
  reset(sample('purchase'),'采购分级审查');
  resize.observe(plane);
};
