'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { createImagePreviewFixture, png } = require('./helpers/e6-image-fixture');
const { createAttachmentPreviewService } = require('../src/ai/attachment-preview');
const { projectAttachmentRunMessages, attachmentRunSummary } = require('../src/ai/attachment-projection');
const { readImageBytes } = require('../src/ai/image-contract');
async function fixture(t, customize) {
  const f = createImagePreviewFixture(); customize?.(f);
  const service = createAttachmentPreviewService(f.options), event = f.sender(1); t.after(() => service.close());
  const registered = await service.registerSession(event, { sessionId: 's', clientRequestId: 'register' });
  const envelope = { sessionId: 's', attachmentSessionBindingId: registered.attachmentSessionBindingId, clientRequestId: 'request' };
  return { ...f, service, event, envelope };
}
test('E6 upload preview and accepted run preserve ordered real images and revoke on cleanup', async t => {
  const f = await fixture(t); const imported = await f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' });
  const ref = imported.refs[0]; assert.equal(ref.refVersion, 2); assert.equal(ref.mediaKind, 'image');
  const messages = [{ role: 'user', content: 'before\nafter', parts: [{ type: 'text', text: 'before' }, { type: 'attachment_ref', ...ref }, { type: 'text', text: 'after' }] }];
  const payload = { ...f.envelope, messages, attachmentIds: [ref.attachmentId], attachmentSelections: [{ attachmentId: ref.attachmentId, kind: 'image' }] };
  const preview = await f.service.prepareSend(f.event, payload);
  const imagePreview = await f.service.previewImage(f.event, { ...f.envelope, previewId: preview.previewId, attachmentId: ref.attachmentId });
  assert.deepEqual(imagePreview.bytes, png()); assert.equal(imagePreview.mimeType, 'image/png');
  assert.ok(f.budget.snapshot().retainedBytes > imagePreview.bytes.length);
  const run = await f.service.claimSend(f.event, { ...payload, attachmentPreviewId: preview.previewId });
  assert.throws(() => projectAttachmentRunMessages(messages, run), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  f.service.consume(run); await run.ready(); const result = projectAttachmentRunMessages(messages, run);
  assert.deepEqual(result[0].content.map(part => part.type), ['text', 'image', 'text']);
  assert.equal(result[0].content[0].text, 'before'); assert.equal(result[0].content[2].text, 'after');
  const handle = result[0].content[1].image; assert.deepEqual(readImageBytes(handle), png());
  assert.equal(attachmentRunSummary(run).imageCount, 1); assert.equal(attachmentRunSummary(run).selectedChars, 0);
  assert.equal(f.counters.sourceReads, 1); await run.check(); assert.equal(f.counters.sourceReads, 1);
  await run.release(); assert.throws(() => readImageBytes(handle)); assert.equal(f.budget.snapshot().retainedBytes, 0);
});
test('E6 preview requires current owner, denies text prefixes and rejects stale image IDs', async t => {
  const f = await fixture(t); const ref = (await f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' })).refs[0];
  const payload = { ...f.envelope, messages: [{ role: 'user', content: '' }], attachmentIds: [ref.attachmentId] };
  await assert.rejects(f.service.prepareSend(f.event, { ...payload, attachmentSelections: [{ attachmentId: ref.attachmentId, prefixCodePoints: 10 }] }), { code: 'ATTACHMENT_IMAGE_RANGE_UNSUPPORTED' });
  const preview = await f.service.prepareSend(f.event, payload);
  const query = { ...f.envelope, previewId: preview.previewId, attachmentId: ref.attachmentId };
  await assert.rejects(f.service.previewImage(f.sender(2), query), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  await assert.rejects(f.service.previewPage(f.event, query), { code: 'ATTACHMENT_TYPE_UNSUPPORTED' });
  await f.service.cancel(f.event, { ...f.envelope, previewId: preview.previewId });
  await assert.rejects(f.service.previewImage(f.event, query), { code: 'ATTACHMENT_PREVIEW_STALE' });
  assert.equal(f.budget.snapshot().retainedBytes, 0);
});
test('E6 project image token appears in place and source changes reject claim without decoder rerun', async t => {
  const f = await fixture(t); const payload = { ...f.envelope, messages: [{ role: 'user', content: 'left @sample.png right' }], attachmentIds: [] };
  const preview = await f.service.prepareSend(f.event, payload);
  const run = await f.service.claimSend(f.event, { ...payload, attachmentPreviewId: preview.previewId });
  f.service.consume(run); await run.ready(); const content = projectAttachmentRunMessages(payload.messages, run)[0].content;
  assert.deepEqual(content.map(part => part.type), ['text', 'image', 'text']); assert.equal(content[0].text, 'left '); assert.equal(content[2].text, ' right');
  await run.release();
  const second = await f.service.prepareSend(f.event, payload); f.sources.set('C:\\project\\sample.png', png(3, 2));
  await assert.rejects(f.service.claimSend(f.event, { ...payload, attachmentPreviewId: second.previewId }), { code: 'ATTACHMENT_SOURCE_CHANGED' });
  await assert.rejects(f.service.prepareSend(f.event, { ...payload, messages: [{ role: 'user', content: '@sample.png:1-2' }] }), { code: 'ATTACHMENT_IMAGE_RANGE_UNSUPPORTED' });
});
test('E6 unsupported capability and too many images fail before acceptance with no leaked leases', async t => {
  const f = await fixture(t, f => { f.options.preflightSelection = () => { throw Object.assign(new Error('unknown'), { code: 'MODEL_CAPABILITY_UNKNOWN' }); }; });
  const ref = (await f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' })).refs[0];
  await assert.rejects(f.service.prepareSend(f.event, { ...f.envelope, messages: [{ role: 'user', content: '' }], attachmentIds: [ref.attachmentId] }), { code: 'MODEL_CAPABILITY_UNKNOWN' });
  assert.equal(f.budget.snapshot().retainedBytes, 0); assert.equal(f.counters.holds, 0);
  await assert.rejects(f.service.proposeDrop(f.event, { ...f.envelope, paths: Array(5).fill('C:\\outside\\sample.png'), kind: 'image' }), { code: 'ATTACHMENT_IMAGE_LIMIT' });
  assert.equal(f.budget.snapshot().activeWork, 0);
});
test('E6 expired image tickets and removed accepted images cannot revive bytes', async t => {
  const f = await fixture(t); const ref = (await f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' })).refs[0];
  const payload = { ...f.envelope, messages: [{ role: 'user', content: '' }], attachmentIds: [ref.attachmentId] };
  const expired = await f.service.prepareSend(f.event, payload); f.state.now = expired.expiresAt;
  await assert.rejects(f.service.previewImage(f.event, { ...f.envelope, previewId: expired.previewId, attachmentId: ref.attachmentId }), { code: 'ATTACHMENT_PREVIEW_STALE' });
  assert.equal(f.budget.snapshot().retainedBytes, 0);
  const preview = await f.service.prepareSend(f.event, payload);
  const run = await f.service.claimSend(f.event, { ...payload, attachmentPreviewId: preview.previewId });
  f.service.consume(run); await run.ready(); const handle = projectAttachmentRunMessages(payload.messages, run)[0].content.find(p => p.type === 'image').image;
  assert.deepEqual(readImageBytes(handle), png());
  await f.service.remove(f.event, { ...f.envelope, attachmentId: ref.attachmentId });
  assert.throws(() => readImageBytes(handle), { code: 'ATTACHMENT_PREVIEW_STALE' }); await assert.rejects(run.check());
  await run.release(); assert.equal(f.budget.snapshot().retainedBytes, 0); assert.equal(f.counters.holds, 0);
});
test('E6 owner teardown revokes accepted image handles before the next dispatch', async t => {
  const f = await fixture(t); const ref = (await f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' })).refs[0];
  const payload = { ...f.envelope, messages: [{ role: 'user', content: '' }], attachmentIds: [ref.attachmentId] };
  const preview = await f.service.prepareSend(f.event, payload);
  const run = await f.service.claimSend(f.event, { ...payload, attachmentPreviewId: preview.previewId });
  f.service.consume(run); await run.ready(); const handle = projectAttachmentRunMessages(payload.messages, run)[0].content.find(p => p.type === 'image').image;
  await f.service.dropOwner(1); assert.throws(() => readImageBytes(handle)); await assert.rejects(run.check());
  await run.release(); assert.equal(f.budget.snapshot().retainedBytes, 0); assert.equal(f.counters.holds, 0);
});
test('E6 cancellation waits for decoder cleanup before releasing shared work', async t => {
  let started, finishCleanup; const entered = new Promise(resolve => { started = resolve; });
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const f = await fixture(t, f => { f.options.decodeImage = async (_bytes, { signal }) => {
    started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); await cleanup;
    throw Object.assign(new Error('aborted after actual cleanup'), { code: 'ABORTED' });
  }; });
  const importing = f.service.chooseExternal(f.event, { ...f.envelope, kind: 'image' });
  const rejected = assert.rejects(importing, { code: 'ABORTED' }); await entered;
  let completed = false; const cancelling = f.service.cancel(f.event, { ...f.envelope, clientRequestId: 'cancel', targetClientRequestId: 'request' }).then(() => { completed = true; });
  await Promise.resolve(); assert.equal(completed, false); assert.equal(f.budget.snapshot().activeWork, 1);
  finishCleanup(); await Promise.all([rejected, cancelling]); assert.equal(f.budget.snapshot().activeWork, 0); assert.equal(f.records.size, 0);
});
