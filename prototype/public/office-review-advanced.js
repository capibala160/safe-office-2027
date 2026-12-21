'use strict';

// 企业级专业审查引擎（v0.79，浏览器与 Node 共用，UMD）：
//   文档分类、跨文件一致性核对、缺失条款检测、合同立场审查、五级风险与维度评分、
//   修改前后风险增量（自动复审/版本对比）、审查反馈学习（按人工采纳/驳回统计调整风险级别）。
(function () {
  const LEVELS = ['严重', '高', '中', '低', '提示'];
  /** @type {Record<string, number>} */
  const RANK = { 严重: 5, 高: 4, 中: 3, 低: 2, 提示: 1 };
  /** @type {Record<string, number>} */
  const WEIGHT = { 严重: 25, 高: 12, 中: 6, 低: 2, 提示: 0.5 };
  const DIMENSIONS = ['合规性', '完整性', '准确性', '规范性'];
  /** @type {Record<string, number>} */
  const DIMENSION_WEIGHT = { 合规性: 0.3, 完整性: 0.25, 准确性: 0.3, 规范性: 0.15 };

  /** @param {any} risk */
  function normalizeRisk(risk) {
    const value = String(risk || '').trim();
    if (LEVELS.includes(value)) return value;
    if (value === '待核实' || value === '中风险' || value === '中等') return '中';
    if (value === '高' || value === '高风险') return '高';
    if (value === '严重' || value === '致命') return '严重';
    if (value === '低' || value === '低风险') return '低';
    return '提示';
  }

  /** 阻断送审的级别：严重 / 高 / 中（旧数据“待核实”归入中）。 @param {any} risk */
  function isBlocking(risk) {
    return ['严重', '高', '中'].includes(normalizeRisk(risk));
  }

  /** @param {string} risk @param {number} steps */
  function downgrade(risk, steps = 1) {
    const index = LEVELS.indexOf(normalizeRisk(risk));
    return LEVELS[Math.min(LEVELS.length - 1, index + steps)];
  }

  /** @param {string} body @param {number} start */
  function lineOf(body, start) {
    return body.slice(0, start).split('\n').length;
  }

  /** 文档末尾锚点：用于“缺失条款/全文性问题”这类没有具体原文位置的发现。 @param {string} body */
  function anchorEnd(body) {
    const trimmedEnd = body.replace(/\s+$/, '');
    const match = /(?:^|\n)([^\n]*\S[^\n]*)$/.exec(trimmedEnd);
    if (match && match[1].trim()) {
      const start = trimmedEnd.length - match[1].length;
      const quote = body.slice(start, Math.min(body.length, start + 180));
      return { start, quote, line: lineOf(body, start) };
    }
    return { start: 0, quote: body.slice(0, 1), line: 1 };
  }

  // ---------- 金额、日期、数量解析 ----------
  /** @type {Record<string, number>} */
  const CN_DIGITS = { 零: 0, 〇: 0, 壹: 1, 一: 1, 贰: 2, 二: 2, 两: 2, 叁: 3, 三: 3, 肆: 4, 四: 4, 伍: 5, 五: 5, 陆: 6, 六: 6, 柒: 7, 七: 7, 捌: 8, 八: 8, 玖: 9, 九: 9 };

  /** 解析中文大写/小写金额（支持 元/圆/角/分/整、万、亿）。 @param {string} text */
  function parseChineseAmount(text) {
    const cleaned = String(text || '').replace(/^[人民币￥¥\s]+/, '').replace(/[整正\s]+$/g, '');
    if (!cleaned || !/[零〇壹贰叁肆伍陆柒捌玖一二三四五六七八九两]/.test(cleaned)) return null;
    let total = 0;
    let section = 0;
    let number = 0;
    let digit = 0;
    let seen = false;
    let fraction = 0;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (ch in CN_DIGITS) { digit = CN_DIGITS[ch]; seen = true; continue; }
      if (ch === '拾' || ch === '十') { number += (seen ? digit : 1) * 10; digit = 0; seen = false; continue; }
      if (ch === '佰' || ch === '百') { number += digit * 100; digit = 0; seen = false; continue; }
      if (ch === '仟' || ch === '千') { number += digit * 1000; digit = 0; seen = false; continue; }
      if (ch === '万') { section = (section + number + digit) * 10000; number = 0; digit = 0; seen = false; continue; }
      if (ch === '亿') { total = (total + section + number + digit) * 100000000; section = 0; number = 0; digit = 0; seen = false; continue; }
      if (ch === '元' || ch === '圆') { section += number + digit; number = 0; digit = 0; seen = false; continue; }
      if (ch === '角') { fraction += digit * 0.1; digit = 0; seen = false; continue; }
      if (ch === '分') { fraction += digit * 0.01; digit = 0; seen = false; continue; }
      return null;
    }
    const value = total + section + number + digit + fraction;
    return value > 0 ? Math.round(value * 100) / 100 : null;
  }

  /** 解析金额文本为“元”。 @param {string} raw */
  function parseAmount(raw) {
    const text = String(raw || '').normalize('NFKC').replace(/,/g, '');
    const paren = /[（(]\s*小写\s*[)）]\s*[￥¥]?\s*([\d.]+)/.exec(text);
    if (paren) { const value = Number(paren[1]); if (Number.isFinite(value)) return Math.round(value * 100) / 100; }
    const tenThousand = /([￥¥]?)\s*([\d]+(?:\.\d+)?)\s*万/.exec(text);
    if (tenThousand) { const value = Number(tenThousand[2]); if (Number.isFinite(value)) return Math.round(value * 10000 * 100) / 100; }
    const arabic = /[￥¥]?\s*([\d]+(?:\.\d+)?)/.exec(text);
    if (arabic) { const value = Number(arabic[1]); if (Number.isFinite(value)) return Math.round(value * 100) / 100; }
    return parseChineseAmount(text);
  }

  /** @param {string} raw */
  function parsePercent(raw) {
    const text = String(raw || '').normalize('NFKC');
    const numeric = /([\d]+(?:\.\d+)?)\s*%/.exec(text);
    if (numeric) return Number(numeric[1]);
    const chinese = /百分之([零〇壹贰叁肆伍陆柒捌玖一二三四五六七八九十两]+)/.exec(text);
    if (chinese) {
      let value = 0;
      const token = chinese[1];
      if (token.includes('十')) {
        const [left, right] = token.split('十');
        value = (left ? CN_DIGITS[left] || 0 : 1) * 10 + (right ? CN_DIGITS[right] || 0 : 0);
      } else value = CN_DIGITS[token] ?? NaN;
      return Number.isFinite(value) ? value : null;
    }
    return null;
  }

  /** @param {string} raw */
  function parseQuantity(raw) {
    const text = String(raw || '').normalize('NFKC');
    const match = /([\d]+(?:\.\d+)?)\s*([^\d\s.,，。；;]{0,4})/.exec(text);
    if (!match) return null;
    return { value: Number(match[1]), unit: match[2].replace(/[（）()]/g, '') };
  }

  /** @param {string} raw */
  function parseDate(raw) {
    const text = String(raw || '').normalize('NFKC');
    const match = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/.exec(text);
    if (!match) return null;
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { year, month, day, iso: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
  }

  /** @param {string} text */
  function normalizeParty(text) {
    return String(text || '').normalize('NFKC').replace(/[（(][^）)]*[）)]/g, '')
      .replace(/(?:以下简称|简称)[^\s，。；]*/g, '').replace(/[\s:：,，。；;]/g, '').slice(0, 60);
  }

  // ---------- 文档分类 ----------
  // 合同/通知/报告的文种关键词在普通文本中也常见，仅作标题信号；正文字段信号需达到数量阈值才判定。
  const DOC_DEFS = {
    合同: { title: /合同|协议|契约/, body: [/甲方|乙方|买方|卖方|需方|供方|委托方|受托方|采购方|供应商/, /违约|履行|生效|解除|争议解决|仲裁|法院|管辖/, /签订|签署|盖章|合同编号|合同期限/, /价款|货款|付款|交付|验收/] },
    报价单: { title: /报价单|报价表|报价书/, body: [/报价单|报价表|报价书|询价单|报价/, /单价|数量|总价|合计金额/, /有效期|报价有效期|报价日期/, /规格|型号|产品名称|服务内容/] },
    发票: { title: /发票/, body: [/发票|增值税/, /发票代码|发票号码|开票日期|校验码/, /税额|税率|价税合计/, /购买方|销售方|开票方|销方|购方/] },
    验收单: { title: /验收单|验收报告|验收记录|验收确认/, body: [/验收单|验收报告|验收记录|验收确认/, /验收结论|验收意见|验收结果/, /到货|交付|安装|调试|数量/, /验收人|验收日期|签字/] },
    请示: { title: /请示/, body: [/请示/, /妥否|请批示|请批复|当否|是否妥当/, /关于.{0,40}的请示/, /上级|主管部门|领导/] },
    通知: { title: /通知|通告/, body: [/各部门|各单位|各科室|全体员工/, /特此通知|请遵照执行|请认真贯彻|自.{0,12}起(?:施行|执行)/, /联系人|联系电话|附件/] },
    报告: { title: /报告/, body: [/现将|汇报如下|工作报告|情况报告/, /特此报告/, /主送|落款|日期/] },
    制度: { title: /管理办法|管理制度|实施细则|规定|章程|规范/, body: [/管理办法|管理制度|实施细则|总则|附则/, /第一条|第1条|总则|附则/, /适用范围|施行|解释|修订/, /员工|部门|公司|单位/] },
  };

  /** @param {string} title @param {string} body */
  function classifyDocument(title = '', body = '') {
    const head = String(title || '');
    const text = (title + '\n' + (body || '')).slice(0, 6000);
    /** @type {{type:string, hits:number, titleHit:boolean, evidence:string[]}[]} */
    const ranked = [];
    for (const [type, def] of Object.entries(DOC_DEFS)) {
      const titleHit = def.title.test(head);
      let hits = 0;
      const evidence = [];
      for (const pattern of def.body) {
        const match = pattern.exec(text);
        if (match) { hits += 1; evidence.push(match[0]); }
      }
      ranked.push({ type, hits, titleHit, evidence });
    }
    const qualifies = (/** @type {{hits:number,titleHit:boolean}} */ item) => item.titleHit ? item.hits >= 1 : item.hits >= 2;
    const clear = ranked.filter(qualifies).sort((a, b) => (b.hits + (b.titleHit ? 2 : 0)) - (a.hits + (a.titleHit ? 2 : 0)));
    const best = clear[0];
    if (!best) return { type: '其他', score: 0, confidence: Number(Math.min(0.3, (ranked[0]?.hits || 0) / 10).toFixed(2)), evidence: [] };
    const score = best.hits + (best.titleHit ? 2 : 0);
    // 两个类型得分接近且无法拉开差距时判为其他，避免误分类
    const runner = clear[1];
    const ambiguous = runner && (runner.hits + (runner.titleHit ? 2 : 0)) >= score && best.hits < 3 && !best.titleHit;
    if (ambiguous) return { type: '其他', score, confidence: 0.3, evidence: [] };
    return { type: best.type, score, confidence: Math.min(1, Number((score / 5).toFixed(2))), evidence: best.evidence };
  }

  // ---------- 字段抽取 ----------
  const FIELD_DEFS = [
    { key: 'contractNo', labels: ['合同编号', '合同号', '协议编号', '采购编号', '项目编号'], type: 'text', severity: '高' },
    { key: 'buyer', labels: ['甲方', '买方', '需方', '采购方', '委托方', '发包方', '购买方', '采购人', '付款方'], type: 'party', severity: '严重' },
    { key: 'seller', labels: ['乙方', '卖方', '供方', '供应商', '受托方', '承包方', '销售方', '服务方', '开票方', '收款方', '供货方', '销方', '出租方'], type: 'party', severity: '严重' },
    { key: 'total', labels: ['合同总金额', '合同总额', '合同总价', '合同金额', '报价总额', '报价总价', '报价金额', '价税合计', '含税总价', '含税金额', '总金额', '总价款', '总价', '总计', '合计金额', '合计'], type: 'amount', severity: '严重' },
    { key: 'amount', labels: ['金额'], type: 'amount', severity: '高' },
    { key: 'untaxed', labels: ['不含税金额', '不含税价', '未税金额', '不含税合计', '金额（不含税）'], type: 'amount', severity: '高' },
    { key: 'tax', labels: ['税额', '增值税额', '税金', '税款'], type: 'amount', severity: '高' },
    { key: 'rate', labels: ['税率', '增值税率', '征收率'], type: 'percent', severity: '高' },
    { key: 'unitPrice', labels: ['含税单价', '不含税单价', '单价'], type: 'amount', severity: '中' },
    { key: 'quantity', labels: ['合计数量', '采购数量', '交付数量', '供货数量', '验收数量', '到货数量', '总计数量', '数量'], type: 'quantity', severity: '高' },
    { key: 'signDate', labels: ['签署日期', '签订日期', '签约日期', '合同日期', '签订时间', '签署时间'], type: 'date', severity: '中' },
    { key: 'invoiceDate', labels: ['开票日期', '发票日期'], type: 'date', severity: '中' },
    { key: 'deliveryDate', labels: ['交付日期', '交货日期', '到货日期', '交付时间', '交货时间', '供货日期'], type: 'date', severity: '中' },
    { key: 'acceptDate', labels: ['验收日期', '验收时间'], type: 'date', severity: '中' },
    { key: 'quoteDate', labels: ['报价日期', '报价时间'], type: 'date', severity: '中' },
    { key: 'acceptResult', labels: ['验收结论', '验收意见', '验收结果'], type: 'text', severity: '高' },
    { key: 'paymentTerms', labels: ['付款条件', '付款方式', '付款期限', '支付方式', '结算方式', '账期'], type: 'text', severity: '中' },
  ];
  /** @type {Record<string, string>} */
  const FIELD_LABEL = { contractNo: '编号', buyer: '买方/甲方', seller: '卖方/乙方', total: '金额', untaxed: '不含税金额', tax: '税额', rate: '税率', unitPrice: '单价', quantity: '数量', signDate: '签署日期', invoiceDate: '开票日期', deliveryDate: '交付日期', acceptDate: '验收日期', quoteDate: '报价日期', acceptResult: '验收结论', paymentTerms: '付款条件' };
  const ALL_FIELD_LABELS = FIELD_DEFS.flatMap(def => def.labels);
  /** @type {{def:any, pattern:RegExp}[] | null} */
  let fieldRegexes = null;
  function getFieldRegexes() {
    if (fieldRegexes) return fieldRegexes;
    fieldRegexes = [];
    for (const def of FIELD_DEFS) {
      const labels = [...def.labels].sort((a, b) => b.length - a.length).map(label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const pattern = new RegExp('(' + labels.join('|') + ')\\s*(?:[（(]\\s*(?:大写|小写|人民币|含税|不含税)\\s*[)）])?\\s*(?:为|是|共计|合计)?\\s*[:：]?\\s*([^\\n，。；;,]{1,55})', 'g');
      fieldRegexes.push({ def, pattern });
    }
    return fieldRegexes;
  }

  /** @param {string} body */
  function extractFields(body) {
    const entries = [];
    // 发票/报价语境：存在“价税合计/含税金额”时，单列的“金额”视为不含税金额；否则视为总金额。
    for (const { def, pattern } of getFieldRegexes()) {
      pattern.lastIndex = 0;
      for (const match of body.matchAll(pattern)) {
        const rawValue = match[2].trim();
        if (!rawValue) continue;
        const label = match[1];
        const before = body.slice(Math.max(0, match.index - 8), match.index);
        if (ALL_FIELD_LABELS.some(other => other.length > label.length && other.endsWith(label) && (before + label).endsWith(other))) continue;
        // “甲方为买方，乙方为卖方”这类定义句不作为名称参与比对
        if (def.type === 'party' && /^(?:为)?(?:买方|卖方|供方|需方|委托方|受托方|采购方|供应商)[，。；,;]?$/.test(rawValue.replace(/^为/, ''))) continue;
        const start = match.index;
        const quote = match[0].slice(0, 180);
        /** @type {any} */
        const entry = { key: def.key, label, raw: rawValue, start, quote, line: lineOf(body, start), severity: def.severity };
        if (def.type === 'amount') entry.parsed = parseAmount(rawValue);
        else if (def.type === 'percent') entry.parsed = parsePercent(rawValue);
        else if (def.type === 'quantity') entry.parsed = parseQuantity(rawValue);
        else if (def.type === 'date') entry.parsed = parseDate(rawValue);
        else if (def.type === 'party') entry.parsed = normalizeParty(rawValue);
        else entry.parsed = rawValue.replace(/\s+/g, '');
        entries.push(entry);
      }
    }
    if (!entries.some(entry => entry.key === 'untaxed')) {
      const hasGross = entries.some(entry => entry.key === 'total');
      for (const entry of entries) {
        if (entry.key !== 'amount') continue;
        entry.key = hasGross ? 'untaxed' : 'total';
      }
    }
    return entries;
  }

  /** @param {any[]} entries @param {string} key */
  function firstEntry(entries, key) {
    return entries.find(entry => entry.key === key && entry.parsed !== null && entry.parsed !== undefined);
  }

  /** @param {any} entry @param {any} other */
  function sameValue(entry, other) {
    const key = entry.key;
    if (key === 'total' || key === 'untaxed' || key === 'tax' || key === 'unitPrice') {
      if (typeof entry.parsed !== 'number' || typeof other.parsed !== 'number') return String(entry.parsed) === String(other.parsed);
      return Math.abs(entry.parsed - other.parsed) <= 0.01;
    }
    if (key === 'rate') return entry.parsed === other.parsed;
    if (key === 'quantity') {
      if(!entry.parsed || !other.parsed) return true;
      const sameUnit = !entry.parsed.unit || !other.parsed.unit || entry.parsed.unit === other.parsed.unit;
      return entry.parsed.value === other.parsed.value && sameUnit;
    }
    if (key === 'signDate' || key === 'invoiceDate' || key === 'deliveryDate' || key === 'acceptDate' || key === 'quoteDate') {
      return entry.parsed && other.parsed && entry.parsed.iso === other.parsed.iso;
    }
    return String(entry.parsed) === String(other.parsed);
  }

  /** @param {string} body @param {number} start */
  function anchorText(body, start) {
    return { start, quote: body.slice(start, Math.min(body.length, start + 180)), line: lineOf(body, start) };
  }

  /** @param {string} body @param {RegExp} pattern */
  function findAnchor(body, pattern) {
    const match = pattern.exec(body);
    return match ? anchorText(body, match.index) : null;
  }

  /** @param {any} entry @param {string} title @param {string} type @param {string} docId */
  function citeEntry(entry, title, type, docId) {
    return { kind: '对照材料', doc: docId || '', title: title || '未命名材料', docType: type || '', line: entry.line, offset: entry.start, quote: (entry.quote || '').slice(0, 160) };
  }

  /** @param {any} entry */
  function displayValue(entry) {
    if (!entry) return '（未载明）';
    if (entry.key === 'total' || entry.key === 'untaxed' || entry.key === 'tax' || entry.key === 'unitPrice') return typeof entry.parsed === 'number' ? entry.parsed + ' 元' : entry.raw;
    if (entry.key === 'rate') return (entry.parsed ?? entry.raw) + '%';
    if (entry.key === 'quantity') return entry.parsed ? entry.parsed.value + (entry.parsed.unit || '') : entry.raw;
    if (['signDate', 'invoiceDate', 'deliveryDate', 'acceptDate', 'quoteDate'].includes(entry.key)) return entry.parsed?.iso || entry.raw;
    return entry.parsed || entry.raw;
  }

  /** 跨文件关联审查：字段一致性、单价×数量、发票税额、验收数量/结论、日期先后。
   * @param {string} body @param {any[]} references @param {{title?:string, docType?:string, docId?:string}} [options] */
  function crossReview(body, references, options = {}) {
    const title = options.title || '';
    const docId = options.docId || '';
    const type = options.docType || classifyDocument(title, body).type;
    const current = { id: docId, title: title || '本文档', type, body, fields: extractFields(body) };
    const others = (references || []).filter(Boolean).map((doc, index) => {
      const docTitle = doc.title || '参考材料' + (index + 1);
      return { id: doc.id || doc.doc || '', title: docTitle, type: classifyDocument(docTitle, doc.body || '').type, body: doc.body || '', fields: extractFields(doc.body || '') };
    });
    /** @type {any[]} */
    const findings = [];
    const seen = new Set();
    const push = (/** @type {any} */ finding) => {
      const key = [finding.rule, finding.start, finding.issue, (finding.crossDocs || []).join(',')].join('|');
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ role: '跨文件', kind: '跨文件', line: lineOf(body, finding.start), ...finding });
    };
    const endAnchor = anchorEnd(body);

    // 1) 当前文档与每份对照材料的同名字段比对
    for (const ref of others) {
      for (const def of FIELD_DEFS) {
        const mine = firstEntry(current.fields, def.key);
        const theirs = firstEntry(ref.fields, def.key);
        // 合同与发票的金额关系、合同与验收单的数量关系由专门规则判定（发票可分期、验收可部分）
        if (def.key === 'total' && ((current.type === '合同' && ref.type === '发票') || (current.type === '发票' && ref.type === '合同'))) continue;
        if (def.key === 'quantity' && (current.type === '验收单' || ref.type === '验收单')) continue;
        if (!mine || !theirs || sameValue(mine, theirs)) continue;
        const anchor = anchorText(body, mine.start);
        const context = ref.type ? '《' + ref.title + '》（' + ref.type + '）' : '《' + ref.title + '》';
        push({
          ...anchor, issue: mine.label + '存在不同表述', risk: def.severity, rule: 'cross.field.' + def.key,
          basis: context + '第 ' + theirs.line + ' 行「' + theirs.raw + '」与本文第 ' + mine.line + ' 行「' + mine.raw + '」不一致（本文 ' +
            displayValue(mine) + '，对照材料 ' + displayValue(theirs) + '）。请确认是否为同一事项、单位与版本。',
          citations: [citeEntry(mine, current.title, current.type, current.id), citeEntry(theirs, ref.title, ref.type, ref.id)],
          crossDocs: [current.title, ref.title],
        });
      }
    }

    // 2) 报价/发票内部计算核对（当前文档与对照材料）
    const all = [current, ...others];
    for (const doc of all) {
      const unit = firstEntry(doc.fields, 'unitPrice');
      const quantity = firstEntry(doc.fields, 'quantity');
      const total = firstEntry(doc.fields, 'total');
      const isQuote = doc.type === '报价单' || /报价/.test(doc.title);
      if (isQuote && unit && quantity && total && quantity.parsed && typeof unit.parsed === 'number' && typeof total.parsed === 'number') {
        const expected = Math.round(unit.parsed * quantity.parsed.value * 100) / 100;
        if (Math.abs(expected - total.parsed) > 1) {
          const target = doc === current ? anchorText(body, total.start) : anchorText(body, (firstEntry(current.fields, 'total') || endAnchor).start);
          push({
            ...target, issue: '报价金额与单价×数量不符', risk: '严重', rule: 'cross.quoteArithmetic',
            basis: '《' + doc.title + '》单价 ' + unit.parsed + ' 元 × 数量 ' + quantity.parsed.value + quantity.parsed.unit + ' = ' + expected + ' 元，与' +
              (doc === current ? '本文' : '材料') + '总价 ' + total.parsed + ' 元不一致。',
            citations: [citeEntry(unit, doc.title, doc.type, doc.id), citeEntry(quantity, doc.title, doc.type, doc.id), citeEntry(total, doc.title, doc.type, doc.id)],
            crossDocs: [doc.title],
          });
        }
      }
      const untaxed = firstEntry(doc.fields, 'untaxed');
      const rate = firstEntry(doc.fields, 'rate');
      const tax = firstEntry(doc.fields, 'tax');
      const isInvoice = doc.type === '发票' || /发票/.test(doc.title);
      if (isInvoice && untaxed && rate && tax && typeof untaxed.parsed === 'number' && typeof tax.parsed === 'number' && typeof rate.parsed === 'number') {
        const expected = Math.round(untaxed.parsed * rate.parsed) / 100;
        if (Math.abs(expected - tax.parsed) > 1) {
          const target = doc === current ? anchorText(body, tax.start) : anchorText(body, (firstEntry(current.fields, 'tax') || endAnchor).start);
          push({
            ...target, issue: '发票税额与税率计算不符', risk: '高', rule: 'cross.invoiceTax',
            basis: '《' + doc.title + '》不含税金额 ' + untaxed.parsed + ' 元 × 税率 ' + rate.parsed + '% = ' + expected + ' 元，与税额 ' + tax.parsed + ' 元不一致。',
            citations: [citeEntry(untaxed, doc.title, doc.type, doc.id), citeEntry(rate, doc.title, doc.type, doc.id), citeEntry(tax, doc.title, doc.type, doc.id)],
            crossDocs: [doc.title],
          });
        }
      }
      if (isInvoice && untaxed && tax && total && typeof untaxed.parsed === 'number' && typeof tax.parsed === 'number' && typeof total.parsed === 'number') {
        if (Math.abs(untaxed.parsed + tax.parsed - total.parsed) > 1) {
          const target = doc === current ? anchorText(body, total.start) : anchorText(body, (firstEntry(current.fields, 'total') || endAnchor).start);
          push({
            ...target, issue: '价税合计不等于不含税金额加税额', risk: '高', rule: 'cross.invoiceTotal',
            basis: '《' + doc.title + '》' + untaxed.parsed + ' 元 + 税额 ' + tax.parsed + ' 元 = ' + Math.round((untaxed.parsed + tax.parsed) * 100) / 100 + ' 元，与价税合计 ' + total.parsed + ' 元不一致。',
            citations: [citeEntry(untaxed, doc.title, doc.type, doc.id), citeEntry(tax, doc.title, doc.type, doc.id), citeEntry(total, doc.title, doc.type, doc.id)],
            crossDocs: [doc.title],
          });
        }
      }
    }

    // 3) 发票金额超过合同金额 / 验收数量超过合同数量 / 验收不合格
    const contractDoc = all.find(doc => doc.type === '合同') || current;
    const contractTotal = firstEntry(contractDoc.fields, 'total');
    const invoiceAnchor = () => {
      if (current.type === '发票') {
        const ownTotal = firstEntry(current.fields, 'total');
        if (ownTotal) return anchorText(body, ownTotal.start);
      }
      if (contractDoc === current && contractTotal) return anchorText(body, contractTotal.start);
      const curTotal = firstEntry(current.fields, 'total');
      return curTotal ? anchorText(body, curTotal.start) : endAnchor;
    };
    for (const doc of all) {
      if (doc.type !== '发票' || doc === contractDoc) continue;
      const invTotal = firstEntry(doc.fields, 'total');
      if (!contractTotal || !invTotal || typeof invTotal.parsed !== 'number' || typeof contractTotal.parsed !== 'number') continue;
      if (invTotal.parsed > contractTotal.parsed + 0.01) {
        push({
          ...invoiceAnchor(), issue: '发票金额超过合同金额', risk: '严重', rule: 'cross.invoiceOverContract',
          basis: '《' + doc.title + '》金额 ' + invTotal.parsed + ' 元超过合同金额 ' + contractTotal.parsed + ' 元，超出 ' + Math.round((invTotal.parsed - contractTotal.parsed) * 100) / 100 + ' 元。',
          citations: [citeEntry(contractTotal, contractDoc.title, contractDoc.type, contractDoc.id), citeEntry(invTotal, doc.title, doc.type, doc.id)],
          crossDocs: [contractDoc.title, doc.title],
        });
      } else if (invTotal.parsed < contractTotal.parsed - 0.01) {
        push({
          ...invoiceAnchor(), issue: '发票金额小于合同金额，请核对是否分期开票', risk: '中', rule: 'cross.invoiceLessContract',
          basis: '《' + doc.title + '》金额 ' + invTotal.parsed + ' 元小于合同金额 ' + contractTotal.parsed + ' 元，差额 ' + Math.round((contractTotal.parsed - invTotal.parsed) * 100) / 100 + ' 元；如为分期开票请补充说明，否则可能存在少开或漏开。',
          citations: [citeEntry(contractTotal, contractDoc.title, contractDoc.type, contractDoc.id), citeEntry(invTotal, doc.title, doc.type, doc.id)],
          crossDocs: [contractDoc.title, doc.title],
        });
      }
    }
    const contractQuantity = firstEntry(contractDoc.fields, 'quantity');
    for (const ref of all) {
      if (ref.type !== '验收单') continue;
      const accepted = firstEntry(ref.fields, 'quantity');
      if (contractQuantity && accepted && contractQuantity.parsed && accepted.parsed && accepted.parsed.value > contractQuantity.parsed.value) {
        const base = contractDoc === current ? contractQuantity : endAnchor;
        push({
          ...(contractDoc === current ? anchorText(body, contractQuantity.start) : anchorText(body, base.start)),
          issue: '验收数量超过合同数量', risk: '严重', rule: 'cross.acceptOverQuantity',
          basis: '《' + ref.title + '》验收数量 ' + accepted.parsed.value + (accepted.parsed.unit || '') + ' 超过合同数量 ' + contractQuantity.parsed.value + (contractQuantity.parsed.unit || '') + '。',
          citations: [citeEntry(contractQuantity, contractDoc.title, contractDoc.type, contractDoc.id), citeEntry(accepted, ref.title, ref.type, ref.id)],
          crossDocs: [contractDoc.title, ref.title],
        });
      }
      const result = firstEntry(ref.fields, 'acceptResult') || ref.fields.find(entry => entry.key === 'acceptResult');
      if (result && /不合格|未通过|不通过|未达标|整改|返工/.test(result.raw)) {
        const anchor = findAnchor(body, /验收[^。\n]{0,12}/) || endAnchor;
        push({
          ...(anchor ? anchorText(body, anchor.start) : endAnchor), issue: '验收结论为不合格或未通过', risk: '高', rule: 'cross.acceptFailed',
          basis: '《' + ref.title + '》验收结论「' + result.raw + '」，与付款/结算条件可能冲突，请核对是否满足付款前提。',
          citations: [citeEntry(result, ref.title, ref.type, ref.id)],
          crossDocs: [ref.title],
        });
      }
    }

    // 4) 跨文档日期先后
    const dated = [];
    for (const doc of all) {
      for (const key of ['quoteDate', 'signDate', 'deliveryDate', 'acceptDate', 'invoiceDate']) {
        const entry = firstEntry(doc.fields, key);
        if (entry && entry.parsed) dated.push({ doc, entry, key });
      }
    }
    const pairs = [
      ['signDate', 'invoiceDate', '开票日期早于合同签署日期', '高', 'cross.invoiceBeforeSign'],
      ['signDate', 'acceptDate', '验收日期早于合同签署日期', '高', 'cross.acceptBeforeSign'],
      ['deliveryDate', 'acceptDate', '验收日期早于交付日期', '高', 'cross.acceptBeforeDelivery'],
      ['quoteDate', 'signDate', '合同签署日期早于报价日期', '中', 'cross.signBeforeQuote'],
      ['acceptDate', 'invoiceDate', '开票日期早于验收日期，请核对开票依据', '中', 'cross.invoiceBeforeAccept'],
    ];
    for (const [earlierKey, laterKey, issue, risk, rule] of pairs) {
      const pairsFound = [];
      for (const a of dated.filter(item => item.key === earlierKey)) {
        for (const b of dated.filter(item => item.key === laterKey)) {
          if (a.doc === b.doc) continue;
          if (a.entry.parsed.iso > b.entry.parsed.iso) pairsFound.push([a, b]);
        }
      }
      if (!pairsFound.length) continue;
      const [a, b] = pairsFound[0];
      const anchorEntry = (b.doc === current && b.entry) || (a.doc === current && a.entry) || firstEntry(current.fields, laterKey) || firstEntry(current.fields, earlierKey);
      const target = anchorEntry ? anchorText(body, anchorEntry.start) : endAnchor;
      push({
        ...target, issue, risk, rule,
        basis: '《' + a.doc.title + '》' + (FIELD_LABEL[a.key] || a.key) + ' ' + a.entry.parsed.iso + ' 晚于' +
          '《' + b.doc.title + '》' + (FIELD_LABEL[b.key] || b.key) + ' ' + b.entry.parsed.iso + '，时间顺序异常。',
        citations: [citeEntry(a.entry, a.doc.title, a.doc.type, a.doc.id), citeEntry(b.entry, b.doc.title, b.doc.type, b.doc.id)],
        crossDocs: [a.doc.title, b.doc.title],
      });
    }
    return findings.sort((x, y) => x.start - y.start);
  }

  // ---------- 缺失条款检测 ----------
  /** @type {Record<string, {id:string,name:string,role:string,risk:string,hint:string,detect:RegExp[],template:string}[]>} */
  const CLAUSE_CATALOG = {
    合同: [
      { id: 'parties', name: '当事人信息', role: '法务', risk: '严重', hint: '应载明甲乙双方全称、住所、统一社会信用代码及联系方式', detect: [/甲\s*方|买\s*方|需\s*方|委托方|采购方/, /乙\s*方|卖\s*方|供\s*方|受托方|供应商/], template: '甲方（全称）：＿＿＿＿＿＿\n统一社会信用代码：＿＿＿＿＿＿\n住所：＿＿＿＿＿＿\n联系人及电话：＿＿＿＿＿＿\n乙方（全称）：＿＿＿＿＿＿\n统一社会信用代码：＿＿＿＿＿＿\n住所：＿＿＿＿＿＿\n联系人及电话：＿＿＿＿＿＿' },
      { id: 'subject', name: '标的与质量要求', role: '法务', risk: '高', hint: '应明确标的名称、规格型号、数量及质量标准', detect: [/标的|货物|产品名称|服务内容|采购内容|品名|型号|规格/], template: '第一条 标的与质量\n1. 标的名称、规格型号、数量：＿＿＿＿＿＿（详见附件清单）。\n2. 质量标准：符合国家/行业标准及本合同附件约定的技术参数，乙方应随货提供合格证明及检测报告。' },
      { id: 'price', name: '合同价款', role: '财务', risk: '严重', hint: '应明确合同总价、币种及是否含税', detect: [/合同金额|合同总价|合同总额|总金额|总价款|价款|单价|总价|报价/], template: '第二条 合同价款\n1. 本合同含税总价为人民币（大写）＿＿＿＿元整（￥＿＿＿＿元），税率＿＿%。\n2. 上述价款包含货物/服务、包装、运输、安装调试及税费等全部费用，合同履行期间除双方书面确认的变更外不再调整。' },
      { id: 'payment', name: '付款条件与期限', role: '财务', risk: '高', hint: '应明确付款节点、比例、期限及发票要求', detect: [/付款|支付|结算|账期|预付/], template: '第三条 付款方式\n合同签订后 5 个工作日内支付合同总价的 30% 作为预付款；标的交付并验收合格、乙方开具合法有效的增值税发票后 15 个工作日内支付至合同总价的 95%；剩余 5% 作为质保金，于质保期满后 10 个工作日内无息付清。' },
      { id: 'delivery', name: '履行期限、地点与方式', role: '法务', risk: '高', hint: '应约定交付时间、交付地点及运输/风险承担方式', detect: [/交付|交货|履行期限|服务期限|工期|供货期/], template: '第四条 交付\n乙方应于＿＿年＿＿月＿＿日前将全部标的交付至甲方指定地点：＿＿＿＿＿＿；交付前毁损灭失风险由乙方承担，交付并验收合格后转移至甲方。' },
      { id: 'acceptance', name: '验收标准与程序', role: '法务', risk: '中', hint: '应约定验收标准、期限及异议处理', detect: [/验收/], template: '第五条 验收\n甲方应在收到标的之日起 10 个工作日内按本合同约定标准组织验收；验收不合格的，乙方应在 7 日内完成更换或整改并重新提交验收；逾期未提出书面异议的视为验收合格。' },
      { id: 'breach', name: '违约责任', role: '法务', risk: '严重', hint: '应约定逾期付款、逾期交付及质量违约的责任', detect: [/违约(?:责任|金)?|赔偿责任/], template: '第六条 违约责任\n任何一方违反本合同约定的，应承担继续履行、采取补救措施或赔偿损失等违约责任。乙方逾期交付的，每逾期一日按合同总价的万分之五支付违约金；甲方逾期付款的，每逾期一日按未付金额的万分之五支付违约金；违约金累计不超过合同总价的 10%，不足以弥补守约方损失的，还应赔偿差额。' },
      { id: 'dispute', name: '争议解决', role: '法务', risk: '高', hint: '应约定协商不成时的诉讼或仲裁管辖', detect: [/争议|仲裁|诉讼|管辖法院|人民法院/], template: '第七条 争议解决\n因本合同引起的或与本合同有关的任何争议，双方应友好协商解决；协商不成的，任何一方均可向合同签订地有管辖权的人民法院提起诉讼。' },
      { id: 'force', name: '不可抗力', role: '法务', risk: '中', hint: '应约定不可抗力的通知、证明及后果', detect: [/不可抗力/], template: '第八条 不可抗力\n因不可抗力不能履行合同的，应在 3 日内书面通知对方，并在合理期限内提供证明；根据不可抗力的影响，部分或全部免除责任，但迟延履行后发生不可抗力的除外。' },
      { id: 'confidential', name: '保密条款', role: '合规', risk: '中', hint: '应约定保密信息范围、保密期限及违约责任', detect: [/保密|商业秘密|保密信息/], template: '第九条 保密\n双方对在签订和履行本合同过程中知悉的对方商业秘密、技术资料及业务数据负有保密义务，未经对方书面同意不得向第三方披露或用于本合同以外的目的；保密义务不因合同终止或解除而失效。' },
      { id: 'effect', name: '生效条件与合同份数', role: '法务', risk: '高', hint: '应约定生效条件、签署方式及合同份数', detect: [/生效|签字盖章|盖章之日|一式|份数/], template: '第十条 合同生效\n本合同自双方法定代表人或授权代表签字并加盖公章之日起生效；本合同一式肆份，甲乙双方各执贰份，具有同等法律效力。' },
      { id: 'termination', name: '合同解除与终止', role: '法务', risk: '中', hint: '应约定协商解除、法定解除及解除后的处理', detect: [/解除|终止/], template: '第十一条 合同解除\n经双方协商一致可以书面解除本合同；一方严重违约致使合同目的不能实现的，守约方有权书面通知解除；合同解除后，不影响守约方要求赔偿损失及结算已履行部分的权利。' },
      { id: 'notice', name: '通知与送达', role: '法务', risk: '低', hint: '应约定通知方式及送达地址', detect: [/通知|送达/], template: '第十二条 通知与送达\n双方确认本合同首部载明的地址、电子邮箱及联系电话为有效送达方式；一方变更联系方式应提前书面通知对方，否则按原方式发出的通知视为送达。' },
    ],
    报价单: [
      { id: 'parties', name: '报价单位信息', role: '财务', risk: '高', hint: '应载明报价单位名称、联系人及联系方式', detect: [/报价单位|报价方|供应商|公司|联系人|联系电话/], template: '报价单位：＿＿＿＿＿＿\n联系人：＿＿＿＿\n联系电话：＿＿＿＿＿＿' },
      { id: 'items', name: '项目明细（名称/规格/数量/单价）', role: '财务', risk: '高', hint: '应逐项列明名称、规格、数量及单价', detect: [/单价/, /数量/, /规格|型号|名称/], template: '序号｜名称｜规格型号｜数量｜单价（元）｜小计（元）' },
      { id: 'total', name: '报价总价', role: '财务', risk: '严重', hint: '应明确报价总计/合计金额', detect: [/总价|合计|总计|总金额|报价金额/], template: '报价总计（含税）：人民币（大写）＿＿＿＿元整（￥＿＿＿＿元）' },
      { id: 'tax', name: '税费说明', role: '财务', risk: '中', hint: '应说明报价是否含税及税率', detect: [/含税|税率|税额|增值税|不含税/], template: '以上报价含增值税（税率＿＿%），乙方提供增值税专用发票。' },
      { id: 'validity', name: '报价有效期', role: '财务', risk: '中', hint: '应约定报价有效期', detect: [/有效期|有效至|自报价之日起/], template: '本报价有效期为自报价之日起 30 个自然日。' },
      { id: 'date', name: '报价日期', role: '财务', risk: '低', hint: '应载明报价日期', detect: [/报价日期|报价时间|日期/], template: '报价日期：＿＿年＿＿月＿＿日' },
    ],
    发票: [
      { id: 'number', name: '发票号码/代码', role: '财务', risk: '高', hint: '应载明发票号码（及发票代码/校验码）', detect: [/发票号码|发票代码|校验码|发票号/], template: '发票号码：＿＿＿＿＿＿    发票代码：＿＿＿＿＿＿    校验码：＿＿＿＿' },
      { id: 'date', name: '开票日期', role: '财务', risk: '中', hint: '应载明开票日期', detect: [/开票日期|发票日期/], template: '开票日期：＿＿年＿＿月＿＿日' },
      { id: 'buyer', name: '购买方信息', role: '财务', risk: '严重', hint: '应载明购买方名称及纳税人识别号', detect: [/购买方|购方|买方/], template: '购买方名称：＿＿＿＿＿＿    纳税人识别号：＿＿＿＿＿＿' },
      { id: 'seller', name: '销售方信息', role: '财务', risk: '严重', hint: '应载明销售方名称及纳税人识别号', detect: [/销售方|销方|开票方/], template: '销售方名称：＿＿＿＿＿＿    纳税人识别号：＿＿＿＿＿＿' },
      { id: 'amount', name: '金额/税率/税额/价税合计', role: '财务', risk: '严重', hint: '应载明不含税金额、税率、税额及价税合计', detect: [/金额/, /税率/, /税额/, /价税合计/], template: '金额（不含税）：＿＿元    税率：＿＿%    税额：＿＿元    价税合计（含税）：＿＿元' },
      { id: 'items', name: '货物或应税劳务名称', role: '财务', risk: '中', hint: '应列明开票项目名称、数量、单价', detect: [/货物|应税劳务|服务名称|项目名称|品名/], template: '货物或应税劳务名称：＿＿＿＿    数量：＿＿    单价：＿＿    金额：＿＿' },
    ],
    验收单: [
      { id: 'project', name: '项目名称/合同编号', role: '财务', risk: '高', hint: '应载明验收对应的项目名称或合同编号', detect: [/项目名称|合同编号|合同号|采购项目/], template: '项目名称：＿＿＿＿＿＿    合同编号：＿＿＿＿＿＿' },
      { id: 'items', name: '验收内容与数量', role: '财务', risk: '高', hint: '应列明验收标的、规格及数量', detect: [/验收内容|数量|规格|清单/], template: '验收内容：名称＿＿ 规格＿＿ 数量＿＿（单位：＿＿）' },
      { id: 'standard', name: '验收标准/依据', role: '法务', risk: '中', hint: '应载明验收依据的标准或合同条款', detect: [/验收标准|验收依据|技术标准|合同约定/], template: '验收依据：按合同约定的技术标准及附件要求执行。' },
      { id: 'result', name: '验收结论', role: '法务', risk: '严重', hint: '应明确验收是否合格', detect: [/验收结论|验收意见|验收结果|合格|不合格/], template: '验收结论：☐ 合格  ☐ 不合格（原因：＿＿＿＿）' },
      { id: 'signer', name: '验收人签字', role: '法务', risk: '高', hint: '应由验收人签字确认', detect: [/验收人|签字|签章|验收小组/], template: '验收人（签字）：＿＿＿＿    使用/保管部门（签字）：＿＿＿＿' },
      { id: 'date', name: '验收日期', role: '财务', risk: '中', hint: '应载明验收日期', detect: [/验收日期|验收时间|日期/], template: '验收日期：＿＿年＿＿月＿＿日' },
    ],
    通知: [
      { id: 'title', name: '规范标题（发文机关+事由+文种）', role: '公文规范', risk: '中', hint: '标题一般由发文机关、事由和文种（通知）组成', detect: [/关于.{0,40}的?通知/], template: '关于＿＿＿＿工作的通知' },
      { id: 'to', name: '主送机关', role: '公文规范', risk: '高', hint: '应在标题下顶格写明主送单位并加冒号', detect: [/^[^\n。！？]{2,30}[：:]\s*$/m], template: '各部门、各单位：' },
      { id: 'closing', name: '结语与执行要求', role: '公文规范', risk: '中', hint: '应写明执行要求或“特此通知”', detect: [/特此通知|请遵照执行|请认真(?:贯彻|落实)|请结合.{0,12}实际.{0,8}(?:执行|落实)/], template: '请各部门结合实际认真贯彻执行。' },
      { id: 'signature', name: '发文机关署名', role: '公文规范', risk: '高', hint: '应在正文右下方署发文机关全称', detect: [/(?:公司|机关|部门|办公室|委员会|局|处|学院|中心|党委|政府)(?:\n|$)/], template: '＿＿＿＿＿＿＿＿（发文机关名称）' },
      { id: 'date', name: '成文日期', role: '公文规范', risk: '高', hint: '应在署名下方写明成文日期（阿拉伯数字）', detect: [/20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}-\d{1,2}-\d{1,2}/], template: '20＿＿年＿＿月＿＿日' },
    ],
    请示: [
      { id: 'title', name: '规范标题（关于……的请示）', role: '公文规范', risk: '中', hint: '标题应为“关于……的请示”', detect: [/关于.{0,40}的请示/], template: '关于＿＿＿＿的请示' },
      { id: 'to', name: '主送机关', role: '公文规范', risk: '高', hint: '应写明主送上级机关', detect: [/^[^\n。！？]{2,30}[：:]\s*$/m], template: '＿＿＿＿（上级机关名称）：' },
      { id: 'reason', name: '请示缘由与事项', role: '公文规范', risk: '高', hint: '应说明请示缘由、具体事项并做到一文一事', detect: [/为|因|现|拟|请(?:示|批准|同意|予)/], template: '因＿＿＿＿，现拟＿＿＿＿。' },
      { id: 'closing', name: '请示结语', role: '公文规范', risk: '中', hint: '结尾应使用“妥否，请批示”等规范结语', detect: [/妥否[，,]?\s*请批示|当否[，,]?\s*请批复|是否妥当[，,]?\s*请批示|请予批复|特此请示/], template: '妥否，请批示。' },
      { id: 'signature', name: '发文机关署名', role: '公文规范', risk: '高', hint: '应署发文机关全称', detect: [/(?:公司|机关|部门|办公室|委员会|局|处|学院|中心|党委|政府)(?:\n|$)/], template: '＿＿＿＿＿＿＿＿（发文机关名称）' },
      { id: 'date', name: '成文日期', role: '公文规范', risk: '高', hint: '应写明成文日期', detect: [/20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}-\d{1,2}-\d{1,2}/], template: '20＿＿年＿＿月＿＿日' },
    ],
    报告: [
      { id: 'title', name: '规范标题（关于……的报告）', role: '公文规范', risk: '中', hint: '标题应为“关于……的报告”', detect: [/关于.{0,40}的?报告/], template: '关于＿＿＿＿的报告' },
      { id: 'to', name: '主送机关', role: '公文规范', risk: '高', hint: '应写明主送机关', detect: [/^[^\n。！？]{2,30}[：:]\s*$/m], template: '＿＿＿＿（主送机关名称）：' },
      { id: 'body', name: '报告主体内容', role: '公文规范', risk: '高', hint: '应写明工作情况、存在问题及下一步安排', detect: [/现将|汇报如下|工作情况|存在问题|下一步|现将.{0,20}报告如下/], template: '现将有关情况报告如下：\n一、基本情况\n二、存在问题\n三、下一步工作安排' },
      { id: 'closing', name: '报告结语', role: '公文规范', risk: '中', hint: '结尾应使用“特此报告”', detect: [/特此报告|专此报告/], template: '特此报告。' },
      { id: 'signature', name: '发文机关署名', role: '公文规范', risk: '高', hint: '应署发文机关全称', detect: [/(?:公司|机关|部门|办公室|委员会|局|处|学院|中心|党委|政府)(?:\n|$)/], template: '＿＿＿＿＿＿＿＿（发文机关名称）' },
      { id: 'date', name: '成文日期', role: '公文规范', risk: '高', hint: '应写明成文日期', detect: [/20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}-\d{1,2}-\d{1,2}/], template: '20＿＿年＿＿月＿＿日' },
    ],
    制度: [
      { id: 'scope', name: '适用范围', role: '合规', risk: '中', hint: '应明确制度适用范围与对象', detect: [/适用范围|适用于|本办法.{0,10}适用/], template: '第一条 为规范＿＿＿＿工作，结合本单位实际，制定本办法。本办法适用于本单位各部门及全体员工。' },
      { id: 'effective', name: '生效/施行日期', role: '合规', risk: '高', hint: '应明确施行日期', detect: [/施行|生效|自.{0,12}起(?:执行|施行)/], template: '第＿＿条 本办法自 20＿＿年＿＿月＿＿日起施行。' },
      { id: 'interpret', name: '解释与修订部门', role: '合规', risk: '低', hint: '应明确解释部门和修订机制', detect: [/解释|修订/], template: '第＿＿条 本办法由＿＿＿＿部门负责解释，并根据实际情况适时修订。' },
      { id: 'supplement', name: '附则', role: '合规', risk: '低', hint: '应包含附则条款', detect: [/附则/], template: '附则\n本办法未尽事宜，按国家有关法律法规和本单位其他规定执行。' },
    ],
  };

  /** @param {string} body @param {{title?:string, docType?:string, roles?:string[]}} [options] */
  function missingClauses(body, options = {}) {
    const title = options.title || '';
    const type = options.docType || classifyDocument(title, body).type;
    const catalog = CLAUSE_CATALOG[type];
    if (!catalog) return [];
    const anchor = anchorEnd(body);
    const findings = [];
    for (const clause of catalog) {
      const present = clause.detect.every(pattern => pattern.test(body));
      if (present) continue;
      findings.push({
        role: clause.role, kind: '缺失', missing: true, start: anchor.start, quote: anchor.quote, line: anchor.line,
        issue: '缺失条款：' + clause.name, risk: clause.risk, rule: 'missing.' + type + '.' + clause.id,
        basis: type + '应包含「' + clause.name + '」：' + clause.hint + '。本文未检出对应内容，建议补充。',
        replacement: clause.template, docType: type,
      });
    }
    // 文种适用性：报告不得夹带请示事项
    if (type === '报告') {
      const match = /(?:妥否[，,]?\s*请批示|请予批复|请批准|当否[，,]?\s*请批复)/.exec(body);
      if (match) findings.push({
        role: '公文规范', kind: '缺失', start: match.index, quote: match[0], line: lineOf(body, match.index),
        issue: '文种适用性：报告夹带请示事项', risk: '高', rule: 'official.reportRequest',
        basis: '报告中不得夹带请示事项；如需上级批复，应另行使用「请示」文种。',
        replacement: '', docType: type,
      });
    }
    return findings;
  }

  // ---------- 合同立场审查 ----------
  const STANCE_RULES = [
    { id: 'advanceFull', stance: '甲方', pattern: /(?:预付|支付)(?:全部|全额|100\s*%|100％)(?:货款|款项|合同款|合同价款)[^。\n]{0,20}/g, risk: '高',
      issue: '预付款比例为 100%，甲方资金占用与履约风险高', basis: '甲方视角：未设验收与质保节点，乙方违约时追偿困难。',
      replacement: '付款方式：合同签订后 5 个工作日内支付合同总价的 30% 作为预付款，乙方须提供同等金额的履约保函；货物交付并验收合格后 15 个工作日内支付至合同总价的 95%，剩余 5% 作为质保金于质保期满后 10 个工作日内无息付清。' },
    { id: 'sellerNoLiability', stance: '甲方', pattern: /(?:乙方|卖方|供方|供应商|受托方)[^。\n]{0,20}(?:不承担|免除|不负责)[^。\n]{0,12}(?:任何)?(?:责任|赔偿|损失)[^。\n]{0,10}/g, risk: '严重',
      issue: '乙方责任被完全免除，权责失衡', basis: '甲方视角：乙方不承担质量、交付或赔偿责任，甲方缺少救济手段。',
      replacement: '违约责任：因乙方原因导致交付逾期、质量不符合约定或造成甲方损失的，乙方应承担继续履行、更换、退货、减少价款或赔偿损失等违约责任。' },
    { id: 'buyerUnlimited', stance: '甲方', pattern: /(?:甲方|买方|需方)[^。\n]{0,20}(?:承担|赔偿|负责)[^。\n]{0,10}(?:一切|全部|无限|连带)(?:损失|责任|费用)[^。\n]{0,10}/g, risk: '高',
      issue: '甲方承担无限/全部责任，责任范围过重', basis: '甲方视角：责任不设上限且未区分过错，可能超出可预见范围。',
      replacement: '违约责任：任何一方违约的，应赔偿守约方因此遭受的直接损失，且累计赔偿总额以合同总价为限（故意或重大过失除外）。' },
    { id: 'deemedAccept', stance: '甲方', pattern: /(?:视为|视同)(?:验收)?合格|未在[^。\n]{0,10}(?:答复|提出异议|提出书面异议)[^。\n]{0,8}视为/g, risk: '中',
      issue: '默示验收/默认合格条款对甲方不利', basis: '甲方视角：逾期未答复即视为合格，可能使甲方丧失质量异议权。',
      replacement: '验收：甲方应在收到标的之日起 15 个工作日内按约定标准组织验收；验收不合格的，乙方应在 7 日内更换或整改并重新提交验收。甲方逾期未验收不视为验收合格。' },
    { id: 'sellerAcceptsAlone', stance: '甲方', pattern: /验收[^。\n]{0,12}(?:由|经)?(?:乙方|卖方|供方)[^。\n]{0,10}(?:单方)?(?:确认|判定|完成|决定)/g, risk: '中',
      issue: '验收由乙方单方确认，标准缺乏第三方依据', basis: '甲方视角：验收结论由供方自行确认，无法保障标的符合约定。',
      replacement: '验收：标的交付后由甲方组织验收，必要时可委托具备资质的第三方检测机构进行检测，检测不合格的费用由乙方承担。' },
    { id: 'payAfterAcceptLong', stance: '乙方', pattern: /(?:验收|收到?发票|结算)[^。\n]{0,15}(?:后|之日起)[^。\n]{0,12}(?:60|90|120|180)\s*(?:个)?(?:自然)?日(?:内)?(?:支付|付款|付清)[^。\n]{0,8}/g, risk: '高',
      issue: '付款账期过长或以验收为付款前提，乙方回款风险高', basis: '乙方视角：长账期占用乙方资金，且验收节点由甲方控制。',
      replacement: '付款方式：甲方应在货物交付并验收合格后 15 个工作日内支付合同总价的 95%，剩余 5% 作为质保金于质保期满后 10 个工作日内无息付清；逾期付款的，每逾期一日按未付金额的万分之五支付违约金。' },
    { id: 'payBackToBack', stance: '乙方', pattern: /(?:待|待收到|收到)(?:第三方|业主|最终用户|上级|客户)[^。\n]{0,10}(?:付款|款项|资金|结算)[^。\n]{0,8}(?:后|再)[^。\n]{0,12}/g, risk: '高',
      issue: '背靠背付款条款，乙方回款依赖第三方', basis: '乙方视角：付款以第三方付款为前提，回款时间不可控。',
      replacement: '付款方式：甲方应在本合同约定的付款节点按期支付，不得以第三方未付款为由拒绝或迟延支付；逾期付款的，每逾期一日按未付金额的万分之五支付违约金。' },
    { id: 'buyerUnilateral', stance: '乙方', pattern: /(?:甲方|买方|需方|采购方)[^。\n]{0,12}(?:有权|可)(?:随时|单方|无理由|无条件)[^。\n]{0,6}(?:解除|终止|变更|取消)[^。\n]{0,10}/g, risk: '高',
      issue: '甲方享有单方随时解除/变更权，对乙方不利', basis: '乙方视角：合同稳定性不足，乙方备货与投入可能无法收回。',
      replacement: '合同解除：任何一方严重违约致使合同目的不能实现的，守约方有权书面通知解除合同；因一方原因导致合同解除的，违约方应赔偿守约方因此遭受的直接损失。' },
    { id: 'sellerFullLoss', stance: '乙方', pattern: /(?:乙方|卖方|供方|供应商|受托方)[^。\n]{0,15}(?:承担|赔偿|负责)[^。\n]{0,8}(?:一切|全部|所有)(?:损失|责任|费用)[^。\n]{0,10}/g, risk: '高',
      issue: '乙方承担全部损失，责任范围过重', basis: '乙方视角：未区分过错与责任上限，可能承担超出合同收益的赔偿。',
      replacement: '违约责任：因乙方原因造成甲方直接损失的，乙方应予赔偿，但累计赔偿总额以合同总价为限（故意或重大过失除外）；因甲方原因造成的损失由甲方自行承担。' },
    { id: 'ipAllBuyer', stance: '乙方', pattern: /(?:知识产权|著作权|专利权|专利)[^。\n]{0,12}(?:归|属于?|无偿转让给?)(?:甲方|买方|需方)[^。\n]{0,12}/g, risk: '中',
      issue: '知识产权全部归甲方，乙方需评估既有成果与复用限制', basis: '乙方视角：未保留背景知识产权与通用组件的许可使用权，可能影响后续项目。',
      replacement: '知识产权：乙方在本合同前已拥有的背景知识产权仍归乙方所有；本项目新产生的知识产权归甲方所有，乙方享有在不泄露甲方保密信息前提下的通用技术复用权。' },
    { id: 'sellerOnlyPenalty', stance: '甲方', pattern: /(?:乙方|卖方|供方)[^。\n]{0,20}违约金/g, risk: '中',
      issue: '违约责任仅约束乙方，缺少甲方逾期付款责任', basis: '甲方视角（中立建议）：缺失对等违约条款可能被认定为显失公平，建议补全。',
      requireAbsent: /(?:甲方|买方|需方)[^。\n]{0,20}违约金/, replacement: '违约责任补充：甲方逾期付款的，每逾期一日按未付金额的万分之五向乙方支付违约金，累计不超过合同总价的 10%。' },
    { id: 'buyerOnlyPenalty', stance: '乙方', pattern: /(?:甲方|买方|需方)[^。\n]{0,20}违约金/g, risk: '中',
      issue: '违约责任仅约束甲方/或缺少乙方对应责任约定', basis: '乙方视角：请核对违约条款是否对等；本规则仅在文本中未出现乙方违约金约定时提示。',
      requireAbsent: /(?:乙方|卖方|供方)[^。\n]{0,20}违约金/, replacement: '违约责任补充：乙方逾期交付的，每逾期一日按合同总价的万分之五向甲方支付违约金；甲方逾期付款的，按未付金额的万分之五向乙方支付违约金。' },
  ];

  /** @param {string} body @param {{stance?:string, docType?:string, title?:string}} [options] */
  function stanceReview(body, options = {}) {
    const stance = options.stance;
    if (stance !== '甲方' && stance !== '乙方') return [];
    const type = options.docType || classifyDocument(options.title || '', body).type;
    if (type !== '合同' && !/合同|协议|条款/.test(body)) return [];
    /** @type {any[]} */
    const findings = [];
    const seen = new Set();
    /** @type {any[]} */
    const queue = [];
    for (const rule of STANCE_RULES) {
      if (rule.stance !== stance) continue;
      if (rule.requireAbsent && rule.requireAbsent.test(body)) continue;
      for (const match of body.matchAll(rule.pattern)) {
        const start = match.index;
        let end = start + match[0].length;
        if (body[end] === '。' && rule.replacement.endsWith('。')) end++;
        const quote = body.slice(start, end);
        const key = rule.id + '|' + start;
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({ role: '立场审查', kind: '立场', stance, start, quote, line: lineOf(body, start), issue: rule.issue, basis: rule.basis,
          risk: rule.risk, rule: 'stance.' + rule.id, replacement: rule.replacement });
      }
    }
    // 违约金比例过高（己方）与定金比例
    const sidePattern = stance === '甲方' ? /(?:甲方|买方|需方|采购方|委托方|发包方)/ : /(?:乙方|卖方|供方|供应商|受托方|承包方|销售方|服务方)/;
    const penaltyPatterns = [
      /(甲方|买方|需方|采购方|委托方|发包方|乙方|卖方|供方|供应商|受托方|承包方|销售方|服务方)([^。；\n]{0,30}?)违约金([^。；\n]{0,20}?)(\d+(?:\.\d+)?)\s*[%％]/g,
      /违约金([^。；\n]{0,20}?)(\d+(?:\.\d+)?)\s*[%％]([^。；\n]{0,20}?)(甲方|买方|需方|采购方|委托方|发包方|乙方|卖方|供方|供应商|受托方|承包方|销售方|服务方)/g,
    ];
    const penaltySeen = new Set();
    for (const pattern of penaltyPatterns) {
      for (const match of body.matchAll(pattern)) {
        const party = firstParty(match) || '';
        const rate = Number(pattern === penaltyPatterns[0] ? match[4] : match[2]);
        if (!party || !sidePattern.test(party) || !(rate > 20)) continue;
        const start = match.index;
        if (penaltySeen.has(start)) continue;
        penaltySeen.add(start);
        const end = body[start + match[0].length] === '。' ? start + match[0].length + 1 : start + match[0].length;
        queue.push({ role: '立场审查', kind: '立场', stance, start, quote: body.slice(start, end), line: lineOf(body, start),
          issue: '己方违约金比例过高（' + rate + '%）', risk: '高', rule: 'stance.penaltyHigh',
          basis: '约定的违约金过分高于实际损失时，违约方可以请求适当减少；超过合同金额 20% 的比例存在被调减的风险，请核对违约金基数与上限。',
          replacement: '违约责任：违约方应按每日万分之五向守约方支付违约金，累计不超过合同总价的 10%；违约金不足以弥补守约方实际损失的，应赔偿差额。' });
      }
    }
    for (const match of body.matchAll(/定金[^。；\n]{0,12}?(\d+(?:\.\d+)?)\s*[%％]/g)) {
      const rate = Number(match[1]);
      if (!(rate > 20)) continue;
      const start = match.index;
      const end = body[start + match[0].length] === '。' ? start + match[0].length + 1 : start + match[0].length;
      queue.push({ role: '立场审查', kind: '立场', stance, start, quote: body.slice(start, end), line: lineOf(body, start),
        issue: '定金比例超过 20%（' + rate + '%）', risk: '高', rule: 'stance.depositHigh',
        basis: '定金数额不得超过主合同标的额的 20%，超过部分不产生定金效力。',
        replacement: '定金条款：定金数额为合同总价的 ' + '20%' + '，不超过主合同标的额的 20%，在履行合同后抵作价款或收回。' });
    }
    const sorted = queue.sort((a, b) => a.start - b.start);
    return findings.concat(sorted);
  }
  /** @param {RegExpMatchArray} match */
  function firstParty(match) {
    for (const group of match.slice(1)) if (group && /^(?:甲方|买方|需方|采购方|委托方|发包方|乙方|卖方|供方|供应商|受托方|承包方|销售方|服务方)$/.test(group)) return group;
    return '';
  }

  // ---------- 风险评分 / 风险增量 / 反馈学习 ----------
  /** @param {any} finding */
  function dimensionOf(finding) {
    const role = String(finding.role || '');
    const issue = String(finding.issue || finding.label || '');
    if (finding.missing) return '完整性';
    if (/公文/.test(role)) return '规范性';
    if (/跨文件/.test(role)) return /金额|合计|数量|单价|税额|税率|计算|日期|签署|交付|验收|开票/.test(issue) ? '准确性' : '完整性';
    if (['财务', '事实核验', '逻辑'].includes(role)) return '准确性';
    if (/文字|格式|文种|重复|规范/.test(issue)) return '规范性';
    return '合规性';
  }

  /** @param {any[]} findings */
  function scoreFindings(findings) {
    /** @type {Record<string, number>} */
    const counts = Object.fromEntries(LEVELS.map(level => [level, 0]));
    /** @type {Record<string, number>} */
    const deductions = Object.fromEntries(DIMENSIONS.map(dim => [dim, 0]));
    /** @type {string|null} */
    let top = null;
    for (const finding of findings || []) {
      const risk = normalizeRisk(finding.risk);
      counts[risk] += 1;
      if (!top || RANK[risk] > RANK[top]) top = risk;
      deductions[dimensionOf(finding)] += WEIGHT[risk];
    }
    /** @type {Record<string, number>} */
    const dimensions = Object.fromEntries(DIMENSIONS.map(dim => [dim, Math.max(0, Math.round(100 - deductions[dim]))]));
    const overall = Math.floor(DIMENSIONS.reduce((sum, dim) => sum + dimensions[dim] * DIMENSION_WEIGHT[dim], 0) + 1e-9);
    const grade = overall >= 90 ? 'A' : overall >= 78 ? 'B' : overall >= 60 ? 'C' : 'D';
    const label = { A: '低风险', B: '关注', C: '较高风险', D: '高风险' }[grade];
    return { overall, grade, label, level: top || '通过', counts, dimensions, deductions };
  }

  /** @param {any} finding */
  function findingName(finding) {
    return String(finding.issue || finding.label || '').trim();
  }
  /** @param {any} finding */
  function fingerprint(finding) {
    const quote = String(finding.quote || '').replace(/\s+/g, '').slice(0, 60);
    return [finding.rule || finding.role || '', findingName(finding), quote].join('\u0001');
  }
  /** @param {any} finding */
  function summaryOf(finding) {
    return { rule: finding.rule || '', role: finding.role || '', issue: findingName(finding), risk: normalizeRisk(finding.risk), quote: String(finding.quote || '').slice(0, 80) };
  }

  /** @param {any[]} before @param {any[]} after */
  function riskDelta(before, after) {
    const beforeMap = new Map((before || []).map(item => [fingerprint(item), item]));
    const afterMap = new Map((after || []).map(item => [fingerprint(item), item]));
    const resolved = [];
    const added = [];
    const persisting = [];
    for (const [key, item] of beforeMap) if (!afterMap.has(key)) resolved.push(summaryOf(item));
    for (const [key, item] of afterMap) {
      if (beforeMap.has(key)) persisting.push(summaryOf(item));
      else added.push(summaryOf(item));
    }
    return {
      counts: { resolved: resolved.length, added: added.length, persisting: persisting.length, before: beforeMap.size, after: afterMap.size },
      resolved, added, persisting,
    };
  }

  /** 根据人工反馈统计调整风险级别：驳回率 ≥60%（≥3 条）降一级；≥80%（≥5 条）降至“提示”。只降不升。
   * @param {any[]} findings @param {any} stats 数组或 Map<rule,{adopts,dismisses}> */
  function applyLearning(findings, stats) {
    const map = stats instanceof Map ? stats : new Map((stats || []).map((/** @type {any} */ item) => [item.rule, item]));
    return (findings || []).map(finding => {
      if (!finding || !finding.rule) return finding;
      const stat = map.get(finding.rule);
      if (!stat) return finding;
      const adopts = Number(stat.adopts || 0);
      const dismisses = Number(stat.dismisses || 0);
      const total = adopts + dismisses;
      if (!total) return finding;
      const rate = dismisses / total;
      let target = normalizeRisk(finding.risk);
      if (dismisses >= 5 && rate >= 0.8) target = '提示';
      else if (dismisses >= 3 && rate >= 0.6) target = downgrade(finding.risk, 1);
      if (RANK[target] >= RANK[normalizeRisk(finding.risk)]) return finding;
      return { ...finding, risk: target, learned: { from: normalizeRisk(finding.risk), to: target, adopts, dismisses, rate: Math.round(rate * 100) } };
    });
  }

  const api = {
    LEVELS, RANK, WEIGHT, DIMENSIONS, CLAUSE_CATALOG, STANCE_RULES, FIELD_DEFS,
    normalizeRisk, isBlocking, downgrade, anchorEnd, lineOf,
    parseChineseAmount, parseAmount, parsePercent, parseQuantity, parseDate,
    classifyDocument, extractFields, crossReview, missingClauses, stanceReview, scoreFindings, dimensionOf,
    fingerprint, riskDelta, applyLearning,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeReviewAdv = api;
})();
