'use strict';
// Actual production Electron/main/preload/renderer/native/safeStorage lifecycle smoke.
// Only the native dialog choices and .invalid model responses are synthetic. DOM
// events execute the existing application handlers: no fake UI, stores or services.
// Default: renderer reload evidence only. `node <this script> --restart` runs two
// sequential real Electron processes against one disposable profile. Neither mode
// is evidence of a real OS picker gesture or live vision.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// Coordinator is plain Node, starts no application itself and uses inherited IO
// (never captures child pipes). Each Electron child must exit before the next starts.
if (!process.versions.electron && process.argv.includes('--restart')) {
  (async () => {
    const { spawn } = require('node:child_process');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-e6-lifecycle-'));
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(path.join(directory, 'restart-owner.json'), JSON.stringify({ kind: 'e6-lifecycle-disposable-v1', token }));
    const summary = { status: 'running', temp: directory, phaseExits: [], evidence: 'two sequential fresh Electron main/preload/renderer processes', liveEndpointEvidence: false };
    const output = path.join(directory, 'restart-result.json');
    try {
      for (const phase of ['seed', 'verify']) {
        const env = { ...process.env, E6_LIFECYCLE_RESTART_DIR: directory, E6_LIFECYCLE_RESTART_TOKEN: token, E6_LIFECYCLE_RESTART_PHASE: phase };
        delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(require('electron'), [__filename], { cwd: path.resolve(__dirname, '..'), env, stdio: 'inherit' });
        let timedOut = false;
        const watchdog = setTimeout(() => { timedOut = true; child.kill(); }, 300000);
        const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(watchdog));
        summary.phaseExits.push({ phase, code, pid: child.pid, timedOut });
        assert.equal(timedOut, false, `Restart ${phase} exceeded deadline`); assert.equal(code, 0, `Restart ${phase} process exit`);
        const result = JSON.parse(fs.readFileSync(path.join(directory, `${phase}-result.json`), 'utf8'));
        assert.equal(result.status, 'passed', `Restart ${phase} result must pass, not exit alone`);
      }
      summary.status = 'passed';
    } catch (error) { summary.status = 'failed'; summary.error = error.stack; process.exitCode = 1; }
    fs.writeFileSync(output, JSON.stringify(summary, null, 2)); console.log(`E6_RESTART_RESULT ${output}`);
  })();
} else {
const { app, BrowserWindow, dialog, session, safeStorage, ipcMain } = require('electron');
const { png } = require('../tests/helpers/e6-image-fixture');
const { validateNormalizedPng } = require('../src/ai/image-contract');
if (!app || !BrowserWindow) throw new Error('E6_REQUIRES_ACTUAL_ELECTRON');
const restartPhase = process.env.E6_LIFECYCLE_RESTART_PHASE || '';
assert.ok(['', 'seed', 'verify'].includes(restartPhase), 'Unknown restart phase');
const temp = restartPhase ? path.resolve(process.env.E6_LIFECYCLE_RESTART_DIR || '') : fs.mkdtempSync(path.join(os.tmpdir(), 'codex-e6-lifecycle-'));
if (restartPhase) {
  assert.equal(path.dirname(temp).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase(), 'Restart profile must be an immediate disposable temp child');
  assert.match(path.basename(temp), /^codex-e6-lifecycle-[A-Za-z0-9]+$/);
  assert.equal(fs.lstatSync(temp).isSymbolicLink(), false);
  const marker = JSON.parse(fs.readFileSync(path.join(temp, 'restart-owner.json'), 'utf8'));
  assert.equal(marker.kind, 'e6-lifecycle-disposable-v1'); assert.equal(marker.token, process.env.E6_LIFECYCLE_RESTART_TOKEN);
}
if (restartPhase !== 'verify') for (const name of ['user-data', 'session-data', 'logs']) fs.mkdirSync(path.join(temp, name));
const userData = path.join(temp, 'user-data');
app.setPath('userData', userData); app.setPath('sessionData', path.join(temp, 'session-data')); app.setAppLogsPath(path.join(temp, 'logs'));
app.commandLine.appendSwitch('disable-background-networking'); app.commandLine.appendSwitch('disable-component-update');
if (restartPhase !== 'verify') fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ mode: 'api', agentEnabled: false, memoryEnabled: false,
  memoryCandidateEnabled: false, skillsEnabled: false, hooksEnabled: false, mcpEnabled: false, mcpServers: [], subagentEnabled: false,
  webEnabled: false, autoCompact: false, terminalEnabled: false, verifyBeforeDone: false, codeIndexEnabled: false }));
const sourceImage = path.join(temp, 'synthetic-lifecycle.png'), originalImage = png(24, 16);
const sourceText = path.join(temp, 'synthetic-lifecycle.txt'), originalText = 'E6_LIFECYCLE_TEXT_BODY_41\nSynthetic mixed attachment.\n';
const replaced = 'E6_REPLACED_SOURCE_MUST_NOT_BE_READ_41';
if (restartPhase !== 'verify') { fs.writeFileSync(sourceImage, originalImage); fs.writeFileSync(sourceText, originalText); }
const report = { status: 'running', temp, evidence: 'actual Electron/main/preload/UI/native/safeStorage; offline synthetic responses',
  liveEndpointEvidence: false, dialogEvidence: 'scheduled synthetic selection/consent, not a real OS gesture',
  restartEvidence: restartPhase === 'verify' ? 'fresh second Electron main/preload/renderer process after seed process exited' : 'renderer reload only; optional seed awaits second process verification',
  phase: restartPhase || 'standalone', pid: process.pid, checks: {}, requests: [], ipc: [], dialogs: [], events: [], screenshots: [], blockedNetwork: [], rendererErrors: [] };
const resultPath = path.join(temp, restartPhase ? `${restartPhase}-result.json` : 'result.json'), startedAt = Date.now();
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const previewHashes = new Map();
let chosenFiles = [], wireMode = 'mixed', heldRequest = null, win, finished = false;
const register = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => register(channel, async (event, payload) => {
  const watched = channel.startsWith('attachments:') || ['chat:send', 'chat:stop'].includes(channel);
  const record = watched ? { channel, sessionId: payload?.sessionId, clientRequestId: payload?.clientRequestId, started: Date.now() } : null;
  if (record) report.ipc.push(record);
  const result = await handler(event, payload);
  if (record) Object.assign(record, { settled: Date.now(), ok: result?.ok, code: result?.code,
    ...(channel === 'chat:send' ? { runId: result?.runId } : {}) });
  if (channel === 'attachments:previewImage' && result?.bytes) {
    const bytes = Buffer.from(result.bytes); validateNormalizedPng(bytes, result);
    previewHashes.set(result.attachmentId, digest(bytes));
    record.png = { bytes: bytes.length, width: result.width, height: result.height, sha256: digest(bytes) };
  }
  return result;
});
dialog.showOpenDialog = async () => {
  assert.ok(chosenFiles.length, 'Unexpected native picker is not scheduled');
  const filePaths = chosenFiles; chosenFiles = [];
  report.dialogs.push({ kind: 'picker', names: filePaths.map(file => path.basename(file)) });
  return { canceled: false, filePaths };
};
dialog.showMessageBox = async (parent, options = parent) => {
  const response = options.buttons?.findIndex(label => !/取消|拒绝|不允许|否/.test(label) && /确认|允许|恢复|继续|读取|确定/.test(label));
  assert.ok(response >= 0, 'Only explicit synthetic attachment consent is scheduled');
  report.dialogs.push({ kind: 'consent', title: options.title, response }); return { response };
};
const origin = 'https://lifecycle.e6-smoke.invalid';
const modelIds = ['model_e6_lifecycle_a', 'model_e6_lifecycle_b'];
const response = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, options = {}) => {
  if (restartPhase === 'verify') { report.requests.push({ unexpected: true }); throw new Error('E6_RESTART_NO_MODEL_REQUEST_ALLOWED'); }
  const address = String(input?.url || input);
  assert.equal(address, `${origin}/v1/chat/completions`, 'Every non-fixture fetch fails closed; no real network fallback');
  assert.equal(new Headers(options.headers).has('authorization'), false);
  const body = JSON.parse(options.body), serialized = JSON.stringify(body);
  assert.equal(serialized.includes(replaced), false, 'Never reopen replaced external sources');
  const imageParts = body.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url') : []);
  const current = body.messages.filter(message => message.role === 'user').at(-1);
  const text = Array.isArray(current.content) ? current.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : current.content;
  const record = { mode: wireMode, model: body.model, imageCount: imageParts.length, requestBytes: Buffer.byteLength(options.body), aborted: false };
  if (wireMode === 'mixed' || wireMode === 'hold') {
    assert.equal(imageParts.length, 1, 'Only current confirmed image, not historical images, reaches wire');
    const data = imageParts[0].image_url.url; assert.match(data, /^data:image\/png;base64,/);
    const bytes = Buffer.from(data.slice('data:image/png;base64,'.length), 'base64'); validateNormalizedPng(bytes);
    assert.ok([...previewHashes.values()].includes(digest(bytes)), 'Wire bytes equal actual ticket-scoped preview bytes');
    record.pngSha256 = digest(bytes); record.pngBytes = bytes.length;
    if (wireMode === 'mixed') {
      assert.ok(text.includes(originalText), 'Actual captured text reaches mixed wire');
      assert.ok(text.includes('E6_MIXED_DRAFT_A'));
    } else assert.ok(text.includes('E6_CANCEL_ACCEPTED'));
  } else {
    assert.equal(imageParts.length, 0, 'Historical images never implicitly replay');
    assert.equal(serialized.includes('data:image/'), false);
    assert.equal(serialized.includes(originalText), false, 'Historical attachment text remains metadata only');
    assert.ok(text.includes('E6_AFTER_CANCEL_NEWER_DRAFT'));
  }
  report.requests.push(record);
  if (wireMode === 'hold') {
    assert.ok(options.signal, 'Actual model abort signal must reach offline fetch');
    heldRequest = record;
    return new Promise((_resolve, reject) => {
      const abort = () => { record.aborted = true; const error = new Error('Synthetic offline fetch aborted'); error.name = 'AbortError'; reject(error); };
      if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
    });
  }
  return response({ choices: [{ index: 0, message: { role: 'assistant', content: `E6_LIFECYCLE_${wireMode}_OK` }, finish_reason: 'stop' }], usage: { prompt_tokens: 90, completion_tokens: 3 } });
};
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
  report.blockedNetwork.push({ origin: new URL(details.url).origin }); done({ cancel: true });
}));
require('../src/main.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const ui = (fn, value) => win.webContents.executeJavaScript(`(${fn.toString()})(${JSON.stringify(value)})`);
async function waitFor(label, predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(40); }
  throw new Error(`E6_LIFECYCLE_TIMEOUT: ${label}`);
}
async function idle() { await waitFor('foreground cleanup', () => ui(() => !sending && (!chatRun || chatRun.finalized) && !activeForegroundTask && pendingChatRequests.size === 0)); }
async function setDraft(value) { await ui(text => { const input = document.getElementById('chat-input'); input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); }, value); }
async function changeModel(value) {
  await ui(value => { const select = document.getElementById('chat-model-select'); select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  await waitFor('target selection', async () => {
    await ui(() => { const modal = document.getElementById('app-dialog'); if (modal && !modal.classList.contains('hidden')) document.getElementById('app-dialog-ok').click(); });
    return ui(value => activeSession()?.modelProfileId === value, value);
  });
}
async function newSession(title) {
  await ui(title => { document.querySelector('#main-toolbar [data-view="new-task"]').click(); document.getElementById('task-title').value = title; document.getElementById('btn-task-ok').click(); }, title);
  await waitFor('new session', () => ui(title => activeSession()?.title === title, title));
  await ui(() => { const select = document.getElementById('chat-assistant-select'); select.value = 'assistant_e6_lifecycle'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await waitFor('assistant selection', () => ui(() => activeSession()?.assistantId === 'assistant_e6_lifecycle'));
  await changeModel(modelIds[0]); return ui(() => activeSessionId);
}
async function switchTo(id) {
  await ui(id => { const item = [...document.querySelectorAll('#left-dynamic [data-session]')].find(item => item.dataset.session === id); if (!item) throw new Error('Missing actual session control'); item.click(); }, id);
  await waitFor('session switch', () => ui(id => activeSessionId === id, id));
}
async function importFile(kind) {
  const before = await ui(() => pendingAttaches.length), ipcStart = report.ipc.length;
  if (kind === 'image') fs.writeFileSync(sourceImage, originalImage); else fs.writeFileSync(sourceText, originalText);
  chosenFiles = [kind === 'image' ? sourceImage : sourceText];
  await ui(kind => document.getElementById(kind === 'image' ? 'btn-image' : 'btn-attach').click(), kind);
  await waitFor('actual native captured reference', async () => {
    const failure = report.ipc.slice(ipcStart).find(item => item.channel === 'attachments:chooseExternal' && item.ok === false);
    if (failure) throw new Error(`E6_NATIVE_IMPORT_REJECTED: ${failure.code}`);
    return ui(before => pendingAttaches.length === before + 1, before);
  }, 45000);
  const ref = await ui(() => window.E5Attachments.publicRefs(pendingAttaches).at(-1));
  assert.equal(ref.status, 'ready'); assert.equal(ref.refVersion, kind === 'image' ? 2 : 1);
  assert.equal(ref.storageMode, safeStorage.isEncryptionAvailable() ? 'encrypted' : 'memory');
  fs.writeFileSync(kind === 'image' ? sourceImage : sourceText, replaced); return ref;
}
async function openPreview({ doubleSend = false } = {}) {
  await ui(doubleSend => { const button = document.getElementById('btn-send'); button.click(); if (doubleSend) { button.click(); document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); } }, doubleSend);
  await waitFor('actual preview', () => ui(() => !!attachmentSendPreview.current?.pageLoaded));
  const refs = await ui(() => attachmentSendPreview.current.refs);
  for (const ref of refs) {
    await ui(id => { const select = document.getElementById('attachment-preview-file'); select.value = id; select.dispatchEvent(new Event('change', { bubbles: true })); }, ref.attachmentId);
    await waitFor('selected page rendered', () => ui(id => attachmentSendPreview.current?.pageLoaded && document.getElementById('attachment-preview-file').value === id, ref.attachmentId));
    if (ref.mediaKind === 'image') {
      const loaded = await ui(async () => { const current = attachmentSendPreview.current;
        return { url: current.imageUrl, src: current.imageElement.src, width: current.imageElement.naturalWidth, height: current.imageElement.naturalHeight,
          bytes: Array.from(new Uint8Array(await window.__e6Lifecycle.blobs.get(current.imageUrl).arrayBuffer())) }; });
      assert.equal(loaded.url, loaded.src); assert.equal(loaded.width, 24); assert.equal(loaded.height, 16);
      assert.equal(digest(Buffer.from(loaded.bytes)), previewHashes.get(ref.attachmentId));
    } else assert.equal(await ui(() => document.getElementById('attachment-preview-text').textContent), originalText);
  }
  await waitFor('all actual images enable confirm', () => ui(() => !document.getElementById('attachment-preview-confirm').disabled));
  return ui(() => ({ url: attachmentSendPreview.current.imageUrl, sessionId: attachmentSendPreview.current.entry.outbox.sessionId,
    previewId: attachmentSendPreview.current.response.previewId, text: document.getElementById('chat-input').value }));
}
async function assertRevoked(url) {
  assert.ok(url?.startsWith('blob:'));
  const result = await ui(url => ({ revoked: window.__e6Lifecycle.revoked.includes(url), current: attachmentSendPreview.current?.imageUrl || '', connected: !!document.querySelector(`img[src="${url}"]`) }), url);
  assert.equal(result.revoked, true); assert.equal(result.current, ''); assert.equal(result.connected, false);
}
async function collectEvents() { const events = await ui(() => window.__e6Lifecycle.events.splice(0)); report.events.push(...events); return events; }
async function cacheIdle() {
  // The public DTO exposes work counters, not internal ticket/lease counts. Do not
  // infer internal zeroes from missing fields; next accepted run separately proves
  // that foreground admission is released after cancellation.
  await waitFor('public attachment work counters cleaned', () => ui(async () => {
    const context = attachmentContext(); if (!context?.bindingId) return false;
    const status = await window.codex.attachments.cacheStatus(attachmentEnvelope(context));
    return status.ok && status.workBytes === 0 && status.activeWork === 0;
  }));
}
async function installObservers() {
  await ui(() => {
    window.__e6Lifecycle = { created: [], revoked: [], events: [], blobs: new Map() };
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); window.__e6Lifecycle.created.push(url); window.__e6Lifecycle.blobs.set(url, blob); return url; };
    URL.revokeObjectURL = url => { window.__e6Lifecycle.revoked.push(url); window.__e6Lifecycle.blobs.delete(url); return revoke(url); };
    window.codex.onChatEvent(event => { window.__e6Lifecycle.events.push({ type: event.type, sessionId: event.sessionId, runId: event.runId, clientRequestId: event.clientRequestId }); });
  });
}
async function screenshot(name) { const file = path.join(temp, `${name}.png`); fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG()); report.screenshots.push(file); }
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(guard);
  report.status = error ? 'failed' : 'passed'; report.durationMs = Date.now() - startedAt; if (error) report.error = error.stack;
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2)); console.log(`E6_LIFECYCLE_RESULT ${resultPath}`);
  if (error) { console.error(error.stack); app.exit(1); return; }
  if (restartPhase) {
    // Preserve real before-quit attachment cleanup and graceful Chromium flush.
    const shutdownGuard = setTimeout(() => {
      report.status = 'failed'; report.error = 'E6_RESTART_GRACEFUL_SHUTDOWN_TIMEOUT';
      fs.writeFileSync(resultPath, JSON.stringify(report, null, 2)); app.exit(1);
    }, 20000);
    shutdownGuard.unref(); app.quit();
  } else app.exit(0);
}
const guard = setTimeout(() => finish(new Error('E6_LIFECYCLE_DEADLINE')), 240000);
async function verifyColdRestart() {
  const expected = JSON.parse(fs.readFileSync(path.join(temp, 'restart-expectation.json'), 'utf8'));
  assert.notEqual(process.pid, expected.seedPid, 'Fresh application process, not renderer reload');
  assert.equal(safeStorage.isEncryptionAvailable(), true, 'Restart cache roundtrip requires actual available safeStorage');
  assert.equal(fs.readFileSync(sourceImage, 'utf8'), replaced, 'Coordinator must not re-create original source');
  const cold = await ui(() => ({ id: activeSessionId, draft: document.getElementById('chat-input').value,
    refs: window.E5Attachments.publicRefs(pendingAttaches), unavailable: pendingAttaches.every(ref => ref.unavailableAfterRestart),
    binding: attachmentContext().bindingId, preview: !!attachmentSendPreview.current,
    restoreVisible: !document.getElementById('btn-attachment-restore').hidden, persisted: localStorage.getItem(STORAGE_KEY) }));
  assert.equal(cold.id, expected.sessionId); assert.equal(cold.draft, expected.draft);
  assert.equal(cold.refs.length, 1); assert.equal(cold.refs[0].attachmentId, expected.attachmentId);
  assert.equal(cold.unavailable, true); assert.equal(cold.binding, ''); assert.equal(cold.preview, false); assert.equal(cold.restoreVisible, true);
  assert.doesNotMatch(cold.persisted, /data:image|blob:|rawBytes|imageHandle|normalizedBytes|previewId/);
  assert.equal(cold.persisted.includes(originalText), false); assert.equal(cold.persisted.includes(sourceImage), false);
  await ui(() => document.getElementById('btn-send').click()); await pause(200);
  assert.equal(report.requests.length, 0); assert.equal(report.dialogs.length, 0);
  assert.equal(report.ipc.some(item => /attachments:(?:chooseExternal|restoreSession|prepareSend|previewImage)|chat:send/.test(item.channel)), false);
  assert.equal(await ui(() => document.getElementById('chat-input').value), expected.draft);
  await screenshot('app-restart-cold-metadata');
  await ui(() => document.getElementById('btn-attachment-restore').click());
  await waitFor('cold-process explicit cache restore', () => ui(() => !!attachmentContext().bindingId && pendingAttaches.every(ref => !ref.unavailableAfterRestart)));
  assert.ok(report.dialogs.some(item => item.kind === 'consent'), 'Fresh process restore requires actual native-dialog handler');
  const opened = await openPreview(); assert.equal(previewHashes.get(expected.attachmentId), expected.pngSha256);
  assert.equal(fs.readFileSync(sourceImage, 'utf8'), replaced);
  await screenshot('app-restart-restored-pixels');
  await ui(() => document.getElementById('attachment-preview-cancel').click()); await idle(); await assertRevoked(opened.url); await cacheIdle();
  assert.equal(report.requests.length, 0); assert.equal(report.ipc.some(item => item.channel === 'chat:send' || item.channel === 'attachments:chooseExternal'), false);
  await collectEvents(); assert.equal(report.events.some(event => event.type === 'run-start'), false);
  report.checks.fullAppRestart = { seedPid: expected.seedPid, verifyPid: process.pid, freshProcess: true, metadataOnlyColdDraft: true,
    noImplicitRestoreOrPreview: true, blockedColdSend: true, explicitNativeConfirmedRestore: true, sameNormalizedPngSha256: expected.pngSha256,
    replacedSourceNotReopened: true, noResend: true, noRunStart: true, cancelledPreviewCleaned: true };
}
async function run() {
  await app.whenReady();
  await waitFor('production window', () => { win = BrowserWindow.getAllWindows()[0]; return !!win; });
  win.show(); win.focus(); win.webContents.setBackgroundThrottling(false);
  win.webContents.on('console-message', (_event, level, text) => { if (level >= 2) report.rendererErrors.push(text.slice(0, 500)); });
  await waitFor('renderer boot', () => ui(() => typeof modelManager !== 'undefined' && !!modelManager?.getState()?.loaded && typeof sendMessage === 'function'));
  await installObservers();
  report.checks.runtime = { electron: process.versions.electron, safeStorage: safeStorage.isEncryptionAvailable(), url: win.webContents.getURL() };
  if (restartPhase === 'verify') return verifyColdRestart();
  await ui(async ({ origin, modelIds }) => {
    const mutate = async (method, payload) => { const latest = await window.codex.listModels(); const result = await window.codex[method]({ ...payload, expectedRevision: latest.revision }); if (!result.ok) throw new Error(`${method}: ${result.code}`); };
    await mutate('saveModelProvider', { provider: { id: 'provider_e6_lifecycle', name: 'E6 lifecycle offline', protocol: 'openai-chat-completions', baseUrl: `${origin}/v1`, auth: { kind: 'none' } } });
    for (const [index, id] of modelIds.entries()) await mutate('saveModelProfile', { model: { id, name: `E6 lifecycle ${index}`, providerId: 'provider_e6_lifecycle', model: `e6-lifecycle-${index}`,
      request: { maxOutputTokens: 128 }, compatibility: { toolMode: 'none', streamMode: 'off', includeUsage: true }, capabilities: {
        text: { state: 'supported', source: 'declared' }, vision: { state: 'supported', source: 'declared' }, usage: { state: 'supported', source: 'declared' } } } });
    await mutate('setDefaultModel', { modelProfileId: modelIds[0] });
    await mutate('saveAssistant', { assistant: { id: 'assistant_e6_lifecycle', name: 'E6 lifecycle offline', identityType: 'ai', builtIn: false, modelProfileId: null,
      systemPrompt: 'Offline fixture only; do not use tools.', knowledge: { projectContext: false, projectMemory: false }, projectId: null, toolPolicy: { mode: 'none', allowedTools: [] } } });
    await modelManager.load();
  }, { origin, modelIds });

  const sessionB = await newSession('E6 lifecycle B'); await setDraft('E6_INDEPENDENT_DRAFT_B');
  const sessionA = await newSession('E6 lifecycle A'); await setDraft('E6_MIXED_DRAFT_A');
  const textRef = await importFile('text'), imageRef = await importFile('image');
  const originalIds = [textRef.attachmentId, imageRef.attachmentId];
  let opened = await openPreview(); await screenshot('mixed-preview');
  assert.equal(report.requests.length, 0);
  await switchTo(sessionB); await idle(); await assertRevoked(opened.url);
  const drafts = await ui(id => ({ a: chatState.draftsBySession[id], b: document.getElementById('chat-input').value, pendingB: pendingAttaches.length }), sessionA);
  assert.equal(drafts.a.text, 'E6_MIXED_DRAFT_A'); assert.deepEqual(drafts.a.attachmentRefs.map(ref => ref.attachmentId), originalIds);
  assert.equal(drafts.b, 'E6_INDEPENDENT_DRAFT_B'); assert.equal(drafts.pendingB, 0);
  await switchTo(sessionA); await cacheIdle(); opened = await openPreview();
  await changeModel(modelIds[1]); await idle(); await assertRevoked(opened.url);
  assert.deepEqual(await ui(() => pendingAttaches.map(ref => ref.attachmentId)), originalIds);
  assert.equal(await ui(() => document.getElementById('chat-input').value), 'E6_MIXED_DRAFT_A');
  assert.equal(report.requests.length, 0); await cacheIdle();
  report.checks.invalidatedPreview = { sessionSwitch: true, modelSwitch: true, revokedActualBlobUrls: true, perSessionDraftsRetained: true, noModelRequest: true };

  const sendStart = report.ipc.filter(item => item.channel === 'chat:send').length;
  opened = await openPreview({ doubleSend: true });
  await ui(() => { const button = document.getElementById('attachment-preview-confirm'); button.click(); button.click(); });
  await waitFor('mixed wire', () => report.requests.length === 1); await idle(); await assertRevoked(opened.url); await cacheIdle();
  const mixed = await ui(() => ({ messages: activeSession().messages, draft: document.getElementById('chat-input').value, refs: pendingAttaches.length }));
  assert.equal(mixed.messages.filter(message => message.role === 'user').length, 1);
  assert.equal(mixed.messages.at(-1).content, 'E6_LIFECYCLE_mixed_OK'); assert.equal(mixed.draft, ''); assert.equal(mixed.refs, 0);
  assert.equal(report.ipc.filter(item => item.channel === 'chat:send').length - sendStart, 1);
  const mixedEvents = await collectEvents(); assert.equal(mixedEvents.filter(event => event.type === 'run-start').length, 1);
  assert.deepEqual(mixed.messages.find(message => message.role === 'user').parts.filter(part => part.type === 'attachment_ref').map(ref => ref.attachmentId), originalIds);
  assert.doesNotMatch(JSON.stringify(mixed.messages), /data:image|blob:|rawBytes|imageHandle/);
  assert.equal(JSON.stringify(mixed.messages).includes(originalText), false);
  report.checks.mixedAndDoubleSend = { actualTextAndPng: true, singleChatInvoke: true, singleRunStart: true, singleDraftConsume: true, orderedRefs: true, metadataOnlyHistory: true };

  await importFile('image'); await setDraft('E6_CANCEL_ACCEPTED'); wireMode = 'hold';
  opened = await openPreview(); await ui(() => document.getElementById('attachment-preview-confirm').click());
  await waitFor('accepted held offline fetch', () => !!heldRequest && ui(() => chatRun?.accepted && !!chatRun.runId && sending && !document.getElementById('btn-stop').disabled));
  assert.equal(await ui(() => document.getElementById('chat-input').value), '');
  await setDraft('E6_AFTER_CANCEL_NEWER_DRAFT');
  await ui(() => document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await ui(() => document.getElementById('btn-stop').click());
  await waitFor('offline fetch abort', () => heldRequest.aborted); await idle(); await cacheIdle(); await assertRevoked(opened.url);
  assert.equal(await ui(() => document.getElementById('chat-input').value), 'E6_AFTER_CANCEL_NEWER_DRAFT');
  assert.equal(report.requests.length, 2); await collectEvents();
  wireMode = 'text-after-cancel'; await ui(() => document.getElementById('btn-send').click());
  await waitFor('new run accepted after cancellation', () => report.requests.length === 3); await idle(); await cacheIdle();
  assert.equal(await ui(() => activeSession().messages.at(-1).content), 'E6_LIFECYCLE_text-after-cancel_OK');
  await collectEvents();
  report.checks.cancelAccepted = { abortReachedOfflineFetch: true, newerDraftRetained: true, cleanupBusyReleased: true, subsequentTextRunAccepted: true, priorImagesNotReplayed: true };

  const disposable = await newSession('E6 lifecycle disposable'); const removeRef = await importFile('image'); await setDraft('E6_REMOVE_KEEP_TEXT');
  const removeStart = report.ipc.length;
  await ui(() => document.querySelector('#attach-preview .attach-chip button[title]').click());
  await waitFor('draft image removed', () => ui(() => pendingAttaches.length === 0));
  assert.equal(await ui(() => document.getElementById('chat-input').value), 'E6_REMOVE_KEEP_TEXT');
  assert.ok(report.ipc.slice(removeStart).some(item => item.channel === 'attachments:remove' && item.ok));
  await importFile('image');
  const deleteStart = report.ipc.length;
  await ui(id => { const item = [...document.querySelectorAll('#left-dynamic [data-session]')].find(item => item.dataset.session === id);
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 70, clientY: 70 }));
    [...document.querySelectorAll('#ctx-menu .ctx-item')].find(button => button.textContent === '删除任务').click(); }, disposable);
  await waitFor('production delete confirmation', () => ui(() => !document.getElementById('app-dialog').classList.contains('hidden')));
  await ui(() => document.getElementById('app-dialog-ok').click());
  await waitFor('session deletion', () => ui(id => !sessions.some(item => item.id === id), disposable));
  assert.equal(await ui(id => !!chatState.draftsBySession[id] || attachmentContext.sessions.has(id), disposable), false);
  await waitFor('session attachments cancelled', () => report.ipc.slice(deleteStart).some(item => item.channel === 'attachments:cancel' && item.sessionId === disposable && item.ok));
  await switchTo(sessionB); assert.equal(await ui(() => document.getElementById('chat-input').value), 'E6_INDEPENDENT_DRAFT_B');
  assert.equal(fs.readFileSync(sourceImage, 'utf8'), replaced, 'Removal/deletion must not change external source');
  report.checks.removeAndDelete = { removedAttachmentId: removeRef.attachmentId, textRetained: true, deleteViaContextMenu: true, draftAndContextDeleted: true, mainCancellationObserved: true, otherSessionUnaffected: true, sourceUnchanged: true };

  const reloadSession = await newSession('E6 lifecycle reload'); const reloadRef = await importFile('image'); await setDraft('E6_RELOAD_METADATA_DRAFT');
  opened = await openPreview(); const reloadHash = previewHashes.get(reloadRef.attachmentId);
  await ui(() => document.getElementById('attachment-preview-cancel').click()); await idle(); await assertRevoked(opened.url); await cacheIdle();
  const persisted = await ui(() => localStorage.getItem(STORAGE_KEY));
  assert.ok(persisted.includes(reloadRef.attachmentId));
  assert.doesNotMatch(persisted, /data:image|blob:|rawBytes|imageHandle|normalizedBytes|previewId/);
  assert.equal(persisted.includes(originalText), false); assert.equal(persisted.includes(sourceImage), false);
  await collectEvents(); session.defaultSession.flushStorageData();
  const reloadStart = report.ipc.length, requestsBeforeReload = report.requests.length, dialogsBeforeReload = report.dialogs.length;
  const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve)); win.webContents.reload(); await loaded;
  await waitFor('renderer reboot', () => ui(() => typeof modelManager !== 'undefined' && !!modelManager?.getState()?.loaded && typeof sendMessage === 'function'));
  await installObservers();
  const cold = await ui(() => ({ id: activeSessionId, draft: document.getElementById('chat-input').value, refs: window.E5Attachments.publicRefs(pendingAttaches),
    unavailable: pendingAttaches.every(ref => ref.unavailableAfterRestart), binding: attachmentContext().bindingId, preview: !!attachmentSendPreview.current,
    restoreVisible: !document.getElementById('btn-attachment-restore').hidden }));
  assert.equal(cold.id, reloadSession); assert.equal(cold.draft, 'E6_RELOAD_METADATA_DRAFT');
  assert.equal(cold.refs.length, 1); assert.equal(cold.refs[0].attachmentId, reloadRef.attachmentId);
  assert.equal(cold.unavailable, true); assert.equal(cold.binding, ''); assert.equal(cold.preview, false); assert.equal(cold.restoreVisible, true);
  await ui(() => document.getElementById('btn-send').click()); await pause(200); // Bounded negative-observation window for an explicitly blocked cold send.
  assert.equal(report.requests.length, requestsBeforeReload); assert.equal(report.dialogs.length, dialogsBeforeReload);
  assert.equal(report.ipc.slice(reloadStart).some(item => /attachments:(?:chooseExternal|restoreSession|prepareSend|previewImage)|chat:send/.test(item.channel)), false);
  assert.equal(await ui(() => document.getElementById('chat-input').value), 'E6_RELOAD_METADATA_DRAFT');
  await screenshot('cold-metadata-only');
  // Only this real restore control grants cache access; no source re-selection.
  if (safeStorage.isEncryptionAvailable()) {
    await ui(() => document.getElementById('btn-attachment-restore').click());
    await waitFor('explicit native-confirmed restore', () => ui(() => !!attachmentContext().bindingId && pendingAttaches.every(ref => !ref.unavailableAfterRestart)));
    opened = await openPreview(); assert.equal(previewHashes.get(reloadRef.attachmentId), reloadHash);
    assert.equal(fs.readFileSync(sourceImage, 'utf8'), replaced);
    await ui(() => document.getElementById('attachment-preview-cancel').click()); await idle(); await assertRevoked(opened.url); await cacheIdle();
    report.checks.explicitRestore = { actualSafeStorage: true, normalizedPngUnchanged: true, replacedSourceNotReopened: true, noResend: report.requests.length === requestsBeforeReload };
  } else report.checks.explicitRestore = { skipped: 'Actual safeStorage unavailable; memory mode correctly requires re-selection.' };
  report.checks.rendererReload = { metadataOnlyPersisted: true, coldDraftRetained: true, noImplicitRestore: true, noImplicitPreview: true, coldSendBlocked: true, noModelRequest: true, notFullAppRestart: true };
  assert.equal(report.requests.length, 3); await collectEvents();
  if (restartPhase === 'seed') {
    assert.equal(safeStorage.isEncryptionAvailable(), true, 'Restart seed requires actual encrypted cache');
    fs.writeFileSync(path.join(temp, 'restart-expectation.json'), JSON.stringify({ seedPid: process.pid, sessionId: reloadSession,
      attachmentId: reloadRef.attachmentId, draft: 'E6_RELOAD_METADATA_DRAFT', pngSha256: reloadHash }));
    session.defaultSession.flushStorageData();
    await session.defaultSession.cookies.flushStore();
    report.checks.restartSeed = { persistedMetadataReady: true, originalSourceReplaced: true, gracefulMainShutdownRequested: true };
  }
}
run().then(() => finish(), finish);
}

