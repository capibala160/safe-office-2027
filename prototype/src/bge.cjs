'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs');
const directory = path.join(__dirname,'../models/bge-small-zh-v1.5');
const available = fs.existsSync(path.join(directory,'model.onnx'));
/** @type {import('node:worker_threads').Worker | undefined} */
let worker;
let queue = Promise.resolve();
let pending = 0;

/** @param {string} query @param {string[]} passages @returns {Promise<number[]>} */
function run(query,passages) {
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
    /** @param {number[]} scores */
    function done(scores) {
      cleanup();
      resolve(scores);
    }
    thread.once('message',done);
    thread.once('error',failed);
    thread.once('exit',failed);
    thread.postMessage({query,passages});
  });
}

/** @param {string} query @param {string[]} passages */
async function score(query,passages) {
  if (pending>=4) throw new Error('本地推理队列已满');
  pending++;
  const result = queue.then(()=>run(query,passages));
  queue = result.then(()=>{},()=>{});
  try { return await result; }
  finally { pending--; }
}
module.exports={available,score};
