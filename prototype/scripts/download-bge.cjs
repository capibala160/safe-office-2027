'use strict';

// Run before docker compose build on a fresh checkout. Runtime inference is offline.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const directory = path.resolve(__dirname,'../models/bge-small-zh-v1.5');
const base = 'https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/7999e1d3359715c523056ef9478215996d62a620/';
const files = [
  ['tokenizer.json',base+'tokenizer.json','48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26'],
  ['tokenizer_config.json',base+'tokenizer_config.json','e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a'],
  ['model.onnx','https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/onnx/model.onnx',
    '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a'],
];

async function digest(file) {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch (error) {
    if (error.code!=='ENOENT') throw error;
  }
}

async function download() {
  await fs.mkdir(directory,{recursive:true});
  for (const [name,url,expected] of files) {
    const target = path.join(directory,name);
    if (await digest(target)!==expected) {
      const temp = target+'.'+randomUUID()+'.tmp';
      try {
        execFileSync('curl',['-fsSL','--retry','2','--max-time','300','-o',temp,url],{stdio:'inherit'});
        if (await digest(temp)!==expected) throw new Error(name+' SHA-256 校验失败');
        await fs.rename(temp,target);
      } finally {
        await fs.rm(temp,{force:true});
      }
    }
    console.log(name+' SHA-256 OK');
  }
}
void download();
