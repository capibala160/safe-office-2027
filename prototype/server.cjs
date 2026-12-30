'use strict';
// ============================================================
// 办公套件控制台 HTTP 服务（v0.12）
//   零依赖：node:http + 静态文件 + JSON API
//   仅监听 127.0.0.1；无认证；业务动作全部模拟
//   npm start → http://127.0.0.1:7812
// ============================================================
const http = require('node:http');
const nodeNet = require('node:net');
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
const { createLazyMeetingMedia } = require('./src/meeting-media.cjs');
const { createMeetingDeviceFromEnv } = require('./src/meeting-device.cjs');
const { createMonitorDeviceFromEnv } = require('./src/monitor-device.cjs');
const { createDetectorFromEnv } = require('./src/monitor-detector.cjs');
const { createLazyMonitorMedia } = require('./src/monitor-center.cjs');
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
  '/meeting-join.html', '/meeting-join.js', '/meeting-mobile.css', '/meeting-terminal.html', '/meeting-terminal.js', '/api/meeting/join',
  '/monitor-terminal.html', '/monitor-terminal.js', '/monitor-mobile.css', '/api/monitor/terminal', '/api/monitor/ingest',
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
 * 按 Range 返回媒体内容（监控录像回放/下载）。
 * @param {any} req @param {any} res @param {string} method @param {{ content: Buffer, mime?: string, filename?: string }} mediaInfo @param {boolean} download @param {any} ConsoleError
 */
function serveMediaRange(req, res, method, mediaInfo, download, ConsoleError) {
  const total = mediaInfo.content.length;
  let start = 0;
  let end = total - 1;
  let status = 200;
  const rangeHeader = req.headers && typeof req.headers.range === 'string' ? req.headers.range : '';
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== '') && total > 0) {
    if (rangeMatch[1] === '') {
      const suffix = Math.min(total, Number(rangeMatch[2]) || 0);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] === '' ? total - 1 : Math.min(total - 1, Number(rangeMatch[2]));
      if (!Number.isFinite(start) || start < 0 || start >= total || end < start) {
        throw new ConsoleError('RANGE_NOT_SATISFIABLE', '请求范围超出媒体长度', 416);
      }
    }
    status = 206;
  }
  const body = total > 0 && end >= start ? mediaInfo.content.subarray(start, end + 1) : Buffer.alloc(0);
  res.setHeader('Content-Type', mediaInfo.mime || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(mediaInfo.filename || 'media'));
  if (status === 206) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
  res.setHeader('Content-Length', String(body.length));
  res.statusCode = status;
  res.end(method === 'HEAD' ? undefined : body);
}

/**
 * 监控告警邮件通知器（配置 SAFE_OFFICE_MONITOR_ALERT_EMAILS + SMTP 时启用；受收件人白名单约束）。
 * @param {any} mailer @param {Record<string, string | undefined>} [env]
 */
function createMonitorEmailNotifier(mailer, env = process.env) {
  const recipients = String(env.SAFE_OFFICE_MONITOR_ALERT_EMAILS || '').split(',').map((item) => item.trim()).filter(Boolean).slice(0, 10);
  if (!mailer || !recipients.length) return null;
  return async ({ event } = /** @type {any} */ ({})) => {
    const subject = '[监控告警][' + (event && event.level) + '] ' + (event && event.title);
    const body = ['监控告警：' + (event && event.title), '类型：' + (event && event.type), '等级：' + (event && event.level), '时间：' + (event && event.occurredAt), event && event.description ? '说明：' + event.description : '', '', '请登录安全智慧办公监控中心确认与处置。'].filter(Boolean).join('\n');
    let sent = 0;
    for (const recipient of recipients) {
      try { await mailer.send({ operation: { action: 'sendAlertEmail', recipient, subject, body } }); sent += 1; } catch { /* 单个收件人失败继续尝试其余 */ }
    }
    return { ok: sent > 0, target: recipients.join(','), message: sent > 0 ? '已发送监控告警邮件（' + sent + '/' + recipients.length + '）' : '邮件发送失败（检查收件人白名单与 SMTP）' };
  };
}

/**
 * 协同通信邮件通知器：配置 SAFE_OFFICE_COMM_EMAIL_MAP（形如 alice=a@corp.example,bob=b@corp.example）
 * 且存在真实 SMTP 发件器时启用；未映射用户返回失败原因。
 * @param {any} mailer @param {Record<string, string | undefined>} [env]
 */
function createCommEmailNotifier(mailer, env = process.env) {
  if (!mailer || mailer instanceof FakeMailer) return null;
  /** @type {Record<string, string>} */
  const map = {};
  for (const entry of String(env.SAFE_OFFICE_COMM_EMAIL_MAP || '').split(',')) {
    const pair = entry.split('=');
    if (pair.length === 2 && pair[0].trim() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pair[1].trim())) map[pair[0].trim()] = pair[1].trim();
  }
  return async (/** @type {any} */ payload = {}) => {
    const recipient = map[String(payload.recipient || '')];
    if (!recipient) return { ok: false, error: '未配置该用户的邮箱映射（SAFE_OFFICE_COMM_EMAIL_MAP）' };
    try {
      await mailer.send({ operation: { action: 'sendNotifyEmail', recipient, subject: String(payload.subject || '协同通知'), body: String(payload.body || '') } });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error && /** @type {any} */ (error).message) || '邮件发送失败' };
    }
  };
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

function checkWritingSources(/** @type {any} */ service, /** @type {any} */ context, /** @type {any} */ input) {
  const ids = input.sources || [];
  if (!Array.isArray(ids) || ids.length > 50) throw new ConsoleError('BAD_REQUEST', '参考资料列表无效');
  if (!ids.length) return;
  const visible = service.listDocuments(context);
  for (const id of ids) {
    const listed = visible.some((/** @type {any} */ item) => item.id === id && !item.deleted);
    const doc = listed && service.getDocument(id, context);
    if (!doc?.body || doc.tainted || doc.level === '机密') {
      throw new ConsoleError('FORBIDDEN', '参考资料已不可用，请重新核对授权', 403);
    }
    if (!doc.documentHash || input.sourceHashes?.[id] !== doc.documentHash) {
      throw new ConsoleError('CONFLICT', '参考资料版本已变化或未记录，请重新核对引用后再试', 409);
    }
  }
}


/**
 * @param {any} [options]
 */
function createConsoleServer({
  service = new ConsoleService(),
  meetingDevice = null,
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
  meetingMedia = null,
  monitorMedia = null,
  monitorDevice = null,
  monitorDetector = null,
  monitorNotifier = null,
  commNotifier = null,
  imGateway = null,
} = {}) {
  const AUTH_PUBLIC = new Set([
    '/office-sw.js', '/login.html', '/login.css', '/login.js', '/favicon.svg', '/valley.png',
    '/api/login', '/api/logout', '/api/me', '/api/health',
    '/confirm.html', '/confirm.js', '/confirm.css', '/sfc1-browser.js',
    '/api/phone/pair', '/api/phone/state', '/api/phone/decision',
    '/meeting-join.html', '/meeting-join.js', '/meeting-mobile.css', '/meeting-terminal.html', '/meeting-terminal.js', '/api/meeting/join',
    '/monitor-terminal.html', '/monitor-terminal.js', '/monitor-mobile.css', '/api/monitor/terminal', '/api/monitor/ingest',
  ]);
  const meetingJoinAttempts = new Map();
  const monitorIngestAttempts = new Map();
  const monitorTerminalAttempts = new Map();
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
  const ROLE_MONITOR = new Set(['员工', '管理员', '审计员', '设备助手']);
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
  const clientIp = (/** @type {any} */ req) => {
    const peer = (req.socket && req.socket.remoteAddress) || 'unknown';
    // 反向代理场景：套接字地址永远是代理本身（如 127.0.0.1），按它限流会让所有用户共用一个桶，
    // 任何人试错 5 次就把全站挡在登录外。仅在显式声明可信代理时读代理头：
    //   X-Real-IP（nginx 用 $remote_addr 覆盖，客户端无法伪造）优先；
    //   否则取 X-Forwarded-For 最右一段（代理追加的；最左一段由客户端控制，不可信）。
    // 取到的值必须是合法 IP，否则回落到套接字地址。
    if (!/^(1|true|yes|on)$/i.test(String(process.env.SAFE_OFFICE_TRUST_PROXY || ''))) return peer;
    const realIp = String(req.headers['x-real-ip'] || '').trim();
    if (nodeNet.isIP(realIp)) return realIp;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop()?.trim() || '';
    if (nodeNet.isIP(forwarded)) return forwarded;
    return peer;
  };

  const RATE_MAP_SWEEP_AT = 2000;
  function rateLimited(/** @type {any} */ map, /** @type {any} */ key, /** @type {any} */ max, windowMs = 60 * 1000) {
    const now = Date.now();
    // 键只增不减会随来源 IP 数无限增长（IPv6 尤其容易）：条目多时顺手清掉窗口外的键
    if (map.size >= RATE_MAP_SWEEP_AT) {
      for (const [k, times] of map) {
        if (!times.length || now - times[times.length - 1] >= windowMs) map.delete(k);
      }
    }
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
        if (body.writing === true) {
          requireRole(req, ROLE_STAFF, '智能写作');
          const context = userContext(req);
          const ids = body.sources;
          if (!Array.isArray(ids) || ids.length > 50 || body.messages?.length !== 1
            || typeof body.messages[0]?.content !== 'string') throw new ConsoleError('BAD_REQUEST', '写作输入无效');
          checkWritingSources(service, context, body);
          const cloud = service.getState(context).model?.location === 'cloud';
          const visible = service.listDocuments(context);
          for (const id of ids) {
            const doc = visible.some((/** @type {any} */ item) => item.id === id && !item.deleted)
              && service.getDocument(id, context);
            if (!doc || !doc.body || doc.tainted || doc.level === '机密' || (cloud && doc.level !== '公开')) {
              throw new ConsoleError('FORBIDDEN', '参考资料不可用于当前模型', 403);
            }
          }
          const content = body.messages[0].content;
          const isAssessment = body.action === '全文评价' || (!body.action && content.includes('请全文评价'));
          const marker = '待修改原文：\n';
          const originalText = typeof body.originalText === 'string'
            ? body.originalText : (content.includes(marker) ? content.slice(content.lastIndexOf(marker) + marker.length) : '');
          if (isAssessment && (!originalText.trim() || !content.endsWith(marker + originalText))) {
            throw new ConsoleError('BAD_REQUEST', '请提供本次评价对应的原文');
          }
          const guard = service.runtime.jevSemantic;
          const decision = await guard?.checkInput(content);
          service.auditAction(context.actor, '智能写作请求', { sources: ids, semantic: decision?.level || '未启用' });
          if (decision?.level === 'block') throw new ConsoleError('BAD_REQUEST', '输入语义检查未通过');
          const second = body.action === '专业审查' && body.second === true;
          const alternate = process.env.SAFE_OFFICE_REVIEW_MODEL;
          if (second && (!alternate || alternate === process.env.SAFE_OFFICE_LLM_MODEL ||
            body.messages[0].content.length > 4000 || body.messages[0].role !== 'user')) {
            throw new ConsoleError('BAD_REQUEST', '请配置不同的复核模型并检查输入');
          }
          const secondary = second ? require('./src/llm.cjs').createLlmFromEnv({
            ...process.env, SAFE_OFFICE_LLM_MODEL: alternate,
          }) : null;
          if (second && (!secondary || !('chat' in secondary))) throw new ConsoleError('CHAT_UNAVAILABLE', '复核模型不可用', 503);
          let result;
          if (secondary && 'chat' in secondary) {
            try {
              result = { reply: String(await secondary.chat(body.messages)).slice(0, 4000) };
            } catch {
              throw new ConsoleError('CHAT_FAILED', '复核模型暂时无法回复，请稍后重试。', 502);
            }
          } else {
            result = await service.chat(body.messages);
          }
          checkWritingSources(service, context, body);
          const review = await guard?.checkOutput(result.reply, { level: '内部' });
          const evidence = content.endsWith(marker + originalText) ? originalText : '';
          const { constrainWritingReply } = require('./src/writing-facts.cjs');
          const checked = body.action === '专业审查'
            ? require('./src/review-opinions.cjs').validate(evidence, result.reply)
            : constrainWritingReply(evidence, result.reply, isAssessment);
          service.auditAction(context.actor, '智能写作生成', {
            sources: ids, semantic: review?.level || '未启用', factFiltered: checked.filtered,
          });
          if (review?.level === 'block') throw new ConsoleError('BAD_REQUEST', '建议稿语义检查未通过');
          return sendJson(res, 200, { ok: true, ...result, reply: checked.reply });
        }
        if (body.stream === true) {
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          const writeFrame = (/** @type {any} */ frame) => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, {
              'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
            });
            res.write(JSON.stringify(frame) + '\n');
          };
          try {
            const result = await service.chat(body.messages, {
              signal: controller.signal,
              onDelta: (/** @type {string} */ delta) => writeFrame({ delta }),
            });
            writeFrame({ done: true, reply: result.reply });
          } catch (err) {
            if (res.destroyed) return;
            if (!res.headersSent) throw err;
            writeFrame({ error: '回复中断，请重新发送。' });
          }
          return res.end();
        }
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
      if (pathname === '/api/writing/templates' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '读取企业模板');
        const db = service.store.db;
        if (method === 'GET') {
          const items = db.prepare('SELECT * FROM writing_templates ORDER BY name').all();
          return sendJson(res, 200, { ok: true, items });
        }
        requireRole(req, ROLE_ADMIN, '维护企业模板');
        if (!req.user) throw new ConsoleError('FORBIDDEN', '请用管理员账号发布模板', 403);
        const input = await readJson(req, 256 * 1024);
        const { name, title, body, version } = input;
        const id = input.id || crypto.randomUUID();
        if (typeof name !== 'string' || !name.trim() || name.length > 60 || typeof title !== 'string'
          || title.length > 160 || typeof body !== 'string' || !body.trim() || body.length > 50000) {
          throw new ConsoleError('BAD_REQUEST', '请填写模板名称和正文，正文限 50000 字');
        }
        let result;
        if (input.remove) {
          result = db.prepare('DELETE FROM writing_templates WHERE id=? AND version=?').run(id, version);
        } else if (input.id) {
          result = db.prepare('UPDATE OR IGNORE writing_templates SET name=?,title=?,body=?,version=version+1 WHERE id=? AND version=?')
            .run(name.trim(), title, body, id, version);
        } else {
          result = db.prepare('INSERT OR IGNORE INTO writing_templates VALUES (?,?,?,?,1)').run(id, name.trim(), title, body);
        }
        if (!result.changes) throw new ConsoleError('CONFLICT', '模板同名或版本已变化，请重新打开模板中心核对', 409);
        service.auditAction(req.user.username, input.remove ? '移除企业模板' : '发布企业模板', { id });
        return sendJson(res, 200, { ok: true, id });
      }
      if (pathname === '/api/writing/finals' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '定稿档案');
        const owner = req.user?.username || '';
        const db = service.store.db;
        if (method === 'GET') {
          const items = db.prepare('SELECT id,digest,created,snapshot FROM writing_finals WHERE owner=? ORDER BY created DESC').all(owner);
          return sendJson(res, 200, { ok: true, items });
        }
        const draft = await readJson(req, 5 * 1024 * 1024);
        checkWritingSources(service, userContext(req), draft);
        if (typeof draft.title !== 'string' || typeof draft.body !== 'string' || !draft.body.trim()) {
          throw new ConsoleError('BAD_REQUEST', '请填写定稿正文');
        }
        let receipt;
        if (draft.operationId !== undefined) {
          if (typeof draft.operationId !== 'string') throw new ConsoleError('BAD_REQUEST', '邮件编号无效');
          const { operation: op } = service.getOperation(draft.operationId, userContext(req));
          if (op.createdBy !== owner || op.protocolAction !== 1 || !op.verify.ok ||
              op.state !== 'executed' || op.outbox?.state !== 'sent' ||
              op.subject !== draft.title || op.body !== draft.body) {
            throw new ConsoleError('CONFLICT', '请核对发件人、发送状态和实际发送的标题与正文', 409);
          }
          receipt = { operationId: op.operationId, operationHash: op.operationHash, bodyHash: op.bodyHash,
            recipient: op.recipient, messageId: op.outbox.messageId, outboxId: op.outbox.outboxId };
        }
        const snapshot = JSON.stringify({
          receipt, layout: draft.layout,
          sourceHashes: draft.sourceHashes || {},
          title: draft.title, body: draft.body, kind: draft.kind, font: draft.font,
          size: draft.size, sources: draft.sources, citations: draft.citations,
        });
        const digest = crypto.createHash('sha256').update(snapshot).digest('hex');
        const result = db.prepare('INSERT OR IGNORE INTO writing_finals VALUES (?,?,?,?,?)')
          .run(crypto.randomUUID(), owner, digest, snapshot, new Date().toISOString());
        const item = /** @type {any} */ (db.prepare('SELECT id,created FROM writing_finals WHERE owner=? AND digest=?').get(owner, digest));
        if (result.changes) service.auditAction(owner, '文稿定稿归档', { id: item.id, digest });
        return sendJson(res, 200, { ok: true, ...item, digest });
      }
      if (pathname === '/api/writing/shared' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '共同编辑');
        if (!req.user) throw new ConsoleError('FORBIDDEN', '请登录后合写', 403);
        const input = await readJson(req, 2 * 1024 * 1024);
        return sendJson(res, 200, require('./src/writing-team.cjs').edit(service, req.user.username, input, ConsoleError));
      }
      if (pathname === '/api/writing/push' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '离线提醒');
        if (!req.user) throw new ConsoleError('FORBIDDEN', '请先登录', 403);
        const push = require('./src/writing-push.cjs');
        if (method === 'GET') return sendJson(res, 200, { ok: true, publicKey: push.config()?.publicKey || null });
        if (!push.subscribe(service.store.db, req.user.username, await readJson(req, 8192))) {
          throw new ConsoleError('BAD_REQUEST', '请检查推送服务配置与浏览器订阅');
        }
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/writing/center' && method === 'POST') {
        requireRole(req,ROLE_STAFF,'审查管理');
        const input = await readJson(req,1024*1024);
        const result = await require('./src/review-center.cjs').handle(service,userContext(req),auth,input,ConsoleError);
        return sendJson(res,200,{ok:true,...result});
      }
      if (pathname === '/api/meeting/join' && ['GET', 'POST'].includes(method)) {
        if (rateLimited(meetingJoinAttempts, clientIp(req), 120, 60 * 1000)) throw new ConsoleError('RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
        const host = req.headers && typeof req.headers.host === 'string' ? req.headers.host : '';
        const origin = host ? 'http://' + host : 'http://127.0.0.1:7812';
        const input = method === 'GET'
          ? { invite: query.get('invite') || '', checkin: query.get('checkin') || '', terminal: query.get('key') || '', origin }
          : { ...(await readJson(req, 64 * 1024)), origin };
        return sendJson(res, 200, { ok: true, ...require('./src/meeting-center.cjs').joinHandle(service, auth, input, ConsoleError) });
      }
      if (pathname === '/api/meeting' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '会议中心');
        const input = await readJson(req, 6 * 1024 * 1024);
        const baseCtx = userContext(req);
        const host = req.headers && typeof req.headers.host === 'string' ? req.headers.host : '';
        const lanBase = Array.isArray(service.meetingLanUrls) && service.meetingLanUrls.length ? String(service.meetingLanUrls[0]) : '';
        const meetingCtx = { ...baseCtx, origin: lanBase || (host ? 'http://' + host : 'http://127.0.0.1:7812') };
        const result = await require('./src/meeting-center.cjs').handle(service, meetingCtx, auth, input, ConsoleError, meetingMedia, meetingDevice);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const meetingMediaMatch = pathname.match(/^\/api\/meeting\/media\/([^/]+)$/);
      if (meetingMediaMatch && ['GET', 'HEAD'].includes(method)) {
        requireRole(req, ROLE_STAFF, '访问会议录制');
        if (!meetingMedia) throw new ConsoleError('CONFLICT', '会议媒体库不可用', 409);
        const download = query.get('download') === '1';
        const mediaInfo = require('./src/meeting-center.cjs').mediaAccess(service, userContext(req), meetingMedia, decodeURIComponent(meetingMediaMatch[1]), download, ConsoleError);
        const total = mediaInfo.content.length;
        let start = 0;
        let end = total - 1;
        let status = 200;
        const rangeHeader = req.headers && typeof req.headers.range === 'string' ? req.headers.range : '';
        const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== '') && total > 0) {
          if (rangeMatch[1] === '') {
            const suffix = Math.min(total, Number(rangeMatch[2]) || 0);
            start = Math.max(0, total - suffix);
            end = total - 1;
          } else {
            start = Number(rangeMatch[1]);
            end = rangeMatch[2] === '' ? total - 1 : Math.min(total - 1, Number(rangeMatch[2]));
            if (!Number.isFinite(start) || start < 0 || start >= total || end < start) {
              throw new ConsoleError('RANGE_NOT_SATISFIABLE', '请求范围超出媒体长度', 416);
            }
          }
          status = 206;
        }
        const body = total > 0 && end >= start ? mediaInfo.content.subarray(start, end + 1) : Buffer.alloc(0);
        res.setHeader('Content-Type', mediaInfo.mime || 'application/octet-stream');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(mediaInfo.filename || 'media'));
        if (status === 206) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
        res.setHeader('Content-Length', String(body.length));
        res.statusCode = status;
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }
      const meetingAttachmentMatch = pathname.match(/^\/api\/meeting\/attachment\/([^/]+)$/);
      if (meetingAttachmentMatch && method === 'GET') {
        requireRole(req, ROLE_STAFF, '下载会议附件');
        if (!meetingMedia) throw new ConsoleError('CONFLICT', '会议媒体库不可用', 409);
        const attInfo = require('./src/meeting-center.cjs').attachmentAccess(service, userContext(req), meetingMedia, decodeURIComponent(meetingAttachmentMatch[1]), ConsoleError);
        return sendBinary(res, attInfo.content, { filename: attInfo.filename, mime: attInfo.mime || 'application/octet-stream' });
      }
      if (pathname === '/api/monitor' && method === 'POST') {
        requireRole(req, ROLE_MONITOR, '监控中心');
        const input = await readJson(req, 6 * 1024 * 1024);
        const baseCtx = userContext(req);
        const host = req.headers && typeof req.headers.host === 'string' ? req.headers.host : '';
        const lanBase = Array.isArray(service.meetingLanUrls) && service.meetingLanUrls.length ? String(service.meetingLanUrls[0]) : '';
        const monitorCtx = { ...baseCtx, origin: lanBase || (host ? 'http://' + host : 'http://127.0.0.1:7812') };
        const result = await require('./src/monitor-center.cjs').handle(service, monitorCtx, auth, input, ConsoleError, monitorMedia, monitorDevice, monitorDetector, monitorNotifier || {});
        return sendJson(res, 200, { ok: true, ...result });
      }
      const monitorMediaMatch = pathname.match(/^\/api\/monitor\/media\/(recording|snapshot)\/([^/]+)$/);
      if (monitorMediaMatch && ['GET', 'HEAD'].includes(method)) {
        requireRole(req, ROLE_MONITOR, '访问监控媒体');
        if (!monitorMedia) throw new ConsoleError('CONFLICT', '监控媒体库不可用', 409);
        const download = query.get('download') === '1';
        const mediaInfo = require('./src/monitor-center.cjs').mediaAccess(service, userContext(req), monitorMedia, monitorMediaMatch[1], decodeURIComponent(monitorMediaMatch[2]), download, ConsoleError);
        return serveMediaRange(req, res, method, mediaInfo, download, ConsoleError);
      }
      if (pathname === '/api/monitor/ingest' && method === 'POST') {
        if (rateLimited(monitorIngestAttempts, clientIp(req), 600, 60 * 1000)) throw new ConsoleError('RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
        const input = await readJson(req, 8 * 1024 * 1024);
        const result = await require('./src/monitor-center.cjs').ingestHandle(service, input, ConsoleError, monitorMedia, monitorDevice, { ...(monitorNotifier || {}), auth });
        return sendJson(res, 200, { ...result, ok: true });
      }
      if (pathname === '/api/monitor/terminal' && ['GET', 'POST'].includes(method)) {
        if (rateLimited(monitorTerminalAttempts, clientIp(req), 120, 60 * 1000)) throw new ConsoleError('RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
        const input = method === 'GET' ? { key: query.get('key') || '' } : await readJson(req, 64 * 1024);
        const result = require('./src/monitor-center.cjs').terminalHandle(service, input, ConsoleError);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/decision' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '决策支持中心');
        const input = await readJson(req, 1024 * 1024);
        const result = await require('./src/decision-center.cjs').handle(service, userContext(req), auth, input, ConsoleError, commNotifier || {});
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/comm' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '协同通信中心');
        const input = await readJson(req, 1024 * 1024);
        const result = await require('./src/comm-center.cjs').handle(service, userContext(req), auth, input, ConsoleError, commNotifier || {});
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/intel' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '智能中枢');
        const input = await readJson(req, 1024 * 1024);
        const result = await require('./src/intel-center.cjs').handle(service, userContext(req), auth, input, ConsoleError, commNotifier || {});
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/agent' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '智能体中心');
        const input = await readJson(req, 2 * 1024 * 1024);
        if (input?.action === 'run-stream') {
          const context = userContext(req);
          if (!context.actor) throw new ConsoleError('AUTH_REQUIRED', '请先登录', 401);
          const access = require('./src/agent-center.cjs').requireRun(service.store.db, input.runId, context.actor, context.role);
          if (!access.ok) throw new ConsoleError('FORBIDDEN', access.message, access.code);
          const cursor = Number.isSafeInteger(input.after) && input.after >= 0 ? input.after : 0;
          const pin = service.store.db.prepare('SELECT doc,digest FROM agent_run_contract WHERE run_id=?').get(access.row.id);
          const check = pin ? () => Boolean(require('./src/agent-center.cjs').currentContract(service, context, pin)) : null;
          if (check && !check()) throw new ConsoleError('FORBIDDEN', '合同版本或权限已变化', 403);
          return require('./src/team-runtime.cjs').subscribe(service.store.db, access.row.id, cursor, res, check);
        }
        const result = await require('./src/agent-center.cjs').handle(service, userContext(req), auth, input, ConsoleError, commNotifier || {});
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/orch' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '智能编排中心');
        const input = await readJson(req, 2 * 1024 * 1024);
        const result = await require('./src/orchestration-center.cjs').handle(service, userContext(req), auth, input, ConsoleError, commNotifier || {}, { imGateway });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/writing/workbench' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '审查工作台');
        const context = userContext(req);
        const actor = context.actor || '';
        const admin = context.role === '管理员';
        const db = service.store.db;
        const today = new Date().toISOString().slice(0, 10);
        if (method === 'POST') {
          const input = await readJson(req, 4 * 1024 * 1024);
          if (input.action === 'history') {
            if (!admin || typeof input.doc !== 'string') throw new ConsoleError('FORBIDDEN','仅管理员可回看制度',403);
            const file = service.getDocument(input.doc,context);
            if (!file.body || file.tainted || file.level === '机密' || !service.listDocuments(context).some((/** @type {any} */ d) => d.id === input.doc && !d.deleted)) {
              throw new ConsoleError('FORBIDDEN','资料不可用',403);
            }
            const versions = db.prepare('SELECT revision,category,expires,editor,digest,published FROM office_standard_history WHERE doc=? ORDER BY revision DESC').all(input.doc);
            const version = Number.isSafeInteger(input.revision) ? db.prepare('SELECT snapshot FROM office_standard_history WHERE doc=? AND revision=?').get(input.doc,input.revision) : null;
            return sendJson(res,200,{ok:true,versions,version});
          }
          if (input.action === 'publish') {
            if (!admin) throw new ConsoleError('FORBIDDEN', '只有管理员可维护制度库', 403);
            const { doc, category, expires, revision } = input;
            const effective = typeof input.effective === 'string' ? input.effective.trim() : '';
            const authority = typeof input.authority === 'string' ? input.authority.trim() : '';
            const AUTHORITIES = ['', '法律法规', '行业规范', '集团制度', '部门规定'];
            if (!['企业制度','法规','业务模板'].includes(category) || typeof doc !== 'string'
              || typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expires)
              || !Number.isFinite(Date.parse(expires)) || new Date(expires).toISOString().slice(0,10) !== expires
              || (effective && (!/^\d{4}-\d{2}-\d{2}$/.test(effective) || !Number.isFinite(Date.parse(effective)) || new Date(effective).toISOString().slice(0,10) !== effective))
              || !AUTHORITIES.includes(authority)) {
              throw new ConsoleError('BAD_REQUEST', '请填写类别、有效期、效力层级（可选）与生效日期（可选）');
            }
            checkWritingSources(service, context, input);
            const file = service.getDocument(doc, context);
            if (!file.body || file.tainted || file.level === '机密' || input.sourceHashes?.[doc] !== file.documentHash ||
                !input.sources?.includes(doc)) throw new ConsoleError('CONFLICT', '请重新读取资料', 409);
            db.exec('BEGIN IMMEDIATE');
            try {
            const saved = !revision
              ? db.prepare('INSERT OR IGNORE INTO office_standards(doc,digest,category,expires,revision,editor,effective,authority) VALUES (?,?,?,?,1,?,?,?)').run(doc,file.documentHash,category,expires,actor,effective,authority)
              : db.prepare('UPDATE office_standards SET digest=?,category=?,expires=?,revision=revision+1,editor=?,effective=?,authority=? WHERE doc=? AND revision=?')
                .run(file.documentHash,category,expires,actor,effective,authority,doc,revision);
            if (!saved.changes) throw new ConsoleError('CONFLICT', '制度版本已更新，请刷新', 409);
            db.prepare(`INSERT INTO office_standard_history(doc,revision,digest,category,expires,editor,published,snapshot,effective,authority)
              SELECT doc,revision,digest,category,expires,editor,?,?,effective,authority FROM office_standards WHERE doc=?`)
              .run(new Date().toISOString(),file.body,doc);
            require('./src/bge-index.cjs').sync(service,doc);
            db.exec('COMMIT');
            } catch (error) { db.exec('ROLLBACK'); throw error; }
            service.auditAction(actor, '发布审查依据', { doc, category, expires, revision: (revision || 0) + 1 });
            return sendJson(res, 200, { ok: true });
          }
          const { body, title, total, pending, roles } = input;
          if (input.action !== 'record' || typeof body !== 'string' || typeof title !== 'string'
            || !Number.isSafeInteger(total) || !Number.isSafeInteger(pending) || pending < 0 || total < pending ||
            !Array.isArray(roles) || roles.length > 8 || roles.some((/** @type {any} */ role) => typeof role !== 'string' || role.length > 20)) {
            throw new ConsoleError('BAD_REQUEST', '审查记录格式错误');
          }
          checkWritingSources(service, context, input);
          const saved = await require('./src/office-workbench.cjs').record(db,actor,input,ConsoleError);
          service.auditAction(actor,'记录文稿审查',saved);
          return sendJson(res,200,{ ok:true,...saved });
        }
        const visible = service.listDocuments(context).filter((/** @type {any} */ d) => !d.deleted);
        const standards = db.prepare('SELECT * FROM office_standards').all().flatMap((/** @type {any} */ row) => {
          if (!visible.some((/** @type {any} */ d) => d.id === row.doc)) return [];
          const file = service.getDocument(row.doc,context);
          return [{ ...row, valid: row.expires >= today && !!file.body && !file.tainted && file.level !== '机密' && file.documentHash === row.digest }];
        });
        require('./src/office-workbench.cjs').prepare(db);
        const historySql = `SELECT c.*,m.score,m.grade,m.level,m.delta,m.mode,m.stance,m.doc_type,m.coverage FROM office_checks c
          LEFT JOIN office_check_meta m ON m.check_id=c.id`;
        const history = admin
          ? db.prepare(historySql + ' ORDER BY c.created DESC LIMIT 100').all()
          : db.prepare(historySql + ' WHERE c.actor=? ORDER BY c.created DESC LIMIT 100').all(actor);
        for (const row of history) { if (typeof row.coverage === 'string') { try { row.coverage = JSON.parse(row.coverage); } catch { row.coverage = null; } } }
        const stats = require('./src/office-workbench.cjs').statistics(db,history);
        const second = !!process.env.SAFE_OFFICE_REVIEW_MODEL && process.env.SAFE_OFFICE_REVIEW_MODEL !== process.env.SAFE_OFFICE_LLM_MODEL;
        return sendJson(res,200,{ ok:true,admin,standards,history,stats,second,required:process.env.SAFE_OFFICE_REQUIRE_REVIEW === '1',
          pdfSign:require('./src/pdf-sign.cjs').signerInfo() });
      }
      if (pathname === '/api/writing/counts' && method === 'GET') {
        requireRole(req, ROLE_STAFF, '消息中心');
        const actor = req.user?.username || '';
        const db = service.store.db;
        const pending = /** @type {any} */ (db.prepare(`SELECT COUNT(*) AS total FROM writing_reviews
          WHERE decision IS NULL AND (reviewer=? OR id IN
            (SELECT review_id FROM writing_editors WHERE actor=?))`).get(actor, actor));
        const messages = /** @type {any} */ (db.prepare(`SELECT (SELECT COUNT(*) FROM writing_messages WHERE recipient=? AND seen=0)
          + (SELECT COUNT(*) FROM writing_message_readers WHERE actor=? AND seen=0) AS total`).get(actor, actor));
        const approvals = service.listOperations(userContext(req)).items.filter((/** @type {any} */ op) =>
          op.state === 'frozen' && op.mailApproval?.required?.includes(actor) && !op.mailApproval.approvedBy?.includes(actor));
        const expired = approvals.filter((/** @type {any} */ op) => op.expired).length;
        let monitorAlerts = 0;
        try {
          const monitorCenter = require('./src/monitor-center.cjs');
          monitorCenter.prepare(db);
          const monitorActor = req.user?.username || '';
          if (monitorActor && req.user?.role !== '访客') monitorAlerts = monitorCenter.listEvents(db, monitorActor, req.user?.role || '', { status: '待确认', limit: 200 }).length;
        } catch { monitorAlerts = 0; }
        let commPending = 0;
        try {
          const commCenter = require('./src/comm-center.cjs');
          commCenter.prepare(db);
          const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
          const directory = new Map((auth?.listUsers?.() || []).filter((/** @type {any} */ u) => u && !u.disabled).map((/** @type {any} */ u) => [u.username, { ...u, displayName: u.displayName || u.username }]));
          commPending = commCenter.buildInbox(service, { actor: actor, role: req.user?.role || '' }, db, directory, today).counts.total;
        } catch { commPending = 0; }
        let intelAlerts = 0;
        try {
          require('./src/intel-center.cjs').prepare(db);
          intelAlerts = Number(/** @type {any} */ (db.prepare("SELECT COUNT(*) AS n FROM intel_alerts WHERE actor=? AND status='待确认'").get(actor)).n || 0);
        } catch { intelAlerts = 0; }
        return sendJson(res, 200, { ok: true, pending: pending.total + approvals.length - expired, expired, unread: messages.total, monitorAlerts, commPending, intelAlerts });
      }
      if (pathname === '/api/writing/seen' && ['GET','POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '消息中心');
        const actor = req.user?.username || '';
        const db = service.store.db;
        if (method === 'POST') {
          const { ids, seen } = await readJson(req);
          if (!Array.isArray(ids) || ids.length > 1000 || ids.some((/** @type {any} */ id) => typeof id !== 'string' || id.length > 256)) {
            throw new ConsoleError('BAD_REQUEST', '消息列表无效');
          }
          const statement = db.prepare(seen ? 'INSERT OR IGNORE INTO writing_seen VALUES (?,?)' : 'DELETE FROM writing_seen WHERE actor=? AND notice=?');
          for (const id of ids) statement.run(actor, id);
        }
        return sendJson(res, 200, { ok: true, items: db.prepare('SELECT notice FROM writing_seen WHERE actor=?').all(actor) });
      }
      if (pathname === '/api/files/versions' && method === 'POST') {
        requireRole(req, ROLE_DOC_WRITE, '文件版本');
        const { id, restore, expected } = await readJson(req);
        const library = service.documentsStore;
        const actor = req.user?.username || '';
        const doc = library && typeof id === 'string' && library.get(id);
        if (!doc || doc.owner !== actor || !doc.sourcePath) throw new ConsoleError('NOT_FOUND', '没有可管理的版本', 404);
        const visible = new Set(service.listDocuments(userContext(req))
          .filter((/** @type {any} */ row) => !row.deleted).map((/** @type {any} */ row) => row.id));
        if (!visible.has(id)) throw new ConsoleError('NOT_FOUND', '文件已移除', 404);
        const db = library.db;
        const versions = () => db.prepare(`SELECT d.doc_id AS id,d.title,d.imported_at AS importedAt,
          MAX(r.restored_at) AS restoredAt FROM documents d
          LEFT JOIN document_restores r ON r.doc_id=d.doc_id AND r.owner=d.owner
            AND r.source_path=d.source_path AND r.level=d.level
          WHERE d.owner=? AND d.source_path=? AND d.level=? GROUP BY d.doc_id
          ORDER BY MAX(d.imported_at,COALESCE(MAX(r.restored_at),'')) DESC,MAX(r.seq) DESC,d.rowid DESC`)
          .all(actor, doc.sourcePath, doc.level).filter((/** @type {any} */ row) => visible.has(row.id));
        if (restore !== undefined) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const items = versions();
            if (items[0]?.id !== expected || !items.some((/** @type {any} */ row) => row.id === restore)) {
              throw new ConsoleError('CONFLICT', '版本已变化，请刷新列表', 409);
            }
            if (restore !== expected) {
              db.prepare('INSERT INTO document_restores(doc_id,owner,source_path,level,restored_at) VALUES (?,?,?,?,?)')
                .run(restore, actor, doc.sourcePath, doc.level, new Date().toISOString());
            }
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          service.auditAction(actor, '切换文件当前版本', { id, restore, expected });
        }
        return sendJson(res, 200, { ok: true, items: versions() });
      }
      if (pathname === '/api/files/export' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '批量导出');
        const { ids, originals } = await readJson(req);
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((/** @type {any} */ id) => typeof id !== 'string')) {
          throw new ConsoleError('BAD_REQUEST', '请选择 1 到 100 份文件');
        }
        const context = userContext(req);
        const visible = new Set(service.listDocuments(context).filter((/** @type {any} */ doc) => !doc.deleted).map((/** @type {any} */ doc) => doc.id));
        if (originals) {
          requireRole(req, ROLE_DOC_WRITE, '导出自己的原件');
          const library = service.documentsStore;
          if (!library || !req.user) throw new ConsoleError('FORBIDDEN', '请登录后导出本人上传的文件', 403);
          const query = library.db.prepare('SELECT original,source_path,sha256 FROM documents WHERE doc_id=? AND owner=?');
          const files = /** @type {Record<string,Uint8Array>} */ (Object.create(null));
          let bytes = 0;
          for (const id of new Set(ids)) {
            if (!visible.has(id)) throw new ConsoleError('FORBIDDEN', '存在不可访问的文件', 403);
            const doc = service.getDocument(id, context);
            const row = query.get(id, req.user.username);
            if (!row?.original || doc.tainted || doc.level === '机密' ||
                crypto.createHash('sha256').update(row.original).digest('hex') !== row.sha256) {
              throw new ConsoleError('BAD_REQUEST', '该文件没有可导出的本人原件，请核对上传记录与密级：' + id);
            }
            bytes += row.original.length;
            if (bytes > 24 * 1024 * 1024) throw new ConsoleError('PAYLOAD_TOO_LARGE', '原件合计超过 24 MB，请分批导出', 413);
            const name = path.win32.basename(row.source_path).replace(/[<>:"|?*]/g, '_');
            if (!/\.(txt|md|markdown|docx)$/i.test(name)) throw new ConsoleError('BAD_REQUEST', '原件类型无效');
            files[id + '-' + name] = row.original;
          }
          const archive = require('fflate').zipSync(files, { level: 0 });
          service.auditAction(context.actor, '批量导出原件', { ids });
          return sendJson(res, 200, { ok: true, archive: Buffer.from(archive).toString('base64') });
        }
        const items = [];
        for (const id of new Set(ids)) {
          if (!visible.has(id)) throw new ConsoleError('FORBIDDEN', '存在不可访问的文件', 403);
          const doc = service.getDocument(id, context);
          if (!doc.body || doc.tainted || doc.level === '机密') {
            throw new ConsoleError('BAD_REQUEST', '请移除未读取、受污染或机密文件：' + id);
          }
          items.push({ id, title: doc.title, level: doc.level, body: doc.body });
        }
        service.auditAction(context.actor, '批量导出正文', { ids });
        return sendJson(res, 200, { ok: true, items });
      }
      if (pathname === '/api/files/organize' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '文件整理');
        const context = userContext(req);
        const actor = context.actor || '';
        const db = service.store.db;
        const { ids, folder, tags, query } = await readJson(req);
        const visible = service.listDocuments(context).filter((/** @type {any} */ doc) => !doc.deleted);
        if (ids !== undefined) {
          if (!Array.isArray(ids) || ids.some((/** @type {any} */ id) => !visible.some((/** @type {any} */ doc) => doc.id === id))
            || [folder,tags].some(value => value !== undefined && (typeof value !== 'string' || value.length > 150))) {
            throw new ConsoleError('BAD_REQUEST', '请核对文件、文件夹和标签');
          }
          const write = db.prepare(`INSERT INTO file_organizer VALUES (?,?,?,?) ON CONFLICT(actor,doc)
            DO UPDATE SET folder=COALESCE(excluded.folder,folder),tags=COALESCE(excluded.tags,tags)`);
          db.exec('BEGIN IMMEDIATE');
          try {
            for (const id of ids) write.run(actor, id, folder ?? null, tags ?? null);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        }
        const meta = db.prepare('SELECT folder,tags FROM file_organizer WHERE actor=? AND doc=?');
        const term = String(query || '').trim().toLowerCase();
        const items = visible.map((/** @type {any} */ doc) => {
          const fields = /** @type {any} */ (meta.get(actor, doc.id) || {});
          let body = '';
          if (term) {
            const detail = service.getDocument(doc.id, context);
            body = detail.body || '';
          }
          const match = [doc.title, doc.id, fields.folder, fields.tags, body].join(' ').toLowerCase().includes(term);
          return { id: doc.id, ...fields, match };
        });
        return sendJson(res, 200, { ok: true, items });
      }
      if (pathname === '/api/writing/messages' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '文稿讨论');
        const actor = req.user?.username;
        if (!actor) throw new ConsoleError('FORBIDDEN', '请登录后查看讨论', 403);
        const db = service.store.db;
        const params = new URL(req.url, 'http://localhost').searchParams;
        const input = method === 'POST' ? await readJson(req, 16384) : null;
        const id = input ? input.id : params.get('id');
        if (method === 'GET' && !id) {
          const items = db.prepare(`SELECT m.review_id AS id,r.title,m.sender,COUNT(*) AS unread
            FROM writing_messages m JOIN writing_reviews r ON r.id=m.review_id
            LEFT JOIN writing_message_readers a ON a.seq=m.seq AND a.actor=?
            WHERE (m.recipient=? AND m.seen=0) OR a.seen=0 GROUP BY m.review_id ORDER BY MAX(m.seq) DESC`).all(actor, actor);
          return sendJson(res, 200, { ok: true, items });
        }
        const review = /** @type {any} */ (db.prepare('SELECT owner,reviewer FROM writing_reviews WHERE id=? AND (owner=? OR reviewer=? OR id IN (SELECT review_id FROM writing_editors WHERE actor=?))')
          .get(id, actor, actor, actor));
        if (!review) throw new ConsoleError('NOT_FOUND', '找不到该审阅记录', 404);
        if (input) {
          if (Number.isSafeInteger(input.seen) && input.seen > 0) {
            db.prepare('UPDATE writing_messages SET seen=1 WHERE review_id=? AND recipient=? AND seq<=? AND seen=0')
              .run(id, actor, input.seen);
            db.prepare('UPDATE writing_message_readers SET seen=1 WHERE actor=? AND seq IN (SELECT seq FROM writing_messages WHERE review_id=? AND seq<=?)')
              .run(actor, id, input.seen);
          } else {
            if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 1000
              || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(input.requestId)) {
              throw new ConsoleError('BAD_REQUEST', '请填写 1 至 1000 字的讨论内容');
            }
            const recipient = actor === review.owner ? review.reviewer : review.owner;
            const targets = /** @type {string[]} */ ([]);
            service.store._transaction(() => {
              const result = db.prepare(`INSERT OR IGNORE INTO writing_messages
                (review_id,sender,recipient,content,created,request_id) VALUES (?,?,?,?,?,?)`)
                .run(id, actor, recipient, input.content.trim(), new Date().toISOString(), input.requestId);
              if (!result.changes) return;
              targets.push(recipient);
              const recipients = db.prepare('SELECT actor FROM writing_editors WHERE review_id=? UNION SELECT ? AS actor').all(id, review.reviewer);
              for (const row of recipients) {
                if (row.actor !== actor && row.actor !== recipient) {
                  targets.push(row.actor);
                  db.prepare('INSERT INTO writing_message_readers(seq,actor) VALUES (?,?)').run(result.lastInsertRowid, row.actor);
                }
              }
            });
            if (targets.length) {
              require('./src/writing-push.cjs').notify(db, targets);
              service.auditAction(actor, '文稿讨论', { reviewId: id, recipient });
            }
          }
          return sendJson(res, 200, { ok: true });
        }
        const after = Number(params.get('after') || 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new ConsoleError('BAD_REQUEST', '无效的消息序号');
        const items = db.prepare(`SELECT m.seq,m.sender,m.content,m.created,COALESCE(a.seen,m.seen) AS seen
          FROM writing_messages m LEFT JOIN writing_message_readers a ON a.seq=m.seq AND a.actor=?
          WHERE m.review_id=? AND m.seq>? AND (m.sender=? OR m.recipient=? OR a.actor IS NOT NULL)
          ORDER BY m.seq LIMIT 100`).all(actor, id, after, actor, actor);
        return sendJson(res, 200, { ok: true, items });
      }
      if (pathname === '/api/writing/reviews') {
        requireRole(req, ROLE_STAFF, '文稿协同审阅');
        const actor = req.user?.username;
        if (!auth || !actor) throw new ConsoleError('CONFLICT', '协同审阅需要登录账号', 409);
        const db = service.store.db;
        if (method === 'GET') {
          const items = db.prepare(`SELECT r.*, n.parent_id, n.annotations, (SELECT json_group_array(actor) FROM writing_editors e WHERE e.review_id=r.id) AS editors FROM writing_reviews r
            LEFT JOIN writing_notes n ON n.review_id=r.id WHERE owner=? OR reviewer=?
            OR EXISTS (SELECT 1 FROM writing_editors e WHERE e.review_id=r.id AND e.actor=?)
            ORDER BY created DESC`).all(actor, actor, actor);
          return sendJson(res, 200, { ok: true, items });
        }
        if (method === 'POST') {
          const input = await readJson(req, 1024 * 1024);
          if (input.id && typeof input.addEditor === 'string') {
            const name = input.addEditor;
            const member = auth.listUsers().find((/** @type {any} */ u) => u.username === name && SHAREABLE_ROLES.has(u.role));
            const source = /** @type {any} */ (db.prepare(`SELECT s.sources FROM writing_review_sources s
              JOIN writing_reviews r ON r.id=s.review_id WHERE r.id=? AND r.owner=? AND r.reviewer<>? AND r.decision IS NULL`)
              .get(input.id, actor, name));
            if (!member || name === actor || !source) throw new ConsoleError('CONFLICT', '请由作者选择有效成员，旧版审阅请重新邀请', 409);
            for (const id of JSON.parse(source.sources)) {
              const doc = service.getDocument(id, userContext(req));
              if (!doc.body || doc.tainted || doc.level === '机密') throw new ConsoleError('FORBIDDEN', '参考文件不可共享', 403);
              service.getDocument(id, { actor: name, role: member.role });
            }
            const result = db.prepare('INSERT OR IGNORE INTO writing_editors VALUES (?,?)').run(input.id, name);
            if (result.changes) service.auditAction(actor, '添加共同编辑人', { id: input.id, editor: name });
            return sendJson(res, 200, { ok: true });
          }
          if (input.id && typeof input.removeEditor === 'string') {
            service.store._transaction(() => {
              const changed = db.prepare(`DELETE FROM writing_editors WHERE review_id=? AND actor=?
                AND review_id IN (SELECT id FROM writing_reviews WHERE owner=? AND decision IS NULL)`)
                .run(input.id, input.removeEditor, actor);
              if (!changed.changes) throw new ConsoleError('CONFLICT', '仅作者可移除进行中审阅的共同编辑人', 409);
              db.prepare('DELETE FROM writing_message_readers WHERE actor=? AND seq IN (SELECT seq FROM writing_messages WHERE review_id=?)')
                .run(input.removeEditor, input.id);
              db.prepare('DELETE FROM writing_presence WHERE id=? AND actor=?').run(input.id, input.removeEditor);
            });
            service.auditAction(actor, '移除共同编辑人', { id: input.id, editor: input.removeEditor });
            return sendJson(res, 200, { ok: true });
          }
          if (input.id) {
            if (!['同意', '退回修改'].includes(input.decision) || typeof input.comment !== 'string'
              || !input.comment.trim() || input.comment.length > 2000 || typeof input.suggestion !== 'string') {
              throw new ConsoleError('BAD_REQUEST', '请填写审阅意见');
            }
            const review = /** @type {any} */ (db.prepare('SELECT body FROM writing_reviews WHERE id=? AND reviewer=? AND decision IS NULL').get(input.id, actor));
            if (!review) throw new ConsoleError('CONFLICT', '审阅已处理或不可用', 409);
            const paragraphs = review.body.split('\n');
            const notes = input.annotations || [];
            if (!Array.isArray(notes) || notes.length > 100 || notes.some((/** @type {any} */ note) =>
              !Number.isInteger(note?.line) || !paragraphs[note.line]?.trim() ||
              typeof note.text !== 'string' || !note.text.trim() || note.text.length > 1000)) {
              throw new ConsoleError('BAD_REQUEST', '请核对批注段落和内容');
            }
            db.exec('BEGIN IMMEDIATE');
            try {
              const updated = db.prepare('UPDATE writing_reviews SET comment=?, decision=?, suggestion=? WHERE id=? AND reviewer=? AND decision IS NULL')
                .run(input.comment, input.decision, input.suggestion, input.id, actor);
              if (!updated.changes) throw new ConsoleError('CONFLICT', '审阅已处理或不可用', 409);
              db.prepare('INSERT INTO writing_notes(review_id,annotations) VALUES (?,?) ON CONFLICT(review_id) DO UPDATE SET annotations=excluded.annotations')
                .run(input.id, JSON.stringify(notes));
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
            service.auditAction(actor, '文稿审阅', { id: input.id, decision: input.decision });
            return sendJson(res, 200, { ok: true });
          }
          checkWritingSources(service, userContext(req), input);
          const { title, body, reviewer, sources } = input;
          const target = auth.listUsers().find((/** @type {any} */ u) => u.username === reviewer && SHAREABLE_ROLES.has(u.role));
          if (!target || reviewer === actor || typeof title !== 'string' || typeof body !== 'string'
            || !body.trim() || !Array.isArray(sources)) throw new ConsoleError('BAD_REQUEST', '请核对审阅人和正文');
          const editors = input.editors ?? [];
          if (!Array.isArray(editors)) throw new ConsoleError('BAD_REQUEST', '请选择共同编辑人');
          const users = auth.listUsers();
          const members = [];
          for (const name of new Set(editors)) {
            if (name === reviewer || name === actor) continue;
            const user = users.find((/** @type {any} */ u) => u.username === name && SHAREABLE_ROLES.has(u.role));
            if (!user) throw new ConsoleError('BAD_REQUEST', '共同编辑人无效');
            members.push(user);
          }
          for (const id of sources) {
            const doc = service.getDocument(id, userContext(req));
            if (!doc.body || doc.tainted || doc.level === '机密') throw new ConsoleError('FORBIDDEN', '参考文件不可共享', 403);
            service.getDocument(id, { actor: reviewer, role: target.role });
            for (const member of members) service.getDocument(id, { actor: member.username, role: member.role });
          }
          const id = crypto.randomUUID();
          const parent = input.parent || null;
          db.exec('BEGIN IMMEDIATE');
          try {
            if (parent) {
              const prior = /** @type {any} */ (db.prepare('SELECT * FROM writing_reviews WHERE id=? AND owner=? AND reviewer=?').get(parent, actor, reviewer));
              if (!prior || prior.decision !== '退回修改' || (prior.body === body && prior.title === title)
                || db.prepare('SELECT 1 FROM writing_notes WHERE parent_id=?').get(parent)) {
                throw new ConsoleError('CONFLICT', '请在最新退回稿上修改标题或正文后再送审', 409);
              }
            }
            db.prepare('INSERT INTO writing_reviews(id,owner,reviewer,title,body,created) VALUES (?,?,?,?,?,?)')
              .run(id, actor, reviewer, title, body, new Date().toISOString());
            for (const member of members) {
              db.prepare('INSERT INTO writing_editors VALUES (?,?)').run(id, member.username);
            }
            db.prepare('INSERT INTO writing_review_sources VALUES (?,?)').run(id, JSON.stringify(sources));
            db.prepare('INSERT INTO writing_notes(review_id,parent_id) VALUES (?,?)').run(id, parent);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          service.auditAction(actor, '邀请文稿审阅', { id, reviewer });
          require('./src/writing-push.cjs').notify(db, [reviewer, ...members.map(member => member.username)]);
          return sendJson(res, 200, { ok: true, id });
        }
      }
      if (pathname === '/api/writing/space' && ['GET', 'POST'].includes(method)) {
        requireRole(req, ROLE_STAFF, '读写个人草稿');
        const owner = req.user?.username || '';
        const db = service.store.db;
        // Migrate legacy arrays only on a successful versioned save.
        const readSpace = () => /** @type {any} */ (db.prepare(`
          SELECT version, CASE WHEN data='rows' THEN
            (SELECT json_group_array(json(data)) FROM
              (SELECT data FROM writing_drafts WHERE owner=? ORDER BY position))
            ELSE data END AS data FROM writing_spaces WHERE owner=?`).get(owner, owner));
        if (method === 'GET') {
          const row = readSpace();
          return sendJson(res, 200, { ok: true, version: row?.version || 0, drafts: JSON.parse(row?.data || '[]') });
        }
        const input = await readJson(req, 24 * 1024 * 1024);
        const { version, changes } = input;
        let drafts = input.drafts;
        if (changes !== undefined) {
          if (!Number.isSafeInteger(version) || version < 1 || !Array.isArray(changes) || drafts !== undefined) {
            throw new ConsoleError('BAD_REQUEST', '草稿增量格式错误');
          }
          const row = readSpace();
          if (!row || row.version !== version) throw new ConsoleError('CONFLICT', '其他设备已修改，请核对后合并', 409);
          const previous = JSON.parse(row.data);
          const used = new Set();
          drafts = changes.map((/** @type {any} */ item) => {
            if (typeof item !== 'number') return item;
            if (!Number.isInteger(item) || item < 0 || item >= previous.length || used.has(item)) {
              throw new ConsoleError('BAD_REQUEST', '草稿引用无效');
            }
            used.add(item);
            return previous[item];
          });
        }
        if (!Number.isSafeInteger(version) || version < 0 || !Array.isArray(drafts)
          || drafts.some((/** @type {any} */ d) => typeof d?.title !== 'string' || typeof d.body !== 'string' || !Array.isArray(d.history))) {
          throw new ConsoleError('BAD_REQUEST', '草稿数据格式错误');
        }
        const data = JSON.stringify(drafts);
        if (Buffer.byteLength(data) > 24 * 1024 * 1024) {
          throw new ConsoleError('PAYLOAD_TOO_LARGE', '草稿箱超过 24 MB，请整理后重试', 413);
        }
        service.store._transaction(() => {
          const updated = version === 0
            ? db.prepare('INSERT OR IGNORE INTO writing_spaces VALUES (?,1,?)').run(owner, 'rows')
            : db.prepare('UPDATE writing_spaces SET version=version+1,data=? WHERE owner=? AND version=?').run('rows', owner, version);
          if (!updated.changes) throw new ConsoleError('CONFLICT', '另一设备已修改草稿，请刷新并核对本地副本', 409);
          require('./src/office-workbench.cjs').recordDrafts(db,owner,drafts);
          const save = db.prepare(`INSERT INTO writing_drafts VALUES (?,?,?)
            ON CONFLICT(owner,position) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`);
          for (const [position, draft] of drafts.entries()) {
            const written = save.run(owner, position, JSON.stringify(draft));
            if (written.changes && typeof draft.agentStep === 'string' && typeof draft.reviewSeries === 'string') {
              require('./src/agent-center.cjs').recordDelivery(db, owner, draft.agentStep, 'draft.generate', draft.reviewSeries);
            }
          }
          db.prepare('DELETE FROM writing_drafts WHERE owner=? AND position>=?').run(owner, drafts.length);
        });
        service.auditAction(owner, '写作保存', { version: version + 1, count: drafts.length });
        return sendJson(res, 200, { ok: true, version: version + 1 });
      }
      if (pathname === '/api/writing/import' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '导入 Word 草稿');
        const { contentBase64 } = await readJson(req, 8 * 1024 * 1024);
        if (typeof contentBase64 !== 'string') throw new ConsoleError('BAD_REQUEST', '请选择 DOCX 文件');
        const buffer = Buffer.from(contentBase64, 'base64');
        if (buffer.length > 5 * 1024 * 1024) throw new ConsoleError('BAD_REQUEST', '文件超过 5 MB');
        const scan = scanAttachment(buffer, { filename: 'draft.docx' });
        if (!scan.ok) throw new ConsoleError('BAD_REQUEST', scan.reason);
        let body;
        let xml;
        let entries;
        const { readZipEntries, xmlToText } = require('./src/ingest.cjs');
        try {
          entries = readZipEntries(buffer);
          const main = entries.get('word/document.xml');
          if (!main) throw new Error('正文缺失');
          xml = main.toString('utf8');
          body = xmlToText(xml).trim();
        } catch {
          throw new ConsoleError('BAD_REQUEST', '无法读取此文件，请使用有效的 DOCX 文档');
        }
        if (!body.trim()) throw new ConsoleError('BAD_REQUEST', '文档没有可导入的正文');
        service.auditAction(req.user?.username || '', 'Word 导入草稿', { bytes: buffer.length });
        const images = [];
        const relationships = entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
        // 第三方 Word 的页眉页脚文件名不固定（常见 header2.xml），按 default 引用的关系目标解析
        const partTargets = new Map();
        for (const tag of relationships.match(/<Relationship\b[^>]*>/g) || []) {
          const id = /\bId="([^"]+)"/.exec(tag)?.[1];
          const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
          if (id && target) partTargets.set(id, target);
        }
        const resolvePart = (/** @type {string} */ kind) => {
          const refs = xml.match(kind === 'header' ? /<w:headerReference\b[^>]*>/g : /<w:footerReference\b[^>]*>/g) || [];
          const picked = refs.find(tag => /\bw:type="default"/.test(tag)) || refs[0];
          const id = picked && /\br:id="([^"]+)"/.exec(picked)?.[1];
          const target = id && partTargets.get(id);
          if (target && !/^[a-z][\w+.-]*:/i.test(target) && !target.includes('..')) {
            const file = target.startsWith('/') ? target.slice(1)
              : target.startsWith('word/') ? target : 'word/' + target;
            const found = entries.get(file);
            if (found) return found.toString('utf8');
          }
          return entries.get('word/' + kind + '1.xml')?.toString('utf8') || '';
        };
        const header = resolvePart('header');
        const footer = resolvePart('footer');
        const styles = entries.get('word/styles.xml')?.toString('utf8') || '';
        if (xml.includes(':blip')) {
          let total = 0;
          for (const [file, bytes] of entries) {
            if (!/^word\/media\/[\w.-]+\.(png|jpe?g)$/i.test(file)) continue;
            total += bytes.length;
            if (total > 2500000) throw new ConsoleError('BAD_REQUEST', '内嵌图片合计超过 2.5 MB，请压缩后再导入');
            const mime = file.toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
            images.push({ file, url: 'data:image/' + mime + ';base64,' + bytes.toString('base64') });
          }
        }
        return sendJson(res, 200, { ok: true, body, xml, images, relationships, header, footer, styles });
      }
      if (pathname === '/api/writing/export' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '导出文稿');
        const draft = await readJson(req, 4 * 1024 * 1024);
        checkWritingSources(service, userContext(req), draft);
        if (typeof draft.title !== 'string' || typeof draft.body !== 'string' || !draft.body.trim()
          || !['pdf', 'docx'].includes(draft.format)) throw new ConsoleError('BAD_REQUEST', '请核对正文和导出格式');
        const exporter = require('./src/writing-export.cjs');
        const pdf = draft.format === 'pdf';
        if (draft.sign === true && !pdf) throw new ConsoleError('BAD_REQUEST', '仅 PDF 支持数字签章');
        let data;
        let signed = false;
        if (pdf) {
          const raw = await exporter.pdf(draft);
          if (draft.sign === true) {
            const pdfSigner = require('./src/pdf-sign.cjs');
            const signer = pdfSigner.loadSigner();
            if (!signer) throw new ConsoleError('BAD_REQUEST', '未配置 PDF 签章证书与私钥（SAFE_OFFICE_PDF_SIGN_CERT / SAFE_OFFICE_PDF_SIGN_KEY）');
            data = pdfSigner.signPdf(raw, { certPem: signer.certPem, keyPem: signer.keyPem, chainPems: signer.chainPems,
              name: signer.subject, reason: draft.title, now: new Date() });
            signed = true;
          } else data = raw;
        } else data = await exporter.docx(draft);
        checkWritingSources(service, userContext(req), draft);
        service.auditAction(req.user?.username || '', '写作导出', { format: draft.format, bytes: data.length, signed });
        return sendBinary(res, data, { filename: pdf ? (signed ? 'draft-signed.pdf' : 'draft.pdf') : 'draft.docx',
          mime: pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      }
      if (pathname === '/api/writing/verify-pdf' && method === 'POST') {
        requireRole(req, ROLE_STAFF, 'PDF 签章验真');
        const input = await readJson(req, 8 * 1024 * 1024);
        if (typeof input.file !== 'string' || !input.file || input.file.length > 8 * 1024 * 1024) {
          throw new ConsoleError('BAD_REQUEST', '请提供 PDF 文件');
        }
        const buffer = Buffer.from(input.file, 'base64');
        if (buffer.length < 64 || buffer.length > 6 * 1024 * 1024 || buffer.subarray(0, 4).toString('latin1') !== '%PDF') {
          throw new ConsoleError('BAD_REQUEST', '不是有效的 PDF 文件');
        }
        const pdfTools = require('./src/pdf-sign.cjs');
        const result = pdfTools.verifyPdf(buffer, { caPems: pdfTools.loadTrust() });
        service.auditAction(req.user?.username || '', 'PDF 签章验真', { valid: result.valid, signer: result.signer?.subject || '' });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/writing/mail' && method === 'POST') {
        requireRole(req, ROLE_STAFF, '写作邮件送审');
        if (commandRateLimited(req)) throw new ConsoleError('RATE_LIMITED', '任务次数已达上限', 429);
        const input = await readJson(req, 900 * 1024);
        checkWritingSources(service, userContext(req), input);
        const actor = req.user?.username || '';
        require('./src/office-workbench.cjs').enforce(service.store.db,actor,input,ConsoleError);
        const result = await service.submitWritingMail(input, userContext(req));
        if (input.checkId) {
          service.store.db.prepare('UPDATE office_checks SET operation=? WHERE id=? AND actor=?').run(result.operationId,input.checkId,actor);
          service.auditAction(actor,'关联审查与送审',{ id:input.checkId, operationId:result.operationId });
        }
        return sendJson(res, 200, result);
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
      const mailReturn = pathname.match(/^\/api\/operations\/([^/]+)\/return-mail$/);
      if (mailReturn && method === 'POST') {
        requireRole(req, ROLE_ADMIN, '退回企业邮件');
        const body = await readJson(req);
        return sendJson(res, 200, service.returnEnterpriseMail(decodeURIComponent(mailReturn[1]), {
          ...userContext(req), reason: body.reason, operationHash: body.operationHash,
        }));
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
        if (service.pairingCode) {
          const platform = /HarmonyOS|OpenHarmony/i.test(req.headers['user-agent'] || '') ? '鸿蒙（终端自报）' : '移动端';
          service.pairedDeviceSeen = { platform, at: Date.now() };
        }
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
  meetingMedia = null,
  meetingDevice = null,
  monitorMedia = null,
  monitorDevice = null,
  monitorDetector = undefined,
  monitorNotifier = null,
  commNotifier = null,
  imGateway = null,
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
  let meetingMediaStore = meetingMedia;
  let ownedMeetingMedia = false;
  if (!meetingMediaStore) {
    const mediaFile = storeFile === ':memory:' ? ':memory:' : path.join(path.dirname(storeFile), process.env.SAFE_OFFICE_MEETING_MEDIA_FILE || 'meeting-media.db');
    meetingMediaStore = createLazyMeetingMedia(mediaFile);
    ownedMeetingMedia = true;
  }
  const meetingDeviceAdapter = meetingDevice || createMeetingDeviceFromEnv(process.env);
  let monitorMediaStore = monitorMedia;
  if (!monitorMediaStore) {
    const monitorMediaFile = storeFile === ':memory:' ? ':memory:' : path.join(path.dirname(storeFile), process.env.SAFE_OFFICE_MONITOR_MEDIA_FILE || 'monitor-media.db');
    monitorMediaStore = createLazyMonitorMedia(monitorMediaFile);
  }
  const ownedMonitorMedia = !monitorMedia;
  const monitorDeviceAdapter = monitorDevice || createMonitorDeviceFromEnv(process.env);
  const monitorDetectorAdapter = monitorDetector !== undefined ? monitorDetector : createDetectorFromEnv(process.env);
  const monitorNotifierConfig = monitorNotifier || {
    pushNotify: (/** @type {string[]} */ actors) => require('./src/writing-push.cjs').notify(instance.store.db, actors, true),
    emailNotify: mailer && !(mailer instanceof FakeMailer) ? createMonitorEmailNotifier(mailer) : null,
  };
  const commNotifierConfig = commNotifier || {
    pushNotify: (/** @type {string[]} */ actors) => require('./src/writing-push.cjs').notify(instance.store.db, actors, true),
    emailNotify: createCommEmailNotifier(mailer),
    smsNotify: null,
  };
  const server = createConsoleServer({
    service: instance, publicDir, commandBodyLimit, commandLimitPerHour, auth, allowVirtualConfirm,
    nearfieldSerial: Boolean(nearfieldPort), inboxReader,
    devices: deviceTable, deviceState, productMode, meetingMedia: meetingMediaStore, meetingDevice: meetingDeviceAdapter,
    monitorMedia: monitorMediaStore, monitorDevice: monitorDeviceAdapter, monitorDetector: monitorDetectorAdapter, monitorNotifier: monitorNotifierConfig,
    commNotifier: commNotifierConfig,
    imGateway,
  });
  return new Promise((resolve, reject) => {
    const listen = () => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const localChecks = require('./src/local-checks.cjs');
        localChecks.prepare(instance.store.db);
        require('./src/comm-center.cjs').prepare(instance.store.db);
        require('./src/decision-center.cjs').prepare(instance.store.db);
        require('./src/intel-center.cjs').prepare(instance.store.db);
        require('./src/agent-center.cjs').prepare(instance.store.db);
        require('./src/orchestration-center.cjs').prepare(instance.store.db);
        require('./src/flow-studio.cjs').wake(instance, auth, ConsoleError);
        const agentCenterModule = require('./src/agent-center.cjs');
        agentCenterModule.drainTasks(instance, auth).catch(() => console.warn('后台智能任务等待调度重试'));
        const agentTimer = setInterval(() => {
          try {
            agentCenterModule.dispatch(instance, auth, ConsoleError, commNotifierConfig).catch(() => console.warn('智能体自主任务调度暂时不可用'));
          } catch { console.warn('智能体自主任务调度暂时不可用'); }
        }, 60000);
        agentTimer.unref();
        server.once('close', () => clearInterval(agentTimer));
        const meetingCenter = require('./src/meeting-center.cjs');
        meetingCenter.prepare(instance.store.db);
        const meetingTimer = setInterval(() => {
          try {
            const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
            const push = require('./src/writing-push.cjs');
            meetingCenter.dispatch(instance.store.db, (target) => push.notify(instance.store.db, [target], true), today)
              .catch(() => console.warn('会议督办提醒暂时不可用'));
          } catch { console.warn('会议督办调度暂时不可用'); }
        }, 60000);
        meetingTimer.unref();
        server.once('close', () => clearInterval(meetingTimer));
        const monitorCenter = require('./src/monitor-center.cjs');
        monitorCenter.prepare(instance.store.db);
        const decisionCenter = require('./src/decision-center.cjs');
        decisionCenter.prepare(instance.store.db);
        const decisionTimer = setInterval(() => {
          try {
            decisionCenter.dispatch(instance, commNotifierConfig).catch(() => console.warn('决策督办提醒暂时不可用'));
          } catch { console.warn('决策督办调度暂时不可用'); }
        }, 60000);
        decisionTimer.unref();
        server.once('close', () => clearInterval(decisionTimer));
        const monitorTimer = setInterval(() => {
          try {
            monitorCenter.dispatch(instance.store.db, {
              service: instance, media: monitorMediaStore, device: monitorDeviceAdapter, auth,
              pushNotify: monitorNotifierConfig.pushNotify, emailNotify: monitorNotifierConfig.emailNotify,
              audit: (/** @type {string} */ kind, /** @type {any} */ detail) => { try { instance.auditAction('system', kind, detail); } catch { /* ignore */ } },
            }).catch(() => console.warn('监控调度暂时不可用'));
          } catch { console.warn('监控调度暂时不可用'); }
        }, 60000);
        monitorTimer.unref();
        server.once('close', () => clearInterval(monitorTimer));
        server.once('close',require('./src/bge-index.cjs').start(instance));
        const reviewJobs = require('./src/review-jobs.cjs');
        reviewJobs.prepare(instance.store.db);
        const jobsTimer = setInterval(() => {
          reviewJobs.tick(instance).catch(() => console.warn('后台会审暂时不可用'));
        }, 1000);
        jobsTimer.unref();
        server.once('close', () => clearInterval(jobsTimer));
        const obligationTimer = setInterval(() => {
          try {
            const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
            const push = require('./src/writing-push.cjs');
            require('./src/review-obligations.cjs').dispatch(instance.store.db, (target) => push.notify(instance.store.db, [target], true), today)
              .catch(() => console.warn('履约预警推送暂时不可用'));
          } catch { console.warn('履约预警调度暂时不可用'); }
        }, 60000);
        obligationTimer.unref();
        server.once('close', () => clearInterval(obligationTimer));
        const timer = setInterval(() => {
          try { localChecks.tick(instance.store.db); }
          catch { console.warn('本地预检暂时不可用'); }
        },500);
        timer.unref();
        if (process.env.SAFE_OFFICE_REVIEW_REMINDERS === '1' && require('./src/writing-push.cjs').config()) {
          const reminders = setInterval(() => {
            localChecks.dispatch(instance.store.db).catch(()=>console.warn('整改通知暂时不可用'));
          },30000);
          reminders.unref();
          server.once('close',()=>clearInterval(reminders));
        }
        server.once('close',()=>clearInterval(timer));
        const address = server.address();
        const actualPort = typeof address === 'object' && address ? address.port : port;
        /** @type {any} */ (instance).meetingLanUrls = loopback ? [] : lanUrls(actualPort).map((item) => item.url.replace('/confirm.html', ''));
        // 临时端口恰好落在 fetch 禁用列表：关掉重试，避免测试偶发 bad port
        if (port === 0 && isFetchBadPort(actualPort)) {
          server.close(() => listen());
          return;
        }
        resolve({
          server,
          service: instance,
          monitorMedia: monitorMediaStore,
          url: `http://${host}:${actualPort}`,
          phoneUrls: pairingCode ? lanUrls(actualPort) : [],
          pairingCode: instance.pairingCode || null,
          close: () => new Promise((/** @type {(value?: any) => void} */ done) => {
            server.close(() => {
              instance.close();
              try { if (documentsStore) documentsStore.close(); } catch { /* ignore */ }
              try { if (blobStore) blobStore.close(); } catch { /* ignore */ }
              if (ownedMeetingMedia) { try { meetingMediaStore.close(); } catch { /* ignore */ } }
              if (meetingDeviceAdapter && typeof meetingDeviceAdapter.close === 'function') { try { Promise.resolve(meetingDeviceAdapter.close()).catch(() => {}); } catch { /* ignore */ } }
              if (ownedMonitorMedia) { try { monitorMediaStore.close(); } catch { /* ignore */ } }
              if (monitorDeviceAdapter && typeof monitorDeviceAdapter.close === 'function') { try { Promise.resolve(monitorDeviceAdapter.close()).catch(() => {}); } catch { /* ignore */ } }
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
