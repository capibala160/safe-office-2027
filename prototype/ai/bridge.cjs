'use strict';

const readline = require('node:readline');
const onnx = require('../src/bge-onnx.cjs');

async function serve() {
  const session = await onnx.load();
  const input = readline.createInterface({ input: process.stdin });
  for await (const line of input) {
    const vector = await onnx.encode(session, JSON.parse(line));
    process.stdout.write(JSON.stringify(Array.from(vector)) + '\n');
  }
  await session.release();
}

void serve();
