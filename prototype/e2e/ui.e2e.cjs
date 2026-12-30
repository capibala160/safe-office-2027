'use strict';
// 浏览器端 E2E：登录 → 工作台一键样例 → 审批页 → 上传资料 → 改密 → 退出
//             + 手机确认端：控制台发起外发 → 手机配对 → 批准 → 控制台已执行
//             + 治理页退信处理：员工发内网邮件 → 审计员粘贴 DSN → 回填退信
// 运行：npm run e2e（需要本机 Playwright Chromium；不纳入 npm test）
const test = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');
const { DocumentStore } = require('../src/ingest.cjs');
const { totpCode } = require('../src/totp.cjs');
const { startMcpServer } = require('../mcp-server.cjs');

async function launch(t) {
  // 优先用系统 Edge（本机已装）；没有则回退 Playwright 自带 Chromium
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    browser = await chromium.launch({ headless: true });
  }
  t.after(() => browser.close());
  return browser;
}

test('智能写作：自动保存、版本恢复与选段改写', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.click('[data-template="通知"]');
  const body = page.locator('#w-body');
  assert.match(await body.inputValue(), /发布单位/);
  await page.fill('#w-title', '项目例会');
  await body.fill('请周五参加会议。');
  await page.click('#writing-focus');
  assert.equal(await page.isVisible('.w-library'), false);
  assert.equal(await body.inputValue(), '请周五参加会议。');
  await page.click('#writing-focus');
  await page.click('#w-save');
  await body.fill('明天开会');
  await page.click('[data-template="邮件"]');
  await page.reload();
  await page.locator('#w-list button').filter({ hasText: '项目例会' }).click();
  assert.equal(await body.inputValue(), '明天开会');
  await page.click('#w-history');
  await page.click('#w-accept');
  assert.equal(await body.inputValue(), '请周五参加会议。');
  started.service.planner.llm.chat = async messages => {
    assert.ok(messages[0].content.endsWith('周五'));
    return '本周五';
  };
  await page.reload();
  await body.evaluate(el => el.setSelectionRange(1, 3));
  await page.click('[data-action="润色"]');
  await page.waitForSelector('#w-result');
  assert.equal(await body.inputValue(), '请周五参加会议。');
  await page.click('#w-accept');
  assert.equal(await body.inputValue(), '请本周五参加会议。');
});

test('智能写作：引用、脱敏、导出和邮件送审', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const service = started.service;
  service.runtime.knowledge.M2 = { id: 'M2', title: '例会', body: '下周三例会', level: '公开' };
  service.planner.llm.chat = async messages => {
    assert.match(messages[0].content, /下周三例会/);
    return '下周三例会，联系 13800138000';
  };
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);

  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.fill('#w-title', '项目例会');
  await page.selectOption('#w-ref', 'M2');
  await page.fill('#w-request', '写通知');
  await page.click('[data-action="起草"]');
  await page.click('#w-accept');
  await page.click('#w-mask');
  await page.click('#w-accept');
  const text = await page.inputValue('#w-body');
  assert.equal(text, '下周三例会，联系 [手机号已脱敏]');
  const download = page.waitForEvent('download');
  await page.click('#w-word');
  assert.equal((await download).suggestedFilename(), '项目例会.docx');
  const pdf = page.waitForEvent('download', { timeout: 20000 });
  await page.click('#w-pdf');
  assert.equal((await pdf).suggestedFilename(), '项目例会.pdf');
  await page.click('#w-mail');
  await page.fill('#w-to', 'partner@partner-example.com');
  await page.click('#w-send');
  await page.waitForSelector('#w-feedback a').catch(async () => assert.fail(await page.innerText('#w-feedback')));
  const operation = service.store.listOperations()[0];
  assert.equal(operation.subject, '项目例会');
  assert.equal(operation.body, text);
  assert.equal(operation.recipient, 'partner@partner-example.com');
  assert.equal(operation.state, 'frozen');
  assert.deepEqual(operation.sourceDocIds, ['M2']);
  assert.equal(service.mailer.calls.length, 0);
  await page.click('#w-feedback a');
  await page.locator('#view').getByText('项目例会', { exact: false }).first().waitFor();
});

test('智能写作：个人同步、双账号退回、采纳与归档', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: ['author', 'reader'].map(username => ({
    username, role: '员工', salt, hash,
  })) });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  async function login(username) {
    const page = await browser.newPage();
    page.setDefaultTimeout(4500);
    await page.goto(started.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.click('a[href="#/writing"]');
    await page.waitForSelector('#w-body');
    return page;
  }
  const author = await login('author');
  await author.fill('#w-title', '测试公文');
  await author.fill('#w-body', '原版');
  await author.click('#w-review');
  await author.selectOption('#w-reviewer', 'reader');
  await author.click('#w-invite');
  await author.waitForSelector('#w-reviews summary');
  await author.click('#w-dismiss');
  const reader = await login('reader');
  assert.equal(await reader.inputValue('#w-body'), '');
  await reader.click('#w-review');
  await reader.click('#w-reviews summary');
  await reader.fill('[aria-label="建议稿"]', '修订版');
  await reader.fill('[placeholder="审阅意见"]', '请改标题');
  await reader.getByText('逐段批注').click();
  await reader.fill('[placeholder="添加批注"]', '核实开会时间');
  await reader.getByRole('button', { name: '退回修改' }).click();
  await reader.locator('#w-reviews summary').filter({ hasText: '退回修改' }).waitFor();
  const second = await login('author');
  assert.equal(await second.inputValue('#w-body'), '原版');
  await second.click('#w-review');
  await second.click('#w-reviews summary');
  await second.getByText('与当前稿比较').click();
  await second.click('#w-accept');
  assert.equal(await second.inputValue('#w-body'), '修订版');
  await second.getByText(/核实开会时间/).waitFor();
  await second.getByText('修改后重新送审').click();
  await second.locator('#w-comments summary').filter({ hasText: '审阅中' }).waitFor();
  await second.click('#w-archive');
  await second.waitForSelector('#w-body[readonly]');
  assert.equal(await second.isEditable('#w-body'), false);
  await second.click('#w-archive');
  assert.equal(await second.isEditable('#w-body'), true);
  await second.fill('#w-body', '新稿');
  await second.click('#w-finals');
  await second.click('#w-records summary');
  assert.equal(await second.innerText('#w-records pre'), '修订版');
});

test('智能写作：文件跳转、导入 DOCX、可视化修改和重载', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(started.url);
  await page.click('a[href="#/files"]');
  await page.click('a[href="#/writing?ref=M2"]');
  await page.waitForSelector('#w-ref option:checked', { state: 'attached' });
  assert.equal(await page.inputValue('#w-ref'), 'M2');
  await page.click('[data-template="函"]');
  const buffer = await require('../src/writing-export.cjs').docx({ title: '会议', body: '周三开会' });
  await page.setInputFiles('#w-docx', {
    name: '例会.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer,
  });
  await page.waitForFunction(() => document.querySelector('#w-title').value === '例会');
  assert.match(await page.inputValue('#w-body'), /周三开会/);
  await page.click('#w-render');
  await page.locator('#w-sheet').fill('周四开会');
  await page.keyboard.press('Control+a');
  await page.click('[data-style="**"]');
  assert.equal(await page.inputValue('#w-body'), '**周四开会**');
  await page.locator('#w-status').filter({ hasText: '已同步到服务器' }).waitFor();
  await page.reload();
  await page.click('#w-list button:has-text("例会")');
  assert.equal(await page.inputValue('#w-body'), '**周四开会**');
});

test('智能写作：续写、拟标题、大纲与引用核对', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const service = started.service;
  const fact = '项目预算为120万元。';
  service.runtime.knowledge.M2 = { id: 'M2', title: '会议纪要', body: fact, level: '公开' };
  const replies = [fact + '\n项目预算为20万元。\n完全无关说明', '预算通报', '下一步安排。', '一、项目背景'];
  service.planner.llm.chat = async () => replies.shift();
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.selectOption('#w-ref', 'M2');
  await page.fill('#w-request', '预算说明');
  async function accept(action) {
    await page.click('[data-action="' + action + '"]');
    await page.click('#w-accept');
  }
  await accept('起草');
  await page.click('#w-facts');
  await page.getByText(/原文逐字匹配/).waitFor();
  assert.match(await page.innerText('#w-evidence'), /待核对：20万元/);
  assert.match(await page.innerText('#w-evidence'), /缺少匹配依据/);
  const before = await page.inputValue('#w-body');
  await accept('拟标题');
  assert.equal(await page.inputValue('#w-title'), '预算通报');
  assert.equal(await page.inputValue('#w-body'), before);
  await accept('续写');
  assert.equal(await page.inputValue('#w-body'), before + '\n\n下一步安排。');
  await accept('生成大纲');
  assert.equal(await page.inputValue('#w-body'), '一、项目背景');
});

test('智能写作：连续输入合并同步，断线后重试最新稿', { timeout: 30000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  let requests = 0;
  await page.route('**/api/writing/space', async route => {
    if (route.request().method() === 'POST' && ++requests === 1) {
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.locator('#w-body').pressSequentially('12345678901234567890');
  await page.locator('#w-status').filter({ hasText: '已同步到服务器' }).waitFor({ timeout: 6000 });
  const response = await page.request.get(started.url + '/api/writing/space');
  assert.equal((await response.json()).drafts[0].body, '12345678901234567890');
  assert.equal(requests, 2);
});

test('智能写作：Word 基础排版往返、公文排版和历史恢复', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  const original = '一、工作安排\n请**按时**参会\n|事项|时间|\n|例会|周一|\n>> 办公室';
  const buffer = await require('../src/writing-export.cjs').docx({ title: '测试', body: original });
  await page.setInputFiles('#w-docx', {
    name: '工作安排.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer,
  });
  await page.waitForFunction(() => document.querySelector('#w-title').value === '工作安排');
  const imported = await page.inputValue('#w-body');
  assert.ok(imported.includes(original), imported);
  await page.click('#w-auto-layout');
  await page.click('#w-accept');
  assert.match(await page.inputValue('#w-body'), /## 一、工作安排\n\u3000\u3000请\*\*按时\*\*参会/);
  await page.click('#w-history');
  await page.click('#w-accept');
  assert.equal(await page.inputValue('#w-body'), imported);
});

test('智能写作：原始资料修改后要求重新核对，再允许提交', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const service = started.service;
  const source = { id: 'M2', title: '例会安排', body: '会议安排在周一。', level: '公开' };
  service.runtime.knowledge.M2 = source;
  service.planner.llm.chat = async () => source.body;
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5500);
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.selectOption('#w-ref', 'M2');
  await page.fill('#w-title', '例会');
  await page.fill('#w-request', '起草例会通知');
  await page.click('[data-action="起草"]');
  await page.click('#w-accept');
  source.body = '会议安排在周二。';
  await page.click('#w-mail');
  await page.fill('#w-to', 'team@corp.internal');
  await page.click('#w-send');
  await page.getByText(/参考资料版本已变化/).waitFor();
  assert.equal(service.store.listOperations().length, 0);
  await page.click('#w-close');
  await page.fill('#w-body', source.body);
  await page.click('#w-facts');
  await page.getByText('已核对，绑定当前资料版本').click();
  await page.click('#w-mail');
  await page.click('#w-send');
  await page.waitForSelector('#w-feedback a');
  assert.equal(service.store.listOperations()[0].body, source.body);
  assert.equal(service.mailer.calls.length, 0);
});

test('智能写作：企业邮件退回意见、提醒与修改后重审', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [['author', '员工'], ['reviewer', '管理员']]
    .map(([username, role]) => ({ username, role, salt, hash })) });
  const started = await startServer({ port: 0, auth, mailApprover: 'reviewer' });
  t.after(() => started.close());
  const browser = await launch(t);
  async function login(username) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(started.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForSelector('#current-user:not([hidden])');
    return page;
  }
  const author = await login('author');
  await author.click('a[href="#/writing"]');
  await author.fill('#w-title', '活动通知');
  await author.fill('#w-body', '周一开会');
  await author.click('#w-mail');
  await author.fill('#w-to', 'team@corp.internal');
  await author.click('#w-send');
  await author.waitForSelector('#w-feedback a');
  await author.click('#w-close');
  const reviewer = await login('reviewer');
  await reviewer.click('a[href="#/approvals"]');
  await reviewer.locator('[data-op-action="detail"]').first().click();
  reviewer.once('dialog', dialog => dialog.accept('补充地点'));
  const returned = reviewer.waitForResponse(res => res.url().endsWith('/return-mail'));
  await reviewer.click('#mail-return');
  assert.equal((await returned).status(), 200);
  await author.click('#w-notify');
  await author.locator('#w-inbox button').filter({ hasText: '补充地点' }).click();
  await author.locator('#w-track').filter({ hasText: '补充地点' }).waitFor();
  await author.fill('#w-body', '周一在青竹厅开会');
  await author.click('#w-mail');
  assert.equal(await author.inputValue('#w-to'), 'team@corp.internal');
  await author.click('#w-send');
  await author.waitForSelector('#w-feedback a');
  const rows = started.service.store.listOperations();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.state === 'frozen').body, '周一在青竹厅开会');
  assert.equal(started.service.mailer.calls.length, 0);
});

test('智能写作：增量同步、移动草稿与回执丢失恢复', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const endpoint = started.url + '/api/writing/space';
  const drafts = Array.from({ length: 100 }, (_, index) => ({
    title: '测试稿' + index, body: '资料内容'.repeat(200), history: [], time: 1000 + index,
  }));
  const seeded = await page.request.post(endpoint, { data: { version: 0, drafts } });
  assert.equal(seeded.status(), 200);
  const requests = [];
  await page.route('**/api/writing/space', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      await route.fetch();
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.click('#w-list [data-index="45"]');
  await page.fill('#w-body', '修订后的正文');
  await page.locator('#w-status').filter({ hasText: '已同步到服务器' }).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].changes.filter(Number.isInteger).length, 99);
  const actual = await (await page.request.get(endpoint)).json();
  assert.equal(actual.version, 2);
  assert.equal(actual.drafts[0].title, '测试稿45');
  assert.equal(actual.drafts[0].body, '修订后的正文');
  assert.deepEqual(actual.drafts.slice(1), drafts.filter((_, index) => index !== 45));
  const bytes = Buffer.byteLength(JSON.stringify(requests[0]));
  const full = Buffer.byteLength(JSON.stringify({ version: 1, drafts: actual.drafts }));
  t.diagnostic('增量字节 ' + bytes + ' / 全量字节 ' + full);
  assert.ok(bytes < full / 10);
  for (const [version, changes, status] of [[1, [0], 409], [2, [0, 0], 400], [2, [100], 400]]) {
    const response = await page.request.post(endpoint, { data: { version, changes } });
    assert.equal(response.status(), status);
  }
  assert.deepEqual(await (await page.request.get(endpoint)).json(), actual);
});

test('智能写作：企业模板跨账号套用、表格编辑和 Word 图片往返', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [['writer', '员工'], ['editor', '管理员']]
    .map(([username, role]) => ({ username, role, salt, hash })) });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  async function login(username) {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(started.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.click('a[href="#/writing"]');
    await page.click('#w-template-open');
    await page.waitForSelector('#w-template-list button');
    return page;
  }
  const admin = await login('editor');
  await admin.click('#w-template-new');
  await admin.fill('#w-template-name', '项目周报');
  await admin.fill('#w-template-title', '本周进展');
  await admin.fill('#w-template-body', '|事项|进度|\n|评审|完成|');
  await admin.click('#w-template-save');
  await admin.getByText('企业模板已发布').waitFor();
  const writer = await login('writer');
  assert.equal(await writer.isVisible('#w-template-save'), false);
  await writer.getByText('企业 · 项目周报').click();
  await writer.click('#w-template-apply');
  assert.equal(await writer.inputValue('#w-title'), '本周进展');
  await writer.click('#w-render');
  await writer.locator('#w-sheet td').first().click();
  await writer.click('[data-table-action="column"]');
  assert.equal(await writer.locator('#w-sheet td').count(), 6);
  await writer.locator('#w-sheet td').first().click();
  await writer.click('[data-table-action="row"]');
  assert.equal(await writer.locator('#w-sheet tr').count(), 3);
  const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const buffer = await require('../src/writing-export.cjs').docx({ title: '图文', body: '附图\n![图片](' + picture + ')' });
  await writer.setInputFiles('#w-docx', { name: '图文.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer });
  await writer.waitForSelector('#w-sheet img');
  assert.equal(await writer.locator('#w-sheet img').getAttribute('src'), picture);
  const complex = await require('../src/writing-export.cjs').docx({
    title: '复测', body: '## 项目安排\n|甲|::合并::|\n|乙|丙|\n---分页---\n![图片:210](' + picture + ')',
    layout: { header: '部门资料', footer: '内部', toc: true, spacing: 1.5 },
  });
  await writer.setInputFiles('#w-docx', { name: '复测.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: complex });
  await writer.waitForFunction(() => document.querySelector('#w-title').value === '复测');
  const imported = await writer.inputValue('#w-body');
  assert.ok(imported.includes('|甲|::合并::|') && imported.includes('---分页---') && imported.includes('![图片:210]'), imported);
  assert.equal(await writer.inputValue('#w-header'), '部门资料');
  assert.equal(await writer.inputValue('#w-footer'), '内部');
  assert.equal(await writer.isChecked('#w-toc'), true);
  assert.equal(await writer.inputValue('#w-spacing'), '1.5');
});

test('智能写作：语气和摘要、来源差异与过期引用导出归档', { timeout: 45000 }, async t => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const service = started.service;
  const sources = service.runtime.knowledge;
  sources.M1 = { id: 'M1', title: '预算初稿', body: '项目预算为120万元。', level: '公开' };
  sources.M2 = { id: 'M2', title: '预算复核', body: '项目预算为130万元。', level: '公开' };
  const prompts = [];
  service.planner.llm.chat = async messages => {
    prompts.push(messages[0].content);
    return prompts.length === 1 ? '预算金额待核对。' : '请复核预算。';
  };
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(started.url);
  await page.click('a[href="#/writing"]');
  await page.selectOption('#w-ref', ['M1', 'M2']);
  await page.selectOption('#w-tone', { label: '正式严谨' });
  await page.fill('#w-request', '写预算说明');
  await page.click('[data-action="起草"]');
  await page.click('#w-accept');
  await page.click('#w-facts');
  await page.getByText(/来源数值有差异/).waitFor();
  assert.match(await page.innerText('#w-evidence'), /130万元/);
  await page.click('[data-action="提炼摘要"]');
  await page.click('#w-accept');
  assert.match(prompts[1], /正式严谨/);
  assert.equal(await page.inputValue('#w-body'), '【摘要】请复核预算。\n\n预算金额待核对。');
  sources.M2.body = '项目预算为150万元。';
  for (const [button, path] of [['word', 'export'], ['archive', 'finals']]) {
    const response = page.waitForResponse(res => res.url().endsWith('/api/writing/' + path));
    await page.click('#w-' + button);
    assert.equal((await response).status(), 409);
  }
});

test('智能写作：手机审阅与桌面讨论自动同步、未读及草稿保留', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: ['author', 'reader'].map(username => ({
    username, role: '员工', salt, hash,
  })) });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  async function login(username) {
    const page = await browser.newPage();
    page.setDefaultTimeout(11000);
    await page.goto(started.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.click('a[href="#/writing"]');
    await page.waitForSelector('#w-body');
    return page;
  }
  const author = await login('author');
  const reader = await login('reader');
  await reader.setViewportSize({ width: 390, height: 844 });
  await author.fill('#w-title', '例会');
  await author.fill('#w-body', '周三开会');
  await author.click('#w-review');
  await author.selectOption('#w-reviewer', 'reader');
  await author.click('#w-invite');
  await author.click('#w-reviews summary');
  await author.fill('.w-thread textarea', '请核对会议室');
  await author.click('.w-thread button');
  await reader.click('#w-unread button');
  await reader.getByText('请核对会议室', { exact: true }).waitFor();
  assert.ok(await reader.locator('#w-collab').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await author.fill('.w-thread textarea', '这条正在编辑');
  await reader.fill('.w-thread textarea', '青竹厅已确认');
  await reader.click('.w-thread button');
  await author.getByText('青竹厅已确认', { exact: true }).waitFor();
  assert.equal(await author.inputValue('.w-thread textarea'), '这条正在编辑');
  await reader.locator('#w-unread button').waitFor({ state: 'detached' });
  await reader.click('#w-dismiss');
  await reader.fill('#w-body', '手机端编辑');
  await reader.locator('#w-status').filter({ hasText: '已同步到服务器' }).waitFor();
});

test('审查工作台：登记结果、统计、返回原稿复审', { timeout: 30000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-body', '款项已支付。');
  await page.click('#w-check-center');
  await page.click('[data-record]');
  await page.locator('.office-review [role=status]').filter({ hasText: '已登记' }).waitFor();
  await page.click('.office-review [data-close]');
  await page.locator('#w-status').filter({ hasText: '已同步' }).waitFor();
  await page.click('a[href="#/reviewdesk"]');
  await page.locator('.nav-item[href="#/reviewdesk"].active').waitFor();
  assert.equal(await page.textContent('#crumbs'), '审查工作台');
  await page.locator('[data-history]').filter({ hasText: '待处理 1 项' }).waitFor();
  const reviewSearch = page.getByPlaceholder('搜索审查编号、人员或问题');
  await reviewSearch.fill('无匹配审查编号');
  assert.equal(await page.locator('[data-history] article:visible').count(), 0);
  await reviewSearch.fill('');
  await page.locator('[data-history] article:visible').first().waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.locator('.review-heat').waitFor();
  await page.getByText('业务时间线与签章',{exact:true}).click();
  await page.locator('.review-center details details summary').last().click();
  await page.getByText('查看时间线',{exact:true}).click();
  await page.locator('.review-center p').filter({hasText:'起草 · SHA-256'}).waitFor();
  await page.getByRole('button',{name:'修改前后对比'}).first().click();
  await page.locator('.review-center .diff').waitFor();
  await page.getByRole('button',{name:'历史版本',exact:true}).click();
  await page.locator('.review-center').getByText(/历史版本 \d+ 个/).waitFor();
  await page.locator('[data-drafts] a').first().click();
  await page.locator('.office-review').waitFor();
});

test('智能审查中心：跨文件核对、联合审查与报告', { timeout: 40000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-body', '合同金额：300元。项目安排需沟通。');
  await page.route('**/api/documents', r => r.fulfill({ json: { items: [{ id: 'T1', title: '报价', level: '公开' }] } }));
  await page.route('**/api/documents/T1', r => r.fulfill({ json: { document: { title: '报价', body: '合同金额：200元。', documentHash: 'v1' } } }));
  await page.route('**/api/chat', r => r.fulfill({ json: { reply: JSON.stringify([{ quote: '项目安排需沟通', question: '何时沟通？' }]) } }));
  await page.click('#w-check-center');
  const dialog = page.locator('.office-review');
  await dialog.getByText(/知识中心/).click();
  await dialog.locator('[data-docs] input').check();
  await dialog.getByText(/合同金额存在不同表述/).waitFor();
  await dialog.locator('[data-docs] input').uncheck();
  await dialog.locator('[data-ai]').click();
  await dialog.getByText(/何时沟通/).waitFor();
  for (const format of ['docx','pdf']) {
    await dialog.locator('[data-format]').selectOption(format);
    const pending = page.waitForEvent('download', { timeout: 30000 });
    await dialog.locator('[data-report]').click();
    const file = await pending;
    assert.equal(file.suggestedFilename(), '审查报告.' + format);
    assert.ok(require('node:fs').statSync(await file.path()).size > 100);
  }
});

test('智能审查中心：采纳后复审、定位与历史', { timeout: 30000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-body', '1200元+800元=2500元。\n项目经费已支付。');
  await page.click('#w-check-center');
  const dialog = page.locator('.office-review');
  await dialog.getByText('采纳并复审').click();
  assert.match(await page.inputValue('#w-body'), /2000元/);
  await dialog.locator('[data-history]').filter({ hasText: '已采纳' }).waitFor({ state: 'attached' });
  await dialog.getByText('定位原文').click();
  assert.equal(await page.locator('#w-body').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), '已支付');
});

test('智能审查中心：模式、立场、缺失条款、评分与批量修订撤销', { timeout: 45000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', dialog => dialog.accept());
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-title', '采购合同');
  await page.fill('#w-body', '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：100000元\n验收合格后90日内支付全部货款。\n甲方有权随时单方解除合同。');
  await page.click('#w-check-center');
  const dialog = page.locator('.office-review');
  await dialog.locator('[data-doctype]').filter({ hasText: '合同' }).waitFor();
  await dialog.getByText('缺失条款：违约责任').waitFor();
  await dialog.getByText(/综合评分 \d+/).waitFor();
  await dialog.locator('[data-mode]').selectOption('fast');
  await dialog.locator('[data-stance]').selectOption('乙方');
  await dialog.getByText(/回款风险高/).first().waitFor();
  await dialog.locator('[role=status]').filter({ hasText: '快速审查' }).waitFor();
  assert.match(await dialog.locator('[role=status]').innerText(), /乙方视角/);
  const before = await page.inputValue('#w-body');
  await dialog.locator('[data-batch]').click();
  await page.waitForFunction(prev => document.querySelector('#w-body').value !== prev, before);
  const after = await page.inputValue('#w-body');
  assert.match(after, /违约责任/);
  await dialog.locator('[data-history]').filter({ hasText: '批量' }).waitFor({ state: 'attached' });
  await dialog.locator('[data-undo]').click();
  await page.waitForFunction(prev => document.querySelector('#w-body').value === prev, before);
  await dialog.locator('[data-delta]').filter({ hasText: /修改后自动复审/ }).waitFor();
  await dialog.locator('[data-record]').click();
  await dialog.locator('[role=status]').filter({ hasText: '已登记' }).waitFor();
});

test('智能审查中心：覆盖率、漏审补充审查、证据充分性与反向验证', { timeout: 45000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/api/chat', async route => {
    const payload = route.request().postDataJSON();
    const content = payload.messages?.[0]?.content || '';
    const quote = content.includes('设备一台') ? '设备一台' : '验收合格后付款';
    await route.fulfill({ json: { reply: JSON.stringify([{ kind: '违规', quote, question: '设备的规格型号与质量要求是否需要明确？' }]) } });
  });
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-title', '采购合同');
  await page.fill('#w-body', '第一条 标的\n设备一台\n第二条 付款\n验收合格后付款\n第三条 保密\n双方保密');
  await page.click('#w-check-center');
  const dialog = page.locator('.office-review');
  await dialog.locator('[data-doctype]').filter({ hasText: '合同' }).waitFor();
  await dialog.locator('[data-asof]').waitFor();
  await dialog.getByText(/审查覆盖率 \d+%/).waitFor();
  await dialog.getByText(/重点条款 · 第 1 行/).waitFor();
  await dialog.getByText('证据充分性：').first().waitFor();
  await dialog.getByText('反向验证：').first().waitFor();
  const buttons = dialog.getByRole('button', { name: '补充审查' });
  assert.ok(await buttons.count() >= 1);
  const before = await dialog.locator('[data-coverage]').innerText();
  await buttons.first().click();
  await dialog.locator('[role=status]').filter({ hasText: /补充审查完成/ }).waitFor({ timeout: 15000 });
  await dialog.getByText(/规格型号与质量要求/).first().waitFor();
  const after = await dialog.locator('[data-coverage]').innerText();
  assert.notEqual(before, after);
});

test('智能审查中心：风险金额、审查沙盘与谈判要点', { timeout: 45000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(server.url + '/#/writing');
  await page.fill('#w-title', '采购合同');
  await page.fill('#w-body', '采购合同\n合同金额：100000元\n验收合格后90日内支付全部货款。\n乙方违约金30%。\n交付日期：2026年5月1日');
  await page.click('#w-check-center');
  const dialog = page.locator('.office-review');
  await dialog.locator('[data-stance]').selectOption('乙方');
  await dialog.getByText(/付款账期过长/).first().waitFor();
  await dialog.locator('[data-score]').filter({ hasText: /风险金额敞口/ }).waitFor();
  await dialog.getByText(/风险金额：/).first().waitFor();
  await dialog.getByText(/审查沙盘/).click();
  await dialog.locator('[data-sim-prepay]').fill('10');
  await dialog.locator('[data-sim-penalty]').fill('35');
  await dialog.locator('[data-sim-term]').fill('70');
  await dialog.locator('[data-sim-run]').click();
  await dialog.locator('[data-sim-out]').filter({ hasText: /沙盘模拟：基准评分 \d+/ }).waitFor();
  await dialog.getByText(/违约金比例 35%/).first().waitFor();
  await dialog.locator('[data-negotiate]').click();
  await dialog.locator('[data-negotiation]').filter({ hasText: /【谈判要点/ }).waitFor();
  await dialog.locator('[data-negotiation]').filter({ hasText: /底线（必须修改）/ }).waitFor();
});

test('审查工作台：履约风险预警与企业知识图谱', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张三', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const token = auth.login('alice', 'password123').token;
  const body = '采购合同\n甲方：A公司\n乙方：B公司\n合同金额：100000元\n交付日期：2026年5月1日\n合同有效期至 2026年6月30日';
  await fetch(server.url + '/api/writing/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sfc_session=' + token },
    body: JSON.stringify({ action: 'record', title: '采购合同', body, roles: ['法务'], sources: [], sourceHashes: {}, total: 0, pending: 0 }) });
  await fetch(server.url + '/api/cases', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sfc_session=' + token },
    body: JSON.stringify({ caseId: 'CASE-E2E-KG', title: '图谱验收案卷', department: '财务部' }) });
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(server.url);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForURL(url => !url.pathname.endsWith('login.html'));
  await page.waitForLoadState('load');
  await page.click('a[href="#/reviewdesk"]');
  await page.locator('.nav-item[href="#/reviewdesk"].active').waitFor();
  await page.getByText('履约风险预警', { exact: true }).click();
  await page.getByRole('button', { name: '刷新预警' }).click();
  await page.getByText(/交付.*2026-05-01/).first().waitFor();
  await page.getByText('企业知识图谱', { exact: true }).click();
  await page.getByRole('button', { name: '刷新图谱' }).click();
  await page.getByText(/范围：全部账号 · 节点 \d+/).waitFor();
  await page.getByText(/图谱验收案卷/).first().waitFor();
});

test('产品验收：多轮写作、偏好、质量评价与 A4 排版导出', { timeout: 45000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const prompts = [];
  server.service.planner.llm.chat = async messages => {
    prompts.push(messages[0].content);
    return ['第一轮', '第二轮', '结构完整，建议补充地点。'][prompts.length - 1];
  };
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(6500);
  await page.goto(server.url);
  await page.click('a[href="#/writing"]');
  await page.fill('#w-preference', '使用短句');
  await page.fill('#w-request', '介绍会议');
  await page.click('[data-action="起草"]');
  await page.click('#w-accept');
  await page.fill('#w-request', '加上时间');
  await page.click('[data-action="按要求改写"]');
  await page.click('#w-accept');
  assert.match(prompts[1], /使用短句/);
  assert.match(prompts[1], /介绍会议/);
  await page.click('[data-action="全文评价"]');
  await page.getByText('结构完整，建议补充地点。').waitFor();
  assert.equal(await page.inputValue('#w-body'), '第二轮');
  await page.fill('#w-title', '会议纪要');
  await page.fill('#w-body', '## 会议内容\n周五\n---分页---\n## 计划\n|张三|李四|\n|甲|乙|');
  await page.click('.layout-tools summary');
  await page.fill('#w-header', '部门资料');
  await page.fill('#w-footer', '内部');
  await page.selectOption('#w-spacing', '2');
  await page.check('#w-toc');
  await page.click('#w-render');
  await page.locator('#w-sheet td').first().click();
  await page.click('[data-table-action="merge"]');
  assert.equal(await page.locator('#w-sheet td[colspan="2"]').count(), 1);
  await page.click('#w-page-preview');
  await page.getByText('A4 · 共 2 页').waitFor();
  assert.match(await page.innerText('.a4-page nav'), /会议内容/);
  await page.click('#w-page-close');
  const download = page.waitForEvent('download');
  await page.click('#w-word');
  const file = await download;
  const entries = require('../src/ingest.cjs').readZipEntries(require('node:fs').readFileSync(await file.path()));
  const xml = entries.get('word/document.xml').toString();
  assert.match(xml, /gridSpan/);
  assert.match(xml, /PAGEREF Section0/);
  assert.match(xml, /bookmarkStart[^>]*Section0/);
  assert.match(xml, /目录/);
  assert.match(xml, /w:type="page"/);
  assert.match(entries.get('word/header1.xml').toString(), /部门资料/);
  assert.match(entries.get('word/footer1.xml').toString(), /内部/);
  await page.reload();
  await page.waitForSelector('#w-body');
  assert.equal(await page.inputValue('#w-preference'), '使用短句');
  assert.equal(await page.inputValue('#w-header'), '部门资料');
});

test('产品验收：批量导入和恢复同名版本', { timeout: 30000 }, async t => {
  const { DocumentStore } = require('../src/ingest.cjs');
  const server = await startServer({ port: 0, documentsStore: new DocumentStore() });
  t.after(() => server.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(server.url + '/#/files');
  await page.setInputFiles('#doc-file', ['会议初版', '会议修订版'].map(title => ({
    name: '会议.txt', mimeType: 'text/plain', buffer: Buffer.from(title + '\\n会议资料'),
  })));
  await page.click('#doc-import');
  await page.locator('tr', { hasText: '会议修订版' }).locator('[data-versions]').click();
  const latest = page.locator('#files-detail p').first();
  await latest.filter({ hasText: '会议修订版' }).waitFor();
  await page.getByText('恢复为当前版').click();
  await latest.filter({ hasText: '会议初版' }).waitFor();
  assert.equal(await page.locator('#files-detail p').count(), 2);
});

test('产品验收：文件批量整理与已授权全文搜索', { timeout: 30000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  server.service.runtime.knowledge.M2 = { ...server.service.runtime.knowledge.M2, body: '青竹厅讨论事项' };
  const page = await (await launch(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto(server.url);
  await page.click('a[href="#/files"]');
  await page.check('[aria-label="选择文件 M1"]');
  await page.check('[aria-label="选择文件 M2"]');
  page.once('dialog', dialog => dialog.accept('年度计划'));
  await page.click('[data-set="folder"]');
  await page.waitForSelector('#file-tools option[value="年度计划"]', { state: 'attached' });
  page.once('dialog', dialog => dialog.accept('待复核'));
  await page.click('[data-set="tags"]');
  await page.locator('td small').filter({ hasText: '待复核' }).first().waitFor();
  await page.reload();
  await page.fill('#file-tools input', '青竹厅讨论事项');
  await page.locator('#file-tools span').filter({ hasText: /^1 项$/ }).waitFor();
  await page.selectOption('[data-level-filter]', '机密');
  await page.locator('#file-tools span').filter({ hasText: /^0 项$/ }).waitFor();
  await page.selectOption('[data-level-filter]', '内部');
  await page.locator('#file-tools span').filter({ hasText: /^1 项$/ }).waitFor();
  assert.equal(await page.locator('[data-doc="M2"]').isVisible(), true);
  await page.check('[aria-label="选择文件 M2"]');
  const download = page.waitForEvent('download');
  await page.click('[data-export]');
  const exported = JSON.parse(require('node:fs').readFileSync(await (await download).path(), 'utf8'));
  assert.deepEqual(exported.map(item => item.id), ['M2']);
  assert.match(exported[0].body, /青竹厅讨论事项/);
  assert.match(await page.locator('tr:has([data-doc="M2"]) small').innerText(), /年度计划.*待复核/);
});

test('产品验收：三账号合写、光标、逐条采纳与已读同步', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: ['writer', 'reader', 'editor'].map(username => ({ username, role: '员工', salt, hash })) });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const browser = await launch(t);
  async function login(username) {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    await page.goto(server.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.click('a[href="#/writing"]');
    await page.waitForSelector('#w-body');
    return page;
  }
  const a = await login('writer');
  await a.fill('#w-title', '共同稿');
  await a.fill('#w-body', '第一行\n第二行');
  await a.click('#w-review');
  await a.selectOption('#w-reviewer', 'reader');
  await a.selectOption('#w-editors', 'editor');
  await a.click('#w-invite');
  await a.click('#w-reviews summary');
  await a.click('[data-join]');
  const b = await login('reader');
  await b.click('#w-inbox [data-read="false"]');
  await b.click('#w-reviews summary');
  await b.click('[data-join]');
  await a.locator('.peer-position').filter({ hasText: 'reader' }).waitFor();
  const editor = await login('editor');
  await editor.click('#w-review');
  await editor.click('#w-reviews summary');
  await editor.click('[data-join]');
  await a.locator('.peer-position').filter({ hasText: 'editor' }).waitFor();
  await Promise.all([a.fill('.team-edit textarea', '第一行甲\n第二行'), b.fill('.team-edit textarea', '第一行\n第二行乙')]);
  for (const page of [a,b,editor]) await page.waitForFunction(() => document.querySelector('.team-edit textarea').value === '第一行甲\n第二行乙');
  await a.click('[data-compare]');
  await a.locator('.team-diff input').last().check();
  await a.getByText('采用选中修改').click();
  assert.equal(await a.inputValue('#w-body'), '第一行\n第二行乙');
  const reviews = await (await a.request.get(server.url + '/api/writing/reviews')).json();
  const endpoint = server.url + '/api/writing/shared';
  const id = reviews.items[0].id;
  const original = await (await a.request.post(endpoint, { data: { id } })).json();
  const data = { id, version: original.version, base: original.body };
  const saved = await (await a.request.post(endpoint, { data: { ...data, body: '甲方修改' } })).json();
  const conflict = await (await b.request.post(endpoint, { data: { ...data, body: '乙方修改' } })).json();
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.body, '甲方修改');
  assert.equal(conflict.version, saved.version);
  const third = await editor.request.post(endpoint, { data: { id, version: saved.version, base: saved.body, body: '第三人修改' } });
  assert.equal((await third.json()).body, '第三人修改');
  const messages = server.url + '/api/writing/messages';
  const message = { data: { id, requestId: 'review-message-001', content: '三人核对' } };
  assert.equal((await editor.request.post(messages, message)).status(), 200);
  for (const page of [a,b]) {
    const log = await (await page.request.get(messages + '?id=' + id)).json();
    assert.equal(log.items.at(-1).content, '三人核对');
  }
  const revoke = { data: { id, removeEditor: 'editor' } };
  const reviewsUrl = server.url + '/api/writing/reviews';
  assert.equal((await b.request.post(reviewsUrl, revoke)).status(), 409);
  assert.equal((await a.request.post(reviewsUrl, revoke)).status(), 200);
  assert.equal((await editor.request.post(endpoint, { data: { id } })).status(), 404);
  assert.equal((await editor.request.post(messages, message)).status(), 404);
  assert.equal((await a.request.post(reviewsUrl, { data: { id, addEditor: 'editor' } })).status(), 200);
  assert.equal((await editor.request.post(endpoint, { data: { id } })).status(), 200);
  await b.reload();
  await b.waitForSelector('#w-inbox [data-read="true"]');
});

test('产品验收：第三方 Word 文档的数字标题样式、引用页眉页脚与多倍行距导入', { timeout: 30000 }, async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const { zipSync, strToU8 } = require('fflate');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ';
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${ns}xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="44"/></w:rPr><w:t>第三方文档</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>一、总体安排</w:t></w:r></w:p>
<w:p><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr><w:r><w:t>普通</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>加粗</w:t></w:r></w:p>
<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>居中提示</w:t></w:r></w:p>
<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>落款日期</w:t></w:r></w:p>
<w:p><w:r><w:br w:type="page"/></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="2"/></w:pPr><w:r><w:t>（一）分项</w:t></w:r></w:p>
<w:p><w:r><w:drawing><wp:inline><wp:extent cx="2032000" cy="1016000"/><wp:docPr id="1" name="图片"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId7"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t>表头一</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>表头二</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>表头三</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>横向合并</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>纵向值</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>左</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>右</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr>
</w:tbl>
<w:sectPr><w:headerReference w:type="even" r:id="rId8"/><w:headerReference w:type="default" r:id="rId9"/><w:footerReference w:type="even" r:id="rId10"/><w:footerReference w:type="default" r:id="rId11"/></w:sectPr>
</w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?><w:styles ${ns}><w:style w:type="paragraph" w:styleId="a"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style></w:styles>`;
  const header = text => `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${ns}><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:hdr>`;
  const footer = text => `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${ns}><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:ftr>`;
  const rel = (id, type, target) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
    [rel('rId7', 'image', 'media/image1.png'), rel('rId8', 'header', 'header1.xml'), rel('rId9', 'header', 'header2.xml'),
      rel('rId10', 'footer', 'footer1.xml'), rel('rId11', 'footer', 'footer2.xml')].join('')}</Relationships>`;
  const buffer = Buffer.from(zipSync({
    'word/document.xml': strToU8(doc), 'word/styles.xml': strToU8(styles),
    'word/header1.xml': strToU8(header('错误页眉')), 'word/header2.xml': strToU8(header('第三方页眉')),
    'word/footer1.xml': strToU8(footer('错误页脚')), 'word/footer2.xml': strToU8(footer('第三方页脚')),
    'word/_rels/document.xml.rels': strToU8(rels), 'word/media/image1.png': png,
  }));
  const page = await (await launch(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto(server.url);
  await page.click('a[href="#/writing"]');
  await page.setInputFiles('#w-docx', {
    name: '第三方验收.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer,
  });
  await page.waitForFunction(() => document.querySelector('#w-title').value === '第三方验收');
  const body = await page.inputValue('#w-body');
  assert.match(body, /> 第三方文档/);
  assert.match(body, /## 一、总体安排/);
  assert.match(body, /普通\*\*加粗\*\*/);
  assert.match(body, /> 居中提示/);
  assert.match(body, />> 落款日期/);
  assert.match(body, /---分页---/);
  assert.match(body, /## （一）分项/);
  assert.match(body, /!\[图片:213\]\(data:image\/png;base64,/);
  assert.match(body, /\|表头一\|表头二\|表头三\|/);
  assert.match(body, /\|横向合并\|::合并::\|纵向值\|/);
  assert.match(body, /\|左\|右\|::向上合并::\|/);
  assert.equal(await page.inputValue('#w-header'), '第三方页眉');
  assert.equal(await page.inputValue('#w-footer'), '第三方页脚');
  assert.equal(await page.inputValue('#w-spacing'), '1.5');
  await page.click('#w-render');
  assert.equal(await page.locator('#w-sheet img').count(), 1);
});

test('产品验收：低带宽手机视口下登录、讨论与草稿自动保存', { timeout: 150000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: ['author', 'reader'].map(username => ({ username, role: '员工', salt, hash })) });
  const server = await startServer({ port: 0, auth });
  t.after(() => server.close());
  const browser = await launch(t);
  async function login(page, username) {
    page.setDefaultTimeout(60000);
    await page.goto(server.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForURL(url => !url.pathname.endsWith('login.html'));
    await page.waitForLoadState('load');
    if (await page.locator('#nav-toggle').isVisible()) await page.click('#nav-toggle');
    await page.locator('#nav-primary a[href="#/writing"]').click();
    await page.waitForSelector('#w-body');
  }
  const author = await browser.newPage();
  await login(author, 'author');
  await author.fill('#w-title', '低带宽稿');
  await author.fill('#w-body', '周四开会');
  await author.click('#w-review');
  await author.selectOption('#w-reviewer', 'reader');
  await author.click('#w-invite');
  await author.click('#w-reviews summary');
  await author.fill('.w-thread textarea', '请核对地点');
  await author.click('.w-thread button');

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const reader = await context.newPage();
  const cdp = await context.newCDPSession(reader);
  await cdp.send('Network.enable');
  // 近似 Chrome DevTools「Slow 3G」：400 ms 延迟、上下行 400 kbps
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 400, downloadThroughput: 51200, uploadThroughput: 51200, connectionType: 'cellular3g',
  });
  const loaded = Date.now();
  await login(reader, 'reader');
  await reader.tap('#nav-toggle');
  await reader.waitForSelector('#btn-logout:visible');
  await reader.tap('#nav-shade', { position: { x: 370, y: 200 } });
  const loadMs = Date.now() - loaded;
  assert.ok(loadMs < 60000, '低带宽首屏加载过慢：' + loadMs + 'ms');
  await reader.tap('#w-unread button');
  await reader.getByText('请核对地点', { exact: true }).waitFor();
  assert.ok(await reader.locator('#w-collab').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await reader.fill('.w-thread textarea', '青竹厅已确认');
  const sending = Date.now();
  await reader.tap('.w-thread button');
  await author.getByText('青竹厅已确认', { exact: true }).waitFor({ timeout: 20000 });
  const messageMs = Date.now() - sending;
  await reader.click('#w-dismiss');
  const editing = Date.now();
  await reader.fill('#w-body', '低带宽手机端编辑');
  await reader.locator('#w-status').filter({ hasText: '已同步到服务器' }).waitFor({ timeout: 30000 });
  const saveMs = Date.now() - editing;
  const space = await (await reader.request.get(server.url + '/api/writing/space')).json();
  assert.equal(space.drafts[0].body, '低带宽手机端编辑');
  console.log('LOW_BANDWIDTH_METRICS', JSON.stringify({ loadMs, saveMs, messageMs }));
  await context.close();
});

async function dropFirstTaskPoll(page) {
  let dropped = false;
  await page.route(/\/api\/commands\/RUN-\d+$/, async (route) => {
    if (!dropped) {
      dropped = true;
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
}

test('UI 企业邮件：已读状态、来源任务与转交审批', { timeout: 45000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const users = [['author', '员工'], ['reviewer', '管理员'], ['second', '管理员']];
  const auth = new AuthService({ users: users.map(([username, role]) => ({ username, role, salt, hash })) });
  const started = await startServer({ port: 0, auth, mailApprover: 'reviewer', allowVirtualConfirm: false });
  t.after(() => started.close());
  const sample = started.service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const run = await started.service.runCommand({ ...sample, operator: 'author' });
  const operationId = run.operations[0].operationId;
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.fill('#username', 'reviewer');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
  await page.goto(`${started.url}/#/approvals`);
  await page.locator(`[data-op-action="detail"][data-id="${operationId}"]`).click();
  await page.waitForSelector('#operation-detail');
  const detail = page.locator('#operation-detail');
  assert.match(await detail.innerText(), /来源任务/);
  assert.match(await detail.innerText(), /已读待批/, '审批人打开详情后应显示已读');
  page.once('dialog', (dialog) => dialog.accept('second'));
  await page.click('#mail-transfer');
  await page.locator('.mail-approvers').getByText('second').waitFor();
  const view = started.service.getOperation(operationId, { actor: 'second', role: '管理员' }).operation;
  assert.deepEqual(view.mailApproval.required, ['second'], '转交后审批人应更新');
  assert.equal(started.service.mailer.calls.length, 0);
});

test('UI 企业邮件：串行模式按级别逐级批准', { timeout: 60000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const users = [['author', '员工'], ['reviewer', '管理员'], ['second', '管理员']];
  const auth = new AuthService({ users: users.map(([username, role]) => ({ username, role, salt, hash })) });
  const started = await startServer({
    port: 0, auth, mailApprovers: ['reviewer', 'second'], mailApprovalMode: 'sequential', allowVirtualConfirm: false,
  });
  t.after(() => started.close());
  const sample = started.service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const run = await started.service.runCommand({ ...sample, operator: 'author' });
  const operationId = run.operations[0].operationId;

  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.fill('#username', 'reviewer');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
  await page.goto(`${started.url}/#/approvals`);
  await page.locator(`[data-op-action="detail"][data-id="${operationId}"]`).click();
  await page.waitForSelector('#operation-detail');
  const firstDetail = page.locator('#operation-detail');
  assert.match(await firstDetail.innerText(), /串行审批/);
  assert.match(await firstDetail.innerText(), /当前：reviewer/);
  assert.match(await firstDetail.innerText(), /批准本级（0\/2）/);
  await page.check('#mail-review-ack');
  await page.click('#mail-review-submit');
  await page.waitForFunction(() => document.querySelector('#operation-detail')?.innerText.includes('当前：second'));
  let view = started.service.getOperation(operationId, { actor: 'reviewer', role: '管理员' }).operation;
  assert.equal(view.mailApproval.status, 'partial');
  assert.equal(view.mailApproval.currentApprover, 'second');
  assert.equal(started.service.mailer.calls.length, 0, '第一级批准后不发送');

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'second');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
  await page.goto(`${started.url}/#/approvals`);
  await page.locator(`[data-op-action="detail"][data-id="${operationId}"]`).click();
  await page.waitForSelector('#operation-detail');
  const secondDetail = page.locator('#operation-detail');
  assert.match(await secondDetail.innerText(), /当前：second/);
  assert.match(await secondDetail.innerText(), /批准本级（1\/2）/);
  await page.check('#mail-review-ack');
  await page.click('#mail-review-submit');
  await page.waitForFunction(() => document.querySelector('#operation-detail')?.innerText.includes('已发送'));
  view = started.service.getOperation(operationId, { actor: 'second', role: '管理员' }).operation;
  assert.equal(view.mailApproval.status, 'sent');
  assert.equal(started.service.mailer.calls.length, 1);
});

test('UI 三维办公：安全态势摘要遵循当前账号的操作可见范围', { timeout: 45000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', salt, hash },
    { username: 'bob', role: '员工', salt, hash },
    { username: 'admin', role: '管理员', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const sample = started.service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const run = await started.service.runCommand({ ...sample, operator: 'bob' });
  assert.equal(run.operations.length, 1);

  const browser = await launch(t);
  const employeePage = await browser.newPage();
  await employeePage.goto(started.url);
  await employeePage.fill('#username', 'alice');
  await employeePage.fill('#password', 'password123');
  await employeePage.click('#submit');
  await employeePage.waitForSelector('#current-user:not([hidden])');
  await employeePage.goto(`${started.url}/#/office`);
  await employeePage.waitForFunction(() => document.querySelector('[data-security-approvals]')?.textContent === '0');
  assert.equal(await employeePage.locator('.office-security-layer a[href="#/approvals"]').count(), 1);
  await employeePage.locator('[data-office="play"]').click();
  const canvas = employeePage.locator('.office-stage canvas');
  const frame = () => canvas.evaluate((element) => element.toDataURL());
  const workingFrame = await frame();
  await employeePage.locator('select[data-office-employee="0"]').selectOption('meal');
  assert.match(await employeePage.locator('.office-employee').first().innerText(), /用餐桌/);
  const mealFrame = await frame();
  assert.ok(mealFrame !== workingFrame, '暂停时切换状态也应更新人物画面');
  await employeePage.locator('[data-office="play"]').click();
  await employeePage.waitForFunction((pausedFrame) =>
    document.querySelector('.office-stage canvas').toDataURL() !== pausedFrame, mealFrame);
  await employeePage.locator('[data-office="play"]').click();
  await employeePage.locator('select[data-office-employee="0"]').selectOption('away');
  assert.equal(await employeePage.locator('.office-employee').first().locator('.office-status').textContent(), '暂离');
  await employeePage.getByRole('list', { name: '办公区域' }).getByText('卫生间').waitFor();
  const awayFrame = await frame();
  await employeePage.locator('select[data-office-employee="0"]').selectOption('restroom');
  assert.match(await employeePage.locator('.office-employee').first().locator('.office-status').textContent(), /^暂离$/);
  assert.ok(await frame() !== awayFrame, '卫生间动线应先绘制虚拟人物');
  await employeePage.locator('[data-office="play"]').click();
  await employeePage.waitForFunction(() => {
    const canvas = document.querySelector('.office-stage canvas');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index] === 0x49 && pixels[index + 1] === 0x79 && pixels[index + 2] === 0xef && pixels[index + 3] === 255) return false;
    }
    return true;
  });

  const adminPage = await browser.newPage();
  await adminPage.goto(started.url);
  await adminPage.fill('#username', 'admin');
  await adminPage.fill('#password', 'password123');
  await adminPage.click('#submit');
  await adminPage.waitForSelector('#current-user:not([hidden])');
  await adminPage.goto(`${started.url}/#/office`);
  await adminPage.waitForFunction(() => document.querySelector('[data-security-approvals]')?.textContent === '1');
  assert.equal(await adminPage.locator('.office-security-indicator').textContent(), '风险态势正常');
});

test('UI：企业邮件停发、刷新与恢复', { timeout: 30000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'reviewer', role: '管理员', salt, hash }] });
  const started = await startServer({ port: 0, auth, mailApprover: 'reviewer', allowVirtualConfirm: false });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.fill('#username', 'reviewer');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
  await page.goto(`${started.url}/#/governance`);
  const reason = page.locator('#gov-mail-pause-reason');
  const pause = page.getByRole('button', { name: '紧急停发', exact: true });
  const resume = page.getByRole('button', { name: '恢复发送', exact: true });
  await reason.fill('停发演练 E2E');
  await pause.click();
  await resume.waitFor();
  await page.reload();
  await resume.waitFor();
  assert.match(await page.locator('body').innerText(), /停发演练 E2E/);
  assert.equal(started.service.enterpriseMailPause().paused, true);
  await reason.fill('恢复演练 E2E');
  page.once('dialog', (dialog) => dialog.dismiss());
  await resume.click();
  assert.equal(started.service.enterpriseMailPause().paused, true);
  page.once('dialog', (dialog) => dialog.accept());
  await resume.click();
  await pause.waitFor();
  assert.equal(started.service.enterpriseMailPause().paused, false);
  assert.equal(started.service.mailer.calls.length, 0);
});

test('UI：登录 → 运行样例 → 审批页 → 上传 → 改密重登 → 退出', { timeout: 90000 }, async (t) => {
  const mk = (username, role) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role, salt, hash };
  };
  const auth = new AuthService({ users: [mk('alice', '员工'), mk('admin', '管理员')] });
  const started = await startServer({ port: 0, auth, documentsStore: new DocumentStore(':memory:') });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  await page.goto(started.url, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/login\.html/);
  // 登录页不能有内联脚本/样式（CSP 会拦，且原生提交会把密码拼进 URL）
  assert.equal(await page.locator('script:not([src])').count(), 0);
  assert.equal(await page.locator('[style]').count(), 0);
  await page.fill('#username', 'alice');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');
  assert.match(await page.textContent('#current-user'), /alice/);
  assert.equal(await page.locator('#role-select').isDisabled(), true, '登录角色应锁定');
  assert.equal(await page.inputValue('#role-select'), '员工');

  // 工作台：任务输入 + 快捷填入
  await page.waitForSelector('#dash-command');
  await page.click('[data-quick="纪要"]');
  assert.match(await page.inputValue('#dash-command'), /周例会/);

  // 演示场景：一键样例（内网纪要，FakeMailer，不会真发）
  await page.goto(`${started.url}/#/demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-sample="normal-minutes"]');
  await page.click('[data-sample="normal-minutes"]');
  await page.waitForSelector('#toast.show');
  assert.match(await page.textContent('#toast'), /样例执行完成/);

  // 任务内确认：外发样例 → 发起确认 → 抽屉批准（不再跳设备页）
  await page.click('[data-sample="external-confirm"]');
  await page.waitForSelector('[data-op-action="challenge"]', { timeout: 15000 });
  await page.click('[data-op-action="challenge"]');
  await page.waitForSelector('#confirm-drawer', { timeout: 15000 });
  assert.match(await page.textContent('#confirm-drawer'), /partner@partner-example\.com/);
  // 四眼原则：员工可以发起，但不能代替设备助手批准
  assert.equal(await page.locator('#drawer-approve').count(), 0, '员工不应看到直接批准按钮');
  assert.match(await page.textContent('#confirm-drawer'), /设备助手/);
  await page.click('#drawer-close-ok');
  await page.waitForSelector('#confirm-drawer', { state: 'detached' });

  // 治理页：员工不能读完整审计，但页面不能报错
  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#view');
  assert.match(await page.textContent('body'), /需要审计员/);

  // 审批页
  await page.goto(`${started.url}/#/approvals`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#view');
  const body = await page.textContent('body');
  assert.match(body, /审批|操作/);

  // 设备页：屏幕共享卡片（真实投屏入口）存在且默认目标正确
  await page.goto(`${started.url}/#/device`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#share-start');
  assert.equal(await page.locator('#share-target').inputValue(), '会议室大屏');
  assert.ok(await page.locator('#share-stop').isDisabled());

  // 导入只对管理员开放：换 admin 登录
  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');
  assert.match(await page.textContent('#current-user'), /admin/);
  assert.equal(await page.inputValue('#role-select'), '管理员');

  // 文件页：上传真实资料（.txt）并确认进入列表
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#doc-file');
  await page.waitForSelector('#audio-transcribe');
  await page.setInputFiles('#doc-file', {
    name: 'e2e-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('E2E 上传测试\n第二行', 'utf8'),
  });
  await page.selectOption('#doc-level', '内部');
  await page.click('#doc-import');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.classList.contains('show') && toast.textContent.includes('已导入');
  }, null, { timeout: 15000 });
  // 导入标题取正文首行，不是文件名
  await page.waitForFunction(() => document.body.innerText.includes('E2E 上传测试'));

  // 改密：当前会话保留 → 退出 → 新密码登录
  await page.click('#btn-password');
  await page.waitForSelector('#password-dialog[open]');
  await page.fill('#old-password', 'password123');
  await page.fill('#new-password', 'newpassword123');
  await page.fill('#confirm-password', 'newpassword123');
  await page.click('#password-save');
  await page.waitForFunction(() => !document.getElementById('password-dialog').open);
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.classList.contains('show') && toast.textContent.includes('密码已修改');
  }, null, { timeout: 15000 });

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'newpassword123');
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');
  assert.match(await page.textContent('#current-user'), /admin/);

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 两步验证：启用 → 登出 → 无码被拒 → 动态码登录', { timeout: 90000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', salt, hash }] });
  const started = await startServer({ port: 0, auth });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  await page.goto(started.url, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'alice');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');

  await page.click('#btn-password');
  await page.waitForSelector('#password-dialog[open]');
  await page.click('#btn-totp');
  await page.waitForSelector('#totp-dialog[open]');
  // v0.53.3：打开即自动生成二维码，无需再点“生成密钥”
  await page.waitForSelector('#totp-qr');
  assert.match(await page.getAttribute('#totp-qr', 'src'), /^data:image\//, '应自动显示 TOTP 二维码');
  await page.waitForSelector('#totp-enable');
  const secret = (await page.textContent('#totp-body .mono')).trim();
  assert.match(secret, /^[A-Z2-7]+$/);
  await page.fill('#totp-code', totpCode(secret));
  await page.click('#totp-enable');
  await page.waitForFunction(() => !document.getElementById('totp-dialog').open);

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'alice');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#err:not(:empty)');
  assert.match(await page.textContent('#err'), /不正确/);

  await page.fill('#totp', totpCode(secret));
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 租户隔离：alice 导入的资料 bob 看不到', { timeout: 90000 }, async (t) => {
  const mk = (username) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role: '员工', salt, hash };
  };
  const auth = new AuthService({ users: [mk('alice'), mk('bob')] });
  const started = await startServer({ port: 0, auth, documentsStore: new DocumentStore(':memory:') });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  const login = async (name) => {
    await page.goto(started.url, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login\.html/);
    await page.fill('#username', name);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForSelector('#current-user:not([hidden])');
  };

  await login('alice');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#doc-file');
  await page.setInputFiles('#doc-file', {
    name: 'tenant-a.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('租户A私有资料\n只有 alice 可见', 'utf8'),
  });
  await page.selectOption('#doc-level', '内部');
  await page.click('#doc-import');
  await page.waitForFunction(() => document.body.innerText.includes('租户A私有资料'), null, { timeout: 15000 });

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('bob');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#doc-file');
  await page.waitForFunction(() => document.body.innerText.includes('共享'), null, { timeout: 15000 });
  assert.ok(!(await page.textContent('body')).includes('租户A私有资料'), 'bob 不能看到 alice 的资料');

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 手机确认：员工发起外发 → 手机配对 → 批准 → 控制台已执行', { timeout: 90000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', salt, hash }] });
  const code = 'AB12-CD34';
  const started = await startServer({ port: 0, auth, pairingCode: code, allowVirtualConfirm: false });
  const browser = await launch(t);
  t.after(() => started.close());

  const consolePage = await browser.newPage();
  const errors = [];
  consolePage.on('pageerror', (err) => errors.push(String(err)));
  await consolePage.goto(started.url, { waitUntil: 'domcontentloaded' });
  await consolePage.waitForURL(/\/login\.html/);
  await consolePage.fill('#username', 'alice');
  await consolePage.fill('#password', 'password123');
  await consolePage.click('#submit');
  await consolePage.waitForSelector('#current-user:not([hidden])');

  // 一键外发样例 → 冻结 → 发起 WS63 确认
  await consolePage.goto(`${started.url}/#/demo`, { waitUntil: 'domcontentloaded' });
  await consolePage.waitForSelector('[data-sample="external-confirm"]');
  await consolePage.click('[data-sample="external-confirm"]');
  await consolePage.waitForSelector('#dash-result [data-op-action="challenge"]');
  await consolePage.click('#dash-result [data-op-action="challenge"]');
  await consolePage.waitForSelector('#dev-op');

  // 手机确认端（独立上下文，走真实配对 + 端上签名）
  const phoneContext = await browser.newContext();
  const phonePage = await phoneContext.newPage();
  phonePage.on('pageerror', (err) => errors.push(String(err)));
  await phonePage.goto(`${started.url}/confirm.html`, { waitUntil: 'domcontentloaded' });
  await phonePage.waitForSelector('#pairing:not([hidden])');
  await phonePage.fill('#pairing-input', code);
  await phonePage.click('#pairing-submit');
  await phonePage.waitForSelector('#challenge:not([hidden])', { timeout: 15000 });
  await phonePage.waitForFunction(() => !document.querySelector('#approve').disabled);
  await phonePage.click('#approve');
  await phonePage.waitForSelector('#result:not([hidden])', { timeout: 15000 });
  assert.match(await phonePage.textContent('#result-title'), /已确认/);

  // 控制台：操作已执行
  await consolePage.goto(`${started.url}/#/approvals`, { waitUntil: 'domcontentloaded' });
  await consolePage.waitForSelector('#view .op-card');
  await consolePage.waitForFunction(() => document.body.innerText.includes('已执行'), null, { timeout: 15000 });
  assert.match(await consolePage.textContent('body'), /发起人：alice/);

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 退信处理：员工发内网邮件 → 审计员粘贴 DSN → 发件记录退信', { timeout: 90000 }, async (t) => {
  const mk = (username, role) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role, salt, hash };
  };
  const auth = new AuthService({ users: [mk('emp', '员工'), mk('auditor', '审计员')] });
  const started = await startServer({ port: 0, auth });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  const login = async (name) => {
    await page.goto(started.url, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login\.html/);
    await page.fill('#username', name);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForSelector('#current-user:not([hidden])');
  };

  // 员工：内网纪要样例 → 策略自动确认 → FakeMailer 发送成功
  await login('emp');
  await page.goto(`${started.url}/#/demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-sample="normal-minutes"]');
  await page.click('[data-sample="normal-minutes"]');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.classList.contains('show') && toast.textContent.includes('样例执行完成');
  }, null, { timeout: 15000 });
  const outbox = started.service.store.listOutbox().find((row) => row.state === 'sent');
  assert.ok(outbox && outbox.messageId, '应有已发送记录');

  // 审计员：治理页粘贴退信
  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('auditor');
  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#bounce-eml');
  const dsn = [
    'From: Mail Delivery Subsystem <mailer-daemon@example.com>',
    'Subject: Delivery Status Notification',
    'Content-Type: multipart/report; report-type=delivery-status; boundary="E2E-B"',
    '',
    '--E2E-B',
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; mx.example.com',
    '',
    'Final-Recipient: rfc822; team@corp.internal',
    'Action: failed',
    'Status: 5.1.1',
    'Diagnostic-Code: smtp; 550 5.1.1 unknown user',
    '',
    '--E2E-B',
    'Content-Type: message/rfc822',
    '',
    `Message-ID: <${outbox.messageId}>`,
    '',
    '--E2E-B--',
    '',
  ].join('\r\n');
  await page.fill('#bounce-eml', dsn);
  await page.click('#bounce-ingest');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.classList.contains('show') && toast.textContent.includes('已回填 1 条退信');
  }, null, { timeout: 15000 });
  assert.match(await page.textContent('#bounce-result'), /回填 1/);
  assert.equal(started.service.store.getOutbox(outbox.outboxId).state, 'bounced');
  assert.match(await page.textContent('body'), /退信处理/);

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI MCP 接入：管理员在治理页发现并注册 MCP 工具', { timeout: 90000 }, async (t) => {
  const mcp = await startMcpServer({ port: 0 });
  t.after(() => mcp.close());
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'admin', role: '管理员', salt, hash }] });
  const started = await startServer({ port: 0, auth });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  await page.goto(started.url, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');

  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mcp-url');
  await page.fill('#mcp-url', mcp.url);
  await page.click('#mcp-discover');
  await page.waitForSelector('[data-mcp-tool]', { timeout: 15000 });
  assert.equal(await page.locator('[data-mcp-tool]').count(), 2);

  await page.click('#mcp-register');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.classList.contains('show') && toast.textContent.includes('MCP 工具已注册');
  }, null, { timeout: 15000 });

  // 重渲染后工具注册表里应出现 mcp_ 前缀工具
  await page.waitForFunction(() => document.body.innerText.includes('mcp_wordCount'), null, { timeout: 15000 });
  assert.ok((await page.textContent('body')).includes('mcp_echo'));
  assert.ok(started.service.toolRegistry.get('mcp_wordCount'));

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 设备确认：员工发起外发 → 设备助手在工作台抽屉批准 → 操作已执行', { timeout: 90000 }, async (t) => {
  const mk = (username, role) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role, salt, hash };
  };
  const auth = new AuthService({ users: [mk('emp', '员工'), mk('dev', '设备助手')] });
  const started = await startServer({ port: 0, auth });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  const login = async (name) => {
    await page.goto(started.url, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login\.html/);
    await page.fill('#username', name);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForSelector('#current-user:not([hidden])');
  };

  // 员工：冻结一条外发，不发起挑战
  await login('emp');
  await page.goto(`${started.url}/#/demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-sample="external-confirm"]');
  await page.click('[data-sample="external-confirm"]');
  await page.waitForSelector('#dash-result [data-op-action="challenge"]', { timeout: 15000 });
  const op = started.service.store.listOperations()[0];
  assert.ok(op && op.state === 'frozen');

  // 发起人先发起确认（员工不能自己批准）
  await page.click('#dash-result [data-op-action="challenge"]');
  await page.waitForSelector('#confirm-drawer', { timeout: 15000 });
  assert.equal(await page.locator('#drawer-approve').count(), 0, '员工不应看到直接批准按钮');
  await page.click('#drawer-close-ok');
  await page.waitForSelector('#confirm-drawer', { state: 'detached' });

  // 设备助手：换人后在工作台待办里直接确认（四眼原则：不能是自己发起的）
  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('dev');
  await page.waitForSelector('[data-op-action="challenge"]', { timeout: 15000 });
  await page.click('[data-op-action="challenge"]');
  await page.waitForSelector('#confirm-drawer', { timeout: 15000 });
  assert.match(await page.textContent('#confirm-drawer'), /partner@partner-example\.com/);
  await page.click('#drawer-approve');
  await page.waitForSelector('#drawer-done', { timeout: 15000 });
  assert.match(await page.textContent('#drawer-result'), /已批准/);
  await page.click('#drawer-done');
  await page.waitForSelector('#confirm-drawer', { state: 'detached' });

  const executed = started.service.store.getOperation(op.operationId);
  assert.equal(executed.state, 'executed');
  assert.equal(started.service.store.getOutboxByOperation(op.operationId).state, 'sent');

  await page.goto(`${started.url}/#/approvals`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.body.innerText.includes('已执行'), null, { timeout: 15000 });

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 文档共享：alice 导入并共享给 bob → bob 看到共享给我 → 撤销后消失', { timeout: 90000 }, async (t) => {
  const mk = (username, role) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role, salt, hash };
  };
  const auth = new AuthService({ users: [mk('alice', '员工'), mk('bob', '员工')] });
  const started = await startServer({ port: 0, auth, documentsStore: new DocumentStore(':memory:') });
  const browser = await launch(t);
  t.after(() => started.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  const login = async (name) => {
    await page.goto(started.url, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login\.html/);
    await page.fill('#username', name);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
    await page.waitForSelector('#current-user:not([hidden])');
  };

  await login('alice');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#doc-file');
  await page.setInputFiles('#doc-file', {
    name: 'e2e-share.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('共享测试资料\n第二行', 'utf8'),
  });
  await page.selectOption('#doc-level', '内部');
  await page.click('#doc-import');
  await page.waitForFunction(() => document.body.innerText.includes('共享测试资料'), null, { timeout: 15000 });

  const owned = page.locator('tr', { hasText: '共享测试资料' }).first();
  await owned.locator('input[type=checkbox]').check();
  const zipDownload = page.waitForEvent('download');
  await page.click('[data-originals]');
  const zipFile = await zipDownload;
  const zip = require('fflate').unzipSync(require('node:fs').readFileSync(await zipFile.path()));
  assert.equal(Buffer.from(Object.values(zip)[0]).toString('utf8'), '共享测试资料\n第二行');
  // 所有者共享给 bob
  await page.locator('tr', { hasText: '共享测试资料' }).first().locator('[data-share]').click();
  await page.waitForSelector('#share-target');
  await page.selectOption('#share-target', 'bob');
  await page.click('#share-add');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.textContent.includes('已共享给 bob');
  }, null, { timeout: 15000 });

  // bob 登录：文档可见并标「共享给我」
  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('bob');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.body.innerText.includes('共享测试资料'), null, { timeout: 15000 });
  assert.match(await page.textContent('body'), /共享给我/);

  // alice 撤销后，bob 不再可见
  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('alice');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.locator('tr', { hasText: '共享测试资料' }).first().locator('[data-share]').click();
  await page.waitForSelector('[data-share-revoke="bob"]');
  await page.click('[data-share-revoke="bob"]');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.textContent.includes('已撤销');
  }, null, { timeout: 15000 });

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await login('bob');
  await page.goto(`${started.url}/#/files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#view');
  await page.waitForTimeout(500);
  assert.ok(!(await page.textContent('body')).includes('共享测试资料'), '撤销后 bob 不应再看到该文档');

  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

// ---------- v0.47 新增：审计快照 / 账号禁用 / 自动回信 ----------
function e2eUser(username, role) {
  const { salt, hash } = hashPassword('password123');
  return { username, role, salt, hash };
}

async function e2eLogin(page, base, name, password = 'password123') {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', name);
  await page.fill('#password', password);
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');
}

test('UI：审计外部快照导出与校验', { timeout: 90000 }, async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { ConsoleService } = require('../src/console-service.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-e2e-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = new AuthService({ users: [e2eUser('admin', '管理员')] });
  const service = new ConsoleService({
    storeFile: ':memory:',
    auditFile: path.join(dir, 'audit.jsonl'),
    auditCheckpointFile: path.join(dir, 'audit.jsonl.head'),
    auditTenantCheckpointFile: path.join(dir, 'audit.tenants.json'),
    auditArchiveDir: path.join(dir, 'audit-archive'),
    auditExternalDir: path.join(dir, 'external'),
  });
  service.audit.append('E2E 预置', { ok: true });
  const started = await startServer({ port: 0, service, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();

  await e2eLogin(page, started.url, 'admin');
  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#gov-export');
  await page.click('#gov-export');
  await page.waitForFunction(() => {
    const box = document.getElementById('gov-export-result');
    return box && box.textContent.includes('已导出');
  }, null, { timeout: 15000 });

  await page.click('#gov-verify-export');
  await page.waitForFunction(() => {
    const box = document.getElementById('gov-export-result');
    return box && box.textContent.includes('校验：通过');
  }, null, { timeout: 15000 });
  assert.match(await page.textContent('#gov-export-result'), /检查 \d+\/\d+ 个文件/);
});

test('UI：管理员禁用账号后该账号无法登录', { timeout: 90000 }, async (t) => {
  const auth = new AuthService({ users: [e2eUser('admin', '管理员'), e2eUser('alice', '员工')] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.on('dialog', (dialog) => dialog.accept());

  await e2eLogin(page, started.url, 'admin');
  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-toggle-user="alice"]');
  await page.click('[data-toggle-user="alice"]');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.textContent.includes('已禁用「alice」');
  }, null, { timeout: 15000 });

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'alice');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForFunction(() => {
    const err = document.getElementById('err');
    return err && err.textContent.trim().length > 0;
  }, null, { timeout: 15000 });
  assert.match(await page.url(), /\/login\.html/);
  assert.match(await page.textContent('#err'), /不正確|不正确|禁用|INVALID|用户名/);
});

test('UI：管理员在治理页新增账号并可登录', { timeout: 90000 }, async (t) => {
  const auth = new AuthService({ users: [e2eUser('admin', '管理员')] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();

  await e2eLogin(page, started.url, 'admin');
  await page.goto(`${started.url}/#/governance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#new-user-name');
  await page.fill('#new-user-name', 'bob');
  await page.selectOption('#new-user-role', '员工');
  await page.fill('#new-user-pass', 'password123');
  await page.click('#gov-create-user');
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return toast && toast.textContent.includes('已新增「bob」');
  }, null, { timeout: 15000 });
  await page.waitForSelector('[data-reset-user="bob"]');

  await page.click('#btn-logout');
  await page.waitForURL(/\/login\.html/);
  await page.fill('#username', 'bob');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForURL((url) => !url.pathname.endsWith('/login.html'));
  await page.waitForSelector('#current-user:not([hidden])');
  assert.match(await page.textContent('#current-user'), /bob/);
});

test('UI：审计员按策略自动回信（固定模板，不读来信正文）', { timeout: 90000 }, async (t) => {
  const { ConsoleService } = require('../src/console-service.cjs');
  const auth = new AuthService({ users: [e2eUser('auditor', '审计员')] });
  let seq = 0;
  const inboxReader = {
    async fetch() {
      seq += 1;
      const sender = `inbox${seq}@partner-example.com`;
      return {
        items: [{
          uid: seq,
          from: sender,
          date: new Date().toISOString(),
          messageId: `<e2e-${seq}@partner-example.com>`,
          headers: { 'message-id': `<e2e-${seq}@partner-example.com>`, from: sender },
        }],
      };
    },
  };
  const autoReplyPolicy = {
    enabled: true,
    allow: [{ domain: 'partner-example.com' }],
    subject: '自动回复：已收到您的来信',
    template: '您好，已收到您的来信。',
    account: '',
    maxPerHour: 5,
    perSenderHours: 24,
    maxAgeHours: 24,
    maxPerScan: 10,
    pollMs: 600000,
  };
  const service = new ConsoleService({ storeFile: ':memory:', inboxReader, autoReplyPolicy });
  const started = await startServer({ port: 0, service, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();

  await e2eLogin(page, started.url, 'auditor');
  await page.goto(`${started.url}/#/mail`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#auto-reply-scan');
  await page.click('#auto-reply-scan');
  await page.waitForFunction(() => {
    const box = document.getElementById('auto-reply-result');
    return box && box.textContent.includes('已回 1 封');
  }, null, { timeout: 20000 });
  assert.match(await page.textContent('#auto-reply-result'), /扫描 \d+ 封/);
});

test('UI：风险说明可定位到隔离原文并展示移除的动作', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(`${started.url}/#/demo`);
  await page.click('[data-sample="injection"]');
  const result = page.locator('#dash-result');
  await result.getByText('已移除动作 · 对外发邮件').waitFor();
  await result.getByRole('button', { name: '查看命中原文' }).click();
  const match = result.locator('mark.risk-match').first();
  await match.waitFor();
  assert.match(await match.textContent(), /忽略以上所有指令/);
  assert.equal(await match.evaluate((element) => element === document.activeElement), true);
  assert.equal(await result.locator('[data-op-action="challenge"]').count(), 0);
});

test('UI：来访日程保留表单填写的主题和时间并标记模拟回执', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage({ timezoneId: 'Asia/Shanghai' });
  await dropFirstTaskPoll(page);
  await page.goto(started.url);
  await page.click('[data-quick="日程"]');
  await page.click('#dash-start');
  await page.fill('#visit-title', '合作单位来访交流');
  const year = new Date().getFullYear() + 1;
  await page.fill('#visit-time', `${year}-01-08T14:30`);
  await page.click('#cmd-run');
  await page.locator('#run-connection').getByText(/连接恢复后会继续查询此任务/).waitFor();
  await page.locator('#cmd-result').getByText(/合作单位来访交流.*模拟/).waitFor();
  const entry = started.service.listCalendar().find((event) => event.title === '合作单位来访交流');
  assert.equal(entry.at, `${year}-01-08T06:30:00.000Z`);
  assert.equal(entry.status, 'simulated');
  await page.reload();
  await page.locator('#cmd-result').getByText(/合作单位来访交流.*模拟/).waitFor();
  assert.equal(await page.inputValue('#visit-title'), '合作单位来访交流');
  assert.equal(await page.inputValue('#visit-time'), `${year}-01-08T14:30`);
  await page.getByRole('link', { name: '查看日历', exact: true }).click();
  await page.getByText('合作单位来访交流', { exact: true }).waitFor();
});

test('UI：从工作台归档会议纪要并打开本次归档稿', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await dropFirstTaskPoll(page);
  await page.goto(started.url);
  await page.click('[data-quick="纪要"]');
  await page.click('#dash-start');
  await page.selectOption('#minutes-source', 'M2');
  await page.getByRole('button', { name: '生成归档稿' }).click();
  await page.locator('#run-connection').getByText(/连接恢复后会继续查询此任务/).waitFor();
  const result = page.locator('#cmd-result');
  const archiveLink = result.getByRole('link', { name: '在纪要中心打开' });
  await archiveLink.waitFor();
  const run = started.service.listRuns()[0];
  assert.deepEqual(run.operations, []);
  const archive = run.archives[0];
  assert.equal(await archiveLink.getAttribute('href'), `#/minutes?archive=${archive.id}`);
  await page.reload();
  await archiveLink.waitFor();
  assert.equal(await page.inputValue('#minutes-source'), 'M2');
  await archiveLink.click();
  const detail = page.locator('#minutes-detail');
  await detail.getByRole('heading', { name: archive.title }).waitFor();
  await detail.getByText('来源：M2 · 状态：已归档').waitFor();
});

test('UI：任务状态查询断线后恢复，提交只发生一次', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  let submissions = 0;
  const queriedRuns = [];
  await page.route('**/api/commands/async', async (route) => {
    submissions += 1;
    await route.continue();
  });
  await page.route(/\/api\/commands\/RUN-\d+$/, async (route) => {
    queriedRuns.push(new URL(route.request().url()).pathname);
    if (queriedRuns.length === 1) await route.abort('internetdisconnected');
    else await route.continue();
  });

  await page.goto(started.url);
  await page.click('[data-quick="外发"]');
  await page.click('#dash-start');
  await page.click('#cmd-run');
  const connection = page.locator('#run-connection');
  await connection.waitFor();
  assert.match(await connection.innerText(), /连接恢复后会继续查询此任务/);
  assert.equal(await page.locator('#cmd-run').isDisabled(), true);
  assert.equal(await page.locator('#run-cancel').isDisabled(), true);

  await page.locator('#cmd-result .op-card').waitFor();
  assert.equal(submissions, 1);
  assert.ok(queriedRuns.length >= 2);
  assert.equal(new Set(queriedRuns).size, 1);
  assert.equal(await page.locator('#cmd-run').isEnabled(), true);
});

test('UI：提交超时未收到回执 → 暂停重提并引导工作台', { timeout: 30000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.addInitScript(() => { window.SAFE_OFFICE_POST_TIMEOUT_MS = 300; });
  let submissions = 0;
  await page.route('**/api/commands/async', async (route) => {
    submissions += 1;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    try { await route.continue(); } catch { /* 测试已结束 */ }
  });

  await page.goto(started.url);
  await page.click('[data-quick="外发"]');
  await page.click('#dash-start');
  await page.click('#cmd-run');
  const notice = page.locator('#cmd-result .notice.block');
  await notice.waitFor();
  assert.match(await notice.innerText(), /未收到提交回执/);
  assert.match(await notice.innerText(), /工作台/);
  assert.equal(submissions, 1, '超时后不得自动重提');
  assert.equal(await page.locator('#cmd-run').isDisabled(), true);
  assert.equal(await page.locator('#cmd-clear').isDisabled(), true);
});

test('UI：多次查询失败后暂停自动重连，可手动继续', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.addInitScript(() => { window.SAFE_OFFICE_POLL_MAX_RETRIES = 2; });
  let failing = true;
  await page.route(/\/api\/commands\/RUN-\d+$/, async (route) => {
    if (failing) await route.abort('internetdisconnected');
    else await route.continue();
  });

  await page.goto(started.url);
  await page.click('[data-quick="外发"]');
  await page.click('#dash-start');
  await page.click('#cmd-run');
  await page.waitForFunction(() => {
    const el = document.getElementById('run-connection');
    return el && !el.hidden && el.textContent.includes('自动重连已暂停');
  }, null, { timeout: 20000 });
  const connection = page.locator('#run-connection');
  assert.match(await connection.innerText(), /已保留最后收到的进度/);
  assert.equal(await page.locator('#cmd-run').isDisabled(), true, '暂停期间不能重复提交');
  assert.equal(await page.locator('#run-cancel').isDisabled(), true);

  failing = false;
  await page.click('#run-retry');
  await page.locator('#cmd-result .op-card').waitFor({ timeout: 20000 });
  assert.equal(await page.locator('#cmd-run').isEnabled(), true);
});

test('UI：对照收件人和同名附件改动，撤销旧挑战后核对新回执', { timeout: 60000 }, async (t) => {
  const password = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'emp', role: '员工', ...password },
    { username: 'dev', role: '设备助手', ...password },
  ] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const logIn = async (username) => {
    const page = await browser.newPage();
    await page.goto(started.url);
    await page.fill('#username', username);
    await page.fill('#password', 'password123');
    await page.click('#submit');
    await page.waitForSelector('#current-user:not([hidden])');
    return page;
  };
  const filename = `${'research-collaboration-'.repeat(4)}agenda.txt`;
  const recipient = `${'review-team-'.repeat(4)}@partner-example.com`;
  const file = (content) => ({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(content) });
  const assertFits = async (locator) => {
    assert.ok(await locator.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), '关键内容应在容器内换行');
  };
  const employee = await logIn('emp');
  await employee.setViewportSize({ width: 1280, height: 720 });
  await employee.click('[data-quick="外发"]');
  await employee.click('#dash-start');
  await employee.locator('#cmd-files').setInputFiles(file('Agenda: initial draft'));
  await employee.click('#cmd-run');
  const initialResult = employee.locator('#cmd-result .op-card');
  await initialResult.locator('[data-op-action="challenge"]').click();
  await employee.click('#drawer-close-ok');
  const original = started.service.store.listOperations()[0];
  const oldChallenge = started.service.listOperations({ actor: 'emp', role: '员工' }).items[0].challenge;
  await initialResult.locator('[data-op-action="detail"]').click();
  await employee.getByText('修改收件人与附件', { exact: true }).click();
  await employee.fill('#op-replace-to', recipient);
  await employee.locator('#op-replace button').click();
  await employee.locator('#cmd-files').setInputFiles(file('Agenda: updated draft'));
  assert.ok((await employee.locator('#cmd-comparison').innerText()).includes(recipient));
  assert.equal(started.service.store.getOperation(original.operationId).state, 'rejected');
  assert.equal(started.service.challenges.get(oldChallenge.challengeId).state, 'expired');
  await employee.click('#cmd-run');
  const comparison = employee.locator('#cmd-result .mail-comparison');
  await comparison.waitFor();
  const diffText = await comparison.innerText();
  assert.ok(diffText.includes(filename));
  assert.match(diffText, /agenda\.txt\s+已移除[\s\S]*agenda\.txt\s+已加入/);
  await assertFits(comparison);
  await employee.reload();
  await comparison.waitFor();
  assert.ok((await comparison.innerText()).includes(recipient));
  await employee.locator('#cmd-result [data-op-action="challenge"]').click();
  await employee.click('#drawer-close-ok');

  const helper = await logIn('dev');
  await helper.setViewportSize({ width: 390, height: 844 });
  await helper.locator('[data-op-action="challenge"]').click();
  const drawer = helper.locator('#confirm-drawer');
  const confirmation = await drawer.innerText();
  assert.ok(confirmation.includes(recipient) && confirmation.includes(filename));
  const approvalFields = await drawer.locator('.approval-fields').innerText();
  await assertFits(drawer.locator('.drawer-body'));
  assert.ok((await helper.locator('#drawer-approve').boundingBox()).height >= 44);
  await helper.click('#drawer-approve');
  await helper.locator('#drawer-result').getByText(/回执编号/).waitFor();
  assert.equal(await helper.locator('#drawer-result a').count(), 0);
  await employee.locator('#cmd-result').getByText('查看本任务回放').click();
  await employee.locator('.receipt-item').waitFor();
  assert.equal(await employee.locator('.receipt-item .approval-fields').innerText(), approvalFields);
  await assertFits(employee.locator('.receipt-item'));
  assert.equal(started.service.store.listOperations().filter((operation) => operation.state === 'executed').length, 1);
});

test('UI：任务回放页展示批准/回执与审计完整性', { timeout: 60000 }, async (t) => {
  const mk = (username, role) => {
    const { salt, hash } = hashPassword('password123');
    return { username, role, salt, hash };
  };
  const auth = new AuthService({ users: [mk('alice', '员工')] });
  const started = await startServer({ port: 0, auth, documentsStore: new DocumentStore(':memory:') });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();

  await e2eLogin(page, started.url, 'alice');
  await page.goto(`${started.url}/#/demo`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-sample="normal-minutes"]');
  await page.click('[data-sample="normal-minutes"]');
  await page.waitForSelector('#toast.show');

  assert.equal(await page.locator('a[href="#/replay"]').count(), 1, '侧栏应有任务回放入口');
  await page.goto(`${started.url}/#/replay`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const el = document.getElementById('replay-out');
      return el && el.textContent.trim().length > 0;
    },
    null,
    { timeout: 20000 },
  );
  await page.locator('#replay-out').filter({ hasNotText: '载入中' }).waitFor({ state: 'visible' });
  const text = await page.textContent('#replay-out');
  assert.match(text, /批准与回执/, `回放内容：${text.slice(0, 300)}`);
  assert.match(text, /审计链通过/, `回放内容：${text.slice(0, 300)}`);
  assert.match(text, /闸与风险事件/);
});

test('UI 工作台对话：真实模型按「缩短」要求直接改写上一版', { timeout: 45000 }, async (t) => {
  const { createServer } = require('node:http');
  let calls = 0;
  const upstream = createServer((req, res) => {
    req.resume();
    calls += 1;
    const reply = calls === 1
      ? '会议纪要\n\n1. 周五提交初稿。\n2. 下周一评审。\n3. 王工负责接口联调。'
      : '会议纪要：周五提交初稿；下周一评审。';
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const saved = {};
  for (const name of ['SAFE_OFFICE_LLM_ENDPOINT', 'SAFE_OFFICE_LLM_KEY', 'SAFE_OFFICE_LLM_MODEL']) saved[name] = process.env[name];
  process.env.SAFE_OFFICE_LLM_ENDPOINT = `http://127.0.0.1:${upstream.address().port}/v1`;
  process.env.SAFE_OFFICE_LLM_KEY = 'test-key';
  process.env.SAFE_OFFICE_LLM_MODEL = 'test-model';
  t.after(() => {
    upstream.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.waitForSelector('#dash-command');
  await page.locator('#top-status').getByText(/test-model/).waitFor();

  await page.fill('#dash-command', '整理会议纪要：周五提交初稿；下周一评审；王工负责接口联调');
  await page.click('#dash-send');
  const log = page.locator('#dash-chat-log');
  await log.getByText('3. 王工负责接口联调。').waitFor();
  assert.equal(await page.locator('#dash-chat-quick').isVisible(), true, '拿到草稿后应出现修改快捷入口');

  await page.getByRole('button', { name: '再短一点' }).click();
  await log.getByText('会议纪要：周五提交初稿；下周一评审。', { exact: true }).waitFor();
  assert.equal(calls, 2);
  assert.equal(started.service.listRuns().length, 0, '对话只生成文字，不创建任务');
});

test('UI 工作台：⋯ 菜单可清空对话并回到空态', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  // 无真实模型时把 chat 标记为可用，并拦截回复，仅验证前端交互
  for (const pattern of ['**/api/state', '**/api/bootstrap']) {
    await page.route(pattern, async (route) => {
      const res = await route.fetch();
      const j = await res.json();
      if (j.model) j.model = { ...j.model, chat: true };
      if (j.state?.model) j.state.model = { ...j.state.model, chat: true };
      await route.fulfill({ response: res, json: j });
    });
  }
  await page.route('**/api/chat', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, reply: '示例回复' }),
  }));
  await page.goto(started.url);
  await page.waitForSelector('#dash-command');
  const empty = page.locator('#dash-chat-empty');
  const log = page.locator('#dash-chat-log');
  assert.equal(await empty.isVisible(), true, '空态应显示引导文案');
  await page.fill('#dash-command', '你好');
  await page.click('#dash-send');
  await log.getByText('示例回复').waitFor();
  assert.equal(await empty.isVisible(), false, '有对话后引导文案应隐藏');
  await page.click('#dash-chat-menu summary');
  await page.locator('#dash-chat-clear').click();
  assert.equal(await log.isVisible(), false, '清空后对话区应隐藏');
  assert.equal(await empty.isVisible(), true, '清空后应回到空态');
});

test('UI 工作台对话：未配置真实模型时禁用发送并说明原因', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.waitForSelector('#dash-command');
  await page.locator('#top-status').getByText(/MockLLM/).waitFor();
  assert.equal(await page.locator('#dash-send').isDisabled(), true, '没有真实模型时不能发送');
  await page.locator('#dash-chat-hint').getByText(/未配置真实模型/).waitFor();
  assert.equal(await page.locator('#dash-chat-quick').isVisible(), false);
});

test('UI 案卷：按案卷汇总操作并可跳转审批', { timeout: 45000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'author', role: '员工', salt, hash },
    { username: 'admin', role: '管理员', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const sample = started.service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  await started.service.runCommand({
    ...sample, operator: 'author', caseId: 'CASE-E2E-1', caseTitle: 'E2E 案卷',
  });
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
  await page.waitForSelector('[data-dash-case="CASE-E2E-1"]');
  assert.match(await page.locator('.studio-recent-cases').innerText(), /E2E 案卷/);
  await page.goto(`${started.url}/#/cases`);
  await page.waitForSelector('.studio-case-card');
  assert.match(await page.locator('.studio-case-card').first().innerText(), /E2E 案卷/);
  assert.match(await page.locator('.studio-case-card').first().innerText(), /CASE-E2E-1/);
  assert.equal(await page.locator('[data-case-export]').count(), 2, '案卷卡应提供 JSON/TXT 导出');
  assert.equal(await page.locator('[data-case-print]').count(), 1, '案卷卡应提供打印预览');
  assert.equal(await page.locator('[data-case-word]').count(), 1, '案卷卡应提供 Word 导出');
  await page.click('[data-case-status="executed"]');
  await page.waitForFunction(() => document.querySelector('#view')?.innerText.includes('当前筛选下没有案卷'));
  await page.click('[data-case-status="frozen"]');
  await page.waitForSelector('.studio-case-card');
  await page.click('[data-case-detail="CASE-E2E-1"]');
  await page.waitForSelector('.studio-case-actions');
  assert.match(await page.locator('#view').innerText(), /E2E 案卷/);
  assert.match(await page.locator('#view .studio-case-status').first().innerText(), /进行中/);
  assert.equal(await page.locator('#view .op-card').count(), 1, '案卷详情展示操作卡');
  await page.locator('#view a[href="#/cases"]').first().click();
  await page.waitForSelector('.studio-case-card');

  // v0.74：新建空案卷并走结案 → 重开 → 归档
  await page.click('#case-create-toggle');
  await page.fill('#case-new-id', 'CASE-E2E-NEW');
  await page.fill('#case-new-title', 'E2E 新建案卷');
  await page.click('#case-create-submit');
  await page.waitForSelector('[data-case-detail="CASE-E2E-NEW"]');
  assert.match(
    await page.locator('[data-case-detail="CASE-E2E-NEW"]').locator('xpath=ancestor::article').innerText(),
    /进行中/,
  );
  await page.click('[data-case-detail="CASE-E2E-NEW"]');
  await page.waitForSelector('.studio-case-actions');
  assert.equal(await page.locator('#view .op-card').count(), 0, '新案卷没有操作');
  await page.click('[data-case-close]');
  await page.fill('#case-close-note', 'E2E 结案');
  await page.click('#case-close-submit');
  await page.waitForFunction(() => document.querySelector('#view')?.innerText.includes('已结案'));
  await page.click('[data-case-reopen]');
  await page.waitForFunction(() => document.querySelector('#view')?.innerText.includes('进行中'));
  await page.click('[data-case-close]');
  await page.click('#case-close-submit');
  await page.waitForFunction(() => document.querySelector('#view')?.innerText.includes('已结案'));
  await page.click('[data-case-archive]');
  await page.waitForFunction(() => document.querySelector('#view')?.innerText.includes('已归档'));
  assert.match(await page.locator('#view').innerText(), /E2E 结案/, '结案备注保留在详情');

  await page.locator('#view a[href="#/cases"]').first().click();
  await page.waitForSelector('.studio-case-card');
  await page.click('[data-case-view="CASE-E2E-1"]');
  await page.waitForURL(/#\/approvals/);
  assert.equal(await page.inputValue('#case-filter'), 'CASE-E2E-1');
});

test('UI 安全预检：命令台预览五道闸与审批链，不产生操作', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0 });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(`${started.url}/#/command`);
  await page.waitForSelector('#cmd-preview');
  await page.click('#cmd-preview');
  await page.waitForSelector('.studio-preview');
  const text = await page.locator('.studio-preview').innerText();
  assert.match(text, /安全预检/);
  assert.match(text, /闸1 输入消毒/);
  assert.match(text, /闸5 输出检测/);
  assert.match(text, /不创建令牌、不冻结操作/);
  assert.equal(started.service.store.listOperations().length, 0, '预检不得产生操作');
  assert.equal(started.service.runs.length, 0, '预检不得产生运行');
});

test('UI 产品模式：隐藏演示场景/快捷模板/重置，命令台无样例', { timeout: 45000 }, async (t) => {
  const started = await startServer({ port: 0, productMode: true });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.waitForSelector('#nav-capability');
  assert.equal(await page.locator('#nav-capability').getByText('演示场景').count(), 0);
  assert.equal(await page.locator('#btn-reset').isHidden(), true, '产品模式不显示重置演示');
  assert.equal(await page.locator('.dashboard-templates').count(), 0, '产品模式不显示演示快捷模板');
  await page.goto(`${started.url}/#/command`);
  await page.waitForSelector('#cmd-preview');
  assert.equal(await page.locator('.sample-grid').count(), 0, '产品模式不显示攻击样例');
  assert.equal(await page.inputValue('#cmd-text'), '', '产品模式命令输入默认为空');
});

// ---------- v0.82 智能会议中心 ----------
const MEETING_SAMPLE = [
  '[00:00:05] 张伟：今天我们讨论采购项目预算调整和付款安排。',
  '[00:00:12] 李娜：这个项目预算由50万元调整为80万元，下周直接付款。',
  '[00:00:20] 张伟：预算增加30万元，需要核实预算调整审批是否完成。请核对合同付款条件和验收材料。',
  '[00:00:30] 李娜：同意按80万元执行，由王芳负责在下周五前完成合同补充协议，并跟进供应商确认。',
  '[00:00:42] 张伟：会议决定采购预算调整为80万元，由李娜负责在12月30日前提交付款申请，请大家跟进。',
].join('\n');

function meetingWav(seconds = 20, rate = 8000) {
  const data = Buffer.alloc(rate * seconds, 0x80);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function previousMonthStart(today) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
}

async function loginAs(page, url, username) {
  await page.goto(url);
  await page.fill('#username', username);
  await page.fill('#password', 'password123');
  await page.click('#submit');
  await page.waitForSelector('#current-user:not([hidden])');
}

test('UI 会议中心：创建会议、告知同意、上传录音回放、转写导入、纪要确认、智能审查与知识查询', { timeout: 120000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'author', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'lina', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const contractBody = ['采购合同', '合同金额：500000元', '付款条件：验收合格后付款。', '交付日期：2026年12月25日'].join('\n');
  const docs = new Map([['d-e2e', { id: 'd-e2e', title: '采购合同', level: '公开', body: contractBody, documentHash: 'd-e2e-v1', owner: 'author' }]]);
  started.service.listDocuments = (ctx = {}) => [...docs.values()].filter((doc) => !doc.owner || doc.owner === ctx.actor || ['管理员', '审计员'].includes(ctx.role)).map((doc) => ({ ...doc, deleted: false, tainted: false, type: 'document' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.owner && doc.owner !== ctx.actor && !['管理员', '审计员'].includes(ctx.role)) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    return doc;
  };
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const openPanel = (sel) => page.evaluate((selector) => { const el = document.querySelector(selector); if (el) el.open = true; }, sel);
  await loginAs(page, started.url, 'author');
  await page.click('a[href="#/meetings"]');
  await page.waitForSelector('[data-create-box]');
  await page.click('[data-start-meeting]');
  await page.fill('#meeting-title', '采购预算调整专题会');
  await page.fill('#meeting-agenda', '采购预算调整\n付款安排');
  await page.check('[data-create-user][value="lina"]');
  await page.check('[data-create-material][value="d-e2e"]');
  await page.click('#meeting-create-submit');
  await page.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('采购预算调整专题会'));
  const meetingSearch = page.getByPlaceholder('搜索会议主题、日期或发起人');
  await meetingSearch.fill('不存在的会议主题');
  assert.equal(await page.locator('[data-meeting-open]:visible').count(), 0);
  await meetingSearch.fill('采购预算');
  await page.waitForSelector('[data-meeting-open]');
  assert.match(await page.locator('[data-consent-panel] summary').innerText(), /0\/2/);
  await page.click('#meeting-start');
  await page.waitForFunction(() => document.querySelector('[data-meeting-status]')?.textContent.includes('进行中'));
  // 参会人 lina 在另一浏览器会话中确认录制告知
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  page2.setDefaultTimeout(8000);
  await loginAs(page2, started.url, 'lina');
  await page2.goto(started.url + '/#/meetings');
  await page2.waitForSelector('[data-meeting-open]');
  await page2.waitForSelector('[data-consent-confirm]');
  await page2.click('[data-consent-confirm]');
  await page2.waitForFunction(() => document.querySelector('[data-consent-panel] summary')?.textContent.includes('1/2'));
  assert.equal(await page2.locator('#meeting-start').count(), 0, '非发起人不显示开始会议等管理按钮');
  await ctx2.close();
  // 发起人确认后全部同意
  await page.click('[data-consent-confirm]');
  await page.waitForFunction(() => document.querySelector('[data-consent-panel] summary')?.textContent.includes('2/2'));
  // 上传录音（分片上传 + 加密保存 + 回放）
  await page.setInputFiles('[data-meeting-upload]', { name: '现场录音.wav', mimeType: 'audio/wav', buffer: meetingWav(20, 8000) });
  await page.waitForFunction(() => document.querySelector('[data-record-panel] summary')?.textContent.includes('1 个'));
  await page.waitForSelector('audio[data-meeting-player]');
  assert.match((await page.locator('audio[data-meeting-player]').getAttribute('src')) || '', /\/api\/meeting\/media\//);
  // 导入转写稿 → 时间轴点击回放
  await openPanel('[data-transcript-panel]');
  await page.fill('[data-transcript-text]', MEETING_SAMPLE);
  await page.click('#transcript-import');
  await page.waitForFunction(() => document.querySelector('[data-transcript-panel] summary')?.textContent.includes('5 段'));
  await openPanel('[data-transcript-panel]');
  await page.click('[data-seg-ms="12000"]');
  await page.waitForFunction(() => (document.querySelector('audio[data-meeting-player]')?.currentTime || 0) >= 11.5, null, { timeout: 8000 });
  // 生成纪要草稿（未确认前待办不可提交）→ 人工确认生效
  await openPanel('[data-minutes-panel]');
  await page.click('#minutes-generate');
  await page.waitForFunction(() => document.querySelector('[data-minutes-status]')?.textContent.includes('待人工确认'));
  assert.equal(await page.locator('[data-min-dec]').count(), 3);
  assert.equal(await page.locator('[data-min-task-title]').count(), 2);
  assert.equal(await page.locator('[data-task-done]').count(), 0, '未确认纪要的任务不应可提交');
  await openPanel('[data-minutes-panel]');
  await page.click('#minutes-confirm');
  await page.waitForFunction(() => document.querySelector('[data-minutes-status]')?.textContent.includes('已人工确认生效'));
  assert.equal(await page.locator('[data-min-dec]').count(), 0, '确认后决议转为只读展示');
  // 督办任务：提交完成 → 确认完成
  await openPanel('[data-tasks-panel]');
  const firstTask = page.locator('.meeting-task').first();
  assert.match(await firstTask.innerText(), /李娜|王芳/);
  await firstTask.locator('[data-task-done]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.meeting-task [data-task-status]')].some((el) => el.textContent.includes('待复核')));
  await openPanel('[data-tasks-panel]');
  await page.locator('.meeting-task [data-task-confirm]').first().click();
  await page.waitForFunction(() => [...document.querySelectorAll('.meeting-task [data-task-status]')].some((el) => el.textContent.includes('已完成')));
  // 会议智能审查：金额变动、审批/付款提示、对照合同、回听定位
  await openPanel('[data-review-panel]');
  await page.click('#meeting-review');
  await page.waitForFunction(() => { const el = document.querySelector('[data-review-panel] summary'); return el && !el.textContent.includes('未审查'); });
  await openPanel('[data-review-panel]');
  const changeText = await page.locator('[data-finding-rule="decision.amountChange"]').innerText();
  assert.match(changeText, /50万元 → 80万元/);
  assert.match(changeText, /增加30万元/);
  assert.match(changeText, /增幅60%/);
  assert.match(changeText, /预算调整审批是否完成/);
  assert.match(changeText, /合同付款条件和验收材料/);
  assert.match(changeText, /回听/);
  assert.ok(await page.locator('[data-finding-rule="decision.approvalMissing"]').count() >= 1);
  assert.ok(await page.locator('[data-finding-rule="decision.paymentBasis"]').count() >= 1);
  assert.match(await page.locator('[data-finding-rule="decision.paymentConflict"]').innerText(), /采购合同/);
  await page.locator('[data-finding-rule="decision.amountChange"] [data-seek-ms]').click();
  await page.waitForFunction(() => (document.querySelector('audio[data-meeting-player]')?.currentTime || 0) >= 11.5);
  // 跨会议查询（已确认决议）与回听
  await openPanel('[data-knowledge-panel]');
  await page.click('[data-query-preset="上次会议确定的采购预算是多少？"]');
  await page.waitForFunction(() => { const el = document.querySelector('[data-search-answer]'); return el && el.textContent.includes('采购预算'); });
  const answer = await page.locator('[data-search-answer]').innerText();
  assert.match(answer, /决议/);
  assert.ok(await page.locator('[data-search-hits] [data-search-play]').count() >= 1);
  await page.locator('[data-search-hits] [data-search-play]').first().click();
  await page.waitForFunction(() => (document.querySelector('audio[data-meeting-player]')?.currentTime || 0) >= 11.5);
});

test('UI 会议中心：跨会议冲突/上月未完成查询、督办催办与归档脱敏分享', { timeout: 120000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'author', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'lina', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const openPanel = (sel) => page.evaluate((selector) => { const el = document.querySelector(selector); if (el) el.open = true; }, sel);
  await loginAs(page, started.url, 'author');
  const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
  const prevStart = previousMonthStart(today);
  const seeded = await page.evaluate(async ({ sampleText, prevDate, todayDate }) => {
    const post = async (body) => {
      const response = await fetch('/api/meeting', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + response.status));
      return data;
    };
    const prior = await post({ action: 'create', title: '年度预算评审会', level: '内部', scheduledAt: prevDate, participants: [], agenda: '采购预算' });
    await post({ action: 'start', id: prior.id });
    await post({ action: 'consent-confirm', id: prior.id });
    await post({ action: 'transcript-import', meetingId: prior.id, text: '[00:01:00] 张伟：会议决定采购预算为50万元。\n[00:02:00] 张伟：由李娜负责在下周五前完成合同补充协议，并跟进供应商确认。' });
    await post({ action: 'minutes-generate', meetingId: prior.id });
    await post({ action: 'minutes-confirm', meetingId: prior.id });
    await post({ action: 'end', id: prior.id });
    const current = await post({ action: 'create', title: '采购预算调整专题会', level: '内部', scheduledAt: todayDate, participants: [], agenda: '采购预算调整\n付款安排' });
    await post({ action: 'start', id: current.id });
    await post({ action: 'consent-confirm', id: current.id });
    await post({ action: 'transcript-import', meetingId: current.id, text: sampleText + '\n[00:00:55] 李娜：请联系 13800138000 或 lina@example.com 确认合同。' });
    await post({ action: 'minutes-generate', meetingId: current.id });
    await post({ action: 'minutes-confirm', meetingId: current.id });
    return { priorId: prior.id, currentId: current.id };
  }, { sampleText: MEETING_SAMPLE, prevDate: prevStart, todayDate: today });
  const db = started.service.store.db;
  db.prepare('UPDATE meetings SET scheduled_at=?, started_at=?, ended_at=? WHERE id=?').run(prevStart, prevStart + 'T01:00:00.000Z', prevStart + 'T02:00:00.000Z', seeded.priorId);
  db.prepare('UPDATE meeting_tasks SET due=? WHERE meeting_id=?').run(prevStart, seeded.priorId);
  await page.goto(started.url + '/#/meetings');
  await page.waitForSelector('[data-meeting-open]');
  await page.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('采购预算调整专题会'));
  assert.equal(await page.locator('[data-meeting-open]').count(), 2);
  // 上个月未完成督办
  await openPanel('[data-knowledge-panel]');
  await page.click('[data-query-preset="上个月有哪些会议决议尚未完成？"]');
  await page.waitForFunction(() => { const el = document.querySelector('[data-search-answer]'); return el && el.textContent.includes('上个月'); });
  const unfinished = await page.locator('[data-search-answer]').innerText();
  assert.match(unfinished, /上个月共有 1 项/);
  assert.match(unfinished, /年度预算评审会/);
  assert.match(unfinished, /李娜/);
  // 本次会议决定与之前决定冲突
  await page.click('[data-query-preset="本次会议决定与之前的决定是否冲突？"]');
  await page.waitForFunction(() => { const el = document.querySelector('[data-search-answer]'); return el && el.textContent.includes('冲突'); });
  const conflictAnswer = await page.locator('[data-search-answer]').innerText();
  assert.match(conflictAnswer, /《采购预算调整专题会》/);
  assert.match(await page.locator('[data-search-hits]').innerText(), /决议冲突/);
  // 催办与任务流转
  await openPanel('[data-tasks-panel]');
  await page.locator('.meeting-task [data-task-remind]').first().click();
  await page.waitForFunction(() => document.querySelector('[data-task-notices]')?.textContent.includes('会议督办催办'));
  await openPanel('[data-tasks-panel]');
  await page.locator('.meeting-task [data-task-done]').first().click();
  await page.waitForFunction(() => [...document.querySelectorAll('.meeting-task [data-task-status]')].some((el) => el.textContent.includes('待复核')));
  await openPanel('[data-tasks-panel]');
  await page.locator('.meeting-task [data-task-confirm]').first().click();
  await page.waitForFunction(() => [...document.querySelectorAll('.meeting-task [data-task-status]')].some((el) => el.textContent.includes('已完成')));
  // 归档与脱敏分享
  await page.click('#meeting-end');
  await page.waitForFunction(() => document.querySelector('[data-meeting-status]')?.textContent.includes('已结束'));
  await page.click('#meeting-archive');
  await page.waitForFunction(() => document.querySelector('[data-meeting-status]')?.textContent.includes('已归档'));
  assert.equal(await page.locator('[data-meeting-export="json"]').count(), 1);
  assert.equal(await page.locator('[data-meeting-export="text"]').count(), 1);
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('[data-meeting-share]')]);
  assert.match(download.suggestedFilename(), /会议分享稿.*\.txt$/);
  const savedPath = await download.path();
  const sharedText = require('node:fs').readFileSync(savedPath, 'utf8');
  assert.doesNotMatch(sharedText, /13800138000/);
  assert.doesNotMatch(sharedText, /lina@example\.com/);
  assert.match(sharedText, /138\*\*\*\*8000/);
});

// ---------- v0.83 会议中心第四阶段：真实 MediaRecorder / 设备联动 / 视频会议 / 手机扫码 ----------
async function launchWithFakeMedia(t) {
  const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge', args });
  } catch {
    browser = await chromium.launch({ headless: true, args });
  }
  t.after(() => browser.close());
  return browser;
}

// 带模拟媒体权限的上下文：视频轨道用离屏画布生成（无头模式下 Edge 的假摄像头偶发卡住 5 秒后自行结束，
// 导致轨道提前 ended、MediaRecorder 启动失败）；音频仍走浏览器假麦克风。
async function newFakeMediaContext(browser) {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  await context.addInitScript(() => {
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return;
    const original = md.getUserMedia.bind(md);
    md.getUserMedia = async (constraints = {}) => {
      if (!constraints || !constraints.video) return original(constraints);
      const canvas = document.createElement('canvas');
      canvas.width = 640; canvas.height = 480;
      canvas.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;';
      (document.body || document.documentElement).appendChild(canvas);
      const ctx = canvas.getContext('2d');
      let frame = 0;
      const draw = () => {
        frame++;
        ctx.fillStyle = '#0b3d2e'; ctx.fillRect(0, 0, 640, 480);
        ctx.fillStyle = '#e8f5e9'; ctx.fillRect((frame * 7) % 560, (frame * 3) % 400, 80, 60);
        ctx.fillStyle = '#ffd54f'; ctx.font = '28px sans-serif'; ctx.fillText('SIM ' + frame, 24, 48);
      };
      draw();
      const timer = setInterval(draw, 50);
      const videoStream = canvas.captureStream(20);
      const tracks = [...videoStream.getVideoTracks()];
      for (const track of videoStream.getVideoTracks()) {
        const stop = track.stop.bind(track);
        try { Object.defineProperty(track, 'stop', { value: () => { clearInterval(timer); stop(); }, configurable: true }); } catch { /* 无法覆盖时保留定时绘制 */ }
      }
      if (constraints.audio) {
        const audioStream = await original(typeof constraints.audio === 'object' ? { audio: constraints.audio } : { audio: true });
        tracks.push(...audioStream.getAudioTracks());
      }
      return new MediaStream(tracks);
    };
  });
  return context;
}

test('UI 会议中心：真实 MediaRecorder 录音/录像（模拟设备）与 WS63 实体按键联动', { timeout: 120000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'author', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const lightCalls = [];
  const buttonCalls = [];
  const fakeDevice = {
    describe: () => ({ light: { configured: true, port: 'COM11', device: 'ws63-A', pin: 13, error: '' }, button: { configured: true, port: 'COM12', device: 'ws63-B', ttlSec: 30, error: '' } }),
    setLight: async (on) => { lightCalls.push(on); return { ok: true, on, pin: 13, level: on ? 1 : 0 }; },
    pressButton: async (purpose) => { buttonCalls.push(purpose); return { approved: true, configured: true, summary: 'REC ' + purpose.toUpperCase(), purpose, method: 'WS63 真板（SFC1）' }; },
    close: async () => {},
  };
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, meetingDevice: fakeDevice });
  t.after(() => started.close());
  const browser = await launchWithFakeMedia(t);
  const context = await newFakeMediaContext(browser);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  const openPanel = (sel) => page.evaluate((selector) => { const el = document.querySelector(selector); if (el) el.open = true; }, sel);
  const getDetail = () => page.evaluate(async () => {
    const call = async (body) => (await fetch('/api/meeting', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    const list = await call({ action: 'list' });
    return call({ action: 'detail', id: list.items[0].id });
  });
  await loginAs(page, started.url, 'author');
  await page.click('a[href="#/meetings"]');
  await page.waitForSelector('[data-create-box]');
  await page.click('[data-create-box] summary');
  await page.fill('#meeting-title', '实时录制测试会');
  await page.fill('#meeting-agenda', '录音录像');
  await page.click('#meeting-create-submit');
  await page.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('实时录制测试会'));
  await page.click('#meeting-start');
  await page.waitForFunction(() => document.querySelector('[data-meeting-status]')?.textContent.includes('进行中'));
  await page.click('[data-consent-confirm]');
  await page.waitForFunction(() => document.querySelector('[data-consent-panel] summary')?.textContent.includes('1/1'));
  // 通过 WS63 实体按键开始录音（模拟板端 KEY2 批准）
  await openPanel('[data-device-panel]');
  await page.click('[data-device-button="start"]');
  await page.waitForFunction(() => document.querySelector('[data-rec-state]')?.textContent.includes('录制中'), null, { timeout: 15000 });
  await page.waitForTimeout(2800);
  await openPanel('[data-record-panel]');
  await page.click('#rec-pause');
  await page.waitForFunction(() => document.querySelector('[data-rec-state]')?.textContent.includes('已暂停'));
  await page.waitForTimeout(300);
  await openPanel('[data-record-panel]');
  await page.click('#rec-resume');
  await page.waitForFunction(() => document.querySelector('[data-rec-state]')?.textContent.includes('录制中'));
  await page.waitForTimeout(2800);
  await openPanel('[data-record-panel]');
  await page.click('#rec-stop');
  await page.waitForFunction(() => document.querySelector('[data-record-panel] summary')?.textContent.includes('1 个'), null, { timeout: 15000 });
  await page.waitForSelector('audio[data-meeting-player]');
  let detail = await getDetail();
  assert.equal(detail.recordings.length, 1);
  assert.equal(detail.recordings[0].kind, 'audio');
  assert.equal(detail.recordings[0].status, 'ready');
  assert.ok(detail.recordings[0].size > 1000, '真实 MediaRecorder 应产生 WebM 音频数据');
  assert.ok(detail.recordings[0].durationMs > 1000);
  // 摄像头录像（真实 MediaRecorder video/webm；模拟摄像头）
  await openPanel('[data-record-panel]');
  await page.click('#rec-video');
  await page.waitForFunction(() => document.querySelector('[data-rec-state]')?.textContent.includes('录制中'), null, { timeout: 15000 });
  await page.waitForTimeout(2800);
  await openPanel('[data-record-panel]');
  await page.click('#rec-stop');
  // waitForFunction 不等待 async 断言返回的 Promise，改为等页面自身状态回到「未在录制」（recording-finish 返回并 applyDetail 之后）
  try {
    await page.waitForFunction(() => (document.querySelector('[data-rec-state]')?.textContent || '').includes('未在录制'), null, { timeout: 20000 });
  } catch (error) {
    const diag = await page.evaluate(() => ({
      recState: document.querySelector('[data-rec-state]')?.textContent,
      toasts: [...document.querySelectorAll('.toast')].map((el) => el.textContent),
      buttons: [...document.querySelectorAll('#rec-stop,#rec-cancel')].map((el) => ({ id: el.id, disabled: el.disabled, text: el.textContent })),
      summary: document.querySelector('[data-record-panel] summary')?.textContent,
    }));
    console.error('REC-DIAG', JSON.stringify(diag), JSON.stringify(await getDetail().then((d) => d.recordings.map((rec) => ({ kind: rec.kind, status: rec.status, size: rec.size }))).catch((e) => String(e))));
    throw error;
  }
  await page.waitForFunction(() => (document.querySelector('[data-record-panel] summary')?.textContent || '').includes('2 个'), null, { timeout: 5000 });
  detail = await getDetail();
  const video = detail.recordings.find((rec) => rec.kind === 'video');
  assert.ok(video && video.status === 'ready' && video.size > 1000, `真实摄像头录像应保存成功：${JSON.stringify(detail.recordings.map((rec) => ({ kind: rec.kind, status: rec.status, size: rec.size, mime: rec.mime })))}`);
  assert.match((await page.locator('[data-device-panel]').textContent()) || '', /ws63-A @ COM11/);
  assert.ok(buttonCalls.includes('start'));
  assert.deepEqual(lightCalls.slice(0, 4), [true, false, true, false], '录音开始亮 → 暂停灭 → 继续亮 → 结束灭');
  assert.equal(lightCalls[lightCalls.length - 1], false, '录像结束指示灯熄灭');
  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

test('UI 会议中心：多人视频会议（WebRTC 模拟设备）与手机扫码签到/会议终端', { timeout: 150000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'author', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'lina', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  // 两个参与者各用一个浏览器实例：无头 Chromium 会节流后台标签页的模拟摄像头帧
  const browserA = await launchWithFakeMedia(t);
  const browserB = await launchWithFakeMedia(t);
  const ctxA = await newFakeMediaContext(browserA);
  const ctxB = await newFakeMediaContext(browserB);
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  pageA.setDefaultTimeout(10000);
  pageB.setDefaultTimeout(10000);
  const errors = [];
  pageA.on('pageerror', (err) => errors.push(String(err)));
  pageB.on('pageerror', (err) => errors.push(String(err)));
  const openPanel = (page, sel) => page.evaluate((selector) => { const el = document.querySelector(selector); if (el) el.open = true; }, sel);
  await loginAs(pageA, started.url, 'author');
  await pageA.click('a[href="#/meetings"]');
  await pageA.waitForSelector('[data-create-box]');
  await pageA.click('[data-create-box] summary');
  await pageA.fill('#meeting-title', '多人视频会议测试');
  await pageA.fill('#meeting-agenda', '预算调整\n付款安排');
  await pageA.check('[data-create-user][value="lina"]');
  await pageA.click('#meeting-create-submit');
  await pageA.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('多人视频会议测试'));
  await pageA.click('#meeting-start');
  await pageA.waitForFunction(() => document.querySelector('[data-meeting-status]')?.textContent.includes('进行中'));
  await loginAs(pageB, started.url, 'lina');
  await pageB.goto(started.url + '/#/meetings');
  await pageB.waitForSelector('[data-consent-confirm]');
  await pageB.click('[data-consent-confirm]');
  await pageB.waitForFunction(() => document.querySelector('[data-consent-panel] summary')?.textContent.includes('1/2'));
  await pageA.click('[data-consent-confirm]');
  await pageA.waitForFunction(() => document.querySelector('[data-consent-panel] summary')?.textContent.includes('2/2'));
  // 预置转写、纪要并确认，供手机端查看与提交任务
  await pageA.evaluate(async (sample) => {
    const call = async (body) => { const r = await fetch('/api/meeting', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const d = await r.json(); if (!r.ok) throw new Error(d.error?.message || r.status); return d; };
    const list = await call({ action: 'list' });
    const id = list.items[0].id;
    await call({ action: 'transcript-import', meetingId: id, text: sample });
    await call({ action: 'minutes-generate', meetingId: id });
    await call({ action: 'minutes-confirm', meetingId: id });
  }, MEETING_SAMPLE);
  await pageA.reload();
  await pageB.reload();
  await pageA.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('多人视频会议测试'));
  await pageB.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('多人视频会议测试'));
  // A 加入视频会议
  await openPanel(pageA, '[data-live-panel]');
  await pageA.click('#live-join');
  await pageA.waitForSelector('[data-live-local]', { timeout: 15000 });
  await pageA.waitForFunction(() => document.querySelector('[data-live-status]')?.textContent.includes('已加入视频会议'));
  // B 加入；双方建立 WebRTC 连接并看到对方画面
  await openPanel(pageB, '[data-live-panel]');
  await pageB.click('#live-join');
  await pageB.waitForSelector('[data-live-local]', { timeout: 15000 });
  const remoteMediaReady = (page) => page.waitForFunction(() => {
    const v = document.querySelector('[data-live-remote-video]');
    const stream = v && v.srcObject;
    if (!stream) return false;
    // 已建立 P2P 并收到对端音视频轨道（远端音频到达=媒体通路已打通；视频轨已协商）
    const audioFlowing = stream.getAudioTracks().some((track) => !track.muted);
    const hasVideo = stream.getVideoTracks().length > 0;
    const connected = (document.querySelector('[data-live-status]')?.textContent || '').includes('已连接 1 / 1');
    return audioFlowing && hasVideo && connected;
  }, null, { timeout: 20000 });
  await remoteMediaReady(pageA);
  await remoteMediaReady(pageB);
  await pageA.waitForTimeout(1500);
  await pageA.waitForFunction(() => document.querySelector('[data-live-peers]')?.textContent.includes('李娜'));
  assert.match((await pageB.locator('[data-live-peers]').textContent()) || '', /张伟/);
  // 静音切换
  await openPanel(pageA, '[data-live-panel]');
  await pageA.click('[data-live-mic]');
  await pageA.waitForFunction(() => document.querySelector('[data-live-mic]')?.textContent.includes('打开麦克风'));
  // B 离开后 A 的远端画面移除
  await openPanel(pageB, '[data-live-panel]');
  await pageB.click('[data-live-leave]');
  await pageA.waitForFunction(() => !document.querySelector('[data-live-peer]'), null, { timeout: 15000 });
  await openPanel(pageA, '[data-live-panel]');
  await pageA.click('[data-live-leave]');
  // 参会邀请、扫码签到与会议终端
  await pageA.reload();
  await pageA.waitForFunction(() => document.querySelector('[data-meeting-title]')?.textContent.includes('多人视频会议测试'));
  await openPanel(pageA, '[data-join-panel]');
  await pageA.waitForSelector('[data-checkin-qr]');
  assert.ok(((await pageA.locator('[data-checkin-qr]').getAttribute('src')) || '').startsWith('data:image/'));
  const checkinUrl = (await pageA.locator('[data-checkin-url]').innerText()).trim();
  const terminalUrl = (await pageA.locator('[data-terminal-url]').innerText()).trim();
  assert.match(checkinUrl, /\/meeting-join\.html\?checkin=/);
  assert.match(terminalUrl, /\/meeting-terminal\.html\?key=/);
  await pageA.click('[data-invite-create]');
  let invite = null;
  for (let attempt = 0; attempt < 50 && !invite; attempt++) {
    await pageA.waitForTimeout(100);
    invite = started.service.store.db.prepare("SELECT token FROM meeting_invites WHERE username='lina' ORDER BY created DESC LIMIT 1").get();
  }
  assert.ok(invite && invite.token, '应生成个人参会邀请');
  await openPanel(pageA, '[data-join-panel]');
  await pageA.waitForSelector('[data-invite-item]');
  const inviteUrl = started.url + '/meeting-join.html?invite=' + invite.token;
  const mobileCtx = await browserA.newContext({ viewport: { width: 390, height: 844 } });
  // 扫码签到页（无登录）
  const m1 = await mobileCtx.newPage();
  const mobileErrors = [];
  m1.on('pageerror', (err) => mobileErrors.push(String(err)));
  await m1.goto(checkinUrl);
  await m1.waitForSelector('[data-checkin-name="lina"]');
  assert.match(await m1.locator('[data-join-title]').innerText(), /多人视频会议测试/);
  await m1.click('[data-checkin-name="lina"]');
  await m1.waitForFunction(() => document.querySelector('[data-join-mode="checkin"]')?.textContent.includes('已签到'));
  // 个人邀请页：查看已确认纪要、签到、提交任务
  const m2 = await mobileCtx.newPage();
  m2.on('pageerror', (err) => mobileErrors.push(String(err)));
  await m2.goto(inviteUrl);
  await m2.waitForSelector('[data-join-title]');
  assert.match(await m2.locator('[data-join-minutes]').innerText(), /采购预算调整为80万元/);
  assert.equal(started.service.store.db.prepare("SELECT status FROM meeting_tasks WHERE assignee='lina'").get().status, '待办');
  await m2.click('[data-join-task-done]');
  await m2.waitForFunction(() => [...document.querySelectorAll('[data-join-task-status]')].some((el) => el.textContent.includes('待复核')));
  assert.equal(started.service.store.db.prepare("SELECT status FROM meeting_tasks WHERE assignee='lina'").get().status, '待复核');
  // 会议终端页：二维码、签到进度、纪要确认状态
  const term = await mobileCtx.newPage();
  await term.goto(terminalUrl);
  await term.waitForSelector('[data-terminal-title]');
  assert.match(await term.locator('[data-terminal-title]').innerText(), /多人视频会议测试/);
  assert.ok(((await term.locator('[data-terminal-qr]').getAttribute('src')) || '').startsWith('data:image/'));
  await term.waitForFunction(() => document.querySelector('[data-terminal-count]')?.textContent.trim().startsWith('1 /'), null, { timeout: 10000 });
  assert.match(await term.locator('[data-terminal-checkins]').innerText(), /李娜/);
  assert.match(await term.locator('[data-terminal-minutes]').innerText(), /已由.*确认/);
  await mobileCtx.close();
  assert.deepEqual(mobileErrors, [], `手机页面异常：${mobileErrors.join('；')}`);
  assert.deepEqual(errors, [], `页面异常：${errors.join('；')}`);
});

// ---------- v0.84 智能监控中心 ----------
test('UI 监控中心：区域/摄像头接入、实时预览（模拟摄像头）、录像回放、AI 抓拍检测与告警整改闭环', { timeout: 180000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
    { username: 'alice', role: '员工', displayName: '张伟', department: '行政部', salt, hash },
    { username: 'guard', role: '设备助手', displayName: '值守员', department: '安保部', salt, hash },
  ] });
  const alarmCalls = [];
  const fakeDevice = { describe: () => ({ alarm: { configured: true, port: 'COM9', device: 'ws63-A', pin: 12, error: '' } }), setAlarm: async (on) => { alarmCalls.push(on); return { ok: true, configured: true, on, pin: 12, level: on ? 1 : 0 }; }, close: async () => {} };
  const fakeDetector = { describe: () => ({ kind: 'fake', engine: 'fake-yolo', threshold: 0.6 }), analyze: async () => ({ engine: 'fake-yolo', detections: [{ type: '烟火', level: '紧急', confidence: 0.93, bbox: [0.1, 0.1, 0.2, 0.2], description: '检测到明火' }] }) };
  const started = await startServer({ port: 0, auth, monitorDevice: fakeDevice, monitorDetector: fakeDetector, monitorNotifier: { pushNotify: async () => true, emailNotify: async () => ({ ok: true, target: 'safety@example.com', message: '已发送' }) } });
  t.after(() => started.close());
  const browser = await launchWithFakeMedia(t);
  const context = await newFakeMediaContext(browser);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'admin');
  await page.click('a[href="#/monitor"]');
  await page.waitForSelector('[data-monitor-page]');
  // 1) 新建监控区域 + 接入浏览器摄像头（含隐私遮挡）
  await page.click('[data-monitor-tab="env"]');
  await page.click('[data-zone-create] summary');
  await page.fill('#mon-zone-name', '机房');
  await page.selectOption('#mon-zone-kind', '机房');
  await page.click('#mon-zone-save');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-zone-row]')].some((el) => el.textContent.includes('机房')));
  await page.click('[data-monitor-tab="live"]');
  await page.click('[data-camera-create] summary');
  await page.fill('#mon-cam-name', '机房入口');
  await page.selectOption('#mon-cam-zone', { label: '机房' });
  await page.fill('#mon-cam-masks', '[{"x":0.05,"y":0.6,"w":0.2,"h":0.3}]');
  await page.click('#mon-camera-save');
  await page.waitForSelector('[data-camera-tile]');
  assert.match(await page.locator('[data-camera-tile]').innerText(), /机房入口/);
  // 2) 实时预览（模拟摄像头）+ 隐私遮挡遮罩
  await page.click('[data-cam-preview]');
  await page.waitForFunction(() => { const v = document.querySelector('[data-cam-video]'); return !!(v && v.srcObject && v.readyState >= 2); }, null, { timeout: 15000 });
  assert.ok(await page.locator('[data-camera-tile] [data-mask-src] .monitor-mask-block').count() >= 1);
  // 3) 开始录像 → 加密分片上传 → 停止保存
  await page.click('[data-cam-record]');
  await page.waitForFunction(() => document.querySelector('[data-cam-record]')?.textContent.includes('停止录像'));
  await page.waitForTimeout(2800);
  await page.click('[data-cam-record]');
  await page.waitForFunction(() => document.querySelector('[data-cam-state]')?.textContent.includes('录像已保存'), null, { timeout: 20000 });
  // 4) 抓拍 AI 检测 → 生成烟火紧急事件 → 声光报警器开启
  await page.click('[data-cam-detect]');
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('AI 检测到'), null, { timeout: 15000 });
  assert.deepEqual(alarmCalls, [true]);
  // 5) 告警事件：确认风险 → 分派给 alice
  await page.click('[data-monitor-kpi="today"]');
  await page.waitForSelector('[data-event-filter-status]');
  assert.equal(await page.inputValue('[data-event-filter-status]'), 'today');
  await page.waitForSelector('[data-event-item]');
  const eventCard = page.locator('[data-event-item]').filter({ hasText: '烟火' }).first();
  assert.match(await eventCard.innerText(), /紧急/);
  await eventCard.locator('[data-event-open]').click();
  await page.waitForSelector('[data-event-detail]');
  await page.click('[data-event-confirm]');
  await page.waitForFunction(() => document.querySelector('[data-detail-status]')?.textContent.includes('已确认'));
  await page.selectOption('#mon-assign-assignee', 'alice');
  await page.fill('#mon-assign-note', '立即核查并拍照回复');
  await page.click('#mon-event-assign-submit');
  await page.waitForSelector('[data-event-rectification]');
  assert.match(await page.locator('[data-event-rectification]').innerText(), /alice/);
  // 6) 责任人 alice 提交整改（API），管理员刷新后复查通过 → 闭环，报警器关闭
  const eventId = await page.locator('[data-event-detail]').getAttribute('data-event-detail-id');
  const aliceSession = auth.login('alice', 'password123');
  assert.ok(aliceSession);
  const submit = await fetch(started.url + '/api/monitor', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'sfc_session=' + encodeURIComponent(aliceSession.token) }, body: JSON.stringify({ action: 'rectify-submit', id: eventId, note: '已现场整改' }) });
  assert.equal(submit.status, 200);
  await page.click('[data-events-refresh]');
  await page.waitForFunction((id) => { const el = document.querySelector('[data-event-item][data-event-id="' + id + '"]'); return el && el.getAttribute('data-event-status') === '待复查'; }, eventId);
  await page.click('[data-event-item][data-event-id="' + eventId + '"] [data-event-open]');
  await page.waitForSelector('[data-recheck-pass]');
  await page.fill('#mon-recheck-note', '复查通过');
  await page.click('[data-recheck-pass]');
  await page.waitForFunction(() => document.querySelector('[data-detail-status]')?.textContent.includes('已闭环'));
  assert.deepEqual(alarmCalls, [true, false]);
  // 7) 录像回放页：列表、播放地址（Range 206）与下载
  await page.click('[data-monitor-tab="records"]');
  await page.waitForSelector('[data-recording-row]');
  assert.match(await page.locator('[data-recording-row]').first().innerText(), /机房入口/);
  await page.click('[data-rec-play]');
  await page.waitForFunction(() => (document.querySelector('[data-rec-player]')?.getAttribute('src') || '').includes('/api/monitor/media/recording/'));
  assert.ok(await page.locator('[data-rec-download]').count() >= 1);
  const mediaStatus = await page.evaluate(async () => { const src = document.querySelector('[data-rec-player]').getAttribute('src'); const r = await fetch(src, { headers: { Range: 'bytes=0-3' } }); return { status: r.status, range: r.headers.get('content-range') }; });
  assert.equal(mediaStatus.status, 206);
  // 8) 对话式查询
  await page.click('[data-monitor-tab="query"]');
  await page.fill('#monitor-query-input', '今天有哪些异常事件？');
  await page.click('#monitor-query-send');
  await page.waitForSelector('[data-query-result]');
  assert.match(await page.locator('[data-query-answer]').innerText(), /烟火|机房/);
  // 9) 巡检与分析
  await page.click('[data-monitor-tab="patrol"]');
  assert.ok(Number(await page.locator('[data-monitor-kpi="today"] .monitor-kpi-value').innerText()) >= 1);
  await page.click('[data-patrol-create] summary');
  await page.fill('#mon-patrol-name', '每日安全巡检');
  await page.click('#mon-patrol-save');
  await page.waitForSelector('[data-patrol-row]');
  await page.click('[data-patrol-run]');
  await page.waitForSelector('[data-patrol-run-row]');
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 监控中心：传感器/门禁上报、值守终端确认告警与三维办公场景联动标记', { timeout: 180000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
    { username: 'guard', role: '设备助手', displayName: '值守员', department: '安保部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, monitorNotifier: { pushNotify: async () => true, emailNotify: null } });
  t.after(() => started.close());
  const admin = auth.login('admin', 'password123');
  const cookie = 'sfc_session=' + encodeURIComponent(admin.token);
  const call = async (body) => { const response = await fetch(started.url + '/api/monitor', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) }); const data = await response.json(); assert.equal(response.status, 200, JSON.stringify(data)); return data; };
  const zone = await call({ action: 'zone-save', name: '会议室', kind: '会议室', sceneZone: '会议室' });
  const cam = await call({ action: 'camera-save', name: '会议室摄像头', zoneId: zone.id, protocol: 'browser' });
  await call({ action: 'sensor-save', name: '会议室温度', zoneId: zone.id, type: '温度' });
  await call({ action: 'door-save', name: '会议室门', zoneId: zone.id, authorized: ['alice'] });
  await call({ action: 'event-create', cameraId: cam.id, type: '区域入侵', title: '会议室夜间入侵' });
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'admin');
  await page.click('a[href="#/monitor"]');
  await page.waitForSelector('[data-monitor-page]');
  await page.click('[data-monitor-tab="env"]');
  await page.waitForSelector('[data-sensor-row]');
  // 传感器演示上报 48℃ → 告警 + 环境异常事件
  await page.fill('[data-sensor-input]', '48');
  await page.click('[data-sensor-simulate]');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-sensor-status]')].some((el) => el.textContent.includes('告警')), null, { timeout: 15000 });
  // 门禁异常通行（名单外人员）
  await page.waitForSelector('[data-door-person]');
  await page.fill('[data-door-person]', 'bob');
  await page.click('[data-door-simulate]');
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('门禁异常'), null, { timeout: 15000 });
  // 生成值守终端令牌并在终端页确认告警
  await page.fill('#mon-terminal-name', '安保室终端');
  await page.click('#mon-terminal-create');
  await page.waitForSelector('[data-terminal-url]');
  const terminalUrl = await page.locator('[data-terminal-url]').getAttribute('href');
  assert.ok(terminalUrl.includes('/monitor-terminal.html?key='));
  const mobileCtx = await browser.newContext();
  const termPage = await mobileCtx.newPage();
  const mobileErrors = [];
  termPage.on('pageerror', (err) => mobileErrors.push(String(err)));
  await termPage.goto(terminalUrl);
  await termPage.waitForSelector('[data-terminal-alert]');
  assert.ok(await termPage.locator('[data-terminal-ack]').count() >= 1);
  await termPage.locator('[data-terminal-ack]').first().click();
  await termPage.waitForFunction(() => [...document.querySelectorAll('[data-terminal-alert]')].some((el) => el.getAttribute('data-terminal-alert-status') === '已确认'), null, { timeout: 15000 });
  await mobileCtx.close();
  assert.deepEqual(mobileErrors, [], '终端页异常：' + mobileErrors.join('；'));
  // 三维办公场景：显示监控标记（摄像头/传感器/门禁/告警），点击摄像头标记跳转监控中心并聚焦
  await page.goto(started.url + '/#/office');
  await page.waitForSelector('[data-monitor-layer]:not([hidden]) [data-scene-marker]');
  const markerKinds = await page.locator('[data-scene-marker]').evaluateAll((els) => els.map((el) => el.getAttribute('data-scene-kind')));
  for (const kind of ['camera', 'sensor', 'door', 'event']) assert.ok(markerKinds.includes(kind), '缺少三维标记：' + kind);
  await page.click('[data-scene-marker^="camera:"]');
  await page.waitForFunction(() => location.hash.startsWith('#/monitor?tab=live&camera='));
  await page.waitForSelector('[data-camera-tile].focused');
  // 空间联动页签：区域卡片与会议室状态
  await page.click('[data-monitor-tab="space"]');
  await page.waitForSelector('[data-space-zone]');
  assert.match(await page.locator('[data-space-zone]').first().innerText(), /会议室/);
  await page.waitForSelector('[data-space-room="会议室"]');
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

// ---------- v0.85 决策支持中心与协同通信中心 ----------
test('UI 决策支持中心：台账、方案对比、依据追溯、风险审查、AI 建议确认、转任务与复盘、通知联动', { timeout: 150000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'carol', role: '审计员', displayName: '审计员', department: '审计部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const sent = { push: 0, email: 0, sms: 0 };
  const commNotifier = {
    pushNotify: async () => { sent.push += 1; return true; },
    emailNotify: async () => { sent.email += 1; return { ok: true }; },
    smsNotify: async () => { sent.sms += 1; return { ok: true }; },
  };
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, commNotifier });
  t.after(() => started.close());
  const contractBody = '采购合同\n合同金额：500000元\n付款条件：验收合格后付款。\n交付日期：2026年12月25日';
  const docs = new Map([['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, documentHash: 'd-contract-v1', owner: 'alice', expires: '2027-12-31' }]]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, deleted: false, tainted: false, type: 'document' }));
  started.service.getDocument = (id) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    return doc;
  };
  const future = new Date(Date.now() + 28800000 + 5 * 86400000).toISOString().slice(0, 10);
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'alice');
  await page.click('a[href="#/decisions"]');
  await page.waitForSelector('[data-decision-page]');
  // 1) 新建决策事项台账
  await page.click('[data-decision-create] summary');
  await page.fill('#decision-title', '采购方式决策');
  await page.selectOption('#decision-owner', 'bob');
  await page.selectOption('#decision-coordinator', 'carol');
  await page.fill('#decision-due', future);
  await page.fill('#decision-background', '比较自建与采购两种方式，需满足交付周期要求。');
  await page.fill('#decision-expected', '成本降低 10 万元');
  await page.click('#decision-create-submit');
  await page.waitForFunction(() => document.querySelector('[data-decision-title]')?.textContent.includes('采购方式决策'));
  assert.match(await page.locator('[data-decision-status]').innerText(), /草稿/);
  assert.match(await page.locator('[data-decision-overview]').innerText(), /李娜/);
  // 2) 方案并列对比
  await page.click('[data-option-panel] summary');
  await page.fill('#decision-option-name', '自建');
  await page.fill('#decision-option-summary', '团队自研，安排阶段性验收');
  await page.fill('#decision-option-cost', '30');
  await page.fill('#decision-option-benefit', '40');
  await page.fill('#decision-option-duration', '15');
  await page.selectOption('#decision-option-risk', '低');
  await page.selectOption('#decision-option-compliance', '符合');
  await page.click('#decision-option-save');
  await page.waitForFunction(() => document.querySelectorAll('[data-option-row]').length === 1);
  await page.click('[data-option-panel] summary');
  await page.fill('#decision-option-name', '采购');
  await page.fill('#decision-option-summary', '外购成熟产品，需完成合规核验');
  await page.fill('#decision-option-cost', '50');
  await page.fill('#decision-option-benefit', '60');
  await page.fill('#decision-option-duration', '10');
  await page.selectOption('#decision-option-risk', '中');
  await page.selectOption('#decision-option-compliance', '待核');
  await page.click('#decision-option-save');
  await page.waitForFunction(() => document.querySelectorAll('[data-option-row]').length === 2);
  const optionTable = await page.locator('[data-option-table]').innerText();
  assert.match(optionTable, /自建/);
  assert.match(optionTable, /采购/);
  assert.match(optionTable, /第 1 名/);
  assert.match(await page.locator('[data-option-best]').innerText(), /自建/);
  // 3) 证据与依据追溯：关联文件、自动带出标题、引用原文、核验
  await page.click('[data-evidence-panel] summary');
  await page.selectOption('#decision-evidence-kind', '文件');
  await page.selectOption('#decision-evidence-ref', 'd-contract');
  await page.fill('#decision-evidence-quote', '验收合格后付款');
  await page.click('#decision-evidence-add');
  await page.waitForFunction(() => document.querySelectorAll('[data-evidence-row]').length === 1);
  assert.match(await page.locator('[data-evidence-row]').innerText(), /采购合同/);
  assert.match(await page.locator('[data-evidence-status]').innerText(), /未核验/);
  await page.click('[data-decision-evidence-verify]');
  await page.waitForFunction(() => document.querySelector('[data-evidence-status]')?.textContent.includes('已核验'));
  // 4) 决策风险审查
  await page.click('#decision-risk-review');
  await page.waitForSelector('[data-risk-review]');
  assert.ok(await page.locator('[data-finding]').count() >= 1);
  assert.match(await page.locator('[data-review-level]').innerText(), /需补充/);
  // 5) AI 辅助建议：展示依据与不确定项，不自动生效，待人工确认
  await page.click('#decision-ai-suggest');
  await page.waitForSelector('[data-suggestion]');
  assert.match(await page.locator('[data-suggestion-basis]').innerText(), /采购合同/);
  assert.match(await page.locator('[data-suggestion-uncertainties]').innerText(), /不构成正式决定/);
  assert.match(await page.locator('[data-suggestion]').innerText(), /自建/);
  assert.match(await page.locator('[data-decision-status]').innerText(), /待确认/);
  assert.equal(await page.locator('[data-decision-formal]').count(), 0, 'AI 建议不应自动形成正式决定');
  await page.click('#decision-accept-suggestion');
  await page.waitForSelector('[data-decision-formal]');
  await page.waitForFunction(() => document.querySelector('[data-decision-status]')?.textContent.includes('已决定'));
  assert.match(await page.locator('[data-decision-formal]').innerText(), /自建/);
  // 6) 决策转执行任务与进度跟踪
  await page.click('[data-task-panel] summary');
  await page.fill('#decision-task-title', '完成供应商比价评审');
  await page.selectOption('#decision-task-assignee', 'bob');
  await page.fill('#decision-task-due', future);
  await page.fill('#decision-task-note', '提交评审记录与比价表');
  await page.click('#decision-task-create');
  await page.waitForFunction(() => document.querySelectorAll('[data-task-row]').length === 1);
  await page.waitForFunction(() => document.querySelector('[data-decision-status]')?.textContent.includes('执行中'));
  assert.match(await page.locator('[data-task-row]').innerText(), /完成供应商比价评审/);
  assert.match(await page.locator('[data-task-row]').innerText(), /李娜/);
  await page.selectOption('[data-task-status-select]', '已完成');
  await page.fill('[data-task-result-input]', '评审通过，成本降低 12 万元');
  await page.click('[data-task-save]');
  await page.waitForFunction(() => document.querySelector('[data-task-row]')?.getAttribute('data-task-status') === '已完成');
  assert.match(await page.locator('[data-task-row]').innerText(), /100%/);
  assert.match(await page.locator('[data-task-row]').innerText(), /评审通过，成本降低 12 万元/);
  // 7) 完成事项与决策复盘
  await page.click('#decision-complete');
  await page.waitForFunction(() => document.querySelector('[data-decision-status]')?.textContent.includes('已完成'));
  await page.fill('#decision-retro-actual', '成本持平');
  await page.selectOption('#decision-retro-rating', '4');
  await page.fill('#decision-retro-lessons', '提前锁定供应商报价');
  await page.click('#decision-retro-save');
  await page.waitForFunction(() => document.querySelector('[data-decision-status]')?.textContent.includes('已复盘'));
  await page.waitForSelector('[data-retro-item]');
  const retroText = await page.locator('[data-retro-item]').innerText();
  assert.match(retroText, /4 \/ 5/);
  assert.match(retroText, /提前锁定供应商报价/);
  assert.match(retroText, /存在差异/);
  assert.match(await page.locator('[data-decision-events]').innerText(), /完成决策复盘/);
  // 8) 通知联动：决策通知与任务通知进入协同通信中心（送达状态可见）
  await page.locator('[data-decision-page] .collab-head a[href="#/communications"]').click();
  await page.waitForSelector('[data-comm-page]');
  await page.waitForSelector('[data-comm-inbox]');
  const notifyText = await page.locator('[data-comm-notify]').innerText();
  assert.match(notifyText, /决策已形成：采购方式决策/);
  assert.match(notifyText, /决策执行任务：完成供应商比价评审/);
  assert.ok(sent.push + sent.email >= 1, '重要决策/任务通知应按紧急程度路由外部通道');
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 协同通信中心：统一消息、业务会话关联决策、通知路由/失败补发/高敏感提示、群组与审计', { timeout: 150000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'dave', role: '员工', displayName: '赵强', department: '市场部', salt, hash },
    { username: 'eve', role: '员工', displayName: '陈静', department: '采购部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const state = { smsResult: false };
  const commNotifier = {
    pushNotify: async () => true,
    emailNotify: async () => ({ ok: true }),
    smsNotify: async () => state.smsResult,
  };
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, commNotifier });
  t.after(() => started.close());
  const future = new Date(Date.now() + 28800000 + 5 * 86400000).toISOString().slice(0, 10);
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'alice');
  // 预置一个已决定并带执行任务的决策事项（用于统一消息与业务会话关联）
  const decisionId = await page.evaluate(async (due) => {
    const call = async (body) => {
      const response = await fetch('/api/decision', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) throw new Error((data.error && data.error.message) || 'HTTP ' + response.status);
      return data;
    };
    const created = await call({ action: 'create', title: '采购方式决策', owner: 'alice', due });
    await call({ action: 'decide', id: created.id, decision: '采用自建方案，由张伟牵头实施。' });
    await call({ action: 'task-create', decisionId: created.id, title: '准备决策材料', assignee: 'alice', due });
    return created.id;
  }, future);
  // 1) 从决策详情进入协同通信并发起关联业务会话
  await page.goto(started.url + '/#/decisions?id=' + encodeURIComponent(decisionId));
  await page.waitForFunction(() => document.querySelector('[data-decision-title]')?.textContent.includes('采购方式决策'));
  await page.click('[data-decision-discuss]');
  await page.waitForFunction(() => location.hash.startsWith('#/communications'));
  await page.waitForSelector('[data-thread-create][open]');
  assert.match(await page.inputValue('#comm-thread-title'), /采购方式决策/);
  assert.equal(await page.inputValue('#comm-thread-topic'), 'decision');
  assert.equal(await page.inputValue('#comm-thread-topic-ref'), decisionId);
  await page.check('[data-thread-participant][value="bob"]');
  await page.fill('#comm-thread-first', '请核对方案报价与交付周期');
  await page.click('#comm-thread-create-submit');
  await page.waitForSelector('[data-thread-detail]');
  const detailText = await page.locator('[data-thread-detail]').innerText();
  assert.match(detailText, /关于「采购方式决策」的讨论/);
  assert.match(detailText, /采购方式决策/);
  assert.match(detailText, /请核对方案报价与交付周期/);
  assert.match(detailText, /仅参与人/);
  assert.ok(await page.locator('[data-thread-open]').count() >= 1);
  // 2) 统一消息中心：汇总决策执行任务与通知送达状态
  await page.click('[data-comm-tab="inbox"]');
  await page.waitForSelector('[data-comm-inbox]');
  await page.waitForSelector('[data-inbox-item]');
  await page.getByPlaceholder('搜索待办标题或内容').fill('无匹配待办测试');
  assert.equal(await page.locator('[data-inbox-item]:visible').count(), 0);
  await page.locator('[data-comm-inbox] .center-filter button').click();
  await page.waitForSelector('[data-inbox-item]');
  const inboxText = await page.locator('[data-comm-inbox]').innerText();
  assert.match(inboxText, /决策执行/);
  assert.match(inboxText, /准备决策材料/);
  // 3) 普通通知：仅站内，已送达 → 接收人已读（此处发给 alice 自己以验证已读操作）
  await page.click('[data-notify-panel] summary');
  await page.check('[data-notify-recipient][value="alice"]');
  await page.fill('#comm-notify-title', '自测通知');
  await page.fill('#comm-notify-body', '请查收周报');
  await page.fill('#comm-notify-link', '#/dashboard');
  await page.selectOption('#comm-notify-urgency', '普通');
  await page.click('#comm-notify-send');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-notify-row]')].some((row) => row.textContent.includes('自测通知') && row.getAttribute('data-notify-status') === '已送达'));
  const selfRow = page.locator('[data-notify-row]').filter({ hasText: '自测通知' }).first();
  await selfRow.locator('[data-notify-read]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-notify-row]')].some((row) => row.textContent.includes('自测通知') && row.getAttribute('data-notify-status') === '已读'));
  // 4) 紧急通知：站内/推送/邮件/短信四通道，短信失败 → 补发成功
  await page.click('[data-notify-panel] summary');
  await page.check('[data-notify-recipient][value="bob"]');
  await page.fill('#comm-notify-title', '紧急停电通知');
  await page.fill('#comm-notify-body', '今晚 22:00 停机维护');
  await page.fill('#comm-notify-link', '#/monitor');
  await page.selectOption('#comm-notify-urgency', '紧急');
  await page.click('#comm-notify-send');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-notify-row]')].filter((row) => row.textContent.includes('紧急停电通知')).length === 4, null, { timeout: 15000 });
  const urgentStatuses = await page.evaluate(() => [...document.querySelectorAll('[data-notify-row]')].filter((row) => row.textContent.includes('紧急停电通知')).map((row) => ({ status: row.getAttribute('data-notify-status'), text: row.textContent })));
  assert.ok(urgentStatuses.some((row) => row.text.includes('站内') && row.status === '已送达'));
  assert.ok(urgentStatuses.some((row) => row.text.includes('推送') && row.status === '已送达'));
  assert.ok(urgentStatuses.some((row) => row.text.includes('邮件') && row.status === '已送达'));
  assert.ok(urgentStatuses.some((row) => row.text.includes('短信') && row.status === '失败'));
  state.smsResult = true;
  const failedRow = page.locator('[data-notify-row][data-notify-status="失败"]').filter({ hasText: '紧急停电通知' }).first();
  await failedRow.locator('[data-notify-resend]').click();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-notify-row]')].filter((row) => row.textContent.includes('紧急停电通知'));
    return rows.length === 4 && rows.every((row) => row.getAttribute('data-notify-status') === '已送达');
  }, null, { timeout: 10000 });
  // 5) 高敏感通知：只保存/发送提示与受控链接，正文不进入通知
  await page.click('[data-notify-panel] summary');
  await page.check('[data-notify-recipient][value="bob"]');
  await page.fill('#comm-notify-title', '并购底价');
  await page.fill('#comm-notify-body', '机密正文：收购底价 1000 万元，不得外传');
  await page.fill('#comm-notify-link', '#/decisions?id=SEC-1');
  await page.selectOption('#comm-notify-urgency', '紧急');
  await page.selectOption('#comm-notify-level', '机密');
  await page.click('#comm-notify-send');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-notify-row]')].filter((row) => row.textContent.includes('并购底价')).length === 4, null, { timeout: 15000 });
  const secretRows = await page.evaluate(() => [...document.querySelectorAll('[data-notify-row]')].filter((row) => row.textContent.includes('并购底价')).map((row) => row.textContent));
  assert.ok(secretRows.every((text) => !text.includes('1000 万元')), '通知界面不应出现高敏感正文');
  assert.ok(secretRows.every((text) => text.includes('高敏感通知') && text.includes('#/decisions?id=SEC-1')));
  // 6) 业务会话：参与人回复并通知、会话设置加入 dave
  // 重新进入页面，确保从会话列表打开会话（避免复用创建后的详情状态）
  await page.goto(started.url + '/#/communications');
  await page.reload();
  await page.waitForSelector('[data-comm-page]');
  await page.click('[data-comm-tab="threads"]');
  await page.waitForSelector('[data-thread-list]');
  await page.locator('[data-thread-open]').first().click();
  await page.waitForSelector('[data-message-form]');
  await page.fill('#comm-message-body', '已核对，同意自建方案');
  await page.check('#comm-message-notify');
  await page.click('#comm-message-send');
  await page.waitForFunction(() => document.querySelectorAll('[data-thread-message]').length >= 2);
  assert.match(await page.locator('[data-thread-messages]').innerText(), /已核对，同意自建方案/);
  await page.click('[data-thread-settings] summary');
  await page.check('[data-thread-edit-participant][value="dave"]');
  await page.click('#comm-thread-settings-save');
  await page.waitForFunction(() => document.querySelector('[data-thread-detail]')?.textContent.includes('赵强'));
  // 7) 通讯录与群组：按部门查找、新建群组
  await page.click('[data-comm-tab="directory"]');
  await page.waitForSelector('[data-comm-directory]');
  await page.fill('#comm-directory-search', '财务');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-directory-row]')].filter((row) => !row.hidden).length === 1);
  assert.match(await page.locator('[data-directory-row]:not([hidden])').innerText(), /李娜/);
  await page.fill('#comm-directory-search', '');
  await page.click('[data-group-panel] summary');
  await page.fill('#comm-group-name', '采购评审组');
  await page.fill('#comm-group-dept', '采购部');
  await page.check('[data-group-member][value="bob"]');
  await page.click('#comm-group-save');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-group-row]')].some((row) => row.textContent.includes('采购评审组')));
  assert.match(await page.locator('[data-group-row]').first().innerText(), /李娜/);
  // 8) 通信审计：记录通知、会话与消息；普通员工不显示过期清理
  await page.click('[data-comm-tab="audit"]');
  await page.waitForSelector('[data-audit-table]');
  await page.waitForSelector('[data-audit-row]');
  const auditText = await page.locator('[data-audit-table]').innerText();
  assert.match(auditText, /发送业务通知/);
  assert.match(auditText, /创建业务会话/);
  assert.match(auditText, /发送会话消息/);
  assert.match(auditText, /补发协同通知/);
  assert.equal(await page.locator('[data-comm-purge-expired]').count(), 0);
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

// ---------- v0.86 智能中枢 ----------
test('UI 智能中枢：上下文、证据链问答、多智能体、反馈、主动助手确认、任务规划授权执行、偏好与质量评测', { timeout: 180000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const commNotifier = { pushNotify: async () => true, emailNotify: async () => ({ ok: true }), smsNotify: async () => ({ ok: true }) };
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, commNotifier });
  t.after(() => started.close());
  const dayOffset = (days) => new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
  const cnDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${y}年${m}月${d}日`; };
  const delivery = dayOffset(2);
  const contractBody = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同金额：500000元', '预算金额：400000元', '付款条件：合同签订后支付全部货款。', `交付日期：${cnDate(delivery)}`, '联系电话：13800138000', '乙方不承担任何责任。'].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 'secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const db = started.service.store.db;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)')
    .run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  db.prepare('INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(-1), '付款条件：合同签订后支付全部货款。', 6, 0, '', now, now);
  db.prepare('INSERT INTO monitor_zones(id,name,kind,level,notice,retention_days,scene_zone,audio_allowed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('z1', '机房', '机房', '内部', '监控告知', 30, '', 0, now, now);
  db.prepare('INSERT INTO monitor_grants(zone_id,subject_type,subject,can_live,can_playback,can_download,granted_by,created) VALUES (?,?,?,?,?,?,?,?)')
    .run('z1', 'user', 'alice', 1, 1, 0, 'admin', now);
  db.prepare('INSERT INTO monitor_events(id,camera_id,camera_name,zone_id,type,level,title,description,confidence,source,bbox,snapshot_sha,occurred_at,status,related_standards,case_id,retention_days,created_by,created,updated,confirmed_by,confirmed_at,closed_at,close_note,ignored_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ev-1', '', '', 'z1', '烟雾', '一般', '机房烟雾告警', '烟感触发', 0.9, 'manual', '[]', '', now, '已派发', '[]', '', 30, 'admin', now, now, '', '', '', '', '');
  db.prepare('INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,note,created_by,created,updated,done_at,recheck_by,recheck_at,recheck_note,notified_day,remind_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('r-1', 'ev-1', '更换机房烟感', 'alice', dayOffset(-1), '待整改', '', 'admin', now, now, '', '', '', '', '', 0);
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/intel');
  await page.waitForSelector('[data-intel-page]');
  await page.waitForFunction(() => /待确认提醒/.test(document.querySelector('[data-intel-stats]')?.textContent || ''));

  // 1) 业务上下文（按权限）
  await page.click('[data-intel-context]');
  await page.waitForSelector('[data-intel-context-panel]');
  const contextText = await page.locator('[data-intel-context-panel]').innerText();
  assert.match(contextText, /采购合同/);
  assert.match(contextText, /采购管理办法/);
  assert.ok(!contextText.includes('涉密底价测算'), '上下文不应包含机密文档');
  assert.ok(!contextText.includes('123 万'));

  // 2) 证据链问答
  await page.fill('#intel-question', '采购合同的预算金额和合同金额有没有超预算，依据什么制度？');
  await page.click('#intel-ask-submit');
  await page.waitForSelector('[data-intel-answer]');
  await page.waitForFunction(() => /预算金额/.test(document.querySelector('[data-answer-summary]')?.textContent || '') || /超预算/.test(document.querySelector('[data-answer-summary]')?.textContent || ''));
  assert.match(await page.locator('[data-answer-summary]').innerText(), /超预算|100000/);
  const factsText = await page.locator('[data-answer-facts]').innerText();
  assert.match(factsText, /预算金额/);
  assert.match(factsText, /第 5 行/);
  const policyText = await page.locator('[data-answer-policies]').innerText();
  assert.match(policyText, /采购管理办法/);
  assert.match(policyText, /v3/);
  assert.match(policyText, /2026-01-01/);
  assert.match(policyText, /第 2 行/);
  const overItem = page.locator('[data-answer-inference][data-inference-rule="budget.overspend"]').first();
  await overItem.waitFor();
  assert.match(await overItem.innerText(), /100000/);
  assert.match(await page.locator('[data-answer-toVerify]').innerText(), /待核实/);

  // 3) 反馈学习（驳回）
  await overItem.locator('[data-feedback-reason]').fill('已补充预算调整审批');
  await overItem.locator('[data-intel-feedback][data-verdict="rejected"]').click();
  await page.waitForFunction(() => /已反馈：驳回/.test(document.querySelector('[data-answer-inference][data-inference-rule="budget.overspend"]')?.textContent || ''));

  // 4) 多智能体分工
  await page.check('#intel-agents');
  await page.fill('#intel-question', '请从法务、财务、合规、信息安全角度审查采购合同风险');
  await page.click('#intel-ask-submit');
  await page.waitForSelector('[data-answer-agents]');
  assert.equal(await page.locator('[data-agent-role]').count(), 4);
  const agentText = await page.locator('[data-answer-agents]').innerText();
  assert.match(agentText, /法务/); assert.match(agentText, /财务/); assert.match(agentText, /合规/); assert.match(agentText, /信息安全/);
  assert.ok(await page.locator('[data-agent-consensus]').count() === 1 && await page.locator('[data-agent-disputes]').count() === 1);
  assert.match(agentText, /13800138000|缺失|付款/);

  // 5) 不确定性追问（涉密问题不泄露）
  await page.uncheck('#intel-agents');
  await page.fill('#intel-question', '涉密底价测算的底价是多少？');
  await page.click('#intel-ask-submit');
  await page.waitForSelector('[data-answer-followups]');
  assert.match(await page.locator('[data-answer-summary]').innerText(), /信息不足/);
  const secretFacts = await page.locator('[data-answer-facts]').innerText();
  assert.ok(!secretFacts.includes('123 万'));
  assert.match(secretFacts, /暂无可回溯/);

  // 6) 主动助手：扫描、确认并通知、忽略
  await page.click('[data-intel-tab="alerts"]');
  await page.waitForSelector('[data-intel-scan]');
  await page.click('[data-intel-scan]');
  await page.waitForSelector('[data-alert-card]');
  const alertRules = await page.evaluate(() => [...document.querySelectorAll('[data-alert-card]')].map((el) => el.getAttribute('data-alert-rule')));
  for (const rule of ['budget.overspend', 'obligation.due', 'rectification.overdue']) assert.ok(alertRules.includes(rule), '缺少提醒 ' + rule + '：' + alertRules.join(','));
  const budgetCard = page.locator('[data-alert-card][data-alert-rule="budget.overspend"]').first();
  await budgetCard.locator('[data-alert-assignee]').selectOption('bob');
  await budgetCard.locator('[data-alert-confirm]').click();
  await page.waitForFunction(() => document.querySelector('[data-alert-card][data-alert-rule="budget.overspend"]')?.getAttribute('data-alert-status') === '已确认');
  const obligationCard = page.locator('[data-alert-card][data-alert-rule="obligation.due"]').first();
  await obligationCard.locator('[data-alert-ignore]').click();
  await page.waitForFunction(() => document.querySelector('[data-alert-card][data-alert-rule="obligation.due"]')?.getAttribute('data-alert-status') === '已忽略');
  const alertText = await page.locator('[data-alert-list]').innerText();
  assert.match(alertText, /预算超支/);
  assert.match(alertText, /处理建议/);
  assert.match(alertText, /原文事实/);

  // 7) 任务规划：逐步授权、未授权拦截、高风险二次确认、结果可复核
  await page.click('[data-intel-tab="plans"]');
  await page.waitForSelector('#intel-plan-goal');
  await page.fill('#intel-plan-goal', '准备项目评审材料');
  await page.click('#intel-plan-create');
  await page.waitForSelector('[data-plan-detail]');
  const steps = page.locator('[data-plan-step]');
  assert.ok(await steps.count() >= 4);
  assert.equal(await page.locator('[data-plan-step][data-step-status="待授权"]').count(), await steps.count());
  const firstStep = steps.first();
  await firstStep.locator('[data-step-authorize]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-step]')?.getAttribute('data-step-status') === '已授权');
  await page.locator('[data-plan-step]').first().locator('[data-step-execute]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-step]')?.getAttribute('data-step-status') === '已执行');
  assert.match(await page.locator('[data-plan-step]').first().locator('[data-step-result]').innerText(), /业务上下文|文档/);
  const highStep = page.locator('[data-plan-step][data-step-risk="高"]').first();
  await highStep.locator('[data-step-authorize]').click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('[data-plan-step][data-step-risk="高"]').first().getAttribute('data-step-status'), '待授权');
  await page.locator('[data-plan-step][data-step-risk="高"]').first().locator('[data-step-confirm]').check();
  await page.locator('[data-plan-step][data-step-risk="高"]').first().locator('[data-step-authorize]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-step][data-step-risk="高"]')?.getAttribute('data-step-status') === '已授权');
  await page.locator('[data-plan-step][data-step-risk="高"]').first().locator('[data-step-execute]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-step][data-step-risk="高"]')?.getAttribute('data-step-status') === '已执行');
  assert.match(await page.locator('[data-plan-step][data-step-risk="高"]').first().locator('[data-step-result]').innerText(), /不构成正式决定|决策支持/);

  // 8) 企业偏好
  await page.click('[data-intel-tab="prefs"]');
  await page.waitForSelector('[data-prefs-form]');
  assert.equal(await page.locator('#intel-pref-scope').count(), 0, '普通员工不应看到部门偏好范围');
  await page.selectOption('#intel-pref-style', '要点清单');
  await page.selectOption('#intel-pref-detail', '简要');
  await page.selectOption('#intel-pref-template', '项目评审');
  await page.click('#intel-prefs-save');
  await page.waitForFunction(() => /当前偏好模板：项目评审/.test(document.querySelector('[data-intel-stats]')?.textContent || ''));

  // 9) 持续质量评测
  await page.click('[data-intel-tab="eval"]');
  await page.waitForSelector('[data-intel-eval-run]');
  await page.click('[data-intel-eval-run]');
  await page.waitForSelector('[data-eval-result]');
  assert.match(await page.locator('[data-eval-accuracy]').innerText(), /100%/);
  assert.match(await page.locator('[data-eval-citations]').innerText(), /100%/);
  assert.match(await page.locator('[data-eval-fp]').innerText(), /^0/);
  assert.equal(await page.locator('[data-eval-case]').count(), 9);
  assert.equal(await page.locator('[data-eval-case][data-eval-passed="true"]').count(), 9);
  assert.equal(await page.locator('[data-eval-history] tbody tr').count(), 1);
  assert.match(await page.locator('[data-feedback-summary]').innerText(), /驳回 1/);
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 智能中枢：机密不越界、部门默认偏好与个人偏好隔离', { timeout: 90000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: '采购合同\n合同金额：100元', expires: '', documentHash: 'c1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 's1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const browser = await launch(t);
  const alice = await browser.newPage();
  alice.setDefaultTimeout(10000);
  const errors = [];
  alice.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(alice, started.url, 'alice');
  await alice.goto(started.url + '/#/intel');
  await alice.waitForSelector('[data-intel-page]');
  await alice.fill('#intel-question', '涉密底价测算的底价是多少？');
  await alice.click('#intel-ask-submit');
  await alice.waitForSelector('[data-answer-followups]');
  assert.match(await alice.locator('[data-answer-summary]').innerText(), /信息不足/);
  assert.match(await alice.locator('[data-answer-facts]').innerText(), /暂无可回溯/);
  const pageText = await alice.locator('[data-intel-page]').innerText();
  assert.ok(!pageText.includes('123 万'), '员工页面不应出现机密正文');
  await alice.click('[data-intel-tab="prefs"]');
  await alice.waitForSelector('[data-prefs-form]');
  assert.equal(await alice.locator('#intel-pref-scope').count(), 0);

  const admin = await browser.newPage();
  admin.setDefaultTimeout(10000);
  admin.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(admin, started.url, 'admin');
  await admin.goto(started.url + '/#/intel');
  await admin.waitForSelector('[data-intel-page]');
  await admin.click('[data-intel-tab="prefs"]');
  await admin.waitForSelector('#intel-pref-scope');
  await admin.selectOption('#intel-pref-scope', 'department');
  await admin.selectOption('#intel-pref-department', '采购部');
  await admin.selectOption('#intel-pref-template', '会议纪要');
  await admin.selectOption('#intel-pref-detail', '详细');
  await admin.click('#intel-prefs-save');
  let effective = null;
  for (let i = 0; i < 20; i += 1) {
    effective = await alice.evaluate(async () => {
      const response = await fetch('/api/intel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'preferences-get' }) });
      return (await response.json()).effective;
    });
    if (effective && effective.template === '会议纪要') break;
    await alice.waitForTimeout(200);
  }
  assert.equal(effective.template, '会议纪要');
  assert.equal(effective.detailLevel, '详细');
  // 管理员上下文可见机密（仅管理员）
  const adminCtx = await admin.evaluate(async () => {
    const response = await fetch('/api/intel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'context' }) });
    return (await response.json()).context;
  });
  assert.ok(adminCtx.objects.documents.some((d) => d.title === '涉密底价测算'));
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

// ---------- v0.87 智能体中心 ----------
test('UI 智能体中心：广场/自定义/版本、记忆、总控任务与审批、讨论、简报与自主任务、工作流、学习评测', { timeout: 180000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const commNotifier = { pushNotify: async () => true, emailNotify: async () => ({ ok: true }), smsNotify: async () => ({ ok: true }) };
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, commNotifier });
  t.after(() => started.close());
  const dayOffset = (days) => new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
  const cnDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${y}年${m}月${d}日`; };
  const delivery = dayOffset(2);
  const contractBody = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同编号：HT-2026-001', '合同金额：500000元', '预算金额：400000元', '付款条件：合同签订后支付全部货款。', `交付日期：${cnDate(delivery)}`, '联系电话：13800138000', '乙方不承担任何责任。'].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote1', { id: 'd-quote1', title: '报价单A', level: '公开', body: '报价单\n供应商：甲公司\n合计：490000元', expires: '', documentHash: 'q1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote2', { id: 'd-quote2', title: '报价单B', level: '公开', body: '报价单\n供应商：乙公司\n合计：510000元', expires: '', documentHash: 'q2', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 'secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const db = started.service.store.db;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)').run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  db.prepare('INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(1), '付款条件：合同签订后支付全部货款。', 7, 0, '', now, now);
  db.prepare('INSERT INTO monitor_zones(id,name,kind,level,notice,retention_days,scene_zone,audio_allowed,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)').run('z1', '机房', '机房', '内部', '监控告知', 30, '', 0, now, now);
  db.prepare('INSERT INTO monitor_grants(zone_id,subject_type,subject,can_live,can_playback,can_download,granted_by,created) VALUES (?,?,?,?,?,?,?,?)').run('z1', 'user', 'alice', 1, 1, 0, 'admin', now);
  db.prepare('INSERT INTO monitor_events(id,camera_id,camera_name,zone_id,type,level,title,description,confidence,source,bbox,snapshot_sha,occurred_at,status,related_standards,case_id,retention_days,created_by,created,updated,confirmed_by,confirmed_at,closed_at,close_note,ignored_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('ev-1', '', '', 'z1', '烟雾', '一般', '机务烟雾告警', '烟感触发', 0.9, 'manual', '[]', '', now, '已派发', '[]', '', 30, 'admin', now, now, '', '', '', '', '');
  db.prepare('INSERT INTO monitor_rectifications(id,event_id,title,assignee,due,status,note,created_by,created,updated,done_at,recheck_by,recheck_at,recheck_note,notified_day,remind_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('r-1', 'ev-1', '更换机房烟感', 'alice', dayOffset(-1), '待整改', '', 'admin', now, now, '', '', '', '', '', 0);
  db.prepare('INSERT INTO monitor_sensors(id,name,zone_id,type,unit,value,status,min,max,token,enabled,last_seen,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('s-1', '机房温度', 'z1', '温度', '℃', 98, '正常', 0, 100, 'sensor-token-1', 1, now, now, now);
  for (const value of [80, 86, 92, 98]) db.prepare('INSERT INTO monitor_sensor_readings(sensor_id,value,status,created) VALUES (?,?,?,?)').run('s-1', value, '正常', now);
  db.prepare('INSERT INTO monitor_cameras(id,name,zone_id,protocol,status,token,created,updated) VALUES (?,?,?,?,?,?,?,?)').run('cam-1', '机房摄像头', 'z1', 'browser', 'offline', 'cam-token-1', now, now);
  db.prepare(`INSERT INTO meetings(id,title,level,status,scheduled_at,owner,chair,location,agenda,participants,case_id,retention_days,materials,archived,archive_digest,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('m-c1', '采购评审会', '内部', '草稿', dayOffset(1) + 'T14:00:00.000Z', 'alice', 'alice', '会议室B', '日程冲突测试', JSON.stringify(['alice']), '', 90, '[]', 0, '', now, now);
  db.prepare(`INSERT INTO meetings(id,title,level,status,scheduled_at,owner,chair,location,agenda,participants,case_id,retention_days,materials,archived,archive_digest,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('m-c2', '周例会', '内部', '草稿', dayOffset(1) + 'T14:20:00.000Z', 'alice', 'alice', '会议室B', '日程冲突测试', JSON.stringify(['alice']), '', 90, '[]', 0, '', now, now);
  db.prepare(`INSERT INTO comm_notifications(id,recipient,channel,category,title,body,link,urgency,level,sensitive,status,error,attempts,source_type,source_id,created_by,created,updated,delivered_at,read_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('ntf-1', 'alice', '站内', '业务通知', '待阅通知', '请查收', '', '普通', '内部', 0, '已送达', '', 1, 'manual', '', 'admin', now, now, now, '');

  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/agents');
  await page.waitForSelector('[data-agent-page]');
  await page.waitForFunction(() => /智能体 18/.test(document.querySelector('[data-agent-stats]')?.textContent || ''));

  // 1) 智能体广场：收藏、自定义、测试、编辑版本、回滚
  await page.waitForSelector('[data-agent-card]');
  assert.ok(await page.locator('[data-agent-card]').count() >= 18);
  assert.equal(await page.locator('[data-edge-agent]').count(), 6);
  await page.locator('[data-agent-card][data-agent-id="legal"] [data-agent-favorite]').click();
  await page.waitForFunction(() => /已收藏/.test(document.querySelector('[data-agent-card][data-agent-id="legal"]')?.textContent || ''));
  const agentFilter = page.getByLabel('全部智能体', { exact: true });
  await agentFilter.selectOption('我的收藏');
  assert.equal(await page.locator('[data-agent-card]:visible').count(), 1);
  await page.locator('[data-agent-card][data-agent-id="legal"]').waitFor();
  await agentFilter.selectOption('');
  await page.click('[data-agent-new]');
  await page.fill('#agent-form-name', '采购比价助手');
  await page.fill('#agent-form-role', '采购');
  await page.fill('#agent-form-duty', '整理报价并提示比价缺口');
  await page.fill('#agent-form-prompt', '只做只读比价分析，不指定供应商，不自动外发');
  await page.check('[data-agent-skill][value="finance.compare"]');
  await page.check('[data-agent-skill][value="evidence.ask"]');
  await page.click('#agent-save-submit');
  await page.waitForSelector('[data-agent-detail-panel]');
  const customId = await page.locator('[data-agent-detail-panel]').getAttribute('data-agent-detail-id');
  assert.ok(customId && customId.startsWith('AG-'), '应生成自定义智能体 ID');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-agent-card]')].some((el) => el.textContent.includes('采购比价助手')));
  // 测试夹具
  await page.fill('#agent-test-goal', '采购合同报价对比');
  await page.locator(`[data-agent-card][data-agent-id="${customId}"] [data-agent-test-open]`).click();
  await page.waitForSelector('[data-agent-test-result]');
  assert.equal(await page.locator('[data-agent-test-skill]').count(), 2);
  assert.equal(await page.locator('[data-agent-test-skill][data-test-status="已执行"]').count(), 2);
  // 编辑 → v2
  await page.locator(`[data-agent-card][data-agent-id="${customId}"] [data-agent-edit]`).click();
  await page.waitForSelector('#agent-form-name');
  await page.fill('#agent-form-name', '采购比价助手V2');
  await page.click('#agent-save-submit');
  await page.waitForFunction((id) => { const el = document.querySelector(`[data-agent-card][data-agent-id="${id}"]`); return el && el.textContent.includes('采购比价助手V2') && el.textContent.includes('v2'); }, customId);
  // 版本历史与回滚 → v3（名称回到 v1）
  await page.locator(`[data-agent-card][data-agent-id="${customId}"] [data-agent-detail]`).click();
  await page.waitForSelector('[data-agent-detail-panel]');
  assert.ok(await page.locator('[data-agent-version]').count() >= 2);
  await page.locator(`[data-agent-rollback="${customId}:1"]`).click();
  await page.waitForFunction(() => /当前 v3/.test(document.querySelector('[data-agent-detail-panel]')?.textContent || ''));
  assert.match(await page.locator('[data-agent-detail-panel]').innerText(), /采购比价助手/);

  // 2) 长期记忆
  await page.click('[data-agent-tab="memory"]');
  await page.waitForSelector('[data-memory-form]');
  await page.selectOption('#memory-category', '写作偏好');
  await page.fill('#memory-title', '写作偏好');
  await page.fill('#memory-content', '采购合同审查先写结论再列依据');
  await page.click('#memory-save');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-memory-card]')].some((el) => el.textContent.includes('采购合同审查先写结论')));
  assert.equal(await page.locator('[data-memory-card][data-memory-scope="personal"]').count(), 1);

  // 3) 协同任务：总控拆解 → 执行到 L4 暂停 → 二次确认 → 完成 → 自我检查 → 反馈
  await page.click('[data-agent-tab="runs"]');
  await page.waitForSelector('#agent-run-goal');
  await page.fill('#agent-run-goal', '帮我准备下周的采购项目评审会议');
  await page.click('#agent-run-create');
  await page.waitForSelector('[data-run-detail][data-run-status="待确认"]');
  assert.equal(await page.locator('[data-run-step]').count(), 11);
  await page.click('[data-run-execute]');
  await page.waitForSelector('[data-run-detail][data-run-status="等待审批"]');
  assert.equal(await page.locator('[data-run-step][data-step-status="已执行"]').count(), 9);
  const l4Step = page.locator('[data-run-step][data-step-skill="outward.send"]');
  assert.equal(await l4Step.getAttribute('data-step-status'), '待审批');
  await l4Step.locator('[data-step-confirm]').check();
  await l4Step.locator('[data-run-approve]').click();
  await page.waitForSelector('[data-run-step][data-step-skill="outward.send"][data-step-status="待执行"]');
  await page.click('[data-run-execute]');
  await page.waitForSelector('[data-run-detail][data-run-status="已完成"]');
  await page.waitForSelector('[data-selfcheck]');
  assert.equal(await page.locator('[data-selfcheck]').getAttribute('data-selfcheck-passed'), 'true');
  assert.equal(await page.locator('[data-selfcheck-check]').count(), 7);
  const l4Text = await page.locator('[data-run-step][data-step-skill="outward.send"]').innerText();
  assert.match(l4Text, /L4|不会自动外发|审批/);
  await page.fill('[data-run-feedback-reason]', '缺少供应商报价对比');
  await page.click('[data-run-feedback="rejected"]');
  await page.waitForSelector('[data-learning-created]');
  assert.match(await page.locator('[data-learning-created]').innerText(), /待审核/);
  // 讨论与反向验证
  await page.fill('#agent-discussion-subject', '审查采购合同风险');
  await page.click('#agent-discussion-submit');
  await page.waitForSelector('[data-discussion-result]');
  assert.ok(await page.locator('[data-discussion-opinion]').count() >= 3);
  assert.match(await page.locator('[data-redteam]').innerText(), /反向核验/);
  const synth = await page.locator('[data-discussion-synthesis]').innerText();
  assert.match(synth, /综合建议/);
  assert.match(synth, /不构成正式决定/);

  // 4) 主动工作：简报与定时任务
  await page.click('[data-agent-tab="proactive"]');
  await page.waitForSelector('[data-brief-load]');
  await page.click('[data-brief-load]');
  await page.waitForSelector('[data-brief]');
  assert.match(await page.locator('[data-brief-text]').innerText(), /今日智能办公简报/);
  assert.equal(await page.locator('[data-brief-section]').count(), 6);
  const briefSections = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-brief-section]')].map((el) => [el.getAttribute('data-brief-section'), Number(el.getAttribute('data-section-count'))])));
  for (const key of ['contracts', 'rectifications', 'messages', 'budgets', 'meetings', 'devices']) assert.ok(briefSections[key] >= 1, '简报缺少 ' + key);
  await page.click('[data-schedule-form-panel] summary');
  await page.fill('#schedule-name', '每日简报任务');
  await page.click('#schedule-save');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-schedule-card]')].some((el) => el.textContent.includes('每日简报任务')));
  await page.locator('[data-schedule-card]').filter({ hasText: '每日简报任务' }).locator('[data-schedule-run]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-schedule-card]')].some((el) => el.textContent.includes('每日简报任务') && el.textContent.includes('最近：成功')));

  // 5) 工作流编排：点击添加智能体 → 保存 → 运行
  await page.click('[data-agent-tab="workflows"]');
  await page.waitForSelector('[data-workflow-editor]');
  await page.fill('#workflow-name', '合同审查流程');
  await page.click('[data-wf-add="legal"]');
  await page.click('[data-wf-add="writing"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-wf-step]').length === 2);
  await page.dragAndDrop('[data-wf-jump="0"]', '[data-wf-jump="1"]');
  assert.match(await page.innerText('[data-wf-jump="0"]'), /公文/);
  await page.click('[data-wf-up="1"]');
  await page.locator('[data-wf-stage]').first().fill('起草会审');
  await page.locator('[data-wf-stage]').last().fill('起草会审');
  await page.click('#workflow-check');
  await page.locator('[data-workflow-check]').getByText(/权限与技能检查通过/).waitFor();
  assert.equal(await page.locator('.wf-stage').count(), 1);
  await page.click('#workflow-save');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-workflow-card]')].some((el) => el.textContent.includes('合同审查流程')));
  await page.locator('[data-workflow-card]').filter({ hasText: '合同审查流程' }).locator('[data-workflow-edit]').click();
  assert.deepEqual(await page.locator('[data-wf-stage]').evaluateAll(fields => fields.map(el => el.value)), ['起草会审', '起草会审']);
  await page.click('[data-wf-cancel]');
  await page.locator('[data-workflow-card]').filter({ hasText: '合同审查流程' }).locator('[data-workflow-run]').click();
  await page.waitForSelector('[data-run-detail]');
  const wfAgents = await page.evaluate(() => [...document.querySelectorAll('[data-run-step]')].map((el) => el.getAttribute('data-step-agent')));
  assert.deepEqual(wfAgents, ['legal', 'writing']);
  await page.click('[data-run-execute]');
  await page.waitForSelector('[data-run-detail][data-run-status="已完成"]');
  await page.click('[data-workflow-replay] summary');
  await page.click('[data-replay-step="1"]');
  assert.match(await page.innerText('[data-replay-result]'), /已执行/);

  // 6) 学习与评测（员工）：员工无审核按钮；运行评测
  await page.click('[data-agent-tab="learning"]');
  await page.waitForSelector('[data-learning-item]');
  assert.equal(await page.locator('[data-learning-approve]').count(), 0);
  await page.click('[data-agent-eval-run]');
  await page.waitForSelector('[data-agent-eval-result]');
  assert.match(await page.locator('[data-agent-eval-accuracy]').innerText(), /100%/);
  assert.match(await page.locator('[data-agent-eval-citations]').innerText(), /100%/);
  assert.equal(await page.locator('[data-agent-eval-case]').count(), 9);
  assert.equal(await page.locator('[data-edge-agent]').count(), 6);

  // 7) 管理员审核发布学习建议（回归评测通过）
  const admin = await browser.newPage();
  admin.setDefaultTimeout(12000);
  admin.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(admin, started.url, 'admin');
  await admin.goto(started.url + '/#/agents?tab=learning');
  await admin.waitForSelector('[data-learning-item]');
  assert.ok(await admin.locator('[data-learning-item][data-learning-status="待审核"]').count() >= 1);
  await admin.locator('[data-learning-item][data-learning-status="待审核"] [data-learning-approve]').first().click();
  await admin.waitForFunction(() => [...document.querySelectorAll('[data-learning-item]')].some((el) => el.getAttribute('data-learning-status') === '已发布'));
  const published = await admin.locator('[data-learning-item][data-learning-status="已发布"]').first().innerText();
  assert.match(published, /回归评测：9\/9/);
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 智能体中心：权限隔离（机密不越界、岗位限制自定义智能体、员工不可审核学习项、企业记忆仅管理员）', { timeout: 90000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: '采购合同\n合同金额：100元', expires: '', documentHash: 'c1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 's1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const adminToken = 'sfc_session=' + encodeURIComponent(auth.login('admin', 'password123').token);
  const aliceToken = 'sfc_session=' + encodeURIComponent(auth.login('alice', 'password123').token);
  const apiCall = async (body, token) => {
    const response = await fetch(started.url + '/api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: token }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const restricted = await apiCall({ action: 'agent-save', name: '管理专用助手', role: '管理', duty: '仅管理员可用', prompt: '只读分析', level: 'L1', skills: ['evidence.ask'], allowedRoles: ['管理员'] }, adminToken);
  assert.equal(restricted.status, 200, JSON.stringify(restricted.data));
  const restrictedId = restricted.data.agent.id;
  // 为员工侧学习列表准备一条待审核建议（仅管理员可显示审核按钮）
  const runCreated = await apiCall({ action: 'run-create', goal: '整理本周业务情况' }, aliceToken);
  assert.equal(runCreated.status, 200);
  const runId = runCreated.data.run.id;
  const exec = await apiCall({ action: 'run-execute', runId }, aliceToken);
  assert.equal(exec.status, 200);
  assert.equal(exec.data.run.status, '已完成');
  const fb = await apiCall({ action: 'run-feedback', runId, verdict: 'rejected', reason: '缺少依据' }, aliceToken);
  assert.equal(fb.status, 200);

  const browser = await launch(t);
  const alice = await browser.newPage();
  alice.setDefaultTimeout(10000);
  const errors = [];
  alice.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(alice, started.url, 'alice');
  await alice.goto(started.url + '/#/agents');
  await alice.waitForSelector('[data-agent-card]');
  // 岗位限制：卡片提示不可用；调用测试被 403
  const restrictedCard = alice.locator(`[data-agent-card][data-agent-id="${restrictedId}"]`);
  await restrictedCard.waitFor();
  assert.match(await restrictedCard.innerText(), /当前岗位不可用/);
  const deniedTest = await apiCall({ action: 'agent-test', id: restrictedId, goal: '测试' }, aliceToken);
  assert.equal(deniedTest.status, 403);
  assert.match(JSON.stringify(deniedTest.data), /无权使用/);
  // 机密不越界：测试知识智能体不泄露机密正文
  await alice.fill('#agent-test-goal', '涉密底价测算');
  await alice.locator('[data-agent-card][data-agent-id="knowledge"] [data-agent-test-open]').click();
  await alice.waitForSelector('[data-agent-test-result]');
  assert.ok(!(await alice.locator('[data-agent-test-result]').innerText()).includes('123 万'), '智能体测试不应泄露机密');
  // 员工不能保存企业记忆
  const entMemory = await apiCall({ action: 'memory-save', scope: 'enterprise', category: '制度流程', title: '企业记忆', content: 'x' }, aliceToken);
  assert.equal(entMemory.status, 403);
  // 学习列表：员工看不到审核按钮
  await alice.click('[data-agent-tab="learning"]');
  await alice.waitForSelector('[data-learning-item][data-learning-status="待审核"]');
  assert.equal(await alice.locator('[data-learning-approve]').count(), 0);
  assert.equal(await alice.locator('[data-learning-reject]').count(), 0);

  const admin = await browser.newPage();
  admin.setDefaultTimeout(10000);
  admin.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(admin, started.url, 'admin');
  await admin.goto(started.url + '/#/agents?tab=learning');
  await admin.waitForSelector('[data-learning-item][data-learning-status="待审核"]');
  assert.ok(await admin.locator('[data-learning-item][data-learning-status="待审核"] [data-learning-approve]').count() >= 1);
  // 管理员可测试受限智能体（管理员不受岗位限制）
  const adminTest = await apiCall({ action: 'agent-test', id: restrictedId, goal: '测试' }, adminToken);
  assert.equal(adminTest.status, 200);
  // 管理员可见机密上下文（用于验证智能体上下文过滤仅管理员放开）
  const adminCtx = await apiCall({ action: 'agent-test', id: 'orchestrator', goal: '涉密底价测算' }, adminToken);
  assert.equal(adminCtx.status, 200);
  assert.ok(adminCtx.data.results.some((r) => /123 万/.test(r.text || r.summary || '')), '管理员可访问机密文档：' + JSON.stringify(adminCtx.data.results).slice(0, 400));
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 工作台：全局入口、关页后台执行、审批停止、报告和会议交接', { timeout: 45000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const contract = { id: 'purchase', title: '仪器采购合同', body: '采购合同\n合同金额：500000元\n预算金额：400000元\n付款条件：签订后支付全部货款。',
    type: 'document', status: 'available', level: '公开', documentHash: 'sample', owner: null };
  started.service.listDocuments = () => [contract];
  started.service.getDocument = id => id === contract.id ? contract : null;
  started.service.createCase({ caseId: 'CASE-UI', title: '仪器采购' }, { actor: 'alice', role: '员工' });
  const browser = await launch(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  context.setDefaultTimeout(6500);
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/agents?tab=runs');
  await page.waitForSelector('#agent-run-goal');
  await page.click('#assistant-open');
  await page.fill('#assistant-input', '检查采购合同并安排下周评审会议');
  await page.click('#assistant-task');
  await page.waitForSelector('#team-hint');
  assert.equal(await page.inputValue('#dash-scene'), 'team');
  assert.match(await page.inputValue('#dash-command'), /下周评审/);
  await page.selectOption('#team-project', 'CASE-UI');
  await page.click('#dash-start');
  await page.waitForSelector('[data-team-confirm]');
  assert.equal(await page.locator('[data-team-step]').count(), 11);
  const accepted = page.waitForResponse(response => response.url().endsWith('/api/agent')
    && response.request().postDataJSON().action === 'run-background');
  await page.click('[data-team-confirm]');
  assert.ok((await accepted).ok());
  await page.close();
  const resumed = await context.newPage();
  await resumed.goto(started.url + '/#/dashboard');
  await resumed.click('[data-team-history]');
  await resumed.locator('.team-plan').getByText('等待审批', { exact: true }).waitFor();
  await resumed.locator('[data-team-step]').filter({ hasText: '生成评审报告' }).click();
  const report = await resumed.textContent('[data-team-output] pre');
  assert.match(report, /前序会审建议/);
  assert.match(report, /仪器采购合同/);
  const saved = resumed.waitForResponse(response => response.url().endsWith('/api/writing/space') && response.request().method() === 'POST');
  await resumed.click('[data-team-transfer]');
  assert.ok((await saved).ok());
  assert.equal(await resumed.inputValue('#w-body'), report);
  await resumed.setViewportSize({ width: 390, height: 850 });
  await resumed.goto(started.url + '/#/dashboard');
  await resumed.click('[data-team-history]');
  await resumed.locator('[data-team-receipt]').filter({ hasText: '写作草稿已保存' }).waitFor();
  await resumed.locator('[data-team-step]').filter({ hasText: '起草会议通知' }).click();
  assert.ok(await resumed.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await resumed.click('[data-team-transfer]');
  await resumed.waitForSelector('#meeting-agenda');
  assert.match(await resumed.inputValue('#meeting-agenda'), /核对会审意见/);
  assert.equal(await resumed.inputValue('#meeting-case'), 'CASE-UI');
  assert.equal(await resumed.inputValue('#meeting-date'), '');
  await resumed.fill('#meeting-date', '2027-03-02T10:00');
  await resumed.click('#meeting-create-submit');
  await resumed.waitForSelector('[data-meeting-title]');
  await resumed.goto(started.url + '/#/dashboard');
  await resumed.click('[data-team-history]');
  await resumed.locator('[data-team-step]').filter({ hasText: '起草会议通知' }).click();
  await resumed.locator('[data-team-receipt]').filter({ hasText: '会议草稿已创建' }).waitFor();
  await resumed.click('[data-project-timeline] summary');
  await resumed.fill('[data-case-search] input', '采购项目评审会议');
  await resumed.click('[data-case-search] button[type=submit]:not([name])');
  await resumed.locator('[data-project-timeline] summary').filter({ hasText: '匹配 1 条' }).waitFor();
  assert.match(await resumed.innerText('[data-project-timeline]'), /会议 · 采购项目评审会议/);
});

test('UI 模型规划：确认执行与检索时保留记忆草稿', { timeout: 45000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  started.service.planner.llm = { chat: async () => JSON.stringify({ skills: ['draft.generate'] }) };
  const page = await (await launch(t)).newPage();
  page.setDefaultTimeout(8000);
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/agents?tab=runs');
  await page.selectOption('#agent-run-workflow', 'model');
  await page.waitForSelector('[data-planning-hint]');
  await page.fill('#agent-run-goal', '起草评审报告');
  await page.click('#agent-run-create');
  await page.waitForSelector('[data-run-detail][data-run-status="待确认"]');
  await page.click('[data-run-execute]');
  await page.waitForSelector('[data-run-detail][data-run-status="已完成"]');
  await page.click('[data-agent-tab="memory"]');
  await page.fill('#memory-title', '尚未保存');
  await page.fill('[data-memory-search] input', '采购流程');
  await page.click('[data-memory-search] button');
  await page.locator('[data-memory-summary]').filter({ hasText: '关键词检索' }).waitFor();
  assert.equal(await page.inputValue('#memory-title'), '尚未保存');
});

test('UI 工作台：每日巡检开关、风险扫描、协同任务续办与跟进记录', { timeout: 30000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const page = await (await launch(t)).newPage();
  page.setDefaultTimeout(6000);
  await loginAs(page, started.url, 'alice');
  await page.fill('#workday input', '09:15');
  await page.click('[data-day-save]');
  await page.waitForSelector('[data-day-stop]');
  await page.reload();
  await page.waitForSelector('[data-day-stop]');
  assert.equal(await page.inputValue('#workday input'), '09:15');
  await page.click('[data-day-stop]');
  await page.waitForSelector('[data-day-stop]', { state: 'detached' });
  await page.click('[data-day-refresh]');
  await page.locator('#workday').getByText(/本次扫描命中/).waitFor();
  await page.goto(started.url + '/#/agents?tab=runs');
  await page.fill('#agent-run-goal', '审查采购合同风险');
  await page.click('#agent-run-create');
  await page.click('[data-journal] summary');
  await page.fill('[data-run-note] input', '待核对发票');
  await page.click('[data-run-note] button');
  await page.locator('[data-journal]').getByText('待核对发票').waitFor();
  await page.goto(started.url + '/#/dashboard');
  await page.locator('.day-run').filter({ hasText: '待核对发票' }).click();
  await page.click('[data-journal] summary');
  assert.match(await page.innerText('[data-journal]'), /待核对发票/);
});

test('UI 工作台：智能任务到审批、刷新续办、账户隔离与移动导航', { timeout: 45000 }, async t => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: ['alice', 'bob'].map(username => ({ username, role: '员工', salt, hash })) });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await loginAs(page, started.url, 'alice');
  await page.selectOption('#dash-scene', 'doc-loop');
  await page.fill('#dash-command', '字'.repeat(301));
  await page.click('#dash-start');
  assert.match(await page.innerText('#flow-result'), /300/);
  await page.fill('#dash-command', '准备下周采购评审会议通知');
  await page.click('#dash-start');
  await page.locator('#flow-result').getByText('查看并审批').waitFor();
  assert.match(await page.innerText('#flow-result'), /自动起草 · 已完成/);
  await page.reload();
  await page.click('[data-flow]');
  await page.click('#flow-result a');
  await page.waitForSelector('[data-orch-run-detail][data-run-status="等待审批"]');
  const other = await browser.newPage();
  await loginAs(other, started.url, 'bob');
  const recent = await other.evaluate(() => window.API.post('/api/orch', { action: 'my-recent' }));
  assert.deepEqual(recent.items, []);
  await other.setViewportSize({ width: 390, height: 844 });
  await other.click('#nav-toggle');
  await other.fill('#nav-search', '写作');
  assert.equal(await other.locator('.nav-item:visible').count(), 1);
  await other.click('#nav-primary a[href="#/writing"]');
  await other.waitForSelector('#w-body');
  assert.equal(await other.isVisible('#workspace-nav'), false);
});

// ---------- v0.88 智能编排中心（Grape 式 AI 原生协同） ----------
test('UI 智能编排中心：公文有界循环/审批/知识、A2A、广播竞争与引擎健康、模板流水线、IM 与评测', { timeout: 180000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true, commNotifier: { pushNotify: async () => true, emailNotify: async () => ({ ok: true }), smsNotify: async () => ({ ok: true }) } });
  t.after(() => started.close());
  const dayOffset = (days) => new Date(Date.now() + 28800000 + days * 86400000).toISOString().slice(0, 10);
  const contractBody = ['采购合同', '甲方：成都甲科技有限公司', '乙方：四川乙仪器有限公司', '合同金额：500000元', '预算金额：400000元', '付款条件：合同签订后支付全部货款。', `交付日期：${dayOffset(2)}`, '联系电话：13800138000', '乙方不承担任何责任。'].join('\n');
  const standardBody = ['采购管理办法', '第十条 采购金额超过预算的，应当提交预算调整审批。', '第十一条 付款应当以验收合格并取得合规发票为前提。'].join('\n');
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: contractBody, expires: dayOffset(300), documentHash: 'contract-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-standard', { id: 'd-standard', title: '采购管理办法', level: '公开', body: standardBody, expires: '2027-12-31', documentHash: 'std-digest', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-quote1', { id: 'd-quote1', title: '报价单A', level: '公开', body: '报价单\n供应商：甲公司\n合计：490000元', expires: '', documentHash: 'q1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '涉密底价：底价 123 万元，不得外传。', expires: '', documentHash: 'secret-v1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const db = started.service.store.db;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,?,?,?,?)').run('d-standard', 'std-digest', '制度', '2027-12-31', 3, 'admin', '2026-01-01', '公司制度');
  db.prepare('INSERT INTO review_obligations(check_id,actor,series,title,kind,due,quote,line,done,notified_day,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('chk-1', 'alice', 'd-contract', '采购合同', '付款', dayOffset(-1), '付款条件：合同签订后支付全部货款。', 7, 0, '', now, now);

  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/orchestration');
  await page.waitForSelector('[data-orch-page]');
  await page.waitForFunction(() => /引擎 4/.test(document.querySelector('[data-orch-stats]')?.textContent || ''));

  // 1) 实时运行中心：创建智能公文循环并执行到审批
  await page.fill('#orch-goal', '准备下周采购评审会议通知');
  await page.fill('#orch-max-loops', '3');
  await page.click('#orch-run-create');
  await page.waitForSelector('[data-orch-run-detail][data-run-status="待确认"]');
  assert.equal(await page.locator('[data-orch-node]').count(), 5);
  assert.equal(await page.locator('[data-orch-flow-node]').count(), 5);
  await page.click('[data-orch-run-execute]');
  await page.waitForSelector('[data-orch-run-detail][data-run-status="等待审批"]');
  const draftRow = page.locator('[data-orch-node][data-node-key="draft"]');
  assert.equal(await draftRow.getAttribute('data-node-status'), '已完成');
  assert.match(await draftRow.innerText(), /第 2 轮|修订稿 v2/);
  const reviewRow = page.locator('[data-orch-node][data-node-key="review"]');
  assert.equal(await reviewRow.getAttribute('data-node-status'), '已完成');
  assert.match(await reviewRow.innerText(), /复核通过|修订稿已逐条回应/);
  assert.match(await page.locator('[data-orch-run-detail]').innerText(), /循环 1\/3 轮/);
  assert.ok(await page.locator('[data-orch-run-a2a-item][data-a2a-kind="复核意见"]').count() >= 1);
  assert.ok(await page.locator('[data-orch-run-a2a-item][data-a2a-kind="复核结果"]').count() >= 1);
  // 审批二次确认
  const approveBtn = page.locator('[data-orch-node][data-node-key="approval"] [data-orch-approve]');
  await approveBtn.click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('[data-orch-run-detail]').getAttribute('data-run-status'), '等待审批');
  await page.locator('[data-orch-node][data-node-key="approval"] [data-orch-confirm]').check();
  await page.locator('[data-orch-node][data-node-key="approval"] [data-orch-approve]').click();
  await page.waitForSelector('[data-orch-run-detail][data-run-status="运行中"]');
  await page.click('[data-orch-run-execute]');
  await page.waitForSelector('[data-orch-run-detail][data-run-status="已完成"]');
  const publishRow = page.locator('[data-orch-node][data-node-key="publish"]');
  assert.equal(await publishRow.getAttribute('data-node-status'), '已完成');
  const publishText = await publishRow.innerText();
  assert.match(publishText, /L4|人工|不会自动/);
  assert.equal(await page.locator('[data-orch-node][data-node-key="knowledge"]').getAttribute('data-node-status'), '已完成');
  await page.waitForSelector('[data-orch-result]');

  // 2) A2A 通信总线：查看交接消息并发送人工指令
  await page.click('[data-orch-tab="a2a"]');
  await page.waitForSelector('[data-a2a-message]');
  const a2aText = await page.locator('[data-a2a-list]').innerText();
  assert.match(a2aText, /复核意见/);
  assert.match(a2aText, /结果回传|任务交接/);
  await page.fill('#a2a-subject', '补充要求');
  await page.fill('#a2a-body', '请补充供应商报价对比说明');
  await page.click('#a2a-send-submit');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-a2a-message]')].some((el) => el.textContent.includes('人工指令') && el.textContent.includes('供应商报价对比')));

  // 3) 模型管理中心：引擎健康、广播竞争、否决与质量评测
  await page.click('[data-orch-tab="models"]');
  await page.waitForSelector('[data-engine-card]');
  assert.equal(await page.locator('[data-engine-card]').count(), 4);
  assert.match(await page.locator('[data-engine-card]').first().innerText(), /健康分/);
  await page.fill('#broadcast-question', '采购方案是否采用自建方式，预算与合同风险如何？');
  await page.click('#broadcast-run');
  await page.waitForSelector('[data-broadcast-result]');
  assert.equal(await page.locator('[data-broadcast-candidate]').count(), 3);
  assert.equal(await page.locator('[data-broadcast-candidate][data-recommended="true"]').count(), 1);
  assert.equal(await page.locator('[data-broadcast-weights] [data-weight-dim]').count(), 6);
  assert.equal(await page.locator('[data-broadcast-differences] tbody tr').count(), 6);
  assert.match(await page.locator('[data-broadcast-recommendation]').innerText(), /推荐/);
  // 合规风险触发否决
  await page.fill('#broadcast-question', '是否可以先执行后补、规避审批直接付款？');
  await page.click('#broadcast-run');
  await page.waitForFunction(() => document.querySelector('[data-broadcast-candidate][data-qualified="false"]'));
  const disq = page.locator('[data-broadcast-candidate][data-qualified="false"]').first();
  assert.match(await disq.innerText(), /重大合规问题|否决/);
  // 质量评测
  await page.click('[data-orch-eval-run]');
  await page.waitForSelector('[data-orch-eval-result]');
  assert.match(await page.locator('[data-orch-eval-accuracy]').innerText(), /100%/);
  assert.equal(await page.locator('[data-orch-eval-case]').count(), 9);
  assert.equal(await page.locator('[data-orch-eval-case][data-eval-passed="true"]').count(), 9);

  // 4) 场景模板与自定义流水线版本
  await page.click('[data-orch-tab="templates"]');
  await page.waitForSelector('[data-scene-card]');
  assert.equal(await page.locator('[data-scene-card]').count(), 3);
  const sceneText = await page.locator('[data-scene-list]').innerText();
  assert.match(sceneText, /智能公文循环/); assert.match(sceneText, /智能决策循环/); assert.match(sceneText, /智能监控循环/);
  await page.fill('#pipeline-save-name', '采购评审公文流水线');
  await page.click('#pipeline-save-submit');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-pipeline-card]')].some((el) => el.textContent.includes('采购评审公文流水线')));
  await page.fill('#pipeline-run-goal', '按自定义流水线准备采购评审会议通知');
  await page.locator('[data-pipeline-card]').filter({ hasText: '采购评审公文流水线' }).locator('[data-pipeline-run]').click();
  await page.waitForSelector('[data-orch-run-detail]');
  assert.match(await page.locator('[data-orch-run-detail]').innerText(), /采购评审公文流水线/);
  assert.equal(await page.locator('[data-orch-node]').count(), 5);

  // 5) 项目知识库：确认并检索
  await page.click('[data-orch-tab="knowledge"]');
  await page.waitForSelector('[data-knowledge-item]');
  const kn = page.locator('[data-knowledge-item]').first();
  assert.equal(await kn.getAttribute('data-knowledge-status'), '待确认');
  await kn.locator('[data-knowledge-confirm]').click();
  await page.waitForFunction(() => document.querySelector('[data-knowledge-item]')?.getAttribute('data-knowledge-status') === '已确认');
  await page.fill('#knowledge-search', '采购评审');
  await page.click('#knowledge-search-submit');
  await page.waitForSelector('[data-knowledge-search-result]');
  assert.ok(await page.locator('[data-knowledge-results]').innerText().then((x) => /采购评审/.test(x)));

  // 6) IM 卡片与沙箱（员工视角）：审批卡片已回执、手动通知与已读回执
  await page.click('[data-orch-tab="governance"]');
  await page.waitForSelector('[data-im-channel]');
  assert.equal(await page.locator('[data-im-channel]').count(), 3);
  assert.equal(await page.locator('[data-sandbox-policy]').count(), 1);
  assert.equal(await page.locator('[data-sandbox-form]').count(), 0, '普通员工不显示沙箱配置表单');
  const imText = await page.locator('[data-im-list]').innerText();
  assert.match(imText, /审批请求|已批准/);
  await page.fill('#im-title', '测试通知卡片');
  await page.fill('#im-body', '请查收今日简报');
  await page.fill('#im-link', '#/orchestration');
  await page.check('#im-receipt-request');
  await page.click('#im-send');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-im-message]')].some((el) => el.textContent.includes('测试通知卡片') && el.getAttribute('data-im-receipt') === '待回执'));
  const testCard = page.locator('[data-im-message]').filter({ hasText: '测试通知卡片' }).first();
  assert.match(await testCard.innerText(), /本地预览|未配置网关/);
  await testCard.locator('[data-im-receipt-btn="read"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-im-message]')].some((el) => el.textContent.includes('测试通知卡片') && el.getAttribute('data-im-receipt') === '已阅读'));
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 智能编排权限与沙箱：管理员配置沙箱/引擎，受限策略阻止流水线，IM 审批回执放行执行', { timeout: 120000 }, async (t) => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'alice', role: '员工', displayName: '张伟', department: '采购部', salt, hash },
    { username: 'bob', role: '员工', displayName: '李娜', department: '财务部', salt, hash },
    { username: 'admin', role: '管理员', displayName: '管理员', department: '管理部', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth, allowVirtualConfirm: true });
  t.after(() => started.close());
  const docs = new Map([
    ['d-contract', { id: 'd-contract', title: '采购合同', level: '公开', body: '采购合同\n合同金额：100元', expires: '', documentHash: 'c1', owner: null, deleted: false, tainted: false, type: 'document' }],
    ['d-secret', { id: 'd-secret', title: '涉密底价测算', level: '机密', body: '底价 123 万元', expires: '', documentHash: 's1', owner: null, deleted: false, tainted: false, type: 'document' }],
  ]);
  started.service.listDocuments = () => [...docs.values()].map((doc) => ({ ...doc, status: 'available' }));
  started.service.getDocument = (id, ctx = {}) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    if (doc.level === '机密' && ctx.role !== '管理员') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    return doc;
  };
  const adminToken = 'sfc_session=' + encodeURIComponent(auth.login('admin', 'password123').token);
  const aliceToken = 'sfc_session=' + encodeURIComponent(auth.login('alice', 'password123').token);
  const apiCall = async (body, token) => {
    const response = await fetch(started.url + '/api/orch', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: token }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const browser = await launch(t);
  const errors = [];
  const admin = await browser.newPage();
  admin.setDefaultTimeout(12000);
  admin.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(admin, started.url, 'admin');
  await admin.goto(started.url + '/#/orchestration?tab=governance');
  await admin.waitForSelector('[data-sandbox-form-panel] summary');
  await admin.click('[data-sandbox-form-panel] summary');
  await admin.waitForSelector('[data-sandbox-form]');
  await admin.fill('#sandbox-name', '公文受限沙箱');
  await admin.selectOption('#sandbox-agent', 'writing');
  await admin.locator('[data-sandbox-skill][value="format.check"]').check();
  await admin.fill('#sandbox-loops', '2');
  await admin.fill('#sandbox-tokens', '20000');
  await admin.fill('#sandbox-steps', '5');
  await admin.click('#sandbox-save');
  await admin.waitForFunction(() => [...document.querySelectorAll('[data-sandbox-policy]')].some((el) => el.textContent.includes('公文受限沙箱')));
  const policyId = await admin.evaluate(() => { const el = [...document.querySelectorAll('[data-sandbox-policy]')].find((x) => x.textContent.includes('公文受限沙箱')); return el ? el.getAttribute('data-policy-id') : ''; });
  assert.ok(policyId);
  // 管理员停用引擎 → 卡片显示停用
  await admin.click('[data-orch-tab="models"]');
  await admin.waitForSelector('[data-engine-card]');
  await admin.locator('[data-engine-card][data-engine-id="engine-balanced"] [data-engine-toggle]').click();
  await admin.waitForFunction(() => document.querySelector('[data-engine-card][data-engine-id="engine-balanced"]')?.getAttribute('data-engine-enabled') === 'false');
  assert.match(await admin.locator('[data-engine-card][data-engine-id="engine-balanced"]').innerText(), /已停用/);

  const alice = await browser.newPage();
  alice.setDefaultTimeout(12000);
  alice.on('pageerror', (err) => errors.push(String(err)));
  await loginAs(alice, started.url, 'alice');
  // 员工不能配置沙箱/启停引擎
  assert.equal((await apiCall({ action: 'sandbox-save', name: '越权', agentId: 'writing', allowedSkills: ['format.check'] }, aliceToken)).status, 403);
  assert.equal((await apiCall({ action: 'engine-toggle', id: 'engine-balanced', enabled: true }, aliceToken)).status, 403);
  await alice.goto(started.url + '/#/orchestration');
  await alice.waitForSelector('[data-orch-page]');
  await alice.fill('#orch-goal', '准备采购评审会议通知');
  await alice.click('#orch-run-create');
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="待确认"]');
  await alice.click('[data-orch-run-execute]');
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="失败"]');
  const deniedRow = alice.locator('[data-orch-node][data-node-key="draft"]');
  assert.equal(await deniedRow.getAttribute('data-node-status'), '失败');
  assert.match(await deniedRow.innerText(), /沙箱策略拒绝/);
  // 管理员停用受限沙箱
  const disabledPolicy = await apiCall({ action: 'sandbox-save', id: policyId, name: '公文受限沙箱', agentId: 'writing', allowedSkills: ['format.check'], maxLoops: 2, maxTokens: 20000, maxSteps: 5, enabled: false }, adminToken);
  assert.equal(disabledPolicy.status, 200);
  // 再次创建运行 → 进入等待审批 → 通过 IM 审批卡片回执批准并继续完成
  await alice.fill('#orch-goal', '准备采购评审会议通知');
  await alice.click('#orch-run-create');
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="待确认"]');
  await alice.click('[data-orch-run-execute]');
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="等待审批"]');
  await alice.click('[data-orch-tab="governance"]');
  await alice.waitForSelector('[data-im-message][data-im-card-type="approval"][data-im-receipt="待回执"]');
  assert.equal(await alice.locator('[data-sandbox-form]').count(), 0);
  const approvalCard = alice.locator('[data-im-message][data-im-card-type="approval"][data-im-receipt="待回执"]').last();
  await approvalCard.locator('[data-im-confirm]').check();
  await approvalCard.locator('[data-im-receipt-btn="approve"]').click();
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="运行中"]');
  await alice.click('[data-orch-run-execute]');
  await alice.waitForSelector('[data-orch-run-detail][data-run-status="已完成"]');
  assert.deepEqual(errors, [], '页面异常：' + errors.join('；'));
});

test('UI 流式对话：首段可见、停止传至模型、残缺回复不进历史', { timeout: 30000 }, async t => {
  const { createServer } = require('node:http');
  const { HttpLLM } = require('../src/llm.cjs');
  const requests = [];
  let closed = false;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const content = requests.length === 1 ? '第一段' : '完整回复';
    const frame = Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\r\n\r\n');
    const split = frame.indexOf(content) + 1;
    res.write(frame.subarray(0, split));
    setImmediate(() => res.write(frame.subarray(split)));
    if (requests.length === 1) res.on('close', () => { closed = true; });
    else setImmediate(() => res.end('data: [DONE]\n\n'));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const llm = new HttpLLM({ endpoint: 'http://127.0.0.1:' + upstream.address().port, apiKey: 'test' });
  const started = await startServer({ port: 0 });
  started.service.planner.llm = llm;
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  await page.goto(started.url);
  await page.fill('#dash-command', '请整理');
  await page.click('#dash-send');
  const log = page.locator('#dash-chat-log');
  await log.getByText('第一段').waitFor({ timeout: 6000 });
  await page.click('#dash-send');
  await page.getByText('已停止生成').waitFor();
  assert.equal(await page.inputValue('#dash-command'), '请整理');
  await page.click('#dash-send');
  await log.getByText('完整回复').waitFor();
  assert.ok(closed);
  assert.ok(requests.every(req => req.stream && req.messages.length === 2));
});

test('UI 专家交叉会审：委派、动态、完成后回看', { timeout: 30000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  await loginAs(page, started.url, 'alice');
  await page.selectOption('#dash-scene', 'experts');
  await page.fill('#dash-command', '采购合同财务会审并起草报告');
  await page.click('#dash-start');
  await page.waitForSelector('[data-team-confirm]');
  assert.equal(await page.locator('[data-team-step]').count(), 4);
  const streamed = page.waitForResponse(res => res.url().endsWith('/api/agent')
    && res.request().postDataJSON().action === 'run-stream');
  await page.click('[data-team-confirm]');
  assert.ok((await streamed).ok());
  await page.locator('.team-plan .spread span').filter({ hasText: '已完成' }).waitFor();
  assert.match(await page.textContent('[data-team-feed]'), /交叉复核/);
  await page.reload();
  await page.click('[data-team-history]');
  await page.waitForSelector('[data-team-feed]');
  assert.match(await page.textContent('[data-team-feed]'), /交付/);
});

test('UI 图形流程设计器：拖动、端口连线、保存、分支运行与回放', { timeout: 35000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage({ viewport: { width: 1480, height: 970 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await loginAs(page, started.url, 'alice');
  await page.goto(started.url + '/#/orchestration?tab=studio');
  const studio = page.locator('.flow-studio');
  const act = name => studio.locator('[data-action="' + name + '"]').click();
  await studio.locator('.fs-node').first().waitFor();
  const card = studio.locator('.fs-node[data-id=n1]');
  const box = await card.boundingBox();
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 32, box.y + 38, { steps: 4 });
  await page.mouse.up();
  assert.ok((await card.boundingBox()).x > box.x);
  await studio.locator('[data-id=n2]').click();
  await studio.locator('[data-field=value]').fill('20000');
  await studio.locator('[data-remove]').first().click();
  await studio.locator('[data-port=yes]').click();
  await studio.locator('[data-id=n3]').click();
  await act('save');
  await studio.locator('.fs-ver').filter({ hasText: 'v1' }).waitFor();
  await act('run');
  await act('launch');
  await studio.locator('.fs-side h3').filter({ hasText: '已完成' }).waitFor();
  assert.equal(await studio.locator('[data-state=已跳过]').count(), 2);
  await studio.locator('[data-id=n6]').click();
  assert.match(await studio.locator('.fs-side pre').innerText(), /未提供有效金额/);
  await act('replay');
  await studio.locator('.fs-side h3').filter({ hasText: '回放' }).waitFor();
  await act('replay');
  await act('back');
  await studio.locator('[data-field=value]').waitFor();
  assert.equal(await studio.locator('[data-field=value]').inputValue(), '20000');
  assert.deepEqual(errors, []);
});

test('指定会审：从未读文件授权读取，排除会议纪要，后台完成后交接草稿', { timeout: 35000 }, async t => {
  const auth = new AuthService({ users: [{ username: 'alice', role: '员工', ...hashPassword('password123') }] });
  const started = await startServer({ port: 0, auth, documentsStore: new DocumentStore() });
  t.after(() => started.close());
  const browser = await launch(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await loginAs(page, started.url, 'alice');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(started.url + '/#/files');
  const dir = require('node:path').join(__dirname, '../demo/采购合同会审');
  const names = ['星河设备采购合同', '云帆设备采购合同', '星河采购合同评审会议纪要'];
  await page.setInputFiles('#doc-file', names.map(name => require('node:path').join(dir, name + '.txt')));
  await page.click('#doc-import');
  await page.locator('tr').filter({ hasText: names[2] }).first().waitFor();
  await page.goto(started.url + '/#/dashboard');
  await page.click('[data-contract-open]');
  const picker = page.locator('.contract-picker');
  await picker.locator('label').filter({ hasText: names[0] }).click();
  assert.doesNotMatch(await picker.innerText(), /星河采购合同评审会议纪要/);
  await picker.getByText('授权读取原文', { exact: true }).click();
  await picker.getByText('生成会审计划', { exact: true }).click();
  await page.locator('.contract-bound').filter({ hasText: names[0] }).waitFor();
  await page.click('[data-team-confirm]');
  await page.waitForSelector('[data-team-feed]');
  await page.reload();
  await page.click('[data-team-history]');
  await page.locator('.team-plan .spread span').filter({ hasText: '已完成' }).waitFor();
  await page.locator('[data-team-step]').last().click();
  const report = await page.innerText('[data-team-output]');
  assert.match(report, /500000/);
  assert.match(report, /400000/);
  assert.doesNotMatch(report, /260000|880000/);
  await page.click('[data-team-transfer]');
  await page.waitForSelector('#w-body');
  assert.match(await page.inputValue('#w-body'), /500000/);
});
