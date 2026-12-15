'use strict';

// Phase E7 audio/video container inspection and capability gates.
const { attachmentError } = require('./attachment-contract');
const { E7_LIMITS, normalizeProvenance } = require('./document-contract');
const { runIsolatedParser } = require('./isolated-parser-worker');

const MEDIA_FORMATS = new Set(['wav', 'mp3', 'm4a', 'mp4', 'webm']);

async function inspectMediaFile(bytes, { format, signal, work } = {}) {
  if (!MEDIA_FORMATS.has(format)) throw attachmentError('ATTACHMENT_MEDIA_UNSUPPORTED');
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > E7_LIMITS.MAX_MEDIA_BYTES) {
    throw attachmentError('ATTACHMENT_MEDIA_DURATION_LIMIT');
  }
  const { meta } = await runIsolatedParser({ op: 'inspect-media', format }, bytes, { signal, work });
  return {
    format: String(meta.format || format),
    durationMs: Number(meta.durationMs) || 0,
    hasAudio: Boolean(meta.hasAudio),
    hasVideo: Boolean(meta.hasVideo),
    provenance: normalizeProvenance(meta.provenance),
  };
}

/** Enforce explicit model capability gates before any audio/video projection. */
function checkMediaCapabilityGate({ mediaKind, profile, allowTranscription = false, hasKeyframes = false } = {}) {
  const caps = profile?.capabilities || {};
  if (mediaKind === 'audio') {
    if (allowTranscription && !caps.audioTranscription) {
      throw attachmentError('ATTACHMENT_MEDIA_UNSUPPORTED');
    }
    return { canTranscribe: Boolean(allowTranscription && caps.audioTranscription), canSendRaw: false };
  }
  if (mediaKind === 'video') {
    if (hasKeyframes && !caps.vision) {
      throw attachmentError('ATTACHMENT_MEDIA_UNSUPPORTED');
    }
    return { canSendKeyframes: Boolean(hasKeyframes && caps.vision), canSendRaw: false };
  }
  throw attachmentError('ATTACHMENT_MEDIA_UNSUPPORTED');
}

module.exports = {
  inspectMediaFile,
  checkMediaCapabilityGate,
};
