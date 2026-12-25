/**
 * Phase E14: Persistent Subagent Store
 *
 * Persists stable subagent identities, multi-turn message histories,
 * capability grants, config fingerprints, accumulated budget state,
 * parallel implement batch metadata, and E10 recovery/claim states.
 *
 * Security & Ownership invariants:
 * - Only operates on directories carrying valid `manifest.json` with
 *   `owner: 'codex-qq-desktop'` and matching `projectKey` (rejects symlinks).
 * - Startup hydration marks any leftover `running` / `queued` agents as
 *   `interrupted_needs_resume` (`interrupted_no_replay`) without replaying tools.
 * - Pruning never removes active, queued, unclaimed, or unresolved-worktree agents.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { computeProjectKey } = require('./file-checkpoint-store');
const { CLAIM_STATES, RECOVERY_STATES } = require('./task-contract');
const { stripSecrets } = require('./message-schema');

const SUBAGENT_OWNER = 'codex-qq-desktop';
const SCHEMA_VERSION = 1;
const SUBAGENT_ID_RE = /^sa_[a-f0-9]{16}$/;
const BATCH_ID_RE = /^sbatch_[a-f0-9]{12}$/;

const SUBAGENT_STATES = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  INTERRUPTED_NEEDS_RESUME: 'interrupted_needs_resume',
  CONFIG_CHANGED_BLOCKED: 'config_changed_blocked',
  EXTERNAL_STATE_UNCERTAIN: 'external_state_uncertain',
});

const ACTIVE_SUBAGENT_STATES = new Set([
  SUBAGENT_STATES.QUEUED,
  SUBAGENT_STATES.RUNNING,
]);

const ALLOWED_TRANSITIONS = new Map([
  [SUBAGENT_STATES.QUEUED, new Set([
    SUBAGENT_STATES.RUNNING,
    SUBAGENT_STATES.PAUSED,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.FAILED,
    SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME,
  ])],
  [SUBAGENT_STATES.RUNNING, new Set([
    SUBAGENT_STATES.PAUSED,
    SUBAGENT_STATES.COMPLETED,
    SUBAGENT_STATES.FAILED,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.PAUSED, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.RUNNING,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.COMPLETED, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.RUNNING,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.FAILED, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.RUNNING,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.CANCELLED, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
  ])],
  [SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
  ])],
  [SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN, new Set([
    SUBAGENT_STATES.QUEUED,
    SUBAGENT_STATES.CANCELLED,
    SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
  ])],
]);

const MAX_MESSAGES_PER_AGENT = 120;
const MAX_MESSAGE_CHARS = 16 * 1024;

function createSubagentId() {
  return `sa_${crypto.randomBytes(8).toString('hex')}`;
}

function createBatchId() {
  return `sbatch_${crypto.randomBytes(6).toString('hex')}`;
}

function isValidSubagentId(id) {
  return typeof id === 'string' && SUBAGENT_ID_RE.test(id);
}

function isValidBatchId(id) {
  return typeof id === 'string' && BATCH_ID_RE.test(id);
}

function canTransitionSubagentState(fromState, toState) {
  if (fromState === toState) return true;
  const set = ALLOWED_TRANSITIONS.get(fromState);
  return Boolean(set && set.has(toState));
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function assertNotSymlink(targetPath) {
  try {
    if (fs.existsSync(targetPath)) {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        const err = new Error(`Refusing symlink path in subagent store: ${targetPath}`);
        err.code = 'SUBAGENT_STORE_OWNERSHIP_INVALID';
        throw err;
      }
    }
  } catch (err) {
    if (err?.code === 'SUBAGENT_STORE_OWNERSHIP_INVALID') throw err;
  }
}

function sanitizeMessageEntry(entry, fallbackTurn = 1) {
  if (!entry || typeof entry !== 'object') return null;
  const role = entry.role === 'assistant' || entry.role === 'system' ? entry.role : 'user';
  const content = String(stripSecrets(String(entry.content ?? ''))).slice(0, MAX_MESSAGE_CHARS);
  return {
    turn: Math.max(1, Math.floor(Number(entry.turn) || fallbackTurn)),
    role,
    content,
    ts: typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : Date.now(),
  };
}

function summarizeRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  return {
    subagentId: rec.subagentId,
    taskId: rec.taskId || null,
    projectBindingId: rec.projectBindingId || null,
    parentSessionId: rec.parentSessionId || null,
    parentRunId: rec.parentRunId || null,
    parentSubagentId: rec.parentSubagentId || null,
    batchId: rec.batchId || null,
    depth: rec.depth || 1,
    kind: rec.kind || 'explore',
    title: rec.title || '',
    state: rec.state,
    recoveryState: rec.recoveryState || RECOVERY_STATES.NONE,
    claimState: rec.claimState || CLAIM_STATES.NOT_APPLICABLE,
    worktreeResultId: rec.worktreeResultId || null,
    turnCount: Array.isArray(rec.messages) ? rec.messages.filter((m) => m.role === 'user').length : 0,
    budgetState: rec.budgetState || {
      consumedTokens: 0,
      consumedCost: 0,
      consumedSteps: 0,
      consumedToolCalls: 0,
      lastPauseReason: null,
    },
    capabilityGrant: rec.capabilityGrant || null,
    lastSummary: String(rec.lastSummary || '').slice(0, 400),
    lastError: rec.lastError || null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function createSubagentStore({ projectRoot, userDataPath, projectKey: explicitKey, now = () => Date.now() } = {}) {
  if (!userDataPath) {
    throw new Error('createSubagentStore requires userDataPath');
  }
  const projectKey = explicitKey || computeProjectKey(projectRoot || 'default');
  const rootDir = path.join(userDataPath, 'subagents', projectKey);
  const manifestPath = path.join(rootDir, 'manifest.json');
  const indexPath = path.join(rootDir, 'index.json');
  const agentsDir = path.join(rootDir, 'agents');
  const batchesDir = path.join(rootDir, 'batches');

  function ensureOwnedRoot() {
    assertNotSymlink(rootDir);
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(batchesDir, { recursive: true });
    if (!fs.existsSync(manifestPath)) {
      atomicWriteJson(manifestPath, {
        owner: SUBAGENT_OWNER,
        schemaVersion: SCHEMA_VERSION,
        projectKey,
        createdAt: now(),
      });
    }
    const manifest = readJsonSafe(manifestPath);
    if (!manifest || manifest.owner !== SUBAGENT_OWNER || manifest.projectKey !== projectKey) {
      const err = new Error('Subagent store manifest ownership validation failed');
      err.code = 'SUBAGENT_STORE_OWNERSHIP_INVALID';
      throw err;
    }
    return true;
  }

  function verifyOwnedRoot() {
    assertNotSymlink(rootDir);
    if (!fs.existsSync(manifestPath)) return false;
    const manifest = readJsonSafe(manifestPath);
    return Boolean(manifest && manifest.owner === SUBAGENT_OWNER && manifest.projectKey === projectKey);
  }

  function agentFilePath(subagentId) {
    if (!isValidSubagentId(subagentId)) {
      const err = new Error(`Invalid subagentId: ${subagentId}`);
      err.code = 'SUBAGENT_NOT_FOUND';
      throw err;
    }
    return path.join(agentsDir, `${subagentId}.json`);
  }

  function batchFilePath(batchId) {
    if (!isValidBatchId(batchId)) {
      const err = new Error(`Invalid batchId: ${batchId}`);
      err.code = 'SUBAGENT_NOT_FOUND';
      throw err;
    }
    return path.join(batchesDir, `${batchId}.json`);
  }

  function loadIndex() {
    const raw = readJsonSafe(indexPath);
    if (raw && raw.schemaVersion === SCHEMA_VERSION && Array.isArray(raw.agents)) {
      return raw;
    }
    return { schemaVersion: SCHEMA_VERSION, projectKey, agents: [], updatedAt: now() };
  }

  function saveIndex(index) {
    ensureOwnedRoot();
    index.updatedAt = now();
    atomicWriteJson(indexPath, index);
  }

  function upsertIndexEntry(rec) {
    const index = loadIndex();
    const summary = summarizeRecord(rec);
    const idx = index.agents.findIndex((a) => a.subagentId === rec.subagentId);
    if (idx >= 0) index.agents[idx] = summary;
    else index.agents.unshift(summary);
    index.agents.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    saveIndex(index);
  }

  function createAgent(input = {}) {
    ensureOwnedRoot();
    const subagentId = isValidSubagentId(input.subagentId) ? input.subagentId : createSubagentId();
    const ts = now();
    const initialMessages = Array.isArray(input.messages)
      ? input.messages.map((m, i) => sanitizeMessageEntry(m, i + 1)).filter(Boolean).slice(-MAX_MESSAGES_PER_AGENT)
      : [];
    const rec = {
      schemaVersion: SCHEMA_VERSION,
      subagentId,
      taskId: input.taskId ? String(input.taskId) : null,
      projectBindingId: input.projectBindingId ? String(input.projectBindingId) : null,
      parentSessionId: input.parentSessionId ? String(input.parentSessionId) : null,
      parentRunId: input.parentRunId ? String(input.parentRunId) : null,
      parentSubagentId: input.parentSubagentId ? String(input.parentSubagentId) : null,
      batchId: isValidBatchId(input.batchId) ? input.batchId : null,
      depth: Math.max(1, Math.min(3, Math.floor(Number(input.depth) || 1))),
      kind: input.kind === 'implement' ? 'implement' : 'explore',
      title: String(stripSecrets(String(input.title || input.contextPacket?.goal || ''))).slice(0, 120),
      state: Object.values(SUBAGENT_STATES).includes(input.state) ? input.state : SUBAGENT_STATES.QUEUED,
      recoveryState: input.recoveryState || RECOVERY_STATES.NONE,
      claimState: input.claimState || CLAIM_STATES.NOT_APPLICABLE,
      contextPacket: input.contextPacket || { goal: '', focusPaths: [], selectedSnippets: [], attachmentRefs: [], skipped: [] },
      capabilityGrant: input.capabilityGrant || null,
      configFingerprint: input.configFingerprint || null,
      budgetState: {
        consumedTokens: Number(input.budgetState?.consumedTokens) || 0,
        consumedCost: Number(input.budgetState?.consumedCost) || 0,
        consumedSteps: Number(input.budgetState?.consumedSteps) || 0,
        consumedToolCalls: Number(input.budgetState?.consumedToolCalls) || 0,
        lastPauseReason: input.budgetState?.lastPauseReason || null,
      },
      worktreeResultId: input.worktreeResultId || null,
      worktreeChildPath: input.worktreeChildPath || null,
      messages: initialMessages,
      lastSummary: String(stripSecrets(String(input.lastSummary || ''))).slice(0, 8192),
      lastError: input.lastError || null,
      lastDrift: input.lastDrift || null,
      createdAt: ts,
      updatedAt: ts,
    };
    atomicWriteJson(agentFilePath(subagentId), rec);
    upsertIndexEntry(rec);
    return rec;
  }

  function getAgent(subagentId) {
    if (!isValidSubagentId(subagentId)) return null;
    if (!verifyOwnedRoot()) return null;
    return readJsonSafe(agentFilePath(subagentId));
  }

  function updateAgent(subagentId, patchOrFn) {
    ensureOwnedRoot();
    const current = getAgent(subagentId);
    if (!current) {
      const err = new Error(`Subagent not found: ${subagentId}`);
      err.code = 'SUBAGENT_NOT_FOUND';
      throw err;
    }
    const patch = typeof patchOrFn === 'function' ? patchOrFn(current) : (patchOrFn || {});
    const nextState = patch.state !== undefined ? patch.state : current.state;
    if (!canTransitionSubagentState(current.state, nextState)) {
      const err = new Error(`Invalid subagent state transition: ${current.state} -> ${nextState}`);
      err.code = 'SUBAGENT_STATE_INVALID';
      throw err;
    }
    const updated = {
      ...current,
      ...patch,
      subagentId: current.subagentId,
      schemaVersion: SCHEMA_VERSION,
      state: nextState,
      updatedAt: now(),
    };
    if (patch.lastSummary !== undefined) {
      updated.lastSummary = String(stripSecrets(String(patch.lastSummary || ''))).slice(0, 8192);
    }
    if (Array.isArray(patch.messages)) {
      updated.messages = patch.messages
        .map((m, i) => sanitizeMessageEntry(m, i + 1))
        .filter(Boolean)
        .slice(-MAX_MESSAGES_PER_AGENT);
    }
    atomicWriteJson(agentFilePath(subagentId), updated);
    upsertIndexEntry(updated);
    return updated;
  }

  function appendMessages(subagentId, entries = []) {
    return updateAgent(subagentId, (cur) => {
      const baseTurn = cur.messages.length > 0 ? (cur.messages[cur.messages.length - 1].turn || 1) : 0;
      const next = [...cur.messages];
      for (const entry of entries) {
        const sanitized = sanitizeMessageEntry(entry, baseTurn + 1);
        if (sanitized) next.push(sanitized);
      }
      return { messages: next.slice(-MAX_MESSAGES_PER_AGENT) };
    });
  }

  function listAgents(filter = {}) {
    if (!verifyOwnedRoot()) return [];
    const index = loadIndex();
    let list = Array.isArray(index.agents) ? [...index.agents] : [];
    if (filter.sessionId) {
      list = list.filter((a) => a.parentSessionId === filter.sessionId);
    }
    if (filter.batchId) {
      list = list.filter((a) => a.batchId === filter.batchId);
    }
    if (filter.state) {
      list = list.filter((a) => a.state === filter.state);
    }
    if (filter.kind) {
      list = list.filter((a) => a.kind === filter.kind);
    }
    if (filter.parentSubagentId) {
      list = list.filter((a) => a.parentSubagentId === filter.parentSubagentId);
    }
    if (filter.unclaimedOnly) {
      list = list.filter((a) => a.claimState === CLAIM_STATES.UNCLAIMED);
    }
    if (filter.recoveryOnly) {
      list = list.filter((a) =>
        a.recoveryState !== RECOVERY_STATES.NONE
        || a.state === SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME
        || a.state === SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED
        || a.state === SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN
      );
    }
    const limit = Math.max(1, Math.min(200, Number(filter.limit) || 100));
    return list.slice(0, limit);
  }

  function saveBatch(batch) {
    ensureOwnedRoot();
    const batchId = isValidBatchId(batch?.batchId) ? batch.batchId : createBatchId();
    const ts = now();
    const existing = readJsonSafe(batchFilePath(batchId));
    const rec = {
      schemaVersion: SCHEMA_VERSION,
      batchId,
      projectBindingId: batch.projectBindingId || existing?.projectBindingId || null,
      parentSessionId: batch.parentSessionId || existing?.parentSessionId || null,
      parentRunId: batch.parentRunId || existing?.parentRunId || null,
      subagentIds: Array.isArray(batch.subagentIds) ? [...new Set(batch.subagentIds)] : (existing?.subagentIds || []),
      appliedOrder: Array.isArray(batch.appliedOrder) ? [...batch.appliedOrder] : (existing?.appliedOrder || []),
      createdAt: existing?.createdAt || ts,
      updatedAt: ts,
    };
    atomicWriteJson(batchFilePath(batchId), rec);
    return rec;
  }

  function getBatch(batchId) {
    if (!isValidBatchId(batchId)) return null;
    if (!verifyOwnedRoot()) return null;
    return readJsonSafe(batchFilePath(batchId));
  }

  function listBatches() {
    if (!verifyOwnedRoot()) return [];
    if (!fs.existsSync(batchesDir)) return [];
    const out = [];
    for (const file of fs.readdirSync(batchesDir)) {
      if (!file.endsWith('.json')) continue;
      const data = readJsonSafe(path.join(batchesDir, file));
      if (data && isValidBatchId(data.batchId)) out.push(data);
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * Startup crash recovery: mark any leftover active (running/queued) agents
   * as `interrupted_needs_resume` with `interrupted_no_replay` — NEVER replay.
   */
  function hydrateOnStartup() {
    if (!verifyOwnedRoot()) return { hydrated: 0, interruptedIds: [] };
    const interruptedIds = [];
    const rebuiltIndex = [];
    if (fs.existsSync(agentsDir)) {
      for (const file of fs.readdirSync(agentsDir)) {
        if (!file.endsWith('.json')) continue;
        const full = path.join(agentsDir, file);
        const rec = readJsonSafe(full);
        if (!rec || !isValidSubagentId(rec.subagentId)) continue;
        if (ACTIVE_SUBAGENT_STATES.has(rec.state)) {
          rec.state = SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME;
          rec.recoveryState = RECOVERY_STATES.INTERRUPTED_NO_REPLAY;
          rec.claimState = CLAIM_STATES.UNCLAIMED;
          rec.lastError = rec.lastError || '应用重启导致子 Agent 中断，请核对后显式恢复或丢弃（不会自动重放）';
          rec.updatedAt = now();
          atomicWriteJson(full, rec);
          interruptedIds.push(rec.subagentId);
        }
        rebuiltIndex.push(summarizeRecord(rec));
      }
    }
    rebuiltIndex.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    saveIndex({ schemaVersion: SCHEMA_VERSION, projectKey, agents: rebuiltIndex, updatedAt: now() });
    return { hydrated: rebuiltIndex.length, interruptedIds };
  }

  /**
   * Safely prune expired terminal & claimed records only.
   * Never removes running, queued, unclaimed, or unresolved-worktree agents.
   */
  function prune({ retentionDays = 14, unresolvedWorktreeIds = new Set() } = {}) {
    if (!verifyOwnedRoot()) return { ok: true, prunedCount: 0, prunedIds: [] };
    const days = Math.max(1, Math.min(90, Math.floor(Number(retentionDays) || 14)));
    const cutoff = now() - days * 24 * 60 * 60 * 1000;
    const unresolved = unresolvedWorktreeIds instanceof Set
      ? unresolvedWorktreeIds
      : new Set(Array.isArray(unresolvedWorktreeIds) ? unresolvedWorktreeIds : []);
    const index = loadIndex();
    const kept = [];
    const prunedIds = [];
    for (const item of index.agents) {
      const protectedState = ACTIVE_SUBAGENT_STATES.has(item.state)
        || item.claimState === CLAIM_STATES.UNCLAIMED
        || item.state === SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME
        || item.state === SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED
        || item.state === SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN
        || (item.worktreeResultId && unresolved.has(item.worktreeResultId));
      if (!protectedState && (item.updatedAt || 0) < cutoff) {
        const fp = path.join(agentsDir, `${item.subagentId}.json`);
        try {
          assertNotSymlink(fp);
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch { /* ignore */ }
        prunedIds.push(item.subagentId);
      } else {
        kept.push(item);
      }
    }
    if (prunedIds.length > 0) {
      saveIndex({ schemaVersion: SCHEMA_VERSION, projectKey, agents: kept, updatedAt: now() });
    }
    return { ok: true, prunedCount: prunedIds.length, prunedIds };
  }

  return {
    projectKey,
    rootDir,
    ensureOwnedRoot,
    verifyOwnedRoot,
    createAgent,
    getAgent,
    updateAgent,
    appendMessages,
    listAgents,
    saveBatch,
    getBatch,
    listBatches,
    hydrateOnStartup,
    prune,
  };
}

module.exports = {
  SUBAGENT_OWNER,
  SCHEMA_VERSION,
  SUBAGENT_ID_RE,
  BATCH_ID_RE,
  SUBAGENT_STATES,
  ACTIVE_SUBAGENT_STATES,
  createSubagentId,
  createBatchId,
  isValidSubagentId,
  isValidBatchId,
  canTransitionSubagentState,
  summarizeRecord,
  createSubagentStore,
};
