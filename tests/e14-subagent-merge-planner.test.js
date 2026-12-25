'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildMergePlan, applyMergePlan } = require('../src/ai/subagent-merge-planner');

describe('E14 T3: subagent-merge-planner', () => {
  it('computes file-level conflict matrix and deterministic recommendedOrder', () => {
    const plan = buildMergePlan({
      batchId: 'sbatch_112233445566',
      items: [
        { subagentId: 'sa_a', worktreeResultId: 'wt_a', title: 'Task A', files: ['src/shared.js', 'src/a.js'] },
        { subagentId: 'sa_b', worktreeResultId: 'wt_b', title: 'Task B', files: ['src/shared.js', 'src/b.js', 'src/c.js'] },
        { subagentId: 'sa_c', worktreeResultId: 'wt_c', title: 'Task C', files: ['src/clean.js'] },
      ],
    });

    assert.equal(plan.ok, true);
    assert.equal(plan.hasConflicts, true);
    assert.deepEqual(plan.overlappingFiles, ['src/shared.js']);
    // Clean item sa_c recommended first, then sa_a (2 files), then sa_b (3 files)
    assert.deepEqual(plan.recommendedOrder, ['sa_c', 'sa_a', 'sa_b']);

    const sharedRow = plan.conflictMatrix.find((r) => r.path === 'src/shared.js');
    assert.equal(sharedRow.status, 'overlap');
    assert.deepEqual(sharedRow.subagentIds, ['sa_a', 'sa_b']);
  });

  it('applies ordered merge plan sequentially and halts fail-closed on first conflict', async () => {
    const applied = [];
    const worktreeManager = {
      async apply({ id }) {
        applied.push(id);
        if (id === 'wt_b') {
          return { ok: false, code: 'CONFLICT', error: 'patch conflict', conflictFiles: ['src/shared.js'] };
        }
        return { ok: true, checkpointId: `cp_${id}` };
      },
    };

    const items = new Map([
      ['sa_c', { subagentId: 'sa_c', worktreeResultId: 'wt_c' }],
      ['sa_b', { subagentId: 'sa_b', worktreeResultId: 'wt_b' }],
      ['sa_a', { subagentId: 'sa_a', worktreeResultId: 'wt_a' }],
    ]);

    const res = await applyMergePlan({
      batchId: 'sbatch_aabbccddeeff',
      order: ['sa_c', 'sa_b', 'sa_a'],
      itemsBySubagent: items,
      worktreeManager,
    });

    assert.equal(res.ok, false);
    assert.equal(res.halted, true);
    assert.equal(res.haltReason, 'conflict');
    assert.deepEqual(applied, ['wt_c', 'wt_b']);
    assert.deepEqual(res.appliedOrder, ['sa_c']);
    assert.equal(res.results[0].status, 'applied');
    assert.equal(res.results[0].checkpointId, 'cp_wt_c');
    assert.equal(res.results[1].status, 'conflict');
    assert.deepEqual(res.results[1].conflictFiles, ['src/shared.js']);
    assert.equal(res.results[2].status, 'skipped_after_conflict');
  });

  it('supports per-subagent applySelection when selection is provided', async () => {
    const calls = [];
    const worktreeManager = {
      async applySelection({ id, selection }) {
        calls.push({ id, selection });
        return { ok: true, checkpointId: `cp_sel_${id}` };
      },
    };
    const res = await applyMergePlan({
      batchId: 'sbatch_111122223333',
      order: ['sa_1'],
      itemsBySubagent: { sa_1: { subagentId: 'sa_1', worktreeResultId: 'wt_1' } },
      selectionsBySubagent: { sa_1: { files: ['src/a.js'] } },
      worktreeManager,
    });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { id: 'wt_1', selection: { files: ['src/a.js'] } });
  });
});
