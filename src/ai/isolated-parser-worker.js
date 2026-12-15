'use strict';

// Main-only isolated E7 parser bridge. Never falls back to in-process JS,
// renderer, shell, or non-isolated parsing for untrusted documents/archives/media/OCR.
const { spawn } = require('node:child_process');
const { attachmentError, checkAbort, createAttachmentBudget, ATTACHMENT_ERRORS } = require('./attachment-contract');
const { E7_LIMITS } = require('./document-contract');
const { getVerifiedNativeLauncher, helperEnvironment } = require('./windows-isolation');

const MAGIC = Buffer.from('E7PS0001');
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
let active = false;

async function runIsolatedParser(requestMeta, payloadBytes = Buffer.alloc(0), options = {}) {
  const { signal, work, timeoutMs = E7_LIMITS.PARSE_TIMEOUT_MS } = options;
  checkAbort(signal); work?.check();
  if (!requestMeta || typeof requestMeta !== 'object' || typeof requestMeta.op !== 'string') {
    throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
  }
  const bytes = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.alloc(0);
  if (bytes.length > E7_LIMITS.MAX_MEDIA_BYTES) throw attachmentError('ATTACHMENT_DOCUMENT_LIMIT');
  if (process.platform !== 'win32') throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
  if (active) throw attachmentError('ATTACHMENT_WORK_BUSY');

  let executable;
  try { executable = getVerifiedNativeLauncher(); } catch { throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE'); }

  const metaBuf = Buffer.from(JSON.stringify(requestMeta), 'utf8');
  if (!metaBuf.length || metaBuf.length > E7_LIMITS.MAX_PARSER_METADATA_BYTES) {
    throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
  }

  const own = work ? null : createAttachmentBudget();
  const reserve = size => (work ? work.reserve(size) : own.reserveRetained(size));
  active = true;
  const held = new Set();
  const hold = (size) => {
    if (!size) return { release() {} };
    const r = reserve(size);
    held.add(r);
    return r;
  };

  let request;
  try {
    const frameLen = 16 + metaBuf.length + bytes.length;
    // Budget reservation is capped to work account; large media payloads stream via pipe
    hold(Math.min(frameLen, 4 * 1024 * 1024));
    request = Buffer.allocUnsafe(frameLen);
    MAGIC.copy(request, 0);
    request.writeUInt32LE(metaBuf.length, 8);
    request.writeUInt32LE(bytes.length, 12);
    metaBuf.copy(request, 16);
    if (bytes.length) bytes.copy(request, 16 + metaBuf.length);

    return await new Promise((resolve, reject) => {
      let child, timer, forceTimer, failure = null, total = 0, metaLength = null, bodyLength = null, received = 0;
      const header = Buffer.alloc(16);
      let metadata, body, stderrBytes = 0;
      const stop = (code) => {
        if (failure) return;
        failure = attachmentError(Object.hasOwn(ATTACHMENT_ERRORS, code) ? code : 'ATTACHMENT_PARSER_UNAVAILABLE');
        try { child?.stdin.write(Buffer.from([0])); } catch {}
        forceTimer = setTimeout(() => { try { child?.kill(); } catch {} }, 7000);
        forceTimer.unref?.();
      };
      const abort = () => stop('ABORTED');
      function cleanup() {
        clearTimeout(timer); clearTimeout(forceTimer);
        signal?.removeEventListener('abort', abort);
        active = false;
        request?.fill(0);
        metadata?.fill(0);
        for (const r of held) r.release();
        held.clear();
      }
      function finish(code) {
        let out;
        try {
          checkAbort(signal); work?.check();
          if (failure) throw failure;
          if (code !== 0 || !metadata || !body || received !== metaLength + bodyLength || stderrBytes) {
            throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
          }
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata));
          if (value.version !== 1 || value.type !== 'result' || value.mode !== 'parse-e7' || value.cleanupComplete !== true || value.isolated !== true) {
            throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
          }
          if (value.ok !== true) {
            const errCode = Object.hasOwn(ATTACHMENT_ERRORS, value.code) ? value.code : 'ATTACHMENT_DOCUMENT_CORRUPT';
            throw attachmentError(errCode);
          }
          out = { meta: value, bytes: Buffer.from(body) };
        } catch (error) {
          failure = Object.hasOwn(ATTACHMENT_ERRORS, error?.code) ? error : attachmentError('ATTACHMENT_DOCUMENT_CORRUPT');
        } finally {
          body?.fill(0);
        }
        cleanup();
        if (failure) reject(failure); else resolve(out);
      }

      try {
        child = spawn(executable, ['--parse-e7'], { windowsHide: true, shell: false, env: helperEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch {
        cleanup();
        reject(attachmentError('ATTACHMENT_PARSER_UNAVAILABLE'));
        return;
      }
      child.once('error', () => stop('ATTACHMENT_PARSER_UNAVAILABLE'));
      child.stdin.on('error', () => stop('ATTACHMENT_PARSER_UNAVAILABLE'));
      child.stderr.on('data', chunk => { stderrBytes += chunk.length; stop('ATTACHMENT_PARSER_UNAVAILABLE'); });
      child.stdout.on('data', chunk => {
        if (failure) return;
        try {
          total += chunk.length;
          if (total > 16 + E7_LIMITS.MAX_PARSER_METADATA_BYTES + MAX_OUTPUT_BYTES) {
            throw attachmentError('ATTACHMENT_DOCUMENT_LIMIT');
          }
          let offset = 0;
          if (metaLength === null) {
            const count = Math.min(chunk.length, 16 - received);
            chunk.copy(header, received, 0, count);
            received += count; offset += count;
            if (received < 16) return;
            if (!header.subarray(0, 8).equals(MAGIC)) throw attachmentError('ATTACHMENT_PARSER_UNAVAILABLE');
            metaLength = header.readUInt32LE(8);
            bodyLength = header.readUInt32LE(12);
            if (!metaLength || metaLength > E7_LIMITS.MAX_PARSER_METADATA_BYTES || bodyLength > MAX_OUTPUT_BYTES) {
              throw attachmentError('ATTACHMENT_DOCUMENT_LIMIT');
            }
            hold(metaLength); metadata = Buffer.allocUnsafe(metaLength);
            hold(bodyLength); body = Buffer.allocUnsafe(bodyLength);
            received = 0;
          }
          while (offset < chunk.length) {
            const target = received < metaLength ? metadata : body;
            const pos = received < metaLength ? received : received - metaLength;
            const count = Math.min(target.length - pos, chunk.length - offset);
            if (count <= 0) throw attachmentError('ATTACHMENT_DOCUMENT_CORRUPT');
            chunk.copy(target, pos, offset, offset + count);
            received += count; offset += count;
          }
        } catch (err) {
          stop(err?.code || 'ATTACHMENT_DOCUMENT_CORRUPT');
        }
      });
      child.once('close', finish);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('ATTACHMENT_PARSE_TIMEOUT'), Math.min(timeoutMs, E7_LIMITS.PARSE_TIMEOUT_MS));
      timer.unref?.();
      if (signal?.aborted) abort(); else child.stdin.write(request);
    });
  } finally {
    active = false;
    request?.fill(0);
    for (const r of held) r.release();
  }
}

module.exports = { runIsolatedParser };
