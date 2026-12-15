'use strict';

window.createWritingEditor = function createWritingEditor({ panel, get, update, insert }) {
  const sheet = get('sheet');
  const body = get('body');
  let rendered = null;
  let editing = false;

  function refresh(draft) {
    if (!body.hidden) return;
    sheet.contentEditable = String(!draft.archived);
    sheet.style.fontFamily = get('font').value;
    sheet.style.fontSize = get('size').value + 'pt';
    if (editing || rendered === body.value) return;
    const template = document.createElement('template');
    template.innerHTML = window.WritingFormat.html({ ...draft, body: body.value });
    const article = template.content.querySelector('article');
    article.querySelector('h1').remove();
    article.querySelector('nav')?.remove();
    article.querySelectorAll('div').forEach(row => {
      if (row.childNodes.length > 1) row.lastElementChild?.closest('br')?.remove();
    });
    sheet.replaceChildren(...article.childNodes);
    rendered = body.value;
  }

  function serialize(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeName === 'BR') return node.nextSibling ? '\n' : '';
    if (node.nodeName === 'HR') return '---分页---';
    if (node.nodeName === 'IMG') return '![图片:' + node.getAttribute('width') + '](' + node.src + ')';
    if (node.nodeName === 'TABLE') {
      const grid = Array.from(node.rows, () => []);
      for (const row of node.rows) {
        const values = grid[row.rowIndex];
        let column = 0;
        for (const cell of row.cells) {
          while (values[column] !== undefined) column++;
          for (let offset = 0; offset < cell.rowSpan; offset++) {
            const line = grid[row.rowIndex + offset];
            if (!line) break;
            line[column] = offset ? '::向上合并::' : cell.innerText.replace(/\n/g, ' ').replaceAll('|', '｜');
            for (let j = 1; j < cell.colSpan; j++) line[column + j] = '::合并::';
          }
          column += cell.colSpan;
        }
      }
      return grid.map(row => '|' + row.join('|') + '|').join('\n');
    }
    let text = '';
    for (const child of node.childNodes) {
      if (child.previousSibling && (node === sheet && child.nodeType === 1 && child.nodeName !== 'BR'
        || ['P', 'DIV', 'TABLE'].includes(child.nodeName))) text += '\n';
      text += serialize(child);
    }
    if (node === sheet) return text;
    if (node.dataset.heading === '1') return '## ' + text.replaceAll('**', '');
    if (['B', 'STRONG'].includes(node.nodeName) && text) return '**' + text + '**';
    const align = node.style?.textAlign;
    if (align === 'center') return '> ' + text;
    if (align === 'right') return '>> ' + text;
    return text;
  }

  sheet.oninput = () => {
    body.value = serialize(sheet);
    rendered = body.value;
    editing = true;
    try { update(); } finally { editing = false; }
  };
  sheet.onpaste = event => {
    event.preventDefault();
    document.execCommand('insertText', false, event.clipboardData.getData('text/plain'));
  };
  sheet.ondrop = event => event.preventDefault();
  sheet.onblur = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !sheet.contains(selection.anchorNode) || selection.isCollapsed) {
      body.setSelectionRange(0, 0);
      return;
    }
    const range = selection.getRangeAt(0).cloneRange();
    const selected = selection.toString();
    const before = document.createRange();
    before.selectNodeContents(sheet);
    before.setEnd(range.startContainer, range.startOffset);
    const start = body.value.indexOf(selected, before.toString().length);
    if (start >= 0) body.setSelectionRange(start, start + selected.length);
  };

  get('render').onclick = () => {
    body.hidden = !body.hidden;
    sheet.hidden = !body.hidden;
    get('render').textContent = body.hidden ? '文本模式' : '可视化编辑';
    if (body.hidden) {
      rendered = null;
      refresh({ title: '', archived: body.readOnly });
      sheet.focus();
    } else body.focus();
  };

  const commands = { '**': 'bold', '> ': 'justifyCenter', '>> ': 'justifyRight', '## ': 'bold' };
  panel.querySelectorAll('[data-style], [data-edit]').forEach(button => {
    button.onmousedown = event => event.preventDefault();
    button.addEventListener('click', event => {
      const command = button.dataset.edit || commands[button.dataset.style];
      if (!body.hidden && !button.dataset.edit) return;
      event.stopImmediatePropagation();
      const target = body.hidden ? sheet : body;
      target.focus();
      if (command === 'indentLine' || command === 'bullet') {
        const prefix = command === 'bullet' ? '• ' : '　　';
        if (body.hidden) document.execCommand('insertText', false, prefix);
        else insert(prefix);
      } else if (button.dataset.style === '## ' && window.getSelection().isCollapsed) {
        document.execCommand('formatBlock', false, 'div');
        document.execCommand('bold');
      } else document.execCommand(command);
    }, true);
  });
  let picture;
  sheet.addEventListener('click', event => {
    picture?.classList.remove('selected-picture');
    picture = event.target.closest('img');
    picture?.classList.add('selected-picture');
  });
  sheet.addEventListener('pointerdown', event => {
    const image = event.target.closest('img');
    if (!image || !sheet.isContentEditable || event.button !== 0) return;
    event.preventDefault();
    const start = event.clientX;
    const width = image.width;
    image.setPointerCapture(event.pointerId);
    image.onpointermove = move => {
      if (move.pointerId === event.pointerId) image.width = Math.max(80, Math.min(560, width + move.clientX - start));
    };
    image.onlostpointercapture = () => {
      image.onpointermove = null;
      image.onlostpointercapture = null;
      if (sheet.contains(image) && image.width !== width) {
        body.value = rendered = serialize(sheet);
        update(true);
      }
    };
  });
  for (const button of ['smaller','larger']) {
    get(button).onclick = () => {
      if (!picture || !sheet.contains(picture) || sheet.hidden) return window.UI.toast('请在可视化编辑里选中图片', 'error');
      const width = Number(picture.getAttribute('width')) + (button === 'larger' ? 40 : -40);
      picture.width = Math.max(80, Math.min(560, width));
      body.value = rendered = serialize(sheet);
      update(true);
    };
  }
  panel.querySelectorAll('[data-table-action]').forEach(button => {
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      const node = window.getSelection()?.anchorNode;
      const cell = (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest('td');
      if (!cell || !sheet.contains(cell) || sheet.hidden) {
        window.UI.toast('请在可视化编辑中点选表格单元格', 'error');
        return;
      }
      const row = cell.parentElement;
      const table = row.closest('table');
      const position = cell.cellIndex;
      const action = button.dataset.tableAction;
      const vertical = table.querySelector('td[rowspan]:not([rowspan="1"])');
      if (action === 'down') {
        if (table.querySelector('td[colspan]:not([colspan="1"])') || (vertical && vertical !== cell)) {
          return window.UI.toast('请先拆分其他合并单元格', 'error');
        }
        const next = table.rows[row.rowIndex + cell.rowSpan]?.cells[position];
        if (!next) return window.UI.toast('请选择下方还有单元格的位置', 'error');
        cell.rowSpan++;
        cell.textContent = [cell.innerText, next.innerText].join(' ');
        next.remove();
      } else if (action === 'split' && cell.rowSpan > 1) {
        for (let i = 1; i < cell.rowSpan; i++) table.rows[row.rowIndex + i].insertCell(position).textContent = '待填写';
        cell.rowSpan = 1;
      } else if (vertical) {
        return window.UI.toast('请先拆分纵向合并单元格', 'error');
      } else if (action === 'merge') {
        const next = cell.nextElementSibling;
        if (!next) return window.UI.toast('请选择右侧还有单元格的位置', 'error');
        cell.colSpan += next.colSpan;
        cell.textContent = [cell.innerText, next.innerText].join(' ');
        next.remove();
      } else if (action === 'split') {
        const count = cell.colSpan;
        cell.colSpan = 1;
        for (let i = 1; i < count; i++) row.insertCell(position + i).textContent = '待填写';
      } else if (table.querySelector('td[colspan]:not([colspan="1"])')) {
        return window.UI.toast('调整行列前请先拆分合并单元格', 'error');
      } else if (action === 'row') {
        const next = table.insertRow(row.rowIndex + 1);
        for (let i = 0; i < row.cells.length; i++) next.insertCell().textContent = '待填写';
      } else if (action === 'column') {
        for (const item of table.rows) item.insertCell(Math.min(position + 1, item.cells.length)).textContent = '待填写';
      } else if (action === 'drop-row') {
        if (table.rows.length === 1) return window.UI.toast('请保留至少一行', 'error');
        table.deleteRow(row.rowIndex);
      } else {
        if (Array.from(table.rows).some(item => item.cells.length <= 1)) return window.UI.toast('请保留至少一列', 'error');
        for (const item of table.rows) if (item.cells[position]) item.deleteCell(position);
      }
      body.value = serialize(sheet);
      rendered = body.value;
      update(true);
    };
  });
  return refresh;
};
