'use strict';

// node eval/review.cjs [labels.json]
// Each labeled result has boolean expected, primary, secondary and adjudicated fields.
const { review } = require('../public/office-review.js');
const fs = require('node:fs');

function metrics(rows,field) {
  let tp=0, tn=0, fp=0, fn=0;
  for(const row of rows) {
    if(typeof row.expected!=='boolean' || typeof row[field]!=='boolean') {
      throw new Error('缺少布尔标注 expected 或 '+field);
    }
    if(row.expected) {
      if(row[field]) tp++;
      else fn++;
    } else if(row[field]) fp++;
    else tn++;
  }
  return {count:rows.length,tp,tn,fp,fn,accuracy:rows.length?(tp+tn)/rows.length:null,
    falsePositiveRate:tn+fp?fp/(tn+fp):null,falseNegativeRate:tp+fn?fn/(tp+fn):null,
    recall:tp+fn?tp/(tp+fn):null};
}

function summarize(rows) {
  const disagreements=rows.filter(row=>row.primary!==row.secondary);
  return {primary:metrics(rows,'primary'),secondary:metrics(rows,'secondary'),
    adjudicated:metrics(rows,'adjudicated'),disputes:metrics(disagreements,'adjudicated')};
}

async function main() {
  const path=process.argv[2];
  if(path) {
    const rows=JSON.parse(fs.readFileSync(path,'utf8'));
    if(!Array.isArray(rows) || !rows.length) throw new Error('需要非空标注数组');
    return summarize(rows);
  }
  const rows=[];
  for(let i=1;i<=200;i++) {
    const total=i*3;
    for(const [text,expected] of [
      [i+'元 + '+i*2+'元 = '+total+'元',false],
      [i+'元 + '+i*2+'元 = '+(total+1)+'元',true],
      ['已支付'+i+'元',true],['是否已支付'+i+'元',false],
      ['合同已生效',true],['合同已生效后方可支付',false],
      ['审批通过',true],['若审批通过则执行',false],
    ]) {
      const findings=await review('项目'+i+'：'+text+'。',['财务','法务','合规'],[]);
      rows.push({expected,flagged:findings.some(item=>['严重','高','中','待核实'].includes(item.risk))});
    }
  }
  return {syntheticLocalRules:metrics(rows,'flagged')};
}

if (require.main===module) main().then(result=>console.log(JSON.stringify(result,null,2)));
module.exports={summarize};
