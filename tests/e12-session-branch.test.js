'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createAttachmentBudget } = require('../src/ai/attachment-contract');
const { createAttachmentStore } = require('../src/ai/attachment-store');
const { createStoreFixture, capture } = require('./helpers/e5-store-fixture');
const { createBranchedSession } = require('../src/ai/session-branch');
const { normalizeSession } = require('../src/renderer/e4-chat-state');

describe('E12 T2: session duplicate, message-point branch & lineage', () => {
  it('branches at a middle message, truncating later messages and downgrading active plans', async () => {
    const src = {
      id: 's_parent_1',
      title: '主线任务',
      kind: 'task',
      peer: 'codex',
      identityType: 'ai',
      projectId: 'proj_1',
      agentMode: 'agent',
      pendingWorktreeResults: [{ id: 'wt1' }],
      pendingApprovals: [{ id: 'ap1' }],
      messages: [
        { id: 'm1', role: 'user', content: '第一步' },
        {
          id: 'm2',
          role: 'assistant',
          content: '计划已生成',
          planId: 'p1',
          planStatus: 'proposed',
          parts: [
            { type: 'text', text: '计划已生成' },
            { type: 'plan', planId: 'p1', title: '计划A', markdown: '# A', status: 'proposed' },
          ],
        },
        { id: 'm3', role: 'user', content: '不应该出现在分支中' },
      ],
    };

    const res = await createBranchedSession({
      session: src,
      mode: 'branch',
      branchAtMessageId: 'm2',
      now: 1700000100000,
    });

    assert.equal(res.session.messages.length, 2);
    assert.equal(res.session.messages[1].id, 'm2');
    assert.equal(res.session.messages[1].planStatus, 'expired');
    assert.equal(res.session.messages[1].parts.find((p) => p.type === 'plan').status, 'expired');
    assert.equal('pendingWorktreeResults' in res.session, false);
    assert.equal('pendingApprovals' in res.session, false);
    assert.deepEqual(res.session.lineage, {
      kind: 'branch',
      parentSessionId: 's_parent_1',
      parentMessageId: 'm2',
      branchedAt: 1700000100000,
    });
  });

  it('rejects branching at a non-existent message with SESSION_BRANCH_INVALID', async () => {
    await assert.rejects(
      () => createBranchedSession({
        session: { id: 's1', messages: [{ id: 'm1', role: 'user', content: 'hi' }] },
        mode: 'branch',
        branchAtMessageId: 'm_missing',
      }),
      (err) => err.code === 'SESSION_BRANCH_INVALID'
    );
  });

  it('clones attachments into an isolated namespace so deleting branch copy does not affect parent', async (t) => {
    const fixture = await createStoreFixture();
    const budget = createAttachmentBudget();
    const store = createAttachmentStore({
      cacheRoot: fixture.cacheRoot,
      profileNamespace: 'profile-e12-branch',
      safeStorage: fixture.safeStorage,
      reader: fixture.reader,
      budget,
    });
    t.after(async () => { await store.close(); await fixture.cleanup(); });
    await store.initialize();

    const srcNs = store.createNamespace({ sessionId: 's_parent_att' });
    const imp = await store.importBatch({
      namespace: srcNs,
      sessionId: 's_parent_att',
      captures: [capture('important branch content\n', { name: 'spec.txt' })],
    });
    const origRef = imp.refs[0];
    await store.syncMessageLinks(srcNs, { revision: 1, ids: [origRef.attachmentId] });

    const srcSession = {
      id: 's_parent_att',
      title: '带附件会话',
      kind: 'chat',
      peer: 'codex',
      identityType: 'ai',
      namespaceRef: srcNs.namespaceRef,
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: '看附件',
          parts: [
            { type: 'text', text: '看附件' },
            { type: 'attachment_ref', ...origRef },
          ],
        },
      ],
    };

    const branched = await createBranchedSession({
      session: srcSession,
      mode: 'duplicate',
      attachmentStore: store,
      sourceNamespace: srcNs.namespaceRef,
    });

    assert.equal(branched.clonedAttachments, 1);
    assert.ok(branched.namespaceRef);
    assert.notEqual(branched.namespaceRef, srcNs.namespaceRef);
    const newAtt = branched.session.messages[0].parts.find((p) => p.type === 'attachment_ref');
    assert.ok(newAtt.attachmentId);
    assert.notEqual(newAtt.attachmentId, origRef.attachmentId);
    assert.equal(newAtt.status, 'ready');

    // Delete cloned attachment in branch namespace; parent attachment must remain readable
    await store.deleteCopy(newAtt.attachmentId, branched.namespaceRef);
    const parentHandle = await store.read(origRef.attachmentId, srcNs.namespaceRef);
    try {
      assert.equal(parentHandle.bytes.toString('utf8'), 'important branch content\n');
    } finally {
      await parentHandle.release();
    }
  });

  it('preserves sanitized lineage and strips forged authority in e4-chat-state normalizeSession', () => {
    const norm = normalizeSession({
      id: 's_br_1',
      title: '分支',
      peer: 'codex',
      identityType: 'ai',
      grant: 'forged',
      ticket: 'tk_bad',
      lineage: {
        kind: 'branch',
        parentSessionId: 's_parent_1',
        parentMessageId: 'm2',
        branchedAt: 1700000100000,
      },
      messages: [],
    });
    assert.equal('grant' in norm, false);
    assert.equal('ticket' in norm, false);
    assert.deepEqual(norm.lineage, {
      kind: 'branch',
      parentSessionId: 's_parent_1',
      parentMessageId: 'm2',
      branchedAt: 1700000100000,
    });

    const invalidLineage = normalizeSession({
      id: 's_2',
      peer: 'codex',
      lineage: { kind: 'evil_exec', parentSessionId: 'x' },
      messages: [],
    });
    assert.equal(invalidLineage.lineage, undefined);
  });
});
