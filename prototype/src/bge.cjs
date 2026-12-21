'use strict';

const { Worker } = require('node:worker_threads');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const directory = path.join(__dirname,'../models/bge-small-zh-v1.5');
const hasModel = fs.existsSync(path.join(directory,'model.onnx'));

/** @param {string} text @param {string} key */
function procValue(text, key) {
  const line = text.split('\n').find(item => item.startsWith(key + ':'));
  if (!line) return null;
  const value = Number(line.slice(key.length + 1).trim().split(/\s+/)[0]);
  return Number.isFinite(value) ? value * 1024 : null;
}
// 低内存主机（如 2GB 云服务器）加载 ONNX 模型会被 OOM 杀死；内存 + swap 不足时安全降级为词语检索。
function availableMemory() {
  if (process.platform === 'linux') {
    try {
      const info = fs.readFileSync('/proc/meminfo', 'utf8');
      const memory = procValue(info, 'MemAvailable');
      const swap = procValue(info, 'SwapFree');
      if (memory !== null) return memory + (swap || 0);
    } catch { /* 读取失败时退回 os.freemem */ }
  }
  return os.freemem();
}
function enoughMemory() {
  const configured = Number(process.env.SAFE_OFFICE_BGE_MIN_FREE_MB ?? 1024);
  const required = (Number.isFinite(configured) && configured >= 0 ? configured : 1024) * 1024 * 1024;
  return !hasModel || availableMemory() >= required;
}
function available() { return hasModel && enoughMemory(); }
/** @type {import('node:worker_threads').Worker | undefined} */
let worker;
let queue = Promise.resolve();
let pending = 0;

/** @param {string|null} query @param {(string|Float32Array)[]} passages @returns {Promise<any[]>} */
function run(query,passages,embed=false) {
  if (!enoughMemory()) return Promise.reject(new Error('可用内存不足，跳过本地语义模型'));
  if (!worker) {
    worker = new Worker(require.resolve('./bge-worker.cjs'),{workerData:directory});
    worker.on('exit',()=>{ if (worker===thread) worker=undefined; });
  }
  const thread = worker;
  thread.ref();
  return new Promise((resolve,reject)=>{
    const timer = setTimeout(failed,30000);
    function cleanup() {
      clearTimeout(timer);
      thread.off('message',done);
      thread.off('error',failed);
      thread.off('exit',failed);
      thread.unref();
    }
    function failed() {
      cleanup();
      worker=undefined;
      void thread.terminate();
      reject(new Error('BGE 本地推理失败或超时'));
    }
    /** @param {any[]} scores */
    function done(scores) {
      cleanup();
      resolve(scores);
    }
    thread.once('message',done);
    thread.once('error',failed);
    thread.once('exit',failed);
    thread.postMessage({query,passages,embed});
  });
}

/** @param {string|null} query @param {(string|Float32Array)[]} passages */
async function score(query,passages) {
  if (!available()) throw new Error('BGE 本地模型不可用或可用内存不足');
  if (pending>=16 || pending>=4 && (query===null || query.length>416)) throw new Error('本地推理队列已满');
  pending++;
  const result = queue.then(()=>run(query,passages));
  queue = result.then(()=>{},()=>{});
  try { return await result; }
  finally { pending--; }
}
/** @param {string} query */
async function encodeQuery(query) {
  if (!available()) throw new Error('BGE 本地模型不可用或可用内存不足');
  // 交互式查询编码约 20ms/条：允许短时突发排队（最多 64 条），超过后才拒绝并降级为词语检索。
  if (pending>=64) throw new Error('本地推理队列已满');
  pending++;
  const result = queue.then(()=>run(query,[],true));
  queue = result.then(()=>{},()=>{});
  try { return await result; }
  finally { pending--; }
}
module.exports={ get available(){ return available(); }, hasModel, availableMemory, score, encodeQuery };
