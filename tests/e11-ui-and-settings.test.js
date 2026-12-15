'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clampUsageSettings } = require('../src/ai/settings');
const E11Ui = require('../src/renderer/e11-usage-budget-ui');

test('T6/T7: clampUsageSettings preserves legacy rows and normalizes E11 versioned pricing & budget defaults', () => {
  const s = clampUsageSettings({
    usagePricing: [
      { modelPrefix: 'gpt-4o-mini', inputPerM: 0.15, outputPerM: 0.6 },
      {
        modelPrefix: 'claude-3-5',
        inputPerM: 3,
        outputPerM: 15,
        cacheReadPerM: 0.3,
        imagePerUnit: 0.01,
        pricingVersion: 'v2',
        ruleId: 'anthropic-2026',
        currency: '$',
        effectiveFrom: '2026-01-01T00:00:00Z',
      },
    ],
    usageBudgetDefaults: {
      maxTokens: 100000.9,
      maxCost: 2.5,
      maxSteps: 12,
      maxToolCalls: 30,
      maxDurationMs: 120000,
      maxConcurrentSubagents: 2,
      warnRatio: 0.8,
      onExceed: 'pause_confirm',
    },
    subagentBudgetDefaults: { maxTokens: -5, onExceed: 'invalid', maxSteps: 6 },
  });

  // Legacy row must not gain extra E11 keys
  assert.deepEqual(s.usagePricing[0], { modelPrefix: 'gpt-4o-mini', inputPerM: 0.15, outputPerM: 0.6 });
  assert.equal(s.usagePricing[1].pricingVersion, 'v2');
  assert.equal(s.usagePricing[1].ruleId, 'anthropic-2026');
  assert.equal(s.usagePricing[1].cacheReadPerM, 0.3);
  assert.equal(s.usagePricing[1].imagePerUnit, 0.01);
  assert.equal(s.usageBudgetDefaults.maxTokens, 100000);
  assert.equal(s.usageBudgetDefaults.onExceed, 'pause_confirm');
  assert.deepEqual(s.subagentBudgetDefaults, { maxSteps: 6 });
});

test('T7: E11UsageBudgetUi formats banners/diagnostics and reacts to live budget:event', async () => {
  const banner = E11Ui.formatBudgetBanner({
    budgetId: 'b1',
    scope: 'task',
    scopeId: 'task-1',
    status: 'paused',
    consumed: { tokens: 900, cost: 0.5, currency: '$', steps: 3, toolCalls: 2, durationMs: 5000 },
    limits: { maxTokens: 1000, maxCost: 1, maxSteps: 5 },
  });
  assert.ok(banner.includes('task:task-1'));
  assert.ok(banner.includes('paused'));
  assert.ok(banner.includes('tokens 900/1,000'));

  const summary = E11Ui.formatDiagnosticsSummary({
    recordCount: 12,
    cacheEfficiency: { hitRate: 0.45 },
    retryAnalysis: { retryAttempts: 2, retryRate: 0.1667 },
    healthFlags: [{ code: 'missing_pricing_models' }],
  });
  assert.ok(summary.includes('12'));
  assert.ok(summary.includes('45.0%'));
  assert.ok(summary.includes('告警 1 项'));

  let listener = null;
  const ui = E11Ui.create({
    document: null,
    api: {
      usageSummary: async () => ({ ok: true, currency: '$', groups: [{ key: 'gpt-4o', inputTokens: 100, outputTokens: 50, cost: 0.01 }] }),
      usageDiagnostics: async () => ({ ok: true, report: { recordCount: 1, cacheEfficiency: { hitRate: 0.5 }, retryAnalysis: { retryAttempts: 0, retryRate: 0 }, healthFlags: [] } }),
      budgetList: async () => ({ ok: true, budgets: [] }),
      onBudgetEvent: (cb) => { listener = cb; return () => { listener = null; }; },
    },
  });

  ui.mount(null);
  await ui.refresh();
  assert.equal(ui.getState().lastReport.recordCount, 1);
  assert.ok(typeof listener === 'function');
  listener({ type: 'budget:paused', snapshot: { budgetId: 'b-live', scope: 'run', scopeId: 'r1', status: 'paused', consumed: {}, limits: {} } });
  assert.equal(ui.getState().budgets.length, 1);
  assert.equal(ui.getState().budgets[0].budgetId, 'b-live');
  ui.destroy();
  assert.equal(listener, null);
});
