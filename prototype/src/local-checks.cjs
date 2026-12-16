'use strict';

// This worker has no network client. Only the draft index and version are queued.
/** @param {any} db */
function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_files (
    id TEXT PRIMARY KEY,task TEXT,actor TEXT,name TEXT,content BLOB,created TEXT
  );
  CREATE TABLE IF NOT EXISTS review_delivery (
    task TEXT,day TEXT,actor TEXT,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0,
    accepted INTEGER DEFAULT 0,PRIMARY KEY(day,task,actor)
  );
  CREATE TABLE IF NOT EXISTS review_notices (
    task TEXT,day TEXT,kind TEXT,PRIMARY KEY(task,day)
  );`);
  db.exec('CREATE TABLE IF NOT EXISTS local_checks (id INTEGER PRIMARY KEY, actor TEXT, version INTEGER, position INTEGER, state TEXT, attempts INTEGER, due INTEGER, result TEXT, UNIQUE(actor,version,position))');
}

/** @param {any} db */
function tick(db) {
  if (!db.isOpen) return;
  const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
  if ((nextScan.get(db)||0)<=Date.now()) {
    db.prepare(`INSERT OR IGNORE INTO review_notices(task,day,kind)
      SELECT id,?,CASE WHEN due<? THEN '逾期升级' ELSE '今日到期' END
      FROM review_actions WHERE due<=? AND state<>'已关闭'`).run(today,today,today);
    nextScan.set(db,Date.now()+30000);
  }
  const task=db.prepare("SELECT * FROM local_checks WHERE state IN ('排队','重试') AND due<=? ORDER BY id LIMIT 1").get(Date.now());
  if(!task)return;
  const finish=db.prepare('UPDATE local_checks SET state=?,result=? WHERE id=?');
  try {
    const row=db.prepare('SELECT version,data FROM writing_spaces WHERE owner=?').get(task.actor);
    if(!row || row.version!==task.version) {
      finish.run('草稿箱已更新，请重新入队','',task.id);
      return;
    }
    const draft=row.data==='rows'
      ? JSON.parse(db.prepare('SELECT data FROM writing_drafts WHERE owner=? AND position=?').get(task.actor,task.position).data)
      : JSON.parse(row.data)[task.position];
    if(!draft || draft.trash || draft.archived) {
      finish.run('已跳过','',task.id);
      return;
    }
    const issues=[];
    const words=new Map([['已支付','付款记录待核实'],['审批通过','审批记录待核实'],['已签署','签署记录待核实'],['尽快','执行时间不明确']]);
    const skills=db.prepare('SELECT s.* FROM review_skills s WHERE version=(SELECT MAX(version) FROM review_skills WHERE name=s.name)').all();
    for(const skill of skills)words.set(skill.phrase,skill.name+' v'+skill.version);
    const lines=draft.body.split('\n');
    for(const [index,line] of lines.entries()){
      if(line.startsWith('![图片'))continue;
      for(const [phrase,label] of words){
        if(line.includes(phrase))issues.push('第 '+(index+1)+' 行 · '+label);
      }
      if(/1[3-9]\d{9}/.test(line))issues.push('第 '+(index+1)+' 行 · 疑似手机号');
      if(issues.length>=200){issues.push('结果已截断，请打开全文检查');break;}
    }
    finish.run('完成',issues.join('\n') || '未命中本地预检规则',task.id);
  }catch{
    const n=task.attempts+1;
    db.prepare('UPDATE local_checks SET attempts=?,due=?,state=? WHERE id=?').run(n,Date.now()+n*2000,n>=3?'失败':'重试',task.id);
  }
}

/** @param {any} db @param {string} actor @param {any} input */
function queue(db,actor,input) {
  const transitions = /** @type {Record<string,string[]>} */ ({
    pause:['暂停','排队','重试'], resume:['排队','暂停','失败'], cancel:['取消','排队','重试','暂停','失败'],
  });
  if(Object.hasOwn(transitions,input.action)){
    const [target,...allowed]=transitions[input.action];
    const current=db.prepare('SELECT state FROM local_checks WHERE id=? AND actor=?').get(input.id,actor);
    if(current && allowed.includes(current.state)){
      db.prepare('UPDATE local_checks SET state=?,due=?,attempts=CASE WHEN ? THEN 0 ELSE attempts END WHERE actor=? AND id=? AND state=?')
        .run(target,Date.now(),Number(current.state==='失败'),actor,input.id,current.state);
    }
  }
  if(input.action==='enqueue' && Array.isArray(input.items) && input.items.length<=100 && Number.isSafeInteger(input.version)){
    const save=db.prepare("INSERT INTO local_checks(actor,version,position,state,attempts,due,result) VALUES (?,?,?,'排队',0,?,'') ON CONFLICT(actor,version,position) DO UPDATE SET state='排队',attempts=0,result='',due=excluded.due WHERE state NOT IN ('排队','重试')");
    for(const i of new Set(input.items))if(Number.isSafeInteger(i)&&i>=0)save.run(actor,input.version,i,Date.now());
  }
  return db.prepare("SELECT id,version,position,state,attempts,result FROM local_checks WHERE actor=? ORDER BY CASE WHEN state IN ('排队','重试','暂停') THEN 0 ELSE 1 END,id DESC LIMIT 100").all(actor);
}
const nextScan = new WeakMap();

/** @param {any} db */
async function dispatch(db) {
  const now = Date.now();
  const today = new Date(now+28800000).toISOString().slice(0,10);
  db.prepare(`INSERT OR IGNORE INTO review_delivery(day,task,actor)
    SELECT ?,id,assignee FROM review_actions WHERE due<=? AND state='待整改'
    UNION SELECT ?,id,owner FROM review_actions WHERE state<>'已关闭'
      AND (due<? OR (due=? AND state='待复核'))`).run(today,today,today,today,today);
  const claim = db.prepare(`UPDATE review_delivery SET retry=?, attempts=attempts+1
    WHERE day=? AND accepted=0 AND retry<=? AND attempts<6
      AND EXISTS (SELECT 1 FROM review_actions a WHERE a.id=review_delivery.task
        AND a.state<>'已关闭' AND a.due<=? AND
        ((a.assignee=review_delivery.actor AND a.state='待整改') OR
         (a.owner=review_delivery.actor AND (a.due<? OR a.state='待复核'))))
      AND EXISTS (SELECT 1 FROM writing_push p WHERE p.actor=review_delivery.actor)
    RETURNING actor,task,attempts`).all(now+120000,today,now,today,today);
  const actors = new Set(claim.map((/** @type {any} */ row)=>row.actor));
  for (const actor of actors) {
    if (!db.isOpen) return;
    const accepted = await require('./writing-push.cjs').notify(db,[actor],true);
    if (!db.isOpen) return;
    for (const row of claim) {
      if (row.actor!==actor) continue;
      db.prepare(`UPDATE review_delivery SET accepted=?,retry=?
        WHERE day=? AND task=? AND actor=? AND attempts=?`)
        .run(Number(accepted),Date.now()+60000*2**row.attempts,today,row.task,actor,row.attempts);
    }
  }
}
/** @param {any} row @param {number} now */
function deliveryStatus(row,now) {
  if (row.accepted) return '已送达';
  if (!row.subscribed) return '未订阅浏览器通知';
  if (row.attempts >= 6) return '未送达（已重试 6 次）';
  if (!row.attempts) return '待发送';
  return row.retry <= now ? '等待重试' : '重试等待中';
}

/** @param {any} db @param {string} actor @param {boolean} admin @param {number} [now] */
function deliveries(db,actor,admin,now=Date.now()) {
  return db.prepare(`SELECT d.task,d.day,d.actor,d.attempts,d.retry,d.accepted,
      a.label,a.state AS taskState,a.owner,a.assignee,
      EXISTS(SELECT 1 FROM writing_push p WHERE p.actor=d.actor) AS subscribed
    FROM review_delivery d JOIN review_actions a ON a.id=d.task
    WHERE (?=1 OR a.owner=? OR a.assignee=?) ORDER BY d.day DESC, d.task LIMIT 200`)
    .all(Number(!!admin),actor,actor)
    .map((/** @type {any} */ row)=>({ ...row, accepted:!!row.accepted, subscribed:!!row.subscribed, status:deliveryStatus(row,now) }));
}

/** @param {any} db @param {string} actor @param {boolean} admin */
function notices(db,actor,admin) {
  return db.prepare(`SELECT n.task,n.day,n.kind,a.label,a.owner,a.assignee
    FROM review_notices n JOIN review_actions a ON a.id=n.task
    WHERE (?=1 OR a.owner=? OR a.assignee=?) ORDER BY n.day DESC LIMIT 200`).all(Number(!!admin),actor,actor);
}

module.exports={prepare,tick,queue,dispatch,deliveries,notices,deliveryStatus};
