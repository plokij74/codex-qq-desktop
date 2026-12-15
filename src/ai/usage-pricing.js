'use strict';

const LEGACY_PROVIDER_ID = 'provider_legacy_openai';
const DEFAULT_PRICING_VERSION = 'v1';

const COST_STATUSES = Object.freeze({
  EXACT: 'exact',
  ESTIMATED: 'estimated',
  INCOMPLETE: 'incomplete',
  UNKNOWN: 'unknown',
});

const SCOPE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RULE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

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

function validScopeId(value) {
  return typeof value === 'string' && SCOPE_ID_RE.test(value);
}

function validCurrency(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 4 && !/[\u0000\r\n]/.test(value);
}

function parseEffectiveTs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function resolveVersionedPricing(model, pricingList, scope = null, options = {}) {
  const modelName = String(model || '');
  const list = Array.isArray(pricingList)
    ? pricingList
    : (pricingList && typeof pricingList === 'object' && Array.isArray(pricingList.rules) ? pricingList.rules : null);
  if (!modelName || !list) return null;

  const scoped = Boolean(scope && typeof scope === 'object');
  const effectiveAt = Number.isFinite(options.effectiveAt) ? options.effectiveAt : Date.now();
  const listVersion = typeof options.pricingVersion === 'string' && options.pricingVersion.trim()
    ? options.pricingVersion.trim().slice(0, 64)
    : (pricingList && typeof pricingList === 'object' && typeof pricingList.pricingVersion === 'string' && pricingList.pricingVersion.trim()
      ? pricingList.pricingVersion.trim().slice(0, 64)
      : DEFAULT_PRICING_VERSION);

  let best = null;
  let bestIndex = -1;
  let bestRank = -1;
  let bestPrefixLength = -1;
  let bestEffectiveTs = -1;
  let bestRuleVersion = -1;

  for (let i = 0; i < list.length; i += 1) {
    const row = list[i];
    if (!row || typeof row !== 'object') continue;
    if ((row.providerId != null && row.providerId !== '' && !validScopeId(row.providerId))
      || (row.modelProfileId != null && row.modelProfileId !== '' && !validScopeId(row.modelProfileId))) continue;

    const providerId = row.providerId || null;
    const profileId = row.modelProfileId || null;
    if (!scoped && (providerId || profileId)) continue;

    const effectiveTs = parseEffectiveTs(row.effectiveFrom);
    if (effectiveTs !== null && effectiveTs > effectiveAt) continue;

    const prefix = String(row.modelPrefix ?? '');
    let rank;
    if (profileId) {
      if (profileId !== scope?.modelProfileId || (providerId && providerId !== scope?.providerId)) continue;
      rank = 2;
    } else {
      if (!prefix || !modelName.startsWith(prefix)) continue;
      if (providerId) {
        if (providerId !== scope?.providerId) continue;
        rank = 1;
      } else {
        if (scoped && scope.providerId !== LEGACY_PROVIDER_ID) continue;
        rank = 0;
      }
    }

    const ruleVersion = Number.isSafeInteger(Number(row.version)) && Number(row.version) >= 0 ? Number(row.version) : 1;
    const effCompare = effectiveTs ?? 0;
    const prefixLen = rank === 2 ? 0 : prefix.length;

    const isBetter = rank > bestRank
      || (rank === bestRank && prefixLen > bestPrefixLength)
      || (rank === bestRank && prefixLen === bestPrefixLength && effCompare > bestEffectiveTs)
      || (rank === bestRank && prefixLen === bestPrefixLength && effCompare === bestEffectiveTs && ruleVersion > bestRuleVersion);

    if (isBetter) {
      best = row;
      bestIndex = i;
      bestRank = rank;
      bestPrefixLength = prefixLen;
      bestEffectiveTs = effCompare;
      bestRuleVersion = ruleVersion;
    }
  }

  if (!best) return null;
  const ruleId = typeof best.ruleId === 'string' && RULE_ID_RE.test(best.ruleId)
    ? best.ruleId
    : `rule_${bestIndex}`;
  const currency = validCurrency(best.currency)
    ? best.currency.trim()
    : (validCurrency(options.defaultCurrency) ? options.defaultCurrency.trim() : '$');
  return {
    rule: best,
    ruleId,
    pricingVersion: listVersion,
    ruleVersion: bestRuleVersion,
    currency,
  };
}

function emptyBreakdown() {
  return { regularInput: 0, cacheRead: 0, cacheCreation: 0, output: 0, image: 0, audio: 0, tool: 0 };
}

function roundMoney(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 1e12) / 1e12;
}

/**
 * Compute detailed cost, breakdown, regular input tokens, and honest 4-state costStatus.
 * Preserves E4/E6 invariants: never guesses unknown cache creation rates or image token counts.
 */
function computeDetailedCost(usage, pricingInput, options = {}) {
  const defaultCurrency = validCurrency(options.defaultCurrency) ? options.defaultCurrency.trim() : '$';
  const resolved = pricingInput && typeof pricingInput === 'object' && Object.hasOwn(pricingInput, 'rule')
    ? pricingInput
    : (pricingInput ? {
      rule: pricingInput,
      ruleId: typeof pricingInput.ruleId === 'string' && RULE_ID_RE.test(pricingInput.ruleId) ? pricingInput.ruleId : null,
      pricingVersion: typeof options.pricingVersion === 'string' && options.pricingVersion.trim()
        ? options.pricingVersion.trim().slice(0, 64)
        : DEFAULT_PRICING_VERSION,
      currency: validCurrency(pricingInput.currency) ? pricingInput.currency.trim() : defaultCurrency,
    } : null);

  const pricing = resolved?.rule || null;
  const currency = resolved?.currency || defaultCurrency;
  const pricingVersion = resolved?.pricingVersion || (typeof options.pricingVersion === 'string' ? options.pricingVersion : null);
  const pricingRuleId = resolved?.ruleId || null;

  const baseUnknown = (missing = [], regularInputTokens = null) => ({
    cost: null,
    costStatus: COST_STATUSES.UNKNOWN,
    costEstimated: false,
    costBreakdown: null,
    missingCostDimensions: missing,
    regularInputTokens,
    pricingVersion,
    pricingRuleId,
    currency,
  });

  if (!usage || typeof usage !== 'object') return baseUnknown(['usage']);

  // Tool-only / web_search per-call pricing path
  const toolCallCount = nullableTokens(usage.toolCallCount ?? options.toolCallCount) ?? 0;
  const isToolOnly = options.kind === 'web_search' || (toolCallCount > 0 && usage.inputTokens == null && usage.outputTokens == null);
  if (isToolOnly) {
    const unitRate = nullableNumber(options.unitCost) ?? nullableNumber(pricing?.webSearchPerQuery);
    if (unitRate === null || toolCallCount <= 0) {
      return baseUnknown(['tool']);
    }
    const toolCost = roundMoney(toolCallCount * unitRate);
    if (toolCost === null) return baseUnknown(['tool']);
    const breakdown = emptyBreakdown();
    breakdown.tool = toolCost;
    const exact = options.unitCostSource === 'actual';
    return {
      cost: toolCost,
      costStatus: exact ? COST_STATUSES.EXACT : COST_STATUSES.ESTIMATED,
      costEstimated: !exact,
      costBreakdown: breakdown,
      missingCostDimensions: [],
      regularInputTokens: null,
      pricingVersion,
      pricingRuleId,
      currency,
    };
  }

  // Legacy callers without `source` retain original simple semantics
  if (!Object.hasOwn(usage, 'source')) {
    if (!pricing) return baseUnknown(['pricing']);
    const inputRate = nullableNumber(pricing.inputPerM) ?? 0;
    const outputRate = nullableNumber(pricing.outputPerM) ?? 0;
    const inTok = Number(usage.inputTokens) || 0;
    const outTok = Number(usage.outputTokens) || 0;
    const breakdown = emptyBreakdown();
    breakdown.regularInput = roundMoney((inTok / 1e6) * inputRate) ?? 0;
    breakdown.output = roundMoney((outTok / 1e6) * outputRate) ?? 0;
    const cost = roundMoney(breakdown.regularInput + breakdown.output);
    const est = usage.estimated === true;
    return {
      cost,
      costStatus: cost === null ? COST_STATUSES.UNKNOWN : (est ? COST_STATUSES.ESTIMATED : COST_STATUSES.EXACT),
      costEstimated: est && cost !== null,
      costBreakdown: cost === null ? null : breakdown,
      missingCostDimensions: [],
      regularInputTokens: null,
      pricingVersion,
      pricingRuleId,
      currency,
    };
  }

  const source = usage.source;
  const input = nullableTokens(usage.inputTokens);
  const output = nullableTokens(usage.outputTokens);
  const cached = nullableTokens(usage.cachedInputTokens);
  const creation = nullableTokens(usage.cacheCreationInputTokens);

  const validCacheSum = input !== null
    && !(cached !== null && cached > input)
    && !(creation !== null && creation > input)
    && !(cached !== null && creation !== null && cached + creation > input);
  const regularInputTokens = validCacheSum && cached !== null && creation !== null
    ? input - cached - creation
    : null;

  if (!pricing) return baseUnknown(['pricing'], regularInputTokens);

  const inputRate = nullableNumber(pricing.inputPerM);
  const outputRate = nullableNumber(pricing.outputPerM);
  if (source === 'unavailable' || input === null || output === null || inputRate === null || outputRate === null) {
    const missing = [];
    if (source === 'unavailable') missing.push('usage');
    if (input === null) missing.push('input');
    if (output === null) missing.push('output');
    if (inputRate === null || outputRate === null) missing.push('pricing');
    return baseUnknown(missing, regularInputTokens);
  }

  if (!validCacheSum) return baseUnknown(['cacheBounds'], null);

  const cachedRate = nullableNumber(pricing.cachedInputPerM);
  const creationRate = nullableNumber(pricing.cacheCreationInputPerM);

  if (creation > 0 && creationRate === null) return baseUnknown(['cacheCreationInput'], regularInputTokens);
  if (creation === null && input > 0 && (options.protocol === 'anthropic-messages'
    || (Object.hasOwn(pricing, 'cacheCreationInputPerM') && creationRate !== inputRate))) {
    return baseUnknown(['cacheCreationInput'], regularInputTokens);
  }
  if (cached === null && input > 0 && Object.hasOwn(pricing, 'cachedInputPerM') && cachedRate !== inputRate) {
    return baseUnknown(['cachedInput'], regularInputTokens);
  }
  if (cached > 0 && Object.hasOwn(pricing, 'cachedInputPerM') && cachedRate === null) {
    return baseUnknown(['cachedInput'], regularInputTokens);
  }

  const readCount = cached || 0;
  const creationCount = creation || 0;
  const regularCount = input - readCount - creationCount;

  const breakdown = emptyBreakdown();
  breakdown.regularInput = (regularCount * inputRate) / 1e6;
  breakdown.cacheRead = (readCount * (cachedRate ?? inputRate)) / 1e6;
  breakdown.cacheCreation = (creationCount * (creationRate ?? inputRate)) / 1e6;
  breakdown.output = (output * outputRate) / 1e6;

  const missingDimensions = [];

  // Image modality
  const imageCount = nullableTokens(usage.imageCount) ?? 0;
  if (imageCount > 0) {
    const imagePerUnit = nullableNumber(pricing.imagePerUnit);
    const imageInputPerM = nullableNumber(pricing.imageInputPerM);
    const imageInputTokens = usage.imageUsageSource === 'actual' ? nullableTokens(usage.imageInputTokens) : null;
    if (imagePerUnit !== null) {
      breakdown.image = imageCount * imagePerUnit;
    } else if (imageInputTokens !== null && imageInputPerM !== null) {
      breakdown.image = (imageInputTokens * imageInputPerM) / 1e6;
    } else if (usage.imageUsageSource !== 'actual') {
      // Provider did not separate image tokens and no per-image unit rate is configured
      missingDimensions.push('image');
    }
  }

  // Audio modality (E7 forward-compatible)
  const audioDurationSec = nullableNumber(usage.audioDurationSec) ?? 0;
  if (audioDurationSec > 0) {
    const audioPerMin = nullableNumber(pricing.audioPerMin);
    if (audioPerMin !== null) {
      breakdown.audio = (audioDurationSec / 60) * audioPerMin;
    } else {
      missingDimensions.push('audio');
    }
  }

  // Tool surcharge if combined
  if (toolCallCount > 0) {
    const webRate = nullableNumber(pricing.webSearchPerQuery);
    if (webRate !== null) {
      breakdown.tool = toolCallCount * webRate;
    } else {
      missingDimensions.push('tool');
    }
  }

  const total = breakdown.regularInput + breakdown.cacheRead + breakdown.cacheCreation
    + breakdown.output + breakdown.image + breakdown.audio + breakdown.tool;
  if (!Number.isFinite(total) || total < 0) return baseUnknown(['overflow'], regularInputTokens);

  const isEstimated = source === 'estimated'
    || cached === null
    || creation === null
    || (cached > 0 && cachedRate === null);

  let costStatus = COST_STATUSES.EXACT;
  if (missingDimensions.length > 0) costStatus = COST_STATUSES.INCOMPLETE;
  else if (isEstimated) costStatus = COST_STATUSES.ESTIMATED;

  const roundedBreakdown = {
    regularInput: roundMoney(breakdown.regularInput) ?? 0,
    cacheRead: roundMoney(breakdown.cacheRead) ?? 0,
    cacheCreation: roundMoney(breakdown.cacheCreation) ?? 0,
    output: roundMoney(breakdown.output) ?? 0,
    image: roundMoney(breakdown.image) ?? 0,
    audio: roundMoney(breakdown.audio) ?? 0,
    tool: roundMoney(breakdown.tool) ?? 0,
  };

  return {
    cost: total,
    costStatus,
    costEstimated: costStatus === COST_STATUSES.ESTIMATED || costStatus === COST_STATUSES.INCOMPLETE,
    costBreakdown: roundedBreakdown,
    missingCostDimensions: missingDimensions,
    regularInputTokens,
    pricingVersion,
    pricingRuleId,
    currency,
  };
}

module.exports = {
  COST_STATUSES,
  DEFAULT_PRICING_VERSION,
  resolveVersionedPricing,
  computeDetailedCost,
};
