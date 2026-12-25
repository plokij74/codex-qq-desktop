'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWorktreeManager } = require('../src/ai/worktree');
const { createFileCheckpointStore } = require('../src/ai/file-checkpoint-store');
const { executeRestore } = require('../src/ai/file-checkpoint-undo');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-wt-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['config', 'user.email', 'e13@example.test']);
  git(root, ['config', 'user.name', 'E13 Test']);
  const lines = [];
  for (let i = 1; i <= 25; i += 1) lines.push(`line ${i}`);
  fs.writeFileSync(path.join(root, 'a.txt'), `${lines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b1\nb2\nb3\n', 'utf8');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'init']);
  return root;
}

describe('Phase E13 T4/T5: Dirty Base & granular apply/discard/conflict/verify', () => {
  it('captures dirty base without touching main .git/index, applies partial hunk + 3-way merge + conflict resolve + undo', async () => {
    const root = makeRepo();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-ud-'));
    try {
      // Dirty main workspace (both staged and unstaged, plus untracked)
      fs.writeFileSync(path.join(root, 'dirty-staged.txt'), 'staged content\n', 'utf8');
      git(root, ['add', 'dirty-staged.txt']);
      fs.writeFileSync(path.join(root, 'b.txt'), 'b1-dirty\nb2\nb3\n', 'utf8');
      fs.writeFileSync(path.join(root, 'untracked.txt'), 'untracked\n', 'utf8');
      const indexBefore = git(root, ['write-tree']);

      const manager = createWorktreeManager();
      const created = await manager.create({
        project: { path: root },
        sessionId: 's-dirty',
        subagentId: 'sub-1',
        goal: 'dirty base granular test',
        allowDirtyBase: true,
      });
      assert.equal(created.ok, true, created.error);
      // Main .git/index must be untouched
      assert.equal(git(root, ['write-tree']), indexBefore);

      // Verify worktree checkout inherited dirty files
      assert.equal(fs.readFileSync(path.join(created.handle.childProjectPath, 'b.txt'), 'utf8'), 'b1-dirty\nb2\nb3\n');
      assert.equal(fs.readFileSync(path.join(created.handle.childProjectPath, 'untracked.txt'), 'utf8'), 'untracked\n');

      // Make two distant hunk edits in a.txt and an edit in b.txt inside worktree
      const aLines = fs.readFileSync(path.join(created.handle.childProjectPath, 'a.txt'), 'utf8').split('\n');
      aLines[1] = 'line 2 WORKTREE';
      aLines[22] = 'line 23 WORKTREE';
      fs.writeFileSync(path.join(created.handle.childProjectPath, 'a.txt'), aLines.join('\n'), 'utf8');
      fs.writeFileSync(path.join(created.handle.childProjectPath, 'b.txt'), 'b1-dirty\nb2-WORKTREE\nb3\n', 'utf8');

      const collected = await manager.collect(created.handle);
      assert.equal(collected.ok, true, collected.error);
      assert.equal(collected.result.baseDirty, true);
      assert.ok(collected.result.baseSnapshotCommit);

      // Inspect patch hunks
      const inspected = await manager.inspectPatch({ projectPath: root, resultId: created.handle.id });
      assert.equal(inspected.ok, true, inspected.error);
      const aFile = inspected.files.find((f) => f.path === 'a.txt');
      assert.equal(aFile.hunks.length, 2);

      // Unconfirmed applyPartial must fail
      const unconfirmed = await manager.applyPartial({
        projectPath: root,
        resultId: created.handle.id,
        hunks: { 'a.txt': [aFile.hunks[1].hunkId] },
      });
      assert.equal(unconfirmed.ok, false);
      assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');

      const cpStore = createFileCheckpointStore({ projectRoot: root, userDataPath: userData, isGitRepo: true });

      // Apply ONLY the second hunk of a.txt -> state becomes partially_applied
      const part1 = await manager.applyPartial({
        projectPath: root,
        resultId: created.handle.id,
        hunks: { 'a.txt': [aFile.hunks[1].hunkId] },
        confirmed: true,
        fileCheckpointStore: cpStore,
      });
      assert.equal(part1.ok, true, part1.error);
      assert.equal(part1.result.state, 'partially_applied');
      assert.ok(part1.checkpointId);
      const aAfter1 = fs.readFileSync(path.join(root, 'a.txt'), 'utf8');
      assert.equal(aAfter1.includes('line 2 WORKTREE'), false);
      assert.equal(aAfter1.includes('line 23 WORKTREE'), true);

      // Partial verify hook
      const verified = await manager.verifyPartial({
        projectPath: root,
        resultId: created.handle.id,
        runVerify: async () => ({ ok: true, passed: true }),
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.partialVerifyStatus, 'passed');

      // Now induce a conflict in main workspace on b.txt line 2 and apply b.txt via 3-way merge
      fs.writeFileSync(path.join(root, 'b.txt'), 'b1-dirty\nb2-MAIN-EDIT\nb3\n', 'utf8');
      const part2 = await manager.applyPartial({
        projectPath: root,
        resultId: created.handle.id,
        files: ['b.txt'],
        strategy: '3way',
        confirmed: true,
        fileCheckpointStore: cpStore,
      });
      assert.equal(part2.ok, true, part2.error);
      assert.equal(part2.hasConflicts, true);
      assert.equal(part2.result.state, 'conflict');
      const bConflictText = fs.readFileSync(path.join(root, 'b.txt'), 'utf8');
      assert.ok(bConflictText.includes('<<<<<<< '));

      // Resolve conflict by choosing theirs
      const resolved = await manager.resolveConflict({
        projectPath: root,
        resultId: created.handle.id,
        filePath: 'b.txt',
        strategy: 'theirs',
        confirmed: true,
        fileCheckpointStore: cpStore,
      });
      assert.equal(resolved.ok, true, resolved.error);
      assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'b1-dirty\nb2-WORKTREE\nb3\n');
      assert.equal(resolved.result.state, 'partially_applied');

      // Discard remaining hunk of a.txt -> settles worktree and cleans up
      const disc = await manager.discardPartial({
        projectPath: root,
        resultId: created.handle.id,
        hunks: { 'a.txt': [aFile.hunks[0].hunkId] },
      });
      assert.equal(disc.ok, true, disc.error);
      assert.equal(disc.result.state, 'applied_cleanup_pending');

      // Verify FileCheckpoint undo rolls back part1 on a.txt cleanly
      const undone = executeRestore(cpStore, part1.checkpointId, { direction: 'undo', confirmed: true });
      assert.equal(undone.ok, true, undone.error);
      assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8').includes('line 23 WORKTREE'), false);

      // Main .git/index still untouched
      assert.equal(git(root, ['write-tree']), indexBefore);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
