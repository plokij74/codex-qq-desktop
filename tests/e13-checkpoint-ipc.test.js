'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWorktreeManager } = require('../src/ai/worktree');
const { createWorktreeIpcHandlers } = require('../src/ai/worktree-ipc');
const { createCheckpointIpcHandlers } = require('../src/ai/checkpoint-ipc');

describe('Phase E13 T6: checkpoint:* & granular worktree:* IPC boundaries', () => {
  it('enforces sender-scoped projectBindingId, confirmed=true, and BUSY gate across IPC handlers', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-ipc-'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-ipc-ud-'));
    try {
      fs.writeFileSync(path.join(project, 'app.js'), 'const v = 1;\n', 'utf8');
      let busy = false;
      const emitted = [];

      const wtManager = createWorktreeManager();
      let cpIpc;
      const wtIpc = createWorktreeIpcHandlers({
        manager: wtManager,
        isBusy: () => busy,
        getFileCheckpointStore: (p) => cpIpc.getStoreForProject(p),
      });
      cpIpc = createCheckpointIpcHandlers({
        resolveBinding: wtIpc.resolveBinding,
        getUserDataPath: () => userData,
        getSettings: () => ({}),
        isBusy: () => busy,
        emitEvent: (_ev, detail) => emitted.push(detail),
      });

      const senderA = { sender: { id: 101 } };
      const senderB = { sender: { id: 202 } };
      const bound = wtIpc.bind(senderA, { projectId: 'p1', projectPath: project });
      assert.equal(bound.ok, true);
      const token = bound.projectBindingId;

      // Cross-sender rejection
      const cross = await cpIpc.list(senderB, { projectBindingId: token });
      assert.equal(cross.ok, false);
      assert.equal(cross.code, 'RESULT_NOT_FOUND');

      // Seed a checkpoint
      const store = cpIpc.getStoreForProject(project);
      const tx = store.beginTransaction({ sessionId: 's1', source: 'agent_turn', label: 'edit app.js' });
      const entry = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'app.js' });
      fs.writeFileSync(path.join(project, 'app.js'), 'const v = 2;\n', 'utf8');
      store.recordAfter(tx.checkpointId, entry.entryId);
      store.commitTransaction(tx.checkpointId);

      // List & preview succeed
      const listed = await cpIpc.list(senderA, { projectBindingId: token });
      assert.equal(listed.ok, true);
      assert.equal(listed.checkpoints.length, 1);

      const preview = await cpIpc.previewRestore(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
        direction: 'undo',
      });
      assert.equal(preview.ok, true);
      assert.equal(preview.entries[0].path, 'app.js');

      // Undo without confirmed=true rejected
      const unconf = await cpIpc.undo(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
      });
      assert.equal(unconf.ok, false);
      assert.equal(unconf.code, 'CONFIRMATION_REQUIRED');

      // BUSY gate rejects confirmed undo while allowing read-only list
      busy = true;
      const busyUndo = await cpIpc.undo(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
        confirmed: true,
      });
      assert.equal(busyUndo.ok, false);
      assert.equal(busyUndo.code, 'BUSY');
      const busyList = await cpIpc.list(senderA, { projectBindingId: token });
      assert.equal(busyList.ok, true);

      // Confirmed undo succeeds when not busy and emits checkpoint:event
      busy = false;
      const undone = await cpIpc.undo(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
        confirmed: true,
      });
      assert.equal(undone.ok, true, undone.error);
      assert.ok(undone.guardCheckpointId);
      assert.equal(fs.readFileSync(path.join(project, 'app.js'), 'utf8'), 'const v = 1;\n');
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].type, 'checkpoint:undone');
      assert.equal(emitted[0].projectId, 'p1');

      // Pin & Redo
      const pinned = await cpIpc.pin(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
        pinned: true,
      });
      assert.equal(pinned.ok, true);
      assert.equal(pinned.checkpoint.pinned, true);

      const redone = await cpIpc.redo(senderA, {
        projectBindingId: token,
        checkpointId: tx.checkpointId,
        confirmed: true,
      });
      assert.equal(redone.ok, true, redone.error);
      assert.equal(fs.readFileSync(path.join(project, 'app.js'), 'utf8'), 'const v = 2;\n');
      assert.equal(emitted[1].type, 'checkpoint:redone');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
