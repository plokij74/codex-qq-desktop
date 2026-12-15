'use strict';
// Offline native-wire fixtures; no endpoint, credential vault or installed decoder.
const test = require('node:test');
const assert = require('node:assert/strict');
const { invokeModelTurn, preflightModelRequest, measureModelRequest, createModelOperationBudget } = require('../src/ai/model-router');
const { measureModelJson } = require('../src/ai/model-operation-budget');
const { encodeUserContent, imageWireReplacer } = require('../src/ai/model-adapters/common');
const { createTestImageHandle } = require('../src/ai/image-contract');
const { png, chunk } = require('./helpers/e6-image-fixture');
const { makeBinding, jsonResponse, streamResponse, sse, mockFetch, tools, credential, chat } = require('./fixtures/e4-models/synthetic');
const protocols = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];
const image = (bytes = png(), validate) => createTestImageHandle(bytes, undefined, validate);
const bindingFor = (protocol, options = {}) => makeBinding(protocol, { ...options, capabilities: { vision: 'supported', ...options.capabilities } });
const user = (content) => [{ role: 'user', content }];
const parts = (handle) => [{ type: 'image', image: handle }];
const budget = (contextLimit = 32000, extra = {}) => createModelOperationBudget({ contextLimit, check() {}, ...extra });
const textItem = { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'answer', annotations: [] }] };
function terminal(protocol) {
  if (protocol === protocols[0]) return chat('answer');
  if (protocol === protocols[1]) return { status: 'completed', output: [textItem], usage: { input_tokens: 9, output_tokens: 3 } };
  return { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 3 } };
}
function response(protocol, stream) {
  const raw = terminal(protocol); if (!stream) return jsonResponse(raw);
  if (protocol === protocols[0]) return streamResponse(sse([{ choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: raw.usage }, '[DONE]']));
  if (protocol === protocols[1]) return streamResponse(sse([{ type: 'response.completed', response: raw }]));
  return streamResponse(sse([{ type: 'message_start', message: { role: 'assistant', content: [], usage: { input_tokens: 9 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'answer' } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }, { type: 'message_stop' }]));
}
function nativeParts(body, protocol) { return (protocol === protocols[1] ? body.input : body.messages).find(m => m.role === 'user').content; }
function expectedParts(protocol, content, bytesByHandle) {
  return content.map(part => {
    if (part.type === 'text') return { type: protocol === protocols[1] ? 'input_text' : 'text', text: part.text };
    const b64 = bytesByHandle.get(part.image).toString('base64');
    if (protocol === protocols[2]) return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } };
    if (protocol === protocols[1]) return { type: 'input_image', image_url: 'data:image/png;base64,' + b64, detail: 'auto' };
    return { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64, detail: 'auto' } };
  });
}
for (const protocol of protocols) for (const stream of [false, true]) test(`${protocol} ${stream ? 'stream' : 'JSON'}: final fetch preserves native image/text order and budgets`, async () => {
  const firstBytes = png(), secondBytes = png(3, 2), first = image(firstBytes), second = image(secondBytes);
  const content = [{ type: 'text', text: 'before 中' }, ...parts(first), { type: 'text', text: 'between' }, ...parts(second), { type: 'text', text: 'after' }];
  const fetchFn = mockFetch(response(protocol, stream)); const checks = [], reservations = []; let released = 0;
  const binding = bindingFor(protocol, { compatibility: { streamMode: stream ? 'on' : 'off' } });
  const result = await invokeModelTurn({ binding, messages: user(content), tools, fetchFn, resolveCredential: credential, operationBudget: budget(32000, { check: info => checks.push(info), reserveWire: info => { reservations.push(info); return () => { released++; }; } }) });
  assert.equal(result.content, 'answer'); assert.equal(fetchFn.calls.length, 1); const call = fetchFn.calls[0];
  assert.deepEqual(nativeParts(call.body, protocol), expectedParts(protocol, content, new Map([[first, firstBytes], [second, secondBytes]])));
  assert.equal(call.body.stream, stream); if (protocol === protocols[1]) { assert.equal(call.body.store, false); assert.equal('previous_response_id' in call.body, false); }
  const info = checks.at(-1), encodedBytes = [firstBytes, secondBytes].reduce((sum, bytes) => sum + 4 * Math.ceil(bytes.length / 3), 0);
  const imageStrings = encodedBytes + (protocol === protocols[2] ? 0 : 2 * 'data:image/png;base64,'.length);
  assert.equal(info.requestBytes, Buffer.byteLength(call.options.body)); assert.equal(info.imageEncodedBytes, encodedBytes);
  assert.equal(info.approxInputTokens, Math.ceil((call.options.body.length - imageStrings) / 4) + 16384);
  assert.equal(info.imageContextReserve, 16384); assert.equal(info.imageCount, 2); assert.equal(released, 1);
  assert.equal(reservations[0].stringBytes, 2 * (call.options.body.length + encodedBytes + imageStrings));
  assert.equal(result.usage.inputTokens, 9); assert.equal(result.usage.imageInputTokens, null); assert.equal(result.usage.imageUsageSource, 'unavailable');
  assert.equal(JSON.stringify(info).includes(firstBytes.toString('base64')), false);
});
for (const protocol of protocols) test(`${protocol}: pure-image and legacy text remain separate native representations`, async () => {
  const binding = bindingFor(protocol), fetchFn = mockFetch(response(protocol, false), response(protocol, false));
  await invokeModelTurn({ binding, messages: user(parts(image())), fetchFn, resolveCredential: credential });
  assert.equal(nativeParts(fetchFn.calls[0].body, protocol).length, 1);
  const text = 'legacy string unchanged'; await invokeModelTurn({ binding, messages: user(text), fetchFn, resolveCredential: credential });
  assert.deepEqual(nativeParts(fetchFn.calls[1].body, protocol), protocol === protocols[2] ? [{ type: 'text', text }] : text);
});
test('vision unknown/unsupported rejects before credentials and all user-part spoofing fails closed', async () => {
  for (const state of ['unknown', 'unsupported']) {
    let credentials = 0; const fetchFn = mockFetch();
    await assert.rejects(invokeModelTurn({ binding: bindingFor(protocols[0], { capabilities: { vision: state } }), messages: user(parts(image())), fetchFn, resolveCredential: () => { credentials++; } }), e => e.publicCode === `MODEL_CAPABILITY_${state.toUpperCase()}` && !e.attemptId);
    assert.equal(credentials, 0); assert.equal(fetchFn.calls.length, 0);
  }
  const handle = image(); const binding = bindingFor(protocols[0]);
  for (const fake of [{}, { ...handle }, structuredClone(handle), 'data:image/png;base64,AAAA', { path: 'C:\\private.png' }]) assert.throws(() => preflightModelRequest({ binding, messages: user(parts(fake)) }), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  for (const role of ['system', 'assistant', 'tool']) assert.throws(() => preflightModelRequest({ binding, messages: [{ role, content: parts(handle) }] }), { code: 'MODEL_INPUT_INVALID' });
  assert.throws(() => preflightModelRequest({ binding, messages: user(Array.from({ length: 5 }, () => parts(handle)[0])) }), { code: 'ATTACHMENT_IMAGE_LIMIT' });
});
test('revocation during credentials or final async guard rechecks capability immediately before fetch', async () => {
  for (const stage of ['credential', 'dispatch']) {
    let revoked = false; const handle = image(png(), () => { if (revoked) throw Object.assign(new Error('PRIVATE PATH MUST NOT LEAK'), { code: 'ATTACHMENT_PREVIEW_STALE' }); });
    const fetchFn = mockFetch(); let releases = 0;
    const operationBudget = budget(32000, { check: info => { if (stage === 'dispatch' && info.stage === 'dispatch') revoked = true; }, reserveWire: () => () => { releases++; } });
    await assert.rejects(invokeModelTurn({ binding: bindingFor(protocols[0]), messages: user(parts(handle)), fetchFn, operationBudget, resolveCredential: async () => { if (stage === 'credential') revoked = true; return credential(); } }), e => e.code === 'ATTACHMENT_PREVIEW_STALE' && !e.attemptId && !e.message.includes('PRIVATE'));
    assert.equal(fetchFn.calls.length, 0); assert.equal(releases, 1);
  }
});
test('Responses tool continuation retains exact handle identity and reconstructs images without cloned authority', async () => {
  let revoked = false; const handle = image(png(), () => { if (revoked) throw Object.assign(new Error('revoked'), { code: 'ATTACHMENT_PREVIEW_STALE' }); });
  const binding = bindingFor(protocols[1]); const messages = user(parts(handle));
  const output = [{ type: 'function_call', id: 'item1', call_id: 'call1', name: 'synthetic_echo', arguments: '{"text":"ok"}', status: 'completed' }];
  const fetchFn = mockFetch(jsonResponse({ status: 'completed', output }), response(protocols[1], false));
  const first = await invokeModelTurn({ binding, messages, tools, fetchFn, resolveCredential: credential });
  const continuation = [...messages, { role: 'assistant', content: first.content, toolCalls: first.toolCalls }, { role: 'tool', toolCallId: 'call1', content: 'ok' }];
  const second = await invokeModelTurn({ binding, messages: continuation, tools, fetchFn, resolveCredential: credential, providerState: first.providerState });
  assert.deepEqual(fetchFn.calls[0].body.input[0], fetchFn.calls[1].body.input[0]); assert.deepEqual(fetchFn.calls[1].body.input[1], output[0]);
  assert.equal(fetchFn.calls[1].body.input[2].call_id, 'call1'); assert.equal(fetchFn.calls[1].body.store, false); assert.equal('previous_response_id' in fetchFn.calls[1].body, false);
  assert.equal(second.usage.imageCount, 1); assert.equal(JSON.stringify(second.providerState), '{}');
  revoked = true;
  await assert.rejects(invokeModelTurn({ binding, messages: [...continuation, { role: 'assistant', content: second.content }, { role: 'user', content: 'again' }], tools, fetchFn, resolveCredential: credential, providerState: second.providerState }), { code: 'ATTACHMENT_PREVIEW_STALE' });
  assert.equal(fetchFn.calls.length, 2);
});
test('Responses explicit continuation refuses another valid handle with identical public shape', async () => {
  const binding = bindingFor(protocols[1]); const fetchFn = mockFetch(response(protocols[1], false)); const messages = user(parts(image()));
  const first = await invokeModelTurn({ binding, messages, fetchFn, resolveCredential: credential });
  await assert.rejects(invokeModelTurn({ binding, messages: [...user(parts(image())), { role: 'assistant', content: first.content }, { role: 'user', content: 'next' }], providerState: first.providerState, fetchFn, resolveCredential: credential }), { code: 'MODEL_STATE_INVALID' });
  assert.equal(fetchFn.calls.length, 1);
});
test('pre-copy accounting excludes only branded image scalars, never arbitrary image_url/data/schema strings', () => {
  const handle = image();
  const value = { content: encodeUserContent(parts(handle), protocols[0]), schema: { image_url: 'x'.repeat(4000), data: 'y'.repeat(4000) } };
  const encoded = JSON.stringify(value, imageWireReplacer), measured = measureModelJson(value);
  assert.equal(measured.requestBytes, Buffer.byteLength(encoded)); assert.equal(measured.jsonCodeUnits, encoded.length);
  assert.equal(measured.approxInputTokens, Math.ceil((encoded.length - measured.imageStringUnits) / 4) + 8192);
  assert.ok(measured.approxInputTokens > 10192);
  assert.doesNotThrow(() => measureModelJson(value, { maxRequestBytes: measured.requestBytes, contextLimit: measured.approxInputTokens + 1, maxOutputTokens: 1 }));
  assert.throws(() => measureModelJson(value, { maxRequestBytes: measured.requestBytes - 1 }), { code: 'MODEL_LIMIT_EXCEEDED' });
  assert.throws(() => measureModelJson(value, { contextLimit: measured.approxInputTokens, maxOutputTokens: 1 }), { code: 'MODEL_CONTEXT_LIMIT' });
});
test('unknown context uses 32000 including image reserve and output; large base64 is not text tokens', async () => {
  // Structurally CRC-valid normalized PNG fixture with bounded large IDAT. Decoder validation is owned by separate tests.
  const small = png(); const large = Buffer.concat([small.subarray(0, 33), chunk('IDAT', Buffer.alloc(900000)), small.subarray(small.length - 12)]);
  const binding = bindingFor(protocols[0], { contextWindow: null, request: { maxOutputTokens: 128 } }); const fetchFn = mockFetch(response(protocols[0], false));
  const result = await invokeModelTurn({ binding, messages: user(parts(image(large))), fetchFn, resolveCredential: credential });
  assert.equal(result.usage.inputTokens, 9); assert.equal(result.usage.imageContextReserve, 8192); assert.ok(fetchFn.calls[0].options.body.length > 1000000);
  assert.throws(() => preflightModelRequest({ binding, messages: user(Array.from({ length: 4 }, () => parts(image())[0])) }), { code: 'MODEL_CONTEXT_LIMIT' });
  assert.throws(() => preflightModelRequest({ binding, messages: user([...parts(image()), { type: 'text', text: 'x'.repeat(100000) }]) }), { code: 'MODEL_CONTEXT_LIMIT' });
});
for (const protocol of protocols) test(`${protocol}: final protocol overhead rejects before credentials and before base64 allocation`, async () => {
  const binding = bindingFor(protocol, { contextWindow: 96000 }); const handle = image(); const messages = user(parts(handle)); const fetchFn = mockFetch(response(protocol, false));
  await invokeModelTurn({ binding, messages, fetchFn, resolveCredential: credential });
  const finalBytes = Buffer.byteLength(fetchFn.calls[0].options.body); let credentials = 0;
  await assert.rejects(invokeModelTurn({ binding, messages, fetchFn: mockFetch(), resolveCredential: () => { credentials++; }, request: { maxRequestBytes: finalBytes - 1 } }), { code: 'MODEL_LIMIT_EXCEEDED' });
  assert.equal(credentials, 0);
});
for (const protocol of protocols) for (const stream of [false, true]) test(`${protocol} ${stream}: pre-admission metadata measurement equals complete native wire`, async () => {
  const bytes = png(), binding = bindingFor(protocol, { compatibility: { streamMode: stream ? 'on' : 'off' } });
  const prefix = [{ role: 'system', content: 'host "quote" 中' }, { role: 'system', content: 'second instruction' }];
  const metadata = { normalizedByteLength: bytes.length, width: 2, height: 2, mimeType: 'image/png' };
  const request = { maxOutputTokens: 128 };
  const sizingMessages = [...prefix, ...user([{ type: 'text', text: 'before' }, ...parts(metadata), { type: 'text', text: 'after' }])];
  const options = { binding, messages: sizingMessages, tools, request };
  const measured = measureModelRequest(options); const fetchFn = mockFetch(response(protocol, stream)); const checks = [];
  await invokeModelTurn({ ...options, messages: [...prefix, ...user([{ type: 'text', text: 'before' }, ...parts(image(bytes)), { type: 'text', text: 'after' }])], fetchFn, resolveCredential: credential, operationBudget: budget(32000, { check: info => checks.push(info) }) });
  const encoded = fetchFn.calls[0].options.body, final = checks.at(-1);
  assert.equal(measured.requestBytes, Buffer.byteLength(encoded)); assert.equal(measured.jsonCodeUnits, encoded.length);
  assert.equal(measured.approxInputTokens, final.approxInputTokens); assert.equal(measured.imageContextReserve, 8192); assert.equal(measured.maxOutputTokens, 128);
  assert.equal(Object.values(measured).every(value => typeof value === 'number'), true); assert.equal(Object.isFrozen(measured), true);
  assert.equal(measureModelRequest({ ...options, request: { ...request, maxRequestBytes: measured.requestBytes } }).requestBytes, measured.requestBytes);
  assert.throws(() => measureModelRequest({ ...options, request: { ...request, maxRequestBytes: measured.requestBytes - 1 } }), { code: 'MODEL_LIMIT_EXCEEDED' });
  assert.doesNotThrow(() => measureModelRequest({ ...options, contextLimit: measured.approxInputTokens + 128 }));
  assert.throws(() => measureModelRequest({ ...options, contextLimit: measured.approxInputTokens + 127 }), { code: 'MODEL_CONTEXT_LIMIT' });
  let credentials = 0; const deniedFetch = mockFetch();
  await assert.rejects(invokeModelTurn({ ...options, fetchFn: deniedFetch, resolveCredential: () => { credentials++; } }), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  assert.equal(credentials, 0); assert.equal(deniedFetch.calls.length, 0);
});
test('sizing metadata is not image authority, is not serializable wire, and checks vision and limits', () => {
  const { normalizeSizingMessages } = require('../src/ai/model-adapters/common');
  const { messages } = normalizeSizingMessages(user(parts({ normalizedByteLength: 81 })));
  const wire = encodeUserContent(messages[0].content, protocols[0], true);
  assert.throws(() => JSON.stringify(wire, imageWireReplacer), { code: 'MODEL_INPUT_INVALID' });
  assert.throws(() => encodeUserContent(messages[0].content, protocols[0]), { code: 'ATTACHMENT_REFERENCE_INVALID' });
  for (const vision of ['unknown', 'unsupported']) assert.throws(() => measureModelRequest({ binding: bindingFor(protocols[0], { capabilities: { vision } }), messages: user(parts({ normalizedByteLength: 81 })) }), e => e.publicCode === `MODEL_CAPABILITY_${vision.toUpperCase()}`);
  for (const normalizedByteLength of [0, -1, NaN, 0.1, 2 * 1024 * 1024 + 1]) assert.throws(() => measureModelRequest({ binding: bindingFor(protocols[0]), messages: user(parts({ normalizedByteLength })) }), { code: 'ATTACHMENT_IMAGE_LIMIT' });
  assert.throws(() => measureModelRequest({ binding: bindingFor(protocols[0]), messages: user(parts({ normalizedByteLength: 81 })), providerState: {} }), { code: 'MODEL_INPUT_INVALID' });
});
