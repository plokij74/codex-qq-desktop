'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSubagentStore } = require('../src/ai/subagent-store');
const { createSubagentRuntime } = require('../src/ai/subagent-runtime');
const { createSubagentCoordinator } = require('../src/ai/subagent-coordinator');
const { registerSubagentIpc } = require('../src/ai/subagent-ipc');

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e14-ipc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('E14 T5: subagent-ipc handlers & validation', () => {
  it('validates IDs and supports spawn, send-message, list, get, preflight-resume, claim, and broadcast', async () => {
    const dir = makeTempDir();
    const store = createSubagentStore({ userDataPath: dir });
    const runtime = createSubagentRuntime({
      runLoop: async ({ messages }) => ({
        content: `ipc-reply:${messages.length}`,
        turns: 1,
      }),
    });
    const coordinator = createSubagentCoordinator({ store, runtime });

    const handlers = new Map();
    const broadcasts = [];
    const fakeIpcMain = {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    };

    registerSubagentIpc({
      ipcMain: fakeIpcMain,
      getCoordinator: () => coordinator,
      getWorktreeManager: () => null,
      broadcast: (channel, ev) => broadcasts.push({ channel, ev }),
    });

    // Invalid ID rejected cleanly
    const badGet = await handlers.get('subagent:get')({}, { subagentId: '../evil' });
    assert.equal(badGet.ok, false);
    assert.equal(badGet.code, 'SUBAGENT_ID_INVALID');

    // Spawn explore subagent via IPC
    const spawned = await handlers.get('subagent:spawn')({}, {
      kind: 'explore',
      goal: 'Check IPC routing',
      sessionId: 'sess_ipc',
    });
    assert.equal(spawned.ok, true);
    assert.match(spawned.subagentId, /^sa_[a-f0-9]{16}$/);

    // Follow-up message via IPC
    const reply = await handlers.get('subagent:send-message')({}, {
      subagentId: spawned.subagentId,
      message: 'Check error codes too',
      sessionId: 'sess_ipc',
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.summary, 'ipc-reply:3');

    // List & Get
    const listed = await handlers.get('subagent:list')({}, { sessionId: 'sess_ipc' });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 1);

    const got = await handlers.get('subagent:get')({}, { subagentId: spawned.subagentId });
    assert.equal(got.ok, true);
    assert.equal(got.record.messages.length, 4);

    // Claim
    const claimed = await handlers.get('subagent:claim')({}, { subagentId: spawned.subagentId, action: 'claim' });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.claimState, 'claimed');

    // Broadcast events emitted on isolated subagent:event channel
    assert.ok(broadcasts.length > 0);
    assert.ok(broadcasts.every((b) => b.channel === 'subagent:event'));
  });
});
