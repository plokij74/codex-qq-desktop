'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  TASK_KINDS,
  TASK_STATES,
  TASK_SUB_STATES,
  RECOVERY_STATES,
  REMOTE_STATES,
  CLAIM_STATES,
} = require('./task-contract');
const { redactSecrets } = require('./secret-manager');
const { stripSecrets } = require('./message-schema');

const STORE_VERSION = 1;
const STORE_FILENAME = 'background-tasks.json';
const MAX_LOG_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const DEFAULT_MAX_HISTORY = 300;
const ACTIVE_STATES = new Set([TASK_STATES.IDLE, TASK_STATES.STARTING, TASK_STATES.RUNNING]);
const VALID_STATES = new Set(Object.values(TASK_STATES));
const VALID_SUB_STATES = new Set(Object.values(TASK_SUB_STATES));
const VALID_RECOVERY_STATES = new Set(Object.values(RECOVERY_STATES));
const VALID_REMOTE_STATES = new Set(Object.values(REMOTE_STATES));
const VALID_CLAIM_STATES = new Set(Object.values(CLAIM_STATES));
const VALID_KINDS = new Set(Object.values(TASK_KINDS));

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function boundUtf8(value, maxBytes = MAX_LOG_BYTES) {
  const raw = String(value == null ? '' : value);
  const buf = Buffer.from(raw, 'utf8');
  if (buf.length <= maxBytes) return { text: raw, truncated: false };
  const marker = '\n...[truncated]...\n';
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const tailBudget = Math.max(0, maxBytes - markerBytes);
  let tail = buf.subarray(Math.max(0, buf.length - tailBudget)).toString('utf8');
  while (Buffer.byteLength(marker + tail, 'utf8') > maxBytes && tail.length > 0) {
    tail = tail.slice(1);
  }
  return { text: marker + tail, truncated: true };
}

function redactTaskText(value, projectRoot = '', maxBytes = MAX_LOG_BYTES) {
  let text = String(value == null ? '' : value)
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '');
  if (projectRoot) {
    const normRoot = String(projectRoot).replace(/\\/g, '/').replace(/\/+$/, '');
    text = text.replace(/\\/g, '/');
    text = text.replace(new RegExp(`${escapeRegExp(normRoot)}/`, 'gi'), '');
    text = text.replace(new RegExp(escapeRegExp(normRoot), 'gi'), '.');
  }
  text = redactSecrets(text)
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|etc|var|opt|root|tmp|private)[\\/])[^\s\r\n"']*/g, '<path>')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\s*[=:]\s*[^\s"']+/gi, '$1=[redacted]');
  return boundUtf8(text, maxBytes);
}

function sanitizeSummaryObject(value, projectRoot = '', maxBytes = MAX_RESULT_BYTES) {
  if (value == null) return { value: null, truncated: false };
  const stripped = stripSecrets(value);
  let json = '';
  try {
    json = JSON.stringify(stripped);
  } catch {
    json = String(stripped || '');
  }
  const redacted = redactTaskText(json, projectRoot, maxBytes);
  if (!redacted.truncated) {
    try {
      return { value: JSON.parse(redacted.text), truncated: false };
    } catch {
      return { value: { summary: redacted.text }, truncated: false };
    }
  }
  return { value: { summary: redacted.text, truncated: true }, truncated: true };
}

function cleanLine(value, maxLen = 200, projectRoot = '') {
  return redactTaskText(value, projectRoot, maxLen * 4).text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const taskId = String(raw.taskId || '').trim();
  if (!taskId || taskId.length > 128 || /[\s/\\]/.test(taskId)) return null;
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : TASK_KINDS.BACKGROUND_JOB;
  const state = VALID_STATES.has(raw.state) ? raw.state : TASK_STATES.FAILED;
  const subState = VALID_SUB_STATES.has(raw.subState) ? raw.subState : TASK_SUB_STATES.NORMAL;
  const recoveryState = VALID_RECOVERY_STATES.has(raw.recoveryState) ? raw.recoveryState : RECOVERY_STATES.NONE;
  const remoteState = VALID_REMOTE_STATES.has(raw.remoteState) ? raw.remoteState : REMOTE_STATES.LOCAL_ONLY;
  const claimState = VALID_CLAIM_STATES.has(raw.claimState) ? raw.claimState : CLAIM_STATES.NOT_APPLICABLE;
  const projectRoot = typeof raw.canonicalProjectRoot === 'string' ? raw.canonicalProjectRoot : '';
  const log = redactTaskText(raw.logTail || '', projectRoot, MAX_LOG_BYTES);
  const res = sanitizeSummaryObject(raw.resultSummary, projectRoot, MAX_RESULT_BYTES);
  const progressRaw = raw.progress && typeof raw.progress === 'object' ? raw.progress : null;
  const processRaw = raw.processMeta && typeof raw.processMeta === 'object' ? raw.processMeta : null;
  const now = Date.now();
  return {
    version: STORE_VERSION,
    taskId,
    kind,
    sourceAdapter: cleanLine(raw.sourceAdapter || kind, 64),
    sourceRef: cleanLine(raw.sourceRef || taskId, 128),
    title: cleanLine(raw.title || taskId, 160, projectRoot),
    projectId: raw.projectId ? String(raw.projectId).slice(0, 128) : null,
    projectKey: raw.projectKey ? String(raw.projectKey).slice(0, 128) : '',
    canonicalProjectRoot: projectRoot ? String(projectRoot).slice(0, 1024) : '',
    sessionId: raw.sessionId ? String(raw.sessionId).slice(0, 128) : null,
    ownerId: raw.ownerId != null ? String(raw.ownerId).slice(0, 64) : null,
    state,
    subState,
    recoveryState,
    remoteState,
    claimState,
    unread: raw.unread === true,
    cancelVerified: typeof raw.cancelVerified === 'boolean' ? raw.cancelVerified : null,
    executionMode: raw.executionMode ? cleanLine(raw.executionMode, 48) : null,
    configFingerprint: raw.configFingerprint ? String(raw.configFingerprint).slice(0, 128) : '',
    progress: progressRaw
      ? {
          percent: Number.isFinite(Number(progressRaw.percent))
            ? Math.max(0, Math.min(100, Math.round(Number(progressRaw.percent))))
            : null,
          phase: cleanLine(progressRaw.phase || '', 64, projectRoot),
          message: cleanLine(progressRaw.message || '', 240, projectRoot),
        }
      : null,
    processMeta: processRaw
      ? {
          pid: Number.isInteger(Number(processRaw.pid)) && Number(processRaw.pid) > 0 ? Number(processRaw.pid) : null,
          exitCode: Number.isInteger(Number(processRaw.exitCode)) ? Number(processRaw.exitCode) : null,
          startedAt: Number.isFinite(Number(processRaw.startedAt)) ? Number(processRaw.startedAt) : null,
        }
      : null,
    logTail: log.text,
    logTruncated: Boolean(raw.logTruncated || log.truncated),
    resultSummary: res.value,
    resultTruncated: Boolean(raw.resultTruncated || res.truncated),
    errorCode: raw.errorCode ? cleanLine(raw.errorCode, 80) : null,
    errorMessage: raw.errorMessage ? cleanLine(raw.errorMessage, 320, projectRoot) : null,
    usageRef: raw.usageRef ? cleanLine(raw.usageRef, 128) : null,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : null,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
    finishedAt: Number.isFinite(Number(raw.finishedAt)) ? Number(raw.finishedAt) : null,
    claimedAt: Number.isFinite(Number(raw.claimedAt)) ? Number(raw.claimedAt) : null,
    claimedBySessionId: raw.claimedBySessionId ? String(raw.claimedBySessionId).slice(0, 128) : null,
  };
}

function pruneRecords(records, maxHistory = DEFAULT_MAX_HISTORY) {
  const limit = Math.max(10, Math.floor(Number(maxHistory) || DEFAULT_MAX_HISTORY));
  if (records.length <= limit) return records;
  const protectedList = [];
  const evictable = [];
  for (const r of records) {
    const isProtected = ACTIVE_STATES.has(r.state)
      || r.claimState === CLAIM_STATES.UNCLAIMED
      || r.unread === true;
    if (isProtected) protectedList.push(r);
    else evictable.push(r);
  }
  evictable.sort((a, b) => (a.finishedAt || a.updatedAt || 0) - (b.finishedAt || b.updatedAt || 0));
  const keepEvictable = Math.max(0, limit - protectedList.length);
  const kept = evictable.slice(Math.max(0, evictable.length - keepEvictable));
  return [...protectedList, ...kept].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function createBackgroundTaskStore(options = {}) {
  const fsImpl = options.fs || fs;
  const userDataPath = options.userDataPath || '';
  const filePath = options.filePath || (userDataPath ? path.join(userDataPath, STORE_FILENAME) : '');
  const safeStorage = options.safeStorage || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const maxHistory = Number.isFinite(Number(options.maxHistory)) ? Number(options.maxHistory) : DEFAULT_MAX_HISTORY;

  let storageMode = 'memory-only';
  let lastCorruptedBackup = null;

  function canEncrypt() {
    if (!filePath || !safeStorage) return false;
    try {
      return typeof safeStorage.isEncryptionAvailable === 'function'
        && safeStorage.isEncryptionAvailable() === true
        && typeof safeStorage.encryptString === 'function'
        && typeof safeStorage.decryptString === 'function';
    } catch {
      return false;
    }
  }

  function backupCorrupted() {
    if (!filePath || !fsImpl.existsSync(filePath)) return null;
    const backup = `${filePath}.corrupted-${now()}`;
    try {
      fsImpl.renameSync(filePath, backup);
      lastCorruptedBackup = backup;
      return backup;
    } catch {
      return null;
    }
  }

  function load() {
    if (!canEncrypt()) {
      storageMode = 'memory-only';
      return { ok: true, records: [], storageMode, corrupted: false, backupPath: null };
    }
    storageMode = 'encrypted-disk';
    if (!fsImpl.existsSync(filePath)) {
      return { ok: true, records: [], storageMode, corrupted: false, backupPath: null };
    }
    try {
      const raw = fsImpl.readFileSync(filePath, 'utf8');
      const envelope = JSON.parse(raw);
      if (!envelope || envelope.version !== STORE_VERSION || envelope.cipher !== 'electron-safeStorage' || typeof envelope.payload !== 'string') {
        throw new Error('Invalid store envelope');
      }
      const decrypted = safeStorage.decryptString(Buffer.from(envelope.payload, 'base64'));
      const doc = JSON.parse(decrypted);
      if (!doc || doc.version !== STORE_VERSION || !Array.isArray(doc.tasks)) {
        throw new Error('Invalid store document');
      }
      const records = doc.tasks.map(normalizeRecord).filter(Boolean);
      return { ok: true, records: pruneRecords(records, maxHistory), storageMode, corrupted: false, backupPath: null };
    } catch {
      const backupPath = backupCorrupted();
      return {
        ok: false,
        code: 'TASK_STORAGE_CORRUPTED',
        records: [],
        storageMode,
        corrupted: true,
        backupPath,
      };
    }
  }

  function save(records = [], limitOverride = maxHistory) {
    const normalized = pruneRecords(
      (Array.isArray(records) ? records : []).map(normalizeRecord).filter(Boolean),
      limitOverride,
    );
    if (!canEncrypt()) {
      storageMode = 'memory-only';
      return { ok: true, persisted: false, storageMode, count: normalized.length };
    }
    storageMode = 'encrypted-disk';
    try {
      const dir = path.dirname(filePath);
      if (!fsImpl.existsSync(dir)) fsImpl.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({
        version: STORE_VERSION,
        savedAt: now(),
        tasks: normalized,
      });
      const encrypted = safeStorage.encryptString(payload);
      const envelope = JSON.stringify({
        version: STORE_VERSION,
        cipher: 'electron-safeStorage',
        payload: Buffer.from(encrypted).toString('base64'),
      });
      const temp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fsImpl.writeFileSync(temp, envelope, 'utf8');
      fsImpl.renameSync(temp, filePath);
      return { ok: true, persisted: true, storageMode, count: normalized.length };
    } catch (error) {
      return {
        ok: false,
        persisted: false,
        code: 'TASK_RESOURCE_EXHAUSTED',
        error: redactSecrets(error?.message || 'Failed to persist background tasks'),
        storageMode,
      };
    }
  }

  return {
    load,
    save,
    getStorageMode: () => storageMode,
    getLastCorruptedBackup: () => lastCorruptedBackup,
    getFilePath: () => filePath,
  };
}

module.exports = {
  STORE_VERSION,
  STORE_FILENAME,
  MAX_LOG_BYTES,
  MAX_RESULT_BYTES,
  DEFAULT_MAX_HISTORY,
  redactTaskText,
  sanitizeSummaryObject,
  normalizeRecord,
  pruneRecords,
  createBackgroundTaskStore,
};
