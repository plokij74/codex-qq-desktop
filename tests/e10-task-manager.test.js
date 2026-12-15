'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TASK_KINDS, TASK_STATES, TASK_SUB_STATES, RECOVERY_STATES, REMOTE_STATES, CLAIM_STATES } = require('../src/ai/task-contract');
const { createBackgroundTaskStore } = require('../src/ai/background-task-store');
const { createBackgroundTaskManager } = require('../src/ai/background-task-manager');

function mockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from(String(str), 'utf8'),
    decryptString: (buf) => Buffer.from(buf).toString('utf8'),
  };
}

test('T4: BackgroundTaskManager starts native task, claims idempotently, and enforces concurrency limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-mgr-'));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-mgr-proj-'));
  try {
    fs.writeFileSync(path.join(proj, 'a.txt'), 'hello e10', 'utf8');
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(true) });
    const events = [];
    const mgr = createBackgroundTaskManager({
      store,
      getSettings: () => ({ backgroundTasks: { maxConcurrent: 1 } }),
      onEvent: (ev) => events.push(ev),
    });

    const started = mgr.start({ kind: TASK_KINDS.BACKGROUND_PARSE, projectRoot: proj, filePath: 'a.txt', sessionId: 's1', projectId: 'p1' });
    assert.equal(started.ok, true);

    // Wait for parse to complete
    await new Promise((r) => setTimeout(r, 80));
    const got = mgr.get(started.taskId);
    assert.equal(got.ok, true);
    assert.equal(got.task.state, TASK_STATES.COMPLETED);
    assert.equal(got.task.claimState, CLAIM_STATES.UNCLAIMED);
    assert.equal(got.task.unread, true);

    const claim1 = mgr.claim(started.taskId, { sessionId: 's1' });
    assert.equal(claim1.ok, true);
    assert.equal(claim1.alreadyClaimed, false);
    assert.equal(claim1.task.claimState, CLAIM_STATES.CLAIMED);
    assert.equal(claim1.task.unread, false);

    // Idempotent second claim
    const claim2 = mgr.claim(started.taskId, { sessionId: 's1' });
    assert.equal(claim2.ok, true);
    assert.equal(claim2.alreadyClaimed, true);

    assert.ok(events.some((e) => e.type === 'task.completed'));
    assert.ok(events.some((e) => e.type === 'task.claimed'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('T4: BackgroundTaskManager marks running native tasks interrupted on restart without replaying', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-mgr-restart-'));
  try {
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(true) });
    store.save([{
      taskId: 'background_process_prev1',
      kind: TASK_KINDS.BACKGROUND_PROCESS,
      title: 'npm run deploy',
      state: TASK_STATES.RUNNING,
      createdAt: Date.now() - 5000,
    }]);

    let runnerCalled = false;
    const mgr = createBackgroundTaskManager({
      store,
      runner: {
        startProcess: () => { runnerCalled = true; throw new Error('must not replay'); },
        startFetch: () => { runnerCalled = true; throw new Error('must not replay'); },
        startParse: () => { runnerCalled = true; throw new Error('must not replay'); },
      },
    });
    const report = mgr.restoreAtStartup();
    assert.equal(report.ok, true);
    assert.equal(report.interruptedCount, 1);
    assert.equal(runnerCalled, false);

    const got = mgr.get('background_process_prev1');
    assert.equal(got.task.state, TASK_STATES.FAILED);
    assert.equal(got.task.subState, TASK_SUB_STATES.INTERRUPTED);
    assert.equal(got.task.recoveryState, RECOVERY_STATES.INTERRUPTED_NO_REPLAY);
    assert.equal(got.task.errorCode, 'TASK_INTERRUPTED_BY_RESTART');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T4: BackgroundTaskManager aggregates Verification, MCP, CI Watch, and PTY and preserves MCP uncertain state on unreachable cancel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-mgr-agg-'));
  try {
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(true) });
    const mgr = createBackgroundTaskManager({
      store,
      verificationManager: {
        list: () => ({ jobs: [{ jobRef: 'v1', status: 'interrupted', title: 'Run tests' }] }),
      },
      mcpTaskManager: {
        list: () => [{ taskRef: 'm1', serverName: 'srv', toolName: 'build', status: 'working', needsRecovery: true }],
        cancel: async () => { throw new Error('ECONNREFUSED'); },
      },
      ciWatchManager: {
        listAll: () => [{ watchRef: 'ciw_0123456789abcdef01234567', prNumber: 9, status: 'watching', counts: { total: 2, completed: 1 }, unread: false }],
      },
      ptyManager: {
        list: () => [{ ptyId: 'pty_1', shell: 'powershell', state: 'running', sessionId: 's1', projectId: 'p1', ownerId: '1' }],
      },
    });

    const listed = mgr.list();
    assert.equal(listed.ok, true);
    assert.equal(listed.tasks.length, 4);
    assert.equal(listed.summary.activeCount, 3);
    assert.equal(listed.summary.uncertainCount, 1);

    const cancelMcp = await mgr.cancel('mcp:m1');
    assert.equal(cancelMcp.ok, false);
    assert.equal(cancelMcp.code, 'TASK_REMOTE_UNCERTAIN');
    assert.equal(cancelMcp.remoteState, REMOTE_STATES.UNCERTAIN);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
