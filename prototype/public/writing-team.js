'use strict';

window.attachWritingTeam = function attachWritingTeam(details, item, accept) {
  const area = document.createElement('section');
  area.className = 'team-edit';
  area.innerHTML = '<button class="btn ghost small" data-join>共同编辑正文</button>' +
    '<div hidden><p role="status"></p><textarea rows="8" class="input" aria-label="共同编辑正文"></textarea>' +
    '<div class="peer-position"></div><div class="w-actions"><button class="btn small" data-compare>逐条审阅修改</button>' +
    '<button class="btn ghost small" data-resolve hidden>以当前编辑框的合并稿提交</button></div>' +
    '<pre hidden></pre><div class="team-diff"></div></div>';
  details.append(area);
  const box = area.querySelector('div');
  const input = area.querySelector('textarea');
  const status = area.querySelector('p');
  const resolve = area.querySelector('[data-resolve]');
  const other = area.querySelector('pre');
  const diff = area.querySelector('.team-diff');
  let version = 0;
  let base = item.body;
  let inFlight;
  let conflict = false;
  let timer;
  let composing = false;
  input.value = base;
  input.oncompositionstart = () => { composing = true; };
  input.oncompositionend = () => { composing = false; };
  function sync() {
    if (!inFlight) inFlight = exchange().finally(() => { inFlight = null; });
    return inFlight;
  }
  async function exchange() {
    if (composing || conflict || document.hidden) return;
    if (!area.isConnected || !details.open || !area.closest('dialog').open || box.hidden) {
      clearInterval(timer);
      return;
    }
    const value = input.value;
    const cursor = input.selectionStart;
    try {
      const data = await window.API.post('/api/writing/shared', {
        id: item.id, version, cursor, base: value !== base ? base : undefined, body: value !== base ? value : undefined,
      });
      if (input.value !== value || composing) {
        if (data.body === value) { base = value; version = data.version; }
        return;
      }
      version = data.version;
      base = data.body;
      input.readOnly = data.locked;
      if (data.conflict) {
        conflict = true;
        status.textContent = '同一位置有修改。下方是对方版本，请在编辑框中合并后提交。';
        other.hidden = resolve.hidden = false;
        other.textContent = base;
        return;
      }
      if (base !== value) {
        input.value = base;
        input.setSelectionRange(cursor, cursor);
      }
      status.textContent = (data.locked ? '已结束' : '已同步') + ' · 版本 ' + version;
      const positions = area.querySelector('.peer-position');
      positions.replaceChildren();
      for (const peer of data.peers) {
        const line = document.createElement('p');
        const prefix = base.slice(0, peer.position).split('\n');
        line.textContent = peer.actor + ' · 第 ' + prefix.length + ' 行 第 ' + (prefix.at(-1).length + 1) + ' 列 · ' +
          base.slice(Math.max(0, peer.position - 12), peer.position) + '│' + base.slice(peer.position, peer.position + 12);
        positions.append(line);
      }
    } catch (error) { status.textContent = window.UI.errorText(error); }
  }
  function start() {
    clearInterval(timer);
    timer = setInterval(sync, 1300);
    sync();
  }
  area.querySelector('[data-join]').onclick = () => {
    box.hidden = false;
    input.focus();
    start();
  };
  details.addEventListener('toggle', () => { if (details.open && !box.hidden) start(); });
  input.oninput = () => {
    if (!conflict) status.textContent = '正在编辑…';
    diff.replaceChildren();
  };
  input.onchange = sync;
  resolve.onclick = () => {
    conflict = false;
    resolve.hidden = other.hidden = true;
    sync();
  };
  area.querySelector('[data-compare]').onclick = async () => {
    await sync();
    if (!conflict && input.value !== base) await sync();
    if (conflict || input.value !== base) return;
    const proposed = base;
    const original = accept();
    if (original === undefined) return;
    const left = original.split('\n');
    const right = proposed.split('\n');
    const controls = [];
    diff.replaceChildren();
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (left[i] === right[i]) continue;
      const label = document.createElement('label');
      const choice = document.createElement('input');
      choice.type = 'checkbox';
      controls.push({ choice, index: i });
      label.append(choice, ' 第 ' + (i+1) + ' 行：' + (left[i] ?? '新增') + ' → ' + (right[i] ?? '删除'));
      diff.append(label);
    }
    if (!controls.length) { diff.textContent = '内容一致'; return; }
    const adopt = document.createElement('button');
    adopt.className = 'btn';
    adopt.textContent = '采用选中修改';
    adopt.onclick = () => {
      if (base !== proposed || accept() !== original) {
        diff.textContent = '版本已更新，请重新对比。';
        return;
      }
      for (const { choice, index } of controls) if (choice.checked) left[index] = right[index];
      accept(left.filter(line => line !== undefined).join('\n'));
    };
    diff.append(adopt);
  };
};
