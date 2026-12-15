'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { inflateSync, deflateSync } = require('node:zlib');
const { inspectNativeBuild } = require('../src/ai/native-isolation-build');
const { decodeImage } = require('../src/ai/image-decoder');
const { createAttachmentBudget } = require('../src/ai/attachment-contract');
const { validateNormalizedPng } = require('../src/ai/image-contract');
const { png, chunk } = require('./helpers/e6-image-fixture');
const windows = process.platform === 'win32';
function launcher() { const build = inspectNativeBuild(); assert.equal(build.available, true, build.reason); return build.executablePath; }
function frame(bytes) { const header = Buffer.alloc(18); header.write('E6IM0001'); header.writeUInt32LE(2, 8); header.writeUInt32LE(bytes.length, 12); header.write('{}', 16); return Buffer.concat([header, bytes]); }
function result(response) {
  assert.equal(response.error, undefined); assert.equal(response.status, 0); assert.equal(response.stderr.length, 0);
  const bytes = response.stdout; assert.equal(bytes.subarray(0, 8).toString(), 'E6IM0001');
  const m = bytes.readUInt32LE(8), n = bytes.readUInt32LE(12); assert.ok(m > 0 && m <= 16384); assert.ok(n <= 2097152); assert.equal(bytes.length, 16 + m + n);
  return { meta: JSON.parse(bytes.toString('utf8', 16, 16 + m)), bytes: bytes.subarray(16 + m) };
}
function raw(bytes) { return result(spawnSync(launcher(), ['--decode-image'], { input: frame(bytes), timeout: 17000, maxBuffer: 2 * 1024 * 1024 + 16400 })); }
function addBeforeData(bytes, type, data) { return Buffer.concat([bytes.subarray(0, 33), chunk(type, data), bytes.subarray(33)]); }
function exif(orientation) { const value = Buffer.alloc(26); value.write('II'); value.writeUInt16LE(42, 2); value.writeUInt32LE(8, 4); value.writeUInt16LE(1, 8); value.writeUInt16LE(274, 10); value.writeUInt16LE(3, 12); value.writeUInt32LE(1, 14); value.writeUInt16LE(orientation, 18); return value; }
function rgba(bytes) {
  const parts = []; let p = 8;
  while (p < bytes.length) { const n = bytes.readUInt32BE(p); if (bytes.toString('ascii', p + 4, p + 8) === 'IDAT') parts.push(bytes.subarray(p + 8, p + 8 + n)); p += n + 12; }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), data = inflateSync(Buffer.concat(parts));
  assert.equal(data.length, height * (width * 4 + 1)); const pixels = [];
  for (let y = 0; y < height; y++) { assert.equal(data[y * (width * 4 + 1)], 0); for (let x = 0; x < width; x++) pixels.push([...data.subarray(y * (width * 4 + 1) + 1 + x * 4, y * (width * 4 + 1) + 5 + x * 4)]); }
  return pixels;
}
test('E6 decoder refuses invalid main-side admission without opening native code', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(2097153)]) await assert.rejects(decodeImage(bytes, { name: 'x.png' }), { code: 'ATTACHMENT_IMAGE_LIMIT' });
  await assert.rejects(decodeImage(png(), { name: 'x.jpg' }), { code: 'ATTACHMENT_IMAGE_INVALID' });
  await assert.rejects(decodeImage(png(), { name: 'x.png', mimeType: 'image/jpeg' }), { code: 'ATTACHMENT_IMAGE_INVALID' });
  const controller = new AbortController(); controller.abort(); await assert.rejects(decodeImage(png(), { name: 'x.png', signal: controller.signal }), { code: 'ABORTED' });
});
test('E6 real worker probe verifies isolation and WIC synthetic pixel decode', { skip: !windows }, () => {
  const value = result(spawnSync(launcher(), ['--decode-image', '--probe'], { timeout: 17000, maxBuffer: 16400 })).meta;
  assert.equal(value.ok, true, JSON.stringify(value)); assert.equal(value.isolated, true); assert.equal(value.cleanupComplete, true);
  assert.equal(value.backend, 'windows-wic-lpac-job'); assert.equal(value.maxProcesses, 1); assert.equal(value.maxProcessMemoryBytes, 268435456); assert.equal(value.maxJobMemoryBytes, 268435456); assert.equal(value.networkPolicy, 'deny-all');
});
test('E6 direct ordinary worker invocation cannot decode outside its LPAC/job', { skip: !windows }, () => {
  const value = result(spawnSync(launcher(), ['--decode-image-worker'], { input: frame(png()), timeout: 5000 })).meta;
  assert.equal(value.ok, false); assert.equal(value.code, 'ATTACHMENT_IMAGE_DECODER_UNAVAILABLE');
});
test('E6 WIC PNG normalization strips metadata and preserves RGBA pixels', { skip: !windows }, async () => {
  const source = addBeforeData(png(3, 2), 'tEXt', Buffer.from('private\0do not retain'));
  const budget = createAttachmentBudget();
  await budget.withWork({}, async work => {
    const value = await decodeImage(source, { name: 'image.png', work });
    assert.equal(value.sourceMimeType, 'image/png'); assert.deepEqual(validateNormalizedPng(value.bytes), { mimeType: 'image/png', width: 3, height: 2, normalizedByteLength: value.bytes.length, normalizationVersion: 1 });
    assert.deepEqual(rgba(value.bytes), rgba(png(3, 2))); assert.equal(value.bytes.includes(Buffer.from('private')), false);
    assert.equal(budget.snapshot().workBytes, value.bytes.length); value.release(); value.release(); assert.ok(value.bytes.every(b => b === 0)); assert.equal(budget.snapshot().workBytes, 0);
  }); assert.equal(budget.snapshot().activeWork, 0);
});
test('E6 actual PNG eXIf orientation 1-8 is lossless and uses oriented dimensions', { skip: !windows }, async () => {
  const original = rgba(png(3, 2));
  for (let orientation = 1; orientation <= 8; orientation++) {
    const value = await decodeImage(addBeforeData(png(3, 2), 'eXIf', exif(orientation)), { name: 'oriented.png' });
    const w = orientation >= 5 ? 2 : 3, h = orientation >= 5 ? 3 : 2, expected = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const points = [[x,y],[2-x,y],[2-x,1-y],[x,1-y],[y,x],[y,1-x],[2-y,1-x],[2-y,x]];
      const [sx,sy] = points[orientation-1]; expected.push(original[sy*3+sx]);
    }
    assert.equal(value.width, w); assert.equal(value.height, h); assert.deepEqual(rgba(value.bytes), expected); value.release();
  }
});
test('E6 actual JPEG decodes pixels, applies EXIF 1-8 and strips private metadata', { skip: !windows }, async () => {
  // Generated once from six RGB colors using Pillow 12.3, quality=100/subsampling=0.
  // No runtime image dependency, network sample, or production decoder substitute.
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAACAAMDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EAB8QAAICAgEFAAAAAAAAAAAAAAMEAgUBBhIHCBMUFf/EABQBAQAAAAAAAAAAAAAAAAAAAAn/xAAdEQACAgMBAQEAAAAAAAAAAAAEBQMGAQIHCAAR/9oADAMBAAIRAxEAPwAq9x+k6ZnrXvg86jrHjVerkFh/AquCyNdRVaNekCPqcQqIpLrpprjxEKyoArghAIoQigXiy02dJ5J84hprG+UCT8cobicVY3YADTN7CgCfv2ksApEUUjF49ZsnTg7fXYlm2YGsjZZzC55pFQ8ico5beOOHW6682oNwtb/unq1i9s9pp1dsFhdMJfU/ZcSnNnTZcWyZGSY11xISYTNNvjXXG2+fzH3/2Q==', 'base64');
  const expectedRgb = [[240,20,30],[21,230,50],[30,41,221],[211,171,21],[38,180,200],[200,30,180]];
  const baseline = await decodeImage(jpeg, { name: 'fixture.jpg' }); let original;
  try {
    assert.equal(baseline.sourceMimeType, 'image/jpeg'); assert.equal(baseline.mimeType, 'image/png');
    assert.equal(baseline.width, 3); assert.equal(baseline.height, 2); original = rgba(baseline.bytes);
    original.forEach((pixel, i) => { assert.equal(pixel[3], 255); for (let c = 0; c < 3; c++) assert.ok(Math.abs(pixel[c] - expectedRgb[i][c]) <= 2, `JPEG pixel ${i}/${c}`); });
  } finally { baseline.release(); }
  function segment(marker, data) { const head = Buffer.from([255, marker, 0, 0]); head.writeUInt16BE(data.length + 2, 2); return Buffer.concat([head, data]); }
  for (let orientation = 1; orientation <= 8; orientation++) {
    const source = Buffer.concat([jpeg.subarray(0, 2), segment(225, Buffer.concat([Buffer.from('Exif\0\0'), exif(orientation)])), segment(254, Buffer.from('E6_PRIVATE_JPEG_METADATA')), jpeg.subarray(2)]);
    let value;
    await assert.doesNotReject(async () => { value = await decodeImage(source, { name: 'oriented.jpeg' }); }, `JPEG EXIF orientation ${orientation}`);
    try {
      const w = orientation >= 5 ? 2 : 3, h = orientation >= 5 ? 3 : 2, expected = [];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const points = [[x,y],[2-x,y],[2-x,1-y],[x,1-y],[y,x],[y,1-x],[2-y,1-x],[2-y,x]]; const [sx,sy] = points[orientation-1]; expected.push(original[sy*3+sx]); }
      validateNormalizedPng(value.bytes); assert.equal(value.width, w); assert.equal(value.height, h); assert.deepEqual(rgba(value.bytes), expected);
      assert.equal(value.bytes.includes(Buffer.from('E6_PRIVATE_JPEG_METADATA')), false); assert.equal(value.bytes.includes(Buffer.from('Exif\0\0')), false);
    } finally { value.release(); }
  }
});
test('E6 native parser rejects CRC/trailing/multiple-frame/color/depth/dimension corruption', { skip: !windows }, () => {
  const valid = png(); const crc = Buffer.from(valid); crc[crc.length - 1] ^= 1;
  const oversizeHeader = Buffer.from(valid.subarray(16, 29)); oversizeHeader.writeUInt32BE(4097);
  const depth = Buffer.from(valid.subarray(16, 29)); depth[8] = 16;
  const gamma = Buffer.alloc(4); gamma.writeUInt32BE(100000);
  const invalid = [crc, valid.subarray(0, -1), Buffer.concat([valid, Buffer.from('tail')]), Buffer.concat([valid, valid]), addBeforeData(valid, 'acTL', Buffer.alloc(8)), addBeforeData(valid, 'iCCP', Buffer.from('profile')), addBeforeData(valid, 'gAMA', gamma), Buffer.concat([valid.subarray(0,8),chunk('IHDR',oversizeHeader),valid.subarray(33)]), Buffer.concat([valid.subarray(0,8),chunk('IHDR',depth),valid.subarray(33)])];
  for (const bytes of invalid) { const value = raw(bytes); assert.equal(value.meta.ok, false); assert.equal(value.meta.cleanupComplete, true); assert.equal(value.bytes.length, 0); }
});
test('E6 cancel waits for native close and releases reservations before next admission', { skip: !windows }, async () => {
  const budget = createAttachmentBudget(), controller = new AbortController();
  await budget.withWork({}, async work => {
    const pending = decodeImage(png(128, 128), { name: 'large.png', signal: controller.signal, work }); controller.abort();
    await assert.rejects(pending, { code: 'ABORTED' }); assert.equal(budget.snapshot().workBytes, 0);
    const next = await decodeImage(png(), { name: 'next.png', work }); next.release();
  });
});
