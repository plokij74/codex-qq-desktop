'use strict';

const {
  TASK_KINDS,
  TASK_STATES,
  TASK_SUB_STATES,
  RECOVERY_STATES,
  REMOTE_STATES,
  CLAIM_STATES,
  createTaskId,
  createTaskEventEnvelope,
} = require('./task-contract');
const {
  createBackgroundTaskStore,
  normalizeRecord,
  pruneRecords,
  DEFAULT_MAX_HISTORY,
} = require('./background-task-store');
const { createBackgroundProcessRunner } = require('./background-process-runner');

const ACTIVE_STATES = new Set([TASK_STATES.IDLE, TASK_STATES.STARTING, TASK_STATES.RUNNING]);
const DEFAULT_MAX_CONCURRENT = 4;

function errRes(code, error, extra = {}) {
  return { ok: false, code, error: String(error || code), ...extra };
}

function mapVerificationState(status) {
  switch (String(status || '').toLowerCase()) {
    case 'queued':
    case 'starting': return { state: TASK_STATES.STARTING, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
    case 'running': return { state: TASK_STATES.RUNNING, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
    case 'passed':
    case 'completed': return { state: TASK_STATES.COMPLETED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
    case 'cancelled': return { state: TASK_STATES.CANCELLED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
    case 'interrupted': return { state: TASK_STATES.FAILED, subState: TASK_SUB_STATES.INTERRUPTED, recoveryState: RECOVERY_STATES.INTERRUPTED_NO_REPLAY };
    default: return { state: TASK_STATES.FAILED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
  }
}

function mapMcpState(record) {
  const status = String(record?.status || '').toLowerCase();
  const disp = String(record?.localDisposition || '').toLowerCase();
  let state = TASK_STATES.RUNNING;
  let subState = TASK_SUB_STATES.NORMAL;
  if (status === 'completed') state = TASK_STATES.COMPLETED;
  else if (status === 'cancelled') state = TASK_STATES.CANCELLED;
  else if (status === 'failed' || status === 'error') state = TASK_STATES.FAILED;
  else if (status === 'working' || status === 'input_required') state = TASK_STATES.RUNNING;

  let recoveryState = RECOVERY_STATES.NONE;
  let remoteState = REMOTE_STATES.SYNCED;
  if (disp === 'orphaned') {
    recoveryState = RECOVERY_STATES.ORPHANED;
    remoteState = REMOTE_STATES.UNCERTAIN;
  } else if (disp === 'abandoned') {
    remoteState = REMOTE_STATES.ABANDONED;
  } else if (record?.needsRecovery) {
    recoveryState = RECOVERY_STATES.REMOTE_RECHECK_REQUIRED;
    remoteState = REMOTE_STATES.UNCERTAIN;
  }
  const claimState = disp === 'claimed'
    ? CLAIM_STATES.CLAIMED
    : (ACTIVE_STATES.has(state) ? CLAIM_STATES.NOT_APPLICABLE : CLAIM_STATES.UNCLAIMED);
  return { state, subState, recoveryState, remoteState, claimState };
}

function mapCiWatchState(watch) {
  const status = String(watch?.status || '').toLowerCase();
  if (status === 'starting') {
    return { state: TASK_STATES.STARTING, subState: watch.pausedForRestart ? TASK_SUB_STATES.PAUSED_FOR_RESTART : TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.RESUMABLE_WATCH };
  }
  if (status === 'watching') {
    return {
      state: TASK_STATES.RUNNING,
      subState: watch.reasonCode === 'CI_WATCH_SUSPENDED' ? TASK_SUB_STATES.SUSPENDED : TASK_SUB_STATES.NORMAL,
      recoveryState: RECOVERY_STATES.RESUMABLE_WATCH,
    };
  }
  if (status === 'completed') {
    return { state: TASK_STATES.COMPLETED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
  }
  if (status === 'stopped') {
    return { state: TASK_STATES.CANCELLED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
  }
  if (status === 'expired') {
    return { state: TASK_STATES.FAILED, subState: TASK_SUB_STATES.EXPIRED, recoveryState: RECOVERY_STATES.NONE };
  }
  return { state: TASK_STATES.FAILED, subState: TASK_SUB_STATES.NORMAL, recoveryState: RECOVERY_STATES.NONE };
}

function createBackgroundTaskManager(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const store = options.store || createBackgroundTaskStore({
    userDataPath: options.userDataPath || '',
    safeStorage: options.safeStorage || null,
    now,
    maxHistory: options.maxHistory || DEFAULT_MAX_HISTORY,
  });
  const runner = options.runner || createBackgroundProcessRunner({ now });
  const adapters = {
    verification: options.verificationManager || null,
    mcp: options.mcpTaskManager || null,
    ciWatch: options.ciWatchManager || null,
    pty: options.ptyManager || null,
  };
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  const nativeRecords = new Map(); // taskId -> BackgroundTaskRecord
  const activeRuns = new Map(); // taskId -> { cancel, done, getPid }
  let suspended = false;
  let lastRestoreReport = {
    ok: true,
    interruptedCount: 0,
    corrupted: false,
    backupPath: null,
    storageMode: store.getStorageMode(),
  };

  function getLimits() {
    const cfg = getSettings()?.backgroundTasks || {};
    return {
      maxConcurrent: Math.max(1, Math.min(16, Number(cfg.maxConcurrent) || DEFAULT_MAX_CONCURRENT)),
      maxHistory: Math.max(20, Math.min(1000, Number(cfg.maxHistory) || DEFAULT_MAX_HISTORY)),
      defaultTimeoutMs: Math.max(5000, Number(cfg.defaultTimeoutMs) || 5 * 60_000),
    };
  }

  function emitTaskEvent(type, task, extra = {}) {
    try {
      const envelope = createTaskEventEnvelope({
        taskId: task.taskId,
        kind: task.kind,
        type,
        state: task.state,
        sessionId: task.sessionId || null,
        projectId: task.projectId || null,
        ownerId: task.ownerId || null,
        payload: { task, ...extra },
      });
      onEvent(envelope);
    } catch {}
  }

  function persistNative() {
    const { maxHistory } = getLimits();
    const pruned = pruneRecords([...nativeRecords.values()], maxHistory);
    nativeRecords.clear();
    for (const r of pruned) nativeRecords.set(r.taskId, r);
    return store.save(pruned, maxHistory);
  }

  function countActiveNative() {
    let count = 0;
    for (const r of nativeRecords.values()) {
      if (ACTIVE_STATES.has(r.state)) count++;
    }
    return count;
  }

  function projectVerificationRecords() {
    if (!adapters.verification || typeof adapters.verification.list !== 'function') return [];
    let jobs = [];
    try {
      const res = adapters.verification.list({});
      jobs = Array.isArray(res) ? res : (Array.isArray(res?.jobs) ? res.jobs : []);
    } catch { return []; }
    return jobs.map((job) => {
      const mapped = mapVerificationState(job.status);
      const jobRef = String(job.jobRef || job.id || '');
      return normalizeRecord({
        taskId: `ver:${jobRef}`,
        kind: TASK_KINDS.VERIFICATION,
        sourceAdapter: 'verification',
        sourceRef: jobRef,
        title: job.title || job.profileName || job.command || `Verification ${jobRef}`,
        projectId: job.projectId || null,
        projectKey: job.projectKey || '',
        canonicalProjectRoot: job.projectPath || '',
        sessionId: job.sessionId || null,
        state: mapped.state,
        subState: mapped.subState,
        recoveryState: mapped.recoveryState,
        remoteState: REMOTE_STATES.LOCAL_ONLY,
        claimState: CLAIM_STATES.NOT_APPLICABLE,
        unread: mapped.subState === TASK_SUB_STATES.INTERRUPTED,
        logTail: job.outputTail || job.output || '',
        resultSummary: job.summary || (job.exitCode != null ? { exitCode: job.exitCode, status: job.status } : null),
        errorCode: job.errorCode || (mapped.subState === TASK_SUB_STATES.INTERRUPTED ? 'TASK_INTERRUPTED_BY_RESTART' : null),
        errorMessage: job.error || null,
        createdAt: job.createdAt || now(),
        startedAt: job.startedAt || null,
        updatedAt: job.updatedAt || job.finishedAt || job.createdAt || now(),
        finishedAt: job.finishedAt || null,
      });
    }).filter(Boolean);
  }

  function projectMcpRecords() {
    if (!adapters.mcp || typeof adapters.mcp.list !== 'function') return [];
    let items = [];
    try {
      const res = adapters.mcp.list();
      items = Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
    } catch { return []; }
    return items.map((item) => {
      const mapped = mapMcpState(item);
      const ref = String(item.taskRef || item.localTaskRef || '');
      return normalizeRecord({
        taskId: `mcp:${ref}`,
        kind: TASK_KINDS.MCP_TASK,
        sourceAdapter: 'mcp',
        sourceRef: ref,
        title: item.toolName ? `MCP ${item.serverName || ''}: ${item.toolName}`.trim() : `MCP Task ${ref}`,
        projectId: item.projectId || null,
        sessionId: item.sessionId || null,
        state: mapped.state,
        subState: mapped.subState,
        recoveryState: mapped.recoveryState,
        remoteState: mapped.remoteState,
        claimState: mapped.claimState,
        unread: mapped.claimState === CLAIM_STATES.UNCLAIMED || mapped.recoveryState !== RECOVERY_STATES.NONE,
        configFingerprint: item.serverConfigFingerprint || '',
        progress: item.statusMessage ? { percent: null, phase: item.status || '', message: item.statusMessage } : null,
        resultSummary: item.resultSummary || null,
        errorCode: item.errorCode || null,
        errorMessage: item.statusMessage || item.error || null,
        createdAt: item.createdAt || now(),
        updatedAt: item.updatedAt || item.createdAt || now(),
        finishedAt: item.finishedAt || null,
      });
    }).filter(Boolean);
  }

  function projectCiWatchRecords() {
    if (!adapters.ciWatch || typeof adapters.ciWatch.listAll !== 'function') return [];
    let watches = [];
    try {
      watches = adapters.ciWatch.listAll();
    } catch { return []; }
    return watches.map((w) => {
      const mapped = mapCiWatchState(w);
      return normalizeRecord({
        taskId: `ciw:${w.watchRef}`,
        kind: TASK_KINDS.CI_WATCH,
        sourceAdapter: 'ci_watch',
        sourceRef: w.watchRef,
        title: `CI Watch PR #${w.prNumber}`,
        projectKey: w.projectKey || '',
        canonicalProjectRoot: w.projectPath || '',
        state: mapped.state,
        subState: mapped.subState,
        recoveryState: mapped.recoveryState,
        remoteState: REMOTE_STATES.SYNCED,
        claimState: w.unread ? CLAIM_STATES.UNCLAIMED : (ACTIVE_STATES.has(mapped.state) ? CLAIM_STATES.NOT_APPLICABLE : CLAIM_STATES.CLAIMED),
        unread: w.unread === true,
        progress: {
          percent: w.counts?.total ? Math.round((w.counts.completed / w.counts.total) * 100) : null,
          phase: w.status || '',
          message: w.outcome ? `outcome: ${w.outcome}` : `${w.counts?.completed || 0}/${w.counts?.total || 0} checks`,
        },
        resultSummary: { prNumber: w.prNumber, headSha: w.headSha, outcome: w.outcome, counts: w.counts },
        errorCode: w.reasonCode || null,
        createdAt: w.createdAt || now(),
        updatedAt: w.lastCheckedAt || w.finishedAt || w.createdAt || now(),
        finishedAt: w.finishedAt || null,
      });
    }).filter(Boolean);
  }

  function projectPtyRecords() {
    if (!adapters.pty || typeof adapters.pty.list !== 'function') return [];
    let ptys = [];
    try {
      const res = adapters.pty.list({});
      ptys = Array.isArray(res) ? res : (Array.isArray(res?.sessions) ? res.sessions : []);
    } catch { return []; }
    return ptys.map((p) => normalizeRecord({
      taskId: `pty:${p.ptyId}`,
      kind: TASK_KINDS.PTY_SESSION,
      sourceAdapter: 'pty',
      sourceRef: p.ptyId,
      title: `Terminal (${p.shell || 'powershell'})`,
      projectId: p.projectId || null,
      canonicalProjectRoot: p.projectRoot || '',
      sessionId: p.sessionId || null,
      ownerId: p.ownerId || null,
      state: p.state || TASK_STATES.RUNNING,
      subState: TASK_SUB_STATES.NORMAL,
      recoveryState: RECOVERY_STATES.NONE,
      remoteState: REMOTE_STATES.LOCAL_ONLY,
      claimState: CLAIM_STATES.NOT_APPLICABLE,
      executionMode: p.executionMode || null,
      processMeta: { pid: p.pid || null, exitCode: p.exitCode ?? null, startedAt: p.createdAt || null },
      createdAt: p.createdAt || now(),
      updatedAt: p.updatedAt || p.createdAt || now(),
    })).filter(Boolean);
  }

  function allRecords() {
    return [
      ...nativeRecords.values(),
      ...projectVerificationRecords(),
      ...projectMcpRecords(),
      ...projectCiWatchRecords(),
      ...projectPtyRecords(),
    ].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  }

  function start(spec = {}, context = {}) {
    const kind = spec.kind;
    if (![TASK_KINDS.BACKGROUND_PROCESS, TASK_KINDS.BACKGROUND_FETCH, TASK_KINDS.BACKGROUND_PARSE].includes(kind)) {
      return errRes('TASK_INVALID_PARAMS', `不支持的后台任务类型: ${kind}`);
    }
    const { maxConcurrent, defaultTimeoutMs } = getLimits();
    if (countActiveNative() >= maxConcurrent) {
      return errRes('TASK_CONCURRENCY_LIMIT', `后台任务并发数已达上限 (${maxConcurrent})`);
    }

    const taskId = createTaskId(kind);
    const createdAt = now();
    const record = normalizeRecord({
      taskId,
      kind,
      sourceAdapter: 'native',
      sourceRef: taskId,
      title: spec.title || (kind === TASK_KINDS.BACKGROUND_PROCESS ? String(spec.command || '').slice(0, 80) : (spec.url || spec.filePath || kind)),
      projectId: spec.projectId || context.projectId || null,
      projectKey: spec.projectKey || context.projectKey || '',
      canonicalProjectRoot: spec.projectRoot || context.projectRoot || '',
      sessionId: spec.sessionId || context.sessionId || null,
      ownerId: context.ownerId != null ? String(context.ownerId) : null,
      state: TASK_STATES.STARTING,
      subState: TASK_SUB_STATES.NORMAL,
      recoveryState: RECOVERY_STATES.NONE,
      remoteState: REMOTE_STATES.LOCAL_ONLY,
      claimState: CLAIM_STATES.NOT_APPLICABLE,
      unread: false,
      createdAt,
      updatedAt: createdAt,
    });

    let runHandle;
    try {
      if (kind === TASK_KINDS.BACKGROUND_PROCESS) {
        runHandle = runner.startProcess({
          taskId,
          projectRoot: spec.projectRoot || context.projectRoot,
          cwd: spec.cwd,
          command: spec.command,
          env: spec.env,
          secretEnv: spec.secretEnv,
          timeoutMs: spec.timeoutMs || defaultTimeoutMs,
          sessionKey: spec.sessionKey || spec.sessionId || context.sessionId || taskId,
          hostExecutionGrant: spec.hostExecutionGrant,
          confirmHostExecution: spec.confirmHostExecution || context.confirmHostExecution,
          onStarted: ({ pid, startedAt, executionMode }) => {
            record.state = TASK_STATES.RUNNING;
            record.startedAt = startedAt || now();
            record.updatedAt = now();
            record.executionMode = executionMode || null;
            record.processMeta = { pid: pid || null, exitCode: null, startedAt: record.startedAt };
            persistNative();
            emitTaskEvent('task.updated', record);
          },
          onLog: ({ text, truncated }) => {
            record.logTail = text;
            record.logTruncated = Boolean(truncated);
            record.updatedAt = now();
            emitTaskEvent('task.log', record, { logTail: text });
          },
        });
      } else if (kind === TASK_KINDS.BACKGROUND_FETCH) {
        runHandle = runner.startFetch({
          url: spec.url,
          timeoutMs: spec.timeoutMs || 30_000,
          maxBytes: spec.maxBytes,
          maxChars: spec.maxChars,
        });
        record.state = TASK_STATES.RUNNING;
        record.startedAt = now();
        record.executionMode = 'network-guarded';
      } else {
        runHandle = runner.startParse({
          projectRoot: spec.projectRoot || context.projectRoot,
          filePath: spec.filePath,
        });
        record.state = TASK_STATES.RUNNING;
        record.startedAt = now();
        record.executionMode = 'local-parse';
      }
    } catch (error) {
      return errRes(error?.code || 'TASK_INVALID_PARAMS', error?.message || '启动后台任务失败');
    }

    nativeRecords.set(taskId, record);
    activeRuns.set(taskId, runHandle);
    persistNative();
    emitTaskEvent('task.created', record);

    runHandle.done.then((result) => {
      activeRuns.delete(taskId);
      const finishedAt = now();
      record.finishedAt = finishedAt;
      record.updatedAt = finishedAt;
      record.executionMode = result.executionMode || record.executionMode;
      if (result.pid != null || result.exitCode != null) {
        record.processMeta = {
          pid: result.pid ?? record.processMeta?.pid ?? null,
          exitCode: result.exitCode ?? null,
          startedAt: record.startedAt || null,
        };
      }
      record.logTail = result.logTail ?? record.logTail;
      record.logTruncated = Boolean(result.logTruncated || record.logTruncated);
      record.resultSummary = result.resultSummary ?? null;
      record.errorCode = result.errorCode || null;
      record.errorMessage = result.errorMessage || null;
      record.cancelVerified = typeof result.cancelVerified === 'boolean' ? result.cancelVerified : record.cancelVerified;

      if (result.cancelled) {
        record.state = TASK_STATES.CANCELLED;
        record.subState = TASK_SUB_STATES.NORMAL;
        record.claimState = CLAIM_STATES.NOT_APPLICABLE;
        record.unread = false;
      } else if (result.ok) {
        record.state = TASK_STATES.COMPLETED;
        record.subState = TASK_SUB_STATES.NORMAL;
        record.claimState = CLAIM_STATES.UNCLAIMED;
        record.unread = true;
      } else {
        record.state = TASK_STATES.FAILED;
        record.subState = result.timedOut ? TASK_SUB_STATES.EXPIRED : TASK_SUB_STATES.NORMAL;
        record.claimState = CLAIM_STATES.UNCLAIMED;
        record.unread = true;
      }

      const normalized = normalizeRecord(record);
      nativeRecords.set(taskId, normalized);
      persistNative();
      emitTaskEvent(
        normalized.state === TASK_STATES.COMPLETED ? 'task.completed'
          : normalized.state === TASK_STATES.CANCELLED ? 'task.cancelled'
            : 'task.failed',
        normalized,
      );
    }).catch((err) => {
      activeRuns.delete(taskId);
      const finishedAt = now();
      record.state = TASK_STATES.FAILED;
      record.subState = TASK_SUB_STATES.NORMAL;
      record.finishedAt = finishedAt;
      record.updatedAt = finishedAt;
      record.errorCode = err?.code || 'TASK_EXECUTION_ERROR';
      record.errorMessage = err?.message || '后台任务执行异常';
      record.claimState = CLAIM_STATES.UNCLAIMED;
      record.unread = true;
      const normalized = normalizeRecord(record);
      nativeRecords.set(taskId, normalized);
      persistNative();
      emitTaskEvent('task.failed', normalized);
    });

    return { ok: true, taskId, task: record };
  }

  function list(filter = {}) {
    let items = allRecords();
    if (filter.kind) items = items.filter((t) => t.kind === filter.kind);
    if (filter.state) items = items.filter((t) => t.state === filter.state);
    if (filter.projectId) items = items.filter((t) => t.projectId === filter.projectId);
    if (filter.sessionId) items = items.filter((t) => t.sessionId === filter.sessionId);
    if (filter.unreadOnly) items = items.filter((t) => t.unread === true);
    if (filter.recoveryOnly) items = items.filter((t) => t.recoveryState !== RECOVERY_STATES.NONE || t.remoteState === REMOTE_STATES.UNCERTAIN);
    return { ok: true, tasks: items, summary: summary(items), storageMode: store.getStorageMode(), suspended };
  }

  function get(taskId) {
    const id = String(taskId || '');
    if (nativeRecords.has(id)) {
      return { ok: true, task: nativeRecords.get(id) };
    }
    const found = allRecords().find((t) => t.taskId === id);
    if (!found) return errRes('TASK_NOT_FOUND', '任务不存在');
    return { ok: true, task: found };
  }

  function getLogs(taskId, { offset = 0, limit = 16_384 } = {}) {
    const found = get(taskId);
    if (!found.ok) return found;
    const text = String(found.task.logTail || '');
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const maxLen = Math.max(256, Math.min(65_536, Math.floor(Number(limit) || 16_384)));
    const slice = text.slice(start, start + maxLen);
    return {
      ok: true,
      taskId: found.task.taskId,
      log: slice,
      totalLength: text.length,
      truncated: found.task.logTruncated === true,
      hasMore: start + slice.length < text.length,
    };
  }

  async function cancel(taskId, context = {}) {
    const id = String(taskId || '');
    if (nativeRecords.has(id)) {
      const record = nativeRecords.get(id);
      if (!ACTIVE_STATES.has(record.state)) {
        return { ok: true, task: record, alreadyTerminal: true };
      }
      const run = activeRuns.get(id);
      record.subState = TASK_SUB_STATES.CANCELLING;
      record.updatedAt = now();
      persistNative();
      emitTaskEvent('task.updated', record);
      if (!run) {
        return errRes('TASK_CANCEL_UNVERIFIED', '任务运行句柄缺失，无法验证取消', { cancelVerified: false, task: record });
      }
      const res = await run.cancel();
      if (!res?.ok || res.cancelVerified !== true) {
        record.cancelVerified = false;
        record.updatedAt = now();
        persistNative();
        emitTaskEvent('task.updated', record);
        return errRes(res?.code || 'TASK_CANCEL_UNVERIFIED', res?.error || '未能验证任务已停止', { cancelVerified: false, task: record });
      }
      // Wait briefly for .done handler to settle final state
      await Promise.race([run.done.catch(() => {}), new Promise((r) => setTimeout(r, 150))]);
      return { ok: true, cancelVerified: true, task: nativeRecords.get(id) };
    }

    if (id.startsWith('ver:') && adapters.verification?.cancel) {
      const jobRef = id.slice(4);
      const res = await adapters.verification.cancel(jobRef, context.projectPath);
      return res?.ok ? { ok: true, cancelVerified: true, result: res } : errRes('TASK_CANCEL_UNVERIFIED', res?.error || '取消验证任务失败');
    }

    if (id.startsWith('mcp:') && adapters.mcp?.cancel) {
      const ref = id.slice(4);
      try {
        const res = await adapters.mcp.cancel(ref);
        if (res?.ok) return { ok: true, cancelVerified: res.remoteCancelled !== false, remoteState: res.remoteCancelled === false ? REMOTE_STATES.UNCERTAIN : REMOTE_STATES.SYNCED, result: res };
        return errRes('TASK_REMOTE_UNCERTAIN', res?.error || '远端 MCP 任务取消结果不确定', { remoteState: REMOTE_STATES.UNCERTAIN });
      } catch (err) {
        return errRes('TASK_REMOTE_UNCERTAIN', err?.message || '远端 MCP 任务不可达，取消结果不确定', { remoteState: REMOTE_STATES.UNCERTAIN });
      }
    }

    if (id.startsWith('ciw:') && adapters.ciWatch?.stopByRef) {
      const ref = id.slice(4);
      const res = adapters.ciWatch.stopByRef(ref);
      return res?.ok ? { ok: true, cancelVerified: true, result: res } : errRes('TASK_NOT_FOUND', res?.error || '停止 CI Watch 失败');
    }

    if (id.startsWith('pty:') && adapters.pty?.close) {
      const ptyId = id.slice(4);
      const found = get(id);
      if (!found.ok) return found;
      await adapters.pty.close({ ptyId, sessionId: found.task.sessionId }, found.task.ownerId || context.ownerId);
      return { ok: true, cancelVerified: true };
    }

    return errRes('TASK_NOT_FOUND', '任务不存在');
  }

  function claim(taskId, context = {}) {
    const id = String(taskId || '');
    if (nativeRecords.has(id)) {
      const record = nativeRecords.get(id);
      if (ACTIVE_STATES.has(record.state)) {
        return errRes('TASK_NOT_TERMINAL', '活跃任务尚未结束，无法认领结果');
      }
      if (record.claimState === CLAIM_STATES.CLAIMED) {
        return { ok: true, alreadyClaimed: true, task: record };
      }
      record.claimState = CLAIM_STATES.CLAIMED;
      record.unread = false;
      record.claimedAt = now();
      record.claimedBySessionId = context.sessionId || record.sessionId || null;
      record.updatedAt = now();
      persistNative();
      emitTaskEvent('task.claimed', record);
      return { ok: true, alreadyClaimed: false, task: record };
    }

    if (id.startsWith('ciw:') && adapters.ciWatch?.ackByRef) {
      const res = adapters.ciWatch.ackByRef(id.slice(4));
      return res?.ok ? { ok: true, alreadyClaimed: false, task: get(id).task } : errRes('TASK_NOT_FOUND', res?.error || 'CI Watch 不存在');
    }

    if (id.startsWith('mcp:') && adapters.mcp?.commitResultClaim) {
      const ref = id.slice(4);
      try {
        const prepared = adapters.mcp.prepareResultClaim?.(ref);
        if (prepared?.ok && prepared.claimToken) {
          adapters.mcp.commitResultClaim(ref, prepared.claimToken);
        }
        return { ok: true, alreadyClaimed: !prepared?.ok, task: get(id).task };
      } catch (err) {
        return errRes('TASK_CLAIM_FAILED', err?.message || '认领 MCP 任务失败');
      }
    }

    return errRes('TASK_NOT_FOUND', '任务不存在');
  }

  function ack(taskId) {
    const id = String(taskId || '');
    if (nativeRecords.has(id)) {
      const record = nativeRecords.get(id);
      if (record.unread) {
        record.unread = false;
        record.updatedAt = now();
        persistNative();
        emitTaskEvent('task.updated', record);
      }
      return { ok: true, task: record };
    }
    if (id.startsWith('ciw:') && adapters.ciWatch?.ackByRef) {
      const res = adapters.ciWatch.ackByRef(id.slice(4));
      return res?.ok ? { ok: true, task: get(id).task } : errRes('TASK_NOT_FOUND', res?.error || 'CI Watch 不存在');
    }
    return errRes('TASK_NOT_FOUND', '任务不存在');
  }

  function dismiss(taskId) {
    const id = String(taskId || '');
    if (!nativeRecords.has(id)) {
      return errRes('TASK_NOT_FOUND', '仅支持清理本地后台任务历史记录');
    }
    const record = nativeRecords.get(id);
    if (ACTIVE_STATES.has(record.state)) {
      return errRes('TASK_ACTIVE_CANNOT_DISMISS', '活跃任务不可直接清理，请先取消');
    }
    nativeRecords.delete(id);
    persistNative();
    emitTaskEvent('task.dismissed', record);
    return { ok: true, taskId: id };
  }

  async function recheck(taskId) {
    const id = String(taskId || '');
    if (id.startsWith('mcp:') && adapters.mcp?.poll) {
      try {
        await adapters.mcp.poll(id.slice(4));
        return { ok: true, task: get(id).task };
      } catch (err) {
        return errRes('TASK_REMOTE_UNCERTAIN', err?.message || '重检远端 MCP 任务失败', { remoteState: REMOTE_STATES.UNCERTAIN });
      }
    }
    const found = get(id);
    if (!found.ok) return found;
    return { ok: true, task: found.task };
  }

  function summary(records = null) {
    const items = Array.isArray(records) ? records : allRecords();
    let activeCount = 0;
    let unreadCount = 0;
    let recoveryCount = 0;
    let uncertainCount = 0;
    for (const t of items) {
      if (ACTIVE_STATES.has(t.state)) activeCount++;
      if (t.unread) unreadCount++;
      if (t.recoveryState && t.recoveryState !== RECOVERY_STATES.NONE) recoveryCount++;
      if (t.remoteState === REMOTE_STATES.UNCERTAIN) uncertainCount++;
    }
    return {
      total: items.length,
      activeCount,
      unreadCount,
      recoveryCount,
      uncertainCount,
      storageMode: store.getStorageMode(),
      suspended,
      corrupted: lastRestoreReport.corrupted === true,
    };
  }

  function restoreAtStartup({ projects = [] } = {}) {
    const loaded = store.load();
    nativeRecords.clear();
    let interruptedCount = 0;
    for (const rec of loaded.records || []) {
      if (ACTIVE_STATES.has(rec.state)) {
        rec.state = TASK_STATES.FAILED;
        rec.subState = TASK_SUB_STATES.INTERRUPTED;
        rec.recoveryState = RECOVERY_STATES.INTERRUPTED_NO_REPLAY;
        rec.errorCode = 'TASK_INTERRUPTED_BY_RESTART';
        rec.errorMessage = '应用重启前任务仍在运行，已安全标记为中断（未自动重放）';
        rec.finishedAt = rec.finishedAt || now();
        rec.updatedAt = now();
        rec.unread = true;
        rec.claimState = CLAIM_STATES.UNCLAIMED;
        interruptedCount++;
      }
      nativeRecords.set(rec.taskId, rec);
    }
    if (interruptedCount > 0) persistNative();

    let ciRestore = null;
    if (adapters.ciWatch && typeof adapters.ciWatch.restoreAtStartup === 'function') {
      ciRestore = adapters.ciWatch.restoreAtStartup({ projects });
    }

    lastRestoreReport = {
      ok: loaded.ok,
      code: loaded.code || null,
      interruptedCount,
      restoredNativeCount: nativeRecords.size,
      ciRestore,
      corrupted: loaded.corrupted === true,
      backupPath: loaded.backupPath || null,
      storageMode: loaded.storageMode,
    };
    return lastRestoreReport;
  }

  function handleSuspend() {
    suspended = true;
    try { adapters.ciWatch?.suspend?.(); } catch {}
    onEvent({ type: 'task.power.suspend', suspended: true, timestamp: now() });
  }

  function handleResume() {
    suspended = false;
    try { adapters.ciWatch?.resume?.(); } catch {}
    onEvent({ type: 'task.power.resume', suspended: false, timestamp: now() });
  }

  async function shutdown({ timeoutMs = 4000 } = {}) {
    const cancellations = [];
    for (const [taskId, run] of activeRuns.entries()) {
      cancellations.push(Promise.resolve(run.cancel()).catch(() => {}));
      const rec = nativeRecords.get(taskId);
      if (rec && ACTIVE_STATES.has(rec.state)) {
        rec.subState = TASK_SUB_STATES.INTERRUPTED;
        rec.updatedAt = now();
      }
    }
    if (cancellations.length > 0) {
      await Promise.race([
        Promise.allSettled(cancellations),
        new Promise((r) => setTimeout(r, Math.max(200, timeoutMs))),
      ]);
    }
    persistNative();
    try { adapters.ciWatch?.prepareForShutdown?.(); } catch {}
    return { ok: true, cancelledCount: cancellations.length };
  }

  function upsertExternalTask(payload = {}) {
    const taskId = String(payload.taskId || '').trim();
    if (!taskId) return errRes('TASK_INVALID', '缺少 taskId');
    const existing = nativeRecords.get(taskId) || null;
    const ts = now();
    const record = {
      taskId,
      kind: payload.kind || existing?.kind || TASK_KINDS.SUBAGENT,
      title: String(payload.title || existing?.title || taskId),
      state: payload.state || existing?.state || TASK_STATES.QUEUED,
      subState: payload.subState ?? existing?.subState ?? null,
      recoveryState: payload.recoveryState ?? existing?.recoveryState ?? RECOVERY_STATES.NONE,
      claimState: payload.claimState ?? existing?.claimState ?? CLAIM_STATES.NOT_APPLICABLE,
      unread: payload.unread !== undefined ? Boolean(payload.unread) : (existing?.unread ?? false),
      sessionId: payload.sessionId ?? existing?.sessionId ?? null,
      projectPath: payload.projectPath ?? existing?.projectPath ?? null,
      summary: payload.summary ?? existing?.summary ?? null,
      meta: payload.meta ? { ...(existing?.meta || {}), ...payload.meta } : (existing?.meta || {}),
      createdAt: existing?.createdAt || ts,
      updatedAt: ts,
    };
    nativeRecords.set(taskId, record);
    persistNative();
    emitTaskEvent(existing ? 'task.updated' : 'task.started', record);
    return { ok: true, task: record };
  }

  return {
    start,
    list,
    get,
    getLogs,
    cancel,
    claim,
    ack,
    dismiss,
    recheck,
    summary,
    upsertExternalTask,
    restoreAtStartup,
    handleSuspend,
    handleResume,
    shutdown,
    getLastRestoreReport: () => lastRestoreReport,
  };
}

module.exports = {
  createBackgroundTaskManager,
};
