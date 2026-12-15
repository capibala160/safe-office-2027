'use strict';

// 仅从 Word XML 读取文本和支持的排版，不把外部文档节点插入页面。
window.readWritingWord = function readWritingWord(xml, fallback, images = [], relationships = '', stylesXml = '') {
  if (!xml) return fallback;
  const documentXml = new DOMParser().parseFromString(xml, 'application/xml');
  const main = documentXml.getElementsByTagNameNS('*', 'body')[0];
  if (!main || documentXml.querySelector('parsererror')) return fallback;
  const descendants = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
  const styleNames = new Map();
  if (stylesXml) {
    const styles = new DOMParser().parseFromString(stylesXml, 'application/xml');
    for (const style of descendants(styles, 'style')) {
      const id = style.getAttribute('w:styleId') || style.getAttribute('styleId');
      const name = descendants(style, 'name')[0];
      const value = name?.getAttribute('w:val') || name?.getAttribute('val');
      if (id && value) styleNames.set(id, value);
    }
  }
  const isHeading = (/** @type {string} */ style) =>
    /^Heading[1-6]$/i.test(style) || /^heading\s*[1-6]$/i.test(styleNames.get(style) || '');
  const media = new Map();
  if (images.length && relationships) {
    const rels = new DOMParser().parseFromString(relationships, 'application/xml');
    for (const rel of descendants(rels, 'Relationship')) {
      const target = rel.getAttribute('Target') || '';
      const file = target.startsWith('/') ? target.slice(1) : 'word/' + target;
      const image = images.find(item => item.file === file);
      if (image) media.set(rel.getAttribute('Id'), image.url);
    }
  }
  function value(node, name) {
    const property = descendants(node, name)[0];
    return property?.getAttribute('w:val') || property?.getAttribute('val');
  }
  function paragraph(node, plain = false) {
    const align = value(node, 'jc');
    const style = value(node, 'pStyle') || '';
    const heading = isHeading(style);
    let text = '';
    let bold = false;
    for (const run of descendants(node, 'r')) {
      const content = Array.from(run.children).map(child => {
        if (!plain && child.localName === 'drawing') {
          const id = descendants(child, 'blip')[0]?.getAttribute('r:embed');
          const extent = descendants(child, 'extent')[0];
          const width = Math.min(560, Math.round(Number(extent?.getAttribute('cx')) / 9525));
          const marker = width > 0 ? '图片:' + width : '图片';
          return media.has(id) ? '\n![' + marker + '](' + media.get(id) + ')\n' : '【图片待补充】';
        }
        if (child.localName === 't') return child.textContent;
        if (child.localName === 'br' && child.getAttribute('w:type') === 'page') return '\n---分页---\n';
        if (child.localName === 'tab') return '\t';
        if (['br', 'cr'].includes(child.localName)) return '\n';
        return '';
      }).join('');
      if (!content) continue;
      const next = !plain && !heading && descendants(run, 'b').length > 0 &&
        !['0', 'false', 'off'].includes(value(run, 'b'));
      if (next !== bold) text += '**';
      bold = next;
      text += content;
    }
    if (bold) text += '**';
    if (plain || !text) return text;
    if (heading) return '## ' + text;
    if (align === 'center') return '> ' + text;
    if (align === 'right' || align === 'end') return '>> ' + text;
    return text;
  }

  const lines = [];
  const generatedContents = descendants(main, 'fldSimple').some(field =>
    /^PAGEREF Section/.test(field.getAttribute('w:instr') || ''));
  for (const node of main.children) {
    if (node.localName === 'p') {
      const isTitle = !lines.length && value(node, 'jc') === 'center' && Number(value(node, 'sz')) >= 40;
      if (generatedContents && lines.length === 1 && paragraph(node, true) === '目录') continue;
      if (descendants(node, 'fldSimple').some(field => /^PAGEREF Section/.test(field.getAttribute('w:instr') || ''))) continue;
      const text = isTitle ? '> ' + paragraph(node, true) : paragraph(node);
      lines.push(text.replace(/^\n(?=---分页---|!\[图片)/, '').replace(/\n$/, ''));
    }
    else if (node.localName === 'tbl') {
      for (const row of node.children) {
        if (row.localName !== 'tr') continue;
        const cells = Array.from(row.children).filter(cell => cell.localName === 'tc');
        const values = [];
        for (const cell of cells) {
          const merge = descendants(cell, 'vMerge')[0];
          const continuation = merge && merge.getAttribute('w:val') !== 'restart';
          const text = descendants(cell, 'p').map(p => paragraph(p, true))
            .join(' ').replaceAll('|', '｜').replaceAll('\n', ' ');
          values.push(continuation ? '::向上合并::' : text);
          const span = Math.min(100, Number(value(cell, 'gridSpan')) || 1);
          for (let column = 1; column < span; column++) values.push('::合并::');
        }
        if (values.length) lines.push('|' + values.join('|') + '|');
      }
    } else if (descendants(node, 't').length) return fallback;
  }
  const result = lines.join('\n');
  return result.trim() ? result : fallback;
};

window.readWritingLayout = function readWritingLayout(result) {
  const parse = xml => new DOMParser().parseFromString(xml, 'application/xml');
  const text = xml => Array.from(parse(xml).getElementsByTagNameNS('*', 't'), node => node.textContent).join('').trim();
  const xml = parse(result.xml);
  const toc = Array.from(xml.getElementsByTagNameNS('*', 'fldSimple'))
    .some(field => /^PAGEREF Section/.test(field.getAttribute('w:instr') || ''));
  let spacing = 1.75;
  for (const p of xml.getElementsByTagNameNS('*', 'p')) {
    const line = p.getElementsByTagNameNS('*', 'spacing')[0];
    if (!line) continue;
    const rule = line.getAttribute('w:lineRule') || line.getAttribute('lineRule');
    const lineValue = Number(line.getAttribute('w:line') || line.getAttribute('line'));
    if (!Number.isFinite(lineValue) || lineValue <= 0) continue;
    // 本系统导出用 exact（行高按字号折算）；第三方 Word 的多倍行距用 auto（240=单倍）
    const sizeValue = Number(p.getElementsByTagNameNS('*', 'sz')[0]?.getAttribute('w:val') || 0);
    const ratio = rule === 'exact'
      ? (sizeValue > 0 ? lineValue / (10 * sizeValue) : NaN)
      : rule === 'auto' || !rule ? lineValue / 240 : NaN;
    const rounded = Math.round(ratio * 100) / 100;
    if ([1,1.5,1.75,2].includes(rounded)) { spacing = rounded; break; }
  }
  return { header: text(result.header || ''), footer: text(result.footer || ''), spacing, toc };
};

window.formatWritingBody = function formatWritingBody(text) {
  return text.split('\n').map(line => {
    const value = line.trim();
    if (!value || /^(?:## |>> |>|!\[图片|\||• )/.test(value)) return value;
    if (/^[一二三四五六七八九十百]+、/.test(value)) return '## ' + value;
    if (/^(?:\d{4}年\d{1,2}月\d{1,2}日|【发文机关】)$/.test(value)) return '>> ' + value;
    if (/[：:]$/.test(value)) return value;
    return '　　' + value;
  }).join('\n');
};
