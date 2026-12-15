'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { verifyPathSandbox, buildSanitizedEnv, terminateProcessTree } = require('./os-isolation');
const { authorizeHostExecution, consumeHostExecutionGrant } = require('./host-execution');
const { isBlockedCommand } = require('./terminal');
const { redactSecrets, defaultSecretManager, createSecretOutputBuffer } = require('./secret-manager');
const { fetchUrl } = require('./web-fetch');
const { extractFromHtml } = require('./html-extract');
const { MAX_LOG_BYTES, redactTaskText } = require('./background-task-store');

const DEFAULT_PROCESS_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 1500;
const MAX_PARSE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PARSE_PREVIEW_CHARS = 16_000;

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function createBoundedLogBuffer(projectRoot = '', maxBytes = MAX_LOG_BYTES) {
  let text = '';
  let truncated = false;
  return {
    append(chunk) {
      if (!chunk) return;
      const cleaned = redactTaskText(chunk, projectRoot, maxBytes).text;
      text += cleaned;
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        const bounded = redactTaskText(text, projectRoot, maxBytes);
        text = bounded.text;
        truncated = true;
      }
    },
    getText: () => text,
    isTruncated: () => truncated,
  };
}

async function resolveExecutionGrant(options, { projectRoot, cwd, command, sessionKey }) {
  const native = require('./windows-isolation');
  if (options.hostExecutionGrant) {
    const isolatedScope = native.consumeIsolatedExecutionGrant(options.hostExecutionGrant, {
      projectRoot,
      cwd,
      command,
      sessionKey,
    });
    if (isolatedScope) {
      return { mode: 'strict-isolated', isolatedScope, injectedEnv: {} };
    }
    const injectedEnv = consumeHostExecutionGrant(options.hostExecutionGrant, {
      projectRoot,
      cwd,
      command,
      sessionKey,
    });
    return { mode: 'host-unconfined', isolatedScope: null, injectedEnv };
  }

  if (typeof options.confirmHostExecution === 'function') {
    const grant = await authorizeHostExecution({
      projectRoot,
      cwd,
      command,
      sessionKey,
      signal: options.signal,
      confirm: options.confirmHostExecution,
      secretEnv: options.secretEnv,
    });
    const injectedEnv = consumeHostExecutionGrant(grant, {
      projectRoot,
      cwd,
      command,
      sessionKey,
    });
    return { mode: 'host-unconfined', isolatedScope: null, injectedEnv };
  }

  throw Object.assign(new Error('OS 强隔离不可用；后台命令需要明确的宿主执行确认'), {
    code: 'OS_ISOLATION_UNAVAILABLE',
  });
}

function createBackgroundProcessRunner(deps = {}) {
  const spawnImpl = deps.spawn || spawn;
  const terminateTree = deps.terminateProcessTree || terminateProcessTree;
  const isPidAlive = deps.isPidAlive || defaultIsPidAlive;
  const fetchUrlImpl = deps.fetchUrl || fetchUrl;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const cancelGraceMs = Number.isFinite(Number(deps.cancelGraceMs)) ? Number(deps.cancelGraceMs) : DEFAULT_CANCEL_GRACE_MS;

  function startProcess(options = {}) {
    const projectRoot = options.projectRoot;
    const cmd = String(options.command || '').trim();
    if (!projectRoot || !cmd) {
      throw Object.assign(new Error('后台命令缺少 projectRoot 或 command'), { code: 'TASK_INVALID_PARAMS' });
    }
    if (isBlockedCommand(cmd)) {
      throw Object.assign(new Error('命令被安全策略拦截'), { code: 'TASK_INVALID_PARAMS' });
    }
    const paths = verifyPathSandbox(projectRoot, options.cwd || projectRoot, { mode: 'read' });
    const cwd = paths.canonicalTarget;
    const canonicalRoot = paths.canonicalRoot;
    const sessionKey = String(options.sessionKey || options.sessionId || `bg:${options.taskId || 'anon'}`);
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_PROCESS_TIMEOUT_MS);

    const logBuf = createBoundedLogBuffer(canonicalRoot, MAX_LOG_BYTES);
    const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
    const onStarted = typeof options.onStarted === 'function' ? options.onStarted : () => {};

    let child = null;
    let pid = null;
    let settled = false;
    let exited = false;
    let cancelRequested = false;
    let timedOut = false;
    let executionMode = 'host-unconfined';
    let exitWaiters = [];
    const abortController = new AbortController();

    const notifyExitWaiters = () => {
      const list = exitWaiters;
      exitWaiters = [];
      for (const fn of list) {
        try { fn(); } catch {}
      }
    };

    const done = (async () => {
      const grantResult = await resolveExecutionGrant(
        { ...options, signal: abortController.signal },
        { projectRoot: canonicalRoot, cwd, command: cmd, sessionKey },
      );
      executionMode = grantResult.mode;

      if (grantResult.isolatedScope) {
        const native = require('./windows-isolation');
        const startedAt = now();
        onStarted({ pid: null, startedAt, executionMode });
        const result = await native.runWindowsIsolated(grantResult.isolatedScope, {
          timeoutMs,
          signal: abortController.signal,
          onStdout: (chunk) => {
            logBuf.append(chunk);
            onLog({ stream: 'stdout', text: logBuf.getText(), truncated: logBuf.isTruncated() });
          },
          onStderr: (chunk) => {
            logBuf.append(chunk);
            onLog({ stream: 'stderr', text: logBuf.getText(), truncated: logBuf.isTruncated() });
          },
        });
        exited = true;
        settled = true;
        notifyExitWaiters();
        return {
          ok: Boolean(result.ok),
          cancelled: Boolean(result.aborted || cancelRequested),
          cancelVerified: Boolean(result.aborted || cancelRequested),
          timedOut: Boolean(result.timedOut),
          exitCode: typeof result.code === 'number' ? result.code : -1,
          executionMode,
          pid: null,
          logTail: logBuf.getText(),
          logTruncated: logBuf.isTruncated(),
          resultSummary: {
            exitCode: typeof result.code === 'number' ? result.code : -1,
            executionMode,
            command: redactSecrets(cmd),
          },
          errorCode: result.timedOut ? 'TASK_TIMEOUT' : (result.ok ? null : 'TASK_PROCESS_FAILED'),
          errorMessage: result.ok ? null : (result.stderr || '后台命令执行失败'),
        };
      }

      const env = buildSanitizedEnv(options.env);
      for (const [k, v] of Object.entries(grantResult.injectedEnv || {})) {
        env[k] = v;
        defaultSecretManager.registerSecret(v, k);
      }

      return await new Promise((resolve) => {
        const executable = process.platform === 'win32'
          ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
          : '/bin/sh';
        const args = process.platform === 'win32'
          ? ['-NoProfile', '-NonInteractive', '-Command', cmd]
          : ['-c', cmd];

        child = spawnImpl(executable, args, {
          cwd,
          windowsHide: true,
          env,
          detached: process.platform !== 'win32',
        });
        pid = child?.pid || null;
        const startedAt = now();
        onStarted({ pid, startedAt, executionMode });

        const stdoutBuf = createSecretOutputBuffer((text) => {
          logBuf.append(text);
          onLog({ stream: 'stdout', text: logBuf.getText(), truncated: logBuf.isTruncated() });
        });
        const stderrBuf = createSecretOutputBuffer((text) => {
          logBuf.append(text);
          onLog({ stream: 'stderr', text: logBuf.getText(), truncated: logBuf.isTruncated() });
        });

        const timer = setTimeout(() => {
          timedOut = true;
          if (pid) terminateTree(pid);
        }, timeoutMs);
        timer.unref?.();

        const finish = (code, spawnError = null) => {
          if (settled) return;
          settled = true;
          exited = true;
          clearTimeout(timer);
          try { stdoutBuf.flush(); } catch {}
          try { stderrBuf.flush(); } catch {}
          if (spawnError) {
            logBuf.append(`\n${redactSecrets(spawnError.message)}`);
          }
          notifyExitWaiters();
          const ok = !spawnError && !cancelRequested && !timedOut && code === 0;
          resolve({
            ok,
            cancelled: cancelRequested,
            cancelVerified: cancelRequested ? (!pid || !isPidAlive(pid)) : null,
            timedOut,
            exitCode: cancelRequested || timedOut ? -1 : (typeof code === 'number' ? code : -1),
            executionMode,
            pid,
            logTail: logBuf.getText(),
            logTruncated: logBuf.isTruncated(),
            resultSummary: {
              exitCode: cancelRequested || timedOut ? -1 : (typeof code === 'number' ? code : -1),
              executionMode,
              command: redactSecrets(cmd),
            },
            errorCode: timedOut ? 'TASK_TIMEOUT' : (spawnError ? 'TASK_PROCESS_SPAWN_FAILED' : (ok || cancelRequested ? null : 'TASK_PROCESS_FAILED')),
            errorMessage: spawnError ? redactSecrets(spawnError.message) : (timedOut ? '后台命令超时已终止' : (ok || cancelRequested ? null : `命令退出码 ${code}`)),
          });
        };

        child.stdout?.on('data', (chunk) => stdoutBuf.write(chunk));
        child.stderr?.on('data', (chunk) => stderrBuf.write(chunk));
        child.once('error', (err) => finish(-1, err));
        child.once('close', (code) => finish(code, null));

        if (cancelRequested && pid) {
          terminateTree(pid);
        }
      });
    })();

    async function cancel() {
      cancelRequested = true;
      abortController.abort();
      if (exited && (!pid || !isPidAlive(pid))) {
        return { ok: true, cancelVerified: true };
      }
      if (pid) {
        try { terminateTree(pid); } catch {}
      }
      const deadline = now() + cancelGraceMs;
      while (now() < deadline) {
        if (exited && (!pid || !isPidAlive(pid))) {
          return { ok: true, cancelVerified: true };
        }
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 40);
          exitWaiters.push(() => { clearTimeout(t); resolve(); });
        });
      }
      const verified = exited && (!pid || !isPidAlive(pid));
      if (verified) return { ok: true, cancelVerified: true };
      return {
        ok: false,
        code: 'TASK_CANCEL_UNVERIFIED',
        error: '已发送终止信号，但尚未确认进程树退出',
        cancelVerified: false,
      };
    }

    return {
      done,
      cancel,
      getPid: () => pid,
      getExecutionMode: () => executionMode,
      getLogTail: () => logBuf.getText(),
    };
  }

  function startFetch(options = {}) {
    const url = String(options.url || '').trim();
    if (!url) {
      throw Object.assign(new Error('后台抓取缺少 url'), { code: 'TASK_INVALID_PARAMS' });
    }
    const abortController = new AbortController();
    let settled = false;
    let cancelRequested = false;

    const done = (async () => {
      try {
        const res = await fetchUrlImpl(url, {
          signal: abortController.signal,
          timeoutMs: Math.max(1000, Number(options.timeoutMs) || 30_000),
          maxBytes: Number(options.maxBytes) || undefined,
          maxChars: Number(options.maxChars) || undefined,
        });
        settled = true;
        if (!res || !res.ok) {
          const isAbort = cancelRequested || res?.code === 'ABORTED';
          return {
            ok: false,
            cancelled: isAbort,
            cancelVerified: isAbort ? true : null,
            timedOut: res?.code === 'TIMEOUT',
            executionMode: 'network-guarded',
            logTail: redactTaskText(res?.error || res?.code || 'Fetch failed').text,
            logTruncated: false,
            resultSummary: null,
            errorCode: isAbort ? null : (res?.code || 'TASK_FETCH_FAILED'),
            errorMessage: isAbort ? null : (res?.error || '抓取失败'),
          };
        }
        const preview = redactTaskText(res.text || '', '', MAX_PARSE_PREVIEW_CHARS);
        return {
          ok: true,
          cancelled: false,
          cancelVerified: null,
          timedOut: false,
          executionMode: 'network-guarded',
          logTail: `HTTP ${res.status} ${res.contentType} (${res.bytes} bytes)`,
          logTruncated: false,
          resultSummary: {
            url: res.url,
            status: res.status,
            contentType: res.contentType,
            title: res.title || '',
            bytes: res.bytes,
            truncated: Boolean(res.truncated || preview.truncated),
            excerpt: preview.text,
          },
          errorCode: null,
          errorMessage: null,
        };
      } catch (err) {
        settled = true;
        const isAbort = cancelRequested || err?.code === 'ABORTED';
        return {
          ok: false,
          cancelled: isAbort,
          cancelVerified: isAbort ? true : null,
          timedOut: err?.code === 'TIMEOUT',
          executionMode: 'network-guarded',
          logTail: redactSecrets(err?.message || 'Fetch error'),
          logTruncated: false,
          resultSummary: null,
          errorCode: isAbort ? null : (err?.code || 'TASK_FETCH_FAILED'),
          errorMessage: isAbort ? null : redactSecrets(err?.message || '抓取异常'),
        };
      }
    })();

    async function cancel() {
      cancelRequested = true;
      abortController.abort();
      await Promise.race([
        done.catch(() => {}),
        new Promise((r) => setTimeout(r, Math.min(cancelGraceMs, 500))),
      ]);
      return { ok: true, cancelVerified: settled || abortController.signal.aborted };
    }

    return { done, cancel, getPid: () => null, getExecutionMode: () => 'network-guarded' };
  }

  function startParse(options = {}) {
    const projectRoot = options.projectRoot;
    const filePath = String(options.filePath || '').trim();
    if (!projectRoot || !filePath) {
      throw Object.assign(new Error('后台文档解析缺少 projectRoot 或 filePath'), { code: 'TASK_INVALID_PARAMS' });
    }
    const paths = verifyPathSandbox(projectRoot, filePath, { mode: 'read' });
    const abortController = new AbortController();
    let cancelRequested = false;

    const done = (async () => {
      try {
        if (abortController.signal.aborted) {
          return { ok: false, cancelled: true, cancelVerified: true, executionMode: 'local-parse', logTail: '', logTruncated: false, resultSummary: null, errorCode: null, errorMessage: null };
        }
        const stat = await fs.promises.stat(paths.canonicalTarget);
        if (!stat.isFile()) {
          return { ok: false, cancelled: false, cancelVerified: null, executionMode: 'local-parse', logTail: '', logTruncated: false, resultSummary: null, errorCode: 'TASK_PARSE_FAILED', errorMessage: '目标不是普通文件' };
        }
        if (stat.size > MAX_PARSE_FILE_BYTES) {
          return { ok: false, cancelled: false, cancelVerified: null, executionMode: 'local-parse', logTail: '', logTruncated: false, resultSummary: null, errorCode: 'TASK_PARSE_TOO_LARGE', errorMessage: `文件超过解析上限 (${MAX_PARSE_FILE_BYTES} bytes)` };
        }
        const raw = await fs.promises.readFile(paths.canonicalTarget, 'utf8');
        if (abortController.signal.aborted || cancelRequested) {
          return { ok: false, cancelled: true, cancelVerified: true, executionMode: 'local-parse', logTail: '', logTruncated: false, resultSummary: null, errorCode: null, errorMessage: null };
        }
        const ext = path.extname(paths.canonicalTarget).toLowerCase();
        let title = path.basename(paths.canonicalTarget);
        let extracted = raw;
        if (ext === '.html' || ext === '.htm') {
          const parsedHtml = extractFromHtml(raw, { maxChars: MAX_PARSE_PREVIEW_CHARS });
          title = parsedHtml.title || title;
          extracted = parsedHtml.text || '';
        }
        const lines = extracted.split(/\r?\n/).length;
        const preview = redactTaskText(extracted, paths.canonicalRoot, MAX_PARSE_PREVIEW_CHARS);
        return {
          ok: true,
          cancelled: false,
          cancelVerified: null,
          timedOut: false,
          executionMode: 'local-parse',
          logTail: `Parsed ${paths.relativePath} (${stat.size} bytes, ${lines} lines)`,
          logTruncated: false,
          resultSummary: {
            relativePath: paths.relativePath,
            title,
            bytes: stat.size,
            lines,
            truncated: preview.truncated,
            excerpt: preview.text,
          },
          errorCode: null,
          errorMessage: null,
        };
      } catch (err) {
        return {
          ok: false,
          cancelled: cancelRequested,
          cancelVerified: cancelRequested ? true : null,
          executionMode: 'local-parse',
          logTail: redactSecrets(err?.message || 'Parse error'),
          logTruncated: false,
          resultSummary: null,
          errorCode: cancelRequested ? null : (err?.code || 'TASK_PARSE_FAILED'),
          errorMessage: cancelRequested ? null : redactSecrets(err?.message || '文档解析失败'),
        };
      }
    })();

    async function cancel() {
      cancelRequested = true;
      abortController.abort();
      await done.catch(() => {});
      return { ok: true, cancelVerified: true };
    }

    return { done, cancel, getPid: () => null, getExecutionMode: () => 'local-parse' };
  }

  return {
    startProcess,
    startFetch,
    startParse,
  };
}

module.exports = {
  DEFAULT_PROCESS_TIMEOUT_MS,
  DEFAULT_CANCEL_GRACE_MS,
  MAX_PARSE_FILE_BYTES,
  createBackgroundProcessRunner,
};
