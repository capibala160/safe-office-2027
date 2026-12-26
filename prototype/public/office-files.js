'use strict';

window.setupFileManager = function setupFileManager(root, documents) {
  const bar = root.querySelector('#file-tools');
  const rows = Array.from(root.querySelectorAll('button[data-doc]'), button => {
    const row = button.closest('tr');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', '选择文件 ' + button.dataset.doc);
    const meta = document.createElement('small');
    row.cells[0].prepend(checkbox);
    row.cells[2].append(meta);
    return { id: button.dataset.doc, row, checkbox, meta };
  });
  const query = bar.querySelector('input');
  const folders = bar.querySelector('select');
  const level = bar.querySelector('[data-level-filter]');
  const scope = bar.querySelector('[data-scope-filter]');
  const result = bar.querySelector('span');
  let seq = 0;
  async function refresh(patch = {}) {
    const request = ++seq;
    try {
      const { items } = await window.API.post('/api/files/organize', { query: query.value, ...patch });
      if (request !== seq) return;
      const map = new Map(items.map(item => [item.id, item]));
      const filter = folders.value;
      folders.replaceChildren(new Option('全部文件夹', ''));
      const paths = new Set();
      for (const item of items) {
        const parts = (item.folder || '').split('/');
        while (parts.length) {
          if (parts.join('/')) paths.add(parts.join('/'));
          parts.pop();
        }
      }
      for (const folder of Array.from(paths).sort()) folders.add(new Option(folder, folder));
      folders.value = Array.from(folders.options).some(o => o.value === filter) ? filter : '';
      let count = 0;
      for (const { id, row, checkbox, meta } of rows) {
        const item = map.get(id);
        checkbox.disabled = !item;
        const doc = documents.get(id);
        const outsideScope = scope.value === 'deleted' ? !doc.deleted :
          Boolean(scope.value && (doc.deleted || !doc[scope.value]));
        row.hidden = outsideScope || (level.value && level.value !== doc.level) ||
          (!item && !!query.value) || item?.match === false || !!folders.value && item?.folder !== folders.value && !item?.folder?.startsWith(folders.value + '/');
        if (row.hidden) checkbox.checked = false;
        else count++;
        meta.textContent = [item?.folder, item?.tags].filter(Boolean).join(' · ');
      }
      result.textContent = count + ' 项';
    } catch (error) { result.textContent = window.UI.errorText(error); }
  }
  bar.querySelector('[data-export]').onclick = exportFiles;
  bar.querySelector('[data-originals]').onclick = exportFiles;
  async function exportFiles(event) {
    const ids = rows.filter(entry => entry.checkbox.checked && !entry.row.hidden).map(entry => entry.id);
    if (!ids.length) { result.textContent = '请勾选文件'; return; }
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const originals = button.hasAttribute('data-originals');
      const { items, archive } = await window.API.post('/api/files/export', { ids, originals });
      const blob = originals
        ? new Blob([Uint8Array.from(atob(archive), char => char.charCodeAt(0))], { type: 'application/zip' })
        : new Blob([JSON.stringify(items, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = originals ? '办公资料原件.zip' : '办公资料正文.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      result.textContent = '已导出 ' + ids.length + ' 份文件';
    } catch (error) { result.textContent = window.UI.errorText(error); }
    finally { button.disabled = false; }
  }
  const detail = root.querySelector('#files-detail');
  let requestId = 0;
  async function showVersions(id, restore, expected) {
    const request = ++requestId;
    try {
      const { items } = await window.API.post('/api/files/versions', { id, restore, expected });
      if (request !== requestId) return;
      const card = document.createElement('section');
      card.className = 'card';
      const heading = document.createElement('h2');
      heading.textContent = '文件版本 · 同名同密级';
      card.append(heading);
      for (const [index, item] of items.entries()) {
        const line = document.createElement('p');
        line.textContent = (index ? '' : '当前 · ') + item.title + ' · ' + item.id + ' · ' +
          new Date(item.restoredAt || item.importedAt).toLocaleString() + ' ';
        const open = document.createElement('a');
        open.className = 'btn ghost small';
        open.href = '#/writing?ref=' + encodeURIComponent(item.id);
        open.textContent = '引用此版';
        line.append(open);
        if (index) {
          const restoreButton = document.createElement('button');
          restoreButton.className = 'btn ghost small';
          restoreButton.textContent = '恢复为当前版';
          restoreButton.onclick = () => showVersions(id, item.id, items[0].id);
          line.append(restoreButton);
        }
        card.append(line);
      }
      detail.replaceChildren(card);
      card.scrollIntoView({ block: 'nearest' });
    } catch (error) { result.textContent = window.UI.errorText(error); }
  }
  for (const button of root.querySelectorAll('[data-versions]')) {
    button.onclick = () => showVersions(button.dataset.versions);
  }
  let timer;
  query.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 220);
  };
  folders.onchange = level.onchange = scope.onchange = () => refresh();
  bar.querySelector('[data-all]').onclick = () => {
    const available = rows.filter(entry => !entry.row.hidden && !entry.checkbox.disabled);
    const select = !available.every(entry => entry.checkbox.checked);
    available.forEach(entry => { entry.checkbox.checked = select; });
  };
  bar.querySelectorAll('[data-set]').forEach(button => {
    button.onclick = async () => {
      const ids = rows.filter(entry => entry.checkbox.checked && !entry.row.hidden).map(entry => entry.id);
      if (!ids.length) { result.textContent = '请勾选文件'; return; }
      const field = button.dataset.set;
      const value = window.prompt(field === 'folder' ? '文件夹路径，如 财务/报销，留空移出文件夹' : '标签以逗号分隔，留空清除');
      if (value === null) return;
      await refresh({ ids, [field]: value.trim() });
    };
  });
  refresh();
};
