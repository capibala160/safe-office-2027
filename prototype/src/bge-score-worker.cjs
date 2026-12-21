'use strict';

// 并行打分线程（由 bge-index.cjs 的线程池按需创建）：
// 读取共享的向量快照（SharedArrayBuffer），对分配的行区间计算标题/正文与查询向量的最佳点积。
// 消息按序处理：{ kind: 'buffer', sab } 更新向量视图；{ kind: 'score', slots, queries, start, end } 返回分数。

const { parentPort } = require('node:worker_threads');

/** @type {Float32Array | null} */
let flat = null;

/** @param {number} slot @param {Float32Array[]} queries */
function bestDot(slot, queries) {
  if (!flat) return 0;
  const base = slot * 512;
  let best = 0;
  for (let q = 0; q < queries.length; q++) {
    const query = queries[q];
    let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
    for (let i = 0; i < 512; i += 4) {
      a0 += flat[base + i] * query[i];
      a1 += flat[base + i + 1] * query[i + 1];
      a2 += flat[base + i + 2] * query[i + 2];
      a3 += flat[base + i + 3] * query[i + 3];
    }
    const dot = (a0 + a1) + (a2 + a3);
    if (dot > best) best = dot;
  }
  return best;
}

parentPort?.on('message', (message) => {
  if (message.kind === 'buffer') {
    flat = new Float32Array(message.sab);
    return;
  }
  if (message.kind !== 'score') return;
  const { slots, queries, start, end } = message;
  const scores = new Float64Array((end - start) * 2);
  let lastTitleSlot = -1;
  let lastTitleScore = 0;
  for (let row = start; row < end; row++) {
    const titleSlot = slots[row * 2];
    if (titleSlot >= 0) {
      if (titleSlot === lastTitleSlot) scores[(row - start) * 2] = lastTitleScore;
      else {
        lastTitleSlot = titleSlot;
        lastTitleScore = bestDot(titleSlot, queries);
        scores[(row - start) * 2] = lastTitleScore;
      }
    } else lastTitleSlot = -1;
    const quoteSlot = slots[row * 2 + 1];
    if (quoteSlot >= 0) scores[(row - start) * 2 + 1] = bestDot(quoteSlot, queries);
  }
  parentPort?.postMessage({ kind: 'scores', scores }, [scores.buffer]);
});
