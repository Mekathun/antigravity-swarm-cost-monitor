/*
 * Swarm Cost Monitor — aux-pane frontend (classic IIFE, zero deps).
 *
 * Data flow
 *   GET /api/overview?conversationId=<conv>[&force=1]   -> KPIs, swarm list, quotas
 *   GET /api/swarm?id=<swarmId>[&force=1]               -> worker / model / timeline breakdown
 *   GET /api/pricing                                    -> estimation drawer (lazy)
 *
 * Rendering is plain string templates + delegated events. Every refresh
 * re-renders, while UI state (selection, metric, sort, expanded rows, hover)
 * lives in `state` so nothing jumps under the user's pointer.
 */
(() => {
'use strict';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
const state = {
  overview: null,
  details: new Map(),      // swarmId -> detail payload
  detailErr: new Map(),    // swarmId -> error message
  selectedId: params.get('swarm') || null,
  userPicked: !!params.get('swarm'),
  metric: 'quota',         // quota | cost | tokens | steps
  sort: 'share',           // share | quota | cost | tokens | cache | steps | name | recent
  swarmFilter: 'all',      // all | swarm | subagent_tree
  expanded: new Set(),
  othersExpanded: false,
  lowCacheOnly: false,
  hl: null,                // highlighted worker name
  hlSwarm: null,           // highlighted swarm id
  paused: false,
  intervalMs: 5000,
  timer: 0,
  inflight: false,
  reqSeq: 0,
  lastOk: 0,
  lastErr: null,
  fetchedAt: 0,            // performance clock of last overview (for countdowns)
  pricing: null,
  firstLoad: true,
  settings: { quotaWidgetSize: 'mini', showWeeklyQuota: false, language: 'zh', updatedAt: null },
  settingsOpen: false,
  modelsOpen: false,
  spTimer: 0,
  lastQuotaSig: '',
  quotaAnimateNext: false,
  tab: ['general', 'swarm', 'context'].includes(params.get('tab')) ? params.get('tab') : 'general',
  context: null,
  contextErr: null,
  lastContextSig: '',
  drawerMode: 'pricing',   // pricing | toolDefs | sessions | genSessions
  swarmRound: 'latest',    // all | latest | <roundIndexStr>
  roundPickerOpen: false,
  roundSort: 'recent',     // recent | top
  tdFilter: 'all',         // all | builtin_tool | skill | rule | mcp
  tdView: 'items',         // items | groups
  tdSearch: '',
  includeLeader: true,
  showClaudeGpt: false,
  sessionSearch: '',
  sessionSort: 'recent',   // recent | cost | tokens
  qhPool: 'gemini',        // gemini | claude
  qhRange: '24h',          // 5h | 24h | 7d | cycles
  qhMetric: 'weeklyPct',   // weeklyPct | fiveHourPct | cost | tokens
  quotaHistory: null,
  quotaHistoryErr: null,
  qhReqSeq: 0,
  qhLoading: false,
  general: null,
  generalErr: null,
  genReqSeq: 0,
  genSessionId: null,      // '__all__' | convId | null (auto)
  genFilter: 'all',        // all | regular | swarm
  genSearch: '',
  genSort: 'recent',       // recent | cost | tokens
  genMetric: 'quota',      // quota | cost | tokens | steps
};

const VALID_QSIZES = ['mini', 'compact'];
const VALID_LANGS = ['zh', 'en'];
const PREFS_VERSION = 2;
const normalizeQSize = (v) => (v === 'expanded' ? 'compact' : VALID_QSIZES.includes(v) ? v : null);
const isEn = () => state.settings.language === 'en';
const L = (zh, en) => (isEn() ? en : zh);
const QSIZE_HINTS = {
  mini: () => L('折叠为双 3/4 圆环胶囊', 'Collapsed twin 3/4 arc capsules'),
  compact: () => L('展开为双列横条与倒计时', 'Expanded two-column bars & timers'),
};

try {
  const saved = JSON.parse(localStorage.getItem('swarm-cost-monitor:prefs') || '{}');
  const migrated = Number(saved.v) >= PREFS_VERSION;
  if (migrated && ['cost', 'tokens', 'quota', 'steps'].includes(saved.metric)) state.metric = saved.metric;
  if (migrated && ['cost', 'tokens', 'quota', 'steps'].includes(saved.genMetric)) state.genMetric = saved.genMetric;
  if (typeof saved.sort === 'string') state.sort = saved.sort;
  if (Number.isFinite(saved.intervalMs) && saved.intervalMs >= 1000) state.intervalMs = saved.intervalMs;
  if (typeof saved.paused === 'boolean') state.paused = saved.paused;
  if (!params.get('tab') && ['general', 'swarm', 'context'].includes(saved.tab)) state.tab = saved.tab;
  if (typeof saved.includeLeader === 'boolean') state.includeLeader = saved.includeLeader;
  if (typeof saved.showClaudeGpt === 'boolean') state.showClaudeGpt = saved.showClaudeGpt;
  if (saved.qhPool === 'gemini' || saved.qhPool === 'claude') state.qhPool = saved.qhPool;
  if (!state.showClaudeGpt && state.qhPool === 'claude') state.qhPool = 'gemini';
  if (['5h', '24h', '7d', 'cycles'].includes(saved.qhRange)) state.qhRange = saved.qhRange;
  if (['weeklyPct', 'fiveHourPct', 'cost', 'tokens'].includes(saved.qhMetric)) state.qhMetric = saved.qhMetric;
  if (state.qhRange !== 'cycles' && state.qhMetric === 'fiveHourPct') state.qhMetric = 'weeklyPct';
  if (migrated && (saved.swarmRound === 'all' || saved.swarmRound === 'latest')) state.swarmRound = saved.swarmRound;
} catch { /* storage unavailable */ }
try {
  const s = JSON.parse(localStorage.getItem('swarm-cost-monitor:settings') || '{}');
  const qsz = normalizeQSize(s.quotaWidgetSize);
  if (qsz) state.settings.quotaWidgetSize = qsz;
  if (typeof s.showWeeklyQuota === 'boolean') state.settings.showWeeklyQuota = s.showWeeklyQuota;
  if (VALID_LANGS.includes(s.language)) state.settings.language = s.language;
} catch { /* storage unavailable */ }
function savePrefs() {
  try {
    localStorage.setItem('swarm-cost-monitor:prefs', JSON.stringify({
      v: PREFS_VERSION, metric: state.metric, genMetric: state.genMetric, sort: state.sort, intervalMs: state.intervalMs, paused: state.paused, tab: state.tab, includeLeader: state.includeLeader, showClaudeGpt: state.showClaudeGpt, qhPool: state.qhPool, qhRange: state.qhRange, qhMetric: state.qhMetric, swarmRound: state.swarmRound === 'all' ? 'all' : 'latest',
    }));
  } catch { /* ignore */ }
}
function saveSettingsLocal() {
  try {
    localStorage.setItem('swarm-cost-monitor:settings', JSON.stringify(state.settings));
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* Theme (mirror the builtin Swarm board: luminance of --background)   */
/* ------------------------------------------------------------------ */
function syncScheme() {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
  document.documentElement.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  const nums = (c.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return;
  const scale = c.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const theme = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5 ? 'dark' : 'light';
  if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
}
syncScheme();
new MutationObserver(syncScheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => (Number.isFinite(+v) ? +v : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function fmtUsd(v) {
  v = num(v);
  if (v === 0) return '$0.00';
  const a = Math.abs(v);
  if (a < 0.01) return '$' + v.toFixed(4);
  if (a < 1) return '$' + v.toFixed(3);
  if (a < 1000) return '$' + v.toFixed(2);
  if (a < 100000) return '$' + Math.round(v).toLocaleString('en-US');
  return '$' + (v / 1000).toFixed(1) + 'K';
}
function fmtTok(v) {
  v = num(v);
  const a = Math.abs(v);
  if (a < 1000) return String(Math.round(v));
  if (a < 1e6) return (v / 1e3).toFixed(a < 1e4 ? 2 : a < 1e5 ? 1 : 0) + 'K';
  if (a < 1e9) return (v / 1e6).toFixed(a < 1e7 ? 2 : a < 1e8 ? 1 : 0) + 'M';
  return (v / 1e9).toFixed(2) + 'B';
}
const fmtInt = (v) => Math.round(num(v)).toLocaleString('en-US');
function fmtPct(v, digits = 1) {
  v = num(v);
  if (v > 0 && v < 0.1) return '<0.1';
  return v.toFixed(v >= 99.95 || v === 0 ? 0 : digits);
}
function parseTs(t) {
  if (!t) return NaN;
  if (typeof t === 'number') return t;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : Date.parse(String(t).replace(' ', 'T'));
}
function fmtAgo(t) {
  const ms = parseTs(t);
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return L('刚刚', 'just now');
  if (s < 3600) { const m = Math.round(s / 60); return L(`${m} 分钟前`, `${m}m ago`); }
  if (s < 86400) { const h = Math.round(s / 3600); return L(`${h} 小时前`, `${h}h ago`); }
  if (s < 86400 * 30) { const d = Math.round(s / 86400); return L(`${d} 天前`, `${d}d ago`); }
  return new Date(ms).toLocaleDateString(isEn() ? 'en-US' : 'zh-CN');
}
function fmtClock(t) {
  const ms = parseTs(t);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  const hm = d.toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return same ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.round(num(sec)));
  if (sec < 60) return L(`${sec} 秒`, `${sec}s`);
  const m = Math.floor(sec / 60);
  if (m < 60) return L(`${m} 分钟`, `${m}m`);
  const h = Math.floor(m / 60);
  if (h < 48) return L(`${h} 小时 ${m % 60} 分`, `${h}h ${m % 60}m`);
  const d = Math.floor(h / 24);
  return L(`${d} 天 ${h % 24} 小时`, `${d}d ${h % 24}h`);
}
function fmtDurationShort(sec) {
  sec = Math.max(0, Math.round(num(sec)));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d${h % 24}h` : `${d}d`;
}
function fmtSpan(a, b) {
  const s = parseTs(a), e = parseTs(b);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return '';
  return fmtDuration((e - s) / 1000);
}
const icon = (id, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;

/* Colours ------------------------------------------------------------ */
const PALETTE = ['#5b8def', '#e8875b', '#2fae8e', '#a774e0', '#d9a52b', '#e0607e', '#3fb2d6', '#8aa83a', '#c46bc0', '#7f8ea3', '#d2694a', '#4a9f6a'];
const FAMILY_COLOR = { claude: '#d97757', gemini: '#4c8df6', gpt: '#10a37f', other: '#8a94a6' };
const ROLE_COLOR = { coordinator: '#5b8def' };

function workerColors(workers) {
  // Stable per swarm: coordinator first, then by name (independent of sort / metric).
  const names = workers.map((w) => w.name).sort((a, b) => {
    if (a === 'coordinator') return -1;
    if (b === 'coordinator') return 1;
    return a.localeCompare(b);
  });
  const map = new Map();
  let i = 0;
  for (const n of names) {
    if (ROLE_COLOR[n]) { map.set(n, ROLE_COLOR[n]); continue; }
    let c = PALETTE[i % PALETTE.length];
    if (c === ROLE_COLOR.coordinator && names.includes('coordinator')) { i++; c = PALETTE[i % PALETTE.length]; }
    map.set(n, c);
    i++;
  }
  return map;
}
function modelColors(models) {
  const seen = {};
  const map = new Map();
  for (const m of models) {
    const fam = FAMILY_COLOR[m.modelFamily] ? m.modelFamily : 'other';
    const k = seen[fam] = (seen[fam] ?? -1) + 1;
    const base = FAMILY_COLOR[fam];
    map.set(m.model, k === 0 ? base : `color-mix(in srgb, ${base} ${Math.max(40, 100 - k * 22)}%, var(--c-fg))`);
  }
  return map;
}
const familyColor = (fam) => FAMILY_COLOR[fam] || FAMILY_COLOR.other;

/* Labels -------------------------------------------------------------- */
function srcInfo(s) {
  if (s === 'exact') return { cls: 'exact', label: L('精确', 'Exact'), tip: L('来自 transcript 的精确 usage 计数', 'Exact usage counts from transcript') };
  if (s === 'mixed') return { cls: 'mixed', label: L('混合', 'Mixed'), tip: L('部分步骤为精确计数，部分为字符估算', 'Mix of exact usage and estimated steps') };
  return { cls: 'est', label: L('估算', 'Est.'), tip: L('无 usage 字段，按字符数估算（CJK ≈1.5 字/Token，ASCII ≈4 字/Token）', 'Estimated from text length (CJK ~1.5 ch/tok, ASCII ~4 ch/tok)') };
}
const srcBadge = (s) => {
  const d = srcInfo(s);
  return `<span class="badge ${d.cls}" data-tip="${esc(d.label + '\n' + d.tip)}">${d.label}</span>`;
};
const swarmStatusLabel = (st) => ({ active: L('活跃', 'Active'), idle: L('空闲', 'Idle'), completed: L('已完成', 'Done') }[st] || st || '');
const workerStateLabel = (st) => ({ working: L('运行中', 'Working'), waiting: L('等待中', 'Waiting'), killed: L('已终止', 'Killed'), unknown: L('未知', 'Unknown') }[st] || L('未知', 'Unknown'));
const kindLabel = (k) => (k === 'subagent_tree' ? L('子代理树', 'Subagent Tree') : 'Swarm');
const metricInfo = (k) => ({
  cost: { label: L('费用占比', 'Cost Share'), short: L('费用', 'Cost'), unit: '$' },
  tokens: { label: L('Token 占比', 'Token Share'), short: 'Token', unit: 'tok' },
  quota: { label: L('周额度估算占比', 'Est. Weekly Quota Share'), short: L('周额度', 'Weekly Quota'), unit: '%' },
  steps: { label: L('步数与工具调用', 'Steps & Tools'), short: L('步数', 'Steps'), unit: L('步', 'steps') },
}[k] || { label: L('费用占比', 'Cost Share'), short: L('费用', 'Cost'), unit: '$' });

function fmtQuota(v) {
  const n = Math.max(0, num(v));
  if (n === 0) return '0%';
  if (n < 0.01) return '<0.01%';
  if (n < 1) return n.toFixed(2) + '%';
  if (n < 100) return n.toFixed(1) + '%';
  return Math.round(n) + '%';
}

/** Value + share of a worker / swarm / model row under the current metric. */
function metricOf(row, metric, siblings) {
  if (metric === 'cost') return { v: num(row.estimatedCostUsd), pct: shareOf(row, 'costSharePercent', 'estimatedCostUsd', siblings) };
  if (metric === 'tokens') return { v: num(row.totalTokens), pct: shareOf(row, 'tokenSharePercent', 'totalTokens', siblings) };
  if (metric === 'quota') return { v: num(row.estimatedWeeklyQuotaPct), pct: shareOf(row, 'quotaSharePercent', 'estimatedWeeklyQuotaPct', siblings) };
  const stepKey = row.steps != null ? 'steps' : 'plannerSteps';
  return { v: num(row[stepKey]), pct: shareOf(row, 'stepSharePercent', stepKey, siblings) };
}
function shareOf(row, pctKey, valKey, siblings) {
  if (Number.isFinite(row[pctKey])) return row[pctKey];
  const tot = (siblings || []).reduce((a, r) => a + num(r[valKey]), 0);
  return tot > 0 ? (num(row[valKey]) / tot) * 100 : 0;
}
const fmtMetric = (metric, v) => (
  metric === 'cost'
    ? fmtUsd(v)
    : metric === 'tokens'
      ? fmtTok(v)
      : metric === 'quota'
        ? L(`${fmtQuota(v)} 周额`, `${fmtQuota(v)} wk`)
        : fmtInt(v) + L(' 步', ' steps')
);

/** Split tokens into input / cache / thinking / visible-output segments (no double counting). */
function tokenParts(r) {
  const input = num(r.inputTokens), cache = num(r.cacheReadTokens), output = num(r.outputTokens), think = num(r.thinkingTokens);
  const total = num(r.totalTokens) || input + cache + output;
  // Thinking is normally contained in output (exact usage). If the total clearly
  // counts it separately, treat it as its own bucket.
  const separate = think > 0 && total >= input + cache + output + think - 1;
  const th = separate ? think : Math.min(think, output);
  const out = separate ? output : Math.max(0, output - th);
  return { input, cache, think: th, out, total: input + cache + th + out };
}
function splitBar(r) {
  const p = tokenParts(r);
  if (!p.total) return '<span class="split"></span>';
  const seg = (v, cls, name) => (v > 0 ? `<span class="${cls}" style="flex:${v} 1 0" data-tip="${esc(`${name}\n${fmtTok(v)} · ${fmtPct((v / p.total) * 100)}%`)}"></span>` : '');
  return `<span class="split">${seg(p.input, 'in', 'Input')}${seg(p.cache, 'cache', 'Cache Read')}${seg(p.think, 'th', 'Thinking')}${seg(p.out, 'out', 'Output')}</span>`;
}
function cacheHitPctOf(r) {
  if (!r) return null;
  const inp = num(r.inputTokens), cache = num(r.cacheReadTokens);
  const denom = inp + cache;
  return denom > 0 ? (cache / denom) * 100 : null;
}
function cacheHitTone(pct) {
  return pct >= 80 ? 'ok' : pct >= 50 ? 'warn' : 'bad';
}
function cacheHitTip(r) {
  const inp = num(r?.inputTokens), cache = num(r?.cacheReadTokens);
  return L(
    `缓存命中率 = Cache Read ÷ (Input + Cache Read)\n命中 ${fmtTok(cache)} / 总输入 ${fmtTok(inp + cache)}（新增未命中 ${fmtTok(inp)}）`,
    `Cache hit rate = Cache Read / (Input + Cache Read)\nCached ${fmtTok(cache)} / Prompt ${fmtTok(inp + cache)} (fresh ${fmtTok(inp)})`
  );
}
function cacheHitSpan(r, { pill = false, prefix = 'short' } = {}) {
  const pct = cacheHitPctOf(r);
  if (pct === null) return '';
  const tone = cacheHitTone(pct);
  const label = prefix === 'long' ? L('缓存命中', 'Cache hit') : L('缓存', 'Cache');
  return `<span class="cache-hit ${tone}${pill ? ' cache-hit-pill' : ''} num" data-tip="${esc(cacheHitTip(r))}">${esc(label)} ${fmtPct(pct)}%</span>`;
}

/* ------------------------------------------------------------------ */
/* Networking                                                          */
/* ------------------------------------------------------------------ */
async function getJson(path, timeoutMs = 15000) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : 0;
  try {
    const res = await f(path, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal: ctl?.signal });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) {
      const err = new Error(body?.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    if (body == null) throw new Error('响应不是有效 JSON');
    return body;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('请求超时');
    throw e;
  } finally {
    if (t) clearTimeout(t);
  }
}

async function postJson(path, payload, timeoutMs = 10000) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : 0;
  try {
    const res = await f(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: ctl?.signal,
    });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) {
      const err = new Error(body?.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('请求超时');
    throw e;
  } finally {
    if (t) clearTimeout(t);
  }
}

function flashSettingsStatus(msg) {
  const el = $('sp-status');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(state.spTimer);
  state.spTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

function applyStaticI18n() {
  document.documentElement.lang = isEn() ? 'en' : 'zh-CN';
  document.title = L('Swarm 花费监控', 'Swarm Cost Monitor');
  const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  setText('brand-title', L('Swarm 花费监控', 'Swarm Cost Monitor'));
  setText('lbl-tab-general', L('常规花费', 'General Cost'));
  setText('lbl-tab-swarm', L('Swarm 花费', 'Swarm Cost'));
  setText('lbl-tab-context', L('上下文窗口', 'Context Window'));
  setText('lbl-show-claude-gpt', L('显示 Claude and GPT 花费', 'Include Claude & GPT'));
  const wrapCg = $('wrap-show-claude-gpt');
  if (wrapCg) wrapCg.dataset.tip = L('默认仅统计 Gemini 模型花费与额度；勾选后将 Claude 和 GPT 模型计入统计。', 'Gemini-only by default. Check to include Claude and GPT models across spend & quota metrics.');
  setText('lbl-settings', L('设置', 'Settings'));
  setText('sp-title', L('监控设置', 'Monitor Settings'));
  setText('sp-size-label', L('额度显示样式', 'Quota Display'));
  setText('btn-qsize-mini', L('折叠', 'Collapsed'));
  setText('btn-qsize-compact', L('展开', 'Expanded'));
  setText('sp-weekly-title', L('显示周额度', 'Show Weekly Quota'));
  setText('sp-weekly-hint', L('展示官方周限状态与近 7 天本地用量', 'Official weekly window status & 7d local usage'));
  setText('sp-lang-label', L('界面语言 · Language', 'Language · 界面语言'));
  setText('drawer-title', L('估算说明 · 计价权重', 'Pricing & Estimation'));
  setText('banner-retry', L('重试', 'Retry'));
  const ref = $('btn-refresh');
  if (ref) { const lbl = L('立即刷新', 'Refresh now'); ref.title = lbl; ref.setAttribute('aria-label', lbl); }
  const exp = $('btn-export');
  if (exp) { const lbl = L('导出当前统计 (JSON)', 'Export snapshot (JSON)'); exp.title = lbl; exp.setAttribute('aria-label', lbl); }
  const info = $('btn-info');
  if (info) { const lbl = L('估算说明 / 计价权重', 'Pricing & Estimation'); info.title = lbl; info.setAttribute('aria-label', lbl); }
  if (!state.overview) setText('subtitle', L('每个 Swarm / Worker 的花费与 Token 占比', 'Per-Swarm & Worker cost, tokens, and live quotas'));
  syncPauseBtn();
}

function syncSettingsUI() {
  const { quotaWidgetSize, showWeeklyQuota, language } = state.settings;
  for (const btn of document.querySelectorAll('[data-qsize]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.qsize === quotaWidgetSize));
  }
  for (const btn of document.querySelectorAll('[data-lang]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === language));
  }
  const hint = $('sp-size-hint');
  if (hint) hint.textContent = (QSIZE_HINTS[quotaWidgetSize] ? QSIZE_HINTS[quotaWidgetSize]() : '');
  const chk = $('opt-weekly');
  if (chk) chk.checked = !!showWeeklyQuota;
  const chkCg = $('opt-show-claude-gpt');
  if (chkCg) chkCg.checked = !!state.showClaudeGpt;
  applyStaticI18n();
}

async function loadSettings() {
  try {
    const s = await getJson('/api/settings');
    if (s && typeof s === 'object') {
      const langChanged = VALID_LANGS.includes(s.language) && s.language !== state.settings.language;
      const qsz = normalizeQSize(s.quotaWidgetSize);
      if (qsz) state.settings.quotaWidgetSize = qsz;
      if (typeof s.showWeeklyQuota === 'boolean') state.settings.showWeeklyQuota = s.showWeeklyQuota;
      if (VALID_LANGS.includes(s.language)) state.settings.language = s.language;
      state.settings.updatedAt = s.updatedAt ?? null;
      saveSettingsLocal();
      syncSettingsUI();
      if (langChanged && state.overview) render();
      else renderQuota();
    }
  } catch { /* fallback to localStorage / defaults */ }
}

async function updateSettings(patch) {
  const next = { ...state.settings };
  const normQsz = normalizeQSize(patch.quotaWidgetSize);
  const sizeChanged = Boolean(normQsz && normQsz !== state.settings.quotaWidgetSize);
  const langChanged = Boolean(patch.language && VALID_LANGS.includes(patch.language) && patch.language !== state.settings.language);
  if (normQsz) next.quotaWidgetSize = normQsz;
  if (typeof patch.showWeeklyQuota === 'boolean') next.showWeeklyQuota = patch.showWeeklyQuota;
  if (patch.language && VALID_LANGS.includes(patch.language)) next.language = patch.language;
  state.settings = next;
  if (sizeChanged) state.quotaAnimateNext = true;
  saveSettingsLocal();
  syncSettingsUI();
  if (langChanged) {
    render();
    if (!$('drawer').classList.contains('hidden')) renderDrawer();
  } else {
    renderQuota();
  }
  try {
    const body = { ...patch };
    if (normQsz) body.quotaWidgetSize = normQsz;
    const saved = await postJson('/api/settings', body);
    if (saved && typeof saved === 'object') {
      const savedQsz = normalizeQSize(saved.quotaWidgetSize);
      if (savedQsz) state.settings.quotaWidgetSize = savedQsz;
      if (typeof saved.showWeeklyQuota === 'boolean') state.settings.showWeeklyQuota = saved.showWeeklyQuota;
      if (VALID_LANGS.includes(saved.language)) state.settings.language = saved.language;
      state.settings.updatedAt = saved.updatedAt ?? null;
      saveSettingsLocal();
      syncSettingsUI();
    }
    flashSettingsStatus(L('已保存', 'Saved'));
  } catch {
    flashSettingsStatus(L('已存至本地', 'Saved locally'));
  }
}

async function loadContext(force = false) {
  const conv = currentConv();
  if (!conv && state.tab !== 'context') return;
  const q = new URLSearchParams();
  if (conv) q.set('conversationId', conv);
  if (force) q.set('force', '1');
  try {
    const ctx = await getJson('/api/context' + (q.toString() ? '?' + q : ''));
    state.context = ctx;
    state.contextErr = null;
  } catch (e) {
    state.contextErr = e?.message || String(e);
  }
}

async function loadQuotaHistory(force = false) {
  const reqId = ++state.qhReqSeq;
  state.qhLoading = true;
  const pool = state.showClaudeGpt ? state.qhPool : 'gemini';
  const q = new URLSearchParams({ pool, range: state.qhRange });
  if (force) q.set('force', '1');
  try {
    const res = await getJson('/api/quota-history?' + q);
    if (reqId !== state.qhReqSeq) return;
    state.quotaHistory = res;
    state.quotaHistoryErr = null;
  } catch (e) {
    if (reqId !== state.qhReqSeq) return;
    state.quotaHistoryErr = e?.message || String(e);
  } finally {
    if (reqId === state.qhReqSeq) state.qhLoading = false;
  }
}

async function loadGeneral(force = false) {
  const reqId = ++state.genReqSeq;
  const q = new URLSearchParams();
  const conv = currentConv();
  if (conv) q.set('conversationId', conv);
  if (state.genSessionId) q.set('sessionId', state.genSessionId);
  if (state.showClaudeGpt) q.set('includeClaudeGpt', '1');
  if (force) q.set('force', '1');
  try {
    const res = await getJson('/api/general' + (q.toString() ? '?' + q : ''));
    if (reqId !== state.genReqSeq) return;
    state.general = res;
    state.generalErr = null;
    if (!state.genSessionId && res?.selectedSessionId) {
      state.genSessionId = res.selectedSessionId;
    }
  } catch (e) {
    if (reqId !== state.genReqSeq) return;
    state.generalErr = e?.message || String(e);
  }
}

async function refresh({ force = false } = {}) {
  if (state.inflight) return;
  state.inflight = true;
  clearTimeout(state.timer);
  const seq = ++state.reqSeq;
  setLive();
  $('btn-refresh').classList.add('spin');
  try {
    const q = new URLSearchParams();
    const conv = currentConv();
    if (conv) q.set('conversationId', conv);
    if (state.showClaudeGpt) q.set('includeClaudeGpt', '1');
    if (force) q.set('force', '1');
    const needGen = state.tab === 'general' || !state.general;
    const genProm = needGen ? loadGeneral(force) : Promise.resolve();
    const qhProm = needGen ? loadQuotaHistory(force) : Promise.resolve();
    const [ov] = await Promise.all([
      getJson('/api/overview' + (q.toString() ? '?' + q : '')),
      loadContext(force),
      genProm,
      qhProm,
    ]);
    if (seq !== state.reqSeq) return;
    state.overview = ov;
    state.fetchedAt = performance.now();
    pickSelection();
    if (state.tab === 'swarm' && state.selectedId && (!conv || ov.activeSwarmId)) {
      await loadDetail(state.selectedId, force);
    } else if (state.selectedId && ov.activeSwarmId && !currentDetail()) {
      await loadDetail(state.selectedId, force);
    }
    state.lastOk = Date.now();
    state.lastErr = null;
  } catch (e) {
    state.lastErr = e?.message || String(e);
  } finally {
    state.inflight = false;
    $('btn-refresh').classList.remove('spin');
    state.firstLoad = false;
    render();
    schedule();
  }
}

function detailKey(id = state.selectedId, round = state.swarmRound) {
  if (!id) return '';
  const r = round || 'all';
  return r === 'all' ? id : `${id}#r=${r}`;
}
function currentDetail(id = state.selectedId, round = state.swarmRound) {
  const k = detailKey(id, round);
  return k ? state.details.get(k) : undefined;
}
function currentDetailErr(id = state.selectedId, round = state.swarmRound) {
  const k = detailKey(id, round);
  return k ? state.detailErr.get(k) : undefined;
}

async function loadDetail(id, force = false, round = state.swarmRound) {
  const r = round || 'all';
  const key = detailKey(id, r);
  const q = new URLSearchParams({ id });
  if (r !== 'all') q.set('round', r);
  if (state.showClaudeGpt) q.set('includeClaudeGpt', '1');
  if (force) q.set('force', '1');
  try {
    const d = await getJson('/api/swarm?' + q);
    state.details.set(key, d);
    state.detailErr.delete(key);
  } catch (e) {
    if (e?.status === 404) {
      state.details.delete(key);
      state.detailErr.set(key, '该 Swarm 已不存在');
    } else {
      state.detailErr.set(key, e?.message || String(e));
      if (!state.details.has(key)) throw e;
    }
  }
}

function isAnySessionWorking() {
  const ov = state.overview;
  if (!ov) return true;
  if (num(ov.totals?.activeWorkerCount) > 0) return true;
  return swarmsAll().some((s) => s.status === 'active');
}
function isLiveRoundActive() {
  return state.tab === 'swarm' && (state.swarmRound === 'latest' || !!currentDetail()?.roundInfo?.isLatest);
}
function effectiveIntervalMs() {
  if (isAnySessionWorking() || isLiveRoundActive()) return state.intervalMs;
  // Back off calmly when no session is actively working (e.g. 5s -> 30s, max 60s).
  return Math.min(60000, Math.max(state.intervalMs * 6, 30000));
}

function schedule() {
  clearTimeout(state.timer);
  if (state.paused) return;
  const baseMs = effectiveIntervalMs();
  state.timer = setTimeout(() => {
    if (document.hidden) { schedule(); return; }
    refresh();
  }, state.lastErr ? Math.min(baseMs * 2, 60000) : baseMs);
}

function swarmsAll() { return state.overview?.swarms || []; }
function pickSelection() {
  const list = swarmsAll();
  if (!list.length) { state.selectedId = null; return; }
  const has = (id) => id && list.some((s) => s.id === id);
  if (state.userPicked && has(state.selectedId)) return;
  const ov = state.overview;
  if (has(ov.activeSwarmId)) { state.selectedId = ov.activeSwarmId; return; }
  const act = list.find((s) => s.isActiveConversation);
  if (act) { state.selectedId = act.id; return; }
  if (has(state.selectedId)) return;
  const recent = [...list].sort((a, b) => (parseTs(b.lastActiveAt) || 0) - (parseTs(a.lastActiveAt) || 0));
  state.selectedId = recent[0].id;
}

async function selectSwarm(id) {
  if (!id || id === state.selectedId) return;
  state.selectedId = id;
  state.userPicked = true;
  state.roundPickerOpen = false;
  if (state.swarmRound !== 'all' && state.swarmRound !== 'latest') {
    state.swarmRound = 'latest';
  }
  state.expanded.clear();
  state.othersExpanded = false;
  state.lowCacheOnly = false;
  state.hl = null;
  render();
  if (!currentDetail(id)) {
    try { await loadDetail(id); } catch (e) { state.detailErr.set(detailKey(id), e?.message || String(e)); }
    if (state.selectedId === id) render();
  }
}

async function switchSwarmRound(nextRound) {
  const r = nextRound || 'all';
  state.roundPickerOpen = false;
  if (r === state.swarmRound) { renderHero(); applyHighlight(); return; }
  state.swarmRound = r;
  if (r === 'all' || r === 'latest') savePrefs();
  state.expanded.clear();
  state.othersExpanded = false;
  state.lowCacheOnly = false;
  state.hl = null;
  setLive();
  schedule();
  if (!state.selectedId) { render(); return; }
  const cached = currentDetail(state.selectedId, r);
  render();
  try {
    await loadDetail(state.selectedId, !cached, r);
  } catch (e) {
    state.detailErr.set(detailKey(state.selectedId, r), e?.message || String(e));
  }
  render();
}

/* ------------------------------------------------------------------ */
/* Live indicator + ticker                                             */
/* ------------------------------------------------------------------ */
function setLive() {
  const el = $('live'), lab = $('live-label');
  if (!el || !lab) return;
  el.classList.remove('paused', 'stale', 'error', 'busy');
  const active = isAnySessionWorking();
  const effMs = effectiveIntervalMs();
  const iv = Math.round(effMs / 1000) + 's';
  if (state.inflight && state.firstLoad) { el.classList.add('busy'); lab.textContent = L('加载中', 'Loading'); el.title = L('正在加载', 'Loading data'); return; }
  if (state.lastErr && !state.lastOk) { el.classList.add('error'); lab.textContent = L('连接失败', 'Offline'); el.title = state.lastErr; return; }
  const ago = state.lastOk ? Math.round((Date.now() - state.lastOk) / 1000) : 0;
  const when = state.lastOk ? new Date(state.lastOk).toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour12: false }) : '';
  if (state.paused) { el.classList.add('paused'); lab.textContent = L('已暂停', 'Paused'); el.title = L(`自动刷新已暂停 · 上次更新 ${when}`, `Auto-refresh paused · Last updated ${when}`); return; }
  if (state.lastErr) { el.classList.add('stale'); lab.textContent = L(`${ago}s 前`, `${ago}s ago`); el.title = L(`刷新失败：${state.lastErr}（上次成功 ${when}）`, `Refresh failed: ${state.lastErr} (last ok ${when})`); return; }
  const liveRound = !active && isLiveRoundActive();
  if (ago > Math.max(15, (effMs / 1000) * 3)) { el.classList.add('stale'); lab.textContent = L(`${ago}s 前`, `${ago}s ago`); }
  else if (!active && !liveRound) { el.classList.add('paused'); lab.textContent = L(`空闲 · ${iv}`, `Idle · ${iv}`); }
  else if (liveRound) lab.textContent = L(`此轮 · ${iv}`, `Round · ${iv}`);
  else lab.textContent = L(`实时 · ${iv}`, `Live · ${iv}`);
  el.title = active
    ? L(`会话运行中，每 ${iv} 自动刷新 · 上次更新 ${when}`, `Session active, refreshing every ${iv} · Last updated ${when}`)
    : liveRound
      ? L(`此轮实时追踪中，每 ${iv} 自动刷新 · 上次更新 ${when}`, `Live round tracking every ${iv} · Last updated ${when}`)
      : L(`当前无运行中会话，已自动降频至每 ${iv} 刷新 · 上次更新 ${when}`, `No active session — backed off to ${iv} polling · Last updated ${when}`);
}
function tick() {
  setLive();
  // Quota reset countdowns (supports full & compact short format).
  const base = state.fetchedAt;
  for (const el of document.querySelectorAll('[data-reset-sec]')) {
    const s0 = +el.dataset.resetSec;
    const left = s0 - (performance.now() - base) / 1000;
    const short = el.dataset.resetFmt === 'short';
    el.textContent = left > 0
      ? L(`${short ? fmtDurationShort(left) : fmtDuration(left)} 后重置`, `Resets in ${short ? fmtDurationShort(left) : fmtDuration(left)}`)
      : L('即将重置', 'Resetting');
  }
}
setInterval(tick, 1000);

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */
function syncTabUI() {
  const curTab = state.tab;
  const tabs = [
    ['general', 'tabbtn-general', 'panel-general'],
    ['swarm', 'tabbtn-swarm', 'panel-swarm'],
    ['context', 'tabbtn-context', 'panel-context'],
  ];
  for (const [k, btnId, panelId] of tabs) {
    const active = curTab === k;
    const btn = $(btnId);
    const panel = $(panelId);
    if (btn) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    if (panel) panel.classList.toggle('hidden', !active);
  }

  const badge = $('tab-ctx-badge');
  if (badge) {
    const cur = state.context?.available ? state.context.current : null;
    if (cur) {
      badge.className = `tab-badge num ${cur.status || 'ok'}`;
      badge.textContent = `${Math.round(num(cur.usedPercent))}%`;
    } else {
      badge.classList.add('hidden');
    }
  }
}

async function switchTab(nextTab) {
  if (!['general', 'swarm', 'context'].includes(nextTab)) return;
  if (state.tab === nextTab) return;
  state.tab = nextTab;
  savePrefs();
  syncTabUI();
  if (nextTab === 'context') {
    if (!state.context && !state.contextErr) {
      renderContext();
      await loadContext(false);
    }
    renderContext();
    return;
  }
  if (nextTab === 'general') {
    if (!state.general && !state.generalErr) {
      render();
      await Promise.all([loadGeneral(false), state.quotaHistory ? Promise.resolve() : loadQuotaHistory(false)]);
    }
    render();
    return;
  }
  if (nextTab === 'swarm') {
    const ov = state.overview;
    const conv = currentConv();
    if (ov && (!conv || ov.activeSwarmId) && state.selectedId && !currentDetail()) {
      render();
      try { await loadDetail(state.selectedId, false); } catch (e) { state.detailErr.set(detailKey(), e?.message || String(e)); }
    }
    setLive();
    schedule();
    render();
  }
}

function render() {
  setLive();
  renderBanner();
  syncTabUI();
  const ov = state.overview;
  if (!ov) {
    $('skeleton').classList.toggle('hidden', !!state.lastErr && !state.firstLoad);
    $('content').classList.add('hidden');
    if (state.lastErr && !state.firstLoad) renderFatal();
    return;
  }
  $('skeleton').classList.add('hidden');
  $('content').classList.remove('hidden');
  renderQuota();
  if (state.tab === 'context') {
    renderContext();
    return;
  }
  if (state.tab === 'general') {
    renderGeneralTab();
    return;
  }

  // Strictly Swarm-specific tab: in any regular (non-Swarm) conversation, show text-only notice.
  const conv = currentConv();
  const list = swarmsAll();
  const noSwarmInConv = Boolean(conv && !ov.activeSwarmId);
  const empty = noSwarmInConv || !list.length;
  $('empty').classList.toggle('hidden', !empty);
  $('layout').classList.toggle('hidden', empty);
  if (empty) {
    renderEmpty(noSwarmInConv);
    $('subtitle').textContent = noSwarmInConv
      ? L('当前会话未运行过 Swarm', 'This conversation has not run a Swarm')
      : L('暂无 Swarm 数据', 'No Swarms discovered');
    return;
  }
  renderSwarms();
  renderHero();
  renderModels();
  renderTimeline();
  applyHighlight();
  const sel = list.find((s) => s.id === state.selectedId);
  const effTotalCost = list.reduce((a, s) => a + num(swarmEffectiveSummary(s).estimatedCostUsd), 0);
  $('subtitle').textContent = L(
    `${list.length} 个 Swarm · 合计 ${fmtUsd(effTotalCost)}${sel ? ' · 当前 ' + (sel.title || sel.id) : ''}`,
    `${list.length} Swarm${list.length > 1 ? 's' : ''} · Total ${fmtUsd(effTotalCost)}${sel ? ' · ' + (sel.title || sel.id) : ''}`
  );
}

function renderBanner() {
  const b = $('banner');
  const detErr = state.selectedId && currentDetailErr();
  if (state.lastErr && state.overview) {
    b.className = 'banner warn';
    $('banner-text').textContent = L(`刷新失败，正在显示上次数据（${fmtAgo(state.lastOk)}）：${state.lastErr}`, `Refresh failed, showing cached data (${fmtAgo(state.lastOk)}): ${state.lastErr}`);
  } else if (detErr && currentDetail()) {
    b.className = 'banner warn';
    $('banner-text').textContent = L(`Swarm 明细刷新失败：${detErr}`, `Failed to refresh Swarm detail: ${detErr}`);
  } else {
    b.className = 'banner hidden';
  }
}

function renderFatal() {
  $('skeleton').classList.add('hidden');
  $('content').classList.remove('hidden');
  $('kpis').innerHTML = '';
  $('quota-dock').innerHTML = '';
  state.lastQuotaSig = '';
  $('layout').classList.add('hidden');
  const e = $('empty');
  e.classList.remove('hidden');
  e.innerHTML = `<div class="empty">
    <div class="empty-icon" style="color:var(--c-error)">${icon('i-alert')}</div>
    <h3>${esc(L('无法连接到 Swarm Cost Monitor 服务', 'Cannot connect to Swarm Cost Monitor'))}</h3>
    <p>${esc(state.lastErr || L('未知错误', 'Unknown error'))} ${esc(L('Sidecar 可能仍在启动，稍后会自动重试。', 'Sidecar may still be starting; retrying automatically.'))}</p>
    <p style="margin-top:12px"><button type="button" class="ghost-btn" data-act="retry" style="background:var(--c-fill)">${icon('i-refresh', 'sm')} ${esc(L('立即重试', 'Retry now'))}</button></p>
  </div>`;
}

const CTX_CAT_META = {
  system: { color: '#8a94a6', zh: '系统提示与工具定义', en: 'System Prompt & Tool Schemas' },
  tool_outputs: { color: '#e8875b', zh: '工具调用与返回', en: 'Tool Calls & Outputs' },
  assistant: { color: '#2fae8e', zh: '助手回复', en: 'Assistant Responses' },
  thinking: { color: '#a774e0', zh: '思考过程', en: 'Thinking / Reasoning' },
  user: { color: '#4c8df6', zh: '用户输入', en: 'User Messages' },
  system_msg: { color: '#d9a52b', zh: '系统通知与注入', en: 'System Notices' },
};

const TD_KIND_META = {
  builtin_tool: { color: '#4c8df6', zh: '内置工具', en: 'Built-in' },
  skill: { color: '#a774e0', zh: '技能定义', en: 'Skill' },
  rule: { color: '#2fae8e', zh: '常驻规则', en: 'Rule' },
  mcp: { color: '#e8875b', zh: 'MCP 服务', en: 'MCP' },
};

function tdItemTip(it, totalDefs) {
  const km = TD_KIND_META[it.kind] || { zh: it.kind, en: it.kind };
  const lines = [
    `${it.name} · ${isEn() ? km.en : km.zh} (${it.group})`,
    L(
      `定义占用 ~${fmtInt(it.tokens)} tok（占全部定义 ${fmtPct(it.shareOfDefsPercent)}% · 占当前上下文 ${fmtPct(it.shareOfContextPercent)}%）`,
      `~${fmtInt(it.tokens)} tok (${fmtPct(it.shareOfDefsPercent)}% of defs · ${fmtPct(it.shareOfContextPercent)}% of context)`
    ),
  ];
  if (it.bodyTokens > 0) {
    lines.push(L(`完整 SKILL.md 正文约 ${fmtTok(it.bodyTokens)} tok（按需加载）`, `Full SKILL.md body ~${fmtTok(it.bodyTokens)} tok (loaded on demand)`));
  }
  if (it.usedInSession > 0) {
    lines.push(it.kind === 'skill'
      ? L('本会话已读取加载此技能', 'Loaded in this conversation')
      : L(`本会话已调用 ${fmtInt(it.usedInSession)} 次`, `Called ${fmtInt(it.usedInSession)}x in this conversation`));
  }
  if (it.description) lines.push(it.description);
  if (it.source === 'builtin_ref') lines.push(L('注：内置工具按参数规模参考估算', 'Note: built-in schema weight is a reference estimate'));
  else if (it.source === 'estimated') lines.push(L('注：MCP 工具数按基础估值计算', 'Note: MCP schema weight is estimated'));
  return lines.join('\n');
}

function tdRowHtml(it, maxTok, showContextPct = false) {
  const km = TD_KIND_META[it.kind] || { color: '#8a94a6', zh: it.kind, en: it.kind };
  const kLabel = isEn() ? km.en : km.zh;
  const barPct = maxTok > 0 ? clamp((num(it.tokens) / maxTok) * 100, 0, 100) : 0;
  const usedBadge = it.usedInSession > 0
    ? `<span class="badge exact">${esc(it.kind === 'skill' ? L('已加载', 'Loaded') : `×${fmtInt(it.usedInSession)}`)}</span>`
    : '';
  return `<div class="td-row" data-tip="${esc(tdItemTip(it))}">
    <span class="badge" style="color:${km.color};background:color-mix(in srgb,${km.color} 14%,transparent)">${esc(kLabel)}</span>
    <span class="td-main">
      <span class="td-name mono">${esc(it.name)}</span>
      <span class="td-group">${esc(it.group)}</span>
      ${usedBadge}
    </span>
    <span class="td-val num">${fmtTok(it.tokens)} <span class="muted">(${fmtPct(it.shareOfDefsPercent)}%${showContextPct && it.shareOfContextPercent > 0 ? ` · ctx ${fmtPct(it.shareOfContextPercent)}%` : ''})</span></span>
    <span class="bar"><i style="width:${barPct}%;background:${km.color}"></i></span>
  </div>`;
}

function renderContextChart(history, limit, compactCount) {
  if (!Array.isArray(history) || history.length < 2) {
    return `<div class="empty sm">${esc(L('至少需要 2 次模型调用后才会绘制上下文增长曲线。', 'Context growth chart appears after 2+ model turns.'))}</div>`;
  }
  const W = 320, H = 96;
  const maxTurn = Math.max(...history.map((h) => num(h.totalContextTokens)), 1);
  const yMax = Math.max(maxTurn * 1.12, limit > 0 && maxTurn > limit * 0.45 ? limit * 1.04 : maxTurn * 1.15);
  const n = history.length;
  const xOf = (i) => (n === 1 ? W / 2 : (i / (n - 1)) * W);
  const yOf = (v) => H - clamp((num(v) / yMax) * (H - 8), 0, H - 8) - 3;

  const totPts = history.map((h, i) => `${xOf(i).toFixed(2)},${yOf(h.totalContextTokens).toFixed(2)}`);
  const cachePts = history.map((h, i) => `${xOf(i).toFixed(2)},${yOf(h.cacheReadTokens).toFixed(2)}`);
  const totArea = `0,${H} ${totPts.join(' ')} ${W},${H}`;
  const cacheArea = `0,${H} ${cachePts.join(' ')} ${W},${H}`;

  const limitLine = limit > 0 && limit <= yMax
    ? `<line class="ctx-chart-limit" x1="0" y1="${yOf(limit).toFixed(2)}" x2="${W}" y2="${yOf(limit).toFixed(2)}" vector-effect="non-scaling-stroke"></line>`
    : '';
  const compLines = history
    .map((h, i) => (h.compacted ? `<line class="ctx-chart-compact" x1="${xOf(i).toFixed(2)}" y1="0" x2="${xOf(i).toFixed(2)}" y2="${H}" vector-effect="non-scaling-stroke"></line>` : ''))
    .join('');

  const stepW = W / n;
  const hitRects = history.map((h, i) => {
    const tip = [
      `Turn #${h.turn} · ${h.modelLabel || h.model}`,
      L(`上下文 ${fmtTok(h.totalContextTokens)} tok（Prompt ${fmtTok(h.promptTokens)} + Output ${fmtTok(h.outputTokens)}）`, `Context ${fmtTok(h.totalContextTokens)} tok (Prompt ${fmtTok(h.promptTokens)} + Output ${fmtTok(h.outputTokens)})`),
      L(`Cache 命中 ${fmtPct(h.cacheHitPercent)}% (${fmtTok(h.cacheReadTokens)}) · 本步 ${fmtUsd(h.stepCostUsd)}`, `Cache hit ${fmtPct(h.cacheHitPercent)}% (${fmtTok(h.cacheReadTokens)}) · ${fmtUsd(h.stepCostUsd)}`),
      h.compacted ? L('⚡ 检测到上下文压缩 (Compaction)', '⚡ Context compaction detected') : '',
    ].filter(Boolean).join('\n');
    return `<rect x="${(i * stepW).toFixed(2)}" y="0" width="${stepW.toFixed(2)}" height="${H}" fill="transparent" data-tip="${esc(tip)}"></rect>`;
  }).join('');

  return `<svg class="ctx-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(L('上下文增长趋势', 'Context window growth'))}">
      <line class="ctx-chart-grid" x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}" vector-effect="non-scaling-stroke"></line>
      <line class="ctx-chart-grid" x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" vector-effect="non-scaling-stroke" stroke-dasharray="2 3"></line>
      ${limitLine}
      ${compLines}
      <polygon class="ctx-chart-area" points="${totArea}"></polygon>
      <polygon class="ctx-chart-cache" points="${cacheArea}"></polygon>
      <polyline class="ctx-chart-line" points="${totPts.join(' ')}" vector-effect="non-scaling-stroke"></polyline>
      ${hitRects}
    </svg>
    <div class="timeline-axis num">
      <span>Turn #1 (${esc(fmtClock(history[0].timestamp))})</span>
      <span>${compactCount ? esc(L(`${compactCount} 次压缩`, `${compactCount} compact${compactCount > 1 ? 's' : ''}`)) : esc(L(`峰值 ${fmtTok(maxTurn)}`, `Peak ${fmtTok(maxTurn)}`))}</span>
      <span>Turn #${history.length} (${esc(fmtClock(history[history.length - 1].timestamp))})</span>
    </div>`;
}

function renderContext() {
  const panel = $('panel-context');
  if (!panel) return;
  const ctx = state.context;
  if (!ctx && state.contextErr) {
    panel.innerHTML = `<div class="card"><div class="empty sm">
      <div class="empty-icon" style="color:var(--c-error)">${icon('i-alert')}</div>
      <h3>${esc(L('无法加载当前会话上下文', 'Failed to load conversation context'))}</h3>
      <p>${esc(state.contextErr)}</p>
      <p style="margin-top:10px"><button type="button" class="ghost-btn" data-act="retry" style="background:var(--c-fill)">${esc(L('重试', 'Retry'))}</button></p>
    </div></div>`;
    return;
  }
  if (!ctx) {
    panel.innerHTML = `<div class="card">
      <span class="skel skel-line" style="width:42%;height:14px"></span>
      <span class="skel skel-line" style="width:100%;height:12px;margin-top:14px;border-radius:999px"></span>
      <span class="skel skel-line" style="width:70%;margin-top:12px"></span>
    </div>`;
    return;
  }

  if (!ctx.available) {
    const isNoConv = ctx.reason === 'no_conversation';
    panel.innerHTML = `<div class="card"><div class="empty">
      <div class="empty-icon">${icon('i-gauge')}</div>
      <h3>${esc(isNoConv ? L('未检测到当前会话 ID', 'No active conversation detected') : L('当前会话暂无上下文记录', 'No transcript found for this conversation'))}</h3>
      <p>${esc(isNoConv
        ? L('「上下文窗口」标签页仅统计当前所在会话。请在 Antigravity 对话中打开本面板，或在独立浏览器 URL 后附加 ?conversationId=<会话ID>。', 'The Context Window tab strictly tracks the current conversation. Open this pane inside a conversation or pass ?conversationId=<id>.')
        : L(`未找到会话 ${ctx.conversationId || ''} 的 transcript.jsonl。发送首条消息后这里会实时显示上下文窗口占用。`, `No transcript.jsonl found for ${ctx.conversationId || ''}. It will appear after the first turn.`))}</p>
    </div></div>`;
    return;
  }

  const sig = JSON.stringify([
    state.settings.language,
    ctx.conversationId,
    ctx.current?.usedTokens,
    ctx.current?.model,
    ctx.sessionTotals?.steps,
    ctx.toolDefinitions?.totalTokens,
    ctx.toolDefinitions?.counts?.total,
  ]);
  if (sig === state.lastContextSig && panel.firstElementChild) return;
  state.lastContextSig = sig;

  const cur = ctx.current || {};
  const tot = ctx.sessionTotals || {};
  const limit = num(cur.contextWindow) || 200_000;
  const used = num(cur.usedTokens);
  const rem = num(cur.remainingTokens);
  const usedPct = clamp(num(cur.usedPercent), 0, 100);
  const status = cur.status || (usedPct >= 80 ? 'high' : usedPct >= 60 ? 'warn' : 'ok');

  const cachePctBar = limit > 0 ? clamp((num(cur.cacheReadTokens) / limit) * 100, 0, 100) : 0;
  const freshPctBar = limit > 0 ? clamp((num(cur.freshInputTokens) / limit) * 100, 0, Math.max(0, 100 - cachePctBar)) : 0;
  const outPctBar = limit > 0 ? clamp((num(cur.outputTokens) / limit) * 100, 0, Math.max(0, 100 - cachePctBar - freshPctBar)) : 0;

  const comp = Array.isArray(ctx.composition) ? ctx.composition : [];
  const compSum = comp.reduce((a, c) => a + num(c.tokens), 0) || used || 1;
  const compBar = comp.map((c) => {
    const meta = CTX_CAT_META[c.key] || { color: '#8a94a6', zh: c.key, en: c.key };
    const lbl = isEn() ? meta.en : meta.zh;
    return `<span style="flex:${Math.max(0.01, c.tokens)} 1 0;background:${meta.color}" data-tip="${esc(`${lbl}\n${fmtTok(c.tokens)} tok · ${fmtPct(c.percent)}%`)}"></span>`;
  }).join('');

  const td = ctx.toolDefinitions || null;
  const tdItems = Array.isArray(td?.items) ? td.items : [];
  const tdTop = tdItems.slice(0, 8);
  const tdMax = tdTop.length ? Math.max(...tdTop.map((x) => num(x.tokens)), 1) : 1;
  const tdBar = (td?.byKind || []).map((k) => {
    const km = TD_KIND_META[k.kind] || { color: '#8a94a6', zh: k.kind, en: k.kind };
    const lbl = isEn() ? km.en : km.zh;
    return `<span style="flex:${Math.max(0.01, k.tokens)} 1 0;background:${km.color}" data-tip="${esc(`${lbl} (${k.count})\n${fmtTok(k.tokens)} tok · ${fmtPct(k.percent)}%`)}"></span>`;
  }).join('');
  const tdGroupPills = (td?.byGroup || []).slice(0, 4).map((g) => {
    const km = TD_KIND_META[g.kind] || { color: '#8a94a6' };
    return `<span class="badge"><span class="swatch round" style="background:${km.color}"></span>${esc(g.group)} · ${fmtTok(g.tokens)} (${fmtPct(g.percent, 0)}%)</span>`;
  }).join('');
  const adviceHtml = usedPct >= 75
    ? `<div class="ctx-advice${status === 'high' ? ' high' : ''}">
        ${icon('i-alert', 'sm')}
        <span>${esc(usedPct >= 85
          ? L('当前上下文已接近上限，建议立即使用 /compact 压缩或新开会话，避免触发截断与推理质量下降。', 'Context window is nearly full — consider running /compact or starting a fresh thread soon.')
          : L('上下文已超过 75%，后续回合 Cache 成本与延迟会上升，可适时使用 /compact 释放空间。', 'Context is above 75% — running /compact soon will free headroom and keep latency low.'))}</span>
      </div>`
    : '';

  const span = fmtSpan(tot.startedAt, tot.lastActiveAt);

  panel.innerHTML = `
    <section class="card">
      <div class="ctx-hero-top">
        <div class="hero-title">
          <h2><span class="txt" title="${esc(ctx.title || ctx.conversationId)}">${esc(ctx.title || L('当前会话', 'Current Conversation'))}</span>
            <span class="badge active">${esc(L('当前会话', 'Current Session'))}</span>
            ${srcBadge(cur.tokenSource || 'exact')}
          </h2>
          <div class="hero-meta num">
            <span class="badge model" style="box-shadow:inset 0 0 0 1px color-mix(in srgb, ${familyColor(cur.modelFamily)} 40%, transparent)">${esc(cur.modelLabel || cur.model)}</span>
            <span>${esc(L('上限', 'Limit'))} ${fmtTok(limit)}</span>
            <span>${fmtInt(tot.plannerSteps)} ${esc(L('次调用', 'turns'))}</span>
            ${tot.compactionCount ? `<span class="badge">${fmtInt(tot.compactionCount)} ${esc(L('次压缩', 'compacted'))}</span>` : ''}
            ${span ? `<span>${esc(L('历时', 'Span'))} ${esc(span)}</span>` : ''}
          </div>
        </div>
        <div class="ctx-pct-wrap">
          <span class="ctx-pct num ${status}">${fmtPct(usedPct)}%</span>
          <span class="ctx-ratio num">${fmtTok(used)} / ${fmtTok(limit)}</span>
        </div>
      </div>

      <div class="ctx-meter-wrap" data-tip="${esc(L(`当前活跃上下文窗口\n已用 ${fmtInt(used)} / ${fmtInt(limit)} tok (${fmtPct(usedPct)}%)\n剩余 ${fmtInt(rem)} tok`, `Active context window\nUsed ${fmtInt(used)} / ${fmtInt(limit)} tok (${fmtPct(usedPct)}%)\nRemaining ${fmtInt(rem)} tok`))}">
        <div class="ctx-meter">
          ${cachePctBar > 0 ? `<span class="seg-cache" style="width:${cachePctBar}%"></span>` : ''}
          ${freshPctBar > 0 ? `<span class="seg-fresh" style="width:${freshPctBar}%"></span>` : ''}
          ${outPctBar > 0 ? `<span class="seg-out" style="width:${outPctBar}%"></span>` : ''}
        </div>
        <span class="ctx-meter-tick" style="left:60%" title="60%"></span>
        <span class="ctx-meter-tick" style="left:80%" title="80%"></span>
      </div>

      <div class="ctx-meter-legend num">
        <span><i class="swatch" style="background:var(--t-cache)"></i>Cache Read <b>${fmtTok(cur.cacheReadTokens)}</b></span>
        <span><i class="swatch" style="background:var(--t-input)"></i>Fresh Input <b>${fmtTok(cur.freshInputTokens)}</b></span>
        <span><i class="swatch" style="background:var(--t-output)"></i>Output <b>${fmtTok(cur.outputTokens)}</b></span>
        <span class="spacer"></span>
        <span>${esc(L('剩余可用', 'Headroom'))} <b>${fmtTok(rem)}</b></span>
      </div>

      <div class="ctx-kpis num">
        <div class="ctx-kpi">
          <span class="k">${esc(L('最近 Prompt', 'Latest Prompt'))}</span>
          <span class="v">${fmtTok(cur.promptTokens)}</span>
          <span class="s">${esc(L('Cache + Fresh Input', 'Cache + Fresh Input'))}</span>
        </div>
        <div class="ctx-kpi">
          <span class="k">${esc(L('剩余空间', 'Remaining'))}</span>
          <span class="v">${fmtTok(rem)}</span>
          <span class="s">${fmtPct(Math.max(0, 100 - usedPct))}% ${esc(L('空闲', 'free'))}</span>
        </div>
        <div class="ctx-kpi">
          <span class="k">${esc(L('Cache 命中率', 'Cache Hit Rate'))}</span>
          <span class="v">${fmtPct(cur.cacheHitPercent)}%</span>
          <span class="s">${esc(L('累计', 'Session'))} ${fmtPct(cur.sessionCacheHitPercent)}%</span>
        </div>
        <div class="ctx-kpi">
          <span class="k">${esc(L('本会话花费', 'Session Spend'))}</span>
          <span class="v">${fmtUsd(tot.estimatedCostUsd)}</span>
          <span class="s">${fmtTok(tot.totalTokens)} tok</span>
        </div>
      </div>
      ${adviceHtml}
    </section>

    <div class="ctx-grid">
      <section class="card">
        <div class="section-head">
          <h3 class="section-title">${esc(L('上下文构成拆解', 'Context Composition'))}</h3>
          <span class="spacer"></span>
          <span class="section-note num">${fmtTok(compSum)} tok</span>
        </div>
        <div class="stackbar">${compBar}</div>
        <div class="ctx-cat-list">
          ${comp.map((c) => {
            const meta = CTX_CAT_META[c.key] || { color: '#8a94a6', zh: c.key, en: c.key };
            const lbl = isEn() ? meta.en : meta.zh;
            return `<div class="ctx-cat-row">
              <span class="swatch round" style="background:${meta.color}"></span>
              <span class="cn">${esc(lbl)}</span>
              <span class="cv num">${fmtTok(c.tokens)}</span>
              <span class="cp num">${fmtPct(c.percent)}%</span>
              <span class="bar"><i style="width:${clamp(c.percent, 0, 100)}%;background:${meta.color}"></i></span>
            </div>`;
          }).join('') || `<div class="empty sm">${esc(L('暂无上下文构成数据', 'No composition data'))}</div>`}
        </div>
        <div class="metric-hint">${esc(L('说明：系统提示词、工具 Schema 与 Rules/Skills 体积由“精确 Prompt 总量 − 可见对话记录估算”推算得出。', 'System prompt, tool schemas, and rules/skills are inferred by subtracting visible transcript estimates from exact prompt tokens.'))}</div>
      </section>

      <section class="card">
        <div class="section-head">
          <h3 class="section-title">${esc(L('上下文增长趋势', 'Context Growth'))}</h3>
          <span class="spacer"></span>
          <span class="section-note num">${esc(L('蓝线：总上下文 · 灰底：Cache', 'Line: total · Shaded: cache'))}</span>
        </div>
        ${renderContextChart(ctx.history || [], limit, tot.compactionCount || 0)}
      </section>
    </div>

    <section class="card">
      <div class="section-head">
        <h3 class="section-title">${esc(L('工具定义占用', 'Tool Definitions'))} <span class="count num">${fmtInt(td?.counts?.total || tdItems.length)}</span></h3>
        <span class="spacer"></span>
        <span class="section-note num">${td ? esc(L(`${fmtTok(td.totalTokens)} tok · 占上下文 ${fmtPct(td.shareOfContextPercent)}%`, `${fmtTok(td.totalTokens)} tok · ${fmtPct(td.shareOfContextPercent)}% of ctx`)) : ''}</span>
        ${tdItems.length ? `<button type="button" class="ghost-btn" data-act="open-tool-defs" style="height:24px;padding:0 8px;background:var(--c-fill);color:var(--c-fg)" data-testid="cost-td-view-all">${esc(L('查看全部', 'View All'))}</button>` : ''}
      </div>
      ${tdBar ? `<div class="stackbar">${tdBar}</div>` : ''}
      ${tdGroupPills ? `<div class="td-summary-pills num">${tdGroupPills}</div>` : ''}
      <div class="td-list">
        ${tdTop.map((it) => tdRowHtml(it, tdMax, false)).join('') || `<div class="empty sm">${esc(L('暂无工具定义数据', 'No tool definition data'))}</div>`}
      </div>
      ${tdItems.length > 8 ? `<div class="td-foot-more"><button type="button" class="ghost-btn" data-act="open-tool-defs" style="background:var(--c-fill);color:var(--c-fg)">${esc(L(`查看全部 ${tdItems.length} 项工具定义 →`, `View all ${tdItems.length} definitions →`))}</button></div>` : ''}
    </section>

    <div class="ctx-sess-foot num">
      <span>conversationId: <code class="mono">${esc(ctx.conversationId)}</code></span>
      <span>${esc(L(`共 ${fmtInt(tot.steps)} 步 · ${fmtInt(tot.userTurns)} 轮对话 · ${fmtInt(tot.toolCalls)} 次工具调用`, `${fmtInt(tot.steps)} steps · ${fmtInt(tot.userTurns)} user turns · ${fmtInt(tot.toolCalls)} tool calls`))}</span>
      ${tot.lastActiveAt ? `<span>${esc(L('最近更新', 'Updated'))} ${esc(fmtAgo(tot.lastActiveAt))}</span>` : ''}
    </div>
  `;
}

function renderEmpty(noSwarmInConv = false) {
  if (noSwarmInConv) {
    $('empty').innerHTML = `<div class="empty-text-only">${esc(L('当前会话未运行过 Swarm', 'This conversation has not run a Swarm'))}</div>`;
    return;
  }
  $('empty').innerHTML = `<div class="empty">
    <div class="empty-icon">${icon('i-hive')}</div>
    <h3>${esc(L('还没有发现任何 Swarm', 'No Swarms discovered yet'))}</h3>
    <p>${esc(L('启动一个原生 Swarm（或使用子代理）后，这里会实时显示每个 Swarm 与 Worker 的花费、Token 与步数占比。', 'Launch a Swarm or subagent to inspect per-Swarm and per-Worker cost, token, and step shares here.'))}</p>
    <p style="margin-top:8px" class="faint">${esc(L(`每 ${Math.round(effectiveIntervalMs() / 1000)}s 自动重新扫描`, `Auto-scanning every ${Math.round(effectiveIntervalMs() / 1000)}s`))}</p>
  </div>`;
}

/* General Cost Tab ------------------------------------------------------ */
function renderGeneralTab() {
  renderGeneralKpis();
  renderQuotaHistory();
  const g = state.general;
  if (!g) {
    $('gen-detail').innerHTML = state.generalErr
      ? `<div class="empty sm">${esc(L('无法加载常规花费：', 'Failed to load general spend: '))}${esc(state.generalErr)}</div>`
      : `<span class="skel skel-line" style="width:45%"></span><span class="skel skel-line" style="width:90%;margin-top:10px"></span>`;
    $('gen-sessions').innerHTML = `<span class="skel skel-line" style="width:60%"></span>`;
    $('gen-timeline').classList.add('hidden');
    return;
  }
  renderGeneralDetail();
  renderGeneralSessions();
  renderGeneralTimeline();
  const t = g.totals || {};
  const det = g.detail;
  $('subtitle').textContent = L(
    `${fmtInt(t.sessionCount)} 个会话 · 合计 ${fmtUsd(t.estimatedCostUsd)}${det ? ' · 当前 ' + det.title : ''}`,
    `${fmtInt(t.sessionCount)} sessions · Total ${fmtUsd(t.estimatedCostUsd)}${det ? ' · ' + det.title : ''}`
  );
}

function renderGeneralKpis() {
  const g = state.general;
  const kpisEl = $('kpis');
  if (!kpisEl) return;
  if (!g) {
    kpisEl.innerHTML = `<span class="skel skel-card"></span><span class="skel skel-card"></span><span class="skel skel-card"></span><span class="skel skel-card"></span>`;
    return;
  }
  const t = g.totals || {};
  const cur = g.currentSession;
  const cp = cur ? tokenParts(cur) : null;
  const p = tokenParts(t);
  const curHit = cur ? cacheHitPctOf(cur) : null;
  const totHit = cacheHitPctOf(t);
  const gemPool = (state.overview?.quotas?.pools || []).find((x) => x.id === 'gemini');
  const wkB = gemPool?.weekly || (gemPool?.windowKind === 'weekly' ? gemPool : null);
  const h5B = gemPool?.fiveHour || (gemPool?.windowKind === '5h' ? gemPool : null);
  const wkUsed = wkB && Number.isFinite(Number(wkB.usedPercent))
    ? Number(wkB.usedPercent)
    : (g.quotaCalibration?.gemini?.weeklyUsedPct ?? null);
  const wkRem = wkB && Number.isFinite(Number(wkB.remainingPercent))
    ? Number(wkB.remainingPercent)
    : (wkUsed != null ? Math.max(0, 100 - wkUsed) : null);
  const h5Used = h5B && Number.isFinite(Number(h5B.usedPercent)) ? Number(h5B.usedPercent) : null;
  const wkTone = wkRem == null ? '' : wkRem <= 15 ? ' bad' : wkRem <= 35 ? ' warn' : ' ok';
  const curWkPill = cur
    ? `<span class="kpi-quota-pill num" data-tip="${esc(L(`当前会话估算周额 ${fmtQuota(cur.estimatedWeeklyQuotaPct)} · 约合 5h ${fmtQuota(cur.estimatedFiveHourQuotaPct)}`, `Session est. ${fmtQuota(cur.estimatedWeeklyQuotaPct)} weekly · ~${fmtQuota(cur.estimatedFiveHourQuotaPct)} 5h`))}">${esc(L(`约 ${fmtQuota(cur.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(cur.estimatedWeeklyQuotaPct)} wk`))}</span>`
    : '';
  const totWkPill = wkUsed != null
    ? `<span class="kpi-quota-pill${wkTone} num" data-tip="${esc(L(`官方本周已烧 ${fmtPct(wkUsed)}%（剩余 ${fmtPct(wkRem)}%${h5Used != null ? ` · 5h 已用 ${fmtPct(h5Used)}%` : ''}）\n全部本地会话累计约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额 · 近 7 天 ${fmtUsd(t.weeklyCostUsd)}`, `Official weekly used ${fmtPct(wkUsed)}% (${fmtPct(wkRem)}% left${h5Used != null ? ` · 5h ${fmtPct(h5Used)}%` : ''})\nAll local sessions ~${fmtQuota(t.estimatedWeeklyQuotaPct)} wk · 7d ${fmtUsd(t.weeklyCostUsd)}`))}">${esc(L(`本周已烧 ${fmtPct(wkUsed)}%`, `Wk used ${fmtPct(wkUsed)}%`))}</span>`
    : `<span class="kpi-quota-pill num">${esc(L(`约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(t.estimatedWeeklyQuotaPct)} wk`))}</span>`;
  kpisEl.innerHTML = `
    <div class="kpi accent" data-tip="${esc(cur ? `${cur.title || cur.id}\n${fmtUsd(cur.estimatedCostUsd)} (${fmtPct(cur.costSharePercent)}%) · ${L(`约 ${fmtQuota(cur.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(cur.estimatedWeeklyQuotaPct)} wk`)}\n${fmtTok(cur.totalTokens)} tok${curHit !== null ? ` · ${L('缓存命中', 'Cache')} ${fmtPct(curHit)}%` : ''}` : L('未检测到当前会话', 'No active session'))}">
      <span class="kpi-label">${esc(L('当前会话花费 · 周额', 'Session Spend & Wk'))}</span>
      <div class="kpi-value-row"><span class="kpi-value num">${cur ? fmtUsd(cur.estimatedCostUsd) : '—'}</span>${curWkPill}</div>
      <span class="kpi-sub num">${cur ? esc(L(`5h ${fmtQuota(cur.estimatedFiveHourQuotaPct)} · 占总 ${fmtPct(cur.quotaSharePercent)}% · ${fmtInt(cur.plannerSteps ?? cur.steps)} 调用`, `5h ${fmtQuota(cur.estimatedFiveHourQuotaPct)} · ${fmtPct(cur.quotaSharePercent)}% share · ${fmtInt(cur.plannerSteps ?? cur.steps)} calls`)) : esc(L('无当前会话上下文', 'No active session'))}</span>
    </div>
    <div class="kpi" data-tip="${esc(L('全部本地会话（常规对话 + Swarm）估算总花费与官方本周已用额度', 'Total spend across all local chats/Swarms and official weekly quota burn'))}">
      <span class="kpi-label">${esc(L('总花费 · 本周已烧', 'Total Spend & Weekly'))} ${srcBadge(t.tokenSource || 'exact')}</span>
      <div class="kpi-value-row"><span class="kpi-value num">${fmtUsd(t.estimatedCostUsd)}</span>${totWkPill}</div>
      <span class="kpi-sub num">${esc(L(`近 7 天 ${fmtUsd(t.weeklyCostUsd)}${wkRem != null ? ` · 周剩 ${fmtPct(wkRem)}%` : ''} · ${fmtInt(t.sessionCount)} 会话`, `7d ${fmtUsd(t.weeklyCostUsd)}${wkRem != null ? ` · ${fmtPct(wkRem)}% left` : ''} · ${fmtInt(t.sessionCount)} chats`))}</span>
    </div>
    <div class="kpi" data-tip="${esc(cur && cp ? `${L('当前会话 Token 构成', 'Current Session Tokens')}\nInput ${fmtTok(cp.input)} · Cache ${fmtTok(cp.cache)}\nThinking ${fmtTok(cp.think)} · Output ${fmtTok(cp.out)}${curHit !== null ? `\n${L('缓存命中率', 'Cache Hit')} ${fmtPct(curHit)}%` : ''}` : L('未检测到当前会话', 'No active session'))}">
      <span class="kpi-label">${esc(L('当前会话 Token', 'Current Session Tokens'))}</span>
      <span class="kpi-value num">${cur ? fmtTok(cur.totalTokens) : '—'}</span>
      <span class="kpi-sub" style="display:flex;align-items:center;gap:6px">${cur ? `${splitBar(cur).replace('class="split"', 'class="split" style="flex:1;min-width:26px"')}${cacheHitSpan(cur)}<span class="num">${esc(L('输出', 'Out'))} ${fmtTok(cur.outputTokens)}</span>` : `<span class="faint">${esc(L('无当前会话上下文', 'No active session'))}</span>`}</span>
    </div>
    <div class="kpi" data-tip="${esc(`${L('全部 Token 构成', 'Total Token Breakdown')}\nInput ${fmtTok(p.input)} · Cache ${fmtTok(p.cache)}\nThinking ${fmtTok(p.think)} · Output ${fmtTok(p.out)}${totHit !== null ? `\n${L('缓存命中率', 'Cache Hit')} ${fmtPct(totHit)}%` : ''}`)}">
      <span class="kpi-label">${esc(L('总 Token', 'Total Tokens'))}</span>
      <span class="kpi-value num">${fmtTok(t.totalTokens)}</span>
      <span class="kpi-sub" style="display:flex;align-items:center;gap:6px">${splitBar(t).replace('class="split"', 'class="split" style="flex:1;min-width:26px"')}${cacheHitSpan(t)}<span class="num">${esc(L('输出', 'Out'))} ${fmtTok(t.outputTokens)}</span></span>
    </div>`;
}

function renderGeneralDetail() {
  const box = $('gen-detail');
  const g = state.general;
  if (!box || !g) return;
  const det = g.detail;
  if (!det) {
    box.innerHTML = `<div class="empty sm">${esc(L('暂无会话花费明细', 'No session cost details'))}</div>`;
    return;
  }
  const m = state.genMetric;
  const t = det.totals || {};
  const kindBadge = det.kind === 'all'
    ? `<span class="badge active">${esc(L('全部汇总', 'All Sessions'))}</span>`
    : det.isSwarm
      ? `<span class="badge exact">Swarm</span>`
      : `<span class="badge regular">${esc(L('常规会话', 'Regular'))}</span>`;
  const curBadge = det.isActiveConversation ? `<span class="badge active">${esc(L('当前会话', 'Current'))}</span>` : '';
  const span = fmtSpan(det.startedAt, det.lastActiveAt);

  const curId = g.currentSession?.id || '';
  const scopeBtns = curId
    ? `<div class="segmented" role="group" aria-label="${esc(L('统计范围', 'Scope'))}">
        <button type="button" data-gen-select="${esc(curId)}" aria-pressed="${det.id === curId}">${esc(L('当前会话', 'Current'))}</button>
        <button type="button" data-gen-select="__all__" aria-pressed="${det.id === '__all__'}">${esc(L('全部汇总', 'All'))}</button>
      </div>`
    : '';
  const metricSeg = `<div class="segmented" role="group" aria-label="${esc(L('占比指标', 'Metric'))}">
      ${[['quota', L('额度 %', 'Quota %')], ['cost', L('费用 $', 'Cost $')], ['tokens', 'Token'], ['steps', L('调用', 'Calls')]].map(([k, l]) =>
        `<button type="button" data-gen-metric="${k}" aria-pressed="${m === k}">${esc(l)}</button>`
      ).join('')}
    </div>`;

  const models = [...(det.models || [])];
  const rows = models.map((x) => {
    if (m === 'steps') {
      const tot = models.reduce((a, y) => a + num(y.plannerSteps), 0);
      return { x, v: num(x.plannerSteps), pct: tot ? (num(x.plannerSteps) / tot) * 100 : 0 };
    }
    return { x, ...metricOf(x, m, models) };
  }).sort((a, b) => b.v - a.v);
  const mColors = modelColors(rows.map((r) => r.x));
  const p = tokenParts(t);
  const tokLegend = [['--t-input', 'Input', p.input], ['--t-cache', 'Cache', p.cache], ['--t-think', 'Thinking', p.think], ['--t-output', 'Output', p.out]]
    .map(([c, l, v]) => `<span><span class="swatch" style="background:var(${c})"></span>${l} <b class="num">${fmtTok(v)}</b> <span class="faint num">${p.total ? fmtPct((v / p.total) * 100) : 0}%</span></span>`).join('');

  const sessionCountLabel = det.kind === 'all' ? L('会话', 'sessions') : L('Worker', 'workers');
  const gemRate = g.quotaCalibration?.gemini?.weightUsdPerWeeklyPct;
  const alphaVal = g.quotaCalibration?.alpha ?? state.pricing?.quotaFormula?.alpha ?? 0.1;
  const quotaScopeHint = m === 'quota'
    ? `<div class="metric-hint" style="margin:0 0 10px">${esc(L(`周额度估算按 α=${alphaVal} 权重公式校准${gemRate ? `（当前 Gemini 1% 周额 ≈ $${gemRate.toFixed(2)} 权值）` : ''}；当前累计约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额（约合 ${fmtQuota(t.estimatedFiveHourQuotaPct)} 5h 额度）。`, `Weekly quota burn calibrated at α=${alphaVal}${gemRate ? ` (Gemini 1% wk ≈ $${gemRate.toFixed(2)} weight)` : ''}; total ~${fmtQuota(t.estimatedWeeklyQuotaPct)} weekly (~${fmtQuota(t.estimatedFiveHourQuotaPct)} 5h).`))}</div>`
    : '';
  box.innerHTML = `
    <div class="gen-detail-head">
      <div class="gen-detail-title">
        <h2><span class="txt" title="${esc(det.title || det.id)}">${esc(det.id === '__all__' ? L('全部会话汇总', 'All Sessions Summary') : (det.title || det.id))}</span>
          ${kindBadge}
          ${det.tokenSource ? srcBadge(det.tokenSource) : ''}
          ${curBadge}
        </h2>
        <div class="hero-meta num">
          <span>${fmtUsd(t.estimatedCostUsd)}</span>
          <span title="${esc(L(`估算周额 ${fmtQuota(t.estimatedWeeklyQuotaPct)} · 约合 5h ${fmtQuota(t.estimatedFiveHourQuotaPct)}`, `Est. ${fmtQuota(t.estimatedWeeklyQuotaPct)} weekly · ~${fmtQuota(t.estimatedFiveHourQuotaPct)} 5h`))}">${esc(L(`约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(t.estimatedWeeklyQuotaPct)} wk`))}</span>
          <span>${fmtTok(t.totalTokens)} tok</span>
          ${cacheHitSpan(t, { prefix: 'long' })}
          <span>${fmtInt(t.plannerSteps ?? t.steps)} ${esc(L('次调用', 'calls'))}</span>
          <span>${fmtInt(t.toolCalls)} ${esc(L('工具', 'tools'))}</span>
          ${span ? `<span>${esc(L('历时', 'Span'))} ${esc(span)}</span>` : ''}
          ${det.lastActiveAt ? `<span>${esc(L('活跃于', 'Active'))} ${esc(fmtAgo(det.lastActiveAt))}</span>` : ''}
        </div>
      </div>
      ${scopeBtns}
    </div>
    <div class="gen-scope-row">
      ${metricSeg}
      <span class="section-note num">${esc(L(`共 ${rows.length} 个模型`, `${rows.length} models`))}</span>
    </div>
    ${quotaScopeHint}
    ${rows.length ? `<div class="stackbar" style="margin-bottom:12px">${rows.filter((r) => r.v > 0).map((r) => `<span style="flex:${Math.max(0.01, r.pct)} 1 0;background:${mColors.get(r.x.model) || familyColor(r.x.modelFamily)}" data-tip="${esc(`${r.x.modelLabel || r.x.model}\n${m === 'steps' ? fmtInt(r.v) + L(' 次调用', ' calls') : m === 'quota' ? L(`${fmtQuota(r.v)} 周额 · 约 ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h额`, `${fmtQuota(r.v)} wk · ~${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h`) : fmtMetric(m, r.v)} · ${fmtPct(r.pct)}%`)}"></span>`).join('')}</div>` : ''}
    <div class="models">
      ${rows.map((r) => {
        const mHit = cacheHitPctOf(r.x);
        const mTip = `${r.x.model}\n${fmtUsd(r.x.estimatedCostUsd)} (${fmtPct(r.x.costSharePercent)}%) · ${L(`约 ${fmtQuota(r.x.estimatedWeeklyQuotaPct)} 周额 / ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h额`, `~${fmtQuota(r.x.estimatedWeeklyQuotaPct)} wk / ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h`)} (${fmtPct(r.x.quotaSharePercent)}%)\n${fmtTok(r.x.totalTokens)} tok (${fmtPct(r.x.tokenSharePercent)}%)${mHit !== null ? ` · ${L('缓存命中', 'Cache')} ${fmtPct(mHit)}%` : ''} · ${fmtInt(r.x.plannerSteps)} ${L('次模型调用', 'LLM calls')}`;
        return `<div class="model-row" data-tip="${esc(mTip)}">
        <span class="swatch round" style="background:${mColors.get(r.x.model) || familyColor(r.x.modelFamily)}"></span>
        <span class="mn">${esc(r.x.modelLabel || r.x.model)}</span>
        <span class="mp num">${fmtPct(r.pct)}%</span>
        <span class="bar"><i style="width:${clamp(r.pct, 0, 100)}%;background:${mColors.get(r.x.model) || familyColor(r.x.modelFamily)}"></i></span>
        <span class="ms num"><span>${m === 'quota' ? `${esc(L(`约 ${fmtQuota(r.x.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(r.x.estimatedWeeklyQuotaPct)} wk`))} (${fmtPct(r.x.quotaSharePercent)}%)` : `${fmtUsd(r.x.estimatedCostUsd)} (${fmtPct(r.x.costSharePercent)}%)`}</span><span>${m === 'quota' ? `${esc(L(`5h ${fmtQuota(r.x.estimatedFiveHourQuotaPct)}`, `5h ${fmtQuota(r.x.estimatedFiveHourQuotaPct)}`))} · ${fmtUsd(r.x.estimatedCostUsd)}` : `${fmtTok(r.x.totalTokens)} tok (${fmtPct(r.x.tokenSharePercent)}%)`}</span>${cacheHitSpan(r.x)}${r.x.workerCount > 1 || det.kind === 'all' ? `<span>${fmtInt(r.x.workerCount)} ${esc(sessionCountLabel)}</span>` : ''}<span>${fmtInt(r.x.plannerSteps)} ${esc(L('调用', 'calls'))}</span></span>
      </div>`;
      }).join('') || `<div class="empty sm">${esc(L('暂无模型数据', 'No model data'))}</div>`}
    </div>
    <div class="section-head" style="margin:14px 0 6px"><h3 class="section-title">${esc(L('Token 构成', 'Token Composition'))}</h3><span class="spacer"></span>${cacheHitSpan(t, { prefix: 'long' })}<span class="section-note num">${fmtTok(t.totalTokens)} tok</span></div>
    ${splitBar(t).replace('class="split"', 'class="split" style="height:8px"')}
    <div class="tok-legend">${tokLegend}</div>`;
}

function genSessionCardRow(s, color, m, inDrawer = false) {
  const sel = s.id === (state.general?.selectedSessionId || state.genSessionId);
  const st = s.status === 'active' ? 'working' : s.status === 'idle' ? 'waiting' : 'stopped';
  const v = metricValue(s, m);
  const pct = m === 'cost' ? num(s.costSharePercent) : m === 'quota' ? num(s.quotaSharePercent) : num(s.tokenSharePercent);
  const secVal = m === 'cost'
    ? `${fmtTok(s.totalTokens)} tok`
    : m === 'quota'
      ? `${fmtUsd(s.estimatedCostUsd)} · 5h ${fmtQuota(s.estimatedFiveHourQuotaPct)}`
      : fmtUsd(s.estimatedCostUsd);
  const attr = inDrawer ? `data-gen-drawer-select="${esc(s.id)}"` : `data-gen-select="${esc(s.id)}"`;
  return `<button type="button" class="sess-row" role="option" aria-selected="${sel}" ${attr}>
    <div class="sess-top">
      <span class="status-dot ${st}" title="${esc(swarmStatusLabel(s.status))}"></span>
      <span class="sess-title" title="${esc(s.title || s.id)}">${esc(s.title || s.id)}</span>
      ${s.isActiveConversation ? `<span class="badge active">${esc(L('当前会话', 'Current'))}</span>` : ''}
      ${s.isSwarm ? `<span class="badge exact">Swarm</span>` : `<span class="badge regular">${esc(L('常规', 'Chat'))}</span>`}
      <span class="sess-val num"><b>${fmtMetric(m, v)}</b> <span class="faint">${fmtPct(pct)}%</span></span>
    </div>
    <div class="sess-sub num">
      <span class="bar"><i style="width:${clamp(pct, 0, 100)}%;background:${color}"></i></span>
      <span>${secVal}</span>
      ${cacheHitSpan(s)}
      <span>${fmtInt(s.plannerSteps ?? s.steps)} ${esc(L('调用', 'calls'))}</span>
      <span>${esc(fmtAgo(s.lastActiveAt))}</span>
    </div>
  </button>`;
}

function renderGeneralSessions() {
  const box = $('gen-sessions');
  const g = state.general;
  if (!box || !g) return;
  const all = g.sessions || [];
  const filtered = all.filter((s) =>
    state.genFilter === 'all' || (state.genFilter === 'swarm' ? s.isSwarm : !s.isSwarm)
  );
  const selId = g.selectedSessionId || state.genSessionId;
  const m = state.genMetric === 'steps' ? 'cost' : state.genMetric;
  const visible = filtered.slice(0, SWARM_VISIBLE_MAX);
  if (selId && selId !== '__all__' && !visible.some((s) => s.id === selId)) {
    const selRow = filtered.find((s) => s.id === selId);
    if (selRow && visible.length) visible[visible.length - 1] = selRow;
  }

  const filt = all.some((s) => s.isSwarm) && all.some((s) => !s.isSwarm)
    ? `<div class="segmented" role="group" aria-label="${esc(L('类型筛选', 'Filter sessions'))}">
        ${[['all', L('全部', 'All')], ['regular', L('常规', 'Chat')], ['swarm', 'Swarm']].map(([k, l]) =>
          `<button type="button" data-gen-filter="${k}" aria-pressed="${state.genFilter === k}">${esc(l)}</button>`
        ).join('')}
      </div>`
    : '';
  const moreBtn = filtered.length > SWARM_VISIBLE_MAX
    ? `<button type="button" class="sess-more-btn" data-act="open-gen-sessions" data-testid="cost-gen-sessions-more">${esc(L(`查看更多（共 ${filtered.length} 个会话）`, `View more (${filtered.length} sessions)`))} ${icon('i-chev', 'sm')}</button>`
    : '';

  const rollupVal = m === 'quota'
    ? fmtMetric('quota', g.totals?.estimatedWeeklyQuotaPct)
    : m === 'tokens'
      ? `${fmtTok(g.totals?.totalTokens)} tok`
      : fmtUsd(g.totals?.estimatedCostUsd);

  box.innerHTML = `
    <div class="section-head">
      <h3 class="section-title">${esc(L('切换会话', 'Switch Session'))} <span class="count num">${filtered.length}</span></h3>
      <span class="spacer"></span>
      ${filt}
    </div>
    <div class="sess-list" role="listbox" aria-label="${esc(L('切换会话', 'Switch Session'))}">
      <button type="button" class="sess-row" role="option" aria-selected="${selId === '__all__'}" data-gen-select="__all__">
        <div class="sess-top">
          <span class="sess-title">${esc(L('全部会话汇总', 'All Sessions Rollup'))}</span>
          <span class="badge active">${fmtInt(all.length)}</span>
          <span class="sess-val num"><b>${rollupVal}</b> <span class="faint">100%</span></span>
        </div>
        <div class="sess-sub num">
          <span>${m === 'tokens' ? fmtUsd(g.totals?.estimatedCostUsd) : `${fmtTok(g.totals?.totalTokens)} tok`}</span>
          ${cacheHitSpan(g.totals)}
          <span>${esc(L(`${fmtInt(g.totals?.regularCount)} 常规 · ${fmtInt(g.totals?.swarmCount)} Swarm`, `${fmtInt(g.totals?.regularCount)} regular · ${fmtInt(g.totals?.swarmCount)} Swarm`))}</span>
        </div>
      </button>
      ${visible.map((s, i) => genSessionCardRow(s, PALETTE[i % PALETTE.length], m, false)).join('') || `<div class="empty sm">${esc(L('该分类下没有会话', 'No sessions in this category'))}</div>`}
    </div>
    ${moreBtn}`;
}

function renderGeneralTimeline() {
  renderTimelineBox($('gen-timeline'), state.general?.detail?.timeline || []);
}

/* Leader / Aggregation helpers + KPIs ------------------------------------ */
function isLeaderWorker(w, swarmId) {
  if (!w) return false;
  if (w.role === 'coordinator' || w.name === 'coordinator' || w.name === 'parent') return true;
  return Boolean(swarmId && w.conversationId && w.conversationId.toLowerCase() === String(swarmId).toLowerCase());
}
function metricValue(row, metric) {
  if (!row) return 0;
  if (metric === 'cost') return num(row.estimatedCostUsd);
  if (metric === 'tokens') return num(row.totalTokens);
  if (metric === 'quota') return num(row.estimatedWeeklyQuotaPct);
  return num(row.steps != null ? row.steps : row.plannerSteps);
}
function roundUsdClient(v) {
  return Math.round(Math.max(0, num(v)) * 10000) / 10000;
}
function roundQuotaClient(v) {
  return Math.round(Math.max(0, num(v)) * 100) / 100;
}
function swarmEffectiveSummary(s) {
  if (!s || state.includeLeader || !s.leaderTotals) return s;
  const lt = s.leaderTotals;
  return {
    ...s,
    workerCount: Math.max(0, num(s.workerCount) - num(lt.workerCount)),
    activeWorkerCount: Math.max(0, num(s.activeWorkerCount) - num(lt.activeWorkerCount)),
    killedWorkerCount: Math.max(0, num(s.killedWorkerCount) - num(lt.killedWorkerCount)),
    steps: Math.max(0, num(s.steps) - num(lt.steps)),
    plannerSteps: Math.max(0, num(s.plannerSteps) - num(lt.plannerSteps)),
    toolCalls: Math.max(0, num(s.toolCalls) - num(lt.toolCalls)),
    inputTokens: Math.max(0, num(s.inputTokens) - num(lt.inputTokens)),
    cacheReadTokens: Math.max(0, num(s.cacheReadTokens) - num(lt.cacheReadTokens)),
    thinkingTokens: Math.max(0, num(s.thinkingTokens) - num(lt.thinkingTokens)),
    outputTokens: Math.max(0, num(s.outputTokens) - num(lt.outputTokens)),
    totalTokens: Math.max(0, num(s.totalTokens) - num(lt.totalTokens)),
    estimatedCostUsd: roundUsdClient(num(s.estimatedCostUsd) - num(lt.estimatedCostUsd)),
    quotaWeightUsd: roundUsdClient(num(s.quotaWeightUsd) - num(lt.quotaWeightUsd)),
    estimatedWeeklyQuotaPct: roundQuotaClient(num(s.estimatedWeeklyQuotaPct) - num(lt.estimatedWeeklyQuotaPct)),
    estimatedFiveHourQuotaPct: roundQuotaClient(num(s.estimatedFiveHourQuotaPct) - num(lt.estimatedFiveHourQuotaPct)),
  };
}
function sumWorkersTotals(workers) {
  const tot = {
    workerCount: workers.length,
    activeWorkerCount: 0,
    killedWorkerCount: 0,
    steps: 0,
    plannerSteps: 0,
    toolCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    quotaWeightUsd: 0,
    estimatedWeeklyQuotaPct: 0,
    estimatedFiveHourQuotaPct: 0,
  };
  for (const w of workers) {
    if (w.state === 'working') tot.activeWorkerCount++;
    if (w.state === 'killed') tot.killedWorkerCount++;
    tot.steps += num(w.steps);
    tot.plannerSteps += num(w.plannerSteps);
    tot.toolCalls += num(w.toolCalls);
    tot.inputTokens += num(w.inputTokens);
    tot.cacheReadTokens += num(w.cacheReadTokens);
    tot.thinkingTokens += num(w.thinkingTokens);
    tot.outputTokens += num(w.outputTokens);
    tot.totalTokens += num(w.totalTokens);
    tot.estimatedCostUsd += num(w.estimatedCostUsd);
    tot.quotaWeightUsd += num(w.quotaWeightUsd);
    tot.estimatedWeeklyQuotaPct += num(w.estimatedWeeklyQuotaPct);
    tot.estimatedFiveHourQuotaPct += num(w.estimatedFiveHourQuotaPct);
  }
  tot.estimatedCostUsd = roundUsdClient(tot.estimatedCostUsd);
  tot.quotaWeightUsd = roundUsdClient(tot.quotaWeightUsd);
  tot.estimatedWeeklyQuotaPct = roundQuotaClient(tot.estimatedWeeklyQuotaPct);
  tot.estimatedFiveHourQuotaPct = roundQuotaClient(tot.estimatedFiveHourQuotaPct);
  return tot;
}
function computeDetailView(d) {
  const workers = d?.workers || [];
  const leader = workers.find((w) => isLeaderWorker(w, d?.id)) || null;
  const subWorkers = leader ? workers.filter((w) => w !== leader) : [...workers];
  const fullTotals = d?.totals || sumWorkersTotals(workers);
  const subTotals = leader ? sumWorkersTotals(subWorkers) : fullTotals;
  const activeTotals = state.includeLeader || !leader ? fullTotals : subTotals;
  const chartWorkers = state.includeLeader || !leader
    ? (leader ? [leader, ...subWorkers] : subWorkers)
    : subWorkers;

  let activeModels = d?.models || [];
  if (!state.includeLeader && leader) {
    const mMap = new Map();
    for (const w of subWorkers) {
      for (const mb of w.modelBreakdown || []) {
        if (!mb.model) continue;
        let cur = mMap.get(mb.model);
        if (!cur) {
          cur = {
            model: mb.model,
            modelLabel: mb.modelLabel || mb.model,
            modelFamily: mb.modelFamily || 'other',
            workerSet: new Set(),
            plannerSteps: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            thinkingTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            quotaWeightUsd: 0,
            estimatedWeeklyQuotaPct: 0,
            estimatedFiveHourQuotaPct: 0,
          };
          mMap.set(mb.model, cur);
        }
        cur.workerSet.add(w.name);
        cur.plannerSteps += num(mb.plannerSteps);
        cur.inputTokens += num(mb.inputTokens);
        cur.cacheReadTokens += num(mb.cacheReadTokens);
        cur.thinkingTokens += num(mb.thinkingTokens);
        cur.outputTokens += num(mb.outputTokens);
        cur.totalTokens += num(mb.totalTokens);
        cur.estimatedCostUsd += num(mb.estimatedCostUsd);
        cur.quotaWeightUsd += num(mb.quotaWeightUsd);
        cur.estimatedWeeklyQuotaPct += num(mb.estimatedWeeklyQuotaPct);
        cur.estimatedFiveHourQuotaPct += num(mb.estimatedFiveHourQuotaPct);
      }
    }
    const totCost = subTotals.estimatedCostUsd;
    const totTok = subTotals.totalTokens;
    const totQuota = subTotals.estimatedWeeklyQuotaPct;
    activeModels = [...mMap.values()].map((x) => ({
      model: x.model,
      modelLabel: x.modelLabel,
      modelFamily: x.modelFamily,
      workerCount: x.workerSet.size,
      plannerSteps: x.plannerSteps,
      inputTokens: x.inputTokens,
      cacheReadTokens: x.cacheReadTokens,
      thinkingTokens: x.thinkingTokens,
      outputTokens: x.outputTokens,
      totalTokens: x.totalTokens,
      estimatedCostUsd: roundUsdClient(x.estimatedCostUsd),
      quotaWeightUsd: roundUsdClient(x.quotaWeightUsd),
      estimatedWeeklyQuotaPct: roundQuotaClient(x.estimatedWeeklyQuotaPct),
      estimatedFiveHourQuotaPct: roundQuotaClient(x.estimatedFiveHourQuotaPct),
      quotaSharePercent: totQuota > 0 ? Math.round((x.estimatedWeeklyQuotaPct / totQuota) * 1000) / 10 : 0,
      costSharePercent: totCost > 0 ? Math.round((x.estimatedCostUsd / totCost) * 1000) / 10 : 0,
      tokenSharePercent: totTok > 0 ? Math.round((x.totalTokens / totTok) * 1000) / 10 : 0,
    })).sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);
  }

  let activeTimeline = d?.timeline || [];
  if (!state.includeLeader && leader) {
    let cum = 0;
    activeTimeline = activeTimeline
      .filter((e) => e.worker !== leader.name)
      .map((e) => {
        cum += num(e.stepCostUsd);
        return { ...e, cumulativeCostUsd: roundUsdClient(cum) };
      });
  }

  return { leader, subWorkers, fullTotals, subTotals, activeTotals, chartWorkers, activeModels, activeTimeline };
}

function renderKpis() {
  const ov = state.overview, rawT = ov.totals || {};
  const rawList = swarmsAll();
  const effList = rawList.map(swarmEffectiveSummary);
  const t = {
    activeSwarmCount: num(rawT.activeSwarmCount),
    swarmCount: num(rawT.swarmCount ?? rawList.length),
    workerCount: effList.reduce((a, s) => a + num(s.workerCount), 0),
    activeWorkerCount: effList.reduce((a, s) => a + num(s.activeWorkerCount), 0),
    steps: effList.reduce((a, s) => a + num(s.steps), 0),
    plannerSteps: effList.reduce((a, s) => a + num(s.plannerSteps), 0),
    toolCalls: effList.reduce((a, s) => a + num(s.toolCalls), 0),
    inputTokens: effList.reduce((a, s) => a + num(s.inputTokens), 0),
    cacheReadTokens: effList.reduce((a, s) => a + num(s.cacheReadTokens), 0),
    thinkingTokens: effList.reduce((a, s) => a + num(s.thinkingTokens), 0),
    outputTokens: effList.reduce((a, s) => a + num(s.outputTokens), 0),
    totalTokens: effList.reduce((a, s) => a + num(s.totalTokens), 0),
    estimatedCostUsd: roundUsdClient(effList.reduce((a, s) => a + num(s.estimatedCostUsd), 0)),
    estimatedWeeklyQuotaPct: roundQuotaClient(effList.reduce((a, s) => a + num(s.estimatedWeeklyQuotaPct), 0)),
    estimatedFiveHourQuotaPct: roundQuotaClient(effList.reduce((a, s) => a + num(s.estimatedFiveHourQuotaPct), 0)),
  };
  const sel = effList.find((s) => s.id === state.selectedId);
  const selShare = sel && t.estimatedCostUsd > 0 ? (num(sel.estimatedCostUsd) / t.estimatedCostUsd) * 100 : 0;
  const srcs = new Set(rawList.map((s) => s.tokenSource));
  const src = srcs.size === 1 ? [...srcs][0] : srcs.size ? 'mixed' : 'estimated';
  const p = tokenParts(t);
  const scopeHint = !state.includeLeader ? L('（不含主会话）', ' (excl. leader)') : '';
  const totHit = cacheHitPctOf(t);
  const selHit = sel ? cacheHitPctOf(sel) : null;
  $('kpis').innerHTML = `
    <div class="kpi" data-tip="${esc(L(`全部 Swarm 估算花费与周额\n按 /api/pricing 模型单价与当前周额校准折算`, `Total estimated spend & weekly quota across all Swarms`))}">
      <span class="kpi-label">${esc(L('总花费 · 周额', 'Total Spend & Wk'))} ${srcBadge(src)}</span>
      <div class="kpi-value-row"><span class="kpi-value num">${fmtUsd(t.estimatedCostUsd)}</span><span class="kpi-quota-pill num">${esc(L(`约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(t.estimatedWeeklyQuotaPct)} wk`))}</span></div>
      <span class="kpi-sub num">${esc(L(`${fmtInt(t.plannerSteps ?? t.steps)} 次模型调用 · ${fmtInt(t.toolCalls)} 工具`, `${fmtInt(t.plannerSteps ?? t.steps)} calls · ${fmtInt(t.toolCalls)} tools`))}</span>
    </div>
    <div class="kpi" data-tip="${esc(`${L('Token 构成', 'Token Breakdown')}\nInput ${fmtTok(p.input)} · Cache ${fmtTok(p.cache)}\nThinking ${fmtTok(p.think)} · Output ${fmtTok(p.out)}${totHit !== null ? `\n${L('缓存命中率', 'Cache Hit')} ${fmtPct(totHit)}%` : ''}`)}">
      <span class="kpi-label">${esc(L('总 Token', 'Total Tokens'))}</span>
      <span class="kpi-value num">${fmtTok(t.totalTokens)}</span>
      <span class="kpi-sub" style="display:flex;align-items:center;gap:6px">${splitBar(t).replace('class="split"', 'class="split" style="flex:1;min-width:26px"')}${cacheHitSpan(t)}<span class="num">${esc(L('输出', 'Out'))} ${fmtTok(t.outputTokens)}</span></span>
    </div>
    <div class="kpi">
      <span class="kpi-label">Swarm</span>
      <span class="kpi-value num">${fmtInt(t.activeSwarmCount)}<span class="unit">${esc(L('活跃', 'active'))}</span> <span class="muted" style="font-weight:500">/ ${fmtInt(t.swarmCount)}</span></span>
      <span class="kpi-sub num">${esc(L(`Worker ${fmtInt(t.workerCount)} · 运行中 ${fmtInt(t.activeWorkerCount)}`, `${fmtInt(t.workerCount)} workers · ${fmtInt(t.activeWorkerCount)} working`))}${esc(scopeHint)}</span>
    </div>
    <div class="kpi accent"${sel ? ` data-tip="${esc(`${sel.title || sel.id || ''}\n${L(`估算周额 ${fmtQuota(sel.estimatedWeeklyQuotaPct)} · 约合 5h ${fmtQuota(sel.estimatedFiveHourQuotaPct)}`, `Est. ${fmtQuota(sel.estimatedWeeklyQuotaPct)} wk · ~${fmtQuota(sel.estimatedFiveHourQuotaPct)} 5h`)}${selHit !== null ? ` · ${L('缓存命中率', 'Cache Hit')} ${fmtPct(selHit)}%` : ''}`)}"` : ''}>
      <span class="kpi-label">${esc(L('当前 Swarm · 周额', 'Selected Swarm & Wk'))}</span>
      <div class="kpi-value-row"><span class="kpi-value num">${sel ? fmtUsd(sel.estimatedCostUsd) : '—'}</span>${sel ? `<span class="kpi-quota-pill num">${esc(L(`约 ${fmtQuota(sel.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(sel.estimatedWeeklyQuotaPct)} wk`))}</span>` : ''}</div>
      <span class="kpi-sub num">${sel ? esc(L(`占全部 ${fmtPct(selShare)}% · ${fmtTok(sel.totalTokens)} tok`, `${fmtPct(selShare)}% of all · ${fmtTok(sel.totalTokens)} tok`)) + esc(scopeHint) : esc(L('未选择', 'None'))}</span>
    </div>`;
}

/* Quota Burn History ----------------------------------------------------- */
function fmtQhTick(ms, rangeKey) {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (rangeKey === '7d') return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  return hm;
}

function renderQuotaHistory() {
  const box = $('quota-history');
  if (!box) return;
  const poolId = state.showClaudeGpt && state.qhPool === 'claude' ? 'claude' : 'gemini';
  const poolColor = poolId === 'claude' ? FAMILY_COLOR.claude : FAMILY_COLOR.gemini;
  box.style.setProperty('--qh-color', poolColor);

  const qh = state.quotaHistory;
  const isCycles = state.qhRange === 'cycles';
  const metric = !isCycles && state.qhMetric === 'fiveHourPct' ? 'weeklyPct' : state.qhMetric;
  const metricTabs = [
    ['weeklyPct', L('周额 %', 'Weekly %')],
    ...(isCycles ? [['fiveHourPct', L('5h 额 %', '5h %')]] : []),
    ['cost', L('费用 $', 'Cost $')],
    ['tokens', 'Token'],
  ];
  const poolToggleHtml = state.showClaudeGpt
    ? `<div class="segmented" role="group" aria-label="${esc(L('额度池', 'Quota Pool'))}">
        <button type="button" data-qh-pool="gemini" aria-pressed="${poolId === 'gemini'}">Gemini</button>
        <button type="button" data-qh-pool="claude" aria-pressed="${poolId === 'claude'}">Claude and GPT</button>
      </div>`
    : `<span class="badge active" style="height:24px;display:inline-flex;align-items:center">Gemini</span>`;
  const controls = `
    <div class="qh-controls">
      ${poolToggleHtml}
      <div class="segmented" role="group" aria-label="${esc(L('时间范围', 'Time Range'))}">
        ${[['5h', '5h'], ['24h', '24h'], ['7d', L('7天', '7d')], ['cycles', L('5h 周期', '5h Cycles')]].map(([k, l]) =>
          `<button type="button" data-qh-range="${k}" aria-pressed="${state.qhRange === k}">${esc(l)}</button>`
        ).join('')}
      </div>
      <div class="segmented" role="group" aria-label="${esc(L('柱状指标', 'Bar Metric'))}">
        ${metricTabs.map(([k, l]) =>
          `<button type="button" data-qh-metric="${k}" aria-pressed="${metric === k}">${esc(l)}</button>`
        ).join('')}
      </div>
    </div>`;

  if (!qh) {
    box.innerHTML = `
      <div class="qh-head">
        <h3 class="section-title">${esc(L('额度消耗历史', 'Quota Burn History'))}</h3>
        ${controls}
      </div>
      ${state.quotaHistoryErr
        ? `<div class="empty sm">${esc(L('无法加载额度消耗历史：', 'Failed to load quota history: '))}${esc(state.quotaHistoryErr)}</div>`
        : `<span class="skel skel-line" style="width:100%;height:120px;border-radius:var(--r-lg)"></span>`}`;
    return;
  }

  const sum = qh.summary || {};
  const qt = qh.quota || {};
  const buckets = Array.isArray(qh.buckets) ? qh.buckets : [];
  const nonLin = Boolean(qh.nonLinear);

  const srcBadgeHtml = sum.observedBuckets > 0 && sum.calibratedBuckets === 0
    ? `<span class="badge exact" data-tip="${esc(L('所有有消耗的时段均有实时额度快照前后对照', 'All active buckets backed by live RetrieveUserQuotaSummary snapshots'))}">${esc(L('官方实测', 'Observed'))}</span>`
    : sum.observedBuckets > 0
      ? `<span class="badge mixed" data-tip="${esc(L(`已采集 ${fmtInt(qt.observedSnapshots)} 条实时额度快照，历史时段按本周期官方总消耗 ÷ 本地成本精确校准`, `${fmtInt(qt.observedSnapshots)} live snapshots recorded; earlier intervals calibrated against official cycle burn`))}">${esc(L('实测 + 校准', 'Observed + Calibrated'))}</span>`
      : `<span class="badge active" data-tip="${esc(L('基于本周期官方周额度已用 % 与本地 transcript 成本精确反推校准；运行期间每当额度变动会自动落盘实测快照', 'Calibrated from official weekly % used and local transcript spend; live quota snapshots record automatically as you work'))}">${esc(L('按周期校准', 'Cycle-Calibrated'))}</span>`;

  const cycleCountBadge = nonLin
    ? `<span class="badge" data-tip="${esc(L('非线性时间轴：每根柱子代表一个 5 小时重置窗口，自动跳过空白闲置时段', 'Non-linear timeline: each bar is one 5-hour reset cycle, skipping idle gaps'))}">${esc(L(`非线性 · ${buckets.length} 个 5h 周期`, `Non-linear · ${buckets.length} cycles`))}</span>`
    : '';

  const resetInfo = qt.weeklyResetInSec != null
    ? L(`${fmtDurationShort(qt.weeklyResetInSec)} 后重置`, `Resets in ${fmtDurationShort(qt.weeklyResetInSec)}`)
    : '—';
  const rateHint = qt.usdPerPct != null
    ? L(`1% 权 ≈ ${fmtUsd(qt.usdPerPct)}`, `1% wt ≈ ${fmtUsd(qt.usdPerPct)}`)
    : L('周已用暂不可估', 'Rate pending');

  const summaryStrip = `
    <div class="qh-summary num">
      <div class="qh-stat">
        <span class="k">${esc(L('区间削减周额', 'Weekly Burn'))}</span>
        <span class="v qh-accent">-${fmtPct(sum.weeklyDropPct)}%</span>
        <span class="s">${nonLin ? esc(L(`${qh.poolLabel} · ${buckets.length} 个 5h 周期`, `${qh.poolLabel} · ${buckets.length} 5h cycles`)) : esc(L(`${qh.poolLabel} · 近 ${state.qhRange === '7d' ? '7 天' : state.qhRange}`, `${qh.poolLabel} · ${state.qhRange}`))}</span>
      </div>
      <div class="qh-stat">
        <span class="k">${esc(L('区间费用', 'Period Spend'))}</span>
        <span class="v">${fmtUsd(sum.costUsd)}</span>
        <span class="s">${esc(L(`${fmtInt(sum.steps)} 次调用`, `${fmtInt(sum.steps)} calls`))}</span>
      </div>
      <div class="qh-stat">
        <span class="k">${esc(L('区间 Token', 'Period Tokens'))}</span>
        <span class="v">${fmtTok(sum.tokens)} <span class="faint" style="font-size:11px;font-weight:500">tok</span></span>
        <span class="s">${esc(L(`本周期已耗 ${fmtUsd(qt.cycleCostUsd)}`, `Cycle spend ${fmtUsd(qt.cycleCostUsd)}`))}</span>
      </div>
      <div class="qh-stat">
        <span class="k">${esc(isCycles && qt.fiveHourRemainingPct != null && !qt.fiveHourDisabled ? L('当前 5h / 周剩余', '5h / Weekly Left') : L('当前周剩余', 'Weekly Left'))}</span>
        <span class="v">${isCycles && qt.fiveHourRemainingPct != null && !qt.fiveHourDisabled ? `${fmtPct(qt.fiveHourRemainingPct)}% / ${qt.weeklyRemainingPct != null ? fmtPct(qt.weeklyRemainingPct) + '%' : '—'}` : (qt.weeklyRemainingPct != null ? fmtPct(qt.weeklyRemainingPct) + '%' : '—')}</span>
        <span class="s">${esc(resetInfo)} · ${esc(rateHint)}</span>
      </div>
    </div>`;

  const isH5Metric = metric === 'fiveHourPct';
  const h5Unavailable = isH5Metric && qt.fiveHourDisabled && !buckets.some((b) => b.fiveHourUsedPct != null && b.fiveHourSource === 'observed');

  const barValOf = (b) => (
    metric === 'cost'
      ? num(b.costUsd)
      : metric === 'tokens'
        ? num(b.tokens)
        : metric === 'fiveHourPct'
          ? num(b.fiveHourUsedPct)
          : num(b.weeklyDropPct)
  );
  const rawMax = Math.max(...buckets.map(barValOf), 0);
  const barMax = isH5Metric ? 100 : (rawMax > 0 ? rawMax : 1);
  const W = 800, H = 120;
  const n = Math.max(buckets.length, 1);
  const bw = W / n;
  const gap = nonLin ? Math.min(12, Math.max(4, bw * 0.28)) : Math.min(3.5, bw * 0.24);
  const durStr = fmtDurationShort((qh.bucketMs || 1800000) / 1000);

  const linePts = [];
  const areaPts = [];
  const barsSvg = buckets.map((b, i) => {
    const val = barValOf(b);
    const h = val > 0 ? Math.max(2, (val / barMax) * (H - 10)) : 0;
    const x = i * bw + gap / 2;
    const w = Math.max(1.2, bw - gap);
    const cx = (i + 0.5) * bw;

    if (!isH5Metric && b.weeklyRemEnd !== null && Number.isFinite(b.weeklyRemEnd)) {
      const ly = H - clamp(b.weeklyRemEnd, 0, 100) / 100 * (H - 6) - 3;
      linePts.push(`${cx.toFixed(1)},${ly.toFixed(1)}`);
      areaPts.push({ x: cx, y: ly });
    }

    const srcTag = b.source === 'observed'
      ? L('[实测快照]', '[Observed]')
      : b.source === 'calibrated'
        ? L('[按周期校准]', '[Calibrated]')
        : '';
    const remLine = b.weeklyRemStart != null && b.weeklyRemEnd != null
      ? L(`周剩余：${fmtPct(b.weeklyRemStart)}% → ${fmtPct(b.weeklyRemEnd)}%`, `Weekly left: ${fmtPct(b.weeklyRemStart)}% → ${fmtPct(b.weeklyRemEnd)}%`)
      : b.preCycle
        ? L('上一重置周期（重置前）', 'Previous weekly cycle')
        : '';

    const tipLines = [];
    if (nonLin) {
      const spanTitle = `${L(`第 ${i + 1} 个 5h 周期`, `5h Cycle #${i + 1}`)}：${fmtQhTick(b.fromMs, '7d')} – ${fmtQhTick(b.toMs, '24h')}${b.isCurrent ? L(' [当前周期]', ' [Live]') : ''}`;
      tipLines.push(spanTitle);
      if (num(b.gapBeforeSec) >= 600) {
        tipLines.push(`${L('距上一周期空闲', 'Idle gap before')}: ${fmtDuration(b.gapBeforeSec)}`);
      }
      if (b.fiveHourUsedPct != null) {
        const h5Tag = b.fiveHourSource === 'observed' ? L('[实测]', '[Observed]') : L('[按当前周期估算]', '[Est.]');
        tipLines.push(`${L('本 5h 池已用', '5h window used')}: ${fmtPct(b.fiveHourUsedPct)}% ${h5Tag}`);
      }
    } else {
      tipLines.push(`${fmtQhTick(b.fromMs, qh.range)} – ${fmtQhTick(b.toMs, qh.range)} (${durStr})`);
    }
    tipLines.push(`${L('削减周额度', 'Weekly burn')}: -${fmtPct(b.weeklyDropPct)}% ${srcTag}`.trim());
    if (remLine) tipLines.push(remLine);
    tipLines.push(`${L('费用', 'Cost')}: ${fmtUsd(b.costUsd)} · ${fmtTok(b.tokens)} tok · ${fmtInt(b.steps)} ${L('次调用', 'calls')}`);
    if (Array.isArray(b.topModels) && b.topModels.length) {
      tipLines.push(`${L('主要模型', 'Models')}: ${b.topModels.map((x) => `${x.model} (${fmtUsd(x.costUsd)})`).join(', ')}`);
    }
    if (Array.isArray(b.topSessions) && b.topSessions.length) {
      tipLines.push(`${L('主要会话', 'Sessions')}: ${b.topSessions.map((s) => `${s.title.slice(0, 26)} (${fmtUsd(s.costUsd)})`).join(' / ')}`);
    }
    const tip = esc(tipLines.join('\n'));
    const barCls = b.isCurrent ? 'qh-bar current' : b.source === 'observed' ? 'qh-bar observed' : b.preCycle ? 'qh-bar pre' : 'qh-bar';

    return `<g class="qh-col">
      ${h > 0 ? `<rect class="${barCls}" x="${x.toFixed(2)}" y="${(H - h).toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="1.5"></rect>` : ''}
      <rect class="qh-bar-hit" x="${(i * bw).toFixed(2)}" y="0" width="${bw.toFixed(2)}" height="${H}" fill="transparent" data-tip="${tip}"></rect>
    </g>`;
  }).join('');

  let resetMarkerSvg = '';
  let hasResetMarker = false;
  if (nonLin && Number.isInteger(qh.weeklyResetAfterIndex) && qh.weeklyResetAfterIndex >= 0 && qh.weeklyResetAfterIndex < buckets.length - 1) {
    const rx = (qh.weeklyResetAfterIndex + 1) * bw;
    resetMarkerSvg = `<line class="qh-reset-line" x1="${rx.toFixed(1)}" y1="0" x2="${rx.toFixed(1)}" y2="${H}" vector-effect="non-scaling-stroke"></line>`;
    hasResetMarker = true;
  } else if (qh.weeklyResetMarkerMs && qh.endMs > qh.startMs) {
    const rx = ((qh.weeklyResetMarkerMs - qh.startMs) / (qh.endMs - qh.startMs)) * W;
    if (rx > 4 && rx < W - 4) {
      resetMarkerSvg = `<line class="qh-reset-line" x1="${rx.toFixed(1)}" y1="0" x2="${rx.toFixed(1)}" y2="${H}" vector-effect="non-scaling-stroke"></line>`;
      hasResetMarker = true;
    }
  }

  let remAreaSvg = '';
  let remLineSvg = '';
  if (linePts.length >= 2) {
    const firstX = areaPts[0].x.toFixed(1);
    const lastX = areaPts[areaPts.length - 1].x.toFixed(1);
    remAreaSvg = `<polygon class="qh-rem-area" points="${firstX},${H} ${linePts.join(' ')} ${lastX},${H}"></polygon>`;
    remLineSvg = `<polyline class="qh-rem-line" points="${linePts.join(' ')}" vector-effect="non-scaling-stroke"></polyline>`;
  }

  const peakText = metric === 'cost'
    ? fmtUsd(rawMax)
    : metric === 'tokens'
      ? `${fmtTok(rawMax)} tok`
      : metric === 'fiveHourPct'
        ? '100%'
        : `-${fmtPct(rawMax)}%`;

  let axisHtml = '';
  if (nonLin && buckets.length) {
    const step = buckets.length > 8 ? Math.ceil(buckets.length / 7) : 1;
    let lastDay = '';
    const tickEls = buckets.map((b, i) => {
      const d = new Date(b.fromMs);
      const day = `${d.getMonth() + 1}/${d.getDate()}`;
      const hm = d.toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      const show = i === 0 || i === buckets.length - 1 || i % step === 0;
      let label = '';
      if (show) {
        if (b.isCurrent) label = L(`${hm} 现`, `${hm} Now`);
        else if (day !== lastDay) label = `${day} ${hm}`;
        else label = hm;
        lastDay = day;
      }
      return `<span class="qh-cycle-tick${b.isCurrent ? ' live' : ''}">${esc(label)}</span>`;
    }).join('');
    axisHtml = `<div class="qh-axis-cycles num" style="grid-template-columns:repeat(${buckets.length}, minmax(0, 1fr))">${tickEls}</div>`;
  } else {
    const t0 = qh.startMs || (buckets[0]?.fromMs ?? Date.now());
    const t1 = qh.endMs || (buckets[buckets.length - 1]?.toMs ?? Date.now());
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((r) =>
      r === 1 ? L('现在', 'Now') : fmtQhTick(t0 + (t1 - t0) * r, qh.range)
    );
    axisHtml = `<div class="qh-axis num">${ticks.map((t) => `<span>${esc(t)}</span>`).join('')}</div>`;
  }

  const barLabel = metric === 'cost'
    ? L('柱：时段费用 ($)', 'Bars: period spend ($)')
    : metric === 'tokens'
      ? L('柱：时段 Token 量', 'Bars: period tokens')
      : metric === 'fiveHourPct'
        ? L('柱：单周期 5h 池已用 %（0%–100% 固定刻度）', 'Bars: 5h window used % (fixed 0%–100% scale)')
        : L('柱：时段削减周额度 (%)', 'Bars: weekly quota burn (%)');

  const chartBodyHtml = h5Unavailable
    ? `<div class="empty-text-only" style="padding:26px 12px">${esc(L('该模型池已触及官方周额度上限，5h 滚动窗口当前不生效；请切换「周额 % / Token / 费用 $」查看消耗。', '5h rolling window is disabled while weekly limit is exhausted; switch to Weekly % / Tokens / Cost $.'))}</div>`
    : `<div class="qh-chart-wrap">
      <div class="qh-y-labels num" aria-hidden="true">
        <span class="qh-y-left">${esc(isH5Metric ? L('100%（5h 满额）', '100% (5h cap)') : L(`峰值 ${peakText}`, `Peak ${peakText}`))}</span>
        <span class="qh-y-right">100%</span>
      </div>
      <div class="qh-y-mid num" aria-hidden="true"><span>50%</span></div>
      <svg class="qh-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(L('额度历史消耗与剩余周额度曲线图', 'Quota burn bars and remaining weekly quota curve'))}">
        <line class="qh-grid" x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}" vector-effect="non-scaling-stroke"></line>
        <line class="qh-grid" x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" vector-effect="non-scaling-stroke" stroke-dasharray="2 3"></line>
        <line class="qh-grid" x1="0" y1="3" x2="${W}" y2="3" vector-effect="non-scaling-stroke" stroke-dasharray="2 3"></line>
        ${resetMarkerSvg}
        ${remAreaSvg}
        ${barsSvg}
        ${remLineSvg}
      </svg>
      ${axisHtml}
    </div>
    <div class="qh-foot-legend">
      <span><i class="swatch" style="background:${poolColor}"></i>${esc(barLabel)}</span>
      ${!isH5Metric ? `<span><i class="qh-line-swatch"></i>${esc(L('折线：当前周期周额度剩余 % (0%–100%)', 'Line: remaining weekly quota % (0%–100%)'))}</span>` : ''}
      ${hasResetMarker ? `<span><i class="qh-reset-swatch"></i>${esc(L('虚线：周额度重置点', 'Dashed: weekly reset'))}</span>` : ''}
    </div>`;

  box.innerHTML = `
    <div class="qh-head">
      <div class="qh-title-wrap">
        <h3 class="section-title">${esc(L('额度消耗历史', 'Quota Burn History'))}</h3>
        ${srcBadgeHtml}
        ${cycleCountBadge}
      </div>
      ${controls}
    </div>
    ${summaryStrip}
    ${chartBodyHtml}`;
}

/* Quota Dock (mini / compact / expanded + weekly 7d usage) ---------------- */
function quotaTone(p) {
  const rem = num(p?.remainingPercent);
  if (p?.status === 'exhausted' || rem < 15) return 'bad';
  if (p?.status === 'low' || rem <= 35) return 'warn';
  return 'ok';
}
function winTag(wk, full = false) {
  if (wk === 'weekly') return full ? L('周额度上限', 'Weekly Cap') : L('周', 'Wk');
  if (wk === '5h') return full ? L('5h 滚动', '5h Rolling') : '5h';
  return full ? L('实时窗口', 'Live Window') : '';
}
function resetSpan(p, short = false) {
  if (Number.isFinite(p?.resetInSec) && p.resetInSec != null) {
    const txt = short ? fmtDurationShort(p.resetInSec) : fmtDuration(p.resetInSec);
    return `<span class="num" data-reset-sec="${num(p.resetInSec)}" data-reset-fmt="${short ? 'short' : 'full'}">${esc(L(`${txt} 后重置`, `Resets in ${txt}`))}</span>`;
  }
  if (p?.resetTime) return `<span>${esc(L(`重置于 ${fmtClock(p.resetTime)}`, `Resets ${fmtClock(p.resetTime)}`))}</span>`;
  return '<span>—</span>';
}
function poolMark(p) {
  const id = String(p?.id || '').toLowerCase();
  if (id === 'gemini') return 'G';
  if (id === 'claude') return 'C';
  return (p?.label || '?').slice(0, 1).toUpperCase();
}
function poolTooltip(p, weekly) {
  const rem = clamp(num(p.remainingPercent), 0, 100);
  const stTag = p.status === 'exhausted' ? L('（已耗尽）', ' (Exhausted)') : p.status === 'low' ? L('（偏低）', ' (Low)') : '';
  const lines = [
    `${p.label || p.id} · ${winTag(p.windowKind, true)}`,
    L(`剩余 ${fmtPct(rem)}% · 已用 ${fmtPct(p.usedPercent)}%${stTag}`, `${fmtPct(rem)}% left · ${fmtPct(p.usedPercent)}% used${stTag}`),
  ];
  if (p.fiveHourDisabled) {
    lines.push(L('已触及周额度上限，5h 窗口暂不生效', 'Weekly cap reached; 5h window does not currently apply'));
  }
  if (p.weekly && p.windowKind !== 'weekly') {
    lines.push(L(`周额度剩余 ${fmtPct(p.weekly.remainingPercent)}%`, `Weekly remaining: ${fmtPct(p.weekly.remainingPercent)}%`));
  }
  if (Number.isFinite(p.resetInSec) && p.resetInSec != null) {
    lines.push(L(`${fmtDuration(p.resetInSec)} 后重置${p.resetTime ? ' (' + fmtClock(p.resetTime) + ')' : ''}`, `Resets in ${fmtDuration(p.resetInSec)}${p.resetTime ? ' (' + fmtClock(p.resetTime) + ')' : ''}`));
  } else if (p.resetTime) {
    lines.push(L(`重置时间 ${fmtClock(p.resetTime)}`, `Reset at ${fmtClock(p.resetTime)}`));
  }
  if ((p.sampleModels || []).length) lines.push(L(`含 ${p.modelCount || p.sampleModels.length} 配置：${p.sampleModels.join(' / ')}`, `${p.modelCount || p.sampleModels.length} configs: ${p.sampleModels.join(' / ')}`));
  if (state.settings.showWeeklyQuota && weekly?.byPool) {
    const bp = weekly.byPool[p.id];
    if (bp) lines.push(L(`近 7 天本地：${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok (${fmtPct(bp.sharePercent, 0)}%)`, `7d local: ${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok (${fmtPct(bp.sharePercent, 0)}%)`));
  }
  if (state.settings.quotaWidgetSize === 'mini') lines.push(L('点击展开完整额度面板', 'Click to expand quota panel'));
  return lines.join('\n');
}
function arcGaugeSvg(p, opts = {}) {
  const rem = clamp(num(opts.rem !== undefined ? opts.rem : p.remainingPercent), 0, 100);
  const tone = opts.tone || quotaTone(p);
  const R = 14.5;
  const C = 2 * Math.PI * R;
  const ARC = C * 0.72; // ~260deg open-bottom arc (140deg -> 400deg) for clean bottom label clearance
  const fill = rem > 0 ? Math.max(1.2, (rem / 100) * ARC) : 0;
  const pctStr = opts.pctText !== undefined ? String(opts.pctText) : Math.round(rem) + '%';
  const arcCls = opts.softArc && tone === 'ok' ? 'ok-soft' : tone;
  return `<svg class="qd-gauge" viewBox="0 0 40 40" aria-hidden="true">
    <g transform="rotate(140 20 20)">
      <circle class="qd-gauge-track" cx="20" cy="20" r="${R}" stroke-dasharray="${ARC.toFixed(2)} ${C.toFixed(2)}"></circle>
      ${fill > 0 ? `<circle class="qd-gauge-arc ${arcCls}" cx="20" cy="20" r="${R}" stroke-dasharray="${fill.toFixed(2)} ${C.toFixed(2)}"></circle>` : ''}
    </g>
    <text class="qd-gauge-letter" x="20" y="18.5">${esc(poolMark(p))}</text>
    <text class="qd-gauge-pct ${tone === 'ok' ? '' : tone}" x="20" y="36">${esc(pctStr)}</text>
  </svg>`;
}
function getPools(q) {
  if (Array.isArray(q?.pools) && q.pools.length) {
    return q.pools.map((p) => (p.id === 'claude' && p.label === 'Claude' ? { ...p, label: 'Claude and GPT' } : p));
  }
  // Backward fallback if an older backend response only has items.
  const items = q?.items || [];
  if (!items.length) return [];
  const by = new Map();
  for (const it of items) {
    const id = it.pool || (/claude|gpt/i.test(it.label || it.model) ? 'claude' : 'gemini');
    if (!by.has(id)) by.set(id, { id, label: id === 'claude' ? 'Claude and GPT' : 'Gemini', remainingPercent: it.remainingPercent, usedPercent: it.usedPercent, resetTime: it.resetTime, resetInSec: it.resetInSec, windowKind: it.windowKind || '5h', status: it.status, modelCount: 1, sampleModels: [shortLabel(it.label || it.model)] });
  }
  return [...by.values()];
}
function weeklyPoolView(p, weekly) {
  const label = p.id === 'claude' ? 'Claude and GPT' : (p.label || 'Gemini');
  const bp = weekly?.byPool?.[p.id] || { tokens: 0, steps: 0, estimatedCostUsd: 0, sharePercent: 0 };
  if (p?.weekly && typeof p.weekly === 'object') {
    const wb = p.weekly;
    const rem = clamp(num(wb.remainingPercent), 0, 100);
    const tone = quotaTone(wb);
    const stTag = wb.status === 'exhausted' ? L('（已耗尽）', ' (Exhausted)') : wb.status === 'low' ? L('（偏低）', ' (Low)') : '';
    const lines = [
      `${label} · ${L('周额度', 'Weekly Quota')}`,
      L(`剩余 ${fmtPct(rem)}% · 已用 ${fmtPct(wb.usedPercent)}%${stTag}`, `${fmtPct(rem)}% left · ${fmtPct(wb.usedPercent)}% used${stTag}`),
    ];
    if (Number.isFinite(wb.resetInSec) && wb.resetInSec != null) {
      lines.push(L(`${fmtDuration(wb.resetInSec)} 后重置${wb.resetTime ? ' (' + fmtClock(wb.resetTime) + ')' : ''}`, `Resets in ${fmtDuration(wb.resetInSec)}${wb.resetTime ? ' (' + fmtClock(wb.resetTime) + ')' : ''}`));
    } else if (wb.resetTime) {
      lines.push(L(`重置时间 ${fmtClock(wb.resetTime)}`, `Reset at ${fmtClock(wb.resetTime)}`));
    }
    if (bp.tokens > 0) lines.push(L(`近 7 天本地：${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok`, `7d local: ${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok`));
    return {
      label,
      isOfficialWeekly: true,
      rem,
      tone,
      softArc: false,
      pctText: Math.round(rem) + '%',
      pctLabel: `${fmtPct(rem, 0)}%`,
      barWidth: rem,
      subHtml: `${wb.status === 'exhausted' ? esc(L('已耗尽 · ', 'Exhausted · ')) : ''}${resetSpan(wb, true)}`,
      tip: lines.join('\n'),
    };
  }
  if (p.windowKind === 'weekly') {
    const rem = clamp(num(p.remainingPercent), 0, 100);
    const tone = quotaTone(p);
    const stTag = p.status === 'exhausted' ? L('（已耗尽）', ' (Exhausted)') : p.status === 'low' ? L('（偏低）', ' (Low)') : '';
    const lines = [
      `${label} · ${L('周额度', 'Weekly Quota')}`,
      L(`剩余 ${fmtPct(rem)}% · 已用 ${fmtPct(p.usedPercent)}%${stTag}`, `${fmtPct(rem)}% left · ${fmtPct(p.usedPercent)}% used${stTag}`),
    ];
    if (Number.isFinite(p.resetInSec) && p.resetInSec != null) {
      lines.push(L(`${fmtDuration(p.resetInSec)} 后重置${p.resetTime ? ' (' + fmtClock(p.resetTime) + ')' : ''}`, `Resets in ${fmtDuration(p.resetInSec)}${p.resetTime ? ' (' + fmtClock(p.resetTime) + ')' : ''}`));
    }
    if (bp.tokens > 0) lines.push(L(`近 7 天本地：${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok`, `7d local: ${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok`));
    return {
      label,
      isOfficialWeekly: true,
      rem,
      tone,
      softArc: false,
      pctText: Math.round(rem) + '%',
      pctLabel: `${fmtPct(rem, 0)}%`,
      barWidth: rem,
      subHtml: `${p.status === 'exhausted' ? esc(L('已耗尽 · ', 'Exhausted · ')) : ''}${resetSpan(p, true)}`,
      tip: lines.join('\n'),
    };
  }
  const lines = [
    `${label} · ${L('周额度', 'Weekly Quota')}`,
    L('当前未触及周额度上限（官方当前按 5h 滚动池计费）', 'Under weekly cap (currently on 5h rolling window)'),
    L(`近 7 天本地：${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok (${fmtPct(bp.sharePercent, 0)}%)`, `7d local: ${fmtUsd(bp.estimatedCostUsd)} · ${fmtTok(bp.tokens)} tok (${fmtPct(bp.sharePercent, 0)}%)`),
  ];
  return {
    label,
    isOfficialWeekly: false,
    rem: 100,
    tone: 'ok',
    softArc: true,
    pctText: 'OK',
    pctLabel: L('未限', 'OK'),
    barWidth: 100,
    subHtml: esc(L(`未触及周限 · 7d ${fmtUsd(bp.estimatedCostUsd)}`, `Under cap · 7d ${fmtUsd(bp.estimatedCostUsd)}`)),
    tip: lines.join('\n'),
  };
}
function quotaSignature(q, allPools, size, showWeekly) {
  const w = q.weeklyLocalUsage;
  return JSON.stringify([
    size,
    showWeekly,
    state.settings.language,
    !!q.available,
    q.reason || '',
    q.planTier || '',
    allPools.map((p) => [
      p.id,
      p.label,
      num(p.remainingPercent),
      p.status,
      p.windowKind,
      p.resetTime || '',
      p.modelCount || 0,
      !!p.fiveHourDisabled,
      p.weekly ? [num(p.weekly.remainingPercent), p.weekly.status, p.weekly.resetTime || ''] : null,
    ]),
    showWeekly && w ? [w.total?.estimatedCostUsd, w.total?.tokens, w.byPool?.gemini?.estimatedCostUsd, w.byPool?.claude?.estimatedCostUsd] : null,
  ]);
}
function renderQuota() {
  const dock = $('quota-dock');
  const meta = $('dock-meta');
  if (!dock) return;
  const q = state.overview?.quotas;
  const size = normalizeQSize(state.settings.quotaWidgetSize) || 'mini';
  const showWeekly = !!state.settings.showWeeklyQuota;
  dock.dataset.size = size;

  if (!q) {
    dock.innerHTML = '';
    state.lastQuotaSig = '';
    if (meta) meta.textContent = '';
    return;
  }

  const pools = getPools(q);
  const weekly = q.weeklyLocalUsage || null;
  const gPool = pools.find((p) => p.id === 'gemini');
  const cPool = pools.find((p) => p.id === 'claude');
  const primaryPools = [gPool, cPool].filter(Boolean);
  const allPools = primaryPools.length ? [...primaryPools, ...pools.filter((p) => p.id !== 'gemini' && p.id !== 'claude')] : pools;
  const avail = !!(q.available && allPools.length);

  if (meta) {
    const parts = [];
    if (q.planTier) parts.push(q.planTier);
    if (q.fetchedAt && avail) parts.push(`${L('额度', 'Quota')} ${fmtClock(q.fetchedAt)}`);
    meta.textContent = parts.join(' · ');
  }

  // Skip DOM replacement if quota data & view settings did not change (prevents 5s flicker/re-animation).
  const sig = quotaSignature(q, allPools, size, showWeekly);
  if (sig === state.lastQuotaSig && dock.firstElementChild && !state.quotaAnimateNext) {
    return;
  }
  const animCls = state.quotaAnimateNext ? ' qd-animate' : '';
  state.lastQuotaSig = sig;
  state.quotaAnimateNext = false;

  /* ---- Collapsed (mini): twin 3/4-circle arc capsules ---- */
  if (size === 'mini') {
    const twin = avail ? allPools.slice(0, 2) : [];
    const capsule5h = twin.length
      ? `<div class="qd-mini-pill">${showWeekly ? '<span class="qd-pill-tag">5h</span>' : ''}${twin.map((p, idx) =>
          `${idx > 0 ? '<span class="qd-mini-sep" aria-hidden="true"></span>' : ''}<button type="button" class="qd-gauge-btn" data-dock-expand="1" aria-label="${esc(L(`${p.label} 剩余 ${Math.round(num(p.remainingPercent))}%`, `${p.label} ${Math.round(num(p.remainingPercent))}% left`))}" data-tip="${esc(poolTooltip(p, weekly))}">${arcGaugeSvg(p)}</button>`
        ).join('')}</div>`
      : `<span class="qd-unavail" data-tip="${esc(q.reason || L('未能从本地 Language Server 读取额度', 'Unable to read quota from local Language Server'))}">${icon('i-gauge', 'sm')} ${esc(L('额度暂不可用', 'Quota unavailable'))}</span>`;

    let capsuleWeekly = '';
    if (showWeekly && twin.length) {
      const wkLabel = L('周', 'Wk');
      capsuleWeekly = `<div class="qd-mini-pill"><span class="qd-pill-tag">${esc(wkLabel)}</span>${twin.map((p, idx) => {
        const wv = weeklyPoolView(p, weekly);
        return `${idx > 0 ? '<span class="qd-mini-sep" aria-hidden="true"></span>' : ''}<button type="button" class="qd-gauge-btn" data-dock-expand="1" aria-label="${esc(`${wv.label} ${wkLabel} ${wv.pctText}`)}" data-tip="${esc(wv.tip)}">${arcGaugeSvg(p, { rem: wv.rem, tone: wv.tone, pctText: wv.pctText, softArc: wv.softArc })}</button>`;
      }).join('')}</div>`;
    }
    const expandBtn = `<button type="button" class="ghost-btn qd-expand-btn" data-dock-expand="1" title="${esc(L('展开为双列横条', 'Expand to quota bars'))}">${icon('i-chev-up', 'sm')} ${esc(L('展开', 'Expand'))}</button>`;
    dock.innerHTML = `<div class="qd-mini-row${animCls}">${capsule5h}${capsuleWeekly}${expandBtn}</div>`;
    return;
  }

  /* ---- Expanded (compact): two-column horizontal bars + optional weekly grid ---- */
  const fiveHourCells = avail ? allPools.map((p) => {
    const rem = clamp(num(p.remainingPercent), 0, 100);
    const tone = quotaTone(p);
    const wt = winTag(p.windowKind, false);
    return `<div class="qd-c-cell" data-tip="${esc(poolTooltip(p, weekly))}">
      <div class="qd-c-top">
        <span class="qd-c-name">${esc(p.label)}</span>
        ${wt ? `<span class="qd-win${p.windowKind === 'weekly' ? ' weekly' : ''}">${esc(wt)}</span>` : ''}
        <span class="qd-c-pct num ${tone}">${fmtPct(rem, 0)}%</span>
      </div>
      <span class="bar sm ${tone}"><i style="width:${rem}%"></i></span>
      <span class="qd-c-sub">${p.status === 'exhausted' ? esc(L('已耗尽 · ', 'Exhausted · ')) : ''}${resetSpan(p, true)}</span>
    </div>`;
  }).join('') : `<div class="qd-c-sub" style="grid-column:1/-1;padding:2px 0">${esc(L('实时额度暂不可用', 'Live quota unavailable'))}${q.reason ? ': ' + esc(q.reason) : ''}</div>`;

  let weeklySection = '';
  if (showWeekly && avail) {
    const weeklyPools = primaryPools.length ? primaryPools : allPools.slice(0, 2);
    const weeklyCells = weeklyPools.map((p) => {
      const wv = weeklyPoolView(p, weekly);
      return `<div class="qd-c-cell" data-tip="${esc(wv.tip)}">
        <div class="qd-c-top">
          <span class="qd-c-name">${esc(wv.label)}</span>
          <span class="qd-win${wv.isOfficialWeekly ? ' weekly' : ''}">${esc(L('周', 'Wk'))}</span>
          <span class="qd-c-pct num ${wv.tone}">${esc(wv.pctLabel)}</span>
        </div>
        <span class="bar sm ${wv.tone}"><i style="width:${wv.barWidth}%"></i></span>
        <span class="qd-c-sub">${wv.subHtml}</span>
      </div>`;
    }).join('');
    weeklySection = `<div class="qd-compact-section">
      <div class="qd-compact-head">
        <span class="qd-compact-title">${esc(L('周额度', 'Weekly Quota'))}</span>
        <span class="spacer"></span>
        ${weekly?.total ? `<span class="num">${esc(L(`近 7 天 ${fmtUsd(weekly.total.estimatedCostUsd)}`, `7d ${fmtUsd(weekly.total.estimatedCostUsd)}`))}</span>` : ''}
      </div>
      <div class="qd-compact-grid">${weeklyCells}</div>
    </div>`;
  }

  dock.innerHTML = `<div class="qd-compact${animCls}">
    <div class="qd-compact-head">
      <span class="qd-compact-title">${icon('i-gauge', 'sm')} ${esc(L('实时额度', 'Live Quota'))}</span>
      ${q.planTier ? `<span class="badge">${esc(q.planTier)}</span>` : ''}
      <span class="spacer"></span>
      <button type="button" class="ghost-btn" data-dock-collapse="1" style="height:20px;padding:0 5px;font-size:10.5px" title="${esc(L('折叠为胶囊圆环', 'Collapse to capsules'))}">${icon('i-chev-down', 'sm')} ${esc(L('折叠', 'Collapse'))}</button>
    </div>
    <div class="qd-compact-grid">${fiveHourCells}</div>
    ${weeklySection}
  </div>`;
}
function shortLabel(s) {
  return String(s || '').replace(/^(Claude|Gemini|GPT)[\s-]*/i, '').slice(0, 18) || String(s || '');
}

/* Session Switcher -------------------------------------------------------- */
const SWARM_VISIBLE_MAX = 4;

function sessionCardRow({ s, v, pct }, color, m, inDrawer = false) {
  const eff = swarmEffectiveSummary(s);
  const sel = s.id === state.selectedId;
  const st = s.status === 'active' ? 'working' : s.status === 'idle' ? 'waiting' : 'stopped';
  const secVal = m === 'cost'
    ? `${fmtTok(eff.totalTokens)} tok`
    : m === 'tokens'
      ? fmtUsd(eff.estimatedCostUsd)
      : m === 'quota'
        ? `${fmtUsd(eff.estimatedCostUsd)} · 5h ${fmtQuota(eff.estimatedFiveHourQuotaPct)}`
        : `${fmtUsd(eff.estimatedCostUsd)} · ${fmtTok(eff.totalTokens)} tok`;
  const attr = inDrawer ? `data-drawer-select-swarm="${esc(s.id)}"` : `data-select-swarm="${esc(s.id)}"`;
  return `<button type="button" class="sess-row" role="option" aria-selected="${sel}" data-swarm="${esc(s.id)}" ${attr}>
    <div class="sess-top">
      <span class="status-dot ${st}" title="${esc(swarmStatusLabel(s.status))}"></span>
      <span class="sess-title" title="${esc(s.title || s.id)}">${esc(s.title || s.id)}</span>
      ${s.isActiveConversation ? `<span class="badge active">${esc(L('当前会话', 'Current'))}</span>` : ''}
      ${s.kind === 'subagent_tree' ? `<span class="badge">${esc(L('子代理', 'Subagent'))}</span>` : ''}
      <span class="sess-val num"><b>${fmtMetric(m, v)}</b> <span class="faint">${fmtPct(pct)}%</span></span>
    </div>
    <div class="sess-sub num">
      <span class="bar"><i style="width:${clamp(pct, 0, 100)}%;background:${color}"></i></span>
      <span>${secVal}</span>
      ${cacheHitSpan(eff)}
      <span>${fmtInt(eff.workerCount)} ${esc(L('Worker', 'workers'))}</span>
      <span>${esc(fmtAgo(s.lastActiveAt))}</span>
    </div>
  </button>`;
}

function buildSessionRows(list, m) {
  const totV = list.reduce((a, s) => a + metricValue(swarmEffectiveSummary(s), m), 0);
  return list.map((s) => {
    const eff = swarmEffectiveSummary(s);
    const v = metricValue(eff, m);
    return { s, v, pct: totV > 0 ? (v / totV) * 100 : 0 };
  });
}

function renderSwarms() {
  const all = swarmsAll();
  const hasTrees = all.some((s) => s.kind === 'subagent_tree');
  const hasSwarms = all.some((s) => s.kind !== 'subagent_tree');
  if (!hasTrees || !hasSwarms) state.swarmFilter = 'all';
  const list = all.filter((s) => state.swarmFilter === 'all' || (state.swarmFilter === 'swarm' ? s.kind !== 'subagent_tree' : s.kind === 'subagent_tree'));
  const m = state.metric;
  const rows = buildSessionRows(list, m).sort((a, b) =>
    (b.s.isActiveConversation ? 1 : 0) - (a.s.isActiveConversation ? 1 : 0) ||
    (b.s.status === 'active' ? 1 : 0) - (a.s.status === 'active' ? 1 : 0) ||
    (parseTs(b.s.lastActiveAt) || 0) - (parseTs(a.s.lastActiveAt) || 0) ||
    b.v - a.v
  );
  const colors = new Map(rows.map((r, i) => [r.s.id, PALETTE[i % PALETTE.length]]));
  state.swarmColors = colors;

  const visible = rows.slice(0, SWARM_VISIBLE_MAX);
  if (state.selectedId && !visible.some((r) => r.s.id === state.selectedId)) {
    const selRow = rows.find((r) => r.s.id === state.selectedId);
    if (selRow && visible.length) visible[visible.length - 1] = selRow;
  }

  const filt = hasTrees && hasSwarms ? `<div class="segmented" role="group" aria-label="${esc(L('类型筛选', 'Filter kind'))}">
      ${[['all', L('全部', 'All')], ['swarm', 'Swarm'], ['subagent_tree', L('子代理', 'Subagent')]].map(([k, l]) => `<button type="button" data-swarm-filter="${k}" aria-pressed="${state.swarmFilter === k}">${l}</button>`).join('')}
    </div>` : '';

  const moreBtn = rows.length > SWARM_VISIBLE_MAX
    ? `<button type="button" class="sess-more-btn" data-act="open-sessions" data-testid="cost-sessions-more">${esc(L(`查看更多（共 ${rows.length} 个 Swarm）`, `View more (${rows.length} Swarms)`))} ${icon('i-chev', 'sm')}</button>`
    : '';

  $('swarms').innerHTML = `
    <div class="section-head">
      <h3 class="section-title">${esc(L('切换 Swarm', 'Switch Swarm'))} <span class="count num">${list.length}</span></h3>
      <span class="spacer"></span>${filt}
    </div>
    <div class="sess-list" role="listbox" aria-label="${esc(L('切换 Swarm', 'Switch Swarm'))}">
      ${visible.map((r) => sessionCardRow(r, colors.get(r.s.id), m, false)).join('') || `<div class="empty sm">${esc(L('该分类下没有 Swarm', 'No Swarms in this category'))}</div>`}
    </div>
    ${moreBtn}`;
}

/* Hero ------------------------------------------------------------------- */
const ALL_MODE_TOP_LIMIT = 10;

function aggregateWorkersGroup(rows, nameKey, displayName) {
  const agg = sumWorkersTotals(rows.map((r) => r.w));
  return {
    w: { ...agg, name: nameKey, displayName },
    v: rows.reduce((a, r) => a + r.v, 0),
    pct: rows.reduce((a, r) => a + r.pct, 0),
    isOthers: true,
    count: rows.length,
  };
}

function renderHero() {
  const hero = $('hero');
  const id = state.selectedId;
  const sum = swarmsAll().find((s) => s.id === id);
  const d = currentDetail(id);
  const anyDetail = state.details.get(id) || d;
  const roundCount = Array.isArray(anyDetail?.rounds) ? anyDetail.rounds.length : null;
  const isRoundScope = state.swarmRound !== 'all';
  const metricSeg = `<div class="segmented" role="group" aria-label="${esc(L('占比指标', 'Metric'))}">
      ${['quota', 'cost', 'tokens', 'steps'].map((k) => `<button type="button" data-metric="${k}" aria-pressed="${state.metric === k}">${esc(k === 'cost' ? L('费用 $', 'Cost $') : k === 'tokens' ? 'Token' : k === 'quota' ? L('额度 %', 'Quota %') : L('步数·工具', 'Steps'))}</button>`).join('')}
    </div>`;
  const noRounds = roundCount === 0;
  const latestNum = d?.roundInfo?.isLatest
    ? `#${d.roundInfo.index}`
    : (roundCount ? `#${roundCount}` : '');
  const roundSeg = `<div class="segmented" role="group" aria-label="${esc(L('统计范围', 'Round scope'))}">
      <button type="button" data-swarm-round="all" aria-pressed="${!isRoundScope}">${esc(L('全部', 'All'))}</button>
      <button type="button" data-swarm-round="latest" aria-pressed="${isRoundScope}"${noRounds ? ` disabled title="${esc(L('暂无用户输入轮次', 'No user input rounds'))}"` : ''}>${esc(L(`此轮${latestNum ? ' ' + latestNum : ''}`, `This Round${latestNum ? ' ' + latestNum : ''}`))}</button>
    </div>`;

  if (!d) {
    const err = currentDetailErr(id);
    hero.innerHTML = `${heroHead(sum, null, null, metricSeg, roundSeg)}
      ${err ? `<div class="empty sm"><div class="empty-icon" style="color:var(--c-error)">${icon('i-alert')}</div><h3>${esc(L('无法加载 Swarm 明细', 'Failed to load Swarm detail'))}</h3><p>${esc(err)}</p><p style="margin-top:10px"><button type="button" class="ghost-btn" data-act="retry" style="background:var(--c-fill)">${esc(L('重试', 'Retry'))}</button></p></div>`
        : `<div class="viz"><span class="skel skel-circle" style="width:132px;height:132px;margin:auto"></span><div style="display:flex;flex-direction:column;gap:9px"><span class="skel skel-line" style="width:90%"></span><span class="skel skel-line" style="width:72%"></span><span class="skel skel-line" style="width:84%"></span><span class="skel skel-line" style="width:60%"></span></div></div>
           <div style="margin-top:14px;display:flex;flex-direction:column;gap:6px"><span class="skel skel-card" style="height:58px"></span><span class="skel skel-card" style="height:58px"></span></div>`}`;
    return;
  }

  const workers = d.workers || [];
  const view = computeDetailView(d);
  const { leader, subWorkers, fullTotals, subTotals, activeTotals, chartWorkers } = view;
  const colors = workerColors(workers);
  state.workerColors = colors;

  const allModelObjs = [...(d.models || [])];
  const seenModels = new Set(allModelObjs.map((x) => x.model));
  for (const w of workers) {
    for (const mb of w.modelBreakdown || []) {
      if (mb.model && !seenModels.has(mb.model)) {
        seenModels.add(mb.model);
        allModelObjs.push({ model: mb.model, modelFamily: mb.modelFamily });
      }
    }
  }
  const mColors = modelColors(allModelObjs);
  state.modelColorMap = mColors;

  const m = state.metric;
  const isAllMode = state.swarmRound === 'all' || d?.roundMode === 'all';
  const chartTotalV = chartWorkers.reduce((a, w) => a + metricValue(w, m), 0);
  const chartRows = chartWorkers.map((w) => {
    const v = metricValue(w, m);
    return { w, v, pct: chartTotalV > 0 ? (v / chartTotalV) * 100 : 0 };
  });
  const byShare = [...chartRows].sort((a, b) => b.v - a.v);
  const displayChartRows =
    isAllMode && byShare.length > ALL_MODE_TOP_LIMIT
      ? [
          ...byShare.slice(0, ALL_MODE_TOP_LIMIT),
          aggregateWorkersGroup(
            byShare.slice(ALL_MODE_TOP_LIMIT),
            '__others__',
            L(`其他 (${byShare.length - ALL_MODE_TOP_LIMIT})`, `Others (${byShare.length - ALL_MODE_TOP_LIMIT})`)
          ),
        ]
      : byShare;

  const fmtDonutTip = (r) => {
    const h = cacheHitPctOf(r.w);
    const cacheStr = h !== null ? ` · ${L('缓存', 'Cache')} ${fmtPct(h)}%` : '';
    const title = r.w.displayName || r.w.name;
    return m === 'quota'
      ? `${title}\n${L(`${fmtQuota(r.v)} 周额 · 约 ${fmtQuota(r.w.estimatedFiveHourQuotaPct)} 5h额`, `${fmtQuota(r.v)} wk · ~${fmtQuota(r.w.estimatedFiveHourQuotaPct)} 5h`)} · ${fmtPct(r.pct)}%${cacheStr}`
      : `${title}\n${fmtMetric(m, r.v)} · ${fmtPct(r.pct)}%${cacheStr}`;
  };
  const donut = donutSvg(
    displayChartRows.map((r) => ({
      key: r.w.name,
      v: r.v,
      color: r.isOthers ? '#7c8696' : colors.get(r.w.name),
      tip: fmtDonutTip(r),
    })),
    chartTotalV
  );
  const centerSub = m === 'cost'
    ? `${fmtTok(activeTotals.totalTokens)} tok`
    : m === 'tokens'
      ? fmtUsd(activeTotals.estimatedCostUsd)
      : m === 'quota'
        ? L(`约 ${fmtQuota(activeTotals.estimatedFiveHourQuotaPct)} 5h额`, `~${fmtQuota(activeTotals.estimatedFiveHourQuotaPct)} 5h`)
        : L(`${fmtInt(activeTotals.toolCalls)} 工具调用`, `${fmtInt(activeTotals.toolCalls)} tools`);
  const legend = displayChartRows.map((r) => {
    const isL = !r.isOthers && leader && r.w === leader;
    const col = r.isOthers ? '#7c8696' : colors.get(r.w.name);
    const label = r.w.displayName || r.w.name;
    return `<div class="legend-item" data-w="${esc(r.w.name)}">
      <span class="swatch round" style="background:${col}"></span>
      <span class="ln">${esc(label)}${isL ? ' <span class="badge leader-tag">Leader</span>' : ''}</span>
      <span class="lv num">${fmtMetric(m, r.v)}</span>
      <span class="lp num">${fmtPct(r.pct)}%</span>
    </div>`;
  }).join('');

  // Pinned Leader card always uses FULL session (or round) total (never shares percentage with sub-workers).
  let leaderSlotHtml = '';
  if (leader) {
    const fullTotalV = metricValue(fullTotals, m);
    const lv = metricValue(leader, m);
    const lPct = fullTotalV > 0 ? (lv / fullTotalV) * 100 : 0;
    const lRow = { w: leader, v: lv, pct: lPct };
    const leaderNote = d?.roundMode === 'round'
      ? L('占此轮总计（不与下方子 Worker 共享占比）', 'Of round total (independent of workers below)')
      : L('占全会话总计（不与下方子 Worker 共享占比）', 'Of full session total (independent of workers below)');
    leaderSlotHtml = `<div class="leader-slot" id="leader-slot">
      <div class="leader-head">
        <span class="leader-title">${esc(L('主会话 · Leader 总占比', 'Main Session · Leader Share'))}</span>
        <span class="leader-note">${esc(leaderNote)}</span>
        ${!state.includeLeader ? `<span class="badge">${esc(L('未计入图表', 'Excluded'))}</span>` : ''}
      </div>
      ${workerCard(lRow, colors.get(leader.name), m, d, mColors, {
        isLeader: true,
        shareBasisLabel: L('占总计', 'of total'),
        excluded: !state.includeLeader,
        denomTotals: fullTotals,
      })}
    </div>`;
  }

  // Sub-workers always sum to an independent 100% pool.
  const subTotalV = subWorkers.reduce((a, w) => a + metricValue(w, m), 0);
  const subRows = subWorkers.map((w) => {
    const v = metricValue(w, m);
    return { w, v, pct: subTotalV > 0 ? (v / subTotalV) * 100 : 0 };
  });
  const sorters = {
    share: L('按占比', 'By share'),
    quota: L('按额度', 'By quota'),
    cost: L('按费用', 'By cost'),
    tokens: L('按 Token', 'By tokens'),
    cache: L('按缓存命中', 'By cache hit'),
    steps: L('按步数', 'By steps'),
    recent: L('按最近活跃', 'Most recent'),
    name: L('按名称', 'By name'),
  };
  const list = sortWorkers(subRows);
  const isLowCacheRow = (r) => {
    const h = cacheHitPctOf(r.w);
    return h !== null && h < 50;
  };
  const lowCacheCount = list.filter(isLowCacheRow).length;
  const activeList = state.lowCacheOnly ? list.filter(isLowCacheRow) : list;
  const emptyWorkersMsg = state.lowCacheOnly
    ? L('当前没有缓存命中率低于 50% 的 Worker', 'No workers below 50% cache hit')
    : d?.roundMode === 'round'
      ? L('该轮仅主会话运行，未调度子 Worker', 'Leader only in this round — no sub-workers dispatched')
      : L('该会话暂无子 Worker', 'No sub-workers in this session');

  let workersListHtml = '';
  if (isAllMode && activeList.length > ALL_MODE_TOP_LIMIT) {
    const topList = activeList.slice(0, ALL_MODE_TOP_LIMIT);
    const restList = activeList.slice(ALL_MODE_TOP_LIMIT);
    const oa = aggregateWorkersGroup(restList, '__others__', L('其他', 'Others'));
    const ow = oa.w;
    const oQuotaShare = num(subTotals.estimatedWeeklyQuotaPct) > 0 ? (num(ow.estimatedWeeklyQuotaPct) / num(subTotals.estimatedWeeklyQuotaPct)) * 100 : oa.pct;
    const oCostShare = num(subTotals.estimatedCostUsd) > 0 ? (num(ow.estimatedCostUsd) / num(subTotals.estimatedCostUsd)) * 100 : oa.pct;
    const oTokShare = num(subTotals.totalTokens) > 0 ? (num(ow.totalTokens) / num(subTotals.totalTokens)) * 100 : oa.pct;
    workersListHtml =
      topList.map((r) => workerCard(r, colors.get(r.w.name), m, d, mColors, { denomTotals: subTotals })).join('') +
      `<div class="worker-others-wrap">
        <div class="worker worker-others${state.othersExpanded ? ' open' : ''}" data-w="__others__" style="--wc:#7c8696">
          <button type="button" class="worker-main" data-act="toggle-others" aria-expanded="${state.othersExpanded}">
            <span class="w-id">
              <span class="w-name">${esc(ow.displayName)}</span>
              <span class="badge">${esc(L(`${restList.length} 个 Worker`, `${restList.length} workers`))}</span>
              <span class="faint" style="font-size:11px">${esc(state.othersExpanded ? L('点击收起', 'Click to collapse') : L('点击展开', 'Click to expand'))}</span>
            </span>
            <span class="w-share" style="display:flex;align-items:center;gap:6px">
              <span class="w-pct num">${fmtPct(oa.pct)}<small>%</small></span>
              ${icon('i-chev', 'sm w-chevron')}
            </span>
            <span class="bar w-bar"><i style="width:${clamp(oa.pct, 0, 100)}%"></i></span>
            <span class="w-stats num">
              <span><b>${m === 'quota' ? esc(L(`约 ${fmtQuota(ow.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(ow.estimatedWeeklyQuotaPct)} wk`)) : fmtUsd(ow.estimatedCostUsd)}</b> <span class="faint">(${fmtPct(m === 'quota' ? oQuotaShare : oCostShare)}%)</span></span>
              ${m === 'quota' ? `<span><b>5h ${fmtQuota(ow.estimatedFiveHourQuotaPct)}</b> · ${fmtUsd(ow.estimatedCostUsd)}</span>` : ''}
              <span style="display:inline-flex;align-items:center;gap:6px"><b>${fmtTok(ow.totalTokens)}</b> tok <span class="faint">(${fmtPct(oTokShare)}%)</span> ${splitBar(ow)}</span>
              ${cacheHitSpan(ow, { pill: true })}
              <span><b>${fmtInt(ow.steps)}</b> ${esc(L('步', 'steps'))}</span>
              <span><b>${fmtInt(ow.toolCalls)}</b> ${esc(L('工具', 'tools'))}</span>
            </span>
          </button>
        </div>
        ${state.othersExpanded ? `<div class="others-body">${restList.map((r) => workerCard(r, colors.get(r.w.name), m, d, mColors, { denomTotals: subTotals })).join('')}</div>` : ''}
      </div>`;
  } else {
    workersListHtml =
      activeList.map((r) => workerCard(r, colors.get(r.w.name), m, d, mColors, { denomTotals: subTotals })).join('') ||
      `<div class="empty sm">${esc(emptyWorkersMsg)}</div>`;
  }

  const gemQRate = d?.quotaCalibration?.gemini?.weightUsdPerWeeklyPct;
  const alphaVal = d?.quotaCalibration?.alpha ?? state.pricing?.quotaFormula?.alpha ?? 0.1;
  const hint = m === 'steps'
    ? L(`步数 = transcript 步骤数；当前统计共 ${fmtInt(activeTotals.steps)} 步、${fmtInt(activeTotals.plannerSteps)} 次模型调用、${fmtInt(activeTotals.toolCalls)} 次工具调用。`, `Steps from transcripts: ${fmtInt(activeTotals.steps)} steps, ${fmtInt(activeTotals.plannerSteps)} LLM calls, ${fmtInt(activeTotals.toolCalls)} tool calls.`)
    : m === 'tokens'
      ? L('Token = Input + Cache Read + Output（Thinking 已包含在 Output 内，不重复计）；下方子 Worker 占比独立按 100% 计算。', 'Tokens = Input + Cache Read + Output. Sub-workers below sum to an independent 100%.')
      : m === 'quota'
        ? L(`周额度估算按加权公式 (I-C)·P_in + C·P_in·${alphaVal} + (O+R)·P_out 结合本机快照校准${gemQRate ? `（Gemini 1% 周额 ≈ $${gemQRate.toFixed(2)} 权值）` : ''}；下方子 Worker 占比独立按 100% 计算。`, `Weekly quota calibrated via α=${alphaVal} weighted formula${gemQRate ? ` (Gemini 1% wk ≈ $${gemQRate.toFixed(2)} weight)` : ''}. Sub-workers below sum to an independent 100%.`)
        : L('费用为按模型单价的估算值（USD）；多模型条形按模型颜色分段叠加。下方子 Worker 占比独立按 100% 计算，不与 Leader 共享。', 'Estimated USD by model rates. Multi-model bars stack model colors; sub-workers sum to an independent 100% pool.');

  const lowCacheBtn = lowCacheCount > 0 || state.lowCacheOnly
    ? `<button type="button" class="low-cache-btn${state.lowCacheOnly ? ' active' : ''}" data-act="toggle-low-cache" aria-pressed="${state.lowCacheOnly}" data-tip="${esc(L('仅显示缓存命中率低于 50% 的子 Worker，快速排查缓存失效', 'Show only sub-workers with <50% cache hit rate'))}">${esc(L(`低缓存 ${lowCacheCount}`, `Low cache ${lowCacheCount}`))}</button>`
    : '';

  const prevPopScroll = state.roundPickerOpen ? (hero.querySelector('.round-pop-list')?.scrollTop || 0) : 0;
  hero.innerHTML = `${heroHead(sum, d, view, metricSeg, roundSeg)}
    <div class="viz">
      <div class="donut-wrap">${donut}
        <div class="donut-center" id="donut-center">${donutCenter(null, m, chartTotalV, centerSub)}</div>
      </div>
      <div class="legend" id="legend">${legend || `<div class="empty sm">${esc(L('没有可展示的成员', 'No members to display'))}</div>`}</div>
    </div>
    <div class="metric-hint">${esc(hint)}</div>
    ${leaderSlotHtml}
    <div class="wl-head">
      <h3 class="section-title">${esc(L('Worker 明细', 'Workers'))} <span class="count num">${state.lowCacheOnly ? `${activeList.length}/${subWorkers.length}` : subWorkers.length}</span></h3>
      ${leader ? `<span class="wl-sub-note num">${esc(L(`独立 100% · 合计 ${fmtMetric(m, subTotalV)}`, `100% pool · ${fmtMetric(m, subTotalV)}`))}</span>` : ''}
      ${lowCacheBtn}
      <span class="select"><select id="sort" aria-label="${esc(L('排序', 'Sort'))}">${Object.entries(sorters).map(([k, l]) => `<option value="${k}"${state.sort === k ? ' selected' : ''}>${l}</option>`).join('')}</select></span>
    </div>
    <div class="workers" id="workers">${workersListHtml}</div>`;
  if (state.roundPickerOpen && prevPopScroll > 0) {
    const pl = hero.querySelector('.round-pop-list');
    if (pl) pl.scrollTop = prevPopScroll;
  }
  state.donutCtx = { m, totalV: chartTotalV, centerSub, rows: displayChartRows };
}

function heroHead(sum, d, view, metricSeg, roundSeg = '') {
  const s = d || sum || {};
  const t = view ? view.activeTotals : (d?.totals || sum || {});
  const status = s.status;
  const span = fmtSpan(s.startedAt, s.lastActiveAt);
  const exclBadge = !state.includeLeader && (view?.leader || sum?.leaderTotals)
    ? `<span class="badge">${esc(L('不含主会话', 'Excl. leader'))}</span>`
    : '';
  const ri = d?.roundMode === 'round' ? d.roundInfo : null;
  const roundBadge = ri
    ? `<span class="badge active">${esc(ri.isLatest ? L(`此轮 #${ri.index}`, `Round #${ri.index}`) : L(`第 ${ri.index} 轮`, `Round #${ri.index}`))}</span>`
    : '';
  const ivSec = Math.max(1, Math.round(state.intervalMs / 1000));
  const roundsList = Array.isArray(d?.rounds) ? d.rounds : [];
  const pm = state.metric;
  const curRoundSum = ri ? roundsList.find((r) => r.index === ri.index) : null;
  const curRoundShare = curRoundSum ? metricOf(curRoundSum, pm, roundsList).pct : null;
  let roundPopoverHtml = '';
  if (ri && state.roundPickerOpen && roundsList.length) {
    const sortedRounds = [...roundsList].sort((a, b) =>
      state.roundSort === 'top'
        ? (metricValue(b, pm) - metricValue(a, pm) || b.index - a.index)
        : (b.index - a.index)
    );
    roundPopoverHtml = `<div class="round-popover" role="dialog" aria-label="${esc(L('选择历史轮次', 'Select round'))}">
      <div class="round-pop-head">
        <span class="round-pop-title">${esc(L(`历史轮次 (${roundsList.length}) · ${metricInfo(pm).short}`, `Rounds (${roundsList.length}) · ${metricInfo(pm).short}`))}</span>
        <div class="segmented" role="group" aria-label="${esc(L('轮次排序', 'Sort rounds'))}">
          <button type="button" data-round-sort="recent" aria-pressed="${state.roundSort === 'recent'}">${esc(L('最新', 'Recent'))}</button>
          <button type="button" data-round-sort="top" aria-pressed="${state.roundSort === 'top'}">${esc(L('消耗最高', 'Top burn'))}</button>
        </div>
      </div>
      <div class="round-pop-list" role="listbox" aria-label="${esc(L('历史轮列表', 'Rounds list'))}">
        ${sortedRounds.map((r) => {
          const { v, pct } = metricOf(r, pm, roundsList);
          const vStr = pm === 'steps' ? fmtInt(v) + L(' 步', ' steps') : fmtMetric(pm, v);
          return `<button type="button" class="round-opt" role="option" aria-selected="${r.index === ri.index}" data-pick-round="${r.isLatest ? 'latest' : r.index}">
            <div class="round-opt-top">
              <span class="round-opt-idx num">#${r.index}</span>
              ${r.isLatest ? `<span class="badge active">${esc(L('此轮', 'Now'))}</span>` : ''}
              <span class="round-opt-prompt" title="${esc(r.prompt || '')}">${esc(r.prompt || L('无用户输入', 'No prompt'))}</span>
              <span class="round-opt-val num"><b>${esc(vStr)}</b> <span class="faint">${fmtPct(pct)}%</span></span>
            </div>
            <div class="round-opt-sub num">
              <span class="round-opt-bar"><i style="width:${clamp(pct, 0, 100)}%"></i></span>
              <span>${fmtInt(r.workerCount)} ${esc(L('Worker', 'workers'))}</span>
              ${pm !== 'quota' ? `<span>${esc(L(`周额 ${fmtQuota(r.estimatedWeeklyQuotaPct)}`, `Wk ${fmtQuota(r.estimatedWeeklyQuotaPct)}`))}</span>` : `<span>5h ${fmtQuota(r.estimatedFiveHourQuotaPct)}</span>`}
              ${pm !== 'cost' ? `<span>${fmtUsd(r.estimatedCostUsd)}</span>` : ''}
              ${pm !== 'tokens' ? `<span>${fmtTok(r.totalTokens)} tok</span>` : ''}
              ${cacheHitSpan(r)}
              ${pm !== 'steps' ? `<span>${fmtInt(r.steps)} ${esc(L('步', 'steps'))}</span>` : ''}
            </div>
          </button>`;
        }).join('')}
      </div>
    </div>`;
  }
  const roundBar = ri ? `<div class="round-bar">
      <div class="round-bar-main">
        <button type="button" class="round-picker-btn" data-act="toggle-round-picker" aria-expanded="${state.roundPickerOpen}" aria-haspopup="listbox" title="${esc(L('点击选择任意历史轮次并查看占全会话比例', 'Pick any round and inspect share of full Swarm'))}">
          <span class="round-live-dot${ri.isLatest ? '' : ' hist'}"></span>
          <span class="round-tag num">${esc(ri.isLatest ? L(`此轮 #${ri.index}/${ri.totalRounds}`, `Round #${ri.index}/${ri.totalRounds}`) : L(`历史轮 #${ri.index}/${ri.totalRounds}`, `Round #${ri.index}/${ri.totalRounds}`))}</span>
          ${curRoundShare != null ? `<span class="round-share-pill num">${esc(L(`占总 ${fmtPct(curRoundShare)}%`, `${fmtPct(curRoundShare)}%`))}</span>` : ''}
          ${icon('i-chev-down', 'sm round-chev')}
        </button>
        ${ri.prompt ? `<span class="round-prompt" title="${esc(ri.prompt)}">${esc(ri.prompt)}</span>` : ''}
      </div>
      <div class="round-bar-ctrl">
        ${ri.isLatest ? `<span class="round-cadence num" data-tip="${esc(L(`按顶部刷新间隔每 ${ivSec}s 更新此轮`, `Refreshes every ${ivSec}s in This Round mode`))}">${esc(L(`每 ${ivSec}s 更新`, `${ivSec}s live`))}</span>` : ''}
        <button type="button" class="round-nav-btn" data-swarm-round="${ri.index - 1}"${ri.index <= 1 ? ' disabled' : ''} title="${esc(L('上一轮', 'Previous round'))}">‹</button>
        <button type="button" class="round-nav-btn" data-swarm-round="${ri.index + 1}"${ri.index >= ri.totalRounds ? ' disabled' : ''} title="${esc(L('下一轮', 'Next round'))}">›</button>
        ${!ri.isLatest ? `<button type="button" class="round-latest-btn" data-swarm-round="latest">${esc(L('回到此轮', 'Latest'))}</button>` : ''}
      </div>
      ${roundPopoverHtml}
    </div>` : '';
  const includeChk = `<label class="hero-check" for="opt-include-leader" data-tip="${esc(L('勾选后，上方扇形图、总花费与模型分布包含主会话（Leader）；取消后仅统计子 Worker。\n下方 Worker 明细顶部始终保留 Leader 的全会话占比。', 'When checked, donut chart, totals, and model distribution include the main session (Leader). Uncheck for sub-workers only.\nLeader share stays pinned above Worker details.'))}">
      <input id="opt-include-leader" type="checkbox" ${state.includeLeader ? 'checked' : ''} data-testid="cost-include-leader">
      <span class="sp-check-box" aria-hidden="true"></span>
      <span class="hero-check-label">${esc(L('包含主会话', 'Include Leader'))}</span>
    </label>`;
  return `<div class="hero-head">
      <div class="hero-title">
        <h2><span class="txt" title="${esc(s.title || s.id || '')}">${esc(s.title || s.id || '—')}</span>
          ${status ? `<span class="badge${status === 'active' ? ' exact' : ''}">${esc(swarmStatusLabel(status))}</span>` : ''}
          ${s.tokenSource ? srcBadge(s.tokenSource) : ''}
          ${sum?.isActiveConversation ? `<span class="badge active">${esc(L('当前会话', 'Current'))}</span>` : ''}
          ${roundBadge}
          ${exclBadge}
        </h2>
        <div class="hero-meta num">
          <span>${esc(kindLabel(s.kind))}</span>
          <span>${fmtUsd(t.estimatedCostUsd)}</span>
          <span title="${esc(L(`估算周额 ${fmtQuota(t.estimatedWeeklyQuotaPct)} · 约合 5h ${fmtQuota(t.estimatedFiveHourQuotaPct)}`, `Est. ${fmtQuota(t.estimatedWeeklyQuotaPct)} weekly · ~${fmtQuota(t.estimatedFiveHourQuotaPct)} 5h`))}">${esc(L(`约 ${fmtQuota(t.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(t.estimatedWeeklyQuotaPct)} wk`))}</span>
          <span>${fmtTok(t.totalTokens)} tok</span>
          ${cacheHitSpan(t, { prefix: 'long' })}
          <span>${fmtInt(t.workerCount)} ${esc(L('Worker', 'workers'))}${t.activeWorkerCount ? esc(L(` · ${fmtInt(t.activeWorkerCount)} 运行中`, ` · ${fmtInt(t.activeWorkerCount)} working`)) : ''}</span>
          ${s.boardMessages != null ? `<span>${fmtInt(s.boardMessages)} ${esc(L('条消息', 'posts'))}</span>` : ''}
          ${span ? `<span>${esc(L('历时', 'Span'))} ${esc(span)}</span>` : ''}
          ${s.lastActiveAt ? `<span>${esc(L('活跃于', 'Active'))} ${esc(fmtAgo(s.lastActiveAt))}</span>` : ''}
        </div>
      </div>
      ${includeChk}
    </div>
    <div class="hero-toolbar">${metricSeg}${roundSeg}</div>
    ${roundBar}`;
}

function donutCenter(name, m, totalV, sub) {
  const ctx = state.donutCtx;
  if (name && ctx) {
    const r = ctx.rows.find((x) => x.w.name === name);
    if (r) {
      const alt = m === 'cost'
        ? `${fmtUsd(r.v)}`
        : m === 'tokens'
          ? `${fmtTok(r.v)} tok`
          : m === 'quota'
            ? L(`${fmtQuota(r.v)} 周额 · ~${fmtQuota(r.w.estimatedFiveHourQuotaPct)} 5h`, `${fmtQuota(r.v)} wk · ~${fmtQuota(r.w.estimatedFiveHourQuotaPct)} 5h`)
            : L(`${fmtInt(r.v)} 步 · ${fmtInt(r.w.toolCalls)} 工具`, `${fmtInt(r.v)} steps · ${fmtInt(r.w.toolCalls)} tools`);
      return `<span class="dc-label">${esc(r.w.displayName || name)}</span><span class="dc-value num">${fmtPct(r.pct)}%</span><span class="dc-sub num">${esc(alt)}</span>`;
    }
  }
  const mainVal = m === 'steps' ? fmtInt(totalV) : m === 'quota' ? fmtQuota(totalV) : fmtMetric(m, totalV);
  return `<span class="dc-label">${esc(L(`${metricInfo(m).short}合计`, `Total ${metricInfo(m).short}`))}</span><span class="dc-value num">${esc(mainVal)}</span><span class="dc-sub num">${esc(sub)}</span>`;
}

function donutSvg(items, total) {
  const R = 40, SW = 14, C = 2 * Math.PI * R;
  const live = items.filter((i) => i.v > 0);
  const gap = live.length > 1 ? 0.9 : 0;
  let acc = 0;
  const segs = total > 0 ? live.map((it) => {
    const len = (it.v / total) * C;
    const dash = Math.max(0.6, len - gap);
    const s = `<circle class="seg" data-w="${esc(it.key)}" cx="50" cy="50" r="${R}" fill="none" stroke="${it.color}" stroke-width="${SW}"
      stroke-dasharray="${dash.toFixed(3)} ${(C - dash).toFixed(3)}" stroke-dashoffset="${(-acc).toFixed(3)}" data-tip="${esc(it.tip)}"></circle>`;
    acc += len;
    return s;
  }).join('') : '';
  return `<svg class="donut" id="donut" viewBox="0 0 100 100" role="img" aria-label="Worker 占比环形图">
    <g transform="rotate(-90 50 50)">
      <circle cx="50" cy="50" r="${R}" fill="none" stroke="var(--c-track)" stroke-width="${SW}"></circle>
      ${segs}
    </g>
  </svg>`;
}

function sortWorkers(rows) {
  const k = state.sort;
  const by = {
    share: (a, b) => b.v - a.v,
    cost: (a, b) => num(b.w.estimatedCostUsd) - num(a.w.estimatedCostUsd),
    tokens: (a, b) => num(b.w.totalTokens) - num(a.w.totalTokens),
    cache: (a, b) => (cacheHitPctOf(b.w) ?? -1) - (cacheHitPctOf(a.w) ?? -1),
    quota: (a, b) => num(b.w.estimatedWeeklyQuotaPct) - num(a.w.estimatedWeeklyQuotaPct),
    steps: (a, b) => num(b.w.steps) - num(a.w.steps),
    recent: (a, b) => (parseTs(b.w.lastActiveAt) || 0) - (parseTs(a.w.lastActiveAt) || 0),
    name: (a, b) => a.w.name.localeCompare(b.w.name),
  }[k] || ((a, b) => b.v - a.v);
  return [...rows].sort((a, b) => by(a, b) || a.w.name.localeCompare(b.w.name));
}

function workerBarHtml(w, pct, m, d, mColors, denomTotals) {
  const widthPct = clamp(pct, 0, 100);
  const mb = Array.isArray(w.modelBreakdown) ? w.modelBreakdown : [];
  if (!mb.length || widthPct <= 0) {
    return `<span class="bar w-bar"><i style="width:${widthPct}%"></i></span>`;
  }
  const valKey = m === 'cost' ? 'estimatedCostUsd' : m === 'tokens' ? 'totalTokens' : m === 'quota' ? 'estimatedWeeklyQuotaPct' : 'plannerSteps';
  const poolTotCost = num(denomTotals?.estimatedCostUsd ?? d?.totals?.estimatedCostUsd);
  const poolTotTok = num(denomTotals?.totalTokens ?? d?.totals?.totalTokens);
  const poolTotQuota = num(denomTotals?.estimatedWeeklyQuotaPct ?? d?.totals?.estimatedWeeklyQuotaPct);
  const segs = mb
    .map((x) => ({ x, v: num(x[valKey]) }))
    .filter((it) => it.v > 0)
    .sort((a, b) => b.v - a.v);
  if (!segs.length) {
    return `<span class="bar w-bar"><i style="width:${widthPct}%"></i></span>`;
  }
  const segTot = segs.reduce((a, it) => a + it.v, 0) || 1;
  const segHtml = segs.map(({ x, v }) => {
    const col = mColors?.get(x.model) || familyColor(x.modelFamily);
    const poolCostPct = poolTotCost > 0 ? (num(x.estimatedCostUsd) / poolTotCost) * 100 : 0;
    const poolTokPct = poolTotTok > 0 ? (num(x.totalTokens) / poolTotTok) * 100 : 0;
    const poolQuotaPct = poolTotQuota > 0 ? (num(x.estimatedWeeklyQuotaPct) / poolTotQuota) * 100 : 0;
    const mHit = cacheHitPctOf(x);
    const tip = [
      `${x.modelLabel || x.model}`,
      L(
        `费用 ${fmtUsd(x.estimatedCostUsd)}（占本成员 ${fmtPct(x.costSharePercent)}% · 占当前池 ${fmtPct(poolCostPct)}%）`,
        `Cost ${fmtUsd(x.estimatedCostUsd)} (${fmtPct(x.costSharePercent)}% of member · ${fmtPct(poolCostPct)}% of pool)`
      ),
      L(
        `周额度 ${fmtQuota(x.estimatedWeeklyQuotaPct)} · 5h ${fmtQuota(x.estimatedFiveHourQuotaPct)}（占本成员 ${fmtPct(x.quotaSharePercent)}% · 占当前池 ${fmtPct(poolQuotaPct)}%）`,
        `Weekly ${fmtQuota(x.estimatedWeeklyQuotaPct)} · 5h ${fmtQuota(x.estimatedFiveHourQuotaPct)} (${fmtPct(x.quotaSharePercent)}% · ${fmtPct(poolQuotaPct)}% pool)`
      ),
      L(
        `Token ${fmtTok(x.totalTokens)}（占本成员 ${fmtPct(x.tokenSharePercent)}% · 占当前池 ${fmtPct(poolTokPct)}%）`,
        `Tokens ${fmtTok(x.totalTokens)} (${fmtPct(x.tokenSharePercent)}% of member · ${fmtPct(poolTokPct)}% of pool)`
      ),
      ...(mHit !== null ? [L(`缓存命中率 ${fmtPct(mHit)}% (${fmtTok(x.cacheReadTokens)} / ${fmtTok(num(x.inputTokens) + num(x.cacheReadTokens))})`, `Cache hit ${fmtPct(mHit)}% (${fmtTok(x.cacheReadTokens)} / ${fmtTok(num(x.inputTokens) + num(x.cacheReadTokens))})`)] : []),
      L(`${fmtInt(x.plannerSteps)} 次模型调用（${fmtPct(x.stepSharePercent)}%）`, `${fmtInt(x.plannerSteps)} LLM calls (${fmtPct(x.stepSharePercent)}%)`),
    ].join('\n');
    return `<span class="w-bar-seg" style="flex:${((v / segTot) * 100).toFixed(4)} 1 0;background:${col}" data-tip="${esc(tip)}"></span>`;
  }).join('');
  return `<span class="bar w-bar"><span class="w-bar-stack" style="width:${widthPct}%">${segHtml}</span></span>`;
}

function workerCard({ w, v, pct }, color, m, d, mColors, opts = {}) {
  const open = state.expanded.has(w.name);
  const st = ['working', 'waiting', 'killed', 'unknown'].includes(w.state) ? w.state : 'unknown';
  const p = tokenParts(w);
  const wHit = cacheHitPctOf(w);
  const role = w.role && w.role !== w.name ? `<span class="w-role">${esc(w.role)}</span>` : '';
  const model = w.modelLabel || w.model;
  const mb = Array.isArray(w.modelBreakdown) ? w.modelBreakdown : [];
  const denom = opts.denomTotals || d?.totals || {};
  const costShare = num(denom.estimatedCostUsd) > 0 ? (num(w.estimatedCostUsd) / num(denom.estimatedCostUsd)) * 100 : num(w.costSharePercent);
  const tokenShare = num(denom.totalTokens) > 0 ? (num(w.totalTokens) / num(denom.totalTokens)) * 100 : num(w.tokenSharePercent);
  const quotaShare = num(denom.estimatedWeeklyQuotaPct) > 0 ? (num(w.estimatedWeeklyQuotaPct) / num(denom.estimatedWeeklyQuotaPct)) * 100 : num(w.quotaSharePercent);
  const stepShare = num(denom.steps) > 0 ? (num(w.steps) / num(denom.steps)) * 100 : num(w.stepSharePercent);

  const multiModel = mb.length > 1
    ? `<span class="badge" data-tip="${esc(L('该 Worker 使用过的模型（横条按模型颜色叠加）', 'Models used by this worker (stacked in bar)') + '\n' + mb.map((x) => `${x.modelLabel || x.model}: ${fmtUsd(x.estimatedCostUsd)} (${fmtPct(x.costSharePercent)}%) · ${fmtTok(x.totalTokens)} tok (${fmtPct(x.tokenSharePercent)}%)`).join('\n'))}"><span class="w-model-dots">${mb.map((x) => `<i style="background:${mColors?.get(x.model) || familyColor(x.modelFamily)}"></i>`).join('')}</span>+${mb.length - 1}</span>`
    : (w.modelsUsed || []).length > 1
      ? `<span class="badge" data-tip="${esc(L('使用过的模型', 'Models used') + '\n' + w.modelsUsed.join('\n'))}">+${w.modelsUsed.length - 1}</span>`
      : '';
  const modelBreakdownHtml = mb.length > 0 ? `<div class="w-mb-wrap">
      <div class="w-mb-head">
        <span>${esc(L('模型消耗拆解', 'Per-Model Breakdown'))} (${mb.length})</span>
        <span class="faint" style="font-weight:400">${esc(L('费用占比 / Token 占比 / 调用', 'Cost % · Token % · Calls'))}</span>
      </div>
      ${mb.map((x) => {
        const col = mColors?.get(x.model) || familyColor(x.modelFamily);
        const mHit = cacheHitPctOf(x);
        return `<div class="w-mb-row num">
          <span class="swatch round" style="background:${col}"></span>
          <span class="w-mb-name" title="${esc(x.model)}">${esc(x.modelLabel || x.model)}</span>
          <span class="w-mb-val">${fmtUsd(x.estimatedCostUsd)}</span>
          <span class="w-mb-pct">${fmtPct(x.costSharePercent)}%</span>
          <span class="w-mb-val muted">${fmtTok(x.totalTokens)} (${fmtPct(x.tokenSharePercent)}%)</span>
          <div class="w-mb-sub"><span>${esc(L('调用', 'Calls'))} ${fmtInt(x.plannerSteps)} (${fmtPct(x.stepSharePercent)}%)</span><span>In ${fmtTok(x.inputTokens)}</span><span>Cache ${fmtTok(x.cacheReadTokens)}${mHit !== null ? ` (<span class="cache-hit ${cacheHitTone(mHit)}">${fmtPct(mHit)}%</span>)` : ''}</span><span>Out ${fmtTok(x.outputTokens)}</span></div>
        </div>`;
      }).join('')}
    </div>` : '';
  const detail = open ? `<div class="worker-detail">
      ${modelBreakdownHtml}
      <div class="kv num">
        <div><span class="k"><span class="swatch" style="background:var(--t-input)"></span>Input</span><span class="v">${fmtInt(p.input)}</span></div>
        <div><span class="k"><span class="swatch" style="background:var(--t-cache)"></span>Cache Read</span><span class="v">${fmtInt(p.cache)}</span></div>
        <div><span class="k">${esc(L('缓存命中率', 'Cache Hit Rate'))}</span><span class="v">${wHit !== null ? `<span class="cache-hit ${cacheHitTone(wHit)}">${fmtPct(wHit)}%</span> <span class="faint">(${fmtTok(p.cache)} / ${fmtTok(p.input + p.cache)})</span>` : '—'}</span></div>
        <div><span class="k"><span class="swatch" style="background:var(--t-think)"></span>Thinking</span><span class="v">${fmtInt(w.thinkingTokens)}</span></div>
        <div><span class="k"><span class="swatch" style="background:var(--t-output)"></span>Output</span><span class="v">${fmtInt(w.outputTokens)}</span></div>
        <div><span class="k">${esc(L('Input 费用', 'Input Cost'))}</span><span class="v">${fmtUsd(w.costBreakdown?.inputUsd)}</span></div>
        <div><span class="k">${esc(L('Cache 费用', 'Cache Cost'))}</span><span class="v">${fmtUsd(w.costBreakdown?.cacheReadUsd)}</span></div>
        <div><span class="k">${esc(L('Output 费用', 'Output Cost'))}</span><span class="v">${fmtUsd(w.costBreakdown?.outputUsd)}</span></div>
        <div><span class="k">${esc(L('合计费用', 'Total Cost'))}</span><span class="v">${fmtUsd(w.estimatedCostUsd)}</span></div>
        <div><span class="k">${esc(L('周额度估算', 'Est. Weekly Quota'))}</span><span class="v">${fmtQuota(w.estimatedWeeklyQuotaPct)} (${fmtPct(quotaShare)}%)</span></div>
        <div><span class="k">${esc(L('约合 5h 额度', 'Est. 5h Quota'))}</span><span class="v">${fmtQuota(w.estimatedFiveHourQuotaPct)}</span></div>
        <div><span class="k">${esc(L('费用占比', 'Cost Share'))}</span><span class="v">${fmtPct(costShare)}%</span></div>
        <div><span class="k">${esc(L('Token 占比', 'Token Share'))}</span><span class="v">${fmtPct(tokenShare)}%</span></div>
        <div><span class="k">${esc(L('步数占比', 'Step Share'))}</span><span class="v">${fmtPct(stepShare)}%</span></div>
        <div><span class="k">${esc(L('模型调用', 'LLM Calls'))}</span><span class="v">${fmtInt(w.plannerSteps)}</span></div>
        <div><span class="k">${esc(L('精确 / 估算步', 'Exact / Est.'))}</span><span class="v">${fmtInt(w.exactSteps)} / ${fmtInt(w.estimatedSteps)}</span></div>
        <div><span class="k">${esc(L('看板发帖', 'Board Posts'))}</span><span class="v">${fmtInt(w.boardPosts)}</span></div>
        <div><span class="k">${esc(L('最近活跃', 'Last Active'))}</span><span class="v">${esc(fmtClock(w.lastActiveAt))}</span></div>
        <div style="grid-column:1/-1"><span class="k">conversationId</span><span class="v mono" title="${esc(w.conversationId)}">${esc(w.conversationId || '—')}</span></div>
      </div>
      <div class="detail-note">${srcBadge(w.tokenSource)} ${esc(srcInfo(w.tokenSource).tip)}${w.thinkingTokens && w.tokenSource !== 'estimated' ? esc(L('；Thinking 为 Output 内的估算部分。', '; Thinking is estimated inside Output.')) : '.'}</div>
    </div>` : '';

  const leaderCls = opts.isLeader ? ` is-leader${opts.excluded ? ' excluded' : ''}` : '';
  const pctHtml = opts.shareBasisLabel
    ? `<span class="w-pct-wrap"><span class="w-pct num">${fmtPct(pct)}<small>%</small></span><span class="w-pct-sub">${esc(opts.shareBasisLabel)}</span></span>`
    : `<span class="w-pct num">${fmtPct(pct)}<small>%</small></span>`;

  return `<div class="worker${open ? ' open' : ''}${leaderCls}" data-w="${esc(w.name)}" style="--wc:${color}">
    <button type="button" class="worker-main" data-toggle-worker="${esc(w.name)}" aria-expanded="${open}">
      <span class="w-id">
        <span class="status-dot ${st}" data-tip="${esc(workerStateLabel(st))}"></span>
        <span class="w-name">${esc(w.name)}</span>
        ${opts.isLeader ? '<span class="badge leader-tag">Leader</span>' : ''}
        ${role}
        <span class="badge model" style="box-shadow:inset 0 0 0 1px color-mix(in srgb, ${familyColor(w.modelFamily)} 40%, transparent)" data-tip="${esc(w.model || '')}">${esc(model || L('未知模型', 'Unknown'))}</span>
        ${multiModel}
        ${w.tokenSource && w.tokenSource !== 'exact' ? srcBadge(w.tokenSource) : ''}
        ${w.hasQuotaError ? `<span class="badge" style="color:var(--c-error);background:color-mix(in srgb,var(--c-error) 12%,transparent)" data-tip="${esc(L('该 Worker 的 transcript 中出现过 Quota / 容量错误', 'Quota/capacity error seen in transcript'))}">${esc(L('Quota 错误', 'Quota Err'))}</span>` : ''}
      </span>
      <span class="w-share" style="display:flex;align-items:center;gap:6px">
        ${pctHtml}
        ${icon('i-chev', 'sm w-chevron')}
      </span>
      ${workerBarHtml(w, pct, m, d, mColors, denom)}
      <span class="w-stats num">
        <span><b>${m === 'quota' ? esc(L(`约 ${fmtQuota(w.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(w.estimatedWeeklyQuotaPct)} wk`)) : fmtUsd(w.estimatedCostUsd)}</b> <span class="faint">(${fmtPct(m === 'quota' ? quotaShare : costShare)}%)</span></span>
        ${m === 'quota' ? `<span title="${esc(L('约合 5h 额度及估算费用', 'Est. 5h quota & spend'))}"><b>5h ${fmtQuota(w.estimatedFiveHourQuotaPct)}</b> · ${fmtUsd(w.estimatedCostUsd)}</span>` : ''}
        <span style="display:inline-flex;align-items:center;gap:6px"><b>${fmtTok(w.totalTokens)}</b> tok <span class="faint">(${fmtPct(tokenShare)}%)</span> ${splitBar(w)}</span>
        ${cacheHitSpan(w, { pill: true })}
        <span><b>${fmtInt(w.steps)}</b> ${esc(L('步', 'steps'))}</span>
        <span><b>${fmtInt(w.toolCalls)}</b> ${esc(L('工具', 'tools'))}</span>
        <span>${esc(fmtAgo(w.lastActiveAt))}</span>
      </span>
    </button>
    ${detail}
  </div>`;
}

/* Models ------------------------------------------------------------------- */
function renderModels() {
  const box = $('models');
  const d = currentDetail();
  if (!d) { box.innerHTML = `<div class="section-head"><h3 class="section-title">${esc(L('模型分布', 'Model Distribution'))}</h3></div><span class="skel skel-line" style="width:80%"></span><span class="skel skel-line" style="width:60%;margin-top:10px"></span>`; return; }
  const view = computeDetailView(d);
  const models = [...view.activeModels];
  const m = state.metric;
  const rows = models.map((x) => {
    if (m === 'steps') {
      const tot = models.reduce((a, y) => a + num(y.plannerSteps), 0);
      return { x, v: num(x.plannerSteps), pct: tot ? (num(x.plannerSteps) / tot) * 100 : 0 };
    }
    return { x, ...metricOf(x, m, models) };
  }).sort((a, b) => b.v - a.v);
  const colors = state.modelColorMap || modelColors(rows.map((r) => r.x));
  const t = view.activeTotals || {};
  const p = tokenParts(t);
  const tokLegend = [['--t-input', 'Input', p.input], ['--t-cache', 'Cache', p.cache], ['--t-think', 'Thinking', p.think], ['--t-output', 'Output', p.out]]
    .map(([c, l, v]) => `<span><span class="swatch" style="background:var(${c})"></span>${l} <b class="num">${fmtTok(v)}</b> <span class="faint num">${p.total ? fmtPct((v / p.total) * 100) : 0}%</span></span>`).join('');
  box.innerHTML = `
    <div class="section-head">
      <h3 class="section-title">${esc(L('模型分布', 'Model Distribution'))} <span class="count num">${rows.length}</span></h3>
      <span class="spacer"></span><span class="section-note">${esc(m === 'steps' ? L('按模型调用次数', 'By LLM calls') : metricInfo(m).label)}${!state.includeLeader && view.leader ? esc(L(' · 不含主会话', ' · Excl. leader')) : ''}</span>
    </div>
    ${rows.length ? `<div class="stackbar" style="margin-bottom:12px">${rows.filter((r) => r.v > 0).map((r) => `<span style="flex:${Math.max(0.01, r.pct)} 1 0;background:${colors.get(r.x.model) || familyColor(r.x.modelFamily)}" data-tip="${esc(`${r.x.modelLabel || r.x.model}\n${m === 'steps' ? fmtInt(r.v) + L(' 次调用', ' calls') : m === 'quota' ? L(`${fmtQuota(r.v)} 周额 · 约 ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h额`, `${fmtQuota(r.v)} wk · ~${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h`) : fmtMetric(m, r.v)} · ${fmtPct(r.pct)}%`)}"></span>`).join('')}</div>` : ''}
    <div class="models">
      ${rows.map((r) => {
        const mHit = cacheHitPctOf(r.x);
        const mTip = `${r.x.model}\n${fmtUsd(r.x.estimatedCostUsd)} (${fmtPct(r.x.costSharePercent)}%) · ${L(`约 ${fmtQuota(r.x.estimatedWeeklyQuotaPct)} 周额 / ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h额`, `~${fmtQuota(r.x.estimatedWeeklyQuotaPct)} wk / ${fmtQuota(r.x.estimatedFiveHourQuotaPct)} 5h`)} (${fmtPct(r.x.quotaSharePercent)}%)\n${fmtTok(r.x.totalTokens)} tok (${fmtPct(r.x.tokenSharePercent)}%)${mHit !== null ? ` · ${L('缓存命中', 'Cache')} ${fmtPct(mHit)}%` : ''} · ${fmtInt(r.x.plannerSteps)} ${L('次模型调用', 'LLM calls')}`;
        return `<div class="model-row" data-tip="${esc(mTip)}">
        <span class="swatch round" style="background:${colors.get(r.x.model) || familyColor(r.x.modelFamily)}"></span>
        <span class="mn">${esc(r.x.modelLabel || r.x.model)}</span>
        <span class="mp num">${fmtPct(r.pct)}%</span>
        <span class="bar"><i style="width:${clamp(r.pct, 0, 100)}%;background:${colors.get(r.x.model) || familyColor(r.x.modelFamily)}"></i></span>
        <span class="ms num"><span>${m === 'quota' ? `${esc(L(`约 ${fmtQuota(r.x.estimatedWeeklyQuotaPct)} 周额`, `~${fmtQuota(r.x.estimatedWeeklyQuotaPct)} wk`))} (${fmtPct(r.x.quotaSharePercent)}%)` : `${fmtUsd(r.x.estimatedCostUsd)} (${fmtPct(r.x.costSharePercent)}%)`}</span><span>${m === 'quota' ? `${esc(L(`5h ${fmtQuota(r.x.estimatedFiveHourQuotaPct)}`, `5h ${fmtQuota(r.x.estimatedFiveHourQuotaPct)}`))} · ${fmtUsd(r.x.estimatedCostUsd)}` : `${fmtTok(r.x.totalTokens)} tok (${fmtPct(r.x.tokenSharePercent)}%)`}</span>${cacheHitSpan(r.x)}<span>${fmtInt(r.x.workerCount)} ${esc(L('Worker', 'workers'))}</span><span>${fmtInt(r.x.plannerSteps)} ${esc(L('调用', 'calls'))}</span></span>
      </div>`;
      }).join('') || `<div class="empty sm">${esc(L('暂无模型数据', 'No model data'))}</div>`}
    </div>
    <div class="section-head" style="margin:14px 0 6px"><h3 class="section-title">${esc(L('Token 构成', 'Token Composition'))}</h3><span class="spacer"></span>${cacheHitSpan(t, { prefix: 'long' })}<span class="section-note num">${fmtTok(t.totalTokens)} tok</span></div>
    ${splitBar(t).replace('class="split"', 'class="split" style="height:8px"')}
    <div class="tok-legend">${tokLegend}</div>`;
}

/* Timeline ------------------------------------------------------------------ */
function renderTimelineBox(box, rawTimeline) {
  if (!box) return;
  const tl = (rawTimeline || []).map((e) => ({ ...e, ms: parseTs(e.timestamp) })).filter((e) => Number.isFinite(e.ms)).sort((a, b) => a.ms - b.ms);
  if (tl.length < 2) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const t0 = tl[0].ms, t1 = tl[tl.length - 1].ms, span = Math.max(1, t1 - t0);
  const N = Math.min(40, Math.max(8, Math.ceil(tl.length / 2)));
  const buckets = Array.from({ length: N }, (_, i) => ({ cost: 0, tokens: 0, steps: 0, from: t0 + (span * i) / N, to: t0 + (span * (i + 1)) / N, workers: new Map() }));
  for (const e of tl) {
    const i = Math.min(N - 1, Math.floor(((e.ms - t0) / span) * N));
    const b = buckets[i];
    b.cost += num(e.stepCostUsd); b.tokens += num(e.stepTokens); b.steps++;
    b.workers.set(e.worker, (b.workers.get(e.worker) || 0) + num(e.stepCostUsd));
  }
  const max = Math.max(...buckets.map((b) => b.cost), 1e-9);
  const W = 300, H = 80, bw = W / N;
  const finalCum = num(tl[tl.length - 1].cumulativeCostUsd) || buckets.reduce((a, b) => a + b.cost, 0) || 1e-9;
  let cum = 0;
  const pts = [`0,${H}`];
  const bars = buckets.map((b, i) => {
    cum += b.cost;
    pts.push(`${((i + 1) * bw).toFixed(2)},${(H - (cum / finalCum) * (H - 4)).toFixed(2)}`);
    const h = b.cost > 0 ? Math.max(1.5, (b.cost / max) * (H - 8)) : 0;
    const top = [...b.workers.entries()].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} ${fmtUsd(c)}`).join('\n');
    return `<rect class="tb" x="${(i * bw + 0.6).toFixed(2)}" y="${(H - h).toFixed(2)}" width="${Math.max(0.5, bw - 1.2).toFixed(2)}" height="${h.toFixed(2)}"
      data-tip="${esc(`${fmtClock(b.from)} – ${fmtClock(b.to)}\n${fmtUsd(b.cost)} · ${fmtTok(b.tokens)} tok · ${b.steps} 步${top ? '\n' + top : ''}`)}"></rect>
      <rect x="${(i * bw).toFixed(2)}" y="0" width="${bw.toFixed(2)}" height="${H}" fill="transparent" data-tip="${esc(`${fmtClock(b.from)} – ${fmtClock(b.to)}\n${fmtUsd(b.cost)} · ${fmtTok(b.tokens)} tok · ${b.steps} 步${top ? '\n' + top : ''}`)}"></rect>`;
  }).join('');
  box.innerHTML = `
    <div class="section-head">
      <h3 class="section-title">${esc(L('花费时间线', 'Spend Timeline'))}</h3><span class="spacer"></span>
      <span class="section-note num">${esc(L(`柱：区间花费 · 线：累计 ${fmtUsd(finalCum)}`, `Bars: bucket spend · Line: cumulative ${fmtUsd(finalCum)}`))}</span>
    </div>
    <svg class="timeline" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="花费时间线">
      <line class="grid" x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}" vector-effect="non-scaling-stroke"></line>
      <line class="grid" x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" vector-effect="non-scaling-stroke" stroke-dasharray="2 3"></line>
      ${bars}
      <polyline class="cum" points="${pts.join(' ')}" vector-effect="non-scaling-stroke"></polyline>
    </svg>
    <div class="timeline-axis num"><span>${esc(fmtClock(t0))}</span><span>${esc(fmtDuration(span / 1000))}</span><span>${esc(fmtClock(t1))}</span></div>`;
}

function renderTimeline() {
  const d = currentDetail();
  const view = d ? computeDetailView(d) : null;
  renderTimelineBox($('timeline'), view?.activeTimeline || []);
}

/* ------------------------------------------------------------------ */
/* Highlight sync (donut <-> legend <-> stack bar <-> worker cards)     */
/* ------------------------------------------------------------------ */
function applyHighlight() {
  const name = state.hl;
  const hero = $('hero');
  for (const sel of ['#donut', '#legend', '#workers', '#leader-slot']) {
    const el = hero.querySelector(sel);
    if (el) el.classList.toggle('dimming', !!name);
  }
  for (const el of hero.querySelectorAll('[data-w]')) el.classList.toggle('hl', !!name && el.dataset.w === name);
  const c = $('donut-center');
  const ctx = state.donutCtx;
  if (c && ctx) c.innerHTML = donutCenter(name, ctx.m, ctx.totalV, ctx.centerSub);
  const sid = state.hlSwarm;
  for (const el of document.querySelectorAll('#swarms [data-swarm]')) el.classList.toggle('hl', !!sid && el.dataset.swarm === sid);
}

/* ------------------------------------------------------------------ */
/* Tooltip                                                             */
/* ------------------------------------------------------------------ */
const tip = $('tip');
let tipTarget = null;
function showTip(target, x, y) {
  const text = target.getAttribute('data-tip');
  if (!text) return hideTip();
  if (tipTarget !== target) {
    const [head, ...rest] = text.split('\n');
    tip.innerHTML = `<b>${esc(head)}</b>${rest.length ? '<br>' + rest.map(esc).join('<br>') : ''}`;
    tipTarget = target;
  }
  tip.classList.add('show');
  const r = tip.getBoundingClientRect();
  let left = x + 12, top = y + 14;
  if (left + r.width > innerWidth - 6) left = Math.max(6, x - r.width - 10);
  if (top + r.height > innerHeight - 6) top = Math.max(6, y - r.height - 10);
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}
function hideTip() { tip.classList.remove('show'); tipTarget = null; }
document.addEventListener('pointermove', (e) => {
  const t = e.target.closest?.('[data-tip]');
  if (t && e.pointerType !== 'touch') showTip(t, e.clientX, e.clientY); else if (tipTarget) hideTip();
}, { passive: true });
document.addEventListener('pointerleave', hideTip);
addEventListener('scroll', hideTip, { passive: true, capture: true });

/* ------------------------------------------------------------------ */
/* Drawer (pricing / tool definitions)                                 */
/* ------------------------------------------------------------------ */
async function openDrawer(mode = 'pricing') {
  state.drawerMode = ['toolDefs', 'sessions', 'genSessions'].includes(mode) ? mode : 'pricing';
  $('scrim').classList.remove('hidden');
  $('drawer').classList.remove('hidden');
  renderDrawer();
  if (state.drawerMode === 'toolDefs') {
    const inp = $('td-search');
    if (inp) inp.focus();
    else $('drawer-close').focus();
    return;
  }
  if (state.drawerMode === 'sessions') {
    const inp = $('sess-search');
    if (inp) inp.focus();
    else $('drawer-close').focus();
    return;
  }
  if (state.drawerMode === 'genSessions') {
    const inp = $('gen-search');
    if (inp) inp.focus();
    else $('drawer-close').focus();
    return;
  }
  $('drawer-close').focus();
  if (!state.pricing) {
    try { state.pricing = await getJson('/api/pricing'); } catch (e) { state.pricing = { error: e?.message || String(e) }; }
    if (!$('drawer').classList.contains('hidden') && state.drawerMode === 'pricing') renderDrawer();
  }
}
function closeDrawer() {
  const mode = state.drawerMode;
  $('scrim').classList.add('hidden');
  $('drawer').classList.add('hidden');
  const fallbackFocus = mode === 'toolDefs'
    ? document.querySelector('[data-act="open-tool-defs"]')
    : mode === 'sessions'
      ? document.querySelector('[data-act="open-sessions"]')
      : mode === 'genSessions'
        ? document.querySelector('[data-act="open-gen-sessions"]')
        : $('btn-info');
  (fallbackFocus || $('btn-info'))?.focus();
}
function renderGenSessionsDrawerList() {
  const host = $('gen-drawer-list');
  if (!host) return;
  const g = state.general;
  const all = g?.sessions || [];
  const m = state.genMetric === 'steps' ? 'cost' : state.genMetric;
  const q = state.genSearch.trim().toLowerCase();
  const list = all
    .filter((s) => state.genFilter === 'all' || (state.genFilter === 'swarm' ? s.isSwarm : !s.isSwarm))
    .filter((s) => !q || String(s.title || s.id || '').toLowerCase().includes(q) || String(s.id || '').toLowerCase().includes(q))
    .sort((a, b) => {
      if (state.genSort === 'quota') return num(b.estimatedWeeklyQuotaPct) - num(a.estimatedWeeklyQuotaPct);
      if (state.genSort === 'cost') return num(b.estimatedCostUsd) - num(a.estimatedCostUsd);
      if (state.genSort === 'tokens') return num(b.totalTokens) - num(a.totalTokens);
      return (b.isActiveConversation ? 1 : 0) - (a.isActiveConversation ? 1 : 0)
        || (parseTs(b.lastActiveAt) || 0) - (parseTs(a.lastActiveAt) || 0)
        || num(b.estimatedCostUsd) - num(a.estimatedCostUsd);
    });
  host.innerHTML = list.map((s, i) => genSessionCardRow(s, PALETTE[i % PALETTE.length], m, true)).join('')
    || `<div class="empty sm">${esc(L('没有匹配的会话', 'No matching sessions'))}</div>`;
}
function renderGenSessionsDrawer() {
  const titleEl = $('drawer-title');
  if (titleEl) titleEl.textContent = L('切换会话', 'Switch Session');
  const body = $('drawer-body');
  const all = state.general?.sessions || [];
  const filt = all.some((s) => s.isSwarm) && all.some((s) => !s.isSwarm)
    ? `<div class="segmented" role="group" aria-label="${esc(L('类型筛选', 'Filter sessions'))}">
        ${[['all', L('全部', 'All')], ['regular', L('常规', 'Chat')], ['swarm', 'Swarm']].map(([k, l]) =>
          `<button type="button" data-gen-filter="${k}" aria-pressed="${state.genFilter === k}">${esc(l)}</button>`
        ).join('')}
      </div>`
    : '';
  body.innerHTML = `
    <div class="td-toolbar">
      <div class="td-toolbar-row">
        <input id="gen-search" class="td-search" type="search" value="${esc(state.genSearch)}" placeholder="${esc(L('搜索会话标题或 ID…', 'Search session title or ID…'))}" aria-label="${esc(L('搜索会话', 'Search sessions'))}">
      </div>
      <div class="td-toolbar-row">
        <div class="segmented" role="group" aria-label="${esc(L('排序方式', 'Sort sessions'))}">
          ${[['recent', L('最近活跃', 'Recent')], ['quota', L('按额度', 'Quota')], ['cost', L('按费用', 'Cost')], ['tokens', L('按 Token', 'Tokens')]].map(([k, l]) => `<button type="button" data-gen-sort="${k}" aria-pressed="${state.genSort === k}">${esc(l)}</button>`).join('')}
        </div>
        ${filt}
      </div>
    </div>
    <div id="gen-drawer-list" class="sess-drawer-list"></div>
  `;
  renderGenSessionsDrawerList();
}
function renderSessionsDrawerList() {
  const host = $('sess-drawer-list');
  if (!host) return;
  const all = swarmsAll();
  const list = all.filter((s) => state.swarmFilter === 'all' || (state.swarmFilter === 'swarm' ? s.kind !== 'subagent_tree' : s.kind === 'subagent_tree'));
  const m = state.metric;
  const q = state.sessionSearch.trim().toLowerCase();
  const rows = buildSessionRows(list, m)
    .filter(({ s }) => !q || String(s.title || s.id || '').toLowerCase().includes(q) || String(s.id || '').toLowerCase().includes(q))
    .sort((a, b) => {
      if (state.sessionSort === 'quota') return num(swarmEffectiveSummary(b.s).estimatedWeeklyQuotaPct) - num(swarmEffectiveSummary(a.s).estimatedWeeklyQuotaPct);
      if (state.sessionSort === 'cost') return num(swarmEffectiveSummary(b.s).estimatedCostUsd) - num(swarmEffectiveSummary(a.s).estimatedCostUsd);
      if (state.sessionSort === 'tokens') return num(swarmEffectiveSummary(b.s).totalTokens) - num(swarmEffectiveSummary(a.s).totalTokens);
      return (b.s.isActiveConversation ? 1 : 0) - (a.s.isActiveConversation ? 1 : 0)
        || (parseTs(b.s.lastActiveAt) || 0) - (parseTs(a.s.lastActiveAt) || 0)
        || b.v - a.v;
    });
  const colors = state.swarmColors || new Map();
  host.innerHTML = rows.map((r, i) => sessionCardRow(r, colors.get(r.s.id) || PALETTE[i % PALETTE.length], m, true)).join('')
    || `<div class="empty sm">${esc(L('没有匹配的会话', 'No matching sessions'))}</div>`;
}
function renderSessionsDrawer() {
  const titleEl = $('drawer-title');
  if (titleEl) titleEl.textContent = L('切换 Swarm', 'Switch Swarm');
  const body = $('drawer-body');
  const all = swarmsAll();
  const hasTrees = all.some((s) => s.kind === 'subagent_tree');
  const hasSwarms = all.some((s) => s.kind !== 'subagent_tree');
  const filt = hasTrees && hasSwarms ? `<div class="segmented" role="group" aria-label="${esc(L('类型筛选', 'Filter kind'))}">
      ${[['all', L('全部', 'All')], ['swarm', 'Swarm'], ['subagent_tree', L('子代理', 'Subagent')]].map(([k, l]) => `<button type="button" data-swarm-filter="${k}" aria-pressed="${state.swarmFilter === k}">${l}</button>`).join('')}
    </div>` : '';
  body.innerHTML = `
    <div class="td-toolbar">
      <div class="td-toolbar-row">
        <input id="sess-search" class="td-search" type="search" value="${esc(state.sessionSearch)}" placeholder="${esc(L('搜索会话标题或 ID…', 'Search session title or ID…'))}" aria-label="${esc(L('搜索会话', 'Search sessions'))}">
      </div>
      <div class="td-toolbar-row">
        <div class="segmented" role="group" aria-label="${esc(L('排序方式', 'Sort sessions'))}">
          ${[['recent', L('最近活跃', 'Recent')], ['quota', L('按额度', 'Quota')], ['cost', L('按费用', 'Cost')], ['tokens', L('按 Token', 'Tokens')]].map(([k, l]) => `<button type="button" data-sess-sort="${k}" aria-pressed="${state.sessionSort === k}">${esc(l)}</button>`).join('')}
        </div>
        ${filt}
      </div>
    </div>
    <div id="sess-drawer-list" class="sess-drawer-list"></div>
  `;
  renderSessionsDrawerList();
}
function renderToolDefsDrawerList() {
  const host = $('td-drawer-list');
  if (!host) return;
  const td = state.context?.toolDefinitions;
  if (!td) {
    host.innerHTML = `<div class="empty sm">${esc(L('暂无工具定义数据', 'No tool definition data'))}</div>`;
    return;
  }
  const q = state.tdSearch.trim().toLowerCase();
  const filt = state.tdFilter;

  if (state.tdView === 'groups') {
    const groups = (td.byGroup || []).filter((g) => {
      if (filt !== 'all' && g.kind !== filt) return false;
      if (q && !g.group.toLowerCase().includes(q) && !g.kind.toLowerCase().includes(q)) return false;
      return true;
    });
    const maxG = groups.length ? Math.max(...groups.map((g) => num(g.tokens)), 1) : 1;
    host.innerHTML = groups.map((g) => {
      const km = TD_KIND_META[g.kind] || { color: '#8a94a6', zh: g.kind, en: g.kind };
      const kLabel = isEn() ? km.en : km.zh;
      const barPct = clamp((num(g.tokens) / maxG) * 100, 0, 100);
      return `<div class="td-group-row" data-tip="${esc(`${g.group} · ${kLabel}\n${fmtInt(g.count)} 项 · ~${fmtInt(g.tokens)} tok (${fmtPct(g.percent)}%)`)}">
        <span class="badge" style="color:${km.color};background:color-mix(in srgb,${km.color} 14%,transparent)">${esc(kLabel)}</span>
        <span class="td-main">
          <span class="td-name">${esc(g.group)}</span>
          <span class="td-group num">${fmtInt(g.count)} ${esc(L('项', 'items'))}</span>
        </span>
        <span class="td-val num">${fmtTok(g.tokens)} <span class="muted">(${fmtPct(g.percent)}%)</span></span>
        <span class="bar"><i style="width:${barPct}%;background:${km.color}"></i></span>
      </div>`;
    }).join('') || `<div class="empty sm">${esc(L('没有匹配的插件或分组', 'No matching groups'))}</div>`;
    return;
  }

  const items = (td.items || []).filter((it) => {
    if (filt !== 'all' && it.kind !== filt) return false;
    if (q) {
      const hay = `${it.name} ${it.group} ${it.description || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const maxTok = items.length ? Math.max(...items.map((x) => num(x.tokens)), 1) : 1;
  host.innerHTML = items.map((it) => tdRowHtml(it, maxTok, true)).join('')
    || `<div class="empty sm">${esc(L('没有匹配的工具定义', 'No matching tool definitions'))}</div>`;
}

function renderToolDefsDrawer() {
  const titleEl = $('drawer-title');
  if (titleEl) titleEl.textContent = L('工具定义明细', 'All Tool Definitions');
  const body = $('drawer-body');
  const td = state.context?.toolDefinitions;
  if (!td) {
    body.innerHTML = `<div class="empty sm">${esc(L('当前会话暂无工具定义统计', 'No tool definition data for this conversation'))}</div>`;
    return;
  }
  const c = td.counts || {};
  const kindTabs = [
    ['all', `${L('全部', 'All')} ${fmtInt(c.total || 0)}`],
    ['skill', `${L('技能', 'Skill')} ${fmtInt(c.skill || 0)}`],
    ['builtin_tool', `${L('内置', 'Built-in')} ${fmtInt(c.builtin_tool || 0)}`],
    ['rule', `${L('规则', 'Rule')} ${fmtInt(c.rule || 0)}`],
    ['mcp', `MCP ${fmtInt(c.mcp || 0)}`],
  ];
  body.innerHTML = `
    <div class="td-kpis num">
      <div class="ctx-kpi">
        <span class="k">${esc(L('定义总数', 'Definitions'))}</span>
        <span class="v">${fmtInt(c.total)}</span>
        <span class="s">${esc(L(`${fmtInt(c.skill)} 技能 · ${fmtInt(c.builtin_tool)} 内置 · ${fmtInt(c.rule)} 规则 · ${fmtInt(c.mcp)} MCP`, `${fmtInt(c.skill)} skills · ${fmtInt(c.builtin_tool)} built-in · ${fmtInt(c.rule)} rules · ${fmtInt(c.mcp)} MCP`))}</span>
      </div>
      <div class="ctx-kpi">
        <span class="k">${esc(L('定义总占用', 'Total Overhead'))}</span>
        <span class="v">${fmtTok(td.totalTokens)} tok</span>
        <span class="s">${esc(L(`占上下文 ${fmtPct(td.shareOfContextPercent)}% · 占上限 ${fmtPct(td.shareOfLimitPercent)}%`, `${fmtPct(td.shareOfContextPercent)}% of ctx · ${fmtPct(td.shareOfLimitPercent)}% of limit`))}</span>
      </div>
    </div>
    <div class="td-toolbar">
      <div class="td-toolbar-row">
        <div class="segmented" role="group" aria-label="${esc(L('视图模式', 'View mode'))}">
          <button type="button" data-td-view="items" aria-pressed="${state.tdView === 'items'}">${esc(L('按单项', 'By Item'))}</button>
          <button type="button" data-td-view="groups" aria-pressed="${state.tdView === 'groups'}">${esc(L('按插件分组', 'By Plugin'))}</button>
        </div>
        <input id="td-search" class="td-search" type="search" value="${esc(state.tdSearch)}" placeholder="${esc(L('搜索工具 / 技能 / 插件名…', 'Filter tool, skill, or plugin…'))}" aria-label="${esc(L('搜索工具定义', 'Search tool definitions'))}">
      </div>
      <div class="segmented" role="group" aria-label="${esc(L('类型筛选', 'Kind filter'))}">
        ${kindTabs.map(([k, lbl]) => `<button type="button" data-td-filter="${k}" aria-pressed="${state.tdFilter === k}">${esc(lbl)}</button>`).join('')}
      </div>
    </div>
    <div id="td-drawer-list" class="td-drawer-list"></div>
    <div class="metric-hint">${esc(L('说明：技能与规则按磁盘/LS 注入文本实测估算（技能列表仅注入名称与简介，完整正文按需读取）；内置工具与 MCP 按参数规模参考估算。', 'Skills & rules are measured from injected headers/files (skill bodies load on demand); built-in tools & MCP servers use schema size estimates.'))}</div>
  `;
  renderToolDefsDrawerList();
}

function renderDrawer() {
  if (state.drawerMode === 'toolDefs') {
    renderToolDefsDrawer();
    return;
  }
  if (state.drawerMode === 'sessions') {
    renderSessionsDrawer();
    return;
  }
  if (state.drawerMode === 'genSessions') {
    renderGenSessionsDrawer();
    return;
  }
  const titleEl = $('drawer-title');
  if (titleEl) titleEl.textContent = L('估算说明 · 计价权重', 'Pricing & Estimation');
  const p = state.pricing;
  const body = $('drawer-body');
  const d = currentDetail();
  const used = new Set();
  for (const w of d?.workers || []) { if (w.model) used.add(w.model.toLowerCase()); for (const mm of w.modelsUsed || []) used.add(String(mm).toLowerCase()); }
  for (const s of swarmsAll()) for (const mm of s.models || []) used.add(String(mm).toLowerCase());
  const isUsed = (m) => [m.id, m.label, ...(m.aliases || [])].some((x) => x && used.has(String(x).toLowerCase()));
  const rules = p?.estimationRules || {};
  const legend = `<section>
      <h3>${esc(L('数据来源标记', 'Data Source Badges'))}</h3>
      <ul style="list-style:none;padding:0;display:flex;flex-direction:column;gap:6px">
        <li>${srcBadge('exact')} ${esc(L('来自 transcript 中 PLANNER_RESPONSE 的精确 usage（input / cache_read / output）。', 'Exact usage fields (input / cache_read / output) from PLANNER_RESPONSE transcripts.'))}</li>
        <li>${srcBadge('mixed')} ${esc(L('同一 Worker / Swarm 中精确计数与估算步骤并存。', 'Mix of exact usage and estimated steps in the same Worker/Swarm.'))}</li>
        <li>${srcBadge('estimated')} ${esc(L(`无 usage 字段时按字符估算：CJK ≈ ${rules.cjkCharsPerToken ?? 1.5} 字/Token，拉丁字符 ≈ ${rules.latinCharsPerToken ?? 4} 字/Token。`, `Fallback character estimate: CJK ~${rules.cjkCharsPerToken ?? 1.5} ch/tok, Latin ~${rules.latinCharsPerToken ?? 4} ch/tok.`))}</li>
      </ul>
    </section>
    <section>
      <h3>${esc(L('计算口径', 'Methodology'))}</h3>
      <ul>
        <li>${esc(L(`费用 = Input × 输入单价 + Cache Read × 缓存单价 + Output × 输出单价（每 1M Token，${p?.currency || 'USD'}）。`, `Cost = Input × input rate + Cache Read × cache rate + Output × output rate (per 1M tokens, ${p?.currency || 'USD'}).`))}</li>
        <li>${esc(L(`额度估算（额度 %）：按公式 Σ[(I−C)·P_in + C·P_in·α + (O+R)·P_out]（α = ${p?.quotaFormula?.alpha ?? 0.1}；transcript 的 input_tokens 已扣除缓存，output_tokens 已包含思考），再按本机官方快照周期实测汇率（当前 Gemini 1% 周额 ≈ ${((d?.quotaCalibration?.gemini || state.overview?.quotaCalibration?.gemini || state.general?.quotaCalibration?.gemini)?.weightUsdPerWeeklyPct) ? '$' + (d?.quotaCalibration?.gemini || state.overview?.quotaCalibration?.gemini || state.general?.quotaCalibration?.gemini).weightUsdPerWeeklyPct.toFixed(2) : '$1.20'}，5h ≈ 周额 × 4）折算。`, `Quota % estimate: Σ[(I−C)·P_in + C·P_in·α + (O+R)·P_out] (α = ${p?.quotaFormula?.alpha ?? 0.1}; transcript input_tokens is already uncached and output_tokens includes thinking), converted via live pool-calibrated rates (~4× 5h per weekly %).`))}</li>
        <li>${esc(L(`Total Token = Input + Cache Read + Output。${rules.thinkingIncludedInExactOutput !== false ? 'Thinking 已包含在精确 Output 中，单独展示时仅为估算拆分，不重复计费。' : ''}`, `Total Tokens = Input + Cache Read + Output.${rules.thinkingIncludedInExactOutput !== false ? ' Thinking is already included in exact Output (not double-counted).' : ''}`))}</li>
        <li>${esc(L('占比 = Worker（或 Swarm）数值 ÷ 所在 Swarm（或全部 Swarm）合计。', 'Share % = Worker (or Swarm) metric divided by Swarm (or global) total.'))}</li>
        <li>${L('所有金额均为<strong>估算</strong>，与实际账单可能存在差异。', 'All dollar figures are <strong>estimates</strong> and may differ from official billing.')}</li>
      </ul>
    </section>`;
  if (!p) { body.innerHTML = legend + `<section><h3>${esc(L('模型单价', 'Model Rates'))}</h3><span class="skel skel-line" style="width:100%;height:120px"></span></section>`; return; }
  if (p.error) { body.innerHTML = legend + `<section><h3>${esc(L('模型单价', 'Model Rates'))}</h3><div class="banner"><span class="banner-text">${esc(L('无法加载 /api/pricing：', 'Failed to load /api/pricing: '))}${esc(p.error)}</span><button type="button" class="ghost-btn" data-act="reload-pricing">${esc(L('重试', 'Retry'))}</button></div></section>`; return; }
  const models = [...(p.models || [])].sort((a, b) => (isUsed(b) - isUsed(a)) || String(a.family).localeCompare(String(b.family)) || num(b.outputPer1M) - num(a.outputPer1M));
  const n2 = (v) => (Number.isFinite(+v) ? '$' + (+v).toFixed(+v < 1 ? 3 : 2) : '—');
  body.innerHTML = legend + `<section>
      <h3>${esc(L('模型单价', 'Model Rates'))} <span class="faint" style="font-weight:400">USD / 1M Token</span></h3>
      ${p.notes ? `<p>${esc(p.notes)}</p>` : ''}
      <div class="ptable-wrap"><table class="ptable num">
        <thead><tr><th>${esc(L('模型', 'Model'))}</th><th>Input</th><th>Cache</th><th>Output</th><th>Thinking</th></tr></thead>
        <tbody>${models.map((m) => `<tr class="${isUsed(m) ? 'used' : ''}${/default|fallback/i.test(m.id) ? ' default' : ''}" title="${esc([m.id, ...(m.aliases || [])].join(', '))}">
          <td><span style="display:inline-flex;align-items:center;gap:6px"><span class="swatch round" style="background:${familyColor(m.family)}"></span>${esc(m.label || m.id)}${isUsed(m) ? ` <span class="badge active">${esc(L('使用中', 'In use'))}</span>` : ''}</span>${m.tier ? `<div class="faint" style="font-size:10px">${esc(m.tier)}</div>` : ''}</td>
          <td>${n2(m.inputPer1M)}</td><td>${n2(m.cacheReadPer1M)}</td><td>${n2(m.outputPer1M)}</td><td>${n2(m.thinkingPer1M)}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </section>`;
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */
document.addEventListener('click', (e) => {
  const t = e.target;
  const tabBtn = t.closest('[data-tab]');
  if (tabBtn) { switchTab(tabBtn.dataset.tab); return; }
  const sw = t.closest('[data-select-swarm]');
  if (sw) { selectSwarm(sw.dataset.selectSwarm); return; }
  const dsw = t.closest('[data-drawer-select-swarm]');
  if (dsw) { selectSwarm(dsw.dataset.drawerSelectSwarm); closeDrawer(); return; }
  const met = t.closest('[data-metric]');
  if (met) { state.metric = met.dataset.metric; savePrefs(); render(); return; }
  const sr = t.closest('[data-swarm-round]');
  if (sr && !sr.disabled) { switchSwarmRound(sr.dataset.swarmRound); return; }
  const qp = t.closest('[data-qh-pool]');
  if (qp) {
    const np = qp.dataset.qhPool;
    if (np !== state.qhPool) {
      state.qhPool = np;
      state.quotaHistory = null;
      savePrefs();
      renderQuotaHistory();
      loadQuotaHistory(false).then(() => renderQuotaHistory());
    }
    return;
  }
  const qr = t.closest('[data-qh-range]');
  if (qr) {
    const nr = qr.dataset.qhRange;
    if (nr !== state.qhRange) {
      state.qhRange = nr;
      if (nr !== 'cycles' && state.qhMetric === 'fiveHourPct') state.qhMetric = 'weeklyPct';
      state.quotaHistory = null;
      savePrefs();
      renderQuotaHistory();
      loadQuotaHistory(false).then(() => renderQuotaHistory());
    }
    return;
  }
  const qm = t.closest('[data-qh-metric]');
  if (qm) {
    state.qhMetric = qm.dataset.qhMetric;
    savePrefs();
    renderQuotaHistory();
    return;
  }
  const sf = t.closest('[data-swarm-filter]');
  if (sf) {
    state.swarmFilter = sf.dataset.swarmFilter;
    render();
    if (!$('drawer').classList.contains('hidden') && state.drawerMode === 'sessions') renderSessionsDrawer();
    return;
  }
  const tw = t.closest('[data-toggle-worker]');
  if (tw) {
    const n = tw.dataset.toggleWorker;
    if (state.expanded.has(n)) state.expanded.delete(n); else state.expanded.add(n);
    renderHero(); applyHighlight(); return;
  }
  const leg = t.closest('.legend-item[data-w], #donut [data-w]');
  if (leg) {
    const n = leg.dataset.w;
    if (n === '__others__') {
      state.othersExpanded = true;
      renderHero(); applyHighlight();
      document.querySelector('#workers .worker-others')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    state.expanded.add(n);
    renderHero(); applyHighlight();
    const card = [...document.querySelectorAll('#leader-slot .worker, #workers .worker')].find((el) => el.dataset.w === n);
    card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  const act = t.closest('[data-act]');
  if (act?.dataset.act === 'toggle-others') {
    state.othersExpanded = !state.othersExpanded;
    renderHero(); applyHighlight();
    return;
  }
  if (act?.dataset.act === 'toggle-low-cache') {
    state.lowCacheOnly = !state.lowCacheOnly;
    renderHero(); applyHighlight();
    return;
  }
  if (act?.dataset.act === 'toggle-round-picker') {
    state.roundPickerOpen = !state.roundPickerOpen;
    renderHero(); applyHighlight();
    return;
  }
  const rsort = t.closest('[data-round-sort]');
  if (rsort) {
    state.roundSort = rsort.dataset.roundSort === 'top' ? 'top' : 'recent';
    renderHero(); applyHighlight();
    return;
  }
  const rpick = t.closest('[data-pick-round]');
  if (rpick) {
    switchSwarmRound(rpick.dataset.pickRound);
    return;
  }
  if (state.roundPickerOpen && !t.closest('.round-bar')) {
    state.roundPickerOpen = false;
    renderHero(); applyHighlight();
  }
  if (act?.dataset.act === 'retry') { refresh({ force: true }); return; }
  if (act?.dataset.act === 'reload-pricing') { state.pricing = null; openDrawer('pricing'); return; }
  if (act?.dataset.act === 'open-tool-defs') { openDrawer('toolDefs'); return; }
  if (act?.dataset.act === 'open-sessions') { openDrawer('sessions'); return; }
  if (act?.dataset.act === 'open-gen-sessions') { openDrawer('genSessions'); return; }
  const gsel = t.closest('[data-gen-select]');
  if (gsel) {
    const nid = gsel.dataset.genSelect;
    if (nid && nid !== state.genSessionId) {
      state.genSessionId = nid;
      loadGeneral(false).then(() => renderGeneralTab());
    }
    return;
  }
  const gdsel = t.closest('[data-gen-drawer-select]');
  if (gdsel) {
    const nid = gdsel.dataset.genDrawerSelect;
    closeDrawer();
    if (nid && nid !== state.genSessionId) {
      state.genSessionId = nid;
      loadGeneral(false).then(() => renderGeneralTab());
    }
    return;
  }
  const gfilt = t.closest('[data-gen-filter]');
  if (gfilt) {
    state.genFilter = gfilt.dataset.genFilter;
    renderGeneralSessions();
    if (!$('drawer').classList.contains('hidden') && state.drawerMode === 'genSessions') renderGenSessionsDrawer();
    return;
  }
  const gmet = t.closest('[data-gen-metric]');
  if (gmet) {
    state.genMetric = gmet.dataset.genMetric;
    savePrefs();
    renderGeneralDetail();
    renderGeneralSessions();
    return;
  }
  const gsort = t.closest('[data-gen-sort]');
  if (gsort) { state.genSort = gsort.dataset.genSort; renderGenSessionsDrawer(); return; }
  const ss = t.closest('[data-sess-sort]');
  if (ss) { state.sessionSort = ss.dataset.sessSort; renderSessionsDrawer(); return; }
  const tdv = t.closest('[data-td-view]');
  if (tdv) { state.tdView = tdv.dataset.tdView; renderToolDefsDrawer(); return; }
  const tdf = t.closest('[data-td-filter]');
  if (tdf) { state.tdFilter = tdf.dataset.tdFilter; renderToolDefsDrawer(); return; }
  const qsz = t.closest('[data-qsize]');
  if (qsz) { updateSettings({ quotaWidgetSize: qsz.dataset.qsize }); return; }
  const lg = t.closest('[data-lang]');
  if (lg) { updateSettings({ language: lg.dataset.lang }); return; }
  if (t.closest('[data-dock-expand]')) { updateSettings({ quotaWidgetSize: 'compact' }); return; }
  if (t.closest('[data-dock-collapse]')) { updateSettings({ quotaWidgetSize: 'mini' }); return; }
  // Close settings popover when clicking outside the popover and its trigger button.
  if (state.settingsOpen && !t.closest('#settings-pop') && !t.closest('#btn-settings')) {
    setSettingsOpen(false);
  }
});
document.addEventListener('toggle', (e) => {
  if (e.target.id === 'qd-models-det') state.modelsOpen = e.target.open;
}, true);
document.addEventListener('input', (e) => {
  if (e.target.id === 'td-search') {
    state.tdSearch = e.target.value || '';
    renderToolDefsDrawerList();
  } else if (e.target.id === 'sess-search') {
    state.sessionSearch = e.target.value || '';
    renderSessionsDrawerList();
  } else if (e.target.id === 'gen-search') {
    state.genSearch = e.target.value || '';
    renderGenSessionsDrawerList();
  }
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'sort') { state.sort = e.target.value; savePrefs(); renderHero(); applyHighlight(); }
  else if (e.target.id === 'opt-include-leader') { state.includeLeader = !!e.target.checked; savePrefs(); render(); }
  else if (e.target.id === 'opt-weekly') updateSettings({ showWeeklyQuota: !!e.target.checked });
  else if (e.target.id === 'opt-show-claude-gpt') {
    state.showClaudeGpt = !!e.target.checked;
    if (!state.showClaudeGpt && state.qhPool === 'claude') state.qhPool = 'gemini';
    savePrefs();
    state.details.clear();
    state.detailErr.clear();
    state.general = null;
    state.quotaHistory = null;
    refresh({ force: true });
  }
});
function setSettingsOpen(open) {
  state.settingsOpen = !!open;
  $('settings-pop').classList.toggle('hidden', !state.settingsOpen);
  $('btn-settings').setAttribute('aria-expanded', String(state.settingsOpen));
  if (state.settingsOpen) syncSettingsUI();
}
$('btn-settings').addEventListener('click', (e) => {
  e.stopPropagation();
  setSettingsOpen(!state.settingsOpen);
});
$('sp-close').addEventListener('click', () => { setSettingsOpen(false); $('btn-settings').focus(); });
$('hero').addEventListener('pointerover', (e) => {
  const el = e.target.closest('[data-w]');
  const n = el ? el.dataset.w : null;
  if (n !== state.hl) { state.hl = n; applyHighlight(); }
});
$('hero').addEventListener('pointerleave', () => { if (state.hl) { state.hl = null; applyHighlight(); } });
$('swarms').addEventListener('pointerover', (e) => {
  const el = e.target.closest('[data-swarm]');
  const n = el ? el.dataset.swarm : null;
  if (n !== state.hlSwarm) { state.hlSwarm = n; applyHighlight(); }
});
$('swarms').addEventListener('pointerleave', () => { if (state.hlSwarm) { state.hlSwarm = null; applyHighlight(); } });

function exportSnapshotJson() {
  try {
    const payload = {
      exportedAt: new Date().toISOString(),
      tab: state.tab,
      includeLeader: state.includeLeader,
      showClaudeGpt: state.showClaudeGpt,
      overview: state.overview,
      general: state.general,
      swarmDetail: currentDetail() || null,
      quotaHistory: state.quotaHistory,
      context: state.context,
    };
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fname = `swarm-cost-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch { /* ignore export failure */ }
}

$('btn-refresh').addEventListener('click', () => refresh({ force: true }));
$('btn-export')?.addEventListener('click', exportSnapshotJson);
$('banner-retry').addEventListener('click', () => refresh({ force: true }));
$('btn-pause').addEventListener('click', () => {
  state.paused = !state.paused;
  savePrefs();
  syncPauseBtn();
  if (state.paused) clearTimeout(state.timer); else refresh();
  setLive();
});
function syncPauseBtn() {
  const b = $('btn-pause');
  if (!b) return;
  b.setAttribute('aria-pressed', String(state.paused));
  const label = state.paused ? L('恢复自动刷新', 'Resume auto-refresh') : L('暂停自动刷新', 'Pause auto-refresh');
  b.title = label; b.setAttribute('aria-label', label);
  b.innerHTML = icon(state.paused ? 'i-play' : 'i-pause');
}
const iv = $('interval');
if (![...iv.options].some((o) => +o.value === state.intervalMs)) state.intervalMs = 5000;
iv.value = String(state.intervalMs);
iv.addEventListener('change', () => { state.intervalMs = +iv.value; savePrefs(); setLive(); schedule(); if (state.tab === 'swarm' && state.swarmRound !== 'all') renderHero(); });
$('btn-info').addEventListener('click', () => openDrawer('pricing'));
$('drawer-close').addEventListener('click', closeDrawer);
$('scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.roundPickerOpen) { state.roundPickerOpen = false; renderHero(); applyHighlight(); return; }
    if (state.settingsOpen) { setSettingsOpen(false); $('btn-settings').focus(); return; }
    if (!$('drawer').classList.contains('hidden')) { closeDrawer(); return; }
  } else if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey && !/input|select|textarea/i.test(e.target.tagName)) {
    refresh({ force: true });
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !state.paused && Date.now() - state.lastOk > state.intervalMs) refresh();
});

function showFatalError(msg) {
  try {
    const sk = $('skeleton');
    if (sk) sk.classList.add('hidden');
    const b = $('banner');
    const bt = $('banner-text');
    if (b && bt) {
      bt.textContent = `前端加载异常：${msg}`;
      b.classList.remove('hidden');
    }
    const lab = $('live-label');
    if (lab) lab.textContent = '错误';
  } catch { /* ignore */ }
}
window.addEventListener('error', (e) => {
  if (state.firstLoad) showFatalError(e?.message || '脚本错误');
});
window.addEventListener('unhandledrejection', (e) => {
  if (state.firstLoad) showFatalError(e?.reason?.message || String(e?.reason || '未处理的异步错误'));
});

try {
  syncPauseBtn();
  syncSettingsUI();
  loadSettings();
  refresh();
} catch (err) {
  showFatalError(err?.message || String(err));
}
})();
