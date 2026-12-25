/**
 * Phase E14: Subagent Coordinator
 *
 * Orchestrates persistent multi-turn subagents, pause/cancel/resume with
 * configFingerprint & external-state preflight, parallel implement batches,
 * bounded concurrency pools + queue caps, cross-turn E11 budget accumulation,
 * and E10 background task lifecycle integration.
 */
'use strict';

const { AGENT_EVENTS } = require('./agent-events');
const { CLAIM_STATES, RECOVERY_STATES, TASK_KINDS, TASK_STATES } = require('./task-contract');
const {
  SUBAGENT_STATES,
  ACTIVE_SUBAGENT_STATES,
  createSubagentId,
  createBatchId,
  summarizeRecord,
} = require('./subagent-store');
const {
  clampMaxDepth,
  resolveCapabilityGrant,
  isGrantSubset,
  buildContextPacket,
  formatContextPacketMessage,
  computeConfigFingerprint,
  diffConfigFingerprint,
} = require('./subagent-capability-grant');

const IMPLEMENT_BATCH_MAX = 6;

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function makeControlError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function extractParentCapabilities(ctx) {
  const grant = ctx?.extensions?.capabilityGrant;
  if (grant && typeof grant === 'object') {
    const tools = new Set(grant.tools || []);
    if (grant.allowSpawn) {
      tools.add('spawn_explore');
      tools.add('spawn_explores');
      tools.add('spawn_implement');
      tools.add('spawn_implements');
    }
    return {
      tools,
      mcpTools: new Set(grant.mcpTools || []),
      skills: new Set(grant.skills || []),
    };
  }
  const advertised = ctx?.extensions?.advertisedTools;
  const tools = advertised instanceof Set
    ? new Set(advertised)
    : Array.isArray(advertised)
      ? new Set(advertised.map((t) => (typeof t === 'string' ? t : t?.name || t?.function?.name)).filter(Boolean))
      : null;
  const mcpTools = new Set();
  if (tools) {
    for (const name of tools) {
      if (name.startsWith('mcp_')) mcpTools.add(name);
    }
  }
  const skills = new Set();
  if (Array.isArray(ctx?.extensions?.skillCatalog)) {
    for (const s of ctx.extensions.skillCatalog) {
      if (s?.name) skills.add(String(s.name));
    }
  }
  return { tools, mcpTools, skills };
}

function createSubagentCoordinator({
  store,
  runtime,
  worktreeManager = null,
  backgroundTaskManager = null,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('createSubagentCoordinator requires store');
  if (!runtime) throw new Error('createSubagentCoordinator requires runtime');

  /** @type {Set<(ev: object) => void>} */
  const listeners = new Set();

  /** @type {Map<string, { controller: AbortController, intent: 'pause' | 'cancel' | null, promise?: Promise<any> }>} */
  const activeRuns = new Map();

  // Global concurrency accounting across coordinator
  let totalActive = 0;
  let queuedCount = 0;
  /** @type {Array<{ resolve: () => void, reject: (err: Error) => void, signal?: AbortSignal, onAbort?: () => void, subagentId?: string }>} */
  const totalWaiters = [];

  function emit(event) {
    const payload = { ...event, ts: now() };
    for (const fn of listeners) {
      try { fn(payload); } catch { /* ignore listener errors */ }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function resolveMaxTotal(ctx) {
    return clampInt(ctx?.settings?.subagentMaxTotalConcurrent, 1, 8, 4);
  }

  function resolveMaxQueue(ctx) {
    return clampInt(ctx?.settings?.subagentMaxQueueSize, 4, 64, 16);
  }

  async function acquireTotalSlot(ctx, subagentId, signal) {
    const limit = resolveMaxTotal(ctx);
    const maxQueue = resolveMaxQueue(ctx);
    if (signal?.aborted) throw makeControlError('ABORTED', '已停止');
    if (totalActive < limit) {
      totalActive += 1;
      return;
    }
    if (queuedCount >= maxQueue) {
      throw makeControlError('SUBAGENT_QUEUE_FULL', `子 Agent 队列已达上限 (${maxQueue})`);
    }
    queuedCount += 1;
    try {
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, subagentId };
        totalWaiters.push(entry);
        if (signal) {
          const onAbort = () => {
            const idx = totalWaiters.indexOf(entry);
            if (idx >= 0) totalWaiters.splice(idx, 1);
            reject(makeControlError('ABORTED', '已停止'));
          };
          entry.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    } finally {
      queuedCount = Math.max(0, queuedCount - 1);
    }
  }

  function releaseTotalSlot() {
    const next = totalWaiters.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        try { next.signal.removeEventListener('abort', next.onAbort); } catch { /* ignore */ }
      }
      next.resolve();
    } else {
      totalActive = Math.max(0, totalActive - 1);
    }
  }

  function combineSignals(parentSignal, ownController) {
    if (!parentSignal) return ownController.signal;
    if (parentSignal.aborted) {
      ownController.abort(parentSignal.reason || makeControlError('ABORTED', '父运行已取消'));
      return ownController.signal;
    }
    const onParentAbort = () => {
      ownController.abort(parentSignal.reason || makeControlError('ABORTED', '父运行已取消'));
    };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    ownController.signal.addEventListener('abort', () => {
      try { parentSignal.removeEventListener('abort', onParentAbort); } catch { /* ignore */ }
    }, { once: true });
    return ownController.signal;
  }

  function resolveWorktreeInfo(worktreeResultId) {
    if (!worktreeResultId || !worktreeManager) return null;
    try {
      const item = typeof worktreeManager.get === 'function'
        ? worktreeManager.get(worktreeResultId)
        : null;
      if (!item) return { missing: true };
      return {
        id: item.id,
        state: item.state,
        baseHead: item.baseHead || null,
        dirtyBaseTreeSha: item.dirtyBaseTreeSha || null,
      };
    } catch {
      return null;
    }
  }

  function mapSubagentToTaskState(state) {
    switch (state) {
      case SUBAGENT_STATES.QUEUED: return TASK_STATES.QUEUED;
      case SUBAGENT_STATES.RUNNING: return TASK_STATES.RUNNING;
      case SUBAGENT_STATES.COMPLETED: return TASK_STATES.COMPLETED;
      case SUBAGENT_STATES.FAILED: return TASK_STATES.FAILED;
      case SUBAGENT_STATES.CANCELLED: return TASK_STATES.CANCELLED;
      case SUBAGENT_STATES.PAUSED: return TASK_STATES.WAITING_USER;
      case SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME: return TASK_STATES.FAILED;
      default: return TASK_STATES.QUEUED;
    }
  }

  function syncBackgroundTask(rec, patch = {}) {
    if (!backgroundTaskManager || !rec?.subagentId) return;
    const taskId = rec.taskId || `subagent:${rec.subagentId}`;
    try {
      if (typeof backgroundTaskManager.upsertExternalTask === 'function') {
        backgroundTaskManager.upsertExternalTask({
          taskId,
          kind: TASK_KINDS.SUBAGENT,
          title: rec.title || rec.contextPacket?.goal || rec.subagentId,
          state: mapSubagentToTaskState(rec.state),
          recoveryState: rec.recoveryState || RECOVERY_STATES.NONE,
          claimState: rec.claimState || CLAIM_STATES.NOT_APPLICABLE,
          unread: rec.claimState === CLAIM_STATES.UNCLAIMED,
          sessionId: rec.parentSessionId || null,
          summary: rec.lastSummary || rec.lastError || null,
          meta: {
            subagentId: rec.subagentId,
            subagentKind: rec.kind,
            subagentState: rec.state,
            batchId: rec.batchId || null,
            depth: rec.depth,
            worktreeResultId: rec.worktreeResultId || null,
          },
          ...patch,
        });
      } else if (typeof backgroundTaskManager.updateSubagentTask === 'function') {
        backgroundTaskManager.updateSubagentTask(taskId, {
          subagentId: rec.subagentId,
          state: rec.state,
          recoveryState: rec.recoveryState,
          claimState: rec.claimState,
          summary: rec.lastSummary,
          error: rec.lastError,
          worktreeResultId: rec.worktreeResultId,
          ...patch,
        });
      }
    } catch { /* non-fatal */ }
  }

  function registerBackgroundTask(rec) {
    if (!backgroundTaskManager || !rec?.subagentId) return null;
    const taskId = `subagent:${rec.subagentId}`;
    try {
      if (typeof backgroundTaskManager.upsertExternalTask === 'function') {
        syncBackgroundTask({ ...rec, taskId });
        return taskId;
      }
      if (typeof backgroundTaskManager.registerSubagentTask === 'function') {
        const task = backgroundTaskManager.registerSubagentTask({
          kind: TASK_KINDS.SUBAGENT,
          subagentId: rec.subagentId,
          batchId: rec.batchId,
          title: rec.title || rec.contextPacket?.goal || rec.subagentId,
          sessionId: rec.parentSessionId,
          projectBindingId: rec.projectBindingId,
          subagentKind: rec.kind,
          depth: rec.depth,
        });
        return task?.taskId || task?.id || null;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function executeTurn(ctx, rec, { userMessage, maxTurns } = {}) {
    const subagentId = rec.subagentId;
    const ownController = new AbortController();
    const runMeta = { controller: ownController, intent: null };
    activeRuns.set(subagentId, runMeta);
    const mergedSignal = combineSignals(ctx.signal, ownController);

    const turnNumber = Math.max(1, rec.messages.filter((m) => m.role === 'user').length);
    const childMessages = rec.messages.map((m) => ({ role: m.role, content: m.content }));
    if (childMessages.length === 0 && userMessage) {
      childMessages.push({ role: 'user', content: userMessage });
    }

    let acquired = false;
    try {
      await acquireTotalSlot(ctx, subagentId, mergedSignal);
      acquired = true;

      const runningRec = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.RUNNING,
        recoveryState: RECOVERY_STATES.NONE,
        lastError: null,
      });
      syncBackgroundTask(runningRec);
      emit({
        type: 'subagent:state',
        subagentId,
        batchId: runningRec.batchId,
        state: runningRec.state,
        turn: turnNumber,
        summary: summarizeRecord(runningRec),
      });

      const childCtx = {
        ...ctx,
        signal: mergedSignal,
        extensions: {
          ...(ctx.extensions || {}),
          poolKey: ctx.extensions?.poolKey || ctx,
          capabilityGrant: runningRec.capabilityGrant,
          parentSubagentId: runningRec.parentSubagentId,
        },
      };

      let result;
      if (runningRec.kind === 'implement') {
        result = await runtime.runIsolatedImplement(childCtx, {
          goal: userMessage || runningRec.contextPacket?.goal || 'implement task',
          messages: childMessages,
          maxTurns,
          subagentId,
          batchId: runningRec.batchId,
          capabilityGrant: runningRec.capabilityGrant,
          markerGoal: runningRec.title || runningRec.contextPacket?.goal,
        });
      } else {
        result = await runtime.runExplore(childCtx, {
          goal: userMessage || runningRec.contextPacket?.goal || 'explore task',
          messages: childMessages,
          maxTurns,
          subagentId,
          batchId: runningRec.batchId,
          capabilityGrant: runningRec.capabilityGrant,
        });
      }

      const prevBudget = runningRec.budgetState || {};
      const deltaBudget = result?.budgetDelta || {};
      const nextBudget = {
        consumedTokens: (Number(prevBudget.consumedTokens) || 0) + (Number(deltaBudget.tokens) || 0),
        consumedCost: (Number(prevBudget.consumedCost) || 0) + (Number(deltaBudget.cost) || 0),
        consumedSteps: (Number(prevBudget.consumedSteps) || 0) + (Number(result?.turns) || 0),
        consumedToolCalls: (Number(prevBudget.consumedToolCalls) || 0) + (Array.isArray(result?.agentLog) ? result.agentLog.length : 0),
        lastPauseReason: result?.terminalReason === 'budget_paused' ? 'budget_paused' : null,
      };

      const assistantReply = String(result?.summary || result?.error || '').trim();
      const nextMessages = [...runningRec.messages];
      if (assistantReply) {
        nextMessages.push({ role: 'assistant', content: assistantReply, turn: turnNumber, ts: now() });
      }

      const isBudgetPaused = result?.terminalReason === 'budget_paused' || result?.code === 'BUDGET_EXCEEDED';
      const isManualPaused = runMeta.intent === 'pause' || result?.code === 'SUBAGENT_PAUSED';
      if (isManualPaused) {
        const pausedRec = store.updateAgent(subagentId, {
          state: SUBAGENT_STATES.PAUSED,
          lastError: '已暂停',
        });
        syncBackgroundTask(pausedRec);
        emit({
          type: 'subagent:state',
          subagentId,
          batchId: pausedRec.batchId,
          state: pausedRec.state,
          summary: summarizeRecord(pausedRec),
        });
        return { ok: false, paused: true, code: 'SUBAGENT_PAUSED', subagentId, state: pausedRec.state, error: '子 Agent 已暂停' };
      }
      const nextState = isBudgetPaused
        ? SUBAGENT_STATES.PAUSED
        : result?.ok
          ? SUBAGENT_STATES.COMPLETED
          : SUBAGENT_STATES.FAILED;

      const worktreeResultId = result?.result?.id || runningRec.worktreeResultId || null;
      const worktreeInfo = resolveWorktreeInfo(worktreeResultId);
      const nextFp = computeConfigFingerprint({
        projectBindingId: runningRec.projectBindingId,
        modelBinding: ctx.modelBinding ?? ctx.extensions?.modelBinding,
        capabilityGrant: runningRec.capabilityGrant,
        worktreeInfo,
      });

      const updated = store.updateAgent(subagentId, {
        state: nextState,
        messages: nextMessages,
        budgetState: nextBudget,
        worktreeResultId,
        configFingerprint: nextFp,
        claimState: worktreeResultId ? CLAIM_STATES.UNCLAIMED : runningRec.claimState,
        lastSummary: assistantReply,
        lastError: result?.ok ? null : (result?.error || null),
      });
      syncBackgroundTask(updated);
      emit({
        type: 'subagent:turn_complete',
        subagentId,
        batchId: updated.batchId,
        state: updated.state,
        turn: turnNumber,
        ok: Boolean(result?.ok),
        worktreeResultId,
        summary: summarizeRecord(updated),
      });

      return {
        ...result,
        subagentId,
        batchId: updated.batchId,
        state: updated.state,
        turn: turnNumber,
        budgetState: updated.budgetState,
        worktreeResultId,
      };
    } catch (err) {
      const intent = runMeta.intent;
      const isPause = intent === 'pause' || err?.code === 'SUBAGENT_PAUSED';
      const isCancel = intent === 'cancel' || err?.code === 'ABORTED';
      const nextState = isPause
        ? SUBAGENT_STATES.PAUSED
        : isCancel
          ? SUBAGENT_STATES.CANCELLED
          : SUBAGENT_STATES.FAILED;
      const updated = store.updateAgent(subagentId, {
        state: nextState,
        lastError: isPause ? '已暂停' : (err?.message || String(err)),
      });
      syncBackgroundTask(updated);
      emit({
        type: 'subagent:state',
        subagentId,
        batchId: updated.batchId,
        state: updated.state,
        error: updated.lastError,
        summary: summarizeRecord(updated),
      });
      if (isPause) {
        return { ok: false, paused: true, code: 'SUBAGENT_PAUSED', subagentId, state: updated.state, error: '子 Agent 已暂停' };
      }
      if (isCancel) {
        return { ok: false, cancelled: true, code: 'ABORTED', subagentId, state: updated.state, error: '子 Agent 已取消' };
      }
      return { ok: false, code: err?.code || 'SUBAGENT_FAILED', subagentId, state: updated.state, error: err?.message || String(err) };
    } finally {
      activeRuns.delete(subagentId);
      if (acquired) releaseTotalSlot();
    }
  }

  async function spawn(ctx, {
    kind = 'explore',
    goal,
    contextPacket = null,
    capabilities = null,
    maxTurns,
    batchId = null,
    title = null,
  } = {}) {
    const normalizedKind = kind === 'implement' ? 'implement' : 'explore';
    const currentDepth = Math.max(0, Math.floor(Number(ctx?.subagentDepth) || 0));
    const maxDepth = clampMaxDepth(ctx?.settings?.subagentMaxDepth);
    if (currentDepth >= maxDepth) {
      return {
        ok: false,
        kind: normalizedKind,
        code: 'SUBAGENT_DEPTH_EXCEEDED',
        error: `子 Agent 嵌套深度已达上限 (${maxDepth})`,
      };
    }

    const packet = buildContextPacket({
      projectRoot: ctx?.project?.path,
      goal,
      rawPacket: contextPacket,
    });
    if (!packet.goal || packet.goal.length < 4) {
      return { ok: false, kind: normalizedKind, code: 'SUBAGENT_GOAL_INVALID', error: 'goal 过短（至少 4 个字符）' };
    }

    const grantRes = resolveCapabilityGrant({
      kind: normalizedKind,
      requested: capabilities,
      parentCapabilities: extractParentCapabilities(ctx),
      currentDepth: currentDepth + 1,
      maxDepth,
      policy: {
        mcpEnabled: ctx?.settings?.mcpEnabled === true,
        skillsEnabled: ctx?.settings?.skillsEnabled !== false,
        subagentEnabled: ctx?.settings?.subagentEnabled !== false,
      },
      strict: true,
    });
    if (!grantRes.ok) {
      return {
        ok: false,
        kind: normalizedKind,
        code: grantRes.code,
        error: grantRes.error,
        denied: grantRes.denied,
      };
    }

    const subagentId = createSubagentId();
    const formattedPrompt = formatContextPacketMessage(packet);
    const projectBindingId = ctx?.modelBinding?.projectBindingId ?? ctx?.extensions?.modelBinding?.projectBindingId ?? ctx?.projectBindingId ?? null;
    const fp = computeConfigFingerprint({
      projectBindingId,
      modelBinding: ctx?.modelBinding ?? ctx?.extensions?.modelBinding,
      capabilityGrant: grantRes.grant,
    });

    const rec = store.createAgent({
      subagentId,
      projectBindingId,
      parentSessionId: ctx?.sessionKey || null,
      parentRunId: ctx?.extensions?.runId || null,
      parentSubagentId: ctx?.extensions?.subagentId || null,
      batchId,
      depth: currentDepth + 1,
      kind: normalizedKind,
      title: title || packet.goal.slice(0, 80),
      state: SUBAGENT_STATES.QUEUED,
      contextPacket: packet,
      capabilityGrant: grantRes.grant,
      configFingerprint: fp,
      messages: [{ role: 'user', content: formattedPrompt, turn: 1, ts: now() }],
    });

    const taskId = registerBackgroundTask(rec);
    const withTask = taskId ? store.updateAgent(subagentId, { taskId }) : rec;

    emit({
      type: 'subagent:created',
      subagentId,
      batchId: withTask.batchId,
      kind: normalizedKind,
      state: withTask.state,
      summary: summarizeRecord(withTask),
    });

    return executeTurn(ctx, withTask, { userMessage: formattedPrompt, maxTurns });
  }

  async function sendMessage(ctx, { subagentId, message, contextPacket = null, maxTurns } = {}) {
    const rec = store.getAgent(subagentId);
    if (!rec) {
      return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    }
    if (ACTIVE_SUBAGENT_STATES.has(rec.state) || activeRuns.has(subagentId)) {
      return { ok: false, code: 'SUBAGENT_BUSY', error: '子 Agent 正在运行中，请先等待完成或暂停' };
    }
    if (
      rec.state === SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME
      || rec.state === SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED
      || rec.state === SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN
    ) {
      return {
        ok: false,
        code: 'SUBAGENT_RESUME_REQUIRED',
        error: `子 Agent 当前处于 ${rec.state} 状态，请先通过 resume 核对恢复`,
      };
    }

    const text = String(message || '').trim();
    if (text.length < 2) {
      return { ok: false, code: 'SUBAGENT_MESSAGE_INVALID', error: '追问消息过短' };
    }
    const packet = contextPacket
      ? buildContextPacket({ projectRoot: ctx?.project?.path, goal: text, rawPacket: contextPacket })
      : buildContextPacket({ projectRoot: ctx?.project?.path, goal: text });
    const formatted = formatContextPacketMessage(packet);

    const nextTurn = rec.messages.filter((m) => m.role === 'user').length + 1;
    const queued = store.updateAgent(subagentId, {
      state: SUBAGENT_STATES.QUEUED,
      messages: [...rec.messages, { role: 'user', content: formatted, turn: nextTurn, ts: now() }],
    });

    return executeTurn(ctx, queued, { userMessage: formatted, maxTurns });
  }

  function pause(subagentId) {
    const rec = store.getAgent(subagentId);
    if (!rec) return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    const active = activeRuns.get(subagentId);
    if (active) {
      active.intent = 'pause';
      active.controller.abort(makeControlError('SUBAGENT_PAUSED', '用户暂停子 Agent'));
      return { ok: true, subagentId, state: SUBAGENT_STATES.PAUSED, pending: true };
    }
    if (rec.state === SUBAGENT_STATES.QUEUED) {
      const updated = store.updateAgent(subagentId, { state: SUBAGENT_STATES.PAUSED, lastError: '已暂停' });
      syncBackgroundTask(updated);
      emit({ type: 'subagent:state', subagentId, state: updated.state, summary: summarizeRecord(updated) });
      return { ok: true, subagentId, state: updated.state };
    }
    return { ok: false, code: 'SUBAGENT_STATE_INVALID', error: `当前状态 (${rec.state}) 无法暂停` };
  }

  function cancel(subagentId) {
    const rec = store.getAgent(subagentId);
    if (!rec) return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    const active = activeRuns.get(subagentId);
    if (active) {
      active.intent = 'cancel';
      active.controller.abort(makeControlError('ABORTED', '用户取消子 Agent'));
      return { ok: true, subagentId, state: SUBAGENT_STATES.CANCELLED, pending: true };
    }
    if (rec.state !== SUBAGENT_STATES.COMPLETED && rec.state !== SUBAGENT_STATES.CANCELLED) {
      const updated = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.CANCELLED,
        claimState: rec.claimState === CLAIM_STATES.UNCLAIMED ? CLAIM_STATES.DISCARDED : rec.claimState,
        lastError: '已取消',
      });
      syncBackgroundTask(updated);
      emit({ type: 'subagent:state', subagentId, state: updated.state, summary: summarizeRecord(updated) });
      return { ok: true, subagentId, state: updated.state };
    }
    return { ok: true, subagentId, state: rec.state };
  }

  function preflightResume(ctx, subagentId) {
    const rec = store.getAgent(subagentId);
    if (!rec) {
      return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    }
    const maxDepth = clampMaxDepth(ctx?.settings?.subagentMaxDepth);
    const regrant = resolveCapabilityGrant({
      kind: rec.kind,
      requested: rec.capabilityGrant,
      parentCapabilities: extractParentCapabilities(ctx),
      currentDepth: rec.depth,
      maxDepth,
      policy: {
        mcpEnabled: ctx?.settings?.mcpEnabled === true,
        skillsEnabled: ctx?.settings?.skillsEnabled !== false,
        subagentEnabled: ctx?.settings?.subagentEnabled !== false,
      },
      strict: false,
    });
    const currentGrant = regrant.grant;
    const worktreeInfo = resolveWorktreeInfo(rec.worktreeResultId);
    const projectBindingId = ctx?.modelBinding?.projectBindingId ?? ctx?.extensions?.modelBinding?.projectBindingId ?? ctx?.projectBindingId ?? rec.projectBindingId;
    const currentFp = computeConfigFingerprint({
      projectBindingId,
      modelBinding: ctx?.modelBinding ?? ctx?.extensions?.modelBinding,
      capabilityGrant: currentGrant,
      worktreeInfo,
    });

    const drifts = diffConfigFingerprint(rec.configFingerprint, currentFp, rec.capabilityGrant, currentGrant);
    if (rec.worktreeResultId && worktreeInfo?.missing) {
      drifts.push({ field: 'worktreeResult', before: rec.worktreeResultId, after: null, severity: 'external_uncertain' });
    }
    const privilegeShrunk = rec.capabilityGrant ? !isGrantSubset(rec.capabilityGrant, currentGrant) : false;
    const externalUncertain = drifts.some((d) => d.severity === 'external_uncertain');
    const blockingProjectDrift = drifts.some((d) => d.severity === 'blocking');

    return {
      ok: true,
      subagentId,
      state: rec.state,
      recoveryState: rec.recoveryState,
      drifts,
      privilegeShrunk,
      externalUncertain,
      blockingProjectDrift,
      requiresConfirm: drifts.length > 0 || privilegeShrunk || externalUncertain,
      effectiveGrant: currentGrant,
      currentFingerprint: currentFp,
    };
  }

  async function resume(ctx, {
    subagentId,
    message = '',
    confirmDrift = false,
    allowPrivilegeShrink = false,
    maxTurns,
  } = {}) {
    const rec = store.getAgent(subagentId);
    if (!rec) return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    if (ACTIVE_SUBAGENT_STATES.has(rec.state) || activeRuns.has(subagentId)) {
      return { ok: false, code: 'SUBAGENT_BUSY', error: '子 Agent 正在运行中' };
    }

    const pre = preflightResume(ctx, subagentId);
    if (!pre.ok) return pre;

    if (pre.blockingProjectDrift) {
      const blocked = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
        lastDrift: pre.drifts,
        lastError: '项目绑定已变更，禁止跨项目恢复子 Agent',
      });
      syncBackgroundTask(blocked);
      return { ok: false, code: 'SUBAGENT_PROJECT_MISMATCH', error: blocked.lastError, drifts: pre.drifts };
    }

    if (pre.externalUncertain && !confirmDrift) {
      const unc = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.EXTERNAL_STATE_UNCERTAIN,
        lastDrift: pre.drifts,
        lastError: '外部 worktree 或基线状态已变化，请核对后显式确认恢复',
      });
      syncBackgroundTask(unc);
      emit({ type: 'subagent:state', subagentId, state: unc.state, drifts: pre.drifts, summary: summarizeRecord(unc) });
      return { ok: false, code: 'SUBAGENT_EXTERNAL_UNCERTAIN', error: unc.lastError, drifts: pre.drifts, requiresConfirm: true };
    }

    if (pre.privilegeShrunk && !allowPrivilegeShrink && !confirmDrift) {
      const blocked = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
        lastDrift: pre.drifts,
        lastError: '当前策略权限已收紧，需显式确认以降权能力恢复',
      });
      syncBackgroundTask(blocked);
      emit({ type: 'subagent:state', subagentId, state: blocked.state, drifts: pre.drifts, summary: summarizeRecord(blocked) });
      return { ok: false, code: 'SUBAGENT_CONFIG_DRIFT', error: blocked.lastError, drifts: pre.drifts, requiresConfirm: true };
    }

    if (pre.drifts.length > 0 && !confirmDrift) {
      const blocked = store.updateAgent(subagentId, {
        state: SUBAGENT_STATES.CONFIG_CHANGED_BLOCKED,
        lastDrift: pre.drifts,
        lastError: '子 Agent 配置指纹已漂移，请确认后恢复',
      });
      syncBackgroundTask(blocked);
      emit({ type: 'subagent:state', subagentId, state: blocked.state, drifts: pre.drifts, summary: summarizeRecord(blocked) });
      return { ok: false, code: 'SUBAGENT_CONFIG_DRIFT', error: blocked.lastError, drifts: pre.drifts, requiresConfirm: true };
    }

    const followUp = String(message || '').trim() || '请从上次进度继续完成剩余工作。';
    const nextTurn = rec.messages.filter((m) => m.role === 'user').length + 1;
    const queued = store.updateAgent(subagentId, {
      state: SUBAGENT_STATES.QUEUED,
      recoveryState: RECOVERY_STATES.NONE,
      claimState: rec.claimState === CLAIM_STATES.UNCLAIMED ? CLAIM_STATES.CLAIMED : rec.claimState,
      capabilityGrant: pre.effectiveGrant,
      configFingerprint: pre.currentFingerprint,
      lastDrift: null,
      messages: [...rec.messages, { role: 'user', content: followUp, turn: nextTurn, ts: now() }],
    });

    return executeTurn(ctx, queued, { userMessage: followUp, maxTurns });
  }

  function claim(subagentId, { action = 'claim' } = {}) {
    const rec = store.getAgent(subagentId);
    if (!rec) return { ok: false, code: 'SUBAGENT_NOT_FOUND', error: `未找到子 Agent: ${subagentId}` };
    const nextClaim = action === 'discard' ? CLAIM_STATES.DISCARDED : CLAIM_STATES.CLAIMED;
    const patch = { claimState: nextClaim };
    if (action === 'discard' && rec.state === SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME) {
      patch.state = SUBAGENT_STATES.CANCELLED;
    }
    const updated = store.updateAgent(subagentId, patch);
    syncBackgroundTask(updated);
    emit({ type: 'subagent:claimed', subagentId, claimState: nextClaim, summary: summarizeRecord(updated) });
    return { ok: true, subagentId, claimState: updated.claimState, state: updated.state };
  }

  async function runImplements(ctx, { tasks, goals, maxTurns, maxParallel } = {}) {
    const inputList = Array.isArray(tasks) ? tasks : (Array.isArray(goals) ? goals : null);
    if (!Array.isArray(inputList) || inputList.length === 0) {
      return { ok: false, code: 'SUBAGENT_TASKS_INVALID', error: 'tasks 必须为非空数组', results: [] };
    }
    let truncated = false;
    let list = inputList;
    if (list.length > IMPLEMENT_BATCH_MAX) {
      list = list.slice(0, IMPLEMENT_BATCH_MAX);
      truncated = true;
    }
    const batchId = createBatchId();
    const projectBindingId = ctx?.modelBinding?.projectBindingId ?? ctx?.extensions?.modelBinding?.projectBindingId ?? ctx?.projectBindingId ?? null;
    store.saveBatch({
      batchId,
      projectBindingId,
      parentSessionId: ctx?.sessionKey || null,
      parentRunId: ctx?.extensions?.runId || null,
      subagentIds: [],
    });

    // Ensure parallel implement pool is enabled (>= 2) unless user explicitly capped at 1
    const parallelCtx = {
      ...ctx,
      settings: {
        ...(ctx?.settings || {}),
        implementMaxParallel: clampInt(maxParallel ?? ctx?.settings?.implementMaxParallel, 1, 4, 2),
      },
    };

    const results = await Promise.all(
      list.map((item) => {
        const spec = typeof item === 'string' ? { goal: item } : (item || {});
        return spawn(parallelCtx, {
          kind: 'implement',
          goal: spec.goal,
          title: spec.title,
          contextPacket: spec.contextPacket,
          capabilities: spec.capabilities,
          maxTurns: spec.maxTurns ?? maxTurns,
          batchId,
        });
      })
    );

    const subagentIds = results.map((r) => r?.subagentId).filter(Boolean);
    store.saveBatch({
      batchId,
      projectBindingId,
      parentSessionId: ctx?.sessionKey || null,
      parentRunId: ctx?.extensions?.runId || null,
      subagentIds,
    });

    emit({
      type: 'subagent:batch_complete',
      batchId,
      subagentIds,
      ok: results.every((r) => r && r.ok),
    });

    return {
      ok: results.every((r) => r && r.ok),
      parallel: true,
      batchId,
      subagentIds,
      results,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  function hydrateOnStartup() {
    const res = store.hydrateOnStartup();
    for (const id of (res.interruptedIds || [])) {
      const rec = store.getAgent(id);
      if (rec) syncBackgroundTask(rec);
    }
    return res;
  }

  return {
    spawn,
    sendMessage,
    pause,
    cancel,
    preflightResume,
    resume,
    claim,
    runImplements,
    list: (filter) => store.listAgents(filter),
    get: (subagentId) => store.getAgent(subagentId),
    getBatch: (batchId) => store.getBatch(batchId),
    listBatches: () => store.listBatches(),
    prune: (opts) => store.prune(opts),
    hydrateOnStartup,
    subscribe,
  };
}

module.exports = {
  IMPLEMENT_BATCH_MAX,
  createSubagentCoordinator,
};
