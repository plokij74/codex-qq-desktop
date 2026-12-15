'use strict';

const crypto = require('crypto');
const { ModelError } = require('./model-adapters/common');

const BUDGET_SCOPES = new Set(['global', 'project', 'session', 'task', 'run', 'subagent', 'workflow']);
const BUDGET_ACTIONS = new Set(['pause_confirm', 'hard_stop', 'warn_only']);

class BudgetError extends ModelError {
  constructor(code, message, details = null) {
    super(code, message);
    this.name = 'BudgetError';
    this.budgetDetails = details;
  }
}

function positiveNum(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function positiveInt(value) {
  const num = positiveNum(value);
  return num !== null && num <= Number.MAX_SAFE_INTEGER ? Math.floor(num) : null;
}

function clampWarnRatio(value, fallback = 0.8) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return fallback;
  return Math.round(num * 1000) / 1000;
}

function normalizeBudgetLimits(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const onExceed = BUDGET_ACTIONS.has(src.onExceed) ? src.onExceed : 'pause_confirm';
  const currency = typeof src.currency === 'string' && src.currency.trim() && src.currency.trim().length <= 4
    ? src.currency.trim() : '$';
  return {
    maxTokens: positiveInt(src.maxTokens),
    maxCost: positiveNum(src.maxCost),
    maxSteps: positiveInt(src.maxSteps),
    maxToolCalls: positiveInt(src.maxToolCalls),
    maxDurationMs: positiveInt(src.maxDurationMs),
    maxConcurrentSubagents: positiveInt(src.maxConcurrentSubagents),
    warnRatio: clampWarnRatio(src.warnRatio, 0.8),
    onExceed,
    currency,
  };
}

function hasAnyLimit(limits) {
  return limits.maxTokens !== null
    || limits.maxCost !== null
    || limits.maxSteps !== null
    || limits.maxToolCalls !== null
    || limits.maxDurationMs !== null
    || limits.maxConcurrentSubagents !== null;
}

function createRunBudget(options = {}) {
  const scope = BUDGET_SCOPES.has(options.scope) ? options.scope : 'run';
  const scopeId = typeof options.scopeId === 'string' && options.scopeId.trim()
    ? options.scopeId.trim().slice(0, 160)
    : `${scope}_${crypto.randomBytes(6).toString('hex')}`;
  const budgetId = typeof options.budgetId === 'string' && options.budgetId.trim()
    ? options.budgetId.trim().slice(0, 160)
    : `budget_${crypto.randomBytes(6).toString('hex')}`;
  const label = typeof options.label === 'string' ? options.label.slice(0, 120) : '';
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const parent = options.parent || null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  const limits = normalizeBudgetLimits(options.limits);
  const startedAt = nowFn();
  const consumed = {
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
    costUnknownCount: 0,
    steps: 0,
    toolCalls: 0,
    activeSubagents: 0,
  };

  let status = 'ok'; // ok | warn | paused | stopped | resumed
  let lastViolations = [];
  const warnedDims = new Set();
  const seenAttemptIds = new Set();
  const activeSlots = new Set();
  const overrides = [];
  const children = new Set();
  let pendingPauseWaiters = [];

  function emit(eventType, extra = {}) {
    const payload = {
      type: eventType,
      ts: nowFn(),
      budgetId,
      scope,
      scopeId,
      parentId: parent ? parent.budgetId : null,
      status,
      snapshot: getSnapshot(),
      ...extra,
    };
    if (onEvent) {
      try { onEvent(payload); } catch { /* listener failure must not break accounting */ }
    }
    if (parent && typeof parent._forwardChildEvent === 'function') {
      parent._forwardChildEvent(payload);
    }
    return payload;
  }

  function elapsedMs() {
    return Math.max(0, nowFn() - startedAt);
  }

  function evaluate(projection = {}) {
    const projTokens = consumed.tokens + (positiveInt(projection.estimatedTokens) || 0);
    const projCost = consumed.cost + (positiveNum(projection.estimatedCost) || 0);
    const projSteps = consumed.steps + (positiveInt(projection.stepDelta) || 0);
    const projTools = consumed.toolCalls + (positiveInt(projection.toolDelta) || 0);
    const projElapsed = elapsedMs();

    const checks = [
      { dim: 'tokens', current: projTokens, limit: limits.maxTokens },
      { dim: 'cost', current: projCost, limit: limits.maxCost },
      { dim: 'steps', current: projSteps, limit: limits.maxSteps },
      { dim: 'toolCalls', current: projTools, limit: limits.maxToolCalls },
      { dim: 'durationMs', current: projElapsed, limit: limits.maxDurationMs },
    ];

    const violations = [];
    const warnings = [];
    const utilization = {};

    for (const item of checks) {
      if (item.limit === null) continue;
      const ratio = item.limit > 0 ? item.current / item.limit : 1;
      utilization[item.dim] = Math.round(ratio * 10000) / 10000;
      if (item.current > item.limit) {
        violations.push({ dimension: item.dim, current: item.current, limit: item.limit, ratio: utilization[item.dim] });
      } else if (ratio >= limits.warnRatio) {
        warnings.push({ dimension: item.dim, current: item.current, limit: item.limit, ratio: utilization[item.dim] });
      }
    }

    if (limits.maxConcurrentSubagents !== null) {
      const ratio = consumed.activeSubagents / limits.maxConcurrentSubagents;
      utilization.concurrentSubagents = Math.round(ratio * 10000) / 10000;
    }

    return { violations, warnings, utilization };
  }

  function getSnapshot() {
    const { violations, warnings, utilization } = evaluate();
    return {
      budgetId,
      scope,
      scopeId,
      label,
      parentId: parent ? parent.budgetId : null,
      status,
      startedAt,
      elapsedMs: elapsedMs(),
      limits: { ...limits },
      consumed: { ...consumed },
      utilization,
      warnings,
      violations: violations.length > 0 ? violations : lastViolations,
      overrides: overrides.map((o) => ({ ...o })),
      childCount: children.size,
      active: hasAnyLimit(limits),
    };
  }

  function emitNewWarnings(warnings) {
    const fresh = warnings.filter((w) => !warnedDims.has(w.dimension));
    if (fresh.length === 0) return;
    for (const w of fresh) warnedDims.add(w.dimension);
    if (status === 'ok') status = 'warn';
    emit('budget:warn', { warnings: fresh });
  }

  function checkPreflight(projection = {}) {
    if (status === 'stopped') {
      throw new BudgetError('BUDGET_STOPPED', '运行已因预算中止。', { budgetId, scope, scopeId, violations: lastViolations });
    }
    // Parent scope check first so shared ceilings are respected
    if (parent) parent.checkPreflight(projection);

    const { violations, warnings } = evaluate(projection);
    emitNewWarnings(warnings);

    if (violations.length === 0) {
      return { ok: true, warning: warnings.length > 0, warnings, violations: [] };
    }

    lastViolations = violations;
    const summary = violations.map((v) => `${v.dimension}(${v.current}/${v.limit})`).join(', ');

    if (limits.onExceed === 'warn_only') {
      if (status === 'ok') status = 'warn';
      emit('budget:exceeded', { action: 'warn_only', violations });
      return { ok: true, warning: true, warnings, violations, action: 'warn_only' };
    }

    if (limits.onExceed === 'hard_stop') {
      status = 'stopped';
      emit('budget:exceeded', { action: 'hard_stop', violations });
      throw new BudgetError('BUDGET_EXCEEDED', `已触发预算硬上限：${summary}`, { budgetId, scope, scopeId, action: 'hard_stop', violations });
    }

    // pause_confirm
    status = 'paused';
    emit('budget:paused', { action: 'pause_confirm', violations });
    throw new BudgetError('BUDGET_PAUSED', `已达到预算上限并暂停等待确认：${summary}`, { budgetId, scope, scopeId, action: 'pause_confirm', violations });
  }

  /**
   * Async preflight helper: if pause_confirm triggers, waits for grantOverride() or abort() (or signal abort).
   */
  async function checkPreflightOrWait(projection = {}, { signal } = {}) {
    try {
      return checkPreflight(projection);
    } catch (err) {
      if (!(err instanceof BudgetError) || err.code !== 'BUDGET_PAUSED') throw err;
      const targetBudget = err.budgetDetails?.budgetId === budgetId ? api : (findAncestor(err.budgetDetails?.budgetId) || api);
      await targetBudget.waitForDecision({ signal });
      return checkPreflight(projection);
    }
  }

  function findAncestor(id) {
    let cur = parent;
    while (cur) {
      if (cur.budgetId === id) return cur;
      cur = cur.parent || null;
    }
    return null;
  }

  function waitForDecision({ signal } = {}) {
    if (status === 'resumed' || status === 'ok' || status === 'warn') return Promise.resolve();
    if (status === 'stopped') {
      return Promise.reject(new BudgetError('BUDGET_STOPPED', '预算已被中止。', { budgetId, scope, scopeId }));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, onAbort: null };
      if (signal) {
        if (signal.aborted) {
          reject(new BudgetError('BUDGET_STOPPED', '等待预算确认时任务已取消。', { budgetId, scope, scopeId }));
          return;
        }
        waiter.onAbort = () => {
          pendingPauseWaiters = pendingPauseWaiters.filter((w) => w !== waiter);
          reject(new BudgetError('BUDGET_STOPPED', '等待预算确认时任务已取消。', { budgetId, scope, scopeId }));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      pendingPauseWaiters.push(waiter);
    });
  }

  function flushWaiters(ok, err) {
    const list = pendingPauseWaiters;
    pendingPauseWaiters = [];
    for (const w of list) {
      if (w.onAbort && err?.signal) {
        try { err.signal.removeEventListener('abort', w.onAbort); } catch {}
      }
      if (ok) w.resolve();
      else w.reject(err);
    }
  }

  function recordAttemptUsage(usageEvent = {}) {
    if (!usageEvent || typeof usageEvent !== 'object') return false;
    const attemptId = typeof usageEvent.attemptId === 'string' && usageEvent.attemptId ? usageEvent.attemptId : null;
    if (attemptId) {
      if (seenAttemptIds.has(attemptId)) return false;
      seenAttemptIds.add(attemptId);
    }

    const inTok = Number.isFinite(Number(usageEvent.inputTokens ?? usageEvent.in)) && Number(usageEvent.inputTokens ?? usageEvent.in) >= 0
      ? Math.floor(Number(usageEvent.inputTokens ?? usageEvent.in)) : 0;
    const outTok = Number.isFinite(Number(usageEvent.outputTokens ?? usageEvent.out)) && Number(usageEvent.outputTokens ?? usageEvent.out) >= 0
      ? Math.floor(Number(usageEvent.outputTokens ?? usageEvent.out)) : 0;
    consumed.inputTokens += inTok;
    consumed.outputTokens += outTok;
    consumed.tokens += inTok + outTok;

    const rawCost = usageEvent.cost;
    const cur = typeof (usageEvent.currency ?? usageEvent.cur) === 'string' ? (usageEvent.currency ?? usageEvent.cur).trim() : limits.currency;
    if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) {
      // Only add cost into the budget counter when currency matches the budget currency
      if (!limits.currency || !cur || cur === limits.currency) {
        consumed.cost = Math.round((consumed.cost + rawCost) * 1e12) / 1e12;
      } else {
        consumed.costUnknownCount += 1;
      }
    } else if (rawCost === null || rawCost === undefined) {
      consumed.costUnknownCount += 1;
    }

    const { warnings } = evaluate();
    emitNewWarnings(warnings);

    if (parent) parent.recordAttemptUsage(usageEvent);
    return true;
  }

  function recordStep(count = 1) {
    const delta = positiveInt(count) || 1;
    consumed.steps += delta;
    const { warnings } = evaluate();
    emitNewWarnings(warnings);
    if (parent) parent.recordStep(delta);
  }

  function recordToolCall(count = 1) {
    const delta = positiveInt(count) || 1;
    consumed.toolCalls += delta;
    const { warnings } = evaluate();
    emitNewWarnings(warnings);
    if (parent) parent.recordToolCall(delta);
  }

  function acquireSubagentSlot(slotId) {
    const id = typeof slotId === 'string' && slotId.trim() ? slotId.trim() : `slot_${crypto.randomBytes(4).toString('hex')}`;
    if (status === 'stopped') {
      throw new BudgetError('BUDGET_STOPPED', '运行已因预算中止，无法启动子代理。', { budgetId, scope, scopeId });
    }
    if (limits.maxConcurrentSubagents !== null && consumed.activeSubagents >= limits.maxConcurrentSubagents) {
      emit('budget:concurrency_blocked', { activeSubagents: consumed.activeSubagents, maxConcurrentSubagents: limits.maxConcurrentSubagents, slotId: id });
      throw new BudgetError(
        'BUDGET_CONCURRENCY_LIMIT',
        `子代理并发已达上限 (${consumed.activeSubagents}/${limits.maxConcurrentSubagents})。`,
        { budgetId, scope, scopeId, activeSubagents: consumed.activeSubagents, maxConcurrentSubagents: limits.maxConcurrentSubagents },
      );
    }
    let parentRelease = null;
    if (parent) parentRelease = parent.acquireSubagentSlot(id);
    activeSlots.add(id);
    consumed.activeSubagents = activeSlots.size;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSlots.delete(id);
      consumed.activeSubagents = activeSlots.size;
      if (parentRelease) parentRelease();
    };
  }

  function grantOverride(grant = {}) {
    if (status === 'stopped') {
      throw new BudgetError('BUDGET_STOPPED', '已硬中止的预算不可恢复，请重新发起运行。', { budgetId, scope, scopeId });
    }
    const g = grant && typeof grant === 'object' ? grant : {};
    const changes = {};
    const bump = (limitKey, addKey, currentVal, isInt = true) => {
      const parse = isInt ? positiveInt : positiveNum;
      const explicit = parse(g[limitKey]);
      const add = parse(g[addKey]);
      if (explicit !== null && (limits[limitKey] === null || explicit > limits[limitKey])) {
        limits[limitKey] = explicit;
        changes[limitKey] = explicit;
      } else if (add !== null) {
        const base = Math.max(limits[limitKey] || 0, currentVal);
        limits[limitKey] = isInt ? Math.floor(base + add) : Math.round((base + add) * 1e12) / 1e12;
        changes[limitKey] = limits[limitKey];
      }
    };
    bump('maxTokens', 'addTokens', consumed.tokens, true);
    bump('maxCost', 'addCost', consumed.cost, false);
    bump('maxSteps', 'addSteps', consumed.steps, true);
    bump('maxToolCalls', 'addToolCalls', consumed.toolCalls, true);
    bump('maxDurationMs', 'addDurationMs', elapsedMs(), true);
    if (g.unlimited === true) {
      limits.maxTokens = null;
      limits.maxCost = null;
      limits.maxSteps = null;
      limits.maxToolCalls = null;
      limits.maxDurationMs = null;
      changes.unlimited = true;
    }

    const entry = {
      ts: nowFn(),
      reason: typeof g.reason === 'string' ? g.reason.slice(0, 200) : 'user_confirmed_override',
      grantedBy: typeof g.grantedBy === 'string' ? g.grantedBy.slice(0, 64) : 'user',
      changes,
    };
    overrides.push(entry);
    warnedDims.clear();
    lastViolations = [];
    status = 'resumed';
    emit('budget:resumed', { override: entry });
    flushWaiters(true);
    return getSnapshot();
  }

  function abort(reason = 'user_aborted') {
    status = 'stopped';
    const msg = typeof reason === 'string' ? reason.slice(0, 200) : 'user_aborted';
    emit('budget:stopped', { reason: msg });
    flushWaiters(false, new BudgetError('BUDGET_STOPPED', `预算已中止：${msg}`, { budgetId, scope, scopeId, reason: msg }));
    for (const child of children) {
      try { child.abort(msg); } catch {}
    }
    return getSnapshot();
  }

  function createChildBudget(childOptions = {}) {
    const child = createRunBudget({
      ...childOptions,
      parent: api,
      now: nowFn,
    });
    children.add(child);
    return child;
  }

  const api = {
    budgetId,
    scope,
    scopeId,
    parent,
    getSnapshot,
    checkPreflight,
    checkPreflightOrWait,
    waitForDecision,
    recordAttemptUsage,
    recordStep,
    recordToolCall,
    acquireSubagentSlot,
    grantOverride,
    abort,
    createChildBudget,
    _forwardChildEvent(payload) {
      if (onEvent) {
        try { onEvent(payload); } catch {}
      }
      if (parent && typeof parent._forwardChildEvent === 'function') {
        parent._forwardChildEvent(payload);
      }
    },
  };
  return api;
}

function createBudgetRegistry({ onEvent, maxHistory = 100 } = {}) {
  const byId = new Map();
  const byScopeKey = new Map();

  function scopeKey(scope, scopeId) {
    return `${scope}:${scopeId}`;
  }

  function register(budget) {
    if (!budget || !budget.budgetId) return null;
    byId.set(budget.budgetId, budget);
    byScopeKey.set(scopeKey(budget.scope, budget.scopeId), budget.budgetId);
    if (byId.size > maxHistory) {
      const oldestKey = byId.keys().next().value;
      const old = byId.get(oldestKey);
      if (old && old.getSnapshot().status === 'stopped') {
        byId.delete(oldestKey);
        byScopeKey.delete(scopeKey(old.scope, old.scopeId));
      }
    }
    return budget;
  }

  function create(options = {}) {
    const budget = createRunBudget({
      ...options,
      onEvent: (evt) => {
        if (typeof options.onEvent === 'function') options.onEvent(evt);
        if (typeof onEvent === 'function') onEvent(evt);
      },
    });
    return register(budget);
  }

  function get(idOrScope) {
    if (!idOrScope) return null;
    if (typeof idOrScope === 'string') return byId.get(idOrScope) || null;
    if (idOrScope.budgetId && byId.has(idOrScope.budgetId)) return byId.get(idOrScope.budgetId);
    if (idOrScope.scope && idOrScope.scopeId) {
      const bid = byScopeKey.get(scopeKey(idOrScope.scope, idOrScope.scopeId));
      return bid ? byId.get(bid) || null : null;
    }
    return null;
  }

  function listSnapshots(filter = {}) {
    const out = [];
    for (const budget of byId.values()) {
      const snap = budget.getSnapshot();
      if (filter.scope && snap.scope !== filter.scope) continue;
      if (filter.scopeId && snap.scopeId !== filter.scopeId) continue;
      if (filter.status && snap.status !== filter.status) continue;
      out.push(snap);
    }
    return out;
  }

  function remove(budgetId) {
    const b = byId.get(budgetId);
    if (!b) return false;
    byId.delete(budgetId);
    byScopeKey.delete(scopeKey(b.scope, b.scopeId));
    return true;
  }

  return { register, create, get, listSnapshots, remove };
}

module.exports = {
  BUDGET_SCOPES,
  BUDGET_ACTIONS,
  BudgetError,
  normalizeBudgetLimits,
  hasAnyLimit,
  createRunBudget,
  createBudgetRegistry,
};
