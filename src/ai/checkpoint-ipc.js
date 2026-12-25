'use strict';

const fs = require('fs');
const path = require('path');
const { createFileCheckpointStore, CHECKPOINT_ID_RE } = require('./file-checkpoint-store');
const { previewRestore, executeRestore } = require('./file-checkpoint-undo');

function ipcError(code, error) {
  return { ok: false, code, error };
}

function isGitProjectRoot(projectPath) {
  try {
    return fs.existsSync(path.join(projectPath, '.git'));
  } catch {
    return false;
  }
}

function createCheckpointIpcHandlers({
  resolveBinding,
  getUserDataPath,
  getSettings,
  isBusy,
  withMutation,
  emitEvent,
} = {}) {
  if (typeof resolveBinding !== 'function') {
    throw new Error('checkpoint IPC requires resolveBinding');
  }
  const stores = new Map();

  function getStoreForProject(projectPath) {
    if (!projectPath) return null;
    const key = process.platform === 'win32' ? path.resolve(projectPath).toLowerCase() : path.resolve(projectPath);
    let store = stores.get(key);
    if (!store) {
      const settings = typeof getSettings === 'function' ? getSettings() : {};
      const userDataPath = typeof getUserDataPath === 'function' ? getUserDataPath() : '';
      store = createFileCheckpointStore({
        projectRoot: projectPath,
        userDataPath,
        isGitRepo: isGitProjectRoot(projectPath),
        settings,
      });
      try { store.hydrateOnStartup(); } catch { /* ignore startup hydration issues */ }
      stores.set(key, store);
    }
    return store;
  }

  function resolveStore(event, payload = {}) {
    const binding = resolveBinding(event, payload);
    if (!binding?.projectPath) return null;
    return { binding, store: getStoreForProject(binding.projectPath) };
  }

  async function guarded(run) {
    if (typeof isBusy === 'function' && isBusy()) {
      return ipcError('BUSY', '有对话、终端或其它变更操作正在进行');
    }
    return typeof withMutation === 'function' ? withMutation(run) : run();
  }

  function emit(event, detail) {
    try {
      if (typeof emitEvent === 'function') emitEvent(event, detail);
      else if (event?.sender && !event.sender.isDestroyed?.()) event.sender.send('checkpoint:event', detail);
    } catch { /* ignore emit failures */ }
  }

  async function list(event, payload = {}) {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效，请重新打开项目');
    const items = resolved.store.list({
      limit: Number.isFinite(Number(payload.limit)) ? Math.min(300, Math.max(1, Number(payload.limit))) : 100,
      offset: Number.isFinite(Number(payload.offset)) ? Math.max(0, Number(payload.offset)) : 0,
    });
    return { ok: true, checkpoints: items };
  }

  async function get(event, payload = {}) {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效');
    const checkpointId = String(payload.checkpointId || '');
    if (!CHECKPOINT_ID_RE.test(checkpointId)) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint ID 无效');
    const cp = resolved.store.get(checkpointId);
    if (!cp) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint 不存在');
    return { ok: true, checkpoint: cp };
  }

  async function preview(event, payload = {}) {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效');
    const checkpointId = String(payload.checkpointId || '');
    if (!CHECKPOINT_ID_RE.test(checkpointId)) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint ID 无效');
    const direction = payload.direction === 'redo' ? 'redo' : 'undo';
    const files = Array.isArray(payload.files) ? payload.files.map((s) => String(s)) : null;
    return previewRestore(resolved.store, checkpointId, { files, direction });
  }

  async function runRestore(event, payload = {}, direction = 'undo') {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效');
    const checkpointId = String(payload.checkpointId || '');
    if (!CHECKPOINT_ID_RE.test(checkpointId)) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint ID 无效');
    if (payload.confirmed !== true) {
      return ipcError('CONFIRMATION_REQUIRED', '撤回/重做文件修改需要用户显式确认');
    }
    const files = Array.isArray(payload.files) ? payload.files.map((s) => String(s)) : null;
    return guarded(async () => {
      const res = executeRestore(resolved.store, checkpointId, {
        files,
        direction,
        force: payload.force === true,
        confirmed: true,
        sessionId: String(payload.sessionId || ''),
      });
      if (res.ok) {
        emit(event, {
          type: direction === 'redo' ? 'checkpoint:redone' : 'checkpoint:undone',
          checkpointId,
          guardCheckpointId: res.guardCheckpointId || null,
          restored: res.restored,
          skipped: res.skipped,
          projectId: resolved.binding.projectId,
        });
      }
      return res;
    });
  }

  async function pin(event, payload = {}) {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效');
    const checkpointId = String(payload.checkpointId || '');
    if (!CHECKPOINT_ID_RE.test(checkpointId)) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint ID 无效');
    const existing = resolved.store.get(checkpointId);
    if (!existing) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint 不存在');
    const updated = resolved.store.updateTransactionState(checkpointId, existing.state, { pinned: payload.pinned !== false });
    if (!updated) return ipcError('CHECKPOINT_NOT_FOUND', 'Checkpoint 不存在');
    return { ok: true, checkpoint: updated };
  }

  async function prune(event, payload = {}) {
    const resolved = resolveStore(event, payload);
    if (!resolved) return ipcError('RESULT_NOT_FOUND', '项目绑定已失效');
    return guarded(async () => {
      const res = resolved.store.prune({
        maxKeep: payload.maxKeep != null ? Number(payload.maxKeep) : undefined,
        maxBytes: payload.maxBytes != null ? Number(payload.maxBytes) : undefined,
        retentionDays: payload.retentionDays != null ? Number(payload.retentionDays) : undefined,
      });
      return { ok: true, ...res };
    });
  }

  return {
    getStoreForProject,
    list,
    get,
    previewRestore: preview,
    undo: (event, payload) => runRestore(event, payload, 'undo'),
    redo: (event, payload) => runRestore(event, payload, 'redo'),
    pin,
    prune,
  };
}

module.exports = { createCheckpointIpcHandlers };
