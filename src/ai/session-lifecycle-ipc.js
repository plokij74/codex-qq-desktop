/**
 * Phase E12 Session Lifecycle IPC Controller (G20 / G21)
 *
 * Isolates all E12 session lifecycle orchestration (v2/bundle export,
 * two-step import preview/commit, duplicate/branch, full-text search,
 * compact archive list/get/restore, queued runtime compact, and restart
 * checkpoint reconcile/resume/dismiss) into a testable factory wired from `src/main.js`.
 */
'use strict';

const fs = require('fs');
const {
  exportSessionMarkdown,
  exportSessionJson,
  exportSessionJsonV2,
  exportSessionBundle,
  defaultExportFilename,
} = require('./session-export');
const {
  IMPORT_LIMITS,
  parseAndValidateImportText,
  buildImportedSession,
  createImportPreviewRegistry,
} = require('./session-import');
const { createBranchedSession } = require('./session-branch');
const { searchSessions } = require('./session-search');
const { planArchiveRestore } = require('./compact-archive-store');

const PREVIEW_TTL_MS = 5 * 60 * 1000;

function senderKey(senderId) {
  return senderId == null ? 'default' : String(senderId);
}

function normalizeConflictStrategy(raw) {
  if (raw === 'duplicate') return 'copy_new_id';
  if (raw === 'copy_new_id' || raw === 'replace' || raw === 'skip') return raw;
  return 'copy_new_id';
}

function resolveAttachmentNamespace(attachmentStore, session, explicitNamespace) {
  if (explicitNamespace) return explicitNamespace;
  if (session?.namespaceRef) return session.namespaceRef;
  if (!attachmentStore || !session?.id || typeof attachmentStore.getNamespace !== 'function') return null;
  try {
    const ns = attachmentStore.getNamespace({ sessionId: session.id });
    return ns?.namespaceRef || null;
  } catch {
    return null;
  }
}

function createSessionLifecycleController({
  compactArchiveStore,
  runCheckpointStore,
  getAttachmentStore = () => null,
  getBackgroundTaskStore = () => null,
  getActiveForegroundRun = () => null,
  queueRuntimeCompactForRun = null,
  emitSessionEvent = () => {},
  showSaveDialog = null,
  showOpenDialog = null,
  getSettings = () => ({}),
  previewTtlMs = PREVIEW_TTL_MS,
} = {}) {
  const previewRegistry = createImportPreviewRegistry({ ttlMs: previewTtlMs });

  async function handleExport(payload = {}) {
    try {
      const format = ['json', 'bundle', 'md'].includes(payload.format) ? payload.format : 'md';
      const session = payload.session && typeof payload.session === 'object' ? payload.session : {};

      if (format === 'bundle' && payload.includeAttachmentsConfirmed !== true) {
        return {
          ok: false,
          code: 'EXPORT_BUNDLE_CONFIRM_REQUIRED',
          error: '导出包含附件包前必须明确确认（includeAttachmentsConfirmed）。',
        };
      }

      let content;
      let attachmentExportSummary = null;
      if (format === 'bundle') {
        const attachmentStore = getAttachmentStore();
        let attachmentItems = [];
        let omitted = [];
        const locator = resolveAttachmentNamespace(attachmentStore, session, payload.sourceNamespace);
        if (attachmentStore && typeof attachmentStore.exportNamespaceBundle === 'function' && locator) {
          try {
            const exported = await attachmentStore.exportNamespaceBundle(locator, {
              attachmentIds: payload.attachmentIds,
              maxItems: payload.maxAttachmentItems,
              maxRawBytes: payload.maxAttachmentBytes,
            });
            attachmentItems = Array.isArray(exported?.items) ? exported.items : [];
            omitted = Array.isArray(exported?.omitted) ? exported.omitted : [];
            attachmentExportSummary = {
              exportedCount: attachmentItems.length,
              omittedCount: omitted.length,
              totalBytes: Number(exported?.totalBytes) || 0,
            };
          } catch {
            attachmentItems = [];
            omitted = [];
          }
        }
        content = exportSessionBundle(session, { attachmentItems, omitted });
      } else if (format === 'json') {
        content = payload.schemaVersion === 1
          ? exportSessionJson(session)
          : exportSessionJsonV2(session);
      } else {
        content = exportSessionMarkdown(session);
      }

      if (typeof showSaveDialog !== 'function') {
        return { ok: true, content, bytes: Buffer.byteLength(content, 'utf8'), format, attachmentExportSummary };
      }

      const result = await showSaveDialog({
        title: format === 'bundle' ? '导出会话与附件包' : '导出会话',
        defaultPath: defaultExportFilename(session, format),
        filters: format === 'md'
          ? [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }]
          : [{ name: 'JSON', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(result.filePath, content, 'utf8');
      return {
        ok: true,
        path: result.filePath,
        bytes: Buffer.byteLength(content, 'utf8'),
        format,
        attachmentExportSummary,
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'SESSION_EXPORT_FAILED', error: err?.message || '导出失败' };
    }
  }

  async function handleImportPreview(senderId, payload = {}) {
    try {
      let rawText = typeof payload.rawText === 'string' ? payload.rawText : null;
      let fileName = typeof payload.fileName === 'string' ? payload.fileName : '';

      if (rawText == null) {
        if (typeof showOpenDialog !== 'function') {
          return { ok: false, code: 'IMPORT_SOURCE_REQUIRED', error: '请选择要导入的会话 JSON 文件。' };
        }
        const picked = await showOpenDialog({
          title: '选择要导入的会话文件',
          properties: ['openFile'],
          filters: [{ name: 'Session JSON', extensions: ['json'] }],
        });
        if (picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths[0]) {
          return { ok: false, canceled: true };
        }
        const filePath = picked.filePaths[0];
        const stat = fs.statSync(filePath);
        if (stat.size > IMPORT_LIMITS.MAX_FILE_BYTES) {
          return {
            ok: false,
            code: 'SESSION_IMPORT_LIMIT',
            error: `导入文件超过上限 (${IMPORT_LIMITS.MAX_FILE_BYTES} bytes)。`,
          };
        }
        rawText = fs.readFileSync(filePath, 'utf8');
        fileName = filePath.split(/[\\/]/).pop() || '';
      }

      const activeRun = getActiveForegroundRun();
      const existingSessions = (Array.isArray(payload.existingSessions) ? payload.existingSessions : []).map((s) => {
        if (!s || typeof s !== 'object') return s;
        const isActive = Boolean(s.active || (activeRun && activeRun.sessionId && activeRun.sessionId === s.id));
        return isActive ? { ...s, active: true } : s;
      });

      const validated = parseAndValidateImportText(rawText, { existingSessions });
      const registered = previewRegistry.register(validated, { senderId: senderKey(senderId) });

      return {
        ok: true,
        ...registered,
        fileName,
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'IMPORT_PREVIEW_FAILED', error: err?.message || '导入预览失败' };
    }
  }

  async function handleImportCommit(senderId, payload = {}) {
    try {
      const previewId = String(payload.previewId || '');
      const validated = previewRegistry.consume(previewId, { senderId: senderKey(senderId) });
      const conflictStrategy = normalizeConflictStrategy(payload.conflictStrategy);

      // Re-check live active foreground run against replace target
      const activeRun = getActiveForegroundRun();
      const conflictId = validated.conflicts?.conflictingSessionId || null;
      if (conflictStrategy === 'replace' && conflictId && activeRun && activeRun.sessionId === conflictId) {
        return {
          ok: false,
          code: 'SESSION_IMPORT_ACTIVE_CONFLICT',
          error: '目标会话正在运行，禁止覆盖导入；请改用复制为新会话或等待运行结束。',
        };
      }

      // First materialize target session (to get final isolated sessionId), then import bundle into isolated namespace
      const initial = buildImportedSession(validated, {
        conflictStrategy,
        degradedAttachments: validated.bundle?.degradedItems || [],
      });

      if (initial.skipped || !initial.session) {
        return {
          ok: true,
          action: 'skipped',
          skipped: true,
          reason: initial.reason || 'conflict',
          existingSessionId: initial.existingSessionId || null,
          session: null,
          warnings: validated.warnings || [],
          attachmentRestore: { restored: 0, degraded: 0 },
        };
      }

      let finalSession = initial.session;
      let attachmentRestore = { restored: 0, degraded: validated.bundle?.degradedItems?.length || 0, namespaceRef: null };
      const attachmentStore = getAttachmentStore();
      const shouldRestoreBundle = payload.restoreAttachments !== false;
      const bundleItems = Array.isArray(validated.bundle?.items) ? validated.bundle.items : [];

      if (
        shouldRestoreBundle
        && bundleItems.length > 0
        && attachmentStore
        && typeof attachmentStore.createNamespace === 'function'
        && typeof attachmentStore.importBundleAttachments === 'function'
      ) {
        try {
          const ns = attachmentStore.createNamespace({ sessionId: finalSession.id });
          const imported = await attachmentStore.importBundleAttachments({
            namespace: ns.namespaceRef,
            sessionId: finalSession.id,
            items: bundleItems,
          });
          const mergedDegraded = [
            ...(validated.bundle?.degradedItems || []),
            ...(imported.degraded || []),
          ];
          const rebuilt = buildImportedSession(validated, {
            conflictStrategy,
            attachmentIdMap: imported.idMap || {},
            degradedAttachments: mergedDegraded,
          });
          if (rebuilt.session) {
            finalSession = {
              ...rebuilt.session,
              id: finalSession.id,
              namespaceRef: ns.namespaceRef,
              messages: rebuilt.session.messages.map((m) => ({ ...m, sessionId: finalSession.id })),
            };
          }
          attachmentRestore = {
            restored: imported.imported?.length || 0,
            degraded: mergedDegraded.length,
            namespaceRef: ns.namespaceRef,
          };
        } catch {
          attachmentRestore = { restored: 0, degraded: bundleItems.length, namespaceRef: null };
        }
      }

      emitSessionEvent({
        type: 'session-imported',
        action: initial.action,
        sessionId: finalSession.id,
        title: finalSession.title,
      });

      return {
        ok: true,
        action: initial.action,
        skipped: false,
        session: finalSession,
        replacedSessionId: initial.action === 'replaced' ? finalSession.id : null,
        warnings: validated.warnings || [],
        attachmentRestore,
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'IMPORT_COMMIT_FAILED', error: err?.message || '导入执行失败' };
    }
  }

  async function handleDuplicate(payload = {}) {
    try {
      const session = payload.session;
      const attachmentStore = getAttachmentStore();
      const sourceNamespace = resolveAttachmentNamespace(attachmentStore, session, payload.sourceNamespace);
      const result = await createBranchedSession({
        session,
        mode: 'duplicate',
        title: payload.title,
        cloneAttachments: payload.cloneAttachments !== false,
        attachmentStore,
        sourceNamespace,
      });
      emitSessionEvent({
        type: 'session-duplicated',
        sourceSessionId: session?.id || null,
        sessionId: result.session.id,
        title: result.session.title,
      });
      return {
        ok: true,
        session: result.session,
        namespaceRef: result.namespaceRef,
        clonedAttachments: result.clonedAttachments,
        degradedAttachments: result.degradedAttachments,
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'SESSION_DUPLICATE_FAILED', error: err?.message || '复制会话失败' };
    }
  }

  async function handleBranch(payload = {}) {
    try {
      const session = payload.session;
      const branchAtMessageId = String(payload.branchAtMessageId || payload.messageId || '');
      const attachmentStore = getAttachmentStore();
      const sourceNamespace = resolveAttachmentNamespace(attachmentStore, session, payload.sourceNamespace);
      const result = await createBranchedSession({
        session,
        mode: 'branch',
        branchAtMessageId,
        title: payload.title,
        cloneAttachments: payload.cloneAttachments !== false,
        attachmentStore,
        sourceNamespace,
      });
      emitSessionEvent({
        type: 'session-branched',
        sourceSessionId: session?.id || null,
        sessionId: result.session.id,
        branchAtMessageId,
        title: result.session.title,
      });
      return {
        ok: true,
        session: result.session,
        namespaceRef: result.namespaceRef,
        clonedAttachments: result.clonedAttachments,
        degradedAttachments: result.degradedAttachments,
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'SESSION_BRANCH_FAILED', error: err?.message || '创建分支失败' };
    }
  }

  function handleSearch(payload = {}) {
    try {
      const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      const includeArchives = payload.includeArchives !== false;
      const archivesBySession = includeArchives && compactArchiveStore
        ? compactArchiveStore.getAllArchivesBySession()
        : {};
      const result = searchSessions({
        sessions,
        archivesBySession,
        query: payload.query || '',
        filters: payload.filters || {},
        includeArchives,
        limit: payload.limit,
      });
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, code: err?.code || 'SESSION_SEARCH_FAILED', error: err?.message || '全文搜索失败' };
    }
  }

  function handleCompactArchiveList(payload = {}) {
    try {
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return { ok: true, archives: [] };
      const archives = compactArchiveStore ? compactArchiveStore.listArchives(sessionId) : [];
      return { ok: true, archives };
    } catch (err) {
      return { ok: false, code: err?.code || 'ARCHIVE_LIST_FAILED', error: err?.message || '读取归档列表失败' };
    }
  }

  function handleCompactArchiveGet(payload = {}) {
    try {
      const sessionId = String(payload.sessionId || '');
      const archiveId = String(payload.archiveId || '');
      if (!sessionId || !archiveId) {
        return { ok: false, code: 'ARCHIVE_NOT_FOUND', error: '缺少归档标识' };
      }
      const archive = compactArchiveStore ? compactArchiveStore.getArchive(sessionId, archiveId) : null;
      if (!archive) return { ok: false, code: 'ARCHIVE_NOT_FOUND', error: '压缩归档不存在或已过期清理' };
      return { ok: true, archive };
    } catch (err) {
      return { ok: false, code: err?.code || 'ARCHIVE_GET_FAILED', error: err?.message || '读取归档详情失败' };
    }
  }

  function handleCompactArchiveRestore(payload = {}) {
    try {
      const session = payload.session;
      const archiveId = String(payload.archiveId || '');
      const mode = payload.mode === 'replace_if_idle' ? 'replace_if_idle' : 'branch_restore';
      if (!session?.id || !archiveId) {
        return { ok: false, code: 'COMPACT_RESTORE_INVALID', error: '缺少会话或归档标识' };
      }
      const archive = compactArchiveStore ? compactArchiveStore.getArchive(session.id, archiveId) : null;
      if (!archive) {
        return { ok: false, code: 'COMPACT_ARCHIVE_NOT_FOUND', error: '压缩归档不存在或已被配额淘汰' };
      }
      const activeRun = getActiveForegroundRun();
      const isActiveRun = Boolean(activeRun && activeRun.sessionId === session.id);
      const plan = planArchiveRestore({ session, archive, mode, isActiveRun });

      emitSessionEvent({
        type: 'compact-archive-restored',
        mode: plan.mode,
        sourceSessionId: session.id,
        sessionId: plan.mode === 'branch_restore' ? plan.session.id : session.id,
        archiveId,
        restoredCount: plan.restoredCount,
      });

      return { ok: true, ...plan };
    } catch (err) {
      return { ok: false, code: err?.code || 'COMPACT_RESTORE_FAILED', error: err?.message || '归档恢复失败' };
    }
  }

  function handleRequestRuntimeCompact(senderId, payload = {}) {
    const activeRun = getActiveForegroundRun();
    if (!activeRun) {
      return { ok: false, code: 'NO_ACTIVE_RUN', error: '当前没有运行中的前台任务。' };
    }
    if (activeRun.senderId != null && senderKey(activeRun.senderId) !== senderKey(senderId)) {
      return { ok: false, code: 'RUN_LEASE_FORBIDDEN', error: '无权控制其他窗口的运行任务。' };
    }
    if (payload.sessionId && activeRun.sessionId && String(payload.sessionId) !== String(activeRun.sessionId)) {
      return { ok: false, code: 'RUN_SESSION_MISMATCH', error: '请求压缩的会话与当前活跃运行会话不一致。' };
    }
    if (typeof queueRuntimeCompactForRun !== 'function') {
      return { ok: false, code: 'RUNTIME_COMPACT_UNSUPPORTED', error: '当前运行不支持运行中压缩排队。' };
    }
    const queued = queueRuntimeCompactForRun({
      sessionId: activeRun.sessionId,
      runId: activeRun.runId,
      keepGroups: payload.keepGroups,
    });
    emitSessionEvent({
      type: 'runtime-compact-queued',
      sessionId: activeRun.sessionId,
      runId: activeRun.runId,
      queued: Boolean(queued),
    });
    return {
      ok: true,
      queued: Boolean(queued),
      sessionId: activeRun.sessionId,
      runId: activeRun.runId,
      message: '已排队，将在下一个安全轮次边界执行运行中压缩。',
    };
  }

  function handleCheckpointList() {
    try {
      const checkpoints = runCheckpointStore ? runCheckpointStore.list() : [];
      return { ok: true, checkpoints };
    } catch (err) {
      return { ok: false, code: err?.code || 'CHECKPOINT_LIST_FAILED', error: err?.message || '获取检查点列表失败' };
    }
  }

  function handleCheckpointReconcile(payload = {}) {
    try {
      const sessionId = String(payload.sessionId || '');
      const res = runCheckpointStore.reconcile(sessionId, {
        projectPath: payload.projectPath,
        backgroundTaskStore: getBackgroundTaskStore(),
        currentBindingFingerprint: payload.currentBindingFingerprint || '',
      });
      emitSessionEvent({
        type: 'checkpoint-reconciled',
        sessionId,
        status: res.checkpoint.status,
        bindingDrifted: res.report.bindingDrifted,
      });
      return { ok: true, checkpoint: res.checkpoint, report: res.report };
    } catch (err) {
      return { ok: false, code: err?.code || 'CHECKPOINT_RECONCILE_FAILED', error: err?.message || '检查点核对失败' };
    }
  }

  function handleCheckpointResume(payload = {}) {
    try {
      const sessionId = String(payload.sessionId || '');
      const resume = runCheckpointStore.buildResumeContext(sessionId, {
        confirmedReconcile: payload.confirmedReconcile === true,
        currentBindingFingerprint: payload.currentBindingFingerprint || '',
      });
      emitSessionEvent({
        type: 'checkpoint-resume-ready',
        sessionId,
        checkpointId: resume.checkpointId,
      });
      return { ok: true, ...resume };
    } catch (err) {
      return { ok: false, code: err?.code || 'CHECKPOINT_RESUME_BLOCKED', error: err?.message || '无法续跑检查点' };
    }
  }

  function handleCheckpointDismiss(payload = {}) {
    try {
      const sessionId = String(payload.sessionId || '');
      const updated = runCheckpointStore.dismiss(sessionId);
      emitSessionEvent({ type: 'checkpoint-dismissed', sessionId });
      return { ok: true, checkpoint: updated };
    } catch (err) {
      return { ok: false, code: err?.code || 'CHECKPOINT_DISMISS_FAILED', error: err?.message || '忽略检查点失败' };
    }
  }

  function syncArchiveLimitsFromSettings() {
    if (!compactArchiveStore || typeof compactArchiveStore.updateLimits !== 'function') return;
    const s = getSettings() || {};
    compactArchiveStore.updateLimits({
      maxPerSession: s.compactArchiveMaxPerSession,
      maxBytes: s.compactArchiveMaxBytes,
    });
  }

  return {
    handleExport,
    handleImportPreview,
    handleImportCommit,
    handleDuplicate,
    handleBranch,
    handleSearch,
    handleCompactArchiveList,
    handleCompactArchiveGet,
    handleCompactArchiveRestore,
    handleRequestRuntimeCompact,
    handleCheckpointList,
    handleCheckpointReconcile,
    handleCheckpointResume,
    handleCheckpointDismiss,
    syncArchiveLimitsFromSettings,
  };
}

module.exports = {
  PREVIEW_TTL_MS,
  createSessionLifecycleController,
};
