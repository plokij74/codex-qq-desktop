/**
 * Session Duplicate & Message-Point Branching (Phase E12: G20)
 *
 * Creates an isolated duplicate or branch from any message in an existing session.
 *
 * Security invariants:
 * - Zero-permission / zero-execution: strips pending approvals, worktree results,
 *   memory candidates, active run state, and draft preview tickets.
 * - Downgrades proposed / approved / executing plans to expired.
 * - Clones attachments into an isolated namespace so deleting/editing attachments
 *   in the branch never mutates or invalidates the parent session.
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
const { rewriteMessageAttachmentIds } = require('./session-import');

const ALLOWED_BRANCH_MODES = new Set(['duplicate', 'branch']);

function branchError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createBranchedSessionId(mode) {
  const prefix = mode === 'branch' ? 's_br_' : 's_dup_';
  return `${prefix}${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function collectReferencedAttachmentIds(messages) {
  const ids = new Set();
  for (const m of (Array.isArray(messages) ? messages : [])) {
    for (const p of (Array.isArray(m?.parts) ? m.parts : [])) {
      if (p && p.type === PART_TYPES.ATTACHMENT_REF && typeof p.attachmentId === 'string' && p.attachmentId) {
        ids.add(p.attachmentId);
      }
    }
  }
  return [...ids];
}

function sanitizeBranchedMessage(raw, newSessionId) {
  const clean = stripSecrets(raw);
  const norm = normalizeMessage({ ...clean, sessionId: newSessionId });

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
    return part;
  });

  return projectToStorageJson({
    ...norm,
    sessionId: newSessionId,
    parts,
    planStatus,
  });
}

/**
 * Create a duplicate or message-point branched session.
 *
 * @param {object} opts
 * @param {object} opts.session - Source session object
 * @param {'duplicate'|'branch'} [opts.mode='duplicate']
 * @param {string|null} [opts.branchAtMessageId] - Required when mode === 'branch'
 * @param {string} [opts.title] - Optional override title
 * @param {boolean} [opts.cloneAttachments=true]
 * @param {object} [opts.attachmentStore] - Optional E5 attachment store instance
 * @param {string|object} [opts.sourceNamespace] - Source namespace locator
 * @param {number} [opts.now]
 */
async function createBranchedSession({
  session,
  mode = 'duplicate',
  branchAtMessageId = null,
  title = '',
  cloneAttachments = true,
  attachmentStore = null,
  sourceNamespace = null,
  now = Date.now(),
} = {}) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw branchError('SESSION_BRANCH_INVALID', '源会话无效');
  }
  if (!ALLOWED_BRANCH_MODES.has(mode)) {
    throw branchError('SESSION_BRANCH_INVALID', `不支持的分支模式: ${String(mode)}`);
  }

  const rawMessages = Array.isArray(session.messages) ? session.messages : [];
  let slicedMessages = rawMessages;
  let resolvedParentMessageId = null;

  if (mode === 'branch') {
    if (typeof branchAtMessageId !== 'string' || !branchAtMessageId.trim()) {
      throw branchError('SESSION_BRANCH_INVALID', '分支模式必须指定 branchAtMessageId');
    }
    const idx = rawMessages.findIndex((m) => m && m.id === branchAtMessageId);
    if (idx === -1) {
      throw branchError('SESSION_BRANCH_INVALID', `指定的分支消息不存在: ${branchAtMessageId}`);
    }
    slicedMessages = rawMessages.slice(0, idx + 1);
    resolvedParentMessageId = branchAtMessageId;
  }

  const newSessionId = createBranchedSessionId(mode);
  const baseTitle = String(title || '').trim()
    || `${String(session.title || '会话').slice(0, 160)} (${mode === 'branch' ? '分支' : '副本'})`;

  let messages = slicedMessages.map((m) => sanitizeBranchedMessage(m, newSessionId));
  const referencedAttIds = collectReferencedAttachmentIds(messages);

  let targetNamespaceRef = null;
  let clonedAttachments = 0;
  let degradedAttachments = [];

  if (referencedAttIds.length > 0) {
    if (cloneAttachments && attachmentStore && sourceNamespace) {
      const dstNs = attachmentStore.createNamespace({ sessionId: newSessionId });
      targetNamespaceRef = dstNs.namespaceRef;
      const cloned = await attachmentStore.cloneNamespaceRecords({
        sourceNamespace,
        targetNamespace: dstNs.namespaceRef,
        targetSessionId: newSessionId,
        attachmentIds: referencedAttIds,
      });
      clonedAttachments = cloned.clonedCount || 0;
      const degradedMap = new Map();
      for (const missingId of (cloned.missingIds || [])) {
        const entry = { attachmentId: missingId, status: ATTACHMENT_STATUS.MISSING, reason: '分支克隆时源附件副本不可用' };
        degradedAttachments.push(entry);
        degradedMap.set(missingId, entry);
      }
      messages = rewriteMessageAttachmentIds(messages, cloned.idMap || {}, degradedMap);
    } else {
      const degradedMap = new Map();
      for (const attId of referencedAttIds) {
        const entry = { attachmentId: attId, status: ATTACHMENT_STATUS.LEGACY_UNAVAILABLE, reason: '未克隆源会话附件副本' };
        degradedAttachments.push(entry);
        degradedMap.set(attId, entry);
      }
      messages = rewriteMessageAttachmentIds(messages, {}, degradedMap);
    }
  }

  const isDemoContact = session.identityType === 'demo-contact' || session.kind === 'demo-contact';

  const newSession = {
    id: newSessionId,
    title: baseTitle.slice(0, 200),
    kind: isDemoContact ? 'demo-contact' : (session.kind || 'chat'),
    peer: isDemoContact ? 'demo-contact' : (session.peer || 'codex'),
    identityType: isDemoContact ? 'demo-contact' : 'ai',
    assistantId: isDemoContact ? null : (session.assistantId || 'assistant_codex'),
    modelProfileId: session.modelProfileId || null,
    projectId: session.projectId || null,
    agentMode: isDemoContact ? 'chat' : (session.agentMode || 'agent'),
    pinned: false,
    unread: 0,
    createdAt: now,
    updatedAt: now,
    ...(targetNamespaceRef ? { namespaceRef: targetNamespaceRef } : {}),
    lineage: {
      kind: mode,
      parentSessionId: typeof session.id === 'string' && session.id ? session.id : null,
      parentMessageId: resolvedParentMessageId,
      branchedAt: now,
    },
    messages,
  };

  return {
    session: newSession,
    namespaceRef: targetNamespaceRef,
    clonedAttachments,
    degradedAttachments,
  };
}

module.exports = {
  createBranchedSession,
};
