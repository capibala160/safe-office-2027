'use strict';

// 会议室设备联动（v0.83）
//   录制指示灯：录制开始/继续 → 亮；暂停/结束/放弃/结束会议 → 灭。复用已烧录的 WS63 执行帧（type 0x21，HMAC），
//   默认 IO13 板载 LED（SAFE_OFFICE_MEETING_LIGHT_PIN=12 可改用 IO12 继电器，需自行接指示灯）。
//   实体录制按钮：复用已烧录的 WS63 确认固件（CHALLENGE → OLED 显示 REC START/PAUSE/RESUME/STOP → KEY2 短按批准/长按取消 → DECISION）。
//   WS63 没有麦克风，音频采集仍在电脑浏览器；板端按键作为录制控制/二次确认。
//   环境变量：
//     SAFE_OFFICE_MEETING_LIGHT_PORT / SAFE_OFFICE_MEETING_LIGHT_DEVICE / SAFE_OFFICE_MEETING_LIGHT_PIN
//       （未设 LIGHT_PORT 时沿用 SAFE_OFFICE_ACTUATOR_PORT / SAFE_OFFICE_ACTUATOR_DEVICE，默认标签 ws63-A）
//     SAFE_OFFICE_MEETING_BUTTON_PORT / SAFE_OFFICE_MEETING_BUTTON_DEVICE（默认 ws63-B）/ SAFE_OFFICE_MEETING_BUTTON_TTL_SEC（默认 30）
//   边界：本机未插 WS63 时配置后调用会返回串口打开失败（不阻断会议与录制，失败写入事件与审计）；
//         板端帧协议已真机验证，本模块的串口调用用注入端口在单测覆盖。
const crypto = require('node:crypto');
const { createSerialActuator } = require('./device-actuator.cjs');
const { resolveDeviceKey } = require('./device-keys.cjs');
const { createSerialNearfieldFactory } = require('./serial-nearfield.cjs');
const { createBoardHumanConfirm, toAscii } = require('./board-human-confirm.cjs');

/** @type {Record<string, string>} */
const BUTTON_SUMMARIES = { start: 'REC START', pause: 'REC PAUSE', resume: 'REC RESUME', stop: 'REC STOP' };

/**
 * @typedef {{ actuator: { actuate: (input: { device: string, op: string }) => Promise<any> }, device: string, port: string, pin: number }} LightBinding
 * @typedef {{ confirm: (input: { operation: any }) => Promise<{ approved: boolean, method?: string, proof?: any }>, device: string, port: string, ttlSec: number, transportFactory?: { close?: () => Promise<void> | void } }} ButtonBinding
 */

/**
 * @param {{ light?: LightBinding | null, button?: ButtonBinding | null, errors?: { light?: string, button?: string } }} [bindings]
 */
function createMeetingDevice({ light = null, button = null, errors = {} } = {}) {
  const lightError = errors.light || (light ? '' : '未配置录制指示灯设备（SAFE_OFFICE_MEETING_LIGHT_PORT / SAFE_OFFICE_ACTUATOR_PORT）');
  const buttonError = errors.button || (button ? '' : '未配置 WS63 实体按键（SAFE_OFFICE_MEETING_BUTTON_PORT）');

  function describe() {
    return {
      light: { configured: !!light, port: light?.port || '', device: light?.device || '', pin: light?.pin ?? null, error: light ? '' : lightError },
      button: { configured: !!button, port: button?.port || '', device: button?.device || '', ttlSec: button?.ttlSec || 0, error: button ? '' : buttonError },
    };
  }

  /** @param {boolean} on */
  async function setLight(on) {
    if (!light) return { ok: false, configured: false, on: !!on, error: lightError };
    try {
      const result = await light.actuator.actuate({ device: light.device || '会议室-录制指示灯', op: on ? 'on' : 'off' });
      return { ok: true, configured: true, on: !!on, pin: result?.pin ?? light.pin, level: result?.level ?? (on ? 1 : 0), at: result?.at || new Date().toISOString() };
    } catch (error) {
      return { ok: false, configured: true, on: !!on, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** @param {string} purpose */
  async function pressButton(purpose) {
    const summary = BUTTON_SUMMARIES[String(purpose || '')];
    if (!summary) throw new TypeError('实体按键用途无效（start / pause / resume / stop）');
    if (!button) return { approved: false, configured: false, summary, purpose, method: buttonError };
    const contentHash = crypto.createHash('sha256').update(summary + '\n' + purpose).digest('hex');
    try {
      const result = await button.confirm({
        operation: { action: 'deviceControl', contentHash, args: { summary } },
      });
      return {
        approved: !!result?.approved, configured: true, summary, purpose,
        method: String(result?.method || (result?.approved ? 'WS63 真板（SFC1）' : '')),
        proof: result?.proof || null,
      };
    } catch (error) {
      return { approved: false, configured: true, summary, purpose, method: '实体按键调用失败：' + (error instanceof Error ? error.message : String(error)) };
    }
  }

  async function close() {
    try { if (button?.transportFactory?.close) await button.transportFactory.close(); } catch { /* ignore */ }
  }

  return { describe, setLight, pressButton, close };
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   keyResolver?: (label: string) => Buffer,
 *   actuatorFactory?: (options: any) => LightBinding['actuator'],
 *   transportFactoryBuilder?: (port: string) => { close?: () => Promise<void> | void }
 * }} [deps]
 */
function createMeetingDeviceFromEnv(env = process.env, deps = {}) {
  /** @type {{ light?: string, button?: string }} */
  const errors = {};
  /** @param {string} label */
  const keyFor = (label) => {
    if (typeof deps.keyResolver === 'function') return deps.keyResolver(label);
    const resolved = resolveDeviceKey({
      label, production: String(env.SAFE_OFFICE_PRODUCTION || '') === '1',
      envKey: String(env.SAFE_OFFICE_SFC1_KEY || ''),
    });
    return resolved.key;
  };
  /** @type {LightBinding | null} */
  let light = null;
  const lightPort = String(env.SAFE_OFFICE_MEETING_LIGHT_PORT || env.SAFE_OFFICE_ACTUATOR_PORT || '').trim();
  const lightDevice = String(env.SAFE_OFFICE_MEETING_LIGHT_DEVICE || env.SAFE_OFFICE_ACTUATOR_DEVICE || env.SAFE_OFFICE_DEVICE || 'ws63-A').trim() || 'ws63-A';
  const pinRaw = Number(env.SAFE_OFFICE_MEETING_LIGHT_PIN || '13');
  const lightPin = pinRaw === 12 ? 12 : 13;
  if (lightPort) {
    try {
      const key = keyFor(lightDevice);
      /** @param {string} _device @param {string} op */
      const map = (_device, op) => (op === 'on' || op === 'start' ? { pin: lightPin, level: 1 } : (op === 'off' || op === 'stop' ? { pin: lightPin, level: 0 } : null));
      const factory = deps.actuatorFactory || ((options) => createSerialActuator(options));
      light = { actuator: factory({ portPath: lightPort, key, map, relayPin: null }), device: lightDevice, port: lightPort, pin: lightPin };
    } catch (error) {
      errors.light = '录制指示灯设备配置失败：' + (error instanceof Error ? error.message : String(error));
    }
  }
  /** @type {ButtonBinding | null} */
  let button = null;
  const buttonPort = String(env.SAFE_OFFICE_MEETING_BUTTON_PORT || '').trim();
  const buttonDevice = String(env.SAFE_OFFICE_MEETING_BUTTON_DEVICE || 'ws63-B').trim() || 'ws63-B';
  const ttlSec = Math.max(5, Math.min(120, Number(env.SAFE_OFFICE_MEETING_BUTTON_TTL_SEC) || 30));
  if (buttonPort) {
    try {
      const key = keyFor(buttonDevice);
      const builtTransport = deps.transportFactoryBuilder
        ? deps.transportFactoryBuilder(buttonPort)
        : createSerialNearfieldFactory({ portPath: buttonPort, timeoutMs: (ttlSec + 5) * 1000, logger: (line) => console.log(`[meeting-device] ${line}`) });
      // createBoardHumanConfirm 要求 transportFactory 是可调用函数；注入对象时包装为函数并保留 close
      const transportFactory = typeof builtTransport === 'function'
        ? builtTransport
        : Object.assign(async () => builtTransport, { close: builtTransport && typeof builtTransport.close === 'function' ? builtTransport.close.bind(builtTransport) : async () => {} });
      /** @param {any} operation */
      const summaryOf = (operation) => toAscii(operation?.args?.summary || 'MEETING REC');
      const confirm = createBoardHumanConfirm({
        transportFactory: /** @type {any} */ (transportFactory), key, deviceId: buttonDevice, ttlSec, summaryOf,
      });
      button = { confirm, device: buttonDevice, port: buttonPort, ttlSec, transportFactory: /** @type {any} */ (transportFactory) };
    } catch (error) {
      errors.button = '实体按键设备配置失败：' + (error instanceof Error ? error.message : String(error));
    }
  }
  return createMeetingDevice({ light, button, errors });
}

module.exports = { createMeetingDevice, createMeetingDeviceFromEnv, BUTTON_SUMMARIES };
