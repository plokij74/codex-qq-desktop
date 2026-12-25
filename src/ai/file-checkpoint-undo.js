/**
 * Phase E13: File Checkpoint Undo / Redo Engine (G22)
 *
 * Guarantees:
 * - Never calls `git reset --hard`, `git checkout --`, or `git clean`.
 * - Explicit confirmation required (`confirmed === true`) even in full-auto.
 * - Pre-flight SHA-256 conflict check against current workspace files; blocks
 *   with `CHECKPOINT_CONFLICT` unless `force === true`.
 * - Creates an `undo_guard` safety checkpoint BEFORE writing any file, so every
 *   undo/redo can itself be undone/redone.
 * - Explicitly reports non-restorable entries (`skipped_sensitive`,
 *   `skipped_oversize`, `skipped_unsupported_binary`) without silent success.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { verifyPathSandbox } = require('./os-isolation');

function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function inspectWorkspaceFile(canonicalRoot, relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return { exists: false, sha256: null, size: 0 };
  const verified = verifyPathSandbox(canonicalRoot, norm, { mode: 'read' });
  const full = verified.canonicalTarget;
  if (!fs.existsSync(full)) return { exists: false, sha256: null, size: 0 };
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink()) {
    const err = new Error(`禁止覆盖符号链接: ${norm}`);
    err.code = 'CHECKPOINT_OWNERSHIP_INVALID';
    throw err;
  }
  if (!st.isFile()) return { exists: true, sha256: null, size: st.size, isDir: true };
  const buf = fs.readFileSync(full);
  return { exists: true, sha256: hashBuffer(buf), size: buf.length };
}

function atomicWriteFile(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        break;
      } catch (err) {
        if (attempt >= 4 || !['EPERM', 'EBUSY'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      }
    }
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

function selectEntries(tx, files) {
  const all = Array.isArray(tx.entries) ? tx.entries : [];
  if (!Array.isArray(files) || files.length === 0) return all;
  const wanted = new Set(files.map(normalizeRelPath).filter(Boolean));
  return all.filter((e) => wanted.has(e.path) || (e.oldPath && wanted.has(e.oldPath)));
}

function buildEntryPreview(store, entry, direction, supersededPaths = new Set()) {
  const isUndo = direction !== 'redo';
  const expectedState = isUndo ? entry.after : entry.before;
  const targetState = isUndo ? entry.before : entry.after;

  if (entry.snapshotStatus !== 'captured') {
    return {
      entryId: entry.entryId,
      op: entry.op,
      path: entry.path,
      oldPath: entry.oldPath || null,
      restorable: false,
      reason: entry.snapshotStatus,
      conflict: false,
      preExistingDirty: entry.preExistingDirty === true,
    };
  }

  // Check current workspace file against expectedState (skip if superseded by a later entry in same tx)
  const checkPath = (entry.op === 'rename' && !isUndo && entry.oldPath) ? entry.oldPath : entry.path;
  const current = inspectWorkspaceFile(store.canonicalRoot, checkPath);
  const expectedExists = expectedState?.exists === true;
  const expectedSha = expectedState?.sha256 || null;

  let conflict = false;
  let conflictReason = null;
  if (!supersededPaths.has(entry.entryId)) {
    if (current.exists !== expectedExists) {
      conflict = true;
      conflictReason = current.exists ? 'unexpected_file_exists' : 'file_missing';
    } else if (expectedExists && expectedSha && current.sha256 !== expectedSha) {
      conflict = true;
      conflictReason = 'external_modification';
    }
  }

  // For rename undo, also check if oldPath is already occupied
  if (!conflict && entry.op === 'rename' && isUndo && entry.oldPath && !supersededPaths.has(entry.entryId)) {
    const oldCur = inspectWorkspaceFile(store.canonicalRoot, entry.oldPath);
    if (oldCur.exists) {
      conflict = true;
      conflictReason = 'rename_source_occupied';
    }
  }

  return {
    entryId: entry.entryId,
    op: entry.op,
    path: entry.path,
    oldPath: entry.oldPath || null,
    restorable: true,
    conflict,
    conflictReason,
    currentSha: current.sha256,
    expectedSha,
    targetExists: targetState?.exists === true,
    targetBlobRef: targetState?.blobRef || null,
    preExistingDirty: entry.preExistingDirty === true,
  };
}

function findSupersededEntryIds(entries, direction) {
  const superseded = new Set();
  const isUndo = direction !== 'redo';
  const seenPaths = new Set();
  // For undo, walk backwards: if a later entry already touched entry.path, this earlier entry's `after` state was overwritten in-tx.
  // For redo, walk forwards: if an earlier entry already touched entry.path, this later entry's `before` state depends on the earlier entry.
  if (isUndo) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (seenPaths.has(e.path)) superseded.add(e.entryId);
      seenPaths.add(e.path);
      if (e.oldPath) seenPaths.add(e.oldPath);
    }
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      const checkPath = (e.op === 'rename' && e.oldPath) ? e.oldPath : e.path;
      if (seenPaths.has(checkPath)) superseded.add(e.entryId);
      seenPaths.add(e.path);
      if (e.oldPath) seenPaths.add(e.oldPath);
    }
  }
  return superseded;
}

function previewRestore(store, checkpointId, { files = null, direction = 'undo' } = {}) {
  const dir = direction === 'redo' ? 'redo' : 'undo';
  const tx = store.get(checkpointId);
  if (!tx) {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', error: `检查点不存在: ${checkpointId}` };
  }
  if (tx.state === 'open') {
    return { ok: false, code: 'CHECKPOINT_CONFLICT', error: '检查点事务尚未提交，暂不能回滚' };
  }
  const selected = selectEntries(tx, files);
  const superseded = findSupersededEntryIds(selected, dir);
  const items = selected.map((e) => buildEntryPreview(store, e, dir, superseded));
  const conflicts = items.filter((i) => i.conflict);
  const nonRestorable = items.filter((i) => !i.restorable);
  const warnings = [];
  if (tx.state === 'aborted_needs_inspect') {
    warnings.push('该检查点来自中断事务，请核对文件后再恢复');
  }
  const dirtyEntries = items.filter((i) => i.preExistingDirty);
  if (dirtyEntries.length > 0) {
    warnings.push(`包含 ${dirtyEntries.length} 个在建档前已存在未提交修改的文件，回滚仅还原到本轮执行前快照`);
  }
  return {
    ok: true,
    checkpointId: tx.checkpointId,
    direction: dir,
    state: tx.state,
    canRestore: items.some((i) => i.restorable),
    hasConflicts: conflicts.length > 0,
    conflicts,
    nonRestorable,
    warnings,
    entries: items,
  };
}

function executeRestore(store, checkpointId, {
  files = null,
  direction = 'undo',
  force = false,
  confirmed = false,
  sessionId = '',
  now = Date.now(),
} = {}) {
  if (confirmed !== true) {
    return { ok: false, code: 'CONFIRMATION_REQUIRED', error: '文件回滚/重做需要用户显式确认' };
  }
  const dir = direction === 'redo' ? 'redo' : 'undo';
  const preview = previewRestore(store, checkpointId, { files, direction: dir });
  if (!preview.ok) return preview;

  if (preview.hasConflicts && force !== true) {
    return {
      ok: false,
      code: 'CHECKPOINT_CONFLICT',
      error: `检测到 ${preview.conflicts.length} 个文件在检查点之后被外部修改，请核对或强制覆盖`,
      conflicts: preview.conflicts,
      nonRestorable: preview.nonRestorable,
      warnings: preview.warnings,
    };
  }

  const tx = store.get(checkpointId);
  const selected = selectEntries(tx, files);
  const restorableEntries = selected.filter((e) => e.snapshotStatus === 'captured');
  const skipped = selected
    .filter((e) => e.snapshotStatus !== 'captured')
    .map((e) => ({ path: e.path, reason: e.snapshotStatus }));

  if (restorableEntries.length === 0) {
    return {
      ok: false,
      code: 'CHECKPOINT_CORRUPT',
      error: '所选条目均不可恢复（敏感文件、超大文件或不支持的二进制格式）',
      skipped,
    };
  }

  // Always create a guard safety checkpoint BEFORE touching workspace files
  const guardTx = store.beginTransaction({
    sessionId: sessionId || tx.sessionId || '',
    source: 'undo_guard',
    label: `${dir === 'undo' ? '回滚前保护' : '重做前保护'}: ${tx.label || tx.checkpointId}`,
    restoredFromId: tx.checkpointId,
    now,
  });

  // For undo, replay entries in reverse order so multi-step edits on the same file unwind cleanly
  const ordered = dir === 'undo' ? restorableEntries.slice().reverse() : restorableEntries.slice();
  const guardEntryMap = new Map();
  for (const e of ordered) {
    const ge = store.recordBefore(guardTx.checkpointId, {
      op: e.op === 'create' ? 'delete' : e.op === 'delete' ? 'create' : e.op,
      path: e.path,
      oldPath: e.oldPath || null,
      preExistingDirty: e.preExistingDirty,
    });
    guardEntryMap.set(e.entryId, ge);
  }

  const restored = [];
  try {
    for (const e of ordered) {
      const targetState = dir === 'undo' ? e.before : e.after;
      if (e.op === 'rename' && e.oldPath) {
        const fromRel = dir === 'undo' ? e.path : e.oldPath;
        const toRel = dir === 'undo' ? e.oldPath : e.path;
        const fromFull = verifyPathSandbox(store.canonicalRoot, fromRel, { mode: 'delete' }).canonicalTarget;
        const toFull = verifyPathSandbox(store.canonicalRoot, toRel, { mode: 'write' }).canonicalTarget;
        if (targetState?.blobRef) {
          const buf = store.readBlob(targetState.blobRef);
          atomicWriteFile(toFull, buf);
          if (fs.existsSync(fromFull) && fromFull !== toFull) {
            fs.unlinkSync(fromFull);
          }
        } else if (fs.existsSync(fromFull)) {
          fs.mkdirSync(path.dirname(toFull), { recursive: true });
          fs.renameSync(fromFull, toFull);
        }
        restored.push({ path: toRel, oldPath: fromRel, op: 'rename' });
      } else if (!targetState?.exists) {
        const targetFull = verifyPathSandbox(store.canonicalRoot, e.path, { mode: 'delete' }).canonicalTarget;
        if (fs.existsSync(targetFull)) {
          const st = fs.lstatSync(targetFull);
          if (st.isSymbolicLink()) {
            const err = new Error(`禁止删除符号链接: ${e.path}`);
            err.code = 'CHECKPOINT_OWNERSHIP_INVALID';
            throw err;
          }
          if (st.isFile()) fs.unlinkSync(targetFull);
        }
        restored.push({ path: e.path, op: 'delete' });
      } else {
        const targetFull = verifyPathSandbox(store.canonicalRoot, e.path, { mode: 'write' }).canonicalTarget;
        const buf = store.readBlob(targetState.blobRef);
        atomicWriteFile(targetFull, buf);
        restored.push({ path: e.path, op: e.op, bytes: buf.length });
      }

      const ge = guardEntryMap.get(e.entryId);
      if (ge) store.recordAfter(guardTx.checkpointId, ge.entryId);
    }
    store.commitTransaction(guardTx.checkpointId, { now: now + 1 });
  } catch (err) {
    store.abortTransaction(guardTx.checkpointId, err?.message || 'restore_failed');
    return {
      ok: false,
      code: err?.code || 'CHECKPOINT_CORRUPT',
      error: err?.message || '文件恢复失败',
      guardCheckpointId: guardTx.checkpointId,
      restored,
      skipped,
    };
  }

  const partial = Array.isArray(files) && files.length > 0 && restorableEntries.length < tx.entries.length;
  const nextState = dir === 'undo' ? (partial ? 'partial_undone' : 'undone') : 'committed';
  store.updateTransactionState(tx.checkpointId, nextState, {
    lastRestoredAt: now,
    lastGuardCheckpointId: guardTx.checkpointId,
  });

  return {
    ok: true,
    checkpointId: tx.checkpointId,
    direction: dir,
    state: nextState,
    guardCheckpointId: guardTx.checkpointId,
    restored,
    skipped,
    warnings: preview.warnings,
  };
}

module.exports = {
  previewRestore,
  executeRestore,
};
