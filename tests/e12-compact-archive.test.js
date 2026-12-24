'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCompactArchiveStore, planArchiveRestore } = require('../src/ai/compact-archive-store');
const { extractPreservedState, applyCompact, planCompact } = require('../src/ai/session-compact');
const { projectToStorageJson, PLAN_STATUS, PART_TYPES } = require('../src/ai/message-schema');

describe('E12 T4: compact archive store, preservedState & controlled restore', () => {
  const tempDirs = [];
  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e12-archive-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('extracts preservedState and attaches compactArchiveId/compactMode/preservedState in applyCompact & storage projection', () => {
    const older = [
      { id: 'm1', role: 'user', content: '务必不要修改数据库 schema，密钥 sk-1234567890abcdef1234567890abcdef' },
      {
        id: 'm2',
        role: 'assistant',
        content: '提议计划',
        parts: [
          { type: PART_TYPES.TEXT, text: '提议计划' },
          { type: PART_TYPES.PLAN, planId: 'plan_1', title: '重构计划', markdown: 'step1', steps: ['s1'], status: PLAN_STATUS.PROPOSED },
        ],
        fileChanges: [{ path: 'src/pay.js' }],
        trajectory: [{ kind: 'tool', tool: 'run_terminal', status: 'rejected', result: 'user denied' }],
      },
    ];
    const preserved = extractPreservedState(older, {
      openTasks: [{ taskId: 'bg_1', kind: 'ci_watch', status: 'running', summary: 'CI Watch' }],
    });
    assert.equal(preserved.activePlan.planId, 'plan_1');
    assert.deepEqual(preserved.editedFiles, ['src/pay.js']);
    assert.equal(preserved.rejectedApprovals.length, 1);
    assert.equal(preserved.openTasks.length, 1);
    assert.ok(preserved.constraints.length >= 1);
    assert.ok(!JSON.stringify(preserved).includes('sk-1234567890abcdef'));

    const all = [...older, { id: 'm3', role: 'user', content: '继续' }];
    const plan = planCompact(all, { keepMessages: 1, force: true });
    const compacted = applyCompact(all, plan, '摘要内容', {
      compactArchiveId: 'cmp_test01',
      compactMode: 'manual',
      preservedState: preserved,
    });
    assert.equal(compacted[0].compactArchiveId, 'cmp_test01');
    assert.equal(compacted[0].compactMode, 'manual');
    assert.equal(compacted[0].preservedState.activePlan.planId, 'plan_1');

    const stored = projectToStorageJson(compacted[0]);
    assert.equal(stored.compactArchiveId, 'cmp_test01');
    assert.equal(stored.compactMode, 'manual');
    assert.equal(stored.preservedState.activePlan.planId, 'plan_1');
  });

  it('persists sanitized archives without secrets or inline base64 and enforces FIFO per-session & byte quotas', () => {
    const dir = makeTempDir();
    const store = createCompactArchiveStore({ userDataPath: dir, maxPerSession: 2, maxBytes: 1024 * 1024 });

    store.saveArchive({
      sessionId: 's1',
      archiveId: 'cmp_1',
      createdAt: 1000,
      summary: 'Bearer secret-token-abcdef1234567890',
      originalMessages: [
        {
          id: 'm1',
          role: 'user',
          content: 'api key sk-secretkey12345678901234567890',
          dataBase64: 'QUFBQUFB',
          previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ],
    });
    store.saveArchive({ sessionId: 's1', archiveId: 'cmp_2', createdAt: 2000, summary: 's2', originalMessages: [{ id: 'm2', role: 'user', content: 'hi' }] });
    store.saveArchive({ sessionId: 's1', archiveId: 'cmp_3', createdAt: 3000, summary: 's3', originalMessages: [{ id: 'm3', role: 'user', content: 'yo' }] });

    const list = store.listArchives('s1');
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((a) => a.archiveId), ['cmp_3', 'cmp_2']);

    // Verify sanitization on a fresh archive
    const saved = store.saveArchive({
      sessionId: 's2',
      archiveId: 'cmp_sec',
      createdAt: 4000,
      summary: 'key sk-abcdef1234567890abcdef1234567890',
      originalMessages: [
        { id: 'm_s', role: 'user', content: 'token sk-abcdef1234567890abcdef1234567890', dataBase64: 'U0VDUkVU' },
      ],
    });
    const rawOnDisk = fs.readFileSync(path.join(store.rootDir, 's2.json'), 'utf8');
    assert.ok(!rawOnDisk.includes('sk-abcdef1234567890abcdef1234567890'));
    assert.ok(!rawOnDisk.includes('U0VDUkVU'));
    assert.equal(saved.archiveId, 'cmp_sec');
  });

  it('guards replace_if_idle against active runs or post-compact turns and downgrades restored plans to expired', () => {
    const archive = {
      archiveId: 'cmp_r1',
      summaryMessageId: 'm_sum',
      createdAt: 5000,
      originalMessages: [
        {
          id: 'm_old',
          role: 'assistant',
          content: '旧计划',
          parts: [{ type: PART_TYPES.PLAN, planId: 'p_old', title: '旧计划', markdown: 'do x', status: PLAN_STATUS.PROPOSED }],
          planStatus: PLAN_STATUS.PROPOSED,
        },
      ],
    };

    const session = {
      id: 's_main',
      title: '主会话',
      messages: [
        { id: 'm_sum', role: 'assistant', content: '摘要', compact: true, compactAt: 5000, compactArchiveId: 'cmp_r1', createdAt: 5000 },
        { id: 'm_after', role: 'user', content: '压缩后的新消息', createdAt: 6000 },
      ],
    };

    // Active run blocks replace_if_idle
    assert.throws(
      () => planArchiveRestore({ session, archive, mode: 'replace_if_idle', isActiveRun: true }),
      (err) => err.code === 'COMPACT_RESTORE_CONFLICT'
    );

    // Post-compact turns block replace_if_idle
    assert.throws(
      () => planArchiveRestore({ session, archive, mode: 'replace_if_idle', isActiveRun: false }),
      (err) => err.code === 'COMPACT_RESTORE_CONFLICT'
    );

    // branch_restore succeeds and downgrades plan to expired
    const branched = planArchiveRestore({ session, archive, mode: 'branch_restore', isActiveRun: false });
    assert.equal(branched.mode, 'branch_restore');
    assert.equal(branched.replayTools, false);
    assert.notEqual(branched.session.id, session.id);
    assert.equal(branched.session.messages[0].planStatus, PLAN_STATUS.EXPIRED);
    assert.equal(branched.session.messages[0].parts[0].status, PLAN_STATUS.EXPIRED);

    // Idle session with no post-compact turns allows replace_if_idle
    const idleSession = {
      id: 's_idle',
      title: '空闲会话',
      messages: [
        { id: 'm_sum', role: 'assistant', content: '摘要', compact: true, compactAt: 5000, compactArchiveId: 'cmp_r1', createdAt: 5000 },
      ],
    };
    const replaced = planArchiveRestore({ session: idleSession, archive, mode: 'replace_if_idle', isActiveRun: false });
    assert.equal(replaced.mode, 'replace_if_idle');
    assert.equal(replaced.messages[0].planStatus, PLAN_STATUS.EXPIRED);
  });
});
