'use strict';

// 编辑器与两种导出使用同一份排版规则。
(function () {
  /** @param {string} text */
  function parse(text) {
    /** @type {Array<{rows:string[][]}|{image:string,type:string,width:number}|{runs:{text:string,bold:boolean}[],align:"left"|"center"|"right",heading:boolean,pageBreak:boolean}>} */
    const blocks = [];
    for (const line of text.split('\n')) {
      const picture = /^!\[图片:?(\d{0,3})\]\((data:image\/(png|jpeg);base64,[\w+/=]+)\)$/.exec(line);
      if (picture) {
        blocks.push({ image: picture[2], type: picture[3], width: Math.min(560, Number(picture[1]) || 360) });
      } else if (line.startsWith('|') && line.endsWith('|') && line.length > 2) {
        const last = blocks.at(-1);
        const rows = last && 'rows' in last ? last.rows : [];
        if (!rows.length) blocks.push({ rows });
        rows.push(line.slice(1, -1).split('|').map(cell => cell.trim()));
      } else {
        const prefix = line.match(/^(## |>> |> )/)?.[0] || '';
        const runs = line.slice(prefix.length).split('**').map((value, index) => ({
          text: value, bold: index % 2 === 1 || prefix === '## ',
        }));
        blocks.push({ runs, heading: prefix === '## ', pageBreak: line === '---分页---',
          align: prefix === '>> ' ? 'right' : prefix === '> ' ? 'center' : 'left' });
      }
    }
    return blocks;
  }

  /** @param {any} draft */
  function layout(draft) {
    const font = ['宋体', '仿宋', '黑体', '微软雅黑'].includes(draft.font) ? draft.font : '仿宋';
    const size = [12, 14, 16, 18].includes(draft.size) ? draft.size : 16;
    const blocks = parse(draft.body);
    const spacing = [1,1.5,1.75,2].includes(draft.layout?.spacing) ? Number(draft.layout.spacing) : 1.75;
    const contents = blocks.flatMap(block => 'heading' in block && block.heading ? [block.runs.map(r => r.text).join('')] : []);
    return { font, size, blocks, spacing, contents: draft.layout?.toc ? contents : [] };
  }

  /** @param {string[]} row */
  function cells(row) {
    /** @type {{value:string,span:number}[]} */
    const result = [];
    for (const value of row) {
      if (value === '::合并::' && result.length) result[result.length - 1].span++;
      else result.push({ value, span: 1 });
    }
    return result;
  }

  /** @param {string[][]} rows */
  function tableRows(rows) {
    const grid = rows.map(row => {
      let start = 0;
      return cells(row).map(cell => {
        const placed = { ...cell, height: 1, start };
        start += cell.span;
        return placed;
      });
    });
    // 按网格列（而不是数组下标）对齐，上方有横向合并时仍能找到同一列的起始单元格
    for (let i = grid.length - 1; i > 0; i--) {
      const above = grid[i - 1];
      for (const cell of grid[i]) {
        if (cell.value !== '::向上合并::') continue;
        const target = above.find(item => item.start === cell.start && item.span === cell.span);
        if (target) {
          target.height += cell.height;
          cell.height = 0;
        }
      }
    }
    return grid;
  }

  /** @param {any} draft */
  function html(draft) {
    const { font, size, blocks, spacing, contents } = layout(draft);
    const escape = (/** @type {string} */ text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const paragraphs = blocks.map(block => {
      if ('image' in block) return '<img width="' + block.width + '" style="max-width:100%" src="' + block.image + '">';
      if ('rows' in block) return '<table style="width:100%;border-collapse:collapse" border="1">' +
        tableRows(block.rows).map(row => '<tr>' + row.filter(cell => cell.height).map(cell => '<td rowspan="' + cell.height + '" colspan="' + cell.span + '">' + escape(cell.value) + '</td>').join('') + '</tr>').join('') + '</table>';
      if (block.pageBreak) return '<hr data-page-break="1" style="break-after:page;border:none">';
      return '<div data-heading="' + Number(block.heading) + '" style="text-align:' + block.align + '">' + block.runs.map(run =>
        run.bold ? '<b>' + escape(run.text) + '</b>' : escape(run.text)).join('') + '<br></div>';
    });
    return '<article style="overflow-wrap:anywhere;white-space:pre-wrap;font-family:' + font +
      ';font-size:' + size + 'pt;line-height:' + spacing + '"><h1 style="font-size:22pt;text-align:center">' +
      escape(draft.title) + '</h1>' + (contents.length ? '<nav>目录<br>' + contents.map(escape).join('<br>') + '</nav>' : '') +
      paragraphs.join('') + '</article>';
  }

  if (typeof module !== 'undefined') module.exports = { layout, html, cells, tableRows };
  else Object.assign(window, { WritingFormat: { layout, html } });
})();
