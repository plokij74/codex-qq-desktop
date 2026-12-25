const { contextBridge, ipcRenderer, webUtils } = require('electron');

// This is a transport filter, not a capability grant. Main owns picker/drop
// confirmation, namespace ownership, all file reads and every resource limit.
const attachmentEnvelopeFields = ['sessionId', 'attachmentSessionBindingId', 'clientRequestId'];
function attachmentFields(payload, fields = []) {
  const result = {};
  for (const key of fields) if (Object.prototype.hasOwnProperty.call(payload || {}, key)) result[key] = payload[key];
  return result;
}
function attachmentEnvelope(payload, fields = []) {
  return attachmentFields(payload, [...attachmentEnvelopeFields, ...fields]);
}
function attachmentSendSnapshot(payload = {}) {
  const result = attachmentEnvelope(payload, ['requestKind', 'draftRevision', 'attachmentIds', 'messages',
    'assistantId', 'modelProfileId', 'expectedRegistryRevision', 'projectBindingId', 'agentMode', 'planId', 'planRevision']);
  if (Object.prototype.hasOwnProperty.call(payload, 'project')) {
    result.project = payload.project ? attachmentFields(payload.project, ['id', 'name', 'path']) : null;
  }
  if (Array.isArray(payload.attachmentSelections)) {
    result.attachmentSelections = payload.attachmentSelections.map(selection => selection?.kind === 'image'
      ? attachmentFields(selection, ['attachmentId', 'kind']) : attachmentFields(selection, ['attachmentId', 'prefixCodePoints']));
  }
  return result;
}
const attachments = Object.freeze({
  registerSession: async (payload = {}) => ipcRenderer.invoke('attachments:registerSession', attachmentFields(payload, ['sessionId', 'clientRequestId'])),
  restoreSession: async (payload = {}) => ipcRenderer.invoke('attachments:restoreSession', attachmentFields(payload, ['sessionId', 'namespaceRef', 'clientRequestId'])),
  chooseExternal: async (payload = {}) => ipcRenderer.invoke('attachments:chooseExternal', attachmentEnvelope(payload, ['kind'])),
  proposeDrop: async (payload = {}) => {
    let files;
    try { files = Array.from(payload.files || []); } catch { files = []; }
    if (!files.length || files.length > 20 || typeof webUtils?.getPathForFile !== 'function') {
      return { ok: false, code: 'ATTACHMENT_DROP_CANDIDATES_REQUIRED', error: '请拖放本地文本文件，或使用原生文件选择器' };
    }
    const paths = [];
    try {
      for (const file of files) {
        // Never use payload.paths, File.path, file text/arrayBuffer or FileReader.
        const candidate = webUtils.getPathForFile(file);
        if (typeof candidate !== 'string' || !candidate) throw new TypeError('No native file candidate');
        paths.push(candidate);
      }
    } catch { return { ok: false, code: 'ATTACHMENT_DROP_CANDIDATES_REQUIRED', error: '拖放对象不是可确认的本地文件；请重新选择' }; }
    return ipcRenderer.invoke('attachments:proposeDrop', { ...attachmentEnvelope(payload, ['kind']), paths });
  },
  captureProjectRefs: async (payload = {}) => ipcRenderer.invoke('attachments:captureProjectRefs', {
    ...attachmentSendSnapshot(payload),
    refs: Array.isArray(payload.refs) ? payload.refs.map(ref => attachmentFields(ref, ['path', 'startLine', 'endLine'])) : [],
  }),
  list: async (payload = {}) => ipcRenderer.invoke('attachments:list', attachmentEnvelope(payload)),
  prepareSend: async (payload = {}) => ipcRenderer.invoke('attachments:prepareSend', attachmentSendSnapshot(payload)),
  previewPage: async (payload = {}) => ipcRenderer.invoke('attachments:previewPage', attachmentEnvelope(payload, ['previewId', 'attachmentId', 'offset', 'limit'])),
  previewImage: async (payload = {}) => ipcRenderer.invoke('attachments:previewImage', attachmentEnvelope(payload, ['previewId', 'attachmentId'])),
  inspectArchive: async (payload = {}) => ipcRenderer.invoke('attachments:inspectArchive', attachmentEnvelope(payload, ['attachmentId'])),
  extractArchive: async (payload = {}) => ipcRenderer.invoke('attachments:extractArchive', attachmentEnvelope(payload, ['attachmentId', 'entryIds'])),
  runOcr: async (payload = {}) => ipcRenderer.invoke('attachments:runOcr', attachmentEnvelope(payload, ['attachmentId', 'language'])),
  remove: async (payload = {}) => ipcRenderer.invoke('attachments:remove', attachmentEnvelope(payload, ['attachmentId'])),
  deleteCopy: async (payload = {}) => ipcRenderer.invoke('attachments:deleteCopy', attachmentEnvelope(payload, ['attachmentId'])),
  cancel: async (payload = {}) => ipcRenderer.invoke('attachments:cancel', attachmentEnvelope(payload, ['previewId', 'targetClientRequestId'])),
  cacheStatus: async (payload = {}) => ipcRenderer.invoke('attachments:cacheStatus', attachmentEnvelope(payload)),
  clearCache: async (payload = {}) => ipcRenderer.invoke('attachments:clearCache', attachmentEnvelope(payload)),
});

contextBridge.exposeInMainWorld('codex', {
  attachments,
  messageSchema: {
    normalizeMessage: (message) => ipcRenderer.sendSync('message:project', { kind: 'normalize', message }),
    projectToStorageJson: (message) => ipcRenderer.sendSync('message:project', { kind: 'storage', message }),
    projectToUiModel: (message) => ipcRenderer.sendSync('message:project', { kind: 'ui', message }),
  },
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  sendChat: (payload) => ipcRenderer.invoke('chat:send', payload),
  stopChat: (payload = {}) => payload?.sessionId && payload?.runId
    ? ipcRenderer.invoke('chat:stop', { sessionId: String(payload.sessionId), runId: String(payload.runId) })
    : Promise.resolve({ ok: false, code: 'RUN_SCOPE_REQUIRED', error: '停止请求必须包含会话和运行标识' }),
  listModels: () => ipcRenderer.invoke('models:list'),
  saveModelProvider: (payload = {}) => ipcRenderer.invoke('models:saveProvider', { provider: payload?.provider, expectedRevision: payload?.expectedRevision }),
  saveModelProfile: (payload = {}) => ipcRenderer.invoke('models:saveModel', { model: payload?.model, expectedRevision: payload?.expectedRevision }),
  setDefaultModel: (payload = {}) => ipcRenderer.invoke('models:setDefault', { modelProfileId: payload?.modelProfileId, expectedRevision: payload?.expectedRevision }),
  removeModelProfile: (payload = {}) => ipcRenderer.invoke('models:remove', { kind: payload?.kind, id: payload?.id, expectedRevision: payload?.expectedRevision }),
  setModelCredential: (payload = {}) => ipcRenderer.invoke('models:setCredential', { providerId: payload?.providerId, credential: payload?.credential, expectedRevision: payload?.expectedRevision }),
  clearModelCredential: (payload = {}) => ipcRenderer.invoke('models:clearCredential', { providerId: payload?.providerId, expectedRevision: payload?.expectedRevision }),
  retryModelCredentialCleanup: (payload = {}) => ipcRenderer.invoke('models:retryCredentialCleanup', { expectedRevision: payload?.expectedRevision }),
  syncModelSessionReferences: (payload = {}) => ipcRenderer.invoke('models:syncSessionReferences', {
    sessions: Array.isArray(payload?.sessions) ? payload.sessions.map((session) => ({
      sessionId: session?.sessionId, assistantId: session?.assistantId, modelProfileId: session?.modelProfileId,
      identityType: session?.identityType,
    })) : [],
  }),
  diagnoseModel: (payload = {}) => ipcRenderer.invoke('models:diagnose', { modelProfileId: payload?.modelProfileId, checks: payload?.checks, expectedRevision: payload?.expectedRevision }),
  cancelModelDiagnosis: (payload = {}) => ipcRenderer.invoke('models:cancelDiagnosis', { diagnosticId: payload?.diagnosticId, sessionId: payload?.sessionId, runId: payload?.runId, clientRequestId: payload?.clientRequestId }),
  onModelRegistryChanged: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('models:registry-changed', listener);
    return () => ipcRenderer.removeListener('models:registry-changed', listener);
  },
  onModelDiagnosticEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('models:diagnostic-event', listener);
    return () => ipcRenderer.removeListener('models:diagnostic-event', listener);
  },
  listAssistants: () => ipcRenderer.invoke('assistants:list'),
  saveAssistant: (payload = {}) => ipcRenderer.invoke('assistants:save', { assistant: payload?.assistant, expectedRevision: payload?.expectedRevision }),
  deleteAssistant: (payload = {}) => ipcRenderer.invoke('assistants:delete', { assistantId: payload?.assistantId, expectedRevision: payload?.expectedRevision }),
  onChatEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('chat:event', listener);
    return () => ipcRenderer.removeListener('chat:event', listener);
  },
  approveChat: (payload) => ipcRenderer.invoke('chat:approve', payload),
  approvePlan: (payload) => ipcRenderer.invoke('chat:approvePlan', payload),
  rejectPlan: (payload) => ipcRenderer.invoke('chat:rejectPlan', payload),
  getPendingPlan: (payload) => ipcRenderer.invoke('chat:getPendingPlan', payload),
  selectDirectory: () => ipcRenderer.invoke('dialog:selectDirectory'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  listTree: (projectPath) => ipcRenderer.invoke('project:listTree', projectPath),
  readFile: (projectPath, rel) => ipcRenderer.invoke('project:readFile', projectPath, rel),
  writeFile: (projectPath, rel, content) => ipcRenderer.invoke('project:writeFile', projectPath, rel, content),
  deletePath: (projectPath, rel) => ipcRenderer.invoke('project:deletePath', projectPath, rel),
  gitStatus: (projectPath) => ipcRenderer.invoke('git:status', { projectPath }),
  gitDiff: (projectPath, opts) => ipcRenderer.invoke('git:diff', { projectPath, ...opts }),
  runTerminal: (payload) => ipcRenderer.invoke('terminal:run', payload),
  stopTerminal: (payload) => ipcRenderer.invoke('terminal:stop', payload || {}),
  clearTerminal: () => ipcRenderer.invoke('terminal:clear'),
  pty: Object.freeze({
    create: (payload = {}) => ipcRenderer.invoke('pty:create', {
      sessionId: String(payload?.sessionId || ''),
      projectId: String(payload?.projectId || ''),
      projectPath: String(payload?.projectPath || ''),
      cwd: typeof payload?.cwd === 'string' ? payload.cwd : undefined,
      shell: payload?.shell === 'cmd' ? 'cmd' : payload?.shell === 'powershell' ? 'powershell' : undefined,
      cols: Number.isFinite(Number(payload?.cols)) ? Number(payload.cols) : undefined,
      rows: Number.isFinite(Number(payload?.rows)) ? Number(payload.rows) : undefined,
      requestedMode: typeof payload?.requestedMode === 'string' ? payload.requestedMode : undefined,
    }),
    list: (payload = {}) => ipcRenderer.invoke('pty:list', {
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      projectId: typeof payload?.projectId === 'string' ? payload.projectId : undefined,
    }),
    attach: (payload = {}) => ipcRenderer.invoke('pty:attach', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
    }),
    write: (payload = {}) => ipcRenderer.invoke('pty:write', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      data: typeof payload?.data === 'string' ? payload.data : '',
      secretMode: payload?.secretMode === true,
    }),
    resize: (payload = {}) => ipcRenderer.invoke('pty:resize', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      cols: Number(payload?.cols),
      rows: Number(payload?.rows),
    }),
    signal: (payload = {}) => ipcRenderer.invoke('pty:signal', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      signal: String(payload?.signal || ''),
    }),
    ack: (payload = {}) => ipcRenderer.invoke('pty:ack', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      bytes: Number(payload?.bytes || 0),
    }),
    close: (payload = {}) => ipcRenderer.invoke('pty:close', {
      ptyId: String(payload?.ptyId || ''),
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
    }),
    redact: (text) => ipcRenderer.invoke('pty:redact', { text: String(text || '') }),
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('pty:event', listener);
      return () => ipcRenderer.removeListener('pty:event', listener);
    },
  }),
  tasks: Object.freeze({
    list: (payload = {}) => ipcRenderer.invoke('tasks:list', {
      kind: typeof payload?.kind === 'string' ? payload.kind : undefined,
      state: typeof payload?.state === 'string' ? payload.state : undefined,
      projectPath: typeof payload?.projectPath === 'string' ? payload.projectPath : undefined,
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      includeDismissed: Boolean(payload?.includeDismissed),
    }),
    get: (payload = {}) => ipcRenderer.invoke('tasks:get', {
      taskId: String(payload?.taskId || ''),
    }),
    start: (payload = {}) => ipcRenderer.invoke('tasks:start', payload || {}),
    cancel: (payload = {}) => ipcRenderer.invoke('tasks:cancel', {
      taskId: String(payload?.taskId || ''),
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
      graceMs: Number.isFinite(Number(payload?.graceMs)) ? Number(payload.graceMs) : undefined,
    }),
    claim: (payload = {}) => ipcRenderer.invoke('tasks:claim', {
      taskId: String(payload?.taskId || ''),
      claimant: typeof payload?.claimant === 'string' ? payload.claimant : undefined,
    }),
    ack: (payload = {}) => ipcRenderer.invoke('tasks:ack', {
      taskId: String(payload?.taskId || ''),
    }),
    dismiss: (payload = {}) => ipcRenderer.invoke('tasks:dismiss', {
      taskId: String(payload?.taskId || ''),
    }),
    recheck: (payload = {}) => ipcRenderer.invoke('tasks:recheck', {
      taskId: String(payload?.taskId || ''),
    }),
    logs: (payload = {}) => ipcRenderer.invoke('tasks:logs', {
      taskId: String(payload?.taskId || ''),
      tailBytes: Number.isFinite(Number(payload?.tailBytes)) ? Number(payload.tailBytes) : undefined,
    }),
    summary: () => ipcRenderer.invoke('tasks:summary'),
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('tasks:event', listener);
      return () => ipcRenderer.removeListener('tasks:event', listener);
    },
  }),
  atRefComplete: (payload = {}) => ipcRenderer.invoke('atRef:complete', attachmentFields(payload,
    ['sessionId', 'assistantId', 'modelProfileId', 'expectedRegistryRevision', 'projectBindingId', 'prefix'])),
  atRefExpand: (payload) => ipcRenderer.invoke('atRef:expand', payload || {}),
  listSkills: (payload) => ipcRenderer.invoke('skills:list', payload || {}),
  getSkill: (payload) => ipcRenderer.invoke('skills:get', payload || {}),
  hooksSummary: (payload) => ipcRenderer.invoke('hooks:summary', payload || {}),
  testMcpServer: (cfg) => ipcRenderer.invoke('mcp:testServer', cfg),
  getMcpOAuthStatus: () => ipcRenderer.invoke('mcp:oauth:status'),
  startMcpOAuth: (payload) => ipcRenderer.invoke('mcp:oauth:authorize', {
    name: String(payload?.name || ''),
  }),
  cancelMcpOAuth: (payload) => ipcRenderer.invoke('mcp:oauth:cancel', {
    flowId: String(payload?.flowId || ''),
  }),
  logoutMcpOAuth: (payload) => ipcRenderer.invoke('mcp:oauth:logout', {
    name: String(payload?.name || ''),
  }),
  onMcpOAuthEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('mcp:oauth:event', listener);
    return () => ipcRenderer.removeListener('mcp:oauth:event', listener);
  },
  listMcpPrompts: (payload = {}) => ipcRenderer.invoke('mcp:prompts:list', {
    server: payload?.server ? String(payload.server) : '',
  }),
  getMcpPrompt: (payload = {}) => ipcRenderer.invoke('mcp:prompts:get', {
    server: String(payload?.server || ''),
    name: String(payload?.name || ''),
    arguments: payload?.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments) ? payload.arguments : {},
  }),
  chooseMcpRoot: (payload = {}) => ipcRenderer.invoke('mcp:roots:choose', { name: String(payload?.name || '') }),
  removeMcpRoot: (payload = {}) => ipcRenderer.invoke('mcp:roots:remove', { name: String(payload?.name || ''), rootId: String(payload?.rootId || '') }),
  getMcpSessionStatus: (payload = {}) => ipcRenderer.invoke('mcp:session:status', { name: payload?.name ? String(payload.name) : '' }),
  resetMcpSession: (payload = {}) => ipcRenderer.invoke('mcp:session:reset', { name: payload?.name ? String(payload.name) : '' }),
  onMcpSessionEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('mcp:session:event', listener);
    return () => ipcRenderer.removeListener('mcp:session:event', listener);
  },
  listMcpTasks: (payload = {}) => ipcRenderer.invoke('mcp:tasks:list', {
    server: payload?.server ? String(payload.server) : '',
    limit: payload?.limit,
  }),
  getMcpTask: (payload = {}) => ipcRenderer.invoke('mcp:tasks:get', { taskRef: String(payload?.taskRef || '') }),
  getMcpTaskResult: (payload = {}) => ipcRenderer.invoke('mcp:tasks:result', { taskRef: String(payload?.taskRef || '') }),
  prepareMcpTaskResult: (payload = {}) => ipcRenderer.invoke('mcp:tasks:result:prepare', {
    taskRef: String(payload?.taskRef || ''),
    targetSessionId: String(payload?.targetSessionId || ''),
  }),
  commitMcpTaskResult: (payload = {}) => ipcRenderer.invoke('mcp:tasks:result:commit', {
    claimId: String(payload?.claimId || ''),
    targetSessionId: String(payload?.targetSessionId || ''),
  }),
  cancelMcpTask: (payload = {}) => ipcRenderer.invoke('mcp:tasks:cancel', { taskRef: String(payload?.taskRef || '') }),
  abandonMcpTask: (payload = {}) => ipcRenderer.invoke('mcp:tasks:abandon', { taskRef: String(payload?.taskRef || '') }),
  onMcpTaskEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('mcp:task:event', listener);
    return () => ipcRenderer.removeListener('mcp:task:event', listener);
  },
  respondMcpElicitation: (payload = {}) => ipcRenderer.invoke('mcp:elicitation:respond', {
    elicitationId: String(payload?.elicitationId || ''),
    action: String(payload?.action || ''),
    content: payload?.content && typeof payload.content === 'object' && !Array.isArray(payload.content) ? payload.content : undefined,
  }),
  cancelMcpElicitation: (payload = {}) => ipcRenderer.invoke('mcp:elicitation:cancel', { elicitationId: String(payload?.elicitationId || '') }),
  openMcpElicitationUrl: (payload = {}) => ipcRenderer.invoke('mcp:elicitation:open-url', { elicitationId: String(payload?.elicitationId || '') }),
  onMcpElicitationEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('mcp:elicitation:event', listener);
    return () => ipcRenderer.removeListener('mcp:elicitation:event', listener);
  },
  compactSession: (payload) => ipcRenderer.invoke('session:compact', payload || {}),
  exportSession: (payload) => ipcRenderer.invoke('session:export', payload || {}),
  listMemory: (payload) => ipcRenderer.invoke('memory:list', payload || {}),
  addMemory: (payload) => ipcRenderer.invoke('memory:add', payload || {}),
  deleteMemory: (payload) => ipcRenderer.invoke('memory:delete', payload || {}),
  acceptMemory: (payload) => ipcRenderer.invoke('memory:accept', payload || {}),
  updateMemory: (payload) => ipcRenderer.invoke('memory:update', payload || {}),
  webFetch: (payload) => ipcRenderer.invoke('web:fetch', payload || {}),
  webSearchTest: (payload) => ipcRenderer.invoke('web-search:test', payload || {}),
  listSites: () => ipcRenderer.invoke('sites:list'),
  createSite: (payload) => ipcRenderer.invoke('sites:create', payload || {}),
  updateSite: (payload) => ipcRenderer.invoke('sites:update', payload || {}),
  deleteSite: (payload) => ipcRenderer.invoke('sites:delete', payload || {}),
  checkSite: (payload) => ipcRenderer.invoke('sites:check', payload || {}),
  exportSites: () => ipcRenderer.invoke('sites:export'),
  importSites: (payload) => ipcRenderer.invoke('sites:import', payload || {}),
  usageSummary: (payload) => ipcRenderer.invoke('usage:summary', payload || {}),
  usageClear: () => ipcRenderer.invoke('usage:clear'),
  usageQuery: (payload) => ipcRenderer.invoke('usage:query', payload || {}),
  usageDiagnostics: (payload) => ipcRenderer.invoke('usage:diagnostics', payload || {}),
  usageExport: (payload) => ipcRenderer.invoke('usage:export', payload || {}),
  usageResolvePricing: (payload) => ipcRenderer.invoke('usage:pricing:resolve', payload || {}),
  budgetList: (payload) => ipcRenderer.invoke('budget:list', payload || {}),
  budgetGet: (payload) => ipcRenderer.invoke('budget:get', payload || {}),
  budgetCreate: (payload) => ipcRenderer.invoke('budget:create', payload || {}),
  budgetOverride: (payload) => ipcRenderer.invoke('budget:override', payload || {}),
  budgetAbort: (payload) => ipcRenderer.invoke('budget:abort', payload || {}),
  onBudgetEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('budget:event', listener);
    return () => ipcRenderer.removeListener('budget:event', listener);
  },
  bindWorktreeProject: (payload) => ipcRenderer.invoke('worktree:bind', payload || {}),
  unbindWorktreeProject: (payload) => ipcRenderer.invoke('worktree:unbind', payload || {}),
  listWorktreeResults: (payload) => ipcRenderer.invoke('worktree:list', payload || {}),
  getWorktreeResult: (payload) => ipcRenderer.invoke('worktree:get', payload || {}),
  applyWorktreeResult: (payload) => ipcRenderer.invoke('worktree:apply', payload || {}),
  inspectWorktreePatch: (payload) => ipcRenderer.invoke('worktree:inspect-patch', payload || {}),
  applyWorktreePartial: (payload) => ipcRenderer.invoke('worktree:apply-partial', payload || {}),
  discardWorktreePartial: (payload) => ipcRenderer.invoke('worktree:discard-partial', payload || {}),
  resolveWorktreeConflict: (payload) => ipcRenderer.invoke('worktree:resolve-conflict', payload || {}),
  verifyWorktreePartial: (payload) => ipcRenderer.invoke('worktree:verify-partial', payload || {}),
  discardWorktreeResult: (payload) => ipcRenderer.invoke('worktree:discard', payload || {}),
  retryCollectWorktreeResult: (payload) => ipcRenderer.invoke('worktree:retryCollect', payload || {}),
  cleanupWorktreeResult: (payload) => ipcRenderer.invoke('worktree:cleanup', payload || {}),
  openWorktreeResult: (payload) => ipcRenderer.invoke('worktree:open', payload || {}),
  preflightWorktreePr: (payload) => ipcRenderer.invoke('worktree:pr:preflight', payload || {}),
  createWorktreePr: (payload) => ipcRenderer.invoke('worktree:pr:create', payload || {}),
  retryWorktreePr: (payload) => ipcRenderer.invoke('worktree:pr:retry', payload || {}),
  cleanupWorktreePr: (payload) => ipcRenderer.invoke('worktree:pr:cleanup', payload || {}),
  listPullRequests: (payload) => ipcRenderer.invoke('worktree:pr:list', payload || {}),
  getPullRequest: (payload) => ipcRenderer.invoke('worktree:pr:get', payload || {}),
  editPullRequest: (payload) => ipcRenderer.invoke('worktree:pr:edit', payload || {}),
  commentPullRequest: (payload) => ipcRenderer.invoke('worktree:pr:comment', payload || {}),
  closePullRequest: (payload) => ipcRenderer.invoke('worktree:pr:close', payload || {}),
  reopenPullRequest: (payload) => ipcRenderer.invoke('worktree:pr:reopen', payload || {}),
  readyPullRequest: (payload) => ipcRenderer.invoke('worktree:pr:ready', payload || {}),
  mergePullRequest: (payload) => ipcRenderer.invoke('worktree:pr:merge', payload || {}),
  openWorktreePr: (payload) => ipcRenderer.invoke('worktree:pr:open', payload || {}),
  engineeringIndexEnsure: (payload = {}) => ipcRenderer.invoke('engineering:index:ensure', { projectBindingId: String(payload?.projectBindingId || '') }),
  engineeringIndexStatus: (payload = {}) => ipcRenderer.invoke('engineering:index:status', { projectBindingId: String(payload?.projectBindingId || '') }),
  engineeringIndexRebuild: (payload = {}) => ipcRenderer.invoke('engineering:index:rebuild', { projectBindingId: String(payload?.projectBindingId || '') }),
  engineeringIndexClear: (payload = {}) => ipcRenderer.invoke('engineering:index:clear', { projectBindingId: String(payload?.projectBindingId || '') }),
  engineeringIndexSearch: (payload = {}) => ipcRenderer.invoke('engineering:index:search', { projectBindingId: String(payload?.projectBindingId || ''), mode: ['definitions', 'references', 'text'].includes(payload?.mode) ? payload.mode : 'text', query: String(payload?.query || '').slice(0, 256), pathGlob: payload?.pathGlob ? String(payload.pathGlob).slice(0, 256) : undefined, language: payload?.language ? String(payload.language).slice(0, 40) : undefined, maxResults: payload?.maxResults }),
  engineeringIndexLocation: (payload = {}) => ipcRenderer.invoke('engineering:index:location', { projectBindingId: String(payload?.projectBindingId || ''), path: String(payload?.path || '').replace(/\\/g, '/').slice(0, 500), line: payload?.line, column: payload?.column, context: payload?.context }),
  listVerificationProfiles: (payload = {}) => ipcRenderer.invoke('engineering:verification:profiles', { projectBindingId: String(payload?.projectBindingId || '') }),
  saveVerificationProfile: (payload = {}) => ipcRenderer.invoke('engineering:verification:profile:save', {
    projectBindingId: String(payload?.projectBindingId || ''),
    profile: {
      id: String(payload?.profile?.id || ''),
      name: String(payload?.profile?.name || ''),
      kind: String(payload?.profile?.kind || ''),
      command: String(payload?.profile?.command || ''),
      cwd: String(payload?.profile?.cwd || '.'),
      timeoutMs: payload?.profile?.timeoutMs,
      enabled: payload?.profile?.enabled !== false,
    },
  }),
  deleteVerificationProfile: (payload = {}) => ipcRenderer.invoke('engineering:verification:profile:delete', {
    projectBindingId: String(payload?.projectBindingId || ''),
    profileId: String(payload?.profileId || ''),
  }),
  runVerification: (payload = {}) => ipcRenderer.invoke('engineering:verification:run', { projectBindingId: String(payload?.projectBindingId || ''), profileId: String(payload?.profileId || ''), sessionId: String(payload?.sessionId || '') }),
  listVerificationJobs: (payload = {}) => ipcRenderer.invoke('engineering:verification:list', { projectBindingId: String(payload?.projectBindingId || ''), limit: payload?.limit }),
  getVerificationJob: (payload = {}) => ipcRenderer.invoke('engineering:verification:get', { projectBindingId: String(payload?.projectBindingId || ''), jobRef: String(payload?.jobRef || '') }),
  getVerificationResult: (payload = {}) => ipcRenderer.invoke('engineering:verification:result', { projectBindingId: String(payload?.projectBindingId || ''), jobRef: String(payload?.jobRef || '') }),
  cancelVerification: (payload = {}) => ipcRenderer.invoke('engineering:verification:cancel', { projectBindingId: String(payload?.projectBindingId || ''), jobRef: String(payload?.jobRef || '') }),
  rerunVerification: (payload = {}) => ipcRenderer.invoke('engineering:verification:rerun', { projectBindingId: String(payload?.projectBindingId || ''), jobRef: String(payload?.jobRef || '') }),
  revokeVerificationGrant: (payload = {}) => ipcRenderer.invoke('engineering:verification:revoke-grant', { projectBindingId: String(payload?.projectBindingId || ''), profileId: String(payload?.profileId || '') }),
  listEngineeringWorkflows: (payload = {}) => ipcRenderer.invoke('engineering:workflow:list', { projectBindingId: String(payload?.projectBindingId || ''), includeDisabled: payload?.includeDisabled === true }),
  getEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:get', { projectBindingId: String(payload?.projectBindingId || ''), workflowId: String(payload?.workflowId || '') }),
  saveEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:save', {
    projectBindingId: String(payload?.projectBindingId || ''),
    workflow: {
      workflowId: String(payload?.workflow?.workflowId || payload?.workflow?.id || ''),
      name: String(payload?.workflow?.name || ''),
      enabled: payload?.workflow?.enabled !== false,
      failFast: payload?.workflow?.failFast !== false,
      maxParallel: payload?.workflow?.maxParallel,
      timeoutMs: payload?.workflow?.timeoutMs,
      nodes: Array.isArray(payload?.workflow?.nodes) ? payload.workflow.nodes.map((node) => ({
        nodeId: String(node?.nodeId || ''), profileId: String(node?.profileId || ''),
        dependsOn: Array.isArray(node?.dependsOn) ? node.dependsOn.map(String) : [],
        continueOnFailure: node?.continueOnFailure === true,
      })) : [],
    },
  }),
  deleteEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:delete', { projectBindingId: String(payload?.projectBindingId || ''), workflowId: String(payload?.workflowId || '') }),
  runEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:run', { projectBindingId: String(payload?.projectBindingId || ''), workflowId: String(payload?.workflowId || ''), sessionId: String(payload?.sessionId || '') }),
  listEngineeringWorkflowRuns: (payload = {}) => ipcRenderer.invoke('engineering:workflow:runs', { projectBindingId: String(payload?.projectBindingId || ''), limit: payload?.limit }),
  getEngineeringWorkflowResult: (payload = {}) => ipcRenderer.invoke('engineering:workflow:result', { projectBindingId: String(payload?.projectBindingId || ''), workflowRunRef: String(payload?.workflowRunRef || '') }),
  cancelEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:cancel', { projectBindingId: String(payload?.projectBindingId || ''), workflowRunRef: String(payload?.workflowRunRef || '') }),
  rerunEngineeringWorkflow: (payload = {}) => ipcRenderer.invoke('engineering:workflow:rerun', { projectBindingId: String(payload?.projectBindingId || ''), workflowRunRef: String(payload?.workflowRunRef || ''), sessionId: String(payload?.sessionId || '') }),
  checkEngineeringWorkflowGate: (payload = {}) => ipcRenderer.invoke('engineering:workflow:gate-check', { projectBindingId: String(payload?.projectBindingId || ''), workflowRunRef: String(payload?.workflowRunRef || ''), action: String(payload?.action || ''), expectedFingerprint: String(payload?.expectedFingerprint || '') }),
  startCiWatch: (payload = {}) => ipcRenderer.invoke('engineering:ci-watch:start', { projectBindingId: String(payload?.projectBindingId || ''), prNumber: Number(payload?.prNumber), ...(payload?.durationMinutes !== undefined ? { durationMinutes: Number(payload.durationMinutes) } : {}) }),
  listCiWatches: (payload = {}) => ipcRenderer.invoke('engineering:ci-watch:list', { projectBindingId: String(payload?.projectBindingId || '') }),
  getCiWatch: (payload = {}) => ipcRenderer.invoke('engineering:ci-watch:get', { projectBindingId: String(payload?.projectBindingId || ''), watchRef: String(payload?.watchRef || '') }),
  stopCiWatch: (payload = {}) => ipcRenderer.invoke('engineering:ci-watch:stop', { projectBindingId: String(payload?.projectBindingId || ''), watchRef: String(payload?.watchRef || '') }),
  ackCiWatch: (payload = {}) => ipcRenderer.invoke('engineering:ci-watch:ack', { projectBindingId: String(payload?.projectBindingId || ''), watchRef: String(payload?.watchRef || '') }),
  onCiWatchEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('engineering:ci-watch:event', listener);
    return () => ipcRenderer.removeListener('engineering:ci-watch:event', listener);
  },
  onCiWatchNavigate: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('engineering:ci-watch:navigate', listener);
    return () => ipcRenderer.removeListener('engineering:ci-watch:navigate', listener);
  },
  getPrReviewThreads: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:threads', { projectBindingId: payload?.projectBindingId, prNumber: payload?.prNumber }),
  getPrReviewThread: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:get', { projectBindingId: payload?.projectBindingId, threadRef: payload?.threadRef }),
  snapshotPrReview: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:snapshot', { projectBindingId: payload?.projectBindingId, threadRef: payload?.threadRef, revision: payload?.revision }),
  getPrReviewSource: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:source', { projectBindingId: payload?.projectBindingId, reviewRef: payload?.reviewRef }),
  replyPrReview: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:reply', { projectBindingId: payload?.projectBindingId, threadRef: payload?.threadRef, revision: payload?.revision, body: payload?.body }),
  resolvePrReview: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:resolve', { projectBindingId: payload?.projectBindingId, threadRef: payload?.threadRef, revision: payload?.revision }),
  updatePrReviewPr: (payload = {}) => ipcRenderer.invoke('engineering:pr-review:update-pr', { projectBindingId: payload?.projectBindingId, resultId: payload?.resultId, subject: payload?.subject }),
  startPrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:start', { projectBindingId: payload?.projectBindingId, prNumber: payload?.prNumber, note: payload?.note }),
  listPrAuditTracking: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:tracking:list', { projectBindingId: p?.projectBindingId, prNumber: p?.prNumber }),
  getPrAuditTracking: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:tracking:get', { projectBindingId: p?.projectBindingId, auditRef: p?.auditRef }),
  startPrAuditRecheck: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:start', { projectBindingId: p?.projectBindingId, resultId: p?.resultId }),
  listPrAuditRechecks: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:list', { projectBindingId: p?.projectBindingId, prNumber: p?.prNumber }),
  getPrAuditRecheck: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:get', { projectBindingId: p?.projectBindingId, recheckRef: p?.recheckRef }),
  cancelPrAuditRecheck: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:cancel', { projectBindingId: p?.projectBindingId, recheckRef: p?.recheckRef }),
  getPrAuditRecheckContext: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:context', { projectBindingId: p?.projectBindingId, recheckRef: p?.recheckRef, evidenceId: p?.evidenceId }),
  snapshotPrAuditRecheckRepair: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:repair-snapshot', {
    projectBindingId: p?.projectBindingId, recheckRef: p?.recheckRef, repairRevision: p?.repairRevision,
    findingIds: Array.isArray(p?.findingIds) ? p.findingIds.slice(0, 6) : p?.findingIds }),
  getPrAuditRecheckRepairSource: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:repair-source', { projectBindingId: p?.projectBindingId, recheckRepairRef: p?.recheckRepairRef }),
  updatePrAuditRecheckPr: (p = {}) => ipcRenderer.invoke('engineering:pr-audit:recheck:update-pr', { projectBindingId: p?.projectBindingId, resultId: p?.resultId, subject: p?.subject }),
  onPrAuditRecheckEvent: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('engineering:pr-audit:recheck:event', listener);
    return () => ipcRenderer.removeListener('engineering:pr-audit:recheck:event', listener);
  },
  listPrAudits: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:list', { projectBindingId: payload?.projectBindingId, prNumber: payload?.prNumber }),
  getPrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:get', { projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef }),
  cancelPrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:cancel', { projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef }),
  getPrAuditContext: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:context', { projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef, findingId: payload?.findingId }),
  preparePrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:prepare', {
    projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef, revision: payload?.revision, summary: payload?.summary,
    selections: Array.isArray(payload?.selections) ? payload.selections.map((item) => ({ findingId: item?.findingId, title: item?.title, body: item?.body })) : payload?.selections,
  }),
  publishPrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:publish', { projectBindingId: payload?.projectBindingId, draftRef: payload?.draftRef }),
  reconcilePrAudit: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:reconcile', { projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef }),
  snapshotPrAuditRepair: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:repair-snapshot', {
    projectBindingId: payload?.projectBindingId, auditRef: payload?.auditRef, repairRevision: payload?.repairRevision,
    findingIds: Array.isArray(payload?.findingIds) ? payload.findingIds.slice(0, 6) : payload?.findingIds,
  }),
  getPrAuditRepairSource: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:repair-source', { projectBindingId: payload?.projectBindingId, auditRepairRef: payload?.auditRepairRef }),
  updatePrAuditPr: (payload = {}) => ipcRenderer.invoke('engineering:pr-audit:update-pr', { projectBindingId: payload?.projectBindingId, resultId: payload?.resultId, subject: payload?.subject }),
  onPrAuditEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('engineering:pr-audit:event', listener);
    return () => ipcRenderer.removeListener('engineering:pr-audit:event', listener);
  },
  getRemoteCiFailures: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:failures', { projectBindingId: String(payload?.projectBindingId || ''), prNumber: Number(payload?.prNumber) }),
  snapshotRemoteCi: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:snapshot', { projectBindingId: String(payload?.projectBindingId || ''), prNumber: Number(payload?.prNumber), checkRunId: String(payload?.checkRunId || '') }),
  listRemoteCi: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:list', { projectBindingId: String(payload?.projectBindingId || ''), limit: payload?.limit }),
  getRemoteCi: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:get', { projectBindingId: String(payload?.projectBindingId || ''), remoteCiRef: String(payload?.remoteCiRef || '') }),
  rerunRemoteCi: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:rerun', { projectBindingId: String(payload?.projectBindingId || ''), remoteCiRef: String(payload?.remoteCiRef || '') }),
  updateRemoteCiPr: (payload = {}) => ipcRenderer.invoke('engineering:remote-ci:update-pr', { projectBindingId: String(payload?.projectBindingId || ''), resultId: String(payload?.resultId || ''), subject: String(payload?.subject || '').slice(0, 300) }),
  listEngineeringRepairs: (payload = {}) => ipcRenderer.invoke('engineering:repair:list', { projectBindingId: String(payload?.projectBindingId || ''), limit: payload?.limit }),
  getEngineeringRepair: (payload = {}) => ipcRenderer.invoke('engineering:repair:get', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || '') }),
  getEngineeringRepairResult: (payload = {}) => ipcRenderer.invoke('engineering:repair:result', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || '') }),
  startEngineeringRepair: (payload = {}) => {
    const source = payload?.source && typeof payload.source === 'object' ? payload.source : {};
    const normalizedSource = source.kind === 'verification'
      ? { kind: 'verification', jobRef: String(source.jobRef || '') }
      : source.kind === 'pr_audit' ? { kind: 'pr_audit', auditRepairRef: String(source.auditRepairRef || '') }
      : source.kind === 'pr_audit_recheck' ? { kind: 'pr_audit_recheck', recheckRepairRef: String(source.recheckRepairRef || '') }
      : source.kind === 'pr_review' ? { kind: 'pr_review', reviewRef: String(source.reviewRef || '') }
      : source.kind === 'remote_ci' ? { kind: 'remote_ci', remoteCiRef: String(source.remoteCiRef || '') }
        : { kind: 'workflow', workflowRunRef: String(source.workflowRunRef || ''), nodeId: String(source.nodeId || '').slice(0, 120) };
    return ipcRenderer.invoke('engineering:repair:start', { projectBindingId: String(payload?.projectBindingId || ''), source: normalizedSource, note: String(payload?.note || '').slice(0, ['pr_audit', 'pr_audit_recheck'].includes(normalizedSource.kind) ? 2001 : 2000), sessionId: String(payload?.sessionId || ''), ...(['remote_ci', 'pr_review', 'pr_audit', 'pr_audit_recheck'].includes(normalizedSource.kind) && payload?.validationProfileId ? { validationProfileId: String(payload.validationProfileId) } : {}) });
  },
  retryEngineeringRepair: (payload = {}) => ipcRenderer.invoke('engineering:repair:retry', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || ''), note: String(payload?.note || '').slice(0, 2001), sessionId: String(payload?.sessionId || '') }),
  cancelEngineeringRepair: (payload = {}) => ipcRenderer.invoke('engineering:repair:cancel', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || '') }),
  validateEngineeringRepair: (payload = {}) => ipcRenderer.invoke('engineering:repair:validate', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || ''), sessionId: String(payload?.sessionId || '') }),
  cancelEngineeringRepairValidation: (payload = {}) => ipcRenderer.invoke('engineering:repair:validate-cancel', { projectBindingId: String(payload?.projectBindingId || ''), repairRef: String(payload?.repairRef || '') }),
  onEngineeringEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('engineering:event', listener);
    return () => ipcRenderer.removeListener('engineering:event', listener);
  },
  onEngineeringRepairEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('engineering:repair:event', listener);
    return () => ipcRenderer.removeListener('engineering:repair:event', listener);
  },
  getIsolationStatus: () => ipcRenderer.invoke('isolation:getStatus'),
  requestIsolationElevation: (payload = {}) => ipcRenderer.invoke('isolation:requestElevation', payload),
  // Phase E12: Session Lifecycle frozen namespace (isolated session:event channel)
  sessions: Object.freeze({
    export: (payload = {}) => ipcRenderer.invoke('session:export', payload || {}),
    importPreview: (payload = {}) => ipcRenderer.invoke('session:importPreview', payload || {}),
    importCommit: (payload = {}) => ipcRenderer.invoke('session:importCommit', payload || {}),
    duplicate: (payload = {}) => ipcRenderer.invoke('session:duplicate', payload || {}),
    branch: (payload = {}) => ipcRenderer.invoke('session:branch', payload || {}),
    search: (payload = {}) => ipcRenderer.invoke('session:search', payload || {}),
    listCompactArchives: (payload = {}) => ipcRenderer.invoke('session:compactArchive:list', payload || {}),
    getCompactArchive: (payload = {}) => ipcRenderer.invoke('session:compactArchive:get', payload || {}),
    restoreCompactArchive: (payload = {}) => ipcRenderer.invoke('session:compactArchive:restore', payload || {}),
    requestRuntimeCompact: (payload = {}) => ipcRenderer.invoke('session:requestRuntimeCompact', payload || {}),
    listCheckpoints: () => ipcRenderer.invoke('session:checkpoint:list'),
    reconcileCheckpoint: (payload = {}) => ipcRenderer.invoke('session:checkpoint:reconcile', payload || {}),
    resumeCheckpoint: (payload = {}) => ipcRenderer.invoke('session:checkpoint:resume', payload || {}),
    dismissCheckpoint: (payload = {}) => ipcRenderer.invoke('session:checkpoint:dismiss', payload || {}),
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('session:event', listener);
      return () => ipcRenderer.removeListener('session:event', listener);
    },
  }),
  // Phase E13: File Checkpoints frozen namespace (isolated checkpoint:event channel)
  checkpoints: Object.freeze({
    list: (payload = {}) => ipcRenderer.invoke('checkpoint:list', payload || {}),
    get: (payload = {}) => ipcRenderer.invoke('checkpoint:get', payload || {}),
    previewRestore: (payload = {}) => ipcRenderer.invoke('checkpoint:preview-restore', payload || {}),
    undo: (payload = {}) => ipcRenderer.invoke('checkpoint:undo', payload || {}),
    redo: (payload = {}) => ipcRenderer.invoke('checkpoint:redo', payload || {}),
    pin: (payload = {}) => ipcRenderer.invoke('checkpoint:pin', payload || {}),
    prune: (payload = {}) => ipcRenderer.invoke('checkpoint:prune', payload || {}),
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('checkpoint:event', listener);
      return () => ipcRenderer.removeListener('checkpoint:event', listener);
    },
  }),
  // Phase E14: Persistent multi-turn subagents frozen namespace (isolated subagent:event channel)
  subagents: Object.freeze({
    list: (payload = {}) => ipcRenderer.invoke('subagent:list', payload || {}),
    get: (payload = {}) => ipcRenderer.invoke('subagent:get', payload || {}),
    spawn: (payload = {}) => ipcRenderer.invoke('subagent:spawn', payload || {}),
    sendMessage: (payload = {}) => ipcRenderer.invoke('subagent:send-message', payload || {}),
    pause: (payload = {}) => ipcRenderer.invoke('subagent:pause', payload || {}),
    cancel: (payload = {}) => ipcRenderer.invoke('subagent:cancel', payload || {}),
    preflightResume: (payload = {}) => ipcRenderer.invoke('subagent:preflight-resume', payload || {}),
    resume: (payload = {}) => ipcRenderer.invoke('subagent:resume', payload || {}),
    claim: (payload = {}) => ipcRenderer.invoke('subagent:claim', payload || {}),
    listBatches: (payload = {}) => ipcRenderer.invoke('subagent:batch:list', payload || {}),
    getBatch: (payload = {}) => ipcRenderer.invoke('subagent:batch:get', payload || {}),
    mergePlan: (payload = {}) => ipcRenderer.invoke('subagent:batch:merge-plan', payload || {}),
    applyMergePlan: (payload = {}) => ipcRenderer.invoke('subagent:batch:apply-plan', payload || {}),
    prune: (payload = {}) => ipcRenderer.invoke('subagent:prune', payload || {}),
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('subagent:event', listener);
      return () => ipcRenderer.removeListener('subagent:event', listener);
    },
  }),
});
