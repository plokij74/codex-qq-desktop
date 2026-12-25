'use strict';

const { AGENT_EVENTS } = require('./agent-events');
const { assertSafeChildPath } = require('./worktree');
const { isResolvedModelBinding } = require('./model-profiles');
const { assistantContextPolicy } = require('./assistant-policy');
const { createSubagentId, createBatchId } = require('./subagent-store');
const { clampMaxDepth } = require('./subagent-capability-grant');
const { resolvePendingLimit } = require('./worktree-state');

const SUMMARY_MAX = 8 * 1024;
const GOALS_MAX = 6;
const LOG_MAX_ITEMS = 20;
const LOG_SUMMARY_MAX = 200;

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function makeAbortedError() {
  const err = new Error('已停止');
  err.code = 'ABORTED';
  return err;
}

/**
 * Merge spawn_implement tool-result fileChanges into the parent run array.
 * Strategy A: tool-result driven, path+op dedupe. No FILE_CHANGE emission here.
 *
 * @param {Array<{ path?: string, op?: string, stats?: object }>} parentArr
 * @param {string} toolName
 * @param {string} resultStr
 * @returns {Array} parentArr (mutated)
 */
function mergeSubagentFileChanges(parentArr, toolName, resultStr) {
  if (!Array.isArray(parentArr)) return parentArr;
  const name = String(toolName || '');
  if (name !== 'spawn_implement' && name !== 'spawn_implements') return parentArr;

  let parsed;
  try {
    parsed = JSON.parse(String(resultStr ?? ''));
  } catch {
    return parentArr;
  }
  if (!parsed || parsed.ok === false) return parentArr;
  if (parsed.isolation === 'worktree') return parentArr;
  // Prefer spawn_implement; also accept explicit kind === 'implement'
  if (parsed.kind != null && parsed.kind !== 'implement') return parentArr;
  if (!Array.isArray(parsed.fileChanges)) return parentArr;

  for (const fc of parsed.fileChanges) {
    if (!fc || typeof fc !== 'object' || !fc.path) continue;
    const path = String(fc.path);
    const op = fc.op != null ? String(fc.op) : 'write';
    if (parentArr.some((x) => x && x.path === path && x.op === op)) continue;
    const entry = { path, op };
    if (fc.stats != null) entry.stats = fc.stats;
    parentArr.push(entry);
  }
  return parentArr;
}

function createSubagentRuntime({ runLoop, worktreeManager } = {}) {
  if (typeof runLoop !== 'function') {
    throw new Error('createSubagentRuntime requires runLoop');
  }

  const boundChatFunctions = new WeakSet();

  function modelBindingFor(ctx) {
    return ctx.modelBinding ?? ctx.extensions?.modelBinding;
  }

  function bindingPrecheck(ctx, kind) {
    const modelBinding = modelBindingFor(ctx);
    if (modelBinding == null) return null;
    if (!isResolvedModelBinding(modelBinding)) {
      return { ok: false, kind, code: 'MODEL_BINDING_INVALID', error: '子 Agent 需要真实模型绑定' };
    }
    try {
      assistantContextPolicy(modelBinding, ctx.project);
    } catch (error) {
      return { ok: false, kind, code: error.code, error: error.message };
    }
    if (typeof ctx.extensions?.createBoundChat !== 'function') {
      return { ok: false, kind, code: 'MODEL_BOUND_CHAT_REQUIRED', error: '子 Agent 需要 host createBoundChat 工厂，不能共享父模型状态或重新解析旧设置' };
    }
    return null;
  }

  let idSeq = 0;
  function nextId() {
    idSeq += 1;
    return createSubagentId();
  }

  /** @type {Map<object, { active: number, wait: Array<() => void> }>} */
  const explorePools = new Map();
  /** @type {Map<object, { active: number, wait: Array<() => void> }>} */
  const implementPools = new Map();

  function poolKey(ctx) {
    return ctx?.extensions?.poolKey || ctx; // share pool across derived childCtx for the same parent run
  }

  function getExplorePool(ctx) {
    const key = poolKey(ctx);
    let p = explorePools.get(key);
    if (!p) {
      p = { active: 0, wait: [] };
      explorePools.set(key, p);
    }
    return p;
  }

  function getImplementPool(ctx) {
    const key = poolKey(ctx);
    let p = implementPools.get(key);
    if (!p) {
      p = { active: 0, wait: [] };
      implementPools.set(key, p);
    }
    return p;
  }

  function exploreLimit(ctx) {
    return clampInt(ctx?.settings?.exploreMaxParallel, 1, 3, 2);
  }

  function implementLimit(ctx) {
    // Preserve legacy serialized behavior when implementMaxParallel is omitted.
    if (ctx?.settings?.implementMaxParallel === undefined) return 1;
    return clampInt(ctx.settings.implementMaxParallel, 1, 4, 2);
  }

  async function acquirePool(pool, limit, signal) {
    for (;;) {
      if (signal?.aborted) throw makeAbortedError();
      if (pool.active < limit) {
        pool.active += 1;
        return;
      }
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject };
        pool.wait.push(entry);
        if (signal) {
          const onAbort = () => {
            const i = pool.wait.indexOf(entry);
            if (i >= 0) pool.wait.splice(i, 1);
            reject(makeAbortedError());
          };
          entry.onAbort = onAbort;
          entry.signal = signal;
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      return;
    }
  }

  function releasePool(pool) {
    const next = pool.wait.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        try { next.signal.removeEventListener('abort', next.onAbort); } catch { /* ignore */ }
      }
      next.resolve();
    } else {
      pool.active = Math.max(0, pool.active - 1);
    }
  }

  async function acquireExplore(ctx) {
    return acquirePool(getExplorePool(ctx), exploreLimit(ctx), ctx.signal);
  }

  function releaseExplore(ctx) {
    releasePool(getExplorePool(ctx));
  }

  async function withImplementLock(ctx, fn) {
    const pool = getImplementPool(ctx);
    const limit = implementLimit(ctx);
    await acquirePool(pool, limit, ctx.signal);
    try {
      return await fn();
    } finally {
      releasePool(pool);
    }
  }

  function normalizeGoal(goal) {
    return String(goal || '').trim();
  }

  function clampMaxTurns(kind, raw) {
    if (kind === 'implement') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return 6;
      return clampInt(n, 1, 12, 6);
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return 4;
    return clampInt(n, 1, 8, 4);
  }

  function slimLog(agentLog) {
    if (!Array.isArray(agentLog)) return [];
    return agentLog.slice(0, LOG_MAX_ITEMS).map((x) => ({
      tool: x.tool,
      ok: x.ok,
      summary: String(x.summary || '').slice(0, LOG_SUMMARY_MAX),
    }));
  }

  function childSettings(parentSettings, maxTurns, capabilityGrant) {
    const allowMcp = Boolean(capabilityGrant && Array.isArray(capabilityGrant.mcpTools) && capabilityGrant.mcpTools.length > 0 && parentSettings?.mcpEnabled);
    const allowSkills = Boolean(capabilityGrant && Array.isArray(capabilityGrant.skills) && capabilityGrant.skills.length > 0 && parentSettings?.skillsEnabled !== false);
    const allowSpawn = Boolean(capabilityGrant && capabilityGrant.allowSpawn === true && parentSettings?.subagentEnabled !== false);
    return {
      ...parentSettings,
      maxAgentTurns: maxTurns,
      skillsEnabled: allowSkills,
      terminalEnabled: false,
      mcpEnabled: allowMcp,
      subagentEnabled: allowSpawn,
      verifyBeforeDone: false,
      hooksEnabled: false,
      webEnabled: false,
    };
  }

  function childExtensions(parentExt, capabilityGrant) {
    const childExt = { ...(parentExt || {}) };
    const allowMcp = Boolean(capabilityGrant && Array.isArray(capabilityGrant.mcpTools) && capabilityGrant.mcpTools.length > 0);
    const allowSkills = Boolean(capabilityGrant && Array.isArray(capabilityGrant.skills) && capabilityGrant.skills.length > 0);
    const allowSpawn = Boolean(capabilityGrant && capabilityGrant.allowSpawn === true);
    if (!allowMcp) delete childExt.mcpHub;
    delete childExt.mcpOAuthManager;
    if (!allowSpawn) delete childExt.subagentRuntime;
    delete childExt.worktreeManager;
    delete childExt.toolRoute;
    if (!allowSkills) delete childExt.skillCatalog;
    delete childExt.providerState;
    delete childExt.advertisedTools;
    delete childExt.contextPolicy;
    if (capabilityGrant) childExt.capabilityGrant = capabilityGrant;
    return childExt;
  }

  function isolatedGate(childProjectPath) {
    const readTools = new Set(['list_dir', 'read_file', 'grep', 'glob', 'git_status', 'git_diff']);
    const writeTools = new Set(['write_file', 'search_replace']);
    return {
      async validatePath({ tool, risk, path: relPath, allowMissing } = {}) {
        const name = String(tool || '');
        const value = String(relPath || '').replace(/\\/g, '/');
        if (risk !== 'read' && risk !== 'write') return { allowed: false, reason: '隔离路径校验只允许读写工具' };
        if ((risk === 'read' && !readTools.has(name)) || (risk === 'write' && !writeTools.has(name))) {
          return { allowed: false, reason: '隔离子 Agent 工具不在允许列表' };
        }
        try {
          await assertSafeChildPath(childProjectPath, value, { allowMissing: allowMissing === true });
          return { allowed: true };
        } catch (err) {
          return { allowed: false, reason: err.message || '隔离路径不安全' };
        }
      },
      async authorize({ tool, risk, path: relPath, signal } = {}) {
        if (signal?.aborted) throw makeAbortedError();
        const name = String(tool || '');
        const value = String(relPath || '').replace(/\\/g, '/');
        if (value === '.git' || value.startsWith('.git/')) {
          return { allowed: false, reason: '隔离 worktree 的 Git 管理路径不可访问' };
        }
        if (risk === 'read' && readTools.has(name)) {
          if (value && name !== 'glob' && name !== 'git_status') {
            const checked = await this.validatePath({ tool: name, risk, path: value });
            if (!checked.allowed) return checked;
          }
          return { allowed: true };
        }
        if (risk === 'write' && writeTools.has(name)) {
          return this.validatePath({ tool: name, risk, path: value, allowMissing: true });
        }
        return { allowed: false, reason: '隔离子 Agent 只允许项目内安全读写工具' };
      },
      resolveApproval() { return false; },
      rememberSession() {},
      riskForTool(tool) {
        return readTools.has(String(tool || '')) ? 'read' : writeTools.has(String(tool || '')) ? 'write' : 'write';
      },
    };
  }

  async function runChild(ctx, {
    kind,
    goal,
    messages: customMessages,
    maxTurns,
    batchId,
    childProject,
    childGate,
    worktreeHandle,
    subagentId: requestedId,
    capabilityGrant = null,
  }) {
    const currentDepth = Math.max(0, Math.floor(Number(ctx.subagentDepth) || 0));
    const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
    if (currentDepth >= maxDepth) {
      return { ok: false, kind, error: '子 Agent 内禁止再次 spawn' };
    }
    const g = normalizeGoal(goal);
    if (g.length < 4) {
      return { ok: false, kind, error: 'goal 过短（至少 4 个字符）' };
    }
    const turns = clampMaxTurns(kind, maxTurns);
    const subagentId = requestedId || nextId();
    const nextDepth = currentDepth + 1;
    const t0 = Date.now();

    if (ctx.signal?.aborted) throw makeAbortedError();

    const parentBudget = ctx.extensions?.runBudget || null;
    let releaseBudgetSlot = null;
    let childBudget = null;
    if (parentBudget) {
      releaseBudgetSlot = parentBudget.acquireSubagentSlot(subagentId);
      childBudget = parentBudget.createChildBudget({
        scope: 'subagent',
        scopeId: subagentId,
        limits: ctx.settings?.subagentBudgetDefaults || {},
      });
    }

    ctx.onEvent?.({
      type: AGENT_EVENTS.SUBAGENT_START,
      subagentId,
      kind,
      goal: g,
      maxTurns: turns,
      ...(batchId ? { batchId } : {}),
    });

    try {
      const modelBinding = modelBindingFor(ctx);
      let chatFn;
      const effectiveGrant = capabilityGrant || ctx.extensions?.capabilityGrant || null;
      const extensions = childExtensions(ctx.extensions, effectiveGrant);
      extensions.subagentId = subagentId;
      extensions.attribution = {
        ...(ctx.extensions?.attribution && typeof ctx.extensions.attribution === 'object' ? ctx.extensions.attribution : {}),
        subagentId,
      };
      if (childBudget) extensions.runBudget = childBudget;
      if (modelBinding != null) {
        chatFn = await ctx.extensions.createBoundChat(kind, { signal: ctx.signal });
        if (typeof chatFn !== 'function' || chatFn === ctx.chatFn || boundChatFunctions.has(chatFn)) {
          const error = new Error('每个子 Agent 必须得到独立的 model-bound chat closure');
          error.code = 'MODEL_BOUND_CHAT_REQUIRED';
          throw error;
        }
        boundChatFunctions.add(chatFn);
        extensions.modelBinding = modelBinding;
        extensions.projectBindingId = modelBinding.projectBindingId;
      }
      const loopMessages = Array.isArray(customMessages) && customMessages.length > 0
        ? customMessages
        : [{ role: 'user', content: g }];
      const result = await runLoop({
        project: childProject || ctx.project,
        modelBinding,
        chatFn,
        settings: childSettings(ctx.settings, turns, effectiveGrant),
        messages: loopMessages,
        gate: childGate || ctx.gate,
        onEvent: (ev) => {
          if (ev && typeof ev === 'object') {
            ctx.onEvent?.({ ...ev, subagent: true, subagentId, kind });
          }
        },
        signal: ctx.signal,
        sessionKey: ctx.sessionKey,
        agentMode: 'agent',
        subagentDepth: nextDepth,
        subagentKind: kind,
        registry: ctx.registry,
        extensions,
      });

      const summary = String(result.content || '').slice(0, SUMMARY_MAX);
      const fileChanges = Array.isArray(result.fileChanges)
        ? result.fileChanges.map((fc) => ({
          path: fc.path,
          op: fc.op,
          stats: fc.stats,
        }))
        : [];
      const budgetDelta = childBudget && typeof childBudget.getSnapshot === 'function'
        ? childBudget.getSnapshot()
        : (result.usage ? { tokens: Number(result.usage.totalTokens) || 0, cost: Number(result.usage.cost) || 0 } : null);
      const out = {
        ok: true,
        kind,
        subagentId,
        summary,
        turns: result.turns,
        terminalReason: result.terminalReason || 'completed',
        agentLog: slimLog(result.agentLog),
        ...(budgetDelta ? { budgetDelta } : {}),
      };
      if (kind === 'implement' && !worktreeHandle) out.fileChanges = fileChanges;

      ctx.onEvent?.({
        type: AGENT_EVENTS.SUBAGENT_END,
        subagentId,
        kind,
        ok: true,
        summary,
        durationMs: Date.now() - t0,
        fileChangeCount: fileChanges.length,
        ...(batchId ? { batchId } : {}),
        ...(kind === 'implement' && fileChanges.length && !worktreeHandle ? { fileChanges } : {}),
      });
      return out;
    } catch (err) {
      const msg = err?.message || String(err);
      const details = {
        ...(typeof err?.code === 'string' ? { code: err.code } : {}),
        ...(err?.partialOutput !== undefined ? { partialOutput: err.partialOutput } : {}),
      };
      ctx.onEvent?.({
        type: AGENT_EVENTS.SUBAGENT_END,
        ...details,
        subagentId,
        kind,
        ok: false,
        error: msg,
        durationMs: Date.now() - t0,
        ...(batchId ? { batchId } : {}),
      });
      if (err?.code === 'ABORTED' || err?.code === 'SUBAGENT_PAUSED') throw err;
      return { ok: false, kind, subagentId, error: msg, ...details };
    } finally {
      if (typeof releaseBudgetSlot === 'function') {
        try { releaseBudgetSlot(); } catch {}
      }
    }
  }

  function precheckChild(ctx, { kind, goal }) {
    const currentDepth = Math.max(0, Math.floor(Number(ctx.subagentDepth) || 0));
    const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
    if (currentDepth >= maxDepth) {
      return { ok: false, kind, error: '子 Agent 内禁止再次 spawn' };
    }
    const g = normalizeGoal(goal);
    if (g.length < 4) {
      return { ok: false, kind, error: 'goal 过短（至少 4 个字符）' };
    }
    return bindingPrecheck(ctx, kind);
  }

  async function runExplore(ctx, { goal, messages, maxTurns, batchId, subagentId, capabilityGrant } = {}) {
    const early = precheckChild(ctx, { kind: 'explore', goal });
    if (early) return early;
    await acquireExplore(ctx);
    try {
      return await runChild(ctx, { kind: 'explore', goal, messages, maxTurns, batchId, subagentId, capabilityGrant });
    } finally {
      releaseExplore(ctx);
    }
  }

  function opaqueWorktreeResult(result) {
    if (!result) return null;
    return {
      id: result.id,
      state: result.state,
      incomplete: result.incomplete === true,
      fileCount: result.stats?.files || 0,
      additions: result.stats?.additions || 0,
      deletions: result.stats?.deletions || 0,
      hasBinary: (result.stats?.binaryFiles || 0) > 0,
      message: '改动在隔离 worktree 中，等待用户审阅',
    };
  }

  async function runIsolatedImplement(ctx, {
    goal, messages, maxTurns, subagentId: requestedId, batchId, capabilityGrant, markerGoal, createWorktree,
  } = {}) {
    const early = precheckChild(ctx, { kind: 'implement', goal });
    if (early) return early;
    return withImplementLock(ctx, async () => {
      const manager = worktreeManager || ctx.extensions?.worktreeManager;
      if (!manager || (typeof createWorktree !== 'function' && typeof manager.create !== 'function')) {
        return {
          ok: false,
          kind: 'implement',
          isolation: 'worktree',
          code: 'WORKTREE_UNAVAILABLE',
          error: '隔离 worktree manager 不可用，已拒绝在主项目中执行修改',
        };
      }
      const subagentId = String(requestedId || nextId()).slice(0, 200);
      const create = typeof createWorktree === 'function' ? createWorktree : (input) => manager.create(input);
      const created = await create({
        project: ctx.project,
        projectBindingId: modelBindingFor(ctx)?.projectBindingId ?? ctx.projectBindingId,
        sessionId: ctx.sessionKey,
        subagentId,
        goal: String(markerGoal || goal || '').slice(0, 500),
        signal: ctx.signal,
        allowDirtyBase: ctx.settings?.worktreeAllowDirtyBase !== false,
        pendingLimit: resolvePendingLimit(ctx.settings?.implementMaxParallel),
      });
      if (!created?.ok) return created || { ok: false, kind: 'implement', error: '隔离 worktree 创建失败' };
      const handle = created.handle;
      const child = {
        ...(ctx.project || {}),
        path: handle.childProjectPath,
      };
      const gate = isolatedGate(handle.childProjectPath);
      let childResult;
      try {
        childResult = await runChild(ctx, {
          kind: 'implement', goal, messages, maxTurns, batchId, capabilityGrant,
          childProject: child,
          childGate: gate,
          worktreeHandle: handle,
          subagentId,
        });
      } catch (err) {
        const collected = await manager.collect(handle, { incomplete: true });
        if (collected?.ok && collected.changed && collected.result) {
          ctx.onEvent?.({ type: AGENT_EVENTS.WORKTREE_READY, result: collected.result, subagentId });
          err.worktreeResult = opaqueWorktreeResult(collected.result);
          err.incomplete = true;
        } else if (collected?.ok && !collected.changed) {
          err.noChanges = true;
        } else if (collected?.code) {
          err.collectCode = collected.code;
          err.collectError = collected.error;
        }
        throw err;
      }
      const collected = await manager.collect(handle, {
        incomplete: childResult.ok !== true || childResult.terminalReason !== 'completed',
      });
      if (!collected?.ok) {
        return {
          ...childResult,
          ok: false,
          isolation: 'worktree',
          code: collected.code || 'COLLECT_FAILED',
          result: collected.result,
          error: collected.error || '隔离改动收集失败',
        };
      }
      if (!collected.changed) {
        return { ...childResult, isolation: 'worktree', result: { changed: false } };
      }
      const result = collected.result;
      ctx.onEvent?.({ type: AGENT_EVENTS.WORKTREE_READY, result, subagentId: childResult.subagentId });
      return {
        ...childResult,
        isolation: 'worktree',
        result: opaqueWorktreeResult(result),
      };
    });
  }

  async function runImplement(ctx, { goal, maxTurns } = {}) {
    return runIsolatedImplement(ctx, { goal, maxTurns, markerGoal: goal });
  }

  async function runImplements(ctx, { tasks, maxTurns } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { ok: false, error: 'tasks 必须为非空数组', results: [] };
    }
    let truncated = false;
    let list = tasks;
    if (list.length > GOALS_MAX) {
      list = list.slice(0, GOALS_MAX);
      truncated = true;
    }
    const batchId = createBatchId();
    const parallelCtx = {
      ...ctx,
      settings: {
        ...(ctx?.settings || {}),
        implementMaxParallel: clampInt(ctx?.settings?.implementMaxParallel, 1, 4, 2),
      },
    };
    const results = await Promise.all(
      list.map((item) => {
        const spec = typeof item === 'string' ? { goal: item } : (item || {});
        return runIsolatedImplement(parallelCtx, {
          goal: spec.goal,
          maxTurns: spec.maxTurns ?? maxTurns,
          batchId,
          markerGoal: spec.title || spec.goal,
        });
      })
    );
    return {
      ok: results.every((r) => r && r.ok),
      parallel: true,
      batchId,
      results,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async function runExplores(ctx, { goals, maxTurns } = {}) {
    if (!Array.isArray(goals)) {
      return { ok: false, error: 'goals 必须为数组', results: [] };
    }
    const normalized = goals.map((g) => normalizeGoal(g)).filter((g) => g.length > 0);
    if (normalized.length === 0) {
      return { ok: false, error: 'goals 为空或全非法', results: [] };
    }
    let truncated = false;
    let list = normalized;
    if (list.length > GOALS_MAX) {
      list = list.slice(0, GOALS_MAX);
      truncated = true;
    }
    const batchId = `batch_${nextId()}`;
    const results = await Promise.all(
      list.map((goal) => runExplore(ctx, { goal, maxTurns, batchId }))
    );
    return {
      ok: results.every((r) => r && r.ok),
      parallel: true,
      results,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  return { runExplore, runExplores, runImplement, runImplements, runIsolatedImplement };
}

module.exports = { createSubagentRuntime, mergeSubagentFileChanges };
