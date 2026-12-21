'use strict';
// 监控 AI 检测探针（v0.84，手动运行，不进 CI）：
//   node scripts/monitor-detect-probe.cjs <抓拍图片路径>
// 读取 prototype/config.env 配置的检测服务（SAFE_OFFICE_MONITOR_DETECTOR_URL 或 _CMD），
// 对指定图片执行一次检测并输出归一化结果（不写业务数据目录，不打印密钥）。
const fs = require('node:fs');
const path = require('node:path');
const { loadConfigFile } = require('../src/load-config.cjs');
const { createDetectorFromEnv, describeDetector } = require('../src/monitor-detector.cjs');

loadConfigFile(path.join(__dirname, '..', 'config.env'));

async function main() {
  const detector = createDetectorFromEnv(process.env);
  const info = describeDetector(detector);
  const file = process.argv[2] || '';
  if (!detector) {
    console.log(JSON.stringify({ ok: false, skipped: true, reason: '未配置检测服务（SAFE_OFFICE_MONITOR_DETECTOR_URL / SAFE_OFFICE_MONITOR_DETECTOR_CMD）', detector: info }));
    process.exitCode = 2;
    return;
  }
  if (!file || !fs.existsSync(file)) {
    console.log(JSON.stringify({ ok: false, reason: '用法：node scripts/monitor-detect-probe.cjs <图片路径>', detector: info }));
    process.exitCode = 2;
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  const started = Date.now();
  try {
    const result = await Promise.resolve().then(() => detector.analyze({ cameraId: 'probe', buffer: fs.readFileSync(file), mime }));
    console.log(JSON.stringify({ ok: true, elapsedMs: Date.now() - started, detector: info, detections: result.detections }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), detector: info }));
    process.exitCode = 1;
  }
}

main();
