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
    采购单: { title: /采购申请|请购单|采购订单|采购单|预算表|立项申请/, body: [/预算金额|申请金额|采购预算|预算总额|采购内容|采购申请|请购/, /申请部门|申请人|项目名称|采购项目/, /数量|规格|型号|用途|需求/, /预计|交付|到货|采购方式/] },
    付款凭证: { title: /付款回单|银行回单|付款凭证|支付凭证|转账回单|付款记录|电子回单/, body: [/付款金额|实付金额|交易金额|支付金额/, /付款日期|交易日期|转账日期|记账日期/, /付款方|付款人|付款账户|收款方|收款人|对方户名/, /回单编号|交易流水|流水号|凭证号|付款状态|交易状态/] },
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
    { key: 'budgetAmount', labels: ['预算金额', '采购预算', '预算总额', '申请金额', '预算限额'], type: 'amount', severity: '严重' },
    { key: 'paidAmount', labels: ['实付金额', '付款金额', '交易金额', '支付金额', '付款总额'], type: 'amount', severity: '严重' },
    { key: 'payDate', labels: ['付款日期', '支付日期', '交易日期', '转账日期', '记账日期'], type: 'date', severity: '中' },
    { key: 'paymentStatus', labels: ['付款状态', '交易状态', '转账状态'], type: 'text', severity: '高' },
    { key: 'serialNo', labels: ['交易流水号', '回单编号', '流水号', '凭证号'], type: 'text', severity: '中' },
  ];
  /** @type {Record<string, string>} */
  const FIELD_LABEL = { contractNo: '编号', buyer: '买方/甲方', seller: '卖方/乙方', total: '金额', untaxed: '不含税金额', tax: '税额', rate: '税率', unitPrice: '单价', quantity: '数量', signDate: '签署日期', invoiceDate: '开票日期', deliveryDate: '交付日期', acceptDate: '验收日期', quoteDate: '报价日期', acceptResult: '验收结论', paymentTerms: '付款条件', budgetAmount: '预算金额', paidAmount: '付款金额', payDate: '付款日期', paymentStatus: '付款状态', serialNo: '流水号' };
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
        if (label.endsWith('方') && /[式法]/.test(body.charAt(match.index + label.length))) continue;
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
    if (key === 'total' || key === 'untaxed' || key === 'tax' || key === 'unitPrice' || key === 'budgetAmount' || key === 'paidAmount') {
      if (typeof entry.parsed !== 'number' || typeof other.parsed !== 'number') return String(entry.parsed) === String(other.parsed);
      return Math.abs(entry.parsed - other.parsed) <= 0.01;
    }
    if (key === 'rate') return entry.parsed === other.parsed;
    if (key === 'quantity') {
      if(!entry.parsed || !other.parsed) return true;
      const sameUnit = !entry.parsed.unit || !other.parsed.unit || entry.parsed.unit === other.parsed.unit;
      return entry.parsed.value === other.parsed.value && sameUnit;
    }
    if (key === 'signDate' || key === 'invoiceDate' || key === 'deliveryDate' || key === 'acceptDate' || key === 'quoteDate' || key === 'payDate') {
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
    if (entry.key === 'total' || entry.key === 'untaxed' || entry.key === 'tax' || entry.key === 'unitPrice' || entry.key === 'budgetAmount' || entry.key === 'paidAmount') return typeof entry.parsed === 'number' ? entry.parsed + ' 元' : entry.raw;
    if (entry.key === 'rate') return (entry.parsed ?? entry.raw) + '%';
    if (entry.key === 'quantity') return entry.parsed ? entry.parsed.value + (entry.parsed.unit || '') : entry.raw;
    if (['signDate', 'invoiceDate', 'deliveryDate', 'acceptDate', 'quoteDate', 'payDate'].includes(entry.key)) return entry.parsed?.iso || entry.raw;
    return entry.parsed || entry.raw;
  }

  /** 财务穿透式关联：采购(预算) → 合同 → 验收 → 发票 → 付款回单 的资金链条核对。
   * @param {any[]} all @param {any} current @param {string} body @param {(finding:any)=>void} add @param {{start:number,quote:string,line:number}} endAnchor */
  function applyFinancialTrace(all, current, body, add, endAnchor) {
    const byType = (/** @type {string} */ type) => all.filter(doc => doc.type === type);
    const contracts = byType('合同');
    const budgets = byType('采购单');
    const accepts = byType('验收单');
    const invoices = byType('发票');
    const payments = byType('付款凭证');
    if (!budgets.length && !invoices.length && !payments.length) return;
    const contract = contracts[0] || null;
    const budget = budgets[0] || null;
    const accept = accepts[0] || null;
    const amountOf = (/** @type {any} */ doc, /** @type {string} */ key) => {
      const entry = doc ? firstEntry(doc.fields, key) : null;
      return entry && typeof entry.parsed === 'number' ? { entry, value: entry.parsed } : null;
    };
    const anchorFor = (/** @type {string[]} */ keys) => {
      for (const key of keys) { const entry = firstEntry(current.fields, key); if (entry) return anchorText(body, entry.start); }
      return anchorText(body, endAnchor.start);
    };
    const push = (/** @type {any} */ finding) => add({ role: '财务穿透', kind: '穿透', ...finding });
    const cite = (/** @type {any} */ entry, /** @type {any} */ doc) => citeEntry(entry, doc.title, doc.type, doc.id);
    const contractTotal = amountOf(contract, 'total');
    const budgetAmount = (budget && (amountOf(budget, 'budgetAmount') || amountOf(budget, 'total'))) || null;
    const invoiceTotals = /** @type {{doc:any,total:{entry:any,value:number}}[]} */ (invoices.map(doc => ({ doc, total: amountOf(doc, 'total') })).filter(item => item.total));
    const invoiceSum = Math.round(invoiceTotals.reduce((sum, item) => sum + item.total.value, 0) * 100) / 100;
    const paidItems = /** @type {{doc:any,paid:{entry:any,value:number}}[]} */ (payments.map(doc => ({ doc, paid: amountOf(doc, 'paidAmount') || amountOf(doc, 'total') })).filter(item => item.paid));
    const paidSum = Math.round(paidItems.reduce((sum, item) => sum + item.paid.value, 0) * 100) / 100;
    const money = (/** @type {number} */ value) => Math.round(value * 100) / 100;

    // 1) 预算控制：合同金额不得超过采购预算/申请金额
    if (contractTotal && budgetAmount && contractTotal.value > budgetAmount.value + 0.01) {
      push({
        ...anchorFor(['total']), issue: '合同金额超过预算金额', risk: '严重', rule: 'trace.budgetExceed',
        impact: { type: '超预算', amount: money(contractTotal.value - budgetAmount.value) },
        basis: '《' + contract.title + '》合同金额 ' + contractTotal.value + ' 元超过《' + budget.title + '》预算/申请金额 ' + budgetAmount.value +
          ' 元，超出 ' + money(contractTotal.value - budgetAmount.value) + ' 元；请核对是否履行预算调整或追加审批。',
        citations: [cite(contractTotal.entry, contract), cite(budgetAmount.entry, budget)], crossDocs: [contract.title, budget.title],
      });
    }

    // 2) 付款金额链条：付款 ≤ 发票 ≤ 合同
    if (paidItems.length) {
      if (contractTotal && paidSum > contractTotal.value + 0.01) {
        push({
          ...anchorFor(['paidAmount', 'total']), issue: '累计付款超过合同金额', risk: '严重', rule: 'trace.paidExceedContract',
          impact: { type: '超付风险', amount: money(paidSum - contractTotal.value) },
          basis: '付款凭证合计 ' + paidSum + ' 元超过《' + contract.title + '》合同金额 ' + contractTotal.value + ' 元，超出 ' +
            money(paidSum - contractTotal.value) + ' 元，请核对是否重复付款或合同变更。',
          citations: [cite(contractTotal.entry, contract), ...paidItems.slice(0, 2).map(item => cite(item.paid.entry, item.doc))], crossDocs: [contract.title, ...payments.map(doc => doc.title)],
        });
      }
      if (!invoices.length) {
        push({
          ...anchorFor(['paidAmount', 'total']), issue: '已发生付款但未匹配到发票', risk: '中', rule: 'trace.invoiceNoPay',
          basis: '已提供付款凭证（合计 ' + paidSum + ' 元）但未提供任何发票，无法核对付款依据与税前扣除凭证。',
          citations: paidItems.slice(0, 2).map(item => cite(item.paid.entry, item.doc)), crossDocs: payments.map(doc => doc.title),
        });
      } else if (paidSum > invoiceSum + 0.01) {
        push({
          ...anchorFor(['paidAmount', 'total']), issue: '累计付款超过发票金额', risk: '高', rule: 'trace.paidExceedInvoice',
          impact: { type: '无票付款', amount: money(paidSum - invoiceSum) },
          basis: '付款凭证合计 ' + paidSum + ' 元超过发票合计 ' + invoiceSum + ' 元，超出 ' + money(paidSum - invoiceSum) + ' 元；请核对是否存在无票付款或发票缺失。',
          citations: [...invoiceTotals.slice(0, 2).map(item => cite(item.total.entry, item.doc)), ...paidItems.slice(0, 2).map(item => cite(item.paid.entry, item.doc))],
          crossDocs: [...invoices.map(doc => doc.title), ...payments.map(doc => doc.title)],
        });
      }
      const failed = payments.find(doc => { const status = firstEntry(doc.fields, 'paymentStatus'); return status && /失败|退回|退票|冲正|撤销|拒绝|异常/.test(status.raw); });
      if (failed) {
        const status = firstEntry(failed.fields, 'paymentStatus');
        push({
          ...anchorFor(['paymentStatus', 'paidAmount']), issue: '付款状态异常（' + status.raw + '）', risk: '高', rule: 'trace.paymentFailed',
          impact: { type: '付款异常', amount: money((paidItems.find(item => item.doc === failed) || { paid: { value: 0 } }).paid.value) },
          basis: '《' + failed.title + '》付款状态为「' + status.raw + '」，该笔付款可能未实际到账或已退回，请核对银行流水。',
          citations: [cite(status, failed)], crossDocs: [failed.title],
        });
      }
      const payDates = /** @type {{doc:any,entry:any}[]} */ (payments.map(doc => ({ doc, entry: firstEntry(doc.fields, 'payDate') })).filter(item => item.entry && item.entry.parsed));
      const signDate = contract ? firstEntry(contract.fields, 'signDate') : null;
      const earlyPay = signDate && signDate.parsed ? payDates.find(item => item.entry.parsed.iso < signDate.parsed.iso) : undefined;
      if (signDate && signDate.parsed && earlyPay) {
        const first = earlyPay;
        push({
          ...anchorFor(['payDate', 'signDate', 'paidAmount']), issue: '付款日期早于合同签署日期', risk: '高', rule: 'trace.payBeforeSign',
          basis: '《' + first.doc.title + '》付款日期 ' + first.entry.parsed.iso + ' 早于《' + contract.title + '》签署日期 ' + signDate.parsed.iso + '，付款缺乏合同依据。',
          citations: [cite(first.entry, first.doc), cite(signDate, contract)], crossDocs: [first.doc.title, contract.title],
        });
      }
      const invoiceDates = /** @type {{doc:any,entry:any}[]} */ (invoices.map(doc => ({ doc, entry: firstEntry(doc.fields, 'invoiceDate') })).filter(item => item.entry && item.entry.parsed));
      if (invoiceDates.length && payDates.length) {
        const earliestInvoice = invoiceDates.map(item => item.entry.parsed.iso).sort()[0];
        const early = payDates.find(item => item.entry.parsed.iso < earliestInvoice);
        if (early) {
          push({
            ...anchorFor(['payDate', 'invoiceDate', 'paidAmount']), issue: '付款日期早于发票日期', risk: '中', rule: 'trace.payBeforeInvoice',
            basis: '《' + early.doc.title + '》付款日期 ' + early.entry.parsed.iso + ' 早于最早开票日期 ' + earliestInvoice + '，请核对先款后票是否符合约定及税前扣除要求。',
            citations: [cite(early.entry, early.doc), cite(invoiceDates[0].entry, invoiceDates[0].doc)], crossDocs: [early.doc.title, invoiceDates[0].doc.title],
          });
        }
      }
      if (accept) {
        const result = firstEntry(accept.fields, 'acceptResult');
        if (result && /不合格|未通过|不通过|未达标|整改|返工/.test(result.raw)) {
          push({
            ...anchorFor(['acceptResult', 'paymentTerms', 'paidAmount']), issue: '验收不合格但已发生付款', risk: '高', rule: 'trace.acceptFailedPaid',
            impact: { type: '验收不合格已付款', amount: paidSum },
            basis: '《' + accept.title + '》验收结论「' + result.raw + '」，但已有付款合计 ' + paidSum + ' 元；请核对付款是否满足验收合格前提，必要时暂停后续付款并追偿。',
            citations: [cite(result, accept), ...paidItems.slice(0, 2).map(item => cite(item.paid.entry, item.doc))], crossDocs: [accept.title, ...payments.map(doc => doc.title)],
          });
        }
      }
      if (contract && !accept && /验收/.test(contract.body)) {
        push({
          ...anchorFor(['paymentTerms', 'paidAmount', 'total']), issue: '已付款但未提供验收单，无法核对付款前提', risk: '中', rule: 'trace.acceptMissing',
          basis: '合同约定验收相关条款且已发生付款 ' + paidSum + ' 元，但未提供验收单；请补充验收记录以证明付款条件已满足。',
          citations: paidItems.slice(0, 2).map(item => cite(item.paid.entry, item.doc)), crossDocs: payments.map(doc => doc.title),
        });
      }
    }
  }

  /** 跨文件关联审查：字段一致性、单价×数量、发票税额、验收数量/结论、日期先后、财务穿透。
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
        if (['paidAmount', 'payDate', 'paymentStatus', 'serialNo', 'budgetAmount'].includes(def.key)) continue;
        if (def.key === 'total' && ((current.type === '合同' && ref.type === '发票') || (current.type === '发票' && ref.type === '合同'))) continue;
        if (def.key === 'quantity' && (current.type === '验收单' || ref.type === '验收单')) continue;
        if (!mine || !theirs || sameValue(mine, theirs)) continue;
        const anchor = anchorText(body, mine.start);
        const context = ref.type ? '《' + ref.title + '》（' + ref.type + '）' : '《' + ref.title + '》';
        const fieldDiff = typeof mine.parsed === 'number' && typeof theirs.parsed === 'number' ? Math.round(Math.abs(mine.parsed - theirs.parsed) * 100) / 100 : 0;
        push({
          ...anchor, issue: mine.label + '存在不同表述', risk: def.severity, rule: 'cross.field.' + def.key,
          ...(fieldDiff > 0 ? { impact: { type: '金额差异', amount: fieldDiff } } : {}),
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
            impact: { type: '报价差异', amount: Math.round(Math.abs(expected - total.parsed) * 100) / 100 },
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
            impact: { type: '税额差异', amount: Math.round(Math.abs(expected - tax.parsed) * 100) / 100 },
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
            impact: { type: '价税合计差异', amount: Math.round(Math.abs(untaxed.parsed + tax.parsed - total.parsed) * 100) / 100 },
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
          impact: { type: '超合同开票', amount: Math.round((invTotal.parsed - contractTotal.parsed) * 100) / 100 },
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
    // 5) 财务穿透：采购(预算) → 合同 → 验收 → 发票 → 付款回单
    applyFinancialTrace(all, current, body, push, endAnchor);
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

  /** @param {string} body @returns {number} */
  function contractTotalOf(body) {
    const entry = firstEntry(extractFields(body), 'total');
    return entry && typeof entry.parsed === 'number' ? entry.parsed : 0;
  }

  // ---------- 合同条款依赖与冲突分析 ----------
  /** 识别付款、交付、验收、生效条件、付款比例、期限之间的依赖与潜在冲突。 @param {string} body @param {{title?:string, docType?:string}} [options] */
  function clauseDependency(body, options = {}) {
    const type = options.docType || classifyDocument(options.title || '', body).type;
    if (type !== '合同' && !/合同|协议|条款/.test(body)) return [];
    /** @type {any[]} */
    const findings = [];
    const seen = new Set();
    const push = (/** @type {any} */ finding) => {
      const key = [finding.rule, finding.start].join('|');
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ role: '条款依赖', kind: '依赖', line: lineOf(body, finding.start), ...finding });
    };
    const first = (/** @type {RegExp} */ pattern) => pattern.exec(body);
    const span = (/** @type {RegExpExecArray} */ match) => {
      let end = match.index + match[0].length;
      if (body[end] === '。') end++;
      const start = match.index;
      return { start, quote: body.slice(start, end), line: lineOf(body, start) };
    };

    // 1) 付款 / 交付 / 验收 / 开票 互为前提（循环依赖）
    const payAfterAccept = /(?:验收合格|验收通过|验收完成|验收后)[^。\n]{0,12}(?:支付|付款|付清)/g.exec(body);
    const acceptAfterPay = /(?:支付|付款|付清|结清)[^。\n]{0,14}(?:后|之日起)[^。\n]{0,10}(?:组织|进行|开展)?验收/.exec(body);
    if (payAfterAccept && acceptAfterPay && payAfterAccept.index !== acceptAfterPay.index) {
      push({
        ...span(payAfterAccept), issue: '付款与验收互为前提（循环依赖）', risk: '严重', rule: 'dependency.acceptPayCycle',
        basis: '一处约定「验收合格后付款」，另一处约定「付款后验收」，双方均以对方完成为前提，义务无法启动。请明确“先交付并验收、后付款”的单向顺序。',
        citations: [{ kind: '原文', line: lineOf(body, payAfterAccept.index), offset: payAfterAccept.index, quote: payAfterAccept[0] }, { kind: '原文', line: lineOf(body, acceptAfterPay.index), offset: acceptAfterPay.index, quote: acceptAfterPay[0] }],
        replacement: '付款与验收：货物交付后 10 个工作日内由甲方组织验收，验收合格且乙方开具合规发票后 15 个工作日内支付相应款项；验收不以付款为前提。',
      });
    }
    const payAfterDelivery = /(?:交付|交货|到货|安装完成)[^。\n]{0,10}(?:后|之日起)[^。\n]{0,12}(?:支付|付款|付清)/.exec(body);
    const deliveryAfterPay = /(?:收到|在收到|待收到)[^。\n]{0,12}(?:货款|款项|预付款|首付款|首期款)[^。\n]{0,8}(?:后|之日起)[^。\n]{0,10}(?:交付|交货|发货|供货)|(?:先付款后发货|款到发货|款到后发货)/.exec(body);
    if (payAfterDelivery && deliveryAfterPay) {
      push({
        ...span(payAfterDelivery), issue: '付款与交付互为前提（循环依赖）', risk: '严重', rule: 'dependency.payDeliveryCycle',
        basis: '一处约定「交付后付款」，另一处约定「收到款项后交付/款到发货」，交货与付款互为前提，合同无法履行。请约定单向履行顺序或明确预付款与尾款节点。',
        citations: [{ kind: '原文', line: lineOf(body, payAfterDelivery.index), offset: payAfterDelivery.index, quote: payAfterDelivery[0] }, { kind: '原文', line: lineOf(body, deliveryAfterPay.index), offset: deliveryAfterPay.index, quote: deliveryAfterPay[0] }],
        replacement: '交付与付款：合同签订后 5 个工作日内甲方支付合同总价的 30% 作为预付款；乙方应于收到预付款后 20 个工作日内完成交付；验收合格后 15 个工作日内甲方支付剩余款项。',
      });
    }
    const payAfterInvoice = /(?:收到?|依据|凭)[^。\n]{0,6}(?:合规)?(?:发票|增值税专用发票)[^。\n]{0,10}(?:后|之日起)[^。\n]{0,10}(?:支付|付款)/.exec(body);
    const invoiceAfterPay = /(?:支付|付款|付清|收到货款)[^。\n]{0,14}(?:后|之日起)[^。\n]{0,8}(?:开具|开)[^。\n]{0,6}发票|先付款后开票/.exec(body);
    if (payAfterInvoice && invoiceAfterPay) {
      push({
        ...span(payAfterInvoice), issue: '开票与付款互为前提（循环依赖）', risk: '高', rule: 'dependency.invoicePayCycle',
        basis: '同时约定「收到发票后付款」与「付款后开具发票」，开票与付款互为前提。建议明确先票后款或先款后票，并约定开票时限。',
        citations: [{ kind: '原文', line: lineOf(body, payAfterInvoice.index), offset: payAfterInvoice.index, quote: payAfterInvoice[0] }, { kind: '原文', line: lineOf(body, invoiceAfterPay.index), offset: invoiceAfterPay.index, quote: invoiceAfterPay[0] }],
      });
    }

    // 2) 生效条件：多重生效条件冲突；生效条件与履行顺序循环
    const effectiveSign = /(?:自|于)[^。\n]{0,12}(?:签字|盖章|签署|签订)[^。\n]{0,10}(?:之日起|之日|后)?[^。\n]{0,4}生效|(?:双方)?(?:签字|盖章|签署|签订)[^。\n]{0,8}生效/.exec(body);
    const effectivePay = /(?:自|于)[^。\n]{0,12}(?:支付|付清|收到|到账)[^。\n]{0,12}(?:货款|款项|合同款)[^。\n]{0,10}(?:后|之日起)[^。\n]{0,4}生效|(?:生效条件|合同生效)[^。\n]{0,12}(?:支付|付款|收到款项)/.exec(body);
    const effectiveApprove = /(?:自|于|经)[^。\n]{0,10}(?:批准|审批|核准|公证)[^。\n]{0,8}(?:后|之日起)[^。\n]{0,4}生效/.exec(body);
    if (effectiveSign && effectivePay && effectiveSign.index !== effectivePay.index) {
      push({
        ...span(effectivePay), issue: '生效条件表述不一致', risk: '中', rule: 'dependency.effectiveConflict',
        basis: '同时出现「签字盖章生效」与「支付/收到款项后生效」两种生效条件，可能被解释为附加条件或条款冲突。请统一生效条件。',
        citations: [{ kind: '原文', line: lineOf(body, effectiveSign.index), offset: effectiveSign.index, quote: effectiveSign[0] }, { kind: '原文', line: lineOf(body, effectivePay.index), offset: effectivePay.index, quote: effectivePay[0] }],
        replacement: '合同生效：本合同自双方法定代表人或授权代表签字并加盖公章之日起生效。',
      });
    } else if (effectiveSign && effectiveApprove) {
      push({
        ...span(effectiveApprove), issue: '生效条件表述不一致', risk: '中', rule: 'dependency.effectiveConflict',
        basis: '同时出现「签字盖章生效」与「批准/公证后生效」，请确认生效条件是否叠加或择一。',
        citations: [{ kind: '原文', line: lineOf(body, effectiveSign.index), offset: effectiveSign.index, quote: effectiveSign[0] }, { kind: '原文', line: lineOf(body, effectiveApprove.index), offset: effectiveApprove.index, quote: effectiveApprove[0] }],
        replacement: '合同生效：本合同自双方法定代表人或授权代表签字并加盖公章之日起生效。',
      });
    }
    const payTrigger = payAfterAccept || payAfterDelivery;
    if (effectivePay && payTrigger) {
      push({
        ...span(effectivePay), issue: '生效条件与履行顺序循环', risk: '严重', rule: 'dependency.effectiveCycle',
        basis: '合同约定支付/收到款项后生效，但付款又以交付或验收为前提；而交付、验收等履行义务原则上应在合同生效后进行，形成“未生效不能履行、不履行不能生效”的循环。建议改为签字盖章生效。',
        citations: [{ kind: '原文', line: lineOf(body, effectivePay.index), offset: effectivePay.index, quote: effectivePay[0] }, { kind: '原文', line: lineOf(body, payTrigger.index), offset: payTrigger.index, quote: payTrigger[0] }],
        replacement: '合同生效：本合同自双方法定代表人或授权代表签字并加盖公章之日起生效。',
      });
    }

    // 3) 付款比例合计
    const cumulative = /(?:支付|付|累计)至[^。\n]{0,12}\d+(?:\.\d+)?\s*[%％]|付至/.test(body);
    if (!cumulative) {
      /** @type {{value:number,index:number,quote:string}[]} */
      const ratios = [];
      const PAY_STAGE = /(?:预付(?:款)?|首付款?|进度款|到货款|验收款|尾款|余款|质保金|质量保证金)/;
      for (const m of body.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)) {
        const before = body.slice(Math.max(0, m.index - 16), m.index);
        const after = body.slice(m.index + m[0].length, m.index + m[0].length + 12);
        const segBefore = before.split(/[。\n；;，,]/).pop() || '';
        const segAfter = after.split(/[。\n；;，,]/)[0] || '';
        if (PAY_STAGE.test(segBefore) || PAY_STAGE.test(segAfter)) {
          ratios.push({ value: Number(m[1]), index: m.index, quote: body.slice(Math.max(0, m.index - 6), Math.min(body.length, m.index + m[0].length + 8)) });
        }
      }
      if (ratios.length >= 2) {
        const sum = Math.round(ratios.reduce((total, item) => total + item.value, 0) * 100) / 100;
        if (sum > 100.5 || sum < 99.5) {
          ratios.sort((a, b) => a.index - b.index);
          push({
            ...anchorText(body, ratios[0].index), issue: '付款比例合计为 ' + sum + '%，与合同总价' + (sum > 100 ? '不一致（超出 ' + Math.round((sum - 100) * 100) / 100 + '%）' : '存在缺口（' + Math.round((100 - sum) * 100) / 100 + '%）'),
            risk: sum > 100.5 ? '严重' : '高', rule: 'dependency.paymentSum',
            impact: contractTotalOf(body) > 0 ? { type: sum > 100 ? '超比例付款' : '付款缺口', amount: Math.round(Math.abs(100 - sum) / 100 * contractTotalOf(body) * 100) / 100 } : undefined,
            basis: '各付款节点比例相加为 ' + ratios.map(item => item.value + '%').join(' + ') + ' = ' + sum + '%。请核对是否遗漏尾款/质保金，或存在累计表述。',
            citations: ratios.map(item => ({ kind: '原文', line: lineOf(body, item.index), offset: item.index, quote: item.quote.slice(0, 120) })),
          });
        }
      }
    }

    // 4) 期限倒挂：交付前验收；交付/验收晚于合同有效期截止日
    const acceptBeforeDelivery = /(?:交付|交货|到货)(?:之)?前[^。\n]{0,10}验收/.exec(body);
    if (acceptBeforeDelivery) {
      push({
        ...span(acceptBeforeDelivery), issue: '约定在交付前验收，与常规顺序不一致', risk: '中', rule: 'dependency.acceptBeforeDelivery',
        basis: '条款要求在交付/到货前完成验收，可能指到货前检验或预验收；请明确是“到货前检验”还是“交付后验收”，避免无法执行。',
        citations: [{ kind: '原文', line: lineOf(body, acceptBeforeDelivery.index), offset: acceptBeforeDelivery.index, quote: acceptBeforeDelivery[0] }],
      });
    }
    const termEnd = /(?:合同)?(?:有效期|服务期限|合同期限|合作期限)[^。\n]{0,12}(?:至|到|截止(?:到|至)?)\s*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/.exec(body);
    if (termEnd) {
      const end = parseDate(termEnd[1]);
      /** @type {[string, RegExp][]} */
      const datePatterns = [['deliveryDate', /(?:交付日期|交货日期|交付时间|交货时间)[：:\s]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/], ['acceptDate', /(?:验收日期|验收时间)[：: \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/]];
      for (const [key, pattern] of datePatterns) {
        const later = pattern.exec(body);
        const date = later ? parseDate(later[1]) : null;
        if (later && end && date && date.iso > end.iso) {
          push({
            ...span(later), issue: (key === 'deliveryDate' ? '交付日期' : '验收日期') + '晚于合同有效期截止日', risk: '高', rule: 'dependency.deadlineAfterTerm',
            ...(contractTotalOf(body) > 0 ? { impact: { type: '逾期违约金估算', amount: Math.round(Math.round((Date.parse(date.iso) - Date.parse(end.iso)) / 86400000) * contractTotalOf(body) * 0.0005 * 100) / 100, detail: '逾期 ' + Math.round((Date.parse(date.iso) - Date.parse(end.iso)) / 86400000) + ' 日 × 合同总价日万分之五（估算）' } } : {}),
            basis: '合同有效期/服务期限至 ' + end.iso + '，但' + (key === 'deliveryDate' ? '交付日期' : '验收日期') + '为 ' + date.iso + '，履行节点超出合同期限。请调整期限或延长合同有效期。',
            citations: [{ kind: '原文', line: lineOf(body, termEnd.index), offset: termEnd.index, quote: termEnd[0] }, { kind: '原文', line: lineOf(body, later.index), offset: later.index, quote: later[0] }],
          });
        }
      }
    }

    // 5) 定金与违约金并存（提示）
    const deposit = /定金/.exec(body);
    const penalty = /违约金/.exec(body);
    if (deposit && penalty) {
      push({
        ...span(deposit), issue: '同时约定定金与违约金，请明确适用规则', risk: '提示', rule: 'dependency.depositPenalty',
        basis: '法律规定定金与违约金不能同时适用（守约方只能择一主张）；请在条款中明确选择适用定金或违约金，或分别约定适用情形。',
        citations: [{ kind: '原文', line: lineOf(body, deposit.index), offset: deposit.index, quote: deposit[0] }, { kind: '原文', line: lineOf(body, penalty.index), offset: penalty.index, quote: penalty[0] }],
      });
    }
    return findings.sort((x, y) => x.start - y.start);
  }

  // ---------- 审查覆盖率与漏审检测 ----------
  const IMPORTANT_TOPICS = [
    { key: 'parties', name: '当事人信息', pattern: /甲方|乙方|买方|卖方|需方|供方|委托方|受托方|当事人/ },
    { key: 'subject', name: '标的与质量', pattern: /标的|规格|型号|质量|数量/ },
    { key: 'price', name: '价款与金额', pattern: /价款|合同金额|合同总价|总价|金额|单价|预算/ },
    { key: 'payment', name: '付款与结算', pattern: /付款|支付|结算|账期|预付|发票/ },
    { key: 'delivery', name: '交付与履行', pattern: /交付|交货|履行期限|工期|服务期限|到货/ },
    { key: 'acceptance', name: '验收', pattern: /验收/ },
    { key: 'breach', name: '违约责任', pattern: /违约|赔偿|定金/ },
    { key: 'effect', name: '生效与解除', pattern: /生效|解除|终止/ },
    { key: 'dispute', name: '争议解决', pattern: /争议|仲裁|诉讼|管辖/ },
    { key: 'confidential', name: '保密与知识产权', pattern: /保密|知识产权|著作权|专利/ },
  ];
  const SECTION_HEADING = /^\s*(?:#{1,6}\s+|第[一二三四五六七八九十百千零〇\d]+[编章节条]\s*|[一二三四五六七八九十]+、\s*|（[一二三四五六七八九十]+）\s*|\d+(?:\.\d+)*[、.．]\s*)/;

  /** @param {string} body */
  function splitSections(body) {
    const lines = body.split('\n');
    /** @type {{start:number,end:number,line:number,title:string}[]} */
    const sections = [];
    let offset = 0;
    /** @type {{start:number,end:number,line:number,title:string}|null} */
    let current = null;
    for (let i = 0; i < lines.length; i++) {
      const lineStart = offset;
      const lineEnd = offset + lines[i].length;
      offset = lineEnd + 1;
      const heading = SECTION_HEADING.test(lines[i]);
      if (heading || !current) {
        if (current) { current.end = lineStart; sections.push(current); }
        current = { start: lineStart, end: body.length, line: i + 1, title: heading ? lines[i].trim().slice(0, 50) : '开头段落' };
      }
    }
    if (current) { current.end = body.length; sections.push(current); }
    return sections.filter(section => body.slice(section.start, section.end).trim().length > 0);
  }

  /** 审查覆盖率与漏审检测：按章节/表格/附件统计已覆盖与未覆盖的重要单元。
   * @param {string} body @param {any[]} findings @param {{modelCovered?:boolean, attachmentNames?:string[], extraCovered?:any[]}} [options] */
  function analyzeCoverage(body, findings, options = {}) {
    const modelCovered = !!options.modelCovered;
    const sections = splitSections(body);
    const lines = body.split('\n');
    // 表格块（连续 | 行，至少 2 行）
    /** @type {{kind:string,title:string,line:number,start:number,end:number}[]} */
    const extras = [];
    let offset = 0;
    let tableStart = -1, tableLine = 0, tableCount = 0, tableOffset = 0;
    for (let i = 0; i < lines.length; i++) {
      const isRow = /^\s*\|.*\|\s*$/.test(lines[i]);
      if (isRow && tableStart < 0) { tableStart = i; tableLine = i + 1; tableOffset = offset; tableCount = 0; }
      if (isRow) tableCount++;
      if (!isRow && tableStart >= 0) {
        if (tableCount >= 2) extras.push({ kind: 'table', title: '表格（第 ' + tableLine + ' 行起，' + tableCount + ' 行）', line: tableLine, start: tableOffset, end: offset });
        tableStart = -1;
      }
      offset += lines[i].length + 1;
    }
    if (tableStart >= 0 && tableCount >= 2) extras.push({ kind: 'table', title: '表格（第 ' + tableLine + ' 行起，' + tableCount + ' 行）', line: tableLine, start: tableOffset, end: body.length });
    // 附件引用
    const attachments = [];
    const seenAttachment = new Set();
    for (const match of body.matchAll(/附件\s*[0-9一二三四五六七八九十]*\s*[:：、.]?\s*([^\n，。；;]{1,30})/g)) {
      const name = match[1].trim();
      if (!name || /^(?:如|见|另|包括|清单|说明)/.test(name) || seenAttachment.has(name)) continue;
      seenAttachment.add(name);
      attachments.push({ kind: 'attachment', title: '附件「' + name + '」', line: lineOf(body, match.index), start: match.index, end: match.index + match[0].length });
    }
    const list = findings || [];
    const extraCovered = Array.isArray(options.extraCovered) ? options.extraCovered : [];
    const isExtraCovered = (/** @type {number} */ start) => extraCovered.some((/** @type {any} */ entry) => Array.isArray(entry) ? entry[0] === start : entry === start);
    const sectionReports = sections.map(section => {
      const text = body.slice(section.start, section.end);
      const topics = IMPORTANT_TOPICS.filter(topic => topic.pattern.test(text)).map(topic => topic.name);
      const count = list.filter(item => Number.isSafeInteger(item.start) && item.start >= section.start && item.start < section.end + 1).length;
      return { line: section.line, title: section.title, start: section.start, end: section.end, topics, findings: count,
        covered: modelCovered || count > 0 || isExtraCovered(section.start), modelCovered };
    });
    const important = sectionReports.filter(section => section.topics.length > 0);
    /** @type {any[]} */
    const missed = [];
    for (const section of important) {
      if (section.covered) continue;
      missed.push({ kind: 'clause', title: section.title, line: section.line, start: section.start, end: section.end,
        topics: section.topics, reason: '本地规则未命中且未经模型复核（' + section.topics.join('、') + '）', supplemental: true });
    }
    for (const extra of extras) {
      if (modelCovered || isExtraCovered(extra.start)) continue;
      missed.push({ kind: 'table', title: extra.title, line: extra.line, start: extra.start, end: extra.end, topics: ['表格'],
        reason: '表格未经过模型逐行核对，建议补充审查', supplemental: true });
    }
    const reviewedAttachments = new Set(options.attachmentNames || []);
    for (const attachment of attachments) {
      const name = attachment.title.slice(3, -1);
      if (reviewedAttachments.has(name)) continue;
      missed.push({ kind: 'attachment', title: attachment.title, line: attachment.line, start: attachment.start, end: attachment.end, topics: ['附件'],
        reason: '附件未提供正文，无法自动审查，请上传附件或人工核对', supplemental: false });
    }
    const total = important.length + extras.length + attachments.length;
    const coveredCount = important.filter(section => section.covered).length + extras.filter(extra => modelCovered || isExtraCovered(extra.start)).length;
    const ratio = total ? Math.round(100 * coveredCount / total) : 100;
    return { ratio, covered: coveredCount, total, modelCovered, localScanned: true,
      sections: sectionReports, tables: extras.length, attachments: attachments.map(item => item.title), missed };
  }

  // ---------- 证据充分性与反向验证 ----------
  const CLAIM_RULES = ['fact.verified_claim', 'finance.paid_status', 'compliance.approved_claim', 'law.contract_claim'];

  /** 判断单条结论的证据是否充分：充分 / 基本充分 / 不足。 @param {any} finding */
  function assessEvidence(finding) {
    const citations = Array.isArray(finding.citations) ? finding.citations : [];
    const hasStandard = citations.some(/** @param {any} c */ c => c && c.kind === '标准');
    const hasCross = citations.some(/** @param {any} c */ c => c && c.kind === '对照材料');
    const rule = String(finding.rule || '');
    const issue = String(finding.issue || finding.label || '');
    const isModel = rule.startsWith('model.');
    const isClaim = CLAIM_RULES.includes(rule);
    const isDeterministic = !isModel && !isClaim;
    /** @type {string[]} */
    const reasons = [];
    /** @type {string[]} */
    const missing = [];
    let score = 0;
    if (isDeterministic && rule) { score += 0.55; reasons.push('命中确定性规则 ' + rule); }
    else if (isModel) { score += 0.3; reasons.push('模型意见（' + (finding.kind || '语义') + '）'); if (issue.includes('双模型一致')) { score += 0.1; reasons.push('双模型一致'); } }
    else if (isClaim) { score += 0.25; reasons.push('断言类表述需外部原始记录佐证'); missing.push('需提供原始凭证/流水/审批记录'); }
    if (hasStandard) { score += 0.2; reasons.push('已匹配制度/法规依据'); } else missing.push('未匹配到制度/法规依据');
    if (hasCross) { score += 0.2; reasons.push('有对照材料原文'); } else if (!isDeterministic) missing.push('缺少对照材料原文');
    if (finding.quote) score += 0.05;
    if (isModel && issue === '模型建议复核') missing.push('仅单模型提出，建议人工复核或双模型交叉验证');
    score = Math.max(0, Math.min(1, Math.round(score * 100) / 100));
    const level = score >= 0.7 ? '充分' : score >= 0.45 ? '基本充分' : '不足';
    return { score, level, reasons, missing };
  }

  /** 反向验证：主动寻找可推翻/弱化当前结论的原文、例外、口径或对照材料证据。
   * @param {any} finding @param {{body?:string, references?:any[]}} [options] */
  function counterVerify(finding, options = {}) {
    const body = options.body || '';
    const references = Array.isArray(options.references) ? options.references : [];
    /** @type {{source:string,title:string,line:number,quote:string,reason:string}[]} */
    const evidence = [];
    const rule = String(finding.rule || '');
    const issue = String(finding.issue || finding.label || '');
    const quote = String(finding.quote || '');
    const start = Number.isSafeInteger(finding.start) ? finding.start : (quote ? body.indexOf(quote) : -1);
    // 1) 原文同句的否定、例外、优先约定
    if (start >= 0 && quote && body.slice(start, start + quote.length) === quote) {
      const left = body.slice(0, start);
      const sentStart = Math.max(left.lastIndexOf('。'), left.lastIndexOf('\n'), left.lastIndexOf('；'), left.lastIndexOf('！'), left.lastIndexOf('？')) + 1;
      const rest = body.slice(start + quote.length);
      const endOffset = rest.search(/[。\n；！？]/);
      const sentEnd = endOffset >= 0 ? start + quote.length + endOffset : body.length;
      const sentence = body.slice(sentStart, sentEnd);
      if (/(?:尚未|并未|未曾|未予|并非|不是|不得|禁止|无需|无须|不承担|不视为|不构成|不适用)/.test(sentence) &&
          !/(?:尚未|并未|未|不得|禁止|无需|无须|不承担|不视为)/.test(quote) && !rule.startsWith('dependency.')) {
        evidence.push({ source: '原文', title: '当前文稿', line: lineOf(body, sentStart), quote: sentence.slice(0, 160), reason: '同一句含否定/禁止表述，结论可能不成立' });
      }
      if (/(?:除[^。；\n]{1,24}外|除非|除外|例外|另有约定|另有规定|以[^。；\n]{1,14}为准)/.test(sentence) && !/除[^。；\n]{0,24}外|除非|除外|例外|另有约定|另有规定/.test(quote)) {
        evidence.push({ source: '原文', title: '当前文稿', line: lineOf(body, sentStart), quote: sentence.slice(0, 160), reason: '同一句含例外或优先约定，可能已排除该风险' });
      }
    }
    // 2) 金额口径：不含税 vs 含税
    if (/^(?:cross\.|trace\.)/.test(rule)) {
      const texts = (Array.isArray(finding.citations) ? finding.citations : []).map(/** @param {any} c */ c => String(c.quote || '')).join(' ') + ' ' + quote;
      if (/不含税|未税/.test(texts) && /含税|价税合计/.test(texts) && /金额|价税|total/.test(rule + issue)) {
        evidence.push({ source: '口径', title: '金额口径', line: finding.line || 1, quote: quote.slice(0, 120), reason: '比对双方分别为不含税与含税口径，需换算后比较' });
      }
    }
    // 3) 断言类规则：对照材料是否显示相关记录已存在
    if (CLAIM_RULES.includes(rule)) {
      const positive = /已(?:支付|付款|结清|到账|签署|生效|获批|批准|核对|核验)/.test(quote) || /审批|签署|生效|核验/.test(issue + quote);
      if (positive) {
        for (const ref of references) {
          const text = String(ref.body || '');
          const hitLine = (text.match(/[^\n]*(?:付款回单|银行回单|回单编号|已支付|已到账|已结清|已签署|已批准|批准文件|会议纪要)[^\n]*/) || [''])[0];
          if (hitLine && /(?:成功|已支付|已到账|已结清|已签署|已批准|同意|生效)/.test(hitLine)) {
            evidence.push({ source: '对照材料', title: ref.title || '参考材料', line: lineOf(text, text.indexOf(hitLine)), quote: hitLine.slice(0, 140), reason: '对照材料显示相关记录已存在，可能支持该表述，请人工确认对应关系' });
            break;
          }
        }
      }
    }
    let verdict = '维持';
    if (evidence.length) {
      if (evidence.some(item => item.reason.includes('可能不成立') || item.reason.includes('可能已排除'))) verdict = '可推翻';
      else verdict = '弱化';
    }
    return { verdict, evidence: evidence.slice(0, 3), checked: ['原文上下文', '否定/例外/口径', '对照材料'] };
  }

  // ---------- 制度效力层级冲突检测 ----------
  /** @type {Record<string, number>} */
  const AUTHORITY_RANK = { 法律法规: 4, 行业规范: 3, 集团制度: 2, 部门规定: 1 };
  /** @type {[string, RegExp][]} */
  const STANDARD_DOMAINS = [
    ['差旅住宿', /住宿|酒店|房费|差旅/],
    ['采购招标', /采购|招标|比价|询价|单一来源/],
    ['报销管理', /报销|费用|票据/],
    ['付款账期', /付款|账期|结算|支付/],
    ['审批权限', /审批|批准|签批|授权/],
    ['休假管理', /年假|事假|病假|请假|休假/],
    ['违约金', /违约金|滞纳金/],
    ['保密期限', /保密|涉密/],
    ['质保期限', /质保|保修/],
    ['培训服务期', /培训|服务期/],
    ['合同审查时限', /合同审查|审查期限|审核时限/],
  ];
  /** @param {string} unit */
  function unitBucket(unit) {
    if (/万元|元/.test(unit)) return 'money';
    if (/%|％/.test(unit)) return 'percent';
    if (/工作日/.test(unit)) return 'workdays';
    if (/日|天/.test(unit)) return 'days';
    if (/月/.test(unit)) return 'months';
    if (/年/.test(unit)) return 'years';
    return unit;
  }
  /** @param {number} value @param {string} unit */
  function unitValue(value, unit) {
    if (/万元/.test(unit)) return { value: value * 10000, unit: '元' };
    if (/[%％]/.test(unit)) return { value, unit: '%' };
    if (/自然日|^日$|^天$/.test(unit)) return { value, unit: '日' };
    if (/工作日/.test(unit)) return { value, unit: '工作日' };
    if (/个月|^月$/.test(unit)) return { value, unit: '月' };
    return { value, unit };
  }

  /** 制度冲突检测：同一事项在不同制度中数值或要求不一致时给出冲突与效力层级处理建议。
   * @param {any[]} standards */
  function detectStandardConflicts(standards) {
    /** @type {Map<string, any[]>} */
    const groups = new Map();
    for (const standard of standards || []) {
      const body = String(standard.body || '');
      if (!body) continue;
      let offset = 0;
      for (const rawLine of body.split('\n')) {
        const line = rawLine.trim();
        const lineStart = offset;
        offset += rawLine.length + 1;
        if (!line) continue;
        const domain = STANDARD_DOMAINS.find(([, pattern]) => pattern.test(line));
        if (!domain) continue;
        const re = /(\d+(?:\.\d+)?)\s*(万元|元|%|％|个?工作日|个?自然日|个月|年|天|日)/g;
        for (const match of line.matchAll(re)) {
          const rawUnit = String(match[2] || '');
          const bucket = unitBucket(rawUnit);
          const normalized = unitValue(Number(match[1]), rawUnit);
          const key = domain[0] + '|' + bucket;
          const item = { domain: domain[0], bucket, unit: normalized.unit, value: normalized.value, raw: match[0], quote: line.slice(0, 160),
            line: lineOf(body, lineStart), doc: standard.doc || '', title: standard.title || standard.doc || '未命名制度',
            revision: standard.revision || 1, authority: standard.authority || '未分层', effective: standard.effective || '', expires: standard.expires || '' };
          let bucketList = groups.get(key);
          if (!bucketList) { bucketList = []; groups.set(key, bucketList); }
          bucketList.push(item);
        }
      }
    }
    /** @type {any[]} */
    const conflicts = [];
    for (const items of groups.values()) {
      const docs = new Map();
      for (const item of items) if (!docs.has(item.doc)) docs.set(item.doc, item);
      if (docs.size < 2) continue;
      const values = [...docs.values()];
      const distinct = new Set(values.map(item => item.value));
      if (distinct.size < 2) continue;
      const ranked = values.slice().sort((a, b) => (AUTHORITY_RANK[b.authority] || 0) - (AUTHORITY_RANK[a.authority] || 0) ||
        String(b.effective).localeCompare(String(a.effective)) || b.revision - a.revision);
      const topRank = AUTHORITY_RANK[ranked[0].authority] || 0;
      const top = ranked.filter(item => (AUTHORITY_RANK[item.authority] || 0) === topRank);
      conflicts.push({
        topic: values[0].domain, bucket: values[0].bucket,
        values: values.map(item => ({ doc: item.doc, title: item.title, revision: item.revision, authority: item.authority,
          effective: item.effective, expires: item.expires, value: item.value, unit: item.unit, raw: item.raw, quote: item.quote, line: item.line })),
        recommended: top.map(item => ({ title: item.title, authority: item.authority, value: item.value, unit: item.unit, raw: item.raw })),
        hint: '同一事项数值不一致：按效力层级 法律法规 > 行业规范 > 集团制度 > 部门规定 优先适用；同层级以生效日期较新者或特别规定优先。',
        rule: 'standard.conflict.' + values[0].domain + '.' + values[0].bucket,
      });
    }
    return conflicts.sort((a, b) => a.topic.localeCompare(b.topic));
  }

  // ---------- 风险金额量化、履约要素抽取、审查沙盘与谈判辅助（v0.81） ----------
  /** @param {any} finding @param {string} body */
  function inferImpact(finding, body) {
    const rule = String(finding.rule || '');
    const total = contractTotalOf(body);
    if (rule === 'finance.sum') {
      const expected = /= *([\d.]+) *元/.exec(String(finding.basis || ''));
      const actual = /([\d.]+)元/.exec(String(finding.quote || ''));
      if (expected && actual) return { type: '金额差错', amount: Math.abs(Number(actual[1]) - Number(expected[1])), detail: '原值 ' + actual[1] + ' 元，应为 ' + expected[1] + ' 元' };
    }
    if (rule === 'stance.penaltyHigh' || rule === 'stance.depositHigh') {
      const rate = /[（(](\d+(?:\.\d+)?)%[）)]/.exec(String(finding.issue || ''));
      if (rate && total > 0) {
        if (rule === 'stance.penaltyHigh') return { type: '违约金估算', amount: total * Number(rate[1]) / 100, detail: '按合同总价 × ' + rate[1] + '% 估算' };
        if (Number(rate[1]) > 20) return { type: '定金超限', amount: total * (Number(rate[1]) - 20) / 100, detail: '超出 20% 上限部分：合同总价 × ' + (Number(rate[1]) - 20) + '%' };
      }
    }
    if (rule === 'stance.payAfterAcceptLong' && total > 0) {
      const days = /(?:60|90|120|180)\s*(?:个)?(?:自然)?日/.exec(body);
      if (days) {
        const n = Number((/(\d+)/.exec(days[0]) || [0, 0])[1]);
        return { type: '资金占用成本估算', amount: total * 0.035 * n / 365, detail: '按年化 3.5% × ' + n + ' 日估算（乙方资金占用）' };
      }
    }
    return null;
  }
  /** @param {any} finding @param {{body?:string}} [context] */
  function quantifyFinding(finding, context = {}) {
    if (!finding) return finding;
    const body = context.body || '';
    let impact = finding.impact || inferImpact(finding, body);
    if (!impact) return finding;
    if (impact.amount === undefined || impact.amount === null) return finding;
    const amount = Math.round(Number(impact.amount) * 100) / 100;
    if (!(amount > 0)) return finding;
    impact = { type: impact.type || '风险金额', amount, label: (impact.type || '风险金额') + ' 约 ' + amount.toLocaleString('zh-CN') + ' 元', ...(impact.detail ? { detail: impact.detail } : {}) };
    return { ...finding, impact };
  }
  /** @param {any[]} findings @param {{body?:string}} [context] */
  function quantifyFindings(findings, context = {}) {
    return (findings || []).map(item => quantifyFinding(item, context));
  }
  /** @param {any[]} findings */
  function exposureSummary(findings) {
    /** @type {Record<string, number>} */
    const byType = {};
    let total = 0;
    const items = [];
    for (const finding of findings || []) {
      if (!finding || !finding.impact || !(Number(finding.impact.amount) > 0)) continue;
      const amount = Number(finding.impact.amount);
      total += amount;
      const type = finding.impact.type || '风险金额';
      byType[type] = (byType[type] || 0) + amount;
      items.push({ rule: finding.rule || '', issue: finding.issue || finding.label || '', type, amount, risk: normalizeRisk(finding.risk) });
    }
    total = Math.round(total * 100) / 100;
    for (const key of Object.keys(byType)) byType[key] = Math.round(byType[key] * 100) / 100;
    return { total, currency: '元', byType, items, count: items.length, note: '分项估算汇总（同一事项可能对应多条相关结论，未跨项去重），仅供谈判与决策参考' };
  }

  /** 从合同正文抽取履约要素（交付、验收、付款、合同到期、续约、质保到期）。 @param {string} body */
  function extractObligations(body) {
    const text = String(body || '');
    /** @type {{kind:string,title:string,due:string,line:number,quote:string}[]} */
    const list = [];
    const seen = new Set();
    const DATE_ANY = /(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/;
    const push = (/** @type {string} */ kind, /** @type {string} */ title, /** @type {string|null} */ iso, /** @type {string} */ raw) => {
      if (!iso || seen.has(kind + '|' + iso)) return;
      seen.add(kind + '|' + iso);
      const idx = raw ? text.indexOf(raw) : -1;
      list.push({ kind, title, due: iso, line: idx >= 0 ? lineOf(text, idx) : 1, quote: idx >= 0 ? raw.trim().slice(0, 120) : '' });
    };
    /** @type {[string, string, RegExp][]} */
    const rules = [
      ['交付', '交付/交货', /(?:交付日期|交货日期|交付时间|交货时间|供货日期)[：: \t]*[^\n。；]{0,8}?(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})|(?:应于|须于|须在|应在)[ \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})[ \t]*(?:前)?(?:交付|交货|供货|完成交付)/g],
      ['验收', '验收', /(?:验收日期|验收时间)[：: \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})|(?:应于|须于|于|在)[ \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})[ \t]*(?:前)?(?:完成)?组织?验收/g],
      ['付款', '付款', /(?:付款日期|支付日期)[：: \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})|(?:应于|须于|于|在)[ \t]*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})[ \t]*(?:前|之前)?(?:支付|付款|付清)/g],
      ['合同到期', '合同/服务到期', /(?:合同)?(?:有效期|服务期限|合同期限|合作期限)[^。\n]{0,12}(?:至|到|截止(?:到|至)?)\s*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/g],
      ['续约', '续约', /(?:续约|续期|续签|租期届满)[^。\n]{0,16}?(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/g],
    ];
    for (const [kind, title, pattern] of rules) {
      for (const match of text.matchAll(pattern)) {
        const dateMatch = DATE_ANY.exec(match[0]);
        const parsed = dateMatch ? parseDate(dateMatch[1]) : null;
        push(kind, title, parsed ? parsed.iso : null, match[0]);
      }
    }
    // 质保期：相对交付日期/签署日期计算到期日
    const warranty = /(?:质保期|保修期)[^。\n]{0,10}?(\d+)\s*(个月|月|年|天|日)/.exec(text);
    if (warranty) {
      const baseEntry = firstEntry(extractFields(text), 'deliveryDate') || firstEntry(extractFields(text), 'acceptDate') || firstEntry(extractFields(text), 'signDate');
      const baseRaw = baseEntry && baseEntry.parsed ? baseEntry.parsed.iso : null;
      if (baseRaw) {
        const n = Number(warranty[1]);
        const months = /年/.test(warranty[2]) ? n * 12 : /月/.test(warranty[2]) ? n : 0;
        let due = baseRaw;
        if (months) {
          const [y, m, d] = baseRaw.split('-').map(Number);
          due = new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
        } else {
          const [y, m, d] = baseRaw.split('-').map(Number);
          due = new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
        }
        push('质保到期', '质保期届满', due, warranty[0]);
      }
    }
    return list.sort((a, b) => a.due.localeCompare(b.due));
  }

  /** 审查沙盘：模拟修改预付款比例、违约金比例、付款账期后的评分与风险变化。
   * @param {{prepay?:number, penalty?:number, termDays?:number}} params @param {any[]} baseFindings @param {{stance?:string}} [options] */
  function sandbox(params, baseFindings, options = {}) {
    const clause = /^(?:stance\.(?:advanceFull|payAfterAcceptLong|penaltyHigh|depositHigh)|sandbox\.)/;
    const base = (baseFindings || []).filter(item => !clause.test(String(item.rule || '')));
    const stance = options.stance || '中立';
    /** @type {any[]} */
    const simulated = [];
    const add = (/** @type {string} */ rule, /** @type {string} */ issue, /** @type {string} */ risk, /** @type {string} */ basis, /** @type {string} */ replacement) =>
      simulated.push({ role: '审查沙盘', kind: '沙盘', rule, issue, risk, basis, replacement, start: 0, quote: '【沙盘模拟】', line: 1 });
    const prepay = Number(params.prepay);
    if (Number.isFinite(prepay) && prepay >= 0 && prepay <= 100) {
      if (stance === '乙方') {
        if (prepay < 20) add('sandbox.prepay', '预付款比例 ' + prepay + '%，乙方垫资与回款风险偏高', prepay === 0 ? '中' : '中', '乙方视角：预付款低于 20% 且后续款项需验收后支付，前期投入由乙方垫付。', '付款方式：合同签订后 5 个工作日内甲方支付合同总价的 30% 作为预付款；验收合格后 15 个工作日内支付至 95%，剩余 5% 作为质保金。');
      } else if (prepay >= 80) add('sandbox.prepay', '预付款比例 ' + prepay + '%，甲方资金风险高', '高', '甲方视角：预付款达到或超过 80%，缺少验收与质保制约。', '付款方式：合同签订后 5 个工作日内支付合同总价的 30% 作为预付款；验收合格后 15 个工作日内支付至 95%，剩余 5% 作为质保金。');
      else if (prepay >= 50) add('sandbox.prepay', '预付款比例 ' + prepay + '%，甲方资金风险需关注', '中', '甲方视角：预付款比例超过 50%，建议配套履约保函。', '付款方式：预付款不超过合同总价的 30%，并要求乙方提供同等金额的履约保函。');
    }
    const penalty = Number(params.penalty);
    if (Number.isFinite(penalty) && penalty >= 0 && penalty <= 100 && penalty > 20) {
      add('sandbox.penalty', '违约金比例 ' + penalty + '%，超过 20% 参考上限', penalty > 30 ? '严重' : '高', '约定的违约金过分高于实际损失时可被请求调减，比例建议不超过 20%，并设置累计上限。', '违约责任：违约金按每日万分之五计算，累计不超过合同总价的 10%。');
    }
    const termDays = Number(params.termDays);
    if (Number.isFinite(termDays) && termDays > 0) {
      if (termDays > 90) add('sandbox.term', '付款账期 ' + termDays + ' 日，回款周期过长', '高', '账期超过 90 日，乙方资金占用与坏账风险明显上升。', '付款期限：验收合格并收到合规发票后 30 日内支付。');
      else if (termDays > 60) add('sandbox.term', '付款账期 ' + termDays + ' 日，回款周期偏长', '中', '账期超过 60 日，建议缩短或约定逾期利息。', '付款期限：验收合格并收到合规发票后 30 日内支付。');
      else if (termDays > 30) add('sandbox.term', '付款账期 ' + termDays + ' 日，建议明确逾期责任', '低', '账期超过 30 日，应约定逾期付款违约金。', '付款期限：验收合格并收到合规发票后 30 日内支付，逾期按日万分之五支付违约金。');
    }
    const before = scoreFindings(baseFindings || []);
    const combined = base.concat(simulated);
    const after = scoreFindings(combined);
    return { before, after, delta: after.overall - before.overall, simulated, findings: combined };
  }

  /** 谈判辅助：根据审查结论生成谈判要点、可接受条件与备选条款。 @param {any[]} findings @param {{stance?:string}} [options] */
  function negotiationBrief(findings, options = {}) {
    const rank = (/** @type {any} */ item) => ({ 严重: 4, 高: 3, 中: 2, 低: 1, 提示: 0 }[normalizeRisk(item.risk)] || 0);
    const list = (findings || []).slice().sort((a, b) => rank(b) - rank(a));
    const points = [];
    const must = [];
    const trade = [];
    const concessions = [];
    for (const item of list) {
      const risk = normalizeRisk(item.risk);
      const issue = item.issue || item.label || '';
      const entry = { rule: item.rule || '', issue, risk, role: item.role || '',
        priority: risk === '严重' ? '底线（必须修改）' : risk === '高' ? '重点争取' : risk === '中' ? '可交换/可让步' : '可接受',
        position: item.replacement ? '要求修改为：' + item.replacement : (item.basis || '请在谈判中核实并书面确认'),
        fallback: risk === '严重' ? '不接受维持原条款；如对方坚持，建议暂停签署或上报审批' : risk === '高' ? '至少取得书面补充约定、增加担保或对等责任' : risk === '中' ? '可用其他条款交换（如价格、账期、服务范围）' : '可作为让步筹码换取核心条款',
        clause: item.replacement || '' };
      points.push(entry);
      if (risk === '严重' || risk === '高') must.push(entry);
      else if (risk === '中') trade.push(entry);
      else concessions.push(entry);
    }
    const summary = points.length
      ? '共 ' + points.length + ' 项：必守 ' + must.length + ' 项（严重/高）、可交换 ' + trade.length + ' 项（中）、可让步 ' + concessions.length + ' 项（低/提示）。'
      : '未发现需要谈判的风险条款。';
    return { stance: options.stance || '中立', summary, points, must, trade, concessions };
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
    clauseDependency, splitSections, analyzeCoverage, assessEvidence, counterVerify, detectStandardConflicts, AUTHORITY_RANK,
    quantifyFinding, quantifyFindings, exposureSummary, extractObligations, sandbox, negotiationBrief,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeReviewAdv = api;
})();
