'use strict';
// Local AC10 evidence only. Run with Node; it starts two sequential Electron
// processes. Every cache/source is synthetic under a newly generated temp root.
// Fault checkpoints wrap REAL native I/O; encryption is always actual safeStorage.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const ROOT_PREFIX = 'codex-e6-storage-';
const PROFILE = 'e6-storage-smoke-profile';
const SESSION = 'e6-storage-smoke-session';
const BACKUP = 'manifest.v1.backup.enc.json';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const textBytes = Buffer.from('E6_STORAGE_SYNTHETIC_TEXT_CANARY\n');
const phase = process.argv.find(arg => /^--e6-storage-phase=/.test(arg))?.split('=')[1];

async function orchestrate() {
  assert.equal(process.platform, 'win32', 'This evidence requires Windows DPAPI and the native managed reader');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), ROOT_PREFIX));
  const token = crypto.randomBytes(24).toString('hex');
  await fs.writeFile(path.join(root, 'smoke-owner.json'), JSON.stringify({ token, root, purpose: 'synthetic-e6-storage-only' }));
  console.log(`E6_STORAGE_ROOT=${root}`);
  const executable = require('electron');
  for (const name of ['prepare', 'restart']) {
    const env = { ...process.env, E6_STORAGE_ROOT: root, E6_STORAGE_TOKEN: token };
    delete env.ELECTRON_RUN_AS_NODE;
    await new Promise((resolve, reject) => {
      const child = spawn(executable, [__filename, `--e6-storage-phase=${name}`], { env, stdio: 'inherit', windowsHide: true, shell: false });
      child.once('error', reject);
      child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Electron ${name} failed: code=${code}, signal=${signal}; evidence root=${root}`)));
    });
  }
  const prepare = JSON.parse(await fs.readFile(path.join(root, 'prepare-report.json'), 'utf8'));
  const restart = JSON.parse(await fs.readFile(path.join(root, 'restart-report.json'), 'utf8'));
  assert.equal(prepare.ok, true); assert.equal(restart.ok, true); assert.notEqual(prepare.pid, restart.pid);
  const report = { ok: true, root, generatedAt: new Date().toISOString(), prepare, restart,
    boundaries: [
      'Actual Electron 33.2.1 Windows safeStorage/DPAPI and production native managed I/O, not unit encryption/IO fixtures.',
      'Interrupted migration means injected ABORTED exceptions at real read/stage/commit checkpoints; no abrupt power-loss or process-kill durability claim.',
      'Key-unavailable and encryption-unavailable are explicit temporary API fault injections on the actual singleton; no destructive Windows profile/key-loss experiment.',
      'No real user cache, credentials, provider request, UI lifecycle, or live model verification; synthetic local fixtures only.',
    ] };
  const reportPath = path.join(root, 'report.json');
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(`E6_STORAGE_REPORT=${reportPath}`);
  console.log(JSON.stringify({ ok: true, checks: prepare.checks.length + restart.checks.length, preparePid: prepare.pid, restartPid: restart.pid }));
}

async function electronPhase() {
  const { app, safeStorage, session } = require('electron');
  const root = path.resolve(process.env.E6_STORAGE_ROOT || '');
  assert.equal(path.dirname(root).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(root).startsWith(ROOT_PREFIX));
  const owner = JSON.parse(await fs.readFile(path.join(root, 'smoke-owner.json'), 'utf8'));
  assert.equal(owner.root, root); assert.equal(owner.token, process.env.E6_STORAGE_TOKEN);
  assert.equal(owner.purpose, 'synthetic-e6-storage-only');
  assert.equal((await fs.realpath(root)).toLowerCase(), root.toLowerCase());
  for (const name of ['userData', 'sessionData', 'logs']) {
    const location = path.join(root, name); await fs.mkdir(location, { recursive: true }); app.setPath(name, location);
  }
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  await app.whenReady();
  const blockedNetwork = [];
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (/^https?:|^wss?:/i.test(details.url)) { blockedNetwork.push(details.url); callback({ cancel: true }); }
    else callback({});
  });
  const report = { ok: false, phase, pid: process.pid, electron: process.versions.electron, node: process.versions.node,
    platform: process.platform, root, checks: [], blockedNetwork, fixtureKind: 'synthetic-local-input-real-native-io-and-dpapi' };
  const openStores = new Set();
  let imageTemplate;
  const { createAttachmentStore, createElectronSafeStorageAdapter } = require('../src/ai/attachment-store');
  const { createAttachmentReader } = require('../src/ai/attachment-reader');
  const { createAttachmentBudget, LIMITS } = require('../src/ai/attachment-contract');
  const { decodeImage } = require('../src/ai/image-decoder');
  const { validateNormalizedPng } = require('../src/ai/image-contract');
  const adapter = createElectronSafeStorageAdapter(safeStorage);
  assert.equal(process.versions.electron, '33.2.1'); assert.equal(process.platform, 'win32');
  assert.equal(safeStorage.isEncryptionAvailable(), true); assert.equal(adapter.isEncryptionAvailable(), true);
  report.encryptionBackend = adapter.getSelectedStorageBackend();

  const unpack = bytes => {
    const outer = JSON.parse(bytes.toString('utf8'));
    assert.equal(outer.formatVersion, 1); assert.equal(outer.cipher, 'electron-safeStorage');
    return JSON.parse(safeStorage.decryptString(Buffer.from(outer.payload, 'base64')));
  };
  const pack = value => Buffer.from(JSON.stringify({ formatVersion: 1, cipher: 'electron-safeStorage', payload: safeStorage.encryptString(JSON.stringify(value)).toString('base64') }));
  const textCapture = () => ({ name: 'synthetic.txt', mimeType: 'text/plain', sourceKind: 'user_upload', rawBytes: Buffer.from(textBytes), rawDigest: sha(textBytes), decodeVersion: 1, extractVersion: 1, extractedChars: textBytes.length, selectedChars: textBytes.length, selectedAt: Date.now() });
  const imageCapture = () => ({ ...imageTemplate, rawBytes: Buffer.from(imageTemplate.rawBytes), image: { ...imageTemplate.image } });
  const locator = f => ({ namespaceRef: f.namespace.namespaceRef, sessionId: SESSION });
  const add = (f, captures) => f.store.importBatch({ namespace: f.namespace, sessionId: SESSION, captures });
  const cacheFile = (f, name) => path.join(f.cache, name);
  const close = async f => { await f.store.close(); openStores.delete(f.store); assert.equal(f.budget.snapshot().workBytes, 0); assert.equal(f.budget.snapshot().retainedBytes, 0); };
  const abort = () => Object.assign(new Error('E6_CHECKPOINT_ABORT'), { code: 'ABORTED' });

  function instrument(base, control, events) {
    const files = new WeakMap();
    const hit = point => {
      if (control.point !== point || !control.armed) return;
      control.armed = false; control.hits++; events.push({ operation: 'injected-abort', point }); throw abort();
    };
    return Object.freeze({ ...base,
      createExternalGrant(...args) { control.sourceCalls++; if (control.forbidSource) throw new Error('SOURCE_REOPEN_FORBIDDEN'); return base.createExternalGrant(...args); },
      capture(...args) { control.sourceCalls++; if (control.forbidSource) throw new Error('SOURCE_REOPEN_FORBIDDEN'); return base.capture(...args); },
      createManagedFile(scope, options) { const file = base.createManagedFile(scope, options); files.set(file, options); return file; },
      async readManaged(file, options) {
        const info = files.get(file); const result = await base.readManaged(file, options);
        events.push({ operation: 'read', kind: info?.kind, locator: info?.locator, bytes: result.bytes.length });
        try { if (info?.kind === 'backup') hit('backup-read'); return result; }
        catch (error) { await result.release(); throw error; }
      },
      async atomicWriteManaged(file, bytes, options = {}) {
        const info = files.get(file);
        events.push({ operation: 'write-start', kind: info?.kind, locator: info?.locator, bytes: bytes.length });
        const result = await base.atomicWriteManaged(file, bytes, { ...options,
          async verify(captured) {
            await options.verify?.(captured);
            events.push({ operation: 'real-stage-verified', kind: info?.kind, bytes: captured.bytes.length });
            if (info?.kind === 'backup') hit('backup-write-verify');
          },
          async beforeCommit() {
            await options.beforeCommit?.();
            if (info?.kind === 'backup') hit('backup-publish');
            if (info?.kind === 'manifest') hit('manifest-publish');
          },
        });
        events.push({ operation: 'committed', kind: info?.kind, locator: info?.locator }); return result;
      },
    });
  }
  async function open(name, extra = {}) {
    const baseRoot = path.join(root, 'cases', name); await fs.mkdir(baseRoot, { recursive: true });
    const cache = path.join(baseRoot, 'attachments-v1');
    const budget = createAttachmentBudget(), events = [];
    const control = { point: null, armed: false, hits: 0, sourceCalls: 0, forbidSource: false, ...extra.control };
    const reader = instrument(createAttachmentReader({ budget }), control, events);
    const store = createAttachmentStore({ cacheRoot: cache, profileNamespace: PROFILE, safeStorage: adapter, reader, budget });
    openStores.add(store); await store.initialize();
    return { name, cache, budget, reader, store, events, control, ...extra.namespace && { namespace: extra.namespace } };
  }
  async function seed(name) {
    const f = await open(name); assert.equal(f.store.cacheStatus().storageMode, 'encrypted');
    f.namespace = f.store.createNamespace({ sessionId: SESSION });
    const result = await add(f, [textCapture()]); f.textId = result.refs[0].attachmentId;
    f.original = await fs.readFile(cacheFile(f, 'manifest.enc.json')); const manifest = unpack(f.original);
    assert.equal(manifest.formatVersion, 1); f.textBlob = manifest.blobs[0].locator;
    f.originalText = await fs.readFile(path.join(f.cache, 'blobs', f.textBlob));
    assert.equal(unpack(f.originalText).formatVersion, 1); return f;
  }
  async function snapshot(f) {
    const result = {};
    for (const directory of ['', 'blobs']) {
      let entries; try { entries = await fs.readdir(path.join(f.cache, directory), { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) if (entry.isFile()) {
        const relative = directory ? `${directory}/${entry.name}` : entry.name;
        const bytes = await fs.readFile(path.join(f.cache, relative)); result[relative] = { bytes: bytes.length, sha256: sha(bytes) };
      }
    }
    return result;
  }
  async function unchanged(f) {
    assert.deepEqual(await fs.readFile(cacheFile(f, 'manifest.enc.json')), f.original);
    assert.deepEqual(await fs.readFile(path.join(f.cache, 'blobs', f.textBlob)), f.originalText);
    const files = await snapshot(f); assert.ok(!Object.keys(files).some(name => name.includes('.stage-')), 'No staging package may survive settled abort');
    const status = f.store.cacheStatus(); assert.equal(status.workBytes, 0); assert.equal(status.reservedDiskBytes, 0); return files;
  }
  async function readable(f, id, expected) {
    const handle = await f.store.read(id, locator(f));
    try { assert.equal(sha(handle.bytes), expected); } finally { await handle.release(); }
  }
  async function check(name, run) {
    const started = Date.now(); const details = await run();
    report.checks.push({ name, ok: true, elapsedMs: Date.now() - started, ...details });
    await fs.writeFile(path.join(root, `${phase}-report.json`), JSON.stringify(report, null, 2));
    console.log(`PASS ${name}`);
  }
  async function patchSingleton(method, replacement, run) {
    const descriptor = Object.getOwnPropertyDescriptor(safeStorage, method);
    Object.defineProperty(safeStorage, method, { configurable: true, writable: true, value: replacement });
    try { return await run(); }
    finally { if (descriptor) Object.defineProperty(safeStorage, method, descriptor); else delete safeStorage[method]; }
  }

  try {
    if (phase === 'prepare') {
      await check('real native source capture and isolated image normalization', async () => {
        const { png } = require('../tests/helpers/e6-image-fixture'); // Pure synthetic PNG builder only, not its fixture decoder.
        const source = path.join(root, 'synthetic-source.png'); await fs.writeFile(source, png(3, 2));
        const reader = createAttachmentReader(); const captured = await reader.capture(reader.createExternalGrant(source));
        let normalized;
        try {
          normalized = await decodeImage(captured.bytes, { name: captured.name, mimeType: 'image/png' });
          const image = validateNormalizedPng(normalized.bytes);
          imageTemplate = { mediaKind: 'image', name: captured.name, mimeType: 'image/png', sourceKind: 'user_upload',
            rawBytes: Buffer.from(normalized.bytes), rawDigest: sha(normalized.bytes), sourceDigest: captured.rawDigest,
            sourceByteLength: captured.rawByteLength, sourceMimeType: 'image/png', image: { width: image.width, height: image.height, normalizedByteLength: normalized.bytes.length },
            normalizationVersion: 1, sourceInfo: { sourceIdentity: captured.identity }, selectedAt: Date.now() };
          return { sourceByteLength: captured.rawByteLength, normalizedByteLength: normalized.bytes.length, sourceDigest: captured.rawDigest, normalizedDigest: imageTemplate.rawDigest, width: image.width, height: image.height };
        } finally { normalized?.release(); await captured.release(); }
      });
      await check('v1 to mixed v2 migration preserves text and exact encrypted backup', async () => {
        const f = await seed('mixed'); const before = await snapshot(f);
        const result = await add(f, [imageCapture()]); const imageRef = result.refs[0];
        assert.equal(result.storageMode, 'encrypted'); assert.equal(imageRef.refVersion, 2); assert.equal(imageRef.size, imageTemplate.sourceByteLength);
        const row = f.store.getRecord(imageRef.attachmentId, locator(f));
        for (const field of ['selectedChars', 'extractedChars', 'decodeVersion', 'extractVersion']) assert.ok(!Object.hasOwn(row, field));
        const backup = await fs.readFile(cacheFile(f, BACKUP)); assert.deepEqual(backup, f.original);
        assert.deepEqual(await fs.readFile(path.join(f.cache, 'blobs', f.textBlob)), f.originalText);
        const manifest = unpack(await fs.readFile(cacheFile(f, 'manifest.enc.json'))); assert.equal(manifest.formatVersion, 2); assert.equal(manifest.records.length, 2);
        const imageBlob = manifest.blobs.find(blob => blob.mediaKind === 'image');
        const packaged = await fs.readFile(path.join(f.cache, 'blobs', imageBlob.locator)); const plain = unpack(packaged);
        assert.equal(plain.formatVersion, 2); assert.equal(sha(Buffer.from(plain.rawBytesBase64, 'base64')), imageTemplate.rawDigest);
        assert.ok(!packaged.includes(imageTemplate.rawBytes)); assert.ok(!packaged.includes(Buffer.from('E6_STORAGE_SYNTHETIC_TEXT_CANARY')));
        await readable(f, f.textId, sha(textBytes)); await readable(f, imageRef.attachmentId, imageTemplate.rawDigest);
        const status = f.store.cacheStatus(), after = await snapshot(f);
        assert.equal(status.diskBytes, Object.values(after).reduce((sum, item) => sum + item.bytes, 0));
        assert.equal(status.encryptionEvidence, 'electron-win32-dpapi-length-bounds');
        const restart = { namespace: f.namespace, textId: f.textId, imageId: imageRef.attachmentId, imageDigest: imageTemplate.rawDigest, textDigest: sha(textBytes), textBlob: f.textBlob,
          originalTextCipherDigest: sha(f.originalText), backupCipherDigest: sha(f.original), source: path.join(root, 'synthetic-source.png'), sourceDigest: imageTemplate.sourceDigest };
        await fs.writeFile(path.join(root, 'restart-input.json'), JSON.stringify(restart));
        await close(f);
        await fs.writeFile(restart.source, 'SOURCE_REPLACED_AFTER_IMPORT_NOT_A_PNG');
        return { before, after, status, events: f.events, sourceOverwrittenAfterClose: true };
      });
      for (const point of ['backup-read', 'backup-write-verify', 'backup-publish', 'manifest-publish']) {
        await check(`interrupted migration at ${point} preserves v1 and retries`, async () => {
          let f = await seed(`interrupt-${point}`);
          if (point === 'backup-read') {
            await close(f); await fs.writeFile(cacheFile(f, BACKUP), f.original);
            f = { ...f, ...await open(f.name, { namespace: f.namespace }) };
          }
          f.control.point = point; f.control.armed = true;
          await assert.rejects(add(f, [imageCapture()]), error => error.code === 'ABORTED'); assert.equal(f.control.hits, 1);
          const afterAbort = await unchanged(f); assert.equal(f.store.cacheStatus().storageMode, 'encrypted');
          const events = [...f.events]; const result = await add(f, [imageCapture()]); assert.equal(result.storageMode, 'encrypted');
          assert.deepEqual(await fs.readFile(cacheFile(f, BACKUP)), f.original);
          assert.deepEqual(await fs.readFile(path.join(f.cache, 'blobs', f.textBlob)), f.originalText);
          await close(f); return { injection: 'ABORTED after real native checkpoint, not hard process kill', afterAbort, events };
        });
      }
      await check('insufficient 64 MiB migration headroom leaves all originals untouched', async () => {
        let f = await seed('quota'); await close(f);
        const initial = await snapshot(f); let remaining = LIMITS.MAX_CACHE_DISK_BYTES - 1024 - Object.values(initial).reduce((sum, item) => sum + item.bytes, 0);
        let index = 1;
        while (remaining > 0) {
          const size = Math.min(remaining, LIMITS.MAX_BLOB_PACKAGE_BYTES);
          const name = index.toString(16).padStart(32, '0') + '.enc.json'; index++;
          await fs.writeFile(path.join(f.cache, 'blobs', name), Buffer.alloc(size, 0x71), { flag: 'wx' }); remaining -= size;
        }
        const before = await snapshot(f); f = { ...f, ...await open(f.name, { namespace: f.namespace }) };
        assert.equal(f.store.cacheStatus().diskBytes, LIMITS.MAX_CACHE_DISK_BYTES - 1024);
        await assert.rejects(add(f, [imageCapture()]), error => error.code === 'ATTACHMENT_CACHE_LIMIT');
        assert.deepEqual(await snapshot(f), before); await unchanged(f); const status = f.store.cacheStatus(); await close(f);
        return { status, noBackupCreated: !Object.hasOwn(before, BACKUP), preservedFiles: Object.keys(before).length };
      });
      for (const kind of ['future-manifest', 'corrupt-manifest', 'backup-mismatch', 'future-backup', 'corrupt-old-blob', 'key-unavailable']) {
        await check(`${kind} remains intact with explicit memory degradation`, async () => {
          let f = await seed(kind); await close(f);
          if (kind === 'future-manifest') { const value = unpack(f.original); value.formatVersion = 77; await fs.writeFile(cacheFile(f, 'manifest.enc.json'), pack(value)); }
          if (kind === 'corrupt-manifest') await fs.writeFile(cacheFile(f, 'manifest.enc.json'), '{broken-package');
          if (kind === 'backup-mismatch') {
            const otherCipher = pack(unpack(f.original)); assert.notDeepEqual(otherCipher, f.original);
            await fs.writeFile(cacheFile(f, BACKUP), otherCipher); // Same v1 plaintext, different actual DPAPI ciphertext.
          }
          if (kind === 'future-backup') { const value = unpack(f.original); value.formatVersion = 77; await fs.writeFile(cacheFile(f, BACKUP), pack(value)); }
          if (kind === 'corrupt-old-blob') { const value = unpack(f.originalText); value.rawDigest = '0'.repeat(64); await fs.writeFile(path.join(f.cache, 'blobs', f.textBlob), pack(value)); }
          const before = await snapshot(f);
          const exercise = async () => {
            f = { ...f, ...await open(f.name) };
            if (f.store.cacheStatus().storageMode === 'memory') f.namespace = f.store.createNamespace({ sessionId: SESSION });
            const result = await add(f, [imageCapture()]); assert.equal(result.storageMode, 'memory');
            assert.equal(f.store.cacheStatus().durable, false); await readable(f, result.refs[0].attachmentId, imageTemplate.rawDigest);
            assert.deepEqual(await snapshot(f), before); const status = f.store.cacheStatus(); await close(f); return status;
          };
          const status = kind === 'key-unavailable'
            ? await patchSingleton('decryptString', () => { throw new Error('E6_INJECTED_DPAPI_KEY_UNAVAILABLE'); }, exercise)
            : await exercise();
          return { status, preserved: before, ...(kind === 'key-unavailable' ? { injection: 'Actual singleton decrypt API exception; not actual Windows profile/key destruction' } : {}) };
        });
      }
      await check('encryption-unavailable is explicitly memory-only and not durable', async () => {
        const result = await patchSingleton('isEncryptionAvailable', () => false, async () => {
          const f = await open('memory'); f.namespace = f.store.createNamespace({ sessionId: SESSION });
          assert.equal(f.store.cacheStatus().storageMode, 'memory'); const added = await add(f, [imageCapture()]);
          assert.equal(added.storageMode, 'memory'); await readable(f, added.refs[0].attachmentId, imageTemplate.rawDigest);
          assert.deepEqual(await snapshot(f), {}); const status = f.store.cacheStatus(); const managedEvents = f.events.length; await close(f);
          return { status, managedEvents };
        });
        const reopened = await open('memory'); assert.equal(reopened.store.cacheStatus().recordCount, 0); await close(reopened);
        return { ...result, restartRecordCount: 0, injection: 'Actual singleton availability API returns false; no mock encryption' };
      });
    } else {
      assert.equal(phase, 'restart');
      await check('cold Electron process reopens mixed cache without source grant/capture', async () => {
        const input = JSON.parse(await fs.readFile(path.join(root, 'restart-input.json'), 'utf8'));
        assert.notEqual(sha(await fs.readFile(input.source)), input.sourceDigest);
        const f = await open('mixed', { namespace: input.namespace, control: { forbidSource: true } });
        assert.equal(f.store.cacheStatus().storageMode, 'encrypted'); assert.equal(f.store.list(locator(f)).length, 2);
        await readable(f, input.textId, input.textDigest); await readable(f, input.imageId, input.imageDigest);
        assert.equal(sha(await fs.readFile(path.join(f.cache, 'blobs', input.textBlob))), input.originalTextCipherDigest);
        assert.equal(sha(await fs.readFile(cacheFile(f, BACKUP))), input.backupCipherDigest);
        assert.equal(f.control.sourceCalls, 0); const status = f.store.cacheStatus(); await close(f);
        return { sourceCalls: f.control.sourceCalls, sourceReplacementObserved: true, status, events: f.events };
      });
    }
    assert.equal(blockedNetwork.length, 0, 'No network request expected'); report.ok = true;
  } catch (error) {
    report.failure = { message: error.message, code: error.code, stack: error.stack }; process.exitCode = 1;
  } finally {
    imageTemplate?.rawBytes.fill(0);
    for (const store of openStores) try { await store.close(); } catch (error) { report.cleanupError = error.message; report.ok = false; }
    await fs.writeFile(path.join(root, `${phase}-report.json`), JSON.stringify(report, null, 2));
    if (!report.ok) console.error(JSON.stringify(report.failure || report.cleanupError));
    app.exit(report.ok ? 0 : 1);
  }
}

(phase ? electronPhase() : orchestrate()).catch(error => {
  console.error(error.stack || error); process.exitCode = 1;
  if (process.versions.electron) require('electron').app.exit(1);
});
