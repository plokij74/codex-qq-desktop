'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeCacheEfficiency,
  analyzeRetries,
  buildDiagnosticReport,
  exportEvidenceBundle,
} = require('../src/ai/usage-diagnostics');

const SAMPLE_RECORDS = [
  {
    ts: 1700000001000,
    attemptId: 'att-1',
    sessionId: 's1',
    projectId: 'proj-a',
    projectKey: 'C:\\Users\\alice\\repos\\secret-app',
    model: 'claude-3-5-sonnet',
    kind: 'main',
    status: 'failed',
    inputTokens: 10000,
    regularInputTokens: 9000,
    cachedInputTokens: 1000,
    cacheCreationInputTokens: 2000,
    outputTokens: 100,
    cost: 0.05,
    currency: '$',
    costStatus: 'exact',
    attemptIndex: 1,
    // Adversarial fields that must NEVER appear in exported bundle:
    messages: [{ role: 'user', content: 'super secret prompt' }],
    apiKey: 'sk-1234567890abcdefghijklmnop',
    headers: { Authorization: 'Bearer sk-9876543210abcdefghijklmnop' },
  },
  {
    ts: 1700000002000,
    attemptId: 'att-2',
    parentAttemptId: 'att-1',
    retryOfAttemptId: 'att-1',
    attemptIndex: 2,
    fallbackFrom: 'claude-3-5-sonnet',
    sessionId: 's1',
    projectId: 'proj-a',
    model: 'gpt-4o',
    kind: 'main',
    status: 'completed',
    inputTokens: 10000,
    regularInputTokens: 9000,
    cachedInputTokens: 1000,
    outputTokens: 500,
    cost: 0.03,
    currency: '$',
    costStatus: 'exact',
  },
  {
    ts: 1700000003000,
    attemptId: 'att-3',
    sessionId: 's1',
    projectId: 'proj-a',
    model: 'mystery-model',
    kind: 'main',
    status: 'completed',
    inputTokens: 1000,
    outputTokens: 200,
    cost: null,
    currency: '$',
    costStatus: 'unknown',
  },
];

test('T5: cache efficiency and retry analytics compute hit rate, wasted cost, and chains', () => {
  const cache = analyzeCacheEfficiency(SAMPLE_RECORDS);
  assert.equal(cache.totalInputTokens, 21000);
  assert.equal(cache.cachedInputTokens, 2000);
  assert.ok(cache.hitRate < 0.2);
  assert.ok(cache.diagnosis.some((d) => d.code === 'low_cache_hit_rate'));

  const retries = analyzeRetries(SAMPLE_RECORDS);
  assert.equal(retries.totalAttempts, 3);
  assert.equal(retries.retryAttempts, 1);
  assert.equal(retries.fallbackCount, 1);
  assert.equal(retries.failedAttempts, 1);
  assert.equal(retries.wastedTokens, 10100);
  assert.equal(retries.wastedCostByCurrency.$, 0.05);
  assert.equal(retries.chains.length, 1);
  assert.equal(retries.chains[0].rootAttemptId, 'att-1');
});

test('T5: diagnostic report and JSON/CSV evidence export redact secrets, prompts, and home paths', () => {
  const report = buildDiagnosticReport({ records: SAMPLE_RECORDS, includeRecords: true });
  assert.equal(report.redacted, true);
  assert.ok(report.healthFlags.some((f) => f.code === 'missing_pricing_models'));

  const jsonBundle = exportEvidenceBundle({ records: SAMPLE_RECORDS, format: 'json' });
  assert.equal(jsonBundle.ok, true);
  assert.equal(jsonBundle.redacted, true);
  assert.ok(!jsonBundle.content.includes('sk-1234567890'));
  assert.ok(!jsonBundle.content.includes('sk-9876543210'));
  assert.ok(!jsonBundle.content.includes('super secret prompt'));
  assert.ok(!jsonBundle.content.includes('C:\\\\Users\\\\alice'));
  assert.ok(jsonBundle.content.includes('<HOME>'));

  const csvBundle = exportEvidenceBundle({
    records: [...SAMPLE_RECORDS, { attemptId: '=CMD()', model: 'gpt-4o', inputTokens: 1, outputTokens: 1 }],
    format: 'csv',
  });
  assert.equal(csvBundle.ok, true);
  assert.ok(csvBundle.content.startsWith('ts,attemptId,'));
  assert.ok(csvBundle.content.includes("'=CMD()"));
  assert.ok(!csvBundle.content.includes('sk-1234567890'));
});
