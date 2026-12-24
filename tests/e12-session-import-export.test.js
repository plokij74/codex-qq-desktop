'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  exportSessionJson,
  exportSessionJsonV2,
  exportSessionBundle,
  defaultExportFilename,
} = require('../src/ai/session-export');
const {
  parseAndValidateImportText,
  buildImportedSession,
  createImportPreviewRegistry,
  IMPORT_LIMITS,
} = require('../src/ai/session-import');

const ATT_OLD_ID = 'att_00000000000000000000000000000001';
const ATT_NEW_ID = 'att_00000000000000000000000000000099';

function sampleSession(overrides = {}) {
  return {
    id: 's_orig_1',
    title: '架构重构讨论',
    kind: 'task',
    peer: 'codex',
    projectId: 'proj_secret_local',
    agentMode: 'agent',
    pinned: true,
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    messages: [
      { id: 'm1', role: 'user', content: '请检查 src/app.js' },
      {
        id: 'm2',
        role: 'assistant',
        content: '收到，已准备计划',
        planId: 'p1',
        planStatus: 'executing',
        parts: [
          { type: 'text', text: '收到，已准备计划' },
          { type: 'plan', planId: 'p1', title: '重构计划', markdown: '# plan', status: 'executing' },
          {
            type: 'attachment_ref',
            refVersion: 1,
            attachmentId: ATT_OLD_ID,
            name: 'notes.txt',
            mimeType: 'text/plain',
            size: 11,
            source: 'user_upload',
            status: 'ready',
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('E12 T1: v2 export, controlled bundle & two-step import', () => {
  it('exports v2 JSON with format, attachmentMode, contentFingerprint and strips authority/secrets', () => {
    const s = sampleSession({
      apiKey: 'sk-top-secret',
      grants: [{ scope: 'fs' }],
      ticket: 'tk_999',
      pendingWorktreeResults: [{ id: 'wt1', checkout: 'C:/secret' }],
    });
    const raw = exportSessionJsonV2(s);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.format, 'codex-qq-session');
    assert.equal(parsed.attachmentMode, 'metadata_only');
    assert.match(parsed.contentFingerprint, /^[a-f0-9]{64}$/);
    assert.equal('grants' in parsed.session, false);
    assert.equal('ticket' in parsed.session, false);
    assert.equal('pendingWorktreeResults' in parsed.session, false);
    assert.equal(raw.includes('sk-top-secret'), false);
    assert.match(defaultExportFilename(s, 'bundle'), /-bundle-\d{4}-\d{2}-\d{2}\.json$/);
  });

  it('imports v1 JSON with zero-permission restore, expired plans, and legacy_unavailable attachments', () => {
    const v1Text = exportSessionJson(sampleSession());
    const validated = parseAndValidateImportText(v1Text, { existingSessions: [] });
    assert.equal(validated.version, 1);
    assert.equal(validated.attachmentMode, 'metadata_only');
    assert.equal(validated.stats.messageCount, 2);
    assert.equal(validated.stats.unavailableAttachmentCount, 1);

    const built = buildImportedSession(validated, { conflictStrategy: 'copy_new_id' });
    assert.equal(built.action, 'imported');
    assert.notEqual(built.session.id, 's_orig_1');
    assert.equal(built.session.projectId, null);
    assert.equal(built.session.lineage.kind, 'import');
    assert.equal(built.session.lineage.parentSessionId, 's_orig_1');
    // Executing / proposed plans must be downgraded to expired
    assert.equal(built.session.messages[1].planStatus, 'expired');
    const planPart = built.session.messages[1].parts.find((p) => p.type === 'plan');
    assert.equal(planPart.status, 'expired');
    const attPart = built.session.messages[1].parts.find((p) => p.type === 'attachment_ref');
    assert.equal(attPart.status, 'legacy_unavailable');
  });

  it('never upgrades demo-contact sessions to ai/codex on import', () => {
    const raw = JSON.stringify({
      version: 2,
      session: {
        id: 'demo_1',
        title: '测试联系人',
        kind: 'demo-contact',
        identityType: 'codex',
        agentMode: 'agent',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    const validated = parseAndValidateImportText(raw);
    assert.equal(validated.kind, 'demo-contact');
    assert.equal(validated.identityType, 'demo-contact');
    assert.equal(validated.agentMode, 'chat');
    const built = buildImportedSession(validated);
    assert.equal(built.session.kind, 'demo-contact');
    assert.equal(built.session.identityType, 'demo-contact');
  });

  it('exports and imports controlled attachment bundle with SHA-256 verification and ID rewrite', () => {
    const rawBytes = Buffer.from('hello world', 'utf8');
    const bundleText = exportSessionBundle(sampleSession(), {
      attachmentItems: [{
        attachmentId: ATT_OLD_ID,
        name: 'notes.txt',
        mimeType: 'text/plain',
        mediaKind: 'text',
        source: 'user_upload',
        rawBytes,
      }],
    });
    const validated = parseAndValidateImportText(bundleText, { existingSessions: [] });
    assert.equal(validated.version, 2);
    assert.equal(validated.attachmentMode, 'embedded_bundle');
    assert.equal(validated.bundle.items.length, 1);
    assert.equal(validated.bundle.degradedItems.length, 0);
    assert.equal(validated.bundle.items[0].rawBytes.toString('utf8'), 'hello world');
    assert.equal(validated.stats.unavailableAttachmentCount, 0);

    const built = buildImportedSession(validated, {
      conflictStrategy: 'copy_new_id',
      attachmentIdMap: { [ATT_OLD_ID]: ATT_NEW_ID },
    });
    const attPart = built.session.messages[1].parts.find((p) => p.type === 'attachment_ref');
    assert.equal(attPart.attachmentId, ATT_NEW_ID);
    assert.equal(attPart.status, 'ready');
  });

  it('gracefully degrades single corrupted/missing bundle attachment without failing whole session import', () => {
    const rawBytes = Buffer.from('hello world', 'utf8');
    const bundleObj = JSON.parse(exportSessionBundle(sampleSession(), {
      attachmentItems: [{
        attachmentId: ATT_OLD_ID,
        name: 'notes.txt',
        mimeType: 'text/plain',
        rawBytes,
      }],
    }));
    // Tamper sha256 of ATT_OLD_ID
    bundleObj.attachmentBundle.items[0].sha256 = crypto.createHash('sha256').update('tampered').digest('hex');

    const validated = parseAndValidateImportText(JSON.stringify(bundleObj));
    assert.equal(validated.bundle.items.length, 0);
    assert.equal(validated.bundle.degradedItems.length, 1);
    assert.equal(validated.bundle.degradedItems[0].status, 'corrupt');

    const built = buildImportedSession(validated);
    assert.equal(built.action, 'imported');
    const attPart = built.session.messages[1].parts.find((p) => p.type === 'attachment_ref');
    assert.equal(attPart.status, 'corrupt');
  });

  it('rejects malformed JSON, __proto__ pollution, unsupported version, excessive depth and message count', () => {
    assert.throws(
      () => parseAndValidateImportText('{bad json'),
      (err) => err.code === 'SESSION_IMPORT_INVALID'
    );

    assert.throws(
      () => parseAndValidateImportText('{"version":2,"__proto__":{"polluted":true},"session":{"messages":[]}}'),
      (err) => err.code === 'SESSION_IMPORT_INVALID'
    );

    assert.throws(
      () => parseAndValidateImportText(JSON.stringify({ version: 99, session: { messages: [] } })),
      (err) => err.code === 'SESSION_IMPORT_VERSION_UNSUPPORTED'
    );

    let deep = { leaf: 1 };
    for (let i = 0; i < IMPORT_LIMITS.MAX_JSON_DEPTH + 5; i++) deep = { nested: deep };
    assert.throws(
      () => parseAndValidateImportText(JSON.stringify({ version: 2, session: { id: 'd', messages: [], extra: deep } })),
      (err) => err.code === 'SESSION_IMPORT_LIMIT'
    );

    const tooManyMessages = Array.from({ length: IMPORT_LIMITS.MAX_MESSAGES + 1 }, (_, i) => ({
      role: 'user',
      content: `m${i}`,
    }));
    assert.throws(
      () => parseAndValidateImportText(JSON.stringify({ version: 2, session: { id: 'x', messages: tooManyMessages } })),
      (err) => err.code === 'SESSION_IMPORT_LIMIT'
    );
  });

  it('handles copy_new_id, skip, replace conflict strategies and blocks replace on active session', () => {
    const existing = [{ ...sampleSession(), active: true }];
    const raw = exportSessionJsonV2(sampleSession());
    const validated = parseAndValidateImportText(raw, { existingSessions: existing });
    assert.equal(validated.conflicts.hasIdConflict, true);
    assert.equal(validated.conflicts.conflictingSessionActive, true);

    const skipped = buildImportedSession(validated, { conflictStrategy: 'skip' });
    assert.equal(skipped.action, 'skipped');
    assert.equal(skipped.session, null);

    assert.throws(
      () => buildImportedSession(validated, { conflictStrategy: 'replace' }),
      (err) => err.code === 'SESSION_IMPORT_ACTIVE_CONFLICT'
    );

    const copied = buildImportedSession(validated, { conflictStrategy: 'copy_new_id' });
    assert.equal(copied.action, 'imported');
    assert.notEqual(copied.session.id, 's_orig_1');

    // Idle conflicting session allows replace
    const validatedIdle = parseAndValidateImportText(raw, { existingSessions: [{ ...sampleSession(), active: false }] });
    const replaced = buildImportedSession(validatedIdle, { conflictStrategy: 'replace' });
    assert.equal(replaced.action, 'replaced');
    assert.equal(replaced.session.id, 's_orig_1');
  });

  it('enforces single-use previewId, senderId binding, and TTL expiration in preview registry', () => {
    let now = 1000;
    const reg = createImportPreviewRegistry({ ttlMs: 5000, clock: () => now });
    const validated = parseAndValidateImportText(exportSessionJsonV2(sampleSession()));
    const p1 = reg.register(validated, { senderId: 42 });
    assert.ok(p1.previewId.startsWith('imp_'));

    // Wrong senderId must be rejected without consuming
    assert.throws(
      () => reg.consume(p1.previewId, { senderId: 99 }),
      (e) => e.code === 'SESSION_IMPORT_PREVIEW_FORBIDDEN'
    );

    const consumed = reg.consume(p1.previewId, { senderId: 42 });
    assert.equal(consumed.title, '架构重构讨论');

    // Second consume fails
    assert.throws(
      () => reg.consume(p1.previewId, { senderId: 42 }),
      (e) => e.code === 'SESSION_IMPORT_PREVIEW_EXPIRED'
    );

    // TTL expiration
    const p2 = reg.register(validated, { senderId: 42 });
    now += 6000;
    assert.throws(
      () => reg.consume(p2.previewId, { senderId: 42 }),
      (e) => e.code === 'SESSION_IMPORT_PREVIEW_EXPIRED'
    );
  });
});
