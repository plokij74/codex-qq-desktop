'use strict';

const {
  approxTokensFromText,
  approxTokensFromMessages,
} = require('./session-compact');
const {
  COST_STATUSES,
  DEFAULT_PRICING_VERSION,
  resolveVersionedPricing,
  computeDetailedCost,
} = require('./usage-pricing');

const USAGE_SOURCES = new Set(['actual', 'estimated', 'unavailable']);
const LEGACY_PROVIDER_ID = 'provider_legacy_openai';
const VALID_GROUPS = new Set(['day', 'model', 'kind', 'session', 'project', 'task', 'subagent', 'workflow', 'provider']);
function nullableNumber(value) {
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}
function nullableTokens(value) {
  const number = nullableNumber(value);
  return number !== null && number <= Number.MAX_SAFE_INTEGER ? Math.floor(number) : null;
}

function normalizeImageUsage(raw) {
  const imageCount = nullableTokens(raw?.imageCount);
  if (!imageCount || imageCount > 4) return {};
  return {
    imageCount, imageEncodedBytes: nullableTokens(raw.imageEncodedBytes),
    imageContextReserve: imageCount * 8192,
    imageInputTokens: raw.imageUsageSource === 'actual' ? nullableTokens(raw.imageInputTokens) : null,
    imageUsageSource: raw.imageUsageSource === 'actual' && nullableTokens(raw.imageInputTokens) !== null ? 'actual' : 'unavailable',
  };
}

/** Sanitize an already normalized physical-attempt usage; never add cache twice. */
function normalizeModelUsage(raw) {
  const source = raw && USAGE_SOURCES.has(raw.source) ? raw.source : 'unavailable';
  const image = normalizeImageUsage(raw);
  const count = (name) => source === 'unavailable' && !image.imageCount ? null : nullableTokens(raw?.[name]);
  return {
    inputTokens: count('inputTokens'), outputTokens: count('outputTokens'),
    cachedInputTokens: count('cachedInputTokens'), cacheCreationInputTokens: count('cacheCreationInputTokens'),
    source, ...image,
  };
}

/** Legacy gateway mapping remains byte-shape compatible for callers without a binding. */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const canonical = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens'].some((key) => Object.hasOwn(raw, key))
    || !['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens'].some((key) => Object.hasOwn(raw, key));
  if (canonical && Object.hasOwn(raw, 'source')) {
    const normalized = normalizeModelUsage(raw);
    return { ...normalized, estimated: normalized.source === 'estimated' };
  }
  const inputTokens = nullableNumber(raw.prompt_tokens ?? raw.input_tokens);
  const outputTokens = nullableNumber(raw.completion_tokens ?? raw.output_tokens);
  if (inputTokens === null || outputTokens === null) return null;
  const rawCached = raw.prompt_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens;
  const cachedInputTokens = rawCached == null ? 0 : nullableNumber(rawCached);
  const cacheCreationTokens = raw.cache_creation_input_tokens == null
    ? 0 : nullableNumber(raw.cache_creation_input_tokens);
  const anthropicStyle = raw.prompt_tokens == null && raw.input_tokens != null;
  const totalInputTokens = anthropicStyle
    ? inputTokens + (cachedInputTokens || 0) + (cacheCreationTokens || 0) : inputTokens;
  return {
    inputTokens: Math.floor(totalInputTokens),
    outputTokens: Math.max(0, Math.floor(outputTokens)),
    cachedInputTokens: cachedInputTokens === null ? 0 : Math.floor(cachedInputTokens),
    estimated: false,
  };
}

/** Fall back to the same char/4 heuristic used by session compaction. */
function estimateUsage(messages, content) {
  return {
    inputTokens: approxTokensFromMessages(Array.isArray(messages) ? messages : []),
    outputTokens: approxTokensFromText(String(content || '')),
    cachedInputTokens: 0,
    estimated: true,
  };
}

/** Profile exact > provider/prefix > legacy-only unscoped prefix. No provider guessing. */
function resolvePricing(model, pricingList, scope) {
  const matched = resolveVersionedPricing(model, pricingList, scope);
  return matched ? matched.rule : null;
}

/** Modern inclusive counters are split only with explicit cache prices. */
function computeCost(usage, pricing, options = {}) {
  if (!usage || !pricing) return null;
  if (!Object.hasOwn(usage, 'source')) {
    return ((Number(usage.inputTokens) || 0) / 1e6) * (Number(pricing.inputPerM) || 0)
      + ((Number(usage.outputTokens) || 0) / 1e6) * (Number(pricing.outputPerM) || 0);
  }
  const normalized = normalizeModelUsage(usage);
  return computeDetailedCost(normalized, pricing, options).cost;
}

function dayKey(ts) {
  const date = new Date(Number(ts) || 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function newAvailability() {
  return { actual: 0, estimated: 0, unavailable: 0, legacy: 0,
    inputUnknown: 0, outputUnknown: 0, cachedUnknown: 0, cacheCreationUnknown: 0,
    costExact: 0, costEstimated: 0, costIncomplete: 0, costUnknown: 0 };
}
function recordCostStatus(record) {
  if (record && Object.values(COST_STATUSES).includes(record.costStatus)) return record.costStatus;
  if (nullableNumber(record?.cost) === null) return COST_STATUSES.UNKNOWN;
  if (record?.costEstimated === true || record?.est === true) return COST_STATUSES.ESTIMATED;
  return COST_STATUSES.EXACT;
}
function addAvailability(target, record, modern) {
  target[modern ? record.source : 'legacy'] += 1;
  if (modern) {
    if (nullableNumber(record.in) === null) target.inputUnknown += 1;
    if (nullableNumber(record.out) === null) target.outputUnknown += 1;
    if (nullableNumber(record.cached) === null) target.cachedUnknown += 1;
    if (nullableNumber(record.cacheCreationInputTokens) === null) target.cacheCreationUnknown += 1;
  }
  const status = recordCostStatus(record);
  if (status === COST_STATUSES.UNKNOWN) target.costUnknown += 1;
  else if (status === COST_STATUSES.INCOMPLETE) target.costIncomplete += 1;
  else if (status === COST_STATUSES.ESTIMATED) target.costEstimated += 1;
  else target.costExact += 1;
}

function groupKeyFor(record, groupBy, scopedModel) {
  if (groupBy === 'day') return dayKey(record.ts);
  if (scopedModel) return JSON.stringify([record.providerId || null, record.modelProfileId || null, record.model || '?']);
  if (groupBy === 'project') return String(record.projectId || record.projectKey || 'unscoped');
  if (groupBy === 'task') return String(record.taskId || 'unscoped');
  if (groupBy === 'subagent') return String(record.subagentId || 'main');
  if (groupBy === 'workflow') return String(record.workflowRunRef || 'none');
  if (groupBy === 'provider') return String(record.providerId || 'legacy');
  return String(record[groupBy] ?? '?');
}

function addCurrencyBucket(map, cur, cost, status) {
  const key = typeof cur === 'string' && cur.trim() ? cur.trim() : '$';
  if (!map[key]) {
    map[key] = { cost: 0, exactCost: 0, estimatedCost: 0, incompleteCost: 0, count: 0, unknownCostCount: 0 };
  }
  const bucket = map[key];
  bucket.count += 1;
  if (cost === null || status === COST_STATUSES.UNKNOWN) {
    bucket.unknownCostCount += 1;
    return;
  }
  bucket.cost += cost;
  if (status === COST_STATUSES.EXACT) bucket.exactCost += cost;
  else if (status === COST_STATUSES.INCOMPLETE) bucket.incompleteCost += cost;
  else bucket.estimatedCost += cost;
}

/** Keep historical totals while separately reporting modern unknown availability, multi-currency buckets, cache & retry stats. */
function aggregate(records, opts = {}) {
  const groupBy = VALID_GROUPS.has(opts.groupBy) ? opts.groupBy : 'model';
  const totals = { in: 0, out: 0, cost: 0, estimatedShare: 0 };
  const groups = new Map();
  const availability = newAvailability();
  const byCurrency = {};
  const cacheStats = {
    regularInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalMeasuredInputTokens: 0,
    hitRate: 0,
    creationRate: 0,
  };
  const retryStats = {
    totalAttempts: 0,
    retryAttempts: 0,
    failedAttempts: 0,
    cancelledAttempts: 0,
    fallbackAttempts: 0,
    retryTokens: 0,
    retryCostByCurrency: {},
    failedTokens: 0,
    failedCostByCurrency: {},
  };
  const seenAttempts = new Set();
  let estimatedTokens = 0;
  let hasModern = false;
  for (const raw of Array.isArray(records) ? records : []) {
    const record = raw && typeof raw === 'object' ? raw : {};
    if (typeof record.attemptId === 'string' && record.attemptId) {
      if (seenAttempts.has(record.attemptId)) continue;
      seenAttempts.add(record.attemptId);
    }
    const modern = USAGE_SOURCES.has(record.source);
    hasModern ||= modern;
    const input = nullableNumber(record.in) ?? 0;
    const output = nullableNumber(record.out) ?? 0;
    const rawCost = typeof record.cost === 'number' && Number.isFinite(record.cost) && record.cost >= 0 ? record.cost : null;
    const cost = rawCost ?? 0;
    const status = recordCostStatus(record);
    const cur = typeof record.cur === 'string' && record.cur.trim() ? record.cur.trim() : '$';
    const estimated = modern ? record.source === 'estimated' : record.est === true;
    totals.in += input; totals.out += output; totals.cost += cost;
    if (estimated) estimatedTokens += input + output;
    addAvailability(availability, record, modern);
    addCurrencyBucket(byCurrency, cur, rawCost, status);

    // Cache stats (only count records with known non-negative input & cached counters)
    const rawIn = nullableNumber(record.in);
    const rawCached = nullableNumber(record.cached);
    const rawCreation = nullableNumber(record.cacheCreationInputTokens) ?? 0;
    if (rawIn !== null && rawCached !== null && rawCached + rawCreation <= rawIn) {
      const reg = nullableNumber(record.regularInputTokens) ?? (rawIn - rawCached - rawCreation);
      cacheStats.regularInputTokens += reg;
      cacheStats.cachedInputTokens += rawCached;
      cacheStats.cacheCreationInputTokens += rawCreation;
      cacheStats.totalMeasuredInputTokens += rawIn;
    }

    // Retry / failure / fallback stats
    retryStats.totalAttempts += 1;
    const isRetry = Boolean(record.retryOfAttemptId) || (Number.isSafeInteger(record.attemptIndex) && record.attemptIndex > 1);
    const isFallback = Boolean(record.fallbackFrom);
    if (isRetry) {
      retryStats.retryAttempts += 1;
      retryStats.retryTokens += input + output;
      if (rawCost !== null) retryStats.retryCostByCurrency[cur] = (retryStats.retryCostByCurrency[cur] || 0) + rawCost;
    }
    if (isFallback) retryStats.fallbackAttempts += 1;
    if (record.status === 'failed') {
      retryStats.failedAttempts += 1;
      retryStats.failedTokens += input + output;
      if (rawCost !== null) retryStats.failedCostByCurrency[cur] = (retryStats.failedCostByCurrency[cur] || 0) + rawCost;
    } else if (record.status === 'cancelled') {
      retryStats.cancelledAttempts += 1;
    }

    const scopedModel = groupBy === 'model' && modern;
    const key = groupKeyFor(record, groupBy, scopedModel);
    // Use a tagged map key so a historical model name can never collide with an encoded source.
    const mapKey = JSON.stringify([scopedModel ? 'profile' : 'legacy', key]);
    let entry = groups.get(mapKey);
    if (!entry) {
      const group = { key, in: 0, out: 0, cost: 0, est: 0, count: 0 };
      if (scopedModel) {
        group.model = record.model;
        for (const name of ['providerId', 'modelProfileId', 'assistantId', 'protocol']) {
          if (typeof record[name] === 'string') group[name] = record[name];
        }
      }
      entry = { group, availability: newAvailability(), byCurrency: {} };
      groups.set(mapKey, entry);
    }
    entry.group.in += input; entry.group.out += output; entry.group.cost += cost;
    entry.group.est += estimated ? 1 : 0; entry.group.count += 1;
    addAvailability(entry.availability, record, modern);
    addCurrencyBucket(entry.byCurrency, cur, rawCost, status);
  }
  const totalTokens = totals.in + totals.out;
  totals.estimatedShare = totalTokens > 0 ? estimatedTokens / totalTokens : 0;
  if (cacheStats.totalMeasuredInputTokens > 0) {
    cacheStats.hitRate = cacheStats.cachedInputTokens / cacheStats.totalMeasuredInputTokens;
    cacheStats.creationRate = cacheStats.cacheCreationInputTokens / cacheStats.totalMeasuredInputTokens;
  }
  const result = {
    totals,
    groups: [...groups.values()].map((entry) => hasModern
      ? { ...entry.group, availability: entry.availability, byCurrency: entry.byCurrency }
      : entry.group).sort((a, b) => a.key.localeCompare(b.key)),
    byCurrency,
    cacheStats,
    retryStats,
  };
  if (hasModern) result.availability = availability;
  return result;
}

module.exports = {
  normalizeUsage,
  normalizeModelUsage,
  normalizeImageUsage,
  estimateUsage,
  resolvePricing,
  resolveVersionedPricing,
  computeCost,
  computeDetailedCost,
  COST_STATUSES,
  DEFAULT_PRICING_VERSION,
  aggregate,
};
