'use strict';

const { parentPort } = require('node:worker_threads');
const crypto = require('node:crypto');
const onnx = require('./bge-onnx.cjs');
const { Tokenizer } = require('@huggingface/tokenizers');

const tokenizer = new Tokenizer(require('../models/bge-small-zh-v1.5/tokenizer.json'),
  require('../models/bge-small-zh-v1.5/tokenizer_config.json'));
const cache = new Map();
const endpoint = process.env.SAFE_OFFICE_BGE_URL?.trim().replace(/\/$/, '');
const retryDelay = Number(process.env.SAFE_OFFICE_BGE_RETRY_MS) > 0 ? Number(process.env.SAFE_OFFICE_BGE_RETRY_MS) : 30000;
const modelDigest = '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a';
let retryAt = 0;
let session;

async function remoteVector(ids) {
  const response = await fetch(endpoint + '/v1/embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('FastAPI 推理不可用');
  const { digest, vector } = await response.json();
  if (digest !== modelDigest || !Array.isArray(vector) || vector.length !== 512 ||
      !vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector) - 1) > 0.0001) {
    throw new Error('FastAPI 返回的模型或向量不匹配');
  }
  return Float32Array.from(vector);
}

async function infer(ids) {
  if (endpoint && Date.now() >= retryAt) {
    try {
      const result = await remoteVector(ids);
      if (session) {
        await session.release();
        session = undefined;
      }
      return result;
    } catch {
      retryAt = Date.now() + retryDelay;
      console.warn(`FastAPI 向量服务不可用，已切换到本地 BGE，${Math.round(retryDelay / 1000)} 秒后重试`);
    }
  }
  if (!session) session = await onnx.load();
  return onnx.encode(session, ids);
}

async function encode(text) {
  const key = crypto.createHash('sha256').update(text).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const { ids } = tokenizer.encode(text);
  if (ids.length > 512) ids.splice(511,ids.length-512);
  const vector = await infer(ids);
  if (cache.size>=8192) cache.delete(cache.keys().next().value);
  cache.set(key,vector);
  return vector;
}

async function queryVectors(query) {
  const queries = [];
  for (let start=0;start<query.length;start+=384) {
    const part = query.slice(start,start+416).trim();
    if (part) queries.push(await encode('为这个句子生成表示以用于检索相关文章：'+part));
    if (start+416>=query.length) break;
  }
  return queries;
}

async function rank(query,passages) {
  const queries = await queryVectors(query);
  const scores = [];
  for (const passage of passages) {
    const vector = typeof passage==='string' ? await encode(passage) : passage;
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

parentPort.on('message',async ({query,passages,embed})=>{
  if (embed) {
    parentPort.postMessage(await queryVectors(query));
  } else if (query===null) {
    const vectors = [];
    for (const text of passages) vectors.push(await encode(text));
    parentPort.postMessage(vectors);
  } else {
    parentPort.postMessage(await rank(query,passages));
  }
});
