'use strict';

(function attach(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.E5Attachments = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildE5Attachments() {
  const STATUSES = new Set(['ready', 'missing', 'corrupt', 'expired', 'deleted', 'revoked', 'legacy_unavailable', 'unsupported']);
  const SOURCES = new Set(['user_upload', 'at_project_ref', 'tool_output']);
  const MODES = new Set(['encrypted', 'memory']);
  const STATUS_LABELS = Object.freeze({ ready: '可用', missing: '副本缺失', corrupt: '副本损坏', expired: '已过期', deleted: '副本已删除', revoked: '授权已撤销', legacy_unavailable: '旧引用不可用', unsupported: '类型未支持' });
  const PUBLIC_NUMBERS = ['extractedChars', 'selectedChars', 'selectedBytes', 'estimatedTokens'];
  const string = (value, max = 160) => typeof value === 'string' ? Array.from(value.trim()).slice(0, max).join('') : '';
  function safeRef(raw = {}) {
    const result = { attachmentId: string(raw.attachmentId || raw.id),
      name: string(raw.name, 255).split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '') || '附件',
      mimeType: string(raw.mimeType || raw.type) || 'text/plain' };
    if (raw.refVersion === 1) result.refVersion = 1;
    if (SOURCES.has(raw.source)) result.source = raw.source;
    if (MODES.has(raw.storageMode)) result.storageMode = raw.storageMode;
    result.status = STATUSES.has(raw.status) ? raw.status : 'legacy_unavailable';
    if (raw.refVersion === 2 && raw.mediaKind === 'image') {
      result.refVersion = 2; result.type = 'attachment_ref'; result.mediaKind = 'image';
      result.storageMode = MODES.has(raw.storageMode) ? raw.storageMode : 'unavailable';
      const bounded = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max ? value : 0;
      result.image = { width: bounded(raw.image?.width, 4096), height: bounded(raw.image?.height, 4096),
        normalizedByteLength: bounded(raw.image?.normalizedByteLength, 2097152) };
      result.budget = { kind: 'image', imageCount: 1 };
      result.size = bounded(raw.size, 2097152);
      if (!/^att_[a-f0-9]{32}$/.test(result.attachmentId) || result.mimeType !== 'image/png' || !result.image.width || !result.image.height
        || result.image.width * result.image.height > 4194304 || !result.image.normalizedByteLength || !result.size || !['user_upload', 'at_project_ref'].includes(raw.source)) {
        result.status = 'unsupported'; result.storageMode = 'unavailable';
      }
      return result;
    }
    if (result.mimeType.startsWith('image/') || raw.source === 'tool_output') result.status = 'unsupported';
    if (Number.isSafeInteger(raw.size) && raw.size >= 0) result.size = raw.size;
    const budget = raw.budget && typeof raw.budget === 'object' ? raw.budget : raw;
    const publicBudget = {};
    for (const key of PUBLIC_NUMBERS) if (Number.isSafeInteger(budget[key]) && budget[key] >= 0) publicBudget[key] = budget[key];
    if (typeof budget.truncated === 'boolean') publicBudget.truncated = budget.truncated;
    if (Object.keys(publicBudget).length) result.budget = publicBudget;
    return result;
  }
  function publicRefs(refs) { return (Array.isArray(refs) ? refs : []).map(safeRef); }
  function pendingRef(raw, cold = false) {
    const result = safeRef(raw);
    // Aliases support the existing draft chip code only; they never persist.
    result.id = result.attachmentId; result.type = result.mimeType;
    if (cold && result.storageMode === 'memory') result.status = 'expired';
    if (cold || raw?.unavailableAfterRestart || result.status !== 'ready') result.unavailableAfterRestart = true;
    return result;
  }
  function statusLabel(raw, cold = false) {
    const ref = safeRef(raw);
    const label = STATUS_LABELS[ref.status] || STATUS_LABELS.legacy_unavailable;
    if ((cold || raw?.unavailableAfterRestart) && ref.status === 'ready') return '待原生确认恢复';
    return label + (ref.storageMode === 'memory' ? ' · 仅内存' : ref.storageMode === 'encrypted' ? ' · 加密副本' : '');
  }
  function attachmentIds(refs) { return publicRefs(refs).map(ref => ref.attachmentId); }
  function possibleProjectRef(messages) {
    const user = [...(Array.isArray(messages) ? messages : [])].reverse().find(message => message?.role === 'user');
    // This is only a UI hint to acquire a namespace, never an @ authorization
    // decision. Every send still goes through main's prepareSend parser.
    return typeof user?.content === 'string' && user.content.includes('@')
      || (Array.isArray(user?.parts) && user.parts.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes('@')));
  }
  function selections(values) {
    const result = [];
    for (const value of Array.isArray(values) ? values : []) {
      const id = string(value?.attachmentId);
      if (id && value.kind === 'image') { result.push({ attachmentId: id, kind: 'image' }); continue; }
      if (id && Number.isSafeInteger(value.prefixCodePoints) && value.prefixCodePoints >= 0 && value.prefixCodePoints <= 65536) {
        result.push({ attachmentId: id, prefixCodePoints: value.prefixCodePoints });
      }
    }
    return result;
  }
  function imagePreviewPayload(result, ref) {
    const bytes = result?.bytes;
    if (result?.ok === false || result?.attachmentId !== ref?.attachmentId || result?.mimeType !== 'image/png'
      || !ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]'
      || bytes.byteLength < 8 || bytes.byteLength > 2097152 || bytes.byteLength !== ref?.image?.normalizedByteLength
      || !Number.isSafeInteger(result.width) || !Number.isSafeInteger(result.height)
      || result.width < 1 || result.height < 1 || result.width > 4096 || result.height > 4096 || result.width * result.height > 4194304
      || result.width !== ref.image.width || result.height !== ref.image.height
      || [137, 80, 78, 71, 13, 10, 26, 10].some((byte, index) => bytes[index] !== byte)) {
      throw new Error('图片预览格式或范围无效；未发送');
    }
    return { attachmentId: result.attachmentId, mimeType: 'image/png', width: result.width, height: result.height, bytes };
  }
  function freezeSnapshot(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.freeze(value); Object.values(value).forEach(freezeSnapshot); return value;
  }
  return Object.freeze({ safeRef, publicRefs, pendingRef, statusLabel, attachmentIds, possibleProjectRef, selections, imagePreviewPayload, freezeSnapshot });
});
