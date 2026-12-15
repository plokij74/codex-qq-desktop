'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { harness, until, choose, preview, fixtureState, plain } = require('./e5-attachments-renderer.test');
const helper = require('../src/renderer/e5-attachments');
const chat = require('../src/renderer/e4-chat-state');
const schema = require('../src/ai/message-schema');
const { png } = require('./helpers/e6-image-fixture');
const bytes = png(1, 1);
const imageRef = (digit = 'a', extra = {}) => ({ type: 'attachment_ref', refVersion: 2, attachmentId: `att_${digit.repeat(32)}`,
  name: 'synthetic.png', mediaKind: 'image', mimeType: 'image/png', size: bytes.length, source: 'user_upload', status: 'ready', storageMode: 'encrypted',
  image: { width: 1, height: 1, normalizedByteLength: bytes.length }, budget: { kind: 'image', imageCount: 1 }, ...extra });
const imagePreview = refs => preview(refs[0], { attachments: refs,
  budget: { estimatedInputTokens: 8200, textApprox: 8, contextLimit: 32000, maxOutputTokens: 2000,
    imageCount: refs.length, imageEncodedBytes: bytes.length * refs.length, imageContextReserve: refs.length * 8192 },
  target: { providerName: 'Offline provider', model: 'offline-image-model', protocol: 'openai-responses', origin: 'https://offline.invalid', assistantName: 'Fixture assistant', vision: { state: 'supported', source: 'declared' } } });
const imagePort = async payload => ({ attachmentId: payload.attachmentId, mimeType: 'image/png', width: 1, height: 1, bytes: new Uint8Array(bytes) });
async function loadImage(h) {
  await until(() => h.context.attachmentSendPreview.current?.imageElement?.src, 'image must receive real preview URL');
  const current = h.context.attachmentSendPreview.current;
  current.imageElement.onload();
  return current;
}

test('canonical image refs persist only exact bounded metadata and old dataUrl stays unsupported', () => {
  const ref = imageRef(), unsafe = { ...ref, dataUrl: 'data:image/png;base64,DO_NOT_KEEP', path: 'C:\\secret', bytes: new Uint8Array(bytes), previewId: 'ticket' };
  assert.deepEqual(helper.safeRef(unsafe), ref);
  assert.equal(helper.safeRef(imageRef('c', { source: 'at_project_ref' })).status, 'ready');
  const projectState = fixtureState(); chat.updateDraft(projectState, 'first', { attachmentRefs: [imageRef('c', { source: 'at_project_ref' })] });
  assert.equal(projectState.draftsBySession.first.attachmentRefs[0].status, 'ready');
  const state = fixtureState(); chat.updateDraft(state, 'first', { attachmentRefs: [unsafe] });
  assert.deepEqual(state.draftsBySession.first.attachmentRefs[0], ref);
  const projected = schema.projectToStorageJson({ role: 'user', content: '', parts: [unsafe] });
  assert.equal(projected.parts[0].mediaKind, 'image'); assert.equal(projected.parts[0].refVersion, 2);
  assert.doesNotMatch(JSON.stringify(projected), /DO_NOT_KEEP|C:|ticket|dataUrl|"bytes"/);
  assert.match(schema.attachmentMetadataText(ref), /图片引用，未在本次发送/);
  assert.equal(schema.normalizeAttachmentRef({ name: 'legacy.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,old' }).status, 'unsupported');
  const cold = chat.migrateState({ ...state, draftsBySession: { ...state.draftsBySession, first: { ...state.draftsBySession.first, attachmentRefs: [imageRef('a', { storageMode: 'memory' })] } } });
  assert.equal(cold.ok, true); assert.equal(cold.state.draftsBySession.first.attachmentRefs[0].status, 'expired');
  assert.equal(helper.pendingRef(ref, true).unavailableAfterRestart, true);
});

test('real pure image send displays exactly one bounded Blob URL, discloses privacy, and consumes only on run-start', async t => {
  const ref = imageRef(), h = harness(t, { ports: { prepareSend: async () => imagePreview([ref]), previewImage: imagePort } });
  h.context.boot(); await choose(h, ref);
  h.node('chat-input').value = ''; await h.node('chat-input').dispatchEvent({ type: 'input' });
  const pending = h.context.sendMessage();
  const current = await loadImage(h);
  assert.equal(h.callsOf('previewPage').length, 0); assert.equal(h.imageUrls.length, 1);
  assert.equal(current.imageElement.src, h.imageUrls[0].value);
  assert.deepEqual(new Uint8Array(await h.imageUrls[0].blob.arrayBuffer()), new Uint8Array(bytes));
  assert.match(h.node('attachment-preview-target').textContent, /offline-image-model.*https:\/\/offline.invalid.*声明.*不代表已验证/);
  assert.match(h.node('attachment-preview-storage').textContent, /元数据清理不等于视觉脱敏/);
  assert.match(h.node('attachment-preview-budget').textContent, /文本粗估 8.*8192.*不是实际使用量或计费/);
  assert.equal(h.node('attachment-preview-confirm').disabled, false);
  await h.node('attachment-preview-confirm').click(); await pending;
  assert.deepEqual(h.revokedUrls, [h.imageUrls[0].value]);
  assert.equal(h.context.pendingAttaches.length, 1, 'invoke acceptance alone cannot clear draft');
  const sent = h.callsOf('sendChat')[0].payload;
  assert.equal(sent.messages.at(-1).content, ''); assert.equal(sent.messages.at(-1).parts[1].mediaKind, 'image');
  assert.equal(h.writes.some(value => /blob:|preview_fixture|"bytes"/.test(value)), false);
  h.context.createAssistantRunPlaceholder = () => ({ el: { dataset: {} } });
  const entry = h.context.pendingChatRequests.get(sent.clientRequestId);
  h.context.handleChatEvent({ type: 'run-start', runId: entry.runId, sessionId: 'first', clientRequestId: sent.clientRequestId });
  assert.equal(h.context.pendingAttaches.length, 0); assert.equal(h.context.chatState.draftsBySession.first.attachmentRefs.length, 0);
});

for (const change of ['session', 'target', 'draft', 'delete', 'cancel']) test(`image preview ${change} revokes the shown URL and cannot dispatch`, async t => {
  const ref = imageRef(), h = harness(t, { ports: { prepareSend: async () => imagePreview([ref]), previewImage: imagePort } });
  h.context.boot(); await choose(h, ref); const pending = h.context.sendMessage(); await loadImage(h);
  if (change === 'session') h.context.switchSession('second');
  if (change === 'target') { h.managerState.revision++; h.modelChanged(); }
  if (change === 'draft') { h.node('chat-input').value = 'new draft'; await h.node('chat-input').dispatchEvent({ type: 'input' }); }
  if (change === 'delete') await h.context.removeDraftAttachment(h.active(), ref.attachmentId);
  if (change === 'cancel') await h.node('attachment-preview-cancel').click();
  await pending; assert.equal(h.callsOf('sendChat').length, 0); assert.deepEqual(h.revokedUrls, h.imageUrls.map(item => item.value));
});

test('ordered chips update drafts and each image must actually load; switching image revokes previous URL', async t => {
  const first = imageRef('a'), second = imageRef('b');
  const h = harness(t, { ports: { prepareSend: async payload => imagePreview(payload.attachmentIds.map(id => id === first.attachmentId ? first : second)), previewImage: imagePort } });
  h.context.boot(); await choose(h, first); await choose(h, second);
  h.context.reorderDraftAttachment(h.active(), second.attachmentId, -1);
  assert.deepEqual(plain(h.context.currentAttachmentRefs()).map(ref => ref.attachmentId), [second.attachmentId, first.attachmentId]);
  const pending = h.context.sendMessage(); await loadImage(h);
  assert.equal(h.node('attachment-preview-confirm').disabled, true, 'unviewed image blocks confirmation');
  h.node('attachment-preview-file').value = first.attachmentId;
  await h.node('attachment-preview-file').dispatchEvent({ type: 'change' }); await loadImage(h);
  assert.deepEqual(h.revokedUrls, [h.imageUrls[0].value]);
  assert.equal(h.node('attachment-preview-confirm').disabled, false);
  await h.node('attachment-preview-confirm').click(); await pending;
  assert.deepEqual(h.callsOf('sendChat')[0].payload.attachmentIds, [second.attachmentId, first.attachmentId]);
  assert.equal(h.revokedUrls.length, 2);
});

test('stale asynchronous image bytes never create a URL and invalid image data cannot enable send', async t => {
  let complete; const delayed = new Promise(resolve => { complete = resolve; });
  const ref = imageRef(), h = harness(t, { ports: { prepareSend: async () => imagePreview([ref]), previewImage: () => delayed } });
  h.context.boot(); await choose(h, ref); const pending = h.context.sendMessage();
  await until(() => h.callsOf('previewImage').length, 'preview image requested');
  await h.node('attachment-preview-cancel').click(); await pending;
  complete(await imagePort({ attachmentId: ref.attachmentId })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.imageUrls.length, 0); assert.equal(h.callsOf('sendChat').length, 0);
  assert.throws(() => helper.imagePreviewPayload({ ...ref, width: 1, height: 1, bytes: new Uint8Array([1]) }, ref), /无效/);
});

test('mixed selection keeps text prefix and ordered images when explicitly re-prepared', async t => {
  const { ref: textRef } = require('./e5-attachments-renderer.test');
  const text = textRef('ref_fixture', { budget: { extractedChars: 40, selectedChars: 24, selectedBytes: 30 } }), image = imageRef('b'); let prepares = 0;
  const h = harness(t, { ports: { prepareSend: async () => ({ ...imagePreview([text, image]), previewId: `preview_mixed_${++prepares}` }), previewImage: imagePort } });
  h.context.boot(); await choose(h, text); await choose(h, image);
  const pending = h.context.sendMessage();
  await until(() => h.context.attachmentSendPreview.current?.pageLoaded, 'text page loaded');
  const current = h.context.attachmentSendPreview.current;
  current.inputs[0].input.value = '2'; await current.inputs[0].input.dispatchEvent({ type: 'input' });
  await h.node('attachment-preview-reprepare').click();
  await until(() => h.callsOf('prepareSend').length === 2 && h.context.attachmentSendPreview.current?.pageLoaded, 'new preview loaded');
  assert.deepEqual(h.callsOf('prepareSend')[1].payload.attachmentSelections, [
    { attachmentId: text.attachmentId, prefixCodePoints: 2 }, { attachmentId: image.attachmentId, kind: 'image' }]);
  assert.equal(h.callsOf('sendChat').length, 0);
  h.node('attachment-preview-file').value = image.attachmentId;
  await h.node('attachment-preview-file').dispatchEvent({ type: 'change' }); await loadImage(h);
  await h.node('attachment-preview-confirm').click(); await pending;
  assert.deepEqual(h.callsOf('sendChat')[0].payload.attachmentSelections, h.callsOf('prepareSend')[1].payload.attachmentSelections);
});

test('preload image preview is a ticket-scoped port, kinds and image selections cannot smuggle body/path fields', async () => {
  const calls = []; let api;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8'), { require: () => ({ contextBridge: { exposeInMainWorld(_key, value) { api = value; } },
    ipcRenderer: { invoke(channel, payload) { calls.push({ channel, payload: plain(payload) }); return Promise.resolve({}); } } }) });
  const envelope = { sessionId: 'first', attachmentSessionBindingId: 'binding', clientRequestId: 'request' };
  await api.attachments.chooseExternal({ ...envelope, kind: 'image', bytes: bytes, path: 'forged' });
  assert.deepEqual(calls.at(-1).payload, { ...envelope, kind: 'image' });
  await api.attachments.previewImage({ ...envelope, previewId: 'ticket', attachmentId: 'id', path: 'forged', maxBytes: Infinity });
  assert.deepEqual(calls.at(-1), { channel: 'attachments:previewImage', payload: { ...envelope, previewId: 'ticket', attachmentId: 'id' } });
  await api.attachments.prepareSend({ ...envelope, attachmentSelections: [{ attachmentId: 'id', kind: 'image', prefixCodePoints: 999, bytes }] });
  assert.deepEqual(calls.at(-1).payload.attachmentSelections, [{ attachmentId: 'id', kind: 'image' }]);
  assert.deepEqual(helper.selections([{ attachmentId: 'id', kind: 'image', bytes }, { attachmentId: 'text', prefixCodePoints: 2 }]), [{ attachmentId: 'id', kind: 'image' }, { attachmentId: 'text', prefixCodePoints: 2 }]);
});
