/**
 * Read-only local scanner for Antigravity native Swarms, worker transcripts,
 * standalone subagent trees, and optional Language Server account quotas.
 *
 * Zero external dependencies (Node.js v24 built-ins only).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  FIVE_HOUR_TO_WEEKLY_RATIO,
  QUOTA_CACHE_ALPHA,
  computeStepCost,
  computeStepQuotaWeight,
  estimateTokensFromText,
  formatModelLabel,
  resolveModelPricing,
  roundPercent,
  roundUsd,
} from './pricing.mjs';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const QUOTA_ERROR_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const SCAN_TTL_MS = 2500;
const QUOTA_TTL_MS = 15000;
const SUMMARIES_TTL_MS = 15000;
const TOOL_DEFS_TTL_MS = 30000;
const QUOTA_TIMEOUT_MS = 1500;
const COMPLETED_IDLE_MS = 30 * 60 * 1000;
const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_RESET_THRESHOLD_SEC = 6 * 3600;
const MAX_TIMELINE_POINTS = 120;
const MAX_TRANSCRIPT_CACHE = 1000;
const MAX_CONTEXT_CACHE = 64;

const transcriptCache = new Map(); // path -> { statKey, analysis }
const contextCache = new Map();    // path -> { statKey, payload }
const scanCaches = {
  gemini: { builtAt: 0, appDataDirs: [], swarmsById: new Map(), orderedIds: [], claimedConvIds: new Set(), weeklyLocalUsage: null },
  all: { builtAt: 0, appDataDirs: [], swarmsById: new Map(), orderedIds: [], claimedConvIds: new Set(), weeklyLocalUsage: null },
};
let calibrationCache = { key: '', value: null };

function isClaudeGptModel(model) {
  const s = String(model || '');
  if (!s || s === 'unknown') return false;
  const fam = resolveModelPricing(s).family;
  if (fam === 'claude' || fam === 'gpt') return true;
  return /\b(claude|opus|sonnet|haiku|gpt)\b/i.test(s);
}

function roundQuotaPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}
let quotaCache = { fetchedAtMs: 0, payload: null };
let summariesCache = { fetchedAtMs: 0, map: new Map() };
let toolDefsCache = { fetchedAtMs: 0, items: null };

function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function safeStat(filePath) {
  try {
    const s = statSync(filePath);
    return { mtimeMs: s.mtimeMs, size: s.size, isFile: s.isFile(), isDir: s.isDirectory() };
  } catch {
    return null;
  }
}

function safeReadUtf8(filePath) {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function toIso(msOrStr) {
  if (typeof msOrStr === 'number' && Number.isFinite(msOrStr) && msOrStr > 0) {
    return new Date(msOrStr).toISOString();
  }
  if (typeof msOrStr === 'string' && msOrStr.trim()) {
    const parsed = Date.parse(msOrStr.includes('T') ? msOrStr : msOrStr.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function toMs(isoOrStr) {
  if (typeof isoOrStr === 'number' && Number.isFinite(isoOrStr)) return isoOrStr;
  if (typeof isoOrStr !== 'string' || !isoOrStr.trim()) return 0;
  const parsed = Date.parse(isoOrStr.includes('T') ? isoOrStr : isoOrStr.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 */
export function findAppDataDirs() {
  const candidates = [];

  if (process.env.SWARM_COST_APP_DATA_DIR) {
    candidates.push(process.env.SWARM_COST_APP_DATA_DIR);
  }

  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    candidates.push(process.env.ANTIGRAVITY_APP_DATA_DIR);
  }

  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        candidates.push(dirname(d));
        break;
      }
    }
  }

  // Fallback: scan ~/.gemini/<product> directories that contain a brain/ folder.
  if (candidates.length === 0) {
    const geminiRoot = join(homedir(), '.gemini');
    for (const entry of safeReaddir(geminiRoot).sort()) {
      candidates.push(join(geminiRoot, entry));
    }
  }

  const seen = new Set();
  const valid = [];
  for (const dir of candidates) {
    const resolved = resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    if (existsSync(join(resolved, 'brain'))) {
      seen.add(key);
      valid.push(resolved);
    }
  }
  return valid;
}

function roleOf(name, member) {
  const r = typeof member?.role === 'string' ? member.role.trim() : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/i.exec(String(name || ''));
  return match ? match[1].toLowerCase() : r || 'worker';
}

function turnEnded(steps) {
  const results = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const waitIdx = calls.findIndex((c) => c?.name === 'swarm_wait');
    return waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === 'DONE';
  }
  return false;
}

function extractUserPromptSnippet(content) {
  if (typeof content !== 'string' || !content) return '';
  const stripped = content.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '').trim();
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(stripped);
  const raw = match ? match[1] : stripped;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 56 ? `${clean.slice(0, 55).trimEnd()}…` : clean;
}

function serializeToolCalls(calls) {
  if (!Array.isArray(calls) || calls.length === 0) return '';
  try {
    return JSON.stringify(calls);
  } catch {
    return '';
  }
}

/**
 * Analyze one conversation's `transcript.jsonl` with mtime+size caching.
 */
function analyzeTranscript(appData, convId, fallbackModel = '') {
  if (!appData || !convId || !ID_RE.test(convId)) return null;
  const trPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const st = safeStat(trPath);
  if (!st || !st.isFile) return null;

  const statKey = `${st.mtimeMs}:${st.size}:${fallbackModel}`;
  const hit = transcriptCache.get(trPath);
  if (hit && hit.statKey === statKey) return hit.analysis;

  const rawText = safeReadUtf8(trPath);
  if (rawText == null) return null;

  const lines = rawText.split('\n');
  const parsedSteps = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') parsedSteps.push(obj);
    } catch {
      // Ignore torn final line while transcript is actively being appended.
    }
  }

  let steps = parsedSteps.length;
  let plannerSteps = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let thinkingTokens = 0;
  let outputTokens = 0;
  let inputUsd = 0;
  let cacheReadUsd = 0;
  let outputUsd = 0;
  let quotaWeightUsd = 0;
  let hasClaudeGptSteps = false;
  let exactSteps = 0;
  let estimatedSteps = 0;
  let startedMs = 0;
  let lastActiveMs = 0;
  let firstUserPrompt = '';
  let lastModel = fallbackModel || '';
  let runningContextEst = 1800; // Baseline system prompt overhead for fallback estimation.

  const modelsUsedSet = new Set();
  const modelStats = new Map();
  const timelineEvents = [];
  const userTurns = [];
  const stepTimestamps = [];
  const subagentConvIds = new Set();
  let sawSubagentInvoke = false;

  for (let i = 0; i < parsedSteps.length; i++) {
    const step = parsedSteps[i];
    if (Number.isFinite(step.step_index)) {
      steps = Math.max(steps, step.step_index + 1);
    }

    const tsMs = toMs(step.created_at);
    if (tsMs > 0) {
      if (!startedMs || tsMs < startedMs) startedMs = tsMs;
      if (tsMs > lastActiveMs) lastActiveMs = tsMs;
    }
    const effectiveTsMs = tsMs || lastActiveMs || st.mtimeMs || 0;
    if (effectiveTsMs > 0) {
      stepTimestamps.push(effectiveTsMs);
    }

    if (step.type === 'USER_INPUT') {
      const promptSnippet =
        typeof step.content === 'string' ? extractUserPromptSnippet(step.content) : '';
      if (!firstUserPrompt && promptSnippet) {
        firstUserPrompt = promptSnippet;
      }
      if (effectiveTsMs > 0) {
        userTurns.push({
          index: userTurns.length + 1,
          timestampMs: effectiveTsMs,
          timestamp: toIso(effectiveTsMs),
          prompt: promptSnippet,
        });
      }
      runningContextEst += estimateTokensFromText(step.content || '');
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE') {
      runningContextEst += estimateTokensFromText(step.content || '');
      continue;
    }

    if (step.type === 'GENERIC') {
      const contentStr = typeof step.content === 'string' ? step.content : '';
      runningContextEst += Math.min(25000, estimateTokensFromText(contentStr));
      if (sawSubagentInvoke && contentStr) {
        const matches = contentStr.match(UUID_RE) || [];
        for (const candidate of matches) {
          const lower = candidate.toLowerCase();
          if (lower !== convId.toLowerCase()) {
            subagentConvIds.add(lower);
          }
        }
      }
      continue;
    }

    if (step.type !== 'PLANNER_RESPONSE') continue;

    plannerSteps++;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    toolCalls += calls.length;
    if (calls.some((tc) => tc?.name === 'invoke_subagent')) {
      sawSubagentInvoke = true;
    }

    const stepModel =
      (typeof step.model === 'string' && step.model.trim()) ||
      lastModel ||
      fallbackModel ||
      'unknown';
    if (stepModel && stepModel !== 'unknown') {
      lastModel = stepModel;
    }
    modelsUsedSet.add(stepModel);

    const hasExactInput = Number.isFinite(Number(step.input_tokens)) && step.input_tokens !== null && step.input_tokens !== undefined;
    const hasExactOutput = Number.isFinite(Number(step.output_tokens)) && step.output_tokens !== null && step.output_tokens !== undefined;
    const isExact = hasExactInput || hasExactOutput;

    let stepIn = 0;
    let stepCache = 0;
    let stepOut = 0;
    let stepThink = 0;

    if (isExact) {
      exactSteps++;
      stepIn = Math.max(0, Math.round(Number(step.input_tokens) || 0));
      stepCache = Math.max(0, Math.round(Number(step.cache_read_tokens) || 0));
      stepOut = Math.max(0, Math.round(Number(step.output_tokens) || 0));
      if (Number.isFinite(Number(step.thinking_tokens)) && step.thinking_tokens !== null && step.thinking_tokens !== undefined) {
        stepThink = Math.min(stepOut, Math.max(0, Math.round(Number(step.thinking_tokens))));
      } else {
        const estThink = estimateTokensFromText(typeof step.thinking === 'string' ? step.thinking : '');
        stepThink = Math.min(stepOut, estThink);
      }
      runningContextEst = stepIn + stepCache + stepOut;
    } else {
      estimatedSteps++;
      stepThink = estimateTokensFromText(typeof step.thinking === 'string' ? step.thinking : '');
      const visibleOut =
        estimateTokensFromText(typeof step.content === 'string' ? step.content : '') +
        estimateTokensFromText(serializeToolCalls(calls));
      stepOut = stepThink + visibleOut;
      stepIn = Math.max(500, Math.min(200_000, Math.round(runningContextEst)));
      stepCache = 0;
      runningContextEst += stepOut;
    }

    const stepTokens = stepIn + stepCache + stepOut;
    const cost = computeStepCost(stepModel, {
      inputTokens: stepIn,
      cacheReadTokens: stepCache,
      outputTokens: stepOut,
      thinkingTokens: stepThink,
    });
    const qWeight = computeStepQuotaWeight(stepModel, {
      inputTokens: stepIn,
      cacheReadTokens: stepCache,
      outputTokens: stepOut,
    });
    if (isClaudeGptModel(stepModel)) hasClaudeGptSteps = true;

    inputTokens += stepIn;
    cacheReadTokens += stepCache;
    thinkingTokens += stepThink;
    outputTokens += stepOut;
    inputUsd += cost.inputUsd;
    cacheReadUsd += cost.cacheReadUsd;
    outputUsd += cost.outputUsd;
    quotaWeightUsd += qWeight.totalUsd;

    const msEntry = modelStats.get(stepModel) || {
      model: stepModel,
      plannerSteps: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      thinkingTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      quotaWeightUsd: 0,
    };
    msEntry.plannerSteps++;
    msEntry.inputTokens += stepIn;
    msEntry.cacheReadTokens += stepCache;
    msEntry.thinkingTokens += stepThink;
    msEntry.outputTokens += stepOut;
    msEntry.totalTokens += stepTokens;
    msEntry.estimatedCostUsd += cost.totalUsd;
    msEntry.quotaWeightUsd += qWeight.totalUsd;
    modelStats.set(stepModel, msEntry);

    timelineEvents.push({
      timestampMs: effectiveTsMs,
      timestamp: toIso(effectiveTsMs),
      model: stepModel,
      isExact,
      toolCalls: calls.length,
      inputTokens: stepIn,
      cacheReadTokens: stepCache,
      thinkingTokens: stepThink,
      outputTokens: stepOut,
      stepTokens,
      inputUsd: cost.inputUsd,
      cacheReadUsd: cost.cacheReadUsd,
      outputUsd: cost.outputUsd,
      stepCostUsd: cost.totalUsd,
      quotaWeightUsd: qWeight.totalUsd,
    });
  }

  if (!lastActiveMs && st.mtimeMs) lastActiveMs = st.mtimeMs;
  if (!startedMs && lastActiveMs) startedMs = lastActiveMs;

  const newest = parsedSteps[parsedSteps.length - 1] || null;
  const hasQuotaError = Boolean(
    newest &&
      (newest.type === 'ERROR_MESSAGE' || newest.status === 'ERROR') &&
      QUOTA_ERROR_RE.test(String(newest.error || newest.content || ''))
  );

  const tokenSource =
    exactSteps > 0 && estimatedSteps === 0
      ? 'exact'
      : exactSteps > 0 && estimatedSteps > 0
        ? 'mixed'
        : 'estimated';

  const analysis = {
    steps,
    plannerSteps,
    toolCalls,
    inputTokens,
    cacheReadTokens,
    thinkingTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    estimatedCostUsd: inputUsd + cacheReadUsd + outputUsd,
    quotaWeightUsd,
    hasClaudeGptSteps,
    costBreakdown: { inputUsd, cacheReadUsd, outputUsd },
    exactSteps,
    estimatedSteps,
    tokenSource,
    modelsUsed: [...modelsUsedSet],
    modelStats,
    lastModel,
    startedMs,
    lastActiveMs,
    idle: parsedSteps.length > 0 ? turnEnded(parsedSteps) : true,
    hasQuotaError,
    firstUserPrompt,
    userTurns,
    stepTimestamps,
    timelineEvents,
    subagentConvIds: [...subagentConvIds],
  };

  if (transcriptCache.size > MAX_TRANSCRIPT_CACHE) {
    transcriptCache.clear();
  }
  transcriptCache.set(trPath, { statKey, analysis });
  return analysis;
}

function parseBoardStats(boardPath) {
  const text = safeReadUtf8(boardPath);
  if (!text) return { count: 0, postsByAgent: new Map(), earliestMs: 0, latestMs: 0 };
  let count = 0;
  let earliestMs = 0;
  let latestMs = 0;
  const postsByAgent = new Map();

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (!m || typeof m !== 'object') continue;
      count++;
      if (typeof m.agent === 'string' && m.agent) {
        postsByAgent.set(m.agent, (postsByAgent.get(m.agent) || 0) + 1);
      }
      const ts = toMs(m.time);
      if (ts > 0) {
        if (!earliestMs || ts < earliestMs) earliestMs = ts;
        if (ts > latestMs) latestMs = ts;
      }
    } catch {
      // Ignore torn line.
    }
  }
  return { count, postsByAgent, earliestMs, latestMs };
}

function mergeTokenSources(sources) {
  const present = sources.filter(Boolean);
  if (present.length === 0) return 'estimated';
  const allExact = present.every((s) => s === 'exact');
  if (allExact) return 'exact';
  const allEstimated = present.every((s) => s === 'estimated');
  if (allEstimated) return 'estimated';
  return 'mixed';
}

function buildTimeline(rawEvents) {
  if (!rawEvents.length) return [];
  rawEvents.sort((a, b) => a.timestampMs - b.timestampMs);

  let cumulativeCost = 0;
  let cumulativeTokens = 0;
  const full = rawEvents.map((ev) => {
    cumulativeCost += ev.stepCostUsd;
    cumulativeTokens += ev.stepTokens;
    return {
      timestamp: ev.timestamp || new Date(ev.timestampMs).toISOString(),
      worker: ev.worker,
      model: ev.model,
      stepCostUsd: roundUsd(ev.stepCostUsd),
      cumulativeCostUsd: roundUsd(cumulativeCost),
      stepTokens: ev.stepTokens,
      cumulativeTokens,
    };
  });

  if (full.length <= MAX_TIMELINE_POINTS) return full;

  // Evenly downsample while always retaining first and final points.
  const sampled = [full[0]];
  const innerCount = MAX_TIMELINE_POINTS - 2;
  const span = full.length - 2;
  for (let i = 1; i <= innerCount; i++) {
    const idx = Math.min(full.length - 2, Math.max(1, Math.round((i * span) / (innerCount + 1))));
    sampled.push(full[idx]);
  }
  sampled.push(full[full.length - 1]);
  return sampled;
}

function aggregateMemberEvents(evs, entryName) {
  let wIn = 0;
  let wCache = 0;
  let wThink = 0;
  let wOut = 0;
  let wTotal = 0;
  let wCost = 0;
  let wQuotaWeightUsd = 0;
  let wInputUsd = 0;
  let wCacheUsd = 0;
  let wOutputUsd = 0;
  let wToolCalls = 0;
  let exactSteps = 0;
  let estimatedSteps = 0;
  let minMs = 0;
  let maxMs = 0;
  let lastEventModel = '';
  const perModelStats = new Map();
  const timelineRows = [];

  for (const ev of evs) {
    if (ev.timestampMs > 0) {
      if (!minMs || ev.timestampMs < minMs) minMs = ev.timestampMs;
      if (ev.timestampMs > maxMs) maxMs = ev.timestampMs;
    }
    if (ev.model && ev.model !== 'unknown') lastEventModel = ev.model;

    wIn += ev.inputTokens || 0;
    wCache += ev.cacheReadTokens || 0;
    wThink += ev.thinkingTokens || 0;
    wOut += ev.outputTokens || 0;
    wTotal += ev.stepTokens || 0;
    wCost += ev.stepCostUsd || 0;
    wQuotaWeightUsd += ev.quotaWeightUsd || 0;
    wInputUsd += ev.inputUsd || 0;
    wCacheUsd += ev.cacheReadUsd || 0;
    wOutputUsd += ev.outputUsd || 0;
    wToolCalls += ev.toolCalls || 0;
    if (ev.isExact) exactSteps++;
    else estimatedSteps++;

    const ms = perModelStats.get(ev.model) || {
      plannerSteps: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      thinkingTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      quotaWeightUsd: 0,
    };
    ms.plannerSteps++;
    ms.inputTokens += ev.inputTokens || 0;
    ms.cacheReadTokens += ev.cacheReadTokens || 0;
    ms.thinkingTokens += ev.thinkingTokens || 0;
    ms.outputTokens += ev.outputTokens || 0;
    ms.totalTokens += ev.stepTokens || 0;
    ms.estimatedCostUsd += ev.stepCostUsd || 0;
    ms.quotaWeightUsd += ev.quotaWeightUsd || 0;
    perModelStats.set(ev.model, ms);

    timelineRows.push({
      timestampMs: ev.timestampMs,
      timestamp: ev.timestamp,
      worker: entryName,
      model: ev.model,
      stepCostUsd: ev.stepCostUsd,
      stepTokens: ev.stepTokens,
    });
  }

  return {
    wPlannerSteps: evs.length,
    wToolCalls,
    wIn,
    wCache,
    wThink,
    wOut,
    wTotal,
    wCost,
    wQuotaWeightUsd,
    wInputUsd,
    wCacheUsd,
    wOutputUsd,
    exactSteps,
    estimatedSteps,
    minMs,
    maxMs,
    lastEventModel,
    perModelStats,
    timelineRows,
  };
}

function buildSwarmRecord({
  appData,
  id,
  kind,
  title,
  memberEntries,
  boardStats,
  nowMs,
  includeClaudeGpt = false,
}) {
  const workers = [];
  const swarmModelMap = new Map();
  const rawTimeline = [];

  let totalSteps = 0;
  let totalPlannerSteps = 0;
  let totalToolCalls = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalThinkingTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalQuotaWeightUsd = 0;
  let activeWorkerCount = 0;
  let killedWorkerCount = 0;
  let startedMs = boardStats.earliestMs || 0;
  let lastActiveMs = boardStats.latestMs || 0;
  let fallbackTitle = '';

  for (const entry of memberEntries) {
    const isCoord =
      entry.role === 'coordinator' ||
      entry.name === 'coordinator' ||
      entry.name === 'parent' ||
      (entry.conversationId && entry.conversationId.toLowerCase() === id.toLowerCase());
    const tr = analyzeTranscript(appData, entry.conversationId, entry.rosterModel);
    const shouldFilterEvents = !includeClaudeGpt && Boolean(tr?.hasClaudeGptSteps);
    const keptEvents = shouldFilterEvents
      ? tr.timelineEvents.filter((ev) => !isClaudeGptModel(ev.model))
      : null;

    if (!includeClaudeGpt && !isCoord) {
      if (shouldFilterEvents && keptEvents.length === 0) continue;
      if ((!tr || tr.plannerSteps === 0) && isClaudeGptModel(entry.rosterModel)) continue;
    }

    let wSteps = tr?.steps || 0;
    let wPlannerSteps = tr?.plannerSteps || 0;
    let wToolCalls = tr?.toolCalls || 0;
    let wIn = tr?.inputTokens || 0;
    let wCache = tr?.cacheReadTokens || 0;
    let wThink = tr?.thinkingTokens || 0;
    let wOut = tr?.outputTokens || 0;
    let wTotal = tr?.totalTokens || 0;
    let wCost = tr?.estimatedCostUsd || 0;
    let wQuotaWeightUsd = tr?.quotaWeightUsd || 0;
    let wInputUsd = tr?.costBreakdown?.inputUsd || 0;
    let wCacheUsd = tr?.costBreakdown?.cacheReadUsd || 0;
    let wOutputUsd = tr?.costBreakdown?.outputUsd || 0;
    let exactSteps = tr?.exactSteps || 0;
    let estimatedSteps = tr?.estimatedSteps || 0;
    let wTokenSource = tr ? tr.tokenSource : 'exact';
    let memberStartedMs = tr?.startedMs || 0;
    let memberLastMs = tr?.lastActiveMs || 0;
    let activeModelStats = tr?.modelStats || null;
    let activeTimelineRows = null;
    let lastKeptModel = '';

    if (shouldFilterEvents) {
      const agg = aggregateMemberEvents(keptEvents, entry.name);
      const ratio = tr.plannerSteps > 0 ? agg.wPlannerSteps / tr.plannerSteps : 0;
      wSteps = agg.wPlannerSteps > 0 ? Math.max(agg.wPlannerSteps, Math.round(tr.steps * ratio)) : 0;
      wPlannerSteps = agg.wPlannerSteps;
      wToolCalls = agg.wToolCalls;
      wIn = agg.wIn;
      wCache = agg.wCache;
      wThink = agg.wThink;
      wOut = agg.wOut;
      wTotal = agg.wTotal;
      wCost = agg.wCost;
      wQuotaWeightUsd = agg.wQuotaWeightUsd;
      wInputUsd = agg.wInputUsd;
      wCacheUsd = agg.wCacheUsd;
      wOutputUsd = agg.wOutputUsd;
      exactSteps = agg.exactSteps;
      estimatedSteps = agg.estimatedSteps;
      wTokenSource =
        exactSteps > 0 && estimatedSteps === 0
          ? 'exact'
          : exactSteps > 0 && estimatedSteps > 0
            ? 'mixed'
            : wPlannerSteps > 0
              ? 'estimated'
              : 'exact';
      memberStartedMs = agg.minMs || (isCoord ? tr.startedMs : 0);
      memberLastMs = agg.maxMs || 0;
      activeModelStats = agg.perModelStats;
      activeTimelineRows = agg.timelineRows;
      lastKeptModel = agg.lastEventModel;
    }

    const safeRosterModel =
      includeClaudeGpt || !isClaudeGptModel(entry.rosterModel) ? entry.rosterModel : '';
    const safeLastModel = includeClaudeGpt || !isClaudeGptModel(tr?.lastModel) ? tr?.lastModel : '';
    const model = lastKeptModel || safeRosterModel || safeLastModel || 'unknown';
    const pricing = resolveModelPricing(model);

    let state = 'unknown';
    if (entry.killed) {
      state = 'killed';
      killedWorkerCount++;
    } else if (tr) {
      state = tr.idle ? 'waiting' : 'working';
    } else if (entry.wakeMode === 'mentions' || entry.wakeMode === 'anything') {
      state = 'waiting';
    } else if (entry.wakeMode === 'working') {
      state = 'working';
    }
    if (state === 'working') activeWorkerCount++;

    if (entry.role === 'coordinator' && tr?.firstUserPrompt && !fallbackTitle) {
      fallbackTitle = tr.firstUserPrompt;
    }

    if (memberStartedMs && (!startedMs || memberStartedMs < startedMs)) startedMs = memberStartedMs;
    if (memberLastMs && memberLastMs > lastActiveMs) lastActiveMs = memberLastMs;

    totalSteps += wSteps;
    totalPlannerSteps += wPlannerSteps;
    totalToolCalls += wToolCalls;
    totalInputTokens += wIn;
    totalCacheReadTokens += wCache;
    totalThinkingTokens += wThink;
    totalOutputTokens += wOut;
    totalTokens += wTotal;
    totalCostUsd += wCost;
    totalQuotaWeightUsd += wQuotaWeightUsd;

    // Aggregate per-model stats from each worker's actual step-level model usage.
    const workerModelsSeen = new Set();
    if (activeModelStats && activeModelStats.size > 0) {
      for (const [mId, stats] of activeModelStats.entries()) {
        workerModelsSeen.add(mId);
        const agg = swarmModelMap.get(mId) || {
          model: mId,
          modelLabel: formatModelLabel(mId),
          modelFamily: resolveModelPricing(mId).family,
          workerSet: new Set(),
          plannerSteps: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          thinkingTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          quotaWeightUsd: 0,
        };
        agg.workerSet.add(entry.name);
        agg.plannerSteps += stats.plannerSteps;
        agg.inputTokens += stats.inputTokens;
        agg.cacheReadTokens += stats.cacheReadTokens;
        agg.thinkingTokens += stats.thinkingTokens;
        agg.outputTokens += stats.outputTokens;
        agg.totalTokens += stats.totalTokens;
        agg.estimatedCostUsd += stats.estimatedCostUsd;
        agg.quotaWeightUsd += stats.quotaWeightUsd || 0;
        swarmModelMap.set(mId, agg);
      }
    } else if (model && model !== 'unknown') {
      workerModelsSeen.add(model);
      const agg = swarmModelMap.get(model) || {
        model,
        modelLabel: formatModelLabel(model),
        modelFamily: pricing.family,
        workerSet: new Set(),
        plannerSteps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        thinkingTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        quotaWeightUsd: 0,
      };
      agg.workerSet.add(entry.name);
      swarmModelMap.set(model, agg);
    }

    if (activeTimelineRows) {
      for (const row of activeTimelineRows) rawTimeline.push(row);
    } else if (tr?.timelineEvents?.length) {
      for (const ev of tr.timelineEvents) {
        rawTimeline.push({
          timestampMs: ev.timestampMs,
          timestamp: ev.timestamp,
          worker: entry.name,
          model: ev.model,
          stepCostUsd: ev.stepCostUsd,
          stepTokens: ev.stepTokens,
        });
      }
    }

    // Build per-worker model breakdown for multi-color stacked bars & detail view.
    const modelBreakdown = [];
    if (activeModelStats && activeModelStats.size > 0) {
      for (const [mId, stats] of activeModelStats.entries()) {
        modelBreakdown.push({
          model: mId,
          modelLabel: formatModelLabel(mId),
          modelFamily: resolveModelPricing(mId).family,
          plannerSteps: stats.plannerSteps,
          inputTokens: stats.inputTokens,
          cacheReadTokens: stats.cacheReadTokens,
          thinkingTokens: stats.thinkingTokens,
          outputTokens: stats.outputTokens,
          totalTokens: stats.totalTokens,
          estimatedCostUsd: roundUsd(stats.estimatedCostUsd),
          quotaWeightUsd: roundUsd(stats.quotaWeightUsd || 0),
          costSharePercent: wCost > 0 ? roundPercent((stats.estimatedCostUsd / wCost) * 100) : 0,
          tokenSharePercent: wTotal > 0 ? roundPercent((stats.totalTokens / wTotal) * 100) : 0,
          stepSharePercent: wPlannerSteps > 0 ? roundPercent((stats.plannerSteps / wPlannerSteps) * 100) : 0,
        });
      }
      modelBreakdown.sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.totalTokens - a.totalTokens ||
          b.plannerSteps - a.plannerSteps
      );
    } else if (model && model !== 'unknown') {
      modelBreakdown.push({
        model,
        modelLabel: formatModelLabel(model),
        modelFamily: pricing.family,
        plannerSteps: wPlannerSteps,
        inputTokens: wIn,
        cacheReadTokens: wCache,
        thinkingTokens: wThink,
        outputTokens: wOut,
        totalTokens: wTotal,
        estimatedCostUsd: roundUsd(wCost),
        quotaWeightUsd: roundUsd(wQuotaWeightUsd),
        costSharePercent: wCost > 0 ? 100 : 0,
        tokenSharePercent: wTotal > 0 ? 100 : 0,
        stepSharePercent: wPlannerSteps > 0 ? 100 : 0,
      });
    }

    workers.push({
      name: entry.name,
      role: entry.role,
      model,
      modelLabel: formatModelLabel(model),
      modelFamily: pricing.family,
      state,
      conversationId: entry.conversationId,
      steps: wSteps,
      plannerSteps: wPlannerSteps,
      toolCalls: wToolCalls,
      inputTokens: wIn,
      cacheReadTokens: wCache,
      thinkingTokens: wThink,
      outputTokens: wOut,
      totalTokens: wTotal,
      estimatedCostUsd: roundUsd(wCost),
      quotaWeightUsd: roundUsd(wQuotaWeightUsd),
      _rawCostUsd: wCost,
      costBreakdown: {
        inputUsd: roundUsd(wInputUsd),
        cacheReadUsd: roundUsd(wCacheUsd),
        outputUsd: roundUsd(wOutputUsd),
      },
      costSharePercent: 0,
      tokenSharePercent: 0,
      stepSharePercent: 0,
      tokenSource: wTokenSource,
      exactSteps,
      estimatedSteps,
      modelsUsed: [...workerModelsSeen],
      modelBreakdown,
      lastActiveAt: toIso(memberLastMs),
      boardPosts: boardStats.postsByAgent.get(entry.name) || 0,
      hasQuotaError: Boolean(tr?.hasQuotaError),
    });
  }

  const leader =
    workers.find(
      (w) =>
        w.role === 'coordinator' ||
        w.name === 'coordinator' ||
        w.name === 'parent' ||
        (w.conversationId && w.conversationId.toLowerCase() === id.toLowerCase())
    ) || null;
  const leaderRawCostUsd = leader ? leader._rawCostUsd : 0;
  const leaderTotals = leader
    ? {
        workerCount: 1,
        activeWorkerCount: leader.state === 'working' ? 1 : 0,
        killedWorkerCount: leader.state === 'killed' ? 1 : 0,
        steps: leader.steps,
        plannerSteps: leader.plannerSteps,
        toolCalls: leader.toolCalls,
        inputTokens: leader.inputTokens,
        cacheReadTokens: leader.cacheReadTokens,
        thinkingTokens: leader.thinkingTokens,
        outputTokens: leader.outputTokens,
        totalTokens: leader.totalTokens,
        estimatedCostUsd: leader.estimatedCostUsd,
        quotaWeightUsd: leader.quotaWeightUsd,
        _rawCostUsd: leaderRawCostUsd,
      }
    : null;

  // Compute worker share percentages safely (no NaN / Infinity).
  for (const w of workers) {
    w.costSharePercent = totalCostUsd > 0 ? roundPercent((w._rawCostUsd / totalCostUsd) * 100) : 0;
    w.tokenSharePercent = totalTokens > 0 ? roundPercent((w.totalTokens / totalTokens) * 100) : 0;
    w.stepSharePercent = totalSteps > 0 ? roundPercent((w.steps / totalSteps) * 100) : 0;
    delete w._rawCostUsd;
  }

  workers.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.totalTokens - a.totalTokens ||
      (a.role === 'coordinator' ? -1 : b.role === 'coordinator' ? 1 : 0) ||
      a.name.localeCompare(b.name)
  );

  const models = [...swarmModelMap.values()]
    .map((m) => ({
      model: m.model,
      modelLabel: m.modelLabel,
      modelFamily: m.modelFamily,
      workerCount: m.workerSet.size,
      plannerSteps: m.plannerSteps,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      thinkingTokens: m.thinkingTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      estimatedCostUsd: roundUsd(m.estimatedCostUsd),
      quotaWeightUsd: roundUsd(m.quotaWeightUsd || 0),
      costSharePercent: totalCostUsd > 0 ? roundPercent((m.estimatedCostUsd / totalCostUsd) * 100) : 0,
      tokenSharePercent: totalTokens > 0 ? roundPercent((m.totalTokens / totalTokens) * 100) : 0,
    }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);

  const nonCoordinatorWorkers = workers.filter((w) => w.role !== 'coordinator');
  const allNonCoordKilled =
    nonCoordinatorWorkers.length > 0 && nonCoordinatorWorkers.every((w) => w.state === 'killed');

  let status = 'idle';
  if (activeWorkerCount > 0) {
    status = 'active';
  } else if (allNonCoordKilled || (lastActiveMs > 0 && nowMs - lastActiveMs > COMPLETED_IDLE_MS)) {
    status = 'completed';
  }

  const primaryModel = models[0]?.model || workers[0]?.model || 'unknown';
  const resolvedTitle = title || fallbackTitle || (kind === 'subagent_tree' ? `Subagent Tree ${id.slice(0, 8)}` : `Swarm ${id.slice(0, 8)}`);
  const tokenSource = mergeTokenSources(
    workers.filter((w) => w.plannerSteps > 0).map((w) => w.tokenSource)
  );

  return {
    id,
    title: resolvedTitle,
    kind,
    status,
    startedAt: toIso(startedMs),
    lastActiveAt: toIso(lastActiveMs),
    _lastActiveMs: lastActiveMs,
    boardMessages: boardStats.count,
    tokenSource,
    primaryModel,
    primaryModelLabel: formatModelLabel(primaryModel),
    modelIds: models.map((m) => m.model),
    totals: {
      workerCount: workers.length,
      activeWorkerCount,
      killedWorkerCount,
      steps: totalSteps,
      plannerSteps: totalPlannerSteps,
      toolCalls: totalToolCalls,
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      thinkingTokens: totalThinkingTokens,
      outputTokens: totalOutputTokens,
      totalTokens,
      estimatedCostUsd: roundUsd(totalCostUsd),
      quotaWeightUsd: roundUsd(totalQuotaWeightUsd),
      _rawCostUsd: totalCostUsd,
    },
    leaderTotals,
    workers,
    models,
    timeline: buildTimeline(rawTimeline),
    _appData: appData,
    _memberEntries: memberEntries,
    _includeClaudeGpt: includeClaudeGpt,
  };
}

/**
 * Scan local brain directories for all native Swarms (and standalone subagent trees).
 */
export function scanSwarms({ force = false, includeClaudeGpt = false } = {}) {
  const nowMs = Date.now();
  const cacheSlot = includeClaudeGpt ? scanCaches.all : scanCaches.gemini;
  if (!force && nowMs - cacheSlot.builtAt < SCAN_TTL_MS && cacheSlot.builtAt > 0) {
    return { ...cacheSlot, cached: true };
  }

  const appDataDirs = findAppDataDirs();
  const swarmsById = new Map();
  const claimedConvIds = new Set();
  const brainEntries = [];

  for (const appData of appDataDirs) {
    const brainRoot = join(appData, 'brain');
    for (const convId of safeReaddir(brainRoot)) {
      if (!ID_RE.test(convId)) continue;
      brainEntries.push({ appData, convId });
    }
  }

  // Pass 1: Discover all first-class native Swarms via `.system_generated/swarm/members.json`.
  for (const { appData, convId } of brainEntries) {
    if (swarmsById.has(convId)) continue;
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm');
    const membersPath = join(swarmDir, 'members.json');
    if (!existsSync(membersPath)) continue;

    const rawMembers = safeReadUtf8(membersPath);
    if (!rawMembers) continue;
    let roster;
    try {
      roster = JSON.parse(rawMembers);
    } catch {
      continue;
    }
    if (!roster || typeof roster !== 'object' || !roster.members || typeof roster.members !== 'object') {
      continue;
    }

    const memberEntries = [];
    for (const [name, m] of Object.entries(roster.members)) {
      if (!m || typeof m !== 'object') continue;
      const memberConv = typeof m.conversation_id === 'string' ? m.conversation_id : '';
      if (memberConv) claimedConvIds.add(memberConv.toLowerCase());
      memberEntries.push({
        name,
        role: roleOf(name, m),
        conversationId: memberConv,
        rosterModel: m.model || m.applied_model || m.desired_model || '',
        killed: Boolean(m.killed || m.desired_state === 'KILLED' || m.phase === 'KILLED'),
        wakeMode: typeof m.wake_mode === 'string' ? m.wake_mode : '',
      });
    }
    claimedConvIds.add(convId.toLowerCase());

    const boardStats = parseBoardStats(join(swarmDir, 'board.jsonl'));
    const record = buildSwarmRecord({
      appData,
      id: convId,
      kind: 'swarm',
      title: typeof roster.title === 'string' ? roster.title.trim() : '',
      memberEntries,
      boardStats,
      nowMs,
      includeClaudeGpt,
    });
    swarmsById.set(convId, record);
  }

  // Pass 2: Gracefully discover standalone subagent trees (conversations invoking subagents
  // whose child conversation IDs exist in brain/ and aren't already part of a native swarm).
  const existingConvSet = new Set(brainEntries.map((e) => e.convId.toLowerCase()));
  for (const { appData, convId } of brainEntries) {
    const lowerId = convId.toLowerCase();
    if (claimedConvIds.has(lowerId) || swarmsById.has(convId)) continue;
    const tr = analyzeTranscript(appData, convId, '');
    if (!tr || !tr.subagentConvIds.length) continue;

    const children = tr.subagentConvIds.filter(
      (cid) => existingConvSet.has(cid) && !claimedConvIds.has(cid)
    );
    if (!children.length) continue;

    const memberEntries = [
      {
        name: 'parent',
        role: 'coordinator',
        conversationId: convId,
        rosterModel: tr.lastModel || '',
        killed: false,
        wakeMode: '',
      },
      ...children.map((cid, idx) => ({
        name: `subagent-${idx + 1}`,
        role: 'subagent',
        conversationId: cid,
        rosterModel: '',
        killed: false,
        wakeMode: '',
      })),
    ];

    claimedConvIds.add(lowerId);
    for (const cid of children) claimedConvIds.add(cid);

    const record = buildSwarmRecord({
      appData,
      id: convId,
      kind: 'subagent_tree',
      title: tr.firstUserPrompt || '',
      memberEntries,
      boardStats: { count: 0, postsByAgent: new Map(), earliestMs: 0, latestMs: 0 },
      nowMs,
      includeClaudeGpt,
    });
    swarmsById.set(convId, record);
  }

  const ordered = [...swarmsById.values()].sort(
    (a, b) =>
      (a.kind === 'swarm' ? 0 : 1) - (b.kind === 'swarm' ? 0 : 1) ||
      b._lastActiveMs - a._lastActiveMs ||
      b.totals.estimatedCostUsd - a.totals.estimatedCostUsd
  );

  // Pass 3: Compute 7-day rolling local usage rollup across all brain transcripts.
  const weeklyLocalUsage = computeWeeklyLocalUsage(brainEntries, nowMs, { includeClaudeGpt });

  const nextCache = {
    builtAt: nowMs,
    appDataDirs,
    swarmsById,
    orderedIds: ordered.map((s) => s.id),
    claimedConvIds,
    weeklyLocalUsage,
  };
  if (includeClaudeGpt) scanCaches.all = nextCache;
  else scanCaches.gemini = nextCache;

  return { ...nextCache, cached: false };
}

function roundOneDecimal(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 100) return 100;
  return Math.round(n * 10) / 10;
}

function roundTwoDecimals(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 100) return 100;
  return Math.round(n * 100) / 100;
}

function quotaPoolOfModel(model) {
  const s = String(model || '');
  const family = resolveModelPricing(s).family;
  if (family === 'gemini' || /gemini|orchestrator/i.test(s)) return 'gemini';
  return 'claude';
}

function collectBrainEntries() {
  const appDataDirs = findAppDataDirs();
  const seen = new Set();
  const entries = [];
  for (const appData of appDataDirs) {
    const brainRoot = join(appData, 'brain');
    for (const convId of safeReaddir(brainRoot)) {
      if (!ID_RE.test(convId)) continue;
      const key = convId.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ appData, convId });
    }
  }
  return { appDataDirs, entries };
}

const CALIBRATION_DEFAULTS = { gemini: 1.2, claude: 0.2 };
const CALIBRATION_PRIOR_WEEKLY_PCT = 2.0;
const CALIBRATION_PRIOR_5H_PCT = 6.0;
const LOCKED_RESET_TOLERANCE_MS = 2 * 60 * 1000;
const IDLE_LOCKIN_FORWARD_MS = 10 * 60 * 1000;

function sameResetWindow(resetA, resetB, toleranceMs = LOCKED_RESET_TOLERANCE_MS) {
  const aMs = toMs(resetA);
  const bMs = toMs(resetB);
  if (aMs > 0 && bMs > 0) return Math.abs(aMs - bMs) <= toleranceMs;
  return String(resetA || '') === String(resetB || '');
}

function isSameCycleTransition(snapA, snapB) {
  const wkA = snapA?.p?.wk;
  const wkB = snapB?.p?.wk;
  if (
    wkA !== null &&
    wkA !== undefined &&
    wkB !== null &&
    wkB !== undefined &&
    Number(wkB) > Number(wkA) + 0.05
  ) {
    return false;
  }
  const aMs = toMs(snapA?.p?.wkReset);
  const bMs = toMs(snapB?.p?.wkReset);
  if (!(aMs > 0 && bMs > 0)) {
    return String(snapA?.p?.wkReset || '') === String(snapB?.p?.wkReset || '');
  }
  if (wkA !== null && wkA !== undefined && Number(wkA) < 99.95) {
    return Math.abs(bMs - aMs) <= LOCKED_RESET_TOLERANCE_MS;
  }
  return bMs >= aMs - LOCKED_RESET_TOLERANCE_MS && bMs <= aMs + IDLE_LOCKIN_FORWARD_MS;
}

function isTimestampExcluded(ts, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (ts >= ranges[i][0] && ts < ranges[i][1]) return true;
  }
  return false;
}

/**
 * Anchor to the first snapshot of the current unchanged remaining% plateau
 * so 5s UI polls never jitter the numerator against a quantized/cached denominator.
 */
function findSnapshotPlateauMs(poolSnaps, resetTime, remainingPct, field, fallbackMs) {
  if (!Number.isFinite(remainingPct) || !Array.isArray(poolSnaps) || !poolSnaps.length) {
    return fallbackMs;
  }
  const resetField = field === 'h5' ? 'h5Reset' : 'wkReset';
  const tol = remainingPct < 99.95 ? LOCKED_RESET_TOLERANCE_MS : IDLE_LOCKIN_FORWARD_MS;
  let matchIdx = -1;
  for (let i = poolSnaps.length - 1; i >= 0; i--) {
    const s = poolSnaps[i];
    if (s.ts > fallbackMs + 5000) continue;
    const val = s.p?.[field];
    if (val === null || !Number.isFinite(Number(val))) continue;
    if (resetTime && !sameResetWindow(s.p?.[resetField], resetTime, tol)) {
      if (matchIdx >= 0) break;
      continue;
    }
    if (Math.abs(Number(val) - remainingPct) < 0.05) {
      matchIdx = i;
    } else if (matchIdx >= 0) {
      break;
    } else {
      return fallbackMs;
    }
  }
  return matchIdx >= 0 ? poolSnaps[matchIdx].ts : fallbackMs;
}

/**
 * Identify snapshot-proven spans belonging to a different active account/reset cycle
 * so switching accounts never folds one account's tokens into another's calibration.
 */
function buildForeignCycleRanges(poolSnaps, targetResetTime, windowStartMs, anchorMs) {
  if (!targetResetTime || !Array.isArray(poolSnaps) || !poolSnaps.length) return [];
  const segs = [];
  for (const s of poolSnaps) {
    if (s.ts > anchorMs) break;
    const wkReset = s.p?.wkReset;
    if (!wkReset) continue;
    const wkResetMs = toMs(wkReset);
    const wkVal = s.p?.wk !== null && Number.isFinite(Number(s.p.wk)) ? Number(s.p.wk) : null;
    const isIdle = wkVal !== null && wkVal >= 99.95;
    const isLocked = wkVal !== null && wkVal < 99.95;

    const cur = segs[segs.length - 1] || null;
    let sameSeg = false;
    if (cur) {
      const jumpedUp = cur.lastWk !== null && wkVal !== null && wkVal > cur.lastWk + 0.05;
      if (!jumpedUp) {
        if (cur.locked) {
          sameSeg = !isIdle && Math.abs(wkResetMs - cur.lockedResetMs) <= LOCKED_RESET_TOLERANCE_MS;
        } else {
          sameSeg =
            wkResetMs >= cur.wkResetMs - LOCKED_RESET_TOLERANCE_MS &&
            wkResetMs <= cur.wkResetMs + IDLE_LOCKIN_FORWARD_MS;
        }
      }
    }

    if (sameSeg) {
      cur.toMs = s.ts;
      if (wkVal !== null) cur.lastWk = wkVal;
      if (!cur.locked && isLocked) {
        cur.locked = true;
        cur.lockedResetMs = wkResetMs;
        cur.wkReset = wkReset;
        cur.wkResetMs = wkResetMs;
      } else if (!cur.locked && isIdle) {
        cur.wkReset = wkReset;
        cur.wkResetMs = wkResetMs;
      }
    } else {
      segs.push({
        wkReset,
        wkResetMs,
        locked: isLocked,
        lockedResetMs: isLocked ? wkResetMs : 0,
        fromMs: s.ts,
        toMs: s.ts,
        firstWk: wkVal,
        lastWk: wkVal,
      });
    }
  }

  const targetResetMs = toMs(targetResetTime);
  const isTargetSeg = (seg) =>
    seg.locked && targetResetMs > 0 && Math.abs(seg.lockedResetMs - targetResetMs) <= LOCKED_RESET_TOLERANCE_MS;
  const firstTargetIdx = segs.findIndex(isTargetSeg);

  const ranges = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (isTargetSeg(seg)) continue;
    const nextSeg = segs[i + 1] || null;
    const nextStartedClean =
      Boolean(nextSeg) &&
      nextSeg.firstWk !== null &&
      nextSeg.firstWk >= 99.95 &&
      seg.wkResetMs > Math.min(nextSeg.fromMs, windowStartMs);
    const endExcl = nextStartedClean ? nextSeg.fromMs : seg.toMs + 1;
    const isPriorActiveSwitch =
      firstTargetIdx > 0 &&
      i === firstTargetIdx - 1 &&
      seg.wkResetMs > segs[firstTargetIdx].fromMs;
    const startIncl = isPriorActiveSwitch ? -Infinity : seg.fromMs;
    if (endExcl > windowStartMs && startIncl <= anchorMs) {
      ranges.push([startIncl, endExcl]);
    }
  }
  return ranges;
}

function collectPoolQuotaEvents(brainEntries, poolId, maxTs = Infinity) {
  const events = [];
  const seen = new Set();
  for (const { appData, convId } of brainEntries) {
    const k = convId.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const tr = analyzeTranscript(appData, convId, '');
    if (!tr || !tr.timelineEvents.length) continue;
    for (const ev of tr.timelineEvents) {
      const ts = ev.timestampMs || 0;
      if (ts <= 0 || ts > maxTs || quotaPoolOfModel(ev.model) !== poolId) continue;
      events.push({ ts, qw: ev.quotaWeightUsd || 0 });
    }
  }
  return events;
}

function computeQuotaCalibration(quotas, brainEntries, nowMs = Date.now()) {
  const snapMs = toMs(quotas?.fetchedAt) || nowMs;
  const qhPath = resolveQuotaHistoryPath();
  const qhSt = safeStat(qhPath);
  const poolsSig = (quotas?.pools || [])
    .map((p) => `${p.id}:${p.remainingPercent}:${p.resetTime || ''}:${p.weekly?.remainingPercent ?? ''}:${p.weekly?.resetTime || ''}:${p.fiveHour?.remainingPercent ?? ''}:${p.fiveHour?.resetTime || ''}`)
    .join('|');
  const firstApp = brainEntries?.[0]?.appData || '';
  const lastConv = brainEntries?.length ? brainEntries[brainEntries.length - 1].convId : '';
  const cacheKey = [
    quotas?.available ? '1' : '0',
    quotas?.fetchedAt || '',
    poolsSig,
    qhSt ? `${qhSt.mtimeMs}:${qhSt.size}` : '',
    Math.max(scanCaches.gemini.builtAt, scanCaches.all.builtAt),
    brainEntries?.length || 0,
    firstApp,
    lastConv,
  ].join('#');
  if (calibrationCache.key === cacheKey && calibrationCache.value) {
    return calibrationCache.value;
  }

  const result = { alpha: QUOTA_CACHE_ALPHA, gemini: null, claude: null };
  const allSnaps = loadQuotaSnapshots(snapMs - 14 * 24 * 60 * 60 * 1000);

  for (const poolId of ['gemini', 'claude']) {
    const officialPool = (quotas?.pools || []).find((p) => p.id === poolId) || null;
    const weeklyBucket =
      officialPool?.weekly || (officialPool?.windowKind === 'weekly' ? officialPool : null);
    const fiveHourBucket =
      officialPool?.fiveHour || (officialPool?.windowKind === '5h' ? officialPool : null);

    const poolSnaps = allSnaps.map((s) => ({ ts: s.ts, p: s[poolId] })).filter((s) => s.p);

    const weeklyRemainingPct =
      weeklyBucket && Number.isFinite(Number(weeklyBucket.remainingPercent))
        ? Number(weeklyBucket.remainingPercent)
        : null;
    const weeklyUsedPct =
      weeklyRemainingPct !== null ? Math.max(0, 100 - weeklyRemainingPct) : null;
    const weeklyResetTime = weeklyBucket?.resetTime || null;
    const weeklyResetMs = toMs(weeklyResetTime);
    const wkAnchorMs = findSnapshotPlateauMs(
      poolSnaps,
      weeklyResetTime,
      weeklyRemainingPct,
      'wk',
      snapMs
    );
    const cycleStartMs =
      weeklyResetMs > 0 ? weeklyResetMs - WEEKLY_WINDOW_MS : wkAnchorMs - WEEKLY_WINDOW_MS;

    const fiveHourDisabled = Boolean(fiveHourBucket?.disabled);
    const fiveHourRemainingPct =
      !fiveHourDisabled && fiveHourBucket && Number.isFinite(Number(fiveHourBucket.remainingPercent))
        ? Number(fiveHourBucket.remainingPercent)
        : null;
    const fiveHourUsedPct =
      fiveHourRemainingPct !== null ? Math.max(0, 100 - fiveHourRemainingPct) : null;
    const fiveHourResetTime = fiveHourBucket?.resetTime || null;
    const fiveHourResetMs = toMs(fiveHourResetTime);
    const h5AnchorMs = findSnapshotPlateauMs(
      poolSnaps,
      fiveHourResetTime,
      fiveHourRemainingPct,
      'h5',
      snapMs
    );
    const fiveHourStartMs =
      fiveHourResetMs > 0 ? fiveHourResetMs - FIVE_HOUR_WINDOW_MS : h5AnchorMs - FIVE_HOUR_WINDOW_MS;

    const maxAnchorMs = Math.max(wkAnchorMs, h5AnchorMs);
    const foreignRanges = buildForeignCycleRanges(
      poolSnaps,
      weeklyResetTime,
      Math.min(cycleStartMs, fiveHourStartMs),
      maxAnchorMs
    );

    let cycleWeightUsd = 0;
    let fiveHourWeightUsd = 0;
    for (const ev of collectPoolQuotaEvents(brainEntries, poolId, maxAnchorMs)) {
      if (isTimestampExcluded(ev.ts, foreignRanges)) continue;
      if (ev.ts >= cycleStartMs && ev.ts <= wkAnchorMs) cycleWeightUsd += ev.qw;
      if (ev.ts >= fiveHourStartMs && ev.ts <= h5AnchorMs) fiveHourWeightUsd += ev.qw;
    }

    const priorWeekly = CALIBRATION_DEFAULTS[poolId];
    const calibratedWeekly = Boolean(
      weeklyUsedPct !== null && weeklyUsedPct > 0 && cycleWeightUsd > 0
    );
    const weightUsdPerWeeklyPct = calibratedWeekly
      ? (CALIBRATION_PRIOR_WEEKLY_PCT * priorWeekly + cycleWeightUsd) /
        (CALIBRATION_PRIOR_WEEKLY_PCT + weeklyUsedPct)
      : priorWeekly;

    const priorFiveHour = weightUsdPerWeeklyPct / FIVE_HOUR_TO_WEEKLY_RATIO;
    const calibrated5h = Boolean(
      fiveHourUsedPct !== null && fiveHourUsedPct >= 1 && fiveHourWeightUsd > 0
    );
    const weightUsdPerFiveHourPct = calibrated5h
      ? (CALIBRATION_PRIOR_5H_PCT * priorFiveHour + fiveHourWeightUsd) /
        (CALIBRATION_PRIOR_5H_PCT + fiveHourUsedPct)
      : priorFiveHour;

    result[poolId] = {
      weightUsdPerWeeklyPct: roundUsd(weightUsdPerWeeklyPct),
      weightUsdPerFiveHourPct: roundUsd(weightUsdPerFiveHourPct),
      weeklyUsedPct: weeklyUsedPct !== null ? roundOneDecimal(weeklyUsedPct) : null,
      fiveHourUsedPct: fiveHourUsedPct !== null ? roundOneDecimal(fiveHourUsedPct) : null,
      calibrated: calibratedWeekly,
      calibratedFiveHour: calibrated5h,
    };
  }
  calibrationCache = { key: cacheKey, value: result };
  return result;
}

function modelQuotaEstimate(modelId, quotaWeightUsd, calibration) {
  const qw = Number(quotaWeightUsd) || 0;
  if (qw <= 0) return { weeklyPct: 0, fiveHourPct: 0 };
  const pool = quotaPoolOfModel(modelId);
  const rate = calibration?.[pool] || calibration?.gemini;
  const wRate = rate?.weightUsdPerWeeklyPct > 0 ? rate.weightUsdPerWeeklyPct : CALIBRATION_DEFAULTS.gemini;
  const hRate =
    rate?.weightUsdPerFiveHourPct > 0
      ? rate.weightUsdPerFiveHourPct
      : wRate / FIVE_HOUR_TO_WEEKLY_RATIO;
  return {
    weeklyPct: qw / wRate,
    fiveHourPct: qw / hRate,
  };
}

function enrichModelsWithQuota(models, calibration) {
  let rawWeeklySum = 0;
  let rawFiveHourSum = 0;
  const ests = (models || []).map((m) => {
    const est = modelQuotaEstimate(m.model, m.quotaWeightUsd, calibration);
    rawWeeklySum += est.weeklyPct;
    rawFiveHourSum += est.fiveHourPct;
    return est;
  });
  const enriched = (models || []).map((m, i) => ({
    ...m,
    quotaWeightUsd: roundUsd(m.quotaWeightUsd || 0),
    estimatedWeeklyQuotaPct: roundQuotaPct(ests[i].weeklyPct),
    estimatedFiveHourQuotaPct: roundQuotaPct(ests[i].fiveHourPct),
    quotaSharePercent:
      rawWeeklySum > 0 ? roundPercent((ests[i].weeklyPct / rawWeeklySum) * 100) : 0,
  }));
  return { enriched, rawWeeklySum, rawFiveHourSum };
}

function enrichWorkerWithQuota(w, calibration) {
  const { enriched: mb, rawWeeklySum, rawFiveHourSum } = enrichModelsWithQuota(
    w.modelBreakdown || [],
    calibration
  );
  const fallback =
    mb.length === 0 && (w.quotaWeightUsd || 0) > 0
      ? modelQuotaEstimate(w.model, w.quotaWeightUsd, calibration)
      : null;
  const rawW = fallback ? fallback.weeklyPct : rawWeeklySum;
  const rawH = fallback ? fallback.fiveHourPct : rawFiveHourSum;
  return {
    worker: {
      ...w,
      quotaWeightUsd: roundUsd(w.quotaWeightUsd || 0),
      estimatedWeeklyQuotaPct: roundQuotaPct(rawW),
      estimatedFiveHourQuotaPct: roundQuotaPct(rawH),
      quotaSharePercent: 0,
      modelBreakdown: mb,
    },
    rawW,
    rawH,
  };
}

function computeWeeklyLocalUsage(brainEntries, nowMs, { includeClaudeGpt = false } = {}) {
  const sinceMs = nowMs - WEEKLY_WINDOW_MS;
  const total = { tokens: 0, steps: 0, _rawCost: 0 };
  const gemini = { tokens: 0, steps: 0, _rawCost: 0 };
  const claude = { tokens: 0, steps: 0, _rawCost: 0 };

  const seenConvs = new Set();
  for (const { appData, convId } of brainEntries) {
    const key = convId.toLowerCase();
    if (seenConvs.has(key)) continue;
    seenConvs.add(key);

    const tr = analyzeTranscript(appData, convId, '');
    if (!tr || !tr.timelineEvents.length) continue;

    for (const ev of tr.timelineEvents) {
      if ((ev.timestampMs || 0) < sinceMs) continue;
      const poolId = quotaPoolOfModel(ev.model);
      if (poolId === 'gemini') {
        gemini.tokens += ev.stepTokens;
        gemini.steps += 1;
        gemini._rawCost += ev.stepCostUsd;
        total.tokens += ev.stepTokens;
        total.steps += 1;
        total._rawCost += ev.stepCostUsd;
      } else if (includeClaudeGpt) {
        claude.tokens += ev.stepTokens;
        claude.steps += 1;
        claude._rawCost += ev.stepCostUsd;
        total.tokens += ev.stepTokens;
        total.steps += 1;
        total._rawCost += ev.stepCostUsd;
      }
    }
  }

  const shareOf = (bucket) => {
    if (total._rawCost > 0) return roundPercent((bucket._rawCost / total._rawCost) * 100);
    if (total.tokens > 0) return roundPercent((bucket.tokens / total.tokens) * 100);
    return 0;
  };

  return {
    windowDays: 7,
    since: new Date(sinceMs).toISOString(),
    total: {
      tokens: total.tokens,
      steps: total.steps,
      estimatedCostUsd: roundUsd(total._rawCost),
    },
    byPool: {
      gemini: {
        tokens: gemini.tokens,
        steps: gemini.steps,
        estimatedCostUsd: roundUsd(gemini._rawCost),
        sharePercent: shareOf(gemini),
      },
      claude: {
        tokens: claude.tokens,
        steps: claude.steps,
        estimatedCostUsd: roundUsd(claude._rawCost),
        sharePercent: shareOf(claude),
      },
    },
  };
}

function classifyQuotaPool(label, rawModel) {
  const s = `${label || ''} ${rawModel || ''}`.toLowerCase();
  if (s.includes('gemini') || s.includes('orchestrator')) return 'gemini';
  if (s.includes('claude')) return 'claude';
  return 'other';
}

function baseModelName(label) {
  return String(label || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();
}

function windowKindFromReset(resetInSec) {
  if (resetInSec === null || !Number.isFinite(resetInSec)) return 'unknown';
  return resetInSec > WEEKLY_RESET_THRESHOLD_SEC ? 'weekly' : '5h';
}

function buildQuotaPools(items) {
  // Determine Claude's reset signature so shared third-party models (e.g. GPT-OSS)
  // that share the exact same resetTime & remainingPercent merge into the Claude pool
  // rather than creating a noisy duplicate third gauge.
  const claudeRef = items.find((it) => it.pool === 'claude') || null;
  const groups = new Map();

  for (const it of items) {
    let poolId = it.pool;
    if (
      poolId === 'other' &&
      claudeRef &&
      it.resetTime &&
      it.resetTime === claudeRef.resetTime &&
      Math.abs(it.remainingPercent - claudeRef.remainingPercent) < 0.05
    ) {
      poolId = 'claude';
    }

    let g = groups.get(poolId);
    if (!g) {
      g = {
        id: poolId,
        label: poolId === 'gemini' ? 'Gemini' : poolId === 'claude' ? 'Claude and GPT' : 'Other',
        minRemaining: it.remainingPercent,
        resetTime: it.resetTime,
        resetInSec: it.resetInSec,
        modelCount: 0,
        sampleSet: new Set(),
      };
      groups.set(poolId, g);
    }
    g.modelCount += 1;
    if (it.remainingPercent < g.minRemaining) {
      g.minRemaining = it.remainingPercent;
      g.resetTime = it.resetTime;
      g.resetInSec = it.resetInSec;
    } else if (!g.resetTime && it.resetTime) {
      g.resetTime = it.resetTime;
      g.resetInSec = it.resetInSec;
    }
    const base = baseModelName(it.label);
    if (base && g.sampleSet.size < 4) g.sampleSet.add(base);
  }

  const order = { gemini: 0, claude: 1, other: 2 };
  return [...groups.values()]
    .sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9))
    .map((g) => {
      const remainingPercent = roundOneDecimal(g.minRemaining);
      const usedPercent = roundOneDecimal(100 - remainingPercent);
      const status =
        remainingPercent <= 0 ? 'exhausted' : remainingPercent <= 20 ? 'low' : 'ok';
      return {
        id: g.id,
        label: g.label,
        remainingPercent,
        usedPercent,
        resetTime: g.resetTime,
        resetInSec: g.resetInSec,
        windowKind: windowKindFromReset(g.resetInSec),
        status,
        modelCount: g.modelCount,
        sampleModels: [...g.sampleSet],
      };
    });
}

function parseQuotaBucket(b, nowMs) {
  const resetTime = toIso(b?.resetTime);
  const resetMs = toMs(resetTime);
  const resetInSec = resetMs > nowMs ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;

  const hasFrac =
    b?.remainingFraction !== undefined &&
    b?.remainingFraction !== null &&
    Number.isFinite(Number(b.remainingFraction));
  const remainingFrac = hasFrac
    ? Math.max(0, Math.min(1, Number(b.remainingFraction)))
    : resetTime || b?.disabled
      ? 0
      : 1;

  const remainingPercent = roundOneDecimal(remainingFrac * 100);
  const usedPercent = roundOneDecimal(100 - remainingPercent);
  const status = remainingPercent <= 0 ? 'exhausted' : remainingPercent <= 20 ? 'low' : 'ok';

  return {
    bucketId: b?.bucketId || null,
    window: String(b?.window || '').toLowerCase() || windowKindFromReset(resetInSec),
    remainingPercent,
    usedPercent,
    resetTime,
    resetInSec,
    status,
    disabled: Boolean(b?.disabled),
    description: typeof b?.description === 'string' ? b.description : null,
  };
}

function classifySummaryGroupId(displayName, buckets) {
  const name = String(displayName || '');
  const bucketIds = (Array.isArray(buckets) ? buckets : [])
    .map((b) => String(b?.bucketId || '').toLowerCase())
    .join(' ');
  if (/gemini/i.test(name) || /\bgemini\b/.test(bucketIds) || bucketIds.includes('gemini-')) {
    return 'gemini';
  }
  if (/claude|gpt|3p/i.test(name) || /\b3p\b/.test(bucketIds) || bucketIds.includes('3p-')) {
    return 'claude';
  }
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'other';
}

function parseQuotaSummaryGroups(summaryData, nowMs) {
  const groups = summaryData?.response?.groups || summaryData?.groups || [];
  const map = new Map();
  if (!Array.isArray(groups)) return map;

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    if (!rawBuckets.length) continue;

    const id = classifySummaryGroupId(group.displayName, rawBuckets);
    const label =
      id === 'gemini'
        ? 'Gemini'
        : id === 'claude'
          ? 'Claude and GPT'
          : String(group.displayName || 'Other').trim();

    let fiveHour = null;
    let weekly = null;
    for (const rawB of rawBuckets) {
      const parsed = parseQuotaBucket(rawB, nowMs);
      if (parsed.window === '5h' && !fiveHour) fiveHour = parsed;
      else if (parsed.window === 'weekly' && !weekly) weekly = parsed;
    }

    let sampleModels = [];
    if (typeof group.description === 'string') {
      const m = group.description.match(/Models within this group:\s*(.+)$/i);
      if (m && m[1]) {
        sampleModels = m[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 4);
      }
    }

    map.set(id, { id, label, fiveHour, weekly, sampleModels });
  }
  return map;
}

function mergeSummaryIntoPools(statusPools, summaryMap) {
  const byId = new Map();
  for (const p of Array.isArray(statusPools) ? statusPools : []) {
    byId.set(p.id, { ...p });
  }
  for (const [id, sm] of summaryMap.entries()) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        label: sm.label,
        remainingPercent: 100,
        usedPercent: 0,
        resetTime: null,
        resetInSec: null,
        windowKind: 'unknown',
        status: 'ok',
        modelCount: sm.sampleModels.length,
        sampleModels: sm.sampleModels,
      });
    }
  }

  const order = { gemini: 0, claude: 1, other: 2 };
  const merged = [];
  for (const pool of byId.values()) {
    const sm = summaryMap.get(pool.id);
    if (!sm) {
      merged.push({
        ...pool,
        fiveHour: null,
        weekly: null,
        fiveHourDisabled: false,
      });
      continue;
    }

    const fiveHour = sm.fiveHour || null;
    const weekly = sm.weekly || null;
    let primary = null;
    let windowKind = pool.windowKind;
    let fiveHourDisabled = Boolean(fiveHour?.disabled);

    if (fiveHour && !fiveHour.disabled) {
      primary = fiveHour;
      windowKind = '5h';
      fiveHourDisabled = false;
    } else if (weekly) {
      primary = weekly;
      windowKind = 'weekly';
      fiveHourDisabled = Boolean(fiveHour?.disabled);
    } else if (fiveHour) {
      primary = fiveHour;
      windowKind = '5h';
      fiveHourDisabled = Boolean(fiveHour.disabled);
    }

    merged.push({
      ...pool,
      label: sm.label || pool.label,
      remainingPercent: primary ? primary.remainingPercent : pool.remainingPercent,
      usedPercent: primary ? primary.usedPercent : pool.usedPercent,
      resetTime: primary ? primary.resetTime : pool.resetTime,
      resetInSec: primary ? primary.resetInSec : pool.resetInSec,
      windowKind,
      status: primary ? primary.status : pool.status,
      modelCount: pool.modelCount || sm.sampleModels.length,
      sampleModels:
        Array.isArray(pool.sampleModels) && pool.sampleModels.length
          ? pool.sampleModels
          : sm.sampleModels,
      fiveHour,
      weekly,
      fiveHourDisabled,
    });
  }

  return merged.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9));
}

function extractCredits(planStatus) {
  if (!planStatus || typeof planStatus !== 'object') return null;
  const numOrNull = (v) =>
    v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : null;
  const availablePromptCredits = numOrNull(planStatus.availablePromptCredits);
  const availableFlowCredits = numOrNull(planStatus.availableFlowCredits);
  const monthlyPromptCredits = numOrNull(planStatus.planInfo?.monthlyPromptCredits);
  const monthlyFlowCredits = numOrNull(planStatus.planInfo?.monthlyFlowCredits);
  if (
    availablePromptCredits === null &&
    availableFlowCredits === null &&
    monthlyPromptCredits === null &&
    monthlyFlowCredits === null
  ) {
    return null;
  }
  return {
    availablePromptCredits,
    availableFlowCredits,
    monthlyPromptCredits,
    monthlyFlowCredits,
  };
}

let lastRecordedSnap = null;
let snapFileCache = { path: '', statKey: '', rows: [] };

function resolveQuotaHistoryPath() {
  if (process.env.SWARM_COST_QUOTA_HISTORY_PATH) {
    return resolve(process.env.SWARM_COST_QUOTA_HISTORY_PATH);
  }
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return join(resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR), 'quota-history.jsonl');
  }
  const appData = findAppDataDirs()[0] || join(homedir(), '.gemini', 'antigravity');
  return join(appData, 'sidecar_data', 'swarm-cost-monitor', 'swarm_cost', 'data', 'quota-history.jsonl');
}

function loadQuotaSnapshots(sinceMs = 0) {
  try {
    const filePath = resolveQuotaHistoryPath();
    const st = safeStat(filePath);
    if (!st || !st.isFile) return [];
    const statKey = `${st.mtimeMs}:${st.size}`;
    let rows;
    if (snapFileCache.path === filePath && snapFileCache.statKey === statKey) {
      rows = snapFileCache.rows;
    } else {
      const txt = safeReadUtf8(filePath);
      rows = [];
      if (txt) {
        for (const line of txt.split(/\r?\n/)) {
          const t = line.trim();
          if (!t) continue;
          try {
            const obj = JSON.parse(t);
            if (obj && Number.isFinite(obj.ts)) rows.push(obj);
          } catch {
            // Skip malformed JSONL line.
          }
        }
        rows.sort((a, b) => a.ts - b.ts);
      }
      snapFileCache = { path: filePath, statKey, rows };
    }
    return sinceMs > 0 ? rows.filter((r) => r.ts >= sinceMs) : rows;
  } catch {
    return [];
  }
}

function buildSnapshotEntry(payload, nowMs) {
  const pickPool = (id) => {
    const p = (payload?.pools || []).find((x) => x.id === id);
    if (!p) return null;
    const h5 = p.fiveHour || (p.windowKind === '5h' ? p : null);
    const wk = p.weekly || (p.windowKind === 'weekly' ? p : null);
    return {
      h5: h5 ? Number(h5.remainingPercent) : null,
      wk: wk ? Number(wk.remainingPercent) : null,
      h5Reset: h5?.resetTime || null,
      wkReset: wk?.resetTime || null,
    };
  };
  return {
    ts: nowMs,
    gemini: pickPool('gemini'),
    claude: pickPool('claude'),
  };
}

function snapChangedEnough(prev, next) {
  if (!prev) return true;
  if (next.ts - prev.ts >= 5 * 60 * 1000) return true;
  for (const k of ['gemini', 'claude']) {
    const a = prev[k];
    const b = next[k];
    if (!a && !b) continue;
    if (!a || !b) return true;
    if ((a.h5Reset || '') !== (b.h5Reset || '')) return true;
    if ((a.wkReset || '') !== (b.wkReset || '')) return true;
    if (a.h5 !== null && b.h5 !== null && Math.abs(a.h5 - b.h5) >= 0.1) return true;
    if (a.wk !== null && b.wk !== null && Math.abs(a.wk - b.wk) >= 0.1) return true;
    if ((a.h5 === null) !== (b.h5 === null) || (a.wk === null) !== (b.wk === null)) return true;
  }
  return false;
}

function recordQuotaSnapshot(payload, nowMs) {
  try {
    if (!payload?.available || !Array.isArray(payload.pools) || !payload.pools.length) return;
    const entry = buildSnapshotEntry(payload, nowMs);
    if (!entry.gemini && !entry.claude) return;

    const filePath = resolveQuotaHistoryPath();
    if (!lastRecordedSnap) {
      const existing = loadQuotaSnapshots(0);
      if (existing.length) lastRecordedSnap = existing[existing.length - 1];
    }
    if (!snapChangedEnough(lastRecordedSnap, entry)) return;

    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf-8');
    lastRecordedSnap = entry;
    snapFileCache = { path: '', statKey: '', rows: [] };

    const allRows = loadQuotaSnapshots(0);
    if (allRows.length > 2000) {
      const cutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
      const kept = allRows.filter((r) => r.ts >= cutoff);
      writeFileSync(filePath, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf-8');
      snapFileCache = { path: '', statKey: '', rows: [] };
    }
  } catch {
    // Never fail quota probing on disk write issues.
  }
}

/**
 * Optional local Language Server quota probe via RetrieveUserQuotaSummary + GetUserStatus.
 * Always fails soft and returns a clean schema if unavailable.
 */
export async function probeQuotas({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && quotaCache.payload && nowMs - quotaCache.fetchedAtMs < QUOTA_TTL_MS) {
    return quotaCache.payload;
  }

  const fetchedAt = new Date(nowMs).toISOString();
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;

  const emptyUnavailable = (reason) => ({
    available: false,
    source: 'unavailable',
    reason,
    fetchedAt,
    planTier: null,
    credits: null,
    pools: [],
    items: [],
  });

  if (!lsAddr || !csrfToken) {
    const payload = emptyUnavailable('Local Language Server RPC environment variables are not set');
    quotaCache = { fetchedAtMs: nowMs, payload };
    return payload;
  }

  const baseUrl = /^https?:\/\//i.test(lsAddr) ? lsAddr.replace(/\/+$/, '') : `http://${lsAddr}`;
  const summaryUrl = `${baseUrl}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`;
  const statusUrl = `${baseUrl}/exa.language_server_pb.LanguageServerService/GetUserStatus`;

  const fetchRpcJson = async (url) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrfToken,
      },
      body: '{}',
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const err = new Error(`Language Server returned HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    return res.json();
  };

  try {
    const [summaryRes, statusRes] = await Promise.allSettled([
      fetchRpcJson(summaryUrl),
      fetchRpcJson(statusUrl),
    ]);

    let planTier = null;
    let credits = null;
    const items = [];
    if (statusRes.status === 'fulfilled' && statusRes.value) {
      const data = statusRes.value;
      const userStatus = data?.userStatus || {};
      planTier =
        (typeof userStatus?.userTier?.name === 'string' && userStatus.userTier.name.trim()) ||
        (typeof userStatus?.planStatus?.planInfo?.planName === 'string' &&
          userStatus.planStatus.planInfo.planName.trim()) ||
        null;
      credits = extractCredits(userStatus?.planStatus);

      const rawConfigs =
        userStatus?.cascadeModelConfigData?.clientModelConfigs ||
        data?.cascadeModelConfigData?.clientModelConfigs ||
        data?.clientModelConfigs ||
        [];

      const seen = new Set();
      for (const cfg of Array.isArray(rawConfigs) ? rawConfigs : []) {
        const qi = cfg?.quotaInfo;
        if (!qi || typeof qi !== 'object') continue;

        const rawModel =
          cfg?.modelOrAlias?.model ||
          cfg?.modelOrAlias?.alias ||
          cfg?.model ||
          cfg?.label ||
          '';
        const label = String(cfg?.label || formatModelLabel(rawModel) || rawModel || 'Model').trim();
        const id = String(rawModel || label).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const resetTime = toIso(qi.resetTime);
        const resetMs = toMs(resetTime);
        const resetInSec = resetMs > nowMs ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;

        // Proto3 omits float 0.0 in JSON serialization: when quotaInfo has resetTime
        // but omits remainingFraction, the pool is exhausted (0%), NOT 100%.
        const hasFrac =
          qi.remainingFraction !== undefined &&
          qi.remainingFraction !== null &&
          Number.isFinite(Number(qi.remainingFraction));
        const remainingFrac = hasFrac
          ? Math.max(0, Math.min(1, Number(qi.remainingFraction)))
          : resetTime
            ? 0
            : 1;

        const remainingPercent = roundPercent(remainingFrac * 100);
        const usedPercent = roundPercent(100 - remainingPercent);
        const pool = classifyQuotaPool(label, rawModel);
        const windowKind = windowKindFromReset(resetInSec);

        let status = 'ok';
        if (remainingPercent <= 0) status = 'exhausted';
        else if (remainingPercent <= 20) status = 'low';

        items.push({
          id,
          label,
          model: String(rawModel || id),
          pool,
          remainingPercent,
          usedPercent,
          resetTime,
          resetInSec,
          windowKind,
          status,
        });
      }
    }

    const statusPools = buildQuotaPools(items);
    const summaryMap =
      summaryRes.status === 'fulfilled' && summaryRes.value
        ? parseQuotaSummaryGroups(summaryRes.value, nowMs)
        : new Map();
    const pools = mergeSummaryIntoPools(statusPools, summaryMap);

    let payload;
    if (pools.length > 0) {
      payload = {
        available: true,
        source: summaryMap.size > 0 ? 'ls_rpc_quota_summary' : 'ls_rpc',
        reason: null,
        fetchedAt,
        planTier,
        credits,
        pools,
        items,
      };
      recordQuotaSnapshot(payload, nowMs);
    } else if (summaryRes.status === 'rejected' && statusRes.status === 'rejected') {
      const err = summaryRes.reason || statusRes.reason;
      const reason = err?.httpStatus
        ? `Language Server returned HTTP ${err.httpStatus}`
        : err?.name === 'TimeoutError'
          ? 'Language Server RPC timed out'
          : 'Language Server RPC unreachable';
      payload = emptyUnavailable(reason);
    } else {
      payload = {
        ...emptyUnavailable('Language Server did not return model quota entries'),
        planTier,
        credits,
      };
    }

    quotaCache = { fetchedAtMs: nowMs, payload };
    return payload;
  } catch (err) {
    const payload = emptyUnavailable(
      err?.name === 'TimeoutError' ? 'Language Server RPC timed out' : 'Language Server RPC unreachable'
    );
    quotaCache = { fetchedAtMs: nowMs, payload };
    return payload;
  }
}

/**
 * Resolve which swarm & member a conversationId belongs to.
 */
function resolveConversation(swarmsById, orderedIds, conversationId) {
  if (!conversationId || !ID_RE.test(conversationId)) {
    return { activeSwarmId: null, activeMemberName: null };
  }
  const needle = conversationId.toLowerCase();
  for (const id of orderedIds) {
    const sw = swarmsById.get(id);
    if (!sw) continue;
    if (sw.id.toLowerCase() === needle) {
      const coord = sw.workers.find((w) => w.conversationId.toLowerCase() === needle);
      return { activeSwarmId: sw.id, activeMemberName: coord?.name || 'coordinator' };
    }
    const member = sw.workers.find((w) => w.conversationId.toLowerCase() === needle);
    if (member) {
      return { activeSwarmId: sw.id, activeMemberName: member.name };
    }
  }
  return { activeSwarmId: null, activeMemberName: null };
}

/**
 * Fetch real Antigravity conversation titles via GetAllCascadeTrajectories.
 * Always fails soft and caches for 15s.
 */
async function fetchConversationSummaries({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && nowMs - summariesCache.fetchedAtMs < SUMMARIES_TTL_MS) {
    return summariesCache.map;
  }

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrfToken) {
    summariesCache = { fetchedAtMs: nowMs, map: summariesCache.map };
    return summariesCache.map;
  }

  const baseUrl = /^https?:\/\//i.test(lsAddr) ? lsAddr.replace(/\/+$/, '') : `http://${lsAddr}`;
  const url = `${baseUrl}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrfToken,
      },
      body: '{}',
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      summariesCache = { fetchedAtMs: nowMs, map: summariesCache.map };
      return summariesCache.map;
    }
    const data = await res.json();
    const rawSummaries = data?.trajectorySummaries;
    const nextMap = new Map();
    if (rawSummaries && typeof rawSummaries === 'object') {
      for (const [convId, entry] of Object.entries(rawSummaries)) {
        if (!entry || typeof entry !== 'object') continue;
        const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
        nextMap.set(convId.toLowerCase(), {
          summary,
          status: typeof entry.status === 'string' ? entry.status : '',
          stepCount: Number(entry.stepCount) || 0,
        });
      }
    }
    summariesCache = { fetchedAtMs: nowMs, map: nextMap };
    return nextMap;
  } catch {
    summariesCache = { fetchedAtMs: nowMs, map: summariesCache.map };
    return summariesCache.map;
  }
}

/**
 * Build the `GET /api/overview` payload.
 */
export async function getOverview({
  conversationId = null,
  includeClaudeGpt = false,
  force = false,
} = {}) {
  const scan = scanSwarms({ force, includeClaudeGpt });
  const [rawQuotas, summaries] = await Promise.all([
    probeQuotas({ force }),
    fetchConversationSummaries({ force }),
  ]);
  const quotas = {
    ...rawQuotas,
    weeklyLocalUsage: scan.weeklyLocalUsage,
  };
  const { entries: brainEntries } = collectBrainEntries();
  const calibration = computeQuotaCalibration(rawQuotas, brainEntries);

  const resolvedConv = conversationId && ID_RE.test(conversationId) ? conversationId : null;
  const { activeSwarmId, activeMemberName } = resolveConversation(
    scan.swarmsById,
    scan.orderedIds,
    resolvedConv
  );

  let activeSwarmCount = 0;
  let workerCount = 0;
  let activeWorkerCount = 0;
  let steps = 0;
  let plannerSteps = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let thinkingTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let totalRawCostUsd = 0;
  let totalQuotaWeightUsd = 0;
  let totalRawWeeklyPct = 0;
  let totalRawFiveHourPct = 0;

  const list = scan.orderedIds.map((id) => scan.swarmsById.get(id)).filter(Boolean);
  const swarmQuotaById = new Map();
  for (const sw of list) {
    if (sw.status === 'active') activeSwarmCount++;
    workerCount += sw.totals.workerCount;
    activeWorkerCount += sw.totals.activeWorkerCount;
    steps += sw.totals.steps;
    plannerSteps += sw.totals.plannerSteps;
    toolCalls += sw.totals.toolCalls;
    inputTokens += sw.totals.inputTokens;
    cacheReadTokens += sw.totals.cacheReadTokens;
    thinkingTokens += sw.totals.thinkingTokens;
    outputTokens += sw.totals.outputTokens;
    totalTokens += sw.totals.totalTokens;
    totalRawCostUsd += sw.totals._rawCostUsd;
    totalQuotaWeightUsd += sw.totals.quotaWeightUsd || 0;

    const { rawWeeklySum, rawFiveHourSum } = enrichModelsWithQuota(sw.models || [], calibration);
    totalRawWeeklyPct += rawWeeklySum;
    totalRawFiveHourPct += rawFiveHourSum;

    let leaderQuota = { rawW: 0, rawH: 0 };
    if (sw.leaderTotals) {
      const leaderW = (sw.workers || []).find(
        (w) =>
          w.role === 'coordinator' ||
          w.name === 'coordinator' ||
          w.name === 'parent' ||
          (w.conversationId && w.conversationId.toLowerCase() === sw.id.toLowerCase())
      );
      if (leaderW) leaderQuota = enrichWorkerWithQuota(leaderW, calibration);
    }
    swarmQuotaById.set(sw.id, { rawWeeklySum, rawFiveHourSum, leaderQuota });
  }

  const swarms = list.map((sw) => {
    const convTitle = summaries.get(sw.id.toLowerCase())?.summary || '';
    const sq = swarmQuotaById.get(sw.id) || { rawWeeklySum: 0, rawFiveHourSum: 0, leaderQuota: { rawW: 0, rawH: 0 } };
    return {
      id: sw.id,
      title: convTitle || sw.title,
      swarmTitle: sw.title,
      kind: sw.kind,
      isActiveConversation: Boolean(activeSwarmId && sw.id === activeSwarmId),
      status: sw.status,
      workerCount: sw.totals.workerCount,
      activeWorkerCount: sw.totals.activeWorkerCount,
      killedWorkerCount: sw.totals.killedWorkerCount,
      steps: sw.totals.steps,
      plannerSteps: sw.totals.plannerSteps,
      toolCalls: sw.totals.toolCalls,
      inputTokens: sw.totals.inputTokens,
      cacheReadTokens: sw.totals.cacheReadTokens,
      thinkingTokens: sw.totals.thinkingTokens,
      outputTokens: sw.totals.outputTokens,
      totalTokens: sw.totals.totalTokens,
      estimatedCostUsd: sw.totals.estimatedCostUsd,
      quotaWeightUsd: roundUsd(sw.totals.quotaWeightUsd || 0),
      estimatedWeeklyQuotaPct: roundQuotaPct(sq.rawWeeklySum),
      estimatedFiveHourQuotaPct: roundQuotaPct(sq.rawFiveHourSum),
      quotaSharePercent:
        totalRawWeeklyPct > 0 ? roundPercent((sq.rawWeeklySum / totalRawWeeklyPct) * 100) : 0,
      costSharePercent: totalRawCostUsd > 0 ? roundPercent((sw.totals._rawCostUsd / totalRawCostUsd) * 100) : 0,
      tokenSharePercent: totalTokens > 0 ? roundPercent((sw.totals.totalTokens / totalTokens) * 100) : 0,
      tokenSource: sw.tokenSource,
      primaryModel: sw.primaryModel,
      primaryModelLabel: sw.primaryModelLabel,
      models: sw.modelIds,
      startedAt: sw.startedAt,
      lastActiveAt: sw.lastActiveAt,
      boardMessages: sw.boardMessages,
      leaderTotals: sw.leaderTotals
        ? {
            workerCount: sw.leaderTotals.workerCount,
            activeWorkerCount: sw.leaderTotals.activeWorkerCount,
            killedWorkerCount: sw.leaderTotals.killedWorkerCount,
            steps: sw.leaderTotals.steps,
            plannerSteps: sw.leaderTotals.plannerSteps,
            toolCalls: sw.leaderTotals.toolCalls,
            inputTokens: sw.leaderTotals.inputTokens,
            cacheReadTokens: sw.leaderTotals.cacheReadTokens,
            thinkingTokens: sw.leaderTotals.thinkingTokens,
            outputTokens: sw.leaderTotals.outputTokens,
            totalTokens: sw.leaderTotals.totalTokens,
            estimatedCostUsd: sw.leaderTotals.estimatedCostUsd,
            quotaWeightUsd: roundUsd(sw.leaderTotals.quotaWeightUsd || 0),
            estimatedWeeklyQuotaPct: roundQuotaPct(sq.leaderQuota.rawW),
            estimatedFiveHourQuotaPct: roundQuotaPct(sq.leaderQuota.rawH),
          }
        : null,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    cached: scan.cached,
    includeClaudeGpt: Boolean(includeClaudeGpt),
    activeConversationId: resolvedConv,
    activeSwarmId,
    activeMemberName,
    quotaCalibration: calibration,
    totals: {
      swarmCount: swarms.length,
      activeSwarmCount,
      workerCount,
      activeWorkerCount,
      steps,
      plannerSteps,
      toolCalls,
      inputTokens,
      cacheReadTokens,
      thinkingTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: roundUsd(totalRawCostUsd),
      quotaWeightUsd: roundUsd(totalQuotaWeightUsd),
      estimatedWeeklyQuotaPct: roundQuotaPct(totalRawWeeklyPct),
      estimatedFiveHourQuotaPct: roundQuotaPct(totalRawFiveHourPct),
    },
    swarms,
    quotas,
  };
}

function extractSwarmRoundsMeta(sw) {
  const entries = sw._memberEntries || [];
  const coordEntry =
    entries.find(
      (e) =>
        e.role === 'coordinator' ||
        e.name === 'coordinator' ||
        e.name === 'parent' ||
        (e.conversationId && e.conversationId.toLowerCase() === sw.id.toLowerCase())
    ) ||
    entries[0] ||
    null;
  const coordTr = coordEntry
    ? analyzeTranscript(sw._appData, coordEntry.conversationId, coordEntry.rosterModel)
    : null;
  const turns = coordTr?.userTurns || [];
  return turns.map((turn, i) => {
    const next = turns[i + 1] || null;
    return {
      index: i + 1,
      startedMs: turn.timestampMs,
      endedMs: next ? next.timestampMs : null,
      startedAt: turn.timestamp,
      endedAt: next ? next.timestamp : sw.lastActiveAt || turn.timestamp,
      prompt: turn.prompt || '',
      isLatest: i === turns.length - 1,
    };
  });
}

function buildSwarmRoundsSummary(sw, roundsMeta, calibration, includeClaudeGpt = false) {
  const n = roundsMeta.length;
  if (!n) return [];

  const buckets = roundsMeta.map((r) => ({
    index: r.index,
    isLatest: r.isLatest,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    prompt: r.prompt,
    workerSet: new Set(),
    steps: 0,
    plannerSteps: 0,
    toolCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    quotaWeightUsd: 0,
    weeklyPct: 0,
    fiveHourPct: 0,
  }));

  const findRoundIdx = (ts) => {
    if (!(ts > 0) || ts < roundsMeta[0].startedMs) return -1;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (roundsMeta[mid].startedMs <= ts) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  for (const entry of sw._memberEntries || []) {
    const isCoord =
      entry.role === 'coordinator' ||
      entry.name === 'coordinator' ||
      entry.name === 'parent' ||
      (entry.conversationId && entry.conversationId.toLowerCase() === sw.id.toLowerCase());
    const tr = analyzeTranscript(sw._appData, entry.conversationId, entry.rosterModel);
    const rawEvCount = new Array(n).fill(0);
    const keptEvCount = new Array(n).fill(0);
    const stepTsCount = new Array(n).fill(0);

    for (const ev of tr?.timelineEvents || []) {
      const idx = findRoundIdx(ev.timestampMs);
      if (idx < 0) continue;
      rawEvCount[idx]++;
      if (!includeClaudeGpt && isClaudeGptModel(ev.model)) continue;
      keptEvCount[idx]++;
      const b = buckets[idx];
      b.plannerSteps++;
      b.toolCalls += ev.toolCalls || 0;
      b.inputTokens += ev.inputTokens || 0;
      b.cacheReadTokens += ev.cacheReadTokens || 0;
      b.totalTokens += ev.stepTokens || 0;
      b.costUsd += ev.stepCostUsd || 0;
      b.quotaWeightUsd += ev.quotaWeightUsd || 0;
      const est = modelQuotaEstimate(ev.model, ev.quotaWeightUsd || 0, calibration);
      b.weeklyPct += est.weeklyPct;
      b.fiveHourPct += est.fiveHourPct;
    }

    for (const ts of tr?.stepTimestamps || []) {
      const idx = findRoundIdx(ts);
      if (idx >= 0) stepTsCount[idx]++;
    }

    for (let idx = 0; idx < n; idx++) {
      const rawCount = rawEvCount[idx];
      const keptCount = keptEvCount[idx];
      const tsCount = stepTsCount[idx];
      if (!isCoord) {
        if (!includeClaudeGpt && rawCount > 0 && keptCount === 0) continue;
        if (keptCount === 0 && tsCount === 0) continue;
        if (!includeClaudeGpt && rawCount === 0 && isClaudeGptModel(entry.rosterModel)) continue;
      }
      buckets[idx].workerSet.add(entry.name);
      const rawRatio = rawCount > 0 ? keptCount / rawCount : 1;
      const wSteps = includeClaudeGpt
        ? tsCount || keptCount
        : keptCount > 0
          ? Math.max(keptCount, Math.round((tsCount || keptCount) * rawRatio))
          : 0;
      buckets[idx].steps += wSteps;
    }
  }

  let sumWeekly = 0;
  let sumCost = 0;
  let sumTokens = 0;
  let sumSteps = 0;
  for (const b of buckets) {
    sumWeekly += b.weeklyPct;
    sumCost += b.costUsd;
    sumTokens += b.totalTokens;
    sumSteps += b.steps;
  }

  return buckets.map((b) => ({
    index: b.index,
    isLatest: b.isLatest,
    startedAt: b.startedAt,
    endedAt: b.endedAt,
    prompt: b.prompt,
    workerCount: b.workerSet.size,
    steps: b.steps,
    plannerSteps: b.plannerSteps,
    toolCalls: b.toolCalls,
    inputTokens: b.inputTokens,
    cacheReadTokens: b.cacheReadTokens,
    totalTokens: b.totalTokens,
    estimatedCostUsd: roundUsd(b.costUsd),
    quotaWeightUsd: roundUsd(b.quotaWeightUsd),
    estimatedWeeklyQuotaPct: roundQuotaPct(b.weeklyPct),
    estimatedFiveHourQuotaPct: roundQuotaPct(b.fiveHourPct),
    quotaSharePercent: sumWeekly > 0 ? roundPercent((b.weeklyPct / sumWeekly) * 100) : 0,
    costSharePercent: sumCost > 0 ? roundPercent((b.costUsd / sumCost) * 100) : 0,
    tokenSharePercent: sumTokens > 0 ? roundPercent((b.totalTokens / sumTokens) * 100) : 0,
    stepSharePercent: sumSteps > 0 ? roundPercent((b.steps / sumSteps) * 100) : 0,
  }));
}

function buildSwarmRoundDetail(sw, convTitle, targetRound, roundsSummary, includeClaudeGpt = false) {
  const rStart = targetRound.startedMs;
  const rEnd = targetRound.endedMs;
  const workers = [];
  const swarmModelMap = new Map();
  const rawTimeline = [];

  let totalSteps = 0;
  let totalPlannerSteps = 0;
  let totalToolCalls = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalThinkingTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalQuotaWeightUsd = 0;
  let activeWorkerCount = 0;
  let roundLastActiveMs = rStart;

  for (const entry of sw._memberEntries || []) {
    const isCoord =
      entry.role === 'coordinator' ||
      entry.name === 'coordinator' ||
      entry.name === 'parent' ||
      (entry.conversationId && entry.conversationId.toLowerCase() === sw.id.toLowerCase());
    const tr = analyzeTranscript(sw._appData, entry.conversationId, entry.rosterModel);
    const rawEvs = (tr?.timelineEvents || []).filter(
      (ev) => ev.timestampMs >= rStart && (rEnd === null || ev.timestampMs < rEnd)
    );
    const evs = includeClaudeGpt ? rawEvs : rawEvs.filter((ev) => !isClaudeGptModel(ev.model));
    const matchedStepTs = (tr?.stepTimestamps || []).filter(
      (ts) => ts >= rStart && (rEnd === null || ts < rEnd)
    );
    if (!isCoord) {
      if (!includeClaudeGpt && rawEvs.length > 0 && evs.length === 0) continue;
      if (evs.length === 0 && matchedStepTs.length === 0) continue;
      if (!includeClaudeGpt && rawEvs.length === 0 && isClaudeGptModel(entry.rosterModel)) continue;
    }

    const baseWorker = (sw.workers || []).find(
      (x) => x.name === entry.name && x.conversationId === entry.conversationId
    );
    let state = 'waiting';
    if (entry.killed) {
      state = 'killed';
    } else if (targetRound.isLatest) {
      state = baseWorker?.state || (tr ? (tr.idle ? 'waiting' : 'working') : 'unknown');
    }
    if (state === 'working') activeWorkerCount++;

    const agg = aggregateMemberEvents(evs, entry.name);
    for (const row of agg.timelineRows) rawTimeline.push(row);

    const memberLastMs = Math.max(
      rStart,
      agg.maxMs || 0,
      matchedStepTs.length ? matchedStepTs[matchedStepTs.length - 1] : 0
    );
    if (memberLastMs > roundLastActiveMs) roundLastActiveMs = memberLastMs;

    const safeRosterModel =
      includeClaudeGpt || !isClaudeGptModel(entry.rosterModel) ? entry.rosterModel : '';
    const model = agg.lastEventModel || safeRosterModel || baseWorker?.model || 'unknown';
    const pricing = resolveModelPricing(model);
    const wPlannerSteps = agg.wPlannerSteps;
    const rawRatio = rawEvs.length > 0 ? evs.length / rawEvs.length : 1;
    const wSteps = includeClaudeGpt
      ? matchedStepTs.length || wPlannerSteps
      : wPlannerSteps > 0
        ? Math.max(wPlannerSteps, Math.round((matchedStepTs.length || wPlannerSteps) * rawRatio))
        : 0;

    totalSteps += wSteps;
    totalPlannerSteps += wPlannerSteps;
    totalToolCalls += agg.wToolCalls;
    totalInputTokens += agg.wIn;
    totalCacheReadTokens += agg.wCache;
    totalThinkingTokens += agg.wThink;
    totalOutputTokens += agg.wOut;
    totalTokens += agg.wTotal;
    totalCostUsd += agg.wCost;
    totalQuotaWeightUsd += agg.wQuotaWeightUsd;

    const workerModelsSeen = new Set();
    const modelBreakdown = [];
    if (agg.perModelStats.size > 0) {
      for (const [mId, stats] of agg.perModelStats.entries()) {
        workerModelsSeen.add(mId);
        const mAgg = swarmModelMap.get(mId) || {
          model: mId,
          modelLabel: formatModelLabel(mId),
          modelFamily: resolveModelPricing(mId).family,
          workerSet: new Set(),
          plannerSteps: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          thinkingTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          quotaWeightUsd: 0,
        };
        mAgg.workerSet.add(entry.name);
        mAgg.plannerSteps += stats.plannerSteps;
        mAgg.inputTokens += stats.inputTokens;
        mAgg.cacheReadTokens += stats.cacheReadTokens;
        mAgg.thinkingTokens += stats.thinkingTokens;
        mAgg.outputTokens += stats.outputTokens;
        mAgg.totalTokens += stats.totalTokens;
        mAgg.estimatedCostUsd += stats.estimatedCostUsd;
        mAgg.quotaWeightUsd += stats.quotaWeightUsd || 0;
        swarmModelMap.set(mId, mAgg);

        modelBreakdown.push({
          model: mId,
          modelLabel: formatModelLabel(mId),
          modelFamily: resolveModelPricing(mId).family,
          plannerSteps: stats.plannerSteps,
          inputTokens: stats.inputTokens,
          cacheReadTokens: stats.cacheReadTokens,
          thinkingTokens: stats.thinkingTokens,
          outputTokens: stats.outputTokens,
          totalTokens: stats.totalTokens,
          estimatedCostUsd: roundUsd(stats.estimatedCostUsd),
          quotaWeightUsd: roundUsd(stats.quotaWeightUsd || 0),
          costSharePercent: agg.wCost > 0 ? roundPercent((stats.estimatedCostUsd / agg.wCost) * 100) : 0,
          tokenSharePercent: agg.wTotal > 0 ? roundPercent((stats.totalTokens / agg.wTotal) * 100) : 0,
          stepSharePercent:
            wPlannerSteps > 0 ? roundPercent((stats.plannerSteps / wPlannerSteps) * 100) : 0,
        });
      }
      modelBreakdown.sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.totalTokens - a.totalTokens ||
          b.plannerSteps - a.plannerSteps
      );
    } else if (model && model !== 'unknown') {
      workerModelsSeen.add(model);
      const mAgg = swarmModelMap.get(model) || {
        model,
        modelLabel: formatModelLabel(model),
        modelFamily: pricing.family,
        workerSet: new Set(),
        plannerSteps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        thinkingTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        quotaWeightUsd: 0,
      };
      mAgg.workerSet.add(entry.name);
      swarmModelMap.set(model, mAgg);
    }

    const wTokenSource =
      agg.exactSteps > 0 && agg.estimatedSteps === 0
        ? 'exact'
        : agg.exactSteps > 0 && agg.estimatedSteps > 0
          ? 'mixed'
          : evs.length > 0
            ? 'estimated'
            : baseWorker?.tokenSource || 'exact';

    workers.push({
      name: entry.name,
      role: entry.role,
      model,
      modelLabel: formatModelLabel(model),
      modelFamily: pricing.family,
      state,
      conversationId: entry.conversationId,
      steps: wSteps,
      plannerSteps: wPlannerSteps,
      toolCalls: agg.wToolCalls,
      inputTokens: agg.wIn,
      cacheReadTokens: agg.wCache,
      thinkingTokens: agg.wThink,
      outputTokens: agg.wOut,
      totalTokens: agg.wTotal,
      estimatedCostUsd: roundUsd(agg.wCost),
      quotaWeightUsd: roundUsd(agg.wQuotaWeightUsd),
      _rawCostUsd: agg.wCost,
      costBreakdown: {
        inputUsd: roundUsd(agg.wInputUsd),
        cacheReadUsd: roundUsd(agg.wCacheUsd),
        outputUsd: roundUsd(agg.wOutputUsd),
      },
      costSharePercent: 0,
      tokenSharePercent: 0,
      stepSharePercent: 0,
      tokenSource: wTokenSource,
      exactSteps: agg.exactSteps,
      estimatedSteps: agg.estimatedSteps,
      modelsUsed: [...workerModelsSeen],
      modelBreakdown,
      lastActiveAt: toIso(memberLastMs),
      boardPosts: null,
      hasQuotaError: Boolean(targetRound.isLatest && tr?.hasQuotaError),
    });
  }

  for (const w of workers) {
    w.costSharePercent = totalCostUsd > 0 ? roundPercent((w._rawCostUsd / totalCostUsd) * 100) : 0;
    w.tokenSharePercent = totalTokens > 0 ? roundPercent((w.totalTokens / totalTokens) * 100) : 0;
    w.stepSharePercent = totalSteps > 0 ? roundPercent((w.steps / totalSteps) * 100) : 0;
    delete w._rawCostUsd;
  }

  workers.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.totalTokens - a.totalTokens ||
      (a.role === 'coordinator' ? -1 : b.role === 'coordinator' ? 1 : 0) ||
      a.name.localeCompare(b.name)
  );

  const models = [...swarmModelMap.values()]
    .map((m) => ({
      model: m.model,
      modelLabel: m.modelLabel,
      modelFamily: m.modelFamily,
      workerCount: m.workerSet.size,
      plannerSteps: m.plannerSteps,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      thinkingTokens: m.thinkingTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      estimatedCostUsd: roundUsd(m.estimatedCostUsd),
      quotaWeightUsd: roundUsd(m.quotaWeightUsd || 0),
      costSharePercent: totalCostUsd > 0 ? roundPercent((m.estimatedCostUsd / totalCostUsd) * 100) : 0,
      tokenSharePercent: totalTokens > 0 ? roundPercent((m.totalTokens / totalTokens) * 100) : 0,
    }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);

  const tokenSource = mergeTokenSources(
    workers.filter((w) => w.plannerSteps > 0).map((w) => w.tokenSource)
  );

  const roundStatus = targetRound.isLatest
    ? activeWorkerCount > 0
      ? 'active'
      : sw.status
    : 'completed';
  const roundEndIso = rEnd !== null ? toIso(rEnd) : toIso(roundLastActiveMs || rStart);

  return {
    generatedAt: new Date().toISOString(),
    id: sw.id,
    title: convTitle || sw.title,
    swarmTitle: sw.title,
    kind: sw.kind,
    status: roundStatus,
    startedAt: targetRound.startedAt,
    lastActiveAt: toIso(roundLastActiveMs || rStart),
    boardMessages: null,
    tokenSource,
    roundMode: 'round',
    roundInfo: {
      index: targetRound.index,
      totalRounds: roundsSummary.length,
      isLatest: targetRound.isLatest,
      prompt: targetRound.prompt,
      startedAt: targetRound.startedAt,
      endedAt: roundEndIso,
      lastActiveAt: toIso(roundLastActiveMs || rStart),
    },
    rounds: roundsSummary,
    totals: {
      workerCount: workers.length,
      activeWorkerCount,
      steps: totalSteps,
      plannerSteps: totalPlannerSteps,
      toolCalls: totalToolCalls,
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      thinkingTokens: totalThinkingTokens,
      outputTokens: totalOutputTokens,
      totalTokens,
      estimatedCostUsd: roundUsd(totalCostUsd),
      quotaWeightUsd: roundUsd(totalQuotaWeightUsd),
    },
    workers,
    models,
    timeline: buildTimeline(rawTimeline),
  };
}

function attachQuotaToSwarmDetail(detail, calibration) {
  const { enriched: enrichedModels } = enrichModelsWithQuota(detail.models || [], calibration);
  const wRes = (detail.workers || []).map((w) => enrichWorkerWithQuota(w, calibration));
  const totalRawW = wRes.reduce((a, r) => a + r.rawW, 0);
  const totalRawH = wRes.reduce((a, r) => a + r.rawH, 0);
  const totalQw = wRes.reduce((a, r) => a + (r.worker.quotaWeightUsd || 0), 0);
  const workers = wRes.map((r) => ({
    ...r.worker,
    quotaSharePercent: totalRawW > 0 ? roundPercent((r.rawW / totalRawW) * 100) : 0,
  }));
  return {
    ...detail,
    quotaCalibration: calibration,
    totals: {
      ...detail.totals,
      quotaWeightUsd: roundUsd(totalQw || detail.totals?.quotaWeightUsd || 0),
      estimatedWeeklyQuotaPct: roundQuotaPct(totalRawW),
      estimatedFiveHourQuotaPct: roundQuotaPct(totalRawH),
    },
    workers,
    models: enrichedModels,
  };
}

/**
 * Build the `GET /api/swarm?id=...&round=all|latest|<N>` and `GET /api/swarms/:id` payload.
 */
export async function getSwarmDetail({
  id = '',
  conversationId = '',
  round = 'all',
  includeClaudeGpt = false,
  force = false,
} = {}) {
  const scan = scanSwarms({ force, includeClaudeGpt });
  let targetId = typeof id === 'string' ? id.trim() : '';

  if (!targetId && conversationId) {
    const resolved = resolveConversation(scan.swarmsById, scan.orderedIds, conversationId);
    targetId = resolved.activeSwarmId || '';
  }

  let sw = targetId ? scan.swarmsById.get(targetId) : null;
  if (!sw && targetId) {
    // Allow resolving by a worker conversationId passed as id.
    const resolved = resolveConversation(scan.swarmsById, scan.orderedIds, targetId);
    if (resolved.activeSwarmId) {
      sw = scan.swarmsById.get(resolved.activeSwarmId) || null;
    }
  }

  if (!sw) return null;

  const [quotas, summaries] = await Promise.all([
    probeQuotas({ force: false }),
    fetchConversationSummaries({ force }),
  ]);
  const { entries: brainEntries } = collectBrainEntries();
  const calibration = computeQuotaCalibration(quotas, brainEntries);
  const convTitle = summaries.get(sw.id.toLowerCase())?.summary || '';
  const roundsMeta = extractSwarmRoundsMeta(sw);
  const roundsSummary = buildSwarmRoundsSummary(sw, roundsMeta, calibration, includeClaudeGpt);

  const roundParam = typeof round === 'string' ? round.trim().toLowerCase() : String(round || 'all');
  if (roundParam && roundParam !== 'all' && roundsMeta.length > 0) {
    let targetRound = null;
    if (roundParam === 'latest') {
      targetRound = roundsMeta[roundsMeta.length - 1];
    } else {
      const idx = parseInt(roundParam, 10);
      if (Number.isFinite(idx) && idx >= 1) {
        targetRound = roundsMeta[Math.min(roundsMeta.length, idx) - 1];
      }
    }
    if (targetRound) {
      const roundDetail = buildSwarmRoundDetail(
        sw,
        convTitle,
        targetRound,
        roundsSummary,
        includeClaudeGpt
      );
      return attachQuotaToSwarmDetail(roundDetail, calibration);
    }
  }

  return attachQuotaToSwarmDetail(
    {
      generatedAt: new Date().toISOString(),
      id: sw.id,
      title: convTitle || sw.title,
      swarmTitle: sw.title,
      kind: sw.kind,
      status: sw.status,
      startedAt: sw.startedAt,
      lastActiveAt: sw.lastActiveAt,
      boardMessages: sw.boardMessages,
      tokenSource: sw.tokenSource,
      roundMode: 'all',
      roundInfo: null,
      rounds: roundsSummary,
      totals: {
        workerCount: sw.totals.workerCount,
        activeWorkerCount: sw.totals.activeWorkerCount,
        steps: sw.totals.steps,
        plannerSteps: sw.totals.plannerSteps,
        toolCalls: sw.totals.toolCalls,
        inputTokens: sw.totals.inputTokens,
        cacheReadTokens: sw.totals.cacheReadTokens,
        thinkingTokens: sw.totals.thinkingTokens,
        outputTokens: sw.totals.outputTokens,
        totalTokens: sw.totals.totalTokens,
        estimatedCostUsd: sw.totals.estimatedCostUsd,
        quotaWeightUsd: sw.totals.quotaWeightUsd || 0,
      },
      workers: sw.workers,
      models: sw.models,
      timeline: sw.timeline,
    },
    calibration
  );
}

function cleanSnippet(text, maxLen = 60) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let s = text
    .replace(/<USER_REQUEST>[\s\S]*$/i, (m) => m.replace(/<\/?USER_REQUEST>/gi, ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen - 1) + '…';
  return s;
}

function summarizeStepForContext(step, idx) {
  if (step.type === 'USER_INPUT') {
    const snippet = extractUserPromptSnippet(step.content) || cleanSnippet(step.content, 56);
    return { category: 'user', label: snippet || `User #${idx + 1}` };
  }
  if (step.type === 'SYSTEM_MESSAGE') {
    const snippet = cleanSnippet(step.content, 56);
    return { category: 'system_msg', label: snippet || `System #${idx + 1}` };
  }
  if (step.type === 'GENERIC') {
    const snippet = cleanSnippet(step.content, 56);
    return { category: 'tool_outputs', label: snippet || `Tool output #${idx + 1}` };
  }
  if (step.type === 'PLANNER_RESPONSE') {
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const callNames = calls.map((c) => c?.name).filter(Boolean);
    if (callNames.length) {
      const uniq = [...new Set(callNames)];
      const head = uniq.slice(0, 3).join(', ') + (uniq.length > 3 ? ` +${uniq.length - 3}` : '');
      return { category: 'tool_outputs', label: `Calls: ${head}` };
    }
    const snippet = cleanSnippet(step.content, 56);
    return { category: 'assistant', label: snippet || `Assistant #${idx + 1}` };
  }
  return { category: 'system_msg', label: step.type || `Step #${idx + 1}` };
}

const BUILTIN_TOOL_DEFS = [
  { name: 'swarm', tokens: 780, description: 'Manage multi-agent swarm board, workers, models, and workspaces' },
  { name: 'update_steps', tokens: 450, description: 'Live task checklist tracker shown to the user' },
  { name: 'search_marketplace', tokens: 380, description: 'Search Agent Marketplace catalog for plugins and skills' },
  { name: 'run_command', tokens: 330, description: 'Execute terminal commands in the workspace shell' },
  { name: 'schedule', tokens: 310, description: 'Schedule one-shot timers or recurring cron jobs' },
  { name: 'invoke_subagent', tokens: 300, description: 'Launch an isolated background subagent with its own prompt' },
  { name: 'write_file', tokens: 260, description: 'Create, overwrite, or append files and artifacts' },
  { name: 'edit_file', tokens: 250, description: 'Perform targeted single-block replacements in existing files' },
  { name: 'run_workflow', tokens: 220, description: 'Execute Python multi-agent orchestration workflow scripts' },
  { name: 'swarm_wait', tokens: 185, description: 'Sleep until another swarm member posts to the message board' },
  { name: 'read_board', tokens: 170, description: 'Read messages and roster status from the swarm board' },
  { name: 'list_plugin_accounts', tokens: 165, description: 'List authenticated accounts for installed plugins' },
  { name: 'update_focus', tokens: 155, description: 'Update the live high-level status summary in the UI' },
  { name: 'manage_task', tokens: 150, description: 'List, inspect, send input to, or kill background tasks' },
  { name: 'read_file', tokens: 145, description: 'Read text, image, PDF, video, or audio files with line bounds' },
  { name: 'ask_question', tokens: 140, description: 'Ask the user structured multiple-choice clarification questions' },
  { name: 'exit_plan_mode', tokens: 140, description: 'Submit finalized plan and switch to execution turn' },
  { name: 'define_subagent', tokens: 125, description: 'Define a reusable custom subagent type with tool permissions' },
  { name: 'manage_subagents', tokens: 120, description: 'List or terminate active direct subagents' },
  { name: 'search_web', tokens: 85, description: 'Search the web for documentation, APIs, and facts' },
  { name: 'send_message', tokens: 80, description: 'Send a direct message to another agent or subagent' },
  { name: 'post_message', tokens: 70, description: 'Post a message onto the shared swarm board' },
];

function sanitizeDefDescription(text, maxLen = 100) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let s = text
    .replace(/[A-Za-z]:\\[^\s)'"`]+/g, '<path>')
    .replace(/\/(?:Users|home)\/[^\s)'"`]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen - 1) + '…';
  return s;
}

function parseFrontmatterMeta(mdText) {
  if (typeof mdText !== 'string') return { name: '', description: '' };
  const m = mdText.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: '', description: '' };
  const yaml = m[1];
  let name = '';
  let description = '';
  const nameMatch = yaml.match(/^name:\s*(.+)$/m);
  if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const dm = lines[i].match(/^description:\s*(.*)$/);
    if (!dm) continue;
    const first = dm[1].trim();
    if (first === '>' || first === '>-' || first === '|' || first === '|-') {
      const acc = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s+/.test(lines[j])) acc.push(lines[j].trim());
        else break;
      }
      description = acc.join(' ');
    } else {
      description = first.replace(/^["']|["']$/g, '');
    }
    break;
  }
  return { name, description };
}

function scanSkillsInDir(skillsDir, group, seenNames, out) {
  for (const dirName of safeReaddir(skillsDir)) {
    const mdPath = join(skillsDir, dirName, 'SKILL.md');
    const txt = safeReadUtf8(mdPath);
    if (!txt) continue;
    const meta = parseFrontmatterMeta(txt);
    const name = meta.name || dirName;
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const headerLine = `- ${name} (${mdPath}): ${meta.description || ''}`;
    out.push({
      id: `skill:${group}:${name}`,
      name,
      kind: 'skill',
      group,
      tokens: estimateTokensFromText(headerLine),
      bodyTokens: estimateTokensFromText(txt),
      source: 'measured',
      description: sanitizeDefDescription(meta.description || ''),
      matchPaths: [mdPath.replace(/\\/g, '/').toLowerCase()],
    });
  }
}

async function collectToolDefinitions({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && toolDefsCache.items && nowMs - toolDefsCache.fetchedAtMs < TOOL_DEFS_TTL_MS) {
    return toolDefsCache.items;
  }

  const items = [];
  for (const t of BUILTIN_TOOL_DEFS) {
    items.push({
      id: `builtin:${t.name}`,
      name: t.name,
      kind: 'builtin_tool',
      group: 'builtin',
      tokens: t.tokens,
      bodyTokens: 0,
      source: 'builtin_ref',
      description: t.description,
      matchPaths: [],
    });
  }

  const seenSkillNames = new Set();
  const seenRulePaths = new Set();
  const seenMcpKeys = new Set();
  let gotPluginsFromLs = false;

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (lsAddr && csrf) {
    try {
      const base = lsAddr.startsWith('http://') || lsAddr.startsWith('https://') ? lsAddr : `http://${lsAddr}`;
      const res = await fetch(`${base}/exa.language_server_pb.LanguageServerService/GetAllPlugins`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
        body: '{}',
        signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = await res.json();
        const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
        gotPluginsFromLs = true;
        for (const p of plugins) {
          if (!p || p.disabled) continue;
          const group = p.name || 'plugin';

          for (const s of Array.isArray(p.skills) ? p.skills : []) {
            if (!s?.name || seenSkillNames.has(s.name)) continue;
            seenSkillNames.add(s.name);
            const sPath = typeof s.path === 'string' ? s.path : '';
            const headerLine = `- ${s.name}${sPath ? ` (${sPath})` : ''}: ${s.description || ''}`;
            items.push({
              id: `skill:${group}:${s.name}`,
              name: s.name,
              kind: 'skill',
              group,
              tokens: estimateTokensFromText(headerLine),
              bodyTokens: estimateTokensFromText(typeof s.content === 'string' ? s.content : ''),
              source: 'measured',
              description: sanitizeDefDescription(s.description || ''),
              matchPaths: sPath ? [sPath.replace(/\\/g, '/').toLowerCase()] : [],
            });
          }

          for (const r of Array.isArray(p.rules) ? p.rules : []) {
            const abs = typeof r?.absolutePath === 'string' ? r.absolutePath : '';
            if (!abs || seenRulePaths.has(abs.toLowerCase())) continue;
            seenRulePaths.add(abs.toLowerCase());
            const content = safeReadUtf8(abs);
            if (!content) continue;
            const rName = basename(abs);
            items.push({
              id: `rule:${group}:${rName}`,
              name: rName,
              kind: 'rule',
              group,
              tokens: estimateTokensFromText(content),
              bodyTokens: 0,
              source: 'measured',
              description: sanitizeDefDescription(content.slice(0, 140)),
              matchPaths: [abs.replace(/\\/g, '/').toLowerCase()],
            });
          }

          for (const m of Array.isArray(p.mcpServers) ? p.mcpServers : []) {
            const mName = m?.serverName || m?.originalServerName || '';
            if (!mName || seenMcpKeys.has(mName.toLowerCase())) continue;
            seenMcpKeys.add(mName.toLowerCase());
            items.push({
              id: `mcp:${group}:${mName}`,
              name: m.originalServerName || mName,
              kind: 'mcp',
              group,
              tokens: 400,
              bodyTokens: 0,
              source: 'estimated',
              description: sanitizeDefDescription(`MCP server from plugin ${group}`),
              matchPaths: [],
              mcpServerPrefix: mName,
            });
          }
        }
      }
    } catch {
      // Fall back to disk discovery below.
    }
  }

  const configRoot = join(homedir(), '.gemini', 'config');
  if (!gotPluginsFromLs) {
    const pluginsDir = join(configRoot, 'plugins');
    for (const pDir of safeReaddir(pluginsDir)) {
      const pRoot = join(pluginsDir, pDir);
      const manifestRaw = safeReadUtf8(join(pRoot, 'plugin.json'));
      let pName = pDir;
      if (manifestRaw) {
        try {
          const pj = JSON.parse(manifestRaw);
          if (pj?.disabled) continue;
          if (typeof pj?.name === 'string' && pj.name.trim()) pName = pj.name.trim();
        } catch {
          // Ignore malformed JSONC/JSON.
        }
      }
      scanSkillsInDir(join(pRoot, 'skills'), pName, seenSkillNames, items);
      const ruleFile = join(pRoot, 'rules', 'AGENTS.md');
      if (!seenRulePaths.has(ruleFile.toLowerCase())) {
        const rTxt = safeReadUtf8(ruleFile);
        if (rTxt) {
          seenRulePaths.add(ruleFile.toLowerCase());
          items.push({
            id: `rule:${pName}:AGENTS.md`,
            name: 'AGENTS.md',
            kind: 'rule',
            group: pName,
            tokens: estimateTokensFromText(rTxt),
            bodyTokens: 0,
            source: 'measured',
            description: sanitizeDefDescription(rTxt.slice(0, 140)),
            matchPaths: [],
          });
        }
      }
    }
  }

  // Scan built-in skills and standalone user skills/rules/MCP on disk.
  for (const appData of findAppDataDirs()) {
    scanSkillsInDir(join(appData, 'builtin', 'skills'), 'builtin', seenSkillNames, items);
  }
  scanSkillsInDir(join(configRoot, 'skills'), 'user', seenSkillNames, items);

  for (const rName of ['GEMINI.md', 'AGENTS.md']) {
    const rp = join(configRoot, rName);
    if (seenRulePaths.has(rp.toLowerCase())) continue;
    const txt = safeReadUtf8(rp);
    if (txt && txt.trim()) {
      seenRulePaths.add(rp.toLowerCase());
      items.push({
        id: `rule:user:${rName}`,
        name: rName,
        kind: 'rule',
        group: 'user',
        tokens: estimateTokensFromText(txt),
        bodyTokens: 0,
        source: 'measured',
        description: sanitizeDefDescription(txt.slice(0, 140)),
        matchPaths: [],
      });
    }
  }

  const mcpCfgRaw = safeReadUtf8(join(configRoot, 'mcp_config.json'));
  if (mcpCfgRaw && mcpCfgRaw.trim()) {
    try {
      const cfg = JSON.parse(mcpCfgRaw);
      const servers = cfg?.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
      for (const [sName, sCfg] of Object.entries(servers)) {
        if (!sCfg || sCfg.disabled || seenMcpKeys.has(sName.toLowerCase())) continue;
        seenMcpKeys.add(sName.toLowerCase());
        items.push({
          id: `mcp:user:${sName}`,
          name: sName,
          kind: 'mcp',
          group: 'user',
          tokens: 400,
          bodyTokens: 0,
          source: 'estimated',
          description: 'User-configured MCP server',
          matchPaths: [],
          mcpServerPrefix: sName,
        });
      }
    } catch {
      // Ignore invalid mcp_config.json.
    }
  }

  toolDefsCache = { fetchedAtMs: nowMs, items };
  return items;
}

function buildToolDefinitionsSummary(baseItems, { toolCallCounts, loadedSkillPaths, usedTokens, contextWindow }) {
  const enriched = baseItems.map((it) => {
    let usedInSession = 0;
    let tokens = it.tokens;
    if (it.kind === 'builtin_tool') {
      usedInSession = toolCallCounts.get(it.name) || 0;
    } else if (it.kind === 'skill') {
      if (it.matchPaths?.some((p) => loadedSkillPaths.has(p))) {
        usedInSession = 1;
      }
    } else if (it.kind === 'mcp') {
      const prefix = (it.mcpServerPrefix || it.name || '').toLowerCase();
      let mcpTools = 0;
      for (const [tName, cnt] of toolCallCounts.entries()) {
        if (prefix && tName.toLowerCase().includes(prefix)) {
          usedInSession += cnt;
          mcpTools++;
        }
      }
      if (mcpTools > 0) tokens = Math.max(tokens, mcpTools * 220);
    }
    return {
      id: it.id,
      name: it.name,
      kind: it.kind,
      group: it.group,
      tokens,
      bodyTokens: it.bodyTokens || 0,
      usedInSession,
      source: it.source,
      description: it.description || '',
    };
  });

  const totalTokens = enriched.reduce((acc, x) => acc + x.tokens, 0);
  const counts = { total: enriched.length, builtin_tool: 0, skill: 0, rule: 0, mcp: 0 };
  const kindMap = new Map();
  const groupMap = new Map();

  for (const x of enriched) {
    if (counts[x.kind] !== undefined) counts[x.kind]++;
    const kEntry = kindMap.get(x.kind) || { kind: x.kind, count: 0, tokens: 0 };
    kEntry.count++;
    kEntry.tokens += x.tokens;
    kindMap.set(x.kind, kEntry);

    const gKey = `${x.kind}:${x.group}`;
    const gEntry = groupMap.get(gKey) || { group: x.group, kind: x.kind, count: 0, tokens: 0 };
    gEntry.count++;
    gEntry.tokens += x.tokens;
    groupMap.set(gKey, gEntry);
  }

  const byKind = [...kindMap.values()]
    .map((k) => ({
      ...k,
      percent: totalTokens > 0 ? roundPercent((k.tokens / totalTokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const byGroup = [...groupMap.values()]
    .map((g) => ({
      ...g,
      percent: totalTokens > 0 ? roundPercent((g.tokens / totalTokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const items = enriched
    .map((x) => ({
      ...x,
      shareOfDefsPercent: totalTokens > 0 ? roundPercent((x.tokens / totalTokens) * 100) : 0,
      shareOfContextPercent: usedTokens > 0 ? roundPercent((x.tokens / usedTokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.usedInSession - a.usedInSession || a.name.localeCompare(b.name));

  return {
    totalTokens,
    shareOfContextPercent: usedTokens > 0 ? roundPercent((totalTokens / usedTokens) * 100) : 0,
    shareOfLimitPercent: contextWindow > 0 ? roundPercent((totalTokens / contextWindow) * 100) : 0,
    counts,
    byKind,
    byGroup,
    items,
  };
}

/**
 * Build the `GET /api/context?conversationId=...` payload strictly for one conversation.
 * Never falls back to another conversation if conversationId is missing or not found.
 */
export async function getConversationContext({ conversationId = '', force = false } = {}) {
  const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
  const nowIso = new Date().toISOString();

  if (!convId || !ID_RE.test(convId)) {
    return {
      generatedAt: nowIso,
      available: false,
      reason: 'no_conversation',
      conversationId: null,
    };
  }

  let trPath = '';
  let st = null;
  for (const appData of findAppDataDirs()) {
    const candidate = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    const stat = safeStat(candidate);
    if (stat && stat.isFile) {
      trPath = candidate;
      st = stat;
      break;
    }
  }

  if (!trPath || !st) {
    return {
      generatedAt: nowIso,
      available: false,
      reason: 'not_found',
      conversationId: convId,
    };
  }

  const statKey = `${st.mtimeMs}:${st.size}`;
  const cached = !force ? contextCache.get(trPath) : null;
  if (cached && cached.statKey === statKey) {
    const summaries = await fetchConversationSummaries({ force: false });
    const convTitle = summaries.get(convId.toLowerCase())?.summary || '';
    const resolvedTitle = convTitle || cached.payload.title;
    return {
      ...cached.payload,
      title: resolvedTitle,
      sessionTotals: {
        ...cached.payload.sessionTotals,
        title: resolvedTitle,
      },
      generatedAt: nowIso,
      cached: true,
    };
  }

  const text = safeReadUtf8(trPath);
  if (text === null) {
    return {
      generatedAt: nowIso,
      available: false,
      reason: 'not_found',
      conversationId: convId,
    };
  }

  const parsedSteps = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') parsedSteps.push(obj);
    } catch {
      // Skip partial trailing line while an agent is actively writing.
    }
  }

  const toolCallCounts = new Map();
  const loadedSkillPaths = new Set();

  let title = '';
  let startedMs = 0;
  let lastActiveMs = 0;
  let userTurns = 0;
  let plannerSteps = 0;
  let toolCalls = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let lastModel = '';
  let runningContextEst = 0;

  let prevPromptTokens = 0;
  let compactionCount = 0;
  let lastCompactionStepArrIdx = -1;
  let lastCompactionAt = null;
  const history = [];
  const stepEstimates = [];

  for (let i = 0; i < parsedSteps.length; i++) {
    const step = parsedSteps[i];
    const tsMs = toMs(step.created_at);
    if (tsMs) {
      if (!startedMs || tsMs < startedMs) startedMs = tsMs;
      if (tsMs > lastActiveMs) lastActiveMs = tsMs;
    }

    const stepIdx = Number.isFinite(Number(step.step_index)) ? Number(step.step_index) : i;

    if (step.type === 'USER_INPUT') {
      userTurns++;
      if (!title && typeof step.content === 'string') {
        title = extractUserPromptSnippet(step.content) || '';
      }
      const uTok = estimateTokensFromText(step.content || '');
      runningContextEst += uTok;
      stepEstimates.push({
        arrIdx: i,
        stepIndex: stepIdx,
        type: step.type,
        timestamp: toIso(tsMs || st.mtimeMs),
        buckets: { user: uTok, assistant: 0, thinking: 0, tool_outputs: 0, system_msg: 0 },
        totalEst: uTok,
        summary: summarizeStepForContext(step, stepIdx),
      });
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE') {
      const sTok = estimateTokensFromText(step.content || '');
      runningContextEst += sTok;
      stepEstimates.push({
        arrIdx: i,
        stepIndex: stepIdx,
        type: step.type,
        timestamp: toIso(tsMs || st.mtimeMs),
        buckets: { user: 0, assistant: 0, thinking: 0, tool_outputs: 0, system_msg: sTok },
        totalEst: sTok,
        summary: summarizeStepForContext(step, stepIdx),
      });
      continue;
    }

    if (step.type === 'GENERIC') {
      const gTok = estimateTokensFromText(typeof step.content === 'string' ? step.content : '');
      runningContextEst += Math.min(25_000, gTok);
      stepEstimates.push({
        arrIdx: i,
        stepIndex: stepIdx,
        type: step.type,
        timestamp: toIso(tsMs || st.mtimeMs),
        buckets: { user: 0, assistant: 0, thinking: 0, tool_outputs: gTok, system_msg: 0 },
        totalEst: gTok,
        summary: summarizeStepForContext(step, stepIdx),
      });
      continue;
    }

    if (step.type !== 'PLANNER_RESPONSE') continue;

    plannerSteps++;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    toolCalls += calls.length;
    for (const tc of calls) {
      const tName = typeof tc?.name === 'string' ? tc.name.trim() : '';
      if (!tName) continue;
      toolCallCounts.set(tName, (toolCallCounts.get(tName) || 0) + 1);
      if (tName === 'read_file') {
        const pArg = tc?.args?.Path || tc?.arguments?.Path || tc?.input?.Path || '';
        if (typeof pArg === 'string' && pArg.toLowerCase().endsWith('skill.md')) {
          loadedSkillPaths.add(pArg.replace(/\\/g, '/').toLowerCase());
        }
      }
    }

    const stepModel =
      (typeof step.model === 'string' && step.model.trim()) ||
      lastModel ||
      'unknown';
    if (stepModel && stepModel !== 'unknown') lastModel = stepModel;
    const pricing = resolveModelPricing(stepModel);

    const hasExactInput =
      Number.isFinite(Number(step.input_tokens)) &&
      step.input_tokens !== null &&
      step.input_tokens !== undefined;
    const hasExactOutput =
      Number.isFinite(Number(step.output_tokens)) &&
      step.output_tokens !== null &&
      step.output_tokens !== undefined;
    const isExact = hasExactInput || hasExactOutput;

    const estThink = estimateTokensFromText(typeof step.thinking === 'string' ? step.thinking : '');
    const estAssistant = estimateTokensFromText(typeof step.content === 'string' ? step.content : '');
    const estToolCalls = estimateTokensFromText(serializeToolCalls(calls));

    let stepIn = 0;
    let stepCache = 0;
    let stepOut = 0;
    let stepThink = estThink;

    if (isExact) {
      stepIn = Math.max(0, Math.round(Number(step.input_tokens) || 0));
      stepCache = Math.max(0, Math.round(Number(step.cache_read_tokens) || 0));
      stepOut = Math.max(0, Math.round(Number(step.output_tokens) || 0));
      if (Number.isFinite(Number(step.thinking_tokens)) && step.thinking_tokens !== null && step.thinking_tokens !== undefined) {
        stepThink = Math.min(stepOut, Math.max(0, Math.round(Number(step.thinking_tokens))));
      } else {
        stepThink = Math.min(stepOut, estThink);
      }
      runningContextEst = stepIn + stepCache + stepOut;
    } else {
      stepOut = estThink + estAssistant + estToolCalls;
      stepIn = Math.max(500, Math.min(200_000, Math.round(runningContextEst)));
      stepCache = 0;
      runningContextEst += stepOut;
    }

    const promptTokens = stepIn + stepCache;
    const totalContextTokens = promptTokens + stepOut;
    const cacheHitPercent = promptTokens > 0 ? roundPercent((stepCache / promptTokens) * 100) : 0;
    const cost = computeStepCost(stepModel, {
      inputTokens: stepIn,
      cacheReadTokens: stepCache,
      outputTokens: stepOut,
      thinkingTokens: stepThink,
    });

    let compacted = false;
    if (prevPromptTokens > 8000 && promptTokens < prevPromptTokens * 0.7) {
      compacted = true;
      compactionCount++;
      lastCompactionStepArrIdx = i;
      lastCompactionAt = toIso(tsMs || st.mtimeMs);
    }
    prevPromptTokens = promptTokens;

    totalInputTokens += stepIn;
    totalCacheReadTokens += stepCache;
    totalOutputTokens += stepOut;
    totalCostUsd += cost.totalUsd;

    history.push({
      turn: history.length + 1,
      stepIndex: stepIdx,
      timestamp: toIso(tsMs || st.mtimeMs),
      model: stepModel,
      modelLabel: formatModelLabel(stepModel),
      modelFamily: pricing.family,
      freshInputTokens: stepIn,
      cacheReadTokens: stepCache,
      promptTokens,
      outputTokens: stepOut,
      totalContextTokens,
      cacheHitPercent,
      stepCostUsd: roundUsd(cost.totalUsd),
      compacted,
      tokenSource: isExact ? 'exact' : 'estimated',
    });

    stepEstimates.push({
      arrIdx: i,
      stepIndex: stepIdx,
      type: step.type,
      timestamp: toIso(tsMs || st.mtimeMs),
      buckets: { user: 0, assistant: estAssistant, thinking: estThink, tool_outputs: estToolCalls, system_msg: 0 },
      totalEst: estAssistant + estThink + estToolCalls,
      summary: summarizeStepForContext(step, stepIdx),
    });
  }

  if (!lastActiveMs && st.mtimeMs) lastActiveMs = st.mtimeMs;
  if (!startedMs && lastActiveMs) startedMs = lastActiveMs;

  const lastTurn = history[history.length - 1] || null;
  const activeModel = lastTurn?.model || lastModel || 'unknown';
  const activePricing = resolveModelPricing(activeModel);
  const contextWindow = activePricing.contextWindow || 200_000;

  const freshInputTokens = lastTurn ? lastTurn.freshInputTokens : Math.max(0, Math.round(runningContextEst));
  const cacheReadTokens = lastTurn ? lastTurn.cacheReadTokens : 0;
  const promptTokens = lastTurn ? lastTurn.promptTokens : freshInputTokens;
  const outputTokens = lastTurn ? lastTurn.outputTokens : 0;
  const usedTokens = promptTokens + outputTokens;
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercent = contextWindow > 0 ? roundPercent((usedTokens / contextWindow) * 100) : 0;
  const sessionPromptTotal = totalInputTokens + totalCacheReadTokens;

  const current = {
    model: activeModel,
    modelLabel: formatModelLabel(activeModel),
    modelFamily: activePricing.family,
    contextWindow,
    promptTokens,
    outputTokens,
    usedTokens,
    remainingTokens,
    usedPercent,
    freshInputTokens,
    cacheReadTokens,
    cacheHitPercent: promptTokens > 0 ? roundPercent((cacheReadTokens / promptTokens) * 100) : 0,
    sessionCacheHitPercent: sessionPromptTotal > 0 ? roundPercent((totalCacheReadTokens / sessionPromptTotal) * 100) : 0,
    tokenSource: lastTurn ? lastTurn.tokenSource : 'estimated',
    status: usedPercent >= 80 ? 'high' : usedPercent >= 60 ? 'warn' : 'ok',
  };

  // Build active-window composition & top token consumers after the last compaction.
  const activeSteps = stepEstimates.filter((s) => s.arrIdx >= lastCompactionStepArrIdx);
  const rawBuckets = { user: 0, assistant: 0, thinking: 0, tool_outputs: 0, system_msg: 0 };
  for (const s of activeSteps) {
    rawBuckets.user += s.buckets.user;
    rawBuckets.assistant += s.buckets.assistant;
    rawBuckets.thinking += s.buckets.thinking;
    rawBuckets.tool_outputs += s.buckets.tool_outputs;
    rawBuckets.system_msg += s.buckets.system_msg;
  }

  const rawSum =
    rawBuckets.user +
    rawBuckets.assistant +
    rawBuckets.thinking +
    rawBuckets.tool_outputs +
    rawBuckets.system_msg;

  const compTotals = { ...rawBuckets, system: 0 };
  let scaleFactor = 1;
  if (usedTokens > 0) {
    if (usedTokens >= rawSum) {
      compTotals.system = usedTokens - rawSum;
    } else if (rawSum > 0) {
      scaleFactor = usedTokens / rawSum;
      for (const k of ['user', 'assistant', 'thinking', 'tool_outputs', 'system_msg']) {
        compTotals[k] = Math.round(compTotals[k] * scaleFactor);
      }
      // Adjust largest bucket by rounding delta so sum matches usedTokens cleanly.
      const scaledSum =
        compTotals.user +
        compTotals.assistant +
        compTotals.thinking +
        compTotals.tool_outputs +
        compTotals.system_msg;
      const diff = usedTokens - scaledSum;
      if (diff !== 0) {
        const biggest = ['tool_outputs', 'assistant', 'thinking', 'user', 'system_msg'].sort(
          (a, b) => compTotals[b] - compTotals[a]
        )[0];
        compTotals[biggest] = Math.max(0, compTotals[biggest] + diff);
      }
    }
  }

  const compDenom = usedTokens > 0 ? usedTokens : rawSum;
  const composition = ['system', 'tool_outputs', 'assistant', 'thinking', 'user', 'system_msg']
    .map((key) => ({
      key,
      tokens: compTotals[key],
      percent: compDenom > 0 ? roundPercent((compTotals[key] / compDenom) * 100) : 0,
    }))
    .filter((item) => item.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const heavySteps = activeSteps
    .filter((s) => s.totalEst > 0)
    .map((s) => {
      const est = Math.round(s.totalEst * scaleFactor);
      return {
        stepIndex: s.stepIndex,
        type: s.type,
        category: s.summary.category,
        label: s.summary.label,
        estimatedTokens: est,
        sharePercent: compDenom > 0 ? roundPercent((est / compDenom) * 100) : 0,
        timestamp: s.timestamp,
      };
    })
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens)
    .slice(0, 8);

  const [rawDefs, summaries] = await Promise.all([
    collectToolDefinitions({ force }),
    fetchConversationSummaries({ force }),
  ]);
  const toolDefinitions = buildToolDefinitionsSummary(rawDefs, {
    toolCallCounts,
    loadedSkillPaths,
    usedTokens,
    contextWindow,
  });
  const convTitle = summaries.get(convId.toLowerCase())?.summary || '';
  const resolvedTitle = convTitle || title || `Conversation ${convId.slice(0, 8)}`;

  const payload = {
    generatedAt: nowIso,
    cached: false,
    available: true,
    conversationId: convId,
    title: resolvedTitle,
    current,
    sessionTotals: {
      steps: parsedSteps.length,
      plannerSteps,
      userTurns,
      toolCalls,
      compactionCount,
      lastCompactionAt,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalCacheReadTokens + totalOutputTokens,
      estimatedCostUsd: roundUsd(totalCostUsd),
      startedAt: toIso(startedMs),
      lastActiveAt: toIso(lastActiveMs),
      title: resolvedTitle,
    },
    composition,
    history,
    heavySteps,
    toolDefinitions,
  };

  if (contextCache.size >= MAX_CONTEXT_CACHE) {
    contextCache.clear();
  }
  contextCache.set(trPath, { statKey, payload });
  return payload;
}

function buildQuotaBucketEntry(index, fromMs, toMs) {
  return {
    index,
    fromMs,
    toMs,
    costUsd: 0,
    quotaWeightUsd: 0,
    tokens: 0,
    steps: 0,
    modelCosts: new Map(),
    convCosts: new Map(),
    convPrompts: new Map(),
  };
}

function accumulateBucketEvent(b, ev, convId, firstUserPrompt) {
  b.costUsd += ev.stepCostUsd;
  b.quotaWeightUsd += ev.quotaWeightUsd || 0;
  b.tokens += ev.stepTokens;
  b.steps += 1;

  const mLabel = formatModelLabel(ev.model) || ev.model || 'Unknown';
  b.modelCosts.set(mLabel, (b.modelCosts.get(mLabel) || 0) + ev.stepCostUsd);
  b.convCosts.set(convId, (b.convCosts.get(convId) || 0) + ev.stepCostUsd);
  if (firstUserPrompt && !b.convPrompts.has(convId)) {
    b.convPrompts.set(convId, firstUserPrompt);
  }
}

function buildFiveHourCycleRawBuckets({
  allPoolEvents,
  nowMs,
  horizonStartMs,
  fiveHourResetTime,
  fiveHourDisabled,
  poolSnaps,
}) {
  const FIVE_HOURS_MS = 5 * 3600 * 1000;
  // Two resetTimes < 4h apart belong to the same rolling 5h window (e.g., idle h5=100
  // before first request vs locked resetTime once tokens are consumed).
  const ANCHOR_MERGE_MS = 4 * 3600 * 1000;

  const rawAnchorMs = [];
  const liveH5ResetMs = toMs(fiveHourResetTime);
  if (!fiveHourDisabled && liveH5ResetMs > horizonStartMs && liveH5ResetMs <= nowMs + FIVE_HOURS_MS + 60000) {
    rawAnchorMs.push(liveH5ResetMs);
  }
  for (const s of poolSnaps) {
    const h5Val = s?.p?.h5;
    if (h5Val !== null && Number.isFinite(Number(h5Val)) && Number(h5Val) >= 100) continue;
    const rMs = toMs(s?.p?.h5Reset);
    if (rMs > horizonStartMs && rMs <= nowMs + FIVE_HOURS_MS + 60000) {
      rawAnchorMs.push(rMs);
    }
  }
  rawAnchorMs.sort((a, b) => a - b);

  const anchors = [];
  for (const rMs of rawAnchorMs) {
    if (anchors.length && Math.abs(rMs - anchors[anchors.length - 1]) <= ANCHOR_MERGE_MS) {
      anchors[anchors.length - 1] = rMs;
    } else {
      anchors.push(rMs);
    }
  }

  const officialWindows = [];
  const BOUNDARY_SLACK_MS = 2 * 60 * 1000;
  for (const rMs of anchors) {
    const prevEnd = officialWindows.length ? officialWindows[officialWindows.length - 1].toMs : 0;
    const fromMs = Math.max(rMs - FIVE_HOURS_MS - BOUNDARY_SLACK_MS, prevEnd);
    if (fromMs >= rMs) continue;
    officialWindows.push({
      ...buildQuotaBucketEntry(0, fromMs, rMs),
      exactBoundary: true,
      isCurrent: Boolean(!fiveHourDisabled && liveH5ResetMs > 0 && Math.abs(rMs - liveH5ResetMs) <= ANCHOR_MERGE_MS && rMs > nowMs && nowMs >= fromMs),
    });
  }

  allPoolEvents.sort((a, b) => a.ts - b.ts);
  let unassigned = [];
  for (const item of allPoolEvents) {
    const win = officialWindows.find((w) => item.ts >= w.fromMs && item.ts < w.toMs);
    if (win) {
      accumulateBucketEvent(win, item.ev, item.convId, item.prompt);
    } else {
      unassigned.push(item);
    }
  }

  // Backward-align contiguous 5h windows before the earliest official reset boundary
  // so an active session spanning a 5h reset doesn't split into an awkward short stub.
  const alignedPreWindows = [];
  if (officialWindows.length > 0 && unassigned.length > 0) {
    let cursorEnd = officialWindows[0].fromMs;
    while (cursorEnd - FIVE_HOURS_MS >= horizonStartMs - FIVE_HOURS_MS) {
      const prevFrom = cursorEnd - FIVE_HOURS_MS;
      const inSpan = unassigned.filter((it) => it.ts >= prevFrom && it.ts < cursorEnd);
      if (!inSpan.length) break;
      const latestTs = inSpan[inSpan.length - 1].ts;
      if (cursorEnd - latestTs > 60 * 60 * 1000) break;
      const win = {
        ...buildQuotaBucketEntry(0, prevFrom, cursorEnd),
        exactBoundary: false,
        isCurrent: false,
      };
      for (const it of inSpan) accumulateBucketEvent(win, it.ev, it.convId, it.prompt);
      alignedPreWindows.push(win);
      unassigned = unassigned.filter((it) => it.ts < prevFrom || it.ts >= cursorEnd);
      cursorEnd = prevFrom;
    }
  }

  const fixedBoundaries = [...alignedPreWindows, ...officialWindows].sort((a, b) => a.fromMs - b.fromMs);
  const reconWindows = [];
  let curRecon = null;
  for (const item of unassigned) {
    if (!curRecon || item.ts >= curRecon.toMs) {
      const nextFixed = fixedBoundaries.find((w) => w.fromMs > item.ts);
      const maxEnd = nextFixed ? Math.min(item.ts + FIVE_HOURS_MS, nextFixed.fromMs) : item.ts + FIVE_HOURS_MS;
      curRecon = {
        ...buildQuotaBucketEntry(0, item.ts, maxEnd),
        exactBoundary: false,
        isCurrent: false,
      };
      reconWindows.push(curRecon);
    }
    accumulateBucketEvent(curRecon, item.ev, item.convId, item.prompt);
  }

  const combined = [...alignedPreWindows, ...officialWindows, ...reconWindows]
    .sort((a, b) => a.fromMs - b.fromMs)
    .filter((w) => w.steps > 0 || w.isCurrent)
    .slice(-20);

  return combined.map((w, idx) => ({
    ...w,
    index: idx,
    gapBeforeSec: idx > 0 ? Math.max(0, Math.round((w.fromMs - combined[idx - 1].toMs) / 1000)) : 0,
  }));
}

/**
 * Build the `GET /api/quota-history?pool=gemini|claude&range=5h|24h|7d|cycles` payload.
 * Combines observed `RetrieveUserQuotaSummary` snapshots (`quota-history.jsonl`) with
 * official-cycle cost calibration from local `brain/` transcripts so historical
 * burn bars & remaining-quota curves render accurately immediately.
 */
export async function getQuotaHistory({ pool = 'gemini', range = '24h', force = false } = {}) {
  const nowMs = Date.now();
  const poolId = pool === 'claude' ? 'claude' : 'gemini';
  const poolLabel = poolId === 'claude' ? 'Claude and GPT' : 'Gemini';

  const isCycles = String(range || '') === 'cycles';
  const rangeSpec = isCycles
    ? { key: 'cycles', bucketMs: 5 * 3600 * 1000, bucketCount: 0 }
    : {
        '5h': { key: '5h', bucketMs: 10 * 60 * 1000, bucketCount: 30 },
        '24h': { key: '24h', bucketMs: 30 * 60 * 1000, bucketCount: 48 },
        '7d': { key: '7d', bucketMs: 4 * 3600 * 1000, bucketCount: 42 },
      }[String(range || '24h')] || { key: '24h', bucketMs: 30 * 60 * 1000, bucketCount: 48 };

  const { key: rangeKey, bucketMs, bucketCount } = rangeSpec;

  scanSwarms({ force });
  const [quotas, summaries] = await Promise.all([
    probeQuotas({ force }),
    fetchConversationSummaries({ force }),
  ]);

  const officialPool = (quotas?.pools || []).find((p) => p.id === poolId) || null;
  const weeklyBucket =
    officialPool?.weekly || (officialPool?.windowKind === 'weekly' ? officialPool : null);
  const fiveHourBucket =
    officialPool?.fiveHour || (officialPool?.windowKind === '5h' ? officialPool : null);

  const weeklyRemainingPct =
    weeklyBucket && Number.isFinite(Number(weeklyBucket.remainingPercent))
      ? Number(weeklyBucket.remainingPercent)
      : null;
  const weeklyUsedPct =
    weeklyRemainingPct !== null ? roundOneDecimal(100 - weeklyRemainingPct) : null;
  const weeklyResetTime = weeklyBucket?.resetTime || null;
  const weeklyResetMs = toMs(weeklyResetTime);
  const weeklyResetInSec =
    weeklyBucket?.resetInSec ??
    (weeklyResetMs > nowMs ? Math.max(0, Math.round((weeklyResetMs - nowMs) / 1000)) : null);
  const cycleStartMs =
    weeklyResetMs > 0 ? weeklyResetMs - WEEKLY_WINDOW_MS : nowMs - WEEKLY_WINDOW_MS;

  const endMs = isCycles ? nowMs : Math.ceil(nowMs / bucketMs) * bucketMs;
  const startMs = isCycles
    ? Math.min(nowMs - WEEKLY_WINDOW_MS, cycleStartMs)
    : endMs - bucketCount * bucketMs;

  const linearBuckets = isCycles
    ? []
    : Array.from({ length: bucketCount }, (_, i) =>
        buildQuotaBucketEntry(i, startMs + i * bucketMs, startMs + (i + 1) * bucketMs)
      );
  const allPoolEvents = [];
  const rawPoolEvents = [];

  let cycleCostUsd = 0;
  let cycleTokens = 0;
  let cycleSteps = 0;

  const { entries: brainEntries } = collectBrainEntries();
  const seenConvs = new Set();
  for (const { appData, convId } of brainEntries) {
    const ck = convId.toLowerCase();
    if (seenConvs.has(ck)) continue;
    seenConvs.add(ck);

    const tr = analyzeTranscript(appData, convId, '');
    if (!tr || !tr.timelineEvents.length) continue;

    for (const ev of tr.timelineEvents) {
      const ts = ev.timestampMs || 0;
      if (ts <= 0 || quotaPoolOfModel(ev.model) !== poolId) continue;
      rawPoolEvents.push({ ts, qw: ev.quotaWeightUsd || 0, cost: ev.stepCostUsd || 0, tok: ev.stepTokens || 0 });

      if (isCycles) {
        if (ts >= startMs && ts <= nowMs) {
          allPoolEvents.push({ ts, ev, convId, prompt: tr.firstUserPrompt || '' });
        }
      } else if (ts >= startMs && ts < endMs) {
        const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - startMs) / bucketMs)));
        accumulateBucketEvent(linearBuckets[idx], ev, convId, tr.firstUserPrompt || '');
      }
    }
  }

  const snaps = loadQuotaSnapshots(Math.min(startMs, cycleStartMs) - WEEKLY_WINDOW_MS);
  const poolSnaps = snaps
    .map((s) => ({ ts: s.ts, p: s[poolId] }))
    .filter((s) => s.p);
  const weeklySnaps = poolSnaps.filter(
    (s) => s.p.wk !== null && Number.isFinite(Number(s.p.wk))
  );

  const foreignRanges = buildForeignCycleRanges(poolSnaps, weeklyResetTime, cycleStartMs, nowMs);
  for (const ev of rawPoolEvents) {
    if (ev.ts >= cycleStartMs && ev.ts <= nowMs && !isTimestampExcluded(ev.ts, foreignRanges)) {
      cycleCostUsd += ev.cost;
      cycleTokens += ev.tok;
      cycleSteps += 1;
    }
  }

  const buckets = isCycles
    ? buildFiveHourCycleRawBuckets({
        allPoolEvents,
        nowMs,
        horizonStartMs: startMs,
        fiveHourResetTime: fiveHourBucket?.resetTime || null,
        fiveHourDisabled: Boolean(fiveHourBucket?.disabled),
        poolSnaps,
      })
    : linearBuckets;

  const calibration = computeQuotaCalibration(quotas, brainEntries, nowMs);
  const curPoolCal = calibration?.[poolId];
  const usdPerPct =
    curPoolCal?.weightUsdPerWeeklyPct > 0
      ? curPoolCal.weightUsdPerWeeklyPct
      : CALIBRATION_DEFAULTS[poolId];
  const fiveHourUsdPerPct =
    curPoolCal?.weightUsdPerFiveHourPct > 0
      ? curPoolCal.weightUsdPerFiveHourPct
      : usdPerPct / FIVE_HOUR_TO_WEEKLY_RATIO;

  // Compute empirical Bayesian-smoothed weekly rate per observed cycle so buckets
  // preceding an account switch use that earlier cycle's observed pool scale.
  const cycleGroups = [];
  if (weeklySnaps.length >= 2) {
    const priorRate = CALIBRATION_DEFAULTS[poolId];
    for (let i = 1; i < weeklySnaps.length; i++) {
      const a = weeklySnaps[i - 1];
      const c = weeklySnaps[i];
      if (!isSameCycleTransition(a, c) || a.p.wk <= c.p.wk) continue;
      const drop = a.p.wk - c.p.wk;
      let grp = cycleGroups.find((g) => sameResetWindow(g.wkReset, c.p.wkReset, LOCKED_RESET_TOLERANCE_MS));
      if (!grp) {
        const rMs = toMs(c.p.wkReset);
        grp = {
          wkReset: c.p.wkReset,
          fromMs: rMs > 0 ? rMs - WEEKLY_WINDOW_MS : a.ts,
          toMs: rMs > 0 ? rMs : c.ts,
          snapMinMs: a.ts,
          snapMaxMs: c.ts,
          dropPct: 0,
          intervalQw: 0,
        };
        cycleGroups.push(grp);
      }
      if (a.ts < grp.snapMinMs) grp.snapMinMs = a.ts;
      if (c.ts > grp.snapMaxMs) grp.snapMaxMs = c.ts;
      grp.dropPct += drop;
      for (const ev of rawPoolEvents) {
        if (ev.ts >= a.ts && ev.ts < c.ts) grp.intervalQw += ev.qw;
      }
    }
    for (const grp of cycleGroups) {
      grp.usdPerPct =
        grp.dropPct > 0 && grp.intervalQw > 0
          ? (CALIBRATION_PRIOR_WEEKLY_PCT * priorRate + grp.intervalQw) /
            (CALIBRATION_PRIOR_WEEKLY_PCT + grp.dropPct)
          : usdPerPct;
    }
  }

  const rateForBucket = (b) => {
    const mid = (b.fromMs + b.toMs) / 2;
    if (mid >= cycleStartMs && !isTimestampExcluded(mid, foreignRanges)) return usdPerPct;
    const bySnap = cycleGroups.find((g) => mid >= g.snapMinMs && mid <= g.snapMaxMs);
    if (bySnap) return bySnap.usdPerPct;
    const byWin = cycleGroups.find((g) => mid >= g.fromMs && mid < g.toMs);
    return byWin ? byWin.usdPerPct : usdPerPct;
  };

  let sumDrop = 0;
  let sumCost = 0;
  let sumTokens = 0;
  let sumSteps = 0;
  let observedBuckets = 0;
  let calibratedBuckets = 0;

  const finalBuckets = buckets.map((b) => {
    let obsDrop = 0;
    let hasObsBracket = false;
    let obsEndWk = null;

    if (weeklySnaps.length >= 2) {
      for (let i = 1; i < weeklySnaps.length; i++) {
        const a = weeklySnaps[i - 1];
        const c = weeklySnaps[i];
        // Delta belongs to this bucket if the newer snapshot landed inside [fromMs, toMs).
        if (c.ts < b.fromMs || c.ts >= b.toMs) continue;
        if (isSameCycleTransition(a, c) && a.p.wk >= c.p.wk) {
          obsDrop += a.p.wk - c.p.wk;
          hasObsBracket = true;
          obsEndWk = Number(c.p.wk);
        }
      }
    }

    let weeklyDropPct = 0;
    let source = 'none';
    if (obsDrop > 0 || (hasObsBracket && b.costUsd === 0 && b.quotaWeightUsd === 0)) {
      weeklyDropPct = roundTwoDecimals(obsDrop);
      source = 'observed';
      observedBuckets += 1;
    } else if (b.quotaWeightUsd > 0) {
      const bRate = rateForBucket(b);
      if (bRate > 0) {
        weeklyDropPct = roundTwoDecimals(b.quotaWeightUsd / bRate);
        source = 'calibrated';
        calibratedBuckets += 1;
      }
    }

    let fiveHourUsedPct = null;
    let fiveHourSource = 'none';
    if (isCycles) {
      const h5Disabled = Boolean(fiveHourBucket?.disabled);
      if (
        b.isCurrent &&
        fiveHourBucket &&
        !h5Disabled &&
        fiveHourBucket.remainingPercent != null
      ) {
        fiveHourUsedPct = roundOneDecimal(100 - Number(fiveHourBucket.remainingPercent));
        fiveHourSource = 'observed';
      } else if (!h5Disabled) {
        const h5InWin = poolSnaps
          .filter((s) => {
            if (s.p.h5 === null || !Number.isFinite(Number(s.p.h5))) return false;
            const snapResetMs = toMs(s.p.h5Reset);
            // Only accept snapshots whose h5Reset actually matches this cycle's end boundary
            // (prevents an expired previous-cycle snapshot at boundary from poisoning the next cycle).
            if (snapResetMs > 0) {
              return Math.abs(snapResetMs - b.toMs) <= 15 * 60 * 1000;
            }
            return s.ts >= b.fromMs && s.ts < b.toMs;
          })
          .map((s) => Number(s.p.h5));
        if (h5InWin.length) {
          fiveHourUsedPct = roundOneDecimal(100 - Math.min(...h5InWin));
          fiveHourSource = 'observed';
        } else if (fiveHourUsdPerPct > 0 && b.quotaWeightUsd > 0) {
          fiveHourUsedPct = Math.min(100, roundOneDecimal(b.quotaWeightUsd / fiveHourUsdPerPct));
          fiveHourSource = 'calibrated';
        }
      }
    }

    const topModels = [...b.modelCosts.entries()]
      .sort((a, c) => c[1] - a[1])
      .slice(0, 2)
      .map(([model, cost]) => ({ model, costUsd: roundUsd(cost) }));

    const topSessions = [...b.convCosts.entries()]
      .sort((a, c) => c[1] - a[1])
      .slice(0, 2)
      .map(([cid, cost]) => {
        const sTitle =
          summaries.get(cid.toLowerCase())?.summary ||
          b.convPrompts.get(cid) ||
          `Conversation ${cid.slice(0, 8)}`;
        return { id: cid, title: sTitle, costUsd: roundUsd(cost) };
      });

    const bCost = roundUsd(b.costUsd);
    sumDrop += weeklyDropPct;
    sumCost += b.costUsd;
    sumTokens += b.tokens;
    sumSteps += b.steps;

    return {
      index: b.index,
      fromMs: b.fromMs,
      toMs: b.toMs,
      weeklyDropPct,
      weeklyRemStart: null,
      weeklyRemEnd: null,
      preCycle: b.toMs <= cycleStartMs,
      costUsd: bCost,
      tokens: b.tokens,
      steps: b.steps,
      source,
      topModels,
      topSessions,
      ...(isCycles
        ? {
            isCurrent: Boolean(b.isCurrent),
            exactBoundary: Boolean(b.exactBoundary),
            gapBeforeSec: Number(b.gapBeforeSec) || 0,
            fiveHourUsedPct,
            fiveHourSource,
          }
        : {}),
      _obsEndWk: obsEndWk,
    };
  });

  // Walk backwards from latest live bucket to reconstruct remaining weekly quota curve.
  if (weeklyRemainingPct !== null) {
    let curRem = weeklyRemainingPct;
    for (let i = finalBuckets.length - 1; i >= 0; i--) {
      const fb = finalBuckets[i];
      if (!isCycles && fb.fromMs > nowMs) continue;
      if (fb.toMs <= cycleStartMs) {
        fb.preCycle = true;
        fb.weeklyRemStart = null;
        fb.weeklyRemEnd = null;
        continue;
      }
      const remEnd = fb._obsEndWk !== null ? fb._obsEndWk : curRem;
      const remStart = Math.min(100, Math.max(remEnd, roundOneDecimal(remEnd + fb.weeklyDropPct)));
      fb.weeklyRemEnd = roundOneDecimal(remEnd);
      fb.weeklyRemStart = remStart;
      curRem = remStart;
    }
  }

  for (const fb of finalBuckets) delete fb._obsEndWk;

  let weeklyResetAfterIndex = null;
  if (isCycles && finalBuckets.length >= 2) {
    for (let i = 0; i < finalBuckets.length - 1; i++) {
      if (finalBuckets[i].preCycle && !finalBuckets[i + 1].preCycle) {
        weeklyResetAfterIndex = i;
        break;
      }
    }
  }

  const outStartMs = isCycles && finalBuckets.length ? finalBuckets[0].fromMs : startMs;
  const outEndMs = isCycles && finalBuckets.length ? finalBuckets[finalBuckets.length - 1].toMs : endMs;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    pool: poolId,
    poolLabel,
    range: rangeKey,
    nonLinear: isCycles,
    weeklyResetAfterIndex,
    bucketMs,
    startMs: outStartMs,
    endMs: outEndMs,
    nowMs,
    cycleStartMs,
    weeklyResetMarkerMs:
      !isCycles && cycleStartMs > startMs && cycleStartMs < nowMs ? cycleStartMs : null,
    quota: {
      available: Boolean(quotas?.available && officialPool),
      weeklyRemainingPct,
      weeklyUsedPct,
      weeklyResetTime,
      weeklyResetInSec,
      fiveHourRemainingPct:
        fiveHourBucket && Number.isFinite(Number(fiveHourBucket.remainingPercent))
          ? Number(fiveHourBucket.remainingPercent)
          : null,
      fiveHourDisabled: Boolean(fiveHourBucket?.disabled),
      fiveHourResetInSec: fiveHourBucket?.resetInSec ?? null,
      usdPerPct,
      cycleCostUsd: roundUsd(cycleCostUsd),
      cycleTokens,
      cycleSteps,
      observedSnapshots: weeklySnaps.length,
    },
    summary: {
      weeklyDropPct: roundOneDecimal(sumDrop),
      costUsd: roundUsd(sumCost),
      tokens: sumTokens,
      steps: sumSteps,
      observedBuckets,
      calibratedBuckets,
    },
    buckets: finalBuckets,
  };
}

/**
 * Build the `GET /api/general` payload summarizing ALL top-level conversations
 * (standalone regular chats + swarms/subagent trees, with zero double-counting
 * of child worker conversations) and returning detail for `sessionId` or `'__all__'`.
 */
export async function getGeneralOverview({
  conversationId = null,
  sessionId = null,
  includeClaudeGpt = false,
  force = false,
} = {}) {
  const nowMs = Date.now();
  const scan = scanSwarms({ force, includeClaudeGpt });
  const [quotas, summaries] = await Promise.all([
    probeQuotas({ force: false }),
    fetchConversationSummaries({ force }),
  ]);

  const { entries: brainEntries } = collectBrainEntries();
  const calibration = computeQuotaCalibration(quotas, brainEntries, nowMs);

  const resolvedConv = conversationId && ID_RE.test(conversationId) ? conversationId : null;
  const { activeSwarmId } = resolveConversation(scan.swarmsById, scan.orderedIds, resolvedConv);
  const claimed = scan.claimedConvIds || new Set();

  const rawSessions = [];

  for (const id of scan.orderedIds) {
    const sw = scan.swarmsById.get(id);
    if (!sw) continue;
    const convTitle = summaries.get(sw.id.toLowerCase())?.summary || '';
    const { enriched: swModels, rawWeeklySum, rawFiveHourSum } = enrichModelsWithQuota(
      sw.models || [],
      calibration
    );
    rawSessions.push({
      id: sw.id,
      title: convTitle || sw.title,
      kind: sw.kind,
      isSwarm: true,
      isActiveConversation: Boolean(activeSwarmId && sw.id === activeSwarmId),
      status: sw.status,
      workerCount: sw.totals.workerCount,
      steps: sw.totals.steps,
      plannerSteps: sw.totals.plannerSteps,
      toolCalls: sw.totals.toolCalls,
      inputTokens: sw.totals.inputTokens,
      cacheReadTokens: sw.totals.cacheReadTokens,
      thinkingTokens: sw.totals.thinkingTokens,
      outputTokens: sw.totals.outputTokens,
      totalTokens: sw.totals.totalTokens,
      estimatedCostUsd: sw.totals.estimatedCostUsd,
      _rawCostUsd: sw.totals._rawCostUsd,
      quotaWeightUsd: roundUsd(sw.totals.quotaWeightUsd || 0),
      _rawWeeklyQuotaPct: rawWeeklySum,
      _rawFiveHourQuotaPct: rawFiveHourSum,
      estimatedWeeklyQuotaPct: roundQuotaPct(rawWeeklySum),
      estimatedFiveHourQuotaPct: roundQuotaPct(rawFiveHourSum),
      tokenSource: sw.tokenSource,
      primaryModel: sw.primaryModel,
      primaryModelLabel: sw.primaryModelLabel,
      startedAt: sw.startedAt,
      lastActiveAt: sw.lastActiveAt,
      _lastActiveMs: sw._lastActiveMs,
      _models: swModels,
      _rawEvents: sw.timeline.map((ev) => ({
        timestampMs: toMs(ev.timestamp),
        timestamp: ev.timestamp,
        worker: ev.worker || sw.title || sw.id,
        model: ev.model,
        stepCostUsd: ev.stepCostUsd,
        stepTokens: ev.stepTokens,
      })),
    });
  }

  for (const { appData, convId } of brainEntries) {
    const lowerId = convId.toLowerCase();
    if (claimed.has(lowerId)) continue;
    const tr = analyzeTranscript(appData, convId, '');
    if (!tr || (tr.steps === 0 && tr.totalTokens === 0)) continue;

    const isActConv = Boolean(resolvedConv && lowerId === resolvedConv.toLowerCase());
    const shouldFilter = !includeClaudeGpt && Boolean(tr.hasClaudeGptSteps);
    const keptEvents = shouldFilter
      ? tr.timelineEvents.filter((ev) => !isClaudeGptModel(ev.model))
      : tr.timelineEvents;

    if (shouldFilter && keptEvents.length === 0 && !isActConv) continue;

    let sSteps = tr.steps;
    let sPlannerSteps = tr.plannerSteps;
    let sToolCalls = tr.toolCalls;
    let sIn = tr.inputTokens;
    let sCache = tr.cacheReadTokens;
    let sThink = tr.thinkingTokens;
    let sOut = tr.outputTokens;
    let sTotal = tr.totalTokens;
    let sCost = tr.estimatedCostUsd;
    let sQuotaWeight = tr.quotaWeightUsd || 0;
    let sTokenSource = tr.tokenSource;
    let sStartedMs = tr.startedMs;
    let sLastActiveMs = tr.lastActiveMs;
    let sLastModel = tr.lastModel;
    let activeStatsMap = tr.modelStats;
    let rawEvents = null;

    if (shouldFilter) {
      const agg = aggregateMemberEvents(keptEvents, 'main');
      const ratio = tr.plannerSteps > 0 ? agg.wPlannerSteps / tr.plannerSteps : 0;
      sSteps = agg.wPlannerSteps > 0 ? Math.max(agg.wPlannerSteps, Math.round(tr.steps * ratio)) : 0;
      sPlannerSteps = agg.wPlannerSteps;
      sToolCalls = agg.wToolCalls;
      sIn = agg.wIn;
      sCache = agg.wCache;
      sThink = agg.wThink;
      sOut = agg.wOut;
      sTotal = agg.wTotal;
      sCost = agg.wCost;
      sQuotaWeight = agg.wQuotaWeightUsd;
      sTokenSource =
        agg.exactSteps > 0 && agg.estimatedSteps === 0
          ? 'exact'
          : agg.exactSteps > 0 && agg.estimatedSteps > 0
            ? 'mixed'
            : sPlannerSteps > 0
              ? 'estimated'
              : 'exact';
      sStartedMs = agg.minMs || (isActConv ? tr.startedMs : 0);
      sLastActiveMs = agg.maxMs || (isActConv ? tr.lastActiveMs : 0);
      sLastModel = agg.lastEventModel || (isClaudeGptModel(tr.lastModel) ? '' : tr.lastModel);
      activeStatsMap = agg.perModelStats;
      rawEvents = agg.timelineRows;
    }

    const convTitle = summaries.get(lowerId)?.summary || '';
    const rawModels = [];
    for (const [mId, stats] of activeStatsMap.entries()) {
      rawModels.push({
        model: mId,
        modelLabel: formatModelLabel(mId),
        modelFamily: resolveModelPricing(mId).family,
        workerCount: 1,
        plannerSteps: stats.plannerSteps,
        inputTokens: stats.inputTokens,
        cacheReadTokens: stats.cacheReadTokens,
        thinkingTokens: stats.thinkingTokens,
        outputTokens: stats.outputTokens,
        totalTokens: stats.totalTokens,
        estimatedCostUsd: roundUsd(stats.estimatedCostUsd),
        quotaWeightUsd: stats.quotaWeightUsd || 0,
        _rawCost: stats.estimatedCostUsd,
        costSharePercent:
          sCost > 0 ? roundPercent((stats.estimatedCostUsd / sCost) * 100) : 0,
        tokenSharePercent:
          sTotal > 0 ? roundPercent((stats.totalTokens / sTotal) * 100) : 0,
      });
    }
    rawModels.sort((a, b) => b._rawCost - a._rawCost || b.totalTokens - a.totalTokens);
    for (const m of rawModels) delete m._rawCost;

    const { enriched: models, rawWeeklySum, rawFiveHourSum } = enrichModelsWithQuota(
      rawModels,
      calibration
    );

    const primaryModel = models[0]?.model || (includeClaudeGpt || !isClaudeGptModel(sLastModel) ? sLastModel : '') || 'unknown';
    const isWorking = !tr.idle && sLastActiveMs > 0 && nowMs - sLastActiveMs < COMPLETED_IDLE_MS;
    const status = isWorking
      ? 'active'
      : sLastActiveMs > 0 && nowMs - sLastActiveMs > COMPLETED_IDLE_MS
        ? 'completed'
        : 'idle';

    rawSessions.push({
      id: convId,
      title: convTitle || tr.firstUserPrompt || `Conversation ${convId.slice(0, 8)}`,
      kind: 'regular',
      isSwarm: false,
      isActiveConversation: isActConv,
      status,
      workerCount: 1,
      steps: sSteps,
      plannerSteps: sPlannerSteps,
      toolCalls: sToolCalls,
      inputTokens: sIn,
      cacheReadTokens: sCache,
      thinkingTokens: sThink,
      outputTokens: sOut,
      totalTokens: sTotal,
      estimatedCostUsd: roundUsd(sCost),
      _rawCostUsd: sCost,
      quotaWeightUsd: roundUsd(sQuotaWeight),
      _rawWeeklyQuotaPct: rawWeeklySum,
      _rawFiveHourQuotaPct: rawFiveHourSum,
      estimatedWeeklyQuotaPct: roundQuotaPct(rawWeeklySum),
      estimatedFiveHourQuotaPct: roundQuotaPct(rawFiveHourSum),
      tokenSource: sTokenSource,
      primaryModel,
      primaryModelLabel: formatModelLabel(primaryModel),
      startedAt: toIso(sStartedMs),
      lastActiveAt: toIso(sLastActiveMs),
      _lastActiveMs: sLastActiveMs,
      _models: models,
      _rawEvents:
        rawEvents ||
        tr.timelineEvents.map((ev) => ({
          timestampMs: ev.timestampMs,
          timestamp: ev.timestamp,
          worker: 'main',
          model: ev.model,
          stepCostUsd: ev.stepCostUsd,
          stepTokens: ev.stepTokens,
        })),
    });
  }

  let regularCount = 0;
  let swarmCount = 0;
  let activeSessionCount = 0;
  let steps = 0;
  let plannerSteps = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let thinkingTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let totalRawCostUsd = 0;
  let totalQuotaWeightUsd = 0;
  let totalRawWeeklyPct = 0;
  let totalRawFiveHourPct = 0;
  let minStartedMs = 0;
  let maxLastActiveMs = 0;

  for (const s of rawSessions) {
    if (s.isSwarm) swarmCount++;
    else regularCount++;
    if (s.status === 'active') activeSessionCount++;
    steps += s.steps;
    plannerSteps += s.plannerSteps;
    toolCalls += s.toolCalls;
    inputTokens += s.inputTokens;
    cacheReadTokens += s.cacheReadTokens;
    thinkingTokens += s.thinkingTokens;
    outputTokens += s.outputTokens;
    totalTokens += s.totalTokens;
    totalRawCostUsd += s._rawCostUsd;
    totalQuotaWeightUsd += s.quotaWeightUsd || 0;
    totalRawWeeklyPct += s._rawWeeklyQuotaPct || 0;
    totalRawFiveHourPct += s._rawFiveHourQuotaPct || 0;
    const stMs = toMs(s.startedAt);
    if (stMs > 0 && (!minStartedMs || stMs < minStartedMs)) minStartedMs = stMs;
    if (s._lastActiveMs > maxLastActiveMs) maxLastActiveMs = s._lastActiveMs;
  }

  const tokenSource = mergeTokenSources(
    rawSessions.filter((s) => s.plannerSteps > 0).map((s) => s.tokenSource)
  );

  const totals = {
    sessionCount: rawSessions.length,
    regularCount,
    swarmCount,
    activeSessionCount,
    steps,
    plannerSteps,
    toolCalls,
    inputTokens,
    cacheReadTokens,
    thinkingTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd: roundUsd(totalRawCostUsd),
    quotaWeightUsd: roundUsd(totalQuotaWeightUsd),
    estimatedWeeklyQuotaPct: roundQuotaPct(totalRawWeeklyPct),
    estimatedFiveHourQuotaPct: roundQuotaPct(totalRawFiveHourPct),
    tokenSource,
    weeklyCostUsd: scan.weeklyLocalUsage?.total?.estimatedCostUsd ?? 0,
    weeklyTokens: scan.weeklyLocalUsage?.total?.tokens ?? 0,
  };

  rawSessions.sort(
    (a, b) =>
      (b.isActiveConversation ? 1 : 0) - (a.isActiveConversation ? 1 : 0) ||
      (b.status === 'active' ? 1 : 0) - (a.status === 'active' ? 1 : 0) ||
      b._lastActiveMs - a._lastActiveMs ||
      b._rawCostUsd - a._rawCostUsd
  );

  const stripSession = (s) => ({
    id: s.id,
    title: s.title,
    kind: s.kind,
    isSwarm: s.isSwarm,
    isActiveConversation: s.isActiveConversation,
    status: s.status,
    workerCount: s.workerCount,
    steps: s.steps,
    plannerSteps: s.plannerSteps,
    toolCalls: s.toolCalls,
    inputTokens: s.inputTokens,
    cacheReadTokens: s.cacheReadTokens,
    thinkingTokens: s.thinkingTokens,
    outputTokens: s.outputTokens,
    totalTokens: s.totalTokens,
    estimatedCostUsd: s.estimatedCostUsd,
    quotaWeightUsd: s.quotaWeightUsd,
    estimatedWeeklyQuotaPct: s.estimatedWeeklyQuotaPct,
    estimatedFiveHourQuotaPct: s.estimatedFiveHourQuotaPct,
    quotaSharePercent:
      totalRawWeeklyPct > 0
        ? roundPercent(((s._rawWeeklyQuotaPct || 0) / totalRawWeeklyPct) * 100)
        : 0,
    costSharePercent: totalRawCostUsd > 0 ? roundPercent((s._rawCostUsd / totalRawCostUsd) * 100) : 0,
    tokenSharePercent: totalTokens > 0 ? roundPercent((s.totalTokens / totalTokens) * 100) : 0,
    tokenSource: s.tokenSource,
    primaryModel: s.primaryModel,
    primaryModelLabel: s.primaryModelLabel,
    startedAt: s.startedAt,
    lastActiveAt: s.lastActiveAt,
  });

  const sessions = rawSessions.map(stripSession);
  const currentRaw = rawSessions.find((s) => s.isActiveConversation) || null;
  const currentSession = currentRaw ? stripSession(currentRaw) : null;

  let requestedId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : '';
  if (!requestedId) {
    requestedId = currentSession ? currentSession.id : '__all__';
  }

  let detail;
  const pickedRaw =
    requestedId !== '__all__'
      ? rawSessions.find((s) => s.id.toLowerCase() === requestedId.toLowerCase()) || null
      : null;

  if (pickedRaw) {
    detail = {
      id: pickedRaw.id,
      title: pickedRaw.title,
      kind: pickedRaw.kind,
      isSwarm: pickedRaw.isSwarm,
      isActiveConversation: pickedRaw.isActiveConversation,
      status: pickedRaw.status,
      tokenSource: pickedRaw.tokenSource,
      startedAt: pickedRaw.startedAt,
      lastActiveAt: pickedRaw.lastActiveAt,
      totals: {
        workerCount: pickedRaw.workerCount,
        steps: pickedRaw.steps,
        plannerSteps: pickedRaw.plannerSteps,
        toolCalls: pickedRaw.toolCalls,
        inputTokens: pickedRaw.inputTokens,
        cacheReadTokens: pickedRaw.cacheReadTokens,
        thinkingTokens: pickedRaw.thinkingTokens,
        outputTokens: pickedRaw.outputTokens,
        totalTokens: pickedRaw.totalTokens,
        estimatedCostUsd: pickedRaw.estimatedCostUsd,
        quotaWeightUsd: pickedRaw.quotaWeightUsd,
        estimatedWeeklyQuotaPct: pickedRaw.estimatedWeeklyQuotaPct,
        estimatedFiveHourQuotaPct: pickedRaw.estimatedFiveHourQuotaPct,
      },
      models: pickedRaw._models,
      timeline: buildTimeline(pickedRaw._rawEvents),
    };
  } else {
    requestedId = '__all__';
    const globalModelMap = new Map();
    const globalEvents = [];
    for (const s of rawSessions) {
      for (const m of s._models || []) {
        let cur = globalModelMap.get(m.model);
        if (!cur) {
          cur = {
            model: m.model,
            modelLabel: m.modelLabel,
            modelFamily: m.modelFamily,
            sessionCount: 0,
            plannerSteps: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            thinkingTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            quotaWeightUsd: 0,
          };
          globalModelMap.set(m.model, cur);
        }
        cur.sessionCount += 1;
        cur.plannerSteps += m.plannerSteps;
        cur.inputTokens += m.inputTokens;
        cur.cacheReadTokens += m.cacheReadTokens;
        cur.thinkingTokens += m.thinkingTokens;
        cur.outputTokens += m.outputTokens;
        cur.totalTokens += m.totalTokens;
        cur.estimatedCostUsd += m.estimatedCostUsd;
        cur.quotaWeightUsd += m.quotaWeightUsd || 0;
      }
      for (const ev of s._rawEvents || []) {
        if ((ev.timestampMs || 0) > 0) globalEvents.push(ev);
      }
    }
    const rawGlobalModels = [...globalModelMap.values()]
      .map((m) => ({
        model: m.model,
        modelLabel: m.modelLabel,
        modelFamily: m.modelFamily,
        workerCount: m.sessionCount,
        plannerSteps: m.plannerSteps,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        thinkingTokens: m.thinkingTokens,
        outputTokens: m.outputTokens,
        totalTokens: m.totalTokens,
        estimatedCostUsd: roundUsd(m.estimatedCostUsd),
        quotaWeightUsd: m.quotaWeightUsd,
        costSharePercent:
          totalRawCostUsd > 0 ? roundPercent((m.estimatedCostUsd / totalRawCostUsd) * 100) : 0,
        tokenSharePercent: totalTokens > 0 ? roundPercent((m.totalTokens / totalTokens) * 100) : 0,
      }))
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);

    const { enriched: globalModels, rawWeeklySum: gwSum, rawFiveHourSum: ghSum } =
      enrichModelsWithQuota(rawGlobalModels, calibration);

    detail = {
      id: '__all__',
      title: '全部会话汇总',
      kind: 'all',
      isSwarm: false,
      isActiveConversation: false,
      status: activeSessionCount > 0 ? 'active' : 'completed',
      tokenSource,
      startedAt: toIso(minStartedMs),
      lastActiveAt: toIso(maxLastActiveMs),
      totals: {
        workerCount: rawSessions.length,
        steps,
        plannerSteps,
        toolCalls,
        inputTokens,
        cacheReadTokens,
        thinkingTokens,
        outputTokens,
        totalTokens,
        estimatedCostUsd: roundUsd(totalRawCostUsd),
        quotaWeightUsd: roundUsd(totalQuotaWeightUsd),
        estimatedWeeklyQuotaPct: roundQuotaPct(gwSum),
        estimatedFiveHourQuotaPct: roundQuotaPct(ghSum),
      },
      models: globalModels,
      timeline: buildTimeline(globalEvents),
    };
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    includeClaudeGpt: Boolean(includeClaudeGpt),
    quotaCalibration: calibration,
    activeConversationId: resolvedConv,
    selectedSessionId: requestedId,
    totals,
    currentSession,
    sessions,
    detail,
  };
}
