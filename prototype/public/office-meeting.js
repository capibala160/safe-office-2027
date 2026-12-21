'use strict';

// 智能会议中心引擎（v0.82，浏览器与 Node 共用，UMD）：
//   转写稿解析/发言人区分、决议与待办抽取、本地纪要生成、会议智能审查（金额变动/审批/付款条件/
//   跨会议决议冲突/事实依据/合规风险）、敏感信息识别与脱敏。纯函数，不访问网络与存储。
(function () {
  const RISKS = ['严重', '高', '中', '低', '提示'];
  /** @type {Record<string, number>} */
  const RISK_WEIGHT = { 严重: 25, 高: 12, 中: 6, 低: 2, 提示: 0.5 };
  /** @type {Record<string, number>} */
  const RISK_RANK = { 严重: 5, 高: 4, 中: 3, 低: 2, 提示: 1 };
  const STOP_SPEAKERS = /^(预算|金额|时间|日期|议题|结论|合计|总计|备注|主题|地点|参会|主持|内容|决定|决议|待办|任务|风险|说明|注意|问题|原因|方案|计划|目标|结果|费用|成本|合同|项目|会议)$/;

  /** @param {any} risk */
  function normalizeRisk(risk) {
    const value = String(risk || '').trim();
    if (RISKS.includes(value)) return value;
    if (value === '待核实' || value === '中风险' || value === '中等') return '中';
    if (value === '高风险') return '高';
    if (value === '低风险') return '低';
    return '提示';
  }

  /** @param {number} ms */
  function formatTime(ms) {
    const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  /** 解析 mm:ss / hh:mm:ss 为毫秒；无效返回 null。 @param {string} text */
  function parseClock(text) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text || '').trim());
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const c = m[3] !== undefined ? Number(m[3]) : null;
    if (c === null) return (a * 60 + b) * 1000;
    return (a * 3600 + b * 60 + c) * 1000;
  }

  /** 日期加减（YYYY-MM-DD，UTC 算术）。 @param {string} iso @param {number} days */
  function addDays(iso, days) {
    const base = Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(base)) return String(iso).slice(0, 10);
    return new Date(base + days * 86400000).toISOString().slice(0, 10);
  }

  /** 金额解析：要求带 元/块/万/亿/千/￥ 等单位，返回元；无法解析返回 null。 @param {string} text */
  function parseAmount(text) {
    const source = String(text || '');
    const m = /(?:人民币|RMB|￥|¥)?\s*(\d[\d,]*(?:\.\d+)?)\s*(亿|万|千)?\s*(元|圆|块)?/.exec(source);
    if (!m) return null;
    if (!m[2] && !m[3] && !/[￥¥]/.test(source.slice(Math.max(0, m.index - 2), m.index + 1))) return null;
    const value = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(value)) return null;
    /** @type {Record<string, number>} */
    const unit = { 亿: 100000000, 万: 10000, 千: 1000 };
    return Math.round(value * (m[2] ? unit[m[2]] : 1) * 100) / 100;
  }

  /** @param {number} value */
  function formatAmount(value) {
    if (!Number.isFinite(value)) return '';
    if (value !== 0 && Math.abs(value) % 10000 === 0) return (value / 10000) + '万元';
    return Math.round(value * 100) / 100 + '元';
  }

  /** @param {string} line */
  function looksLikeField(line) {
    return /^[^：:]{1,8}[：:]/.test(line) && STOP_SPEAKERS.test(line.split(/[：:]/)[0].trim());
  }

  /**
   * 解析粘贴的转写稿：支持「[00:01:23] 张三：内容」「00:01 张三: 内容」「张三：内容」等行。
   * 无时间戳时按语速估算（4 字/秒，段间 0.5 秒）；无发言人标签时按轮次切分为 发言人A / 发言人B。
   * @param {string} text @param {{startMs?: number}} [options]
   */
  function parseTranscript(text, options = {}) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
    /** @type {{startMs:number,endMs:number,speaker:string,text:string,source:string}[]} */
    const segments = [];
    let cursor = Math.max(0, Number(options.startMs) || 0);
    let lastExplicit = false;
    let lastSpeaker = '';
    for (const raw of lines) {
      let line = raw;
      if (looksLikeField(line)) {
        // 字段行（如“议题：预算调整”）并入上一段或作为无发言人内容
      }
      let startMs = null;
      let endMs = null;
      const bracketTime = /^[[【(（]?(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[-~—至]\s*(\d{1,2}:\d{2}(?::\d{2})?))?[\]】)）]?\s*/.exec(line);
      if (bracketTime) {
        startMs = parseClock(bracketTime[1]);
        if (bracketTime[2]) endMs = parseClock(bracketTime[2]);
        line = line.slice(bracketTime[0].length).trim();
      } else {
        const plainTime = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(line);
        if (plainTime && parseClock(plainTime[1]) !== null) {
          startMs = parseClock(plainTime[1]);
          line = plainTime[2].trim();
        }
      }
      let speaker = '';
      const sp = /^(?:发言人\s*[A-Za-z0-9一二三四五六七八九十]*|[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_·]{0,9})\s*[：:]\s*(.+)$/.exec(line);
      if (sp) {
        const name = line.slice(0, line.length - sp[1].length).replace(/[：:]\s*$/, '').trim();
        if (name && !STOP_SPEAKERS.test(name) && !/[，。；,.!?！？]/.test(name)) {
          speaker = name;
          line = sp[1].trim();
        }
      }
      if (!line) continue;
      if (startMs === null) {
        startMs = cursor;
        endMs = cursor + Math.max(3000, Math.min(30000, Math.round(line.length * 250)));
      }
      if (!Number.isFinite(startMs)) startMs = cursor;
      if (endMs === null || !Number.isFinite(endMs) || endMs <= startMs) {
        endMs = startMs + Math.max(2000, Math.min(30000, Math.round(line.length * 250)));
      }
      let explicit = !!speaker;
      if (!speaker) {
        if (lastSpeaker && lastExplicit) {
          // 同一发言人的续行：并到上一段
          const prev = segments[segments.length - 1];
          if (prev && prev.speaker === lastSpeaker) {
            prev.text += (/[。？?!！]$/.test(prev.text) ? '' : ' ') + line;
            prev.endMs = Math.max(prev.endMs, endMs);
            cursor = Math.max(cursor, endMs) + 500;
            continue;
          }
          speaker = lastSpeaker;
        } else if (lastSpeaker) {
          // 无发言人标签的对话稿：按行轮次区分为 发言人A / 发言人B
          speaker = lastSpeaker === '发言人A' ? '发言人B' : '发言人A';
        } else {
          speaker = '发言人A';
        }
      }
      lastSpeaker = speaker;
      lastExplicit = explicit;
      segments.push({ startMs, endMs, speaker, text: line.slice(0, 2000), source: 'import' });
      cursor = Math.max(cursor, endMs) + 500;
    }
    return segments;
  }

  /** 把一段话拆成句子（保留引号内内容，按句末标点与分号/换行切分）。 @param {string} text */
  function sentences(text) {
    const out = [];
    let buf = '';
    const chars = String(text || '');
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      buf += ch;
      if (/[。！？!?；;\n]/.test(ch)) {
        const trimmed = buf.trim();
        if (trimmed) out.push(trimmed.replace(/[；;]$/, '。'));
        buf = '';
      }
    }
    const rest = buf.trim();
    if (rest) out.push(rest);
    return out;
  }

  /** @param {string} text */
  function stripEnd(text) {
    return String(text || '').replace(/[。；;，,\s]+$/, '');
  }

  const DECISION_RE = /(决定|决议|一致同意|原则上同意|同意|通过|确定|拍板|明确|要求|调整为|调整为|调为|取消|暂缓|终止|撤回|不再|批准|批复)/;
  const UNCERTAIN_RE = /(是否|能否|要不要|建议|可以考虑|待定|讨论一下|如果|假如|拟于|也许|可能)/;
  const OWNER_EXCLUDE = new Set(['大家', '我们', '会议', '项目', '预算', '合同', '采购', '部门', '公司', '下周', '本周', '月底', '主要', '需要', '必须', '相关', '全体', '各方', '双方', '负责人', '责任', '请', '由', '让', '同意', '决定', '要求']);
  const WEEKDAYS = '日一二三四五六';

  /** 从句子中提取责任人。 @param {string} sentence */
  function extractOwner(sentence) {
    const patterns = [
      /(?:由|请|让)\s*([\u4e00-\u9fa5A-Za-z]{2,4}?)\s*(?:负责|牵头|跟进|落实|组织|完成|在|于)/,
      /(?:由|请)\s*([\u4e00-\u9fa5A-Za-z]{2,4})(?=[，,。；;\s])/,
      /(?:负责人|责任人|跟进人)[：:\s]*([\u4e00-\u9fa5A-Za-z]{2,10})/,
      /([\u4e00-\u9fa5A-Za-z]{2,4}?)\s*负责/,
      /@([\w\u4e00-\u9fa5]{2,12})/,
    ];
    for (const pattern of patterns) {
      const m = pattern.exec(sentence);
      if (m && m[1] && !OWNER_EXCLUDE.has(m[1].trim())) return m[1].trim().replace(/(负责|牵头|跟进|落实)$/, "");
    }
    return '';
  }

  /** 从句子中提取截止日期（相对会议日期计算）。 @param {string} sentence @param {string} meetingDate */
  function extractDue(sentence, meetingDate) {
    const base = String(meetingDate || new Date().toISOString()).slice(0, 10);
    const mondayOffset = (/** @type {number} */ day) => (day === 0 ? 6 : day - 1); // 周一=0 .. 周日=6
    const baseDate = new Date(base + 'T00:00:00Z');
    const baseDow = mondayOffset(baseDate.getUTCDay());
    const monday = addDays(base, -baseDow);
    let m;
    if ((m = /(\d{4})[-年](\d{1,2})[-月](\d{1,2})[日号]?/.exec(sentence))) {
      const iso = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
      if (Number.isFinite(Date.parse(iso + 'T00:00:00Z'))) return { due: iso, dueText: m[0] };
    }
    if ((m = /(下个?月|本月|这个月|当月)?\s*(\d{1,2})月(\d{1,2})[日号]/.exec(sentence))) {
      let year = Number(base.slice(0, 4));
      const month = Number(m[2]);
      const day = Number(m[3]);
      if (m[1] && /下/.test(m[1])) {
        // “下月X日”只取月份关键字，年份/月按 base+1 月
      }
      let iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (!Number.isFinite(Date.parse(iso + 'T00:00:00Z')) || iso.slice(0, 10) < base) {
        year += 1;
        iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
      if (Number.isFinite(Date.parse(iso + 'T00:00:00Z'))) return { due: iso, dueText: m[0] };
    }
    if ((m = /(下下周|下周|本周|这周)([一二三四五六日天]|末)?前?/.exec(sentence))) {
      const weekShift = m[1] === '下下周' ? 2 : (m[1] === '下周' ? 1 : 0);
      let dayIndex = 4; // 默认周五
      if (m[2] === '末') dayIndex = 6;
      else if (m[2] && m[2] !== '天') dayIndex = WEEKDAYS.indexOf(m[2]) === 0 ? 6 : WEEKDAYS.indexOf(m[2]) - 1;
      const due = addDays(monday, weekShift * 7 + dayIndex);
      return { due, dueText: m[0] };
    }
    if ((m = /(本月底|月底|月末)(?:前)?/.exec(sentence))) {
      const end = new Date(Date.UTC(Number(base.slice(0, 4)), Number(base.slice(5, 7)), 0));
      return { due: end.toISOString().slice(0, 10), dueText: m[0] };
    }
    if ((m = /下月底(?:前)?/.exec(sentence))) {
      const end = new Date(Date.UTC(Number(base.slice(0, 4)), Number(base.slice(5, 7)) + 1, 0));
      return { due: end.toISOString().slice(0, 10), dueText: m[0] };
    }
    if ((m = /(\d+)\s*个?\s*(?:工作|自然)?日内/.exec(sentence))) {
      const days = Number(m[1]);
      if (Number.isFinite(days) && days >= 0 && days <= 365) {
        let due = base;
        if (/工作/.test(m[0])) {
          let left = days;
          while (left > 0) {
            due = addDays(due, 1);
            const d = new Date(due + 'T00:00:00Z').getUTCDay();
            if (d !== 0 && d !== 6) left--;
          }
        } else due = addDays(base, days);
        return { due, dueText: m[0] };
      }
    }
    if ((m = /(明天|明日|后天|今天|今日)/.exec(sentence))) {
      const days = m[1] === '后天' ? 2 : (/明天|明日/.test(m[1]) ? 1 : 0);
      return { due: addDays(base, days), dueText: m[1] };
    }
    return null;
  }

  /**
   * 抽取会议决议：含决定/同意/通过/调整为等标记的陈述句（排除疑问与不确定表述）。
   * @param {{id?:any,startMs:number,text:string,speaker?:string}[]} segments
   */
  function extractDecisions(segments) {
    const out = [];
    const seen = new Set();
    for (const segment of segments || []) {
      for (const sentence of sentences(segment.text)) {
        const clean = stripEnd(sentence);
        if (clean.length < 4) continue;
        if (/[？?]$/.test(sentence) || UNCERTAIN_RE.test(clean)) continue;
        if (!DECISION_RE.test(clean)) continue;
        if (/^(请问|问题|是否)/.test(clean)) continue;
        const key = clean.replace(/\s+/g, '');
        if (seen.has(key)) continue;
        seen.add(key);
        const amounts = [];
        const amountRe = /(?:[\d,]+(?:\.\d+)?)\s*(?:亿|万|千)?\s*(?:元|圆|块)/g;
        for (const hit of clean.matchAll(amountRe)) {
          const value = parseAmount(hit[0]);
          if (value !== null) amounts.push(value);
        }
        out.push({
          text: clean.slice(0, 300), quote: clean.slice(0, 300), speaker: segment.speaker || '',
          startMs: Number(segment.startMs) || 0, segmentId: segment.id || '', amounts,
        });
      }
    }
    return out;
  }

  /**
   * 抽取待办事项（责任人 + 截止日期 + 事项）。
   * @param {{id?:any,startMs:number,text:string,speaker?:string}[]} segments
   * @param {{meetingDate?:string}} [options]
   */
  function extractTasks(segments, options = {}) {
    const meetingDate = String(options.meetingDate || new Date(Date.now() + 28800000).toISOString().slice(0, 10)).slice(0, 10);
    const out = [];
    const seen = new Set();
    for (const segment of segments || []) {
      for (const sentence of sentences(segment.text)) {
        const clean = stripEnd(sentence);
        if (clean.length < 6 || /[？?]$/.test(sentence)) continue;
        const owner = extractOwner(clean);
        const explicit = /^(待办|行动项|任务|TODO)[：:\s]/i.test(clean);
        const action = /(负责|牵头|跟进|落实|完成|提交|整理|准备|对接|确认|评审|修复|上线|付款|签订|签署|起草|核对|处理|推进|制定|更新|排查)/.test(clean);
        if (!owner && !explicit) continue;
        if (!owner && !action) continue;
        const dueInfo = extractDue(clean, meetingDate);
        const due = dueInfo ? dueInfo.due : addDays(meetingDate, 7);
        const title = clean.replace(/^(待办|行动项|任务|TODO)[：:\s]*/i, '').slice(0, 200);
        const key = `${owner}|${due}|${title.replace(/\s+/g, '')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          title, assignee: owner, due, dueText: dueInfo ? dueInfo.dueText : '', dueInferred: !dueInfo,
          quote: clean.slice(0, 300), speaker: segment.speaker || '', startMs: Number(segment.startMs) || 0, segmentId: segment.id || '',
        });
      }
    }
    return out;
  }

  /** @param {string} text */
  function bigrams(text) {
    const norm = String(text || '').normalize('NFKC').toLowerCase().replace(/[\s，。、；：:,.;!?！？（）()“”"'《》【】[\]]]/g, '');
    const set = new Set();
    for (let i = 1; i < norm.length; i++) set.add(norm.slice(i - 1, i + 1));
    return set;
  }

  /** @param {Set<string>} a @param {Set<string>} b */
  function overlap(a, b) {
    let n = 0;
    for (const item of a) if (b.has(item)) n++;
    return n;
  }

  /** @param {string|any[]} agenda */
  function agendaList(agenda) {
    const raw = Array.isArray(agenda) ? agenda.join('\n') : String(agenda || '');
    return raw.split(/\n|；|;/).map((item) => item.replace(/^\s*[一二三四五六七八九十\d]+[、.．)）]\s*/, '').trim()).filter(Boolean).slice(0, 12);
  }

  /**
   * 本地规则生成会议纪要（议题、讨论要点、决议、待办）。
   * @param {{id?:any,startMs:number,text:string,speaker?:string}[]} segments
   * @param {{meeting?:any, meetingDate?:string, generatedAt?:string}} [options]
   */
  function buildMinutes(segments, options = {}) {
    const meeting = options.meeting || {};
    const meetingDate = String(options.meetingDate || meeting.scheduledAt || meeting.startedAt || meeting.created || new Date(Date.now() + 28800000).toISOString()).slice(0, 10);
    const agenda = agendaList(meeting.agenda);
    /** @type {{title:string,points:{speaker:string,text:string,startMs:number,segmentId:any}[]}[]} */
    const topics = agenda.map((title) => ({ title, points: [] }));
    /** @type {any[]} */
    const misc = [];
    for (const segment of segments || []) {
      const segmentBigrams = bigrams(segment.text);
      let best = -1;
      let bestScore = 0;
      topics.forEach((topic, index) => {
        const score = overlap(segmentBigrams, bigrams(topic.title));
        if (score > bestScore) { bestScore = score; best = index; }
      });
      if (!topics.length) {
        if (!misc.length) misc.push({ title: '会议讨论', points: [] });
        misc[0].points.push({ speaker: segment.speaker || '', text: segment.text.slice(0, 300), startMs: Number(segment.startMs) || 0, segmentId: segment.id || '' });
      } else if (best >= 0) {
        topics[best].points.push({ speaker: segment.speaker || '', text: segment.text.slice(0, 300), startMs: Number(segment.startMs) || 0, segmentId: segment.id || '' });
      } else {
        let other = topics.find((topic) => topic.title === '其他讨论');
        if (!other) { other = { title: '其他讨论', points: [] }; topics.push(other); }
        other.points.push({ speaker: segment.speaker || '', text: segment.text.slice(0, 300), startMs: Number(segment.startMs) || 0, segmentId: segment.id || '' });
      }
    }
    for (const topic of topics) topic.points = topic.points.slice(0, 8);
    const decisions = extractDecisions(segments || []).map((item) => ({ ...item, status: '有效' }));
    const tasks = extractTasks(segments || [], { meetingDate }).map((item) => ({ ...item, status: '待办' }));
    return {
      header: {
        title: meeting.title || '未命名会议', date: meetingDate, chair: meeting.chair || '',
        participants: Array.isArray(meeting.participants) ? meeting.participants.slice(0, 30) : [],
        location: meeting.location || '', agenda,
      },
      topics: [...topics, ...misc].filter((topic) => topic.points.length || agenda.includes(topic.title)),
      decisions, tasks, generatedBy: 'local', generatedAt: options.generatedAt || new Date().toISOString(),
    };
  }

  /**
   * 渲染会议纪要纯文本。
   * @param {any} structured @param {{participantsText?:string}} [options]
   */
  function renderMinutesText(structured, options = {}) {
    const header = structured?.header || {};
    const lines = [];
    lines.push('会议纪要');
    lines.push('主题：' + (header.title || ''));
    lines.push('日期：' + (header.date || ''));
    if (header.chair) lines.push('主持人：' + header.chair);
    if (header.location) lines.push('地点：' + header.location);
    const participants = options.participantsText || (Array.isArray(header.participants) ? header.participants.join('、') : '');
    if (participants) lines.push('参会人员：' + participants);
    lines.push('');
    lines.push('一、议题与讨论');
    const topics = structured?.topics || [];
    if (!topics.length) lines.push('（暂无讨论内容）');
    topics.forEach((/** @type {any} */ topic, /** @type {number} */ index) => {
      lines.push(`${index + 1}. ${topic.title}`);
      for (const point of topic.points || []) {
        lines.push(`   - ${point.speaker ? point.speaker + '（' + formatTime(point.startMs) + '）：' : ''}${point.text}`);
      }
    });
    lines.push('');
    lines.push('二、会议决议');
    const decisions = structured?.decisions || [];
    if (!decisions.length) lines.push('（暂无决议）');
    decisions.forEach((/** @type {any} */ item, /** @type {number} */ index) => {
      lines.push(`${index + 1}. ${item.text}${item.speaker ? '（' + item.speaker + '，' + formatTime(item.startMs) + '）' : ''}`);
    });
    lines.push('');
    lines.push('三、待办事项');
    const tasks = structured?.tasks || [];
    if (!tasks.length) lines.push('（暂无待办）');
    tasks.forEach((/** @type {any} */ item, /** @type {number} */ index) => {
      lines.push(`${index + 1}. 责任人：${item.assignee || '待指定'}；截止：${item.due || '待定'}；事项：${item.title}`);
    });
    lines.push('');
    lines.push('说明：本纪要为会议辅助整理稿，决议与待办经人工确认后生效。');
    return lines.join('\n');
  }

  /** 识别并脱敏敏感信息：按 邮箱→身份证→手机号→座机→银行卡 顺序处理，避免重复计数。 @param {string} text */
  function redactSensitive(text) {
    let rest = String(text || "");
    /** @type {{type:string,count:number}[]} */
    const items = [];
    const take = (/** @type {string} */ type, /** @type {RegExp} */ re, /** @type {(match:string,...groups:string[])=>string} */ replacer) => {
      let count = 0;
      rest = rest.replace(re, (...args) => {
        count++;
        const match = String(args[0]);
        return replacer(match, ...args.slice(1, -2).map(String));
      });
      if (count) items.push({ type, count });
    };
    take("邮箱", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => match[0] + "***" + match.slice(match.indexOf("@")));
    take("身份证号", /(?<!\d)\d{17}[\dXx](?!\d)/g, (match) => match.slice(0, 4) + "*".repeat(10) + match.slice(-4));
    take("手机号", /(?<!\d)1[3-9]\d{9}(?!\d)/g, (match) => match.slice(0, 3) + "****" + match.slice(-4));
    take("座机号", /(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/g, (match) => { const i = match.indexOf("-"); return match.slice(0, i + 1) + "****" + match.slice(-4); });
    take("银行卡号", /(?<!\d)\d{16,19}(?!\d)/g, (match) => match.slice(0, 4) + "*".repeat(Math.max(4, match.length - 8)) + match.slice(-4));
    return { text: rest, items };
  }

  /** @param {string} text */
  function detectSensitive(text) {
    return redactSensitive(text).items;
  }

  /** @param {number} value */
  function percentText(value) {
    return (Math.round(value * 10) / 10) + '%';
  }

  const MATERIAL_FIELD_RE = /(预算金额|合同金额|总金额|合计金额|采购金额|报价金额|总价|合计|预算|合同总价)[：:\s]*([^\n，。；;]{1,40})/g;

  /** 从会议材料正文中抽取金额与付款条件。 @param {{id?:string,title:string,body:string}[]} materials */
  function materialFacts(materials) {
    /** @type {{title:string,field:string,value:number,quote:string,body:string}[]} */
    const amounts = [];
    /** @type {{title:string,quote:string}[]} */
    const payments = [];
    for (const doc of materials || []) {
      const body = String(doc.body || '');
      for (const line of body.split('\n')) {
        for (const m of line.matchAll(MATERIAL_FIELD_RE)) {
          const value = parseAmount(m[2]);
          if (value !== null) amounts.push({ title: doc.title || '材料', field: m[1], value, quote: line.trim().slice(0, 120), body });
        }
        if (/(验收|发票|审批|批准|确认)[^。\n]{0,12}(合格|通过|完成后|后)?[^。\n]{0,8}(付款|支付|结算)|先验收后付款|验收合格后付款/.test(line)) {
          payments.push({ title: doc.title || '材料', quote: line.trim().slice(0, 160) });
        }
      }
      if (!amounts.some((item) => item.title === (doc.title || '材料'))) {
        // 回退：整篇找带“金额”的字段
        for (const m of body.matchAll(/(?:金额|总价|预算|合计)[：:\s]*([^\n，。；;]{1,40})/g)) {
          const value = parseAmount(m[1]);
          if (value !== null) { amounts.push({ title: doc.title || '材料', field: '金额', value, quote: m[0].trim(), body }); break; }
        }
      }
    }
    return { amounts, payments };
  }

  const APPROVAL_EVIDENCE_RE = /(审批|批准|批复|授权|董事会|党委会|总经理办公会|办公会|预算已批|已经批准)/;
  const PAYMENT_NOW_RE = /(?:直接|立即|马上|先行|提前)\s*(?:向[^，。；]{0,20})?(?:付款|支付|打款|转账|付全款|付清)|(?:下周|本周|明天|今天|月底前?)\s*(?:直接|就|立即)?\s*(?:付款|支付|打款|转账|付全款|付清)/;
  const PAYMENT_BASIS_RE = /(验收|发票|审批|付款条件|合同约定|按合同|完成后|审批通过)/;

  /** @type {{re:RegExp,risk:string,rule:string,label:string,advice:string}[]} */
  const COMPLIANCE_RULES = [
    { re: /回扣|返点|好处费|茶水费|佣金私分/, risk: '严重', rule: 'compliance.bribe', label: '疑似商业贿赂表述', advice: '不得以回扣、好处费等方式进行利益输送，请转合规部门核查。' },
    { re: /虚开发票|阴阳合同|两套账|账外|体外循环/, risk: '严重', rule: 'compliance.fakeFinance', label: '疑似财务造假表述', advice: '涉及虚开发票、阴阳合同或账外资金，请立即制止并转法务/审计核查。' },
    { re: /个人账户|私人账户|打到个人|转入个人/, risk: '高', rule: 'compliance.personalAccount', label: '资金往来账户异常', advice: '对公款项不得转入个人账户，请核对合同约定收款账户与审批。' },
    { re: /绕过审批|规避审批|先上车后补票|不履行审批|补个手续就行/, risk: '高', rule: 'compliance.bypassApproval', label: '规避审批程序表述', advice: '请按制度先行完成审批，不得以事后补签替代审批。' },
    { re: /围标|陪标|串标|挂靠|垫资施工/, risk: '高', rule: 'compliance.bidding', label: '招投标合规风险表述', advice: '请核对采购与招投标程序合规性，必要时转法务。' },
    { re: /口头协议|不签合同|先干活后补合同|不用签合同/, risk: '中', rule: 'compliance.oralContract', label: '合同程序缺失表述', advice: '重要事项应先签署书面合同，明确权责后执行。' },
    { re: /无条件[^，。；]{0,8}(同意|接受|承担)|放弃追责|全部免责|无限期/, risk: '中', rule: 'compliance.unbalanced', label: '权责失衡表述', advice: '请法务复核责任边界与免责条款。' },
  ];

  /** @param {string} subject */
  function subjectOf(subject) {
    const text = String(subject || '');
    const keys = ['采购预算', '项目预算', '预算', '合同金额', '合同总价', '合同', '采购', '付款', '报价', '费用', '价格', '工资', '投资', '成本', '项目'];
    for (const key of keys) if (text.includes(key)) return key;
    return '';
  }

  /**
   * 会议智能审查。
   * @param {{
   *   meeting?: any, meetingId?: string, decisions?: any[], segments?: any[], materials?: any[],
   *   priorDecisions?: any[], minutesText?: string
   * }} input
   */
  function reviewMeeting(input) {
    const decisions = Array.isArray(input.decisions) ? input.decisions : [];
    const segments = Array.isArray(input.segments) ? input.segments : [];
    const materials = Array.isArray(input.materials) ? input.materials : [];
    const priorDecisions = Array.isArray(input.priorDecisions) ? input.priorDecisions : [];
    const facts = materialFacts(materials);
    /** @type {any[]} */
    const findings = [];
    const seen = new Set();
    const add = (/** @type {any} */ finding) => {
      const risk = normalizeRisk(finding.risk);
      const quote = String(finding.quote || '').slice(0, 180);
      const key = `${finding.rule}|${quote.replace(/\s+/g, '')}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({
        key: finding.rule + '|' + quote.replace(/\s+/g, '').slice(0, 40),
        rule: finding.rule, category: finding.category || '会议审查', role: finding.role || '会议审查', risk,
        label: finding.label || finding.issue || '', issue: finding.label || finding.issue || '',
        detail: finding.detail || '', basis: finding.detail || '', quote,
        startMs: Number(finding.startMs) || 0, speaker: finding.speaker || '', segmentId: finding.segmentId || '',
        evidence: Array.isArray(finding.evidence) ? finding.evidence : [], action: finding.action || '',
      });
    };

    // 审查候选：决议 + 未被决议覆盖的发言（用于“有人提出”类风险）
    const covered = new Set(decisions.map((item) => String(item.quote || item.text || '').replace(/\s+/g, '').slice(0, 40)));
    const candidates = [];
    for (const item of decisions) {
      candidates.push({ ...item, quote: item.quote || item.text || '', _from: 'decision' });
    }
    for (const segment of segments) {
      for (const sentence of sentences(segment.text)) {
        const clean = stripEnd(sentence);
        if (clean.length < 4) continue;
        const sig = clean.replace(/\s+/g, '').slice(0, 40);
        if (covered.has(sig)) continue;
        candidates.push({ text: clean, quote: clean, speaker: segment.speaker || '', startMs: Number(segment.startMs) || 0, segmentId: segment.id || '', _from: 'segment' });
      }
    }

    for (const candidate of candidates) {
      const text = String(candidate.text || candidate.quote || '');
      const quote = String(candidate.quote || text).slice(0, 180);
      const base = { quote, startMs: candidate.startMs, speaker: candidate.speaker, segmentId: candidate.segmentId };
      const hasApproval = APPROVAL_EVIDENCE_RE.test(text);

      // 1) 金额调整：由 X 调整为 Y
      const amountChangeRe = /(?:由|从|原为|原)?\s*(\d[\d,]*(?:\.\d+)?)\s*(亿|万|千)?\s*(?:元|圆|块)?\s*(?:调整|增加|提高|上调|变更|改|涨|降|减少|下调)(?:为|到|至)?\s*(\d[\d,]*(?:\.\d+)?)\s*(亿|万|千)?\s*(?:元|圆|块)?/g;
      for (const m of text.matchAll(amountChangeRe)) {
        const snippet = m[0];
        if (!/[元万]/.test(snippet)) continue;
        const oldAmount = parseAmount(m[1] + (m[2] || '') + '元');
        const newAmount = parseAmount(m[3] + (m[4] || '') + '元');
        if (oldAmount === null || newAmount === null || oldAmount <= 0) continue;
        const diff = newAmount - oldAmount;
        if (!diff) continue;
        const pct = Math.abs(diff) / oldAmount * 100;
        const subject = subjectOf(text.slice(Math.max(0, m.index - 10), m.index + snippet.length + 4)) || '金额';
        const increase = diff > 0;
        const risk = increase && (pct >= 50 || Math.abs(diff) >= 500000) ? '高' : (pct >= 20 || Math.abs(diff) >= 100000 ? '中' : '低');
        const advice = [];
        if (!hasApproval) advice.push('请核实' + subject + '调整审批是否完成');
        advice.push('请核对合同付款条件和验收材料');
        add({
          ...base, rule: 'decision.amountChange', category: '金额与审批', role: '财务', risk,
          label: `${subject}调整：${formatAmount(oldAmount)} → ${formatAmount(newAmount)}`,
          detail: `${subject}${increase ? '增加' : '减少'}${formatAmount(Math.abs(diff))}，${increase ? '增幅' : '降幅'}${percentText(pct)}（原文：“${snippet.trim()}”）。${advice.join('；')}。`,
          action: '核对预算调整审批、合同付款条件与验收材料',
        });
        if (!hasApproval && (newAmount >= 100000 || Math.abs(diff) >= 100000)) {
          add({
            ...base, rule: 'decision.approvalMissing', category: '事实依据', role: '合规', risk: '中',
            label: '金额调整未见审批依据',
            detail: `涉及金额${formatAmount(newAmount)}（变动${formatAmount(Math.abs(diff))}），会议记录中未见预算调整审批已完成或授权依据。请核实预算调整审批是否完成，并补充审批文号或会议授权记录。`,
            action: '补充预算调整审批材料',
          });
        }
        // 对照材料金额
        for (const fact of facts.amounts) {
          if (/预算/.test(fact.field) && subject.includes('预算') && newAmount > fact.value) {
            add({
              ...base, rule: 'decision.budgetExceed', category: '事实依据', role: '财务', risk: '高',
              label: `调整后金额超过${fact.field}`,
              detail: `会议拟调整金额${formatAmount(newAmount)}超过《${fact.title}》${fact.field}${formatAmount(fact.value)}（超出${formatAmount(newAmount - fact.value)}，${percentText((newAmount - fact.value) / fact.value * 100)}），请核实预算调整审批是否完成。`,
              evidence: [{ kind: '对照材料', title: fact.title, quote: fact.quote }], action: '核对预算调整审批',
            });
          }
          if (/合同|总价|合计/.test(fact.field) && /预算|合同|采购|付款|金额/.test(subject || text) && newAmount > fact.value) {
            add({
              ...base, rule: 'decision.exceedsContract', category: '事实依据', role: '财务', risk: '高',
              label: `金额超过对照材料${fact.field}`,
              detail: `会议涉及金额${formatAmount(newAmount)}超过《${fact.title}》${fact.field}${formatAmount(fact.value)}（超出${formatAmount(newAmount - fact.value)}），请核对合同付款条件和验收材料。`,
              evidence: [{ kind: '对照材料', title: fact.title, quote: fact.quote }], action: '核对合同付款条件与验收材料',
            });
          }
        }
      }

      // 2) 直接/提前付款
      if (PAYMENT_NOW_RE.test(text) && !PAYMENT_BASIS_RE.test(text)) {
        const paymentConflict = facts.payments.find((item) => /验收|发票|审批/.test(item.quote));
        add({
          ...base, rule: 'decision.paymentBasis', category: '合规与付款', role: '财务', risk: '高',
          label: '付款安排缺少验收/审批依据',
          detail: `发言提出“${quote}”，但未见验收、发票、审批或合同付款条件依据。请核对合同付款条件和验收材料${paymentConflict ? '；对照材料《' + paymentConflict.title + '》约定“' + paymentConflict.quote + '”' : ''}。`,
          evidence: paymentConflict ? [{ kind: '对照材料', title: paymentConflict.title, quote: paymentConflict.quote }] : [],
          action: '核对合同付款条件与验收材料',
        });
        if (paymentConflict) {
          add({
            ...base, rule: 'decision.paymentConflict', category: '合规与付款', role: '财务', risk: '高',
            label: '付款安排与合同约定冲突',
            detail: `会议提出“${quote}”，与《${paymentConflict.title}》约定“${paymentConflict.quote}”不一致，请核对合同付款条件和验收材料后再执行。`,
            evidence: [{ kind: '对照材料', title: paymentConflict.title, quote: paymentConflict.quote }],
            action: '按合同付款条件执行',
          });
        }
      }

      // 3) 合规关键词
      for (const rule of COMPLIANCE_RULES) {
        if (rule.re.test(text)) {
          add({
            ...base, rule: rule.rule, category: '合规风险', role: '合规', risk: rule.risk,
            label: rule.label, detail: `${rule.advice}（原文：“${quote}”）`, action: '转法务/合规核查',
          });
        }
      }
    }

    // 4) 与既有决议冲突
    const priorTexts = priorDecisions.map((item) => ({
      ...item, _amounts: amountsOf(item.text || ''), _subject: subjectOf(item.text || ''),
    }));
    for (const decision of decisions.length ? decisions : candidates.filter((item) => item._from === 'decision')) {
      const text = String(decision.text || decision.quote || '');
      const amounts = amountsOf(text);
      const subject = subjectOf(text);
      if (!amounts.length && !subject) continue;
      for (const prior of priorTexts) {
        if (prior.meetingId === input.meetingId) continue;
        const priorAmounts = prior._amounts;
        if (amounts.length && priorAmounts.length) {
          const sameSubject = subject && prior._subject && subject === prior._subject;
          const shared = overlap(bigrams(text), bigrams(prior.text || ''));
          const currentAmount = amounts[amounts.length - 1];
          const priorAmount = priorAmounts[priorAmounts.length - 1];
          if ((sameSubject || shared >= 3) && currentAmount !== priorAmount) {
            add({
              rule: 'conflict.amountChanged', category: '决议冲突', role: '决议追踪', risk: '高',
              label: '与既有会议决议金额不一致',
              detail: `本次“${text.slice(0, 80)}”（${formatAmount(currentAmount)}）与 ${prior.date || ''}《${prior.meetingTitle || prior.meetingId || '既有会议'}》决议“${String(prior.text || '').slice(0, 80)}”（${formatAmount(priorAmount)}）金额不一致，请确认是否履行变更程序并保留依据。`,
              quote: String(decision.quote || text).slice(0, 180), startMs: decision.startMs, speaker: decision.speaker, segmentId: decision.segmentId,
              evidence: [{ kind: '既有决议', meetingId: prior.meetingId, title: prior.meetingTitle || '', date: prior.date || '', quote: String(prior.quote || prior.text || '').slice(0, 160), startMs: prior.startMs || 0, speaker: prior.speaker || '' }],
              action: '核对是否已履行决议变更程序',
            });
          }
        }
        const cancelNow = /(取消|终止|暂缓|不同意|否决|撤回|暂停|不再)/.test(text);
        const keepPrior = /(同意|通过|继续|实施|执行|推进)/.test(String(prior.text || ''));
        const keepNow = /(同意|通过|继续|实施|执行|推进)/.test(text) && !cancelNow;
        const cancelPrior = /(取消|终止|暂缓|不同意|否决|撤回|暂停|不再)/.test(String(prior.text || ''));
        if ((cancelNow && keepPrior) || (keepNow && cancelPrior)) {
          const shared = overlap(bigrams(text), bigrams(prior.text || ''));
          if (shared >= 2) {
            add({
              rule: 'conflict.polarity', category: '决议冲突', role: '决议追踪', risk: '高',
              label: cancelNow ? '与既有决议方向相反（拟取消/暂缓）' : '与既有决议方向相反（恢复已取消事项）',
              detail: `本次“${text.slice(0, 80)}”与 ${prior.date || ''}《${prior.meetingTitle || prior.meetingId || '既有会议'}》决议“${String(prior.text || '').slice(0, 80)}”方向相反，请确认新决议是否已履行变更或撤销程序。`,
              quote: String(decision.quote || text).slice(0, 180), startMs: decision.startMs, speaker: decision.speaker, segmentId: decision.segmentId,
              evidence: [{ kind: '既有决议', meetingId: prior.meetingId, title: prior.meetingTitle || '', date: prior.date || '', quote: String(prior.quote || prior.text || '').slice(0, 160), startMs: prior.startMs || 0, speaker: prior.speaker || '' }],
            });
          }
        }
      }
    }

    // 5) 决议中的数字缺少原始发言依据
    const transcriptAll = segments.map((item) => String(item.text || '')).join('\n').replace(/\s+/g, '');
    for (const decision of decisions) {
      const text = String(decision.text || '');
      const quote = String(decision.quote || '');
      const quoteInSegments = quote && transcriptAll.includes(quote.replace(/\s+/g, '').slice(0, 60));
      if (quoteInSegments && String(decision.source || '') !== 'ai') continue;
      const numbers = (text.match(/(?:\d[\d,]*(?:\.\d+)?\s*(?:亿|万|千)?\s*(?:元|圆|块)|\d{1,2}月\d{1,2}[日号]|\d{4}年)/g) || []);
      const missing = numbers.filter((item) => !transcriptAll.includes(item.replace(/\s+/g, '')));
      if (missing.length) {
        add({
          rule: 'evidence.unsupportedNumber', category: '事实依据', role: '事实核验', risk: '中',
          label: '决议数字缺少原始发言依据',
          detail: `决议“${text.slice(0, 80)}”包含 ${missing.join('、')}，但转写记录中未找到对应原始发言，请核对纪要是否被修改或补充依据。`,
          quote: quote.slice(0, 180), startMs: decision.startMs, speaker: decision.speaker, segmentId: decision.segmentId,
        });
      }
    }

    const sorted = findings.sort((a, b) => RISK_RANK[b.risk] - RISK_RANK[a.risk] || a.startMs - b.startMs);
    const summary = scoreFindings(sorted);
    return { findings: sorted, ...summary };
  }

  /** @param {string} text @returns {number[]} */
  function amountsOf(text) {
    const out = [];
    const re = /\d[\d,]*(?:\.\d+)?\s*(?:亿|万|千)?\s*(?:元|圆|块)/g;
    for (const m of String(text || '').matchAll(re)) {
      const value = parseAmount(m[0]);
      if (value !== null) out.push(value);
    }
    return out;
  }

  /** @param {any[]} findings */
  function scoreFindings(findings) {
    /** @type {Record<string, number>} */
    const counts = { 严重: 0, 高: 0, 中: 0, 低: 0, 提示: 0 };
    let deduction = 0;
    let top = '';
    for (const item of findings || []) {
      const risk = normalizeRisk(item.risk);
      counts[risk]++;
      deduction += RISK_WEIGHT[risk];
      if (!top || RISK_RANK[risk] > RISK_RANK[top]) top = risk;
    }
    const score = Math.max(0, Math.round(100 - deduction));
    const grade = score >= 90 ? 'A' : score >= 78 ? 'B' : score >= 60 ? 'C' : 'D';
    const label = { A: '低风险', B: '需关注', C: '风险较高', D: '高风险' }[grade];
    return { score, grade, label, level: top || '通过', counts, total: findings.length };
  }

  const api = {
    RISKS, formatTime, parseClock, addDays, parseAmount, formatAmount, parseTranscript, sentences,
    extractOwner, extractDue, extractDecisions, extractTasks, buildMinutes, renderMinutesText,
    detectSensitive, redactSensitive, materialFacts, reviewMeeting, scoreFindings, amountsOf, normalizeRisk,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeMeeting = api;
})();
