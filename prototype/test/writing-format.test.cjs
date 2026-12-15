'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const format = require('../public/writing-format.js');
const { docx } = require('../src/writing-export.cjs');
const { readZipEntries } = require('../src/ingest.cjs');

test('纵向合并：上方行含横向合并时仍按网格列对齐并导出 vMerge', async () => {
  const rows = [
    ['项目名称', '负责人', '预算金额'],
    ['横向合并', '::合并::', '12万元'],
    ['续行说明', '李四', '::向上合并::'],
    ['合计', '—', '12万元'],
  ];
  const grid = format.tableRows(rows);
  assert.equal(grid[1].length, 2);
  assert.equal(grid[1][0].span, 2);
  assert.equal(grid[1][1].value, '12万元');
  assert.equal(grid[1][1].height, 2);
  assert.equal(grid[2][2].height, 0);
  assert.equal(grid[2][0].value, '续行说明');
  const body = rows.map(row => '|' + row.join('|') + '|').join('\n');
  const html = format.html({ title: '复测', body });
  assert.match(html, /rowspan="2" colspan="1">12万元/);
  assert.ok(!html.includes('::向上合并::'));
  assert.ok(!html.includes('::合并::'));
  const xml = readZipEntries(await docx({ title: '复测', body })).get('word/document.xml').toString('utf8');
  assert.match(xml, /<w:vMerge w:val="restart"\/>/);
  assert.match(xml, /<w:vMerge w:val="continue"\/>/);
  assert.ok(!xml.includes('::向上合并::'));
});

test('纵向合并：多行连续向上合并归并到起始单元格', () => {
  const grid = format.tableRows([['甲'], ['::向上合并::'], ['::向上合并::']]);
  assert.deepEqual(grid.map(row => row[0].height), [3, 0, 0]);
  const html = format.html({ title: '链', body: '|甲|\n|::向上合并::|\n|::向上合并::|' });
  assert.match(html, /rowspan="3"/);
  assert.ok(!html.includes('::向上合并::'));
});
