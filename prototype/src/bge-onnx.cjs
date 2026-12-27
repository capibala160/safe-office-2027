'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ort = require('onnxruntime-web');
ort.env.wasm.numThreads = 1;

async function load() {
  const bytes = fs.readFileSync(path.join(__dirname, '../models/bge-small-zh-v1.5/model.onnx'));
  return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
}

/** @param {import('onnxruntime-web').InferenceSession} session @param {number[]} ids */
async function encode(session, ids) {
  const shape = [1, ids.length];
  const output = await session.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), shape),
    attention_mask: new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), shape),
    token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), shape),
  });
  const hidden = output.last_hidden_state;
  const cls = /** @type {Float32Array} */ (hidden.data).slice(0, hidden.dims[2]);
  const length = Math.hypot(...cls);
  if (!Number.isFinite(length) || !length || cls.length !== 512) throw new Error('BGE 输出无效');
  return cls.map(value => value / length);
}

module.exports = { load, encode };
