/**
 * Phase E13: File Checkpoint Store (G22)
 *
 * Transaction-scoped, content-addressed file snapshot store for undo/redo and
 * worktree apply rollback.
 *
 * Security & Ownership invariants:
 * - Only operates on directories carrying a valid `manifest.json` with
 *   `owner: 'codex-qq-desktop'` and matching `projectKey` (rejects symlinks).
 * - Sensitive files (matching E3 secret/credential patterns) are NEVER copied
 *   into plaintext blobs (`snapshotStatus: 'skipped_sensitive'`).
 * - Binary files are snapshotted only if in SUPPORTED_BINARY_EXTENSIONS and
 *   <= maxFileBytes; otherwise explicitly marked `skipped_oversize` or
 *   `skipped_unsupported_binary` (never pretending to be restorable).
 * - WAL semantics: transactions start `open` before disk writes, commit to
 *   `committed` after writes, and leftover `open` transactions on startup
 *   become `aborted_needs_inspect` without touching workspace files.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { verifyPathSandbox } = require('./os-isolation');
const { isProbablyText } = require('./diff');

const CHECKPOINT_OWNER = 'codex-qq-desktop';
const SCHEMA_VERSION = 1;
const CHECKPOINT_ID_RE = /^fcp_[a-f0-9]{16}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

const SUPPORTED_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svgz',
  '.pdf', '.wasm', '.ttf', '.otf', '.woff2',
]);

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^id_rsa(?:\..*)?$/i,
  /^id_ed25519(?:\..*)?$/i,
  /^id_ecdsa(?:\..*)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^credentials(?:\..+)?$/i,
  /^secrets?(?:\..+)?$/i,
  /\.secret$/i,
  /^service[-_]?account.*\.json$/i,
];

const SENSITIVE_SAFE_EXAMPLES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
]);

const CHECKPOINT_SOURCES = new Set(['agent_turn', 'worktree_apply', 'undo_guard', 'manual']);
const CHECKPOINT_STATES = new Set(['open', 'committed', 'aborted_needs_inspect', 'undone', 'partial_undone']);

function checkpointError(code, message, extra = {}) {
  return Object.assign(new Error(String(message || code)), { code, ...extra });
}

function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isSensitiveRelPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;
  const parts = norm.split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  const lowerBase = base.toLowerCase();
  if (SENSITIVE_SAFE_EXAMPLES.has(lowerBase)) return false;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (SENSITIVE_DIR_SEGMENTS.has(parts[i].toLowerCase())) return true;
  }
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalizeRoot(projectRoot) {
  const abs = path.resolve(String(projectRoot || ''));
  let stat;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', `项目目录不存在: ${projectRoot}`);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '项目根目录必须是非链接目录');
  }
  const real = fs.realpathSync.native(abs);
  const a = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const b = process.platform === 'win32' ? real.toLowerCase() : real;
  if (a !== b) {
    throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '项目根目录不能经过符号链接');
  }
  return real;
}

function computeProjectKey(canonicalRoot) {
  const norm = path.resolve(canonicalRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  const keyInput = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 32);
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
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

function atomicWriteJson(filePath, obj) {
  atomicWriteFile(filePath, Buffer.from(JSON.stringify(obj, null, 2), 'utf8'));
}

function findGitDir(projectRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return null;
    return path.isAbsolute(out) ? path.resolve(out) : path.resolve(projectRoot, out);
  } catch {
    return null;
  }
}

function ensureGitExclude(gitDir, pattern) {
  if (!gitDir) return;
  try {
    const infoDir = path.join(gitDir, 'info');
    const excludeFile = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    let existing = '';
    if (fs.existsSync(excludeFile)) existing = fs.readFileSync(excludeFile, 'utf8');
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(pattern)) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludeFile, `${prefix}${pattern}\n`, 'utf8');
    }
  } catch {
    // Non-fatal: exclude update failure must not break checkpointing
  }
}

function detectGitDirtyPaths(projectRoot) {
  const dirty = new Set();
  if (!projectRoot || !fs.existsSync(projectRoot)) return dirty;
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '-z'], {
      cwd: projectRoot,
      encoding: 'buffer',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tokens = out.toString('utf8').split('\0').filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePath = normalizeRelPath(entry.slice(3));
      if (filePath) dirty.add(filePath);
      if (xy.includes('R') || xy.includes('C')) {
        const orig = normalizeRelPath(tokens[i + 1] || '');
        if (orig) dirty.add(orig);
        i += 1;
      }
    }
  } catch {
    // Non-git or git unavailable
  }
  return dirty;
}

function assertNoSymlinkChain(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点路径越界');
  }
  let cur = resolvedRoot;
  if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
    throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点根目录不能为符号链接');
  }
  const parts = rel.split(path.sep).filter(Boolean);
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) break;
    if (fs.lstatSync(cur).isSymbolicLink()) {
      throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点目录树包含符号链接');
    }
  }
}

function createFileCheckpointStore({
  projectRoot,
  userDataPath = '',
  storageRoot = '',
  settings = {},
  isGitRepo,
} = {}) {
  const canonicalRoot = canonicalizeRoot(projectRoot);
  const projectKey = computeProjectKey(canonicalRoot);
  const gitDir = isGitRepo === false ? null : findGitDir(canonicalRoot);
  const resolvedIsGit = typeof isGitRepo === 'boolean' ? isGitRepo : Boolean(gitDir);

  const rootDir = storageRoot
    ? path.resolve(storageRoot)
    : resolvedIsGit
      ? path.join(canonicalRoot, '.codex', 'checkpoints')
      : path.join(path.resolve(userDataPath || path.join(canonicalRoot, '.codex')), 'file-checkpoints', projectKey);

  const manifestPath = path.join(rootDir, 'manifest.json');
  const indexPath = path.join(rootDir, 'index.json');
  const blobsDir = path.join(rootDir, 'blobs');
  const txDir = path.join(rootDir, 'tx');

  const maxPerProject = Number.isFinite(Number(settings.fileCheckpointMaxPerProject))
    ? Math.max(1, Math.floor(Number(settings.fileCheckpointMaxPerProject)))
    : 50;
  const maxBytes = Number.isFinite(Number(settings.fileCheckpointMaxBytes))
    ? Math.max(1024, Math.floor(Number(settings.fileCheckpointMaxBytes)))
    : 128 * 1024 * 1024;
  const maxFileBytes = Number.isFinite(Number(settings.fileCheckpointMaxFileBytes))
    ? Math.max(1024, Math.floor(Number(settings.fileCheckpointMaxFileBytes)))
    : 4 * 1024 * 1024;
  const retentionDays = Number.isFinite(Number(settings.fileCheckpointRetentionDays))
    ? Math.max(1, Math.floor(Number(settings.fileCheckpointRetentionDays)))
    : 30;

  function verifyOwnedRoot({ createIfMissing = false } = {}) {
    if (fs.existsSync(rootDir)) {
      const st = fs.lstatSync(rootDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点目录不是有效的自有目录');
      }
      if (!fs.existsSync(manifestPath)) {
        const entries = fs.readdirSync(rootDir);
        if (entries.length > 0 || !createIfMissing) {
          throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '目标目录缺少本应用所有权 manifest，拒绝操作');
        }
      } else {
        assertNoSymlinkChain(rootDir, manifestPath);
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch {
          throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点 manifest 已损坏');
        }
        if (parsed?.owner !== CHECKPOINT_OWNER || parsed?.projectKey !== projectKey) {
          throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', '检查点目录所有权不匹配，拒绝操作');
        }
        return true;
      }
    }
    if (!createIfMissing) return false;
    if (resolvedIsGit && gitDir) {
      ensureGitExclude(gitDir, '.codex/checkpoints/');
    }
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(txDir, { recursive: true });
    atomicWriteJson(manifestPath, {
      owner: CHECKPOINT_OWNER,
      schemaVersion: SCHEMA_VERSION,
      projectKey,
      createdAt: Date.now(),
    });
    if (!fs.existsSync(indexPath)) {
      atomicWriteJson(indexPath, { schemaVersion: SCHEMA_VERSION, projectKey, checkpoints: [] });
    }
    return true;
  }

  function readIndex() {
    if (!fs.existsSync(indexPath)) {
      return { schemaVersion: SCHEMA_VERSION, projectKey, checkpoints: [] };
    }
    verifyOwnedRoot({ createIfMissing: false });
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.checkpoints)) {
        throw new Error('bad index');
      }
      return parsed;
    } catch {
      throw checkpointError('CHECKPOINT_CORRUPT', '检查点索引已损坏');
    }
  }

  function writeIndex(indexObj) {
    verifyOwnedRoot({ createIfMissing: true });
    atomicWriteJson(indexPath, {
      schemaVersion: SCHEMA_VERSION,
      projectKey,
      updatedAt: Date.now(),
      checkpoints: indexObj.checkpoints,
    });
  }

  function txFilePath(checkpointId) {
    if (!CHECKPOINT_ID_RE.test(String(checkpointId || ''))) {
      throw checkpointError('CHECKPOINT_NOT_FOUND', '无效的检查点 ID');
    }
    return path.join(txDir, `${checkpointId}.json`);
  }

  function blobPathFor(sha256) {
    if (!SHA256_RE.test(String(sha256 || ''))) {
      throw checkpointError('CHECKPOINT_CORRUPT', '无效的 blob 引用');
    }
    return path.join(blobsDir, sha256.slice(0, 2), sha256);
  }

  function storeBlob(buf) {
    verifyOwnedRoot({ createIfMissing: true });
    const sha256 = hashBuffer(buf);
    const target = blobPathFor(sha256);
    if (!fs.existsSync(target)) {
      atomicWriteFile(target, buf);
    }
    return { sha256, size: buf.length, blobRef: sha256 };
  }

  function readBlob(blobRef) {
    verifyOwnedRoot({ createIfMissing: false });
    const target = blobPathFor(blobRef);
    assertNoSymlinkChain(rootDir, target);
    if (!fs.existsSync(target)) {
      throw checkpointError('CHECKPOINT_CORRUPT', `快照内容缺失: ${blobRef.slice(0, 12)}`);
    }
    const buf = fs.readFileSync(target);
    if (hashBuffer(buf) !== blobRef) {
      throw checkpointError('CHECKPOINT_CORRUPT', `快照内容校验失败: ${blobRef.slice(0, 12)}`);
    }
    return buf;
  }

  function captureFileState(relPath) {
    const norm = normalizeRelPath(relPath);
    if (!norm) {
      return { snapshotStatus: 'captured', isBinary: false, state: { exists: false, sha256: null, size: 0, mode: null, blobRef: null } };
    }
    if (isSensitiveRelPath(norm)) {
      return {
        snapshotStatus: 'skipped_sensitive',
        isBinary: false,
        state: { exists: false, sha256: null, size: 0, mode: null, blobRef: null },
      };
    }
    const verified = verifyPathSandbox(canonicalRoot, norm, { mode: 'read' });
    const full = verified.canonicalTarget;
    if (!fs.existsSync(full)) {
      return {
        snapshotStatus: 'captured',
        isBinary: false,
        state: { exists: false, sha256: null, size: 0, mode: null, blobRef: null },
      };
    }
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      throw checkpointError('CHECKPOINT_OWNERSHIP_INVALID', `禁止快照符号链接: ${norm}`);
    }
    if (!st.isFile()) {
      return {
        snapshotStatus: 'skipped_unsupported_binary',
        isBinary: true,
        state: { exists: true, sha256: null, size: st.size, mode: st.mode, blobRef: null },
      };
    }
    if (st.size > maxFileBytes) {
      return {
        snapshotStatus: 'skipped_oversize',
        isBinary: !isProbablyText(fs.readFileSync(full).subarray(0, 8192)),
        state: { exists: true, sha256: null, size: st.size, mode: st.mode, blobRef: null },
      };
    }
    const buf = fs.readFileSync(full);
    const binary = !isProbablyText(buf);
    if (binary) {
      const ext = path.extname(norm).toLowerCase();
      if (!SUPPORTED_BINARY_EXTENSIONS.has(ext)) {
        return {
          snapshotStatus: 'skipped_unsupported_binary',
          isBinary: true,
          state: { exists: true, sha256: hashBuffer(buf), size: buf.length, mode: st.mode, blobRef: null },
        };
      }
    }
    const stored = storeBlob(buf);
    return {
      snapshotStatus: 'captured',
      isBinary: binary,
      state: {
        exists: true,
        sha256: stored.sha256,
        size: stored.size,
        mode: st.mode,
        blobRef: stored.blobRef,
      },
    };
  }

  function readTransaction(checkpointId) {
    verifyOwnedRoot({ createIfMissing: false });
    const file = txFilePath(checkpointId);
    assertNoSymlinkChain(rootDir, file);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw checkpointError('CHECKPOINT_CORRUPT', `检查点事务文件损坏: ${checkpointId}`);
    }
  }

  function writeTransaction(tx) {
    verifyOwnedRoot({ createIfMissing: true });
    const file = txFilePath(tx.checkpointId);
    atomicWriteJson(file, tx);
    const index = readIndex();
    const summary = summarizeTransaction(tx);
    const next = index.checkpoints.filter((c) => c.checkpointId !== tx.checkpointId);
    next.unshift(summary);
    next.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    writeIndex({ ...index, checkpoints: next });
    return tx;
  }

  function summarizeTransaction(tx) {
    const entries = Array.isArray(tx.entries) ? tx.entries : [];
    const counts = { create: 0, modify: 0, delete: 0, rename: 0, binary: 0, sensitiveSkipped: 0, oversizeSkipped: 0, unsupportedBinarySkipped: 0 };
    for (const e of entries) {
      if (e.op in counts) counts[e.op] += 1;
      if (e.isBinary) counts.binary += 1;
      if (e.snapshotStatus === 'skipped_sensitive') counts.sensitiveSkipped += 1;
      else if (e.snapshotStatus === 'skipped_oversize') counts.oversizeSkipped += 1;
      else if (e.snapshotStatus === 'skipped_unsupported_binary') counts.unsupportedBinarySkipped += 1;
    }
    return {
      checkpointId: tx.checkpointId,
      projectKey: tx.projectKey,
      sessionId: tx.sessionId || '',
      runId: tx.runId || '',
      runCheckpointId: tx.runCheckpointId || null,
      source: tx.source,
      state: tx.state,
      label: String(tx.label || '').slice(0, 200),
      pinned: tx.pinned === true,
      restoredFromId: tx.restoredFromId || null,
      createdAt: tx.createdAt,
      committedAt: tx.committedAt || null,
      entryCount: entries.length,
      counts,
      paths: entries.slice(0, 20).map((e) => e.path),
    };
  }

  function beginTransaction({
    sessionId = '',
    runId = '',
    runCheckpointId = null,
    source = 'agent_turn',
    label = '',
    pinned = false,
    restoredFromId = null,
    now = Date.now(),
  } = {}) {
    verifyOwnedRoot({ createIfMissing: true });
    const checkpointId = `fcp_${crypto.randomBytes(8).toString('hex')}`;
    const tx = {
      schemaVersion: SCHEMA_VERSION,
      checkpointId,
      projectKey,
      sessionId: String(sessionId || ''),
      runId: String(runId || ''),
      runCheckpointId: runCheckpointId ? String(runCheckpointId) : null,
      source: CHECKPOINT_SOURCES.has(source) ? source : 'manual',
      state: 'open',
      label: String(label || '').slice(0, 200),
      pinned: pinned === true,
      restoredFromId: restoredFromId ? String(restoredFromId) : null,
      createdAt: now,
      committedAt: null,
      entries: [],
    };
    return writeTransaction(tx);
  }

  function recordBefore(checkpointId, { op = 'modify', path: relPath, oldPath = null, preExistingDirty = false } = {}) {
    const tx = readTransaction(checkpointId);
    if (!tx) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点不存在: ${checkpointId}`);
    if (tx.state !== 'open') throw checkpointError('CHECKPOINT_CORRUPT', '只能向 open 状态的检查点写入条目');
    const normPath = normalizeRelPath(relPath);
    const normOld = oldPath ? normalizeRelPath(oldPath) : null;
    const inspectPath = op === 'rename' ? (normOld || normPath) : normPath;
    const captured = captureFileState(inspectPath);
    const entryId = `fce_${String(tx.entries.length + 1).padStart(3, '0')}_${crypto.randomBytes(3).toString('hex')}`;
    const entry = {
      entryId,
      op: ['create', 'modify', 'delete', 'rename'].includes(op) ? op : 'modify',
      path: normPath,
      oldPath: normOld,
      isBinary: captured.isBinary,
      snapshotStatus: captured.snapshotStatus,
      preExistingDirty: preExistingDirty === true,
      before: captured.state,
      after: { exists: false, sha256: null, size: 0, mode: null, blobRef: null },
    };
    tx.entries.push(entry);
    writeTransaction(tx);
    return entry;
  }

  function recordAfter(checkpointId, entryId, { op, path: relPath } = {}) {
    const tx = readTransaction(checkpointId);
    if (!tx) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点不存在: ${checkpointId}`);
    const entry = tx.entries.find((e) => e.entryId === entryId);
    if (!entry) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点条目不存在: ${entryId}`);
    if (op && ['create', 'modify', 'delete', 'rename'].includes(op)) entry.op = op;
    const targetRel = normalizeRelPath(relPath || entry.path);
    entry.path = targetRel;
    if (entry.snapshotStatus === 'skipped_sensitive' || isSensitiveRelPath(targetRel)) {
      entry.snapshotStatus = 'skipped_sensitive';
      entry.after = { exists: false, sha256: null, size: 0, mode: null, blobRef: null };
    } else {
      const captured = captureFileState(targetRel);
      if (entry.snapshotStatus === 'captured') {
        entry.snapshotStatus = captured.snapshotStatus;
      }
      entry.isBinary = entry.isBinary || captured.isBinary;
      entry.after = captured.state;
    }
    writeTransaction(tx);
    return entry;
  }

  function commitTransaction(checkpointId, { now = Date.now(), autoPrune = true } = {}) {
    const tx = readTransaction(checkpointId);
    if (!tx) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点不存在: ${checkpointId}`);
    if (tx.state !== 'open') return tx;
    tx.state = 'committed';
    tx.committedAt = now;
    writeTransaction(tx);
    if (autoPrune) {
      try { prune({ now }); } catch { /* prune error must not fail committed tx */ }
    }
    return tx;
  }

  function abortTransaction(checkpointId, reason = '') {
    const tx = readTransaction(checkpointId);
    if (!tx) return null;
    if (tx.state === 'open') {
      tx.state = 'aborted_needs_inspect';
      tx.abortReason = String(reason || '').slice(0, 300);
      writeTransaction(tx);
    }
    return tx;
  }

  function updateTransactionState(checkpointId, nextState, patch = {}) {
    const tx = readTransaction(checkpointId);
    if (!tx) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点不存在: ${checkpointId}`);
    if (!CHECKPOINT_STATES.has(nextState)) {
      throw checkpointError('CHECKPOINT_CORRUPT', `非法检查点状态: ${nextState}`);
    }
    tx.state = nextState;
    if (patch && typeof patch === 'object') {
      if (typeof patch.pinned === 'boolean') tx.pinned = patch.pinned;
      if (patch.lastRestoredAt) tx.lastRestoredAt = patch.lastRestoredAt;
      if (patch.lastGuardCheckpointId) tx.lastGuardCheckpointId = patch.lastGuardCheckpointId;
    }
    return writeTransaction(tx);
  }

  function hydrateOnStartup() {
    if (!fs.existsSync(rootDir)) return { recovered: 0, abortedIds: [] };
    verifyOwnedRoot({ createIfMissing: false });
    const index = readIndex();
    const abortedIds = [];
    for (const item of index.checkpoints) {
      if (item.state === 'open') {
        const tx = readTransaction(item.checkpointId);
        if (tx && tx.state === 'open') {
          tx.state = 'aborted_needs_inspect';
          tx.abortReason = 'interrupted_before_commit';
          writeTransaction(tx);
          abortedIds.push(tx.checkpointId);
        }
      }
    }
    return { recovered: abortedIds.length, abortedIds };
  }

  function list({ sessionId = '', limit = 50 } = {}) {
    if (!fs.existsSync(indexPath)) return [];
    const index = readIndex();
    let items = index.checkpoints.slice();
    if (sessionId) {
      items = items.filter((c) => c.sessionId === String(sessionId));
    }
    const cap = Math.max(1, Math.min(300, Math.floor(Number(limit) || 50)));
    return items.slice(0, cap);
  }

  function get(checkpointId) {
    if (!fs.existsSync(rootDir)) return null;
    return readTransaction(checkpointId);
  }

  function collectReferencedBlobs(checkpoints) {
    const refs = new Set();
    for (const item of checkpoints) {
      let tx;
      try { tx = readTransaction(item.checkpointId); } catch { continue; }
      if (!tx) continue;
      for (const e of tx.entries || []) {
        if (e.before?.blobRef) refs.add(e.before.blobRef);
        if (e.after?.blobRef) refs.add(e.after.blobRef);
      }
    }
    return refs;
  }

  function computeBlobBytes() {
    if (!fs.existsSync(blobsDir)) return { totalBytes: 0, blobCount: 0 };
    let totalBytes = 0;
    let blobCount = 0;
    for (const prefix of fs.readdirSync(blobsDir)) {
      const sub = path.join(blobsDir, prefix);
      if (fs.lstatSync(sub).isSymbolicLink() || !fs.lstatSync(sub).isDirectory()) continue;
      for (const name of fs.readdirSync(sub)) {
        const file = path.join(sub, name);
        const st = fs.lstatSync(file);
        if (st.isFile() && !st.isSymbolicLink()) {
          totalBytes += st.size;
          blobCount += 1;
        }
      }
    }
    return { totalBytes, blobCount };
  }

  function gcOrphanBlobs(referenced) {
    if (!fs.existsSync(blobsDir)) return { removedBlobs: 0, freedBytes: 0 };
    verifyOwnedRoot({ createIfMissing: false });
    let removedBlobs = 0;
    let freedBytes = 0;
    for (const prefix of fs.readdirSync(blobsDir)) {
      const sub = path.join(blobsDir, prefix);
      assertNoSymlinkChain(rootDir, sub);
      if (!fs.lstatSync(sub).isDirectory()) continue;
      for (const name of fs.readdirSync(sub)) {
        const file = path.join(sub, name);
        assertNoSymlinkChain(rootDir, file);
        const st = fs.lstatSync(file);
        if (st.isFile() && !referenced.has(name)) {
          fs.unlinkSync(file);
          removedBlobs += 1;
          freedBytes += st.size;
        }
      }
    }
    return { removedBlobs, freedBytes };
  }

  function deleteCheckpoint(checkpointId) {
    verifyOwnedRoot({ createIfMissing: false });
    const tx = readTransaction(checkpointId);
    if (!tx) throw checkpointError('CHECKPOINT_NOT_FOUND', `检查点不存在: ${checkpointId}`);
    if (tx.state === 'open') {
      throw checkpointError('CHECKPOINT_CONFLICT', '不能删除正在进行中的 open 检查点');
    }
    const file = txFilePath(checkpointId);
    assertNoSymlinkChain(rootDir, file);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const index = readIndex();
    const remaining = index.checkpoints.filter((c) => c.checkpointId !== checkpointId);
    writeIndex({ ...index, checkpoints: remaining });
    const gc = gcOrphanBlobs(collectReferencedBlobs(remaining));
    return { ok: true, deleted: checkpointId, ...gc };
  }

  function prune({
    maxKeep = maxPerProject,
    maxTotalBytes = maxBytes,
    maxAgeDays = retentionDays,
    now = Date.now(),
  } = {}) {
    if (!fs.existsSync(rootDir)) return { ok: true, removedCheckpoints: 0, removedBlobs: 0, freedBytes: 0 };
    verifyOwnedRoot({ createIfMissing: false });
    const index = readIndex();
    const keepCap = Math.max(1, Math.floor(Number(maxKeep) || maxPerProject));
    const byteCap = Math.max(1024, Math.floor(Number(maxTotalBytes) || maxBytes));
    const cutoff = now - Math.max(1, Math.floor(Number(maxAgeDays) || retentionDays)) * 86400000;

    // Protected: open or pinned checkpoints are never evicted
    const sorted = index.checkpoints.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const toRemove = new Set();

    // 1. Age-based eviction
    for (const item of sorted) {
      if (item.state === 'open' || item.pinned) continue;
      if ((item.createdAt || 0) < cutoff) toRemove.add(item.checkpointId);
    }

    // 2. Count-based eviction (oldest evictable first; open/pinned do not starve newest checkpoints)
    const evictable = sorted.filter((c) => !toRemove.has(c.checkpointId) && c.state !== 'open' && !c.pinned);
    for (let i = evictable.length - 1; i >= keepCap; i -= 1) {
      toRemove.add(evictable[i].checkpointId);
    }

    const removeTxFile = (id) => {
      const file = txFilePath(id);
      if (fs.existsSync(file)) {
        assertNoSymlinkChain(rootDir, file);
        fs.unlinkSync(file);
      }
    };

    for (const id of toRemove) removeTxFile(id);
    let remaining = sorted.filter((c) => !toRemove.has(c.checkpointId));
    let gc = gcOrphanBlobs(collectReferencedBlobs(remaining));

    // 3. Byte-based eviction if still over byteCap
    while (computeBlobBytes().totalBytes > byteCap) {
      let evicted = false;
      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        const item = remaining[i];
        if (item.state === 'open' || item.pinned) continue;
        toRemove.add(item.checkpointId);
        removeTxFile(item.checkpointId);
        remaining.splice(i, 1);
        evicted = true;
        break;
      }
      if (!evicted) break;
      const stepGc = gcOrphanBlobs(collectReferencedBlobs(remaining));
      gc = { removedBlobs: gc.removedBlobs + stepGc.removedBlobs, freedBytes: gc.freedBytes + stepGc.freedBytes };
    }

    if (toRemove.size > 0) {
      writeIndex({ ...index, checkpoints: remaining });
    }
    return {
      ok: true,
      removedCheckpoints: toRemove.size,
      removedBlobs: gc.removedBlobs,
      freedBytes: gc.freedBytes,
    };
  }

  function getQuotaStats() {
    const items = fs.existsSync(indexPath) ? readIndex().checkpoints : [];
    const blobs = computeBlobBytes();
    return {
      projectKey,
      rootDir,
      checkpointCount: items.length,
      maxPerProject,
      totalBytes: blobs.totalBytes,
      blobCount: blobs.blobCount,
      maxBytes,
      maxFileBytes,
      retentionDays,
    };
  }

  return {
    projectKey,
    canonicalRoot,
    rootDir,
    verifyOwnedRoot,
    beginTransaction,
    recordBefore,
    recordAfter,
    commitTransaction,
    abortTransaction,
    updateTransactionState,
    hydrateOnStartup,
    list,
    get,
    readBlob,
    deleteCheckpoint,
    prune,
    getQuotaStats,
  };
}

module.exports = {
  CHECKPOINT_OWNER,
  SCHEMA_VERSION,
  CHECKPOINT_ID_RE,
  SUPPORTED_BINARY_EXTENSIONS,
  isSensitiveRelPath,
  computeProjectKey,
  detectGitDirtyPaths,
  createFileCheckpointStore,
};
