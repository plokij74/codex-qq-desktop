'use strict';
// Synthetic non-sensitive fixtures. This mock decoder does NOT prove native isolation.
const { deflateSync } = require('node:zlib');
const { createPreviewFixture } = require('./e5-preview-fixture');
function chunk(type, data) {
  const result = Buffer.alloc(data.length + 12); result.writeUInt32BE(data.length); result.write(type, 4, 4, 'ascii'); data.copy(result, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < result.length - 4; i++) { crc ^= result[i]; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4); return result;
}
function png(width = 2, height = 2) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const pixels = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * (width * 4 + 1) + 1 + x * 4; pixels[i] = x % 2 ? 220 : 20; pixels[i + 1] = y % 2 ? 220 : 20; pixels[i + 2] = 90; pixels[i + 3] = 255;
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
function createImagePreviewFixture() {
  const fixture = createPreviewFixture();
  fixture.sources.set('C:\\outside\\sample.png', png()); fixture.sources.set('C:\\project\\sample.png', png());
  fixture.options.chooseExternal = async () => { fixture.counters.picker++; return ['C:\\outside\\sample.png']; };
  fixture.options.decodeImage = async (bytes, { signal } = {}) => {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
    const { validateNormalizedPng } = require('../../src/ai/image-contract'); const metadata = validateNormalizedPng(bytes);
    const copy = Buffer.from(bytes); return { ...metadata, sourceMimeType: 'image/png', bytes: copy, release() { copy.fill(0); } };
  };
  const originalImport = fixture.store.importBatch;
  fixture.store.importBatch = function(args) { return originalImport.call(this, { ...args, captures: args.captures.map(capture => ({ ...capture, rawBytes: Buffer.from(capture.rawBytes) })) }); };
  return fixture;
}
module.exports = { png, chunk, createImagePreviewFixture };
