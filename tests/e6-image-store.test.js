'use strict';

// Real store, bounded marked unit safeStorage + managed-IO fixture only.
// These tests make NO Electron/DPAPI/native decoder or same-handle OS claim.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { createAttachmentStore } = require('../src/ai/attachment-store');
const { createAttachmentBudget, LIMITS } = require('../src/ai/attachment-contract');
const { IMAGE_LIMITS } = require('../src/ai/image-contract');
const { createStoreFixture, unitSafeStorage, capture, digest, envelope, unpack } = require('./helpers/e5-store-fixture');
const BACKUP = 'manifest.v1.backup.enc.json';
const code = value => ({ code: value });
const fail = value => Object.assign(new Error(value), { code: value });

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, bytes) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length); result.write(type, 4, 'ascii'); bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4); return result;
}
function png({ width = 1, height = 1, color = 20, byteLength } = {}) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const pixels = Buffer.alloc((width * 4 + 1) * height, color);
  for (let y = 0; y < height; y++) pixels[y * (width * 4 + 1)] = 0;
  let data = zlib.deflateSync(pixels);
  // Size-bound tests exercise the store's independent structural validator,
  // not WIC decoding. Ordinary fixtures above contain real RGBA scanlines.
  if (byteLength) { const padded = Buffer.alloc(byteLength - 57); data.copy(padded); data = padded; }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}
function imageCapture(extras = {}, rawBytes = png()) {
  return { mediaKind: 'image', name: 'fixture.jpg', mimeType: 'image/png', sourceKind: 'user_upload', rawBytes,
    rawDigest: digest(rawBytes), sourceDigest: digest(Buffer.from('original JPEG fixture')), sourceByteLength: 123,
    sourceMimeType: 'image/jpeg', image: { width: 1, height: 1, normalizedByteLength: rawBytes.length }, normalizationVersion: 1, ...extras };
}

// Extend only the test fixture with the SINGLE agreed managed backup name.
// Production reader/native ownership stays with the parent/native agent.
async function fixture(options = {}) {
  const f = await createStoreFixture(options), base = f.reader, scopes = new WeakSet(), files = new WeakMap();
  const backupPath = path.join(f.cacheRoot, BACKUP);
  const identity = info => `${info.dev}:${info.ino}:${info.birthtimeMs}`;
  const checked = signal => { if (signal?.aborted) throw fail('ABORTED'); };
  const reader = { ...base,
    async createManagedScope(...args) { const scope = await base.createManagedScope(...args); scopes.add(scope); return scope; },
    createManagedFile(scope, request) {
      if (request.kind !== 'backup') return base.createManagedFile(scope, request);
      if (!scopes.has(scope) || request.locator !== BACKUP) throw fail('ATTACHMENT_READ_DENIED');
      const file = Object.freeze({}); files.set(file, { expectedIdentity: request.expectedIdentity }); return file;
    },
    managedLocator(file) { return files.has(file) ? BACKUP : base.managedLocator(file); },
    async readManaged(file, options = {}) {
      if (!files.has(file)) return base.readManaged(file, options);
      checked(options.signal);
      const info = await fs.stat(backupPath), expected = files.get(file).expectedIdentity;
      if (expected && expected !== identity(info) || info.size > LIMITS.MAX_MANIFEST_PACKAGE_BYTES) throw fail('ATTACHMENT_CORRUPT');
      const hold = options.work?.reserve(info.size);
      try {
        const input = await fs.readFile(backupPath), bytes = Buffer.alloc(input.length); input.copy(bytes);
        return { bytes, identity: identity(info), release() { hold?.release(); } };
      } catch (e) { hold?.release(); throw e; }
    },
    async atomicWriteManaged(file, bytes, options = {}) {
      if (!files.has(file)) return base.atomicWriteManaged(file, bytes, options);
      checked(options.signal); await f.hooks.backup?.('write', bytes);
      // Fixture stages on the same filesystem and verifies the actual readback.
      const stage = path.join(f.cacheRoot, 'blobs', '.stage-' + 'e'.repeat(32) + '.enc.json');
      await fs.mkdir(path.dirname(stage), { recursive: true });
      let committed = false;
      try {
        await fs.writeFile(stage, bytes, { flag: 'wx' });
        const hold = options.work?.reserve(bytes.length);
        try { await options.verify?.({ bytes: await fs.readFile(stage) }); } finally { hold?.release(); }
        await f.hooks.backup?.('verified', bytes); checked(options.signal); await options.beforeCommit?.();
        try { await fs.stat(backupPath); throw fail('ATTACHMENT_SOURCE_CHANGED'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        await fs.rename(stage, backupPath); committed = true;
        const value = identity(await fs.stat(backupPath)); files.get(file).expectedIdentity = value;
        f.events.push({ op: 'commit', locator: BACKUP, bytes: bytes.length }); return value;
      } finally {
        if (!committed) { assert.equal(path.dirname(stage), path.join(f.cacheRoot, 'blobs')); await fs.unlink(stage).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
      }
    },
    async deleteManaged(file, options) { if (files.has(file)) throw new Error('Backup must never be automatically deleted'); return base.deleteManaged(file, options); },
    async listManaged(scope, options = {}) {
      const list = await base.listManaged(scope, options);
      try { const info = await fs.stat(backupPath); list.push({ kind: 'backup', locator: BACKUP, identity: identity(info), size: info.size }); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (list.length > options.maxEntries) throw fail('ATTACHMENT_CACHE_LIMIT'); return list;
    },
  };
  return { ...f, reader, backupPath };
}
async function setup(t, options = {}) {
  const f = await fixture(options), budget = createAttachmentBudget();
  const store = createAttachmentStore({ cacheRoot: f.cacheRoot, profileNamespace: 'profile-unit', safeStorage: f.safeStorage, reader: f.reader, budget });
  t.after(async () => { await store.close(); await f.cleanup(); });
  await store.initialize(); const namespace = store.createNamespace({ sessionId: 'session-unit' });
  return { ...f, store, budget, namespace };
}
const add = (f, captures, options) => f.store.importBatch({ namespace: f.namespace, sessionId: 'session-unit', captures }, options);
async function reopen(t, f, safeStorage = f.safeStorage) {
  await f.store.close(); const budget = createAttachmentBudget();
  const store = createAttachmentStore({ cacheRoot: f.cacheRoot, profileNamespace: 'profile-unit', safeStorage, reader: f.reader, budget });
  t.after(() => store.close()); await store.initialize(); return { ...f, store, budget };
}
const manifest = async f => fs.readFile(path.join(f.cacheRoot, 'manifest.enc.json'));

test('image records contain normalized PNG only, public source size and no fake text fields; restart reads mixed versions', async t => {
  const f = await setup(t), raw = png(), original = Buffer.from('PRIVATE ORIGINAL SOURCE');
  const text = (await add(f, [capture('legacy text')])).refs[0];
  const oldManifest = await manifest(f), oldBlob = (await f.diskFiles()).find(file => file.path.includes('blobs'));
  const image = imageCapture({ sourceByteLength: original.length, sourceDigest: digest(original) }, raw);
  const result = await add(f, [image]); assert.equal(result.storageMode, 'encrypted');
  const ref = result.refs[0], row = f.store.getRecord(ref.attachmentId, f.namespace);
  assert.equal(ref.refVersion, 2); assert.equal(ref.size, original.length); assert.equal(ref.mimeType, 'image/png');
  assert.deepEqual(ref.budget, { kind: 'image', imageCount: 1 }); assert.deepEqual(ref.image, image.image);
  for (const key of ['selectedChars', 'extractedChars', 'decodeVersion', 'extractVersion']) assert.equal(Object.hasOwn(row, key), false);
  assert.equal(row.sourceDigest, image.sourceDigest); assert.equal(row.rawDigest, digest(raw)); assert.equal(row.rawByteLength, raw.length);
  assert.deepEqual(await fs.readFile(f.backupPath), oldManifest); assert.deepEqual(await fs.readFile(oldBlob.path), oldBlob.bytes);
  const state = unpack(f.safeStorage, await manifest(f)); assert.equal(state.formatVersion, 2);
  assert.deepEqual(state.records.map(r => r.recordVersion), [1, 2]);
  for (const file of await f.diskFiles()) {
    const outer = JSON.parse(file.bytes); assert.equal(outer.formatVersion, 1); assert.equal(outer.cipher, 'electron-safeStorage');
    assert.equal(file.bytes.includes(raw), false); assert.equal(file.bytes.includes(original), false);
    const inner = unpack(f.safeStorage, file.bytes);
    if (inner.mediaKind === 'image') {
      assert.equal(inner.formatVersion, 2); assert.deepEqual(Buffer.from(inner.rawBytesBase64, 'base64'), raw);
      assert.equal(Object.hasOwn(inner, 'sourceDigest'), false); assert.equal(Object.hasOwn(inner, 'decodeVersion'), false);
    }
  }
  const expectedDisk = (await f.diskFiles()).reduce((sum, file) => sum + file.bytes.length, 0);
  assert.equal(f.store.cacheStatus().diskBytes, expectedDisk);
  const cold = await reopen(t, f); assert.equal(cold.store.cacheStatus().storageMode, 'encrypted');
  for (const [id, expected] of [[text.attachmentId, Buffer.from('legacy text')], [ref.attachmentId, raw]]) {
    const read = await cold.store.read(id, f.namespace); assert.deepEqual(read.bytes, expected); await read.release();
  }
  assert.equal(cold.store.list(f.namespace)[1].refVersion, 2);
  assert.equal(cold.budget.snapshot().workBytes, 0);
});

test('typed dedupe ignores source digest, never shares image with text and preserves owner isolation', async t => {
  const f = await setup(t), raw = png(), image = imageCapture({}, raw);
  const first = await add(f, [image, { ...image, sourceDigest: digest(Buffer.from('different original')), sourceByteLength: 321 }, capture(raw)]);
  const rows = first.refs.map(ref => f.store.getRecord(ref.attachmentId, f.namespace));
  assert.equal(rows[0].blobKey, rows[1].blobKey); assert.notEqual(rows[0].blobKey, rows[2].blobKey);
  assert.equal(first.refs[1].size, 321); assert.equal(f.store.cacheStatus().blobCount, 2);
  const foreign = f.store.createNamespace({ sessionId: 'foreign' });
  await assert.rejects(f.store.read(first.refs[0].attachmentId, foreign), code('ATTACHMENT_REFERENCE_INVALID'));
  await f.store.deleteCopy(first.refs[0].attachmentId, f.namespace);
  const read = await f.store.read(first.refs[1].attachmentId, f.namespace); assert.deepEqual(read.bytes, raw); await read.release();
});

test('explicit memory image mode performs no managed IO and does not survive restart', async t => {
  const f = await setup(t, { safeStorage: unitSafeStorage({ available: false }) });
  const ref = (await add(f, [imageCapture()])).refs[0]; assert.equal(ref.storageMode, 'memory'); assert.equal(f.events.length, 0);
  const read = await f.store.read(ref.attachmentId, f.namespace); assert.deepEqual(read.bytes, png()); await read.release();
  const cold = await reopen(t, f); assert.equal(cold.store.cacheStatus().recordCount, 0); assert.equal(cold.events.length, 0);
});

test('image validation rejects text-only fields, invalid PNG, source limits, normalized metadata and unknown version before IO', async t => {
  const f = await setup(t); const count = f.events.length;
  for (const [extra, expected] of [
    [{ selectedChars: 0 }, 'ATTACHMENT_REFERENCE_INVALID'], [{ decodeVersion: 1 }, 'ATTACHMENT_REFERENCE_INVALID'],
    [{ normalizationVersion: 2 }, 'ATTACHMENT_CORRUPT'], [{ sourceByteLength: LIMITS.MAX_FILE_BYTES + 1 }, 'ATTACHMENT_FILE_LIMIT'],
    [{ image: { width: 1, height: 1, normalizedByteLength: 1 } }, 'ATTACHMENT_CORRUPT'],
    [{ sourceMimeType: 'image/gif' }, 'ATTACHMENT_IMAGE_INVALID'],
  ]) await assert.rejects(add(f, [imageCapture(extra)]), code(expected));
  const raw = png(); raw[40] ^= 1;
  await assert.rejects(add(f, [imageCapture({}, raw)]), code('ATTACHMENT_IMAGE_INVALID'));
  await assert.rejects(add(f, Array.from({ length: 5 }, () => imageCapture())), code('ATTACHMENT_IMAGE_LIMIT'));
  assert.equal(f.events.length, count); assert.equal(f.store.cacheStatus().recordCount, 0);
});

test('normalized PNG batch exact 2MiB allowed, +1 denied; original source batch still 8MiB', async t => {
  const f = await setup(t, { safeStorage: unitSafeStorage({ available: false }) });
  const raw = png({ byteLength: IMAGE_LIMITS.MAX_SELECTION_PNG_BYTES / 2 });
  await add(f, [imageCapture({}, raw), imageCapture({}, raw)]);
  await assert.rejects(add(f, [imageCapture({}, raw), imageCapture({}, raw), imageCapture()]), code('ATTACHMENT_IMAGE_LIMIT'));
  const small = imageCapture({ sourceByteLength: LIMITS.MAX_FILE_BYTES });
  await add(f, [small, small, small, small]);
  await assert.rejects(add(f, [small, small, small, small, capture('x')]), code('ATTACHMENT_SELECTION_LIMIT'));
  assert.equal(f.budget.snapshot().workBytes, 0);
});

for (const phase of ['backup-write', 'backup-verified', 'manifest-rename']) test(`migration ${phase} interruption keeps exact v1 originals and allows explicit retry only`, async t => {
  const hooks = {}, f = await setup(t, { hooks });
  const oldRef = (await add(f, [capture('before migration')])).refs[0], before = await manifest(f);
  const oldFiles = await f.diskFiles(); const controller = new AbortController();
  if (phase.startsWith('backup')) hooks.backup = async step => { if (`backup-${step}` === phase) controller.abort(); };
  else hooks.rename = async ({ locator }) => { if (locator === 'manifest.enc.json') controller.abort(); };
  await assert.rejects(add(f, [imageCapture()], { signal: controller.signal }), code('ABORTED'));
  assert.deepEqual(await manifest(f), before);
  for (const file of oldFiles) assert.deepEqual(await fs.readFile(file.path), file.bytes);
  assert.equal(f.store.cacheStatus().recordCount, 1); assert.equal(f.store.cacheStatus().reservedDiskBytes, 0);
  assert.equal(f.budget.snapshot().workBytes, 0); assert.equal(f.budget.snapshot().activeWork, 0);
  hooks.backup = hooks.rename = undefined;
  const cold = await reopen(t, f); assert.equal(cold.store.list(f.namespace)[0].attachmentId, oldRef.attachmentId);
  const result = await add(cold, [imageCapture()]); assert.equal(result.storageMode, 'encrypted');
  assert.deepEqual(await fs.readFile(f.backupPath), before); assert.equal(unpack(f.safeStorage, await manifest(f)).formatVersion, 2);
});

test('migration never overwrites a mismatched/future backup and corrupt old blobs are not migrated', async t => {
  for (const cause of ['backup', 'blob']) {
    const f = await setup(t); await add(f, [capture('old source')]); const before = await manifest(f);
    let protectedPath, original;
    if (cause === 'backup') { protectedPath = f.backupPath; original = envelope(f.safeStorage, { formatVersion: 99 }); await fs.writeFile(protectedPath, original); }
    else {
      const file = (await f.diskFiles()).find(file => file.path.includes('blobs')); protectedPath = file.path;
      const inner = unpack(f.safeStorage, file.bytes); inner.rawDigest = '0'.repeat(64);
      original = envelope(f.safeStorage, inner); assert.equal(original.length, file.bytes.length); await fs.writeFile(protectedPath, original);
    }
    const cold = await reopen(t, f);
    const result = await add(cold, [imageCapture()]); assert.equal(result.storageMode, 'memory');
    assert.deepEqual(await fs.readFile(protectedPath), original); assert.deepEqual(await manifest(f), before);
  }
});

for (const cause of ['future', 'corrupt', 'key']) test(`${cause} image manifest preserves originals and never auto-restores the v1 backup`, async t => {
  const f = await setup(t); await add(f, [capture('old')]); await add(f, [imageCapture()]);
  if (cause === 'future') { const state = unpack(f.safeStorage, await manifest(f)); state.formatVersion = 9; await f.writePackage('manifest.enc.json', envelope(f.safeStorage, state)); }
  if (cause === 'corrupt') await f.writePackage('manifest.enc.json', Buffer.from('CORRUPT FUTURE ORIGINAL'));
  const originals = await f.diskFiles(), cold = await reopen(t, f, cause === 'key' ? unitSafeStorage() : f.safeStorage);
  assert.equal(cold.store.cacheStatus().storageMode, 'memory'); assert.equal(cold.store.cacheStatus().recordCount, 0);
  const ns = cold.store.createNamespace({ sessionId: 'new-session' });
  await cold.store.importBatch({ namespace: ns, sessionId: 'new-session', captures: [imageCapture()] });
  for (const file of originals) assert.deepEqual(await fs.readFile(file.path), file.bytes);
});

test('backup counts against unchanged 64MiB disk bound and insufficient headroom never migrates v1', async t => {
  const f = await setup(t); await add(f, [capture('quota origin')]); const before = await manifest(f);
  const files = await f.diskFiles(); let remaining = LIMITS.MAX_CACHE_DISK_BYTES - files.reduce((n, file) => n + file.bytes.length, 0) - 1024;
  for (let index = 0; remaining > 0; index++) {
    const length = Math.min(remaining, LIMITS.MAX_BLOB_PACKAGE_BYTES), id = index.toString(16).padStart(32, 'a');
    await f.writePackage(`blobs/${id}.enc.json`, Buffer.alloc(length, 120)); remaining -= length;
  }
  const cold = await reopen(t, f); assert.equal(cold.store.cacheStatus().storageMode, 'encrypted');
  await assert.rejects(add(cold, [imageCapture()]), code('ATTACHMENT_CACHE_LIMIT'));
  assert.deepEqual(await manifest(f), before); await assert.rejects(fs.stat(f.backupPath), { code: 'ENOENT' });
  assert.equal(cold.store.cacheStatus().reservedDiskBytes, 0); assert.equal(cold.budget.snapshot().workBytes, 0);
});
