/**
 * Phase E14: Parallel Implement Merge Planner & Conflict Matrix
 *
 * Computes file-level overlap / conflict matrices across multiple parallel
 * implement worktree results and executes user-ordered sequential applies
 * via E13 worktreeManager.applySelection / apply with fail-closed stop-on-conflict.
 */
'use strict';

function normalizeRelPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function extractFilePaths(item) {
  if (!item || typeof item !== 'object') return [];
  const raw = Array.isArray(item.files)
    ? item.files
    : Array.isArray(item.changedFiles)
      ? item.changedFiles
      : Array.isArray(item.summary?.files)
        ? item.summary.files
        : [];
  const out = [];
  const seen = new Set();
  for (const f of raw) {
    const rel = normalizeRelPath(typeof f === 'string' ? f : (f?.path || f?.filePath));
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out.sort();
}

/**
 * Build a deterministic merge plan & file conflict matrix for a batch of
 * parallel implement subagents.
 *
 * @param {{ batchId?: string, items: Array<{ subagentId: string, worktreeResultId?: string, title?: string, state?: string, files?: Array<string|{path:string}> }> }} input
 */
function buildMergePlan({ batchId = null, items = [] } = {}) {
  const list = Array.isArray(items) ? items.filter((x) => x && x.subagentId) : [];
  /** @type {Map<string, string[]>} */
  const fileToAgents = new Map();

  const normalizedItems = list.map((item) => {
    const files = extractFilePaths(item);
    for (const rel of files) {
      if (!fileToAgents.has(rel)) fileToAgents.set(rel, []);
      fileToAgents.get(rel).push(item.subagentId);
    }
    return {
      subagentId: item.subagentId,
      worktreeResultId: item.worktreeResultId || null,
      title: String(item.title || item.subagentId),
      state: item.state || 'ready',
      files,
      fileCount: files.length,
    };
  });

  const conflictMatrix = [];
  const overlappingFiles = [];
  const agentOverlapCount = new Map();

  for (const [relPath, agents] of [...fileToAgents.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const uniqueAgents = [...new Set(agents)].sort();
    const conflict = uniqueAgents.length > 1;
    conflictMatrix.push({
      path: relPath,
      subagentIds: uniqueAgents,
      status: conflict ? 'overlap' : 'clean',
    });
    if (conflict) {
      overlappingFiles.push(relPath);
      for (const saId of uniqueAgents) {
        agentOverlapCount.set(saId, (agentOverlapCount.get(saId) || 0) + 1);
      }
    }
  }

  // Recommend clean / fewer-conflict / smaller-diff items first (deterministic tie-break by subagentId)
  const recommendedOrder = [...normalizedItems]
    .filter((item) => item.worktreeResultId && item.fileCount > 0)
    .sort((a, b) => {
      const ca = agentOverlapCount.get(a.subagentId) || 0;
      const cb = agentOverlapCount.get(b.subagentId) || 0;
      if (ca !== cb) return ca - cb;
      if (a.fileCount !== b.fileCount) return a.fileCount - b.fileCount;
      return a.subagentId.localeCompare(b.subagentId);
    })
    .map((item) => item.subagentId);

  const enrichedItems = normalizedItems.map((item) => ({
    ...item,
    overlapCount: agentOverlapCount.get(item.subagentId) || 0,
    overlappingPaths: item.files.filter((f) => (fileToAgents.get(f)?.length || 0) > 1),
  }));

  return {
    ok: true,
    batchId,
    items: enrichedItems,
    conflictMatrix,
    overlappingFiles,
    hasConflicts: overlappingFiles.length > 0,
    recommendedOrder,
  };
}

/**
 * Load batch items from store + worktreeManager and compute merge plan.
 */
async function buildMergePlanForBatch({ batchId, store, worktreeManager }) {
  if (!store || !batchId) {
    return { ok: false, code: 'SUBAGENT_BATCH_NOT_FOUND', error: '缺少批次 ID 或存储实例' };
  }
  const batch = store.getBatch(batchId);
  if (!batch) {
    return { ok: false, code: 'SUBAGENT_BATCH_NOT_FOUND', error: `未找到并行批次: ${batchId}` };
  }
  const items = [];
  for (const saId of (batch.subagentIds || [])) {
    const rec = store.getAgent(saId);
    if (!rec) continue;
    let files = [];
    let wtState = rec.state;
    if (rec.worktreeResultId && worktreeManager) {
      try {
        const detail = typeof worktreeManager.get === 'function'
          ? await worktreeManager.get(rec.worktreeResultId)
          : null;
        if (detail) {
          files = Array.isArray(detail.files) ? detail.files : (detail.summary?.files || []);
          wtState = detail.state || wtState;
        }
      } catch { /* keep empty */ }
    }
    items.push({
      subagentId: rec.subagentId,
      worktreeResultId: rec.worktreeResultId,
      title: rec.title,
      state: wtState,
      files,
    });
  }
  return buildMergePlan({ batchId, items });
}

/**
 * Execute an ordered batch apply across parallel implement worktree results.
 * Stops immediately on first conflict or error (fail-closed) and returns
 * per-item results + checkpoint IDs so already-applied steps remain inspectable
 * and reversible via E13 checkpoints.
 */
async function applyMergePlan({
  batchId = null,
  order = [],
  itemsBySubagent = new Map(),
  selectionsBySubagent = {},
  worktreeManager,
  store = null,
  project = null,
  projectPath = null,
  sessionId = null,
  runId = null,
} = {}) {
  if (!worktreeManager) {
    return { ok: false, code: 'WORKTREE_UNAVAILABLE', error: 'worktreeManager 不可用', results: [] };
  }
  if (!Array.isArray(order) || order.length === 0) {
    return { ok: false, code: 'SUBAGENT_MERGE_ORDER_EMPTY', error: '合并顺序不能为空', results: [] };
  }

  const lookup = itemsBySubagent instanceof Map
    ? itemsBySubagent
    : new Map(Object.entries(itemsBySubagent || {}));

  const results = [];
  const appliedOrder = [];
  let halted = false;
  let haltReason = null;

  for (const subagentId of order) {
    const entry = lookup.get(subagentId) || (store ? store.getAgent(subagentId) : null);
    const worktreeResultId = entry?.worktreeResultId || null;

    if (halted) {
      results.push({
        subagentId,
        worktreeResultId,
        status: 'skipped_after_conflict',
        reason: haltReason,
      });
      continue;
    }

    if (!worktreeResultId) {
      results.push({
        subagentId,
        worktreeResultId: null,
        status: 'skipped_no_worktree',
      });
      continue;
    }

    const selection = selectionsBySubagent?.[subagentId] || null;
    let applyRes;
    try {
      if (selection && typeof worktreeManager.applySelection === 'function') {
        applyRes = await worktreeManager.applySelection({
          id: worktreeResultId,
          project,
          projectPath,
          sessionId,
          runId,
          selection,
        });
      } else if (typeof worktreeManager.apply === 'function') {
        applyRes = await worktreeManager.apply({
          id: worktreeResultId,
          project,
          projectPath,
          sessionId,
          runId,
        });
      } else {
        applyRes = { ok: false, code: 'WORKTREE_APPLY_UNSUPPORTED', error: 'worktreeManager 不支持 apply' };
      }
    } catch (err) {
      applyRes = { ok: false, code: err?.code || 'WORKTREE_APPLY_FAILED', error: err?.message || String(err) };
    }

    if (applyRes?.ok) {
      appliedOrder.push(subagentId);
      results.push({
        subagentId,
        worktreeResultId,
        status: 'applied',
        checkpointId: applyRes.checkpointId || applyRes.result?.lastCheckpointId || null,
        result: applyRes.result || null,
      });
    } else {
      halted = true;
      haltReason = applyRes?.code === 'CONFLICT' || applyRes?.result?.state === 'conflict'
        ? 'conflict'
        : (applyRes?.code || 'apply_failed');
      results.push({
        subagentId,
        worktreeResultId,
        status: haltReason === 'conflict' ? 'conflict' : 'failed',
        code: applyRes?.code || 'WORKTREE_APPLY_FAILED',
        error: applyRes?.error || '应用 worktree 改动失败',
        conflictFiles: applyRes?.result?.conflictFiles || applyRes?.conflictFiles || [],
      });
    }
  }

  if (store && batchId && appliedOrder.length > 0) {
    try {
      const existing = store.getBatch(batchId);
      if (existing) {
        store.saveBatch({
          ...existing,
          appliedOrder: [...new Set([...(existing.appliedOrder || []), ...appliedOrder])],
        });
      }
    } catch { /* non-fatal */ }
  }

  return {
    ok: !halted,
    batchId,
    halted,
    haltReason,
    appliedOrder,
    results,
  };
}

module.exports = {
  buildMergePlan,
  buildMergePlanForBatch,
  applyMergePlan,
};
