'use strict';
// 测试夹具：模拟本机 AI 检测命令（读取 {input}，写 JSON 到 {output}）。
const fs = require('node:fs');
const input = process.argv[2];
const output = process.argv[3];
if (!fs.existsSync(input) || fs.statSync(input).size === 0) process.exit(3);
fs.writeFileSync(output, JSON.stringify({
  detections: [
    { label: 'fire', confidence: 0.93, bbox: [0.1, 0.2, 0.3, 0.4], description: '检测到明火' },
    { label: 'smoke', confidence: 0.5, bbox: [0.2, 0.1, 0.2, 0.2], description: '低于阈值' },
    { type: 'blocked', score: 0.81, box: { x: 0.3, y: 0.4, w: 0.2, h: 0.1 }, description: '消防通道被占用' },
  ],
}));
