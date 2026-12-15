'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { runAgentLoop } = require('../src/ai/agent');
const { createRunBudget, BudgetError } = require('../src/ai/run-budget');
const { createSubagentRuntime } = require('../src/ai/subagent-runtime');
const { createWebProvider } = require('../src/ai/providers/web');

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e11-integ-'));
  return { id: 'proj-e11', path: dir, name: 'e11-demo' };
}

test('T4: runAgentLoop enforces runBudget maxSteps and propagates attribution to usage events', async () => {
  const project = makeTempProject();
  const events = [];
  const budget = createRunBudget({
    scope: 'task',
    scopeId: 'task-e11',
    limits: { maxSteps: 1, onExceed: 'hard_stop' },
  });

  let callCount = 0;
  const chatFn = async () => {
    callCount += 1;
    if (callCount === 1) {
      return {
        content: '',
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    }
    return { content: 'done', usage: { prompt_tokens: 50, completion_tokens: 10 } };
  };

  await assert.rejects(
    () => runAgentLoop({
      project,
      settings: { model: 'gpt-4o', usageEnabled: true, verifyBeforeDone: false, maxAgentTurns: 5 },
      messages: [{ role: 'user', content: 'list files' }],
      chatFn,
      onEvent: (e) => events.push(e),
      runBudget: budget,
      extensions: { attribution: { taskId: 'task-e11', workflowRunRef: 'wf-run-9' } },
    }),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED',
  );

  const usageEv = events.find((e) => e.type === 'usage');
  assert.ok(usageEv);
  assert.equal(usageEv.projectId, 'proj-e11');
  assert.equal(usageEv.taskId, 'task-e11');
  assert.equal(usageEv.workflowRunRef, 'wf-run-9');
  assert.equal(budget.getSnapshot().consumed.tokens, 120);
  fs.rmSync(project.path, { recursive: true, force: true });
});

test('T4: web_search provider emits tool usage event with attribution and rolls up into runBudget', async () => {
  const events = [];
  const budget = createRunBudget({
    scope: 'run',
    scopeId: 'run-web',
    limits: { maxCost: 1.0, onExceed: 'hard_stop' },
  });
  const provider = createWebProvider({
    searchImpl: async () => ({
      ok: true,
      provider: 'tavily',
      query: 'node test',
      results: [{ title: 't', url: 'https://example.com', domain: 'example.com', snippet: 's' }],
      totalReturned: 1,
      truncated: false,
      filteredOutCount: 0,
      warnings: [],
      costEstimate: { amount: 0.02, currency: '$', source: 'configured_estimate' },
    }),
  });

  const out = await provider.execute('web_search', { query: 'node test' }, {
    settings: { webSearchEnabled: true, webSearchProvider: 'tavily', usageEnabled: true, usageCurrency: '$' },
    onEvent: (e) => events.push(e),
    extensions: {
      runBudget: budget,
      attribution: { projectId: 'proj-web', taskId: 'task-web' },
    },
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'usage');
  assert.equal(events[0].kind, 'web_search');
  assert.equal(events[0].projectId, 'proj-web');
  assert.equal(events[0].taskId, 'task-web');
  assert.equal(events[0].cost, 0.02);
  assert.equal(budget.getSnapshot().consumed.cost, 0.02);
});

test('T4: subagent-runtime enforces parent maxConcurrentSubagents and propagates subagentId attribution', async () => {
  const parentBudget = createRunBudget({
    scope: 'run',
    scopeId: 'run-sub',
    limits: { maxConcurrentSubagents: 1, onExceed: 'hard_stop' },
  });

  let releaseFirst;
  const firstStarted = new Promise((r) => { releaseFirst = r; });
  let resolveFirstLoop;
  const firstGate = new Promise((r) => { resolveFirstLoop = r; });

  const capturedAttributions = [];
  const runtime = createSubagentRuntime({
    runLoop: async ({ extensions }) => {
      capturedAttributions.push({ ...extensions.attribution });
      releaseFirst();
      await firstGate;
      return { content: 'sub-done', turns: 1, agentLog: [] };
    },
  });

  const ctx = {
    project: { id: 'proj-s', path: os.tmpdir() },
    settings: { exploreMaxParallel: 2 },
    subagentDepth: 0,
    onEvent: () => {},
    extensions: {
      runBudget: parentBudget,
      attribution: { projectId: 'proj-s', taskId: 'task-s' },
    },
  };

  const p1 = runtime.runExplore(ctx, { goal: 'first' });
  await firstStarted;
  // Second concurrent subagent must hit BUDGET_CONCURRENCY_LIMIT
  await assert.rejects(
    () => runtime.runExplore(ctx, { goal: 'second' }),
    (err) => err instanceof BudgetError && err.code === 'BUDGET_CONCURRENCY_LIMIT',
  );
  resolveFirstLoop();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(parentBudget.getSnapshot().consumed.activeSubagents, 0);
  assert.equal(capturedAttributions.length, 1);
  assert.equal(capturedAttributions[0].projectId, 'proj-s');
  assert.equal(capturedAttributions[0].taskId, 'task-s');
  assert.ok(capturedAttributions[0].subagentId);
});
