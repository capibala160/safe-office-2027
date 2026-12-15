'use strict';

const word = require('docx');
const format = require('../public/writing-format.js');

/** @param {Buffer} data @param {number} requestedWidth */
function imageSize(data, requestedWidth) {
  let width = 0;
  let height = 0;
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47) {
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (data.length > 4 && data.readUInt16BE(0) === 0xffd8) {
    let pos = 2;
    while (pos + 9 <= data.length && data[pos] === 0xff) {
      const marker = data[pos + 1];
      if (marker === 0xff) { pos++; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      const length = data.readUInt16BE(pos + 2);
      if (length < 2 || pos + 2 + length > data.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        height = data.readUInt16BE(pos + 5);
        width = data.readUInt16BE(pos + 7);
        break;
      }
      pos += 2 + length;
    }
  }
  if (!width || !height) throw new Error('无法读取图片尺寸，请重新插入 PNG 或 JPEG 图片');
  const scale = Math.min(requestedWidth / width, 790 / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** @param {any} draft */
function docx(draft) {
  const { font, size, blocks, spacing, contents } = format.layout(draft);
  const { Paragraph, TextRun, Table, TableRow, TableCell, ImageRun, Footer, PageNumber } = word;
  /** @type {(word.Paragraph|word.Table)[]} */
  const children = [new Paragraph({
    alignment: 'center', spacing: { after: 480 },
    children: [new TextRun({ text: draft.title, bold: true, font: '宋体', size: 44 })],
  })];
  if (contents.length) {
    children.push(new Paragraph('目录'));
    for (const [index, heading] of contents.entries()) {
      children.push(new Paragraph({
        children: [new TextRun(heading + '  '), new word.SimpleField('PAGEREF Section' + index)],
      }));
    }
  }
  let section = 0;
  for (const block of blocks) {
    if ('rows' in block) {
      children.push(new Table({
        width: { size: 100, type: 'pct' },
        rows: format.tableRows(block.rows).map(row => new TableRow({
          children: row.map(cell => new TableCell({
            columnSpan: cell.span,
            verticalMerge: cell.height === 0 ? 'continue' : cell.height > 1 ? 'restart' : undefined,
            children: [new Paragraph(cell.height ? cell.value : '')],
          })),
        })),
      }));
    } else if ('image' in block) {
      const data = Buffer.from(block.image.split(',')[1], 'base64');
      children.push(new Paragraph({ children: [new ImageRun({
        type: block.type === 'jpeg' ? 'jpg' : 'png', data,
        transformation: imageSize(data, block.width),
      })] }));
    } else if (block.pageBreak) {
      children.push(new Paragraph({ children: [new word.PageBreak()] }));
    } else {
      const runs = block.runs.map(run => new TextRun({ ...run, font, size: size * 2 }));
      children.push(new Paragraph({
        spacing: { line: Math.round(spacing * size * 20), lineRule: 'exact' }, alignment: block.align,
        ...(block.heading ? { heading: word.HeadingLevel.HEADING_1 } : {}),
        children: block.heading && contents.length
          ? [new word.Bookmark({ id: 'Section' + section++, children: runs })] : runs,
      }));
    }
  }
  const footer = new Footer({ children: [new Paragraph({
    alignment: 'center', children: [new TextRun(String(draft.layout?.footer || '') + ' '), new TextRun({ children: [PageNumber.CURRENT] })],
  })] });
  const document = new word.Document({ features: { updateFields: contents.length > 0 }, sections: [{
    properties: { page: { size: { width: 11906, height: 16838 },
      margin: { top: 2098, bottom: 1984, left: 1587, right: 1474 } } },
    headers: { default: new word.Header({ children: [new Paragraph(String(draft.layout?.header || ''))] }) },
    footers: { default: footer }, children,
  }] });
  return word.Packer.toBuffer(document);
}

/** @param {any} draft */
async function pdf(draft) {
  const { chromium } = require('playwright');
  const executablePath = process.env.SAFE_OFFICE_CHROMIUM;
  const browser = executablePath
    ? await chromium.launch({ executablePath, headless: true })
    : await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' })
      .catch(() => chromium.launch({ headless: true }));
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true });
    await page.setContent(format.html(draft));
    const safe = (/** @type {unknown} */ value) => String(value || '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const wrapper = '<div style="width:100%;text-align:center;font-size:12px">';
    return await page.pdf({
      format: 'A4', margin: { top: '37mm', right: '26mm', bottom: '35mm', left: '28mm' },
      displayHeaderFooter: true, headerTemplate: wrapper + safe(draft.layout?.header) + '</div>',
      footerTemplate: wrapper + safe(draft.layout?.footer) + ' <span class="pageNumber"></span></div>',
    });
  } finally {
    await browser.close();
  }
}

module.exports = { docx, pdf };
