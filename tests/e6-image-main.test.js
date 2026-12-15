'use strict';
// Real main IPC + real memory-only attachment store/preview/router. Only source
// capture and image decoding are injected; no native/DPAPI/network claim.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { loadMainFixture, syntheticRegistry } = require('./helpers/e4-main-fixture');
const { png } = require('./helpers/e6-image-fixture');
const { createAttachmentIpcHandlers } = require('../src/ai/attachment-ipc');
const { validateModelRegistry } = require('../src/ai/model-profiles');
const { validateNormalizedPng } = require('../src/ai/image-contract');
const { attachmentError, checkAbort } = require('../src/ai/attachment-contract');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const runEvents = f => f.events.filter(record => record.channel === 'chat:event').map(record => record.event);
function fixture(t, { vision = 'supported', agent = false, settings = {}, contextWindow } = {}) {
  const sources = new Map([['C:\\synthetic-external\\first.png', png()], ['C:\\synthetic-external\\second.png', png(3, 2)]]);
  const counters = { reads: 0, decodes: 0 }; const grants = new WeakMap();
  const registry = syntheticRegistry();
  registry.providers[0].auth = { kind: 'bearer', secretRef: 'sec_e6_fixture', credentialOrigin: 'https://e4.example.invalid', credentialRevision: 1 };
  registry.models[0].capabilities.vision = { state: vision, source: vision === 'unknown' ? 'unknown' : 'declared' };
  registry.models[0].capabilities.nativeTools = { state: 'supported', source: 'declared' };
  if (contextWindow !== undefined) registry.models[0].capabilities.contextWindow = { tokens: contextWindow, source: 'declared' };
  const f = loadMainFixture(t, { registry: validateModelRegistry(registry), settings: { agentEnabled: agent, ...settings }, modules: {
    './ai/attachment-reader': { createAttachmentReader: () => ({
      createExternalGrant(path) { if (!sources.has(path)) throw attachmentError('ATTACHMENT_READ_DENIED'); const grant = {}; grants.set(grant, path); return grant; },
      async capture(grant, { signal, work } = {}) {
        checkAbort(signal); const path = grants.get(grant); if (!path) throw attachmentError(); counters.reads++;
        const original = sources.get(path); const hold = work.reserve(original.length); const bytes = Buffer.from(original);
        return { bytes, name: path.split('\\').at(-1), rawDigest: hash(bytes), identity: '1:2', sourceKind: 'user_upload', release() { bytes.fill(0); hold.release(); } };
      },
    }) },
    './ai/attachment-ipc': { createAttachmentIpcHandlers: options => createAttachmentIpcHandlers({ ...options,
      decodeImage: async (source, { signal, work } = {}) => {
        checkAbort(signal); counters.decodes++; const metadata = validateNormalizedPng(source);
        const hold = work.reserve(source.length), bytes = Buffer.from(source);
        return { ...metadata, sourceMimeType: 'image/png', bytes, release() { bytes.fill(0); hold.release(); } };
      },
    }) },
  } });
  f.secrets.set('sec_e6_fixture', 'synthetic-not-real-credential');
  f.electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [...sources.keys()] });
  return { ...f, sources, counters };
}
async function selection(f, { pure = false, count = 2, assistantId = 'assistant_general' } = {}) {
  const sessionId = 'e6-main-session', clientRequestId = 'e6-main-request';
  const registered = await f.invoke('attachments:registerSession', { sessionId, clientRequestId: 'register' });
  assert.ok(registered.attachmentSessionBindingId, JSON.stringify(registered));
  const envelope = { sessionId, clientRequestId, attachmentSessionBindingId: registered.attachmentSessionBindingId };
  const imported = await f.invoke('attachments:chooseExternal', { ...envelope, kind: 'image' });
  assert.ok(imported.refs?.length, JSON.stringify(imported)); assert.equal(imported.storageMode, 'memory');
  const refs = imported.refs.slice(0, count);
  const parts = pure ? refs.map(ref => ({ type: 'attachment_ref', ...ref }))
    : [{ type: 'text', text: 'before' }, { type: 'attachment_ref', ...refs[0] }, { type: 'text', text: 'between' },
      ...(refs[1] ? [{ type: 'attachment_ref', ...refs[1] }] : []), { type: 'text', text: 'after' }];
  const content = pure ? '' : 'before\nbetween\nafter';
  const payload = { ...envelope, assistantId, draftRevision: 1, messages: [{ role: 'user', content, parts }], attachmentIds: refs.map(ref => ref.attachmentId), attachmentSelections: refs.map(ref => ({ attachmentId: ref.attachmentId, kind: 'image' })) };
  return { envelope, refs, payload };
}
async function preview(f, selected) {
  const prepared = await f.invoke('attachments:prepareSend', selected.payload);
  assert.ok(prepared.previewId, JSON.stringify(prepared));
  for (let index = 0; index < selected.refs.length; index++) {
    const ref = selected.refs[index]; const displayed = await f.invoke('attachments:previewImage', { ...selected.envelope, previewId: prepared.previewId, attachmentId: ref.attachmentId });
    assert.equal(displayed.mimeType, 'image/png'); assert.deepEqual(Buffer.from(displayed.bytes), [...f.sources.values()][index]);
  }
  selected.previewBudget = prepared.budget;
  return { ...selected.payload, attachmentPreviewId: prepared.previewId };
}
function noAdmission(f) {
  assert.equal(f.credentialReads.length, 0); assert.equal(f.requests.length, 0);
  assert.equal(runEvents(f).length, 0); assert.equal(f.inspect('foregroundModels.current'), null);
}
for (const pure of [false, true]) test(`real main ${pure ? 'pure image' : 'interleaved images'} import/preview/consume sends exact native PNG and safe usage`, async t => {
  const f = fixture(t); const selected = await selection(f, { pure }); const send = await preview(f, selected);
  noAdmission(f); const accepted = await f.accept('chat:send', send); assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  const result = await f.settle(accepted); assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.content, 'Synthetic model answer');
  const previewBudget = selected.previewBudget;
  assert.ok(previewBudget.imageCount >= 1); assert.ok(previewBudget.imageContextReserve >= 8192);
  assert.equal(previewBudget.imageEncodedBytes, [...f.sources.values()].slice(0, selected.refs.length).reduce((sum, bytes) => sum + 4 * Math.ceil(bytes.length / 3), 0));
  assert.equal(previewBudget.requestBytes, Buffer.byteLength(f.requests[0].request.body));
  assert.ok(previewBudget.estimatedInputTokens + previewBudget.maxOutputTokens <= previewBudget.contextLimit);
  assert.equal(f.requests.length, 1); assert.ok(f.credentialReads.length > 0); assert.equal(f.counters.reads, 2); assert.equal(f.counters.decodes, 2);
  const content = f.requests[0].body.messages.find(message => message.role === 'user').content;
  assert.deepEqual(content.map(part => part.type), pure ? ['image_url', 'image_url'] : ['text', 'image_url', 'text', 'image_url', 'text']);
  assert.deepEqual(content.filter(part => part.type === 'image_url').map(part => part.image_url), [...f.sources.values()].map(bytes => ({ url: 'data:image/png;base64,' + bytes.toString('base64'), detail: 'auto' })));
  if (!pure) assert.deepEqual(content.filter(part => part.type === 'text').map(part => part.text), ['before', 'between', 'after']);
  const events = runEvents(f); assert.equal(events.filter(event => event.type === 'run-start').length, 1); assert.equal(events.filter(event => event.type === 'done').length, 1);
  const usage = events.find(event => event.type === 'usage'); assert.equal(usage.imageCount, 2); assert.equal(usage.imageContextReserve, 16384); assert.equal(usage.inputTokens, 12); assert.equal(usage.source, 'actual'); assert.equal(usage.imageInputTokens, null);
  const serialized = JSON.stringify(events); for (const bytes of f.sources.values()) assert.equal(serialized.includes(bytes.toString('base64')), false);
  assert.equal(serialized.includes('synthetic-external'), false); assert.equal(serialized.includes('attachmentPreviewId'), false);
  assert.equal(f.inspect('foregroundModels.current'), null); assert.equal(f.inspect('attachmentBudget.snapshot().activeWork'), 0);
});
for (const vision of ['unknown', 'unsupported']) test(`real main ${vision} vision rejects preview and direct send before credentials or run-start`, async t => {
  const f = fixture(t, { vision }); const selected = await selection(f, { pure: true, count: 1 });
  const prepared = await f.invoke('attachments:prepareSend', selected.payload);
  assert.equal(prepared.ok, false); assert.equal(prepared.code, `MODEL_CAPABILITY_${vision.toUpperCase()}`); noAdmission(f);
  const sent = await f.invoke('chat:send', selected.payload);
  assert.equal(sent.ok, false); assert.equal(sent.code, 'ATTACHMENT_PREVIEW_REQUIRED'); noAdmission(f);
});
for (const mutate of ['reordered parts', 'mismatched content', 'stale draft', 'forged ticket', 'forged image handle', 'wrong owner']) test(`real main ${mutate} cannot reuse image consent`, async t => {
  const f = fixture(t); const selected = await selection(f); const send = await preview(f, selected); const changed = structuredClone(send); let owner = f.sender;
  if (mutate === 'reordered parts') [changed.messages[0].parts[1], changed.messages[0].parts[3]] = [changed.messages[0].parts[3], changed.messages[0].parts[1]];
  if (mutate === 'mismatched content') changed.messages[0].content = 'not the prepared text';
  if (mutate === 'stale draft') changed.draftRevision++;
  if (mutate === 'forged ticket') changed.attachmentPreviewId = 'apv_' + '0'.repeat(32);
  if (mutate === 'forged image handle') changed.messages[0].parts[1] = { type: 'image', image: { bytes: 'data:image/png;base64,AAAA' } };
  if (mutate === 'wrong owner') owner = f.otherSender;
  const result = await f.invoke('chat:send', changed, owner);
  assert.equal(result.ok, false, JSON.stringify(result)); assert.match(result.code, /^(ATTACHMENT_|MODEL_INPUT_INVALID)/); noAdmission(f);
  assert.equal(f.counters.reads, 2); assert.equal(f.counters.decodes, 2);
});
test('real main native Agent keeps accepted user image arrays through its working messages', async t => {
  const f = fixture(t, { agent: true }); const selected = await selection(f, { pure: true, count: 1, assistantId: 'assistant_codex' }); const send = await preview(f, selected);
  const accepted = await f.accept('chat:send', send); const result = await f.settle(accepted);
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.mode, 'agent'); assert.equal(f.requests.length, 1);
  const content = f.requests[0].body.messages.find(message => message.role === 'user').content;
  assert.ok(Array.isArray(content)); assert.equal(content[0].type, 'image_url'); assert.equal(content[0].image_url.url, 'data:image/png;base64,' + png().toString('base64'));
  assert.equal(selected.previewBudget.requestBytes, Buffer.byteLength(f.requests[0].request.body));

  // Use the real first-turn host schema: without tools this exact message fits;
  // adding the known native schemas alone crosses the declared context limit.
  const { tools, tool_choice, ...withoutTools } = f.requests[0].body;
  assert.ok(tools.length > 0);
  const imageString = content[0].image_url.url;
  const contextWindow = Math.ceil((JSON.stringify(withoutTools).length - imageString.length) / 4) + 8192 + selected.previewBudget.maxOutputTokens;
  assert.ok(selected.previewBudget.estimatedInputTokens + selected.previewBudget.maxOutputTokens > contextWindow);
  const limited = fixture(t, { agent: true, contextWindow });
  const limitedSelection = await selection(limited, { pure: true, count: 1, assistantId: 'assistant_codex' });
  const rejected = await limited.invoke('attachments:prepareSend', limitedSelection.payload);
  assert.equal(rejected.ok, false); assert.equal(rejected.code, 'MODEL_CONTEXT_LIMIT'); noAdmission(limited);
});
test('real main known context limit rejects image preflight before credentials and run-start', async t => {
  const f = fixture(t, { settings: { compactMaxApproxTokens: 8192 } });
  const selected = await selection(f, { pure: true, count: 1 });
  const prepared = await f.invoke('attachments:prepareSend', selected.payload);
  assert.equal(prepared.ok, false); assert.equal(prepared.code, 'MODEL_CONTEXT_LIMIT'); noAdmission(f);
});
