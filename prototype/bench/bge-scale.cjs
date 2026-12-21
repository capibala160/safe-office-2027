#!/usr/bin/env node
'use strict';

// BGE 制度检索规模基准：node bench/bge-scale.cjs [--sizes=50,100,200,500]
// 使用合成制度语料与真实本地 BGE worker，走 /api/writing/center 检索接口；结果写入 out/bench/bge-scale-<时间>.json

const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('../server.cjs');

const sizesArg = process.argv.find(arg => arg.startsWith('--sizes='));
const sizes = (sizesArg ? sizesArg.slice(8) : '50,100,200,500').split(',').map(Number).filter(Number.isFinite);
const queries = [
  ['出差住宿限额', 'T1'], ['工资发放', 'T2'], ['请假申请期限', 'T3'], ['采购招标金额', 'T4'], ['保密义务期限', 'T5'],
  ['合同盖章审批', 'T6'], ['发票丢失报销', 'T7'], ['培训费用承担', 'T8'], ['办公电脑报废', 'T9'], ['会议室预订冲突', 'T10'],
];
const targets = [
  ['T1', '差旅费用管理办法', '员工出差住宿费限额为每天五百元，交通费按实报销，须附出差审批单与发票。'],
  ['T2', '薪酬制度', '员工工资于每月十五日通过银行转账发放，绩效奖金按季度核算。'],
  ['T3', '考勤与请假管理办法', '事假须提前三天提交申请，病假须附医院证明，年假按工龄计算。'],
  ['T4', '采购管理办法', '单项采购金额超过五万元须公开招标，两万元以上须进行三家比价。'],
  ['T5', '保密管理制度', '涉密人员离职后保密义务仍持续三年，违反者承担赔偿责任。'],
  ['T6', '合同审批管理办法', '合同签署前须经法务审核并由总经理批准，方可加盖公章。'],
  ['T7', '费用报销管理办法', '发票遗失须提供情况说明及复印件，经财务负责人审批后可报销。'],
  ['T8', '培训管理办法', '公司组织的岗位培训费用由公司承担，个人申请的外部培训需服务满一年。'],
  ['T9', '固定资产管理办法', '办公电脑使用满五年可申请报废，须经信息部门检测与资产管理员登记。'],
  ['T10', '会议室管理制度', '会议室须提前一天预订，冲突时按申请时间优先，重要会议可协调调整。'],
];
const fillerTopics = [
  ['档案借阅', '档案借阅须填写申请单，经档案管理员登记后可在阅览室查阅。'],
  ['公务用车', '公务用车须提前在平台申请，驾驶员按派车单出车并登记里程。'],
  ['职工食堂', '职工食堂每日供应三餐，就餐人员须刷卡并按序取餐。'],
  ['消防安全', '消防通道须保持畅通，灭火器每月巡检一次并记录压力表读数。'],
  ['绿化保洁', '公共区域每日清扫两次，绿植每周浇水并修剪枯枝。'],
  ['机房巡检', '机房每日巡查温湿度与设备指示灯，异常时登记工单。'],
  ['访客登记', '访客须在前台出示证件登记，领取临时访客证并由接待人陪同。'],
  ['垃圾清运', '生活垃圾与可回收物分类投放，清运车辆每日定时收运。'],
  ['电梯维保', '电梯每十五日进行一次维保，年检合格标志须张贴在轿厢内。'],
  ['停车场管理', '内部车辆凭通行证停放，外来车辆按访客登记并限时停留。'],
  ['快递收发', '快递统一送至收发室，收件人凭工牌签收并当日领取。'],
  ['空调使用', '空调温度夏季不低于二十六度，下班前关闭电源与门窗。'],
  ['灭鼠消杀', '每季度的虫害消杀提前公告，食品区域须做好遮盖。'],
  ['钥匙借用', '钥匙借用须登记用途与归还时间，交接班时清点数量。'],
  ['净水饮水', '饮水机滤芯每半年更换，更换记录由后勤人员签字确认。'],
  ['照明节能', '公共走廊采用感应照明，非工作时段关闭无人区域照明。'],
];

function buildCorpus(size) {
  const docs = targets.map(([id, title, body]) => ({ id, title, body, level: '公开' }));
  const departments = ['综合部', '财务部', '人事部', '市场部', '研发部', '行政部'];
  let n = 0;
  while (docs.length < size) {
    const [topic, sentence] = fillerTopics[n % fillerTopics.length];
    const department = departments[n % departments.length];
    const id = 'F' + n;
    docs.push({ id, title: department + topic + '细则' + (Math.floor(n / fillerTopics.length) + 1),
      body: department + '第' + (n + 1) + '号规定：' + sentence, level: '公开' });
    n++;
  }
  // 固定种子洗牌，目标文档均匀分布
  let seed = 20261216;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = docs.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [docs[i], docs[j]] = [docs[j], docs[i]];
  }
  return docs;
}

function stats(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = ratio => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
  return { count: sorted.length, p50: Number(pick(0.5).toFixed(1)), p95: Number(pick(0.95).toFixed(1)), max: Number(sorted.at(-1).toFixed(1)) };
}

async function runSize(size) {
  const docs = buildCorpus(size);
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'office-bge-'));
  const storeFile=path.join(dir,'index.sqlite');
  const server = await startServer({ port: 0,storeFile });
  const indexer=require('../src/bge-index.cjs');
  const byId=new Map(docs.map(doc=>[doc.id,doc]));
  try {
    server.service.listDocuments = () => docs;
    server.service.getDocument = id => {
      const doc = byId.get(id);
      return doc ? { ...doc, documentHash: id, body: doc.body, title: doc.title, level: '公开' } : null;
    };
    const insert = server.service.store.db.prepare("INSERT OR REPLACE INTO office_standards(doc,digest,category,expires,revision,editor) VALUES (?,?,'企业制度','2099-01-01',1,'admin')");
    const started=performance.now();
    server.service.store._transaction(()=>{
      for (const doc of docs) insert.run(doc.id, doc.id);
    });
    indexer.sync(server.service);
    let state=indexer.status(server.service.store.db);
    let logged=0;
    while (state.ready<state.total) {
      if (!require('../src/bge.cjs').hasModel || state.failed || performance.now()-started>1800000) throw new Error(JSON.stringify(state));
      if (!state.available) await new Promise(resolve=>setTimeout(resolve,2000));
      if (!await indexer.tick(server.service)) await new Promise(resolve=>setTimeout(resolve,100));
      state=indexer.status(server.service.store.db);
      if (state.ready>=logged+2000) {
        logged=state.ready;
        console.log(size,logged,state.total);
      }
    }
    const buildMs=Math.round(performance.now()-started);
    if (state.total!==size*2) throw new Error('索引数量不符 '+JSON.stringify(state));
    const post = async query => {
      const started = performance.now();
      const response = await fetch(server.url + '/api/writing/center', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'search', query }),
      });
      const elapsed = performance.now() - started;
      const body = await response.json();
      return { status: response.status, elapsed, body };
    };
    const latencies = [];
    const results = [];
    let fallback = false;
    for (let index = 0; index < queries.length; index++) {
      const [query, expected] = queries[index];
      const run = await post(query);
      latencies.push(run.elapsed);
      const engine = run.body.engine;
      if (engine !== 'bge-small-zh-v1.5' || run.body.missing!==0) fallback = true;
      const top = run.body.hits?.[0];
      results.push({ query, expected, engine, status: run.status, ms: Number(run.elapsed.toFixed(1)),
        topDoc: top?.doc || null, topTitle: top?.title || null, hitAt1: top?.doc === expected,
        hits: run.body.hits?.length || 0, error: run.body.error?.message });
      if (fallback) break; // 首个冷查询已超时降级：后续查询同样会冷启动，停止该规模，避免无意义耗时
    }
    return {
      docs: size, buildMs, vectors:state.ready, queriesRun: results.length, fallback, engine: fallback ? 'fallback' : 'bge-small-zh-v1.5',
      coldMs: Number(latencies[0]?.toFixed(1) ?? 0), warm: stats(latencies.slice(1)),
      all: stats(latencies), hitAt1: results.filter(item => item.hitAt1).length,
      answered: results.length, results,
      rssMB: Number((process.memoryUsage().rss / 1048576).toFixed(1)),
      maxRssMB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
    };
  } finally {
    await server.close();
    for (const suffix of ['','-wal','-shm']) fs.rmSync(storeFile+suffix,{force:true});
    fs.rmdirSync(dir);
  }
}

async function main() {
  const started = new Date().toISOString();
  const rows = [];
  for (const size of sizes) {
    const row = await runSize(size);
    rows.push(row);
    console.log(JSON.stringify({ docs: row.docs,buildMs:row.buildMs,vectors:row.vectors, engine: row.engine, coldMs: row.coldMs, warm: row.warm,
      hitAt1: row.hitAt1, answered: row.answered, fallback: row.fallback, rssMB: row.rssMB, maxRssMB: row.maxRssMB }));
  }
  const outDir = path.join(__dirname, '..', 'out', 'bench');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'bge-scale-' + started.replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(file, JSON.stringify({ startedAt: started, bgeAvailable: require('../src/bge.cjs').available,
    bgeMinFreeMB: Number(process.env.SAFE_OFFICE_BGE_MIN_FREE_MB ?? 1024), sizes, rows }, null, 2));
  console.log('result:', file);
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
