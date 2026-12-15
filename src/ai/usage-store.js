'use strict';

const fs = require('fs');
const path = require('path');
const { publicModelSource } = require('./model-runtime');
const { normalizeImageUsage, COST_STATUSES } = require('./usage');

const SOURCES = new Set(['actual', 'estimated', 'unavailable']);
const STATUSES = new Set(['completed', 'failed', 'cancelled']);
const VALID_COST_STATUSES = new Set(Object.values(COST_STATUSES));
const BREAKDOWN_KEYS = ['regularInput', 'cacheRead', 'cacheCreation', 'output', 'image', 'audio', 'tool'];
const MISSING_DIM_KEYS = new Set(['usage', 'input', 'output', 'pricing', 'cacheBounds', 'cacheCreationInput', 'cachedInput', 'image', 'audio', 'tool', 'overflow']);
const V3_MARKER_KEYS = [
  'projectId', 'projectKey', 'taskId', 'subagentId', 'workflowRunRef',
  'parentAttemptId', 'retryOfAttemptId', 'attemptIndex', 'fallbackFrom',
  'pricingVersion', 'pricingRuleId', 'audioDurationSec', 'toolCallCount', 'durationMs',
];

const own = (value, key, fallback) => Object.hasOwn(value, key) ? value[key] : fallback;
const text = (value, max = 160) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\u0000\r\n]/.test(value) ? value : null;

// Stat-validated in-memory attemptId index per ledger path to avoid O(N) rereads on every append.
const attemptIndexCache = new Map();

function resolvedKey(file) {
  return path.resolve(String(file || ''));
}

function statSignature(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function getAttemptIndex(file) {
  const key = resolvedKey(file);
  const sig = statSignature(file);
  if (sig === null) {
    attemptIndexCache.delete(key);
    return new Set();
  }
  const cached = attemptIndexCache.get(key);
  if (cached && cached.sig === sig) return cached.attempts;
  const { records } = readRecords(file);
  const attempts = new Set();
  for (const row of records) {
    if (row.attemptId) attempts.add(row.attemptId);
  }
  attemptIndexCache.set(key, { sig, attempts });
  return attempts;
}

function usageFilePath(userDataPath) {
  return path.join(userDataPath, 'usage.jsonl');
}

function appendRecord(file, record) {
  const normalized = normalizeRecord(record);
  if (!normalized) throw Object.assign(new Error('用量记录无效。'), { code: 'USAGE_RECORD_INVALID' });
  // The main process is the sole writer. Check the durable ledger (via stat-validated index),
  // and NEVER reserve an attemptId before fs.appendFileSync succeeds so failed appends remain retryable.
  if (normalized.attemptId) {
    const attempts = getAttemptIndex(file);
    if (attempts.has(normalized.attemptId)) return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(normalized) + '\n', 'utf8');
  if (normalized.attemptId) {
    const key = resolvedKey(file);
    const sig = statSignature(file);
    const cached = attemptIndexCache.get(key);
    if (cached && sig !== null) {
      cached.attempts.add(normalized.attemptId);
      cached.sig = sig;
    } else if (sig !== null) {
      attemptIndexCache.delete(key);
    }
  }
  return true;
}

function finiteNonNegative(value) {
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function positiveSafeInt(value) {
  const num = finiteNonNegative(value);
  return num !== null && num >= 1 && num <= Number.MAX_SAFE_INTEGER ? Math.floor(num) : null;
}

function nonNegativeSafeInt(value) {
  const num = finiteNonNegative(value);
  return num !== null && num <= Number.MAX_SAFE_INTEGER ? Math.floor(num) : null;
}

function sanitizeCostBreakdown(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  let any = false;
  for (const key of BREAKDOWN_KEYS) {
    const num = finiteNonNegative(value[key]);
    if (num !== null) {
      out[key] = num;
      any = true;
    } else {
      out[key] = 0;
    }
  }
  return any ? out : null;
}

function sanitizeMissingDimensions(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && MISSING_DIM_KEYS.has(item) && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : null;
}

function hasV3Fields(record) {
  if (record.schemaVersion === 3) return true;
  for (const key of V3_MARKER_KEYS) {
    if (record[key] != null && record[key] !== '') return true;
  }
  return false;
}

function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.schemaVersion != null && record.schemaVersion !== 2 && record.schemaVersion !== 3) return null;
  if (record.schemaVersion === 2 || record.schemaVersion === 3
    || Object.hasOwn(record, 'source') || record.attemptId != null || record.modelSource != null) {
    return normalizeModelRecord(record);
  }
  const ts = finiteNonNegative(record.ts);
  const inputTokens = finiteNonNegative(record.in);
  const outputTokens = finiteNonNegative(record.out);
  const cachedTokens = finiteNonNegative(record.cached);
  const cost = record.cost === null ? null : finiteNonNegative(record.cost);
  if (
    ts === null || inputTokens === null || outputTokens === null
    || cachedTokens === null || cost === null && record.cost !== null
    || typeof record.session !== 'string' || typeof record.model !== 'string'
    || typeof record.kind !== 'string' || typeof record.est !== 'boolean'
    || typeof record.cur !== 'string' || !record.cur
  ) {
    return null;
  }
  return {
    ts,
    session: record.session,
    model: record.model,
    kind: record.kind,
    in: inputTokens,
    out: outputTokens,
    cached: cachedTokens,
    est: record.est,
    cost,
    cur: record.cur,
  };
}

function publicAttachmentUsageSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(['count', 'rawBytes', 'selectedBytes', 'selectedChars', 'truncatedCount', 'contextLimit',
    ...['imageCount', 'imageEncodedBytes', 'imageContextReserve'].filter(key => Object.hasOwn(value, key))].map(key => {
    const number = Object.getOwnPropertyDescriptor(value, key)?.value;
    return [key, Number.isSafeInteger(number) && number >= 0 ? number : key === 'contextLimit' ? null : 0];
  }));
}

function normalizeModelRecord(record) {
  const ts = finiteNonNegative(record.ts);
  const inputValue = own(record, 'in', record.inputTokens);
  const outputValue = own(record, 'out', record.outputTokens);
  const cachedValue = own(record, 'cached', record.cachedInputTokens);
  const creationValue = record.cacheCreationInputTokens;
  const regularValue = record.regularInputTokens;
  const token = (value) => value == null ? null : finiteNonNegative(value);
  const input = token(inputValue); const output = token(outputValue);
  const cached = token(cachedValue); const creation = token(creationValue);
  const regular = token(regularValue);
  if ([inputValue, outputValue, cachedValue, creationValue, regularValue].some((value) => value != null
    && (finiteNonNegative(value) === null || Number(value) > Number.MAX_SAFE_INTEGER))) return null;
  const session = own(record, 'session', record.sessionId ?? '');
  const currency = own(record, 'cur', record.currency);
  if (ts === null || typeof session !== 'string' || session.length > 256
    || !text(record.model, 256) || !text(record.kind, 64) || !text(currency, 4)) return null;
  if (Object.hasOwn(record, 'source') && !SOURCES.has(record.source)) return null;
  const source = SOURCES.has(record.source) ? record.source : record.est === true ? 'estimated' : 'unavailable';
  const cost = record.cost == null ? null : finiteNonNegative(record.cost);
  if (record.cost != null && cost === null) return null;
  const attemptId = text(record.attemptId);
  if (record.attemptId != null && !attemptId) return null;
  if (record.status != null && !STATUSES.has(record.status)) return null;
  const raw = record.modelSource && typeof record.modelSource === 'object' && !Array.isArray(record.modelSource) ? record.modelSource : {};
  const field = (name, max = 128) => text(own(record, name, raw[name]), max);
  const modelSource = publicModelSource({
    providerId: field('providerId'), providerName: text(raw.providerName, 128),
    modelProfileId: field('modelProfileId'), modelProfileName: text(raw.modelProfileName, 128),
    assistantId: field('assistantId'), assistantName: text(raw.assistantName, 128),
    model: record.model, protocol: field('protocol', 64), baseUrl: raw.endpoint,
    bindingRevision: field('bindingRevision'), runId: field('runId', 160),
    providerRevision: own(record, 'providerRevision', raw.providerRevision),
    modelRevision: own(record, 'modelRevision', raw.modelRevision), assistantRevision: own(record, 'assistantRevision', raw.assistantRevision),
    clientRequestId: field('clientRequestId', 160), kind: ['api', 'local-demo', 'legacy-demo', 'unknown'].includes(raw.kind)
      ? raw.kind : field('providerId') ? 'api' : 'unknown',
  });
  const finishReason = text(record.finishReason, 128);
  const attachmentSummary = publicAttachmentUsageSummary(record.attachmentSummary);
  const image = normalizeImageUsage(record);
  const missing = source === 'unavailable' && !image.imageCount;
  const effectiveCost = source === 'unavailable' ? null : cost;
  const effectiveCostEstimated = source !== 'unavailable' && effectiveCost !== null && (record.costEstimated === true || source === 'estimated');

  const base = {
    schemaVersion: hasV3Fields(record) ? 3 : 2,
    ts, session, model: record.model, kind: record.kind,
    in: missing || input === null ? null : Math.floor(input),
    out: missing || output === null ? null : Math.floor(output),
    cached: missing || cached === null ? null : Math.floor(cached),
    cacheCreationInputTokens: missing || creation === null ? null : Math.floor(creation),
    est: source === 'estimated',
    cost: effectiveCost,
    cur: currency,
    costEstimated: effectiveCostEstimated,
    source,
    providerId: modelSource.providerId,
    modelProfileId: modelSource.modelProfileId,
    assistantId: modelSource.assistantId,
    protocol: modelSource.protocol,
    bindingRevision: modelSource.bindingRevision,
    runId: modelSource.runId,
    clientRequestId: modelSource.clientRequestId,
    attemptId,
    status: record.status ?? null,
    finishReason: finishReason && /^[A-Za-z0-9_.:-]+$/.test(finishReason) ? finishReason : null,
    modelSource,
    ...image,
    ...(attachmentSummary ? { attachmentSummary } : {}),
  };

  // Whitelisted E11 optional fields (never leak secrets or raw provider payloads)
  if (!missing && regular !== null) base.regularInputTokens = Math.floor(regular);
  if (VALID_COST_STATUSES.has(record.costStatus)) {
    base.costStatus = source === 'unavailable' ? COST_STATUSES.UNKNOWN : record.costStatus;
  }
  const breakdown = source === 'unavailable' ? null : sanitizeCostBreakdown(record.costBreakdown);
  if (breakdown) base.costBreakdown = breakdown;
  const missingDims = sanitizeMissingDimensions(record.missingCostDimensions);
  if (missingDims) base.missingCostDimensions = missingDims;

  const stringFields = [
    ['projectId', 160],
    ['projectKey', 160],
    ['taskId', 160],
    ['subagentId', 160],
    ['workflowRunRef', 160],
    ['parentAttemptId', 160],
    ['retryOfAttemptId', 160],
    ['fallbackFrom', 128],
    ['pricingVersion', 64],
    ['pricingRuleId', 128],
  ];
  for (const [key, max] of stringFields) {
    const val = text(record[key], max);
    if (val) base[key] = val;
  }
  const attemptIndex = positiveSafeInt(record.attemptIndex);
  if (attemptIndex !== null) base.attemptIndex = attemptIndex;
  const audioDurationSec = finiteNonNegative(record.audioDurationSec);
  if (audioDurationSec !== null && audioDurationSec > 0) base.audioDurationSec = audioDurationSec;
  const toolCallCount = nonNegativeSafeInt(record.toolCallCount);
  if (toolCallCount !== null && toolCallCount > 0) base.toolCallCount = toolCallCount;
  const durationMs = nonNegativeSafeInt(record.durationMs);
  if (durationMs !== null) base.durationMs = durationMs;

  return base;
}

function readRecords(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { records: [], skipped: 0 };
    throw err;
  }

  const records = [];
  const seenAttempts = new Set();
  let skipped = 0;
  for (const line of String(raw).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = normalizeRecord(JSON.parse(trimmed));
      if (!record) {
        skipped += 1;
        continue;
      }
      if (record.attemptId && seenAttempts.has(record.attemptId)) {
        skipped += 1;
        continue;
      }
      if (record.attemptId) seenAttempts.add(record.attemptId);
      records.push(record);
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

function queryRecords(file, filter = {}) {
  const { records, skipped } = readRecords(file);
  const f = filter && typeof filter === 'object' ? filter : {};
  const fromTs = finiteNonNegative(f.fromTs);
  const toTs = finiteNonNegative(f.toTs);
  let filtered = records.filter((row) => {
    if (fromTs !== null && row.ts < fromTs) return false;
    if (toTs !== null && row.ts > toTs) return false;
    if (f.session && row.session !== f.session) return false;
    if (f.projectId && row.projectId !== f.projectId && row.projectKey !== f.projectId) return false;
    if (f.taskId && row.taskId !== f.taskId) return false;
    if (f.subagentId && row.subagentId !== f.subagentId) return false;
    if (f.workflowRunRef && row.workflowRunRef !== f.workflowRunRef) return false;
    if (f.providerId && row.providerId !== f.providerId) return false;
    if (f.modelProfileId && row.modelProfileId !== f.modelProfileId) return false;
    if (f.model && row.model !== f.model) return false;
    if (f.kind && row.kind !== f.kind) return false;
    if (f.status && row.status !== f.status) return false;
    if (f.costStatus && row.costStatus !== f.costStatus) return false;
    if (f.currency && row.cur !== f.currency) return false;
    if (f.runId && row.runId !== f.runId) return false;
    return true;
  });
  const total = filtered.length;
  const limit = positiveSafeInt(f.limit);
  if (limit !== null && filtered.length > limit) {
    filtered = filtered.slice(filtered.length - limit);
  }
  return { records: filtered, total, skipped };
}

function pruneRecords(file, maxRecords) {
  const max = Math.floor(Number(maxRecords));
  if (!Number.isFinite(max) || max <= 0) return;
  const { records } = readRecords(file);
  if (records.length <= max) return;

  const keep = [...records]
    .sort((a, b) => Number(a.ts) - Number(b.ts))
    .slice(records.length - max);
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, keep.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
    attemptIndexCache.delete(resolvedKey(file));
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* The temporary file may not have been created. */
    }
    throw err;
  }
}

function clearRecords(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', 'utf8');
  attemptIndexCache.delete(resolvedKey(file));
}

module.exports = {
  usageFilePath,
  appendRecord,
  readRecords,
  queryRecords,
  pruneRecords,
  clearRecords,
  normalizeRecord,
};
