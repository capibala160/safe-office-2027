'use strict';

// 会议录音/录像/录屏/附件媒体库（v0.82）
//   - 所有媒体内容（含录制中的分片）均以 AES-256-GCM 加密后落盘（SQLite，默认 data/meeting-media.db）；
//   - 密钥优先级：SAFE_OFFICE_MEETING_KEY > SAFE_OFFICE_BLOB_KEY > 数据目录下自动生成的 *.key（0600）；
//   - 按明文 sha256 寻址，同一内容只存一份；支持分片暂存、按序合并与删除；
//   - 访问控制由 meeting-center 负责，这里只做内容存储。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const MAGIC = Buffer.from('SFM1');
const NONCE_LEN = 12;
const TAG_LEN = 16;

/** @param {Buffer | Uint8Array} buffer @returns {string} */
function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * @param {Buffer | string | null | undefined} value
 * @returns {Buffer | null}
 */
function parseKey(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) {
    if (value.length !== 32) throw new Error('会议媒体加密密钥必须是 32 字节');
    return value;
  }
  const text = String(value).trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  const buf = Buffer.from(text, 'base64');
  if (buf.length !== 32) throw new Error('会议媒体加密密钥必须是 32 字节（hex 或 base64）');
  return buf;
}

/**
 * @param {{ key?: Buffer | string | null, file: string, env?: Record<string, string | undefined> }} options
 * @returns {{ key: Buffer, source: string }}
 */
function resolveMediaKey({ key = null, file, env = process.env }) {
  const explicit = parseKey(key);
  if (explicit) return { key: explicit, source: 'option' };
  const fromMeeting = parseKey(env.SAFE_OFFICE_MEETING_KEY || null);
  if (fromMeeting) return { key: fromMeeting, source: 'SAFE_OFFICE_MEETING_KEY' };
  const fromBlob = parseKey(env.SAFE_OFFICE_BLOB_KEY || null);
  if (fromBlob) return { key: fromBlob, source: 'SAFE_OFFICE_BLOB_KEY' };
  if (file === ':memory:') return { key: crypto.randomBytes(32), source: 'ephemeral' };
  const keyFile = path.join(path.dirname(file), path.basename(file) + '.key');
  try {
    const existing = parseKey(fs.readFileSync(keyFile, 'utf8').trim());
    if (existing) return { key: existing, source: 'keyfile' };
  } catch { /* 首次创建密钥文件 */ }
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, generated.toString('hex') + '\n', { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch { /* Windows 上 chmod 可能无效果 */ }
  return { key: generated, source: 'keyfile' };
}

class MeetingMediaStore {
  /**
   * @param {string} [file]
   * @param {{ key?: Buffer | string | null, env?: Record<string, string | undefined> }} [options]
   */
  constructor(file = ':memory:', { key = null, env = process.env } = {}) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const resolved = resolveMediaKey({ key, file, env });
    this.key = resolved.key;
    this.keySource = resolved.source;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS media (
          sha256 TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          mime TEXT NOT NULL,
          size INTEGER NOT NULL,
          content BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS media_chunks (
          recording_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          content BLOB NOT NULL,
          size INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (recording_id, seq)
        );
      `);
    } catch (error) {
      try { this.db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  /** @param {Buffer} buffer @returns {Buffer} */
  _encrypt(buffer) {
    const nonce = crypto.randomBytes(NONCE_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
    return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
  }

  /** @param {any} stored @returns {Buffer} */
  _decrypt(stored) {
    const content = Buffer.from(/** @type {Uint8Array} */ (stored));
    if (content.length < 4 + NONCE_LEN + TAG_LEN || !content.subarray(0, 4).equals(MAGIC)) {
      throw new Error('会议媒体加密格式损坏（缺少 SFM1 头）');
    }
    const nonce = content.subarray(4, 4 + NONCE_LEN);
    const tag = content.subarray(4 + NONCE_LEN, 4 + NONCE_LEN + TAG_LEN);
    const ciphertext = content.subarray(4 + NONCE_LEN + TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /**
   * @param {Buffer} buffer
   * @param {{ name?: string, mime?: string, now?: () => string }} [options]
   * @returns {{ sha256: string, size: number, name: string, mime: string }}
   */
  put(buffer, { name, mime = 'application/octet-stream', now = () => new Date().toISOString() } = {}) {
    if (!Buffer.isBuffer(buffer)) throw new Error('会议媒体内容必须是 Buffer');
    if (buffer.length === 0) throw new Error('会议媒体是空文件');
    const sha256 = sha256Hex(buffer);
    // eslint-disable-next-line no-control-regex
    const safeName = String(name || 'media').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || 'media';
    const safeMime = String(mime || 'application/octet-stream').slice(0, 80);
    const existing = this.db.prepare('SELECT sha256, size, name, mime FROM media WHERE sha256=?').get(sha256);
    if (existing) {
      return { sha256, size: Number(/** @type {any} */ (existing).size), name: String(/** @type {any} */ (existing).name), mime: String(/** @type {any} */ (existing).mime) };
    }
    this.db.prepare('INSERT INTO media(sha256,name,mime,size,content,created_at) VALUES (?,?,?,?,?,?)')
      .run(sha256, safeName, safeMime, buffer.length, this._encrypt(buffer), now());
    return { sha256, size: buffer.length, name: safeName, mime: safeMime };
  }

  /** @param {string} sha256 @returns {{ sha256: string, name: string, mime: string, size: number, content: Buffer } | null} */
  get(sha256) {
    const key = String(sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key)) return null;
    const row = /** @type {any} */ (this.db.prepare('SELECT name,mime,size,content FROM media WHERE sha256=?').get(key));
    if (!row) return null;
    const content = this._decrypt(row.content);
    return { sha256: key, name: String(row.name), mime: String(row.mime), size: content.length, content };
  }

  /** @param {string} sha256 @returns {boolean} */
  has(sha256) {
    const key = String(sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key)) return false;
    return !!this.db.prepare('SELECT 1 AS ok FROM media WHERE sha256=?').get(key);
  }

  /** @param {string} sha256 @returns {boolean} */
  delete(sha256) {
    const key = String(sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key)) return false;
    return this.db.prepare('DELETE FROM media WHERE sha256=?').run(key).changes > 0;
  }

  /**
   * 暂存录制分片（加密）。
   * @param {string} recordingId @param {number} seq @param {Buffer} buffer @param {string} [now]
   * @returns {{ count: number, bytes: number, nextSeq: number }}
   */
  putChunk(recordingId, seq, buffer, now = new Date().toISOString()) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('录制分片为空');
    this.db.prepare('INSERT OR REPLACE INTO media_chunks(recording_id,seq,content,size,created_at) VALUES (?,?,?,?,?)')
      .run(recordingId, seq, this._encrypt(buffer), buffer.length, now);
    return this.chunkInfo(recordingId);
  }

  /** @param {string} recordingId @returns {{ count: number, bytes: number, nextSeq: number }} */
  chunkInfo(recordingId) {
    const row = /** @type {any} */ (this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes, COALESCE(MAX(seq),-1) AS maxSeq FROM media_chunks WHERE recording_id=?').get(recordingId));
    const count = Number(row?.n || 0);
    return { count, bytes: Number(row?.bytes || 0), nextSeq: Number(row?.maxSeq ?? -1) + 1 };
  }

  /** 按序号合并分片并删除暂存；无分片返回 null。 @param {string} recordingId @returns {Buffer | null} */
  assembleChunks(recordingId) {
    const rows = /** @type {any[]} */ (this.db.prepare('SELECT seq,content FROM media_chunks WHERE recording_id=? ORDER BY seq').all(recordingId));
    if (!rows.length) return null;
    const parts = rows.map((row) => this._decrypt(row.content));
    this.db.prepare('DELETE FROM media_chunks WHERE recording_id=?').run(recordingId);
    return Buffer.concat(parts);
  }

  /** @param {string} recordingId @returns {number} */
  dropChunks(recordingId) {
    return Number(this.db.prepare('DELETE FROM media_chunks WHERE recording_id=?').run(recordingId).changes);
  }

  /** @returns {{ encrypted: boolean, keySource: string, mediaCount: number, mediaBytes: number, chunkCount: number, chunkBytes: number, databaseBytes: number | null }} */
  status() {
    const media = /** @type {any} */ (this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM media').get());
    const chunks = /** @type {any} */ (this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM media_chunks').get());
    let databaseBytes = null;
    if (this.file !== ':memory:') {
      try { databaseBytes = fs.statSync(this.file).size; } catch { databaseBytes = null; }
    }
    return {
      encrypted: true, keySource: this.keySource,
      mediaCount: Number(media?.n || 0), mediaBytes: Number(media?.bytes || 0),
      chunkCount: Number(chunks?.n || 0), chunkBytes: Number(chunks?.bytes || 0), databaseBytes,
    };
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

/**
 * 延迟创建媒体库：首次使用（录制/播放/附件）时才打开数据库并生成密钥文件，避免未使用会议功能的实例产生额外文件。
 * @param {string} file @param {{ key?: Buffer | string | null, env?: Record<string, string | undefined> }} [options]
 */
function createLazyMeetingMedia(file, options = {}) {
  /** @type {MeetingMediaStore | null} */
  let instance = null;
  const ready = () => {
    if (!instance) instance = new MeetingMediaStore(file, options);
    return instance;
  };
  return {
    put: (/** @type {Buffer} */ buffer, /** @type {{ name?: string, mime?: string, now?: () => string }} */ opts) => ready().put(buffer, opts),
    get: (/** @type {string} */ sha256) => ready().get(sha256),
    has: (/** @type {string} */ sha256) => ready().has(sha256),
    delete: (/** @type {string} */ sha256) => ready().delete(sha256),
    putChunk: (/** @type {string} */ recordingId, /** @type {number} */ seq, /** @type {Buffer} */ buffer, /** @type {string} */ now) => ready().putChunk(recordingId, seq, buffer, now),
    chunkInfo: (/** @type {string} */ recordingId) => ready().chunkInfo(recordingId),
    assembleChunks: (/** @type {string} */ recordingId) => ready().assembleChunks(recordingId),
    dropChunks: (/** @type {string} */ recordingId) => ready().dropChunks(recordingId),
    status: () => ready().status(),
    close: () => { if (instance) { instance.close(); instance = null; } },
  };
}

module.exports = { MeetingMediaStore, createLazyMeetingMedia, resolveMediaKey, parseKey, sha256Hex, MAGIC };
