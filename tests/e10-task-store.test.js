'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TASK_KINDS,
  TASK_STATES,
  TASK_SUB_STATES,
  RECOVERY_STATES,
  REMOTE_STATES,
  CLAIM_STATES,
  TaskHandle,
} = require('../src/ai/task-contract');
const {
  MAX_LOG_BYTES,
  createBackgroundTaskStore,
  normalizeRecord,
  pruneRecords,
} = require('../src/ai/background-task-store');

function mockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from(String(str), 'utf8'),
    decryptString: (buf) => Buffer.from(buf).toString('utf8'),
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e10-task-store-'));
}

test('T1: task-contract preserves E2 kinds/states and exposes E10 extensions', () => {
  assert.equal(TASK_KINDS.CHAT_RUN, 'chat_run');
  assert.equal(TASK_KINDS.PTY_SESSION, 'pty_session');
  assert.equal(TASK_KINDS.BACKGROUND_JOB, 'background_job');
  assert.equal(TASK_KINDS.BACKGROUND_PROCESS, 'background_process');
  assert.equal(TASK_KINDS.BACKGROUND_FETCH, 'background_fetch');
  assert.equal(TASK_KINDS.BACKGROUND_PARSE, 'background_parse');
  assert.equal(TASK_KINDS.CI_WATCH, 'ci_watch');
  assert.equal(TASK_KINDS.MCP_TASK, 'mcp_task');

  assert.equal(TASK_SUB_STATES.CANCELLING, 'cancelling');
  assert.equal(RECOVERY_STATES.INTERRUPTED_NO_REPLAY, 'interrupted_no_replay');
  assert.equal(REMOTE_STATES.UNCERTAIN, 'uncertain');
  assert.equal(CLAIM_STATES.UNCLAIMED, 'unclaimed');

  const handle = new TaskHandle({ kind: TASK_KINDS.BACKGROUND_PROCESS, sessionId: 's1', projectId: 'p1', ownerId: 1 });
  handle.start();
  assert.equal(handle.state, TASK_STATES.RUNNING);
  handle.complete();
  assert.equal(handle.state, TASK_STATES.COMPLETED);
});

test('T1: BackgroundTaskStore encrypts atomically, redacts secrets, and bounds logs/results to 64 KiB', () => {
  const dir = makeTempDir();
  try {
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(true) });
    const hugeLog = `Bearer super_secret_tok_999\napi_key=sk-1234567890abcdef1234\nC:\\Users\\Alice\\secret.env\n${'A'.repeat(MAX_LOG_BYTES + 4096)}`;
    const saved = store.save([{
      taskId: 'bg_proc_1',
      kind: TASK_KINDS.BACKGROUND_PROCESS,
      title: 'Run with sk-abcdef1234567890',
      canonicalProjectRoot: 'D:\\repo\\demo',
      state: TASK_STATES.COMPLETED,
      claimState: CLAIM_STATES.UNCLAIMED,
      unread: true,
      logTail: hugeLog,
      resultSummary: { token: 'secret-val', summary: 'ok ' + 'B'.repeat(MAX_LOG_BYTES + 2048) },
    }]);
    assert.equal(saved.ok, true);
    assert.equal(saved.persisted, true);
    assert.equal(saved.storageMode, 'encrypted-disk');

    const loaded = store.load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.corrupted, false);
    assert.equal(loaded.records.length, 1);
    const rec = loaded.records[0];
    assert.ok(!rec.title.includes('sk-abcdef1234567890'));
    assert.ok(!rec.logTail.includes('super_secret_tok_999'));
    assert.ok(!rec.logTail.includes('sk-1234567890abcdef1234'));
    assert.ok(!rec.logTail.includes('C:\\Users\\Alice'));
    assert.equal(rec.logTruncated, true);
    assert.ok(Buffer.byteLength(rec.logTail, 'utf8') <= MAX_LOG_BYTES);
    assert.equal(rec.resultTruncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T1: BackgroundTaskStore falls back to memory-only when safeStorage unavailable without writing plaintext', () => {
  const dir = makeTempDir();
  try {
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(false) });
    const loadRes = store.load();
    assert.equal(loadRes.storageMode, 'memory-only');
    const saveRes = store.save([{ taskId: 'bg_proc_mem', kind: TASK_KINDS.BACKGROUND_PROCESS, state: TASK_STATES.COMPLETED }]);
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.persisted, false);
    assert.equal(saveRes.storageMode, 'memory-only');
    assert.equal(fs.existsSync(store.getFilePath()), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T1: BackgroundTaskStore backs up corrupted store file and returns TASK_STORAGE_CORRUPTED', () => {
  const dir = makeTempDir();
  try {
    const store = createBackgroundTaskStore({ userDataPath: dir, safeStorage: mockSafeStorage(true), now: () => 1765770000000 });
    fs.writeFileSync(store.getFilePath(), '{not-json', 'utf8');
    const res = store.load();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TASK_STORAGE_CORRUPTED');
    assert.equal(res.corrupted, true);
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));
    assert.equal(fs.existsSync(store.getFilePath()), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T1: pruneRecords never evicts active, unread, or unclaimed tasks', () => {
  const records = [];
  for (let i = 0; i < 12; i++) {
    records.push(normalizeRecord({
      taskId: `bg_old_${i}`,
      kind: TASK_KINDS.BACKGROUND_PROCESS,
      state: TASK_STATES.COMPLETED,
      claimState: CLAIM_STATES.CLAIMED,
      unread: false,
      finishedAt: 1000 + i,
      createdAt: 1000 + i,
    }));
  }
  records.push(normalizeRecord({
    taskId: 'bg_active',
    kind: TASK_KINDS.BACKGROUND_PROCESS,
    state: TASK_STATES.RUNNING,
    createdAt: 1,
  }));
  records.push(normalizeRecord({
    taskId: 'bg_unclaimed',
    kind: TASK_KINDS.BACKGROUND_PROCESS,
    state: TASK_STATES.COMPLETED,
    claimState: CLAIM_STATES.UNCLAIMED,
    unread: true,
    createdAt: 2,
  }));
  const pruned = pruneRecords(records, 10);
  const ids = new Set(pruned.map((r) => r.taskId));
  assert.ok(ids.has('bg_active'));
  assert.ok(ids.has('bg_unclaimed'));
  assert.equal(pruned.length, 10);
});
