const { normalizeAgentMode, isPlanBlockedRisk } = require('./agent-mode');
const { defaultScopedSessionStore, evaluateToolExecution } = require('./execution-policy');
const { redactSecrets } = require('./secret-manager');

const READ_TOOLS = new Set([
  'list_dir', 'read_file', 'grep', 'glob',
  'git_status', 'git_diff',
  'submit_plan',
  'list_skills', 'use_skill', 'spawn_explore', 'spawn_explores',
  'recall',
  'code_index_status', 'code_index_search', 'verification_profiles',
  'verification_get', 'verification_result',
  'engineering_workflows', 'workflow_get', 'workflow_result',
  'engineering_repairs', 'repair_get', 'repair_result',
  'remote_ci_sources', 'remote_ci_get',
]);
const WRITE_TOOLS = new Set([
  'write_file', 'search_replace', 'git_commit', 'spawn_implement', 'run_skill',
  'remember', 'forget',
  'repair_start', 'repair_cancel',
]);

/**
 * Session-scoped allow_session memory shared across PermissionGate instances.
 * Keyed by sessionKey → Set of remembered risk strings.
 * Survives gate recreate on each chat:send so allow_session lasts for the session.
 * Use clearSessionAllows(sessionKey) to reset one session, or clearSessionAllows() for all.
 * @type {Map<string, Set<string>>}
 */
const globalSessionAllows = new Map();

function riskForTool(toolName) {
  const name = String(toolName || '');
  if (name === 'sampling/createMessage' || name === 'mcp_sampling') return 'mcp-sampling';
  if (name.startsWith('mcp_')) return 'mcp';
  if (READ_TOOLS.has(name)) return 'read';
  if (WRITE_TOOLS.has(name)) return 'write';
  if (name === 'web_fetch' || name === 'web_search') return 'network';
  if (name === 'delete_path') return 'delete';
  if (name === 'rename_path') return 'write';
  if (name === 'run_terminal') return 'terminal';
  if (name === 'verification_start') return 'terminal';
  if (name === 'workflow_start' || name === 'workflow_cancel') return 'terminal';
  if (name === 'repair_start' || name === 'repair_cancel') return 'write';
  return 'write';
}

function makeAbortedError() {
  const err = new Error('已停止');
  err.code = 'ABORTED';
  return err;
}

function rememberSessionRisk(sessionKey, risk, projectId) {
  if (!sessionKey || !risk) return;
  defaultScopedSessionStore.grant(projectId, sessionKey, risk);
  if (projectId) return;
  let set = globalSessionAllows.get(sessionKey);
  if (!set) {
    set = new Set();
    globalSessionAllows.set(sessionKey, set);
  }
  set.add(risk);
}

function isSessionRiskAllowed(sessionKey, risk, projectId) {
  if (!sessionKey) return false;
  if (projectId) {
    return defaultScopedSessionStore.isGranted(projectId, sessionKey, risk);
  }
  const set = globalSessionAllows.get(sessionKey);
  return !!(set && set.has(risk));
}

/**
 * Clear session allow_session memory.
 * @param {string} [sessionKey] - when omitted, clears all sessions
 */
function clearSessionAllows(sessionKey) {
  defaultScopedSessionStore.clear(sessionKey);
  if (sessionKey == null || sessionKey === '') {
    globalSessionAllows.clear();
    return;
  }
  globalSessionAllows.delete(sessionKey);
}

/**
 * Snapshot of remembered risks for a session (for tests/debug).
 * @param {string} sessionKey
 * @returns {Set<string>}
 */
function getSessionAllows(sessionKey) {
  const set = globalSessionAllows.get(sessionKey);
  return set ? new Set(set) : new Set();
}

function createPermissionGate({
  permissionMode = 'confirm-writes',
  terminalEnabled = false,
  terminalRequireConfirm = true,
  webEnabled = false,
  webRequireConfirm = true,
  webSearchEnabled = false,
  webSearchRequireConfirm = true,
  // Some capabilities (MCP sampling) are always interactive, including in
  // full-auto mode. The risk branch below also gives them server-scoped
  // allow_session memory without weakening ordinary tool policy.
  agentMode = 'agent',
  projectRoot,
  projectId,
  policyLevel,
  isElevated,
  requestHostExecution,
  onApprovalNeeded,
} = {}) {
  const gateAgentMode = normalizeAgentMode(agentMode);
  /** @type {Map<string, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
  const pending = new Map();

  function rememberSession(sessionKey, risk, pId) {
    rememberSessionRisk(sessionKey, risk, pId || projectId);
  }

  function isSessionAllowed(sessionKey, risk, pId) {
    return isSessionRiskAllowed(sessionKey, risk, pId || projectId);
  }

  function nextApprovalId() {
    return `appr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function resolveApproval(approvalId, decision) {
    const entry = pending.get(approvalId);
    if (!entry) return false;
    pending.delete(approvalId);
    if (decision === 'allow' || decision === 'allow_session') {
      entry.resolve({ decision });
    } else {
      entry.resolve({ decision: 'deny' });
    }
    return true;
  }

  function cancelPending(reason = '审批已取消') {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      const error = new Error(String(reason || '审批已取消').slice(0, 200));
      error.code = 'ABORTED';
      entry.reject(error);
    }
    return entries.length;
  }

  async function waitForApproval(payload, signal) {
    const approvalId = nextApprovalId();
    const waitPromise = new Promise((resolve, reject) => {
      pending.set(approvalId, { resolve, reject });
    });

    const onAbort = () => {
      const entry = pending.get(approvalId);
      if (!entry) return;
      pending.delete(approvalId);
      entry.reject(makeAbortedError());
    };

    if (signal) {
      if (signal.aborted) {
        pending.delete(approvalId);
        throw makeAbortedError();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      if (typeof onApprovalNeeded === 'function') {
        await onApprovalNeeded({
          approvalId,
          tool: payload.tool,
          risk: payload.risk,
          summary: typeof payload.summary === 'string' ? redactSecrets(payload.summary) : payload.summary,
          detail: typeof payload.detail === 'string' ? redactSecrets(payload.detail) : payload.detail,
          path: payload.path,
          scope: payload.scope,
          diff: payload.diff, // may be undefined
          source: payload.source,
          server: payload.server,
          context: payload.context,
        });
      }
      const result = await waitPromise;
      return result;
    } catch (err) {
      // Cleanup pending on any exit without resolveApproval (e.g. onApprovalNeeded throw, abort).
      const entry = pending.get(approvalId);
      if (entry) {
        pending.delete(approvalId);
      }
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  async function authorize({
    tool, args, risk, summary, detail, path, scope, sessionKey,
    projectId: callProjectId,
    projectRoot: callProjectRoot,
    policyLevel: callPolicyLevel,
    isElevated: callIsElevated,
    signal, diff, source, server, context,
    agentMode: callAgentMode,
  } = {}) {
    const effProjectRoot = callProjectRoot || projectRoot;
    let effProjectId = projectId || callProjectId;
    if (effProjectRoot) {
      try {
        const physicalRoot = require('./os-isolation').verifyPathSandbox(effProjectRoot, '.').canonicalRoot;
        effProjectId = JSON.stringify([effProjectId || '', process.platform === 'win32' ? physicalRoot.toLowerCase() : physicalRoot]);
      } catch (err) { return { allowed: false, code: err.code, reason: err.message }; }
    }
    const effPolicyLevel = callPolicyLevel || policyLevel;
    const effIsElevated = callIsElevated !== undefined ? callIsElevated : isElevated;

    const allowedWithDecision = (decision) => {
      const result = { allowed: true };
      if (decision) Object.defineProperty(result, 'decision', { value: decision, enumerable: false });
      return result;
    };
    const effectiveRisk = risk || riskForTool(tool);
    const mode = normalizeAgentMode(
      callAgentMode != null ? callAgentMode : gateAgentMode,
    );

    if (signal?.aborted) {
      throw makeAbortedError();
    }

    if (tool === 'run_terminal') {
      if (mode === 'plan' || permissionMode === 'read-only' || !terminalEnabled) return { allowed: false, reason: '当前模式不允许终端执行' };
      if (typeof requestHostExecution !== 'function' || !effProjectRoot || !sessionKey) return { allowed: false, code: 'OS_ISOLATION_UNAVAILABLE', requiresElevation: true, reason: 'OS 强隔离不可用；缺少单次宿主确认通道' };
      try {
        const hostExecutionGrant = await requestHostExecution({ projectRoot: effProjectRoot, sessionKey, command: args?.command, cwd: args?.cwd, signal, policyLevel: effPolicyLevel || 'strict-isolated', needsConfirmation: permissionMode !== 'full-auto' || terminalRequireConfirm !== false });
        if (!hostExecutionGrant) return { allowed: false, reason: '未获得终端执行确认' };
        const isolated = require('./windows-isolation').isIsolatedExecutionGrant(hostExecutionGrant);
        return { allowed: true, hostExecutionGrant, executionMode: isolated ? 'strict-isolated' : 'host-unconfined', isolated };
      } catch (err) { return { allowed: false, code: err.code, reason: err.message }; }
    }

    if (tool && effProjectRoot) {
      const evalResult = evaluateToolExecution(tool, args || { path }, {
        projectRoot: effProjectRoot,
        projectId: effProjectId,
        sessionKey,
        policyLevel: effPolicyLevel,
        isElevated: effIsElevated,
      });
      if (!evalResult.allowed) {
        return {
          allowed: false,
          requiresElevation: evalResult.requiresElevation,
          code: evalResult.code,
          reason: evalResult.reason,
        };
      }
    }

    // Plan mode second gate: never write/delete/terminal
    if (mode === 'plan' && isPlanBlockedRisk(effectiveRisk)) {
      return { allowed: false, reason: '当前为计划模式，仅允许只读与提交计划' };
    }

    // Terminal disabled always denies terminal tools
    if (effectiveRisk === 'terminal' && terminalEnabled === false) {
      return { allowed: false, reason: '终端未启用，不允许执行终端命令' };
    }

    // Remote mutations always require one explicit, single-use decision.
    if (effectiveRisk === 'remote-mutation') {
      if (mode === 'plan' || permissionMode === 'read-only') return { allowed: false, reason: '当前模式不允许远端操作' };
      const answer = await waitForApproval({ tool, risk: effectiveRisk, summary, detail, source }, signal);
      return answer.decision === 'allow' ? allowedWithDecision('allow') : { allowed: false, reason: '需要单次确认' };
    }

    // MCP sampling is an explicit, host-controlled capability. Never let
    // permissionMode=full-auto bypass this approval; allow_session is scoped
    // to the server by the caller's scope string.
    if (effectiveRisk === 'mcp-sampling') {
      const allowKey = scope ? `mcp-sampling:${scope}` : 'mcp-sampling';
      if (isSessionAllowed(sessionKey, allowKey, effProjectId)) return { allowed: true };
      const decision = await waitForApproval(
        { tool, risk: effectiveRisk, summary, detail, path, scope, diff, source, server, context },
        signal,
      );
      if (decision.decision === 'allow_session') {
        rememberSession(sessionKey, allowKey, effProjectId);
        return allowedWithDecision('allow_session');
      }
      if (decision.decision === 'allow') return allowedWithDecision('allow');
      return { allowed: false, reason: '用户拒绝' };
    }

    // Network access has its own switch and approval policy. In particular,
    // read-only protects disk writes but still requires approval for egress.
    if (effectiveRisk === 'network') {
      const isSearch = tool === 'web_search';
      if (isSearch && webSearchEnabled === false) {
        return { allowed: false, reason: '网页搜索未启用，请在设置中打开' };
      }
      if (!isSearch && webEnabled === false) {
        return { allowed: false, reason: '网页访问未启用，请在设置中打开' };
      }
      const requireConfirm = isSearch ? webSearchRequireConfirm : webRequireConfirm;
      if (permissionMode === 'full-auto' && requireConfirm === false) {
        return { allowed: true };
      }
      const allowKey = scope ? `network:${scope}` : (isSearch ? 'network:web_search' : 'network');
      if (isSessionAllowed(sessionKey, allowKey, effProjectId)) {
        return { allowed: true };
      }
      const decision = await waitForApproval(
        { tool, risk: effectiveRisk, summary, detail, path, scope, diff },
        signal,
      );
      if (decision.decision === 'allow_session') {
        rememberSession(sessionKey, allowKey, effProjectId);
        return allowedWithDecision('allow_session');
      }
      if (decision.decision === 'allow') return allowedWithDecision('allow');
      return { allowed: false, reason: '用户拒绝' };
    }

    if (permissionMode === 'read-only') {
      if (effectiveRisk === 'read') {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: '当前为只读模式，不允许写/删/终端操作',
      };
    }

    // A saved verification profile is executable authority. Full-auto may
    // not bypass its first or changed-fingerprint approval; the verification
    // manager owns the persistent project+profile grant.
    if (tool === 'verification_start') {
      const decision = await waitForApproval(
        { tool, risk: effectiveRisk, summary, detail, path, diff, source },
        signal,
      );
      if (decision.decision === 'allow_session') return allowedWithDecision('allow_session');
      if (decision.decision === 'allow') return allowedWithDecision('allow');
      return { allowed: false, reason: '用户拒绝' };
    }

    if (permissionMode === 'full-auto') {
      if (effectiveRisk === 'terminal' && terminalRequireConfirm === true) {
        // fall through to approval
      } else {
        return { allowed: true };
      }
    }

    // confirm-writes (default path) and full-auto terminal-with-confirm
    if (effectiveRisk === 'read') {
      return { allowed: true };
    }

    if (isSessionAllowed(sessionKey, effectiveRisk, effProjectId)) {
      return { allowed: true };
    }

    const decisionResult = await waitForApproval(
      { tool, risk: effectiveRisk, summary, detail, path, diff },
      signal,
    );

    if (decisionResult.decision === 'allow_session') {
      rememberSession(sessionKey, effectiveRisk, effProjectId);
      return allowedWithDecision('allow_session');
    }
    if (decisionResult.decision === 'allow') {
      return allowedWithDecision('allow');
    }
    return { allowed: false, reason: '用户拒绝' };
  }

  return {
    authorize,
    authorizeHostExecution: (request) => authorize({ ...request, tool: 'run_terminal', args: { command: request.command, cwd: request.cwd } }),
    resolveApproval,
    cancelPending,
    rememberSession,
    riskForTool,
  };
}

module.exports = {
  riskForTool,
  createPermissionGate,
  clearSessionAllows,
  getSessionAllows,
};
