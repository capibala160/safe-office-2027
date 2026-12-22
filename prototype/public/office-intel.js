'use strict';

// 智能中枢共享引擎（v0.86）：业务上下文关联、带证据链的问答（原文事实/制度依据/模型推断/待核实）、
// 不确定性追问、多智能体分工会审（法务/财务/合规/信息安全）、主动风险发现与预测预警、
// 任务规划模板、企业偏好归一化、反馈学习权重、固定样本持续质量评测。
// 纯函数 UMD：浏览器与 Node 共用；不调用外部模型（可选复用本地审查规则引擎做多角色分析）。
(function () {
  /** @type {any} */
  let ReviewEngine = null;
  try { if (typeof require === 'function') ReviewEngine = require('./office-review.js'); } catch { ReviewEngine = null; }

  const TIERS = ['原文事实', '制度依据', '模型推断', '待核实'];
  const AGENT_ROLES = ['法务', '财务', '合规', '信息安全'];
  /** @type {Record<string, number>} */
  const RISK_RANK = { 严重: 4, 高: 3, 中: 2, 低: 1, 提示: 0, 待核实: 1 };
  const ALERT_LEVELS = ['高', '中', '低'];
  /** @type {Record<string, number>} */
  const LEVEL_RANK = { 高: 3, 中: 2, 低: 1 };
  const STYLES = ['结论先行', '正式公文', '要点清单'];
  const STANCES = ['中立', '甲方', '乙方'];
  const DETAILS = ['简要', '标准', '详细'];
  const TEMPLATES = ['通用办公', '项目评审', '采购合同', '会议纪要', '制度审查'];
  const TONES = ['专业简洁', '严谨正式', '通俗易懂'];
  const VERDICTS = ['adopted', 'modified', 'rejected'];
  const PREF_DEFAULTS = Object.freeze({
    writingStyle: '结论先行', reviewStance: '中立', detailLevel: '标准', template: '通用办公',
    tone: '专业简洁', agentRoles: AGENT_ROLES.slice(),
  });

  function todayIso() { return new Date(Date.now() + 28800000).toISOString().slice(0, 10); }

  /** @param {string} from @param {string} to @returns {number} */
  function dayDiff(from, to) {
    const a = Date.parse(String(from || '').slice(0, 10) + 'T00:00:00Z');
    const b = Date.parse(String(to || '').slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.round((b - a) / 86400000);
  }

  /** @param {string} iso @param {number} days */
  function addDays(iso, days) {
    const base = Date.parse(String(iso || '').slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(base)) return '';
    return new Date(base + days * 86400000).toISOString().slice(0, 10);
  }

  /** @param {string} text @returns {string} */
  function norm(text) { return String(text === undefined || text === null ? '' : text).normalize('NFKC').toLowerCase(); }

  const STOP_WORDS = /请问|请帮|帮我|帮忙|我们|咱们|公司|关于|有关|一下|怎么样|怎么办|怎么|如何|哪些|什么|是否|有没有|多少|情况|问题|需要|应该|可以|能不能|这个|那个|这些|那些|以及|还有|另外|目前|现在|最近|今天|本周|本月|今年|去年|时候|地方|东西|的|了|吗|呢|吧|啊|呀|和|与|及|或|在|是|有|对|中|里|上|下|要|会|能|把|被|给|向|从|到|为|按|以|等|各|该|其|之|进行|处理|相关|工作|事项/g;
  const PUNCT = /[，。；：、！？,.!?;:()（）[\]【】{}"'“”‘’《》<>/\\|~`@#$%^&*+=—_-]/g;

  /**
   * 从问题中提取检索词（归一化、去停用词，中文补充 2/3 元片段）。
   * @param {string} text @returns {string[]}
   */
  function extractTerms(text) {
    const cleaned = norm(text).replace(PUNCT, ' ').replace(STOP_WORDS, ' ');
    const terms = new Set();
    for (const piece of cleaned.split(/\s+/).filter(Boolean)) {
      if (piece.length >= 2) terms.add(piece.slice(0, 24));
      if (/^[\u4e00-\u9fff]{3,}$/.test(piece)) {
        for (let i = 0; i < piece.length - 1; i++) terms.add(piece.slice(i, i + 2));
        for (let i = 0; i < piece.length - 2; i++) terms.add(piece.slice(i, i + 3));
      }
    }
    return [...terms].filter((term) => term.length >= 2 && !/^\d+$/.test(term)).slice(0, 60);
  }

  /** @param {string} term */
  function termWeight(term) { return Math.min(4, Math.max(1, String(term).length - 1)); }

  /** @param {string[]} terms @param {string} text */
  function scoreText(terms, text) {
    if (!terms || !terms.length) return 0;
    const hay = norm(text);
    if (!hay) return 0;
    let score = 0;
    for (const term of terms) if (hay.includes(term)) score += termWeight(term);
    return score;
  }

  /** @param {string} text @param {number} index */
  function lineAt(text, index) {
    if (index < 0) return 1;
    return String(text || '').slice(0, index).split('\n').length;
  }

  /**
   * 取正文中最相关的若干行。
   * @param {string} body @param {string[]} terms @param {number} [limit] @param {number} [maxLen]
   */
  function excerptLines(body, terms, limit = 3, maxLen = 180) {
    const lines = String(body || '').split('\n');
    /** @type {{line:number,quote:string,score:number}[]} */
    const hits = [];
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const score = scoreText(terms, trimmed);
      if (score > 0) hits.push({ line: index + 1, quote: trimmed.slice(0, maxLen), score });
    });
    hits.sort((a, b) => b.score - a.score || a.line - b.line);
    return hits.slice(0, limit).sort((a, b) => a.line - b.line);
  }

  /** @param {any} item @param {string} [_body] */
  function classifyModality(item, _body = '') {
    const title = norm((item && (item.title || item.name)) || '');
    const type = norm((item && item.type) || '');
    const mime = norm((item && item.mime) || '');
    if (/监控|monitor/.test(type)) return '监控事件';
    if (/transcript|转写/.test(type)) return '会议记录';
    if (/image|图片/.test(type) || /\.(png|jpe?g|gif|bmp|webp)$/.test(title) || /^image\//.test(mime)) return '图片';
    if (/audio|录音/.test(type) || /\.(mp3|wav|m4a|ogg|aac|flac)$/.test(title) || /^audio\//.test(mime)) return '录音';
    if (/video|视频/.test(type) || /\.(mp4|webm|mov|mkv|avi)$/.test(title) || /^video\//.test(mime)) return '视频';
    if (/\.(xlsx|xls|csv)$/.test(title) || /spreadsheet|excel/.test(mime)) return '表格';
    if (/\.pdf$/.test(title) || /pdf/.test(mime)) return 'PDF';
    if (/\.(docx?|rtf)$/.test(title) || /word/.test(mime) || /document|doc/.test(type)) return '文档';
    return '文本';
  }

  /**
   * 多模态可用范围统计。
   * @param {any} bundle
   */
  function modalitySummary(bundle) {
    /** @type {Record<string, number>} */
    const counts = {};
    const bump = (/** @type {string} */ key) => { counts[key] = (counts[key] || 0) + 1; };
    for (const doc of (bundle && bundle.documents) || []) bump(doc.modality || classifyModality(doc, doc.body));
    for (const meeting of (bundle && bundle.meetings) || []) {
      bump('会议记录');
      if ((meeting.transcript || []).length) bump('会议转写');
      if ((meeting.recordings || 0) > 0) bump('会议音视频');
    }
    for (const _event of (bundle && bundle.monitorEvents) || []) bump('监控事件');
    for (const _sensor of (bundle && bundle.sensors) || []) bump('传感器读数');
    return counts;
  }

  /**
   * 归一化企业/用户偏好（白名单字段）。
   * @param {any} input @param {any} [base]
   */
  function normalizePreferences(input, base = {}) {
    const merged = { ...PREF_DEFAULTS, ...(base && typeof base === 'object' ? base : {}) };
    const source = input && typeof input === 'object' ? input : {};
    if (STYLES.includes(source.writingStyle)) merged.writingStyle = source.writingStyle;
    if (STANCES.includes(source.reviewStance)) merged.reviewStance = source.reviewStance;
    if (DETAILS.includes(source.detailLevel)) merged.detailLevel = source.detailLevel;
    if (TEMPLATES.includes(source.template)) merged.template = source.template;
    if (TONES.includes(source.tone)) merged.tone = source.tone;
    if (Array.isArray(source.agentRoles)) {
      const roles = source.agentRoles.filter((/** @type {any} */ role) => AGENT_ROLES.includes(role));
      merged.agentRoles = roles.length ? [...new Set(roles)] : AGENT_ROLES.slice();
    }
    return merged;
  }

  /**
   * 业务对象关联发现（显式字段 + 合同编号/合同主体/标题关键词相似）。
   * @param {any} bundle
   */
  function buildRelations(bundle) {
    /** @type {any[]} */
    const relations = [];
    const seen = new Set();
    const add = (/** @type {string} */ fromType, /** @type {string} */ fromId, /** @type {string} */ fromTitle, /** @type {string} */ toType, /** @type {string} */ toId, /** @type {string} */ toTitle, /** @type {string} */ via, /** @type {string} */ detail) => {
      if (!fromId || !toId || (fromType === toType && fromId === toId)) return;
      const key = [fromType, fromId, toType, toId, via].join('|');
      if (seen.has(key)) return;
      seen.add(key);
      relations.push({
        from: { type: fromType, id: fromId, title: String(fromTitle || fromId).slice(0, 80) },
        to: { type: toType, id: toId, title: String(toTitle || toId).slice(0, 80) },
        via, detail: String(detail || '').slice(0, 120),
      });
    };
    const docs = (bundle && bundle.documents) || [];
    const meetings = (bundle && bundle.meetings) || [];
    const decisions = (bundle && bundle.decisions) || [];
    const cases = (bundle && bundle.cases) || [];
    const events = (bundle && bundle.monitorEvents) || [];
    const rects = (bundle && bundle.rectifications) || [];
    const caseIds = new Map(cases.map((/** @type {any} */ c) => [c.id, c.title || c.id]));
    const docIds = new Map(docs.map((/** @type {any} */ d) => [d.id, d.title || d.id]));
    const meetingIds = new Map(meetings.map((/** @type {any} */ m) => [m.id, m.title || m.id]));
    for (const meeting of meetings) {
      if (meeting.caseId && caseIds.has(meeting.caseId)) add('meeting', meeting.id, meeting.title, 'case', meeting.caseId, caseIds.get(meeting.caseId), '关联案卷', '会议登记案卷');
      for (const material of (meeting.materials || [])) {
        const id = typeof material === 'string' ? material : material && (material.id || material.doc);
        if (id && docIds.has(id)) add('meeting', meeting.id, meeting.title, 'document', id, docIds.get(id), '会议资料', '会议关联材料');
      }
    }
    for (const decision of decisions) {
      if (decision.meetingId && meetingIds.has(decision.meetingId)) add('decision', decision.id, decision.title, 'meeting', decision.meetingId, meetingIds.get(decision.meetingId), '来源会议', '决策由会议决议导入');
      if (decision.caseId && caseIds.has(decision.caseId)) add('decision', decision.id, decision.title, 'case', decision.caseId, caseIds.get(decision.caseId), '关联案卷', '决策关联案卷');
      for (const ev of (decision.evidence || [])) {
        if (ev && ev.refId && docIds.has(ev.refId)) add('decision', decision.id, decision.title, 'document', ev.refId, docIds.get(ev.refId), '决策依据', ev.title || '决策依据文件');
      }
    }
    for (const event of events) {
      if (event.caseId && caseIds.has(event.caseId)) add('event', event.id, event.title, 'case', event.caseId, caseIds.get(event.caseId), '关联案卷', '监控事件案卷');
    }
    for (const rect of rects) {
      if (rect.eventId && events.some((/** @type {any} */ e) => e.id === rect.eventId)) {
        const ev = events.find((/** @type {any} */ e) => e.id === rect.eventId);
        add('rectification', rect.id, rect.title, 'event', rect.eventId, ev.title, '整改任务', '事件整改');
      }
    }
    // 文档之间的隐式关联
    const fieldOf = (/** @type {any} */ doc, /** @type {string} */ key) => ((doc.fields || []).find((/** @type {any} */ f) => f.key === key) || null);
    for (let i = 0; i < docs.length; i++) {
      for (let j = i + 1; j < docs.length; j++) {
        const a = docs[i]; const b = docs[j];
        const noA = fieldOf(a, 'contractNo'); const noB = fieldOf(b, 'contractNo');
        if (noA && noB && String(noA.parsed || noA.raw || '').trim() && String(noA.parsed || noA.raw).trim() === String(noB.parsed || noB.raw).trim()) {
          add('document', a.id, a.title, 'document', b.id, b.title, '合同编号一致', String(noA.parsed || noA.raw).trim());
        }
        for (const key of ['buyer', 'seller']) {
          const party = fieldOf(a, key);
          const name = String((party && (party.parsed || party.raw)) || '').trim();
          if (name.length >= 2 && String(b.body || '').includes(name)) add('document', a.id, a.title, 'document', b.id, b.title, '合同主体', name);
          const partyB = fieldOf(b, key);
          const nameB = String((partyB && (partyB.parsed || partyB.raw)) || '').trim();
          if (nameB.length >= 2 && String(a.body || '').includes(nameB)) add('document', b.id, b.title, 'document', a.id, a.title, '合同主体', nameB);
        }
        const titleTermsA = extractTerms(a.title || '').filter((/** @type {string} */ t) => t.length >= 2);
        const titleTermsB = extractTerms(b.title || '').filter((/** @type {string} */ t) => t.length >= 2);
        const shared = titleTermsA.filter((/** @type {string} */ t) => titleTermsB.includes(t));
        const longShared = shared.filter((/** @type {string} */ t) => t.length >= 3);
        if (longShared.length || shared.length >= 2) {
          add('document', a.id, a.title, 'document', b.id, b.title, '关键词相似', (longShared.length ? longShared : shared).slice(0, 3).join('、'));
        }
      }
    }
    return relations.slice(0, 60);
  }

  // ---------- 反馈学习 ----------
  /** @param {{total:number,adopted:number,modified:number,rejected:number}} stat */
  function weightFor(stat) {
    if (!stat || !stat.total) return 1;
    const rate = (stat.adopted + stat.modified * 0.5) / stat.total;
    if (stat.rejected >= 2 && stat.adopted === 0 && stat.modified === 0) return 0.4;
    if (stat.total >= 2 && rate <= 0.4) return 0.5;
    if (stat.total >= 2 && rate >= 0.8 && stat.rejected === 0) return 1.2;
    return 1;
  }

  /** @param {any[]} rows */
  function aggregateFeedback(rows) {
    /** @type {Record<string, any>} */
    const buckets = {};
    let total = 0; let adopted = 0; let modified = 0; let rejected = 0;
    for (const row of (rows || [])) {
      if (!row || !VERDICTS.includes(row.verdict)) continue;
      total += 1;
      if (row.verdict === 'adopted') adopted += 1;
      else if (row.verdict === 'modified') modified += 1;
      else rejected += 1;
      const key = String(row.rule || row.category || '其他').slice(0, 80);
      let bucket = buckets[key];
      if (!bucket) bucket = buckets[key] = { key, total: 0, adopted: 0, modified: 0, rejected: 0 };
      bucket.total += 1;
      bucket[row.verdict] += 1;
    }
    /** @type {Record<string, any>} */
    const byRule = {};
    /** @type {Record<string, any>} */
    const weights = {};
    for (const key of Object.keys(buckets)) {
      const b = buckets[key];
      const rate = b.total ? (b.adopted + b.modified * 0.5) / b.total : 0;
      const weight = weightFor(b);
      const entry = { ...b, adoptionRate: Math.round(rate * 1000) / 1000, weight, downgraded: weight <= 0.5 };
      byRule[key] = entry;
      weights[key] = { weight, total: b.total, rejected: b.rejected, adoptionRate: entry.adoptionRate, downgraded: entry.downgraded };
    }
    return {
      total, adopted, modified, rejected,
      adoptionRate: total ? Math.round(((adopted + modified * 0.5) / total) * 1000) / 1000 : 0,
      byRule, weights,
    };
  }

  /**
   * 依据反馈权重调整建议/推断排序并标注降权。
   * @param {any[]} items @param {any} [feedback]
   */
  function applySuggestionWeights(items, feedback) {
    const weights = (feedback && feedback.weights) || {};
    const list = (items || []).map((item, index) => {
      const key = String((item && (item.rule || item.category)) || '');
      const entry = weights[key];
      const weight = entry && Number.isFinite(entry.weight) ? entry.weight : 1;
      return { ...item, weight, downgraded: weight <= 0.5, _index: index };
    });
    list.sort((a, b) => Number(a.downgraded) - Number(b.downgraded) || (b.weight - a.weight) || (a._index - b._index));
    return list.map(({ _index, ...rest }) => rest);
  }

  // ---------- 趋势预测 ----------
  /**
   * 线性趋势预测（传感器读数等）。
   * @param {Array<number|{value:number|string}>} readings
   * @param {{min?:number,max?:number}} [bounds]
   */
  function predictTrend(readings, bounds = {}) {
    const vals = (readings || []).map((r) => Number(r && typeof r === 'object' ? r.value : r)).filter(Number.isFinite).slice(-8);
    if (vals.length < 3) return { available: false, rising: false, falling: false, slope: 0, last: vals.length ? vals[vals.length - 1] : null, predicted: null, daysToLimit: null, breach: '', risky: false };
    const n = vals.length;
    const meanX = (n - 1) / 2;
    const meanY = vals.reduce((a, b) => a + b, 0) / n;
    let num = 0; let den = 0;
    for (let i = 0; i < n; i++) { num += (i - meanX) * (vals[i] - meanY); den += (i - meanX) * (i - meanX); }
    const slope = den ? num / den : 0;
    const last = vals[n - 1];
    const predicted = last + slope;
    const max = Number(bounds.max); const min = Number(bounds.min);
    let daysToLimit = null; let breach = '';
    if (Number.isFinite(max) && slope > 0 && last < max) {
      daysToLimit = Math.max(1, Math.ceil((max - last) / slope)); breach = 'max';
    } else if (Number.isFinite(min) && slope < 0 && last > min) {
      daysToLimit = Math.max(1, Math.ceil((last - min) / (-slope))); breach = 'min';
    } else if (Number.isFinite(max) && last >= max) { daysToLimit = 0; breach = 'max'; }
    else if (Number.isFinite(min) && last <= min) { daysToLimit = 0; breach = 'min'; }
    return {
      available: true, rising: slope > 1e-9, falling: slope < -1e-9, slope: Math.round(slope * 100) / 100,
      last, predicted: Math.round(predicted * 100) / 100, daysToLimit, breach, risky: daysToLimit !== null && daysToLimit <= 7,
    };
  }

  // ---------- 主动风险发现 + 预测预警 ----------
  /** @param {any} bundle */
  function detectAlerts(bundle) {
    const today = (bundle && bundle.today) || todayIso();
    const alerts = [];
    const docLink = (/** @type {string} */ id) => '#/files?id=' + encodeURIComponent(id);
    const num = (/** @type {any} */ value) => (Number.isFinite(Number(value)) ? Number(value) : null);

    for (const row of ((bundle && bundle.obligations) || [])) {
      if (!row || row.done || !row.due) continue;
      const daysLeft = Number.isFinite(Number(row.daysLeft)) ? Number(row.daysLeft) : dayDiff(today, row.due);
      if (daysLeft > 7) continue;
      const overdue = daysLeft < 0;
      const probability = overdue ? 0.95 : daysLeft <= 1 ? 0.85 : daysLeft <= 3 ? 0.7 : 0.55;
      alerts.push({
        dedupeKey: `obligation:${row.id}:${row.due}`, rule: 'obligation.due', kind: overdue ? '履约逾期' : '履约临期',
        level: overdue ? '高' : daysLeft <= 3 ? '中' : '低',
        title: `${row.kind || '履约事项'}${overdue ? '已逾期' : '即将到期'}：${row.title || row.series || ''}`.slice(0, 120),
        detail: `履约事项「${row.title || row.series || ''}」类型 ${row.kind || '履约'}，截止 ${row.due}，${overdue ? '已逾期 ' + (-daysLeft) + ' 天' : '还剩 ' + daysLeft + ' 天'}，当前未完成。`,
        suggestion: overdue ? '立即核实履行情况与原因，明确补救措施和责任人，完成后关闭事项。' : '提前准备交付/验收/付款所需材料，确认审批与资金安排。',
        evidence: [{ tier: '原文事实', title: row.title || row.series || '履约事项', sourceType: 'obligation', sourceId: String(row.id || ''), quote: row.quote || '', locator: row.line ? '第 ' + row.line + ' 行' : '', updated: row.updated || '', link: '#/reviewdesk' }],
        prediction: { probability, horizonDays: Math.max(0, daysLeft), rationale: `依据截止日期 ${row.due}、当前未完成状态与剩余天数估算延期风险` },
        sourceType: 'obligation', sourceId: String(row.id || ''), assignee: row.actor || '', due: row.due,
      });
    }

    for (const doc of ((bundle && bundle.documents) || [])) {
      for (const ob of (doc.obligations || [])) {
        if (!ob || !ob.due) continue;
        const daysLeft = dayDiff(today, ob.due);
        const isExpiry = ob.kind === '合同到期' || ob.kind === '续约' || ob.kind === '质保到期';
        const horizon = isExpiry ? 30 : 7;
        if (daysLeft < 0 || daysLeft > horizon) continue;
        const overdue = daysLeft < 0;
        const level = overdue || daysLeft <= 3 ? '高' : daysLeft <= 7 ? '中' : '低';
        alerts.push({
          dedupeKey: `doc-obligation:${doc.id}:${ob.kind}:${ob.due}`, rule: isExpiry ? 'contract.expiry' : 'contract.delivery',
          kind: isExpiry ? (overdue ? '合同到期逾期' : '合同/质保临期') : (overdue ? '合同履约逾期' : '合同履约临期'),
          level,
          title: `${isExpiry ? '合同/有效期' : '合同履约'}${overdue ? '已逾期' : '即将到期'}：${doc.title}（${ob.kind}）`.slice(0, 120),
          detail: `《${doc.title}》${ob.kind}日期为 ${ob.due}，${overdue ? '已逾期 ' + (-daysLeft) + ' 天' : '还剩 ' + daysLeft + ' 天'}。`,
          suggestion: isExpiry ? '评估是否续约或重新采购，提前完成审批与合同签署，避免服务中断。' : '核对交付/验收/付款准备情况，确认责任人并按期完成。',
          evidence: [{ tier: '原文事实', title: doc.title, sourceType: 'document', sourceId: doc.id, quote: ob.quote || '', locator: ob.line ? '第 ' + ob.line + ' 行' : '', version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.updated || doc.expires || '', link: doc.link || docLink(doc.id) }],
          prediction: { probability: overdue ? 0.9 : daysLeft <= 3 ? 0.75 : 0.5, horizonDays: Math.max(0, daysLeft), rationale: `依据《${doc.title}》约定的${ob.kind}日期 ${ob.due} 估算` },
          sourceType: 'document', sourceId: doc.id, assignee: doc.owner || '', due: ob.due,
        });
      }
      if (doc.expires) {
        const daysLeft = dayDiff(today, doc.expires);
        if (daysLeft >= 0 && daysLeft <= 30) {
          alerts.push({
            dedupeKey: `doc-expire:${doc.id}:${doc.expires}`, rule: 'document.expiring', kind: '材料有效期临近', level: daysLeft <= 7 ? '中' : '低',
            title: `材料有效期临近：${doc.title}`.slice(0, 120),
            detail: `《${doc.title}》有效期至 ${doc.expires}，还剩 ${daysLeft} 天。`,
            suggestion: '确认是否需要更新版本或重新发布，避免使用过期材料作为依据。',
            evidence: [{ tier: '原文事实', title: doc.title, sourceType: 'document', sourceId: doc.id, quote: `有效期至 ${doc.expires}`, locator: '', version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.expires, link: doc.link || docLink(doc.id) }],
            prediction: { probability: 0.6, horizonDays: daysLeft, rationale: '依据材料有效期字段估算' },
            sourceType: 'document', sourceId: doc.id, assignee: doc.owner || '', due: doc.expires,
          });
        }
      }
    }

    for (const row of ((bundle && bundle.rectifications) || [])) {
      if (!row || !row.due) continue;
      if (['已完成', '已关闭', '已复查', '已取消'].includes(String(row.status || ''))) continue;
      const daysLeft = dayDiff(today, row.due);
      if (daysLeft > 3) continue;
      const overdue = daysLeft < 0;
      alerts.push({
        dedupeKey: `rectification:${row.id}:${row.due}`, rule: 'rectification.overdue', kind: overdue ? '整改逾期' : '整改临期',
        level: overdue ? '高' : '中',
        title: `${overdue ? '整改逾期' : '整改即将到期'}：${row.title}`.slice(0, 120),
        detail: `整改任务「${row.title}」负责人 ${row.assignee || '未指定'}，截止 ${row.due}，当前状态 ${row.status || '待整改'}${row.eventTitle ? '，关联事件：' + row.eventTitle : ''}。`,
        suggestion: overdue ? '联系责任人核实整改进度，必要时升级督办并重新评估风险。' : '提醒责任人按期提交整改材料，提前安排复查。',
        evidence: [{ tier: '原文事实', title: row.title, sourceType: 'rectification', sourceId: row.id, quote: row.title, locator: row.eventTitle ? '关联事件：' + row.eventTitle : '', updated: row.updated || '', link: '#/monitor' }],
        prediction: { probability: overdue ? 0.95 : 0.6, horizonDays: Math.max(0, daysLeft), rationale: `依据整改期限 ${row.due} 与当前状态估算逾期风险` },
        sourceType: 'rectification', sourceId: row.id, assignee: row.assignee || '', due: row.due,
      });
    }

    for (const task of ((bundle && bundle.tasks) || [])) {
      if (!task || !task.due) continue;
      if (['已完成', '已取消', '已关闭'].includes(String(task.status || ''))) continue;
      const daysLeft = dayDiff(today, task.due);
      if (daysLeft > 3) continue;
      const overdue = daysLeft < 0;
      const isMeeting = task.source === 'meeting';
      alerts.push({
        dedupeKey: `${isMeeting ? 'meeting-task' : 'decision-task'}:${task.id}:${task.due}`,
        rule: isMeeting ? 'meetingTask.overdue' : 'decisionTask.overdue',
        kind: isMeeting ? '会议督办临期/逾期' : '决策任务临期/逾期', level: overdue ? '高' : '中',
        title: `${overdue ? '逾期' : '即将到期'}：${task.title}`.slice(0, 120),
        detail: `${isMeeting ? '会议' : '决策'}「${task.refTitle || ''}」的任务「${task.title}」负责人 ${task.assignee || '未指定'}，截止 ${task.due}，状态 ${task.status || '待办'}。`,
        suggestion: overdue ? '核实任务阻塞原因，必要时升级提醒负责人或调整计划。' : '提醒负责人按期完成并在系统中更新进度与结果。',
        evidence: [{ tier: '原文事实', title: task.refTitle || task.title, sourceType: isMeeting ? 'meeting-task' : 'decision-task', sourceId: task.id, quote: task.quote || task.title, locator: '', updated: task.updated || '', link: isMeeting ? '#/meetings' : '#/decisions?id=' + encodeURIComponent(task.refId || '') }],
        prediction: { probability: overdue ? 0.92 : 0.6, horizonDays: Math.max(0, daysLeft), rationale: `依据任务截止日期 ${task.due} 与当前未完成状态估算` },
        sourceType: isMeeting ? 'meeting-task' : 'decision-task', sourceId: task.id, assignee: task.assignee || '', due: task.due,
      });
    }

    for (const doc of ((bundle && bundle.documents) || [])) {
      const fields = doc.fields || [];
      const budget = fields.find((/** @type {any} */ f) => f.key === 'budgetAmount');
      const budgetValue = num(budget && budget.parsed);
      if (budgetValue === null || budgetValue <= 0) continue;
      const totalField = fields.find((/** @type {any} */ f) => f.key === 'total') || fields.find((/** @type {any} */ f) => f.key === 'amount');
      const paidField = fields.find((/** @type {any} */ f) => f.key === 'paidAmount');
      const totalValue = num(totalField && totalField.parsed);
      const paidValue = num(paidField && paidField.parsed);
      const used = Math.max(totalValue === null ? 0 : totalValue, paidValue === null ? 0 : paidValue);
      if (used <= 0) continue;
      const ratio = used / budgetValue;
      if (ratio > 0.9001) {
        const over = Math.max(0, used - budgetValue);
        alerts.push({
          dedupeKey: `budget:${doc.id}:${used}:${budgetValue}`, rule: 'budget.overspend', kind: over > 0 ? '预算超支' : '预算临近上限',
          level: over > 0 ? '高' : '中',
          title: `${over > 0 ? '预算超支' : '预算临近上限'}：${doc.title}`.slice(0, 120),
          detail: over > 0
            ? `《${doc.title}》预算金额 ${budgetValue} 元，合同/支付金额 ${used} 元，超出预算 ${over} 元（超出 ${Math.round((over / budgetValue) * 100)}%）。`
            : `《${doc.title}》预算金额 ${budgetValue} 元，当前已使用 ${used} 元（占 ${Math.round(ratio * 100)}%），临近上限。`,
          suggestion: over > 0 ? '暂停新增支出，核实超预算金额并补充预算调整审批依据；必要时提交决策事项确认。' : '核对剩余预算与后续付款计划，避免继续支出导致超预算。',
          evidence: [
            { tier: '原文事实', title: doc.title, sourceType: 'document', sourceId: doc.id, quote: budget.quote || `${budget.label}：${budget.raw}`, locator: budget.line ? '第 ' + budget.line + ' 行' : '', version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.updated || '', link: doc.link || docLink(doc.id) },
            ...(totalField ? [{ tier: '原文事实', title: doc.title, sourceType: 'document', sourceId: doc.id, quote: totalField.quote || `${totalField.label}：${totalField.raw}`, locator: totalField.line ? '第 ' + totalField.line + ' 行' : '', updated: doc.updated || '', link: doc.link || docLink(doc.id) }] : []),
            ...(paidField ? [{ tier: '原文事实', title: doc.title, sourceType: 'document', sourceId: doc.id, quote: paidField.quote || `${paidField.label}：${paidField.raw}`, locator: paidField.line ? '第 ' + paidField.line + ' 行' : '', updated: doc.updated || '', link: doc.link || docLink(doc.id) }] : []),
          ].slice(0, 3),
          prediction: { probability: over > 0 ? 0.95 : 0.65, horizonDays: 0, rationale: `按当前合同/付款金额 ${used} 元与预算 ${budgetValue} 元的比例 ${Math.round(ratio * 100)}% 估算` },
          sourceType: 'document', sourceId: doc.id, assignee: doc.owner || '', due: '',
        });
      }
    }

    // 合同条款冲突：同一合同编号的两份文件金额不一致
    const docsForConflict = ((bundle && bundle.documents) || []).filter((/** @type {any} */ d) => d && d.fields);
    const fieldOf = (/** @type {any} */ d, /** @type {string} */ key) => (d.fields || []).find((/** @type {any} */ f) => f.key === key) || null;
    for (let i = 0; i < docsForConflict.length; i++) {
      for (let j = i + 1; j < docsForConflict.length; j++) {
        const a = docsForConflict[i]; const b = docsForConflict[j];
        const noA = fieldOf(a, 'contractNo'); const noB = fieldOf(b, 'contractNo');
        const contractNo = String((noA && (noA.parsed || noA.raw)) || '').trim();
        if (!contractNo || contractNo !== String((noB && (noB.parsed || noB.raw)) || '').trim()) continue;
        const totalA = fieldOf(a, 'total'); const totalB = fieldOf(b, 'total');
        const va = num(totalA && totalA.parsed); const vb = num(totalB && totalB.parsed);
        if (va === null || vb === null || va === vb) continue;
        alerts.push({
          dedupeKey: `contract-conflict:${contractNo}:${Math.min(va, vb)}:${Math.max(va, vb)}`, rule: 'contract.conflict', kind: '合同条款冲突',
          level: '高', title: `合同金额不一致：${a.title} 与 ${b.title}`.slice(0, 120),
          detail: `合同编号 ${contractNo} 的两份文件金额不一致：《${a.title}》${va} 元，《${b.title}》${vb} 元，相差 ${Math.abs(va - vb)} 元，需核实以哪份为准。`,
          suggestion: '核对合同原件、补充协议与审批记录，确认最终有效金额；如属变更需补充审批与签署文件。',
          evidence: [
            { tier: '原文事实', title: a.title, sourceType: 'document', sourceId: a.id, quote: (totalA && totalA.quote) || `${a.title} ${va}`, locator: totalA && totalA.line ? '第 ' + totalA.line + ' 行' : '', version: a.hash ? '摘要 ' + String(a.hash).slice(0, 8) : '', updated: a.updated || '', link: a.link || '#/files?id=' + encodeURIComponent(a.id) },
            { tier: '原文事实', title: b.title, sourceType: 'document', sourceId: b.id, quote: (totalB && totalB.quote) || `${b.title} ${vb}`, locator: totalB && totalB.line ? '第 ' + totalB.line + ' 行' : '', version: b.hash ? '摘要 ' + String(b.hash).slice(0, 8) : '', updated: b.updated || '', link: b.link || '#/files?id=' + encodeURIComponent(b.id) },
          ],
          prediction: { probability: 0.85, horizonDays: 0, rationale: `同一合同编号 ${contractNo} 下两份文件金额相差 ${Math.abs(va - vb)} 元` },
          sourceType: 'document', sourceId: a.id, assignee: a.owner || '', due: '',
        });
      }
    }

    // 监控告警集中趋势 + 传感器趋势
    const events = ((bundle && bundle.monitorEvents) || []).filter((/** @type {any} */ ev) => ev && ev.occurredAt);
    const recent = events.filter((/** @type {any} */ ev) => {
      const diff = dayDiff(String(ev.occurredAt).slice(0, 10), today);
      return diff >= 0 && diff <= 7;
    });
    /** @type {Record<string, any[]>} */
    const groups = {};
    for (const ev of recent) {
      const key = (ev.zoneName || ev.zoneId || '未分区') + '|' + (ev.type || '其他');
      (groups[key] = groups[key] || []).push(ev);
    }
    for (const key of Object.keys(groups)) {
      const list = groups[key];
      if (list.length < 3) continue;
      const [zoneName, type] = key.split('|');
      alerts.push({
        dedupeKey: `monitor-trend:${key}:${today}`, rule: 'monitor.trend', kind: '告警集中趋势', level: list.length >= 5 ? '高' : '中',
        title: `近 7 天 ${zoneName}「${type}」告警 ${list.length} 起，呈集中态势`,
        detail: `区域 ${zoneName} 近 7 天共发生 ${list.length} 起「${type}」事件，可能存在重复隐患或设备异常。`,
        suggestion: '核查该区域同类型事件原因，必要时开展专项巡检并检查设备/传感器状态。',
        evidence: list.slice(0, 3).map((/** @type {any} */ ev) => ({ tier: '原文事实', title: ev.title || ev.type, sourceType: 'monitor-event', sourceId: ev.id, quote: ev.title || ev.type, locator: String(ev.occurredAt).slice(0, 10), updated: ev.updated || ev.occurredAt || '', link: '#/monitor' })),
        prediction: { probability: Math.min(0.95, 0.45 + list.length * 0.1), horizonDays: 3, rationale: `依据近 7 天同区域同类型事件 ${list.length} 起估算再次发生风险` },
        sourceType: 'monitor-event', sourceId: list[0].id || '', assignee: '', due: '',
      });
    }
    for (const sensor of ((bundle && bundle.sensors) || [])) {
      const readings = sensor.readings || [];
      if (!readings.length) continue;
      const trend = predictTrend(readings, { min: num(sensor.min) === null ? undefined : Number(sensor.min), max: num(sensor.max) === null ? undefined : Number(sensor.max) });
      const abnormal = sensor.status && sensor.status !== '正常';
      if (!abnormal && !(trend.available && trend.rising && trend.risky)) continue;
      const maxValue = num(sensor.max); const minValue = num(sensor.min);
      const valueText = readings.slice(-4).map((/** @type {any} */ r) => r && typeof r === 'object' ? r.value : r).join(', ');
      const rangeText = `${minValue === null ? '-' : minValue} ~ ${maxValue === null ? '-' : maxValue}${sensor.unit ? ' ' + sensor.unit : ''}`;
      const limitText = trend.breach === 'min' ? `预计 ${trend.daysToLimit} 天内低于下限 ${minValue}` : trend.daysToLimit !== null ? `预计 ${trend.daysToLimit} 天内超过上限 ${maxValue}` : '读数持续上升';
      alerts.push({
        dedupeKey: `sensor:${sensor.id}:${trend.risky ? 'trend' : 'abnormal'}:${today}`, rule: 'sensor.trend', kind: abnormal ? '传感器异常' : '设备异常趋势',
        level: abnormal || (trend.daysToLimit !== null && trend.daysToLimit <= 1) ? '高' : '中',
        title: `${sensor.name || sensor.id}读数${abnormal ? '异常' : '上升趋势'}：${trend.last}${sensor.unit || ''}（阈值 ${rangeText}）`.slice(0, 120),
        detail: `传感器「${sensor.name}」最近读数 ${valueText}${sensor.unit || ''}，趋势斜率 ${trend.slope}/次，${limitText}（阈值范围 ${rangeText}）。`,
        suggestion: '检查设备运行状态与环境条件，安排预防性维护，并持续观察后续读数。',
        evidence: [{ tier: '原文事实', title: sensor.name || sensor.id, sourceType: 'sensor', sourceId: sensor.id, quote: `最近读数：${valueText}`, locator: `阈值 ${rangeText}`, updated: sensor.updated || '', link: '#/monitor' }],
        prediction: { probability: abnormal ? 0.9 : 0.72, horizonDays: trend.daysToLimit === null ? 7 : trend.daysToLimit, daysToLimit: trend.daysToLimit, rationale: `基于最近 ${Math.min(8, readings.length)} 次读数线性趋势（斜率 ${trend.slope}）与阈值 ${rangeText} 估算` },
        sourceType: 'sensor', sourceId: sensor.id, assignee: '', due: '',
      });
    }

    const weighted = applySuggestionWeights(alerts, (bundle && bundle.feedback) || {});
    /** @type {Record<string, number>} */
    const order = { 高: 0, 中: 1, 低: 2 };
    weighted.sort((a, b) => Number(a.downgraded) - Number(b.downgraded) || ((order[a.level] || 0) - (order[b.level] || 0)) || String(a.due || '').localeCompare(String(b.due || '')));
    return weighted;
  }

  // ---------- 多智能体分工 ----------
  /** @param {any} text @param {string} role */
  function localRoleFindings(text, role) {
    const lines = String(text || '').split('\n');
    const findings = [];
    const add = (/** @type {string} */ rule, /** @type {string} */ risk, /** @type {string} */ issue, /** @type {RegExp} */ pattern) => {
      const match = pattern.exec(text);
      if (!match) return;
      findings.push({ rule, role, risk, issue, quote: String(match[0]).slice(0, 120), line: lineAt(text, match.index) });
    };
    if (role === '法务') {
      if (/合同|协议/.test(text)) {
        if (!/违约/.test(text)) findings.push({ rule: 'missing.合同.breach', role, risk: '严重', issue: '缺失违约责任条款', quote: (lines.find((l) => l.trim()) || '').slice(0, 120), line: 1 });
        if (!/争议|仲裁|诉讼/.test(text)) findings.push({ rule: 'missing.合同.dispute', role, risk: '高', issue: '缺失争议解决条款', quote: (lines.find((l) => l.trim()) || '').slice(0, 120), line: 1 });
        if (!/验收/.test(text)) findings.push({ rule: 'missing.合同.acceptance', role, risk: '中', issue: '缺失验收条款', quote: (lines.find((l) => l.trim()) || '').slice(0, 120), line: 1 });
      }
      add('stance.payUpfront', '高', '签约后即全额付款，验收与付款制约不足', /(?:合同)?签订后[^。\n]{0,12}(?:全额|全部)支付|先付款后验收/);
    } else if (role === '财务') {
      const budget = /预算(?:金额|总额|限额)[：:\s]*([0-9.]+)/.exec(text);
      const total = /(?:合同金额|合同总价|总金额|合计)[：:\s]*([0-9.]+)/.exec(text);
      if (budget && total && Number(total[1]) > Number(budget[1])) {
        findings.push({ rule: 'budget.overspend', role, risk: '高', issue: `合同/支出金额 ${total[1]} 元超过预算 ${budget[1]} 元`, quote: total[0].slice(0, 120), line: lineAt(text, total.index) });
      }
      add('finance.prepaid', '中', '预付款比例或付款节点需核实', /预付款?[^。\n]{0,10}\d{2,3}\s*%/);
      add('finance.paymentTerms', '中', '付款条款缺少验收/发票前置条件', /(?:签订后|预付)[^。\n]{0,16}(?:支付|付款)/);
    } else if (role === '合规') {
      add('compliance.bribery', '严重', '存在回扣/个人账户/虚开发票等合规风险表述', /回扣|个人账户|虚开发票|围标|串标|口头协议/);
      add('compliance.skipApproval', '高', '存在绕过审批/先执行后补批表述', /无需审批|规避审批|先执行后补|直接付款/);
      if (/合同|协议/.test(text) && !/保密|机密/.test(text)) findings.push({ rule: 'missing.合同.confidential', role, risk: '中', issue: '缺失保密条款', quote: (lines.find((l) => l.trim()) || '').slice(0, 120), line: 1 });
      add('compliance.invoice', '中', '未见发票/验收依据表述', /(?:直接|立即)(?:付款|支付)/);
    } else if (role === '信息安全') {
      add('info.phone', '高', '存在未脱敏手机号', /1[3-9]\d{9}/);
      add('info.idcard', '严重', '存在未脱敏身份证号', /\b\d{17}[\dXx]\b/);
      add('info.bankcard', '高', '存在未脱敏银行卡号', /\b\d{16,19}\b/);
      add('info.secret', '高', '正文含密钥/口令等敏感凭据', /(?:密码|密钥|口令|token)\s*[:：=]\s*\S+/i);
    }
    return findings;
  }

  /** @param {string} text @param {string} role @param {any[]} references @param {any} options */
  async function reviewWithRole(text, role, references, options) {
    if (ReviewEngine && typeof ReviewEngine.review === 'function') {
      try {
        /** @type {Record<string, any>} */
        const reportOptions = { advanced: true, title: options.title || '', clauses: true, cross: references.length > 0, dependency: true };
        if (role === '法务' && options.stance && options.stance !== '中立') reportOptions.stance = options.stance;
        const rows = await ReviewEngine.review(text, [role], references, reportOptions);
        const list = (Array.isArray(rows) ? rows : []).filter((/** @type {any} */ row) => row && row.issue)
          .slice(0, 8)
          .map((/** @type {any} */ row) => ({
            role, rule: String(row.rule || 'review.finding'), risk: String(row.risk || '中'), issue: String(row.issue || '').slice(0, 160),
            quote: String(row.quote || '').slice(0, 160), line: Number(row.line) || (row.quote ? lineAt(text, text.indexOf(String(row.quote).slice(0, 20))) : 1),
            basis: String(row.basis || '').slice(0, 200), replacement: String(row.replacement || '').slice(0, 300),
          }));
        if (list.length || (Array.isArray(rows) && rows.length === 0)) return list;
      } catch { /* 引擎失败时降级本地角色规则 */ }
    }
    return localRoleFindings(text, role).map((row) => ({ ...row, basis: '本地角色规则', replacement: '' }));
  }

  /**
   * 多角色并行分析并合并意见与争议。
   * @param {string} text @param {string[]} roles @param {any[]} references @param {any} options
   */
  async function analyzeAgents(text, roles, references, options = {}) {
    const activeRoles = (roles && roles.length ? roles : AGENT_ROLES).filter((/** @type {string} */ r) => AGENT_ROLES.includes(r));
    const runs = await Promise.all(activeRoles.map(async (role) => {
      const findings = await reviewWithRole(text, role, references || [], options);
      const highest = findings.reduce((/** @type {string} */ top, /** @type {any} */ f) => ((RISK_RANK[f.risk] || 0) > (RISK_RANK[top] || 0) ? f.risk : top), '无发现');
      return { role, findings, summary: findings.length ? `发现 ${findings.length} 项问题，最高风险：${highest}` : '未发现明确问题' };
    }));
    return mergeAgents(runs);
  }

  /** @param {any[]} runs */
  function mergeAgents(runs) {
    const agents = (runs || []).map((run) => ({
      role: run.role,
      summary: run.summary || (run.findings && run.findings.length ? `发现 ${run.findings.length} 项问题` : '未发现明确问题'),
      findings: (run.findings || []).map((/** @type {any} */ f) => ({ tier: '模型推断', ...f })),
    }));
    const dimensionOf = (/** @type {string} */ rule) => {
      if (/^missing\./.test(rule)) return '条款完备性';
      if (/^compliance\./.test(rule)) return '合规性';
      if (/^(budget|finance|trace|cross)\./.test(rule)) return '金额与预算';
      if (/^info\./.test(rule)) return '信息安全';
      if (/^(stance|dependency)\./.test(rule)) return '权责与条款逻辑';
      return '其他';
    };
    /** @type {Map<string, {key:string, roles:string[], quote:string, rule:string, risk:string, issue:string}>} */
    const exact = new Map();
    /** @type {Record<string, Record<string, {risk:string, rank:number, count:number}>>} */
    const byDimension = {};
    const merged = [];
    let index = 0;
    for (const agent of agents) {
      for (const finding of agent.findings) {
        index += 1;
        const item = { id: 'A' + index, role: agent.role, dimension: dimensionOf(String(finding.rule || '')), ...finding };
        merged.push(item);
        const key = String(finding.rule || '') + '|' + String(finding.quote || '').slice(0, 40);
        let entry = exact.get(key);
        if (!entry) { entry = { key, roles: [], quote: String(finding.quote || ''), rule: String(finding.rule || ''), risk: String(finding.risk || '中'), issue: String(finding.issue || '') }; exact.set(key, entry); }
        if (!entry.roles.includes(agent.role)) entry.roles.push(agent.role);
        if ((RISK_RANK[finding.risk] || 0) > (RISK_RANK[entry.risk] || 0)) entry.risk = finding.risk;
        const dim = byDimension[item.dimension] = byDimension[item.dimension] || {};
        const risk = String(finding.risk || '中');
        const cur = dim[agent.role] || { risk, rank: RISK_RANK[risk] || 0, count: 0 };
        cur.count += 1;
        if ((RISK_RANK[risk] || 0) > cur.rank) { cur.risk = risk; cur.rank = RISK_RANK[risk] || 0; }
        dim[agent.role] = cur;
      }
    }
    const consensus = [];
    for (const entry of exact.values()) {
      if (entry.roles.length >= 2) consensus.push({ kind: '一致发现', roles: entry.roles, rule: entry.rule, risk: entry.risk, quote: entry.quote, issue: entry.issue });
    }
    const disputes = [];
    for (const dimension of Object.keys(byDimension)) {
      const opinions = agents.map((agent) => {
        const hit = byDimension[dimension][agent.role];
        return { role: agent.role, risk: hit ? hit.risk : '无发现', rank: hit ? hit.rank : 0, count: hit ? hit.count : 0 };
      });
      const flagged = opinions.filter((o) => o.count > 0);
      if (flagged.length >= 2) {
        consensus.push({ kind: '共同关注', dimension, roles: flagged.map((o) => o.role), risk: flagged.reduce((t, o) => ((RISK_RANK[o.risk] || 0) > (RISK_RANK[t] || 0) ? o.risk : t), '低'), text: `${flagged.length} 个角色均关注「${dimension}」` });
      }
      if (flagged.length >= 1 && opinions.length >= 2) {
        const ranks = opinions.map((o) => o.rank);
        const spread = Math.max(...ranks) - Math.min(...ranks);
        const rankName = (/** @type {number} */ rank) => Object.keys(RISK_RANK).find((k) => RISK_RANK[k] === rank) || '无发现';
        if (spread >= 2) disputes.push({ dimension, spread, opinions, summary: `「${dimension}」上各角色判断差异较大（最高 ${rankName(Math.max(...ranks))}，最低 ${rankName(Math.min(...ranks))}）` });
      }
    }
    return { agents, merged, consensus, disputes };
  }

  // ---------- 带证据的智能问答 ----------
  /** @type {Record<string, any>} */
  const DETAIL_LIMITS = { 简要: { facts: 4, policies: 2, inferences: 3, toVerify: 2, perRole: 3 }, 标准: { facts: 6, policies: 4, inferences: 5, toVerify: 3, perRole: 5 }, 详细: { facts: 10, policies: 6, inferences: 8, toVerify: 5, perRole: 8 } };

  /**
   * 生成带证据链的回答。
   * @param {string} question @param {any} bundle @param {any} [options]
   */
  async function answerQuestion(question, bundle, options = {}) {
    const prefs = normalizePreferences(options.preferences || (bundle && bundle.preferences) || {});
    const limits = DETAIL_LIMITS[prefs.detailLevel] || DETAIL_LIMITS.标准;
    const q = String(question || '').trim();
    const terms = extractTerms(q);
    const today = (bundle && bundle.today) || todayIso();
    const intent = {
      obligations: /到期|履约|逾期|交付|验收|续约|质保|合同到期/.test(q),
      meetings: /会议|纪要|决议|督办/.test(q),
      decisions: /决策|方案|选项|比选/.test(q),
      budget: /预算|超支|金额|费用|成本|审批/.test(q),
      rectification: /整改|未闭环|隐患|巡检|告警|设备|监控|异常/.test(q),
      policy: /制度|规定|流程|规范|权限|标准|依据|合规/.test(q),
      tasks: /未完成|待办|任务|进度|逾期/.test(q),
      evidence: /依据|来源|原文|出处|文件/.test(q),
    };
    /** @type {any[]} */
    const facts = [];
    /** @type {any[]} */
    const policies = [];
    /** @type {any[]} */
    const inferences = [];
    /** @type {any[]} */
    const toVerify = [];
    const followUps = [];

    const pushFact = (/** @type {any} */ item) => {
      if (facts.length >= limits.facts + 20) return '';
      const id = 'F' + (facts.length + 1);
      const entry = { id, tier: '原文事实', ...item };
      if (item.tier) entry.tier = item.tier;
      facts.push(entry);
      return id;
    };
    const pushPolicy = (/** @type {any} */ item) => {
      if (policies.length >= limits.policies) return '';
      const id = 'P' + (policies.length + 1);
      policies.push({ id, tier: '制度依据', ...item });
      return id;
    };
    const pushInference = (/** @type {any} */ item) => {
      if (inferences.length >= limits.inferences) return '';
      const id = 'I' + (inferences.length + 1);
      inferences.push({ id, tier: '模型推断', confidence: '中', ...item });
      return id;
    };
    const pushVerify = (/** @type {string} */ text, /** @type {string[]} */ basis = []) => {
      if (toVerify.length >= limits.toVerify) return;
      if (toVerify.some((v) => v.text === text)) return;
      toVerify.push({ id: 'V' + (toVerify.length + 1), tier: '待核实', text, basis });
    };

    const documents = (bundle && bundle.documents) || [];
    const standards = (bundle && bundle.standards) || [];
    const standardIds = new Set(standards.map((/** @type {any} */ s) => s.doc || s.id));
    const meetings = (bundle && bundle.meetings) || [];
    const decisions = (bundle && bundle.decisions) || [];
    const obligations = (bundle && bundle.obligations) || [];
    const rectifications = (bundle && bundle.rectifications) || [];
    const monitorEvents = (bundle && bundle.monitorEvents) || [];
    const sensors = (bundle && bundle.sensors) || [];
    const tasks = (bundle && bundle.tasks) || [];
    const approvals = (bundle && bundle.approvals) || [];

    // 1) 文档原文事实（排除制度文档，制度走制度依据）
    const docHits = documents.filter((/** @type {any} */ d) => !standardIds.has(d.id)).map((/** @type {any} */ doc) => {
      const hay = `${doc.title || ''} ${(doc.fields || []).map((/** @type {any} */ f) => `${f.label || ''}${f.raw || ''}`).join(' ')} ${String(doc.body || '').slice(0, 6000)}`;
      let score = scoreText(terms, hay) + scoreText(terms, doc.title || '') * 2;
      if (intent.budget && (doc.fields || []).some((/** @type {any} */ f) => ['budgetAmount', 'total', 'paidAmount', 'amount'].includes(f.key))) score += 2;
      return { doc, score };
    }).filter((/** @type {any} */ x) => x.score > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    /** @type {Record<string, string[]>} */
    const docFactMap = {};
    for (const hit of docHits.slice(0, 3)) {
      const doc = hit.doc;
      const ids = [];
      if (intent.budget || terms.some((/** @type {string} */ t) => /预算|金额|费用|超支/.test(t))) {
        for (const field of (doc.fields || []).filter((/** @type {any} */ f) => ['budgetAmount', 'total', 'amount', 'paidAmount', 'paymentTerms'].includes(f.key)).slice(0, 3)) {
          const id = pushFact({
            category: '文档字段', title: doc.title,
            text: `《${doc.title}》${field.label || field.key}：${field.raw || field.parsed}（${field.quote || ''}）`.replace(/（\s*）$/, ''),
            quote: field.quote || `${field.label || field.key}：${field.raw || ''}`, locator: field.line ? '第 ' + field.line + ' 行' : '',
            source: { type: 'document', id: doc.id, title: doc.title, link: doc.link || '#/files?id=' + encodeURIComponent(doc.id) },
            version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.updated || doc.expires || '',
            modality: doc.modality || '文本',
          });
          if (id) ids.push(id);
        }
      }
      const excerpts = excerptLines(doc.body || '', terms, 2);
      for (const excerpt of excerpts) {
        const id = pushFact({
          category: '文档原文', title: doc.title, text: `《${doc.title}》第 ${excerpt.line} 行：${excerpt.quote}`,
          quote: excerpt.quote, locator: '第 ' + excerpt.line + ' 行',
          source: { type: 'document', id: doc.id, title: doc.title, link: doc.link || '#/files?id=' + encodeURIComponent(doc.id) },
          version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.updated || doc.expires || '',
          modality: doc.modality || '文本',
        });
        if (id) ids.push(id);
      }
      if (!ids.length) {
        const first = String(doc.body || '').split('\n').find((/** @type {string} */ l) => l.trim()) || '';
        const id = pushFact({
          category: '文档原文', title: doc.title, text: `《${doc.title}》：${doc.title}`, quote: String(doc.title || '').slice(0, 80), locator: '',
          source: { type: 'document', id: doc.id, title: doc.title, link: doc.link || '#/files?id=' + encodeURIComponent(doc.id) },
          version: doc.hash ? '摘要 ' + String(doc.hash).slice(0, 8) : '', updated: doc.updated || '', modality: doc.modality || '文本', excerpt: first.slice(0, 120),
        });
        if (id) ids.push(id);
      }
      docFactMap[doc.id] = ids;
    }

    // 2) 制度依据（版本、生效/有效期、更新时间、条款行号）
    const policyHits = standards.map((/** @type {any} */ s) => ({
      s, score: scoreText(terms, `${s.title || ''} ${String(s.body || '').slice(0, 6000)}`) + scoreText(terms, s.title || '') * 2,
    })).filter((/** @type {any} */ x) => x.score > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    for (const hit of policyHits.slice(0, 3)) {
      const s = hit.s;
      const excerpts = excerptLines(s.body || '', terms, 2);
      const list = excerpts.length ? excerpts : [{ line: 1, quote: String(s.body || '').split('\n').find((/** @type {string} */ l) => l.trim())?.slice(0, 160) || s.title || '' }];
      for (const excerpt of list) {
        if (!excerpt.quote) continue;
        pushPolicy({
          category: '制度', title: s.title, text: `《${s.title}》（v${s.revision || 1}${s.authority ? '，' + s.authority : ''}${s.effective ? '，生效 ' + s.effective : ''}${s.expires ? '，有效期至 ' + s.expires : ''}）第 ${excerpt.line} 行：${excerpt.quote}`,
          quote: excerpt.quote, locator: '第 ' + excerpt.line + ' 行',
          source: { type: 'standard', id: s.doc || s.id, title: s.title, link: s.link || '#/files?id=' + encodeURIComponent(s.doc || s.id || '') },
          revision: s.revision || 1, authority: s.authority || '', effective: s.effective || '', expires: s.expires || '',
          version: 'v' + (s.revision || 1), updated: s.updated || s.effective || s.expires || '',
          sourceText: String(s.body || ''),
        });
      }
    }

    // 3) 会议决议/转写/督办
    const meetingHits = meetings.map((/** @type {any} */ m) => {
      const texts = [m.title, m.agenda, m.minutesText, ...(m.decisions || []).map((/** @type {any} */ d) => d.text + ' ' + (d.quote || '')), ...(m.tasks || []).map((/** @type {any} */ t) => t.title), ...(m.transcript || []).map((/** @type {any} */ tr) => tr.text)].join('\n');
      return { m, score: scoreText(terms, texts) + scoreText(terms, m.title || '') * 2 };
    }).filter((/** @type {any} */ x) => x.score > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    const meetingFactIds = [];
    for (const hit of meetingHits.slice(0, 2)) {
      const m = hit.m;
      let pushed = 0;
      for (const decision of (m.decisions || [])) {
        if (pushed >= 2) break;
        const hay = `${decision.text || ''} ${decision.quote || ''}`;
        if (!intent.meetings && scoreText(terms, hay) === 0) continue;
        const id = pushFact({
          category: '会议决议', title: m.title, text: `会议「${m.title}」（${m.date || m.updated || ''}）决议：${decision.text || ''}`,
          quote: decision.quote || decision.text || '', locator: decision.speaker ? '发言人：' + decision.speaker : '',
          source: { type: 'meeting', id: m.id, title: m.title, link: '#/meetings?id=' + encodeURIComponent(m.id) },
          version: '已确认纪要', updated: m.date || m.updated || '', modality: '会议记录',
        });
        if (id) { meetingFactIds.push(id); pushed += 1; }
      }
      for (const task of (m.tasks || [])) {
        if (pushed >= 4) break;
        if (['已完成', '已取消'].includes(task.status)) continue;
        if (!intent.meetings && intent.tasks === false && scoreText(terms, `${task.title} ${task.assignee || ''}`) === 0 && !intent.tasks) continue;
        const id = pushFact({
          category: '会议督办', title: m.title, text: `会议「${m.title}」督办任务：${task.title}（负责人 ${task.assignee || '未指定'}，截止 ${task.due || '未设定'}，状态 ${task.status || '待办'}）`,
          quote: task.quote || task.title || '', locator: '', source: { type: 'meeting-task', id: task.id || (m.id + '-task'), title: m.title, link: '#/meetings?id=' + encodeURIComponent(m.id) },
          version: '已确认纪要', updated: task.updated || m.date || '', modality: '会议记录',
        });
        if (id) { meetingFactIds.push(id); pushed += 1; }
      }
      for (const segment of (m.transcript || [])) {
        if (pushed >= 6) break;
        const score = scoreText(terms, segment.text || '');
        if (score <= 0) continue;
        const id = pushFact({
          category: '会议转写', title: m.title, text: `会议「${m.title}」转写${segment.speaker ? '（' + segment.speaker + '）' : ''}：${segment.text}`,
          quote: String(segment.text || '').slice(0, 160), locator: segment.startMs ? '录音位置 ' + Math.round(Number(segment.startMs) / 1000) + 's' : '',
          source: { type: 'meeting', id: m.id, title: m.title, link: '#/meetings?id=' + encodeURIComponent(m.id) },
          version: '会议转写', updated: m.date || m.updated || '', modality: '会议转写',
        });
        if (id) { meetingFactIds.push(id); pushed += 1; }
      }
    }

    // 4) 决策事项
    const decisionHits = decisions.map((/** @type {any} */ d) => {
      const hay = `${d.title || ''} ${d.background || ''} ${d.decision || ''} ${(d.options || []).map((/** @type {any} */ o) => `${o.name || ''} ${o.summary || ''}`).join(' ')}`;
      return { d, score: scoreText(terms, hay) + scoreText(terms, d.title || '') * 2 + (intent.decisions ? 1 : 0) };
    }).filter((/** @type {any} */ x) => x.score > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score);
    for (const hit of decisionHits.slice(0, 2)) {
      const d = hit.d;
      const optionText = (d.options || []).map((/** @type {any} */ o) => `${o.name}（成本 ${o.cost ?? '-'} / 收益 ${o.benefit ?? '-'} / 风险 ${o.risk || '-'}）`).join('；');
      pushFact({
        category: '决策事项', title: d.title, text: `决策事项「${d.title}」状态：${d.status || '草稿'}${d.decision ? '；正式决定：' + d.decision : ''}${optionText ? '；方案：' + optionText : ''}`,
        quote: String(d.decision || d.background || d.title || '').slice(0, 160), locator: '',
        source: { type: 'decision', id: d.id, title: d.title, link: '#/decisions?id=' + encodeURIComponent(d.id) },
        version: '台账记录', updated: d.updated || d.created || '', modality: '文本',
      });
    }

    // 5) 履约事项
    const obligationHits = obligations.map((/** @type {any} */ row) => {
      const daysLeft = Number.isFinite(Number(row.daysLeft)) ? Number(row.daysLeft) : dayDiff(today, row.due);
      const score = scoreText(terms, `${row.title || ''} ${row.kind || ''} ${row.series || ''} ${row.quote || ''}`) + (intent.obligations ? 2 : 0);
      return { row, daysLeft, score };
    }).filter((/** @type {any} */ x) => !x.row.done && x.score > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => String(a.row.due).localeCompare(String(b.row.due)));
    for (const hit of obligationHits.slice(0, 3)) {
      const row = hit.row;
      const overdue = hit.daysLeft < 0;
      pushFact({
        category: '履约事项', title: row.title || row.series || '履约事项',
        text: `履约事项「${row.title || row.series || ''}」·${row.kind || '履约'}：截止 ${row.due}（${overdue ? '已逾期 ' + (-hit.daysLeft) + ' 天' : '还剩 ' + hit.daysLeft + ' 天'}），当前未完成`,
        quote: row.quote || '', locator: row.line ? '第 ' + row.line + ' 行' : '',
        tier: row.quote ? '原文事实' : '待核实',
        source: { type: 'obligation', id: String(row.id || ''), title: row.title || row.series || '履约事项', link: '#/reviewdesk' },
        version: '履约台账', updated: row.updated || '', modality: '文本',
      });
    }

    // 6) 整改 / 监控 / 传感器
    const rectHits = rectifications.filter((/** @type {any} */ r) => !['已完成', '已关闭', '已取消'].includes(String(r.status || '')) && (intent.rectification || scoreText(terms, `${r.title || ''} ${r.eventTitle || ''} ${r.assignee || ''}`) > 0));
    for (const row of rectHits.slice(0, 2)) {
      const daysLeft = dayDiff(today, row.due);
      pushFact({
        category: '整改任务', title: row.title, text: `整改任务「${row.title}」负责人 ${row.assignee || '未指定'}，截止 ${row.due || '未设定'}，状态 ${row.status || '待整改'}${row.due ? daysLeft < 0 ? '（已逾期 ' + (-daysLeft) + ' 天）' : '（还剩 ' + daysLeft + ' 天）' : ''}${row.eventTitle ? '，关联事件：' + row.eventTitle : ''}`,
        quote: row.title || '', locator: row.eventTitle ? '关联事件：' + row.eventTitle : '',
        source: { type: 'rectification', id: row.id, title: row.title, link: '#/monitor' }, version: '整改台账', updated: row.updated || '', modality: '文本',
      });
    }
    const eventHits = monitorEvents.filter((/** @type {any} */ ev) => intent.rectification || scoreText(terms, `${ev.title || ''} ${ev.type || ''} ${ev.zoneName || ''} ${ev.description || ''}`) > 0);
    for (const ev of eventHits.slice(0, 2)) {
      pushFact({
        category: '监控事件', title: ev.title, text: `监控告警「${ev.title}」类型 ${ev.type || '未分类'}，等级 ${ev.level || '一般'}，状态 ${ev.status || '待确认'}，区域 ${ev.zoneName || ev.zoneId || '未分区'}，时间 ${String(ev.occurredAt || '').slice(0, 19)}`,
        quote: ev.title || ev.type || '', locator: ev.zoneName || '', source: { type: 'monitor-event', id: ev.id, title: ev.title, link: '#/monitor' },
        version: '监控事件', updated: ev.updated || ev.occurredAt || '', modality: '监控事件',
      });
    }
    const sensorHits = sensors.filter((/** @type {any} */ s) => scoreText(terms, `${s.name || ''} ${s.type || ''} ${s.zoneName || ''}`) > 0 || intent.rectification);
    for (const sensor of sensorHits.slice(0, 2)) {
      pushFact({
        category: '传感器', title: sensor.name || sensor.id, text: `传感器「${sensor.name || sensor.id}」当前读数 ${sensor.value ?? '-'}${sensor.unit || ''}，状态 ${sensor.status || '正常'}，阈值 ${sensor.min ?? '-'} ~ ${sensor.max ?? '-'}${sensor.unit || ''}`,
        quote: `${sensor.name || ''} ${sensor.value ?? ''}`.trim(), locator: sensor.zoneName || '',
        source: { type: 'sensor', id: sensor.id, title: sensor.name || sensor.id, link: '#/monitor' }, version: '传感器读数', updated: sensor.updated || '', modality: '传感器读数',
      });
    }

    // 7) 待办任务 / 审批
    const taskHits = tasks.filter((/** @type {any} */ t) => !['已完成', '已取消'].includes(String(t.status)) && (scoreText(terms, `${t.title || ''} ${t.refTitle || ''} ${t.assignee || ''}`) > 0 || ((intent.tasks || intent.obligations) && t.due && dayDiff(today, t.due) <= 7)));
    for (const task of taskHits.slice(0, 2)) {
      const daysLeft = dayDiff(today, task.due);
      pushFact({
        category: '执行任务', title: task.title, text: `${task.source === 'meeting' ? '会议督办' : '决策执行'}任务「${task.title}」（${task.refTitle || ''}）负责人 ${task.assignee || '未指定'}，截止 ${task.due || '未设定'}，状态 ${task.status || '待办'}${task.due && daysLeft < 0 ? '（已逾期 ' + (-daysLeft) + ' 天）' : ''}`,
        quote: task.quote || task.title || '', locator: '', source: { type: task.source === 'meeting' ? 'meeting-task' : 'decision-task', id: task.id, title: task.title, link: task.source === 'meeting' ? '#/meetings' : '#/decisions?id=' + encodeURIComponent(task.refId || '') },
        version: '任务台账', updated: task.updated || '', modality: '文本',
      });
    }
    const approvalHits = approvals.filter((/** @type {any} */ a) => scoreText(terms, `${a.subject || ''} ${a.action || ''} ${a.recipient || ''}`) > 0 || intent.budget);
    for (const op of approvalHits.slice(0, 1)) {
      pushFact({
        category: '审批', title: op.subject || '待审批操作', text: `待审批操作「${op.subject || op.action || ''}」当前状态 ${op.state || '待审批'}，发起人 ${op.createdBy || ''}${op.recipient ? '，涉及收件方 ' + op.recipient : ''}`,
        quote: String(op.subject || op.action || '').slice(0, 120), locator: '', source: { type: 'approval', id: op.operationId || '', title: op.subject || '待审批操作', link: '#/approvals' },
        version: '审批记录', updated: op.createdAt || '', modality: '文本',
      });
    }

    // 按问题意图保留最相关的事实条目，避免文档字段挤占会议/履约/整改等核心证据
    const categoryPriority = (/** @type {any} */ f) => {
      if (['会议决议', '会议督办', '会议转写'].includes(f.category)) return intent.meetings ? 10 : 5;
      if (f.category === '履约事项') return intent.obligations ? 10 : 6;
      if (['整改任务', '监控事件', '传感器'].includes(f.category)) return intent.rectification ? 10 : 6;
      if (f.category === '决策事项') return intent.decisions ? 10 : 6;
      if (f.category === '执行任务') return intent.tasks ? 9 : 5;
      if (f.category === '文档字段') return intent.budget ? 9 : 6;
      if (f.category === '审批') return 5;
      return 5;
    };
    if (facts.length > limits.facts) {
      facts.sort((a, b) => categoryPriority(b) - categoryPriority(a));
      facts.splice(limits.facts);
    }

    // 推断 1：预算/金额对比
    for (const doc of documents) {
      const budget = (doc.fields || []).find((/** @type {any} */ f) => f.key === 'budgetAmount');
      const total = (doc.fields || []).find((/** @type {any} */ f) => f.key === 'total') || (doc.fields || []).find((/** @type {any} */ f) => f.key === 'amount');
      const paid = (doc.fields || []).find((/** @type {any} */ f) => f.key === 'paidAmount');
      const b = budget && Number(budget.parsed); const t = total && Number(total.parsed); const p = paid && Number(paid.parsed);
      const used = Math.max(Number.isFinite(t) ? t : 0, Number.isFinite(p) ? p : 0);
      if (!Number.isFinite(b) || b <= 0 || used <= 0) continue;
      const basis = (docFactMap[doc.id] || []).slice(0, 3);
      if (used > b) {
        const over = used - b;
        pushInference({ rule: 'budget.overspend', text: `《${doc.title}》${p && p >= t ? '支付' : '合同'}金额 ${used} 元超过预算金额 ${b} 元，超出 ${over} 元（${Math.round((over / b) * 100)}%），需核实预算调整审批。`, basis, basisLabel: '预算与合同金额原文' });
      } else if (used / b >= 0.9) {
        pushInference({ rule: 'budget.nearLimit', text: `《${doc.title}》已使用金额 ${used} 元占预算 ${b} 元的 ${Math.round((used / b) * 100)}%，已临近预算上限。`, basis, basisLabel: '预算与合同金额原文' });
      } else if (intent.budget) {
        pushInference({ rule: 'budget.within', text: `《${doc.title}》${used} 元未超过预算 ${b} 元，剩余 ${b - used} 元。`, basis, basisLabel: '预算与合同金额原文' });
      }
    }
    // 推断 2：履约事项汇总
    const oblFacts = facts.filter((f) => f.category === '履约事项');
    if (oblFacts.length) {
      const overdueCount = oblFacts.filter((f) => /已逾期/.test(f.text)).length;
      pushInference({ rule: 'obligation.due', text: `检索到 ${oblFacts.length} 项未完成履约事项将在 7 天内到期或已逾期，其中逾期 ${overdueCount} 项。`, basis: oblFacts.map((f) => f.id), basisLabel: '履约事项列表' });
    }
    // 推断 3：整改/任务逾期
    const rectFacts = facts.filter((f) => f.category === '整改任务');
    const openTaskFacts = facts.filter((f) => f.category === '执行任务' || f.category === '会议督办');
    if (rectFacts.length + openTaskFacts.length > 0) {
      const overdueCount = [...rectFacts, ...openTaskFacts].filter((f) => /逾期/.test(f.text)).length;
      if (overdueCount > 0) pushInference({ rule: 'task.overdue', text: `发现 ${overdueCount} 项整改/督办任务已逾期，需核实阻塞原因并升级督办。`, basis: [...rectFacts, ...openTaskFacts].map((f) => f.id), basisLabel: '整改与督办任务' });
    }
    // 推断 4：监控事件集中趋势
    const eventFacts = facts.filter((f) => f.category === '监控事件');
    if (eventFacts.length >= 3) {
      pushInference({ rule: 'monitor.trend', text: `可访问范围内近 7 天出现 ${eventFacts.length} 条监控告警，存在集中态势，建议核查重复隐患。`, basis: eventFacts.map((f) => f.id), basisLabel: '监控告警记录' });
    }
    // 推断 5：跨文件金额冲突
    const relList = buildRelations(bundle).filter((r) => r.via === '合同编号一致');
    for (const rel of relList.slice(0, 2)) {
      const a = documents.find((/** @type {any} */ d) => d.id === rel.from.id);
      const b = documents.find((/** @type {any} */ d) => d.id === rel.to.id);
      if (!a || !b) continue;
      const getTotal = (/** @type {any} */ d) => {
        const f = (d.fields || []).find((/** @type {any} */ x) => x.key === 'total') || (d.fields || []).find((/** @type {any} */ x) => x.key === 'amount');
        return f && Number.isFinite(Number(f.parsed)) ? Number(f.parsed) : null;
      };
      const va = getTotal(a); const vb = getTotal(b);
      if (va !== null && vb !== null && va !== vb) {
        pushInference({ rule: 'amount.conflict', text: `《${a.title}》与《${b.title}》合同编号相同但金额不一致（${va} 元 vs ${vb} 元），需核实以哪份为准。`, basis: [...(docFactMap[a.id] || []), ...(docFactMap[b.id] || [])].slice(0, 4), basisLabel: '跨文件金额对比' });
      }
    }
    if (facts.length > 0 && !inferences.length) {
      pushInference({ rule: 'general.summary', text: `根据可访问材料，直接相关的原文事实 ${facts.length} 条、制度依据 ${policies.length} 条；本地规则未发现明确冲突，结论以原文为准。`, basis: facts.slice(0, 3).map((f) => f.id), basisLabel: '可访问原文', confidence: '低' });
    }
    const weighted = applySuggestionWeights(inferences, (bundle && bundle.feedback) || {});
    inferences.splice(0, inferences.length, ...weighted);

    // 待核实事项
    const budgetDocs = documents.filter((/** @type {any} */ d) => (d.fields || []).some((/** @type {any} */ f) => f.key === 'budgetAmount'));
    const amountDocs = documents.filter((/** @type {any} */ d) => (d.fields || []).some((/** @type {any} */ f) => f.key === 'total' || f.key === 'amount' || f.key === 'paidAmount'));
    if (amountDocs.length && !budgetDocs.length) pushVerify('文档中存在金额信息但缺少预算金额，无法判断是否超预算；请提供预算审批文件或预算金额。');
    if (inferences.some((i) => i.rule === 'budget.overspend')) pushVerify('预算是否已调整、超预算是否经过审批需结合预算审批单与决策记录核实。', inferences.filter((i) => i.rule === 'budget.overspend').flatMap((i) => i.basis || []));
    if ((intent.policy || /制度|规定|合规|审批/.test(q)) && policies.length === 0) pushVerify('未检索到可访问的制度依据，请补充制度名称/编号，或确认您是否有权访问对应制度文件。');
    if (inferences.length > 0) pushVerify('以上模型推断基于可访问原文与本地规则生成，正式决定前请由业务负责人核实原始材料与最新版本。', inferences.map((i) => i.id));

    // 追问
    if (q.length < 4 || terms.length === 0 || /^(这个|那个|它|怎么办|然后呢|怎么处理|有什么问题)[？?]?$/.test(q)) {
      followUps.push('请补充要查询的具体业务对象（例如合同/制度名称、会议主题、决策事项或时间范围）。');
    }
    if (facts.length === 0 && policies.length === 0) {
      followUps.push(`在您有权访问的范围内未找到与「${q.slice(0, 30)}」直接相关的材料，请确认对象名称，或上传/关联相应文件后再试。`);
    }
    if (intent.budget && !budgetDocs.length) followUps.push('请提供预算金额所在文件或预算审批单，以便比对合同/付款金额。');
    if (/合同/.test(q) && !docHits.some((/** @type {any} */ h) => /合同|协议/.test(h.doc.title || ''))) followUps.push('请指定具体合同文件名称（例如“采购合同”）后再查询条款或金额。');
    if (intent.meetings && meetingHits.length === 0) followUps.push('未找到相关会议记录，请补充会议主题或日期范围，或确认您是否参会。');
    if (intent.policy && policies.length === 0 && facts.length > 0) followUps.push('请补充需要对照的制度名称、编号或条款范围。');
    const uniqueFollowUps = [...new Set(followUps)].slice(0, 3);
    const needsInfo = facts.length === 0 && policies.length === 0;

    // 多智能体分工
    let agents = null;
    if (options.agents === true || options.multiAgent === true) {
      const primary = docHits[0] && docHits[0].doc;
      if (primary && primary.body) {
        const references = documents.filter((/** @type {any} */ d) => d.id !== primary.id && !standardIds.has(d.id) && d.body).slice(0, 2).map((/** @type {any} */ d) => ({ title: d.title, body: String(d.body).slice(0, 6000) }));
        const analysis = await analyzeAgents(String(primary.body), prefs.agentRoles, references, { title: primary.title, stance: prefs.reviewStance });
        for (const agent of analysis.agents) agent.findings = agent.findings.slice(0, limits.perRole);
        analysis.merged = analysis.agents.flatMap((agent) => agent.findings.map((/** @type {any} */ f, /** @type {number} */ i) => ({ id: `${agent.role}-${i + 1}`, role: agent.role, ...f })));
        agents = { ...analysis, document: { id: primary.id, title: primary.title, link: primary.link || '#/files?id=' + encodeURIComponent(primary.id) }, stance: prefs.reviewStance, roles: analysis.agents.map((a) => a.role) };
      } else {
        uniqueFollowUps.push('未找到可供多角色分析的文件正文，请指定文档名称或上传文件后再进行多智能体分工分析。');
      }
    }

    // 总结
    const topInferenceTexts = inferences.slice(0, 2).map((i) => i.text);
    let conclusion;
    if (needsInfo) conclusion = '信息不足，暂无法给出可靠结论，请根据追问补充材料。';
    else if (topInferenceTexts.length) conclusion = topInferenceTexts.join('；') + (topInferenceTexts.length > 1 ? '' : '');
    else conclusion = `在可访问范围内检索到原文事实 ${facts.length} 条${policies.length ? '、制度依据 ' + policies.length + ' 条' : ''}，详见证据链。`;
    if (!/[。.!?！？]$/.test(conclusion)) conclusion += '。';
    const countsLine = `依据：原文事实 ${facts.length} 条 · 制度依据 ${policies.length} 条 · 模型推断 ${inferences.length} 条 · 待核实 ${toVerify.length} 条`;
    let summary;
    if (prefs.writingStyle === '要点清单') {
      const lines = [`- 结论：${conclusion}`, `- ${countsLine}`];
      if (facts[0]) lines.push(`- 关键原文：《${facts[0].title}》${facts[0].locator ? facts[0].locator + '：' : ''}${String(facts[0].quote || '').slice(0, 80)}`);
      if (policies[0]) lines.push(`- 制度依据：《${policies[0].title}》v${policies[0].revision || 1}${policies[0].effective ? '（生效 ' + policies[0].effective + '）' : ''}`);
      lines.push(`- 方法：本地规则检索与推理（不调用外部模型）· 模板：${prefs.template} · 详略：${prefs.detailLevel}`);
      summary = lines.join('\n');
    } else if (prefs.writingStyle === '正式公文') {
      summary = `经检索现有业务材料，现将有关情况说明如下：${conclusion}\n${countsLine}。以上内容基于可访问材料与本地规则整理，具体以原文为准。\n（模板：${prefs.template} · 详略：${prefs.detailLevel} · 本地规则推理，不调用外部模型）`;
    } else {
      summary = `${conclusion}\n${countsLine}。方法：本地规则检索与推理（不调用外部模型）· 模板：${prefs.template} · 详略：${prefs.detailLevel}${agents ? ' · 已启用多智能体分工' : ''}。`;
    }

    const citations = [...facts, ...policies];
    return {
      question: q, intent: Object.entries(intent).filter(([, on]) => on).map(([key]) => key), needsInfo, summary,
      followUps: uniqueFollowUps, facts, policies, inferences, toVerify, citations,
      ...(agents ? { agents } : {}),
      preferences: prefs, tiers: TIERS, method: '本地规则推理（不调用外部模型）',
      modalitySummary: modalitySummary(bundle), relations: options.withRelations === false ? undefined : buildRelations(bundle),
      generatedAt: new Date().toISOString(), today,
    };
  }

  // ---------- 任务规划模板 ----------
  const PLAN_TEMPLATES = [
    { id: 'review-material', name: '项目评审材料', match: /评审|论证|立项|可研|申报|评审材料/, steps: [
      { title: '汇总项目背景与目标', description: '读取项目相关文档与决策事项，整理背景、目标与约束条件。', tool: 'context.collect', risk: '低' },
      { title: '检索制度依据与历史材料', description: '按目标检索可访问的制度条款、历史会议纪要与同类材料。', tool: 'context.search', risk: '低' },
      { title: '比对预算、合同与会议决议', description: '核对预算/合同金额、履约节点、会议决议与待办，输出差异与风险提示。', tool: 'context.analyze', risk: '中' },
      { title: '生成评审材料草稿', description: '基于证据链生成评审材料结构草稿（仅草稿，需人工确认后使用）。', tool: 'draft.generate', risk: '中' },
      { title: '执行多角色审查并整理问题清单', description: '对主要材料执行法务/财务/合规/信息安全本地规则审查，列出待处理问题。', tool: 'review.check', risk: '中' },
      { title: '形成决策建议（需人工确认）', description: '整理建议与不确定项；不会自动创建正式决定，需在决策支持中心由有权限人员确认。', tool: 'decision.suggest', risk: '高' },
    ] },
    { id: 'contract-review', name: '合同与采购审查', match: /合同|采购|比价|招标|供应商/, steps: [
      { title: '定位合同与采购材料', description: '检索可访问的合同、预算、报价与付款材料。', tool: 'context.collect', risk: '低' },
      { title: '核对金额、预算与付款条款', description: '比对合同金额、预算、支付与验收条件，输出差异。', tool: 'context.search', risk: '低' },
      { title: '扫描履约到期与异常', description: '检查履约节点、合同到期、整改与监控异常并按优先级列出。', tool: 'context.analyze', risk: '中' },
      { title: '执行多角色合同审查', description: '按法务/财务/合规/信息安全分工输出意见与争议点。', tool: 'review.check', risk: '中' },
      { title: '生成谈判/决策建议草稿', description: '整理可执行建议与待核实事项，不自动对外发送或形成正式决定。', tool: 'decision.suggest', risk: '高' },
      { title: '生成通知草稿（仅预览）', description: '起草给相关负责人的提醒文案，需前往协同通信中心人工发送。', tool: 'notify.preview', risk: '中' },
    ] },
    { id: 'meeting-followup', name: '会议决议落实', match: /会议|纪要|决议|督办/, steps: [
      { title: '读取已确认会议决议与任务', description: '汇总可访问会议的已确认纪要、决议与督办任务。', tool: 'context.collect', risk: '低' },
      { title: '核对任务进度与逾期风险', description: '检查未完成任务、截止日期与逾期预测。', tool: 'context.analyze', risk: '中' },
      { title: '生成督办建议清单', description: '按负责人与期限整理督办建议，供人工确认。', tool: 'draft.generate', risk: '中' },
      { title: '生成提醒通知草稿（仅预览）', description: '通知仅预览不发送，需在协同通信中心人工确认后发出。', tool: 'notify.preview', risk: '高' },
    ] },
    { id: 'rectification-review', name: '整改闭环复核', match: /整改|隐患|巡检|监控|告警/, steps: [
      { title: '收集整改任务与关联事件', description: '读取可访问的整改任务、监控事件与传感器状态。', tool: 'context.collect', risk: '低' },
      { title: '扫描逾期与设备异常趋势', description: '检查整改到期/逾期与传感器读数趋势。', tool: 'context.analyze', risk: '低' },
      { title: '汇总复核要点', description: '生成复核要点与关闭建议（需人工确认闭环）。', tool: 'draft.generate', risk: '中' },
    ] },
    { id: 'decision-analysis', name: '决策方案论证', match: /决策|方案|选择|比选|选型/, steps: [
      { title: '收集决策事项与方案', description: '读取决策台账、方案对比与依据。', tool: 'context.collect', risk: '低' },
      { title: '检索制度与历史依据', description: '检索相关制度条款、会议决议与历史材料。', tool: 'context.search', risk: '低' },
      { title: '分析风险与不确定项', description: '汇总金额、履约、合规与执行风险。', tool: 'context.analyze', risk: '中' },
      { title: '生成决策建议草稿', description: '输出建议与依据，不自动形成正式决定。', tool: 'decision.suggest', risk: '高' },
    ] },
    { id: 'generic', name: '通用业务处理', match: /.*/, steps: [
      { title: '明确目标与范围', description: '整理目标、范围、约束与预期产出。', tool: 'context.collect', risk: '低' },
      { title: '收集业务上下文', description: '按权限读取相关文档、会议、决策与任务。', tool: 'context.search', risk: '低' },
      { title: '分析风险与依据', description: '识别到期、预算、整改与任务风险。', tool: 'context.analyze', risk: '中' },
      { title: '形成建议草稿', description: '生成建议与待核实事项（草稿，需人工确认）。', tool: 'draft.generate', risk: '中' },
      { title: '人工确认与后续执行', description: '由负责人在对应业务中心确认后执行。', tool: 'decision.suggest', risk: '高' },
    ] },
  ];

  /**
   * 根据目标生成任务规划草稿（全部步骤默认需人工逐步授权）。
   * @param {string} goal @param {any} [preferences]
   */
  function buildPlan(goal, preferences) {
    const text = String(goal || '').trim();
    const prefs = normalizePreferences(preferences || {});
    const template = PLAN_TEMPLATES.find((t) => t.id !== 'generic' && t.match.test(text)) || PLAN_TEMPLATES.find((t) => t.id === 'generic');
    if (!template) throw new Error('未找到任务规划模板');
    const steps = template.steps.map((step, index) => ({
      seq: index + 1, key: `S${index + 1}`, title: step.title, description: step.description, tool: step.tool, risk: step.risk,
      requiresApproval: true, confirmRequired: step.risk === '高',
    }));
    return { goal: text, templateId: template.id, templateName: template.name, steps, preferences: prefs, note: '规划为草稿：每一步在执行前都需要人工明确授权；高风险步骤需二次确认。' };
  }

  // ---------- 持续质量评测 ----------
  function sampleContractDoc() {
    return {
      id: 'd-contract', title: '采购合同', level: '公开', modality: '文档', owner: 'alice', updated: '2026-12-20', hash: 'contract-v1', link: '#/files?id=d-contract',
      body: '采购合同\n甲方：成都甲科技有限公司\n乙方：四川乙仪器有限公司\n合同金额：500000元\n预算金额：400000元\n付款条件：验收合格后付款。\n交付日期：2026年12月25日',
      fields: [
        { key: 'buyer', label: '甲方', raw: '成都甲科技有限公司', quote: '甲方：成都甲科技有限公司', line: 2, parsed: '成都甲科技有限公司' },
        { key: 'seller', label: '乙方', raw: '四川乙仪器有限公司', quote: '乙方：四川乙仪器有限公司', line: 3, parsed: '四川乙仪器有限公司' },
        { key: 'total', label: '合同金额', raw: '500000元', quote: '合同金额：500000元', line: 4, parsed: 500000 },
        { key: 'budgetAmount', label: '预算金额', raw: '400000元', quote: '预算金额：400000元', line: 5, parsed: 400000 },
      ],
      obligations: [{ kind: '交付', title: '交付/交货', due: '2026-12-25', line: 7, quote: '交付日期：2026年12月25日' }],
    };
  }

  function sampleStandard() {
    return { doc: 's-purchase', id: 's-purchase', title: '采购管理办法', revision: 3, category: '制度', authority: '公司制度', effective: '2026-01-01', expires: '2027-12-31', updated: '2026-01-01', link: '#/files?id=s-purchase', body: '采购管理办法\n第十条 采购金额超过预算的，应当提交预算调整审批。\n第十一条 付款应当以验收合格并取得合规发票为前提。' };
  }

  function sampleBaseBundle(overrides = {}) {
    return {
      today: '2026-12-22',
      documents: [sampleContractDoc(), { id: 'd-invoice', title: '付款申请', level: '公开', modality: '表格', body: '付款申请\n合同编号：HT-2026-001\n合同金额：480000元\n预算金额：400000元', fields: [{ key: 'contractNo', label: '合同编号', raw: 'HT-2026-001', quote: '合同编号：HT-2026-001', line: 2, parsed: 'HT-2026-001' }, { key: 'total', label: '合同金额', raw: '480000元', quote: '合同金额：480000元', line: 3, parsed: 480000 }, { key: 'budgetAmount', label: '预算金额', raw: '400000元', quote: '预算金额：400000元', line: 4, parsed: 400000 }], obligations: [] }],
      standards: [sampleStandard()],
      meetings: [{
        id: 'm-1', title: '采购评审会议', date: '2026-12-18', status: '已结束', agenda: '讨论采购预算与供应商选择',
        decisions: [{ id: 'md-1', text: '会议决定采购预算调整为80万元，并推进验收合格后付款。', quote: '会议决定采购预算调整为80万元，并推进验收合格后付款。', speaker: '张伟' }],
        tasks: [{ id: 'mt-1', title: '提交采购补充协议', assignee: '李娜', due: '2026-12-24', status: '待办', quote: '由李娜负责在下周五前完成合同补充协议' }],
        minutesText: '', transcript: [{ speaker: '张伟', text: '会议决定采购预算调整为80万元。', startMs: 10000 }],
      }],
      decisions: [], obligations: [], rectifications: [], monitorEvents: [], sensors: [], tasks: [], cases: [], approvals: [], preferences: {}, feedback: {},
      ...overrides,
    };
  }

  /** @param {any} value @param {any[]} [out] @param {number} [depth] @returns {string[]} */
  function collectStrings(value, out = [], depth = 0) {
    if (depth > 6 || value === null || value === undefined) return out;
    if (typeof value === 'string') { out.push(value); return out; }
    if (typeof value === 'number' || typeof value === 'boolean') { out.push(String(value)); return out; }
    if (Array.isArray(value)) { for (const item of value) collectStrings(item, out, depth + 1); return out; }
    if (typeof value === 'object') { for (const key of Object.keys(value)) collectStrings(value[key], out, depth + 1); }
    return out;
  }

  /**
   * 校验回答中的引用原文是否真实存在于上下文材料（引用正确率）。
   * @param {any} answer @param {any} bundle
   */
  function verifyCitations(answer, bundle) {
    const hay = collectStrings(bundle).join('\n').replace(/\s+/g, '');
    let total = 0; let correct = 0; const wrong = [];
    for (const item of [...((answer && answer.facts) || []), ...((answer && answer.policies) || [])]) {
      const quote = String((item && item.quote) || '').replace(/\s+/g, '');
      if (quote.length < 2) continue;
      total += 1;
      if (hay.includes(quote)) correct += 1; else wrong.push({ id: item.id, quote: quote.slice(0, 60) });
    }
    return { total, correct, wrong };
  }

  /**
   * 固定样本持续质量评测（离线、可复现）：证据链、不确定性、上下文、主动风险、预测、多智能体、规划、偏好、反馈。
   * @param {{feedbackRows?: any[]}} [options]
   */
  async function runQualitySamples(options = {}) {
    /** @type {any[]} */
    const cases = [];
    let overallFp = 0; let overallFn = 0; let overallTp = 0; let citationTotal = 0; let citationCorrect = 0;
    const record = (/** @type {string} */ id, /** @type {string} */ category, /** @type {string} */ title, /** @type {any[]} */ checks, /** @type {any} */ info = {}) => {
      const errors = checks.filter((c) => !c.pass).map((c) => c.name + (c.detail ? '：' + c.detail : ''));
      const cit = info.citations || { total: 0, correct: 0 };
      citationTotal += cit.total; citationCorrect += cit.correct;
      const tp = Number(info.tp || 0); const fp = Number(info.fp || 0); const fn = Number(info.fn || 0);
      overallTp += tp; overallFp += fp; overallFn += fn;
      cases.push({ id, category, title, passed: checks.every((c) => c.pass), checks, errors, citations: { total: cit.total, correct: cit.correct }, tp, fp, fn });
    };
    const ruleScore = (/** @type {string[]} */ expected, /** @type {string[]} */ actual, /** @type {string[]} */ allow) => {
      const tp = expected.filter((r) => actual.includes(r)).length;
      const fn = expected.filter((r) => !actual.includes(r)).length;
      const fp = actual.filter((r) => !expected.includes(r) && !allow.includes(r)).length;
      return { tp, fn, fp };
    };

    // 1) 证据链问答
    {
      const bundle = sampleBaseBundle();
      const answer = await answerQuestion('采购合同的预算金额和合同金额有没有超预算，依据什么制度？', bundle);
      const cit = verifyCitations(answer, bundle);
      const rules = answer.inferences.map((/** @type {any} */ i) => i.rule);
      const score = ruleScore(['budget.overspend'], rules, ['general.summary']);
      record('evidence-chain', '证据链问答', '预算超支的判断附原文、制度版本与推断/待核实分级', [
        { name: '原文事实含预算与合同金额', pass: answer.facts.some((f) => /预算金额/.test(f.text)) && answer.facts.some((f) => /合同金额/.test(f.text)) },
        { name: '制度依据含版本与生效日期', pass: answer.policies.some((p) => p.revision === 3 && p.effective === '2026-01-01' && p.locator) },
        { name: '模型推断指出超预算 100000 元', pass: answer.inferences.some((i) => i.rule === 'budget.overspend' && /100000/.test(i.text) && /超/.test(i.text)) },
        { name: '存在待核实事项', pass: answer.toVerify.length >= 1 },
        { name: '引用原文全部可回溯', pass: cit.total >= 2 && cit.correct === cit.total, detail: JSON.stringify(cit.wrong) },
      ], { citations: cit, ...score });
    }

    // 2) 不确定性处理
    {
      const bundle = sampleBaseBundle();
      const vague = await answerQuestion('这个怎么办？', bundle);
      const missing = await answerQuestion('采购退货流程是什么？', { ...bundle, documents: [], standards: [], meetings: [], decisions: [], obligations: [], rectifications: [], monitorEvents: [], sensors: [], tasks: [], cases: [], approvals: [] });
      record('uncertainty-followup', '不确定性处理', '信息不足时主动追问且不编造事实', [
        { name: '模糊问题返回追问', pass: vague.followUps.length >= 1 },
        { name: '无材料问题 needsInfo=true', pass: missing.needsInfo === true && missing.followUps.length >= 1 && missing.facts.length === 0 },
        { name: '无材料不生成推断', pass: missing.inferences.length === 0 },
        { name: '无材料结论标明信息不足', pass: /信息不足/.test(missing.summary) },
      ]);
    }

    // 3) 业务上下文关联
    {
      const doc2 = { ...sampleContractDoc(), id: 'd-other', title: '采购合同补充协议', fields: [...sampleContractDoc().fields, { key: 'contractNo', label: '合同编号', raw: 'HT-2026-001', quote: '合同编号：HT-2026-001', line: 8, parsed: 'HT-2026-001' }], obligations: [] };
      const doc1 = { ...sampleContractDoc(), fields: [...sampleContractDoc().fields, { key: 'contractNo', label: '合同编号', raw: 'HT-2026-001', quote: '合同编号：HT-2026-001', line: 8, parsed: 'HT-2026-001' }] };
      const bundle = sampleBaseBundle({ documents: [doc1, doc2] });
      const relations = buildRelations(bundle);
      const answer = await answerQuestion('上次会议关于采购预算的决议是什么？', bundle);
      record('context-relations', '业务上下文关联', '自动识别会议决议与合同编号关联', [
        { name: '相同合同编号的文档自动关联', pass: relations.some((r) => r.via === '合同编号一致') },
        { name: '会议决议被检索为原文事实', pass: answer.facts.some((f) => f.category === '会议决议' && /采购预算调整为80万元/.test(f.text)) },
        { name: '会议决议引用可回溯', pass: verifyCitations(answer, bundle).correct === verifyCitations(answer, bundle).total },
      ], { citations: verifyCitations(answer, bundle) });
    }

    // 4) 主动风险发现（预算 + 履约 + 整改）
    {
      const bundle = sampleBaseBundle({
        obligations: [{ id: 1, title: '采购合同', series: '采购合同', kind: '付款', due: '2026-12-20', quote: '付款条件：验收合格后付款。', line: 6, done: 0, actor: 'alice' }],
        rectifications: [{ id: 'r-1', title: '整改消防通道堵塞', assignee: 'alice', due: '2026-12-21', status: '待整改', eventTitle: '通道堵塞告警' }],
        tasks: [],
      });
      const alerts = detectAlerts(bundle);
      const rules = alerts.map((a) => a.rule);
      const expected = ['budget.overspend', 'obligation.due', 'rectification.overdue'];
      const score = ruleScore(expected, rules, ['doc-obligation:交付:2026-12-25', 'contract.delivery']);
      const cit = verifyCitations({ facts: alerts.flatMap((a) => a.evidence || []).map((e) => ({ quote: e.quote })) }, bundle);
      record('proactive-alerts', '主动风险发现', '预算超支、履约逾期、整改逾期生成带证据的提醒与处理建议', [
        { name: '检出预算超支提醒', pass: alerts.some((a) => a.rule === 'budget.overspend' && a.level === '高') },
        { name: '检出履约逾期提醒', pass: alerts.some((a) => a.rule === 'obligation.due') },
        { name: '检出整改逾期提醒', pass: alerts.some((a) => a.rule === 'rectification.overdue') },
        { name: '每条提醒含证据与处理建议', pass: alerts.every((a) => (a.evidence || []).length >= 1 && a.suggestion) },
        { name: '提醒引用可回溯', pass: cit.total >= 3 && cit.correct === cit.total, detail: JSON.stringify(cit.wrong) },
      ], { citations: cit, ...score });
    }

    // 5) 预测与预警（传感器趋势）
    {
      const bundle = sampleBaseBundle({ documents: [], standards: [], obligations: [], rectifications: [], tasks: [], sensors: [{ id: 's-1', name: '机房温度', zoneId: 'z1', zoneName: '机房', type: '温度', unit: '℃', value: 98, status: '正常', min: 0, max: 100, readings: [{ value: 80 }, { value: 86 }, { value: 92 }, { value: 98 }] }] });
      const alerts = detectAlerts(bundle);
      const trend = predictTrend([80, 86, 92, 98], { min: 0, max: 100 });
      record('forecast-trend', '预测预警', '线性趋势预测传感器读数将在 7 天内超过阈值', [
        { name: '趋势预测识别上升斜率与超限天数', pass: trend.risky && trend.daysToLimit !== null && trend.daysToLimit <= 7 && trend.rising },
        { name: '生成设备异常趋势提醒', pass: alerts.some((a) => a.rule === 'sensor.trend' && a.prediction && a.prediction.daysToLimit <= 7) },
        { name: '提醒附预测概率与依据', pass: alerts.every((a) => a.rule !== 'sensor.trend' || (a.prediction.probability > 0 && /斜率/.test(a.prediction.rationale))) },
      ]);
    }

    // 6) 多智能体分工
    {
      const doc = { ...sampleContractDoc(), body: '采购合同\n甲方：成都甲科技有限公司\n乙方：四川乙仪器有限公司\n合同金额：500000元\n预算金额：400000元\n付款条件：合同签订后支付全部货款。乙方不承担任何责任。\n联系电话：13800138000' };
      const bundle = sampleBaseBundle({ documents: [doc], standards: [] });
      const answer = await answerQuestion('请从法务、财务、合规、信息安全角度审查采购合同风险', bundle, { agents: true });
      const agents = answer.agents;
      record('multi-agent', '多智能体分工', '四个角色并行分析并合并共识与争议', [
        { name: '四个角色均有分析输出', pass: !!agents && agents.roles.length === 4 && agents.agents.every((a) => typeof a.summary === 'string') },
        { name: '合并结果包含多角色发现', pass: !!agents && agents.merged.length >= 2 },
        { name: '存在风险分歧或共识条目', pass: !!agents && (agents.disputes.length >= 1 || agents.consensus.length >= 1) },
        { name: '角色发现引用原文', pass: !!agents && agents.merged.filter((f) => f.quote).every((f) => collectStrings(bundle).join('\n').includes(String(f.quote).slice(0, 10))) },
      ]);
    }

    // 7) 任务规划授权
    {
      const plan = buildPlan('准备项目评审材料', { detailLevel: '标准' });
      record('task-plan', '任务规划授权', '目标拆解为步骤且每步默认待授权、高风险需二次确认', [
        { name: '命中项目评审模板', pass: /评审/.test(plan.templateName) },
        { name: '步骤数量不少于 4 且含工具与风险级别', pass: plan.steps.length >= 4 && plan.steps.every((s) => s.tool && s.risk && s.title) },
        { name: '所有步骤默认需人工授权', pass: plan.steps.every((s) => s.requiresApproval === true) },
        { name: '高风险步骤要求二次确认', pass: plan.steps.some((s) => s.risk === '高' && s.confirmRequired === true) },
      ]);
    }

    // 8) 企业偏好适配
    {
      const bundle = sampleBaseBundle();
      const answer = await answerQuestion('采购合同的预算金额和合同金额有没有超预算？', bundle, { preferences: { writingStyle: '要点清单', detailLevel: '简要', template: '项目评审' } });
      const standard = await answerQuestion('采购合同的预算金额和合同金额有没有超预算？', bundle);
      record('preferences', '偏好适配', '部门/用户偏好改变输出风格与详略而不改变事实依据', [
        { name: '要点清单风格生效', pass: answer.summary.trim().startsWith('- 结论：') },
        { name: '模板名写入输出', pass: answer.preferences.template === '项目评审' && /项目评审/.test(answer.summary) },
        { name: '简要模式限制事实条数', pass: answer.facts.length <= 4 && standard.facts.length >= 1 },
        { name: '两种偏好下推断一致', pass: answer.inferences.map((i) => i.rule).join() === standard.inferences.map((i) => i.rule).join() },
      ]);
    }

    // 9) 反馈学习
    {
      const rows = [
        { rule: 'budget.overspend', verdict: 'rejected', reason: '已补充预算调整审批' },
        { rule: 'budget.overspend', verdict: 'rejected', reason: '重复提醒' },
        { rule: 'obligation.due', verdict: 'adopted' }, { rule: 'obligation.due', verdict: 'adopted' },
      ];
      const stats = aggregateFeedback(rows);
      const bundle = sampleBaseBundle({ obligations: [{ id: 1, title: '采购合同', series: '采购合同', kind: '付款', due: '2026-12-20', quote: '付款条件：验收合格后付款。', done: 0, actor: 'alice' }], feedback: stats });
      const alerts = detectAlerts(bundle);
      const budget = alerts.find((a) => a.rule === 'budget.overspend');
      record('feedback-learning', '反馈学习', '多次驳回的规则被降权并调整建议排序', [
        { name: '被驳回规则降权', pass: stats.weights['budget.overspend'] && stats.weights['budget.overspend'].downgraded === true },
        { name: '被采纳规则提权', pass: stats.weights['obligation.due'] && stats.weights['obligation.due'].weight > 1 },
        { name: '提醒附带降权标记', pass: !!budget && budget.downgraded === true },
        { name: '采纳率统计正确', pass: stats.total === 4 && stats.adopted === 2 && stats.rejected === 2 && Math.abs(stats.adoptionRate - 0.5) < 0.001 },
      ]);
    }

    // 汇总
    const humanRows = (options.feedbackRows || []).filter((r) => r && VERDICTS.includes(r.verdict));
    const human = aggregateFeedback(humanRows);
    /** @type {Record<string, any>} */
    const categories = {};
    for (const c of cases) {
      let cat = categories[c.category];
      if (!cat) cat = categories[c.category] = { total: 0, passed: 0, accuracy: 0, citations: { total: 0, correct: 0, rate: null }, tp: 0, fp: 0, fn: 0 };
      cat.total += 1; if (c.passed) cat.passed += 1;
      cat.citations.total += c.citations.total; cat.citations.correct += c.citations.correct;
      cat.tp += c.tp; cat.fp += c.fp; cat.fn += c.fn;
    }
    for (const key of Object.keys(categories)) {
      const cat = categories[key];
      cat.accuracy = Math.round((cat.passed / cat.total) * 1000) / 1000;
      cat.citations.rate = cat.citations.total ? Math.round((cat.citations.correct / cat.citations.total) * 1000) / 1000 : null;
    }
    const passed = cases.filter((c) => c.passed).length;
    const precision = overallTp + overallFp ? overallTp / (overallTp + overallFp) : null;
    const recall = overallTp + overallFn ? overallTp / (overallTp + overallFn) : null;
    const summary = {
      total: cases.length, passed, accuracy: Math.round((passed / cases.length) * 1000) / 1000,
      falsePositives: overallFp, falseNegatives: overallFn, tp: overallTp,
      precision: precision === null ? null : Math.round(precision * 1000) / 1000,
      recall: recall === null ? null : Math.round(recall * 1000) / 1000,
      citations: { total: citationTotal, correct: citationCorrect, rate: citationTotal ? Math.round((citationCorrect / citationTotal) * 1000) / 1000 : null },
      humanAdoption: { total: human.total, adopted: human.adopted, modified: human.modified, rejected: human.rejected, rate: human.total ? human.adoptionRate : null },
      categories,
      method: '固定合成样本 + 本地规则推理（离线可复现，不代表真实业务准确率）',
    };
    return { generatedAt: new Date().toISOString(), summary, cases };
  }

  const api = {
    TIERS, AGENT_ROLES, RISK_RANK, ALERT_LEVELS, LEVEL_RANK, STYLES, STANCES, DETAILS, TEMPLATES, TONES, VERDICTS,
    PREF_DEFAULTS, PLAN_TEMPLATES,
    todayIso, dayDiff, addDays, norm, extractTerms, scoreText, lineAt, excerptLines, classifyModality, modalitySummary,
    normalizePreferences, buildRelations, aggregateFeedback, applySuggestionWeights, weightFor, predictTrend,
    detectAlerts, analyzeAgents, mergeAgents, localRoleFindings, answerQuestion, buildPlan,
    verifyCitations, runQualitySamples,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeIntel = api;
})();
