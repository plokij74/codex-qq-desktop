'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFileCheckpointStore } = require('../src/ai/file-checkpoint-store');
const { previewRestore, executeRestore } = require('../src/ai/file-checkpoint-undo');
const { runAgentLoop } = require('../src/ai/agent');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Phase E13 T2: file-checkpoint-undo & agent turn integration', () => {
  it('supports undo, redo, partial file restore, conflict guard and undo_guard creation', () => {
    const project = makeTempDir('e13-undo-');
    const userData = makeTempDir('e13-ud-');
    try {
      fs.writeFileSync(path.join(project, 'a.txt'), 'A-v1', 'utf8');
      fs.writeFileSync(path.join(project, 'b.txt'), 'B-v1', 'utf8');
      fs.writeFileSync(path.join(project, 'del.txt'), 'DEL-v1', 'utf8');
      fs.writeFileSync(path.join(project, 'old.txt'), 'REN-v1', 'utf8');

      const store = createFileCheckpointStore({ projectRoot: project, userDataPath: userData, isGitRepo: false });
      const tx = store.beginTransaction({ sessionId: 's1', source: 'agent_turn', label: 'multi-op' });

      const eA = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'a.txt' });
      fs.writeFileSync(path.join(project, 'a.txt'), 'A-v2', 'utf8');
      store.recordAfter(tx.checkpointId, eA.entryId);

      const eB = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'b.txt' });
      fs.writeFileSync(path.join(project, 'b.txt'), 'B-v2', 'utf8');
      store.recordAfter(tx.checkpointId, eB.entryId);

      const eNew = store.recordBefore(tx.checkpointId, { op: 'create', path: 'new.txt' });
      fs.writeFileSync(path.join(project, 'new.txt'), 'NEW-v1', 'utf8');
      store.recordAfter(tx.checkpointId, eNew.entryId);

      const eDel = store.recordBefore(tx.checkpointId, { op: 'delete', path: 'del.txt' });
      fs.unlinkSync(path.join(project, 'del.txt'));
      store.recordAfter(tx.checkpointId, eDel.entryId);

      const eRen = store.recordBefore(tx.checkpointId, { op: 'rename', path: 'renamed.txt', oldPath: 'old.txt' });
      fs.renameSync(path.join(project, 'old.txt'), path.join(project, 'renamed.txt'));
      store.recordAfter(tx.checkpointId, eRen.entryId);

      store.commitTransaction(tx.checkpointId);

      // Must require explicit confirmation
      const unconfirmed = executeRestore(store, tx.checkpointId, { direction: 'undo' });
      assert.equal(unconfirmed.ok, false);
      assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');

      // External modification triggers conflict
      fs.writeFileSync(path.join(project, 'a.txt'), 'A-external-edit', 'utf8');
      const prev = previewRestore(store, tx.checkpointId, { direction: 'undo' });
      assert.equal(prev.ok, true);
      assert.equal(prev.hasConflicts, true);
      assert.equal(prev.conflicts.length, 1);
      assert.equal(prev.conflicts[0].path, 'a.txt');

      const blocked = executeRestore(store, tx.checkpointId, { direction: 'undo', confirmed: true });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'CHECKPOINT_CONFLICT');
      assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'A-external-edit');

      // Partial undo only b.txt succeeds cleanly without touching conflicted a.txt
      const partial = executeRestore(store, tx.checkpointId, {
        direction: 'undo',
        files: ['b.txt'],
        confirmed: true,
      });
      assert.equal(partial.ok, true);
      assert.equal(partial.state, 'partial_undone');
      assert.ok(partial.guardCheckpointId);
      assert.equal(fs.readFileSync(path.join(project, 'b.txt'), 'utf8'), 'B-v1');
      assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'A-external-edit');

      // Restore b.txt to v2 so full force undo tests everything
      fs.writeFileSync(path.join(project, 'b.txt'), 'B-v2', 'utf8');
      const fullUndo = executeRestore(store, tx.checkpointId, {
        direction: 'undo',
        force: true,
        confirmed: true,
      });
      assert.equal(fullUndo.ok, true);
      assert.equal(fullUndo.state, 'undone');
      assert.equal(store.get(fullUndo.guardCheckpointId).source, 'undo_guard');
      assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'A-v1');
      assert.equal(fs.readFileSync(path.join(project, 'b.txt'), 'utf8'), 'B-v1');
      assert.equal(fs.existsSync(path.join(project, 'new.txt')), false);
      assert.equal(fs.readFileSync(path.join(project, 'del.txt'), 'utf8'), 'DEL-v1');
      assert.equal(fs.existsSync(path.join(project, 'renamed.txt')), false);
      assert.equal(fs.readFileSync(path.join(project, 'old.txt'), 'utf8'), 'REN-v1');

      // Redo brings all files back to v2
      const redo = executeRestore(store, tx.checkpointId, { direction: 'redo', confirmed: true });
      assert.equal(redo.ok, true);
      assert.equal(redo.state, 'committed');
      assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'A-v2');
      assert.equal(fs.readFileSync(path.join(project, 'new.txt'), 'utf8'), 'NEW-v1');
      assert.equal(fs.existsSync(path.join(project, 'del.txt')), false);
      assert.equal(fs.readFileSync(path.join(project, 'renamed.txt'), 'utf8'), 'REN-v1');
      assert.equal(fs.existsSync(path.join(project, 'old.txt')), false);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('agent turn creates a single transaction checkpoint for write_file + rename_path and rolls back cleanly', async () => {
    const project = makeTempDir('e13-agent-');
    const userData = makeTempDir('e13-ud-');
    try {
      fs.writeFileSync(path.join(project, 'hello.txt'), 'initial', 'utf8');
      const store = createFileCheckpointStore({ projectRoot: project, userDataPath: userData, isGitRepo: false });
      const events = [];
      let call = 0;
      const chatFn = async () => {
        call += 1;
        if (call === 1) {
          return {
            content: '',
            tool_calls: [
              {
                id: 'tc1',
                type: 'function',
                function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'updated' }) },
              },
              {
                id: 'tc2',
                type: 'function',
                function: { name: 'rename_path', arguments: JSON.stringify({ old_path: 'hello.txt', new_path: 'moved.txt' }) },
              },
            ],
          };
        }
        return { content: 'done', tool_calls: [] };
      };

      const res = await runAgentLoop({
        project: { path: project, name: 'demo' },
        settings: { verifyBeforeDone: false, maxAgentTurns: 5, fileCheckpointEnabled: true },
        messages: [{ role: 'user', content: 'update and rename hello.txt' }],
        gate: { authorize: async () => ({ allowed: true }) },
        chatFn,
        sessionKey: 'sess-e13',
        fileCheckpointStore: store,
        onFileCheckpoint: (ev) => events.push(ev),
      });

      assert.ok(res.fileCheckpointId);
      assert.equal(fs.existsSync(path.join(project, 'hello.txt')), false);
      assert.equal(fs.readFileSync(path.join(project, 'moved.txt'), 'utf8'), 'updated');
      assert.equal(events.some((e) => e.type === 'checkpoint:committed'), true);

      // Undo the entire turn restores hello.txt with 'initial' and removes moved.txt
      const undone = executeRestore(store, res.fileCheckpointId, { direction: 'undo', confirmed: true });
      assert.equal(undone.ok, true);
      assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'initial');
      assert.equal(fs.existsSync(path.join(project, 'moved.txt')), false);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
