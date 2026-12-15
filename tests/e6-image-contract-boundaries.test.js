'use strict';
// Structural admission checks only: synthetic IDAT lengths below do not stand in
// for WIC decoding, pixel preservation, or isolated-worker resource evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const { IMAGE_LIMITS, validateImageDimensions, validateNormalizedPng, createTestImageHandle, inspectImageMessages } = require('../src/ai/image-contract');
const { png, chunk, createImagePreviewFixture } = require('./helpers/e6-image-fixture');
const { createAttachmentPreviewService } = require('../src/ai/attachment-preview');

function sizedStructure(size) {
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  // Signature + IHDR + IDAT overhead + IEND = 57 bytes. This contract is not an inflater.
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', Buffer.alloc(size - 57)), chunk('IEND', Buffer.alloc(0))]);
}
function messages(...images) { return [{ role: 'user', content: images.map(image => ({ type: 'image', image })) }]; }

test('E6 dimension axes accept limit minus one and limit, reject plus one and invalid integers', () => {
  for (const size of [4095, 4096]) {
    assert.deepEqual(validateImageDimensions(size, 1), { width: size, height: 1 });
    assert.deepEqual(validateImageDimensions(1, size), { width: 1, height: size });
  }
  for (const size of [0, -1, 0.5, NaN, Infinity, 4097]) {
    assert.throws(() => validateImageDimensions(size, 1), { code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
    assert.throws(() => validateImageDimensions(1, size), { code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
  }
});

test('E6 pixel multiplication distinguishes exact limit minus one, limit and limit plus one', () => {
  assert.equal(2047 * 2049, IMAGE_LIMITS.MAX_PIXELS - 1);
  assert.equal(2048 * 2048, IMAGE_LIMITS.MAX_PIXELS);
  assert.equal(1985 * 2113, IMAGE_LIMITS.MAX_PIXELS + 1);
  validateImageDimensions(2047, 2049); validateImageDimensions(2048, 2048);
  assert.throws(() => validateImageDimensions(1985, 2113), { code: 'ATTACHMENT_IMAGE_DIMENSIONS' });
});

test('E6 structural PNG byte admission has an inclusive two-MiB boundary', () => {
  for (const size of [IMAGE_LIMITS.MAX_PNG_BYTES - 1, IMAGE_LIMITS.MAX_PNG_BYTES]) {
    const bytes = sizedStructure(size);
    assert.equal(bytes.length, size);
    assert.equal(validateNormalizedPng(bytes).normalizedByteLength, size);
  }
  assert.throws(() => validateNormalizedPng(sizedStructure(IMAGE_LIMITS.MAX_PNG_BYTES + 1)), { code: 'ATTACHMENT_IMAGE_LIMIT' });
});

test('E6 image count admits three and four but rejects five across user messages', () => {
  const image = createTestImageHandle(png());
  for (const count of [3, 4]) {
    const inspected = inspectImageMessages(Array.from({ length: count }, () => messages(image)[0]));
    assert.equal(inspected.imageCount, count);
    assert.equal(inspected.imageContextReserve, count * 8192);
  }
  assert.throws(() => inspectImageMessages(Array.from({ length: 5 }, () => messages(image)[0])), { code: 'ATTACHMENT_IMAGE_LIMIT' });
});

test('E6 cumulative PNG bytes admit limit minus one and limit, reject plus one without per-image overflow', () => {
  const half = IMAGE_LIMITS.MAX_SELECTION_PNG_BYTES / 2;
  const first = createTestImageHandle(sizedStructure(half));
  for (const delta of [-1, 0, 1]) {
    const second = createTestImageHandle(sizedStructure(half + delta));
    const input = messages(first, second);
    if (delta > 0) assert.throws(() => inspectImageMessages(input), { code: 'ATTACHMENT_IMAGE_LIMIT' });
    else assert.equal(inspectImageMessages(input).imageBytes, IMAGE_LIMITS.MAX_SELECTION_PNG_BYTES + delta);
  }
});

test('E6 controlled import admits three and four images, rejects five and releases every capture', async t => {
  for (const count of [3, 4, 5]) await t.test(String(count), async t => {
    const f = createImagePreviewFixture(); let sourceReleased = 0, decodedReleased = 0, captures = 0;
    const originalCapture = f.options.reader.capture;
    f.options.reader.capture = async function(...args) {
      const result = await originalCapture.apply(this, args); captures++;
      return { ...result, release() { sourceReleased++; result.release?.(); } };
    };
    const originalDecode = f.options.decodeImage;
    f.options.decodeImage = async (...args) => {
      const result = await originalDecode(...args);
      return { ...result, release() { decodedReleased++; result.release(); } };
    };
    const paths = Array.from({ length: count }, (_, i) => `C:\\outside\\image-${i}.png`);
    paths.forEach(path => f.sources.set(path, png()));
    f.options.chooseExternal = async () => paths;
    const service = createAttachmentPreviewService(f.options); t.after(() => service.close());
    const event = f.sender(1), owner = await service.registerSession(event, { sessionId: 's', clientRequestId: 'register' });
    const request = { sessionId: 's', clientRequestId: 'import', attachmentSessionBindingId: owner.attachmentSessionBindingId, kind: 'image' };
    if (count > 4) {
      await assert.rejects(service.chooseExternal(event, request), { code: 'ATTACHMENT_IMAGE_LIMIT' });
      assert.equal(f.records.size, 0, 'failed batch is not published');
    } else {
      const result = await service.chooseExternal(event, request);
      assert.equal(result.refs.length, count); assert.equal(f.records.size, count);
    }
    assert.equal(captures, count); assert.equal(sourceReleased, count); assert.equal(decodedReleased, count);
    assert.equal(f.budget.snapshot().workBytes, 0); assert.equal(f.budget.snapshot().activeWork, 0);
  });
});

for (const entry of ['external', 'project']) test(`E6 ${entry} import deadline aborts at exactly 60 seconds and waits for decoder cleanup`, async t => {
  // Controlled clock/decoder: this verifies the production lifecycle's timer,
  // not elapsed wall-clock timing or a native worker watchdog.
  const f = createImagePreviewFixture(); let begin, finish, decodeSignal, sourceReleased = 0, settled = false;
  const entered = new Promise(resolve => { begin = resolve; });
  const cleanup = new Promise(resolve => { finish = resolve; });
  const originalCapture = f.options.reader.capture;
  f.options.reader.capture = async function(...args) {
    const value = await originalCapture.apply(this, args);
    return { ...value, release() { sourceReleased++; value.release?.(); } };
  };
  f.options.decodeImage = async (_bytes, { signal }) => {
    decodeSignal = signal; begin();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await cleanup;
    throw Object.assign(new Error('controlled cleanup completed'), { code: 'ABORTED' });
  };
  const service = createAttachmentPreviewService(f.options); t.after(() => service.close());
  const event = f.sender(1), owner = await service.registerSession(event, { sessionId: 's', clientRequestId: 'register' });
  const envelope = { sessionId: 's', clientRequestId: 'deadline', attachmentSessionBindingId: owner.attachmentSessionBindingId };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const operation = (entry === 'external'
    ? service.chooseExternal(event, { ...envelope, kind: 'image' })
    : service.prepareSend(event, { ...envelope, messages: [{ role: 'user', content: '@sample.png' }], attachmentIds: [] }))
    .finally(() => { settled = true; });
  const rejected = assert.rejects(operation, { code: 'ATTACHMENT_IMAGE_DECODE_TIMEOUT' });
  await entered;
  t.mock.timers.tick(IMAGE_LIMITS.IMPORT_TIMEOUT_MS - 1); assert.equal(decodeSignal.aborted, false);
  t.mock.timers.tick(1); assert.equal(decodeSignal.aborted, true);
  await Promise.resolve(); assert.equal(settled, false); assert.equal(f.budget.snapshot().activeWork, 1);
  await assert.rejects(f.budget.withWork({}, async () => {}), { code: 'ATTACHMENT_WORK_BUSY' });
  finish(); await rejected;
  assert.equal(sourceReleased, 1); assert.equal(f.records.size, 0);
  assert.deepEqual(f.budget.snapshot(), { retainedBytes: 0, workBytes: 0, activeWork: 0 });
});

test('E6 ordered-parts structural boundary remains bounded independently of image count', () => {
  for (const count of [IMAGE_LIMITS.MAX_PARTS - 1, IMAGE_LIMITS.MAX_PARTS]) {
    const content = Array.from({ length: count }, () => ({ type: 'text', text: 'x' }));
    assert.equal(inspectImageMessages([{ role: 'user', content }]).textCodeUnits, count);
  }
  const content = Array.from({ length: IMAGE_LIMITS.MAX_PARTS + 1 }, () => ({ type: 'text', text: 'x' }));
  assert.throws(() => inspectImageMessages([{ role: 'user', content }]), { code: 'ATTACHMENT_REFERENCE_INVALID' });
});
