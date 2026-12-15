'use strict';
// Actual production Electron/main/preload/UI/native/DPAPI; network is replaced only
// with fixed .invalid synthetic fixtures. Dialog decisions are scheduled, not proof
// of a human OS gesture. This script never establishes live vision capability.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow, dialog, session, safeStorage, ipcMain } = require('electron');
const { png } = require('../tests/helpers/e6-image-fixture');
const { validateNormalizedPng } = require('../src/ai/image-contract');
if (!app || !BrowserWindow) throw new Error('E6_REQUIRES_ACTUAL_ELECTRON');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-e6-electron-'));
const userData = path.join(temp, 'user-data');
for (const name of ['user-data', 'session-data', 'logs']) fs.mkdirSync(path.join(temp, name));
app.setPath('userData', userData); app.setPath('sessionData', path.join(temp, 'session-data')); app.setAppLogsPath(path.join(temp, 'logs'));
app.commandLine.appendSwitch('disable-background-networking'); app.commandLine.appendSwitch('disable-component-update');
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ mode: 'api', agentEnabled: false, memoryEnabled: false,
  memoryCandidateEnabled: false, skillsEnabled: false, hooksEnabled: false, mcpEnabled: false, mcpServers: [], subagentEnabled: false,
  webEnabled: false, autoCompact: false, terminalEnabled: false, verifyBeforeDone: false, codeIndexEnabled: false }));
const source = path.join(temp, 'synthetic-checker.png'), original = png(24, 16);
fs.writeFileSync(source, original);
const report = { status: 'running', temp, evidence: 'actual Electron/native/safeStorage; synthetic offline protocol responses',
  liveEndpointEvidence: false, dialogEvidence: 'scheduled synthetic decisions; not a human OS gesture', checks: {}, requests: [], attachmentIpc: [], screenshots: [] };
const resultPath = path.join(temp, 'result.json');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
let expectedPngHash;
const register = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => register(channel, async (event, payload) => {
  const result = await handler(event, payload);
  if (channel.startsWith('attachments:') || channel === 'chat:send') report.attachmentIpc.push({ channel, ok: result?.ok, code: result?.code });
  if (channel === 'attachments:previewImage' && result?.ok) {
    const bytes = Buffer.from(result.bytes); validateNormalizedPng(bytes, result);
    expectedPngHash = hash(bytes); report.checks.exactPreviewPng = { sha256: expectedPngHash, width: result.width, height: result.height, bytes: bytes.length };
  }
  return result;
});
const targets = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'].map((protocol, i) => ({
  protocol, tag: ['chat', 'responses', 'anthropic'][i], providerId: `provider_e6_smoke_${i}`, modelId: `model_e6_smoke_${i}`,
  model: `e6-fixture-${i}`, origin: `https://${['chat', 'responses', 'anthropic'][i]}.e6-smoke.invalid` }));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
dialog.showMessageBox = async (parent, options = parent) => {
  const response = options.buttons?.findIndex(label => !/取消|拒绝|不允许|否/.test(label) && /确认|允许|恢复|继续|读取|确定/.test(label));
  assert.ok(response >= 0, 'Only explicit attachment consent is scheduled'); return { response };
};
const response = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, options = {}) => {
  const address = String(input?.url || input), target = targets.find(item => address.startsWith(item.origin + '/'));
  assert.ok(target, 'No real network fallback permitted');
  const headers = new Headers(options.headers); assert.equal(headers.has('authorization'), false);
  assert.equal(headers.get('x-api-key'), target.tag === 'anthropic' ? 'E6_OFFLINE_SYNTHETIC_CREDENTIAL' : null);
  const body = JSON.parse(options.body);
  const message = (target.tag === 'responses' ? body.input : body.messages).find(item => item.role === 'user');
  assert.ok(Array.isArray(message.content));
  const image = message.content.find(part => ['image_url', 'input_image', 'image'].includes(part.type)); assert.ok(image);
  const data = target.tag === 'anthropic' ? image.source.data : (target.tag === 'chat' ? image.image_url.url : image.image_url).replace(/^data:image\/png;base64,/, '');
  const bytes = Buffer.from(data, 'base64'); validateNormalizedPng(bytes);
  assert.ok(expectedPngHash); assert.equal(hash(bytes), expectedPngHash, 'Wire must equal the actual confirmed PNG');
  assert.equal(JSON.stringify(body).includes('REPLACED_SOURCE_CANARY'), false);
  if (target.tag === 'responses') assert.equal(body.store, false);
  report.requests.push({ protocol: target.protocol, requestBytes: Buffer.byteLength(options.body), pngBytes: bytes.length, pngSha256: hash(bytes) });
  const text = `E6_OFFLINE_${target.tag}_OK`;
  if (target.tag === 'chat') return response({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 90, completion_tokens: 3 } });
  if (target.tag === 'responses') return response({ id: 'resp_e6_fixture', status: 'completed', output: [{ type: 'message', id: 'msg_e6_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], usage: { input_tokens: 90, output_tokens: 3 } });
  return response({ id: 'msg_e6_fixture', type: 'message', role: 'assistant', model: target.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 90, output_tokens: 3 } });
};
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true })));
require('../src/main.js');
let win;
const ui = (fn, value) => win.webContents.executeJavaScript(`(${fn.toString()})(${JSON.stringify(value)})`);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(label, predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(40); }
  throw new Error(`E6_SMOKE_TIMEOUT: ${label}`);
}
const guard = setTimeout(() => finish(new Error('E6_SMOKE_DEADLINE')), 120000);
function finish(error) {
  clearTimeout(guard); report.status = error ? 'failed' : 'passed'; if (error) report.error = error.stack;
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2)); console.log(`E6_ELECTRON_RESULT ${resultPath}`);
  if (error) console.error(error.stack); app.exit(error ? 1 : 0);
}
async function run() {
  await app.whenReady();
  await waitFor('production window', () => { win = BrowserWindow.getAllWindows()[0]; return !!win; });
  win.show(); win.focus(); win.webContents.setBackgroundThrottling(false);
  await waitFor('renderer boot', () => ui(() => typeof modelManager !== 'undefined' && !!modelManager?.getState()?.loaded && typeof sendMessage === 'function'));
  report.checks.runtime = { electron: process.versions.electron, safeStorage: safeStorage.isEncryptionAvailable(), url: win.webContents.getURL() };
  await ui(async targets => {
    const mutate = async (method, payload) => { const latest = await window.codex.listModels(); const result = await window.codex[method]({ ...payload, expectedRevision: latest.revision }); if (!result.ok) throw new Error(`${method}: ${result.code}`); };
    for (const target of targets) {
      await mutate('saveModelProvider', { provider: { id: target.providerId, name: `E6 ${target.tag}`, protocol: target.protocol, baseUrl: `${target.origin}/v1`, auth: { kind: target.tag === 'anthropic' ? 'api-key' : 'none' } } });
      if (target.tag === 'anthropic') await mutate('setModelCredential', { providerId: target.providerId, credential: 'E6_OFFLINE_SYNTHETIC_CREDENTIAL' });
      await mutate('saveModelProfile', { model: { id: target.modelId, name: `E6 ${target.tag}`, providerId: target.providerId, model: target.model,
        request: { maxOutputTokens: 128 }, compatibility: { toolMode: 'none', streamMode: 'off', includeUsage: true },
        capabilities: { text: { state: 'supported', source: 'declared' }, vision: { state: 'supported', source: 'declared' }, usage: { state: 'supported', source: 'declared' } } } });
    }
    await mutate('setDefaultModel', { modelProfileId: targets[0].modelId });
    await mutate('saveAssistant', { assistant: { id: 'assistant_e6_smoke', name: 'E6 离线图片助手', identityType: 'ai', builtIn: false, modelProfileId: null,
      systemPrompt: 'Offline image fixture. Do not use tools.', knowledge: { projectContext: false, projectMemory: false }, projectId: null, toolPolicy: { mode: 'none', allowedTools: [] } } });
    await modelManager.load();
  }, targets);
  for (const target of targets) {
    fs.writeFileSync(source, original); expectedPngHash = null;
    await ui(title => { document.querySelector('#main-toolbar [data-view="new-task"]').click(); document.getElementById('task-title').value = title; document.getElementById('btn-task-ok').click(); }, `E6 Electron ${target.tag}`);
    await waitFor('new session', () => ui(title => activeSession()?.title === title, `E6 Electron ${target.tag}`));
    for (const [id, field, value] of [['chat-assistant-select', 'assistantId', 'assistant_e6_smoke'], ['chat-model-select', 'modelProfileId', target.modelId]]) {
      await ui(({ id, value }) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); }, { id, value });
      await waitFor(field, () => ui(({ field, value }) => activeSession()?.[field] === value, { field, value }));
    }
    const ipcStart = report.attachmentIpc.length;
    await ui(() => document.getElementById('btn-image').click());
    await waitFor('native normalized image reference', async () => {
      const failed = report.attachmentIpc.slice(ipcStart).find(item => item.channel === 'attachments:chooseExternal' && item.ok === false);
      if (failed) throw new Error(`E6_NATIVE_IMPORT_REJECTED: ${failed.code}`);
      return ui(() => pendingAttaches.length === 1 && pendingAttaches[0].refVersion === 2 && pendingAttaches[0].mediaKind === 'image');
    }, 45000);
    fs.writeFileSync(source, 'REPLACED_SOURCE_CANARY');
    await ui(text => { const input = document.getElementById('chat-input'); input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btn-send').click(); }, target.tag === 'responses' ? '' : 'Inspect this synthetic image');
    await waitFor('visible PNG and confirm gate', () => ui(() => !!attachmentSendPreview.current?.imageElement?.naturalWidth && !document.getElementById('attachment-preview-confirm').disabled));
    const preview = await ui(() => ({ width: attachmentSendPreview.current.imageElement.naturalWidth, height: attachmentSendPreview.current.imageElement.naturalHeight,
      target: document.getElementById('attachment-preview-target').textContent, storage: document.getElementById('attachment-preview-storage').textContent }));
    assert.equal(preview.width, 24); assert.equal(preview.height, 16); assert.ok(preview.target.includes(target.protocol));
    const shot = path.join(temp, `${target.tag}-preview.png`); fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG()); report.screenshots.push(shot);
    const before = report.requests.length; await ui(() => document.getElementById('attachment-preview-confirm').click());
    await waitFor('wire and cleanup', () => report.requests.length === before + 1 && ui(() => !sending && (!chatRun || chatRun.finalized)));
    const final = await ui(() => ({ messages: activeSession().messages, previewClosed: !attachmentSendPreview.current, draft: document.getElementById('chat-input').value }));
    assert.equal(final.messages.at(-1).content, `E6_OFFLINE_${target.tag}_OK`); assert.equal(final.draft, ''); assert.equal(final.previewClosed, true);
    assert.ok(final.messages.find(message => message.role === 'user').parts.some(part => part.type === 'attachment_ref' && part.refVersion === 2));
    assert.doesNotMatch(JSON.stringify(final.messages), /data:image|rawBytes|imageHandle|blob:/);
    report.checks[target.tag] = { visiblePng: true, exactWire: true, pureImage: target.tag === 'responses', metadataOnlyHistory: true, storage: preview.storage };
  }
  assert.equal(fs.readFileSync(source, 'utf8'), 'REPLACED_SOURCE_CANARY');
}
run().then(() => finish(), finish);
