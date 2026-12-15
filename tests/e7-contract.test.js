'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ATTACHMENT_ERRORS,
  SOURCE_KINDS,
  publicAttachmentRef,
  normalizePublicAttachment,
  publicAttachmentError,
} = require('../src/ai/attachment-contract');
const {
  E7_LIMITS,
  validateArchiveEntryPath,
  normalizeProvenance,
  formatProvenanceHeader,
  classifyE7Extension,
} = require('../src/ai/document-contract');
const { normalizeAttachmentRef, attachmentMetadataText } = require('../src/ai/message-schema');
const { CAPABILITY_NAMES } = require('../src/ai/model-profiles');

test('E7 contract exposes all required error codes, refVersion 3, and audioTranscription capability', () => {
  const requiredCodes = [
    'ATTACHMENT_DOCUMENT_UNSUPPORTED', 'ATTACHMENT_DOCUMENT_MACRO_BLOCKED', 'ATTACHMENT_DOCUMENT_ENCRYPTED',
    'ATTACHMENT_DOCUMENT_CORRUPT', 'ATTACHMENT_DOCUMENT_LIMIT', 'ATTACHMENT_ARCHIVE_TRAVERSAL',
    'ATTACHMENT_ARCHIVE_BOMB', 'ATTACHMENT_ARCHIVE_ENCRYPTED', 'ATTACHMENT_OCR_UNAVAILABLE',
    'ATTACHMENT_OCR_EMPTY', 'ATTACHMENT_MEDIA_UNSUPPORTED', 'ATTACHMENT_MEDIA_DURATION_LIMIT',
    'ATTACHMENT_PARSER_UNAVAILABLE', 'ATTACHMENT_PARSE_TIMEOUT',
  ];
  for (const code of requiredCodes) {
    assert.ok(Object.hasOwn(ATTACHMENT_ERRORS, code), `missing error code ${code}`);
    const pub = publicAttachmentError({ code, message: 'C:\\secret\\path.pdf' });
    assert.equal(pub.code, code);
    assert.ok(!pub.safeMessage.includes('secret'));
  }
  assert.ok(SOURCE_KINDS.includes('archive_extract'));
  assert.ok(CAPABILITY_NAMES.includes('audioTranscription'));
  assert.equal(E7_LIMITS.MAX_DOCUMENT_BYTES, 10 * 1024 * 1024);
  assert.equal(E7_LIMITS.MAX_ARCHIVE_BYTES, 16 * 1024 * 1024);
  assert.equal(E7_LIMITS.MAX_MEDIA_BYTES, 25 * 1024 * 1024);
  assert.equal(E7_LIMITS.MAX_ARCHIVE_RATIO, 50);
  assert.equal(E7_LIMITS.MAX_MEDIA_DURATION_MS, 600000);
});

test('refVersion 3 normalizes provenance safely and rejects forged/invalid shapes', () => {
  const valid = normalizePublicAttachment({
    refVersion: 3,
    attachmentId: 'att_' + 'a'.repeat(32),
    name: 'C:\\Users\\me\\budget.xlsx',
    mediaKind: 'document',
    format: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size: 12345,
    source: 'user_upload',
    status: 'ready',
    storageMode: 'encrypted',
    provenance: {
      sheetNames: ['Q4'],
      cellRangeSummary: 'A1:B2',
      limitations: ['formulas_not_evaluated', 'fake_untrusted_code'],
      entryPath: '../evil.txt',
    },
    budget: { selectedChars: 120 },
  });
  assert.equal(valid.refVersion, 3);
  assert.equal(valid.name, 'budget.xlsx');
  assert.equal(valid.status, 'ready');
  assert.deepEqual(valid.provenance.limitations, ['formulas_not_evaluated']);
  assert.equal(valid.provenance.entryPath, undefined);

  const forged = normalizePublicAttachment({
    refVersion: 3,
    attachmentId: 'bad_id',
    name: 'x.pdf',
    mediaKind: 'document',
    format: 'pdf',
    status: 'ready',
    storageMode: 'encrypted',
  });
  assert.equal(forged.status, 'legacy_unavailable');
  assert.equal(forged.storageMode, 'unavailable');

  const meta = attachmentMetadataText(normalizeAttachmentRef(valid));
  assert.ok(meta.includes('budget.xlsx'));
  assert.ok(meta.includes('Q4'));
  assert.ok(meta.includes('未附带原始字节'));
});

test('validateArchiveEntryPath blocks traversal, drive letters, UNC, ADS, and reserved device names', () => {
  assert.equal(validateArchiveEntryPath('logs/app/error.txt'), 'logs/app/error.txt');
  assert.equal(validateArchiveEntryPath('dir\\sub\\file.md'), 'dir/sub/file.md');
  const bad = [
    '../secret.txt', 'a/../../b.txt', '/etc/passwd', '\\windows\\win.ini',
    'C:\\boot.ini', 'a:stream.txt', 'dir/CON.txt', 'nul', 'com1/a.txt', 'a/bad ', 'bad.', 'a\x00b.txt',
  ];
  for (const p of bad) {
    assert.throws(() => validateArchiveEntryPath(p), (err) => err.code === 'ATTACHMENT_ARCHIVE_TRAVERSAL', `expected rejection for ${p}`);
  }
});

test('formatProvenanceHeader and classifyE7Extension enforce provenance and macro/OLE rules', () => {
  const hdr = formatProvenanceHeader({
    name: 'scan.png',
    mediaKind: 'ocr',
    format: 'ocr_png',
    provenance: normalizeProvenance({ ocrConfidence: 'low', limitations: ['table_uncertain'] }),
  });
  assert.ok(hdr.includes('本地 OCR'));
  assert.ok(hdr.includes('置信度: low'));
  assert.ok(hdr.includes('table_uncertain'));

  assert.equal(classifyE7Extension('macro.docm').kind, 'blocked_macro');
  assert.equal(classifyE7Extension('legacy.xls').kind, 'unsupported_document');
  assert.equal(classifyE7Extension('bundle.rar').kind, 'unsupported_archive');
  assert.equal(classifyE7Extension('report.pdf').format, 'pdf');
  assert.equal(classifyE7Extension('clip.mp4').kind, 'video');
});
