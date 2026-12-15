'use strict';

// Phase E7 single source of truth for complex document, OCR, archive, and media
// budgets, provenance schemas, limitation enums, and archive path validation.
// Leaf module (zero local imports) to keep the attachment module graph acyclic.

function docError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function sanitizeDocName(value) {
  const name = typeof value === 'string' ? value.split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f\p{Cf}]/gu, '') : '';
  if (!name) return 'unnamed_file';
  const chars = [...name];
  return chars.length > 255 ? chars.slice(0, 254).join('') + '…' : name;
}

const E7_LIMITS = Object.freeze({
  MAX_DOCUMENT_BYTES: 10 * 1024 * 1024,
  MAX_ARCHIVE_BYTES: 16 * 1024 * 1024,
  MAX_MEDIA_BYTES: 25 * 1024 * 1024,
  MAX_PDF_PAGES: 50,
  MAX_XLSX_SHEETS: 16,
  MAX_XLSX_CELLS: 20000,
  MAX_PPTX_SLIDES: 60,
  MAX_DOCX_PARAGRAPHS: 5000,
  MAX_ARCHIVE_ENTRIES: 256,
  MAX_ARCHIVE_EXTRACT_ENTRIES: 8,
  MAX_ARCHIVE_ENTRY_BYTES: 4 * 1024 * 1024,
  MAX_ARCHIVE_TOTAL_BYTES: 16 * 1024 * 1024,
  MAX_ARCHIVE_RATIO: 50,
  MAX_ARCHIVE_DEPTH: 1,
  MAX_OCR_PAGES: 8,
  OCR_PAGE_TIMEOUT_MS: 15000,
  MAX_MEDIA_DURATION_MS: 10 * 60 * 1000,
  MAX_VIDEO_KEYFRAMES: 4,
  PARSE_TIMEOUT_MS: 30000,
  IMPORT_TIMEOUT_MS: 90000,
  MAX_PARSER_METADATA_BYTES: 64 * 1024,
  MAX_PARSER_TEXT_BYTES: 2 * 1024 * 1024,
  MAX_PARSER_MEMORY_BYTES: 256 * 1024 * 1024,
  PARSER_VERSION: 1,
  MAX_ARCHIVE_PATH_CHARS: 512,
  MAX_PROVENANCE_ITEMS: 32,
});

const E7_MEDIA_KINDS = Object.freeze(['document', 'ocr', 'archive_entry', 'audio', 'video']);
const E7_FORMATS = Object.freeze(['pdf', 'docx', 'xlsx', 'pptx', 'zip_entry', 'ocr_png', 'wav', 'mp3', 'm4a', 'mp4', 'webm']);
const E7_OCR_CONFIDENCE = Object.freeze(['high', 'medium', 'low', 'unknown']);
const E7_LIMITATION_CODES = Object.freeze([
  'layout_simplified',
  'table_uncertain',
  'embedded_objects_omitted',
  'formulas_not_evaluated',
  'external_links_ignored',
  'scanned_page_detected',
  'pdf_font_encoding_unsupported',
  'low_resolution',
  'ocr_partial',
  'transcription_unavailable',
  'keyframes_unavailable',
  'truncated',
]);
const E7_LIMITATION_SET = new Set(E7_LIMITATION_CODES);

const DOCUMENT_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.pdf']);
const MACRO_DOCUMENT_EXTENSIONS = new Set(['.docm', '.xlsm', '.pptm']);
const LEGACY_OLE_EXTENSIONS = new Set(['.doc', '.xls', '.ppt']);
const ARCHIVE_EXTENSIONS = new Set(['.zip']);
const UNSUPPORTED_ARCHIVE_EXTENSIONS = new Set(['.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz']);
const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm']);
const SCRIPT_OR_EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.dll', '.com', '.scr', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.sh', '.hta',
]);
const RESERVED_DEVICES = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

// Format support matrix: only combinations verified by E7 tests & platform probes
// are marked supported. Callers must not advertise unverified formats as supported.
const E7_FORMAT_MATRIX = Object.freeze({
  docx: Object.freeze({ supported: true, category: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', maxBytes: E7_LIMITS.MAX_DOCUMENT_BYTES }),
  xlsx: Object.freeze({ supported: true, category: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', maxBytes: E7_LIMITS.MAX_DOCUMENT_BYTES }),
  pptx: Object.freeze({ supported: true, category: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', maxBytes: E7_LIMITS.MAX_DOCUMENT_BYTES }),
  pdf: Object.freeze({ supported: true, category: 'document', mimeType: 'application/pdf', maxBytes: E7_LIMITS.MAX_DOCUMENT_BYTES }),
  zip: Object.freeze({ supported: true, category: 'archive', mimeType: 'application/zip', maxBytes: E7_LIMITS.MAX_ARCHIVE_BYTES }),
  ocr_png: Object.freeze({ supported: true, category: 'ocr', mimeType: 'image/png', maxBytes: 2 * 1024 * 1024 }),
  wav: Object.freeze({ supported: true, category: 'audio', mimeType: 'audio/wav', maxBytes: E7_LIMITS.MAX_MEDIA_BYTES }),
  mp3: Object.freeze({ supported: true, category: 'audio', mimeType: 'audio/mpeg', maxBytes: E7_LIMITS.MAX_MEDIA_BYTES }),
  m4a: Object.freeze({ supported: true, category: 'audio', mimeType: 'audio/mp4', maxBytes: E7_LIMITS.MAX_MEDIA_BYTES }),
  mp4: Object.freeze({ supported: true, category: 'video', mimeType: 'video/mp4', maxBytes: E7_LIMITS.MAX_MEDIA_BYTES }),
  webm: Object.freeze({ supported: true, category: 'video', mimeType: 'video/webm', maxBytes: E7_LIMITS.MAX_MEDIA_BYTES }),
});

function ownData(obj, key, fallback) {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj || {}, key);
    return desc && Object.hasOwn(desc, 'value') ? desc.value : fallback;
  } catch { return fallback; }
}

function safeShortString(value, max = 128) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function safeNonNegInt(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}

/** Strict archive relative path validation shared by E7 and E19. */
function validateArchiveEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > E7_LIMITS.MAX_ARCHIVE_PATH_CHARS) {
    throw docError('ATTACHMENT_ARCHIVE_TRAVERSAL', '压缩包条目路径包含非法字符、穿越或保留设备名。');
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath) || /^[\\/]/.test(rawPath) || /^[a-zA-Z]:/.test(rawPath) || rawPath.includes(':')) {
    throw docError('ATTACHMENT_ARCHIVE_TRAVERSAL', '压缩包条目路径包含非法字符、穿越或保留设备名。');
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized.startsWith('/')) throw docError('ATTACHMENT_ARCHIVE_TRAVERSAL', '压缩包条目路径包含非法字符、穿越或保留设备名。');
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[. ]$/.test(part) || RESERVED_DEVICES.test(part)) {
      throw docError('ATTACHMENT_ARCHIVE_TRAVERSAL', '压缩包条目路径包含非法字符、穿越或保留设备名。');
    }
  }
  return parts.join('/');
}

function normalizeProvenance(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const containerName = ownData(raw, 'containerName', undefined);
  if (typeof containerName === 'string' && containerName.trim()) out.containerName = sanitizeDocName(containerName);
  const entryPath = ownData(raw, 'entryPath', undefined);
  if (typeof entryPath === 'string' && entryPath.trim()) {
    try { out.entryPath = validateArchiveEntryPath(entryPath); } catch { /* omit unsafe */ }
  }
  const pageRange = safeShortString(ownData(raw, 'pageRange', undefined), 64);
  if (pageRange) out.pageRange = pageRange;
  const pageCount = safeNonNegInt(ownData(raw, 'pageCount', undefined), E7_LIMITS.MAX_PDF_PAGES * 10);
  if (pageCount !== undefined) out.pageCount = pageCount;
  const sheetNames = ownData(raw, 'sheetNames', undefined);
  if (Array.isArray(sheetNames)) {
    const safeSheets = sheetNames.slice(0, E7_LIMITS.MAX_XLSX_SHEETS).map(s => safeShortString(s, 64)).filter(Boolean);
    if (safeSheets.length) out.sheetNames = safeSheets;
  }
  const cellRangeSummary = safeShortString(ownData(raw, 'cellRangeSummary', undefined), 256);
  if (cellRangeSummary) out.cellRangeSummary = cellRangeSummary;
  const slideCount = safeNonNegInt(ownData(raw, 'slideCount', undefined), E7_LIMITS.MAX_PPTX_SLIDES * 10);
  if (slideCount !== undefined) out.slideCount = slideCount;
  const hasNotes = ownData(raw, 'hasNotes', undefined);
  if (typeof hasNotes === 'boolean') out.hasNotes = hasNotes;
  const durationMs = safeNonNegInt(ownData(raw, 'durationMs', undefined), E7_LIMITS.MAX_MEDIA_DURATION_MS * 10);
  if (durationMs !== undefined) out.durationMs = durationMs;
  const keyframeCount = safeNonNegInt(ownData(raw, 'keyframeCount', undefined), E7_LIMITS.MAX_VIDEO_KEYFRAMES);
  if (keyframeCount !== undefined) out.keyframeCount = keyframeCount;
  const ocrConfidence = ownData(raw, 'ocrConfidence', undefined);
  if (E7_OCR_CONFIDENCE.includes(ocrConfidence)) out.ocrConfidence = ocrConfidence;
  const language = safeShortString(ownData(raw, 'language', undefined), 32);
  if (language) out.language = language;
  const limitations = ownData(raw, 'limitations', undefined);
  if (Array.isArray(limitations)) {
    const safeLimits = [...new Set(limitations.filter(item => typeof item === 'string' && E7_LIMITATION_SET.has(item)))].slice(0, E7_LIMITS.MAX_PROVENANCE_ITEMS);
    if (safeLimits.length) out.limitations = safeLimits;
  }
  return out;
}

function normalizeE7Budget(raw = {}, mediaKind = 'document') {
  const kind = mediaKind === 'ocr' ? 'ocr' : (mediaKind === 'audio' || mediaKind === 'video') ? 'media' : 'document';
  const out = { kind };
  const selectedChars = safeNonNegInt(ownData(raw, 'selectedChars', undefined), 64 * 1024);
  if (selectedChars !== undefined) out.selectedChars = selectedChars;
  const imageCount = safeNonNegInt(ownData(raw, 'imageCount', undefined), E7_LIMITS.MAX_VIDEO_KEYFRAMES);
  if (imageCount !== undefined) out.imageCount = imageCount;
  const durationMs = safeNonNegInt(ownData(raw, 'durationMs', undefined), E7_LIMITS.MAX_MEDIA_DURATION_MS);
  if (durationMs !== undefined) out.durationMs = durationMs;
  if (ownData(raw, 'truncated', false) === true) out.truncated = true;
  return out;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const sec = String(totalSec % 60).padStart(2, '0');
  return `${min}:${sec}`;
}

/** Build the non-forgeable provenance header injected before derived text blocks. */
function formatProvenanceHeader({ name, mediaKind, format, provenance = {}, truncated = false } = {}) {
  const safeName = sanitizeDocName(name || 'unnamed_file');
  const parts = [`来源: ${safeName}`];
  if (mediaKind === 'archive_entry' && provenance.containerName && provenance.entryPath) {
    parts[0] = `来源: ${sanitizeDocName(provenance.containerName)} -> ${provenance.entryPath}`;
    parts.push('已授权提取条目');
  } else if (format === 'pdf') {
    if (provenance.pageRange) parts.push(`页码 ${provenance.pageRange}`);
    else if (provenance.pageCount) parts.push(`共 ${provenance.pageCount} 页`);
  } else if (format === 'xlsx') {
    if (provenance.sheetNames?.length) parts.push(`工作表 ${provenance.sheetNames.join(', ')}`);
    if (provenance.cellRangeSummary) parts.push(provenance.cellRangeSummary);
    parts.push('单元格均为缓存值，未执行公式');
  } else if (format === 'pptx') {
    if (provenance.slideCount) parts.push(`共 ${provenance.slideCount} 页幻灯片${provenance.hasNotes ? '（含演讲者备注）' : ''}`);
  } else if (mediaKind === 'ocr') {
    parts.push('本地 OCR');
    if (provenance.pageRange) parts.push(`页码 ${provenance.pageRange}`);
    parts.push(`置信度: ${provenance.ocrConfidence || 'unknown'}`);
  } else if (mediaKind === 'audio' || mediaKind === 'video') {
    if (provenance.durationMs !== undefined) parts.push(`时长 ${formatDuration(provenance.durationMs)}`);
    if (provenance.keyframeCount) parts.push(`关键帧 ${provenance.keyframeCount} 张`);
  }
  if (truncated || provenance.limitations?.includes('truncated')) parts.push('已截断');
  if (provenance.limitations?.length) {
    const labels = provenance.limitations.filter(c => c !== 'truncated');
    if (labels.length) parts.push(`局限: ${labels.join(', ')}`);
  }
  return `[${parts.join(' · ')}]`;
}

function classifyE7Extension(fileName) {
  const base = String(fileName || '').split(/[\\/]/).at(-1).toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  if (MACRO_DOCUMENT_EXTENSIONS.has(ext)) return { kind: 'blocked_macro', ext };
  if (LEGACY_OLE_EXTENSIONS.has(ext)) return { kind: 'unsupported_document', ext };
  if (DOCUMENT_EXTENSIONS.has(ext)) return { kind: 'document', format: ext.slice(1), ext, maxBytes: E7_LIMITS.MAX_DOCUMENT_BYTES };
  if (ARCHIVE_EXTENSIONS.has(ext)) return { kind: 'archive', format: 'zip', ext, maxBytes: E7_LIMITS.MAX_ARCHIVE_BYTES };
  if (UNSUPPORTED_ARCHIVE_EXTENSIONS.has(ext)) return { kind: 'unsupported_archive', ext };
  if (AUDIO_EXTENSIONS.has(ext)) return { kind: 'audio', format: ext.slice(1), ext, maxBytes: E7_LIMITS.MAX_MEDIA_BYTES };
  if (VIDEO_EXTENSIONS.has(ext)) return { kind: 'video', format: ext.slice(1), ext, maxBytes: E7_LIMITS.MAX_MEDIA_BYTES };
  return null;
}

function maxCaptureBytesForKind(kind) {
  if (kind === 'document') return E7_LIMITS.MAX_DOCUMENT_BYTES;
  if (kind === 'archive') return E7_LIMITS.MAX_ARCHIVE_BYTES;
  if (kind === 'audio' || kind === 'video' || kind === 'media') return E7_LIMITS.MAX_MEDIA_BYTES;
  return 2 * 1024 * 1024;
}

module.exports = {
  E7_LIMITS,
  E7_MEDIA_KINDS,
  E7_FORMATS,
  E7_OCR_CONFIDENCE,
  E7_LIMITATION_CODES,
  E7_FORMAT_MATRIX,
  DOCUMENT_EXTENSIONS,
  MACRO_DOCUMENT_EXTENSIONS,
  LEGACY_OLE_EXTENSIONS,
  ARCHIVE_EXTENSIONS,
  UNSUPPORTED_ARCHIVE_EXTENSIONS,
  AUDIO_EXTENSIONS,
  VIDEO_EXTENSIONS,
  SCRIPT_OR_EXECUTABLE_EXTENSIONS,
  validateArchiveEntryPath,
  normalizeProvenance,
  normalizeE7Budget,
  formatProvenanceHeader,
  formatDuration,
  classifyE7Extension,
  maxCaptureBytesForKind,
};
