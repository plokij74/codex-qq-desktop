'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { STATUSES, validWatchRef, validPrNumber, normalizeRuns } = require('./ci-watch-state');
const { normalizeSha } = require('./remote-ci-state');
const { redactSecrets } = require('./secret-manager');

const STORE_VERSION = 1;
const STORE_FILENAME = 'ci-watches.json';

function serializeRecord(record) {
  return {
    watchRef: record.watchRef,
    projectPath: record.projectPath,
    projectKey: record.projectKey,
    prNumber: record.prNumber,
    status: record.status,
    outcome: record.outcome || null,
    runs: Array.isArray(record.runs) ? record.runs : [],
    repo: record.repo
      ? {
          repoKey: record.repo.repoKey,
          host: record.repo.host,
          nameWithOwner: record.repo.nameWithOwner,
          repoRoot: record.repo.repoRoot,
        }
      : null,
    headSha: record.headSha || '',
    headRefName: record.headRefName || '',
    revision: Number.isInteger(record.revision) ? record.revision : 0,
    createdAt: record.createdAt,
    deadlineAt: record.deadlineAt,
    lastCheckedAt: record.lastCheckedAt || null,
    finishedAt: record.finishedAt || null,
    unread: record.unread === true,
    waitingForAttempt: record.waitingForAttempt === true,
    reasonCode: record.reasonCode || '',
    errors: Number.isInteger(record.errors) ? record.errors : 0,
    barrierVersion: Number.isInteger(record.barrierVersion) ? record.barrierVersion : 0,
    seenAttempts: record.seenAttempts instanceof Map
      ? [...record.seenAttempts.entries()]
      : (Array.isArray(record.seenAttempts) ? record.seenAttempts : []),
    hostHint: record.hostHint || '',
    pausedForRestart: record.pausedForRestart === true,
  };
}

function hydrateRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!validWatchRef(raw.watchRef) || !validPrNumber(raw.prNumber)) return null;
  if (typeof raw.projectPath !== 'string' || !raw.projectPath || typeof raw.projectKey !== 'string' || !raw.projectKey) return null;
  if (!STATUSES.has(raw.status)) return null;
  const headSha = normalizeSha(raw.headSha) || '';
  const runs = headSha && Array.isArray(raw.runs) ? (normalizeRuns(raw.runs, headSha) || []) : [];
  const seenAttempts = new Map();
  if (Array.isArray(raw.seenAttempts)) {
    for (const pair of raw.seenAttempts) {
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && Number.isSafeInteger(pair[1]) && pair[1] >= 1) {
        seenAttempts.set(pair[0], pair[1]);
      }
    }
  }
  return {
    watchRef: raw.watchRef,
    projectPath: raw.projectPath,
    projectKey: raw.projectKey,
    prNumber: raw.prNumber,
    status: raw.status,
    outcome: raw.outcome || null,
    runs,
    repo: raw.repo && typeof raw.repo === 'object' && raw.repo.repoKey && raw.repo.host && raw.repo.nameWithOwner
      ? {
          repoKey: String(raw.repo.repoKey),
          host: String(raw.repo.host),
          nameWithOwner: String(raw.repo.nameWithOwner),
          repoRoot: String(raw.repo.repoRoot || raw.projectPath),
        }
      : null,
    headSha,
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName.slice(0, 256) : '',
    revision: Number.isInteger(raw.revision) ? raw.revision : 0,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    deadlineAt: Number.isFinite(Number(raw.deadlineAt)) ? Number(raw.deadlineAt) : Date.now(),
    lastCheckedAt: Number.isFinite(Number(raw.lastCheckedAt)) ? Number(raw.lastCheckedAt) : null,
    nextPollAt: null,
    finishedAt: Number.isFinite(Number(raw.finishedAt)) ? Number(raw.finishedAt) : null,
    unread: raw.unread === true,
    waitingForAttempt: raw.waitingForAttempt === true,
    reasonCode: typeof raw.reasonCode === 'string' ? raw.reasonCode : '',
    errors: Number.isInteger(raw.errors) ? raw.errors : 0,
    stableFingerprint: '',
    stableSince: null,
    barrierVersion: Number.isInteger(raw.barrierVersion) ? raw.barrierVersion : 0,
    seenAttempts,
    inflight: false,
    pollGeneration: 0,
    hostHint: typeof raw.hostHint === 'string' ? raw.hostHint : '',
    pausedForRestart: raw.pausedForRestart === true,
  };
}

function createCiWatchStore(options = {}) {
  const fsImpl = options.fs || fs;
  const userDataPath = options.userDataPath || '';
  const filePath = options.filePath || (userDataPath ? path.join(userDataPath, STORE_FILENAME) : '');
  const safeStorage = options.safeStorage || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let storageMode = 'memory-only';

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

  function load() {
    if (!canEncrypt()) {
      storageMode = 'memory-only';
      return { ok: true, watches: [], expectations: [], hostCooldowns: [], storageMode, corrupted: false, backupPath: null };
    }
    storageMode = 'encrypted-disk';
    if (!fsImpl.existsSync(filePath)) {
      return { ok: true, watches: [], expectations: [], hostCooldowns: [], storageMode, corrupted: false, backupPath: null };
    }
    try {
      const envelope = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      if (!envelope || envelope.version !== STORE_VERSION || envelope.cipher !== 'electron-safeStorage' || typeof envelope.payload !== 'string') {
        throw new Error('Invalid CI watch store envelope');
      }
      const doc = JSON.parse(safeStorage.decryptString(Buffer.from(envelope.payload, 'base64')));
      if (!doc || doc.version !== STORE_VERSION || !Array.isArray(doc.watches)) {
        throw new Error('Invalid CI watch store document');
      }
      const watches = doc.watches.map(hydrateRecord).filter(Boolean);
      const expectations = Array.isArray(doc.expectations) ? doc.expectations : [];
      const hostCooldowns = Array.isArray(doc.hostCooldowns) ? doc.hostCooldowns : [];
      return { ok: true, watches, expectations, hostCooldowns, storageMode, corrupted: false, backupPath: null };
    } catch {
      let backupPath = null;
      try {
        backupPath = `${filePath}.corrupted-${now()}`;
        fsImpl.renameSync(filePath, backupPath);
      } catch {
        backupPath = null;
      }
      return {
        ok: false,
        code: 'TASK_STORAGE_CORRUPTED',
        watches: [],
        expectations: [],
        hostCooldowns: [],
        storageMode,
        corrupted: true,
        backupPath,
      };
    }
  }

  function save(snapshot = {}) {
    if (!canEncrypt()) {
      storageMode = 'memory-only';
      return { ok: true, persisted: false, storageMode };
    }
    storageMode = 'encrypted-disk';
    try {
      const dir = path.dirname(filePath);
      if (!fsImpl.existsSync(dir)) fsImpl.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({
        version: STORE_VERSION,
        savedAt: now(),
        watches: (Array.isArray(snapshot.watches) ? snapshot.watches : []).map(serializeRecord),
        expectations: Array.isArray(snapshot.expectations) ? snapshot.expectations : [],
        hostCooldowns: Array.isArray(snapshot.hostCooldowns) ? snapshot.hostCooldowns : [],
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
      return { ok: true, persisted: true, storageMode };
    } catch (error) {
      return {
        ok: false,
        persisted: false,
        code: 'TASK_RESOURCE_EXHAUSTED',
        error: redactSecrets(error?.message || 'Failed to persist CI watches'),
        storageMode,
      };
    }
  }

  return {
    load,
    save,
    getStorageMode: () => storageMode,
    getFilePath: () => filePath,
  };
}

module.exports = {
  STORE_VERSION,
  STORE_FILENAME,
  serializeRecord,
  hydrateRecord,
  createCiWatchStore,
};
