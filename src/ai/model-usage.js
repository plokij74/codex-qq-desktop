'use strict';

const { AGENT_EVENTS } = require('./agent-events');
const { publicModelSource } = require('./model-runtime');
const {
  normalizeModelUsage,
  resolveVersionedPricing,
  computeDetailedCost,
  COST_STATUSES,
} = require('./usage');

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function boundedString(value, max = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000\r\n]/.test(value) ? value : null;
}

function positiveInteger(value) {
  const number = typeof value === 'number' ? value : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function nonNegativeInteger(value) {
  const number = typeof value === 'number' ? value : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function extractAttribution(binding, attempt, attribution) {
  const src = (key, max = 160) => boundedString(attribution?.[key], max)
    || boundedString(attempt?.[key], max)
    || boundedString(binding?.[key], max);
  const out = {};
  for (const key of ['projectId', 'projectKey', 'taskId', 'subagentId', 'workflowRunRef']) {
    const val = src(key, 160);
    if (val) out[key] = val;
  }
  const parentAttemptId = boundedString(attempt?.parentAttemptId, 160) || boundedString(attribution?.parentAttemptId, 160);
  if (parentAttemptId) out.parentAttemptId = parentAttemptId;
  const retryOfAttemptId = boundedString(attempt?.retryOfAttemptId, 160);
  if (retryOfAttemptId) out.retryOfAttemptId = retryOfAttemptId;
  const attemptIndex = positiveInteger(attempt?.attemptIndex);
  if (attemptIndex) out.attemptIndex = attemptIndex;
  const fallbackFrom = boundedString(attempt?.fallbackFrom, 128) || boundedString(binding?.fallbackFrom, 128);
  if (fallbackFrom) out.fallbackFrom = fallbackFrom;
  const durationMs = nonNegativeInteger(attempt?.durationMs);
  if (durationMs !== null) out.durationMs = durationMs;
  const audioDurationSec = typeof attempt?.audioDurationSec === 'number' && Number.isFinite(attempt.audioDurationSec) && attempt.audioDurationSec > 0
    ? attempt.audioDurationSec : null;
  if (audioDurationSec !== null) out.audioDurationSec = audioDurationSec;
  return out;
}

/** Build one public, legacy-compatible event per physical terminal attempt. Does not persist. */
function buildModelUsageEvent({ binding, settings = {}, attempt, kind, attachmentSummary, attribution } = {}) {
  if (settings?.usageEnabled === false || !binding || !attempt || !boundedString(binding.model, 256)) return null;
  const attemptId = boundedString(attempt.attemptId);
  if (!attemptId || !TERMINAL_STATUSES.has(attempt.status)) return null;
  const eventKind = boundedString(kind, 64) || boundedString(binding.kind, 64) || 'main';
  const modelSource = publicModelSource({
    providerId: boundedString(binding.providerId, 128),
    providerName: boundedString(binding.provider?.name, 128) || boundedString(binding.providerName, 128),
    modelProfileId: boundedString(binding.modelProfileId, 128),
    modelProfileName: boundedString(binding.modelProfile?.name, 128) || boundedString(binding.modelProfileName, 128),
    model: binding.model, protocol: boundedString(binding.protocol, 64), baseUrl: binding.baseUrl,
    assistantId: boundedString(binding.assistantId, 128),
    assistantName: boundedString(binding.assistant?.name, 128) || boundedString(binding.assistantName, 128),
    bindingRevision: boundedString(binding.bindingRevision, 128),
    providerRevision: positiveInteger(binding.providerRevision), modelRevision: positiveInteger(binding.modelRevision),
    assistantRevision: positiveInteger(binding.assistantRevision),
    runId: boundedString(binding.runId), clientRequestId: boundedString(binding.clientRequestId), kind: 'api',
  });
  const usage = normalizeModelUsage(attempt.usage);
  const defaultCurrency = typeof settings?.usageCurrency === 'string' && settings.usageCurrency.trim()
    ? settings.usageCurrency.trim().slice(0, 4) : '$';
  const matched = resolveVersionedPricing(binding.model, settings?.usagePricing, {
    providerId: binding.providerId, modelProfileId: binding.modelProfileId,
  }, {
    pricingVersion: settings?.usagePricingVersion,
    defaultCurrency,
  });
  const extra = extractAttribution(binding, attempt, attribution);
  const detail = computeDetailedCost(
    extra.audioDurationSec ? { ...usage, audioDurationSec: extra.audioDurationSec } : usage,
    matched,
    {
      protocol: binding.protocol,
      defaultCurrency,
      pricingVersion: settings?.usagePricingVersion,
    },
  );
  const finishReason = boundedString(attempt.finishReason, 128);
  const hasExplicitPricingMeta = Boolean(
    settings?.usagePricingVersion
    || matched?.rule?.ruleId
    || matched?.rule?.version != null
    || matched?.rule?.effectiveFrom
  );
  return {
    type: AGENT_EVENTS.USAGE,
    kind: eventKind,
    model: binding.model,
    ...usage,
    regularInputTokens: detail.regularInputTokens,
    estimated: usage.source === 'estimated',
    cost: detail.cost,
    costEstimated: detail.costEstimated,
    costStatus: detail.costStatus,
    ...(detail.costBreakdown ? { costBreakdown: detail.costBreakdown } : {}),
    ...(detail.missingCostDimensions?.length ? { missingCostDimensions: detail.missingCostDimensions } : {}),
    ...(hasExplicitPricingMeta && detail.pricingVersion ? { pricingVersion: detail.pricingVersion } : {}),
    ...(hasExplicitPricingMeta && detail.pricingRuleId ? { pricingRuleId: detail.pricingRuleId } : {}),
    currency: detail.currency || defaultCurrency,
    contextTokens: usage.inputTokens,
    contextLimit: positiveInteger(binding.capabilities?.contextWindow?.tokens)
      || positiveInteger(binding.request?.contextWindowTokens)
      || positiveInteger(settings?.compactMaxApproxTokens) || 24000,
    attemptId,
    status: attempt.status,
    finishReason: finishReason && /^[A-Za-z0-9_.:-]+$/.test(finishReason) ? finishReason : null,
    providerId: modelSource.providerId,
    modelProfileId: modelSource.modelProfileId,
    assistantId: modelSource.assistantId,
    protocol: modelSource.protocol,
    bindingRevision: modelSource.bindingRevision,
    runId: modelSource.runId,
    clientRequestId: modelSource.clientRequestId,
    sessionId: boundedString(binding.sessionId),
    modelSource,
    ...extra,
    ...(attachmentSummary && typeof attachmentSummary === 'object' ? { attachmentSummary: Object.fromEntries(
      ['count', 'rawBytes', 'selectedBytes', 'selectedChars', 'truncatedCount', 'contextLimit',
        ...['imageCount', 'imageEncodedBytes', 'imageContextReserve'].filter(key => Object.hasOwn(attachmentSummary, key))].map(key => {
        const value = Object.getOwnPropertyDescriptor(attachmentSummary, key)?.value;
        return [key, Number.isSafeInteger(value) && value >= 0 ? value : key === 'contextLimit' ? null : 0];
      })
    ) } : {}),
  };
}

/** Build one schema-v3 tool/web-search usage event. Does not persist. */
function buildToolUsageEvent({
  settings = {},
  kind = 'web_search',
  model = 'web_search',
  toolCallCount = 1,
  unitCost = null,
  unitCostSource = 'estimated',
  currency = null,
  attemptId,
  status = 'completed',
  sessionId = '',
  runId = null,
  attribution = null,
  durationMs = null,
} = {}) {
  if (settings?.usageEnabled === false) return null;
  const safeAttemptId = boundedString(attemptId);
  if (!safeAttemptId || !TERMINAL_STATUSES.has(status)) return null;
  const count = positiveInteger(toolCallCount) || 1;
  const defaultCurrency = boundedString(currency, 4)
    || (typeof settings?.usageCurrency === 'string' && settings.usageCurrency.trim() ? settings.usageCurrency.trim().slice(0, 4) : '$');
  const detail = computeDetailedCost(
    { toolCallCount: count },
    null,
    { kind, unitCost, unitCostSource, defaultCurrency, pricingVersion: settings?.usagePricingVersion },
  );
  const extra = extractAttribution(null, { durationMs }, attribution);
  return {
    type: AGENT_EVENTS.USAGE,
    schemaVersion: 3,
    kind: boundedString(kind, 64) || 'web_search',
    model: boundedString(model, 256) || 'web_search',
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    regularInputTokens: null,
    source: detail.cost === null ? 'unavailable' : (detail.costStatus === COST_STATUSES.EXACT ? 'actual' : 'estimated'),
    estimated: detail.costEstimated,
    cost: detail.cost,
    costEstimated: detail.costEstimated,
    costStatus: detail.costStatus,
    ...(detail.costBreakdown ? { costBreakdown: detail.costBreakdown } : {}),
    ...(detail.missingCostDimensions?.length ? { missingCostDimensions: detail.missingCostDimensions } : {}),
    currency: detail.currency || defaultCurrency,
    attemptId: safeAttemptId,
    status,
    finishReason: null,
    sessionId: boundedString(sessionId, 256) || '',
    ...(boundedString(runId, 160) ? { runId: boundedString(runId, 160) } : {}),
    toolCallCount: count,
    ...extra,
  };
}

module.exports = { buildModelUsageEvent, buildToolUsageEvent };
