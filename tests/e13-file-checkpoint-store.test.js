'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createFileCheckpointStore,
  isSensitiveRelPath,
  CHECKPOINT_OWNER,
} = require('../src/ai/file-checkpoint-store');
const { renamePath } = require('../src/ai/project-fs');
const { clampFileCheckpointSettings, DEFAULT_SETTINGS } = require('../src/ai/settings');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Phase E13 T1: file-checkpoint-store, settings & renamePath', () => {
  it('clamps E13 settings within documented bounds', () => {
    const s = clampFileCheckpointSettings({
      fileCheckpointEnabled: false,
      fileCheckpointMaxPerProject: 9999,
      fileCheckpointMaxBytes: 100,
      fileCheckpointMaxFileBytes: 999999999,
      fileCheckpointRetentionDays: 0,
      worktreeAllowDirtyBase: false,
    });
    assert.equal(s.fileCheckpointEnabled, false);
    assert.equal(s.fileCheckpointMaxPerProject, 300);
    assert.equal(s.fileCheckpointMaxBytes, 16 * 1024 * 1024);
    assert.equal(s.fileCheckpointMaxFileBytes, 16 * 1024 * 1024);
    assert.equal(s.fileCheckpointRetentionDays, 1);
    assert.equal(s.worktreeAllowDirtyBase, false);
    assert.equal(DEFAULT_SETTINGS.fileCheckpointMaxPerProject, 50);
    assert.equal(DEFAULT_SETTINGS.worktreeAllowDirtyBase, true);
  });

  it('captures text, supported binary, skips oversize/unsupported binary and sensitive files', () => {
    const project = makeTempDir('e13-proj-');
    const userData = makeTempDir('e13-ud-');
    try {
      fs.writeFileSync(path.join(project, 'a.txt'), 'hello v1\n', 'utf8');
      // PNG binary (with NUL bytes)
      const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      fs.writeFileSync(path.join(project, 'logo.png'), pngBuf);
      // Unsupported binary extension
      fs.writeFileSync(path.join(project, 'raw.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      // Oversize file (limit 2048)
      fs.writeFileSync(path.join(project, 'big.txt'), 'x'.repeat(4096), 'utf8');
      // Sensitive file
      fs.writeFileSync(path.join(project, '.env'), 'API_KEY=sk-secret-value-12345\n', 'utf8');
      assert.equal(isSensitiveRelPath('.env'), true);
      assert.equal(isSensitiveRelPath('.env.example'), false);
      assert.equal(isSensitiveRelPath('certs/server.pem'), true);

      const store = createFileCheckpointStore({
        projectRoot: project,
        userDataPath: userData,
        isGitRepo: false,
        settings: { fileCheckpointMaxFileBytes: 2048 },
      });

      const tx = store.beginTransaction({ sessionId: 's1', source: 'agent_turn', label: 't1' });
      const eText = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'a.txt', preExistingDirty: true });
      const ePng = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'logo.png' });
      const eBin = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'raw.bin' });
      const eBig = store.recordBefore(tx.checkpointId, { op: 'modify', path: 'big.txt' });
      const eEnv = store.recordBefore(tx.checkpointId, { op: 'modify', path: '.env' });

      fs.writeFileSync(path.join(project, 'a.txt'), 'hello v2\n', 'utf8');
      store.recordAfter(tx.checkpointId, eText.entryId);
      store.recordAfter(tx.checkpointId, ePng.entryId);
      store.recordAfter(tx.checkpointId, eBin.entryId);
      store.recordAfter(tx.checkpointId, eBig.entryId);
      store.recordAfter(tx.checkpointId, eEnv.entryId);
      const committed = store.commitTransaction(tx.checkpointId);

      assert.equal(committed.state, 'committed');
      const loaded = store.get(tx.checkpointId);
      const byPath = new Map(loaded.entries.map((e) => [e.path, e]));

      assert.equal(byPath.get('a.txt').snapshotStatus, 'captured');
      assert.equal(byPath.get('a.txt').preExistingDirty, true);
      assert.equal(store.readBlob(byPath.get('a.txt').before.blobRef).toString('utf8'), 'hello v1\n');
      assert.equal(store.readBlob(byPath.get('a.txt').after.blobRef).toString('utf8'), 'hello v2\n');

      assert.equal(byPath.get('logo.png').snapshotStatus, 'captured');
      assert.equal(byPath.get('logo.png').isBinary, true);
      assert.deepEqual(store.readBlob(byPath.get('logo.png').before.blobRef), pngBuf);

      assert.equal(byPath.get('raw.bin').snapshotStatus, 'skipped_unsupported_binary');
      assert.equal(byPath.get('raw.bin').before.blobRef, null);

      assert.equal(byPath.get('big.txt').snapshotStatus, 'skipped_oversize');
      assert.equal(byPath.get('big.txt').before.blobRef, null);

      assert.equal(byPath.get('.env').snapshotStatus, 'skipped_sensitive');
      assert.equal(byPath.get('.env').before.blobRef, null);

      // Verify secret string never appears anywhere in checkpoint storage
      const allFiles = [];
      const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, ent.name);
          if (ent.isDirectory()) walk(full);
          else allFiles.push(full);
        }
      };
      walk(store.rootDir);
      for (const f of allFiles) {
        const raw = fs.readFileSync(f, 'utf8');
        assert.equal(raw.includes('sk-secret-value-12345'), false, `secret leaked in ${f}`);
      }
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('marks leftover open transactions as aborted_needs_inspect on startup hydration', () => {
    const project = makeTempDir('e13-hyd-');
    const userData = makeTempDir('e13-ud-');
    try {
      fs.writeFileSync(path.join(project, 'f.txt'), 'orig', 'utf8');
      const store = createFileCheckpointStore({ projectRoot: project, userDataPath: userData, isGitRepo: false });
      const openTx = store.beginTransaction({ sessionId: 's1', source: 'agent_turn' });
      store.recordBefore(openTx.checkpointId, { op: 'modify', path: 'f.txt' });
      // Simulate crash before commit
      const store2 = createFileCheckpointStore({ projectRoot: project, userDataPath: userData, isGitRepo: false });
      const hydrated = store2.hydrateOnStartup();
      assert.equal(hydrated.recovered, 1);
      assert.deepEqual(hydrated.abortedIds, [openTx.checkpointId]);
      assert.equal(store2.get(openTx.checkpointId).state, 'aborted_needs_inspect');
      assert.equal(fs.readFileSync(path.join(project, 'f.txt'), 'utf8'), 'orig');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('enforces manifest ownership and protects open/pinned checkpoints during quota prune', () => {
    const project = makeTempDir('e13-own-');
    const foreignDir = makeTempDir('e13-foreign-');
    const userData = makeTempDir('e13-ud-');
    try {
      fs.writeFileSync(path.join(foreignDir, 'important.txt'), 'do not touch', 'utf8');
      const badStore = createFileCheckpointStore({ projectRoot: project, storageRoot: foreignDir, isGitRepo: false });
      assert.throws(() => badStore.prune(), (err) => err.code === 'CHECKPOINT_OWNERSHIP_INVALID');
      assert.equal(fs.readFileSync(path.join(foreignDir, 'important.txt'), 'utf8'), 'do not touch');

      const store = createFileCheckpointStore({
        projectRoot: project,
        userDataPath: userData,
        isGitRepo: false,
        settings: { fileCheckpointMaxPerProject: 2 },
      });
      const t1 = store.beginTransaction({ label: 'pinned', pinned: true, now: 1000 });
      store.commitTransaction(t1.checkpointId, { now: 1000, autoPrune: false });
      const t2 = store.beginTransaction({ label: 'old-evictable', now: 2000 });
      store.commitTransaction(t2.checkpointId, { now: 2000, autoPrune: false });
      const t3 = store.beginTransaction({ label: 'open-protected', now: 3000 });
      const t4 = store.beginTransaction({ label: 'newest', now: 4000 });
      store.commitTransaction(t4.checkpointId, { now: 4000, autoPrune: false });

      const pruned = store.prune({ maxKeep: 1, now: 5000 });
      assert.equal(pruned.removedCheckpoints, 1);
      assert.equal(store.get(t2.checkpointId), null);
      assert.ok(store.get(t1.checkpointId)); // pinned kept
      assert.ok(store.get(t3.checkpointId)); // open kept
      assert.ok(store.get(t4.checkpointId)); // newest kept
      const manifest = JSON.parse(fs.readFileSync(path.join(store.rootDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.owner, CHECKPOINT_OWNER);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(foreignDir, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('renamePath renames safely within root and rejects overwrite or escape', () => {
    const project = makeTempDir('e13-ren-');
    try {
      fs.writeFileSync(path.join(project, 'old.txt'), 'abc', 'utf8');
      fs.writeFileSync(path.join(project, 'exists.txt'), 'keep', 'utf8');
      assert.throws(() => renamePath(project, 'old.txt', 'exists.txt'), /目标路径已存在/);
      assert.throws(() => renamePath(project, 'old.txt', '../escape.txt'));
      const res = renamePath(project, 'old.txt', 'sub/new.txt');
      assert.equal(res.oldPath, 'old.txt');
      assert.equal(res.path, 'sub/new.txt');
      assert.equal(fs.existsSync(path.join(project, 'old.txt')), false);
      assert.equal(fs.readFileSync(path.join(project, 'sub/new.txt'), 'utf8'), 'abc');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
