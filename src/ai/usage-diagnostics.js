'use strict';

const os = require('node:os');
const { aggregate } = require('./usage');
const { redactSecrets } = require('./secret-manager');

const FORBIDDEN_EXPORT_KEYS = new Set([
  'messages',
  'prompt',
  'prompts',
  'content',
  'rawBody',
  'rawRequest',
  'rawResponse',
  'headers',
  'requestHeaders',
  'responseHeaders',
  'apiKey',
  'api_key',
  'secret',
  'secretRef',
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'accessToken',
  'refreshToken',
]);

const CSV_COLUMNS = Object.freeze([
  'ts',
  'attemptId',
  'sessionId',
  'runId',
  'projectId',
  'taskId',
  'subagentId',
  'workflowRunRef',
  'kind',
  'provider',
  'model',
  'status',
  'inputTokens',
  'regularInputTokens',
  'cachedInputTokens',
  'cacheCreationInputTokens',
  'outputTokens',
  'imageCount',
  'audioDurationSec',
  'toolCallCount',
  'cost',
  'currency',
  'costStatus',
  'pricingVersion',
  'pricingRuleId',
  'attemptIndex',
  'retryOfAttemptId',
  'fallbackFrom',
  'durationMs',
  'estimated',
]);

function roundCost(n) {
  return Math.round(n * 1e6) / 1e6;
}

function redactHomePath(str) {
  if (typeof str !== 'string' || !str) return str;
  const home = os.homedir();
  let out = str;
  if (home && home.length > 3) {
    out = out.split(home).join('<HOME>');
    const slashHome = home.replace(/\\/g, '/');
    if (slashHome !== home) out = out.split(slashHome).join('<HOME>');
  }
  // Also catch other user home patterns in case records came from another profile
  out = out.replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/g, '<HOME>');
  out = out.replace(/\/(?:Users|home)\/[^/\s"']+/g, '<HOME>');
  return out;
}

function sanitizeForExport(value, { redactPaths = true } = {}, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const noSecrets = redactSecrets(value);
    return redactPaths ? redactHomePath(noSecrets) : noSecrets;
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const arr = value.map((item) => sanitizeForExport(item, { redactPaths }, seen));
    seen.delete(value);
    return arr;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_EXPORT_KEYS.has(k) || FORBIDDEN_EXPORT_KEYS.has(k.toLowerCase())) continue;
    if (/^(api_?key|password|secret|token|authorization|access_?token|refresh_?token)$/i.test(k)) continue;
    out[k] = sanitizeForExport(v, { redactPaths }, seen);
  }
  seen.delete(value);
  return out;
}

/** Analyze prompt cache efficiency overall and by model/session. */
function analyzeCacheEfficiency(records = []) {
  const list = Array.isArray(records) ? records : [];
  let totalInputTokens = 0;
  let cachedInputTokens = 0;
  let regularInputTokens = 0;
  let cacheCreationInputTokens = 0;
  const byModelMap = new Map();
  const bySessionMap = new Map();

  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const inp = Number(r.inputTokens) || 0;
    const cached = Number(r.cachedInputTokens) || 0;
    const create = Number(r.cacheCreationInputTokens) || 0;
    const regular = Number.isFinite(Number(r.regularInputTokens))
      ? Number(r.regularInputTokens)
      : Math.max(0, inp - cached - create);
    totalInputTokens += inp;
    cachedInputTokens += cached;
    regularInputTokens += regular;
    cacheCreationInputTokens += create;

    const model = String(r.model || '(unknown)');
    const mAcc = byModelMap.get(model) || { model, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, requests: 0 };
    mAcc.inputTokens += inp;
    mAcc.cachedInputTokens += cached;
    mAcc.cacheCreationInputTokens += create;
    mAcc.requests += 1;
    byModelMap.set(model, mAcc);

    const sessionId = String(r.sessionId || '(none)');
    const sAcc = bySessionMap.get(sessionId) || { sessionId, inputTokens: 0, cachedInputTokens: 0, requests: 0 };
    sAcc.inputTokens += inp;
    sAcc.cachedInputTokens += cached;
    sAcc.requests += 1;
    bySessionMap.set(sessionId, sAcc);
  }

  const hitRate = totalInputTokens > 0 ? roundCost(cachedInputTokens / totalInputTokens) : 0;
  const byModel = Array.from(byModelMap.values())
    .map((m) => ({
      ...m,
      hitRate: m.inputTokens > 0 ? roundCost(m.cachedInputTokens / m.inputTokens) : 0,
    }))
    .sort((a, b) => b.inputTokens - a.inputTokens);
  const bySession = Array.from(bySessionMap.values())
    .map((s) => ({
      ...s,
      hitRate: s.inputTokens > 0 ? roundCost(s.cachedInputTokens / s.inputTokens) : 0,
    }))
    .sort((a, b) => b.inputTokens - a.inputTokens)
    .slice(0, 20);

  const diagnosis = [];
  if (totalInputTokens >= 10000 && hitRate < 0.2) {
    diagnosis.push({
      code: 'low_cache_hit_rate',
      severity: 'info',
      message: `Prompt 缓存命中率偏低 (${(hitRate * 100).toFixed(1)}%)，可检查 system prompt 或前缀是否频繁变动。`,
    });
  }
  if (cacheCreationInputTokens > 0 && cacheCreationInputTokens > cachedInputTokens) {
    diagnosis.push({
      code: 'high_cache_write_ratio',
      severity: 'info',
      message: `缓存写入 tokens (${cacheCreationInputTokens}) 高于缓存读取 tokens (${cachedInputTokens})。`,
    });
  }

  return {
    hitRate,
    totalInputTokens,
    cachedInputTokens,
    regularInputTokens,
    cacheCreationInputTokens,
    byModel,
    bySession,
    diagnosis,
  };
}

/** Analyze retries, fallbacks, failed attempts, and wasted cost/tokens. */
function analyzeRetries(records = []) {
  const list = Array.isArray(records) ? records : [];
  let totalAttempts = 0;
  let retryAttempts = 0;
  let fallbackCount = 0;
  let failedAttempts = 0;
  let wastedTokens = 0;
  const wastedCostByCurrency = {};
  const chainsMap = new Map();

  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    totalAttempts += 1;
    const isRetry = Boolean(r.retryOfAttemptId) || (Number(r.attemptIndex) > 1);
    const isFallback = Boolean(r.fallbackFrom);
    const isFailed = r.status === 'failed' || r.status === 'aborted';
    if (isRetry) retryAttempts += 1;
    if (isFallback) fallbackCount += 1;
    if (isFailed) {
      failedAttempts += 1;
      wastedTokens += (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0);
      if (typeof r.cost === 'number' && Number.isFinite(r.cost)) {
        const cur = String(r.currency || '$');
        wastedCostByCurrency[cur] = roundCost((wastedCostByCurrency[cur] || 0) + r.cost);
      }
    }
    if (isRetry || isFallback) {
      const rootId = String(r.parentAttemptId || r.retryOfAttemptId || r.attemptId || 'unknown');
      const chain = chainsMap.get(rootId) || { rootAttemptId: rootId, attempts: [], fallbacks: [] };
      chain.attempts.push({
        attemptId: r.attemptId || null,
        attemptIndex: Number(r.attemptIndex) || 1,
        model: r.model || '',
        status: r.status || 'completed',
        cost: typeof r.cost === 'number' ? r.cost : null,
        currency: r.currency || '$',
      });
      if (isFallback) chain.fallbacks.push({ from: r.fallbackFrom, to: r.model || '' });
      chainsMap.set(rootId, chain);
    }
  }

  const primaryAttempts = Math.max(0, totalAttempts - retryAttempts);
  const retryRate = totalAttempts > 0 ? roundCost(retryAttempts / totalAttempts) : 0;

  return {
    totalAttempts,
    primaryAttempts,
    retryAttempts,
    retryRate,
    fallbackCount,
    failedAttempts,
    wastedTokens,
    wastedCostByCurrency,
    chains: Array.from(chainsMap.values()).slice(0, 50),
  };
}

/** Build a complete redacted diagnostic report over usage records and budget snapshots. */
function buildDiagnosticReport({
  records = [],
  budgets = [],
  filter = null,
  includeRecords = false,
  redactPaths = true,
} = {}) {
  const list = Array.isArray(records) ? records : [];
  const overview = aggregate(list, { groupBy: 'model' });
  const byProject = aggregate(list, { groupBy: 'project' }).buckets;
  const byTask = aggregate(list, { groupBy: 'task' }).buckets;
  const bySubagent = aggregate(list, { groupBy: 'subagent' }).buckets;
  const byWorkflow = aggregate(list, { groupBy: 'workflow' }).buckets;
  const cacheEfficiency = analyzeCacheEfficiency(list);
  const retryAnalysis = analyzeRetries(list);

  const unknownCostModels = new Set();
  let incompleteCostCount = 0;
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (r.costStatus === 'unknown' || (r.cost === null && r.costStatus !== 'incomplete')) {
      if (r.model) unknownCostModels.add(String(r.model));
    }
    if (r.costStatus === 'incomplete') incompleteCostCount += 1;
  }

  const healthFlags = [];
  if (unknownCostModels.size > 0) {
    healthFlags.push({
      code: 'missing_pricing_models',
      severity: 'warn',
      models: Array.from(unknownCostModels),
      message: `${unknownCostModels.size} 个模型缺少费率配置，费用记为 unknown。`,
    });
  }
  if (incompleteCostCount > 0) {
    healthFlags.push({
      code: 'incomplete_multimodal_cost',
      severity: 'warn',
      count: incompleteCostCount,
      message: `${incompleteCostCount} 条记录存在未定价的多模态维度（costStatus=incomplete）。`,
    });
  }
  if (retryAnalysis.retryRate >= 0.2 && retryAnalysis.totalAttempts >= 5) {
    healthFlags.push({
      code: 'high_retry_rate',
      severity: 'warn',
      retryRate: retryAnalysis.retryRate,
      message: `重试率较高 (${(retryAnalysis.retryRate * 100).toFixed(1)}%)。`,
    });
  }
  for (const d of cacheEfficiency.diagnosis) healthFlags.push(d);

  const report = {
    schemaVersion: 3,
    redacted: true,
    generatedAt: Date.now(),
    filter: filter || null,
    recordCount: list.length,
    totals: overview.totals,
    byCurrency: overview.byCurrency,
    availability: overview.availability,
    byModel: overview.buckets,
    byProject,
    byTask,
    bySubagent,
    byWorkflow,
    cacheEfficiency,
    retryAnalysis,
    healthFlags,
    budgets: Array.isArray(budgets) ? budgets : [],
    ...(includeRecords ? { records: list } : {}),
  };

  return sanitizeForExport(report, { redactPaths });
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Neutralize CSV formula injection (Excel/Sheets)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Export redacted evidence bundle as JSON or CSV string. */
function exportEvidenceBundle({
  records = [],
  budgets = [],
  format = 'json',
  filter = null,
  redactPaths = true,
} = {}) {
  const fmt = format === 'csv' ? 'csv' : 'json';
  const safeRecords = sanitizeForExport(Array.isArray(records) ? records : [], { redactPaths });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (fmt === 'csv') {
    const lines = [CSV_COLUMNS.join(',')];
    for (const r of safeRecords) {
      if (!r || typeof r !== 'object') continue;
      lines.push(CSV_COLUMNS.map((col) => csvCell(r[col])).join(','));
    }
    return {
      ok: true,
      format: 'csv',
      filename: `usage-evidence-${stamp}.csv`,
      recordCount: safeRecords.length,
      redacted: true,
      content: `${lines.join('\n')}\n`,
    };
  }

  const report = buildDiagnosticReport({
    records: safeRecords,
    budgets,
    filter,
    includeRecords: true,
    redactPaths,
  });
  return {
    ok: true,
    format: 'json',
    filename: `usage-evidence-${stamp}.json`,
    recordCount: safeRecords.length,
    redacted: true,
    content: `${JSON.stringify(report, null, 2)}\n`,
  };
}

module.exports = {
  FORBIDDEN_EXPORT_KEYS,
  CSV_COLUMNS,
  sanitizeForExport,
  analyzeCacheEfficiency,
  analyzeRetries,
  buildDiagnosticReport,
  exportEvidenceBundle,
};
