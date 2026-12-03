'use strict';
// 案卷实体 API（v0.74）：建档 / 编辑 / 结案 / 重开 / 归档与命令闸门。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../server.cjs');
const { AuthService, hashPassword } = require('../src/auth.cjs');

async function boot(t) {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [
    { username: 'demo', role: '员工', salt, hash },
    { username: 'admin', role: '管理员', salt, hash },
  ] });
  const started = await startServer({ port: 0, auth });
  t.after(() => started.close());
  const login = await fetch(`${started.url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'demo', password: 'password123' }),
  });
  const cookie = String(login.headers.get('set-cookie')).split(';')[0];
  const loginAdmin = await fetch(`${started.url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = String(loginAdmin.headers.get('set-cookie')).split(';')[0];
  const request = async (path, { method = 'GET', body, as = 'demo' } = {}) => {
    const res = await fetch(`${started.url}${path}`, {
      method,
      headers: {
        Cookie: as === 'admin' ? adminCookie : cookie,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    return { res, data };
  };
  return { started, request };
}

test('案卷实体 API：建档 / 列表 / 编辑 / 详情权限', async (t) => {
  const { request } = await boot(t);
  const created = await request('/api/cases', {
    method: 'POST',
    body: { caseId: 'CASE-API-ENTITY', title: 'API 案卷实体', department: '市场部', tags: ['API'] },
  });
  assert.equal(created.res.status, 200);
  assert.equal(created.data.case.status, 'active');

  const list = await request('/api/cases');
  assert.equal(list.res.status, 200);
  assert.ok(list.data.items.some((item) => item.id === 'CASE-API-ENTITY' && item.operations === 0));
  assert.equal(list.data.counts.active, 1);

  const updated = await request('/api/cases/CASE-API-ENTITY', {
    method: 'PATCH',
    body: { title: '改名后的案卷', level: '机密' },
  });
  assert.equal(updated.res.status, 200);
  assert.equal(updated.data.case.title, '改名后的案卷');
  assert.equal(updated.data.case.level, '机密');

  const detail = await request('/api/cases/CASE-API-ENTITY');
  assert.equal(detail.res.status, 200);
  assert.equal(detail.data.summary.operations, 0);
  assert.equal(detail.data.permissions.close, true);
  assert.equal(detail.data.permissions.archive, false, '员工不能归档');

  const duplicate = await request('/api/cases', {
    method: 'POST', body: { caseId: 'CASE-API-ENTITY', title: '重复' },
  });
  assert.equal(duplicate.res.status, 409);
});

test('案卷实体 API：结案 / 重开 / 归档与归档后拒绝新操作', async (t) => {
  const { started, request } = await boot(t);
  await request('/api/cases', { method: 'POST', body: { caseId: 'CASE-API-LIFE', title: '生命周期 API' } });

  const closed = await request('/api/cases/CASE-API-LIFE/close', {
    method: 'POST', body: { note: 'API 结案' },
  });
  assert.equal(closed.res.status, 200);
  assert.equal(closed.data.case.status, 'closed');

  const again = await request('/api/cases/CASE-API-LIFE/close', { method: 'POST', body: {} });
  assert.equal(again.res.status, 409);

  const reopened = await request('/api/cases/CASE-API-LIFE/reopen', { method: 'POST', body: {} });
  assert.equal(reopened.res.status, 200);
  assert.equal(reopened.data.case.status, 'active');

  await request('/api/cases/CASE-API-LIFE/close', { method: 'POST', body: {} });
  const forbidden = await request('/api/cases/CASE-API-LIFE/archive', { method: 'POST', body: {} });
  assert.equal(forbidden.res.status, 403, '员工不能归档');

  const archived = await request('/api/cases/CASE-API-LIFE/archive', {
    method: 'POST', body: {}, as: 'admin',
  });
  assert.equal(archived.res.status, 200);
  assert.equal(archived.data.case.status, 'archived');

  const sample = started.service.getDemoSamples().find((entry) => entry.id === 'external-confirm');
  const command = await request('/api/commands', {
    method: 'POST',
    body: { ...sample, operator: 'demo', caseId: 'CASE-API-LIFE' },
  });
  assert.equal(command.res.status, 409);
  assert.match(command.data.error.message, /已归档/);
});
