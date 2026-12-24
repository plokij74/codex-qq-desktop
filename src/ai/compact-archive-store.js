/**
 * Compact Archive Store & Controlled Restore (Phase E12: G21)
 *
 * Persists sanitized pre-compact snapshots under `<userDataPath>/compact-archives/<sessionId>.json`
 * using atomic tmp + rename writes, with per-session count & global byte FIFO eviction.
 *
 * Guarantees:
 * - Zero secrets (stripSecrets + redactSecrets) and zero raw attachment base64/dataUrl blobs.
 * - Controlled restore: `branch_restore` (default, non-destructive) or `replace_if_idle` (strictly guarded).
 * - Zero authority restoration: restored plans are downgraded to `expired`, never auto-executing tools.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redactSecrets } = require('./secret-manager');
const { stripSecrets } = require('./session-export');
const { projectToStorageJson, normalizeMessage, PART_TYPES, PLAN_STATUS } = require('./message-schema');

const ARCHIVE_DEFAULTS = Object.freeze({
  MAX_PER_SESSION: 20,
  MAX_BYTES: 16 * 1024 * 1024,
});

const UNSAFE_PLAN_STATUSES = new Set([
  PLAN_STATUS.PROPOSED,
  PLAN_STATUS.APPROVED,
  PLAN_STATUS.EXECUTING,
]);

function safeSessionFilename(sessionId) {
  const cleaned = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
  if (!cleaned) throw Object.assign(new Error('无效的 sessionId'), { code: 'ARCHIVE_SESSION_INVALID' });
  return `${cleaned}.json`;
}

function createArchiveId() {
  return `cmp_${crypto.randomBytes(8).toString('hex')}`;
}

function deepSanitizeValue(val, depth = 0) {
  if (depth > 20 || val == null) return val;
  if (typeof val === 'string') {
    // Strip inline base64 data URLs to prevent attachment payload leakage into archives
    if (/^data:[^;]+;base64,/i.test(val)) return '[omitted-inline-data-url]';
    return redactSecrets(val);
  }
  if (Array.isArray(val)) return val.map((item) => deepSanitizeValue(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === 'dataBase64' || k === 'base64' || k === 'dataUrl' || k === 'rawBuffer') continue;
      out[k] = deepSanitizeValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

function sanitizeArchivedMessage(raw) {
  const stored = projectToStorageJson(raw);
  return deepSanitizeValue(stripSecrets(stored));
}

function downgradePlansInMessage(msg) {
  const norm = normalizeMessage(msg);
  const parts = (Array.isArray(norm.parts) ? norm.parts : []).map((p) => {
    if (p && p.type === PART_TYPES.PLAN && UNSAFE_PLAN_STATUSES.has(p.status)) {
      return { ...p, status: PLAN_STATUS.EXPIRED };
    }
    return p;
  });
  const planStatus = UNSAFE_PLAN_STATUSES.has(norm.planStatus) ? PLAN_STATUS.EXPIRED : norm.planStatus;
  return {
    ...norm,
    parts,
    ...(planStatus !== undefined ? { planStatus } : {}),
  };
}

function atomicWriteJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function createCompactArchiveStore({
  userDataPath,
  maxPerSession = ARCHIVE_DEFAULTS.MAX_PER_SESSION,
  maxBytes = ARCHIVE_DEFAULTS.MAX_BYTES,
} = {}) {
  if (!userDataPath) throw new Error('userDataPath is required');
  const rootDir = path.join(userDataPath, 'compact-archives');
  let limitPerSession = Math.max(1, Math.floor(Number(maxPerSession) || ARCHIVE_DEFAULTS.MAX_PER_SESSION));
  let limitMaxBytes = Math.max(64 * 1024, Math.floor(Number(maxBytes) || ARCHIVE_DEFAULTS.MAX_BYTES));

  function updateLimits({ maxPerSession: nextPer, maxBytes: nextBytes } = {}) {
    if (Number.isFinite(nextPer) && nextPer >= 1) limitPerSession = Math.floor(nextPer);
    if (Number.isFinite(nextBytes) && nextBytes >= 64 * 1024) limitMaxBytes = Math.floor(nextBytes);
  }

  function fileFor(sessionId) {
    return path.join(rootDir, safeSessionFilename(sessionId));
  }

  function readSessionFile(filePath) {
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed?.archives) ? parsed.archives : [];
    } catch {
      return [];
    }
  }

  function writeSessionFile(sessionId, archives) {
    const filePath = fileFor(sessionId);
    if (!archives.length) {
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
      return;
    }
    atomicWriteJson(filePath, { schemaVersion: 1, sessionId, archives });
  }

  function enforceGlobalQuota() {
    if (!fs.existsSync(rootDir)) return;
    const files = fs.readdirSync(rootDir).filter((f) => f.endsWith('.json'));
    let totalBytes = 0;
    const allEntries = [];

    for (const f of files) {
      const fp = path.join(rootDir, f);
      let stat;
      try { stat = fs.statSync(fp); } catch { continue; }
      totalBytes += stat.size;
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      const sid = parsed?.sessionId || f.replace(/\.json$/, '');
      const list = Array.isArray(parsed?.archives) ? parsed.archives : [];
      for (const item of list) {
        allEntries.push({ sessionId: sid, archiveId: item.archiveId, createdAt: Number(item.createdAt) || 0, filePath: fp });
      }
    }

    if (totalBytes <= limitMaxBytes) return;

    // Evict oldest archives globally until within limitMaxBytes
    allEntries.sort((a, b) => a.createdAt - b.createdAt);
    const byFile = new Map();

    for (const victim of allEntries) {
      if (totalBytes <= limitMaxBytes) break;
      if (!byFile.has(victim.filePath)) {
        const parsed = (() => {
          try { return JSON.parse(fs.readFileSync(victim.filePath, 'utf8')); } catch { return null; }
        })();
        byFile.set(victim.filePath, {
          sessionId: parsed?.sessionId || victim.sessionId,
          archives: Array.isArray(parsed?.archives) ? parsed.archives : [],
        });
      }
      const bucket = byFile.get(victim.filePath);
      const beforeSize = Buffer.byteLength(JSON.stringify({ schemaVersion: 1, sessionId: bucket.sessionId, archives: bucket.archives }), 'utf8');
      bucket.archives = bucket.archives.filter((a) => a.archiveId !== victim.archiveId);
      const afterSize = bucket.archives.length
        ? Buffer.byteLength(JSON.stringify({ schemaVersion: 1, sessionId: bucket.sessionId, archives: bucket.archives }), 'utf8')
        : 0;
      totalBytes -= Math.max(0, beforeSize - afterSize);
    }

    for (const [fp, bucket] of byFile.entries()) {
      if (!bucket.archives.length) {
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ignore */ }
      } else {
        atomicWriteJson(fp, { schemaVersion: 1, sessionId: bucket.sessionId, archives: bucket.archives });
      }
    }
  }

  function saveArchive({
    sessionId,
    archiveId = createArchiveId(),
    summaryMessageId = null,
    compactMode = 'manual',
    summary = '',
    originalMessages = [],
    preservedState = null,
    createdAt = Date.now(),
  }) {
    const safeMessages = (Array.isArray(originalMessages) ? originalMessages : []).map(sanitizeArchivedMessage);
    const safePreserved = preservedState ? deepSanitizeValue(stripSecrets(preservedState)) : null;
    const record = {
      archiveId: String(archiveId),
      sessionId: String(sessionId),
      summaryMessageId: summaryMessageId ? String(summaryMessageId) : null,
      compactMode: String(compactMode || 'manual'),
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      messageCount: safeMessages.length,
      summary: redactSecrets(String(summary || '')).slice(0, 8192),
      preservedState: safePreserved,
      originalMessages: safeMessages,
    };

    const existing = readSessionFile(fileFor(sessionId));
    const filtered = existing.filter((a) => a.archiveId !== record.archiveId);
    filtered.push(record);
    filtered.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));

    // Per-session FIFO cap
    const trimmed = filtered.length > limitPerSession
      ? filtered.slice(filtered.length - limitPerSession)
      : filtered;

    writeSessionFile(sessionId, trimmed);
    enforceGlobalQuota();
    return record;
  }

  function listArchives(sessionId) {
    const list = readSessionFile(fileFor(sessionId));
    return list
      .slice()
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
      .map(({ originalMessages: _om, ...meta }) => meta);
  }

  function getArchive(sessionId, archiveId) {
    const list = readSessionFile(fileFor(sessionId));
    return list.find((a) => a.archiveId === String(archiveId)) || null;
  }

  function deleteArchive(sessionId, archiveId) {
    const list = readSessionFile(fileFor(sessionId));
    const next = list.filter((a) => a.archiveId !== String(archiveId));
    if (next.length === list.length) return false;
    writeSessionFile(sessionId, next);
    return true;
  }

  function getAllArchivesBySession() {
    const map = {};
    if (!fs.existsSync(rootDir)) return map;
    for (const f of fs.readdirSync(rootDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, f), 'utf8'));
        if (parsed?.sessionId && Array.isArray(parsed.archives)) {
          map[parsed.sessionId] = parsed.archives;
        }
      } catch { /* ignore corrupt file */ }
    }
    return map;
  }

  return {
    saveArchive,
    listArchives,
    getArchive,
    deleteArchive,
    getAllArchivesBySession,
    updateLimits,
    rootDir,
  };
}

/**
 * Plan a controlled restore from a compact archive.
 *
 * Modes:
 * - 'branch_restore' (default): creates a new branched session containing the archived
 *   original messages + non-summary tail messages, with all unsafe plans downgraded to `expired`.
 * - 'replace_if_idle': replaces messages in-place ONLY if session is idle AND the summary
 *   message is still at the expected boundary without divergent new turns.
 */
function planArchiveRestore({
  session,
  archive,
  mode = 'branch_restore',
  isActiveRun = false,
  now = Date.now(),
} = {}) {
  if (!session || typeof session !== 'object') {
    throw Object.assign(new Error('缺少目标会话'), { code: 'COMPACT_RESTORE_INVALID' });
  }
  if (!archive || !Array.isArray(archive.originalMessages)) {
    throw Object.assign(new Error('压缩归档不存在或已损坏'), { code: 'COMPACT_ARCHIVE_NOT_FOUND' });
  }

  const normalizedMode = mode === 'replace_if_idle' ? 'replace_if_idle' : 'branch_restore';
  const currentMsgs = Array.isArray(session.messages) ? session.messages : [];
  const summaryIdx = currentMsgs.findIndex(
    (m) => m && m.compact && (m.compactArchiveId === archive.archiveId || (archive.summaryMessageId && m.id === archive.summaryMessageId))
  );

  if (normalizedMode === 'replace_if_idle') {
    if (isActiveRun) {
      throw Object.assign(new Error('会话正在运行，禁止原地覆盖恢复，请改用分支恢复。'), { code: 'COMPACT_RESTORE_CONFLICT' });
    }
    if (summaryIdx === -1) {
      throw Object.assign(new Error('当前会话已不包含该压缩摘要点，禁止原地覆盖恢复。'), { code: 'COMPACT_RESTORE_CONFLICT' });
    }
    // Check if new turns were added after the compact timestamp
    const summaryMsg = currentMsgs[summaryIdx];
    const compactAt = Number(summaryMsg.compactAt || archive.createdAt || 0);
    const hasPostCompactTurns = currentMsgs.slice(summaryIdx + 1).some((m) => Number(m?.createdAt || 0) > compactAt);
    if (hasPostCompactTurns) {
      throw Object.assign(new Error('压缩后已产生新对话，禁止原地覆盖恢复，请改用分支恢复。'), { code: 'COMPACT_RESTORE_CONFLICT' });
    }
  }

  const restoredOrig = archive.originalMessages.map(downgradePlansInMessage);
  const tail = summaryIdx >= 0
    ? currentMsgs.slice(summaryIdx + 1).map(downgradePlansInMessage)
    : [];
  const prefix = summaryIdx > 0
    ? currentMsgs.slice(0, summaryIdx).map(downgradePlansInMessage)
    : [];
  const mergedMessages = [...prefix, ...restoredOrig, ...tail];

  if (normalizedMode === 'replace_if_idle') {
    return {
      mode: 'replace_if_idle',
      sessionId: session.id,
      archiveId: archive.archiveId,
      restoredCount: restoredOrig.length,
      messages: mergedMessages,
      replayTools: false,
    };
  }

  const newSessionId = `s_${crypto.randomBytes(8).toString('hex')}`;
  return {
    mode: 'branch_restore',
    archiveId: archive.archiveId,
    restoredCount: restoredOrig.length,
    replayTools: false,
    session: {
      ...session,
      id: newSessionId,
      title: `${String(session.title || '会话')}（归档恢复）`,
      messages: mergedMessages,
      createdAt: now,
      updatedAt: now,
      lineage: {
        parentSessionId: session.id,
        branchAtMessageId: archive.summaryMessageId || archive.archiveId,
        branchMode: 'archive_restore',
        branchedAt: now,
        archiveId: archive.archiveId,
      },
    },
  };
}

module.exports = {
  ARCHIVE_DEFAULTS,
  createCompactArchiveStore,
  planArchiveRestore,
};
