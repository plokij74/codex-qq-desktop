'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOfficeDocument, parsePdfDocument } = require('../src/ai/document-adapters');
const { inspectZipArchive, extractZipEntries } = require('../src/ai/archive-safety');
const { recognizeImageOcr } = require('../src/ai/ocr-adapter');
const { inspectMediaFile, checkMediaCapabilityGate } = require('../src/ai/media-adapter');
const { buildZip, buildDocx, buildXlsx, buildPptx, buildPdf, buildWav, buildMp4, buildWebm } = require('./helpers/e7-fixtures');

const isWindows = process.platform === 'win32';

test('T3 Office adapters: docx/xlsx/pptx normal parsing, provenance, and macro/XXE/external-link blocking', { skip: !isWindows }, async () => {
  // Normal DOCX + external link ignored
  const docx = await parseOfficeDocument(buildDocx({ externalLink: true }), { format: 'docx' });
  assert.ok(docx.text.includes('Project Plan'));
  assert.ok(docx.text.includes('| Latency | 12ms |'));
  assert.ok(docx.provenance.limitations?.includes('external_links_ignored'));

  // XXE blocked
  await assert.rejects(() => parseOfficeDocument(buildDocx({ xxe: true }), { format: 'docx' }), (e) => e.code === 'ATTACHMENT_DOCUMENT_CORRUPT');

  // Macro blocked
  await assert.rejects(() => parseOfficeDocument(buildDocx({ macro: true }), { format: 'docx' }), (e) => e.code === 'ATTACHMENT_DOCUMENT_MACRO_BLOCKED');

  // Legacy OLE blocked; Encrypted OLE rejected as encrypted
  const ole = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(64)]);
  await assert.rejects(() => parseOfficeDocument(ole, { format: 'docx' }), (e) => e.code === 'ATTACHMENT_DOCUMENT_UNSUPPORTED');
  const encOle = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.from('EncryptedPackage', 'ascii')]);
  await assert.rejects(() => parseOfficeDocument(encOle, { format: 'docx' }), (e) => e.code === 'ATTACHMENT_DOCUMENT_ENCRYPTED');

  // Normal XLSX with formula cached value
  const xlsx = await parseOfficeDocument(buildXlsx(), { format: 'xlsx' });
  assert.ok(xlsx.text.includes('[工作表: Q4]'));
  assert.ok(xlsx.text.includes('Q4!B2: 1250'));
  assert.deepEqual(xlsx.provenance.sheetNames, ['Q4']);
  assert.ok(xlsx.provenance.limitations?.includes('formulas_not_evaluated'));

  // Normal PPTX with speaker notes
  const pptx = await parseOfficeDocument(buildPptx(), { format: 'pptx' });
  assert.ok(pptx.text.includes('[幻灯片 1]'));
  assert.ok(pptx.text.includes('Isolated Worker'));
  assert.ok(pptx.text.includes('Mention LPAC boundary'));
  assert.equal(pptx.provenance.slideCount, 1);
  assert.equal(pptx.provenance.hasNotes, true);
});

test('T4 Archive safety: two-phase inspect & extract blocks traversal, symlink, encrypted, nested zip, and bombs', { skip: !isWindows }, async () => {
  const zip = buildZip([
    { name: 'logs/app.txt', data: 'service ok\nline 2', compress: true },
    { name: '../escape.txt', data: 'evil' },
    { name: 'link.txt', data: 'target', externalAttr: (0xA1FF << 16) }, // Unix S_IFLNK
    { name: 'secret.txt', data: 'enc', flags: 1 }, // encrypted flag
    { name: 'inner.zip', data: 'PK\x03\x04nested' },
    { name: 'run.ps1', data: 'Write-Host hi' },
  ]);

  const inspected = await inspectZipArchive(zip);
  assert.equal(inspected.entryCount, 6);
  const byPath = new Map(inspected.entries.map(e => [e.entryId, e]));
  assert.equal(byPath.get('e0').selectable, true);
  assert.equal(byPath.get('e0').path, 'logs/app.txt');
  assert.equal(byPath.get('e1').blockedReason, 'traversal_blocked');
  assert.equal(byPath.get('e2').blockedReason, 'traversal_blocked');
  assert.equal(byPath.get('e3').blockedReason, 'encrypted_blocked');
  assert.equal(byPath.get('e4').blockedReason, 'nested_archive_blocked');
  assert.equal(byPath.get('e5').selectable, true);
  assert.equal(byPath.get('e5').scriptWarning, true);

  // Explicit extract of safe entry succeeds
  const extracted = await extractZipEntries(zip, { entryIds: ['e0'] });
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].path, 'logs/app.txt');
  assert.equal(extracted[0].bytes.toString('utf8'), 'service ok\nline 2');

  // Extracting blocked entries fails closed with exact error codes
  await assert.rejects(() => extractZipEntries(zip, { entryIds: ['e1'] }), (e) => e.code === 'ATTACHMENT_ARCHIVE_TRAVERSAL');
  await assert.rejects(() => extractZipEntries(zip, { entryIds: ['e2'] }), (e) => e.code === 'ATTACHMENT_ARCHIVE_TRAVERSAL');
  await assert.rejects(() => extractZipEntries(zip, { entryIds: ['e3'] }), (e) => e.code === 'ATTACHMENT_ARCHIVE_ENCRYPTED');
  await assert.rejects(() => extractZipEntries(zip, { entryIds: ['e4'] }), (e) => e.code === 'ATTACHMENT_ARCHIVE_BOMB');

  // Zip bomb (>50:1 ratio) blocked
  const bomb = buildZip([{ name: 'zeros.txt', data: Buffer.alloc(1024 * 1024, 0), compress: true }]);
  const bombInspect = await inspectZipArchive(bomb);
  assert.equal(bombInspect.entries[0].blockedReason, 'bomb_blocked');
  await assert.rejects(() => extractZipEntries(bomb, { entryIds: ['e0'] }), (e) => e.code === 'ATTACHMENT_ARCHIVE_BOMB');
});

test('T5 PDF adapter: plain & FlateDecode text, page provenance, encryption/JS rejection, scanned detection, >50 page limit', { skip: !isWindows }, async () => {
  const plain = await parsePdfDocument(buildPdf({ compress: false }));
  assert.ok(plain.text.includes('Hello PDF Page 1'));
  assert.ok(plain.text.includes('Second Page Value 9876'));
  assert.equal(plain.provenance.pageCount, 2);
  assert.equal(plain.scannedSuspected, false);

  const flate = await parsePdfDocument(buildPdf({ compress: true }));
  assert.ok(flate.text.includes('Hello PDF Page 1'));

  const scanned = await parsePdfDocument(buildPdf({ pages: [''], scanned: true }));
  assert.equal(scanned.textEmpty, true);
  assert.equal(scanned.scannedSuspected, true);
  assert.ok(scanned.provenance.limitations?.includes('scanned_page_detected'));

  await assert.rejects(() => parsePdfDocument(buildPdf({ encrypt: true })), (e) => e.code === 'ATTACHMENT_DOCUMENT_ENCRYPTED');
  await assert.rejects(() => parsePdfDocument(buildPdf({ js: true })), (e) => e.code === 'ATTACHMENT_DOCUMENT_CORRUPT');

  const tooMany = buildPdf({ pages: Array.from({ length: 55 }, (_, i) => `Page ${i + 1}`) });
  await assert.rejects(() => parsePdfDocument(tooMany), (e) => e.code === 'ATTACHMENT_DOCUMENT_LIMIT');
});

test('T6 OCR adapter: executes in LPAC worker and returns OCR empty/unavailable cleanly without external calls', { skip: !isWindows }, async () => {
  // 1x1 solid PNG has no text -> must return ATTACHMENT_OCR_EMPTY (if WinRT OCR works in LPAC) or ATTACHMENT_OCR_UNAVAILABLE (fail-closed)
  const { decodeImage } = require('../src/ai/image-decoder');
  // Create a valid 16x16 white PNG via raw PNG builder or minimal valid PNG
  const zlib = require('node:zlib');
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[i] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const cBuf = Buffer.alloc(4); cBuf.writeUInt32BE(crc(body), 0);
    return Buffer.concat([len, body, cBuf]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = Buffer.alloc(16 * (1 + 16 * 4), 255);
  for (let y = 0; y < 16; y++) rows[y * (1 + 64)] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = await decodeImage(png);
  try {
    await assert.rejects(
      () => recognizeImageOcr(decoded.bytes),
      (e) => e.code === 'ATTACHMENT_OCR_EMPTY' || e.code === 'ATTACHMENT_OCR_UNAVAILABLE'
    );
  } finally {
    decoded.release();
  }
});

test('T7 Media adapter: wav/mp4/webm container inspection, duration limit, and capability gates', { skip: !isWindows }, async () => {
  const wav = await inspectMediaFile(buildWav({ durationMs: 2000 }), { format: 'wav' });
  assert.equal(wav.hasAudio, true);
  assert.ok(wav.durationMs >= 1900 && wav.durationMs <= 2100);

  const mp4 = await inspectMediaFile(buildMp4({ durationMs: 5000, video: true }), { format: 'mp4' });
  assert.equal(mp4.hasVideo, true);
  assert.equal(mp4.durationMs, 5000);

  const webm = await inspectMediaFile(buildWebm({ durationMs: 4000 }), { format: 'webm' });
  assert.equal(webm.hasVideo, true);
  assert.equal(webm.durationMs, 4000);

  // Over 10-minute duration limit rejected
  await assert.rejects(() => inspectMediaFile(buildWav({ durationMs: 700000 }), { format: 'wav' }), (e) => e.code === 'ATTACHMENT_MEDIA_DURATION_LIMIT');
  await assert.rejects(() => inspectMediaFile(buildMp4({ durationMs: 700000 }), { format: 'mp4' }), (e) => e.code === 'ATTACHMENT_MEDIA_DURATION_LIMIT');

  // Spoofed container magic rejected
  await assert.rejects(() => inspectMediaFile(Buffer.from('NOT_A_WAV_FILE_12345'), { format: 'wav' }), (e) => e.code === 'ATTACHMENT_MEDIA_UNSUPPORTED');

  // Capability gates
  assert.throws(
    () => checkMediaCapabilityGate({ mediaKind: 'audio', profile: { capabilities: { audioTranscription: false } }, allowTranscription: true }),
    (e) => e.code === 'ATTACHMENT_MEDIA_UNSUPPORTED'
  );
  assert.throws(
    () => checkMediaCapabilityGate({ mediaKind: 'video', profile: { capabilities: { vision: false } }, hasKeyframes: true }),
    (e) => e.code === 'ATTACHMENT_MEDIA_UNSUPPORTED'
  );
  assert.deepEqual(
    checkMediaCapabilityGate({ mediaKind: 'audio', profile: { capabilities: { audioTranscription: true } }, allowTranscription: true }),
    { canTranscribe: true, canSendRaw: false }
  );
});
