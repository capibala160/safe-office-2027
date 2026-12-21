'use strict';
// 测试夹具：模拟本机离线 ASR 命令（读取 {input}，写 JSON 到 {output}）。
const fs = require('node:fs');
const input = process.argv[2];
const output = process.argv[3];
if (!fs.existsSync(input) || fs.statSync(input).size === 0) process.exit(3);
fs.writeFileSync(output, JSON.stringify({
  segments: [
    { start: 1.5, end: 3.5, text: '张伟：会议决定采购预算调整为80万元。' },
    { start: 4, end: 6, text: '李娜：由李娜负责在12月30日前提交付款申请。' },
    { startMs: 7000, endMs: 8500, speaker: '王芳', text: '法务补充意见：需补充协议。' },
  ],
}));
