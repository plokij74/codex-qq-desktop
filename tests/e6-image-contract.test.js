'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { IMAGE_LIMITS, validateNormalizedPng, validateImageDimensions, createTestImageHandle, inspectImageMessages, assertImageHandle } = require('../src/ai/image-contract');
const { publicAttachmentRef, normalizePublicAttachment, newAttachmentId, publicAttachmentError } = require('../src/ai/attachment-contract');
const { png, chunk } = require('./helpers/e6-image-fixture');
test('E6 normalized PNG validates bounded dimensions and metadata-free CRC chunks', () => {
  const bytes = png(3, 2); const meta = validateNormalizedPng(bytes); assert.equal(meta.width, 3); assert.equal(meta.height, 2);
  const corrupt = Buffer.from(bytes); corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => validateNormalizedPng(corrupt), { code: 'ATTACHMENT_IMAGE_INVALID' });
  const metadata = Buffer.concat([bytes.subarray(0, -12), chunk('tEXt', Buffer.from('private')), bytes.subarray(-12)]);
  assert.throws(() => validateNormalizedPng(metadata), { code: 'ATTACHMENT_IMAGE_INVALID' });
  assert.throws(() => validateNormalizedPng(bytes, { width: 1, height: 1 }), { code: 'ATTACHMENT_IMAGE_INVALID' });
  assert.throws(() => validateImageDimensions(4096, 4096), { code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
  assert.throws(() => validateImageDimensions(4097, 1), { code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
  assert.throws(() => validateNormalizedPng(Buffer.alloc(IMAGE_LIMITS.MAX_PNG_BYTES + 1)), { code: 'ATTACHMENT_IMAGE_LIMIT' });
});
test('E6 only live branded user image handles work; cloned handles and other roles fail', () => {
  let active = true; const bytes = png(), image = createTestImageHandle(bytes, undefined, () => { if (!active) throw new Error('revoked'); });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'before' }, { type: 'image', image }, { type: 'text', text: 'after' }] }];
  assert.equal(inspectImageMessages(messages).imageContextReserve, 8192);
  assert.throws(() => assertImageHandle(structuredClone(image)), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  assert.throws(() => inspectImageMessages([{ ...messages[0], role: 'system' }]), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  assert.throws(() => inspectImageMessages([{ role: 'user', content: Array.from({ length: 5 }, () => ({ type: 'image', image })) }]), { code: 'ATTACHMENT_IMAGE_LIMIT' });
  active = false; assert.throws(() => inspectImageMessages(messages), /revoked/);
});
test('E6 public refs and errors carry metadata only, never storage identity or bytes', () => {
  const bytes = png(), image = validateNormalizedPng(bytes);
  const ref = publicAttachmentRef({ attachmentId: newAttachmentId(), name: 'sample.png', mediaKind: 'image', mimeType: 'image/png', sourceKind: 'user_upload', status: 'ready', storageMode: 'memory', sourceByteLength: bytes.length, image, rawBytes: bytes, rawDigest: 'secret', sourceInfo: { absolutePath: 'C:\\private' } });
  assert.equal(ref.refVersion, 2); assert.equal(ref.mediaKind, 'image'); assert.equal(ref.budget.imageCount, 1);
  assert.equal(normalizePublicAttachment(ref).status, 'ready');
  assert.doesNotMatch(JSON.stringify(ref), /rawBytes|secret|private|base64/);
  assert.equal(publicAttachmentError({ code: 'MODEL_CAPABILITY_UNKNOWN', message: 'PRIVATE' }).code, 'MODEL_CAPABILITY_UNKNOWN');
  assert.doesNotMatch(JSON.stringify(publicAttachmentError({ code: 'unknown', message: 'PRIVATE' })), /PRIVATE/);
  for (const code of ['MODEL_CONTEXT_LIMIT', 'MODEL_LIMIT_EXCEEDED']) {
    const error = publicAttachmentError({ code, message: 'PRIVATE', body: 'PRIVATE' });
    assert.equal(error.code, code); assert.match(error.safeMessage, /上限/);
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
  }
});
