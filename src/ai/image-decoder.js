'use strict';
// Main-only normalization boundary. There is deliberately no JS, Electron,
// browser, ImageMagick, shell or non-isolated fallback decoder.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { attachmentError, checkAbort, createAttachmentBudget } = require('./attachment-contract');
const { IMAGE_LIMITS: L, validateNormalizedPng } = require('./image-contract');
const { getVerifiedNativeLauncher, helperEnvironment } = require('./windows-isolation');
const MAGIC = Buffer.from('E6IM0001');
const errors = new Set(['ABORTED', 'ATTACHMENT_IMAGE_INVALID', 'ATTACHMENT_IMAGE_DIMENSIONS', 'ATTACHMENT_IMAGE_LIMIT', 'ATTACHMENT_IMAGE_DECODE_TIMEOUT', 'ATTACHMENT_IMAGE_DECODER_UNAVAILABLE']);
let active = false;
function sourceType(bytes, { name, mimeType } = {}) {
  const png = bytes.length >= 8 && bytes.readBigUInt64BE(0) === 0x89504e470d0a1a0an;
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const type = png ? 'image/png' : jpeg ? 'image/jpeg' : null;
  if (!type || mimeType !== undefined && mimeType !== type) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  if (name !== undefined && (typeof name !== 'string' || !(png ? /\.png$/i : /\.jpe?g$/i).test(name))) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  return type;
}
async function decodeImage(bytes, options = {}) {
  const { signal, work } = options;
  checkAbort(signal); work?.check();
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > L.MAX_SOURCE_BYTES) throw attachmentError('ATTACHMENT_IMAGE_LIMIT');
  const sourceMimeType = sourceType(bytes, options);
  if (process.platform !== 'win32') throw attachmentError('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE');
  if (active) throw attachmentError('ATTACHMENT_WORK_BUSY');
  // The parent normally supplies its shared work lease. Standalone callers use
  // a private ledger whose output reservation lives until release().
  const own = work ? null : createAttachmentBudget();
  const reserve = size => work ? work.reserve(size) : own.reserveRetained(size);
  let executable;
  try { executable = getVerifiedNativeLauncher(); } catch { throw attachmentError('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE'); }
  active = true;
  const held = new Set();
  function hold(size) { const reservation = reserve(size); held.add(reservation); return reservation; }
  let request;
  try {
    hold(bytes.length + 18); request = Buffer.allocUnsafe(bytes.length + 18);
    MAGIC.copy(request); request.writeUInt32LE(2, 8); request.writeUInt32LE(bytes.length, 12); request.write('{}', 16, 2, 'ascii'); bytes.copy(request, 18);
    return await new Promise((resolve, reject) => {
      let child, timer, forceTimer, failure = null, total = 0, metaLength = null, bodyLength = null, received = 0;
      const header = Buffer.alloc(16); let metadata, body, bodyReservation, stderrBytes = 0;
      const stop = code => {
        if (failure) return;
        failure = attachmentError(code);
        try { child?.stdin.write(Buffer.from([0])); } catch {}
        // Broker cleanup includes job drain, pinned ACL restoration, and profile deletion;
         // keep it alive long enough to finish instead of orphaning an LPAC worker.
         forceTimer = setTimeout(() => { try { child?.kill(); } catch {} }, 7000); forceTimer.unref?.();
      };
      const abort = () => stop('ABORTED');
      function cleanup() {
        clearTimeout(timer); clearTimeout(forceTimer); signal?.removeEventListener('abort', abort);
        active = false; request.fill(0); metadata?.fill(0);
        for (const reservation of held) reservation.release(); held.clear();
      }
      function finish(code) {
        let result;
        try {
          checkAbort(signal); work?.check();
          if (failure) throw failure;
          if (code !== 0 || !metadata || !body || received !== metaLength + bodyLength || stderrBytes) throw attachmentError('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE');
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata));
          if (value.version !== 1 || value.type !== 'result' || value.mode !== 'decode-image' || value.cleanupComplete !== true || value.isolated !== true) throw attachmentError('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE');
          if (value.ok !== true) throw attachmentError(errors.has(value.code) ? value.code : 'ATTACHMENT_IMAGE_INVALID');
          if (value.mimeType !== 'image/png' || value.sourceMimeType !== sourceMimeType || value.normalizationVersion !== L.NORMALIZATION_VERSION || !/^[a-f0-9]{64}$/.test(value.digest) || value.digest !== createHash('sha256').update(body).digest('hex')) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
          const dimensions = validateNormalizedPng(body, value);
          held.delete(bodyReservation); let released = false;
          result = Object.freeze({ bytes: body, width: dimensions.width, height: dimensions.height, mimeType: 'image/png', sourceMimeType, normalizationVersion: L.NORMALIZATION_VERSION,
            release() { if (released) return; released = true; body.fill(0); bodyReservation.release(); },
          });
        } catch (error) { failure = errors.has(error?.code) || error?.code === 'ATTACHMENT_CACHE_LIMIT' ? error : attachmentError('ATTACHMENT_IMAGE_INVALID'); body?.fill(0); }
        cleanup(); if (failure) reject(failure); else resolve(result);
      }
      try {
        child = spawn(executable, ['--decode-image'], { windowsHide: true, shell: false, env: helperEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch { cleanup(); reject(attachmentError('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE')); return; }
      child.once('error', () => stop('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE'));
      child.stdin.on('error', () => stop('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE'));
      child.stderr.on('data', chunk => { stderrBytes += chunk.length; stop('ATTACHMENT_IMAGE_DECODER_UNAVAILABLE'); });
      child.stdout.on('data', chunk => {
        if (failure) return;
        try {
          total += chunk.length;
          if (total > 16 + L.MAX_METADATA_BYTES + L.MAX_PNG_BYTES) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
          let offset = 0;
          if (metaLength === null) {
            const count = Math.min(chunk.length, 16 - received); chunk.copy(header, received, 0, count); received += count; offset += count;
            if (received < 16) return;
            if (!header.subarray(0, 8).equals(MAGIC)) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
            metaLength = header.readUInt32LE(8); bodyLength = header.readUInt32LE(12);
            if (!metaLength || metaLength > L.MAX_METADATA_BYTES || bodyLength > L.MAX_PNG_BYTES) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
            hold(metaLength); metadata = Buffer.allocUnsafe(metaLength); bodyReservation = hold(bodyLength); body = Buffer.allocUnsafe(bodyLength); received = 0;
          }
          while (offset < chunk.length) {
            const target = received < metaLength ? metadata : body;
            const position = received < metaLength ? received : received - metaLength;
            const count = Math.min(target.length - position, chunk.length - offset);
            if (count <= 0) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
            chunk.copy(target, position, offset, offset + count); received += count; offset += count;
          }
        } catch (error) { stop(error?.code === 'ATTACHMENT_CACHE_LIMIT' ? error.code : 'ATTACHMENT_IMAGE_INVALID'); }
      });
      child.once('close', finish);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('ATTACHMENT_IMAGE_DECODE_TIMEOUT'), L.DECODE_TIMEOUT_MS); timer.unref?.();
      if (signal?.aborted) abort(); else child.stdin.write(request);
      // Keep the broker control channel open for cancel. The broker closes the
      // worker's image-input pipe after its exact one frame, before decode.
    });
  } finally {
    active = false; request?.fill(0); for (const reservation of held) reservation.release();
  }
}
module.exports = { decodeImage };
