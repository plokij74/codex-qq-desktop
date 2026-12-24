'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const E12Ui = require('../src/renderer/e12-session-tools-ui');

test('E12 UI pure formatters cover lineage, search meta, checkpoint banner, and import preview', () => {
  assert.equal(E12Ui.formatLineageBadge(null), '');
  assert.match(E12Ui.formatLineageBadge({ kind: 'import', parentSessionId: 's_origin_123456' }), /导入会话/);
  assert.match(E12Ui.formatLineageBadge({ kind: 'branch', parentMessageId: 'm_anchor_1' }), /消息分支/);
  assert.match(E12Ui.formatLineageBadge({ kind: 'archive_restore', parentSessionId: 's1' }), /归档恢复/);

  const meta = E12Ui.formatSearchHitMeta({
    source: 'compact_archive',
    role: 'assistant',
    partType: 'text',
    timestamp: 1700000000000,
  });
  assert.match(meta, /压缩归档/);
  assert.match(meta, /助手/);

  // Uncertain side-effect checkpoint cannot resume directly until reconciled
  const unReconciled = E12Ui.formatCheckpointBanner({
    status: 'uncertain_side_effect',
    pendingTool: { tool: 'write_file' },
  });
  assert.equal(unReconciled.isUncertain, true);
  assert.equal(unReconciled.canResumeDirectly, false);
  assert.match(unReconciled.text, /write_file/);

  const reconciled = E12Ui.formatCheckpointBanner({
    status: 'uncertain_side_effect',
    pendingTool: { tool: 'write_file' },
    reconciledAt: 1700000010000,
    reconcileReport: { git: { available: true, dirty: true, entries: [{ path: 'a.js' }] } },
  });
  assert.equal(reconciled.canResumeDirectly, true);
  assert.match(reconciled.reconcileSummary, /Git 改动 1 项/);

  // Completed checkpoints do not show a banner
  assert.equal(E12Ui.formatCheckpointBanner({ status: 'completed' }), null);

  // Import preview model forbids replace when conflicting session is active
  const activeConflict = E12Ui.buildImportPreviewModel({
    previewId: 'pv_1',
    version: 2,
    attachmentMode: 'bundle',
    sessionSummary: { title: 'Demo', messageCount: 4, compactSummaryCount: 1 },
    conflicts: { hasIdConflict: true, conflictingSessionActive: true },
    attachmentsSummary: { bundleItemCount: 2, unavailableAttachmentCount: 0 },
    warnings: ['w1'],
  });
  assert.equal(activeConflict.canReplace, false);
  assert.equal(activeConflict.bundleItemCount, 2);
  assert.match(activeConflict.conflictText, /禁止覆盖/);
});

test('E12 UI controller handles session:event and checkpoint lifecycle without DOM crashes', async () => {
  const listeners = [];
  const toasts = [];
  const filled = [];
  const ctrl = E12Ui.create({
    document: null,
    api: {
      sessions: {
        listCheckpoints: async () => ({
          ok: true,
          checkpoints: [{
            sessionId: 's1',
            status: 'interrupted',
            turn: 2,
            reconciledAt: null,
          }],
        }),
        resumeCheckpoint: async () => ({ ok: true, resumePrompt: '[断点续跑上下文]' }),
        requestRuntimeCompact: async () => ({ ok: true, queued: true, message: '已排队' }),
        onEvent: (cb) => {
          listeners.push(cb);
          return () => { listeners.length = 0; };
        },
      },
    },
    getActiveSession: () => ({ id: 's1', title: 'S1' }),
    fillComposer: (text) => filled.push(text),
    toast: (msg) => toasts.push(msg),
  });

  await ctrl.refreshCheckpoints();
  const queued = await ctrl.queueRuntimeCompact({ id: 's1' });
  assert.equal(queued, true);
  assert.ok(toasts.some((t) => /已排队/.test(t)));

  // Runtime-compacted event triggers toast
  assert.equal(listeners.length, 1);
  listeners[0]({ type: 'runtime-compacted', compactedCount: 6 });
  assert.ok(toasts.some((t) => /6/.test(t)));

  ctrl.destroy();
  assert.equal(listeners.length, 0);
});
