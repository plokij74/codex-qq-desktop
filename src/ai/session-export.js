'use strict';

/**
 * Phase D.1 — session export to Markdown / JSON.
 *
 * Pure helpers: no fs, no dialog. The caller (main) writes the returned string
 * to whatever path the user picked in the save dialog.
 */

const crypto = require('node:crypto');
const { projectToStorageJson, attachmentMetadataText, PART_TYPES } = require('./message-schema');
const ATTACHMENT_EXPORT_NOTICE = '附件仅导出元信息（metadata）、状态与截断标记；未读取原件，缺少原件正文，不能据此恢复或授权附件。历史模型答案可能引用用户内容，本导出不声称擦除所有用户内容。';
const ATTACHMENT_BUNDLE_NOTICE = '本导出包包含用户显式确认的会话受控附件副本（应用自有副本，未重新读取宿主机原件）。导入时将重新校验完整性与格式上限，绝不自动执行或恢复历史权限。';

const BUNDLE_LIMITS = Object.freeze({
  MAX_ITEMS: 32,
  MAX_RAW_BYTES: 16 * 1024 * 1024,
});

/** Keys never written to an export, at any nesting depth. */
const SECRET_KEYS = new Set([
  'apikey', 'api_key', 'authorization', 'token', 'password', 'secret',
  'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'clientsecret', 'client_secret', 'privatekey', 'private_key',
]);

/** Internal runtime authority/path keys stripped from v2/bundle exports. */
const INTERNAL_AUTHORITY_KEYS = new Set([
  'grant', 'grants', 'windowgrant', 'namespacegrant', 'attachmentgrant',
  'ticket', 'tickets', 'previewid', 'storagepath', 'localabspath',
]);

const ROLE_LABELS = { user: '我', assistant: '助手', system: '系统', tool: '工具' };

function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (typeof value === 'string') return require('./secret-manager').redactSecrets(value);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEYS.has(String(k).toLowerCase())) continue;
    out[k] = stripSecrets(v);
  }
  return out;
}

function roleLabel(role) {
  return ROLE_LABELS[String(role || '').toLowerCase()] || String(role || 'unknown');
}

function sessionMessages(session) {
  return Array.isArray(session?.messages) ? session.messages : [];
}

// Optional E4 identity is metadata only. Missing historical identity stays unknown;
// a demo contact never gains an AI assistant/model by copying export fields.
function sessionIdentityForExport(session) {
  const identity = {};
  if (!['ai', 'demo-contact'].includes(session?.identityType)) return identity;
  identity.identityType = session.identityType;
  const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000\r\n]/.test(value);
  if (session.identityType === 'ai') {
    if (validId(session.assistantId)) identity.assistantId = session.assistantId;
    if (session.modelProfileId === null) identity.modelProfileId = null;
    else if (validId(session.modelProfileId)) identity.modelProfileId = session.modelProfileId;
  }
  return identity;
}

function exportSessionMarkdown(session) {
  const s = session || {};
  const messages = sessionMessages(s);
  const title = String(s.title || s.id || '未命名会话');
  const lines = [];
  lines.push(`# 会话导出：${title}`);
  lines.push('');
  lines.push(`- 会话 ID：${s.id ?? '-'}`);
  lines.push(`- 类型：${s.kind ?? '-'}`);
  const identity = sessionIdentityForExport(s);
  if (identity.identityType) lines.push(`- 身份：${identity.identityType}`);
  if (identity.assistantId) lines.push(`- AI 助手：${identity.assistantId}`);
  if (Object.hasOwn(identity, 'modelProfileId')) lines.push(`- 会话模型覆盖：${identity.modelProfileId || '跟随助手/全局默认'}`);
  lines.push(`- 对话对象：${s.peer ?? '-'}`);
  lines.push(`- 项目：${s.projectId ?? '-'}`);
  lines.push(`- 会话模式：${s.agentMode ?? '-'}`);
  lines.push(`- 消息数：${messages.length}`);
  lines.push(`- 导出时间：${new Date().toISOString()}`);
  lines.push('');
  lines.push(ATTACHMENT_EXPORT_NOTICE);
  lines.push('');
  lines.push('---');

  messages.forEach((rawMsg, i) => {
    const norm = projectToStorageJson(rawMsg);
    const who = roleLabel(norm.role);
    const marks = [];
    if (norm.compact) marks.push(`摘要（已压缩 ${norm.compactedCount ?? 0} 条）`);
    if (norm.error) marks.push('错误');
    lines.push('');
    lines.push(`### ${i + 1} · ${who}${marks.length ? ' · ' + marks.join(' · ') : ''}`);
    lines.push('');
    lines.push(String(norm.content ?? ''));
    if (norm.modelSource) {
      lines.push('');
      lines.push('模型来源（历史元数据，不是外部调用证明）：');
      lines.push('```json', JSON.stringify({ modelSource: norm.modelSource }), '```');
    }

    // Plan parts
    for (const part of norm.parts || []) {
      if (part.type === PART_TYPES.PLAN && part.markdown) {
        lines.push('');
        lines.push(`#### 实施计划：${part.title || '实施计划'} [状态: ${part.status || 'proposed'}]`);
        lines.push(part.markdown);
      } else if (part.type === PART_TYPES.ATTACHMENT_REF) {
        lines.push('');
        lines.push(`- 📎 ${attachmentMetadataText(part)}`);
      }
    }

    // Trajectory
    if (Array.isArray(norm.trajectory) && norm.trajectory.length) {
      lines.push('');
      lines.push('#### 执行轨迹');
      for (const t of norm.trajectory) {
        if (t.tool) lines.push(`- 工具 \`${t.tool}\`：${t.argsSummary || ''} (${t.status || 'done'})`);
        else if (t.kind === 'verify') lines.push(`- 校验：${t.passed ? '通过' : '未通过'}`);
        else if (t.subagentId) lines.push(`- 子代理 [${t.kindName || 'explore'}]：${t.goal || ''}`);
        else if (t.kind === 'file_change') lines.push(`- 文件改动：${t.path} (${t.op})`);
      }
    } else {
      if (norm.tool) {
        lines.push('');
        lines.push(`- 工具 \`${String(norm.tool)}\`：${String(norm.toolSummary ?? '').slice(0, 500)}`);
      }
      if (Array.isArray(norm.fileChanges) && norm.fileChanges.length) {
        lines.push('');
        for (const fc of norm.fileChanges) {
          lines.push(`- 文件改动：${String(fc?.path ?? fc ?? '')}`);
        }
      }
    }
  });

  lines.push('');
  return require('./secret-manager').redactSecrets(lines.join('\n'));
}

function sanitizeLineage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!['branch', 'duplicate', 'import', 'archive_restore'].includes(raw.kind)) return undefined;
  const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\u0000\r\n]/.test(v);
  return {
    kind: raw.kind,
    parentSessionId: validId(raw.parentSessionId) ? raw.parentSessionId : null,
    parentMessageId: validId(raw.parentMessageId) ? raw.parentMessageId : null,
    branchedAt: Number.isFinite(raw.branchedAt) ? Math.floor(raw.branchedAt) : Date.now(),
  };
}

function stripExportAuthority(value) {
  if (Array.isArray(value)) return value.map(stripExportAuthority);
  if (typeof value === 'string') return require('./secret-manager').redactSecrets(value);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const low = String(k).toLowerCase();
    if (SECRET_KEYS.has(low) || INTERNAL_AUTHORITY_KEYS.has(low)) continue;
    out[k] = stripExportAuthority(v);
  }
  return out;
}

function buildSafeSessionPayload(session) {
  const s = session || {};
  const lineage = sanitizeLineage(s.lineage);
  return stripExportAuthority({
    id: s.id ?? null,
    title: s.title ?? null,
    kind: s.kind ?? null,
    peer: s.peer ?? null,
    projectId: s.projectId ?? null,
    agentMode: s.agentMode ?? null,
    ...sessionIdentityForExport(s),
    ...(lineage ? { lineage } : {}),
    pinned: s.pinned === true,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt ?? null,
    messages: sessionMessages(s).map(projectToStorageJson),
  });
}

function computeSessionFingerprint(session) {
  const safe = buildSafeSessionPayload(session);
  const canonical = {
    title: safe.title || '',
    kind: safe.kind || '',
    identityType: safe.identityType || '',
    messages: (safe.messages || []).map((m) => ({
      role: m.role || '',
      content: m.content || '',
      compact: m.compact === true,
      planId: m.planId || '',
      attachments: (m.parts || [])
        .filter((p) => p && p.type === PART_TYPES.ATTACHMENT_REF)
        .map((p) => ({ name: p.name || '', mimeType: p.mimeType || '', size: p.size || 0 })),
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function exportSessionJson(session, opts = {}) {
  if (opts && opts.version === 2) return exportSessionJsonV2(session, opts);
  const safe = buildSafeSessionPayload(session);
  return JSON.stringify(
    { version: 1, exportedAt: new Date().toISOString(), attachmentPolicy: ATTACHMENT_EXPORT_NOTICE, session: safe },
    null,
    2
  );
}

function exportSessionJsonV2(session, opts = {}) {
  const safe = buildSafeSessionPayload(session);
  const contentFingerprint = computeSessionFingerprint(safe);
  const attachmentMode = opts.attachmentMode === 'embedded_bundle' ? 'embedded_bundle' : 'metadata_only';
  const payload = {
    version: 2,
    format: 'codex-qq-session',
    exportedAt: new Date().toISOString(),
    attachmentMode,
    attachmentPolicy: attachmentMode === 'embedded_bundle' ? ATTACHMENT_BUNDLE_NOTICE : ATTACHMENT_EXPORT_NOTICE,
    contentFingerprint,
    session: safe,
  };
  if (attachmentMode === 'embedded_bundle' && opts.attachmentBundle) {
    payload.attachmentBundle = opts.attachmentBundle;
  }
  return JSON.stringify(payload, null, 2);
}

function exportSessionBundle(session, { attachmentItems = [], omitted = [] } = {}) {
  const items = Array.isArray(attachmentItems) ? attachmentItems : [];
  if (items.length > BUNDLE_LIMITS.MAX_ITEMS) {
    throw Object.assign(new Error(`附件包最多包含 ${BUNDLE_LIMITS.MAX_ITEMS} 个附件`), { code: 'SESSION_IMPORT_LIMIT' });
  }
  let totalBytes = 0;
  const normalizedItems = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawBuf = Buffer.isBuffer(item.rawBytes)
      ? item.rawBytes
      : (typeof item.dataBase64 === 'string' ? Buffer.from(item.dataBase64, 'base64') : null);
    if (!rawBuf) continue;
    totalBytes += rawBuf.length;
    if (totalBytes > BUNDLE_LIMITS.MAX_RAW_BYTES) {
      throw Object.assign(new Error(`附件包原始字节总计超过 ${Math.round(BUNDLE_LIMITS.MAX_RAW_BYTES / (1024 * 1024))} MiB 上限`), { code: 'SESSION_IMPORT_LIMIT' });
    }
    const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
    normalizedItems.push({
      attachmentId: String(item.attachmentId || ''),
      refVersion: Number.isSafeInteger(item.refVersion) ? item.refVersion : 1,
      mediaKind: item.mediaKind || 'text',
      format: item.format || null,
      name: String(item.name || 'unnamed_file').slice(0, 255),
      mimeType: String(item.mimeType || 'text/plain').slice(0, 127),
      source: ['user_upload', 'at_project_ref', 'archive_extract'].includes(item.source) ? item.source : 'user_upload',
      rawByteLength: rawBuf.length,
      sha256,
      provenance: item.provenance ? stripExportAuthority(item.provenance) : null,
      image: item.image && typeof item.image === 'object'
        ? {
            width: Number(item.image.width) || 0,
            height: Number(item.image.height) || 0,
            normalizedByteLength: Number(item.image.normalizedByteLength) || rawBuf.length,
          }
        : null,
      dataBase64: rawBuf.toString('base64'),
    });
  }
  const safeOmitted = (Array.isArray(omitted) ? omitted : []).slice(0, 128).map((o) => ({
    attachmentId: String(o?.attachmentId || ''),
    name: String(o?.name || 'unnamed_file').slice(0, 255),
    reason: String(o?.reason || 'unavailable').slice(0, 64),
  }));
  return exportSessionJsonV2(session, {
    attachmentMode: 'embedded_bundle',
    attachmentBundle: {
      bundleVersion: 1,
      items: normalizedItems,
      omitted: safeOmitted,
    },
  });
}

const UNSAFE_FILENAME_CHARS = /[\s<>:"/\\|?*\u0000-\u001f]+/g;

function defaultExportFilename(session, format) {
  const ext = format === 'json' || format === 'bundle' ? 'json' : 'md';
  const suffix = format === 'bundle' ? '-bundle' : '';
  const base =
    String(session?.title || session?.id || 'session')
      .replace(UNSAFE_FILENAME_CHARS, '_')
      .replace(/^[_.]+|[_.]+$/g, '')
      .slice(0, 40) || 'session';
  const day = new Date().toISOString().slice(0, 10);
  return `${base}${suffix}-${day}.${ext}`;
}

module.exports = {
  exportSessionMarkdown,
  exportSessionJson,
  exportSessionJsonV2,
  exportSessionBundle,
  computeSessionFingerprint,
  sanitizeLineage,
  defaultExportFilename,
  stripSecrets,
  SECRET_KEYS,
  BUNDLE_LIMITS,
};
