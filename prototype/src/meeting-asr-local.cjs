'use strict';

// 会议离线转写适配器（v0.83）
//   默认不随仓库分发语音模型权重；配置本机已安装的离线 ASR 命令（如 whisper.cpp / vosk）后，
//   会议音频写入临时文件并交给本机命令处理，音频不出端。输出支持 JSON（数组或 {segments}）、SRT、VTT
//   或「[mm:ss] 发言人：内容」文本，解析为带时间戳/发言人的转写片段。
//   环境变量：
//     SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD   可执行文件（如 whisper-cli）
//     SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS  参数模板，支持 {input} {output} {language}
//                                            （默认 "{input} {output}"；whisper.cpp 示例：
//                                             -m models/ggml-base.bin -f {input} -l zh -oj -of {output}）
//     SAFE_OFFICE_MEETING_OFFLINE_ASR_TIMEOUT_SEC 超时秒数（默认 120）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const M = require('../public/office-meeting.js');

const MAX_SEGMENTS = 2000;
const MAX_BUFFER_BYTES = 100 * 1024 * 1024;
const SUPPORTED_EXT = new Set(['wav', 'mp3', 'm4a', 'mp4', 'webm', 'ogg']);

/** @param {string} text @returns {number | null} */
function parseClockMs(text) {
  const raw = String(text || '').trim().replace(',', '.');
  if (!raw) return null;
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const last = parts[parts.length - 1];
  const [secPart, fracPart = ''] = last.split('.');
  const seconds = Number(secPart);
  if (!Number.isFinite(seconds)) return null;
  const frac = Number((fracPart + '000').slice(0, 3)) || 0;
  let total = 0;
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    total = (h * 3600 + m * 60 + seconds) * 1000 + frac;
  } else {
    const m = Number(parts[0]);
    if (!Number.isFinite(m)) return null;
    total = (m * 60 + seconds) * 1000 + frac;
  }
  return Math.max(0, Math.round(total));
}

/** @param {string} text */
function splitSpeaker(text) {
  const raw = String(text || '').trim();
  const bracket = /^\[([^\]\n]{1,12})\]\s*(.+)$/.exec(raw);
  if (bracket) return { speaker: bracket[1].trim(), text: bracket[2].trim() };
  const colon = /^([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_·]{1,9})[：:]\s*(.+)$/.exec(raw);
  if (colon && !/[，。；,.!?！？]/.test(colon[1])) return { speaker: colon[1].trim(), text: colon[2].trim() };
  return { speaker: '', text: raw };
}

/**
 * @param {any} item @param {number} index
 * @returns {{startMs:number,endMs:number,speaker:string,text:string,source:string} | null}
 */
function normalizeItem(item, index) {
  if (!item || typeof item !== 'object') return null;
  const rawText = String(item.text ?? item.transcript ?? item.content ?? '').trim();
  if (!rawText) return null;
  const { speaker, text } = splitSpeaker(rawText);
  const pick = (/** @type {any} */ value) => {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    // whisper 默认单位为秒（通常 < 100000）；显式 Ms 字段按毫秒
    return Math.max(0, Math.round(num));
  };
  let startMs = item.startMs ?? item.start_ms;
  if (startMs === undefined || startMs === null) {
    const sec = item.start ?? item.begin;
    startMs = sec !== undefined && sec !== null && Number.isFinite(Number(sec)) ? Math.max(0, Math.round(Number(sec) * 1000)) : null;
  } else {
    const parsed = pick(startMs);
    startMs = parsed;
  }
  let endMs = item.endMs ?? item.end_ms;
  if (endMs === undefined || endMs === null) {
    const sec = item.end ?? item.stop;
    endMs = sec !== undefined && sec !== null && Number.isFinite(Number(sec)) ? Math.max(0, Math.round(Number(sec) * 1000)) : null;
  } else {
    endMs = pick(endMs);
  }
  const startNum = Number.isFinite(Number(startMs)) ? Math.max(0, Math.round(Number(startMs))) : index * 3000;
  let endNum = Number.isFinite(Number(endMs)) ? Math.round(Number(endMs)) : startNum + Math.max(2000, Math.min(30000, text.length * 250));
  if (endNum <= startNum) endNum = startNum + Math.max(1500, Math.min(30000, text.length * 250));
  return {
    startMs: startNum, endMs: endNum,
    speaker: String(item.speaker || item.speaker_label || speaker || '发言人1').slice(0, 30) || '发言人1',
    text: text.slice(0, 2000), source: 'asr-local',
  };
}

/**
 * 解析离线 ASR 输出（JSON / SRT / VTT / 带时间戳文本）。
 * @param {string} raw
 * @returns {{startMs:number,endMs:number,speaker:string,text:string,source:string}[]}
 */
function parseOfflineAsr(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  // 1) JSON
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : (Array.isArray(data?.segments) ? data.segments : (Array.isArray(data?.results) ? data.results : null));
      if (list) {
        const segments = list.slice(0, MAX_SEGMENTS).map(normalizeItem).filter(Boolean);
        if (segments.length) return /** @type {any} */ (segments);
      }
    } catch { /* 非 JSON，继续按字幕解析 */ }
  }
  // 2) SRT / WebVTT
  if (text.includes('-->')) {
    const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
    /** @type {{startMs:number,endMs:number,speaker:string,text:string,source:string}[]} */
    const segments = [];
    for (const block of blocks) {
      const lines = block.split('\n').map((line) => line.trim()).filter(Boolean).filter((line) => !/^WEBVTT/i.test(line) && !/^\d+$/.test(line));
      const timeIndex = lines.findIndex((line) => line.includes('-->'));
      if (timeIndex < 0) continue;
      const [from, toRaw] = lines[timeIndex].split('-->');
      const startMs = parseClockMs(from);
      const endMs = parseClockMs(String(toRaw || '').trim().split(/\s+/)[0]);
      const body = lines.slice(timeIndex + 1).join(' ').trim();
      if (startMs === null || !body) continue;
      const { speaker, text: clean } = splitSpeaker(body);
      const end = endMs !== null && endMs > startMs ? endMs : startMs + Math.max(2000, Math.min(30000, clean.length * 250));
      segments.push({ startMs, endMs: end, speaker: speaker || '发言人1', text: clean.slice(0, 2000), source: 'asr-local' });
      if (segments.length >= MAX_SEGMENTS) break;
    }
    if (segments.length) return segments;
  }
  // 3) 带时间戳/发言人的纯文本
  return M.parseTranscript(text).slice(0, MAX_SEGMENTS).map((segment) => ({ ...segment, source: 'asr-local' }));
}

/** @param {string} template */
function splitArgs(template) {
  /** @type {string[]} */
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of String(template || '').matchAll(re)) {
    out.push(match[1] !== undefined ? match[1] : (match[2] !== undefined ? match[2] : match[3]));
  }
  return out;
}

/**
 * @param {{ cmd: string, argsTemplate?: string, language?: string, timeoutMs?: number, spawnImpl?: typeof spawnSync }} options
 */
function createOfflineAsr({ cmd, argsTemplate = '{input} {output}', language = 'zh', timeoutMs = 120000, spawnImpl = spawnSync }) {
  if (typeof cmd !== 'string' || !cmd.trim()) throw new TypeError('离线转写命令不能为空');
  if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl 必须是函数');
  const executable = cmd.trim();
  const template = String(argsTemplate || '{input} {output}');
  const lang = String(language || 'zh').slice(0, 12);
  const timeout = Math.max(1000, Math.min(600000, Number(timeoutMs) || 120000));

  /**
   * @param {Buffer} buffer @param {string} ext
   * @returns {{ segments: any[], text: string, engine: string, bytes: number, format: string }}
   */
  function transcribeBuffer(buffer, ext) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new TypeError('音频内容为空');
    if (buffer.length > MAX_BUFFER_BYTES) throw new TypeError('音频超过 100 MB 上限');
    const format = String(ext || '').toLowerCase().replace('.', '');
    if (!SUPPORTED_EXT.has(format)) throw new TypeError(`离线转写不支持此格式：${format || '(空)'}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-asr-'));
    try {
      const input = path.join(dir, `input.${format}`);
      const output = path.join(dir, 'output.json');
      fs.writeFileSync(input, buffer);
      const args = splitArgs(template).map((arg) => arg
        .replace(/\{input\}/g, input).replace(/\{output\}/g, output).replace(/\{language\}/g, lang));
      const result = spawnImpl(executable, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      if (result.error) throw new Error(`离线转写命令无法执行：${result.error.message}`);
      if (result.status !== 0) {
        const stderr = String(result.stderr || '').trim().slice(0, 300);
        throw new Error(`离线转写命令失败（退出码 ${result.status}${stderr ? '：' + stderr : ''}）`);
      }
      const candidates = [output, output.replace(/\.json$/i, '') + '.json', path.join(dir, 'output.txt')];
      let raw = '';
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) { raw = fs.readFileSync(candidate, 'utf8'); break; }
      }
      if (!raw.trim()) raw = String(result.stdout || '');
      const segments = parseOfflineAsr(raw);
      if (!segments.length) throw new Error('离线转写命令未返回可用转写片段');
      return {
        segments,
        text: segments.map((segment) => segment.text).join('\n').slice(0, 200000),
        engine: 'local-cli:' + path.basename(executable), bytes: buffer.length, format,
      };
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
    }
  }

  return { transcribeBuffer, command: executable };
}

/** @param {Record<string, string | undefined>} [env] */
function createOfflineAsrFromEnv(env = process.env) {
  const cmd = String(env.SAFE_OFFICE_MEETING_OFFLINE_ASR_CMD || '').trim();
  if (!cmd) return null;
  const timeoutSec = Math.max(1, Math.min(600, Number(env.SAFE_OFFICE_MEETING_OFFLINE_ASR_TIMEOUT_SEC) || 120));
  return createOfflineAsr({
    cmd,
    argsTemplate: String(env.SAFE_OFFICE_MEETING_OFFLINE_ASR_ARGS || '{input} {output}'),
    language: String(env.SAFE_OFFICE_MEETING_OFFLINE_ASR_LANGUAGE || 'zh'),
    timeoutMs: timeoutSec * 1000,
  });
}

module.exports = { createOfflineAsr, createOfflineAsrFromEnv, parseOfflineAsr, parseClockMs, splitArgs, SUPPORTED_EXT };
