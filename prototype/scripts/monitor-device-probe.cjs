'use strict';
// 监控声光报警器探针（v0.84，手动运行，需插好 WS63 并在 prototype/config.env 配置）：
//   node scripts/monitor-device-probe.cjs status
//   node scripts/monitor-device-probe.cjs alarm-on | alarm-off
// 配置：SAFE_OFFICE_MONITOR_ALARM_PORT / _ALARM_DEVICE / _ALARM_PIN（未设 PORT 沿用 SAFE_OFFICE_ACTUATOR_PORT/_DEVICE，默认标签 ws63-A，IO12）
// 说明：复用执行帧 0x21（HMAC）；未在真板验证监控报警场景。
const path = require('node:path');
const { loadConfigFile } = require('../src/load-config.cjs');
const { createMonitorDeviceFromEnv } = require('../src/monitor-device.cjs');

loadConfigFile(path.join(__dirname, '..', 'config.env'));

async function main() {
  const arg = String(process.argv[2] || 'status');
  const device = createMonitorDeviceFromEnv(process.env);
  try {
    if (arg === 'status') {
      console.log(JSON.stringify({ ok: true, device: device.describe() }, null, 2));
      return;
    }
    if (arg === 'alarm-on' || arg === 'alarm-off') {
      const result = await device.setAlarm(arg === 'alarm-on');
      console.log(JSON.stringify({ ok: !!result.ok, action: arg, result }, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    console.error('用法：node scripts/monitor-device-probe.cjs status | alarm-on | alarm-off');
    process.exitCode = 2;
  } finally {
    await device.close();
  }
}

main().catch((error) => { console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; });
