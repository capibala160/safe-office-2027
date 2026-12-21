'use strict';
// 会议室设备联动探针（v0.83，手动运行，需插好 WS63 并在 prototype/config.env 配置）：
//   node scripts/meeting-device-probe.cjs status
//   node scripts/meeting-device-probe.cjs light-on | light-off
//   node scripts/meeting-device-probe.cjs button:start | button:pause | button:resume | button:stop
// 配置：SAFE_OFFICE_MEETING_LIGHT_PORT / _LIGHT_DEVICE / _LIGHT_PIN（默认沿用 ACTUATOR_PORT/DEVICE，标签 ws63-A，IO13）
//       SAFE_OFFICE_MEETING_BUTTON_PORT / _BUTTON_DEVICE（默认 ws63-B）/ _BUTTON_TTL_SEC（默认 30）
// 说明：指示灯复用执行帧 0x21（HMAC）；实体按键复用确认固件（CHALLENGE → KEY2 短按批准/长按取消 → DECISION）。
const path = require('node:path');
const { loadConfigFile } = require('../src/load-config.cjs');
const { createMeetingDeviceFromEnv } = require('../src/meeting-device.cjs');

loadConfigFile(path.join(__dirname, '..', 'config.env'));

async function main() {
  const arg = String(process.argv[2] || 'status');
  const device = createMeetingDeviceFromEnv(process.env);
  try {
    if (arg === 'status') {
      console.log(JSON.stringify({ ok: true, device: device.describe() }, null, 2));
      return;
    }
    if (arg === 'light-on' || arg === 'light-off') {
      const result = await device.setLight(arg === 'light-on');
      console.log(JSON.stringify({ ok: !!result.ok, action: arg, result }, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const button = /^button:(start|pause|resume|stop)$/.exec(arg);
    if (button) {
      console.log('请在 WS63 确认端按 KEY2：短按=批准，长按=取消（等待最多 ' + (device.describe().button.ttlSec || 30) + ' 秒）…');
      const result = await device.pressButton(button[1]);
      console.log(JSON.stringify({ ok: !!result.approved, action: arg, result }, null, 2));
      if (!result.approved) process.exitCode = 1;
      return;
    }
    console.error('用法：node scripts/meeting-device-probe.cjs status | light-on | light-off | button:start|pause|resume|stop');
    process.exitCode = 2;
  } finally {
    await device.close();
  }
}

main().catch((error) => { console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; });
