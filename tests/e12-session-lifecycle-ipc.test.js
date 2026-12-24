'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCompactArchiveStore } = require('../src/ai/compact-archive-store');
const { createRunCheckpointStore, CHECKPOINT_STATUS } = require('../src/ai/run-checkpoint-store');
const { createSessionLifecycleController } = require('../src/ai/session-lifecycle-ipc');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e12-lifecycle-ipc-'));
}

function sampleSession(overrides = {}) {
  return {
    id: 's_demo_1',
    title: '核心排查会话',
    kind: 'task',
    identityType: 'ai',
    agentMode: 'agent',
    projectId: 'proj_1',
    updatedAt: 1730000000000,
    messages: [
      { id: 'm1', role: 'user', content: '检查 Redis 缓存穿透问题', createdAt: 1730000000100 },
      { id: 'm2', role: 'assistant', content: '已定位到 BloomFilter 阈值配置偏低', createdAt: 1730000000200 },
    ],
    ...overrides,
  };
}

test('T6 export: bundle requires explicit confirmation; json defaults to v2', async () => {
  const dir = makeTmpDir();
  try {
    const controller = createSessionLifecycleController({
      compactArchiveStore: createCompactArchiveStore({ userDataPath: dir }),
      runCheckpointStore: createRunCheckpointStore({ userDataPath: dir }),
    });

    const denied = await controller.handleExport({ format: 'bundle', session: sampleSession() });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'EXPORT_BUNDLE_CONFIRM_REQUIRED');

    const jsonRes = await controller.handleExport({ format: 'json', session: sampleSession() });
    assert.equal(jsonRes.ok, true);
    const parsedJson = JSON.parse(jsonRes.content);
    assert.equal(parsedJson.version, 2);
    assert.equal(parsedJson.attachmentMode, 'metadata_only');

    const bundleRes = await controller.handleExport({
      format: 'bundle',
      includeAttachmentsConfirmed: true,
      session: sampleSession(),
    });
    assert.equal(bundleRes.ok, true);
    const parsedBundle = JSON.parse(bundleRes.content);
    assert.equal(parsedBundle.version, 2);
    assert.equal(parsedBundle.attachmentMode, 'embedded_bundle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T6 import: two-step preview -> commit enforces sender isolation, single-use, and active-run replace block', async () => {
  const dir = makeTmpDir();
  try {
    let activeRun = null;
    const events = [];
    const controller = createSessionLifecycleController({
      compactArchiveStore: createCompactArchiveStore({ userDataPath: dir }),
      runCheckpointStore: createRunCheckpointStore({ userDataPath: dir }),
      getActiveForegroundRun: () => activeRun,
      emitSessionEvent: (ev) => events.push(ev),
    });

    const exported = await controller.handleExport({ format: 'json', session: sampleSession() });
    assert.equal(exported.ok, true);

    const preview = await controller.handleImportPreview(101, {
      rawText: exported.content,
      existingSessions: [sampleSession()],
    });
    assert.equal(preview.ok, true);
    assert.ok(preview.previewId);
    assert.equal(preview.conflicts.hasIdConflict, true);

    // Cross-sender rejected without consuming or with forbidden error
    const wrongSender = await controller.handleImportCommit(202, {
      previewId: preview.previewId,
      conflictStrategy: 'copy_new_id',
    });
    assert.equal(wrongSender.ok, false);
    assert.equal(wrongSender.code, 'SESSION_IMPORT_PREVIEW_FORBIDDEN');

    // Valid sender commits with copy_new_id (zero-permission: projectId must be null)
    const committed = await controller.handleImportCommit(101, {
      previewId: preview.previewId,
      conflictStrategy: 'copy_new_id',
    });
    assert.equal(committed.ok, true);
    assert.equal(committed.action, 'imported');
    assert.equal(committed.session.projectId, null);
    assert.notEqual(committed.session.id, 's_demo_1');
    assert.equal(committed.session.lineage.kind, 'import');
    assert.ok(events.some((e) => e.type === 'session-imported'));

    // Single-use: second commit with same previewId fails
    const replay = await controller.handleImportCommit(101, { previewId: preview.previewId });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'SESSION_IMPORT_PREVIEW_EXPIRED');

    // Replace blocked when conflicting session is running
    activeRun = { runId: 'r1', sessionId: 's_demo_1', senderId: 101 };
    const preview2 = await controller.handleImportPreview(101, {
      rawText: exported.content,
      existingSessions: [sampleSession()],
    });
    const blockedReplace = await controller.handleImportCommit(101, {
      previewId: preview2.previewId,
      conflictStrategy: 'replace',
    });
    assert.equal(blockedReplace.ok, false);
    assert.equal(blockedReplace.code, 'SESSION_IMPORT_ACTIVE_CONFLICT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T6 duplicate, branch, search (including compact archives), and archive restore', async () => {
  const dir = makeTmpDir();
  try {
    const archiveStore = createCompactArchiveStore({ userDataPath: dir });
    const savedArchive = archiveStore.saveArchive({
      sessionId: 's_demo_1',
      compactMode: 'manual',
      summary: '压缩摘要',
      originalMessages: [
        { id: 'm_old_1', role: 'user', content: '归档中的专属关键词 QUANTUM_ANCHOR_99', createdAt: 1729999000000 },
      ],
    });

    const controller = createSessionLifecycleController({
      compactArchiveStore: archiveStore,
      runCheckpointStore: createRunCheckpointStore({ userDataPath: dir }),
    });

    const dup = await controller.handleDuplicate({ session: sampleSession() });
    assert.equal(dup.ok, true);
    assert.equal(dup.session.lineage.kind, 'duplicate');
    assert.equal(dup.session.messages.length, 2);

    const br = await controller.handleBranch({ session: sampleSession(), messageId: 'm1' });
    assert.equal(br.ok, true);
    assert.equal(br.session.lineage.kind, 'branch');
    assert.equal(br.session.lineage.parentMessageId, 'm1');
    assert.equal(br.session.messages.length, 1);

    const searchRes = controller.handleSearch({
      sessions: [sampleSession()],
      query: 'QUANTUM_ANCHOR_99',
      includeArchives: true,
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0].source, 'compact_archive');
    assert.equal(searchRes.hits[0].archiveId, savedArchive.archiveId);

    const listRes = controller.handleCompactArchiveList({ sessionId: 's_demo_1' });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.archives.length, 1);

    const restoreRes = controller.handleCompactArchiveRestore({
      session: sampleSession(),
      archiveId: savedArchive.archiveId,
      mode: 'branch_restore',
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.mode, 'branch_restore');
    assert.equal(restoreRes.restoredCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T6 runtime compact queue and checkpoint reconcile/resume gating', () => {
  const dir = makeTmpDir();
  try {
    const checkpointStore = createRunCheckpointStore({ userDataPath: dir });
    checkpointStore.save({
      sessionId: 's_demo_1',
      runId: 'run_crash',
      status: CHECKPOINT_STATUS.RUNNING,
      turn: 3,
      bindingFingerprint: 'p1|prov|m1',
      pendingTool: { tool: 'write_file', phase: 'before_execute', targetPath: 'src/a.js' },
    });
    checkpointStore.hydrateOnStartup();

    const queued = [];
    const controller = createSessionLifecycleController({
      compactArchiveStore: createCompactArchiveStore({ userDataPath: dir }),
      runCheckpointStore: checkpointStore,
      getActiveForegroundRun: () => ({ runId: 'run_live', sessionId: 's_demo_1', senderId: 7 }),
      queueRuntimeCompactForRun: (req) => { queued.push(req); return true; },
    });

    // Wrong sender blocked
    const badQueue = controller.handleRequestRuntimeCompact(8, { sessionId: 's_demo_1' });
    assert.equal(badQueue.ok, false);
    assert.equal(badQueue.code, 'RUN_LEASE_FORBIDDEN');

    // Valid sender queues runtime compact
    const goodQueue = controller.handleRequestRuntimeCompact(7, { sessionId: 's_demo_1', keepGroups: 3 });
    assert.equal(goodQueue.ok, true);
    assert.equal(goodQueue.queued, true);
    assert.equal(queued.length, 1);

    // Checkpoint resume blocked before reconcile
    const blockedResume = controller.handleCheckpointResume({
      sessionId: 's_demo_1',
      confirmedReconcile: true,
      currentBindingFingerprint: 'p1|prov|m1',
    });
    assert.equal(blockedResume.ok, false);
    assert.equal(blockedResume.code, 'CHECKPOINT_RECONCILE_REQUIRED');

    // Reconcile then resume
    const rec = controller.handleCheckpointReconcile({
      sessionId: 's_demo_1',
      currentBindingFingerprint: 'p1|prov|m1',
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.report.readOnly, true);

    const resumed = controller.handleCheckpointResume({
      sessionId: 's_demo_1',
      confirmedReconcile: true,
      currentBindingFingerprint: 'p1|prov|m1',
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.replayTools, false);
    assert.match(resumed.resumePrompt, /恢复上下文/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
