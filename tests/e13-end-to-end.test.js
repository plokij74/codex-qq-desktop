'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runAgentLoop } = require('../src/ai/agent');
const { createWorktreeManager } = require('../src/ai/worktree');
const { createWorktreeIpcHandlers } = require('../src/ai/worktree-ipc');
const { createCheckpointIpcHandlers } = require('../src/ai/checkpoint-ipc');
const WorktreeResultState = require('../src/renderer/worktree-result-state');
const E13CheckpointApplyUi = require('../src/renderer/e13-checkpoint-apply-ui');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

describe('Phase E13 T7: End-to-end File Checkpoint (G22) + Dirty Base Granular Apply (G23)', () => {
  it('runs complete Agent turn -> IPC preview -> undo -> redo in a non-Git project', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-e2e-nongit-'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-e2e-ud-'));
    try {
      fs.writeFileSync(path.join(project, 'hello.txt'), 'initial\n', 'utf8');
      fs.writeFileSync(path.join(project, '.env'), 'SECRET=never-snapshot\n', 'utf8');

      const wtIpc = createWorktreeIpcHandlers({ manager: createWorktreeManager() });
      const cpIpc = createCheckpointIpcHandlers({
        resolveBinding: wtIpc.resolveBinding,
        getUserDataPath: () => userData,
        getSettings: () => ({}),
      });
      const sender = { sender: { id: 1 } };
      const bound = wtIpc.bind(sender, { projectId: 'ng1', projectPath: project });
      assert.equal(bound.ok, true);

      const cpStore = cpIpc.getStoreForProject(project);
      assert.equal(cpStore.rootDir.startsWith(userData), true, 'non-Git project must store checkpoints under userData');

      let step = 0;
      const chatFn = async () => {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'updated\n' }) } },
              { id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'created.txt', content: 'new\n' }) } },
              { id: 'c3', type: 'function', function: { name: 'rename_path', arguments: JSON.stringify({ old_path: 'created.txt', new_path: 'moved.txt' }) } },
            ],
          };
        }
        return { content: 'all done', tool_calls: [] };
      };

      const res = await runAgentLoop({
        project: { id: 'ng1', name: 'ng1', path: project },
        settings: { permissionMode: 'full-auto' },
        chatFn,
        messages: [{ role: 'user', content: 'update files' }],
        sessionKey: 's-e2e',
        runId: 'run-e2e',
        fileCheckpointStore: cpStore,
      });
      assert.ok(res.fileCheckpointId);
      assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'updated\n');
      assert.equal(fs.readFileSync(path.join(project, 'moved.txt'), 'utf8'), 'new\n');

      // Undo via IPC
      const undone = await cpIpc.undo(sender, {
        projectBindingId: bound.projectBindingId,
        checkpointId: res.fileCheckpointId,
        confirmed: true,
      });
      assert.equal(undone.ok, true, undone.error);
      assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'initial\n');
      assert.equal(fs.existsSync(path.join(project, 'moved.txt')), false);
      assert.equal(fs.existsSync(path.join(project, 'created.txt')), false);

      // Redo via IPC
      const redone = await cpIpc.redo(sender, {
        projectBindingId: bound.projectBindingId,
        checkpointId: res.fileCheckpointId,
        confirmed: true,
      });
      assert.equal(redone.ok, true, redone.error);
      assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'updated\n');
      assert.equal(fs.readFileSync(path.join(project, 'moved.txt'), 'utf8'), 'new\n');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('normalizes partially_applied worktree results and wires renderer controller lifecycle', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-e2e-git-'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-e2e-git-ud-'));
    try {
      git(root, ['init', '-q']);
      git(root, ['config', 'core.autocrlf', 'false']);
      git(root, ['config', 'user.email', 'e13@test.local']);
      git(root, ['config', 'user.name', 'E13']);
      fs.writeFileSync(path.join(root, 'f1.txt'), 'one\ntwo\n', 'utf8');
      fs.writeFileSync(path.join(root, 'f2.txt'), 'alpha\nbeta\n', 'utf8');
      git(root, ['add', '.']);
      git(root, ['commit', '-qm', 'init']);

      // Make dirty base
      fs.writeFileSync(path.join(root, 'f1.txt'), 'one-dirty\ntwo\n', 'utf8');

      const manager = createWorktreeManager();
      let cpIpc;
      const wtIpc = createWorktreeIpcHandlers({
        manager,
        getFileCheckpointStore: (p) => cpIpc.getStoreForProject(p),
        runPartialVerify: async () => ({ ok: true, passed: true }),
      });
      cpIpc = createCheckpointIpcHandlers({
        resolveBinding: wtIpc.resolveBinding,
        getUserDataPath: () => userData,
        getSettings: () => ({}),
      });
      const sender = { sender: { id: 7 } };
      const bound = wtIpc.bind(sender, { projectId: 'g1', projectPath: root });
      assert.equal(bound.ok, true);

      const created = await manager.create({
        project: { path: root },
        sessionId: 's-g1',
        subagentId: 'sub-g1',
        goal: 'granular ipc test',
        allowDirtyBase: true,
      });
      assert.equal(created.ok, true, created.error);
      fs.writeFileSync(path.join(created.handle.childProjectPath, 'f1.txt'), 'one-dirty\ntwo-wt\n', 'utf8');
      fs.writeFileSync(path.join(created.handle.childProjectPath, 'f2.txt'), 'alpha\nbeta-wt\n', 'utf8');
      const collected = await manager.collect(created.handle);
      assert.equal(collected.ok, true, collected.error);

      const partial = await wtIpc.applyPartial(sender, {
        projectBindingId: bound.projectBindingId,
        resultId: created.handle.id,
        files: ['f1.txt'],
        confirmed: true,
      });
      assert.equal(partial.ok, true, partial.error);
      assert.equal(partial.result.state, 'partially_applied');

      // Renderer state normalizer preserves E13 fields
      const norm = WorktreeResultState.normalizeOne(partial.result);
      assert.equal(norm.state, 'partially_applied');
      assert.equal(norm.baseDirty, true);
      assert.equal(norm.canPartialApply, true);
      assert.deepEqual(norm.appliedFiles, ['f1.txt']);

      const verified = await wtIpc.verifyPartial(sender, {
        projectBindingId: bound.projectBindingId,
        resultId: created.handle.id,
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.partialVerifyStatus, 'passed');

      // UI controller lifecycle check
      let unsubscribed = false;
      const ui = E13CheckpointApplyUi.create({
        api: {
          checkpoints: {
            onEvent: () => () => { unsubscribed = true; },
          },
        },
      });
      ui.destroy();
      assert.equal(unsubscribed, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
