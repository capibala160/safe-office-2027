'use strict';

// node eval/review-live.cjs [--resume] — only the built-in fictional samples are sent.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const baseline = require('./review-samples.cjs');
const samples = process.argv.includes('--expanded') ? baseline.concat(require('./review-holdout.cjs')) : baseline;
const { reviewPrompt, aggregate } = require('../src/review-jobs.cjs');
const { validate } = require('../src/review-opinions.cjs');
const { createLlmFromEnv, HttpLLM } = require('../src/llm.cjs');
const { review } = require('../public/office-review.js');
const { summarize } = require('./review.cjs');
const directory = path.resolve(__dirname,'../out/review-live-v2');
const sides = ['主模型','复核模型'];

function parseResult(text,raw) {
  const checked = validate(text,raw);
  if (checked.reply==='审查结果无法定位，请人工复核') return {error:'格式或原文定位无效',raw};
  const findings = JSON.parse(checked.reply).map(item=>({...item,start:text.indexOf(item.quote)}));
  return {findings,filtered:checked.filtered,raw};
}

async function evaluate(client,content,text) {
  try {
    const raw = String(await client.chat([{role:'user',content}])).slice(0,4000);
    return parseResult(text,raw);
  } catch (error) {
    return {error:error.message.match(/HTTP \d{3}/)?.[0] || error.name};
  }
}

async function combine(sample,results) {
  const roles = [sample.role];
  const local = await review(sample.text,roles,[]);
  const items = results.map((result,index)=>({
    model:sides[index],role:sample.role,chunk:0,state:'完成',findings:JSON.stringify(result.findings),
  }));
  const outcome = aggregate(sample.text,roles,[{text:sample.text,offset:0}],items,sides,local);
  return {...sample,primary:results[0].findings.some(item=>!item.advisory),secondary:results[1].findings.some(item=>!item.advisory),
    adjudicated:outcome.findings.length>0,results,outcome};
}

async function main() {
  require('../src/load-config.cjs').loadConfigFile(path.resolve(__dirname,'../config.env'));
  const names = [process.env.SAFE_OFFICE_LLM_MODEL,process.env.SAFE_OFFICE_REVIEW_MODEL];
  if (!names.every(Boolean) || names[0]===names[1]) throw new Error('请配置两个不同的模型');
  const clients = names.map(name=>createLlmFromEnv({...process.env,SAFE_OFFICE_LLM_MODEL:name}));
  if (!clients.every(client=>client instanceof HttpLLM)) throw new Error('缺少真实模型配置');
  const replay = process.argv.includes('--replay');
  const resume = replay || process.argv.includes('--resume');
  fs.mkdirSync(directory,{recursive:true});
  const jobs = samples.flatMap(sample=>clients.map((client,index)=>({sample,client,index})));
  const results = new Map(samples.map(sample=>[sample.id,[]]));
  let completed = 0;
  async function worker() {
    while (jobs.length) {
      const {sample,client,index} = jobs.shift();
      const content = reviewPrompt(sample.role,sample.text);
      const key = crypto.createHash('sha256').update(JSON.stringify([client.endpoint,names[index],content])).digest('hex');
      const file = path.join(directory,key+'.json');
      let result;
      if (resume && fs.existsSync(file)) {
        result=JSON.parse(fs.readFileSync(file,'utf8'));
        if (result.raw) result={time:result.time,history:result.history,...parseResult(sample.text,result.raw)};
      }
      if (!result || result.error) {
        if (replay) throw new Error('回放缺少有效回答：'+sample.id);
        const history=result?.history || [];
        for (let attempt=0;attempt<3;attempt++) {
          if (result?.error) history.push({error:result.error,time:result.time,raw:result.raw});
          result=await evaluate(client,content,sample.text);
          result.time = new Date().toISOString();
          result.history=history;
          fs.writeFileSync(file+'.tmp',JSON.stringify(result));
          fs.renameSync(file+'.tmp',file);
          if (result.error!=='HTTP 429' || attempt===2) break;
          await new Promise(resolve=>setTimeout(resolve,10000*2**attempt));
        }
      }
      results.get(sample.id)[index]=result;
      completed++;
      if (result.error || completed%60===0) console.log(completed,sample.id,names[index],result.error || 'OK');
      if (/^HTTP (401|403|402|400)$/.test(result.error)) jobs.length=0;
    }
  }
  await Promise.all(Array.from({length:3},worker));
  const rows = [];
  const failures = [];
  for (const sample of samples) {
    const pair = results.get(sample.id);
    if (sides.some((_,i)=>!pair[i]?.findings)) failures.push({...sample,results:pair});
    else rows.push(await combine(sample,pair));
  }
  const categories = Object.fromEntries([...new Set(samples.map(s=>s.category))].map(category=>
    [category,summarize(rows.filter(row=>row.category===category))]));
  const summary = {synthetic:true,names,planned:samples.length,valid:rows.length,failed:failures.length,
    overall:summarize(rows),categories,baseline:summarize(rows.filter(row=>!row.id.startsWith('H-'))),
    holdout:summarize(rows.filter(row=>row.id.startsWith('H-')))};
  for (const [file,data] of Object.entries({summary,rows,failures})) {
    fs.writeFileSync(path.join(directory,(replay?'replay-':'')+file+'.json'),JSON.stringify(data,null,2));
  }
  console.log(JSON.stringify(summary.overall));
  if (failures.length) process.exitCode=1;
}
void main();
