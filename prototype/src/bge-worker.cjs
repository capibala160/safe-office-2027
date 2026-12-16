'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ort = require('onnxruntime-web');
const { Tokenizer } = require('@huggingface/tokenizers');

ort.env.wasm.numThreads = 1;
const tokenizer = new Tokenizer(require('../models/bge-small-zh-v1.5/tokenizer.json'),
  require('../models/bge-small-zh-v1.5/tokenizer_config.json'));
const cache = new Map();

async function encode(session,text) {
  const key = crypto.createHash('sha256').update(text).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const { ids } = tokenizer.encode(text);
  if (ids.length > 512) ids.splice(511,ids.length-512);
  const shape = [1,ids.length];
  const output = await session.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids,BigInt),shape),
    attention_mask: new ort.Tensor('int64',new BigInt64Array(ids.length).fill(1n),shape),
    token_type_ids: new ort.Tensor('int64',new BigInt64Array(ids.length),shape),
  });
  // BGE v1.5 uses the normalized CLS token.
  const hidden = output.last_hidden_state;
  const cls = hidden.data.slice(0,hidden.dims[2]);
  const length = Math.hypot(...cls);
  if (!Number.isFinite(length) || !length || cls.length!==512) throw new Error('BGE 输出无效');
  const vector = cls.map(value=>value/length);
  if (cache.size>=8192) cache.delete(cache.keys().next().value);
  cache.set(key,vector);
  return vector;
}

async function queryVectors(session,query) {
  const queries = [];
  for (let start=0;start<query.length;start+=384) {
    const part = query.slice(start,start+416).trim();
    if (part) queries.push(await encode(session,'为这个句子生成表示以用于检索相关文章：'+part));
    if (start+416>=query.length) break;
  }
  return queries;
}

async function rank(session,query,passages) {
  const queries = await queryVectors(session,query);
  const scores = [];
  for (const passage of passages) {
    const vector = typeof passage==='string' ? await encode(session,passage) : passage;
    let best = 0;
    for (const q of queries) {
      let dot = 0;
      for (let i=0;i<vector.length;i++) dot+=vector[i]*q[i];
      best = Math.max(dot,best);
    }
    scores.push(best);
  }
  return scores;
}

async function start() {
  const bytes = fs.readFileSync(path.join(workerData,'model.onnx'));
  const session = await ort.InferenceSession.create(bytes,{executionProviders:['wasm']});
  parentPort.on('message',async ({query,passages,embed})=>{
    if (embed) {
      parentPort.postMessage(await queryVectors(session,query));
    } else if (query===null) {
      const vectors = [];
      for (const text of passages) vectors.push(await encode(session,text));
      parentPort.postMessage(vectors);
    } else {
      parentPort.postMessage(await rank(session,query,passages));
    }
  });
}
void start();
