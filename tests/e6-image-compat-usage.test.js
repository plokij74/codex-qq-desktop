'use strict';
// Synthetic physical attempts and temporary ledgers only; never live traffic.
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { invokeModelTurn } = require('../src/ai/model-router');
const { createModelChatFunction } = require('../src/ai/llm-client');
const { buildModelUsageEvent } = require('../src/ai/model-usage');
const { normalizeModelUsage, computeCost } = require('../src/ai/usage');
const { appendRecord, readRecords } = require('../src/ai/usage-store');
const { createTestImageHandle } = require('../src/ai/image-contract');
const { png } = require('./helpers/e6-image-fixture');
const { makeBinding, mockFetch, jsonResponse, streamResponse, sse, credential, chat } = require('./fixtures/e4-models/synthetic');
const protocols = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];
const imageBytes = png(), encodedBytes = 4 * Math.ceil(imageBytes.length / 3);
const messages = () => [{ role: 'user', content: [{ type: 'text', text: 'Inspect synthetic image.' }, { type: 'image', image: createTestImageHandle(Buffer.from(imageBytes)) }] }];
const bindingFor = (protocol, extra = {}) => makeBinding(protocol, { ...extra, capabilities: { vision: 'supported', ...extra.capabilities } });
function terminal(protocol, usage, content = 'answer') {
  if (protocol === protocols[0]) return chat(content, { usage });
  if (protocol === protocols[1]) return { status: 'completed', output: [{ id: 'message1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content, annotations: [] }] }], usage };
  return { type: 'message', role: 'assistant', content: [{ type: 'text', text: content }], stop_reason: 'end_turn', usage };
}
const rawUsage = (protocol, kind) => kind === 'missing' ? undefined : protocol === protocols[0]
  ? { ...(kind === 'partial' ? {} : { prompt_tokens: kind === 'zero' ? 0 : 100 }), completion_tokens: kind === 'zero' ? 0 : 7, prompt_tokens_details: { cached_tokens: 0, image_tokens: 999999 } }
  : { ...(kind === 'partial' ? {} : { input_tokens: kind === 'zero' ? 0 : 100 }), output_tokens: kind === 'zero' ? 0 : 7, image_tokens: 999999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const imageFields = { imageCount: 1, imageEncodedBytes: encodedBytes, imageContextReserve: 8192, imageInputTokens: null, imageUsageSource: 'unavailable' };
function assertImageUsage(usage) { for (const [key, value] of Object.entries(imageFields)) assert.equal(usage[key], value, key); }
for (const protocol of protocols) for (const kind of ['actual', 'zero', 'partial', 'missing']) test(`${protocol}: ${kind} image totals do not become reserve/base64 estimates`, async () => {
  const binding = bindingFor(protocol); const result = await invokeModelTurn({ binding, messages: messages(), fetchFn: mockFetch(jsonResponse(terminal(protocol, rawUsage(protocol, kind)))), resolveCredential: credential });
  const usage = result.usage; assertImageUsage(usage);
  assert.equal(usage.source, kind === 'actual' || kind === 'zero' ? 'actual' : 'unavailable');
  assert.equal(usage.inputTokens, kind === 'actual' ? 100 : kind === 'zero' ? 0 : null); assert.equal(usage.outputTokens, kind === 'missing' ? null : kind === 'zero' ? 0 : 7);
  assert.deepEqual(normalizeModelUsage(usage), usage);
  const event = buildModelUsageEvent({ binding, settings: { usagePricing: [{ modelProfileId: binding.modelProfileId, inputPerM: 1, outputPerM: 2 }] }, attempt: { ...result, status: 'completed' } });
  assertImageUsage(event); assert.equal(event.estimated, false); assert.equal(event.contextTokens, usage.inputTokens);
  assert.equal(event.cost, kind === 'actual' ? 0.000114 : kind === 'zero' ? 0 : null);
});
test('known input but missing output remains unavailable with retained counts and null cost', async () => {
  const binding = bindingFor(protocols[0]); const result = await invokeModelTurn({ binding, messages: messages(), fetchFn: mockFetch(jsonResponse(terminal(protocols[0], { prompt_tokens: 23 }))), resolveCredential: credential });
  assert.equal(result.usage.inputTokens, 23); assert.equal(result.usage.outputTokens, null); assert.equal(result.usage.source, 'unavailable');
  assert.equal(computeCost(result.usage, { inputPerM: 1, outputPerM: 1 }), null);
});
for (const protocol of protocols) test(`${protocol}: missing image usage stays unavailable while legacy text stays estimated`, async () => {
  const binding = bindingFor(protocol), fetchFn = mockFetch(jsonResponse(terminal(protocol)), jsonResponse(terminal(protocol)));
  const first = await invokeModelTurn({ binding, messages: messages(), fetchFn, resolveCredential: credential });
  const second = await invokeModelTurn({ binding, messages: [{ role: 'user', content: 'legacy text' }], fetchFn, resolveCredential: credential });
  assert.equal(first.usage.source, 'unavailable'); assert.equal(second.usage.source, 'estimated'); assert.equal('imageCount' in second.usage, false);
});
test('Responses bound wrapper retains image authority over explicit same-run continuation and records each attempt once', async () => {
  const binding = bindingFor(protocols[1]); const fetchFn = mockFetch(jsonResponse(terminal(protocols[1], rawUsage(protocols[1], 'actual'))), jsonResponse(terminal(protocols[1]))); const events = [];
  const fn = createModelChatFunction({ binding, fetchFn, resolveCredential: credential, onUsage: e => events.push(e) }); const input = messages();
  const first = await fn({ messages: input }); await fn({ messages: [...input, { role: 'assistant', content: first.content }, { role: 'user', content: 'Follow up' }] });
  assert.equal(events.length, 2); assert.notEqual(events[0].attemptId, events[1].attemptId); for (const event of events) assertImageUsage(event.usage);
  assert.equal(events[1].usage.source, 'unavailable'); assert.deepEqual(fetchFn.calls[0].body.input[0], fetchFn.calls[1].body.input[0]); assert.equal('providerState' in first, false);
});
for (const scenario of ['HTTP error', 'cancelled', 'partial stream']) test(`${scenario}: one unavailable image attempt; no retry or output estimation`, async () => {
  const events = []; let fetches = 0; const abort = new AbortController();
  const streaming = scenario === 'partial stream';
  const fetchFn = async () => {
    fetches++;
    if (scenario === 'HTTP error') return jsonResponse({ error: { message: 'private bytes must not be copied' } }, 429);
    if (scenario === 'cancelled') { abort.abort(); throw new Error('cancel'); }
    return streamResponse(sse([{ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }]));
  };
  const fn = createModelChatFunction({ binding: bindingFor(protocols[0], { compatibility: { streamMode: streaming ? 'on' : 'off' } }), fetchFn, resolveCredential: credential, signal: abort.signal, onUsage: e => events.push(e) });
  await assert.rejects(fn({ messages: messages() })); assert.equal(fetches, 1); assert.equal(events.length, 1); assertImageUsage(events[0].usage);
  assert.equal(events[0].status, scenario === 'cancelled' ? 'cancelled' : 'failed'); assert.equal(events[0].usage.source, 'unavailable'); assert.equal(events[0].usage.inputTokens, null); assert.equal(events[0].usage.outputTokens, null);
});
test('empty terminal retains provider usage; disabled event produces no usage record', async () => {
  const binding = bindingFor(protocols[0]); let failed;
  await assert.rejects(invokeModelTurn({ binding, messages: messages(), fetchFn: mockFetch(jsonResponse(terminal(protocols[0], rawUsage(protocols[0], 'actual'), ''))), resolveCredential: credential }), e => { failed = e; return e.code === 'MODEL_EMPTY_RESPONSE'; });
  assert.equal(failed.usage.source, 'actual'); assertImageUsage(failed.usage);
  assert.equal(buildModelUsageEvent({ binding, settings: { usageEnabled: false }, attempt: { ...failed, status: 'failed' } }), null);
});
test('image partial usage and attachment summaries survive public ledger round trip and dedupe', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'e6-image-usage-')); const file = path.join(folder, 'usage.jsonl');
  try {
    const binding = bindingFor(protocols[0]);
    const event = buildModelUsageEvent({ binding, attachmentSummary: { count: 1, rawBytes: imageBytes.length, selectedBytes: 0, selectedChars: 0, truncatedCount: 0, ...imageFields, privatePath: 'C:\\private.png' }, attempt: { attemptId: 'image-partial', status: 'completed', usage: { inputTokens: null, outputTokens: 7, cachedInputTokens: null, cacheCreationInputTokens: null, source: 'unavailable', ...imageFields } } });
    assert.equal(appendRecord(file, { ts: 1, ...event, sourceBytes: imageBytes.toString('base64'), providerState: { secret: true } }), true);
    assert.equal(appendRecord(file, { ts: 2, ...event }), false);
    const rows = readRecords(file); assert.equal(rows.records.length, 1); const row = rows.records[0];
    assertImageUsage(row); assert.equal(row.in, null); assert.equal(row.out, 7); assert.equal(row.cost, null); assert.equal(row.source, 'unavailable');
    assert.equal(row.attachmentSummary.imageEncodedBytes, encodedBytes); assert.equal(row.attachmentSummary.imageCount, 1);
    assert.equal(JSON.stringify(row).includes('private.png'), false); assert.equal(JSON.stringify(row).includes(imageBytes.toString('base64')), false); assert.equal('providerState' in row, false);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
