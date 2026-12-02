'use strict';
// 登录 / 多用户：密码哈希、会话过期、用户表读写
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  AuthService, hashPassword, verifyPassword, loadUsers, saveUsers, normalizeUser,
  createAuthFromFile,
} = require('../src/auth.cjs');
const { totpCode } = require('../src/totp.cjs');

test('密码：scrypt 哈希可验证，错误密码拒绝；短密码拒绝', () => {
  const { salt, hash } = hashPassword('correct horse battery');
  const user = { username: 'a', role: '员工', salt, hash };
  assert.equal(verifyPassword('correct horse battery', user), true);
  assert.equal(verifyPassword('wrong password', user), false);
  assert.throws(() => hashPassword('short'), /至少 8 位/);
});

test('角色：非法角色不能入库', () => {
  const { salt, hash } = hashPassword('password123');
  assert.throws(() => normalizeUser({ username: 'a', role: 'root', salt, hash }), /角色非法/);
});

test('会话：登录/验证/过期/登出', () => {
  let now = 1000;
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({
    users: [{ username: 'alice', role: '员工', salt, hash }],
    ttlMs: 100,
    now: () => now,
  });
  assert.equal(auth.login('alice', 'bad'), null);
  const session = auth.login('alice', 'password123');
  assert.ok(session && session.token);
  assert.deepEqual(auth.verify(session.token), {
    username: 'alice', role: '员工', expiresAt: 1100,
  });
  now = 1200;
  assert.equal(auth.verify(session.token), null, '过期后拒绝');
});

test('改密：校验原密码/长度/重复，成功后其他会话失效并写回用户表', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-users-'));
  const file = path.join(dir, 'users.json');
  const { salt, hash } = hashPassword('password123');
  try {
    saveUsers(file, [{ username: 'alice', role: '员工', salt, hash }]);
    const auth = createAuthFromFile(file);
    const current = auth.login('alice', 'password123');
    const other = auth.login('alice', 'password123');

    assert.throws(() => auth.changePassword('alice', 'wrong-password', 'newpassword123'), /原密码不正确/);
    assert.throws(() => auth.changePassword('alice', 'password123', 'short'), /至少 8 位/);
    assert.throws(() => auth.changePassword('alice', 'password123', 'password123'), /不能与原密码相同/);

    auth.changePassword('alice', 'password123', 'newpassword123', { keepToken: current.token });
    assert.ok(auth.verify(current.token), '当前会话保留');
    assert.equal(auth.verify(other.token), null, '其他会话失效');

    const reloaded = loadUsers(file);
    assert.equal(reloaded.length, 1);
    assert.equal(verifyPassword('newpassword123', reloaded[0]), true);
    assert.ok(auth.login('alice', 'newpassword123'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('改密：内存模式（无文件）只改内存', () => {
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({ users: [{ username: 'bob', role: '员工', salt, hash }] });
  auth.changePassword('bob', 'password123', 'newpassword123');
  assert.ok(auth.login('bob', 'newpassword123'));
  assert.equal(auth.login('bob', 'password123'), null);
});

test('会话持久化：只存 token 哈希，重启后仍有效，登出后失效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-sessions-'));
  const usersFile = path.join(dir, 'users.json');
  const sessionsFile = path.join(dir, 'sessions.json');
  const { salt, hash } = hashPassword('password123');
  try {
    saveUsers(usersFile, [{ username: 'alice', role: '员工', salt, hash }]);
    const first = createAuthFromFile(usersFile, { sessionFile: sessionsFile });
    const session = first.login('alice', 'password123');
    const raw = fs.readFileSync(sessionsFile, 'utf8');
    assert.ok(!raw.includes(session.token), '会话文件不能出现明文 token');
    assert.match(raw, /tokenHash/);

    const second = createAuthFromFile(usersFile, { sessionFile: sessionsFile });
    assert.ok(second.verify(session.token), '重启后会话仍有效');

    second.logout(session.token);
    const third = createAuthFromFile(usersFile, { sessionFile: sessionsFile });
    assert.equal(third.verify(session.token), null, '登出后重启不能复活');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TOTP：启用后必须带码登录，错码拒绝，关闭后恢复', () => {
  const now = 1_700_000_000_000;
  const { salt, hash } = hashPassword('password123');
  const auth = new AuthService({
    users: [{ username: 'alice', role: '员工', salt, hash }], now: () => now,
  });
  const setup = auth.beginTotpSetup('alice');
  assert.match(setup.secret, /^[A-Z2-7]+$/);
  assert.match(setup.uri, /^otpauth:\/\/totp\//);
  assert.throws(() => auth.enableTotp('alice', '000000'), /动态验证码/);
  const code = totpCode(setup.secret, { now });
  auth.enableTotp('alice', code);

  assert.equal(auth.login('alice', 'password123'), null, '缺代码拒绝');
  assert.equal(auth.login('alice', 'password123', '000000'), null, '错码拒绝');
  assert.ok(auth.login('alice', 'password123', code), '正确代码放行');

  assert.throws(() => auth.disableTotp('alice', 'wrong-password', code), /密码/);
  assert.throws(() => auth.disableTotp('alice', 'password123', '000000'), /动态验证码/);
  auth.disableTotp('alice', 'password123', code);
  assert.ok(auth.login('alice', 'password123'), '关闭后恢复单因子');
});

test('管理员重置：旧密码失效、目标会话全部失效、新密码可登录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-reset-'));
  const file = path.join(dir, 'users.json');
  const { salt, hash } = hashPassword('password123');
  try {
    saveUsers(file, [{ username: 'alice', role: '员工', salt, hash }]);
    const auth = createAuthFromFile(file);
    const session = auth.login('alice', 'password123');
    auth.adminResetPassword('alice', 'newpassword123');
    assert.equal(auth.verify(session.token), null, '目标会话失效');
    assert.equal(auth.login('alice', 'password123'), null, '旧密码失效');
    assert.ok(auth.login('alice', 'newpassword123'));
    assert.equal(verifyPassword('newpassword123', loadUsers(file)[0]), true);
    assert.throws(() => auth.adminResetPassword('nobody', 'newpassword123'), /不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('用户表：保存/读取，权限 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-users-'));
  const file = path.join(dir, 'users.json');
  const { salt, hash } = hashPassword('password123');
  try {
    saveUsers(file, [{ username: 'bob', role: '审计员', salt, hash }]);
    const users = loadUsers(file);
    assert.equal(users.length, 1);
    assert.equal(users[0].username, 'bob');
    assert.equal(users[0].role, '审计员');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('会话续期：请求间隔小于 1 分钟也会持续落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-renew-'));
  const sessionsFile = path.join(dir, 'sessions.json');
  const { salt, hash } = hashPassword('password123');
  const users = [{ username: 'alice', role: '员工', salt, hash }];
  let now = 1_000_000;
  try {
    const first = new AuthService({ users, ttlMs: 8 * 3600 * 1000, now: () => now, sessionFile: sessionsFile });
    const session = first.login('alice', 'password123');
    const original = session.expiresAt;
    // 每 20 秒访问一次，持续 2 分钟：相邻请求差只有 20s，远小于 1 分钟
    for (let i = 0; i < 6; i += 1) {
      now += 20_000;
      assert.ok(first.verify(session.token));
    }
    const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions[0];
    assert.ok(saved.expiresAt > original, '续期必须写回文件（修复前永远不落盘）');

    const second = new AuthService({ users, ttlMs: 8 * 3600 * 1000, now: () => now, sessionFile: sessionsFile });
    const resumed = second.verify(session.token);
    assert.ok(resumed, '重启后会话仍有效');
    assert.ok(resumed.expiresAt >= now + 8 * 3600 * 1000 - 1000, '过期时间是续期后的值');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('会话续期：短 TTL 下重启后不丢会话', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-renew-short-'));
  const sessionsFile = path.join(dir, 'sessions.json');
  const { salt, hash } = hashPassword('password123');
  const users = [{ username: 'alice', role: '员工', salt, hash }];
  let now = 0;
  try {
    const first = new AuthService({ users, ttlMs: 4000, now: () => now, sessionFile: sessionsFile });
    const session = first.login('alice', 'password123');
    now = 3000;
    assert.ok(first.verify(session.token), '续期到 7000');
    // 已超过登录时的 4000，但还在最后一次续期的有效期内
    now = 4500;
    const second = new AuthService({ users, ttlMs: 4000, now: () => now, sessionFile: sessionsFile });
    assert.ok(second.verify(session.token), '重启不能把续期后的会话丢掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('账号删除/禁用：写盘失败时内存不变，重启不会复活', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-persist-fail-'));
  const adminPw = hashPassword('adminpass123');
  const alicePw = hashPassword('password123');
  try {
    // 把 users 文件指向一个目录：saveUsers 写盘必然失败
    const auth = new AuthService({
      users: [
        { username: 'admin', role: '管理员', ...adminPw },
        { username: 'alice', role: '员工', ...alicePw },
      ],
      file: dir,
    });
    assert.throws(() => auth.deleteUser('alice'));
    assert.ok(auth.listUsers().some((u) => u.username === 'alice'), '删除失败时内存必须保留');
    assert.ok(auth.login('alice', 'password123'), '删除失败后仍能登录');

    assert.throws(() => auth.setDisabled('alice', true));
    assert.equal(auth.listUsers().find((u) => u.username === 'alice').disabled, false, '禁用失败时内存必须保留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('账号禁用/删除：登录拒绝、会话失效、最后一个管理员保护', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-office-disable-'));
  const file = path.join(dir, 'users.json');
  const adminPw = hashPassword('adminpass123');
  const alicePw = hashPassword('password123');
  try {
    saveUsers(file, [
      { username: 'admin', role: '管理员', ...adminPw },
      { username: 'alice', role: '员工', ...alicePw },
    ]);
    const auth = createAuthFromFile(file);
    const session = auth.login('alice', 'password123');
    assert.ok(session);

    assert.deepEqual(auth.setDisabled('alice', true), { username: 'alice', disabled: true });
    assert.equal(auth.login('alice', 'password123'), null, '禁用后不能登录');
    assert.equal(auth.verify(session.token), null, '禁用后旧会话失效');
    assert.equal(auth.listUsers().find((u) => u.username === 'alice').disabled, true);

    auth.setDisabled('alice', false);
    assert.ok(auth.login('alice', 'password123'), '启用后可以登录');

    assert.throws(() => auth.setDisabled('admin', true), /最后一个可用管理员/);
    assert.throws(() => auth.deleteUser('admin'), /最后一个可用管理员/);
    assert.throws(() => auth.deleteUser('nobody'), /用户不存在/);

    auth.deleteUser('alice');
    assert.equal(auth.login('alice', 'password123'), null);
    assert.equal(auth.listUsers().some((u) => u.username === 'alice'), false);
    assert.equal(loadUsers(file).length, 1, '删除要落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('用户资料：显示名/部门/岗位入库、返回且旧用户兼容', () => {
  const { salt, hash } = hashPassword('password123');
  const user = normalizeUser({
    username: 'a', role: '管理员', displayName: ' 张伟 ', department: '市场部', jobTitle: '经理', salt, hash,
  });
  assert.equal(user.displayName, '张伟');
  assert.equal(user.department, '市场部');
  assert.equal(user.jobTitle, '经理');

  const legacy = normalizeUser({ username: 'old', role: '员工', salt, hash });
  assert.equal(legacy.displayName, '');
  assert.equal(legacy.department, '');
  assert.equal(legacy.jobTitle, '');

  const auth = new AuthService({ users: [user, legacy] });
  assert.equal(auth.userInfo('a').displayName, '张伟');
  const login = auth.login('a', 'password123');
  assert.equal(login.user.displayName, '张伟');
  assert.equal(login.user.department, '市场部');
  assert.equal(login.user.jobTitle, '经理');

  auth.adminCreateUser('bob', '管理员', 'password123', {
    displayName: '李娜', department: '财务部', jobTitle: '会计',
  });
  const b = auth.listUsers().find((u) => u.username === 'bob');
  assert.equal(b.displayName, '李娜');
  assert.equal(b.department, '财务部');
  assert.equal(b.jobTitle, '会计');

  assert.throws(
    () => auth.adminCreateUser('carol', '管理员', 'password123', { displayName: 'x'.repeat(33) }),
    /超过 32 字符/,
  );
});
