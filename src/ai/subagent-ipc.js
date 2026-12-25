/**
 * Phase E14: Subagent IPC Registration
 *
 * Exposes validated `subagent:*` IPC handlers and `subagent:event` broadcast
 * for the persistent multi-turn subagent coordinator and parallel implement
 * merge planner.
 */
'use strict';

const { isValidSubagentId, isValidBatchId } = require('./subagent-store');
const { buildMergePlanForBatch, applyMergePlan } = require('./subagent-merge-planner');

function registerSubagentIpc({
  ipcMain,
  getCoordinator,
  getWorktreeManager,
  buildExecutionContext,
  broadcast,
} = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerSubagentIpc requires ipcMain');
  }
  if (typeof getCoordinator !== 'function') {
    throw new Error('registerSubagentIpc requires getCoordinator');
  }

  const subscribedCoordinators = new WeakSet();

  function ensureCoordinator(payload = {}) {
    const coord = getCoordinator(payload || {});
    if (coord && !subscribedCoordinators.has(coord) && typeof coord.subscribe === 'function' && typeof broadcast === 'function') {
      subscribedCoordinators.add(coord);
      coord.subscribe((ev) => {
        try { broadcast('subagent:event', ev); } catch { /* ignore */ }
      });
    }
    return coord;
  }

  async function resolveCtx(event, payload = {}) {
    if (typeof buildExecutionContext === 'function') {
      return await buildExecutionContext(event, payload);
    }
    return {
      sessionKey: String(payload?.sessionId || 'ipc-default'),
      agentMode: 'agent',
      settings: payload?.settings || {},
      project: payload?.project || (payload?.projectPath ? { path: payload.projectPath } : null),
      extensions: {},
    };
  }

  ipcMain.handle('subagent:list', async (_event, payload = {}) => {
    try {
      const coord = ensureCoordinator(payload);
      if (!coord) return { ok: false, code: 'SUBAGENT_UNAVAILABLE', error: '子 Agent 协调器不可用', items: [] };
      const items = coord.list({
        sessionId: payload?.sessionId ? String(payload.sessionId) : undefined,
        kind: payload?.kind ? String(payload.kind) : undefined,
        state: payload?.state ? String(payload.state) : undefined,
        batchId: payload?.batchId ? String(payload.batchId) : undefined,
      });
      return { ok: true, items };
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_LIST_FAILED', error: err?.message || String(err), items: [] };
    }
  });

  ipcMain.handle('subagent:get', async (_event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const coord = ensureCoordinator(payload);
      const record = coord?.get(subagentId) || null;
      if (!record) return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
      return { ok: true, record };
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_GET_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:spawn', async (event, payload = {}) => {
    try {
      const coord = ensureCoordinator(payload);
      if (!coord) return { ok: false, code: 'SUBAGENT_UNAVAILABLE', error: '子 Agent 协调器不可用' };
      const ctx = await resolveCtx(event, payload);
      return await coord.spawn(ctx, {
        kind: payload?.kind === 'implement' ? 'implement' : 'explore',
        goal: String(payload?.goal || ''),
        title: payload?.title ? String(payload.title) : undefined,
        maxTurns: payload?.maxTurns,
        contextPacket: payload?.contextPacket,
        capabilities: payload?.capabilities || payload?.requestedGrant,
        batchId: payload?.batchId ? String(payload.batchId) : undefined,
      });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_SPAWN_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:send-message', async (event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      const message = String(payload?.message || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      if (!message) {
        return { ok: false, code: 'SUBAGENT_MESSAGE_EMPTY', error: '消息不能为空' };
      }
      const coord = ensureCoordinator(payload);
      const ctx = await resolveCtx(event, payload);
      return await coord.sendMessage(ctx, {
        subagentId,
        message,
        maxTurns: payload?.maxTurns,
      });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_SEND_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:pause', async (_event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const coord = ensureCoordinator(payload);
      return coord.pause(subagentId, { reason: payload?.reason ? String(payload.reason) : undefined });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_PAUSE_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:cancel', async (_event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const coord = ensureCoordinator(payload);
      return coord.cancel(subagentId, { reason: payload?.reason ? String(payload.reason) : undefined });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_CANCEL_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:preflight-resume', async (event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const coord = ensureCoordinator(payload);
      const ctx = await resolveCtx(event, payload);
      return coord.preflightResume(ctx, subagentId);
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_PREFLIGHT_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:resume', async (event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const coord = ensureCoordinator(payload);
      const ctx = await resolveCtx(event, payload);
      return await coord.resume(ctx, {
        subagentId,
        message: payload?.message ? String(payload.message) : undefined,
        confirmConfigDrift: Boolean(payload?.confirmConfigDrift),
        confirmExternalDrift: Boolean(payload?.confirmExternalDrift),
        maxTurns: payload?.maxTurns,
      });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_RESUME_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:claim', async (_event, payload = {}) => {
    try {
      const subagentId = String(payload?.subagentId || '').trim();
      if (!isValidSubagentId(subagentId)) {
        return { ok: false, code: 'SUBAGENT_ID_INVALID', error: '无效的子 Agent ID' };
      }
      const action = payload?.action === 'discard' ? 'discard' : 'claim';
      const coord = ensureCoordinator(payload);
      return coord.claim(subagentId, { action });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_CLAIM_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:batch:list', async (_event, payload = {}) => {
    try {
      const coord = ensureCoordinator(payload);
      return { ok: true, batches: coord?.listBatches() || [] };
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_BATCH_LIST_FAILED', error: err?.message || String(err), batches: [] };
    }
  });

  ipcMain.handle('subagent:batch:get', async (_event, payload = {}) => {
    try {
      const batchId = String(payload?.batchId || '').trim();
      if (!isValidBatchId(batchId)) {
        return { ok: false, code: 'SUBAGENT_BATCH_ID_INVALID', error: '无效的批次 ID' };
      }
      const coord = ensureCoordinator(payload);
      const batch = coord?.getBatch(batchId) || null;
      if (!batch) return { ok: false, code: 'SUBAGENT_BATCH_NOT_FOUND', error: `未找到批次: ${batchId}` };
      return { ok: true, batch };
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_BATCH_GET_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:batch:merge-plan', async (_event, payload = {}) => {
    try {
      const batchId = String(payload?.batchId || '').trim();
      if (!isValidBatchId(batchId)) {
        return { ok: false, code: 'SUBAGENT_BATCH_ID_INVALID', error: '无效的批次 ID' };
      }
      const coord = ensureCoordinator(payload);
      const wm = typeof getWorktreeManager === 'function' ? getWorktreeManager(payload) : null;
      return await buildMergePlanForBatch({
        batchId,
        store: {
          getBatch: (id) => coord.getBatch(id),
          getAgent: (id) => coord.get(id),
        },
        worktreeManager: wm,
      });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_MERGE_PLAN_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:batch:apply-plan', async (_event, payload = {}) => {
    try {
      const batchId = String(payload?.batchId || '').trim();
      if (!isValidBatchId(batchId)) {
        return { ok: false, code: 'SUBAGENT_BATCH_ID_INVALID', error: '无效的批次 ID' };
      }
      const order = Array.isArray(payload?.order) ? payload.order.map((x) => String(x || '').trim()).filter(isValidSubagentId) : [];
      if (order.length === 0) {
        return { ok: false, code: 'SUBAGENT_MERGE_ORDER_EMPTY', error: '合并顺序不能为空' };
      }
      const coord = ensureCoordinator(payload);
      const wm = typeof getWorktreeManager === 'function' ? getWorktreeManager(payload) : null;
      const itemsBySubagent = new Map();
      for (const id of order) {
        const rec = coord.get(id);
        if (rec) itemsBySubagent.set(id, rec);
      }
      return await applyMergePlan({
        batchId,
        order,
        itemsBySubagent,
        selectionsBySubagent: payload?.selectionsBySubagent || {},
        worktreeManager: wm,
        project: payload?.project || null,
        projectPath: payload?.projectPath || null,
        sessionId: payload?.sessionId || null,
        runId: payload?.runId || null,
      });
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_MERGE_APPLY_FAILED', error: err?.message || String(err) };
    }
  });

  ipcMain.handle('subagent:prune', async (_event, payload = {}) => {
    try {
      const coord = ensureCoordinator(payload);
      return { ok: true, ...coord.prune({ retentionDays: payload?.retentionDays }) };
    } catch (err) {
      return { ok: false, code: err?.code || 'SUBAGENT_PRUNE_FAILED', error: err?.message || String(err) };
    }
  });
}

module.exports = { registerSubagentIpc };
