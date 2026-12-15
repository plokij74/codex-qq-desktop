'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COST_STATUSES,
  resolveVersionedPricing,
  computeDetailedCost,
  aggregate,
} = require('../src/ai/usage');

test('T1: splits regular, cacheRead, cacheCreation and output accurately with exact status', () => {
  const pricing = {
    ruleId: 'rule_sonnet',
    version: 2,
    currency: '$',
    modelProfileId: 'prof_sonnet',
    inputPerM: 3.0,
    cachedInputPerM: 0.3,
    cacheCreationInputPerM: 3.75,
    outputPerM: 15.0,
  };
  const usage = {
    source: 'actual',
    inputTokens: 12000,
    cachedInputTokens: 8000,
    cacheCreationInputTokens: 2000,
    outputTokens: 1500,
  };
  const detail = computeDetailedCost(usage, pricing, { pricingVersion: 'v2026.12.15' });
  assert.equal(detail.regularInputTokens, 2000);
  assert.equal(detail.costStatus, COST_STATUSES.EXACT);
  assert.equal(detail.costEstimated, false);
  assert.equal(detail.pricingVersion, 'v2026.12.15');
  assert.equal(detail.pricingRuleId, 'rule_sonnet');
  assert.equal(detail.currency, '$');
  // 2000*3 + 8000*0.3 + 2000*3.75 + 1500*15 = 6000 + 2400 + 7500 + 22500 = 38400 / 1e6 = 0.0384
  assert.ok(Math.abs(detail.cost - 0.0384) < 1e-12);
  assert.ok(Math.abs(detail.costBreakdown.regularInput - 0.006) < 1e-12);
  assert.ok(Math.abs(detail.costBreakdown.cacheRead - 0.0024) < 1e-12);
  assert.ok(Math.abs(detail.costBreakdown.cacheCreation - 0.0075) < 1e-12);
  assert.ok(Math.abs(detail.costBreakdown.output - 0.0225) < 1e-12);
});

test('T1: multimodal image without image tokens or per-unit price is labeled incomplete', () => {
  const pricing = { inputPerM: 2, outputPerM: 6, cachedInputPerM: 0.5, cacheCreationInputPerM: 2.5 };
  const usage = {
    source: 'actual',
    inputTokens: 1000,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 200,
    imageCount: 2,
    imageUsageSource: 'unavailable',
  };
  const detail = computeDetailedCost(usage, pricing);
  assert.equal(detail.costStatus, COST_STATUSES.INCOMPLETE);
  assert.deepEqual(detail.missingCostDimensions, ['image']);
  assert.ok(detail.cost > 0);

  const withUnitPrice = computeDetailedCost(usage, { ...pricing, imagePerUnit: 0.01 });
  assert.equal(withUnitPrice.costStatus, COST_STATUSES.EXACT);
  assert.deepEqual(withUnitPrice.missingCostDimensions, []);
  assert.ok(Math.abs(withUnitPrice.costBreakdown.image - 0.02) < 1e-12);
});

test('T1: unavailable usage or missing pricing stays unknown with null cost', () => {
  const detailNoPrice = computeDetailedCost(
    { source: 'actual', inputTokens: 100, outputTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 0 },
    null,
  );
  assert.equal(detailNoPrice.cost, null);
  assert.equal(detailNoPrice.costStatus, COST_STATUSES.UNKNOWN);

  const detailUnavailable = computeDetailedCost(
    { source: 'unavailable', inputTokens: null, outputTokens: null },
    { inputPerM: 2, outputPerM: 6 },
  );
  assert.equal(detailUnavailable.cost, null);
  assert.equal(detailUnavailable.costStatus, COST_STATUSES.UNKNOWN);
});

test('T1: web_search tool-only per-query pricing works and marks estimated vs actual', () => {
  const est = computeDetailedCost(
    { toolCallCount: 3 },
    { webSearchPerQuery: 0.005, currency: '$' },
    { kind: 'web_search' },
  );
  assert.equal(est.costStatus, COST_STATUSES.ESTIMATED);
  assert.ok(Math.abs(est.cost - 0.015) < 1e-12);
  assert.ok(Math.abs(est.costBreakdown.tool - 0.015) < 1e-12);

  const unknown = computeDetailedCost({ toolCallCount: 1 }, null, { kind: 'web_search' });
  assert.equal(unknown.cost, null);
  assert.equal(unknown.costStatus, COST_STATUSES.UNKNOWN);
});

test('T1: resolveVersionedPricing respects scope priority, effectiveFrom and rule version', () => {
  const rules = [
    { ruleId: 'r_old', modelProfileId: 'prof_1', inputPerM: 10, outputPerM: 20, effectiveFrom: '2026-01-01T00:00:00Z', version: 1 },
    { ruleId: 'r_new', modelProfileId: 'prof_1', inputPerM: 5, outputPerM: 10, effectiveFrom: '2026-06-01T00:00:00Z', version: 2, currency: '¥' },
    { ruleId: 'r_future', modelProfileId: 'prof_1', inputPerM: 1, outputPerM: 2, effectiveFrom: '2099-01-01T00:00:00Z', version: 3 },
  ];
  const matched = resolveVersionedPricing('claude-4', rules, { providerId: 'prov_a', modelProfileId: 'prof_1' }, {
    effectiveAt: Date.parse('2026-12-15T00:00:00Z'),
    pricingVersion: 'v2026.12',
  });
  assert.equal(matched.ruleId, 'r_new');
  assert.equal(matched.currency, '¥');
  assert.equal(matched.pricingVersion, 'v2026.12');
});

test('T1: aggregate supports project/task/subagent/workflow/provider, byCurrency, cacheStats and retryStats', () => {
  const records = [
    {
      ts: 1000, session: 's1', projectId: 'p1', taskId: 't1', subagentId: 'sa1', workflowRunRef: 'wf1',
      providerId: 'prov1', model: 'm1', kind: 'main', source: 'actual', attemptId: 'a1', status: 'completed',
      in: 1000, cached: 600, cacheCreationInputTokens: 100, regularInputTokens: 300, out: 200,
      cost: 0.05, costStatus: 'exact', cur: '$',
    },
    {
      ts: 2000, session: 's1', projectId: 'p1', taskId: 't1', subagentId: 'sa1', workflowRunRef: 'wf1',
      providerId: 'prov1', model: 'm1', kind: 'main', source: 'actual', attemptId: 'a2',
      retryOfAttemptId: 'a1', attemptIndex: 2, status: 'failed',
      in: 500, cached: 0, cacheCreationInputTokens: 0, regularInputTokens: 500, out: 50,
      cost: 0.2, costStatus: 'estimated', cur: '¥',
    },
    // Duplicate attemptId must be ignored
    {
      ts: 2500, session: 's1', projectId: 'p1', taskId: 't1', providerId: 'prov1', model: 'm1', kind: 'main',
      source: 'actual', attemptId: 'a2', in: 500, out: 50, cost: 0.2, cur: '¥',
    },
  ];
  for (const dim of ['project', 'task', 'subagent', 'workflow', 'provider']) {
    const res = aggregate(records, { groupBy: dim });
    assert.equal(res.groups.length, 1, dim);
    assert.equal(res.groups[0].count, 2, dim);
    assert.equal(res.byCurrency['$'].exactCost, 0.05);
    assert.equal(res.byCurrency['¥'].estimatedCost, 0.2);
    assert.equal(res.cacheStats.cachedInputTokens, 600);
    assert.equal(res.cacheStats.totalMeasuredInputTokens, 1500);
    assert.ok(Math.abs(res.cacheStats.hitRate - 0.4) < 1e-12);
    assert.equal(res.retryStats.retryAttempts, 1);
    assert.equal(res.retryStats.failedAttempts, 1);
    assert.equal(res.retryStats.retryTokens, 550);
  }
});
