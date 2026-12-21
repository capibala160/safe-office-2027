'use strict';

// 监控声光报警器联动（v0.84）
//   复用已烧录的 WS63 执行帧（type 0x21，HMAC）：紧急/严重事件未闭环时开启，全部闭环/忽略后关闭。
//   默认 IO12 继电器（SAFE_OFFICE_MONITOR_ALARM_PIN=13 改 IO13 板载 LED）；未配置串口时只读说明不抛错。
//   环境变量：
//     SAFE_OFFICE_MONITOR_ALARM_PORT / _ALARM_DEVICE / _ALARM_PIN
//       （未设 ALARM_PORT 时沿用 SAFE_OFFICE_ACTUATOR_PORT / SAFE_OFFICE_ACTUATOR_DEVICE，默认标签 ws63-A）
//   边界：WS63 本身不含烟感/门磁等传感器；传感器/门禁数据通过 /api/monitor/ingest 令牌上报。
//         本模块串口调用在单测用注入执行器覆盖，未在真板验证监控报警场景。
const { createSerialActuator } = require('./device-actuator.cjs');
const { resolveDeviceKey } = require('./device-keys.cjs');

/**
 * @typedef {{ actuator: { actuate: (input: { device: string, op: string }) => Promise<any> }, device: string, port: string, pin: number }} AlarmBinding
 */

/** @param {{ alarm?: AlarmBinding | null, errors?: { alarm?: string } }} [bindings] */
function createMonitorDevice({ alarm = null, errors = {} } = {}) {
  const alarmError = errors.alarm || (alarm ? '' : '未配置声光报警器设备（SAFE_OFFICE_MONITOR_ALARM_PORT / SAFE_OFFICE_ACTUATOR_PORT）');

  function describe() {
    return {
      alarm: { configured: !!alarm, port: alarm?.port || '', device: alarm?.device || '', pin: alarm?.pin ?? null, error: alarm ? '' : alarmError },
    };
  }

  /** @param {boolean} on */
  async function setAlarm(on) {
    if (!alarm) return { ok: false, configured: false, on: !!on, error: alarmError };
    try {
      const result = await alarm.actuator.actuate({ device: alarm.device || '监控-声光报警器', op: on ? 'on' : 'off' });
      return { ok: true, configured: true, on: !!on, pin: result?.pin ?? alarm.pin, level: result?.level ?? (on ? 1 : 0), at: result?.at || new Date().toISOString() };
    } catch (error) {
      return { ok: false, configured: true, on: !!on, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function close() { /* 执行器每次动作开关串口，无长连接需要释放 */ }

  return { describe, setAlarm, close };
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ keyResolver?: (label: string) => Buffer, actuatorFactory?: (options: any) => AlarmBinding['actuator'] }} [deps]
 */
function createMonitorDeviceFromEnv(env = process.env, deps = {}) {
  /** @type {{ alarm?: string }} */
  const errors = {};
  /** @type {AlarmBinding | null} */
  let alarm = null;
  const port = String(env.SAFE_OFFICE_MONITOR_ALARM_PORT || env.SAFE_OFFICE_ACTUATOR_PORT || '').trim();
  const device = String(env.SAFE_OFFICE_MONITOR_ALARM_DEVICE || env.SAFE_OFFICE_ACTUATOR_DEVICE || env.SAFE_OFFICE_DEVICE || 'ws63-A').trim() || 'ws63-A';
  const pin = Number(env.SAFE_OFFICE_MONITOR_ALARM_PIN || '12') === 13 ? 13 : 12;
  if (port) {
    try {
      const key = typeof deps.keyResolver === 'function'
        ? deps.keyResolver(device)
        : resolveDeviceKey({
          label: device,
          production: String(env.SAFE_OFFICE_PRODUCTION || '') === '1',
          envKey: String(env.SAFE_OFFICE_SFC1_KEY || ''),
        }).key;
      /** @param {string} _device @param {string} op */
      const map = (_device, op) => (op === 'on' || op === 'start' ? { pin, level: 1 } : (op === 'off' || op === 'stop' ? { pin, level: 0 } : null));
      const factory = deps.actuatorFactory || ((options) => createSerialActuator(options));
      alarm = { actuator: factory({ portPath: port, key, map, relayPin: pin }), device, port, pin };
    } catch (error) {
      errors.alarm = '声光报警器设备配置失败：' + (error instanceof Error ? error.message : String(error));
    }
  }
  return createMonitorDevice({ alarm, errors });
}

module.exports = { createMonitorDevice, createMonitorDeviceFromEnv };
