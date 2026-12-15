'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  usageFilePath,
  appendRecord,
  readRecords,
  queryRecords,
  pruneRecords,
  clearRecords,
} = require('../src/ai/usage-store');
const { buildModelUsageEvent, buildToolUsageEvent } = require('../src/ai/model-usage');
const { createModelRegistry, resolveModelBinding } = require('../src/ai/model-profiles');

function makeTempLedger(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e11-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return usageFilePath(root);
}

function makeBinding() {
  const registry = createModelRegistry({
    baseUrl: 'https://synthetic.example/v1',
    model: 'synthetic-model-v3',
    secretRef: 'secret_should_never_leak',
    apiKeyConfigured: true,
  });
  return resolveModelBinding({
    registry,
    senderId: 1,
    sessionId: 'sess-e11',
    runId: 'run-e11',
    clientRequestId: 'req-e11',
    kind: 'chat',
  });
}

test('T2: v1/v2/v3 mixed ledger round-trip preserves attribution, retry chain, pricing version and costBreakdown', (t) => {
  const file = makeTempLedger(t);
  const v1 = { ts: 100, session: 's-old', model: 'legacy-m', kind: 'main', in: 10, out: 5, cached: 0, est: false, cost: 0.001, cur: '$' };
  assert.equal(appendRecord(file, v1), true);

  const event = buildModelUsageEvent({
    binding: makeBinding(),
    settings: {
      usageEnabled: true,
      usageCurrency: '$',
      usagePricingVersion: 'v2026.12.15',
      usagePricing: [{
        ruleId: 'r_synth',
        modelPrefix: 'synthetic-model',
        inputPerM: 2,
        cachedInputPerM: 0.2,
        cacheCreationInputPerM: 2.5,
        outputPerM: 8,
      }],
    },
    attempt: {
      attemptId: 'att-v3-2',
      status: 'completed',
      finishReason: 'stop',
      retryOfAttemptId: 'att-v3-1',
      parentAttemptId: 'att-parent',
      attemptIndex: 2,
      fallbackFrom: 'prof_primary',
      durationMs: 420,
      usage: { inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 100, outputTokens: 200, source: 'actual' },
    },
    attribution: {
      projectId: 'proj_alpha',
      projectKey: 'alpha',
      taskId: 'task_99',
      subagentId: 'sub_research',
      workflowRunRef: 'wf_run_7',
    },
  });

  assert.equal(event.costStatus, 'exact');
  assert.equal(event.regularInputTokens, 300);
  assert.equal(event.pricingVersion, 'v2026.12.15');
  assert.equal(event.pricingRuleId, 'r_synth');
  assert.equal(event.projectId, 'proj_alpha');
  assert.equal(event.retryOfAttemptId, 'att-v3-1');

  assert.equal(appendRecord(file, { ts: 200, ...event }), true);
  // Deduplicate same attemptId via O(1) index
  assert.equal(appendRecord(file, { ts: 201, ...event }), false);

  const toolEvent = buildToolUsageEvent({
    settings: { usageEnabled: true, usageCurrency: '$' },
    kind: 'web_search',
    model: 'tavily',
    toolCallCount: 2,
    unitCost: 0.005,
    attemptId: 'att-tool-1',
    sessionId: 'sess-e11',
    attribution: { projectId: 'proj_alpha', taskId: 'task_99' },
    durationMs: 180,
  });
  assert.equal(appendRecord(file, { ts: 300, ...toolEvent }), true);

  const { records, skipped } = readRecords(file);
  assert.equal(skipped, 0);
  assert.equal(records.length, 3);
  assert.deepEqual(records[0], v1);
  assert.equal(records[1].schemaVersion, 3);
  assert.equal(records[1].projectId, 'proj_alpha');
  assert.equal(records[1].taskId, 'task_99');
  assert.equal(records[1].subagentId, 'sub_research');
  assert.equal(records[1].workflowRunRef, 'wf_run_7');
  assert.equal(records[1].retryOfAttemptId, 'att-v3-1');
  assert.equal(records[1].attemptIndex, 2);
  assert.equal(records[1].fallbackFrom, 'prof_primary');
  assert.equal(records[1].pricingVersion, 'v2026.12.15');
  assert.equal(records[1].costStatus, 'exact');
  assert.equal(records[1].regularInputTokens, 300);
  assert.ok(records[1].costBreakdown && records[1].costBreakdown.output > 0);
  assert.equal(records[2].schemaVersion, 3);
  assert.equal(records[2].kind, 'web_search');
  assert.equal(records[2].toolCallCount, 2);
  assert.ok(Math.abs(records[2].cost - 0.01) < 1e-12);

  // queryRecords filters
  const byProject = queryRecords(file, { projectId: 'proj_alpha' });
  assert.equal(byProject.total, 2);
  const byKind = queryRecords(file, { kind: 'web_search' });
  assert.equal(byKind.total, 1);
  const byWindow = queryRecords(file, { fromTs: 150, toTs: 250 });
  assert.equal(byWindow.total, 1);
  assert.equal(byWindow.records[0].attemptId, 'att-v3-2');
});

test('T2: failed append does not pollute attemptId index and clear/prune resets it', (t) => {
  const file = makeTempLedger(t);
  const row = {
    schemaVersion: 3, ts: 500, session: 's', model: 'm', kind: 'main',
    in: 10, out: 5, cached: 0, cacheCreationInputTokens: 0, source: 'actual',
    cost: 0.001, cur: '$', attemptId: 'att-retry-io', status: 'completed',
    projectId: 'p1',
  };
  const origAppend = fs.appendFileSync;
  fs.appendFileSync = () => { throw new Error('disk full'); };
  try {
    assert.throws(() => appendRecord(file, row), /disk full/);
  } finally {
    fs.appendFileSync = origAppend;
  }
  assert.equal(appendRecord(file, row), true);
  assert.equal(appendRecord(file, row), false);

  pruneRecords(file, 1);
  assert.equal(appendRecord(file, row), false);
  clearRecords(file);
  assert.equal(appendRecord(file, row), true);
});
