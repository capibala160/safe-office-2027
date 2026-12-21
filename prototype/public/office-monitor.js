'use strict';

// 智能监控中心共享纯函数（v0.84，浏览器与 Node 共用，UMD）：
//   事件类型/等级/状态字典、传感器阈值判断、检测结果归一化、安全制度匹配、对话式查询意图解析。
//   纯函数，不访问网络与存储。
(function () {
  const EVENT_TYPES = ['烟火', '烟雾', '区域入侵', '通道堵塞', '异常滞留', '设备离线', '存储不足', '环境异常', '门禁异常', '其他'];
  const LEVELS = ['提示', '一般', '严重', '紧急'];
  const LEVEL_WEIGHT = /** @type {Record<string, number>} */ ({ 提示: 1, 一般: 2, 严重: 3, 紧急: 4 });
  const STATUSES = ['待确认', '已确认', '已派发', '待复查', '已闭环', '已忽略'];
  const OPEN_STATUSES = ['待确认', '已确认', '已派发', '待复查'];
  const ZONE_KINDS = ['办公区', '会议室', '机房', '通道', '仓库', '前台', '室外', '其他'];
  const ZONE_LEVELS = ['公开', '内部', '机密'];
  const SCENE_ZONES = ['开放工位', '会议室', '休息区', '前台', '卫生间'];
  const CAMERA_PROTOCOLS = /** @type {Record<string, string>} */ ({ browser: '浏览器摄像头', rtsp: 'RTSP', onvif: 'ONVIF', gb28181: 'GB/T 28181' });
  const SENSOR_TYPES = /** @type {Record<string, { unit: string, min: number, max: number }>} */ ({
    温度: { unit: '℃', min: 0, max: 35 },
    湿度: { unit: '%', min: 10, max: 85 },
    烟雾: { unit: 'ppm', min: 0, max: 100 },
    水浸: { unit: '', min: 0, max: 0 },
    空气质量: { unit: 'AQI', min: 0, max: 100 },
  });
  const TYPE_LEVEL = /** @type {Record<string, string>} */ ({
    烟火: '紧急', 烟雾: '严重', 区域入侵: '严重', 通道堵塞: '严重', 异常滞留: '一般',
    设备离线: '严重', 存储不足: '严重', 环境异常: '一般', 门禁异常: '严重', 其他: '一般',
  });
  const TYPE_ALIASES = /** @type {Record<string, string>} */ ({
    fire: '烟火', flame: '烟火', 火焰: '烟火', 明火: '烟火', 火情: '烟火', 着火: '烟火',
    smoke: '烟雾', 烟感: '烟雾', 烟雾报警: '烟雾', 冒烟: '烟雾',
    intrusion: '区域入侵', 闯入: '区域入侵', 越界: '区域入侵', 入侵: '区域入侵', 周界入侵: '区域入侵',
    blocked: '通道堵塞', blockage: '通道堵塞', 占用: '通道堵塞', 堵塞: '通道堵塞', 消防通道占用: '通道堵塞', 通道占用: '通道堵塞', 消防通道堵塞: '通道堵塞',
    loitering: '异常滞留', 滞留: '异常滞留', 徘徊: '异常滞留', 异常徘徊: '异常滞留',
    offline: '设备离线', 摄像头离线: '设备离线',
    storage: '存储不足',
    environment: '环境异常', 传感器告警: '环境异常',
    access: '门禁异常', 异常开门: '门禁异常', 非法开门: '门禁异常',
  });
  const STANDARD_KEYWORDS = /** @type {Record<string, string[]>} */ ({
    烟火: ['消防', '火灾', '灭火', '明火', '烟火', '疏散', '应急'],
    烟雾: ['消防', '火灾', '烟', '报警', '应急'],
    区域入侵: ['门禁', '出入', '外来', '访客', '周界', '安防', '保卫', '未经许可', '重点区域'],
    通道堵塞: ['消防通道', '疏散通道', '安全出口', '通道', '占用', '堵塞', '堆放', '杂物'],
    异常滞留: ['巡查', '巡检', '值守', '滞留', '可疑', '逗留'],
    环境异常: ['环境', '机房', '温度', '湿度', '设备', '巡检', '安全'],
    门禁异常: ['门禁', '出入', '钥匙', '权限', '访客', '外来', '登记'],
    设备离线: ['设备', '巡检', '维护', '监控', '检查'],
    存储不足: ['监控', '录像', '存储', '保存', '记录'],
    其他: ['安全', '应急', '管理', '责任'],
  });

  /** @param {unknown} raw @returns {string} */
  function normalizeType(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (EVENT_TYPES.includes(text)) return text;
    if (TYPE_ALIASES[text]) return TYPE_ALIASES[text];
    const lower = text.toLowerCase();
    if (TYPE_ALIASES[lower]) return TYPE_ALIASES[lower];
    for (const [key, value] of Object.entries(TYPE_ALIASES)) {
      if (key.length >= 2 && text.includes(key)) return value;
    }
    return '其他';
  }

  /** @param {string} type @param {string} [level] @returns {string} */
  function normalizeLevel(type, level) {
    const text = String(level == null ? '' : level).trim();
    if (LEVELS.includes(text)) return text;
    return TYPE_LEVEL[normalizeType(type)] || '一般';
  }

  /** @param {string} level @returns {number} */
  function levelWeight(level) {
    return LEVEL_WEIGHT[level] || 0;
  }

  /** @param {number} ms @returns {string} */
  function formatTime(ms) {
    const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  /** @param {number} bytes @returns {string} */
  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return Math.round(n) + ' B';
  }

  /** @param {any} value @param {number[]} [fallback] @returns {number[]} */
  function normalizeBbox(value, fallback = [0, 0, 0, 0]) {
    if (Array.isArray(value) && value.length >= 4) {
      const nums = value.slice(0, 4).map((item) => Number(item));
      return nums.every((item) => Number.isFinite(item)) ? nums : fallback;
    }
    if (value && typeof value === 'object') {
      const pick = ['x', 'y', 'w', 'h'].map((key) => Number(value[key]));
      if (pick.every((item) => Number.isFinite(item))) return pick;
      const corners = [Number(value.x1), Number(value.y1), Number(value.x2), Number(value.y2)];
      if (corners.every((item) => Number.isFinite(item))) {
        return [corners[0], corners[1], corners[2] - corners[0], corners[3] - corners[1]];
      }
    }
    return fallback;
  }

  /**
   * 归一化检测器输出（数组 / {detections} / {results}）。
   * @param {any} data
   * @param {{ threshold?: number, limit?: number }} [options]
   * @returns {{ type: string, level: string, confidence: number, bbox: number[], description: string, label: string }[]}
   */
  function normalizeDetections(data, { threshold = 0.6, limit = 50 } = {}) {
    const list = Array.isArray(data) ? data : (Array.isArray(data && data.detections) ? data.detections : (Array.isArray(data && data.results) ? data.results : []));
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const label = String(item.label || item.class || item.name || item.type || '').trim();
      const type = normalizeType(item.type || label);
      if (type === '其他') continue;
      const confidence = Number(item.confidence != null ? item.confidence : (item.score != null ? item.score : item.prob));
      if (!Number.isFinite(confidence) || confidence < threshold) continue;
      out.push({
        type,
        level: normalizeLevel(type, item.level),
        confidence: Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100,
        bbox: normalizeBbox(item.bbox != null ? item.bbox : item.box),
        description: String(item.description || item.detail || '').slice(0, 200),
        label: label.slice(0, 60),
      });
      if (out.length >= limit) break;
    }
    out.sort((a, b) => b.confidence - a.confidence || levelWeight(b.level) - levelWeight(a.level));
    return out;
  }

  /**
   * 传感器读数状态（低于 min 或高于 max 为告警）。水浸 max=0：任何大于 0 的值都告警。
   * @param {{ type?: string, min?: number | null, max?: number | null }} sensor
   * @param {number} value
   * @returns {'正常' | '告警'}
   */
  function sensorStatus(sensor, value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '告警';
    const sensorType = String((sensor && sensor.type) || '');
    const defaults = SENSOR_TYPES[sensorType] || { min: 0, max: 100 };
    const min = sensor && sensor.min != null && Number.isFinite(Number(sensor.min)) ? Number(sensor.min) : defaults.min;
    const max = sensor && sensor.max != null && Number.isFinite(Number(sensor.max)) ? Number(sensor.max) : defaults.max;
    return num < min || num > max ? '告警' : '正常';
  }

  /** @param {string} type @param {number} value @param {number} maxValue @returns {string} */
  function sensorAlarmLevel(type, value, maxValue) {
    if (type === '水浸') return '紧急';
    if (type === '烟雾') return '严重';
    const exceed = Number(maxValue) > 0 ? Number(value) / Number(maxValue) : 1;
    if (type === '温度' && (Number(value) >= 50 || exceed >= 1.3)) return '严重';
    if (type === '空气质量' && exceed >= 2) return '严重';
    return '一般';
  }

  /**
   * 事件 ↔ 企业安全制度匹配（关键词加权，返回命中片段）。
   * @param {{ type?: string, title?: string, description?: string }} event
   * @param {{ id: string, title?: string, text?: string, category?: string }[]} standards
   * @param {number} [limit]
   */
  function matchStandards(event, standards, limit = 3) {
    const type = normalizeType(event && event.type);
    const keywords = STANDARD_KEYWORDS[type] || STANDARD_KEYWORDS.其他;
    /** @type {{ id: string, title: string, snippet: string, matched: string[], score: number, category: string }[]} */
    const hits = [];
    for (const standard of Array.isArray(standards) ? standards : []) {
      if (!standard || !standard.id) continue;
      const title = String(standard.title || '');
      const body = String(standard.text || '');
      const content = title + '\n' + body;
      if (!content.trim()) continue;
      const matched = [];
      let score = 0;
      let firstIndex = -1;
      for (const word of keywords) {
        const index = content.indexOf(word);
        if (index < 0) continue;
        matched.push(word);
        score += title.includes(word) ? 2 : 1;
        if (firstIndex < 0 || index < firstIndex) firstIndex = index;
      }
      if (!matched.length) continue;
      const start = Math.max(0, firstIndex - 24);
      const snippet = content.slice(start, start + 120).replace(/\s+/g, ' ').trim();
      hits.push({ id: String(standard.id), title: title || String(standard.id), snippet, matched, score, category: String(standard.category || '') });
    }
    hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    return hits.slice(0, Math.max(0, limit));
  }

  /** @param {string} text */
  function cleanQueryKeyword(text) {
    return String(text || '')
      .replace(/[？?！!。，,、；;：:]/g, ' ')
      .replace(/(请问|请|帮我|查一下|查询|查看|看看|告诉我|有没有|哪些|哪个|哪里|多少|几起|几条|今天|今日|昨天|昨日|昨晚|昨夜|本周|这周|上周|上个月|上月|最近|近7天|最近7天|的|吗|呢|吧|发生|告警|异常事件|异常|事件|记录|情况|安全隐患|尚未整改|未整改|没整改|待整改|已经|离线|掉线)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 对话式监控查询的意图解析（不调模型，确定性规则）。
   * @param {string} raw
   * @param {{ zones?: { id?: string, name: string }[], today?: string }} [options]
   */
  function parseQuery(raw, options = {}) {
    const text = String(raw || '').trim().slice(0, 300);
    const zones = Array.isArray(options.zones) ? options.zones : [];
    /** @type {{ raw: string, intent: string, timeScope: string, zoneNames: string[], types: string[], statusOpen: boolean, keyword: string }} */
    const result = { raw: text, intent: 'events', timeScope: 'week', zoneNames: [], types: [], statusOpen: false, keyword: '' };
    if (!text) return result;
    if (/昨晚|昨夜/.test(text)) result.timeScope = 'lastNight';
    else if (/今天|今日|当天/.test(text)) result.timeScope = 'today';
    else if (/昨天|昨日/.test(text)) result.timeScope = 'yesterday';
    else if (/上周/.test(text)) result.timeScope = 'lastWeek';
    else if (/本周|这周|近7天|最近7天|最近一周|一周/.test(text)) result.timeScope = 'week';
    else if (/上个月|上月/.test(text)) result.timeScope = 'lastMonth';
    else if (/最近/.test(text)) result.timeScope = 'week';

    result.zoneNames = zones
      .map((zone) => String(zone && zone.name || '').trim())
      .filter((name) => name.length >= 1 && text.includes(name));

    /** @type {[RegExp, string[]][]} */
    const typeRules = [
      [/烟火|火灾|起火|明火|着火/, ['烟火']],
      [/烟雾|冒烟/, ['烟雾']],
      [/入侵|闯入|越界|周界/, ['区域入侵']],
      [/堵塞|占用|消防通道/, ['通道堵塞']],
      [/滞留|徘徊/, ['异常滞留']],
      [/离线|掉线|不在线|断网|断线/, ['设备离线']],
      [/存储|容量/, ['存储不足']],
      [/环境|温湿度|温度|湿度|空气质量|水浸/, ['环境异常']],
      [/门禁|开门|通行|闯入/, ['门禁异常']],
    ];
    for (const [re, types] of typeRules) {
      if (re.test(text) && types.every((item) => !result.types.includes(item))) result.types.push(...types);
    }

    if (/离线|掉线|不在线|断网|断线/.test(text) && /摄像头|监控|设备|哪些|哪路|多少|有没有|几路/.test(text)) {
      result.intent = 'offline';
      result.types = [];
      result.zoneNames = result.zoneNames.slice(0, 5);
      return result;
    }
    if (/未整改|尚未整改|没整改|待整改|未完成整改|未闭环|还没闭环|安全隐患|未处置|待处置/.test(text)) {
      result.intent = 'unresolved';
      result.statusOpen = true;
      return result;
    }
    if (/统计|汇总|趋势|分析|数量|多少起|多少条|几起|几条/.test(text)) {
      result.intent = 'stats';
      return result;
    }
    result.statusOpen = false;
    result.keyword = cleanQueryKeyword(text);
    if (result.keyword.length < 2) result.keyword = '';
    return result;
  }

  /** @param {string} timeScope @param {string} today @returns {{ from: string, to: string, label: string } | null} */
  function timeScopeRange(timeScope, today) {
    /** @param {string} date @param {number} days */
    const shift = (date, days) => {
      const d = new Date(date + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    /** @param {string} localCst ISO 字符串（带 +08:00）转 UTC ISO，便于与库内 occurred_at 字典序比较 */
    const utc = (localCst) => new Date(localCst).toISOString();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today || ''))) return null;
    switch (timeScope) {
      case 'today': return { from: utc(today + 'T00:00:00.000+08:00'), to: utc(today + 'T23:59:59.999+08:00'), label: '今天' };
      case 'yesterday': {
        const day = shift(today, -1);
        return { from: utc(day + 'T00:00:00.000+08:00'), to: utc(day + 'T23:59:59.999+08:00'), label: '昨天' };
      }
      case 'lastNight': {
        const day = shift(today, -1);
        return { from: utc(day + 'T18:00:00.000+08:00'), to: utc(today + 'T06:00:00.000+08:00'), label: '昨晚（18:00–06:00）' };
      }
      case 'lastWeek': return { from: utc(shift(today, -13) + 'T00:00:00.000+08:00'), to: utc(shift(today, -7) + 'T23:59:59.999+08:00'), label: '上周' };
      case 'lastMonth': {
        const firstThis = today.slice(0, 8) + '01';
        const lastPrev = shift(firstThis, -1);
        const firstPrev = lastPrev.slice(0, 8) + '01';
        return { from: utc(firstPrev + 'T00:00:00.000+08:00'), to: utc(lastPrev + 'T23:59:59.999+08:00'), label: '上个月' };
      }
      case 'week':
      default: return { from: utc(shift(today, -6) + 'T00:00:00.000+08:00'), to: utc(today + 'T23:59:59.999+08:00'), label: '近 7 天' };
    }
  }

  const api = {
    EVENT_TYPES, LEVELS, LEVEL_WEIGHT, STATUSES, OPEN_STATUSES, ZONE_KINDS, ZONE_LEVELS, SCENE_ZONES,
    CAMERA_PROTOCOLS, SENSOR_TYPES, TYPE_LEVEL, TYPE_ALIASES, STANDARD_KEYWORDS,
    normalizeType, normalizeLevel, levelWeight, formatTime, formatBytes, normalizeBbox,
    normalizeDetections, sensorStatus, sensorAlarmLevel, matchStandards,
    cleanQueryKeyword, parseQuery, timeScopeRange,
  };
  if (typeof module !== 'undefined') { module.exports = api; return; }
  /** @type {any} */ (window).OfficeMonitor = api;
})();
