'use strict';

// Phase E7 isolated document adapters (.docx, .xlsx, .pptx, .pdf).
const { attachmentError } = require('./attachment-contract');
const { E7_LIMITS, normalizeProvenance } = require('./document-contract');
const { runIsolatedParser } = require('./isolated-parser-worker');

async function parseOfficeDocument(bytes, { format, signal, work } = {}) {
  if (!['docx', 'xlsx', 'pptx'].includes(format)) throw attachmentError('ATTACHMENT_DOCUMENT_UNSUPPORTED');
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > E7_LIMITS.MAX_DOCUMENT_BYTES) {
    throw attachmentError('ATTACHMENT_DOCUMENT_LIMIT');
  }
  const { meta, bytes: textBytes } = await runIsolatedParser({ op: 'parse-document', format }, bytes, { signal, work });
  const text = new TextDecoder('utf-8', { fatal: false }).decode(textBytes);
  return {
    format,
    text,
    textEmpty: Boolean(meta.textEmpty || !text.trim()),
    truncated: Boolean(meta.truncated),
    provenance: normalizeProvenance(meta.provenance),
  };
}

async function parsePdfDocument(bytes, { signal, work } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > E7_LIMITS.MAX_DOCUMENT_BYTES) {
    throw attachmentError('ATTACHMENT_DOCUMENT_LIMIT');
  }
  const { meta, bytes: textBytes } = await runIsolatedParser({ op: 'parse-document', format: 'pdf' }, bytes, { signal, work });
  const text = new TextDecoder('utf-8', { fatal: false }).decode(textBytes);
  return {
    format: 'pdf',
    text,
    textEmpty: Boolean(meta.textEmpty || !text.trim()),
    scannedSuspected: Boolean(meta.scannedSuspected),
    truncated: Boolean(meta.truncated),
    provenance: normalizeProvenance(meta.provenance),
  };
}

module.exports = {
  parseOfficeDocument,
  parsePdfDocument,
};
