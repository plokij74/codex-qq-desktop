'use strict';

// Phase E7 local-only OCR adapter (Windows.Media.Ocr inside LPAC+Job worker).
// Fails closed with ATTACHMENT_OCR_UNAVAILABLE if local OCR or language pack is missing.
const { attachmentError } = require('./attachment-contract');
const { normalizeProvenance } = require('./document-contract');
const { validateNormalizedPng } = require('./image-contract');
const { runIsolatedParser } = require('./isolated-parser-worker');

async function recognizeImageOcr(pngBytes, { language, signal, work } = {}) {
  if (!Buffer.isBuffer(pngBytes) || !pngBytes.length) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  validateNormalizedPng(pngBytes);
  const { meta, bytes: textBytes } = await runIsolatedParser(
    { op: 'ocr-image', language: typeof language === 'string' ? language : '' },
    pngBytes,
    { signal, work }
  );
  const text = new TextDecoder('utf-8', { fatal: false }).decode(textBytes).trim();
  if (!text) throw attachmentError('ATTACHMENT_OCR_EMPTY');
  return {
    format: 'ocr_png',
    text,
    provenance: normalizeProvenance(meta.provenance),
  };
}

module.exports = { recognizeImageOcr };
