'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BudgetError,
  createRunBudget,
  createBudgetRegistry,
} = require('../src/ai/run-budget');
const {
  createModelOperationBudget,
  checkModelOperationBudget,
} = require('../src/ai/model-operation-budget');

test('T3: 5-dimensional budget warns at warnRatio, pauses on pause_confirm, and resumes after grantOverride', async () => {
  const events = [];
  let fakeNow = 1000;
  const budget = createRunBudget({
    scope: 'run',
    scopeId: 'run-1',
    now: () => fakeNow,
    onEvent: (e) => events.push(e),
    limits: {
      maxTokens: 1000,
      maxCost: 1.0,
      maxSteps: 5,
      maxToolCalls: 4,
      maxDurationMs: 10000,
      warnRatio: 0.8,
      onExceed: 'pause_confirm',
    },
  });

  // 800 tokens hits 0.8 warnRatio -> emits budget:warn once
  budget.recordAttemptUsage({ attemptId: 'a1', inputTokens: 600, outputTokens: 200, cost: 0.5, currency: '$' });
  // Duplicate attemptId must not double-count
  assert.equal(budget.recordAttemptUsage({ attemptId: 'a1', inputTokens: 600, outputTokens: 200, cost: 0.5, currency: '$' }), false);
  assert.equal(budget.getSnapshot().consumed.tokens, 800);
  assert.equal(events.filter((e) => e.type === 'budget:warn').length, 1);

  // Next preflight projecting 300 tokens exceeds maxTokens=1000 -> pauses
  assert.throws(
    () => budget.checkPreflight({ estimatedTokens: 300 }),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_PAUSED',
  );
  assert.equal(budget.getSnapshot().status, 'paused');

  // Async waiter resumes cleanly when user grants override
  const waitPromise = budget.checkPreflightOrWait({ estimatedTokens: 300 });
  const snap = budget.grantOverride({ addTokens: 1000, reason: 'allow extra step' });
  assert.equal(snap.status, 'resumed');
  assert.equal(snap.limits.maxTokens, 2000);
  assert.equal(snap.overrides.length, 1);
  const res = await waitPromise;
  assert.equal(res.ok, true);

  // Duration limit check
  fakeNow = 12000;
  assert.throws(
    () => budget.checkPreflight(),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_PAUSED',
  );
});

test('T3: hard_stop throws BUDGET_EXCEEDED and blocks subsequent overrides', () => {
  const budget = createRunBudget({
    scope: 'task',
    scopeId: 'task-hard',
    limits: { maxSteps: 2, onExceed: 'hard_stop' },
  });
  budget.recordStep(2);
  assert.throws(
    () => budget.checkPreflight({ stepDelta: 1 }),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED',
  );
  assert.equal(budget.getSnapshot().status, 'stopped');
  assert.throws(
    () => budget.grantOverride({ addSteps: 5 }),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_STOPPED',
  );
});

test('T3: child budget inherits parent ceilings, rolls up usage, and enforces subagent concurrency', () => {
  const events = [];
  const parent = createRunBudget({
    scope: 'workflow',
    scopeId: 'wf-1',
    onEvent: (e) => events.push(e),
    limits: { maxTokens: 500, maxConcurrentSubagents: 2, onExceed: 'hard_stop' },
  });
  const childA = parent.createChildBudget({ scope: 'subagent', scopeId: 'sub-a', limits: { maxTokens: 400 } });
  const childB = parent.createChildBudget({ scope: 'subagent', scopeId: 'sub-b', limits: { maxTokens: 400 } });

  const relA = childA.acquireSubagentSlot('sub-a');
  const relB = childB.acquireSubagentSlot('sub-b');
  assert.equal(parent.getSnapshot().consumed.activeSubagents, 2);
  assert.throws(
    () => parent.acquireSubagentSlot('sub-c'),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_CONCURRENCY_LIMIT',
  );
  relA();
  assert.equal(parent.getSnapshot().consumed.activeSubagents, 1);
  relB();
  assert.equal(parent.getSnapshot().consumed.activeSubagents, 0);

  // Rollup: childA uses 300, childB uses 250 -> parent total 550 > 500 -> childB preflight blocked by parent!
  childA.recordAttemptUsage({ attemptId: 'att-a1', inputTokens: 200, outputTokens: 100, cost: 0.01 });
  childB.recordAttemptUsage({ attemptId: 'att-b1', inputTokens: 150, outputTokens: 100, cost: 0.01 });
  assert.equal(parent.getSnapshot().consumed.tokens, 550);
  assert.throws(
    () => childB.checkPreflight(),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED',
  );
});

test('T3: model-operation-budget integrates runBudget preflight cleanly', async () => {
  const runBudget = createRunBudget({
    scope: 'run',
    scopeId: 'run-mob',
    limits: { maxTokens: 100, onExceed: 'hard_stop' },
  });
  const opBudget = createModelOperationBudget({
    contextLimit: 16000,
    check: () => {},
    runBudget,
  });
  await checkModelOperationBudget(opBudget, { approxInputTokens: 50 });
  await assert.rejects(
    () => checkModelOperationBudget(opBudget, { approxInputTokens: 150 }),
    (err) => err.code === 'BUDGET_EXCEEDED',
  );
});

test('T3: budget registry tracks snapshots by id and scope', () => {
  const reg = createBudgetRegistry();
  const b = reg.create({ scope: 'session', scopeId: 'sess-1', limits: { maxToolCalls: 10 } });
  assert.equal(reg.get(b.budgetId), b);
  assert.equal(reg.get({ scope: 'session', scopeId: 'sess-1' }), b);
  assert.equal(reg.listSnapshots({ scope: 'session' }).length, 1);
});
