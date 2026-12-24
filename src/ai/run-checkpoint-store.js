/**
 * Run Checkpoint Store & Side-Effect Reconciliation (Phase E12: G21)
 *
 * Persists lightweight sanitized run checkpoints under `<userDataPath>/run-checkpoints/<sessionId>.json`.
 *
 * Security & Recovery invariants:
 * - On startup hydration, any leftover `running` checkpoint whose pending high-risk tool
 *   stopped in `before_execute` transitions to `uncertain_side_effect`; otherwise `interrupted`.
 * - `reconcileCheckpoint` is strictly READ-ONLY (inspects git status / target file stat /
 *   background task store / binding fingerprint). It NEVER replays tools or modifies files.
 * - `buildResumeContext` refuses to produce a resume payload for `uncertain_side_effect`
 *   until read-only reconciliation has completed AND user explicitly confirmed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { redactSecrets } = require('./secret-manager');
const { stripSecrets } = require('./session-export');

const CHECKPOINT_STATUS = Object.freeze({
  RUNNING: 'running',
  INTERRUPTED: 'interrupted',
  UNCERTAIN_SIDE_EFFECT: 'uncertain_side_effect',
  COMPLETED: 'completed',
  DISMISSED: 'dismissed',
});

const HIGH_RISK_SIDE_EFFECT_TOOLS = new Set([
  'write_file',
  'search_replace',
  'delete_file',
  'run_terminal',
  'git_commit',
  'git_push',
  'git_checkout',
  'git_merge',
  'git_rebase',
  'git_reset',
]);

function safeFilename(sessionId) {
  const cleaned = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
  if (!cleaned) throw Object.assign(new Error('无效的 sessionId'), { code: 'CHECKPOINT_SESSION_INVALID' });
  return `${cleaned}.json`;
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function sanitizeCheckpoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cleaned = stripSecrets(raw);
  return {
    checkpointId: String(cleaned.checkpointId || `chk_${crypto.randomBytes(8).toString('hex')}`),
    sessionId: String(cleaned.sessionId || ''),
    runId: String(cleaned.runId || ''),
    status: Object.values(CHECKPOINT_STATUS).includes(cleaned.status) ? cleaned.status : CHECKPOINT_STATUS.RUNNING,
    turn: Math.max(0, Math.floor(Number(cleaned.turn) || 0)),
    projectPath: typeof cleaned.projectPath === 'string' ? cleaned.projectPath : '',
    bindingFingerprint: typeof cleaned.bindingFingerprint === 'string' ? cleaned.bindingFingerprint : '',
    compactArchiveId: typeof cleaned.compactArchiveId === 'string' ? cleaned.compactArchiveId : null,
    summary: redactSecrets(String(cleaned.summary || '')).slice(0, 2000),
    pendingTool: cleaned.pendingTool && typeof cleaned.pendingTool === 'object'
      ? {
          tool: String(cleaned.pendingTool.tool || ''),
          phase: cleaned.pendingTool.phase === 'before_execute' ? 'before_execute' : 'after_execute',
          targetPath: typeof cleaned.pendingTool.targetPath === 'string' ? cleaned.pendingTool.targetPath : '',
          argsSummary: redactSecrets(String(cleaned.pendingTool.argsSummary || '')).slice(0, 240),
          highRisk: Boolean(cleaned.pendingTool.highRisk || HIGH_RISK_SIDE_EFFECT_TOOLS.has(cleaned.pendingTool.tool)),
          recordedAt: Number(cleaned.pendingTool.recordedAt) || Date.now(),
        }
      : null,
    backgroundTaskIds: Array.isArray(cleaned.backgroundTaskIds)
      ? cleaned.backgroundTaskIds.map((id) => String(id)).slice(0, 32)
      : [],
    reconciledAt: Number.isFinite(cleaned.reconciledAt) ? cleaned.reconciledAt : null,
    reconcileReport: cleaned.reconcileReport && typeof cleaned.reconcileReport === 'object'
      ? stripSecrets(cleaned.reconcileReport)
      : null,
    updatedAt: Number.isFinite(cleaned.updatedAt) ? cleaned.updatedAt : Date.now(),
    createdAt: Number.isFinite(cleaned.createdAt) ? cleaned.createdAt : Date.now(),
  };
}

function readOnlyGitStatus(projectPath) {
  if (!projectPath || !fs.existsSync(projectPath)) {
    return { available: false, dirty: false, entries: [] };
  }
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1'], {
      cwd: projectPath,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const entries = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 100);
    return { available: true, dirty: entries.length > 0, entries };
  } catch {
    return { available: false, dirty: false, entries: [] };
  }
}

function createRunCheckpointStore({ userDataPath } = {}) {
  if (!userDataPath) throw new Error('userDataPath is required');
  const rootDir = path.join(userDataPath, 'run-checkpoints');

  function fileFor(sessionId) {
    return path.join(rootDir, safeFilename(sessionId));
  }

  function get(sessionId) {
    const fp = fileFor(sessionId);
    if (!fs.existsSync(fp)) return null;
    try {
      return sanitizeCheckpoint(JSON.parse(fs.readFileSync(fp, 'utf8')));
    } catch {
      return null;
    }
  }

  function save(checkpoint) {
    const clean = sanitizeCheckpoint({ ...checkpoint, updatedAt: Date.now() });
    if (!clean || !clean.sessionId) {
      throw Object.assign(new Error('检查点缺少 sessionId'), { code: 'CHECKPOINT_INVALID' });
    }
    atomicWriteJson(fileFor(clean.sessionId), clean);
    return clean;
  }

  function remove(sessionId) {
    const fp = fileFor(sessionId);
    if (!fs.existsSync(fp)) return false;
    try { fs.unlinkSync(fp); return true; } catch { return false; }
  }

  function list() {
    if (!fs.existsSync(rootDir)) return [];
    const results = [];
    for (const f of fs.readdirSync(rootDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const parsed = sanitizeCheckpoint(JSON.parse(fs.readFileSync(path.join(rootDir, f), 'utf8')));
        if (parsed) results.push(parsed);
      } catch { /* ignore */ }
    }
    return results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * Called once on app startup: transitions any leftover `running` checkpoints
   * into `uncertain_side_effect` (if stopped in high-risk `before_execute`) or `interrupted`.
   */
  function hydrateOnStartup() {
    const all = list();
    const updated = [];
    for (const cp of all) {
      if (cp.status !== CHECKPOINT_STATUS.RUNNING) continue;
      const isUncertain = Boolean(
        cp.pendingTool
        && cp.pendingTool.phase === 'before_execute'
        && (cp.pendingTool.highRisk || HIGH_RISK_SIDE_EFFECT_TOOLS.has(cp.pendingTool.tool))
      );
      const next = save({
        ...cp,
        status: isUncertain ? CHECKPOINT_STATUS.UNCERTAIN_SIDE_EFFECT : CHECKPOINT_STATUS.INTERRUPTED,
        reconciledAt: null,
        reconcileReport: null,
      });
      updated.push(next);
    }
    return updated;
  }

  /**
   * Pure READ-ONLY reconciliation of a checkpoint against disk/git/background tasks/binding.
   */
  function reconcile(sessionId, { projectPath, backgroundTaskStore, currentBindingFingerprint } = {}) {
    const cp = get(sessionId);
    if (!cp) {
      throw Object.assign(new Error('未找到对应的运行检查点'), { code: 'CHECKPOINT_NOT_FOUND' });
    }
    const effectiveProject = projectPath || cp.projectPath || '';
    const git = readOnlyGitStatus(effectiveProject);

    let targetFile = null;
    if (cp.pendingTool?.targetPath && effectiveProject) {
      const resolved = path.resolve(effectiveProject, cp.pendingTool.targetPath);
      const insideProject = resolved.startsWith(path.resolve(effectiveProject));
      if (insideProject) {
        try {
          const st = fs.statSync(resolved);
          targetFile = { path: cp.pendingTool.targetPath, exists: true, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          targetFile = { path: cp.pendingTool.targetPath, exists: false };
        }
      }
    }

    const tasks = [];
    if (backgroundTaskStore && typeof backgroundTaskStore.get === 'function') {
      for (const tid of cp.backgroundTaskIds || []) {
        try {
          const t = backgroundTaskStore.get(tid);
          if (t) tasks.push({ taskId: tid, status: t.status, kind: t.kind });
        } catch { /* ignore */ }
      }
    }

    const bindingDrifted = Boolean(
      currentBindingFingerprint
      && cp.bindingFingerprint
      && currentBindingFingerprint !== cp.bindingFingerprint
    );

    const report = {
      checkedAt: Date.now(),
      readOnly: true,
      bindingDrifted,
      git,
      targetFile,
      backgroundTasks: tasks,
      pendingTool: cp.pendingTool,
    };

    const next = save({
      ...cp,
      reconciledAt: report.checkedAt,
      reconcileReport: report,
    });

    return { checkpoint: next, report };
  }

  function dismiss(sessionId) {
    const cp = get(sessionId);
    if (!cp) return null;
    return save({ ...cp, status: CHECKPOINT_STATUS.DISMISSED });
  }

  /**
   * Build controlled resume context. Strictly blocks `uncertain_side_effect`
   * until read-only reconciliation has run AND user confirmed, and blocks on binding drift.
   */
  function buildResumeContext(sessionId, { confirmedReconcile = false, currentBindingFingerprint = '' } = {}) {
    const cp = get(sessionId);
    if (!cp) {
      throw Object.assign(new Error('未找到对应的运行检查点'), { code: 'CHECKPOINT_NOT_FOUND' });
    }
    if (cp.status === CHECKPOINT_STATUS.DISMISSED || cp.status === CHECKPOINT_STATUS.COMPLETED) {
      throw Object.assign(new Error('该检查点已关闭，无法续跑。'), { code: 'CHECKPOINT_CLOSED' });
    }
    if (currentBindingFingerprint && cp.bindingFingerprint && currentBindingFingerprint !== cp.bindingFingerprint) {
      throw Object.assign(new Error('项目或模型绑定已漂移，请重新核对或开启新分支后再继续。'), { code: 'CHECKPOINT_BINDING_DRIFT' });
    }
    if (cp.status === CHECKPOINT_STATUS.UNCERTAIN_SIDE_EFFECT) {
      if (!cp.reconciledAt || !cp.reconcileReport) {
        throw Object.assign(new Error('存在不确定副作用，必须先执行只读核对后才能续跑。'), { code: 'CHECKPOINT_RECONCILE_REQUIRED' });
      }
      if (!confirmedReconcile) {
        throw Object.assign(new Error('请先确认只读核对结果，再决定是否续跑。'), { code: 'CHECKPOINT_CONFIRM_REQUIRED' });
      }
    }

    const lines = [
      `【恢复上下文 · 来自中断运行 ${cp.runId || cp.checkpointId} (Turn ${cp.turn})】`,
      '注意：不要静默重放中断前可能已落地的写操作或终端命令；请基于当前工作区实际状态继续后续未完成步骤。',
    ];
    if (cp.summary) lines.push(`上次进度摘要：${cp.summary}`);
    if (cp.pendingTool) {
      lines.push(`中断前待定工具：${cp.pendingTool.tool} (${cp.pendingTool.phase}) ${cp.pendingTool.targetPath || cp.pendingTool.argsSummary || ''}`);
    }
    if (cp.reconcileReport?.git?.available) {
      lines.push(`只读核对 Git 状态：${cp.reconcileReport.git.dirty ? `有 ${cp.reconcileReport.git.entries.length} 处改动` : '工作区干净'}`);
    }

    return {
      checkpointId: cp.checkpointId,
      sessionId: cp.sessionId,
      replayTools: false,
      resumePrompt: lines.join('\n'),
      compactArchiveId: cp.compactArchiveId,
    };
  }

  return {
    get,
    save,
    remove,
    list,
    hydrateOnStartup,
    reconcile,
    dismiss,
    buildResumeContext,
    rootDir,
  };
}

module.exports = {
  CHECKPOINT_STATUS,
  HIGH_RISK_SIDE_EFFECT_TOOLS,
  createRunCheckpointStore,
};
