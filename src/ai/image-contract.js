'use strict';

// Main-process-only image capabilities. Public attachment refs are never capabilities.
const { createHash } = require('node:crypto');
const { attachmentError, assertFields, checkedInteger, checkAbort } = require('./attachment-contract');
const IMAGE_LIMITS = Object.freeze({
  MAX_IMAGES: 4, MAX_WIDTH: 4096, MAX_HEIGHT: 4096, MAX_PIXELS: 4194304,
  MAX_SOURCE_BYTES: 2 * 1024 * 1024, MAX_PNG_BYTES: 2 * 1024 * 1024,
  MAX_SELECTION_PNG_BYTES: 2 * 1024 * 1024, DECODE_TIMEOUT_MS: 10000,
  IMPORT_TIMEOUT_MS: 60000, MAX_METADATA_BYTES: 16 * 1024,
  MAX_DECODER_MEMORY_BYTES: 256 * 1024 * 1024, CONTEXT_RESERVE_PER_IMAGE: 8192,
  NORMALIZATION_VERSION: 1, MAX_PARTS: 1024,
});
const images = new WeakMap();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function validateImageDimensions(width, height) {
  checkedInteger(width, { min: 1, max: IMAGE_LIMITS.MAX_WIDTH, code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
  checkedInteger(height, { min: 1, max: IMAGE_LIMITS.MAX_HEIGHT, code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
  if (width * height > IMAGE_LIMITS.MAX_PIXELS) throw attachmentError('ATTACHMENT_IMAGE_DIMENSIONS');
  return { width, height };
}
function crc32(bytes, start, end) {
  let value = 0xffffffff;
  for (let i = start; i < end; i++) { value ^= bytes[i]; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (0xedb88320 & -(value & 1)); }
  return (value ^ 0xffffffff) >>> 0;
}
function validateNormalizedPng(bytes, metadata) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > IMAGE_LIMITS.MAX_PNG_BYTES) throw attachmentError('ATTACHMENT_IMAGE_LIMIT');
  if (bytes.length < 33 || bytes.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  const dimensions = validateImageDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  if (bytes[24] !== 8 || ![0, 2, 4, 6].includes(bytes[25]) || bytes[26] || bytes[27] || bytes[28]) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  let offset = 8, hasData = false, ended = false, hasSrgb = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    if (length > bytes.length - offset - 12 || !['IHDR', 'IDAT', 'IEND', 'sRGB'].includes(type) || type === 'IHDR' && offset !== 8) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
    if (bytes.readUInt32BE(offset + 8 + length) !== crc32(bytes, offset + 4, offset + 8 + length)) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
    if (type === 'sRGB') { if (hasSrgb || hasData || length !== 1 || bytes[offset + 8] > 3) throw attachmentError('ATTACHMENT_IMAGE_INVALID'); hasSrgb = true; }
    if (type === 'IDAT') hasData = true;
    offset += length + 12;
    if (type === 'IEND') { if (length || offset !== bytes.length) throw attachmentError('ATTACHMENT_IMAGE_INVALID'); ended = true; break; }
  }
  if (!hasData || !ended || metadata && (metadata.width !== dimensions.width || metadata.height !== dimensions.height)) throw attachmentError('ATTACHMENT_IMAGE_INVALID');
  return Object.freeze({ mimeType: 'image/png', ...dimensions, normalizedByteLength: bytes.length, normalizationVersion: IMAGE_LIMITS.NORMALIZATION_VERSION });
}
function makeHandle(bytes, metadata, validate) {
  const info = validateNormalizedPng(bytes, metadata);
  const handle = Object.freeze(Object.create(null));
  images.set(handle, { bytes, metadata: info, digest: digest(bytes), validate });
  return handle;
}
function createImageHandle(run, entry) {
  const { getAttachmentRunData } = require('./attachment-preview');
  const data = getAttachmentRunData(run);
  if (!data.consumed || !data.entries.includes(entry) || entry.record.mediaKind !== 'image') throw attachmentError();
  return makeHandle(entry.imageBytes, entry.record.image, () => {
    const current = getAttachmentRunData(run);
    checkAbort(current.signal);
    if (!current.consumed || current.invalidated || !current.owner.valid || !current.entries.includes(entry)) throw attachmentError('ATTACHMENT_PREVIEW_STALE');
  });
}
function assertImageHandle(handle) {
  const value = images.get(handle);
  if (!value) throw attachmentError('ATTACHMENT_REFERENCE_INVALID');
  value.validate();
  if (digest(value.bytes) !== value.digest) throw attachmentError('ATTACHMENT_CORRUPT');
  return handle;
}
function imageHandleMetadata(handle) { assertImageHandle(handle); return images.get(handle).metadata; }
// Borrowed immutable bytes: only adapters use this; never return over generic IPC.
function readImageBytes(handle) { assertImageHandle(handle); return images.get(handle).bytes; }
function inspectImageMessages(messages) {
  let imageCount = 0, imageBytes = 0, textCodeUnits = 0;
  if (!Array.isArray(messages)) throw attachmentError();
  for (const message of messages) {
    if (typeof message.content === 'string') { textCodeUnits += message.content.length; continue; }
    if (message.role !== 'user' || !Array.isArray(message.content) || !message.content.length || message.content.length > IMAGE_LIMITS.MAX_PARTS) throw attachmentError();
    for (const part of message.content) {
      assertFields(part, ['type', 'text', 'image']);
      if (part.type === 'text' && typeof part.text === 'string' && !Object.hasOwn(part, 'image')) textCodeUnits += part.text.length;
      else if (part.type === 'image' && !Object.hasOwn(part, 'text')) {
        const meta = imageHandleMetadata(part.image); imageCount++; imageBytes += meta.normalizedByteLength;
      } else throw attachmentError();
    }
  }
  if (imageCount > IMAGE_LIMITS.MAX_IMAGES || imageBytes > IMAGE_LIMITS.MAX_SELECTION_PNG_BYTES) throw attachmentError('ATTACHMENT_IMAGE_LIMIT');
  return { imageCount, imageBytes, imageContextReserve: imageCount * IMAGE_LIMITS.CONTEXT_RESERVE_PER_IMAGE, textCodeUnits, textApproxTokens: Math.ceil(textCodeUnits / 4) };
}
module.exports = { IMAGE_LIMITS, validateImageDimensions, validateNormalizedPng, createImageHandle, assertImageHandle, imageHandleMetadata, readImageBytes, inspectImageMessages };
// Unit fixtures cannot be reached through preload or an ordinary application process.
if (process.env.NODE_TEST_CONTEXT) module.exports.createTestImageHandle = (bytes, metadata, validate = () => {}) => makeHandle(bytes, metadata, validate);
