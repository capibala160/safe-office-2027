'use strict';

window.setupWritingTemplates = function setupWritingTemplates({ get, templates, admin, apply }) {
  const dialog = get('templates');
  const path = '/api/writing/templates';
  const list = get('template-list');
  const name = get('template-name');
  const title = get('template-title');
  const body = get('template-body');
  const status = get('template-status');
  let selected;
  let items = [];
  function select(item) {
    selected = item;
    name.value = item.name;
    title.value = item.title;
    body.value = item.body;
    get('template-remove').hidden = !admin || !item.id;
    get('template-save').textContent = item.id ? '更新企业模板' : '发布企业模板';
    status.textContent = '';
  }
  function render() {
    list.replaceChildren();
    const query = get('template-search').value.trim();
    for (const item of items) {
      if (!item.name.includes(query) && !item.title.includes(query)) continue;
      const button = document.createElement('button');
      button.className = 'btn small ghost';
      button.textContent = (item.id ? '企业 · ' : '内置 · ') + item.name;
      button.onclick = () => select(item);
      list.append(button);
    }
    if (!list.childElementCount) list.textContent = '没有匹配的模板';
  }
  async function load(preferred) {
    const result = await window.API.get(path);
    items = result.items.concat(Object.entries(templates).map(([label, text]) => ({
      name: label, title: '', body: text,
    })));
    render();
    select(items.find(item => preferred && item.id === preferred) || items[0]);
  }
  get('template-open').onclick = async () => {
    get('template-search').value = '';
    dialog.showModal();
    try { await load(); } catch (error) { status.textContent = window.UI.errorText(error); }
  };
  get('template-close').onclick = () => dialog.close();
  get('template-search').oninput = render;
  get('template-apply').onclick = () => {
    if (!selected || !body.value.trim()) return;
    apply(name.value.trim() || '自由写作', title.value, body.value);
    dialog.close();
  };
  for (const field of [name, title, body]) field.readOnly = !admin;
  get('template-save').hidden = !admin;
  get('template-new').hidden = !admin;
  get('template-new').onclick = () => {
    select({ name: '', title: '', body: '' });
    name.focus();
  };
  async function submit(remove) {
    if (!selected) return;
    if (remove && !window.confirm('确认移除此企业模板？已创建的文稿会保留。')) return;
    const input = { id: selected.id, version: selected.version, remove,
      name: name.value.trim(), title: title.value, body: body.value };
    get('template-save').disabled = get('template-remove').disabled = true;
    try {
      const result = await window.API.post(path, input);
      get('template-search').value = '';
      await load(result.id);
      status.textContent = remove ? '已移除模板' : '企业模板已发布';
    } catch (error) { status.textContent = window.UI.errorText(error); }
    finally { get('template-save').disabled = get('template-remove').disabled = false; }
  }
  get('template-save').onclick = () => submit(false);
  get('template-remove').onclick = () => submit(true);
};
