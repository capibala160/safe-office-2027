'use strict';
// ============================================================
// Jev 判断客户端（TypeSafe System One，走 wegoo「Jev Lite」通道）
//   纯判断、不生成文本：noul（是/否概率）/ choice（选项+概率）/ score（分档打分）
//   与 llm.cjs 一样可插拔：
//     - 端点/密钥/模型只从环境变量读，绝不写入代码或入库
//       SAFE_OFFICE_JEV_ENDPOINT / SAFE_OFFICE_JEV_KEY / SAFE_OFFICE_JEV_MODEL
//     - 未配置时 enabled=false，judge() 直接拒绝；调用方降级回规则层（不改变现有行为）
//   ⚠️ 请求体按 UTF-8 JSON 发送（Node fetch 默认 UTF-8）；
//      Windows 命令行 curl 内联中文会按 GBK 发出被服务端拒绝，联调时用 --data-binary @utf8文件。
// ============================================================

const DEFAULT_MODEL = 'jev-latest';
const DEFAULT_TIMEOUT_MS = 20000;

/** @typedef {{ type: 'noul', instructions: string | object | any[], criteria?: { true?: string | object | any[], false?: string | object | any[] } }} NoulQuestion */
/** @typedef {{ type: 'choice', instructions: string | object | any[], criteria: Record<string, string | object | any[] | null> }} ChoiceQuestion */
/** @typedef {{ type: 'score', instructions: string | object | any[], criteria: Array<string | object | any[]> }} ScoreQuestion */
/** @typedef {NoulQuestion | ChoiceQuestion | ScoreQuestion} JevQuestion */

/** @typedef {{ type: string, noul?: number, choice?: string, score?: number, confidence?: number, probabilities?: Record<string, number>, legend?: Record<string, string> }} JevAnswer */
/** @typedef {{ model: string, answers: Record<string, JevAnswer>, usage: { input_tokens?: number, output_tokens?: number }, id: string }} JevResponse */

class JevError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, requestId?: string, code?: string }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'JevError';
    this.status = options.status ?? 0;
    this.requestId = options.requestId ?? '';
    this.code = options.code ?? '';
  }
}

// 基础地址（https://host 或 https://host/v1）自动补 /v1/systemone；已是完整路径则原样使用
/** @param {string} endpoint @returns {string} */
function normalizeEndpoint(endpoint) {
  const base = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/v1\/systemone$/.test(base)) return base;
  if (/\/v1$/.test(base)) return `${base}/systemone`;
  return `${base}/v1/systemone`;
}

// 中转平台的错误信息末尾带 "(request id: req_xxx)"，提出来方便对账
/** @param {string} text @returns {string} */
function extractRequestId(text) {
  const m = /request id:\s*([A-Za-z0-9_-]+)/i.exec(String(text || ''));
  return m ? m[1] : '';
}

class JevClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.endpoint] 完整地址或基础地址（SAFE_OFFICE_JEV_ENDPOINT）
   * @param {string} [options.key] 密钥（SAFE_OFFICE_JEV_KEY）
   * @param {string} [options.model] 默认 jev-latest
   * @param {number} [options.timeoutMs]
   * @param {typeof fetch} [options.fetch]
   */
  constructor(options = {}) {
    this.endpoint = normalizeEndpoint(options.endpoint ?? process.env.SAFE_OFFICE_JEV_ENDPOINT ?? '');
    this.key = String(options.key ?? process.env.SAFE_OFFICE_JEV_KEY ?? '').trim();
    this.model = String(options.model ?? process.env.SAFE_OFFICE_JEV_MODEL ?? '').trim() || DEFAULT_MODEL;
    const timeout = Number(options.timeoutMs ?? process.env.SAFE_OFFICE_JEV_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.deployment = this.endpoint && this.key ? 'jev' : 'disabled';
  }

  /** @returns {boolean} */
  get enabled() {
    return Boolean(this.endpoint && this.key && typeof this.fetchImpl === 'function');
  }

  /**
   * 一次提交 state + 多问；返回逐问结论与概率，不生成任何文本。
   * @param {string | object | any[]} state 待判断的原文/结构化状态
   * @param {Record<string, JevQuestion>} questions 问法（键名由调用方定，响应按同键返回）
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<JevResponse>}
   */
  async judge(state, questions, options = {}) {
    if (!this.enabled) {
      throw new JevError('Jev 未配置（SAFE_OFFICE_JEV_ENDPOINT / SAFE_OFFICE_JEV_KEY）', { code: 'disabled' });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    let res;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.key}`,
        },
        // JSON.stringify 输出 UTF-8 JSON；中文原样保留（不转义、不按本机编码转换）
        body: JSON.stringify({ model: this.model, state, questions }),
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      throw new JevError(
        aborted ? `Jev 请求超时（>${this.timeoutMs}ms）` : `Jev 请求失败：${err instanceof Error ? err.message : String(err)}`,
        { code: aborted ? 'timeout' : 'network' }
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new JevError(`Jev 响应不是 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`, {
        status: res.status,
        code: 'bad_response',
      });
    }

    if (!res.ok || data.error) {
      const detail = data?.error?.message || data?.message || `HTTP ${res.status}`;
      throw new JevError(`Jev 判断被拒绝：${detail}`, {
        status: res.status,
        requestId: extractRequestId(detail) || extractRequestId(text),
        code: data?.error?.code || 'rejected',
      });
    }

    return {
      model: String(data.model || this.model),
      answers: data.answers && typeof data.answers === 'object' ? data.answers : {},
      usage: data.usage && typeof data.usage === 'object' ? data.usage : {},
      id: String(data.id || extractRequestId(text)),
    };
  }
}

/** @returns {JevClient} */
function createJevFromEnv() {
  return new JevClient();
}

module.exports = { JevClient, JevError, createJevFromEnv, normalizeEndpoint, DEFAULT_MODEL };
