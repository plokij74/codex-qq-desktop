'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSubagentStore, SUBAGENT_STATES } = require('../src/ai/subagent-store');
const { createSubagentRuntime } = require('../src/ai/subagent-runtime');
const { createSubagentCoordinator } = require('../src/ai/subagent-coordinator');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeTempDir(prefix = 'e14-t2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWorktreeManager(overrides = {}) {
  let seq = 0;
  const results = new Map();
  return {
    results,
    async create({ subagentId }) {
      seq += 1;
      const id = `wt_${String(seq).padStart(4, '0')}`;
      return {
        ok: true,
        handle: {
          id,
          subagentId,
          childProjectPath: `D:/fake/wt/${id}`,
          baseHead: 'a'.repeat(40),
        },
      };
    },
    async collect(handle) {
      const rec = {
        id: handle.id,
        state: 'ready',
        baseHead: handle.baseHead,
        stats: { files: 1, additions: 5, deletions: 1, binaryFiles: 0 },
      };
      results.set(handle.id, rec);
      return { ok: true, changed: true, result: rec };
    },
    get(id) {
      return results.get(id) || null;
    },
    ...overrides,
  };
}

describe('E14 T2: subagent-coordinator & runtime', () => {
  it('supports multi-turn sendMessage with persisted history and cross-turn budget accumulation', async () => {
    const ud = makeTempDir();
    try {
      const seenMessages = [];
      const runtime = createSubagentRuntime({
        runLoop: async (opts) => {
          seenMessages.push(opts.messages.map((m) => `${m.role}:${m.content}`));
          const turnIdx = seenMessages.length;
          return {
            content: `reply-${turnIdx}`,
            turns: 2,
            agentLog: [{ tool: 'read_file', ok: true, summary: 'ok' }],
            usage: { totalTokens: 500 * turnIdx, cost: 0.01 * turnIdx },
          };
        },
      });
      const store = createSubagentStore({ projectRoot: 'D:/proj', userDataPath: ud });
      const coord = createSubagentCoordinator({ store, runtime });
      const ctx = {
        project: { path: 'D:/proj' },
        settings: { subagentEnabled: true, exploreMaxParallel: 2 },
        sessionKey: 'sess_1',
        extensions: { runId: 'run_1' },
      };

      const r1 = await coord.spawn(ctx, { kind: 'explore', goal: '检查登录模块结构' });
      assert.equal(r1.ok, true);
      assert.match(r1.subagentId, /^sa_[a-f0-9]{16}$/);
      assert.equal(r1.turn, 1);
      assert.equal(r1.budgetState.consumedTokens, 500);
      assert.equal(r1.budgetState.consumedSteps, 2);

      const r2 = await coord.sendMessage(ctx, { subagentId: r1.subagentId, message: '补充检查刷新令牌逻辑' });
      assert.equal(r2.ok, true);
      assert.equal(r2.turn, 2);
      assert.equal(r2.budgetState.consumedTokens, 1500);
      assert.equal(r2.budgetState.consumedSteps, 4);
      assert.equal(r2.budgetState.consumedToolCalls, 2);

      // Turn 2 received full prior history (user 1, assistant 1, user 2)
      assert.equal(seenMessages.length, 2);
      assert.equal(seenMessages[1].length, 3);
      assert.ok(seenMessages[1][0].includes('检查登录模块结构'));
      assert.equal(seenMessages[1][1], 'assistant:reply-1');
      assert.ok(seenMessages[1][2].includes('补充检查刷新令牌逻辑'));
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });

  it('supports pause and resume with configFingerprint drift and external worktree drift protection', async () => {
    const ud = makeTempDir();
    try {
      const wt = makeWorktreeManager();
      let runCount = 0;
      const runtime = createSubagentRuntime({
        worktreeManager: wt,
        runLoop: async ({ signal }) => {
          runCount += 1;
          if (runCount === 1) {
            await new Promise((resolve, reject) => {
              signal.addEventListener('abort', () => {
                const err = new Error('paused');
                err.code = 'SUBAGENT_PAUSED';
                reject(err);
              }, { once: true });
            });
          }
          return { content: 'resumed-done', turns: 1, agentLog: [] };
        },
      });
      const store = createSubagentStore({ projectRoot: 'D:/proj', userDataPath: ud });
      const coord = createSubagentCoordinator({ store, runtime, worktreeManager: wt });

      const ctx = {
        project: { path: 'D:/proj' },
        settings: { subagentEnabled: true, mcpEnabled: true, implementMaxParallel: 2 },
        sessionKey: 'sess_1',
        extensions: {
          advertisedTools: new Set(['read_file', 'write_file', 'search_replace', 'mcp_docs']),
        },
      };

      const spawnPromise = coord.spawn(ctx, {
        kind: 'implement',
        goal: '实现并行工作树任务 A',
        capabilities: { tools: ['read_file', 'write_file'], mcpTools: ['mcp_docs'] },
      });

      // Wait briefly until running, then pause
      await sleep(25);
      const listed = coord.list();
      assert.equal(listed.length, 1);
      const id = listed[0].subagentId;
      const pauseRes = coord.pause(id);
      assert.equal(pauseRes.ok, true);

      const firstResult = await spawnPromise;
      assert.equal(firstResult.paused, true);
      assert.equal(store.getAgent(id).state, SUBAGENT_STATES.PAUSED);

      // Tighten policy (disable mcpEnabled) -> resume without confirm must block
      const tightenedCtx = {
        ...ctx,
        settings: { ...ctx.settings, mcpEnabled: false },
      };
      const blocked = await coord.resume(tightenedCtx, { subagentId: id });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'SUBAGENT_CONFIG_DRIFT');
      assert.equal(blocked.requiresConfirm, true);
      assert.equal(store.getAgent(id).state, SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED);

      // Explicit confirmation allows downgraded resume
      const resumed = await coord.resume(tightenedCtx, {
        subagentId: id,
        confirmDrift: true,
        allowPrivilegeShrink: true,
        message: '继续完成',
      });
      assert.equal(resumed.ok, true);
      assert.equal(store.getAgent(id).state, SUBAGENT_STATES.COMPLETED);
      assert.deepEqual(store.getAgent(id).capabilityGrant.mcpTools, []);
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });

  it('runs multiple implement subagents in parallel across isolated worktrees up to implementMaxParallel', async () => {
    const ud = makeTempDir();
    try {
      const wt = makeWorktreeManager();
      let active = 0;
      let peak = 0;
      const seenWorktrees = new Set();

      const runtime = createSubagentRuntime({
        worktreeManager: wt,
        runLoop: async ({ project }) => {
          active += 1;
          peak = Math.max(peak, active);
          seenWorktrees.add(project.path);
          await sleep(40);
          active -= 1;
          return { content: `done in ${project.path}`, turns: 1, agentLog: [] };
        },
      });
      const store = createSubagentStore({ projectRoot: 'D:/proj', userDataPath: ud });
      const coord = createSubagentCoordinator({ store, runtime, worktreeManager: wt });

      const ctx = {
        project: { path: 'D:/proj' },
        settings: { subagentEnabled: true, implementMaxParallel: 2, subagentMaxTotalConcurrent: 4 },
        sessionKey: 'sess_1',
      };

      const batch = await coord.runImplements(ctx, {
        tasks: [
          { goal: '修改模块 A 文件' },
          { goal: '修改模块 B 文件' },
          { goal: '修改模块 C 文件' },
        ],
      });

      assert.equal(batch.ok, true);
      assert.equal(batch.parallel, true);
      assert.match(batch.batchId, /^sbatch_[a-f0-9]{12}$/);
      assert.equal(batch.results.length, 3);
      assert.equal(peak, 2, 'peak concurrency should match implementMaxParallel=2');
      assert.equal(seenWorktrees.size, 3, 'each implement must run in its own detached worktree');
      const savedBatch = coord.getBatch(batch.batchId);
      assert.equal(savedBatch.subagentIds.length, 3);
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });

  it('enforces configurable subagentMaxDepth (1..3) and rejects exceeding depth', async () => {
    const ud = makeTempDir();
    try {
      const runtime = createSubagentRuntime({
        runLoop: async ({ subagentDepth }) => ({ content: `depth=${subagentDepth}`, turns: 1, agentLog: [] }),
      });
      const store = createSubagentStore({ projectRoot: 'D:/proj', userDataPath: ud });
      const coord = createSubagentCoordinator({ store, runtime });

      const ctxDepth1 = {
        project: { path: 'D:/proj' },
        subagentDepth: 1,
        settings: { subagentEnabled: true, subagentMaxDepth: 2 },
      };
      const okChild = await coord.spawn(ctxDepth1, { kind: 'explore', goal: '嵌套第 2 层探索任务' });
      assert.equal(okChild.ok, true);
      assert.equal(okChild.summary, 'depth=2');

      const ctxDepth2 = {
        ...ctxDepth1,
        subagentDepth: 2,
      };
      const denied = await coord.spawn(ctxDepth2, { kind: 'explore', goal: '超深第 3 层探索任务' });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, 'SUBAGENT_DEPTH_EXCEEDED');
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });
});
