'use strict';

// 企业知识图谱（v0.81）：以当前账号可见范围汇总 人员—部门—案卷—操作—外部单位—制度/合同主体—履约事项 关系。

const { extractFields } = require('../public/office-review-advanced.js');
const obligations = require('./review-obligations.cjs');

/**
 * @param {any} service @param {{users?:any[], context?:any, actor?:string, admin?:boolean, today?:string}} [options]
 */
function build(service, options = {}) {
  const { users = [], context = {}, actor = '', admin = false, today = '' } = options;
  const db = service.store.db;
  /** @type {Map<string,{id:string,type:string,label:string,meta:Record<string,any>}>} */
  const nodes = new Map();
  /** @type {{from:string,to:string,type:string,label:string}[]} */
  const edges = [];
  const edgeSeen = new Set();
  const referenced = new Set([actor]);
  const addNode = (/** @type {string} */ id, /** @type {string} */ type, /** @type {any} */ label, /** @type {Record<string,any>} */ meta = {}) => {
    if (!nodes.has(id)) nodes.set(id, { id, type, label: String(label || id).slice(0, 80), meta: { ...meta } });
    return id;
  };
  const addEdge = (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ type, /** @type {string} */ label = '') => {
    const key = [from, to, type, label].join('|');
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push({ from, to, type, label: String(label || '').slice(0, 60) });
  };

  // 案卷
  /** @type {any[]} */
  let cases = [];
  try { cases = (service.listCases(context).items || []); } catch { cases = []; }
  for (const item of cases) {
    const id = addNode('case:' + item.id, '案卷', item.title || item.id, { status: item.status || '', department: item.department || '', level: item.level || '' });
    if (item.department) { addNode('dept:' + item.department, '部门', item.department); addEdge(id, 'dept:' + item.department, '责任部门'); }
    if (item.owner) { referenced.add(item.owner); addEdge(id, 'person:' + item.owner, '负责人'); }
    if (item.createdBy && item.createdBy !== item.owner) { referenced.add(item.createdBy); addEdge(id, 'person:' + item.createdBy, '创建人'); }
  }

  // 操作与收件单位
  /** @type {any[]} */
  let operations = [];
  try { operations = (service.listOperations(context).items || []); } catch { operations = []; }
  for (const op of operations) {
    const id = addNode('op:' + op.operationId, '操作', (op.subject || op.action || '操作').slice(0, 40), { state: op.state || '', tool: op.tool || '', action: op.action || '' });
    if (op.createdBy) { referenced.add(op.createdBy); addEdge(id, 'person:' + op.createdBy, '经办'); }
    if (op.caseId) { const caseId = addNode('case:' + op.caseId, '案卷', op.caseTitle || op.caseId, {}); addEdge(id, caseId, '关联案卷'); }
    const target = String(op.recipient || '').trim();
    if (target) {
      const unit = (/@/.test(target) ? target.split('@')[1] : target).slice(0, 60);
      if (unit) { const unitId = addNode('unit:' + unit, '外部单位/收件方', unit, { sampleRecipient: target.slice(0, 80) }); addEdge(id, unitId, '收件/往来', target.slice(0, 60)); }
    }
  }

  // 制度/文档：抽取合同主体与合同编号
  /** @type {any[]} */
  let documents = [];
  try { documents = service.listDocuments(context).filter((/** @type {any} */ d) => !d.deleted) || []; } catch { documents = []; }
  const standards = new Map(/** @type {any[]} */ (db.prepare('SELECT * FROM office_standards').all()).map((/** @type {any} */ row) => [row.doc, row]));
  for (const doc of documents) {
    let file = null;
    try { file = service.getDocument(doc.id, context); } catch { file = null; }
    if (!file?.body || file.tainted || file.level === '机密') continue;
    const standard = standards.get(doc.id);
    const type = standard ? (standard.category === '法规' ? '法规' : '制度') : (doc.type === 'document' ? '文档' : doc.type === 'image' ? '图片' : doc.type === 'audio' ? '录音' : '资料');
    const docId = addNode('doc:' + doc.id, type, file.title || doc.title || doc.id,
      standard ? { revision: standard.revision, authority: standard.authority || '', effective: standard.effective || '', expires: standard.expires || '' } : {});
    for (const entry of extractFields(file.body)) {
      if (entry.key === 'buyer' || entry.key === 'seller') {
        const name = String(entry.parsed || entry.raw || '').slice(0, 60);
        if (name.length < 2) continue;
        const unitId = addNode('company:' + name, '单位', name);
        addEdge(docId, unitId, entry.key === 'buyer' ? '甲方/买方' : '乙方/卖方');
      } else if (entry.key === 'contractNo' && entry.parsed) {
        const number = String(entry.parsed).slice(0, 40);
        if (number.length < 3) continue;
        const contractId = addNode('contract:' + number, '合同编号', number);
        addEdge(docId, contractId, '合同编号');
      }
    }
  }

  // 履约事项
  let items = [];
  try { items = obligations.list(db, actor, admin, today || new Date().toISOString().slice(0, 10)); } catch { items = []; }
  for (const item of items) {
    if (item.done) continue;
    const id = addNode('obligation:' + item.id, '履约事项', item.kind + ' · ' + (item.title || item.series || '').slice(0, 28), { due: item.due, status: item.status, daysLeft: item.daysLeft });
    referenced.add(item.actor);
    addEdge(id, 'person:' + item.actor, '负责');
    if (item.check_id) {
      const checkId = addNode('check:' + item.check_id, '审查记录', (item.title || '审查记录').slice(0, 30), { checkId: item.check_id });
      addEdge(id, checkId, '来源审查');
    }
  }

  // 会议、决议与督办任务（v0.82）
  try {
    const meetingCenter = require("./meeting-center.cjs");
    meetingCenter.prepare(db);
    const meetings = /** @type {any[]} */ (db.prepare("SELECT * FROM meetings WHERE status<>'已销毁'").all());
    for (const meeting of meetings) {
      /** @type {string[]} */ let parts = [];
      try { const parsed = JSON.parse(meeting.participants || "[]"); if (Array.isArray(parsed)) parts = parsed.filter((/** @type {any} */ item) => typeof item === "string"); } catch { parts = []; }
      if (!(admin || (actor && (meeting.owner === actor || parts.includes(actor))))) continue;
      if (meeting.owner) referenced.add(meeting.owner);
      for (const p of parts) referenced.add(p);
      const mid = addNode("meeting:" + meeting.id, "会议", meeting.title, { status: meeting.status, level: meeting.level, date: String(meeting.ended_at || meeting.started_at || meeting.scheduled_at || meeting.created || "").slice(0, 10) });
      if (meeting.owner) addEdge(mid, "person:" + meeting.owner, "发起");
      for (const p of parts) addEdge(mid, "person:" + p, "参会");
      if (meeting.case_id) { addNode("case:" + meeting.case_id, "案卷", meeting.case_id); addEdge(mid, "case:" + meeting.case_id, "关联案卷"); }
      const decisions = /** @type {any[]} */ (db.prepare("SELECT * FROM meeting_decisions WHERE meeting_id=? AND confirmed=1").all(meeting.id));
      for (const decision of decisions) {
        const did = addNode("decision:" + decision.id, "会议决议", String(decision.text).slice(0, 36), { status: decision.status, amount: decision.amount });
        addEdge(mid, did, "形成决议");
      }
      const tasks = /** @type {any[]} */ (db.prepare("SELECT * FROM meeting_tasks WHERE meeting_id=? AND confirmed=1").all(meeting.id));
      for (const task of tasks) {
        const tid = addNode("task:" + task.id, "督办任务", String(task.title).slice(0, 36), { status: task.status, due: task.due, assignee: task.assignee });
        addEdge(mid, tid, "督办");
        if (task.assignee) { referenced.add(task.assignee); addEdge(tid, "person:" + task.assignee, "负责"); }
      }
    }
  } catch { /* 会议数据不可用时不影响图谱 */ }

  // 监控区域、摄像头、传感器、门禁与未闭环事件（v0.84）
  try {
    const monitorCenter = require('./monitor-center.cjs');
    monitorCenter.prepare(db);
    const actorRole = (Array.isArray(users) ? users : []).find((/** @type {any} */ u) => u && u.username === actor)?.role || '';
    const monitorZones = new Set(monitorCenter.visibleZoneIds(db, actor, actorRole));
    const monitorZoneRows = /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_zones').all()).filter((zone) => admin || monitorZones.has(zone.id));
    for (const zone of monitorZoneRows) {
      const zoneNode = addNode('monitor-zone:' + zone.id, '监控区域', zone.name, { kind: zone.kind, level: zone.level });
      for (const cam of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_cameras WHERE zone_id=?').all(zone.id))) {
        const camNode = addNode('monitor-camera:' + cam.id, '摄像头', cam.name, { status: cam.status, protocol: cam.protocol });
        addEdge(camNode, zoneNode, '位于');
      }
      for (const sensor of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_sensors WHERE zone_id=?').all(zone.id))) {
        const sensorNode = addNode('monitor-sensor:' + sensor.id, '环境传感器', sensor.name, { type: sensor.type, status: sensor.status, value: sensor.value });
        addEdge(sensorNode, zoneNode, '位于');
      }
      for (const door of /** @type {any[]} */ (db.prepare('SELECT * FROM monitor_doors WHERE zone_id=?').all(zone.id))) {
        const doorNode = addNode('monitor-door:' + door.id, '门禁', door.name, { status: door.status });
        addEdge(doorNode, zoneNode, '位于');
      }
    }
    const openEventSql = "SELECT * FROM monitor_events WHERE status IN ('待确认','已确认','已派发','待复查')";
    const monitorEvents = admin ? /** @type {any[]} */ (db.prepare(openEventSql).all())
      : (monitorZones.size ? /** @type {any[]} */ (db.prepare(openEventSql + ' AND zone_id IN (' + [...monitorZones].map(() => '?').join(',') + ')').all(...monitorZones)) : []);
    for (const ev of monitorEvents) {
      if (!admin && !monitorZones.has(ev.zone_id)) continue;
      const eventNode = addNode('monitor-event:' + ev.id, '监控事件', ev.title, { type: ev.type, level: ev.level, status: ev.status, occurredAt: ev.occurred_at });
      if (ev.zone_id && nodes.has('monitor-zone:' + ev.zone_id)) addEdge(eventNode, 'monitor-zone:' + ev.zone_id, '发生区域');
      if (ev.camera_id && nodes.has('monitor-camera:' + ev.camera_id)) addEdge(eventNode, 'monitor-camera:' + ev.camera_id, '来源摄像头');
      const rect = /** @type {any} */ (db.prepare("SELECT * FROM monitor_rectifications WHERE event_id=? AND status<>'已完成' ORDER BY created DESC LIMIT 1").get(ev.id));
      if (rect && rect.assignee) { referenced.add(rect.assignee); addEdge(eventNode, 'person:' + rect.assignee, '整改责任人'); }
    }
  } catch { /* 监控数据不可用时不影响图谱 */ }

  // 人员与部门（管理员看全部账号；普通账号仅本人及图谱中被引用的人员）
  const people = (Array.isArray(users) ? users : []).filter((/** @type {any} */ user) => admin || referenced.has(user.username));
  for (const user of people) {
    addNode('person:' + user.username, '人员', user.displayName || user.username, { role: user.role || '', department: user.department || '' });
    if (user.department) {
      addNode('dept:' + user.department, '部门', user.department);
      addEdge('person:' + user.username, 'dept:' + user.department, '所属部门');
    }
  }
  if (actor && !nodes.has('person:' + actor)) addNode('person:' + actor, '人员', actor, {});
  const validEdges = edges.filter(edge => nodes.has(edge.from) && nodes.has(edge.to));
  /** @type {Record<string, number>} */
  const counts = {};
  for (const node of nodes.values()) counts[node.type] = (counts[node.type] || 0) + 1;
  return { generatedAt: new Date().toISOString(), scope: admin ? '全部账号' : '本人可见范围', nodes: [...nodes.values()], edges: validEdges, counts, edgeCount: validEdges.length };
}

module.exports = { build };
