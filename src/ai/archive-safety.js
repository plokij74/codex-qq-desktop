'use strict';

// Phase E7 & E19 shared archive safety boundary.
// Two-phase .zip inspection and bounded, explicit-selection extraction in LPAC worker.
const { attachmentError } = require('./attachment-contract');
const { E7_LIMITS, validateArchiveEntryPath } = require('./document-contract');
const { runIsolatedParser } = require('./isolated-parser-worker');

async function inspectZipArchive(bytes, { signal, work } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > E7_LIMITS.MAX_ARCHIVE_BYTES) {
    throw attachmentError('ATTACHMENT_ARCHIVE_BOMB');
  }
  const { meta } = await runIsolatedParser({ op: 'inspect-archive' }, bytes, { signal, work });
  const rawEntries = Array.isArray(meta.entries) ? meta.entries : [];
  if (rawEntries.length > E7_LIMITS.MAX_ARCHIVE_ENTRIES) throw attachmentError('ATTACHMENT_ARCHIVE_BOMB');
  const entries = rawEntries.map((item) => {
    let selectable = Boolean(item.selectable);
    let blockedReason = typeof item.blockedReason === 'string' ? item.blockedReason : '';
    let entryPath = typeof item.path === 'string' ? item.path : '(blocked_unsafe_path)';
    if (selectable) {
      try {
        entryPath = validateArchiveEntryPath(entryPath);
      } catch {
        selectable = false;
        blockedReason = 'traversal_blocked';
        entryPath = '(blocked_unsafe_path)';
      }
    }
    return {
      entryId: String(item.entryId || ''),
      path: entryPath,
      compressedSize: Number(item.compressedSize) || 0,
      uncompressedSize: Number(item.uncompressedSize) || 0,
      compressionRatio: Number(item.compressionRatio) || 1,
      selectable,
      blockedReason,
      scriptWarning: Boolean(item.scriptWarning),
    };
  });
  return {
    entryCount: entries.length,
    totalUncompressedBytes: Number(meta.totalUncompressedBytes) || 0,
    entries,
  };
}

async function extractZipEntries(bytes, { entryIds, signal, work } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > E7_LIMITS.MAX_ARCHIVE_BYTES) {
    throw attachmentError('ATTACHMENT_ARCHIVE_BOMB');
  }
  if (!Array.isArray(entryIds) || !entryIds.length || entryIds.length > E7_LIMITS.MAX_ARCHIVE_EXTRACT_ENTRIES) {
    throw attachmentError('ATTACHMENT_SELECTION_LIMIT');
  }
  const cleanIds = [...new Set(entryIds.filter(id => typeof id === 'string' && /^e\d+$/.test(id)))];
  if (!cleanIds.length || cleanIds.length !== entryIds.length) {
    throw attachmentError('ATTACHMENT_REFERENCE_INVALID');
  }
  const { meta, bytes: bundle } = await runIsolatedParser({ op: 'extract-archive', entryIds: cleanIds }, bytes, { signal, work });
  const list = Array.isArray(meta.extracted) ? meta.extracted : [];
  return list.map((item) => {
    const safePath = validateArchiveEntryPath(item.path);
    const offset = Number(item.offset) || 0;
    const length = Number(item.length) || 0;
    if (offset < 0 || length < 0 || offset + length > bundle.length) {
      throw attachmentError('ATTACHMENT_DOCUMENT_CORRUPT');
    }
    return {
      entryId: String(item.entryId),
      path: safePath,
      bytes: Buffer.from(bundle.subarray(offset, offset + length)),
      scriptWarning: Boolean(item.scriptWarning),
    };
  });
}

module.exports = {
  inspectZipArchive,
  extractZipEntries,
};
