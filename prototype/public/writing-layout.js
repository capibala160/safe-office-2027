'use strict';

window.writingLayout = function writingLayout(get, current, update) {
  const header = get('header');
  const footer = get('footer');
  const spacing = get('spacing');
  const toc = get('toc');
  const sheet = get('sheet');
  const body = get('body');
  function read() {
    return { header: header.value, footer: footer.value, spacing: Number(spacing.value), toc: toc.checked };
  }
  function restore(value = {}) {
    header.value = value.header || '';
    footer.value = value.footer || '';
    spacing.value = String(value.spacing || 1.75);
    toc.checked = !!value.toc;
    sheet.style.lineHeight = body.style.lineHeight = spacing.value;
  }
  for (const control of [header,footer,spacing,toc]) control.onchange = () => {
    sheet.style.lineHeight = body.style.lineHeight = spacing.value;
    update(true);
  };
  const preview = get('pages');
  const canvas = get('page-list');
  get('page-close').onclick = () => preview.close();
  get('page-preview').onclick = async () => {
    const draft = { ...current(), ...{ layout: read() } };
    const template = document.createElement('template');
    template.innerHTML = window.WritingFormat.html(draft);
    const article = template.content.querySelector('article');
    const entries = [];
    const nav = article.querySelector('nav');
    if (nav) {
      const caption = document.createElement('strong');
      caption.textContent = '目录';
      nav.replaceChildren(caption);
      for (const heading of article.querySelectorAll('[data-heading="1"]')) {
        const entry = document.createElement('div');
        entry.style.display = 'flex';
        const label = document.createElement('span');
        label.textContent = heading.textContent;
        const number = document.createElement('span');
        number.style.cssText = 'margin-left:auto;min-width:4em;text-align:right';
        entry.append(label, number);
        entries.push({ heading, number });
        nav.append(entry);
      }
      const rows = Array.from(nav.children).slice(1);
      if (rows.length > 1) nav.after(...rows.slice(1));
    }
    canvas.replaceChildren();
    preview.showModal();
    let page;
    let count = 0;
    function next() {
      const paper = document.createElement('section');
      paper.className = 'a4-page';
      const head = document.createElement('header');
      const foot = document.createElement('footer');
      head.textContent = draft.layout.header;
      foot.textContent = draft.layout.footer + '  ·  ' + (++count);
      page = article.cloneNode(false);
      paper.append(head, page, foot);
      canvas.append(paper);
    }
    next();
    await document.fonts.ready;
    for (const child of Array.from(article.children)) {
      if (child.dataset.pageBreak) { next(); continue; }
      page.append(child);
      if (child.tagName === 'IMG') await child.decode().catch(() => {});
      if (page.scrollHeight <= page.clientHeight) continue;
      if (page.childElementCount > 1) { next(); page.append(child); }
      if (page.scrollHeight <= page.clientHeight) continue;
      if (child.tagName === 'TABLE') {
        const rows = Array.from(child.rows);
        child.replaceChildren();
        let table = child;
        for (const row of rows) {
          table.append(row);
          if (page.scrollHeight > page.clientHeight && table.rows.length > 1) {
            next();
            table = child.cloneNode(false);
            page.append(table);
            table.append(row);
          }
        }
      } else if (child.tagName === 'DIV') {
        let block = child;
        let chars = Array.from(child.textContent);
        while (chars.length > 1 && page.scrollHeight > page.clientHeight) {
          let low = 1;
          let high = chars.length;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            block.textContent = chars.slice(0, mid).join('');
            if (page.scrollHeight > page.clientHeight) high = mid - 1;
            else low = mid;
          }
          block.textContent = chars.slice(0,low).join('');
          chars = chars.slice(low);
          if (!chars.length) break;
          next();
          block = child.cloneNode(false);
          block.textContent = chars.join('');
          page.append(block);
        }
      }
    }
    const papers = Array.from(canvas.children);
    for (const { heading, number } of entries) {
      number.textContent = String(papers.indexOf(heading.closest('.a4-page')) + 1);
    }
    get('page-count').textContent = 'A4 · 共 ' + count + ' 页';
  };
  return { read, restore };
};
