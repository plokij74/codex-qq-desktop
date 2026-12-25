'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createExploreProvider } = require('../src/ai/providers/explore');
const { createImplementProvider } = require('../src/ai/providers/implement');
const { createSubagentStore, SUBAGENT_STATES } = require('../src/ai/subagent-store');
const { createSubagentRuntime } = require('../src/ai/subagent-runtime');
const { createSubagentCoordinator } = require('../src/ai/subagent-coordinator');
const { createBackgroundTaskManager } = require('../src/ai/background-task-manager');

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e14-prov-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('E14 T4: explore/implement providers & E10 background-task-manager integration', () => {
  it('supports spawn_explore -> send_subagent_message -> list_subagents via coordinator', async () => {
    const dir = makeTempDir();
    const store = createSubagentStore({ userDataPath: dir });
    const runLoop = async ({ messages }) => ({
      content: `reply-turns:${messages.length}`,
      turns: 1,
      toolCalls: [],
      fileChanges: [],
    });
    const runtime = createSubagentRuntime({ runLoop });
    const coordinator = createSubagentCoordinator({ store, runtime });

    const explore = createExploreProvider({ runLoop });
    const ctx = {
      sessionKey: 'sess_p1',
      agentMode: 'agent',
      settings: { subagentEnabled: true, subagentMaxDepth: 2 },
      project: { path: dir },
      extensions: { subagentCoordinator: coordinator, subagentRuntime: runtime },
    };

    assert.equal(explore.isEnabled(ctx), true);
    const spawned = JSON.parse(await explore.execute('spawn_explore', { goal: 'Inspect auth middleware' }, ctx));
    assert.equal(spawned.ok, true);
    assert.match(spawned.subagentId, /^sa_[a-f0-9]{16}$/);

    const follow = JSON.parse(await explore.execute('send_subagent_message', {
      subagentId: spawned.subagentId,
      message: 'Also check token expiry',
    }, ctx));
    assert.equal(follow.ok, true);
    assert.equal(follow.summary, 'reply-turns:3');

    const listed = JSON.parse(await explore.execute('list_subagents', { kind: 'explore' }, ctx));
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].subagentId, spawned.subagentId);
  });

  it('supports spawn_implements parallel batch and E10 background task crash recovery & claim', async () => {
    const dir = makeTempDir();
    const subagentDir = path.join(dir, 'subagents');
    const tasksDir = path.join(dir, 'tasks');
    const store = createSubagentStore({ userDataPath: subagentDir });
    const bgManager = createBackgroundTaskManager({ userDataPath: tasksDir });

    let wtSeq = 0;
    const worktreeManager = {
      async create({ subagentId }) {
        wtSeq += 1;
        const id = `wt_${wtSeq}`;
        const wtPath = path.join(dir, `wt_${subagentId}`);
        fs.mkdirSync(wtPath, { recursive: true });
        return {
          ok: true,
          handle: {
            id,
            subagentId,
            childProjectPath: wtPath,
            baseHead: 'a'.repeat(40),
          },
        };
      },
      async collect(handle) {
        return { ok: true, changed: true, result: { id: handle.id, state: 'ready', stats: { files: 1, additions: 2, deletions: 0 } } };
      },
    };

    const runLoop = async ({ messages }) => ({
      content: `impl:${messages[0].content}`,
      turns: 1,
      toolCalls: [],
      fileChanges: [],
    });
    const runtime = createSubagentRuntime({ runLoop, worktreeManager });
    const coordinator = createSubagentCoordinator({
      store,
      runtime,
      worktreeManager,
      backgroundTaskManager: bgManager,
    });

    const impl = createImplementProvider({ runLoop });
    const ctx = {
      sessionKey: 'sess_p2',
      agentMode: 'agent',
      settings: { subagentEnabled: true, implementMaxParallel: 2 },
      project: { path: dir },
      extensions: { subagentCoordinator: coordinator, subagentRuntime: runtime, worktreeManager },
    };

    const batchRes = JSON.parse(await impl.execute('spawn_implements', {
      goals: ['Implement feature alpha', 'Implement feature beta'],
    }, ctx));
    assert.equal(batchRes.ok, true);
    assert.match(batchRes.batchId, /^sbatch_[a-f0-9]{12}$/);
    assert.equal(batchRes.results.length, 2);

    // Simulate crash: force a record to running and hydrate on startup
    const targetId = batchRes.results[0].subagentId;
    store.updateAgent(targetId, { state: SUBAGENT_STATES.RUNNING });
    const recovered = coordinator.hydrateOnStartup();
    assert.deepEqual(recovered.interruptedIds, [targetId]);
    assert.equal(store.getAgent(targetId).state, SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME);

    const taskRecord = bgManager.get(`subagent:${targetId}`)?.task;
    assert.ok(taskRecord);
    assert.equal(taskRecord.recoveryState, 'interrupted_no_replay');
    assert.equal(taskRecord.claimState, 'unclaimed');

    // Claiming subagent updates both subagent store and E10 background task
    const claimed = coordinator.claim(targetId, { action: 'claim' });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.claimState, 'claimed');
    assert.equal(bgManager.get(`subagent:${targetId}`)?.task?.claimState, 'claimed');
  });
});
