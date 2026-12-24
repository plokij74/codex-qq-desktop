/**
 * Session Import (Phase E12: G20)
 *
 * Pure validation, preview, sanitization, conflict resolution, and commit helpers
 * for importing v1 / v2 / bundle JSON session files.
 *
 * Security invariants:
 * - Zero-permission restore: never inherits projectPath, workspace root, grants,
 *   pending approvals, pending worktree results, or pending memory candidates.
 * - Fails closed on malformed JSON, unsupported version, oversized payloads,
 *   excessive nesting/nodes, or prototype-pollution keys.
 * - Single corrupted/unsupported attachment bundle items degrade safely to
 *   corrupt/missing/unsupported without crashing the whole session import.
 * - Never executes tools, never reads host filesystem paths from imported payloads.
 */
'use strict';

const crypto = require('node:crypto');
const {
  normalizeMessage,
  projectToStorageJson,
  stripSecrets,
  PART_TYPES,
  ATTACHMENT_STATUS,
  PLAN_STATUS,
} = require('./message-schema');
const { computeSessionFingerprint, sanitizeLineage, BUNDLE_LIMITS } = require('./session-export');

const IMPORT_LIMITS = Object.freeze({
  MAX_FILE_BYTES: 24 * 1024 * 1024,
  MAX_JSON_DEPTH: 32,
  MAX_JSON_NODES: 100000,
  MAX_MESSAGES: 2000,
  MAX_TITLE_CHARS: 200,
  MAX_BUNDLE_ITEMS: BUNDLE_LIMITS.MAX_ITEMS,
  MAX_BUNDLE_RAW_BYTES: BUNDLE_LIMITS.MAX_RAW_BYTES,
  PREVIEW_TTL_MS: 5 * 60 * 1000,
  MAX_PENDING_PREVIEWS: 16,
});

const SUPPORTED_VERSIONS = new Set([1, 2]);
const ALLOWED_CONFLICT_STRATEGIES = new Set(['copy_new_id', 'skip', 'replace']);
const ALLOWED_SESSION_KINDS = new Set(['chat', 'task', 'demo-contact']);
const ALLOWED_AGENT_MODES = new Set(['chat', 'ask', 'agent', 'plan']);
const ALLOWED_IDENTITY_TYPES = new Set(['codex', 'custom', 'demo-contact']);

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const FORBIDDEN_AUTHORITY_KEYS = new Set([
  'pendingApprovals',
  'pendingWorktreeResults',
  'pendingMemoryCandidates',
  'grant',
  'grants',
  'windowGrant',
  'namespaceGrant',
  'attachmentGrant',
  'ticket',
  'tickets',
  'previewId',
  'storagePath',
  'localAbsPath',
  'projectPath',
  'workspaceRoot',
]);

function importError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeTitle(raw, fallback = '导入会话') {
  const s = String(raw || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, IMPORT_LIMITS.MAX_TITLE_CHARS);
  return s || fallback;
}

function createImportedSessionId() {
  return `s_imp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Walk parsed JSON tree to enforce bounded depth, bounded node count,
 * reject prototype-pollution keys, and collect stripped forbidden authority fields.
 */
function inspectParsedTree(root) {
  let nodeCount = 0;
  const forbiddenFound = new Set();

  function walk(node, depth) {
    if (depth > IMPORT_LIMITS.MAX_JSON_DEPTH) {
      throw importError('SESSION_IMPORT_LIMIT', `导入 JSON 嵌套深度超过上限 (${IMPORT_LIMITS.MAX_JSON_DEPTH})`);
    }
    nodeCount++;
    if (nodeCount > IMPORT_LIMITS.MAX_JSON_NODES) {
      throw importError('SESSION_IMPORT_LIMIT', `导入 JSON 节点数超过上限 (${IMPORT_LIMITS.MAX_JSON_NODES})`);
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) {
        if (PROTO_POLLUTION_KEYS.has(key)) {
          throw importError('SESSION_IMPORT_INVALID', `导入文件包含非法原型键: ${key}`);
        }
        if (FORBIDDEN_AUTHORITY_KEYS.has(key)) {
          forbiddenFound.add(key);
        }
        walk(node[key], depth + 1);
      }
    }
  }

  walk(root, 0);
  return { nodeCount, forbiddenFound: [...forbiddenFound] };
}

/**
 * Strip forbidden runtime authority, downgrade proposed/approved/executing plans to expired,
 * and mark metadata-only or degraded attachments with their exact safe status.
 */
function sanitizeImportedMessages(rawMessages, {
  sessionId,
  hasEmbeddedBundle = false,
  validBundleIds = new Set(),
  degradedStatusById = new Map(),
} = {}) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  if (list.length > IMPORT_LIMITS.MAX_MESSAGES) {
    throw importError('SESSION_IMPORT_LIMIT', `导入消息数超过上限 (${IMPORT_LIMITS.MAX_MESSAGES})`);
  }
  let attachmentRefCount = 0;
  let unavailableAttachmentCount = 0;
  let compactSummaryCount = 0;

  const messages = list.map((raw) => {
    const clean = stripSecrets(raw);
    const norm = normalizeMessage({ ...clean, sessionId });
    if (norm.compact) compactSummaryCount++;

    // Zero-permission restore: never keep proposed/approved/executing plans active
    let planStatus = norm.planStatus;
    if (planStatus === PLAN_STATUS.PROPOSED || planStatus === PLAN_STATUS.APPROVED || planStatus === PLAN_STATUS.EXECUTING) {
      planStatus = PLAN_STATUS.EXPIRED;
    }

    const parts = (norm.parts || []).map((part) => {
      if (part.type === PART_TYPES.PLAN) {
        const nextStatus = (part.status === PLAN_STATUS.PROPOSED || part.status === PLAN_STATUS.APPROVED || part.status === PLAN_STATUS.EXECUTING)
          ? PLAN_STATUS.EXPIRED
          : part.status;
        return { ...part, status: nextStatus };
      }
      if (part.type === PART_TYPES.ATTACHMENT_REF) {
        attachmentRefCount++;
        if (hasEmbeddedBundle && validBundleIds.has(part.attachmentId)) {
          return {
            ...part,
            status: ATTACHMENT_STATUS.READY,
            storageRef: null,
            errorMessage: null,
          };
        }
        unavailableAttachmentCount++;
        const degraded = degradedStatusById.get(part.attachmentId);
        const status = degraded ? degraded.status : ATTACHMENT_STATUS.LEGACY_UNAVAILABLE;
        const reason = degraded
          ? degraded.reason
          : '已导入历史元信息（原件未随文件包含）';
        return {
          ...part,
          refVersion: [1, 2, 3].includes(part.refVersion) ? part.refVersion : (degraded ? 1 : part.refVersion),
          status,
          storageRef: null,
          errorMessage: reason,
        };
      }
      return part;
    });

    return projectToStorageJson({
      ...norm,
      sessionId,
      parts,
      planStatus,
    });
  });

  return {
    messages,
    stats: {
      messageCount: messages.length,
      attachmentRefCount,
      unavailableAttachmentCount,
      compactSummaryCount,
    },
  };
}

/**
 * Validate embedded attachment bundle items.
 * Malformed bundle root / unsupported bundleVersion fails closed.
 * Individual corrupted/missing/oversized items degrade safely to corrupt/missing/unsupported
 * so the rest of the session and valid attachments can still be imported.
 */
function validateAttachmentBundle(bundle) {
  if (!isPlainObject(bundle)) {
    throw importError('SESSION_IMPORT_INVALID', '附件包结构无效');
  }
  if (bundle.bundleVersion !== 1) {
    throw importError('SESSION_IMPORT_VERSION_UNSUPPORTED', `不支持的附件包版本: ${String(bundle.bundleVersion)}`);
  }
  if (!Array.isArray(bundle.items)) {
    throw importError('SESSION_IMPORT_INVALID', '附件包缺少 items 数组');
  }

  let totalRawBytes = 0;
  const decodedItems = [];
  const degradedItems = [];
  const seenIds = new Set();

  for (let i = 0; i < bundle.items.length; i++) {
    const item = bundle.items[i];
    if (!isPlainObject(item)) {
      degradedItems.push({ attachmentId: `unknown_${i}`, name: 'unnamed_file', status: ATTACHMENT_STATUS.CORRUPT, reason: '附件条目结构无效' });
      continue;
    }
    const attachmentId = typeof item.attachmentId === 'string' && item.attachmentId && item.attachmentId.length <= 128
      ? item.attachmentId
      : `invalid_${i}`;
    const name = String(item.name || 'unnamed_file').slice(0, 255);

    if (decodedItems.length >= IMPORT_LIMITS.MAX_BUNDLE_ITEMS) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.UNSUPPORTED, reason: `超出附件包数量上限 (${IMPORT_LIMITS.MAX_BUNDLE_ITEMS})` });
      continue;
    }
    if (seenIds.has(attachmentId)) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.CORRUPT, reason: '附件 ID 重复' });
      continue;
    }
    seenIds.add(attachmentId);

    if (typeof item.dataBase64 !== 'string' || !item.dataBase64.length) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.MISSING, reason: '附件缺少内容数据' });
      continue;
    }
    const rawBytes = Buffer.from(item.dataBase64, 'base64');
    if (totalRawBytes + rawBytes.length > IMPORT_LIMITS.MAX_BUNDLE_RAW_BYTES) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.UNSUPPORTED, reason: '超出附件包总字节上限' });
      continue;
    }
    if (Number.isSafeInteger(item.rawByteLength) && item.rawByteLength !== rawBytes.length) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.CORRUPT, reason: '附件字节长度与声明不一致' });
      continue;
    }
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256)) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.CORRUPT, reason: '附件缺少合法 SHA-256 校验值' });
      continue;
    }
    const actualHash = crypto.createHash('sha256').update(rawBytes).digest('hex');
    if (actualHash.toLowerCase() !== item.sha256.toLowerCase()) {
      degradedItems.push({ attachmentId, name, status: ATTACHMENT_STATUS.CORRUPT, reason: '附件 SHA-256 校验失败' });
      continue;
    }

    totalRawBytes += rawBytes.length;
    decodedItems.push({
      attachmentId,
      refVersion: Number.isSafeInteger(item.refVersion) ? item.refVersion : 1,
      mediaKind: typeof item.mediaKind === 'string' ? item.mediaKind : 'text',
      format: typeof item.format === 'string' ? item.format : null,
      name,
      mimeType: String(item.mimeType || 'text/plain').slice(0, 127),
      source: ['user_upload', 'at_project_ref', 'archive_extract'].includes(item.source) ? item.source : 'user_upload',
      rawBytes,
      rawDigest: actualHash,
      provenance: isPlainObject(item.provenance) ? stripSecrets(item.provenance) : null,
      image: isPlainObject(item.image) ? item.image : null,
    });
  }

  const omittedList = Array.isArray(bundle.omitted) ? bundle.omitted : [];
  for (const o of omittedList) {
    if (o && typeof o.attachmentId === 'string' && o.attachmentId) {
      degradedItems.push({
        attachmentId: o.attachmentId,
        name: String(o.name || 'unnamed_file').slice(0, 255),
        status: ATTACHMENT_STATUS.MISSING,
        reason: `导出时已省略 (${String(o.reason || 'unavailable').slice(0, 64)})`,
      });
    }
  }

  return {
    items: decodedItems,
    degradedItems,
    totalRawBytes,
    omittedCount: omittedList.length,
  };
}

/**
 * Parse and validate raw JSON text of an exported session file.
 */
function parseAndValidateImportText(rawText, { existingSessions = [] } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw importError('SESSION_IMPORT_INVALID', '导入文件内容为空');
  }
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength > IMPORT_LIMITS.MAX_FILE_BYTES) {
    throw importError('SESSION_IMPORT_LIMIT', `导入文件超过 ${Math.round(IMPORT_LIMITS.MAX_FILE_BYTES / (1024 * 1024))} MiB 上限`);
  }

  // Reject raw __proto__ keys before JSON.parse turns them into object properties
  if (/"__proto__"\s*:/.test(rawText)) {
    throw importError('SESSION_IMPORT_INVALID', '导入文件包含非法原型键: __proto__');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw importError('SESSION_IMPORT_INVALID', '导入文件不是合法的 JSON');
  }

  if (!isPlainObject(parsed)) {
    throw importError('SESSION_IMPORT_INVALID', '导入 JSON 根节点必须是对象');
  }

  const { forbiddenFound } = inspectParsedTree(parsed);

  if (!SUPPORTED_VERSIONS.has(parsed.version)) {
    throw importError('SESSION_IMPORT_VERSION_UNSUPPORTED', `不支持的导出版本: ${String(parsed.version)}`);
  }
  if (!isPlainObject(parsed.session)) {
    throw importError('SESSION_IMPORT_INVALID', '导入文件缺少 session 对象');
  }
  if (!Array.isArray(parsed.session.messages)) {
    throw importError('SESSION_IMPORT_INVALID', '导入会话缺少 messages 数组');
  }

  const warnings = [];
  for (const key of forbiddenFound) {
    warnings.push(`已丢弃不受信任的运行态/权限字段: ${key}`);
  }

  const attachmentMode = parsed.version === 2 && parsed.attachmentMode === 'embedded_bundle'
    ? 'embedded_bundle'
    : 'metadata_only';

  let validatedBundle = null;
  if (attachmentMode === 'embedded_bundle') {
    if (!parsed.attachmentBundle) {
      throw importError('SESSION_IMPORT_INVALID', '声明了 embedded_bundle 但缺少 attachmentBundle 字段');
    }
    validatedBundle = validateAttachmentBundle(parsed.attachmentBundle);
    if (validatedBundle.degradedItems.length > 0) {
      warnings.push(`附件包中有 ${validatedBundle.degradedItems.length} 个附件校验失败或受限，已安全降级`);
    }
  }

  const sourceSession = parsed.session;
  const sourceId = typeof sourceSession.id === 'string' && sourceSession.id.trim() ? sourceSession.id.trim().slice(0, 128) : null;
  const title = sanitizeTitle(sourceSession.title);

  // Security invariant: demo-contact must NEVER be upgraded to AI/codex
  const isDemoContact = sourceSession.kind === 'demo-contact' || sourceSession.identityType === 'demo-contact';
  const kind = isDemoContact
    ? 'demo-contact'
    : (ALLOWED_SESSION_KINDS.has(sourceSession.kind) ? sourceSession.kind : 'chat');
  const agentMode = isDemoContact
    ? 'chat'
    : (ALLOWED_AGENT_MODES.has(sourceSession.agentMode) ? sourceSession.agentMode : 'agent');
  const identityType = isDemoContact
    ? 'demo-contact'
    : (ALLOWED_IDENTITY_TYPES.has(sourceSession.identityType) ? sourceSession.identityType : 'codex');

  const validBundleIds = new Set(validatedBundle ? validatedBundle.items.map((i) => i.attachmentId) : []);
  const degradedStatusById = new Map();
  if (validatedBundle) {
    for (const d of validatedBundle.degradedItems) {
      degradedStatusById.set(d.attachmentId, d);
    }
  }

  const previewSessionId = sourceId || 'preview_session';
  const { messages, stats } = sanitizeImportedMessages(sourceSession.messages, {
    sessionId: previewSessionId,
    hasEmbeddedBundle: Boolean(validatedBundle),
    validBundleIds,
    degradedStatusById,
  });

  const computedFingerprint = computeSessionFingerprint({
    title,
    kind,
    identityType,
    messages,
  });

  if (parsed.version === 2 && typeof parsed.contentFingerprint === 'string' && parsed.contentFingerprint) {
    if (parsed.contentFingerprint !== computedFingerprint) {
      warnings.push('内容摘要与导出声明存在差异（可能因脱敏或历史字段清理）');
    }
  }

  const existingList = Array.isArray(existingSessions) ? existingSessions : [];
  const sameIdSession = sourceId ? existingList.find((s) => s && s.id === sourceId) : null;
  const sameFingerprintSession = existingList.find((s) => {
    if (!s) return false;
    const fp = s.contentFingerprint || (Array.isArray(s.messages) ? computeSessionFingerprint(s) : null);
    return fp && fp === computedFingerprint;
  });

  if (stats.unavailableAttachmentCount > 0) {
    warnings.push(`有 ${stats.unavailableAttachmentCount} 个历史附件仅含元信息或已降级，不会从本机重新读取原件`);
  }
  warnings.push('导入会话默认零权限（不自动绑定项目目录、不执行历史工具、旧计划均已过期）');

  return {
    version: parsed.version,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : null,
    attachmentMode,
    sourceId,
    title,
    kind,
    peer: isDemoContact
      ? 'demo-contact'
      : (typeof sourceSession.peer === 'string' ? sourceSession.peer.slice(0, 64) : 'codex'),
    agentMode,
    identityType,
    customAgentId: identityType === 'custom' && typeof sourceSession.customAgentId === 'string' ? sourceSession.customAgentId.slice(0, 128) : null,
    customAgentName: identityType === 'custom' && typeof sourceSession.customAgentName === 'string' ? sourceSession.customAgentName.slice(0, 128) : null,
    customAgentEmoji: identityType === 'custom' && typeof sourceSession.customAgentEmoji === 'string' ? sourceSession.customAgentEmoji.slice(0, 16) : null,
    lineage: sanitizeLineage(sourceSession.lineage) || null,
    createdAt: Number.isFinite(sourceSession.createdAt) ? Math.floor(sourceSession.createdAt) : Date.now(),
    updatedAt: Number.isFinite(sourceSession.updatedAt) ? Math.floor(sourceSession.updatedAt) : Date.now(),
    messages,
    contentFingerprint: computedFingerprint,
    bundle: validatedBundle,
    stats: {
      ...stats,
      bundleItemCount: validatedBundle ? validatedBundle.items.length : 0,
      bundleDegradedCount: validatedBundle ? validatedBundle.degradedItems.length : 0,
      bundleTotalBytes: validatedBundle ? validatedBundle.totalRawBytes : 0,
      bundleOmittedCount: validatedBundle ? validatedBundle.omittedCount : 0,
      sourceFileBytes: byteLength,
    },
    conflicts: {
      hasIdConflict: Boolean(sameIdSession),
      conflictingSessionId: sameIdSession ? sameIdSession.id : null,
      conflictingSessionActive: Boolean(sameIdSession && sameIdSession.active),
      hasContentDuplicate: Boolean(sameFingerprintSession),
      duplicateSessionId: sameFingerprintSession ? sameFingerprintSession.id : null,
    },
    warnings,
  };
}

/**
 * Rewrite attachmentId references inside messages according to oldId -> newId map,
 * and mark any attachmentId in degradedIds with its degraded status.
 */
function rewriteMessageAttachmentIds(messages, idMap = {}, degradedById = null) {
  const hasMap = idMap && Object.keys(idMap).length > 0;
  const hasDeg = degradedById && degradedById.size > 0;
  if (!hasMap && !hasDeg) return messages;
  return messages.map((msg) => {
    if (!Array.isArray(msg.parts) || !msg.parts.length) return msg;
    let changed = false;
    const nextParts = msg.parts.map((p) => {
      if (p && p.type === PART_TYPES.ATTACHMENT_REF && p.attachmentId) {
        if (hasMap && idMap[p.attachmentId]) {
          changed = true;
          return {
            ...p,
            attachmentId: idMap[p.attachmentId],
            status: ATTACHMENT_STATUS.READY,
            errorMessage: null,
          };
        }
        if (hasDeg && degradedById.has(p.attachmentId)) {
          changed = true;
          const d = degradedById.get(p.attachmentId);
          return {
            ...p,
            status: d.status || ATTACHMENT_STATUS.LEGACY_UNAVAILABLE,
            errorMessage: d.reason || '附件导入降级',
          };
        }
      }
      return p;
    });
    return changed ? { ...msg, parts: nextParts } : msg;
  });
}

/**
 * Materialize a validated import preview into a clean renderer-ready session object.
 * Supports conflictStrategy: 'copy_new_id' | 'skip' | 'replace'.
 * Rejects 'replace' when the conflicting session is currently active/running.
 */
function buildImportedSession(validated, {
  conflictStrategy = 'copy_new_id',
  attachmentIdMap = null,
  degradedAttachments = [],
  now = Date.now(),
} = {}) {
  const strategy = ALLOWED_CONFLICT_STRATEGIES.has(conflictStrategy) ? conflictStrategy : 'copy_new_id';
  const conflicts = validated.conflicts || {};

  if (strategy === 'skip' && (conflicts.hasIdConflict || conflicts.hasContentDuplicate)) {
    return {
      action: 'skipped',
      skipped: true,
      reason: conflicts.hasIdConflict ? 'id_conflict' : 'content_duplicate',
      existingSessionId: conflicts.conflictingSessionId || conflicts.duplicateSessionId,
      session: null,
    };
  }

  if (strategy === 'replace' && conflicts.hasIdConflict && conflicts.conflictingSessionActive) {
    throw importError('SESSION_IMPORT_ACTIVE_CONFLICT', '无法覆盖正在运行的活跃会话，请改用复制新 ID 或等待运行结束');
  }

  const isReplace = strategy === 'replace' && conflicts.hasIdConflict && conflicts.conflictingSessionId;
  const sessionId = isReplace ? conflicts.conflictingSessionId : createImportedSessionId();
  let title = validated.title;
  if (!isReplace && (conflicts.hasIdConflict || conflicts.hasContentDuplicate)) {
    title = `${validated.title} (导入)`.slice(0, IMPORT_LIMITS.MAX_TITLE_CHARS);
  }

  const degradedMap = new Map();
  for (const d of (Array.isArray(degradedAttachments) ? degradedAttachments : [])) {
    if (d && d.attachmentId) degradedMap.set(d.attachmentId, d);
  }

  let messages = validated.messages.map((m) => ({ ...m, sessionId }));
  messages = rewriteMessageAttachmentIds(messages, attachmentIdMap || {}, degradedMap);

  const session = {
    id: sessionId,
    title,
    kind: validated.kind,
    peer: validated.peer,
    projectId: null, // Zero-permission restore: never auto-bind workspace/project
    agentMode: validated.agentMode,
    identityType: validated.identityType,
    ...(validated.identityType === 'custom'
      ? {
          customAgentId: validated.customAgentId,
          customAgentName: validated.customAgentName,
          customAgentEmoji: validated.customAgentEmoji,
        }
      : {}),
    pinned: false,
    unread: 0,
    createdAt: now,
    updatedAt: now,
    lineage: {
      kind: 'import',
      parentSessionId: validated.sourceId || null,
      parentMessageId: null,
      branchedAt: now,
    },
    messages,
  };

  return {
    action: isReplace ? 'replaced' : 'imported',
    skipped: false,
    reason: null,
    existingSessionId: isReplace ? conflicts.conflictingSessionId : null,
    session,
  };
}

/**
 * Stateful preview registry used by Main IPC (two-step preview -> commit).
 * Enforces 5-minute TTL, single-use consumption, and senderId binding.
 */
function createImportPreviewRegistry({ ttlMs = IMPORT_LIMITS.PREVIEW_TTL_MS, maxEntries = IMPORT_LIMITS.MAX_PENDING_PREVIEWS, clock = Date.now } = {}) {
  const store = new Map();

  function prune() {
    const now = clock();
    for (const [id, entry] of store) {
      if (entry.expiresAt <= now) store.delete(id);
    }
    while (store.size >= maxEntries) {
      const oldest = store.keys().next().value;
      if (!oldest) break;
      store.delete(oldest);
    }
  }

  function register(validated, { senderId = null } = {}) {
    prune();
    const previewId = `imp_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = clock();
    const expiresAt = createdAt + ttlMs;
    store.set(previewId, { previewId, senderId, validated, createdAt, expiresAt });
    return {
      previewId,
      expiresAt,
      version: validated.version,
      attachmentMode: validated.attachmentMode,
      sessionSummary: {
        sourceId: validated.sourceId,
        title: validated.title,
        kind: validated.kind,
        agentMode: validated.agentMode,
        identityType: validated.identityType,
        exportedAt: validated.exportedAt,
        messageCount: validated.stats.messageCount,
        compactSummaryCount: validated.stats.compactSummaryCount,
        sourceFileBytes: validated.stats.sourceFileBytes,
      },
      conflicts: validated.conflicts,
      attachmentsSummary: {
        attachmentRefCount: validated.stats.attachmentRefCount,
        unavailableAttachmentCount: validated.stats.unavailableAttachmentCount,
        bundleItemCount: validated.stats.bundleItemCount,
        bundleDegradedCount: validated.stats.bundleDegradedCount,
        bundleTotalBytes: validated.stats.bundleTotalBytes,
        bundleOmittedCount: validated.stats.bundleOmittedCount,
      },
      warnings: validated.warnings,
    };
  }

  function consume(previewId, { senderId = null } = {}) {
    prune();
    if (typeof previewId !== 'string' || !store.has(previewId)) {
      throw importError('SESSION_IMPORT_PREVIEW_EXPIRED', '导入预览不存在或已过期，请重新选择文件预览');
    }
    const entry = store.get(previewId);
    if (entry.senderId !== null && senderId !== entry.senderId) {
      throw importError('SESSION_IMPORT_PREVIEW_FORBIDDEN', '导入预览不属于当前窗口');
    }
    store.delete(previewId);
    return entry.validated;
  }

  function clear() {
    store.clear();
  }

  return Object.freeze({ register, consume, clear, size: () => store.size });
}

module.exports = {
  IMPORT_LIMITS,
  parseAndValidateImportText,
  validateAttachmentBundle,
  buildImportedSession,
  rewriteMessageAttachmentIds,
  createImportPreviewRegistry,
};
