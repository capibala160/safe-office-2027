'use strict';
// ============================================================
// 办公套件控制台 HTTP 服务（v0.12）
//   零依赖：node:http + 静态文件 + JSON API
//   仅监听 127.0.0.1；无认证；业务动作全部模拟
//   npm start → http://127.0.0.1:7812
// ============================================================
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConsoleService, ConsoleError, VERSION } = require('./src/console-service.cjs');
const { renderTaskReplay } = require('./src/task-replay.cjs');
const { createSerialNearfieldFactory } = require('./src/serial-nearfield.cjs');
const { resolveDeviceKey, readDeviceTable } = require('./src/device-keys.cjs');
const { DocumentStore, importBuffer } = require('./src/ingest.cjs');
const { BlobStore, parseKey } = require('./src/blob-store.cjs');
const { FakeMailer } = require('./src/mailer.cjs');
const { createMailerPoolFromEnv } = require('./src/mail-accounts.cjs');
const { createInboxReaderFromEnv } = require('./src/imap-inbox.cjs');
const { scanAttachment, findClamav } = require('./src/file-scan.cjs');
const { runPreflight } = require('./src/preflight.cjs');
const { createAuthFromFile } = require('./src/auth.cjs');
const { toDataUrl: totpQr } = require('./src/qr.cjs');
const { loadConfigFile } = require('./src/load-config.cjs');
const { createAsrFromEnv } = require('./src/asr.cjs');
const { loadPolicies } = require('./src/approval-policy.cjs');
const { renderCaseReport, renderCaseReportHtml } = require('./src/case-report.cjs');
const { createSerialActuator } = require('./src/device-actuator.cjs');
const { registerDocuments } = require('./src/scenario.cjs');
const SFC1 = require('./public/sfc1-browser.js');

// 手机确认端从局域网接入时，只开放这些路径；其余一律 403，避免把整个控制台暴露给会场 Wi-Fi
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const { isFetchBadPort } = require('./src/net-ports.cjs');
const PHONE_ALLOWLIST = new Set([
  '/confirm.html', '/confirm.js', '/confirm.css', '/sfc1-browser.js',
  '/api/phone/pair', '/api/phone/state', '/api/phone/decision', '/api/health',
]);

/**
 * @param {any} req
 */
function isLoopbackReq(req) {
  const addr = req.socket && req.socket.remoteAddress;
  return !addr || LOOPBACK_ADDRS.has(addr);
}

/**
 * @param {any} port
 */
function lanUrls(port) {
  const urls = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) urls.push({ name, url: `http://${net.address}:${port}/confirm.html` });
    }
  }
  return urls;
}

function randomPairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const raw = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < raw.length; i += 1) out += alphabet[raw[i] % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/**
 * @param {any} res
 * @param {any} [options]
 */
function securityHeaders(res, { csp = APP_CSP } = {}) {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * @param {any} res
 * @param {any} status
 * @param {any} payload
 */
function sendJson(res, status, payload) {
  securityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

/**
 * @param {any} res
 * @param {any} buffer
 * @param {any} [options]
 */
function sendBinary(res, buffer, { filename = 'attachment', mime = 'application/octet-stream' } = {}) {
  const encoded = encodeURIComponent(filename);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.statusCode = 200;
  res.end(buffer);
}

/**
 * @param {any} res
 * @param {any} status
 * @param {any} text
 * @param {any} [type]
 */
function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  securityHeaders(res);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(text);
}

/**
 * @param {any} res
 * @param {any} status
 * @param {any} html
 * @param {any} [options]
 */
function sendHtml(res, status, html, { csp = REPORT_CSP } = {}) {
  securityHeaders(res, { csp });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(html);
}

/**
 * @param {any} req
 * @param {any} [limit]
 */
function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (/** @type {any} */ chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        // 停止累积，但把后续数据读掉：直接 destroy 会让客户端只看到连接中断，
        // 拿不到结构化的 413。这里让请求流走完，响应仍可写回。
        req.removeAllListeners('data');
        req.resume();
        const mb = Math.round((limit / 1024 / 1024) * 10) / 10;
        reject(new ConsoleError('PAYLOAD_TOO_LARGE', `请求体超过 ${mb} MiB`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return reject(new ConsoleError('BAD_REQUEST', '请求体必须是 JSON 对象'));
        }
        return resolve(data);
      } catch {
        return reject(new ConsoleError('BAD_REQUEST', '请求体不是合法 JSON'));
      }
    });
    req.on('error', (/** @type {any} */ err) => reject(err));
  });
}

/**
 * @param {any} root
 * @param {any} pathname
 */
function safeResolve(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const full = path.resolve(root, `.${decoded}`);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

/**
 * @param {any} res
 * @param {any} publicDir
 * @param {any} pathname
 */
async function serveStatic(res, publicDir, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const file = safeResolve(publicDir, relative);
  if (!file) return sendText(res, 404, 'Not Found');
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return sendText(res, 404, 'Not Found');
    const data = await fs.promises.readFile(file);
    const type = /** @type {Record<string, string>} */ (MIME)[path.extname(file).toLowerCase()] || 'application/octet-stream';
    securityHeaders(res);
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 200;
    res.end(data);
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    if (err && err.code === 'ENOENT') return sendText(res, 404, 'Not Found');
    return sendText(res, 500, 'Internal Server Error');
  }
}

/**
 * @param {any} reqUrl
 */
function parsePath(reqUrl) {
  try {
    const url = new URL(reqUrl, 'http://localhost');
    return { pathname: url.pathname, query: url.searchParams };
  } catch {
    return { pathname: '/', query: new URLSearchParams() };
  }
}

// 命令请求上限：附件原始总量 10MB，base64 约 13.4MB，再留 JSON 余量。
const DEFAULT_COMMAND_BODY_LIMIT = 16 * 1024 * 1024;

/**
 * @param {any} header
 * @param {any} name
 */
function parseCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try { return decodeURIComponent(rest.join('=')); } catch { return null; }
  }
  return null;
}

/**
 * @param {any} req
 * @param {any} res
 * @param {any} token
 * @param {any} ttlMs
 */
function setSessionCookie(req, res, token, ttlMs) {
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(ttlMs / 1000)}`];
  if (req.socket && req.socket.encrypted) attrs.push('Secure');
  res.setHeader('Set-Cookie', `sfc_session=${encodeURIComponent(token)}; ${attrs.join('; ')}`);
}

/**
 * @param {any} req
 * @param {any} res
 */
function clearSessionCookie(req, res) {
  setSessionCookie(req, res, '', 0);
}

// 租户上下文：服务层用它过滤文档/操作/运行历史；未启用登录时 actor=null（保持旧行为）
/**
 * @param {any} req
 */
function userContext(req) {
  return {
    actor: req.user ? req.user.username : null,
    role: req.user ? req.user.role : null,
  };
}

// 登录用户只能用自己的角色执行命令，不能靠改 body 提权
/**
 * @param {any} req
 * @param {any} body
 */
function applyUserToCommand(req, body) {
  if (!req.user) return;
  if (body.role && body.role !== req.user.role) {
    throw new ConsoleError('FORBIDDEN', `当前登录角色是「${req.user.role}」，不能以「${body.role}」执行`, 403);
  }
  body.role = req.user.role;
  body.operator = req.user.username;
}

/**
 * @param {any} [options]
 */
function createConsoleServer({
  service = new ConsoleService(),
  publicDir = path.join(__dirname, 'public'),
  commandBodyLimit = DEFAULT_COMMAND_BODY_LIMIT,
  commandLimitPerHour = Number(process.env.SAFE_OFFICE_COMMAND_LIMIT_PER_HOUR) || 0,
  auth = null,
  allowVirtualConfirm = true,
  nearfieldSerial = false,
  devices = [],
  deviceState = null,
  inboxReader = null,
  productMode = false,
} = {}) {
  const AUTH_PUBLIC = new Set([
    '/login.html', '/login.css', '/login.js', '/api/login', '/api/logout', '/api/me', '/api/health',
    '/confirm.html', '/confirm.js', '/confirm.css', '/sfc1-browser.js',
    '/api/phone/pair', '/api/phone/state', '/api/phone/decision',
  ]);
  const loginAttempts = new Map();
  const loginRateLimited = (/** @type {any} */ key) => rateLimited(loginAttempts, key, 5, 60 * 1000);
  const passwordAttempts = new Map();
  const twoFactorAttempts = new Map();
  // 任务配额（v0.58）：真实模型上公网后按登录账号限流，防止公开演示被刷模型费用
  const commandAttempts = new Map();
  const chatAttempts = new Map();
  const mapAuthError = (/** @type {any} */ err) => {
    if (err.code === 'USER_NOT_FOUND') return new ConsoleError('NOT_FOUND', err.message, 404);
    if (err.code === 'USER_EXISTS') return new ConsoleError('CONFLICT', err.message, 409);
    if (err.code === 'TOTP_ENABLED' || err.code === 'TOTP_SETUP_REQUIRED' || err.code === 'LAST_ADMIN') {
      return new ConsoleError('CONFLICT', err.message, 409);
    }
    if (err.code === 'INVALID_TOTP') return new ConsoleError('INVALID_TOTP', err.message, 401);
    if (err.code === 'INVALID_CREDENTIALS') return new ConsoleError('INVALID_CREDENTIALS', err.message, 401);
    return new ConsoleError('BAD_REQUEST', err.message, 400);
  };
  const ROLE_APPROVE = new Set(['员工', '管理员']);
  const ROLE_DEVICE = new Set(['设备助手', '管理员']);
  const ROLE_ADMIN = new Set(['管理员']);
  const ROLE_REVIEW = new Set(['管理员', '审计员']);
  const ROLE_DOC_READ = new Set(['员工', '管理员', '审计员']);
  const ROLE_DOC_WRITE = new Set(['员工', '管理员']);
  const ROLE_STAFF = ROLE_DOC_READ;
  // 文档共享的目标角色：管理员/审计员本来就可见全部文档，设备助手/访客没有文档读取面
  const SHAREABLE_ROLES = new Set(['员工', '实习生']);
  // 设备助手需要看到待审批队列与操作详情（但不读文档正文/审计）
  const ROLE_OP_READ = new Set(['员工', '管理员', '审计员', '设备助手']);
  const ROLE_AUDIT = new Set(['管理员', '审计员']);
  function requireRole(/** @type {any} */ req, /** @type {any} */ roles, /** @type {any} */ action) {
    if (!auth) return; // 未启用登录：保持本地演示行为
    if (!req.user) throw new ConsoleError('AUTH_REQUIRED', '请先登录', 401);
    if (!roles.has(req.user.role)) {
      throw new ConsoleError('FORBIDDEN', '角色「' + req.user.role + '」无权' + action, 403);
    }
  }
  // 用户管理动作写审计链（v0.53.1）：actor = 当前管理员，detail 不含密码。
  function auditUserAdmin(/** @type {any} */ req, /** @type {any} */ action, /** @type {any} */ target, /** @type {any} */ extra = {}) {
    if (!req.user) return;
    service.auditAction(req.user.username, '用户管理', { action, target, ...extra });
  }

  // 登录用户资料 + 可见目录（只含显示名/部门/岗位/角色，不含任何凭据）
  function authContext(/** @type {any} */ req) {
    if (!req.user) return { authUser: null, directory: [] };
    const info = auth ? auth.userInfo(req.user.username) : null;
    const authUser = {
      username: req.user.username,
      role: req.user.role,
      displayName: (info && info.displayName) || '',
      department: (info && info.department) || '',
      jobTitle: (info && info.jobTitle) || '',
    };
    const directory = auth
      ? auth.listUsers()
        .filter((/** @type {any} */ u) => !u.disabled)
        .map((/** @type {any} */ u) => ({
          username: u.username,
          displayName: u.displayName || '',
          department: u.department || '',
          jobTitle: u.jobTitle || '',
          role: u.role,
        }))
      : [];
    return { authUser, directory };
  }
  // —— 手机确认端配对会话 ——
  // 配了配对码时，state/decision 必须带 X-Phone-Session；否则局域网任何人都能读待确认详情。
  const phoneSessions = new Map();          // token → { expiresAt }
  const pairAttempts = new Map();           // ip → number[]（1 分钟窗口）
  const decisionAttempts = new Map();
  const SESSION_TTL_MS = 10 * 60 * 1000;
  const PAIR_LIMIT = 5;
  const DECISION_LIMIT = 10;
  const clientIp = (/** @type {any} */ req) => (req.socket && req.socket.remoteAddress) || 'unknown';

  function rateLimited(/** @type {any} */ map, /** @type {any} */ key, /** @type {any} */ max, windowMs = 60 * 1000) {
    const now = Date.now();
    const list = (map.get(key) || []).filter((/** @type {any} */ t) => now - t < windowMs);
    list.push(now);
    map.set(key, list);
    return list.length > max;
  }

  // 任务配额：启用登录时按用户名计数；未启用登录时按来源 IP
  function commandRateLimited(/** @type {any} */ req) {
    if (!(commandLimitPerHour > 0)) return false;
    const key = req.user ? `user:${req.user.username}` : `ip:${clientIp(req)}`;
    return rateLimited(commandAttempts, key, commandLimitPerHour, 60 * 60 * 1000);
  }

  function safeEqual(/** @type {any} */ a, /** @type {any} */ b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  }

  function requirePhoneSession(/** @type {any} */ req) {
    if (!service.pairingCode) return; // 本机未启用配对码：保持旧的本地演示行为
    const token = String(req.headers['x-phone-session'] || '');
    const session = phoneSessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      if (token) phoneSessions.delete(token);
      throw new ConsoleError('AUTH_REQUIRED', '手机确认端需要先配对（X-Phone-Session 无效或已过期）', 401);
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS; // 滑动续期
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[console] unhandled', err);
      try {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: '服务内部错误' } }));
        } else {
          res.destroy();
        }
      } catch { /* ignore */ }
    });
  });

  async function handleRequest(/** @type {any} */ req, /** @type {any} */ res) {
    const { pathname, query } = parsePath(req.url || '/');
    const method = req.method || 'GET';

    // —— 登录（可选；未配置用户时 auth=null，保持旧的本地演示行为）——
    try {
    const cookieToken = parseCookie(req.headers.cookie, 'sfc_session');
    if (pathname === '/api/login' && method === 'POST') {
      if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
      if (loginRateLimited(clientIp(req))) {
        throw new ConsoleError('RATE_LIMITED', '登录尝试过多，请 1 分钟后再试', 429);
      }
      const body = await readJson(req);
      const result = auth.login(body.username, body.password, body.code);
      if (!result) throw new ConsoleError('INVALID_CREDENTIALS', '用户名或密码不正确', 401);
      setSessionCookie(req, res, result.token, auth.ttlMs);
      return sendJson(res, 200, { ok: true, user: result.user, expiresAt: new Date(result.expiresAt).toISOString() });
    }
    if (pathname === '/api/logout' && method === 'POST') {
      if (auth && cookieToken) auth.logout(cookieToken);
      clearSessionCookie(req, res);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/me' && method === 'GET') {
      if (!auth) return sendJson(res, 200, { ok: true, authEnabled: false, user: null });
      const session = auth.verify(cookieToken);
      if (!session) throw new ConsoleError('AUTH_REQUIRED', '未登录', 401);
      const info = auth.userInfo(session.username);
      return sendJson(res, 200, {
        ok: true,
        authEnabled: true,
        user: {
          username: session.username,
          role: session.role,
          displayName: (info && info.displayName) || '',
          department: (info && info.department) || '',
          jobTitle: (info && info.jobTitle) || '',
          totpEnabled: !!(info && info.totpEnabled),
        },
        expiresAt: new Date(session.expiresAt).toISOString(),
      });
    }
    if (auth && !AUTH_PUBLIC.has(pathname)) {
      const session = auth.verify(cookieToken);
      if (!session) {
        if (pathname.startsWith('/api/')) {
          throw new ConsoleError('AUTH_REQUIRED', '请先登录', 401);
        }
        res.statusCode = 302;
        res.setHeader('Location', '/login.html');
        return res.end();
      }
      req.user = session;
    }
    } catch (errRaw) { const err = /** @type {any} */ (errRaw);
      if (err instanceof ConsoleError) {
        return sendJson(res, err.status || 400, {
          ok: false, error: { code: err.code, message: err.message, detail: err.detail },
        });
      }
      throw err;
    }

    // 局域网来源只允许确认端相关路径。
    // 反向代理/容器场景可显式 SAFE_OFFICE_TRUST_PROXY=1——仅在前面确有可信代理时开启，
    // 且不要把控制台端口直接暴露到公网。
    const trustProxy = /^(1|true|yes|on)$/i.test(String(process.env.SAFE_OFFICE_TRUST_PROXY || ''));
    if (!isLoopbackReq(req) && !trustProxy && !PHONE_ALLOWLIST.has(pathname)) {
      return sendJson(res, 403, {
        ok: false, error: { code: 'LAN_FORBIDDEN', message: '局域网只开放确认端页面与接口' },
      });
    }

    try {
      // ---------- API ----------
      if (pathname === '/api/change-password' && method === 'POST') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        if (rateLimited(passwordAttempts, clientIp(req), 5, 60 * 1000)) {
          throw new ConsoleError('RATE_LIMITED', '改密尝试过多，请 1 分钟后再试', 429);
        }
        const body = await readJson(req);
        try {
          auth.changePassword(req.user.username, body.oldPassword, body.newPassword, {
            keepToken: parseCookie(req.headers.cookie, 'sfc_session'),
          });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          if (err.code === 'INVALID_CREDENTIALS') {
            throw new ConsoleError('INVALID_CREDENTIALS', err.message, 401);
          }
          throw new ConsoleError('BAD_REQUEST', err.message, 400);
        }
        service.auditAction(req.user.username, '账号安全', { action: 'change-password', target: req.user.username });
        return sendJson(res, 200, { ok: true });
      }
      // —— 两步验证（TOTP）——
      if (pathname.startsWith('/api/2fa/') && method === 'POST') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        if (rateLimited(twoFactorAttempts, clientIp(req), 5, 60 * 1000)) {
          throw new ConsoleError('RATE_LIMITED', '两步验证尝试过多，请 1 分钟后再试', 429);
        }
        const body = await readJson(req);
        try {
          if (pathname === '/api/2fa/setup') {
            const setup = auth.beginTotpSetup(req.user.username);
            let qr = '';
            try { qr = totpQr(setup.uri); } catch { qr = ''; }
            return sendJson(res, 200, { ok: true, ...setup, qr });
          }
          if (pathname === '/api/2fa/enable') {
            const out = auth.enableTotp(req.user.username, body.code);
            service.auditAction(req.user.username, '账号安全', { action: 'totp-enable', target: req.user.username });
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (pathname === '/api/2fa/disable') {
            const out = auth.disableTotp(req.user.username, body.password, body.code);
            service.auditAction(req.user.username, '账号安全', { action: 'totp-disable', target: req.user.username });
            return sendJson(res, 200, { ok: true, ...out });
          }
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw mapAuthError(err);
        }
        throw new ConsoleError('NOT_FOUND', `未知接口：${pathname}`, 404);
      }
      // —— 用户管理（仅管理员）——
      if (pathname === '/api/users' && method === 'GET') {
        requireRole(req, ROLE_ADMIN, '读取用户列表');
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        return sendJson(res, 200, { ok: true, items: auth.listUsers() });
      }
      // 新增账号（仅管理员；v0.53）。不开放自助注册：角色/租户/审计口径仍由管理员分配。
      if (pathname === '/api/users' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '新增用户');
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        const body = await readJson(req);
        try {
          const out = auth.adminCreateUser(body.username, body.role, body.password, {
            displayName: body.displayName,
            department: body.department,
            jobTitle: body.jobTitle,
          });
          auditUserAdmin(req, 'create', out.username, {
            role: out.role,
            displayName: out.displayName,
            department: out.department,
            jobTitle: out.jobTitle,
          });
          return sendJson(res, 200, { ok: true, ...out });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw mapAuthError(err);
        }
      }
      const userReset = pathname.match(/^\/api\/users\/([^/]+)\/reset-password$/);
      if (userReset) requireRole(req, ROLE_ADMIN, '重置用户密码');
      if (userReset && method === 'POST') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        const body = await readJson(req);
        const target = decodeURIComponent(userReset[1]);
        try {
          auth.adminResetPassword(target, body.newPassword);
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw mapAuthError(err);
        }
        auditUserAdmin(req, 'reset-password', target);
        return sendJson(res, 200, { ok: true });
      }
      const userToggle = pathname.match(/^\/api\/users\/([^/]+)\/(disable|enable)$/);
      if (userToggle) requireRole(req, ROLE_ADMIN, '禁用/启用用户');
      if (userToggle && method === 'POST') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        const username = decodeURIComponent(userToggle[1]);
        if (username === req.user.username) {
          throw new ConsoleError('SELF_OPERATION', '不能禁用/启用自己', 400);
        }
        try {
          const out = auth.setDisabled(username, userToggle[2] === 'disable');
          auditUserAdmin(req, userToggle[2] === 'disable' ? 'disable' : 'enable', username);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw mapAuthError(err);
        }
      }
      const userDelete = pathname.match(/^\/api\/users\/([^/]+)$/);
      if (userDelete) requireRole(req, ROLE_ADMIN, '删除用户');
      if (userDelete && method === 'DELETE') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表）', 409);
        const username = decodeURIComponent(userDelete[1]);
        if (username === req.user.username) {
          throw new ConsoleError('SELF_OPERATION', '不能删除自己', 400);
        }
        try {
          const out = auth.deleteUser(username);
          auditUserAdmin(req, 'delete', username);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw mapAuthError(err);
        }
      }
      if (pathname === '/api/health' && method === 'GET') {
        const health = service.health();
        return sendJson(res, 200, {
          ok: true, service: 'safe-office-console', version: health.version || VERSION,
          startedAt: health.startedAt, uptimeSec: health.uptimeSec,
        });
      }
      if (pathname === '/api/preflight' && method === 'GET') {
        requireRole(req, ROLE_ADMIN, '演示前自检');
        return sendJson(res, 200, {
          ok: true,
          preflight: await runPreflight({ service, auth, checkPort: false }),
        });
      }
      if (pathname === '/api/bootstrap' && method === 'GET') {
        return sendJson(res, 200, { ok: true, virtualConfirm: allowVirtualConfirm, nearfieldSerial, ...authContext(req), ...service.getBootstrap(userContext(req)) });
      }
      if (pathname === '/api/state' && method === 'GET') {
        return sendJson(res, 200, { ok: true, virtualConfirm: allowVirtualConfirm, nearfieldSerial, ...authContext(req), ...service.getState(userContext(req)) });
      }
      if (pathname === '/api/chat' && method === 'POST') {
        const key = req.user ? `user:${req.user.username}` : `ip:${clientIp(req)}`;
        const limit = commandLimitPerHour > 0 ? commandLimitPerHour : 60;
        if (rateLimited(chatAttempts, key, limit, 60 * 60 * 1000)) {
          throw new ConsoleError('RATE_LIMITED', `对话次数已达上限：每小时最多 ${limit} 次`, 429);
        }
        const body = await readJson(req, 384 * 1024);
        return sendJson(res, 200, { ok: true, ...await service.chat(body?.messages) });
      }
      if (pathname === '/api/commands/preview' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '安全预检');
        const body = await readJson(req, commandBodyLimit);
        applyUserToCommand(req, body);
        return sendJson(res, 200, service.previewCommand(body));
      }
      if (pathname === '/api/commands' && method === 'POST') {
        if (commandRateLimited(req)) {
          throw new ConsoleError('RATE_LIMITED', `任务次数已达上限：每账号每小时最多 ${commandLimitPerHour} 次`, 429);
        }
        const body = await readJson(req, commandBodyLimit);
        applyUserToCommand(req, body);
        return sendJson(res, 200, await service.runCommand(body));
      }
      if (pathname === '/api/commands' && method === 'GET') {
        const context = userContext(req);
        return sendJson(res, 200, { ok: true, items: service.listRuns(context).slice(0, 50), dailyCounts: service.listRunTrend(context) });
      }
      // 异步任务：起跑即返回 runId；轮询进度 / 取消
      if (pathname === '/api/commands/async' && method === 'POST') {
        if (commandRateLimited(req)) {
          throw new ConsoleError('RATE_LIMITED', `任务次数已达上限：每账号每小时最多 ${commandLimitPerHour} 次`, 429);
        }
        const body = await readJson(req, commandBodyLimit);
        applyUserToCommand(req, body);
        return sendJson(res, 202, { ok: true, ...service.startCommand(body) });
      }
      const runMatch = pathname.match(/^\/api\/commands\/([^/]+)$/);
      if (runMatch && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...service.getRun(decodeURIComponent(runMatch[1]), userContext(req)) });
      }
      const runCancel = pathname.match(/^\/api\/commands\/([^/]+)\/cancel$/);
      if (runCancel && method === 'POST') {
        return sendJson(res, 200, service.cancelRun(decodeURIComponent(runCancel[1]), userContext(req)));
      }
      // 浏览器上传导入：请求体为 base64，服务端做扩展名白名单 + 魔数/编码嗅探 + 大小上限
      if (pathname === '/api/documents/import' && method === 'POST') {
        requireRole(req, ROLE_DOC_WRITE, '导入资料');
        if (!service.documentsStore) {
          throw new ConsoleError('CONFLICT', '文档库未启用：请用 npm start 启动（内存模式不接导入）', 409);
        }
        const body = await readJson(req, 8 * 1024 * 1024);
        const filename = typeof body.filename === 'string' ? body.filename : '';
        const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';
        if (!contentBase64) throw new ConsoleError('BAD_REQUEST', '缺少 contentBase64');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(contentBase64)) {
          throw new ConsoleError('BAD_REQUEST', 'contentBase64 不是合法 base64');
        }
        try {
          const buffer = Buffer.from(contentBase64, 'base64');
          // 只对导入支持的文档类型做附件安全检查；扩展名不支持时交给 importBuffer 报错
          if (['.txt', '.md', '.docx'].includes(path.extname(filename).toLowerCase())) {
            const scan = scanAttachment(buffer, { filename });
            if (!scan.ok) throw new ConsoleError('BAD_REQUEST', scan.reason);
          }
          const doc = importBuffer(service.documentsStore, {
            filename, buffer, level: body.level,
            owner: req.user ? req.user.username : '',
          });
          // 立即并入文档视图，不用重启
          registerDocuments([{
            id: doc.id, title: doc.title, level: doc.level, body: doc.body, owner: doc.owner || '',
          }]);
          return sendJson(res, 200, {
            ok: true,
            document: { id: doc.id, title: doc.title, level: doc.level, bytes: Buffer.byteLength(doc.body, 'utf8') },
          });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw new ConsoleError('BAD_REQUEST', err && err.message ? err.message : '导入失败', 400);
        }
      }
      if (pathname === '/api/documents' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取文档列表');
        return sendJson(res, 200, { ok: true, items: service.listDocuments(userContext(req)) });
      }
      // —— 文档共享（v0.41）：只有登录用户之间才有意义 ——
      if (pathname === '/api/share-targets' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取共享对象');
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表），无法共享', 409);
        return sendJson(res, 200, {
          ok: true,
          items: auth.listUsers()
            .filter((/** @type {any} */ u) => SHAREABLE_ROLES.has(u.role))
            .map((/** @type {any} */ u) => ({ username: u.username, role: u.role })),
        });
      }
      const docSharesMatch = pathname.match(/^\/api\/documents\/([^/]+)\/shares$/);
      if (docSharesMatch) requireRole(req, ROLE_STAFF, '读取文档共享');
      if (docSharesMatch && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...service.listDocumentShares(decodeURIComponent(docSharesMatch[1]), userContext(req)),
        });
      }
      const docShareMatch = pathname.match(/^\/api\/documents\/([^/]+)\/share$/);
      if (docShareMatch) requireRole(req, ROLE_STAFF, '共享文档');
      if (docShareMatch && method === 'POST') {
        if (!auth) throw new ConsoleError('CONFLICT', '未启用登录（没有用户表），无法共享', 409);
        const body = await readJson(req);
        const grantee = String(body.grantee || '').trim();
        const target = auth.listUsers().find((/** @type {any} */ u) => u.username === grantee);
        if (!target) throw new ConsoleError('NOT_FOUND', `用户不存在：${grantee || '（空）'}`, 404);
        return sendJson(res, 200, {
          ok: true,
          ...service.shareDocument({
            docId: decodeURIComponent(docShareMatch[1]),
            grantee: target.username,
            granteeRole: target.role,
            ...userContext(req),
          }),
        });
      }
      const docRevokeMatch = pathname.match(/^\/api\/documents\/([^/]+)\/share\/revoke$/);
      if (docRevokeMatch) requireRole(req, ROLE_STAFF, '取消共享');
      if (docRevokeMatch && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, {
          ok: true,
          ...service.revokeDocumentShare({
            docId: decodeURIComponent(docRevokeMatch[1]),
            grantee: String(body.grantee || '').trim(),
            ...userContext(req),
          }),
        });
      }
      const docMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
      if (docMatch) requireRole(req, ROLE_STAFF, '读取文档');
      if (docMatch && method === 'GET') {
        return sendJson(res, 200, { ok: true, document: service.getDocument(decodeURIComponent(docMatch[1]), userContext(req)) });
      }
      if (pathname === '/api/emails' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取邮件列表');
        return sendJson(res, 200, { ok: true, ...service.listEmails(userContext(req)) });
      }
      if (pathname === '/api/mail/inbox' && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '读取收件箱');
        if (!inboxReader) {
          return sendJson(res, 200, { ok: true, configured: false, error: 'IMAP 未配置' });
        }
        try {
          const result = await inboxReader.fetch({ limit: Number(query.get('limit')) || 10 });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (errRaw) { const err = /** @type {any} */ (errRaw);
          throw new ConsoleError('BAD_GATEWAY', `收件箱读取失败：${err.message}`, 502);
        }
      }
      if (pathname === '/api/mail/reply-draft' && method === 'POST') {
        requireRole(req, ROLE_AUDIT, '生成回信草稿');
        if (!inboxReader) throw new ConsoleError('CONFLICT', 'IMAP 未配置', 409);
        const body = await readJson(req);
        const uid = Number(body.uid);
        if (!Number.isInteger(uid) || uid <= 0) throw new ConsoleError('BAD_REQUEST', 'uid 非法', 400);
        const inbox = await inboxReader.fetch({ limit: 20 });
        const item = (inbox.items || []).find((/** @type {any} */ x) => x.uid === uid);
        if (!item) throw new ConsoleError('NOT_FOUND', '收件箱里没有这封邮件（可能已超出最近 20 封）', 404);
        const match = String(item.from || '').match(/<([^>]+)>/);
        const to = match ? match[1] : (String(item.from || '').includes('@') ? String(item.from).trim() : '');
        return sendJson(res, 200, {
          ok: true,
          autoSend: false,
          note: '只生成回信草稿，不自动发送；发送仍需另行走审批与确认',
          draft: {
            to,
            subject: `Re: ${String(item.subject || '').slice(0, 120)}`,
            body: `您好，\n\n已收到您的邮件「${String(item.subject || '').slice(0, 120)}」，我们会尽快处理。\n\n——安全智慧办公（演示）`,
          },
        });
      }
      if (pathname === '/api/mail/auto-reply' && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '查看自动回信状态');
        return sendJson(res, 200, { ok: true, ...service.getAutoReplyStatus() });
      }
      if (pathname === '/api/mail/auto-reply/scan' && method === 'POST') {
        requireRole(req, ROLE_REVIEW, '执行自动回信扫描');
        const ctx = userContext(req);
        return sendJson(res, 200, await service.scanAutoReplies({ by: ctx.actor }));
      }
      const outboxMatch = pathname.match(/^\/api\/outbox\/([^/]+)\/reconcile$/);
      if (outboxMatch) requireRole(req, ROLE_STAFF, '核对发件');
      if (outboxMatch && method === 'POST') {
        const body = await readJson(req);
        const ctx = userContext(req);
        return sendJson(res, 200, service.reconcileOutbox(decodeURIComponent(outboxMatch[1]), {
          ...body,
          actor: ctx.actor,
          role: ctx.role,
        }));
      }
      if (pathname === '/api/bounce/poll' && method === 'POST') {
        requireRole(req, ROLE_REVIEW, '轮询退信邮箱');
        return sendJson(res, 200, await service.pollBounceNow({
          by: req.user ? req.user.username : null,
        }));
      }
      if (pathname === '/api/bounce' && method === 'POST') {
        requireRole(req, ROLE_REVIEW, '处理退信');
        const body = await readJson(req);
        return sendJson(res, 200, service.ingestBounce({
          eml: body.eml,
          by: req.user ? req.user.username : null,
        }));
      }
      if (pathname === '/api/calendar' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取日历');
        return sendJson(res, 200, { ok: true, items: service.listCalendar(userContext(req)) });
      }
      if (pathname === '/api/contacts' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取通讯录');
        return sendJson(res, 200, { ok: true, items: service.listContacts() });
      }
      if (pathname === '/api/operations' && method === 'GET') {
        requireRole(req, ROLE_OP_READ, '读取操作列表');
        return sendJson(res, 200, { ok: true, ...service.listOperations({
          state: query.get('state') || null,
          caseId: query.get('caseId') || null,
          ...userContext(req),
        }) });
      }
      if (pathname === '/api/cases' && method === 'GET') {
        requireRole(req, ROLE_OP_READ, '读取案卷列表');
        return sendJson(res, 200, service.listCases(userContext(req)));
      }
      if (pathname === '/api/cases' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '新建案卷');
        const body = await readJson(req);
        return sendJson(res, 200, service.createCase(body, userContext(req)));
      }
      const caseAction = pathname.match(/^\/api\/cases\/([^/]+)\/(close|reopen|archive)$/);
      if (caseAction && method === 'POST') {
        requireRole(req, ROLE_STAFF, '案卷生命周期操作');
        const body = await readJson(req);
        const caseId = decodeURIComponent(caseAction[1]);
        const ctx = userContext(req);
        if (caseAction[2] === 'close') return sendJson(res, 200, service.closeCase(caseId, body, ctx));
        if (caseAction[2] === 'reopen') return sendJson(res, 200, service.reopenCase(caseId, ctx));
        return sendJson(res, 200, service.archiveCase(caseId, ctx));
      }
      const caseDetail = pathname.match(/^\/api\/cases\/([^/]+)$/);
      if (caseDetail) requireRole(req, ROLE_OP_READ, '读取案卷详情');
      if (caseDetail && method === 'GET') {
        return sendJson(res, 200, service.getCaseDetail(decodeURIComponent(caseDetail[1]), userContext(req)));
      }
      if (caseDetail && method === 'PATCH') {
        requireRole(req, ROLE_STAFF, '编辑案卷');
        const body = await readJson(req);
        return sendJson(res, 200, service.updateCase(decodeURIComponent(caseDetail[1]), body, userContext(req)));
      }
      const caseReport = pathname.match(/^\/api\/cases\/([^/]+)\/report$/);
      if (caseReport) requireRole(req, ROLE_OP_READ, '导出案卷报告');
      if (caseReport && method === 'GET') {
        const report = service.getCaseReport(decodeURIComponent(caseReport[1]), userContext(req));
        const format = query.get('format') || 'json';
        if (format === 'text') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(renderCaseReport(report));
          return;
        }
        if (format === 'html' || format === 'doc') {
          const html = renderCaseReportHtml(report);
          res.writeHead(200, {
            'Content-Type': format === 'doc'
              ? 'application/msword; charset=utf-8'
              : 'text/html; charset=utf-8',
            ...(format === 'doc' ? { 'Content-Disposition': 'attachment; filename="case-report.doc"' } : {}),
          });
          res.end(html);
          return;
        }
        return sendJson(res, 200, report);
      }
      const opMatch = pathname.match(/^\/api\/operations\/([^/]+)$/);
      if (opMatch) requireRole(req, ROLE_OP_READ, '读取操作详情');
      if (opMatch && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...service.getOperation(decodeURIComponent(opMatch[1]), userContext(req)) });
      }
      const runReplay = pathname.match(/^\/api\/runs\/([^/]+)\/replay$/);
      if (runReplay) requireRole(req, ROLE_OP_READ, '读取任务回放');
      if (runReplay && method === 'GET') {
        const replayData = service.getTaskReplay(decodeURIComponent(runReplay[1]), userContext(req));
        if (query.get('format') === 'text') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`${renderTaskReplay(replayData).join('\n')}\n`);
          return;
        }
        return sendJson(res, 200, { ok: true, ...replayData });
      }
      const opBody = pathname.match(/^\/api\/operations\/([^/]+)\/body$/);
      if (opBody) requireRole(req, ROLE_DOC_READ, '读取操作正文');
      if (opBody && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...service.getOperationBody(decodeURIComponent(opBody[1]), userContext(req)) });
      }
      if (opBody && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, service.editOperationBody(decodeURIComponent(opBody[1]), { ...body, ...userContext(req) }));
      }
      const opRevisions = pathname.match(/^\/api\/operations\/([^/]+)\/revisions$/);
      if (opRevisions) requireRole(req, ROLE_DOC_READ, '读取操作历史');
      if (opRevisions && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...service.listOperationRevisions(decodeURIComponent(opRevisions[1]), userContext(req)) });
      }
      const opAttachment = pathname.match(/^\/api\/operations\/([^/]+)\/attachments\/([^/]+)$/);
      if (opAttachment) requireRole(req, ROLE_DOC_READ, '下载附件');
      if (opAttachment && method === 'GET') {
        const file = service.getAttachment(
          decodeURIComponent(opAttachment[1]), decodeURIComponent(opAttachment[2]), userContext(req),
        );
        return sendBinary(res, file.content, { filename: file.name, mime: file.mime });
      }
      const opChallenge = pathname.match(/^\/api\/operations\/([^/]+)\/challenge$/);
      if (opChallenge) requireRole(req, ROLE_APPROVE, '发起确认');
      if (opChallenge && method === 'POST') {
        return sendJson(res, 200, { ok: true, challenge: service.beginChallenge(decodeURIComponent(opChallenge[1]), userContext(req)) });
      }
      const opReject = pathname.match(/^\/api\/operations\/([^/]+)\/reject$/);
      if (opReject) requireRole(req, ROLE_APPROVE, '驳回操作');
      if (opReject && method === 'POST') {
        return sendJson(res, 200, service.rejectOperation(decodeURIComponent(opReject[1]), userContext(req)));
      }
      const opTamper = pathname.match(/^\/api\/operations\/([^/]+)\/verify-tamper$/);
      if (opTamper) requireRole(req, ROLE_APPROVE, '校验操作');
      if (opTamper && method === 'POST') {
        return sendJson(res, 200, service.verifyTamper(decodeURIComponent(opTamper[1]), userContext(req)));
      }
      const opSend = pathname.match(/^\/api\/operations\/([^/]+)\/send$/);
      if (opSend) requireRole(req, ROLE_APPROVE, '执行操作');
      if (opSend && method === 'POST') {
        return sendJson(res, 200, await service.sendOperation(decodeURIComponent(opSend[1]), userContext(req)));
      }
      const mailApproval = pathname.match(/^\/api\/operations\/([^/]+)\/approve-mail$/);
      if (mailApproval && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '审核企业邮件');
        const body = await readJson(req);
        return sendJson(res, 200, await service.approveEnterpriseMail(decodeURIComponent(mailApproval[1]), {
          ...userContext(req), operationHash: body.operationHash,
        }));
      }
      const mailTransfer = pathname.match(/^\/api\/operations\/([^/]+)\/transfer-mail$/);
      if (mailTransfer && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '转交企业邮件审批');
        const body = await readJson(req);
        return sendJson(res, 200, service.transferEnterpriseMail(decodeURIComponent(mailTransfer[1]), {
          ...userContext(req), to: body.to, operationHash: body.operationHash,
        }));
      }
      if (pathname === '/api/rollback' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '回滚');
        const body = await readJson(req);
        return sendJson(res, 200, service.rollback(body.seq));
      }
      if (pathname === '/api/device' && method === 'GET') {
        const view = service.getDevice(userContext(req));
        return sendJson(res, 200, {
          ok: true,
          ...view,
          // 只下发标签/身份，绝不下发密钥
          devices: devices.map((/** @type {any} */ { label, deviceId, provisionedAt }) => ({ label, deviceId, provisionedAt })),
          selected: deviceState && deviceState.selected ? deviceState.selected : service.deviceId,
        });
      }
      if (pathname === '/api/screenshare/start' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '发起屏幕共享');
        const body = await readJson(req);
        return sendJson(res, 200, {
          ok: true,
          ...service.startScreenShare({
            target: body.target, surface: body.surface, ...userContext(req),
          }),
        });
      }
      if (pathname === '/api/screenshare/stop' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '结束屏幕共享');
        const body = await readJson(req);
        return sendJson(res, 200, {
          ok: true,
          ...service.stopScreenShare({
            sessionId: body.sessionId, ...userContext(req),
          }),
        });
      }
      if (pathname === '/api/audios' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取录音列表');
        return sendJson(res, 200, { ok: true, items: service.listAudios(userContext(req)) });
      }
      if (pathname === '/api/audios' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '上传录音');
        // base64 上限按 5MB 音频留余量（约 6.7MB 文本）
        const body = await readJson(req, 8 * 1024 * 1024);
        return sendJson(res, 200, { ok: true, ...service.saveAudio({ ...body, ...userContext(req) }) });
      }
      const audioTranscribe = pathname.match(/^\/api\/audios\/([^/]+)\/transcribe$/);
      if (audioTranscribe) requireRole(req, ROLE_STAFF, '转写录音');
      if (audioTranscribe && method === 'POST') {
        return sendJson(res, 200, {
          ok: true,
          ...(await service.transcribeAudioFile({
            id: decodeURIComponent(audioTranscribe[1]), ...userContext(req),
          })),
        });
      }
      if (pathname === '/api/devices/select' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '切换确认设备');
        const body = await readJson(req);
        const label = String(body.label || '').trim();
        const device = devices.find((/** @type {any} */ d) => d.label === label);
        if (!device) {
          return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `设备不存在：${label}` } });
        }
        const view = service.setNearfieldDevice({
          key: device.key,
          deviceId: device.label,
          // 表里的 deviceId 是板端挑战返回的权威 8 字节 id，直接用它，别拿 hex 再派生
          deviceIdBytes: Buffer.from(device.deviceId, 'hex'),
          deviceLabel: device.label,
        });
        if (deviceState) deviceState.selected = device.label;
        return sendJson(res, 200, { ok: true, selected: device.label, device: view });
      }
      if (pathname === '/api/phone/pair' && method === 'POST') {
        if (!service.pairingCode) {
          throw new ConsoleError('CONFLICT', '本机未启用配对码（请用 npm run start:lan 启动）', 409);
        }
        if (rateLimited(pairAttempts, clientIp(req), PAIR_LIMIT)) {
          throw new ConsoleError('RATE_LIMITED', '配对尝试过多，请 1 分钟后再试', 429);
        }
        const body = await readJson(req);
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!safeEqual(code, service.pairingCode)) {
          throw new ConsoleError('INVALID_CODE', '配对码不正确', 401);
        }
        const token = crypto.randomBytes(24).toString('base64url');
        const expiresAt = Date.now() + SESSION_TTL_MS;
        phoneSessions.set(token, { expiresAt });
        return sendJson(res, 200, { ok: true, token, expiresAt: new Date(expiresAt).toISOString(), ttlSec: SESSION_TTL_MS / 1000 });
      }
      if (pathname === '/api/phone/state' && method === 'GET') {
        requirePhoneSession(req);
        return sendJson(res, 200, { ok: true, ...service.getPhoneState() });
      }
      if (pathname === '/api/phone/decision' && method === 'POST') {
        requirePhoneSession(req);
        if (rateLimited(decisionAttempts, clientIp(req), DECISION_LIMIT)) {
          throw new ConsoleError('RATE_LIMITED', '确认提交过于频繁，请稍后再试', 429);
        }
        const body = await readJson(req);
        return sendJson(res, 200, await service.submitPhoneDecision(body.challengeId, body.frame));
      }
      const decideMatch = pathname.match(/^\/api\/device\/challenges\/([^/]+)\/decide$/);
      if (decideMatch) requireRole(req, ROLE_DEVICE, '虚拟设备批准');
      if (decideMatch && method === 'POST') {
        if (!allowVirtualConfirm) {
          throw new ConsoleError('CONFLICT', '已启用真实动作，虚拟设备批准入口已关闭；请用手机/WS63 确认', 409);
        }
        const body = await readJson(req);
        return sendJson(res, 200, await service.decideChallenge(decodeURIComponent(decideMatch[1]), body.decision, userContext(req)));
      }
      const expireMatch = pathname.match(/^\/api\/device\/challenges\/([^/]+)\/expire$/);
      if (expireMatch) requireRole(req, ROLE_DEVICE, '模拟确认超时');
      if (expireMatch && method === 'POST') {
        if (!allowVirtualConfirm) throw new ConsoleError('CONFLICT', '虚拟设备入口已关闭', 409);
        return sendJson(res, 200, service.expireChallenge(decodeURIComponent(expireMatch[1])));
      }
      const tamperMatch = pathname.match(/^\/api\/device\/challenges\/([^/]+)\/tamper$/);
      if (tamperMatch) requireRole(req, ROLE_DEVICE, '篡改确认帧');
      if (tamperMatch && method === 'POST') {
        if (!allowVirtualConfirm) throw new ConsoleError('CONFLICT', '虚拟设备入口已关闭', 409);
        return sendJson(res, 200, await service.tamperChallenge(decodeURIComponent(tamperMatch[1])));
      }
      if (pathname === '/api/device/replay' && method === 'POST') {
        requireRole(req, ROLE_DEVICE, '重放确认');
        if (!allowVirtualConfirm) {
          throw new ConsoleError('CONFLICT', '已启用真实动作，虚拟设备入口已关闭', 409);
        }
        return sendJson(res, 200, service.replayLastDecision());
      }
      if (pathname === '/api/governance' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '读取治理数据');
        return sendJson(res, 200, { ok: true, ...service.getGovernance(userContext(req)) });
      }
      if (pathname === '/api/governance/approval-policies' && method === 'GET') {
        requireRole(req, ROLE_ADMIN, '读取审批策略');
        return sendJson(res, 200, service.listApprovalPolicies());
      }
      if (pathname === '/api/governance/mail-pause') {
        requireRole(req, ROLE_ADMIN, '管理企业邮件停发');
        if (method === 'GET') return sendJson(res, 200, { ok: true, enabled: Boolean(service.mailApprover), status: service.enterpriseMailPause() });
        if (method === 'POST') {
          const body = await readJson(req);
          return sendJson(res, 200, { ok: true, status: service.setEnterpriseMailPause({ ...body, ...userContext(req) }) });
        }
      }
      if (pathname === '/api/mcp/discover' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '发现 MCP 工具');
        const body = await readJson(req);
        return sendJson(res, 200, await service.discoverMcp({
          ...body,
          by: req.user ? req.user.username : null,
        }));
      }
      if (pathname === '/api/mcp/register' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '注册 MCP 工具');
        const body = await readJson(req);
        return sendJson(res, 200, await service.registerMcp({
          ...body,
          by: req.user ? req.user.username : null,
        }));
      }
      if (pathname === '/api/governance/review' && method === 'POST') {
        requireRole(req, ROLE_REVIEW, '风险复核');
        const body = await readJson(req);
        return sendJson(res, 200, service.reviewRisk(body));
      }
      if (pathname === '/api/governance/audit-tamper-demo' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '审计篡改演示');
        return sendJson(res, 200, service.auditTamperDemo());
      }
      if (pathname === '/api/audit' && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '读取审计日志');
        return sendJson(res, 200, service.listAudit({
          after: query.get('after') || 0,
          limit: query.get('limit') || 100,
          kind: query.get('kind') || '',
        }));
      }
      if (pathname === '/api/audit/rotate' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '轮转审计日志');
        const body = await readJson(req);
        return sendJson(res, 200, service.rotateAudit({
          reason: String(body.reason || 'manual').slice(0, 80),
          by: req.user ? req.user.username : null,
        }));
      }
      if (pathname === '/api/audit/prune' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '清理旧审计归档');
        const body = await readJson(req);
        return sendJson(res, 200, service.pruneAuditArchives({ keep: body.keep }));
      }
      if (pathname === '/api/audit/export' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '导出审计快照到外部存储');
        const body = await readJson(req);
        return sendJson(res, 200, service.exportAuditSnapshot({
          by: req.user ? req.user.username : null,
          includeArchives: body.includeArchives !== false,
        }));
      }
      if (pathname === '/api/audit/external' && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '查看审计外部存储状态');
        return sendJson(res, 200, service.getAuditExternalStatus());
      }
      if (pathname === '/api/audit/external/verify' && method === 'POST') {
        requireRole(req, ROLE_AUDIT, '校验审计外部快照');
        const body = await readJson(req);
        return sendJson(res, 200, service.verifyAuditExport({ name: body.name || null }));
      }
      const tenantAudit = pathname.match(/^\/api\/audit\/tenant\/([^/]+)$/);
      if (tenantAudit && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '读取租户审计链');
        return sendJson(res, 200, service.getTenantAudit(decodeURIComponent(tenantAudit[1]), userContext(req)));
      }
      if (pathname === '/api/report' && method === 'GET') {
        requireRole(req, ROLE_AUDIT, '导出治理报告');
        return sendHtml(res, 200, service.getReport());
      }
      if (pathname === '/api/mode' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '修改自动模式');
        const body = await readJson(req);
        if (productMode && body.mode === 'auto-full') {
          throw new ConsoleError('FORBIDDEN', '产品模式不允许全自动演示模式', 403);
        }
        return sendJson(res, 200, service.setAutoMode(body.mode));
      }
      if (pathname === '/api/reset' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '重置工作区');
        if (productMode) throw new ConsoleError('FORBIDDEN', '产品模式不允许重置工作区', 403);
        return sendJson(res, 200, { ok: true, state: service.reset() });
      }
      if (pathname === '/api/attachments/prune' && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '清理过期附件');
        const body = await readJson(req);
        const days = Number(body.days || process.env.SAFE_OFFICE_ATTACHMENT_RETENTION_DAYS || 0);
        return sendJson(res, 200, service.pruneAttachments({ days }));
      }
      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知接口：${pathname}` } });
      }

      // ---------- 静态 ----------
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET/HEAD' } });
      }
      return serveStatic(res, publicDir, pathname);
    } catch (errRaw) { const err = /** @type {any} */ (errRaw);
      if (err instanceof ConsoleError) {
        return sendJson(res, err.status || 400, {
          ok: false, error: { code: err.code, message: err.message, detail: err.detail },
        });
      }
      // 不把堆栈返回给浏览器；控制台留一行便于调试
      console.error('[console]', err);
      return sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: '服务内部错误' } });
    }
  }
  /** @type {any} */ (server).consoleService = service;
  return server;
}

// 控制台的设备身份：显式设置 SAFE_OFFICE_DEVICE 时，deviceId 与显示名都跟着走。
// 不设置时返回空对象，保持原有默认（deviceId=ws63-A / 虚拟确认器显示名）。
/**
 * @param {any} [env]
 */
function consoleIdentityFromEnv(env = process.env) {
  const label = String(env.SAFE_OFFICE_DEVICE || '').trim();
  return label ? { deviceId: label, deviceLabel: label } : {};
}

/**
 * @param {any} [options]
 */
async function startServer({
  port = Number(process.env.PORT) || 7812,
  host = '127.0.0.1',
  allowLan = false,
  service,
  publicDir,
  pairingCode = null,
  documentsStore = null,
  blobStore = null,
  commandBodyLimit = DEFAULT_COMMAND_BODY_LIMIT,
  commandLimitPerHour = Number(process.env.SAFE_OFFICE_COMMAND_LIMIT_PER_HOUR) || 0,
  storeFile = process.env.SAFE_OFFICE_STORE_FILE || ':memory:',
  auditFile = process.env.SAFE_OFFICE_AUDIT_FILE || null,
  mcpConfigFile = process.env.SAFE_OFFICE_MCP_FILE || null,
  mailer = null,
  auth = null,
  allowVirtualConfirm = true,
  inboxReader = null,
  mailApprover = null,
  mailApprovers = null,
  mailApprovalMode = 'any',
  mailEscalationApprover = null,
  mailApprovalSlaMs = 30 * 60 * 1000,
  approvalPolicies = null,
  approvalPoliciesFile = null,
  productMode = false,
  operationTtlMs = 5 * 60 * 1000,
} = {}) {
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !allowLan) {
    throw new Error('控制台默认只监听回环地址；要上局域网请显式传 allowLan: true（且只开放确认端）');
  }
  // 真板确认端（docs/11 下一步）：设置 SAFE_OFFICE_NEARFIELD_PORT=COM11 时，
  // 挑战帧走串口发给板子，决定来自物理按键；不设置则继续走虚拟设备。
  const nearfieldPort = String(process.env.SAFE_OFFICE_NEARFIELD_PORT || '').trim() || null;
  const challengeTtlSec = Number(process.env.SAFE_OFFICE_CHALLENGE_TTL_SEC || '') || 30;
  const nearfieldTransportFactory = nearfieldPort
    ? createSerialNearfieldFactory({
      portPath: nearfieldPort,
      logger: (line) => console.log(`[nearfield] ${line}`),
    })
    : null;
  // 闸4 也走真板确认（docs/59）：默认关；开启后高危步骤必须板端按键，失败不回退模拟
  const gate4Nearfield = Boolean(nearfieldPort)
    && String(process.env.SAFE_OFFICE_GATE4_NEARFIELD || '') === '1';
  // 一机一钥（docs/60）：钥匙优先级 = SAFE_OFFICE_SFC1_KEY > 设备表（SAFE_OFFICE_DEVICE 标签）；
  // 生产模式不允许回退演示密钥；接真板却没有钥匙时直接启动失败（不带病运行）。
  const production = String(process.env.SAFE_OFFICE_PRODUCTION || '') === '1';
  const deviceLabel = String(process.env.SAFE_OFFICE_DEVICE || 'ws63-A').trim() || 'ws63-A';
  let nearfieldKey = null;
  let resolvedDevice = null;
  try {
    resolvedDevice = resolveDeviceKey({
      label: deviceLabel,
      envKey: String(process.env.SAFE_OFFICE_SFC1_KEY || '').trim(),
      production,
    });
    nearfieldKey = resolvedDevice.key;
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    if (production || nearfieldPort) throw new Error(`确认密钥不可用：${err.message}`);
    // 非生产且未接真板：保留默认演示密钥（虚拟设备路径）
    console.warn(`⚠ 未加载到设备密钥，虚拟确认继续使用演示密钥：${err.message}`);
  }
  // 录音转写（v0.51）：SAFE_OFFICE_ASR=1 才创建腾讯云客户端；配置不全只告警，不阻塞启动
  let asrClient = null;
  try {
    asrClient = createAsrFromEnv(process.env);
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.warn(`⚠ ASR 配置不完整，录音转写保持模拟：${err.message}`);
  }
  // 设备联动（v0.52）：确认后用同一块板执行 GPIO；端口默认跟随近场串口
  const actuatorPort = String(process.env.SAFE_OFFICE_ACTUATOR_PORT || '').trim() || nearfieldPort;
  // 继电器/锁体（docs/68）：SAFE_OFFICE_ACTUATOR_RELAY_PIN=12 时 unlock/lock 改走 IO12；
  // 不配则保持 IO13 LED 演示。
  const relayPinRaw = String(process.env.SAFE_OFFICE_ACTUATOR_RELAY_PIN || '').trim();
  const actuatorRelayPin = relayPinRaw ? Number(relayPinRaw) : null;
  // 双板拓扑（docs/74）：确认用 B 的钥匙，执行用 A 的钥匙。默认沿用 nearfieldKey，
  // 配了 SAFE_OFFICE_ACTUATOR_DEVICE 才单独解析执行端钥匙；解析失败不回退到确认钥匙。
  const actuatorDeviceLabel = String(process.env.SAFE_OFFICE_ACTUATOR_DEVICE || '').trim();
  let actuatorKey = nearfieldKey;
  let actuatorKeyOk = true;
  if (actuatorDeviceLabel) {
    try {
      actuatorKey = resolveDeviceKey({ label: actuatorDeviceLabel, production }).key;
    } catch (errRaw) { const err = /** @type {any} */ (errRaw);
      actuatorKeyOk = false;
      console.warn(`⚠ 执行端「${actuatorDeviceLabel}」钥匙不可用：${err.message}；设备执行不启用`);
    }
  }
  let actuator = null;
  try {
    if (actuatorPort && actuatorKey && actuatorKeyOk) {
      actuator = createSerialActuator({ portPath: actuatorPort, key: actuatorKey, relayPin: actuatorRelayPin });
    }
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.warn(`⚠ 设备执行未启用：${err.message}`);
  }
  if (actuator) {
    console.log(`  执行端：${actuatorDeviceLabel || deviceLabel} @ ${actuatorPort}${actuatorRelayPin === 12 ? ' / IO12 继电器' : ''}`);
  }
  let instance = service;
  if (!instance) {
    if (pairingCode) {
      const key = Buffer.from(await SFC1.deriveKey(pairingCode));
      instance = new ConsoleService({
        nearfieldKey: key,
        deviceId: 'phone-A',
        deviceLabel: '手机确认端（演示）',
        pairingCode,
        ttlSec: challengeTtlSec,
        documentsStore,
        blobStore,
        storeFile,
        auditFile,
        mcpConfigFile,
        inboxReader,
        asr: asrClient,
        actuator,
        mailer: mailer || new FakeMailer(),
        mailApprover,
        mailApprovers,
        mailApprovalMode,
        mailEscalationApprover,
        mailApprovalSlaMs,
        approvalPolicies,
        approvalPoliciesFile,
        productMode,
        operationTtlMs,
        mailUserInfo: auth ? (username) => auth.userInfo(username) : null,
      });
    } else {
      instance = new ConsoleService({
        documentsStore, blobStore, storeFile, auditFile, mcpConfigFile,
        inboxReader,
        asr: asrClient,
        actuator,
        mailer: mailer || new FakeMailer(),
        mailApprover,
        mailApprovers,
        mailApprovalMode,
        mailEscalationApprover,
        mailApprovalSlaMs,
        approvalPolicies,
        approvalPoliciesFile,
        productMode,
        operationTtlMs,
        mailUserInfo: auth ? (username) => auth.userInfo(username) : null,
        nearfieldTransportFactory,
        gate4Nearfield,
        ttlSec: challengeTtlSec,
        // 设备身份：设备表命中时用表里的权威 8 字节 id；否则按 SAFE_OFFICE_DEVICE 派生
        ...(resolvedDevice && resolvedDevice.record
          ? {
              deviceId: resolvedDevice.record.label,
              deviceIdBytes: Buffer.from(resolvedDevice.record.deviceId, 'hex'),
              deviceLabel: resolvedDevice.record.label,
            }
          : consoleIdentityFromEnv()),
        ...(nearfieldKey ? { nearfieldKey } : {}),
      });
    }
  }
  // 审计保留策略：配置了 SAFE_OFFICE_AUDIT_RETENTION_DAYS 才在启动时轮转一次
  if (typeof instance.autoRotateAuditIfDue === 'function') {
    try {
      const rotated = instance.autoRotateAuditIfDue();
      if (rotated.rotated) console.log(`审计轮转：${rotated.reason} → ${rotated.archive.audit}`);
    } catch (errRaw) { const err = /** @type {any} */ (errRaw);
      console.warn(`⚠ 审计自动轮转失败：${err.message}`);
    }
  }
  // 附件保留策略：配置了 SAFE_OFFICE_ATTACHMENT_RETENTION_DAYS 才在启动时清理一次
  const retentionDays = Number(process.env.SAFE_OFFICE_ATTACHMENT_RETENTION_DAYS || 0);
  if (retentionDays > 0 && typeof instance.pruneAttachments === 'function') {
    try {
      const pruned = instance.pruneAttachments({ days: retentionDays });
      if (pruned.deleted > 0) console.log(`附件保留：清理 ${pruned.deleted} 个过期内容（保留被引用 ${pruned.keptReferenced} 个）`);
    } catch (errRaw) { const err = /** @type {any} */ (errRaw);
      console.warn(`⚠ 附件保留清理失败：${err.message}`);
    }
  }
  // 启动重连持久化的 MCP 服务；单个失败只记录，不阻塞启动
  if (instance.mcpRestorePromise) {
    try { await instance.mcpRestorePromise; } catch { /* 恢复失败不阻塞 */ }
  }
  if (instance.startBouncePolling) instance.startBouncePolling();
  if (instance.startAutoReplyPolling) instance.startAutoReplyPolling();
  if (instance.startAuditExportTimer && instance.startAuditExportTimer()) {
    console.log(`审计外部快照：每 ${Math.round(instance.auditExportIntervalMs / 60000)} 分钟导出，保留 ${instance.auditExportKeep} 份`);
  }
  // 多设备（docs/60）：设备表里的记录用于 UI 下拉与运行时切换；密钥只在服务端内存里
  /** @type {any[]} */
  let deviceTable = [];
  try {
    deviceTable = readDeviceTable()
      .map((d) => ({
        label: d.label,
        deviceId: d.deviceId,
        key: Buffer.from(d.key, 'base64'),
        provisionedAt: d.provisionedAt,
      }))
      .filter((d) => d.key.length === 32);
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    if (production || nearfieldPort) throw new Error(`设备表不可用：${err.message}`);
    console.warn(`⚠ 设备表不可用：${err.message}`);
  }
  const deviceState = {
    selected: deviceTable.some((d) => d.label === deviceLabel)
      ? deviceLabel
      : (deviceTable[0] ? deviceTable[0].label : deviceLabel),
  };
  const server = createConsoleServer({
    service: instance, publicDir, commandBodyLimit, commandLimitPerHour, auth, allowVirtualConfirm,
    nearfieldSerial: Boolean(nearfieldPort), inboxReader,
    devices: deviceTable, deviceState, productMode,
  });
  return new Promise((resolve, reject) => {
    const listen = () => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        const actualPort = typeof address === 'object' && address ? address.port : port;
        // 临时端口恰好落在 fetch 禁用列表：关掉重试，避免测试偶发 bad port
        if (port === 0 && isFetchBadPort(actualPort)) {
          server.close(() => listen());
          return;
        }
        resolve({
          server,
          service: instance,
          url: `http://${host}:${actualPort}`,
          phoneUrls: pairingCode ? lanUrls(actualPort) : [],
          pairingCode: instance.pairingCode || null,
          close: () => new Promise((/** @type {(value?: any) => void} */ done) => {
            server.close(() => {
              instance.close();
              try { if (documentsStore) documentsStore.close(); } catch { /* ignore */ }
              try { if (blobStore) blobStore.close(); } catch { /* ignore */ }
              done();
            });
            // 浏览器轮询会保持 keep-alive 连接；shutdown 时主动断开，避免 close 长时间不回调
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            else if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
          }),
        });
      });
    };
    listen();
  });
}

if (require.main === module) {
  // 先读 config.env（KEY=VALUE）；命令行/系统环境变量优先，配置文件不覆盖
  const configInfo = loadConfigFile(path.join(__dirname, 'config.env'));
  const argv = process.argv.slice(2);
  const hostOverride = String(process.env.SAFE_OFFICE_HOST || '');
  const lan = argv.includes('--lan') ||
    (hostOverride !== '' && !['127.0.0.1', 'localhost', '::1'].includes(hostOverride));
  const codeArg = argv.find((arg) => arg.startsWith('--code='));
  const pairingCode = codeArg
    ? codeArg.slice('--code='.length)
    : process.env.SAFE_OFFICE_PHONE_CODE || (lan ? randomPairingCode() : null);
  // 导入的真实资料：默认落在 prototype/data/documents.db（已 gitignore）
  // 控制台默认落盘：操作/审计都在 prototype/data 下（已 gitignore）。
  // 显式设 SAFE_OFFICE_STORE_FILE=:memory: 可回到内存模式（测试/一次性演示）。
  const storeFile = process.env.SAFE_OFFICE_STORE_FILE
    || path.join(__dirname, 'data', 'operations.db');
  const auditFile = process.env.SAFE_OFFICE_AUDIT_FILE
    || path.join(__dirname, 'data', 'audit.jsonl');
  const documentsDb = process.env.SAFE_OFFICE_DOCS_DB
    || path.join(__dirname, 'data', 'documents.db');
  const usersFile = process.env.SAFE_OFFICE_USERS_FILE || path.join(__dirname, 'data', 'users.json');
  const sessionsFile = process.env.SAFE_OFFICE_SESSIONS_FILE || path.join(__dirname, 'data', 'sessions.json');
  /** @type {any} */
  let auth = null;
  try {
    auth = createAuthFromFile(usersFile, { sessionFile: sessionsFile });
    if (auth && auth.sessionLoadError) {
      console.warn(`⚠ 会话文件恢复失败（${sessionsFile}）：${auth.sessionLoadError}；旧会话已丢弃`);
    }
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.error(`✗ 用户表加载失败（${usersFile}）：${err.message}`);
    process.exit(1);
  }
  const enterpriseMode = process.env.SAFE_OFFICE_MODE === 'enterprise';
  const productMode = enterpriseMode || process.env.SAFE_OFFICE_PRODUCT === '1';
  if (productMode && !(process.env.SAFE_OFFICE_LLM_ENDPOINT && process.env.SAFE_OFFICE_LLM_KEY)) {
    console.error('✗ 产品模式要求真实模型：请配置 SAFE_OFFICE_LLM_ENDPOINT / SAFE_OFFICE_LLM_KEY');
    process.exit(1);
  }
  const mailApprovers = enterpriseMode
    ? [...new Set(String(process.env.SAFE_OFFICE_MAIL_APPROVERS || process.env.SAFE_OFFICE_MAIL_APPROVER || '')
      .split(',').map((name) => name.trim()).filter(Boolean))]
    : [];
  const mailApprover = mailApprovers[0] || null;
  const mailApprovalMode = process.env.SAFE_OFFICE_MAIL_APPROVAL_MODE === 'all'
    ? 'all'
    : (process.env.SAFE_OFFICE_MAIL_APPROVAL_MODE === 'sequential' ? 'sequential' : 'any');
  const mailEscalationApprover = enterpriseMode
    ? (process.env.SAFE_OFFICE_MAIL_ESCALATION_APPROVER || '').trim() || null
    : null;
  const mailApprovalSlaMs = Math.max(1, Number(process.env.SAFE_OFFICE_MAIL_APPROVAL_SLA_MIN) || 30) * 60 * 1000;
  const approvalPoliciesFile = process.env.SAFE_OFFICE_APPROVAL_POLICIES_FILE
    || path.join(__dirname, 'data', 'approval-policies.json');
  /** @type {any[]} */
  let approvalPolicies = [];
  try {
    approvalPolicies = loadPolicies(approvalPoliciesFile);
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.error(`✗ 审批策略加载失败（${approvalPoliciesFile}）：${err.message}`);
    process.exit(1);
  }
  const maxPolicySlaMs = approvalPolicies.reduce(
    (max, policy) => Math.max(max, policy.slaMinutes ? policy.slaMinutes * 60 * 1000 : 0), 0,
  );
  const effectiveSlaMs = Math.max(mailApprovalSlaMs, maxPolicySlaMs);
  // 企业审批需要留出处理与升级时间：默认 24 小时，并保证长于 SLA
  const operationTtlMs = (() => {
    const minutes = Math.max(1, Number(process.env.SAFE_OFFICE_OPERATION_TTL_MIN) || (enterpriseMode ? 24 * 60 : 5));
    const base = minutes * 60 * 1000;
    return enterpriseMode && base <= effectiveSlaMs ? effectiveSlaMs + 60 * 60 * 1000 : base;
  })();
  const invalidApprovers = [...mailApprovers, ...(mailEscalationApprover ? [mailEscalationApprover] : [])]
    .filter((name) => {
      const user = auth?.userInfo(name);
      return !user || user.disabled || user.role !== '管理员';
    });
  if (enterpriseMode && (!mailApprovers.length || invalidApprovers.length)) {
    console.error(`✗ 企业模式要求 SAFE_OFFICE_MAIL_APPROVER(S) 与升级审批人指向启用的管理员`
      + `${invalidApprovers.length ? `（无效：${invalidApprovers.join('、')}）` : ''}：${usersFile}`);
    process.exit(1);
  }
  if (enterpriseMode && (mailApprovalMode === 'all' || mailApprovalMode === 'sequential')
    && mailApprovers.length < 2) {
    console.error(`✗ ${mailApprovalMode === 'sequential' ? '串行' : '会签'}模式`
      + `（SAFE_OFFICE_MAIL_APPROVAL_MODE=${mailApprovalMode}）至少需要两名审批人`);
    process.exit(1);
  }
  const policyApprovers = [...new Set(approvalPolicies.flatMap(
    (policy) => [...policy.approvers, ...(policy.escalationApprover ? [policy.escalationApprover] : [])],
  ))];
  const invalidPolicyApprovers = policyApprovers.filter((name) => {
    const user = auth?.userInfo(name);
    return !user || user.disabled || user.role !== '管理员';
  });
  if (enterpriseMode && invalidPolicyApprovers.length) {
    console.error(`✗ 审批策略引用了无效管理员：${invalidPolicyApprovers.join('、')}（${approvalPoliciesFile}）`);
    process.exit(1);
  }
  if (process.env.SAFE_OFFICE_AUTH === 'required' && !auth) {
    console.error(`✗ SAFE_OFFICE_AUTH=required 但没有用户：${usersFile}（用 add-user.cjs 添加）`);
    process.exit(1);
  }
  let smtpMailer = null;
  try {
    smtpMailer = createMailerPoolFromEnv(process.env, { required: enterpriseMode || productMode });
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    if (enterpriseMode) {
      console.error('✗ 企业模式 SMTP 配置不完整或无效，拒绝启动；请检查 SMTP 账号与收件人白名单');
      process.exit(1);
    }
    console.warn(`⚠ SMTP 配置不完整：${err.message}；本次使用模拟发送`);
  }
  let inboxReader = null;
  try {
    inboxReader = createInboxReaderFromEnv();
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.warn(`⚠ IMAP 收件箱配置不完整：${err.message}；收件箱同步不可用`);
  }
  // 启用真实动作（SMTP / 真实打印机）时默认关闭虚拟设备批准入口
  const allowVirtualConfirm = !productMode && (process.env.SAFE_OFFICE_ALLOW_VIRTUAL_CONFIRM === '1'
    || !(smtpMailer || process.env.SAFE_OFFICE_PRINTER));
  let documentsStore = null;
  try {
    documentsStore = new DocumentStore(documentsDb);
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.warn(`⚠ 文档库打不开（${documentsDb}）：${err.message}；本次只用样例文档`);
  }
  // 附件内容：默认落在 prototype/data/attachments.db（已 gitignore）
  const attachmentsDb = process.env.SAFE_OFFICE_ATTACHMENTS_DB
    || path.join(__dirname, 'data', 'attachments.db');
  let blobStore = null;
  try {
    const blobKey = parseKey(process.env.SAFE_OFFICE_BLOB_KEY || null);
    blobStore = new BlobStore(attachmentsDb, { key: blobKey });
  } catch (errRaw) { const err = /** @type {any} */ (errRaw);
    console.warn(`⚠ 附件库打不开（${attachmentsDb}）：${err.message}；本次不能带附件`);
  }
  const mcpConfigFile = process.env.SAFE_OFFICE_MCP_FILE
    || path.join(__dirname, 'data', 'mcp-servers.json');
  startServer({
    port: Number(process.env.PORT) || 7812,
    host: hostOverride || (lan ? '0.0.0.0' : '127.0.0.1'),
    allowLan: lan,
    pairingCode,
    documentsStore,
    blobStore,
    storeFile,
    auditFile,
    mcpConfigFile,
    mailer: smtpMailer || new FakeMailer(),
    auth,
    allowVirtualConfirm,
    inboxReader,
    mailApprover,
    mailApprovers,
    mailApprovalMode,
    mailEscalationApprover,
    mailApprovalSlaMs,
    approvalPolicies,
    approvalPoliciesFile,
    productMode,
    operationTtlMs,
  }).then(({ url, phoneUrls, pairingCode: code, service }) => {
    console.log(`安全智慧办公 · 办公套件控制台 v${VERSION}`);
    if (enterpriseMode) console.log('  运行模式：企业试点');
    if (productMode) console.log('  产品模式：已隐藏演示入口与样例');
    console.log(`  ${url}`);
    const model = service.getState().model;
    console.log(`  模型：${model.mode}${model.model ? ` / ${model.model}` : ''}`);
    if (smtpMailer) console.log('  邮件：SMTP 真实发送（收件人白名单已启用）');
    if (service.approvalPolicies && service.approvalPolicies.length) {
      console.log(`  审批策略：${service.approvalPolicies.length} 条（${service.approvalPoliciesFile || '内存'}）`);
    }
    const clamavMode = String(process.env.SAFE_OFFICE_CLAMAV || 'off').toLowerCase();
    if (clamavMode !== 'off') {
      const scanner = findClamav();
      if (scanner) console.log(`  附件扫描：ClamAV ${clamavMode}（${scanner}）`);
      else console.log(`  附件扫描：ClamAV ${clamavMode}，但未找到扫描器${clamavMode === 'required' ? '——附件将被拒绝' : ''}`);
    }
    if (auth) {
      console.log(`  登录：已启用（${auth.users.size} 个用户，${usersFile}）`);
      console.log(`  会话：持久化 → ${sessionsFile}（只存 token 的 SHA-256）`);
    }
    else console.log('  登录：未启用（本地演示；可用 add-user.cjs 建用户）');
    if (!allowVirtualConfirm) {
      console.log('  虚拟批准：已关闭（检测到真实动作）');
      console.log('    高危确认请用手机确认端（npm run start:lan）');
      if (!enterpriseMode) console.log('    本机演示可显式打开：SAFE_OFFICE_ALLOW_VIRTUAL_CONFIRM=1 npm start');
    }
    if (configInfo.loaded > 0) console.log(`  配置：config.env（${configInfo.loaded} 项）`);
    else if (!model.model) console.log('  提示：没有 config.env；想用真实模型，复制 config.env.example 再填');
    if (service.storeFile !== ':memory:') {
      console.log(`  持久化：操作 → ${service.storeFile}`);
      console.log(`          审计 → ${service.auditFile || '(未开启)'}`);
      const signing = service.auditSigner || {};
      console.log(`          检查点签名 → ${signing.algorithm || '未签名'}${signing.keyId ? `（keyId ${signing.keyId}）` : ''}`);
      if (service.recoveredInFlight > 0) {
        console.log(`  ⚠ 上次中断的在途发送 ${service.recoveredInFlight} 条已转「待核对」，不会自动重试`);
      }
      if (service.mcpConfigFile) {
        const r = service.mcpRestore;
        console.log(`  MCP 配置：${service.mcpConfigFile}（${service.mcpConfig.length} 个服务，恢复 ${r.restored} 个工具${r.failed.length ? `，失败 ${r.failed.length}` : ''}）`);
      }
    } else {
      console.log('  内存模式：重启清空（设 SAFE_OFFICE_STORE_FILE / SAFE_OFFICE_AUDIT_FILE 可落盘）');
    }
    if (service.bouncePoller) {
      const poller = service.bouncePoller;
      console.log(`  退信轮询：IMAP ${poller.config.mailbox}（每 ${Math.round(poller.config.pollMs / 1000)}s）`);
      if (poller.state.lastError) console.log(`    ⚠ 上次轮询失败：${poller.state.lastError}`);
    } else if (service.bouncePollerError) {
      console.warn(`  ⚠ IMAP 配置不完整：${service.bouncePollerError}`);
    }
    const autoReply = service.getAutoReplyStatus ? service.getAutoReplyStatus() : null;
    if (autoReply && autoReply.enabled) {
      console.log(`  自动回信：已启用（白名单 ${autoReply.config.allow.join('、')}；每 ${Math.round(autoReply.config.pollMs / 1000)}s 扫描）`);
      if (!autoReply.inboxConfigured) console.warn('    ⚠ IMAP 收件箱未配置，自动回信不会执行');
    } else if (autoReply && autoReply.error) {
      console.warn(`  ⚠ 自动回信配置错误：${autoReply.error}`);
    }
    if (documentsStore) {
      const imported = documentsStore.list().length;
      console.log(imported > 0
        ? `  真实资料：${imported} 份（${documentsDb}）`
        : '  真实资料：0 份（导入：npm run import -- <文件> --level 内部）');
    }
    const serialPort = String(process.env.SAFE_OFFICE_NEARFIELD_PORT || '').trim();
    const serialDevice = String(process.env.SAFE_OFFICE_DEVICE || 'ws63-B').trim();
    if (code) {
      console.log('  手机确认端已启用：局域网只开放确认页与 /api/phone/*');
      console.log(`    配对码：${code}`);
      for (const item of phoneUrls) console.log(`    手机打开：${item.url}  (${item.name})`);
      if (phoneUrls.length === 0) console.log('    （未找到局域网 IPv4，请检查网络）');
    } else if (auth) {
      console.log(`  本机演示：登录已启用；业务动作模拟；确认端为${serialPort ? ` WS63 真板 ${serialDevice} @ ${serialPort}` : '虚拟设备'}`);
    } else {
      console.log(`  仅本机演示：无登录；业务动作模拟；确认端为${serialPort ? ` WS63 真板 ${serialDevice} @ ${serialPort}` : '虚拟设备'}`);
    }
    if (smtpMailer) console.log('  业务动作：邮件真实发送；打印/设备按实际适配器执行');
    else if (!productMode) console.log('  业务动作全部模拟；SFC1 为对称密钥，不构成"证明本人在场"');
    if (productMode && String(process.env.SAFE_OFFICE_SMTP_ACCOUNTS || '').includes('smtp-sink')) {
      console.warn('⚠ 邮件仍指向本地 smtp-sink（非真实外发）；请配置真实 SMTP 账号');
    }
    console.log('  Ctrl+C 停止');
  }).catch((err) => {
    console.error('控制台启动失败：', err.message);
    process.exitCode = 1;
  });
}

module.exports = { createConsoleServer, startServer, DEFAULT_COMMAND_BODY_LIMIT, consoleIdentityFromEnv };
