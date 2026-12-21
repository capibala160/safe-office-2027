'use strict';

// 监控 AI 异常检测适配器（v0.84）
//   仓库不随附 YOLO/ONNX 模型权重；通过以下两种方式接入外部检测服务（二选一，优先 URL）：
//     SAFE_OFFICE_MONITOR_DETECTOR_URL   HTTP 检测服务：POST JSON { cameraId, image(base64), mime, threshold }
//                                         响应 { detections: [{ type|label, confidence, bbox:[x,y,w,h], description?, level? }] }
//     SAFE_OFFICE_MONITOR_DETECTOR_CMD   本机检测命令（参数模板支持 {input} {output}；输出 JSON 到 {output} 或 stdout）
//     SAFE_OFFICE_MONITOR_DETECT_THRESHOLD 置信度阈值（默认 0.6）
//   输出类型支持 fire/smoke/intrusion/blocked/loitering 等别名，归一化为中文事件类型。
//   边界：不内置识别模型，不保证检测准确率；检测结果只是告警线索，需人工确认。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const OM = require('../public/office-monitor.js');

const MIME_EXT = /** @type {Record<string, string>} */ ({
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/bmp': 'bmp',
});

/** @param {string} template @returns {string[]} */
function splitArgs(template) {
  /** @type {string[]} */
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of String(template || '').matchAll(re)) {
    out.push(match[1] !== undefined ? match[1] : (match[2] !== undefined ? match[2] : match[3]));
  }
  return out;
}

/** @param {string} mime @returns {string} */
function extForMime(mime) {
  return MIME_EXT[String(mime || '').toLowerCase()] || 'jpg';
}

/**
 * @param {{ url: string, timeoutMs?: number, threshold?: number, fetchImpl?: typeof fetch }} options
 */
function createHttpDetector({ url, timeoutMs = 15000, threshold = 0.6, fetchImpl = globalThis.fetch }) {
  const endpoint = String(url || '').trim();
  if (!/^https?:\/\//i.test(endpoint)) throw new TypeError('检测服务地址必须是 http(s) URL');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl 必须是函数');
  return {
    kind: 'http',
    describe() { return { configured: true, kind: 'http', engine: 'http', threshold, cooldownSec: 0 }; },
    /**
     * @param {{ cameraId: string, buffer: Buffer, mime?: string }} input
     */
    async analyze({ cameraId, buffer, mime = 'image/jpeg' }) {
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw new TypeError('检测画面为空');
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cameraId: String(cameraId || ''), image: buffer.toString('base64'), mime, threshold }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error('检测服务请求失败：' + message.slice(0, 120));
      }
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const message = data && data.error ? (typeof data.error === 'string' ? data.error : data.error.message) : ('HTTP ' + response.status);
        throw new Error('检测服务返回错误：' + String(message).slice(0, 120));
      }
      const detections = OM.normalizeDetections(data, { threshold });
      return { engine: 'http', detections, raw: data };
    },
  };
}

/**
 * @param {{ cmd: string, argsTemplate?: string, timeoutMs?: number, threshold?: number, spawnImpl?: typeof spawnSync }} options
 */
function createLocalDetector({ cmd, argsTemplate = '{input} {output}', timeoutMs = 30000, threshold = 0.6, spawnImpl = spawnSync }) {
  if (typeof cmd !== 'string' || !cmd.trim()) throw new TypeError('检测命令不能为空');
  if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl 必须是函数');
  const executable = cmd.trim();
  const template = String(argsTemplate || '{input} {output}');
  const timeout = Math.max(1000, Math.min(120000, Number(timeoutMs) || 30000));
  return {
    kind: 'local',
    describe() { return { configured: true, kind: 'local', engine: 'local-cli:' + path.basename(executable), threshold, cooldownSec: 0 }; },
    /**
     * @param {{ cameraId: string, buffer: Buffer, mime?: string }} input
     */
    analyze({ cameraId, buffer, mime = 'image/jpeg' }) {
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw new TypeError('检测画面为空');
      if (buffer.length > 10 * 1024 * 1024) throw new TypeError('画面超过 10 MB 上限');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-detect-'));
      try {
        const input = path.join(dir, 'input.' + extForMime(mime));
        const output = path.join(dir, 'output.json');
        fs.writeFileSync(input, buffer);
        const args = splitArgs(template).map((arg) => arg.replace(/\{input\}/g, input).replace(/\{output\}/g, output).replace(/\{camera\}/g, String(cameraId || '')));
        const result = spawnImpl(executable, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
        if (result.error) throw new Error('检测命令无法执行：' + result.error.message);
        if (result.status !== 0) {
          const stderr = String(result.stderr || '').trim().slice(0, 300);
          throw new Error('检测命令失败（退出码 ' + result.status + (stderr ? '：' + stderr : '') + '）');
        }
        let raw = '';
        if (fs.existsSync(output)) raw = fs.readFileSync(output, 'utf8');
        if (!raw.trim()) raw = String(result.stdout || '');
        let data = null;
        try { data = JSON.parse(raw); } catch { throw new Error('检测命令输出不是合法 JSON'); }
        const detections = OM.normalizeDetections(data, { threshold });
        return { engine: 'local-cli:' + path.basename(executable), detections, raw: data };
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
      }
    },
  };
}

/** @param {Record<string, string | undefined>} [env] */
function createDetectorFromEnv(env = process.env) {
  const threshold = Math.max(0.05, Math.min(0.99, Number(env.SAFE_OFFICE_MONITOR_DETECT_THRESHOLD) || 0.6));
  const url = String(env.SAFE_OFFICE_MONITOR_DETECTOR_URL || '').trim();
  if (url) return createHttpDetector({ url, threshold });
  const cmd = String(env.SAFE_OFFICE_MONITOR_DETECTOR_CMD || '').trim();
  if (cmd) {
    return createLocalDetector({
      cmd, threshold,
      argsTemplate: String(env.SAFE_OFFICE_MONITOR_DETECTOR_ARGS || '{input} {output}'),
      timeoutMs: Math.max(1, Math.min(120, Number(env.SAFE_OFFICE_MONITOR_DETECTOR_TIMEOUT_SEC) || 30)) * 1000,
    });
  }
  return null;
}

/** @param {any} detector */
function describeDetector(detector) {
  if (!detector) return { configured: false, kind: '', engine: '', threshold: 0, cooldownSec: 0 };
  const base = typeof detector.describe === 'function' ? detector.describe() : {};
  return { configured: true, kind: base.kind || '', engine: base.engine || '', threshold: base.threshold || 0, cooldownSec: base.cooldownSec || 0 };
}

module.exports = { createHttpDetector, createLocalDetector, createDetectorFromEnv, describeDetector, splitArgs, extForMime };
