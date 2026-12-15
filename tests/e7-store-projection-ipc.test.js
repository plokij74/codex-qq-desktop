'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createAttachmentStore } = require('../src/ai/attachment-store');
const { createAttachmentBudget } = require('../src/ai/attachment-contract');
const { createStoreFixture, unitSafeStorage } = require('./helpers/e5-store-fixture');
const { buildAttachmentSelectionMessages } = require('../src/ai/attachment-projection');
const { createAttachmentIpcHandlers } = require('../src/ai/attachment-ipc');
const { createMessageV2, attachmentMetadataText, projectToStorageJson } = require('../src/ai/message-schema');
const zlib = require('node:zlib');
const { E7_LIMITS } = require('../src/ai/document-contract');

function makeRgbaPng1x1() {
  const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0); out.write(type, 4, 'ascii'); data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4); return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  const idat = zlib.deflateSync(Buffer.from([0, 20, 40, 60, 255]));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
const PNG_1X1 = makeRgbaPng1x1();

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function wrapReaderWithBackups(baseReader, cacheRoot) {
  const backupFiles = new WeakMap();
  return {
    ...baseReader,
    createManagedFile(scope, opts = {}) {
      if (opts.kind === 'backup' && /^manifest\.v[12]\.backup\.enc\.json$/.test(opts.locator || '')) {
        const handle = Object.freeze({});
        backupFiles.set(handle, { locator: opts.locator });
        return handle;
      }
      return baseReader.createManagedFile(scope, opts);
    },
    managedLocator(file) {
      return backupFiles.has(file) ? backupFiles.get(file).locator : baseReader.managedLocator(file);
    },
    async readManaged(file, opts) {
      if (backupFiles.has(file)) {
        const full = path.join(cacheRoot, backupFiles.get(file).locator);
        const raw = fs.readFileSync(full);
        const bytes = Buffer.alloc(raw.length);
        raw.copy(bytes);
        const st = fs.statSync(full);
        return { bytes, identity: { dev: String(st.dev), ino: String(st.ino), size: st.size, birthtimeMs: st.birthtimeMs }, release() {} };
      }
      return baseReader.readManaged(file, opts);
    },
    async atomicWriteManaged(file, bytes, opts = {}) {
      if (backupFiles.has(file)) {
        const full = path.join(cacheRoot, backupFiles.get(file).locator);
        await opts.verify?.({ bytes });
        await opts.beforeCommit?.();
        fs.mkdirSync(cacheRoot, { recursive: true });
        fs.writeFileSync(full, bytes);
        const st = fs.statSync(full);
        return { dev: String(st.dev), ino: String(st.ino), size: st.size, birthtimeMs: st.birthtimeMs };
      }
      return baseReader.atomicWriteManaged(file, bytes, opts);
    },
    async listManaged(scope, opts) {
      const items = await baseReader.listManaged(scope, opts);
      for (const name of ['manifest.v1.backup.enc.json', 'manifest.v2.backup.enc.json']) {
        const full = path.join(cacheRoot, name);
        if (fs.existsSync(full)) {
          const st = fs.statSync(full);
          items.push({ kind: 'backup', locator: name, size: st.size, identity: { dev: String(st.dev), ino: String(st.ino), size: st.size, birthtimeMs: st.birthtimeMs } });
        }
      }
      return items;
    },
  };
}

test('T8 Store v1 -> v2 -> v3 migration creates manifest.v2.backup.enc.json and persists E7 derived records across reload', async () => {
  const fixture = await createStoreFixture();
  const safeStorage = unitSafeStorage();
  const reader = wrapReaderWithBackups(fixture.reader, fixture.cacheRoot);
  const store = createAttachmentStore({ cacheRoot: fixture.cacheRoot, profileNamespace: 'prof_e7_mig', safeStorage, reader, budget: createAttachmentBudget() });
  try {
    await store.initialize();
    const ns = store.createNamespace({ sessionId: 'sess_mig' });
    // Step 1: Import E5 text (manifest v1)
    const textBytes = Buffer.from('Hello E5 text\n', 'utf8');
    await store.importBatch({
      namespace: ns.namespaceRef,
      sessionId: 'sess_mig',
      captures: [{
        name: 'readme.txt',
        mimeType: 'text/plain',
        sourceKind: 'user_upload',
        rawBytes: textBytes,
        rawDigest: sha256(textBytes),
        decodeVersion: 1,
        extractVersion: 1,
        extractedChars: 14,
        selectedChars: 14,
      }],
    });
    assert.equal(fs.existsSync(path.join(fixture.cacheRoot, 'manifest.v1.backup.enc.json')), false);

    // Step 2: Import E6 image (upgrades v1 -> v2 and writes manifest.v1.backup.enc.json)
    const pngBytes = Buffer.from(PNG_1X1);
    await store.importBatch({
      namespace: ns.namespaceRef,
      sessionId: 'sess_mig',
      captures: [{
        mediaKind: 'image',
        name: 'shot.png',
        mimeType: 'image/png',
        sourceKind: 'user_upload',
        rawBytes: pngBytes,
        rawDigest: sha256(pngBytes),
        sourceDigest: sha256(pngBytes),
        sourceByteLength: pngBytes.length,
        sourceMimeType: 'image/png',
        image: { width: 1, height: 1, normalizedByteLength: pngBytes.length },
        normalizationVersion: 1,
      }],
    });
    assert.equal(fs.existsSync(path.join(fixture.cacheRoot, 'manifest.v1.backup.enc.json')), true);
    assert.equal(fs.existsSync(path.join(fixture.cacheRoot, 'manifest.v2.backup.enc.json')), false);

    // Step 3: Import E7 derived document (upgrades v2 -> v3 and writes manifest.v2.backup.enc.json)
    const derivedDocText = Buffer.from('Quarterly revenue summary paragraph.', 'utf8');
    const docImport = await store.importBatch({
      namespace: ns.namespaceRef,
      sessionId: 'sess_mig',
      captures: [{
        mediaKind: 'document',
        format: 'docx',
        name: 'report.docx',
        mimeType: 'text/plain',
        sourceKind: 'user_upload',
        rawBytes: derivedDocText,
        rawDigest: sha256(derivedDocText),
        sourceDigest: sha256(Buffer.from('raw-docx-source')),
        sourceByteLength: 4096,
        sourceMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        parserVersion: E7_LIMITS.PARSER_VERSION,
        provenance: { limitations: ['external_links_ignored'] },
        extractedChars: derivedDocText.length,
        selectedChars: derivedDocText.length,
      }],
    });
    assert.equal(docImport.refs.length, 1);
    assert.equal(docImport.refs[0].refVersion, 3);
    assert.equal(docImport.refs[0].mediaKind, 'document');
    assert.equal(docImport.refs[0].format, 'docx');
    assert.deepEqual(docImport.refs[0].provenance.limitations, ['external_links_ignored']);
    assert.equal(fs.existsSync(path.join(fixture.cacheRoot, 'manifest.v2.backup.enc.json')), true);
    await store.close();

    // Step 4: Reopen store from disk and verify all 3 versions survive reload
    const reopened = createAttachmentStore({ cacheRoot: fixture.cacheRoot, profileNamespace: 'prof_e7_mig', safeStorage, reader, budget: createAttachmentBudget() });
    try {
      await reopened.initialize();
      const restored = reopened.getNamespace({ namespaceRef: ns.namespaceRef, sessionId: 'sess_mig' });
      const listed = reopened.list({ namespaceRef: restored.namespaceRef, sessionId: 'sess_mig' });
      assert.equal(listed.length, 3);
      assert.ok(listed.some((r) => r.refVersion === 1 && r.name === 'readme.txt'));
      assert.ok(listed.some((r) => r.refVersion === 2 && r.name === 'shot.png'));
      const e7Ref = listed.find((r) => r.refVersion === 3 && r.name === 'report.docx');
      assert.ok(e7Ref);
      assert.equal(e7Ref.mediaKind, 'document');
      assert.equal(e7Ref.format, 'docx');
      assert.deepEqual(e7Ref.provenance.limitations, ['external_links_ignored']);
    } finally {
      await reopened.close();
    }
  } finally {
    await fixture.cleanup();
  }
});

test('T8 Projection: injects non-forgeable provenance headers for E7 entries and preserves E5 legacy format', () => {
  const userMsg = createMessageV2({ role: 'user', content: '请总结这些材料' });
  const projected = buildAttachmentSelectionMessages([userMsg], [
    {
      kind: 'document',
      text: 'Q1!A1: Revenue\nQ1!B1: 42000',
      selected: { truncated: false, selectedBytes: 26, selectedChars: 26, rawByteLength: 26 },
      record: {
        attachmentId: 'att_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        refVersion: 3,
        mediaKind: 'document',
        format: 'xlsx',
        name: 'budget.xlsx',
        sourceByteLength: 5 * 1024 * 1024,
        provenance: { sheetNames: ['Q1'], cellRangeSummary: 'A1:B1', limitations: ['formulas_not_evaluated'] },
      },
    },
    {
      kind: 'archive_entry',
      text: 'archive entry body',
      selected: { truncated: false, selectedBytes: 18, selectedChars: 18, rawByteLength: 18 },
      record: {
        attachmentId: 'att_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        refVersion: 3,
        mediaKind: 'archive_entry',
        format: 'zip_entry',
        name: 'notes.txt',
        sourceByteLength: 1024,
        provenance: { containerName: 'bundle.zip', entryPath: 'docs/notes.txt' },
      },
    },
  ]);

  assert.equal(projected.length, 1);
  assert.match(projected[0].content, /\[来源: budget\.xlsx · 工作表 Q1 · A1:B1 · 单元格均为缓存值，未执行公式 · 局限: formulas_not_evaluated\]/);
  assert.match(projected[0].content, /\[来源: bundle\.zip -> docs\/notes\.txt · 已授权提取条目\]/);
  assert.match(projected[0].content, /Q1!A1: Revenue/);
});

test('T8/T9 IPC & Compact/Export privacy: E7 IPC allowlists fields and compact/storage never leaks derived content or paths', async () => {
  const mockService = {
    async inspectArchive() {
      return {
        ok: true,
        entryCount: 1,
        totalUncompressedBytes: 120,
        entries: [{
          entryId: 'e0',
          index: 0,
          path: 'notes.txt',
          compressedSize: 60,
          uncompressedSize: 120,
          selectable: true,
          blockedReason: '',
          scriptWarning: false,
          leakedHostPath: 'C:\\Users\\secret\\bundle.zip',
        }],
      };
    },
    async extractArchive() {
      return {
        ok: true,
        refs: [{
          refVersion: 3,
          attachmentId: 'att_cccccccccccccccccccccccccccccccc',
          name: 'notes.txt',
          mimeType: 'text/plain',
          sourceKind: 'archive_extract',
          mediaKind: 'archive_entry',
          format: 'zip_entry',
          byteLength: 120,
          status: 'ready',
          storageMode: 'encrypted',
          refGeneration: 1,
          provenance: { containerName: 'bundle.zip', entryPath: 'notes.txt' },
        }],
      };
    },
  };

  const { handlers } = createAttachmentIpcHandlers({ service: mockService });
  const env = { sessionId: 'sess_1', attachmentSessionBindingId: 'bind_1', clientRequestId: 'req_1', attachmentId: 'att_1' };
  const inspected = await handlers['attachments:inspectArchive']({}, env);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.entries[0].path, 'notes.txt');
  assert.equal(inspected.entries[0].leakedHostPath, undefined);

  // Unknown field must be rejected by strict IPC allowlist
  const bad = await handlers['attachments:inspectArchive']({}, { ...env, secretPath: 'C:\\Windows\\win.ini' });
  assert.equal(bad.ok, false);

  const extracted = await handlers['attachments:extractArchive']({}, { ...env, entryIds: ['e0'] });
  assert.equal(extracted.ok, true);
  assert.equal(extracted.refs[0].refVersion, 3);
  assert.equal(extracted.refs[0].provenance.containerName, 'bundle.zip');

  // T9: Storage JSON and compact metadata text never contain derived body or local path
  const msg = createMessageV2({
    role: 'user',
    parts: [
      { type: 'text', text: 'check this' },
      { type: 'attachment_ref', ...extracted.refs[0] },
    ],
  });
  const storedJson = JSON.stringify(projectToStorageJson(msg));
  assert.ok(!storedJson.includes('C:\\Users'));
  assert.ok(storedJson.includes('"refVersion":3'));
  const metaText = attachmentMetadataText(extracted.refs[0]);
  assert.match(metaText, /\[派生附件: notes\.txt/);
  assert.match(metaText, /bundle\.zip -> notes\.txt/);
});
