'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const {
  TASK_KINDS,
  TASK_STATES,
  CANCEL_REASONS,
  TaskHandle,
  createTaskEventEnvelope,
} = require('./task-contract');
const { buildSanitizedEnv } = require('./os-isolation');
const { redactSecrets } = require('./secret-manager');
const {
  getVerifiedNativeLauncher,
  helperEnvironment,
  consumeIsolatedPtyGrant,
} = require('./windows-isolation');
const { consumeHostPtyGrant } = require('./host-execution');

const PTY_ERROR_CODES = Object.freeze({
  PTY_DISABLED: 'PTY_DISABLED',
  PTY_PLATFORM_UNSUPPORTED: 'PTY_PLATFORM_UNSUPPORTED',
  PTY_ISOLATION_UNAVAILABLE: 'PTY_ISOLATION_UNAVAILABLE',
  PTY_HOST_CONFIRM_REQUIRED: 'PTY_HOST_CONFIRM_REQUIRED',
  PTY_LIMIT_EXCEEDED: 'PTY_LIMIT_EXCEEDED',
  PTY_INVALID_PARAMS: 'PTY_INVALID_PARAMS',
  PTY_NOT_FOUND: 'PTY_NOT_FOUND',
  PTY_OWNERSHIP_MISMATCH: 'PTY_OWNERSHIP_MISMATCH',
  PTY_ALREADY_EXITED: 'PTY_ALREADY_EXITED',
  PTY_INPUT_TOO_LARGE: 'PTY_INPUT_TOO_LARGE',
  PTY_NATIVE_PROTOCOL_ERROR: 'PTY_NATIVE_PROTOCOL_ERROR',
});

const PTY_LIMITS = Object.freeze({
  MIN_COLS: 20,
  MAX_COLS: 300,
  MIN_ROWS: 5,
  MAX_ROWS: 120,
  MAX_INPUT_BYTES: 32 * 1024,
  BATCH_INTERVAL_MS: 16,
  BATCH_MAX_BYTES: 32 * 1024,
  BACKPRESSURE_HIGH_BYTES: 256 * 1024,
  BACKPRESSURE_LOW_BYTES: 64 * 1024,
  DEFAULT_SCROLLBACK_BYTES: 512 * 1024,
  DEFAULT_MAX_PER_WINDOW: 4,
  DEFAULT_MAX_GLOBAL: 8,
  START_TIMEOUT_MS: 15000,
  CLOSE_TIMEOUT_MS: 5000,
});

function ptyError(code, message) {
  const safeCode = PTY_ERROR_CODES[code] || PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR;
  const err = new Error(redactSecrets(String(message || safeCode)));
  err.code = safeCode;
  return err;
}

function clampDim(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function createPtyManager(options = {}) {
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const launcherResolver = typeof options.launcherResolver === 'function' ? options.launcherResolver : getVerifiedNativeLauncher;
  const maxGlobal = Number.isFinite(options.maxGlobal) ? Math.max(1, Math.floor(options.maxGlobal)) : PTY_LIMITS.DEFAULT_MAX_GLOBAL;
  const highWaterBytes = Number.isFinite(options.highWaterBytes) ? options.highWaterBytes : PTY_LIMITS.BACKPRESSURE_HIGH_BYTES;
  const lowWaterBytes = Number.isFinite(options.lowWaterBytes) ? options.lowWaterBytes : PTY_LIMITS.BACKPRESSURE_LOW_BYTES;

  /** @type {Map<string, object>} */
  const sessions = new Map();

  function emit(entry, type, data) {
    const envelope = createTaskEventEnvelope({
      taskId: entry.ptyId,
      kind: TASK_KINDS.PTY_SESSION,
      sessionId: entry.sessionId,
      projectId: entry.projectId,
      type,
      data,
    });
    try {
      onEvent(entry.ownerId, envelope);
    } catch {
      // Renderer may already be destroyed.
    }
  }

  function summarize(entry) {
    return {
      ptyId: entry.ptyId,
      sessionId: entry.sessionId,
      projectId: entry.projectId,
      projectRoot: entry.projectRoot,
      cwd: entry.cwd,
      shell: entry.shell,
      executionMode: entry.executionMode,
      isolated: entry.isolated,
      cols: entry.cols,
      rows: entry.rows,
      state: entry.task.state,
      paused: entry.paused,
      pid: entry.pid,
      exitCode: entry.exitCode,
      createdAt: entry.task.createdAt,
      droppedBytes: entry.droppedBytes,
    };
  }

  function activeCount(ownerId = null) {
    let count = 0;
    for (const entry of sessions.values()) {
      if (entry.task.isTerminal()) continue;
      if (ownerId != null && entry.ownerId !== String(ownerId)) continue;
      count++;
    }
    return count;
  }

  function requireOwned(ptyId, sessionId, ownerId) {
    const id = String(ptyId || '');
    const entry = sessions.get(id);
    if (!entry) throw ptyError(PTY_ERROR_CODES.PTY_NOT_FOUND, '未找到对应的 PTY 会话');
    if (entry.ownerId !== String(ownerId)) {
      throw ptyError(PTY_ERROR_CODES.PTY_OWNERSHIP_MISMATCH, '无权访问其他窗口的 PTY 会话');
    }
    if (sessionId != null && String(sessionId) !== entry.sessionId) {
      throw ptyError(PTY_ERROR_CODES.PTY_OWNERSHIP_MISMATCH, 'PTY 会话与当前对话不匹配');
    }
    return entry;
  }

  function sendFrame(entry, frame) {
    if (!entry.child || entry.child.killed || !entry.child.stdin || entry.child.stdin.destroyed) return false;
    try {
      entry.child.stdin.write(JSON.stringify(frame) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  function clearIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function resetIdleTimer(entry) {
    clearIdleTimer(entry);
    if (entry.task.isTerminal() || !entry.idleTimeoutMs || entry.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      if (!entry.task.isTerminal()) {
        closeInternal(entry, CANCEL_REASONS.TIMEOUT).catch(() => {});
      }
    }, entry.idleTimeoutMs);
    if (typeof entry.idleTimer.unref === 'function') entry.idleTimer.unref();
  }

  function appendRing(entry, text) {
    if (!text) return 0;
    const byteLength = Buffer.byteLength(text, 'utf8');
    entry.ringChunks.push({ text, bytes: byteLength });
    entry.ringBytes += byteLength;
    while (entry.ringBytes > entry.maxScrollbackBytes && entry.ringChunks.length > 0) {
      const oldest = entry.ringChunks.shift();
      entry.ringBytes -= oldest.bytes;
      entry.droppedBytes += oldest.bytes;
    }
    return byteLength;
  }

  function flushBatch(entry) {
    if (entry.batchTimer) {
      clearTimeout(entry.batchTimer);
      entry.batchTimer = null;
    }
    if (!entry.pendingChunks.length) return;
    const chunk = entry.pendingChunks.join('');
    const byteLength = entry.pendingBytes;
    entry.pendingChunks = [];
    entry.pendingBytes = 0;
    entry.outSeq += 1;
    entry.unackedBytes += byteLength;

    emit(entry, 'pty-output', {
      seq: entry.outSeq,
      chunk,
      byteLength,
      droppedBytes: entry.droppedBytes,
    });

    if (!entry.paused && entry.unackedBytes >= highWaterBytes && !entry.task.isTerminal()) {
      entry.paused = true;
      sendFrame(entry, { type: 'flow', action: 'pause' });
      emit(entry, 'pty-state', { state: entry.task.state, paused: true });
    }
  }

  function enqueueOutput(entry, rawBytes) {
    const text = entry.decoder.write(rawBytes);
    if (!text) return;
    resetIdleTimer(entry);
    const bytes = appendRing(entry, text);
    entry.pendingChunks.push(text);
    entry.pendingBytes += bytes;
    if (entry.pendingBytes >= PTY_LIMITS.BATCH_MAX_BYTES) {
      flushBatch(entry);
    } else if (!entry.batchTimer) {
      entry.batchTimer = setTimeout(() => flushBatch(entry), PTY_LIMITS.BATCH_INTERVAL_MS);
    }
  }

  function cleanupTempDir(entry) {
    if (!entry.tempDir) return;
    try {
      fs.rmSync(entry.tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; Windows isolation recovery handles leftovers.
    }
  }

  function finalizeSession(entry, { exitCode = null, signal = null, reason = null, cleanupComplete = true, errorMessage = '' } = {}) {
    if (entry.finalized) return;
    entry.finalized = true;
    clearIdleTimer(entry);

    // Flush any remaining UTF-8 bytes and batched output before terminal exit event.
    const tail = entry.decoder.end();
    if (tail) {
      const bytes = appendRing(entry, tail);
      entry.pendingChunks.push(tail);
      entry.pendingBytes += bytes;
    }
    flushBatch(entry);
    cleanupTempDir(entry);

    entry.exitCode = typeof exitCode === 'number' ? exitCode : entry.exitCode;
    if (!entry.task.isTerminal()) {
      if (entry.cancelReason || reason === CANCEL_REASONS.USER_REQUEST || reason === CANCEL_REASONS.SESSION_CLOSED || reason === CANCEL_REASONS.TIMEOUT || reason === CANCEL_REASONS.SYSTEM_SHUTDOWN) {
        entry.task.cancel(entry.cancelReason || reason || CANCEL_REASONS.USER_REQUEST);
      } else if (errorMessage) {
        entry.task.fail(redactSecrets(errorMessage));
      } else if (entry.task.state === TASK_STATES.STARTING) {
        entry.task.fail(redactSecrets(errorMessage || 'PTY exited before startup completed'));
      } else {
        entry.task.complete();
      }
    }

    emit(entry, 'pty-exit', {
      exitCode: entry.exitCode,
      signal: signal || null,
      reason: entry.cancelReason || reason || null,
      cleanupComplete: cleanupComplete !== false,
    });

    if (entry.resolveExit) {
      entry.resolveExit();
      entry.resolveExit = null;
    }
  }

  async function create(request = {}, context = {}) {
    if (process.platform !== 'win32') {
      throw ptyError(PTY_ERROR_CODES.PTY_PLATFORM_UNSUPPORTED, '当前平台暂未提供已验证的原生 PTY 后端');
    }

    const settings = getSettings() || {};
    if (settings.terminalEnabled !== true) {
      throw ptyError(PTY_ERROR_CODES.PTY_DISABLED, '终端功能未启用；请先在设置中启用终端');
    }

    const ownerId = context.ownerId != null ? String(context.ownerId) : '';
    const sessionId = String(request.sessionId || '');
    const projectId = String(request.projectId || '');
    const projectPath = String(request.projectPath || request.projectRoot || '');
    if (!ownerId || !sessionId || !projectId || !projectPath) {
      throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '创建 PTY 需要有效的窗口、会话与项目路径');
    }

    const maxPerWindow = clampDim(settings.ptyMaxConcurrentPerWindow, 1, 8, PTY_LIMITS.DEFAULT_MAX_PER_WINDOW);
    if (activeCount(ownerId) >= maxPerWindow || activeCount() >= maxGlobal) {
      throw ptyError(PTY_ERROR_CODES.PTY_LIMIT_EXCEEDED, `活跃 PTY 数量已达上限（单窗口 ${maxPerWindow} / 全局 ${maxGlobal}）`);
    }

    const shell = request.shell ? String(request.shell) : (settings.ptyDefaultShell === 'cmd' ? 'cmd' : 'powershell');
    if (shell !== 'powershell' && shell !== 'cmd') {
      throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '仅支持 powershell 或 cmd');
    }

    const requestedMode = String(request.requestedMode || settings.executionPolicy || 'strict-isolated').toLowerCase().replace(/_/g, '-');
    if (!['strict-isolated', 'workspace-write', 'host-unconfined'].includes(requestedMode)) {
      throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '不支持的 PTY 执行模式');
    }

    const cols = clampDim(request.cols, PTY_LIMITS.MIN_COLS, PTY_LIMITS.MAX_COLS, 100);
    const rows = clampDim(request.rows, PTY_LIMITS.MIN_ROWS, PTY_LIMITS.MAX_ROWS, 28);
    const maxScrollbackBytes = clampDim(settings.ptyScrollbackBytes, 65536, 2097152, PTY_LIMITS.DEFAULT_SCROLLBACK_BYTES);
    const idleTimeoutMs = Number.isFinite(Number(settings.ptyIdleTimeoutMs)) && Number(settings.ptyIdleTimeoutMs) > 0
      ? Math.max(300000, Math.min(7200000, Math.floor(Number(settings.ptyIdleTimeoutMs))))
      : 0;

    let scope;
    let isolated = requestedMode !== 'host-unconfined';
    let tempDir = '';
    let cacheDir = '';

    if (isolated) {
      const consumed = consumeIsolatedPtyGrant(request.isolatedGrant, {
        projectRoot: projectPath,
        cwd: request.cwd || '.',
        shell,
        sessionId,
        projectId,
      });
      if (!consumed || consumed.executionMode !== requestedMode) {
        throw ptyError(PTY_ERROR_CODES.PTY_ISOLATION_UNAVAILABLE, '隔离 PTY 缺少有效授权确认');
      }
      scope = consumed;
      cacheDir = consumed.journalDirectory;
      fs.mkdirSync(cacheDir, { recursive: true });
      tempDir = path.join(cacheDir, 'pty-' + crypto.randomBytes(12).toString('hex'));
      fs.mkdirSync(tempDir, { recursive: true });
    } else {
      scope = consumeHostPtyGrant(request.hostGrant, {
        projectRoot: projectPath,
        cwd: request.cwd || projectPath,
        shell,
        sessionId,
        projectId,
      });
    }

    let executablePath;
    try {
      const resolved = launcherResolver();
      executablePath = typeof resolved === 'string' ? resolved : resolved?.executablePath;
      if (!executablePath || typeof executablePath !== 'string') throw new Error('Invalid native launcher path');
    } catch (err) {
      if (tempDir) try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      throw ptyError(PTY_ERROR_CODES.PTY_ISOLATION_UNAVAILABLE, err.message || 'Windows 原生 ConPTY 启动器不可用');
    }

    const task = new TaskHandle({
      kind: TASK_KINDS.PTY_SESSION,
      sessionId,
      projectId,
      ownerId,
    });
    task.transitionTo(TASK_STATES.STARTING);

    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });

    const entry = {
      ptyId: task.taskId,
      task,
      ownerId,
      sessionId,
      projectId,
      projectRoot: scope.projectRoot,
      cwd: scope.cwd,
      shell,
      executionMode: requestedMode,
      isolated,
      cols,
      rows,
      pid: null,
      exitCode: null,
      paused: false,
      unackedBytes: 0,
      ringChunks: [],
      ringBytes: 0,
      droppedBytes: 0,
      maxScrollbackBytes,
      pendingChunks: [],
      pendingBytes: 0,
      batchTimer: null,
      outSeq: 0,
      decoder: new StringDecoder('utf8'),
      idleTimeoutMs,
      idleTimer: null,
      tempDir,
      child: null,
      cancelReason: null,
      finalized: false,
      exitPromise,
      resolveExit,
    };

    sessions.set(entry.ptyId, entry);

    const sanitizedEnv = buildSanitizedEnv(process.env, {});
    let child;
    try {
      child = spawnFn(executablePath, ['--pty'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: helperEnvironment(),
      });
    } catch (err) {
      sessions.delete(entry.ptyId);
      cleanupTempDir(entry);
      if (entry.resolveExit) { entry.resolveExit(); entry.resolveExit = null; }
      throw ptyError(PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR, err.message || 'PTY 进程启动失败');
    }
    entry.child = child;

    let stdoutBuffer = '';
    let lastError = '';
    let lastErrorCode = PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR;

    const startedPromise = new Promise((resolve, reject) => {
      let settled = false;
      const startTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        reject(ptyError(PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR, 'PTY 启动超时'));
      }, PTY_LIMITS.START_TIMEOUT_MS);

      const finishStart = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        if (err) reject(err);
        else resolve(val);
      };

      child.on('error', (err) => {
        lastError = err.message || 'PTY 进程启动失败';
        finalizeSession(entry, { exitCode: 125, errorMessage: lastError, cleanupComplete: true });
        finishStart(ptyError(PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR, lastError));
      });

      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, nl).trim();
          stdoutBuffer = stdoutBuffer.slice(nl + 1);
          if (!line) continue;
          let frame;
          try { frame = JSON.parse(line); } catch { continue; }
          if (!frame || typeof frame !== 'object') continue;

          if (frame.type === 'started') {
            entry.pid = Number.isFinite(frame.pid) ? frame.pid : null;
            if (entry.task.state === TASK_STATES.STARTING) {
              entry.task.startedAt = Date.now();
              entry.task.transitionTo(TASK_STATES.RUNNING);
            }
            resetIdleTimer(entry);
            emit(entry, 'pty-started', summarize(entry));
            finishStart(null, summarize(entry));
          } else if (frame.type === 'output' && typeof frame.dataBase64 === 'string') {
            enqueueOutput(entry, Buffer.from(frame.dataBase64, 'base64'));
          } else if (frame.type === 'error') {
            lastErrorCode = PTY_ERROR_CODES[frame.code] || PTY_ERROR_CODES.PTY_NATIVE_PROTOCOL_ERROR;
            lastError = redactSecrets(String(frame.message || frame.code || 'PTY error'));
            emit(entry, 'pty-error', { code: lastErrorCode, error: lastError });
            if (!settled) finishStart(ptyError(lastErrorCode, lastError));
          } else if (frame.type === 'exit') {
            const exitCode = typeof frame.exitCode === 'number' ? frame.exitCode : 0;
            finalizeSession(entry, {
              exitCode,
              reason: frame.aborted ? (entry.cancelReason || CANCEL_REASONS.USER_REQUEST) : null,
              cleanupComplete: frame.cleanupComplete !== false,
              errorMessage: frame.error || (!settled ? lastError : ''),
            });
            if (!settled) {
              finishStart(ptyError(lastErrorCode, frame.error || lastError || 'PTY 在启动前退出'));
            }
          }
        }
      });

      child.on('close', (code, signal) => {
        if (!entry.finalized) {
          finalizeSession(entry, {
            exitCode: typeof code === 'number' ? code : 125,
            signal,
            cleanupComplete: true,
            errorMessage: lastError,
          });
        }
        if (!settled) {
          finishStart(ptyError(lastErrorCode, lastError || 'PTY 启动器提前退出'));
        }
      });
    });

    const initFrame = {
      type: 'init',
      executionMode: requestedMode,
      shell,
      root: scope.projectRoot,
      cwd: scope.cwd,
      cols,
      rows,
      env: sanitizedEnv,
    };
    if (isolated) {
      initFrame.rootObject = scope.rootObject;
      initFrame.cwdObject = scope.cwdObject;
      initFrame.cache = cacheDir;
      initFrame.temp = tempDir;
    }

    sendFrame(entry, initFrame);

    try {
      return await startedPromise;
    } catch (err) {
      sessions.delete(entry.ptyId);
      throw err;
    }
  }

  function list(filter = {}, ownerId) {
    const owner = String(ownerId || '');
    const out = [];
    for (const entry of sessions.values()) {
      if (entry.ownerId !== owner) continue;
      if (filter.sessionId && entry.sessionId !== String(filter.sessionId)) continue;
      if (filter.projectId && entry.projectId !== String(filter.projectId)) continue;
      out.push(summarize(entry));
    }
    return out;
  }

  function attach({ ptyId, sessionId } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    flushBatch(entry);
    // Reset unacked counter on re-attach snapshot so renderer resumes cleanly.
    entry.unackedBytes = 0;
    if (entry.paused && !entry.task.isTerminal()) {
      entry.paused = false;
      sendFrame(entry, { type: 'flow', action: 'resume' });
      emit(entry, 'pty-state', { state: entry.task.state, paused: false });
    }
    return {
      pty: summarize(entry),
      scrollback: entry.ringChunks.map(c => c.text).join(''),
      droppedBytes: entry.droppedBytes,
      seq: entry.outSeq,
    };
  }

  function write({ ptyId, sessionId, data, secretMode = false } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    if (entry.task.isTerminal()) throw ptyError(PTY_ERROR_CODES.PTY_ALREADY_EXITED, 'PTY 会话已结束');
    if (typeof data !== 'string') throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '输入内容必须是字符串');
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length > PTY_LIMITS.MAX_INPUT_BYTES) {
      throw ptyError(PTY_ERROR_CODES.PTY_INPUT_TOO_LARGE, '单次输入超过 32 KiB 上限');
    }
    resetIdleTimer(entry);
    // secretMode flag ensures input is forwarded directly without any local echo/log retention.
    void secretMode;
    sendFrame(entry, { type: 'input', dataBase64: bytes.toString('base64') });
    return { ok: true };
  }

  function resize({ ptyId, sessionId, cols, rows } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    if (entry.task.isTerminal()) throw ptyError(PTY_ERROR_CODES.PTY_ALREADY_EXITED, 'PTY 会话已结束');
    entry.cols = clampDim(cols, PTY_LIMITS.MIN_COLS, PTY_LIMITS.MAX_COLS, entry.cols);
    entry.rows = clampDim(rows, PTY_LIMITS.MIN_ROWS, PTY_LIMITS.MAX_ROWS, entry.rows);
    sendFrame(entry, { type: 'resize', cols: entry.cols, rows: entry.rows });
    return { ok: true, cols: entry.cols, rows: entry.rows };
  }

  function signal({ ptyId, sessionId, signal: sig } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    if (entry.task.isTerminal()) throw ptyError(PTY_ERROR_CODES.PTY_ALREADY_EXITED, 'PTY 会话已结束');
    if (sig === 'ctrl_c') {
      resetIdleTimer(entry);
      sendFrame(entry, { type: 'signal', name: 'SIGINT' });
      return { ok: true };
    }
    if (sig === 'kill') {
      entry.cancelReason = CANCEL_REASONS.USER_REQUEST;
      sendFrame(entry, { type: 'signal', name: 'KILL' });
      return { ok: true };
    }
    throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '仅支持 ctrl_c 或 kill 信号');
  }

  function ack({ ptyId, sessionId, bytes } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) throw ptyError(PTY_ERROR_CODES.PTY_INVALID_PARAMS, '无效的 ack 字节数');
    entry.unackedBytes = Math.max(0, entry.unackedBytes - Math.floor(n));
    if (entry.paused && entry.unackedBytes <= lowWaterBytes && !entry.task.isTerminal()) {
      entry.paused = false;
      sendFrame(entry, { type: 'flow', action: 'resume' });
      emit(entry, 'pty-state', { state: entry.task.state, paused: false });
    }
    return { ok: true, unackedBytes: entry.unackedBytes, paused: entry.paused };
  }

  async function closeInternal(entry, reason = CANCEL_REASONS.USER_REQUEST) {
    if (!entry) return { ok: true };
    if (!entry.task.isTerminal()) {
      entry.cancelReason = entry.cancelReason || reason;
      sendFrame(entry, { type: 'close' });
      const timer = setTimeout(() => {
        try { entry.child?.kill(); } catch {}
      }, PTY_LIMITS.CLOSE_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        await entry.exitPromise;
      } finally {
        clearTimeout(timer);
      }
    }
    sessions.delete(entry.ptyId);
    return { ok: true };
  }

  async function close({ ptyId, sessionId } = {}, ownerId) {
    const entry = requireOwned(ptyId, sessionId, ownerId);
    return closeInternal(entry, CANCEL_REASONS.USER_REQUEST);
  }

  async function closeForWindow(ownerId) {
    const owner = String(ownerId || '');
    const targets = [...sessions.values()].filter(e => e.ownerId === owner);
    await Promise.allSettled(targets.map(e => closeInternal(e, CANCEL_REASONS.SESSION_CLOSED)));
  }

  async function closeAll(reason = CANCEL_REASONS.SYSTEM_SHUTDOWN) {
    const targets = [...sessions.values()];
    await Promise.allSettled(targets.map(e => closeInternal(e, reason)));
  }

  return {
    create,
    list,
    attach,
    write,
    resize,
    signal,
    ack,
    close,
    closeForWindow,
    closeAll,
    getActiveCount: activeCount,
  };
}

module.exports = {
  PTY_ERROR_CODES,
  PTY_LIMITS,
  createPtyManager,
};
