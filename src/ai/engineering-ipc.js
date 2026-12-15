'use strict';

const { createProjectIndex, canonicalProjectPath, projectKey } = require('./project-index');
const { createVerificationManager } = require('./verification-manager');
const { createWorkflowManager, validWorkflowRunRef } = require('./workflow-manager');
const { createRepairManager } = require('./repair-manager');
const { isRepairRef } = require('./repair-state');
const { createRemoteCiManager } = require('./remote-ci-manager');
const { createPrReviewManager } = require('./pr-review-manager');
const { createPrReviewStore } = require('./pr-review-store');
const ReviewState = require('./pr-review-state');
const { createPrAuditManager } = require('./pr-audit-manager');
const AuditState = require('./pr-audit-state');
const { createPrAuditRepairManager } = require('./pr-audit-repair-manager');
const { PrAuditRecheckManager } = require('./pr-audit-recheck-manager');
const { PrAuditRecheckRepairManager } = require('./pr-audit-recheck-repair-manager');
const { PrAuditTracking } = require('./pr-audit-tracking');
const { createRemoteCiStore } = require('./remote-ci-store');
const { createGithubCli } = require('./github-cli');
const { createCiWatchManager } = require('./ci-watch-manager');
const { createCiWatchStore } = require('./ci-watch-store');
const { validWatchRef, error: ciWatchError } = require('./ci-watch-state');
const { isResolvedModelBinding } = require('./model-profiles');

function error(code, message) {
  return { ok: false, code, error: String(message || code).slice(0, 500) };
}

function ownerId(event) {
  const value = Number(event?.sender?.id);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function validBindingId(value) { return /^pb_[a-f0-9]{32}$/.test(String(value || '')); }
function validJobRef(value) { return /^vfy_job_[a-f0-9]{24}$/.test(String(value || '')); }
function validProfileId(value) { return /^vfy_[a-f0-9]{8,64}$/.test(String(value || '')); }

function profilePayload(payload = {}) {
  const profile = payload.profile && typeof payload.profile === 'object' && !Array.isArray(payload.profile)
    ? payload.profile
    : {};
  return {
    id: String(profile.id || ''),
    name: String(profile.name || ''),
    kind: String(profile.kind || ''),
    command: String(profile.command || ''),
    cwd: String(profile.cwd || '.'),
    timeoutMs: profile.timeoutMs,
    enabled: profile.enabled !== false,
  };
}

function createEngineeringIpcHandlers(options = {}) {
  const localBindings = options.bindings || new Map();
  const indexes = new Map();
  const approvalGates = new Map();
  const ownerProjects = new Map();
  const projectOwners = new Map();
  const workflowGates = new Map();
  let verification = null;
  let workflows = null;
  let repairs = null;
  let remoteCi = null;
  let prReviews = null;
  let prAudits = null;
  let prAuditRepairs = null;
  let prAuditRechecks = null;
  let prAuditRecheckRepairs = null;
  const recheckRepairProtected = new Set();
  const auditRepairScanned = new Set();
  const auditRepairProtected = new Set();
  const reviewProtected = new Set();
  let ciWatches = null;
  const remoteProtected = new Set();
  const remoteOwners = new Map();

  function getCiWatches() {
    if (!ciWatches) {
      const store = options.ciWatchStore || (options.userDataPath && options.safeStorage
        ? createCiWatchStore({ userDataPath: options.userDataPath, safeStorage: options.safeStorage })
        : null);
      ciWatches = options.ciWatchManager || createCiWatchManager({
        githubCli: options.githubCli,
        store,
        onEvent: (event) => options.onCiWatchEvent?.(event, [...(projectOwners.get(event.projectKey) || [])]),
      });
    }
    return ciWatches;
  }

  function ciWatchRequest(event, payload, fields, fn) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['projectBindingId', ...fields].includes(key))) return Promise.resolve(ciWatchError('CI_WATCH_INVALID'));
    const binding = getBinding(event, payload);
    if (!binding || event.sender?.isDestroyed?.()) return Promise.resolve(ciWatchError('CI_WATCH_PROJECT_BINDING_INVALID'));
    if (fields.includes('watchRef') && !validWatchRef(payload.watchRef)) return Promise.resolve(ciWatchError('CI_WATCH_INVALID'));
    return Promise.resolve().then(() => {
      if (event.sender?.isDestroyed?.() || getBinding(event, payload)?.projectPath !== binding.projectPath) return ciWatchError('CI_WATCH_PROJECT_BINDING_INVALID');
      return fn(getCiWatches(), binding.projectPath);
    });
  }

  function getRemoteCi() {
    if (!remoteCi) remoteCi = options.remoteCiManager || createRemoteCiManager({
      githubCli: options.githubCli || createGithubCli(),
      worktreeManager: options.worktreeManager,
      mutationLock: options.withMutation,
      onRerunEvent: (event) => getCiWatches().noteRerun(event),
      store: createRemoteCiStore({ userDataPath: options.userDataPath, safeStorage: options.safeStorage,
        // Until a project has been scanned, conservatively retain its sources.
        isProtected: (ref, item) => !remoteProtected.has(item.projectKey) || remoteProtected.has(ref),
      }),
    });
    return remoteCi;
  }

  function getPrReviews() {
    if (!prReviews) prReviews = options.prReviewManager || createPrReviewManager({
      githubCli: options.githubCli || createGithubCli(), worktreeManager: options.worktreeManager,
      mutationLock: options.withMutation,
      store: createPrReviewStore({ userDataPath: options.userDataPath, safeStorage: options.safeStorage,
        isProtected: (ref, item) => !reviewProtected.has(item.projectKey) || reviewProtected.has(ref),
      }),
    });
    return prReviews;
  }

  function getPrAudits() {
    if (!prAudits) prAudits = options.prAuditManager || createPrAuditManager({
      githubCli: options.githubCli, userDataPath: options.userDataPath, safeStorage: options.safeStorage,
      getSettings: options.getSettings, acceptBoundModel: options.acceptBoundModel, mutationLock: options.withMutation,
      isProtected: (ref) => !prAuditRepairs || prAuditRepairs.protectsReport(ref) || !prAuditRechecks || prAuditRechecks.protectsReport(ref)
        || !prAuditRecheckRepairs || prAuditRecheckRepairs.protectsReport(ref),
      onEvent: (event) => options.onPrAuditEvent?.(event, [...(projectOwners.get(event.projectKey) || [])]),
    });
    return prAudits;
  }

  function getPrAuditRepairs() {
    if (!prAuditRepairs) prAuditRepairs = options.prAuditRepairManager || createPrAuditRepairManager({
      auditManager: getPrAudits(), githubCli: options.githubCli, worktreeManager: options.worktreeManager,
      userDataPath: options.userDataPath, safeStorage: options.safeStorage, mutationLock: options.withMutation,
      isProtected: (ref, row) => !auditRepairScanned.has(row.projectKey) || auditRepairProtected.has(ref)
        || repairs?.store.referencesUnknown?.()
        || !prAuditRechecks || prAuditRechecks.protectsSource(ref)
        || !prAuditRecheckRepairs || prAuditRecheckRepairs.protectsSource(ref)
        || !!repairs?.store.list(row.projectKey).some((r) => r.source.kind === 'pr_audit' && r.source.auditRepairRef === ref),
    });
    return prAuditRepairs;
  }

  async function refreshAuditRepairProtection(root) {
    getPrAuditRechecks(); // Restore retained recheck references before any source/report pruning.
    const followups = getPrAuditRecheckRepairs();
    const manager = getPrAuditRepairs(); const key = projectKey(root);
    getRepairs(); // Load retained repair history before any report/source can be evicted.
    let listed;
    try { listed = await options.worktreeManager?.list?.({ projectPath: root }); } catch {}
    if (!listed?.ok) { auditRepairScanned.delete(key); return; }
    for (const row of manager.store.list(key)) auditRepairProtected.delete(row.auditRepairRef);
    for (const row of listed.results || []) if (row.auditRepairRef && !['pr_updated', 'pr_created', 'discarded_cleanup_pending', 'applied_cleanup_pending'].includes(row.state)) auditRepairProtected.add(row.auditRepairRef);
    for (const row of followups.store.list(key)) recheckRepairProtected.delete(row.recheckRepairRef);
    for (const row of listed.results || []) if (row.recheckRepairRef && !['pr_updated', 'pr_created', 'discarded_cleanup_pending', 'applied_cleanup_pending'].includes(row.state)) recheckRepairProtected.add(row.recheckRepairRef);
    auditRepairScanned.add(key);
  }

  function getPrAuditRechecks() {
    if (!prAuditRechecks) prAuditRechecks = options.prAuditRecheckManager || new PrAuditRecheckManager({
      auditManager: getPrAudits(), auditRepairManager: getPrAuditRepairs(), githubCli: options.githubCli,
      worktreeManager: options.worktreeManager, userDataPath: options.userDataPath, safeStorage: options.safeStorage,
      getRecheckRepairs: getPrAuditRecheckRepairs,
      isProtected: (ref) => !prAuditRecheckRepairs || prAuditRecheckRepairs.protectsRecheck(ref),
      onEvent: (event) => options.onPrAuditRecheckEvent?.(event, [...(projectOwners.get(event.projectKey) || [])]),
    });
    return prAuditRechecks;
  }

  function getPrAuditRecheckRepairs() {
    if (!prAuditRecheckRepairs) prAuditRecheckRepairs = options.prAuditRecheckRepairManager || new PrAuditRecheckRepairManager({
      auditManager: getPrAudits(), getRechecks: getPrAuditRechecks, githubCli: options.githubCli,
      worktreeManager: options.worktreeManager, userDataPath: options.userDataPath, safeStorage: options.safeStorage,
      mutationLock: options.withMutation,
      isProtected: (ref, row) => !auditRepairScanned.has(row.projectKey) || recheckRepairProtected.has(ref)
        || repairs?.store.referencesUnknown?.()
        || !prAuditRechecks || prAuditRechecks.protectsRecheckRepair(ref)
        || !!repairs?.store.list(row.projectKey).some((r) => r.source.kind === 'pr_audit_recheck' && r.source.recheckRepairRef === ref),
    });
    return prAuditRecheckRepairs;
  }

  async function auditRequest(event, payload, fields, fn, mutation = false) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['projectBindingId', ...fields].includes(key))) return AuditState.error(AuditState.fail());
    const binding = getBinding(event, payload);
    if (!binding || event.sender?.isDestroyed?.()) return AuditState.error(AuditState.fail('BINDING'));
    const owner = ownerId(event); const abort = new AbortController();
    abort.projectKey = projectKey(binding.projectPath);
    const active = remoteOwners.get(owner) || new Set(); active.add(abort); remoteOwners.set(owner, active);
    let authorization; let retained = false; let released = false;
    const release = () => {
      if (released) return;
      released = true; active.delete(abort); if (!active.size) remoteOwners.delete(owner);
      if (authorization) unregisterGate(owner, authorization.gate);
    };
    // The main-process model acceptor owns the same controller for the entire task,
    // including snapshot capture and cleanup, not only the physical model request.
    const context = { signal: abort.signal, abortController: abort, projectBindingId: payload.projectBindingId, ownerId: owner, sender: event.sender, binding,
      ...(isResolvedModelBinding(binding.modelBinding) ? { modelBinding: binding.modelBinding } : {}),
      retainUntilFinished: () => { retained = true; }, release,
      isCurrent: () => !abort.signal.aborted && !event.sender?.isDestroyed?.() && getBinding(event, payload)?.projectPath === binding.projectPath };
    try {
      if (mutation) { authorization = permissionContext(event, payload, options.getSettings?.() || {}); Object.assign(context, authorization.options); }
      if (!context.isCurrent()) throw AuditState.fail('BINDING');
      const result = await fn(getPrAudits(), binding, context);
      if (!context.isCurrent()) throw AuditState.fail('BINDING');
      return result;
    } catch (cause) { return AuditState.error(cause); }
    finally { if (!retained) release(); }
  }

  function getPrAuditTracking() {
    return new PrAuditTracking({ audits: getPrAudits(), auditRepairs: getPrAuditRepairs(),
      followups: getPrAuditRecheckRepairs(), rechecks: getPrAuditRechecks(), repairs: getRepairs(), worktree: options.worktreeManager });
  }

  async function reviewRequest(event, payload, fields, fn, mutation = false) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['projectBindingId', ...fields].includes(key))) return ReviewState.error(ReviewState.fail());
    const binding = getBinding(event, payload);
    if (!binding || event.sender?.isDestroyed?.()) return ReviewState.error(ReviewState.fail('PR_REVIEW_PROJECT_BINDING_INVALID'));
    const owner = ownerId(event); const abort = new AbortController();
    abort.projectKey = projectKey(binding.projectPath);
    const active = remoteOwners.get(owner) || new Set(); active.add(abort); remoteOwners.set(owner, active);
    const authorization = mutation ? permissionContext(event, payload, options.getSettings?.() || {}) : null;
    let retained = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active.delete(abort); if (!active.size) remoteOwners.delete(owner);
      if (authorization) unregisterGate(owner, authorization.gate);
    };
    const context = { ...authorization?.options, signal: abort.signal, abortController: abort,
      projectBindingId: payload.projectBindingId, ownerId: owner, sender: event.sender, binding,
      ...(binding.modelBinding !== undefined ? { modelBinding: binding.modelBinding } : {}),
      retainUntilFinished: () => { retained = true; }, release,
      isCurrent: () => !abort.signal.aborted && !event.sender?.isDestroyed?.() && getBinding(event, payload)?.projectPath === binding.projectPath };
    try {
      await Promise.resolve();
      if (!context.isCurrent()) throw ReviewState.fail('PR_REVIEW_PROJECT_BINDING_INVALID');
      const result = await fn(getPrReviews(), binding, context);
      if (!context.isCurrent() && result?.ok) throw ReviewState.fail('PR_REVIEW_PROJECT_BINDING_INVALID');
      return result;
    } catch (cause) { return ReviewState.error(cause); }
    finally { if (!retained) release(); }
  }

  async function remoteRequest(event, payload, fields, fn, mutation = false) {
    if (!payload || typeof payload !== 'object' || Object.keys(payload).some((key) => !['projectBindingId', ...fields].includes(key))) return error('REMOTE_CI_INVALID', '远程 CI 参数无效');
    return withBinding(event, payload, async (binding) => {
      const manager = getRemoteCi();
      if (!mutation) return fn(manager, binding, {});
      const context = permissionContext(event, payload, options.getSettings?.() || {});
      const abort = new AbortController();
      abort.projectKey = projectKey(binding.projectPath);
      const owner = ownerId(event);
      const active = remoteOwners.get(owner) || new Set();
      active.add(abort); remoteOwners.set(owner, active);
      try {
        return await fn(manager, binding, { ...context.options, signal: abort.signal,
          isCurrent: () => !abort.signal.aborted && !event.sender?.isDestroyed?.() && getBinding(event, payload)?.projectPath === binding.projectPath,
        });
      } finally { active.delete(abort); if (!active.size) remoteOwners.delete(owner); unregisterGate(context.owner, context.gate); }
    });
  }

  const resolve = typeof options.resolveBinding === 'function'
    ? options.resolveBinding
    : (event, payload) => {
      const owner = ownerId(event);
      return owner == null ? null : localBindings.get(owner)?.get(String(payload?.projectBindingId || '')) || null;
    };

  function rememberOwner(owner, projectPath) {
    if (owner == null) return;
    const key = projectKey(projectPath);
    let projects = ownerProjects.get(owner);
    if (!projects) { projects = new Set(); ownerProjects.set(owner, projects); }
    projects.add(key);
    let owners = projectOwners.get(key);
    if (!owners) { owners = new Set(); projectOwners.set(key, owners); }
    owners.add(owner);
  }

  function forgetOwner(owner) {
    const projects = ownerProjects.get(owner);
    ownerProjects.delete(owner);
    for (const key of projects || []) {
      const owners = projectOwners.get(key);
      owners?.delete(owner);
      if (owners?.size) continue;
      projectOwners.delete(key);
      for (const [root, index] of indexes) {
        if (projectKey(root) !== key) continue;
        index.close();
        indexes.delete(root);
      }
    }
  }

  function forgetOwnerProject(owner, projectPath) {
    if (owner == null || !projectPath) return;
    forgetOwnerKey(owner, projectKey(projectPath));
  }

  function forgetOwnerKey(owner, key) {
    for (const abort of remoteOwners.get(owner) || []) if (abort.projectKey === key) abort.abort();
    prAudits?.forgetDrafts(owner, key);
    const projects = ownerProjects.get(owner);
    projects?.delete(key);
    if (projects?.size) {
      ownerProjects.set(owner, projects);
    } else {
      ownerProjects.delete(owner);
    }
    const owners = projectOwners.get(key);
    owners?.delete(owner);
    if (owners?.size) return;
    projectOwners.delete(key);
    for (const [root, index] of indexes) {
      if (projectKey(root) !== key) continue;
      index.close();
      indexes.delete(root);
    }
  }

  function getBinding(event, payload) {
    if (!validBindingId(payload?.projectBindingId)) return null;
    const binding = resolve(event, payload);
    if (!binding?.projectPath) return null;
    const projectPath = canonicalProjectPath(binding.projectPath);
    if (!projectPath) return null;
    rememberOwner(ownerId(event), projectPath);
    return { ...binding, projectPath };
  }

  function getIndex(binding) {
    const root = canonicalProjectPath(binding.projectPath);
    let index = indexes.get(root);
    if (!index) {
      index = createProjectIndex({
        projectPath: root,
        enabled: options.isIndexEnabled ? options.isIndexEnabled() : true,
        storePath: options.indexStorePathFor ? options.indexStorePathFor(root) : '',
        safeStorage: options.safeStorage,
      });
      indexes.set(root, index);
    }
    if (options.isIndexEnabled) index.enabled = options.isIndexEnabled() !== false;
    return index;
  }

  function refreshIndexSwitch(index) {
    if (options.isIndexEnabled) index.enabled = options.isIndexEnabled() !== false;
    return index;
  }

  function getVerification() {
    if (!verification) {
      verification = createVerificationManager({
        userDataPath: options.userDataPath,
        safeStorage: options.safeStorage,
        runTerminal: options.runTerminal,
        onJobEvent: (event) => {
          const owners = [...(projectOwners.get(event.projectKey) || [])];
          if (typeof options.onEvent === 'function') options.onEvent({ ...event }, owners);
        },
      });
    }
    return verification;
  }

  function syncProfiles(projectPath) {
    const manager = getVerification();
    const profiles = typeof options.getProfiles === 'function' ? options.getProfiles(projectPath) : [];
    manager.replaceProfiles(projectPath, Array.isArray(profiles) ? profiles : []);
    return manager;
  }

  function getWorkflows() {
    if (!workflows) {
      workflows = createWorkflowManager({
        userDataPath: options.userDataPath,
        safeStorage: options.safeStorage,
        verificationManager: getVerification(),
        getProfiles: (projectPath) => syncProfiles(projectPath).listProfiles(projectPath, { includeDisabled: true, includeCommand: true }),
        startVerification: (args) => getVerification().start(args),
        getVerification: (ref, root) => getVerification().get(ref, root),
        cancelVerification: (ref, root) => getVerification().cancel(ref, root),
        workspaceFingerprint: options.workspaceFingerprint,
        onEvent: (event) => {
          if (event?.workflowRunRef && ['finished', 'interrupted'].includes(event.reason)) {
            const held = workflowGates.get(event.workflowRunRef);
            if (held) {
              unregisterGate(held.owner, held.gate);
              workflowGates.delete(event.workflowRunRef);
            }
          }
          const owners = [...(projectOwners.get(event.projectKey) || [])];
          if (typeof options.onEvent === 'function') options.onEvent({ ...event }, owners);
        },
      });
    }
    return workflows;
  }

  function getRepairs() {
    if (!repairs) {
      repairs = createRepairManager({
        userDataPath: options.userDataPath,
        safeStorage: options.safeStorage,
        verificationManager: getVerification(),
        workflowManager: getWorkflows(),
        worktreeManager: options.worktreeManager,
        remoteCiManager: getRemoteCi(),
        prReviewManager: getPrReviews(),
        prAuditRepairManager: getPrAuditRepairs(),
        prAuditRecheckRepairManager: getPrAuditRecheckRepairs(),
        subagentRuntime: options.subagentRuntime,
        runLoop: options.runLoop,
        acceptBoundModel: options.acceptBoundModel,
        getProfiles: (projectPath) => syncProfiles(projectPath).listProfiles(projectPath, { includeDisabled: true, includeCommand: true }),
        getSettings: options.getSettings,
        workspaceFingerprint: options.workspaceFingerprint,
        onEvent: (event) => {
          const owners = [...(projectOwners.get(event.projectKey) || [])];
          if (typeof options.onEvent === 'function') options.onEvent({ ...event }, owners);
        },
      });
    }
    return repairs;
  }

  function workflowPayload(payload = {}) {
    const raw = payload.workflow && typeof payload.workflow === 'object' && !Array.isArray(payload.workflow) ? payload.workflow : payload;
    return {
      workflowId: String(raw.workflowId || raw.id || ''),
      name: String(raw.name || ''),
      enabled: raw.enabled !== false,
      failFast: raw.failFast !== false,
      maxParallel: raw.maxParallel,
      timeoutMs: raw.timeoutMs,
      nodes: Array.isArray(raw.nodes) ? raw.nodes.map((node) => ({
        nodeId: String(node?.nodeId || ''),
        profileId: String(node?.profileId || ''),
        dependsOn: Array.isArray(node?.dependsOn) ? node.dependsOn : [],
        continueOnFailure: node?.continueOnFailure === true,
      })) : raw.nodes,
    };
  }

  function persistProfiles(projectPath, manager) {
    const profiles = manager.listProfiles(projectPath, { includeDisabled: true, includeCommand: true });
    if (typeof options.setProfiles === 'function') options.setProfiles(projectPath, profiles);
    return profiles;
  }

  function withBinding(event, payload, fn) {
    const binding = getBinding(event, payload);
    if (!binding) return Promise.resolve(error('ENGINEERING_PROJECT_BINDING_INVALID', '项目绑定已失效'));
    return Promise.resolve().then(() => fn(binding));
  }

  function registerGate(owner, gate) {
    if (owner == null || !gate) return;
    let gates = approvalGates.get(owner);
    if (!gates) { gates = new Set(); approvalGates.set(owner, gates); }
    gates.add(gate);
  }

  function unregisterGate(owner, gate) {
    const gates = approvalGates.get(owner);
    gates?.delete(gate);
    if (gates?.size === 0) approvalGates.delete(owner);
  }

  function permissionContext(event, payload, settings) {
    const gate = options.createPermissionGate ? options.createPermissionGate(event, settings) : null;
    const owner = ownerId(event);
    registerGate(owner, gate);
    return {
      gate,
      owner,
      options: {
        settings,
        permissionGate: gate,
        sessionKey: String(payload.sessionId || ''),
        requireApproval: options.requireApproval,
      },
    };
  }

  return {
    prAuditTrackingList: (event, payload) => auditRequest(event, payload, ['prNumber'], (_m, b, c) => getPrAuditTracking().list(b.projectPath, payload.prNumber, c)),
    prAuditTrackingGet: (event, payload) => auditRequest(event, payload, ['auditRef'], (_m, b, c) => getPrAuditTracking().get(b.projectPath, payload.auditRef, c)),
    prAuditRecheckStart: (event, payload) => auditRequest(event, payload, ['resultId'], (_m, b, c) => {
      const rechecks = getPrAuditRechecks();
      c.beforeSnapshot = () => refreshAuditRepairProtection(b.projectPath);
      return rechecks.start(b.projectPath, payload.resultId, c).then(async (result) => {
        if (!result.ok) await refreshAuditRepairProtection(b.projectPath);
        return result;
      });
    }),
    prAuditRecheckList: (event, payload) => auditRequest(event, payload, ['prNumber'], (_m, b, c) => getPrAuditRechecks().list(b.projectPath, payload.prNumber, c)),
    prAuditRecheckGet: (event, payload) => auditRequest(event, payload, ['recheckRef'], (_m, b, c) => getPrAuditRechecks().get(b.projectPath, payload.recheckRef, c)),
    prAuditRecheckCancel: (event, payload) => auditRequest(event, payload, ['recheckRef'], (_m, b) => getPrAuditRechecks().cancel(b.projectPath, payload.recheckRef)),
    prAuditRecheckContext: (event, payload) => auditRequest(event, payload, ['recheckRef', 'evidenceId'], (_m, b, c) => getPrAuditRechecks().context(b.projectPath, payload.recheckRef, payload.evidenceId, c)),
    prAuditRecheckRepairSnapshot: (event, payload) => auditRequest(event, payload, ['recheckRef', 'repairRevision', 'findingIds'], async (_m, b, c) => {
      await refreshAuditRepairProtection(b.projectPath);
      return getPrAuditRecheckRepairs().snapshot(b.projectPath, { recheckRef: payload.recheckRef, repairRevision: payload.repairRevision, findingIds: payload.findingIds }, c);
    }),
    prAuditRecheckRepairSource: (event, payload) => auditRequest(event, payload, ['recheckRepairRef'], (_m, b, c) => getPrAuditRecheckRepairs().source(b.projectPath, payload.recheckRepairRef, c)),
    prAuditRecheckUpdatePr: (event, payload) => auditRequest(event, payload, ['resultId', 'subject'], (_m, b, c) => getPrAuditRecheckRepairs().updatePr(b.projectPath, payload.resultId, payload.subject, c), true),
    prAuditStart: (event, payload) => auditRequest(event, payload, ['prNumber', 'note'], (m, b, c) => {
      getPrAuditRechecks(); // Preserve synchronous restoration even on a rejected model preflight.
      c.beforeSnapshot = () => refreshAuditRepairProtection(b.projectPath);
      return m.start(b.projectPath, payload.prNumber, payload.note, c).then(async (result) => {
        if (!result.ok) await refreshAuditRepairProtection(b.projectPath);
        return result;
      });
    }),
    prAuditList: (event, payload) => auditRequest(event, payload, ['prNumber'], (m, b) => m.list(b.projectPath, payload.prNumber)),
    prAuditGet: (event, payload) => auditRequest(event, payload, ['auditRef'], (m, b) => m.get(b.projectPath, payload.auditRef)),
    prAuditCancel: (event, payload) => auditRequest(event, payload, ['auditRef'], (m, b) => m.cancel(b.projectPath, payload.auditRef)),
    prAuditContext: (event, payload) => auditRequest(event, payload, ['auditRef', 'findingId'], (m, b, c) => m.context(b.projectPath, payload.auditRef, payload.findingId, c)),
    prAuditPrepare: (event, payload) => auditRequest(event, payload, ['auditRef', 'revision', 'summary', 'selections'], (m, b, c) => m.prepare(b.projectPath, payload, c)),
    prAuditPublish: (event, payload) => auditRequest(event, payload, ['draftRef'], (m, b, c) => m.publish(b.projectPath, payload.draftRef, c), true),
    prAuditReconcile: (event, payload) => auditRequest(event, payload, ['auditRef'], (m, b, c) => m.reconcile(b.projectPath, payload.auditRef, c)),
    prAuditRepairSnapshot: (event, payload) => auditRequest(event, payload, ['auditRef', 'repairRevision', 'findingIds'], async (_m, b, c) => {
      await refreshAuditRepairProtection(b.projectPath);
      return getPrAuditRepairs().snapshot(b.projectPath, { auditRef: payload.auditRef, repairRevision: payload.repairRevision, findingIds: payload.findingIds }, c);
    }),
    prAuditRepairSource: (event, payload) => auditRequest(event, payload, ['auditRepairRef'], (_m, b, c) => getPrAuditRepairs().source(b.projectPath, payload.auditRepairRef, c)),
    prAuditUpdatePr: (event, payload) => auditRequest(event, payload, ['resultId', 'subject'], (_m, b, c) => getPrAuditRepairs().updatePr(b.projectPath, payload.resultId, payload.subject, c), true),
    ciWatchStart: (event, payload) => ciWatchRequest(event, payload, ['prNumber', 'durationMinutes'], (m, root) => m.start(root, payload.prNumber, payload.durationMinutes)),
    ciWatchList: (event, payload) => ciWatchRequest(event, payload, [], (m, root) => m.list(root)),
    ciWatchGet: (event, payload) => ciWatchRequest(event, payload, ['watchRef'], (m, root) => m.get(root, payload.watchRef)),
    ciWatchStop: (event, payload) => ciWatchRequest(event, payload, ['watchRef'], (m, root) => m.stop(root, payload.watchRef)),
    ciWatchAck: (event, payload) => ciWatchRequest(event, payload, ['watchRef'], (m, root) => m.ack(root, payload.watchRef)),
    ciWatchOwnerIds: (key) => [...(projectOwners.get(key) || [])],
    ciWatchNavigation: (owner, key, ref) => projectOwners.get(key)?.has(owner) ? ciWatches?.navigation(key, ref) || null : null,
    suspendCiWatches: () => ciWatches?.suspend(),
    resumeCiWatches: () => ciWatches?.resume(),
    prReviewThreads: (event, payload) => reviewRequest(event, payload, ['prNumber'], (m, b, c) => m.threads(b.projectPath, payload.prNumber, c)),
    prReviewGet: (event, payload) => reviewRequest(event, payload, ['threadRef'], (m, b, c) => m.get(b.projectPath, payload.threadRef, c)),
    prReviewSource: (event, payload) => reviewRequest(event, payload, ['reviewRef'], (m, b, c) => m.source(b.projectPath, payload.reviewRef, c)),
    prReviewSnapshot: (event, payload) => reviewRequest(event, payload, ['threadRef', 'revision'], async (m, b, c) => {
      const key = projectKey(b.projectPath);
      const results = await options.worktreeManager?.list?.({ projectPath: b.projectPath });
      if (results?.ok) {
        for (const row of m.store.list(key)) reviewProtected.delete(row.reviewRef);
        for (const row of getRepairs().store.list(key)) if (row.source?.kind === 'pr_review') reviewProtected.add(row.source.reviewRef);
        for (const row of results.results || []) if (row.reviewRef && !['pr_updated', 'pr_created', 'discarded_cleanup_pending', 'applied_cleanup_pending'].includes(row.state)) reviewProtected.add(row.reviewRef);
        reviewProtected.add(key);
      } else reviewProtected.delete(key);
      return m.snapshot(b.projectPath, payload.threadRef, payload.revision, c);
    }),
    prReviewReply: (event, payload) => reviewRequest(event, payload, ['threadRef', 'revision', 'body'], (m, b, c) => m.reply(b.projectPath, payload, c), true),
    prReviewResolve: (event, payload) => reviewRequest(event, payload, ['threadRef', 'revision'], (m, b, c) => m.resolve(b.projectPath, payload, c), true),
    prReviewUpdatePr: (event, payload) => reviewRequest(event, payload, ['resultId', 'subject'], (m, b, c) => m.updatePr(b.projectPath, payload.resultId, payload.subject, c), true),
    remoteCiFailures: (event, payload) => remoteRequest(event, payload, ['prNumber'], (m, b) => m.failures(b.projectPath, payload.prNumber)),
    remoteCiSnapshot: (event, payload) => remoteRequest(event, payload, ['prNumber', 'checkRunId'], async (m, b) => {
      const key = projectKey(b.projectPath);
      const results = await options.worktreeManager?.list?.({ projectPath: b.projectPath });
      if (results?.ok) {
        for (const row of m.store?.list(key) || []) remoteProtected.delete(row.remoteCiRef);
        for (const row of getRepairs().store.list(key)) if (row.source?.kind === 'remote_ci') remoteProtected.add(row.source.remoteCiRef);
        for (const row of results.results || []) if (row.remoteCiRef && !['pr_updated', 'pr_created', 'discarded_cleanup_pending', 'applied_cleanup_pending'].includes(row.state)) remoteProtected.add(row.remoteCiRef);
        remoteProtected.add(key);
      }
      return m.snapshot(b.projectPath, payload.prNumber, payload.checkRunId);
    }),
    remoteCiList: (event, payload) => remoteRequest(event, payload, ['limit'], (m, b) => m.list(b.projectPath, payload.limit)),
    remoteCiGet: (event, payload) => remoteRequest(event, payload, ['remoteCiRef'], (m, b) => m.get(b.projectPath, payload.remoteCiRef)),
    remoteCiRerun: (event, payload) => remoteRequest(event, payload, ['remoteCiRef'], (m, b, c) => m.rerun(b.projectPath, payload.remoteCiRef, c), true),
    remoteCiUpdatePr: (event, payload) => remoteRequest(event, payload, ['resultId', 'subject'], (m, b, c) => m.updatePr(b.projectPath, payload.resultId, payload.subject, c), true),
    remoteCiListForAgent: (root, limit) => getRemoteCi().list(root, limit),
    remoteCiGetForAgent: (root, ref) => getRemoteCi().get(root, ref),
    // Agent bridge. The project path has already been validated by main and
    // these methods are intentionally absent from preload.
    indexStatus: (projectPath) => {
      const index = refreshIndexSwitch(getIndex({ projectPath }));
      return index.enabled ? index.status() : error('INDEX_DISABLED', '代码索引未启用');
    },
    indexSearch: async (projectPath, payload) => {
      const index = refreshIndexSwitch(getIndex({ projectPath }));
      if (!index.enabled) return error('INDEX_DISABLED', '代码索引未启用');
      if (index.state === 'idle') await index.ensure();
      return index.search(payload);
    },
    verificationProfiles: (projectPath) => ({ ok: true, profiles: syncProfiles(projectPath).listProfiles(projectPath) }),
    verificationStart: (projectPath, profileId, context = {}) => {
      rememberOwner(Number.isInteger(context.ownerId) ? context.ownerId : null, projectPath);
      return syncProfiles(projectPath).start({
        projectPath,
        profileId,
        settings: context.settings,
        permissionGate: context.gate,
        sessionKey: context.sessionKey,
        signal: context.signal,
      });
    },
    verificationGet: (projectPath, jobRef) => syncProfiles(projectPath).get(jobRef, projectPath)
      || error('VERIFICATION_JOB_NOT_FOUND', '作业不存在'),
    verificationResult: (projectPath, jobRef) => syncProfiles(projectPath).result(jobRef, projectPath),
    engineeringWorkflows: (projectPath) => getWorkflows().listWorkflows(projectPath),
    workflowList: (projectPath) => getWorkflows().listWorkflows(projectPath),
    workflowGetDefinition: (projectPath, workflowId) => getWorkflows().getWorkflow(projectPath, workflowId),
    workflowStartAgent: async (projectPath, workflowId, context = {}) => {
      const owner = Number.isInteger(context.ownerId) ? context.ownerId : null;
      rememberOwner(owner, projectPath);
      if (context.gate) registerGate(owner, context.gate);
      const result = await getWorkflows().run(projectPath, workflowId, { ...context, permissionGate: context.permissionGate || context.gate });
      if (result?.ok && result.workflowRunRef && context.gate) workflowGates.set(result.workflowRunRef, { owner, gate: context.gate });
      else unregisterGate(owner, context.gate);
      return result;
    },
    workflowGetRun: (projectPath, workflowRunRef) => getWorkflows().getRun(projectPath, workflowRunRef),
    workflowResultForAgent: (projectPath, workflowRunRef) => getWorkflows().result(projectPath, workflowRunRef),
    workflowCancelForAgent: (projectPath, workflowRunRef, context = {}) => getWorkflows().cancelForAgent(projectPath, workflowRunRef, context.agentRunId),
    workflowStart: async (projectPath, workflowId, context = {}) => {
      const owner = Number.isInteger(context.ownerId) ? context.ownerId : null;
      rememberOwner(owner, projectPath);
      if (context.gate) registerGate(owner, context.gate);
      const result = await getWorkflows().run(projectPath, workflowId, { ...context, permissionGate: context.permissionGate || context.gate });
      if (result?.ok && result.workflowRunRef && context.gate) workflowGates.set(result.workflowRunRef, { owner, gate: context.gate });
      else unregisterGate(owner, context.gate);
      return result;
    },
    repairListForAgent: async (projectPath, limit) => {
      if (typeof options.isBusy !== 'function' || !options.isBusy()) await getRepairs().restoreAtStartup(projectPath);
      return getRepairs().list(projectPath, limit);
    },
    repairGetForAgent: (projectPath, repairRef) => getRepairs().get(projectPath, repairRef),
    repairResultForAgent: (projectPath, repairRef) => getRepairs().result(projectPath, repairRef),
    repairStartForAgent: (projectPath, payload, context = {}) => ['pr_review', 'pr_audit', 'pr_audit_recheck'].includes(payload?.source?.kind)
      ? error('REPAIR_SOURCE_INVALID', '审查修复仅由 PR 页面发起') : getRepairs().start(projectPath, payload, context),
    repairCancelForAgent: (projectPath, repairRef, context = {}) => getRepairs().cancel(projectPath, repairRef, context),

    // Standalone/test binding support. Production resolves the worktree-owned
    // token via resolveBinding and never calls this method from preload.
    bind: (event, payload = {}) => {
      const owner = ownerId(event);
      const token = String(payload.projectBindingId || '');
      const projectPath = canonicalProjectPath(payload.projectPath);
      if (owner == null || !validBindingId(token) || !projectPath) return error('ENGINEERING_PROJECT_BINDING_INVALID', '项目绑定参数无效');
      let own = localBindings.get(owner);
      if (!own) { own = new Map(); localBindings.set(owner, own); }
      own.set(token, { projectPath, projectId: String(payload.projectId || '') });
      return { ok: true, projectBindingId: token };
    },
    unbind: (event, payload = {}) => {
      const owner = ownerId(event);
      const own = localBindings.get(owner);
      const binding = own?.get(String(payload.projectBindingId || ''));
      if (!own?.delete(String(payload.projectBindingId || ''))) return error('ENGINEERING_PROJECT_BINDING_INVALID', '项目绑定已失效');
      if (own.size === 0) localBindings.delete(owner);
      forgetOwnerProject(owner, binding.projectPath);
      if (!projectOwners.has(projectKey(binding.projectPath))) ciWatches?.dropProject(binding.projectPath);
      return { ok: true };
    },

    ensure: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      try {
        const index = getIndex(binding);
        const status = await index.ensure();
        index.startWatcher();
        return status;
      } catch (cause) { return error(cause.code || 'INDEX_BUILDING', cause.message); }
    }),
    status: (event, payload = {}) => withBinding(event, payload, (binding) => getIndex(binding).status()),
    rebuild: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      try {
        const index = getIndex(binding);
        const status = await index.rebuild();
        index.startWatcher();
        return status;
      } catch (cause) { return error(cause.code || 'INDEX_BUILDING', cause.message); }
    }),
    clear: (event, payload = {}) => withBinding(event, payload, (binding) => getIndex(binding).clear()),
    search: (event, payload = {}) => withBinding(event, payload, (binding) => {
      try { return getIndex(binding).search(payload); } catch (cause) { return error(cause.code || 'INDEX_QUERY_INVALID', cause.message); }
    }),
    location: (event, payload = {}) => withBinding(event, payload, (binding) => {
      try { return getIndex(binding).location(payload); } catch (cause) { return error(cause.code || 'INDEX_LOCATION_INVALID', cause.message); }
    }),

    profiles: (event, payload = {}) => withBinding(event, payload, (binding) => {
      const manager = syncProfiles(binding.projectPath);
      return {
        ok: true,
        profiles: manager.listProfiles(binding.projectPath, { includeDisabled: true, includeCommand: true }),
        candidates: manager.detectProfiles(binding.projectPath),
      };
    }),
    saveProfile: (event, payload = {}) => withBinding(event, payload, (binding) => {
      const manager = syncProfiles(binding.projectPath);
      try {
        const profile = manager.saveProfile(binding.projectPath, profilePayload(payload));
        persistProfiles(binding.projectPath, manager);
        return { ok: true, profile };
      } catch (cause) {
        syncProfiles(binding.projectPath);
        return error(cause.code || 'VERIFICATION_PROFILE_INVALID', cause.message);
      }
    }),
    deleteProfile: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!validProfileId(payload.profileId)) return error('VERIFICATION_PROFILE_NOT_FOUND', '验证 profile 不存在');
      const manager = syncProfiles(binding.projectPath);
      if (!manager.removeProfile(binding.projectPath, payload.profileId)) return error('VERIFICATION_PROFILE_NOT_FOUND', '验证 profile 不存在');
      persistProfiles(binding.projectPath, manager);
      return { ok: true };
    }),
    run: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      const manager = syncProfiles(binding.projectPath);
      const settings = options.getSettings ? options.getSettings() : {};
      const context = permissionContext(event, payload, settings);
      try {
        return await manager.start({ ...context.options, projectPath: binding.projectPath, profileId: String(payload.profileId || '') });
      } finally { unregisterGate(context.owner, context.gate); }
    }),
    resolveApproval: (event, approvalId, decision) => {
      for (const gate of approvalGates.get(ownerId(event)) || []) {
        if (gate.resolveApproval?.(String(approvalId || ''), decision)) return true;
      }
      return false;
    },
    list: (event, payload = {}) => withBinding(event, payload, (binding) => syncProfiles(binding.projectPath).list({ projectPath: binding.projectPath, limit: payload.limit })),
    get: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!validJobRef(payload.jobRef)) return error('VERIFICATION_JOB_NOT_FOUND', '作业引用无效');
      return syncProfiles(binding.projectPath).get(payload.jobRef, binding.projectPath) || error('VERIFICATION_JOB_NOT_FOUND', '作业不存在');
    }),
    result: (event, payload = {}) => withBinding(event, payload, (binding) => validJobRef(payload.jobRef)
      ? syncProfiles(binding.projectPath).result(payload.jobRef, binding.projectPath)
      : error('VERIFICATION_JOB_NOT_FOUND', '作业引用无效')),
    cancel: (event, payload = {}) => withBinding(event, payload, (binding) => validJobRef(payload.jobRef)
      ? syncProfiles(binding.projectPath).cancel(payload.jobRef, binding.projectPath)
      : error('VERIFICATION_JOB_NOT_FOUND', '作业引用无效')),
    rerun: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      if (!validJobRef(payload.jobRef)) return error('VERIFICATION_JOB_NOT_FOUND', '作业引用无效');
      const manager = syncProfiles(binding.projectPath);
      const settings = options.getSettings ? options.getSettings() : {};
      const context = permissionContext(event, payload, settings);
      try {
        return await manager.rerun(payload.jobRef, { ...context.options, projectPath: binding.projectPath });
      } finally { unregisterGate(context.owner, context.gate); }
    }),
    // A blank or forged profileId must never be read as "revoke every grant in
    // this project": preload always sends a string, so '' would otherwise clear
    // authorizations the user never asked to drop, and still report ok.
    revokeGrant: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!validProfileId(payload.profileId)) return error('VERIFICATION_PROFILE_NOT_FOUND', '验证档案不存在');
      return syncProfiles(binding.projectPath).revokeGrant(binding.projectPath, payload.profileId);
    }),
    workflows: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().listWorkflows(binding.projectPath, { includeDisabled: payload.includeDisabled === true })),
    workflowGet: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().getWorkflow(binding.projectPath, String(payload.workflowId || ''))),
    workflowSave: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().saveWorkflow(binding.projectPath, workflowPayload(payload))),
    workflowDelete: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().deleteWorkflow(binding.projectPath, String(payload.workflowId || ''))),
    workflowRun: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      const settings = options.getSettings ? options.getSettings() : {};
      const context = permissionContext(event, payload, settings);
      try {
        const result = await getWorkflows().run(binding.projectPath, String(payload.workflowId || ''), { ...context.options, gate: context.gate, ownerId: ownerId(event) });
        if (result?.ok && result.workflowRunRef && context.gate) workflowGates.set(result.workflowRunRef, { owner: context.owner, gate: context.gate });
        else unregisterGate(context.owner, context.gate);
        return result;
      } catch (cause) { unregisterGate(context.owner, context.gate); throw cause; }
    }),
    workflowRuns: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().listRuns(binding.projectPath, payload.limit)),
    workflowResult: (event, payload = {}) => withBinding(event, payload, (binding) => validWorkflowRunRef(payload.workflowRunRef)
      ? getWorkflows().result(binding.projectPath, payload.workflowRunRef)
      : error('WORKFLOW_RUN_NOT_FOUND', 'workflow run 引用无效')),
    workflowCancel: (event, payload = {}) => withBinding(event, payload, (binding) => validWorkflowRunRef(payload.workflowRunRef)
      ? getWorkflows().cancel(binding.projectPath, payload.workflowRunRef)
      : error('WORKFLOW_RUN_NOT_FOUND', 'workflow run 引用无效')),
    workflowRerun: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      if (!validWorkflowRunRef(payload.workflowRunRef)) return error('WORKFLOW_RUN_NOT_FOUND', 'workflow run 引用无效');
      const settings = options.getSettings ? options.getSettings() : {};
      const context = permissionContext(event, payload, settings);
      try {
        const old = getWorkflows().getRun(binding.projectPath, payload.workflowRunRef);
        if (!old?.ok) return old;
        const result = await getWorkflows().rerun(binding.projectPath, payload.workflowRunRef, { ...context.options, gate: context.gate, ownerId: ownerId(event) });
        if (result?.ok && result.workflowRunRef && context.gate) workflowGates.set(result.workflowRunRef, { owner: context.owner, gate: context.gate });
        else unregisterGate(context.owner, context.gate);
        return result;
      } catch (cause) { unregisterGate(context.owner, context.gate); throw cause; }
    }),
    workflowGateCheck: (event, payload = {}) => withBinding(event, payload, (binding) => getWorkflows().checkGate(binding.projectPath, {
      workflowRunRef: String(payload.workflowRunRef || ''),
      action: ['apply', 'create_pr', 'merge'].includes(payload.action) ? payload.action : undefined,
      expectedFingerprint: payload.expectedFingerprint ? String(payload.expectedFingerprint) : '',
    })),
    repairList: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      const recovery = typeof options.isBusy === 'function' && options.isBusy()
        ? { recovery: { ok: true, deferred: true, recovered: 0, warnings: 0 } }
        : await getRepairs().restoreAtStartup(binding.projectPath);
      const listed = getRepairs().list(binding.projectPath, payload.limit);
      return recovery?.recovery && listed?.ok
        ? { ...listed, recovery: recovery.recovery }
        : listed;
    }),
    repairGet: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      return getRepairs().get(binding.projectPath, String(payload.repairRef));
    }),
    repairResult: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      return getRepairs().result(binding.projectPath, String(payload.repairRef));
    }),
    repairStart: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      if (['pr_audit', 'pr_audit_recheck'].includes(payload.source?.kind)) return auditRequest(event, payload,
        ['source', 'note', 'validationProfileId', 'sessionId'], (_m, b, c) => getRepairs().start(b.projectPath,
          { source: payload.source, note: payload.note, validationProfileId: payload.validationProfileId }, c), true);
      if (payload.source?.kind === 'pr_review') return reviewRequest(event, payload,
        ['source', 'note', 'validationProfileId', 'sessionId'], (_m, b, c) => getRepairs().start(b.projectPath,
          { source: payload.source, note: payload.note, validationProfileId: payload.validationProfileId }, c), true);
      if (Object.keys(payload).some((key) => !['projectBindingId', 'source', 'note', 'validationProfileId', 'sessionId'].includes(key))) return error('REPAIR_INVALID', '修复参数无效');
      return reviewRequest(event, payload, ['source', 'note', 'validationProfileId', 'sessionId'], (_m, b, c) =>
        getRepairs().start(b.projectPath, { source: payload.source, note: payload.note,
          ...(payload.validationProfileId ? { validationProfileId: payload.validationProfileId } : {}) }, c), true);
    }),
    repairRetry: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      if (['pr_audit', 'pr_audit_recheck'].includes(getRepairs().store.get(payload.repairRef, projectKey(binding.projectPath))?.source.kind)) return auditRequest(event, payload,
        ['repairRef', 'note', 'sessionId'], (_m, b, c) => getRepairs().retry(b.projectPath, payload.repairRef, { note: payload.note }, c), true);
      if (getRepairs().store.get(payload.repairRef, projectKey(binding.projectPath))?.source.kind === 'pr_review') return reviewRequest(event, payload,
        ['repairRef', 'note', 'sessionId'], (_m, b, c) => getRepairs().retry(b.projectPath, payload.repairRef, { note: payload.note }, c), true);
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      if (Object.keys(payload).some((key) => !['projectBindingId', 'repairRef', 'note', 'sessionId'].includes(key))) return error('REPAIR_INVALID', '修复参数无效');
      return reviewRequest(event, payload, ['repairRef', 'note', 'sessionId'], (_m, b, c) =>
        getRepairs().retry(b.projectPath, String(payload.repairRef || ''), { note: payload.note }, c), true);
    }),
    repairCancel: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      return getRepairs().cancel(binding.projectPath, String(payload.repairRef), { ownerId: ownerId(event) });
    }),
    repairValidate: (event, payload = {}) => withBinding(event, payload, async (binding) => {
      syncProfiles(binding.projectPath);
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      if (['pr_audit', 'pr_audit_recheck'].includes(getRepairs().store.get(payload.repairRef, projectKey(binding.projectPath))?.source.kind)) return auditRequest(event, payload,
        ['repairRef', 'sessionId'], (_m, b, c) => getRepairs().validate(b.projectPath, payload.repairRef, c), true);
      const settings = options.getSettings ? options.getSettings() : {};
      const context = permissionContext(event, payload, settings);
      try { return await getRepairs().validate(binding.projectPath, String(payload.repairRef || ''), context.options); }
      finally { unregisterGate(context.owner, context.gate); }
    }),
    repairValidateCancel: (event, payload = {}) => withBinding(event, payload, (binding) => {
      if (!isRepairRef(payload.repairRef)) return error('REPAIR_INVALID', '修复引用无效');
      return getRepairs().validateCancel(binding.projectPath, String(payload.repairRef));
    }),

    syncOwnerBindings: (eventOrId, projectPaths = []) => {
      const owner = typeof eventOrId === 'number' ? eventOrId : ownerId(eventOrId);
      if (owner == null) return;
      const roots = projectPaths.map(canonicalProjectPath).filter(Boolean);
      const retained = new Set(roots.map(projectKey));
      for (const key of ownerProjects.get(owner) || []) if (!retained.has(key)) forgetOwnerKey(owner, key);
      for (const root of roots) {
        rememberOwner(owner, root);
        getPrAuditRechecks().recover?.(root)?.catch(() => {});
        getPrAuditRecheckRepairs()._repository(root)?.catch(() => {});
      }
    },
    dropSender: (eventOrId) => {
      const owner = typeof eventOrId === 'number' ? eventOrId : ownerId(eventOrId);
      if (owner == null) return;
      for (const abort of remoteOwners.get(owner) || []) abort.abort();
      prAudits?.forgetDrafts(owner);
      for (const gate of approvalGates.get(owner) || []) gate.cancelPending?.();
      approvalGates.delete(owner);
      for (const [ref, held] of workflowGates) if (held.owner === owner) workflowGates.delete(ref);
      localBindings.delete(owner);
      forgetOwner(owner);
    },
    // Called by main after worktree:unbind. It releases only the unbound
    // project, preserving other project bindings owned by the same window.
    dropBinding: (event, payload = {}) => {
      const binding = getBinding(event, payload);
      if (!binding) return false;
      forgetOwnerProject(ownerId(event), binding.projectPath);
      if (!projectOwners.has(projectKey(binding.projectPath))) ciWatches?.dropProject(binding.projectPath);
      return true;
    },
    dropProject: (eventOrId, projectPath) => {
      const owner = typeof eventOrId === 'number' ? eventOrId : ownerId(eventOrId);
      const root = canonicalProjectPath(projectPath);
      if (owner == null || !root) return false;
      forgetOwnerProject(owner, root);
      if (!projectOwners.has(projectKey(root))) ciWatches?.dropProject(root);
      return true;
    },
    // Constructing the manager decrypts the job/grant stores and rewrites any
    // queued/running record as interrupted. Without an explicit startup call
    // that only happens once the user opens the engineering center, leaving a
    // stale "running" job on disk in the meantime. It never starts a command.
    restoreAtStartup: () => {
      const manager = getVerification();
      const jobs = manager.list().jobs || [];
      const workflowState = getWorkflows().restoreAtStartup();
      const repairState = getRepairs().restoreAtStartup();
      const auditState = getPrAudits().store?.persistenceStatus?.() ?? null;
      return {
        ok: true,
        persistence: manager.persistenceStatus?.() ?? null,
        interrupted: jobs.filter((job) => job.status === 'interrupted').length,
        jobs: jobs.length,
        workflows: workflowState,
        repairs: repairState,
        prAudits: auditState,
        prAuditRepairs: getPrAuditRepairs().persistenceStatus(),
        prAuditRechecks: getPrAuditRechecks().store.persistenceStatus(),
        prAuditRecheckRepairs: getPrAuditRecheckRepairs().persistenceStatus(),
      };
    },
    close: () => {
      ciWatches?.close();
      for (const active of remoteOwners.values()) for (const abort of active) abort.abort();
      remoteCi?.store?.close();
      prReviews?.close();
      prAuditRepairs?.close();
      prAuditRecheckRepairs?.close();
      prAuditRechecks?.close();
      prAudits?.close();
      for (const index of indexes.values()) index.close();
      workflows?.close();
      verification?.close();
      repairs?.close();
      indexes.clear();
      approvalGates.clear();
      workflowGates.clear();
      ownerProjects.clear();
      projectOwners.clear();
    },
    indexes,
    get verification() { return verification; },
    get ciWatches() { return getCiWatches(); },
    get workflowManager() { return workflows; },
    get repairManager() { return repairs; },
    get prAuditRepairManager() { return prAuditRepairs; },
    get prAuditRecheckManager() { return prAuditRechecks; },
    get prAuditRecheckRepairManager() { return prAuditRecheckRepairs; },
  };
}

module.exports = { createEngineeringIpcHandlers, validBindingId, validJobRef, validProfileId, isRepairRef, profilePayload };
