'use strict';

// 决策支持中心引擎（v0.85，浏览器与 Node 共用，UMD）：
//   方案评分与并列对比（成本/风险/收益/合规性/实施周期）、决策风险审查（事实与依据不足、
//   利益冲突、制度冲突、执行风险）、AI 辅助建议（明确依据与不确定项，不自动生效）、
//   复盘差距摘要。纯函数，不访问网络与存储。
(function () {
  const STATUSES = ['草稿', '待确认', '已决定', '执行中', '已完成', '已复盘', '已取消'];
  const OPTION_RISKS = ['低', '中', '高'];
  const COMPLIANCE = ['符合', '待核', '不符合'];
  const EVIDENCE_KINDS = ['文件', '制度条款', '会议记录', '数据来源', '审查问题', '其他'];
  const RISK_LEVELS = ['高', '中', '低', '提示'];
  /** @type {Record<string, number>} */
  const RISK_WEIGHT = { 高: 18, 中: 8, 低: 3, 提示: 0.5 };
  /** @type {Record<string, number>} */
  const RISK_RANK = { 高: 4, 中: 3, 低: 2, 提示: 1 };
  /** @type {Record<string, number>} */
  const RISK_SCORE = { 低: 100, 中: 65, 高: 30 };
  /** @type {Record<string, number>} */
  const COMPLIANCE_SCORE = { 符合: 100, 待核: 60, 不符合: 20 };
  const ASSUMPTION_HINT = /缓释|应对|兜底|备选|保险|预案/;

  /** @param {any} value @returns {number | null} */
  function toNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /** @param {number} value */
  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  /** @param {number | null} value */
  function fmtNumber(value) {
    return value === null || value === undefined ? '—' : String(value);
  }

  /** @param {any} option */
  function normalizeOption(option) {
    const raw = option || {};
    const durationRaw = raw.durationDays !== undefined ? raw.durationDays : raw.duration_days;
    return {
      id: String(raw.id || ''),
      name: String(raw.name || '').trim(),
      summary: String(raw.summary || '').trim(),
      cost: toNumber(raw.cost),
      benefit: toNumber(raw.benefit),
      risk: OPTION_RISKS.includes(raw.risk) ? raw.risk : '中',
      compliance: COMPLIANCE.includes(raw.compliance) ? raw.compliance : '待核',
      durationDays: toNumber(durationRaw),
      recommended: !!raw.recommended,
    };
  }

  /**
   * 相对得分：最优 100、最差 60；只有一项或全部相等时 80；缺失 50。
   * @param {number | null} value @param {number[]} all @param {boolean} higherBetter
   */
  function relativeScore(value, all, higherBetter) {
    if (value === null) return 50;
    if (!all.length) return 80;
    const min = Math.min(...all);
    const max = Math.max(...all);
    if (max === min) return 80;
    const ratio = (value - min) / (max - min);
    return higherBetter ? 60 + ratio * 40 : 100 - ratio * 40;
  }

  /**
   * 方案综合评分（权重：成本 25%、风险 25%、收益 20%、合规性 20%、周期 10%）。
   * @param {any[]} options
   */
  function scoreOptions(options) {
    const rows = (Array.isArray(options) ? options : []).map(normalizeOption);
    const costs = rows.map((row) => row.cost).filter((/** @type {number | null} */ v) => v !== null);
    const benefits = rows.map((row) => row.benefit).filter((/** @type {number | null} */ v) => v !== null);
    const durations = rows.map((row) => row.durationDays).filter((/** @type {number | null} */ v) => v !== null);
    return rows.map((row) => {
      const cost = round1(relativeScore(row.cost, /** @type {number[]} */ (costs), false));
      const benefit = round1(relativeScore(row.benefit, /** @type {number[]} */ (benefits), true));
      const duration = round1(relativeScore(row.durationDays, /** @type {number[]} */ (durations), false));
      const risk = RISK_SCORE[row.risk] || 50;
      const compliance = COMPLIANCE_SCORE[row.compliance] || 50;
      const score = round1(cost * 0.25 + risk * 0.25 + benefit * 0.2 + compliance * 0.2 + duration * 0.1);
      return { ...row, score, breakdown: { cost, risk, benefit, compliance, duration } };
    });
  }

  /**
   * 方案并列对比：返回原顺序（带排名与分项）和按得分排序的结果及单项最优。
   * @param {any[]} options
   */
  function compareOptions(options) {
    const original = scoreOptions(options);
    const sorted = original.map((row, index) => ({ ...row, index }))
      .sort((a, b) => b.score - a.score || (Number(b.recommended) - Number(a.recommended)) || a.index - b.index)
      .map((row, idx) => ({ ...row, rank: idx + 1 }));
    const rankById = new Map(sorted.map((row) => [row.id, row.rank]));
    const rows = original.map((row, index) => ({ ...row, rank: rankById.get(row.id) || index + 1 }));
    const pick = (/** @type {(row: any, best: any) => boolean} */ better) => {
      let best = null;
      for (const row of original) {
        if (!best) { best = row; continue; }
        if (better(row, best)) best = row;
      }
      return best;
    };
    const cheapestRows = original.filter((row) => row.cost !== null);
    const benefitRows = original.filter((row) => row.benefit !== null);
    const durationRows = original.filter((row) => row.durationDays !== null);
    const cheapest = cheapestRows.length ? cheapestRows.reduce((a, b) => (/** @type {number} */ (b.cost) < /** @type {number} */ (a.cost) ? b : a)) : null;
    const highestBenefit = benefitRows.length ? benefitRows.reduce((a, b) => (/** @type {number} */ (b.benefit) > /** @type {number} */ (a.benefit) ? b : a)) : null;
    const shortest = durationRows.length ? durationRows.reduce((a, b) => (/** @type {number} */ (b.durationDays) < /** @type {number} */ (a.durationDays) ? b : a)) : null;
    const lowestRisk = pick((/** @type {any} */ row, /** @type {any} */ best) => RISK_SCORE[row.risk] > RISK_SCORE[best.risk]);
    const compliant = original.find((row) => row.compliance === '符合') || null;
    return {
      rows,
      sorted,
      bestId: sorted[0] ? sorted[0].id : '',
      winners: {
        cheapest: cheapest ? cheapest.id : '',
        highestBenefit: highestBenefit ? highestBenefit.id : '',
        shortest: shortest ? shortest.id : '',
        lowestRisk: lowestRisk ? lowestRisk.id : '',
        compliant: compliant ? compliant.id : '',
      },
    };
  }

  /**
   * 决策风险审查：事实与依据不足、引用不符、方案不完整、利益冲突、制度/付款冲突、执行风险。
   * @param {{ item?: any, options?: any[], evidence?: any[], tasks?: any[], docs?: any, directory?: any, today?: string }} input
   */
  function reviewRisk(input) {
    const data = input || {};
    const item = data.item || {};
    const options = (data.options || []).map(normalizeOption);
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const today = String(data.today || '').slice(0, 10);
    const docsMap = data.docs || {};
    const directory = data.directory || {};
    const docOf = (/** @type {string} */ id) => {
      if (Array.isArray(docsMap)) return docsMap.find((/** @type {any} */ doc) => doc && doc.id === id);
      return docsMap[id];
    };
    /** @type {any[]} */
    const findings = [];
    const push = (/** @type {string} */ rule, /** @type {string} */ severity, /** @type {string} */ title, /** @type {string} */ detail, /** @type {string} */ suggestion) => {
      findings.push({ rule, severity, title, detail, suggestion });
    };
    const text = (/** @type {any} */ value) => String(value === undefined || value === null ? '' : value).trim();
    const excerpt = (/** @type {string} */ value, /** @type {number} */ max = 60) => value.length > max ? value.slice(0, max) + '…' : value;

    // ---------- 事实与依据 ----------
    if (!evidence.length) {
      push('evidence.missing', '高', '缺少决策依据', '尚未关联文件、制度条款、会议记录或数据来源，建议无法追溯。', '请补充至少一份可核验依据，并填写来源/引用原文。');
    }
    const unverified = [];
    const corpusParts = [];
    /** @type {Set<string>} */
    const expiredNoted = new Set();
    for (const raw of evidence) {
      const ev = raw || {};
      const kind = text(ev.kind);
      const title = text(ev.title) || text(ev.refId) || '未命名依据';
      if (text(ev.quote)) corpusParts.push(text(ev.quote));
      if (text(ev.source)) corpusParts.push(text(ev.source));
      if (!ev.verified) unverified.push(title);
      if (kind === '数据来源' && !text(ev.source) && !text(ev.refId) && !text(ev.url)) {
        push('evidence.noSource', '中', '数据来源缺少出处', `依据「${title}」未填写来源、链接或引用编号。`, '请补充数据来源（系统名、报表、时间范围或链接），便于复核。');
      }
      if ((kind === '文件' || kind === '制度条款') && text(ev.refId)) {
        const doc = docOf(text(ev.refId));
        const status = doc ? (doc.status || 'ok') : 'notFound';
        if (status === 'notFound') {
          push('evidence.docMissing', '高', '依据文件不可用', `依据「${title}」关联的文件或制度不存在、已删除或不可访问。`, '请重新选择可访问的文件/制度条款，或移除该依据。');
          continue;
        }
        if (status === 'forbidden') {
          push('evidence.docForbidden', '高', '依据文件无权引用', `依据「${title}」关联的文件受权限或密级限制，当前决策无法引用其内容。`, '请改引公开/内部版本，或提升决策密级并说明授权范围。');
          continue;
        }
        if (doc && doc.body) {
          corpusParts.push(String(doc.body));
          const quote = text(ev.quote);
          if (quote && !String(doc.body).includes(quote)) {
            push('evidence.quoteMismatch', '高', '引用与原文不符', `依据「${title}」的引用片段未在原文中找到：${excerpt(quote)}`, '请对照原文更新引用片段，避免依据失真。');
          }
        }
        if (doc && doc.expires && today && String(doc.expires).slice(0, 10) < today && !expiredNoted.has(text(ev.refId))) {
          expiredNoted.add(text(ev.refId));
          push('policy.expired', '中', '引用的制度/文件已过期', `依据「${title}」有效期至 ${String(doc.expires).slice(0, 10)}，早于审查日期 ${today}。`, '请核对是否有更新版本，并引用现行有效的制度条款。');
        }
      }
    }
    if (unverified.length) {
      push('evidence.unverified', '中', '存在未核验依据', `以下依据尚未人工核验：${unverified.map((name) => '「' + name + '」').join('、')}。`, '请核对原文与来源后标记为已核验。');
    }

    // ---------- 方案完整性 ----------
    if (!options.length) {
      push('option.missing', '高', '尚未提交可选方案', '没有方案无法并列比较成本、风险、收益、合规性与实施周期。', '请至少录入 2 个可选方案并填写量化指标。');
    } else if (options.length === 1) {
      push('option.single', '中', '仅有一个方案', `当前只有方案「${options[0].name || '未命名'}」，无法进行并列比较。`, '建议补充替代方案（如维持现状、分期实施或不同供应商方案）。');
    }
    for (const option of options) {
      const missing = [];
      if (option.cost === null) missing.push('成本');
      if (option.benefit === null) missing.push('预期收益');
      if (option.durationDays === null) missing.push('实施周期');
      if (missing.length) {
        push('option.incomplete', '中', '方案信息不完整', `方案「${option.name || '未命名'}」缺少：${missing.join('、')}。`, '请补齐成本、预期收益、实施周期等量化指标后再进行方案对比。');
      }
      if (option.compliance === '不符合') {
        push('option.nonCompliant', '高', '方案存在合规性问题', `方案「${option.name || '未命名'}」标记为「不符合」，不应直接采用。`, '请按制度条款调整方案，或说明例外审批依据。');
      }
      if (option.risk === '高' && !ASSUMPTION_HINT.test(option.summary)) {
        push('option.highRisk', '中', '高风险方案缺少缓释说明', `方案「${option.name || '未命名'}」风险等级为高，但方案说明中未写明缓释/应对/预案。`, '请补充风险缓释措施与应急预案，或改选风险更低的方案。');
      }
    }
    const pendingCompliance = options.filter((option) => option.compliance === '待核').map((option) => '「' + (option.name || '未命名') + '」');
    if (pendingCompliance.length) {
      push('option.compliancePending', '中', '方案合规性尚未确认', `以下方案的合规性仍为「待核」：${pendingCompliance.join('、')}。`, '请对照制度条款完成合规性核验，再提交决策确认。');
    }

    // ---------- 利益冲突 ----------
    const relatedRaw = Array.isArray(item.relatedParties) ? item.relatedParties : text(item.relatedParties).split(/[,，、;；\n]+/);
    const related = relatedRaw.map((/** @type {any} */ value) => text(value)).filter(Boolean);
    const conflictNote = text(item.conflictNote);
    const people = [item.owner, item.coordinator].filter((/** @type {any} */ value) => text(value));
    const personLabels = [];
    for (const username of people) {
      const info = directory && directory[username] ? directory[username] : null;
      const names = [username, info && info.displayName].map((/** @type {any} */ v) => text(v)).filter(Boolean);
      personLabels.push({ username, names, label: (info && info.displayName) || username });
    }
    let conflictHit = false;
    for (const party of related) {
      const hit = personLabels.find((person) => person.names.some((name) => name.toLowerCase() === party.toLowerCase() || (name.length >= 2 && party.includes(name))));
      if (hit) {
        conflictHit = true;
        if (conflictNote) {
          push('conflict.interest', '中', '疑似利益冲突（已填写说明）', `关联方「${party}」与负责人/协调人「${hit.label}」重合；已填写说明：${excerpt(conflictNote, 80)}。请确认回避安排已落实。`, '请由无利害关系人员复核，并留存回避执行记录。');
        } else {
          push('conflict.interest', '高', '疑似利益冲突', `关联方「${party}」与负责人/协调人「${hit.label}」重合，可能存在利益冲突。`, '请由无利害关系人员复核并确认，必要时更换负责人并填写利益冲突说明。');
        }
      }
    }
    if (related.length && !conflictNote && !conflictHit) {
      push('conflict.undeclared', '中', '关联方缺少回避说明', `已登记关联方：${related.join('、')}，但未填写利益冲突说明。`, '请填写利益冲突说明，明确是否存在利益冲突与回避安排。');
    }

    // ---------- 制度/合同冲突 ----------
    const decisionText = [
      item.title, item.background, item.decision,
      ...options.map((option) => option.name + ' ' + option.summary),
    ].map((value) => text(value)).filter(Boolean).join('\n');
    const bypass = /未经审批|无需审批|免于审批|免审批|跳过审批|先执行后补批|补批即可/.exec(decisionText);
    if (bypass) {
      push('policy.approvalBypass', '高', '疑似绕开审批前置', `决策文本包含「${bypass[0]}」，可能与制度中的审批前置要求冲突。`, '请核对制度审批流程并在依据中引用具体条款，按流程报批。');
    }
    const corpus = corpusParts.join('\n');
    const paymentWanted = /先付款后验收|付款后验收|先付款再验收|先付全款|全额付款后/.exec(decisionText);
    const paymentBasis = /验收合格后付款|验收后付款|验收合格再付款|验收通过后付款/.exec(corpus);
    if (paymentWanted && paymentBasis) {
      push('policy.paymentConflict', '高', '付款条件与依据冲突', `决策文本提及「${paymentWanted[0]}」，但依据原文要求「${paymentBasis[0]}」。`, '按合同/制度约定调整付款节点，或补充变更依据与审批记录。');
    }

    // ---------- 执行风险 ----------
    if (!text(item.owner)) {
      push('execution.ownerMissing', '中', '未指定负责人', '决策事项尚未指定负责人，确认后难以落实。', '请指定负责人及协调人。');
    }
    if (!text(item.due)) {
      push('execution.dueMissing', '中', '未设置截止日期', '决策事项尚未设置计划截止日期。', '请填写截止日期，便于执行跟踪与延期提醒。');
    } else if (today && text(item.due).slice(0, 10) < today && !['已完成', '已复盘', '已取消'].includes(text(item.status))) {
      push('execution.overdue', '中', '已超过计划截止日期', `截止日期 ${text(item.due).slice(0, 10)} 早于审查日期 ${today}，事项仍处于「${text(item.status) || '草稿'}」。`, '请更新截止日期或说明延期原因，并同步执行任务。');
    }
    if (['已决定', '执行中'].includes(text(item.status))) {
      const chosen = options.find((option) => option.id === text(item.chosenOptionId));
      if (chosen && chosen.durationDays !== null && text(item.due) && today) {
        const dueMs = Date.parse(text(item.due).slice(0, 10) + 'T00:00:00Z');
        const todayMs = Date.parse(today + 'T00:00:00Z');
        const daysLeft = Math.floor((dueMs - todayMs) / 86400000);
        if (Number.isFinite(daysLeft) && chosen.durationDays > daysLeft) {
          push('execution.durationRisk', '中', '实施周期可能超过截止期限', `所选方案「${chosen.name || '未命名'}」实施周期 ${chosen.durationDays} 天，距截止日期仅 ${Math.max(0, daysLeft)} 天。`, '请调整截止日期、增加资源或拆分阶段里程碑。');
        }
      }
      if (!tasks.length) {
        push('execution.noTasks', '中', '决定尚未拆解为执行任务', '决策已形成但尚未创建执行任务，进度无法跟踪。', '请将决定拆解为可执行任务，明确责任人、截止时间与交付结果。');
      }
    }
    if (text(item.status) === '已完成') {
      const openTasks = tasks.filter((task) => !['已完成', '已取消'].includes(text(task.status)));
      if (openTasks.length) {
        push('execution.openTasks', '中', '仍有未完成执行任务', `事项标记为已完成，但仍有 ${openTasks.length} 项执行任务未完成。`, '请完成或取消剩余任务后再进行复盘归档。');
      }
    }

    /** @type {Record<string, number>} */
    const counts = { 高: 0, 中: 0, 低: 0, 提示: 0 };
    let deduction = 0;
    for (const finding of findings) {
      counts[finding.severity] = (counts[finding.severity] || 0) + 1;
      deduction += RISK_WEIGHT[finding.severity] || 0;
    }
    findings.sort((a, b) => (RISK_RANK[b.severity] || 0) - (RISK_RANK[a.severity] || 0));
    const score = Math.max(0, Math.round(100 - deduction));
    const level = counts.高 ? '高风险' : counts.中 ? '需补充' : '通过';
    return { findings, score, level, counts, total: findings.length };
  }

  /**
   * 本地规则辅助建议：基于台账已填报的方案与依据，显式列出依据与不确定项；不自动成为正式决定。
   * @param {{ item?: any, options?: any[], evidence?: any[], tasks?: any[], docs?: any, directory?: any, today?: string, review?: any }} input
   */
  function suggest(input) {
    const data = input || {};
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    const review = data.review || reviewRisk(data);
    const compare = compareOptions(data.options || []);
    const best = compare.sorted[0] || null;
    const second = compare.sorted[1] || null;
    const basis = evidence.map((/** @type {any} */ raw) => {
      const ev = raw || {};
      return { kind: String(ev.kind || '其他'), title: String(ev.title || ev.refId || '未命名依据'), quote: String(ev.quote || ''), refId: String(ev.refId || ''), verified: !!ev.verified };
    });
    /** @type {string[]} */
    const uncertainties = review.findings.map((/** @type {any} */ finding) => `${finding.severity}｜${finding.title}：${finding.detail}`);
    if (!evidence.length) uncertainties.push('尚未关联可核验依据，建议结论缺少支撑。');
    if (best) {
      basis.push({
        kind: '方案数据',
        title: `方案「${best.name || '未命名'}」量化指标`,
        quote: `成本 ${fmtNumber(best.cost)} 万元 · 预期收益 ${fmtNumber(best.benefit)} 万元 · 风险 ${best.risk} · 合规性 ${best.compliance} · 周期 ${fmtNumber(best.durationDays)} 天 · 综合得分 ${best.score}`,
        refId: best.id,
        verified: false,
      });
    }
    let summary;
    /** @type {string[]} */
    const rationale = [];
    if (!best) {
      summary = '当前没有可比较的方案，建议暂缓形成正式决定，先补充方案与依据。';
    } else {
      const reasons = [];
      if (compare.winners.cheapest === best.id && best.cost !== null) reasons.push(`成本最低（${best.cost} 万元）`);
      if (compare.winners.highestBenefit === best.id && best.benefit !== null) reasons.push(`预期收益最高（${best.benefit} 万元）`);
      if (compare.winners.shortest === best.id && best.durationDays !== null) reasons.push(`实施周期最短（${best.durationDays} 天）`);
      if (compare.winners.lowestRisk === best.id) reasons.push(`风险等级最低（${best.risk}）`);
      if (compare.winners.compliant === best.id) reasons.push('合规性为「符合」');
      rationale.push(`方案「${best.name || '未命名'}」综合得分 ${best.score} 分，在 ${compare.sorted.length} 个方案中排名第 1（成本 25%、风险 25%、收益 20%、合规性 20%、周期 10% 加权）。`);
      if (reasons.length) {
        rationale.push(`该方案优势：${reasons.join('、')}。`);
      } else {
        rationale.push('该方案虽非各单项最优，但加权后综合得分最高，需结合非量化因素人工权衡。');
      }
      if (second) {
        rationale.push(`对比次优方案「${second.name || '未命名'}」（${second.score} 分）：需核对两者在成本、风险、周期与合规性上的差异说明。`);
        if (Math.abs(best.score - second.score) < 5) uncertainties.push('前两名方案综合得分接近（差距小于 5 分），建议结合非量化因素人工复核。');
      }
      if (best.cost !== null || best.benefit !== null || best.durationDays !== null) {
        uncertainties.push('成本、收益与实施周期均为台账填报值，未做外部核验。');
      }
      summary = `综合比选建议优先考虑「${best.name || '未命名'}」（${best.score} 分）` +
        (reasons.length ? `，其在${reasons[0].replace(/（.*$/, '')}方面表现突出` : '，加权得分最高') +
        '。' +
        (review.findings.length ? `风险审查发现 ${review.findings.length} 项需关注或补充事项，详见不确定项。` : '风险审查未发现明显问题。');
    }
    uncertainties.push('本建议由本地规则依据台账已填报数据推理，不构成正式决定；须由有权限人员确认后方可转为正式决定或任务。');
    return {
      source: '本地规则推理（AI 辅助）',
      recommendedOptionId: best ? best.id : '',
      recommendedOptionName: best ? best.name : '',
      summary,
      rationale,
      basis,
      uncertainties,
      review: { level: review.level, score: review.score, total: review.total },
      createdAt: new Date().toISOString(),
    };
  }

  /** @param {string} expected @param {string} actual */
  function retrospectiveGap(expected, actual) {
    const exp = String(expected || '').trim();
    const act = String(actual || '').trim();
    if (!exp && !act) return '未填写预期与实际结果。';
    if (!exp) return '缺少预期目标，无法对照实际结果。';
    if (!act) return '缺少实际结果，无法对照预期目标。';
    if (exp === act) return '实际结果与预期一致。';
    return `预期「${exp.length > 40 ? exp.slice(0, 40) + '…' : exp}」与实际「${act.length > 40 ? act.slice(0, 40) + '…' : act}」存在差异，请说明偏差原因并沉淀经验。`;
  }

  const api = {
    STATUSES, OPTION_RISKS, COMPLIANCE, EVIDENCE_KINDS, RISK_LEVELS,
    scoreOptions, compareOptions, reviewRisk, suggest, retrospectiveGap, normalizeOption, fmtNumber,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeDecision = api;
})();
