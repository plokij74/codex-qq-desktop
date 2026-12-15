(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.E10TasksUi = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const KIND_LABELS = {
    background_process: '后台进程',
    background_fetch: '后台抓取',
    background_parse: '本地解析',
    verification: '验证任务',
    mcp_task: 'MCP 任务',
    ci_watch: 'CI 跟踪',
    pty_session: '交互终端',
  };

  const STATE_LABELS = {
    queued: '排队中',
    running: '运行中',
    cancelling: '取消中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    timed_out: '已超时',
  };

  const ACTIVE_STATES = new Set(['queued', 'running', 'cancelling']);

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatRelativeTime(ts) {
    if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diffSec < 60) return `${diffSec}s 前`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
    return `${Math.floor(diffSec / 3600)}h 前`;
  }

  function create(options = {}) {
    const api = options.api || (typeof window !== 'undefined' ? window.codex : null);
    const toast = typeof options.toast === 'function' ? options.toast : () => {};

    let container = null;
    let currentProjectPath = '';
    let filter = 'all'; // all | active | interrupted | remote | unread
    let tasks = [];
    let summary = { activeCount: 0, unreadCount: 0, interruptedCount: 0, remoteUncertainCount: 0, totalCount: 0 };
    let expandedLogs = new Map(); // taskId -> string
    let unsubscribe = null;
    let destroyed = false;

    async function refresh() {
      if (destroyed || !api?.tasks) return;
      try {
        const [listRes, sumRes] = await Promise.all([
          api.tasks.list({ projectPath: currentProjectPath || undefined }),
          api.tasks.summary(),
        ]);
        if (listRes?.ok && Array.isArray(listRes.tasks)) tasks = listRes.tasks;
        if (sumRes?.ok) summary = sumRes;
      } catch { /* ignore transient IPC error */ }
      render();
    }

    function filteredTasks() {
      return tasks.filter((t) => {
        if (filter === 'active') return ACTIVE_STATES.has(t.state);
        if (filter === 'interrupted') return t.state === 'interrupted' || t.recoveryState === 'interrupted';
        if (filter === 'remote') return t.remoteState === 'uncertain' || t.remoteState === 'orphaned';
        if (filter === 'unread') return Boolean(t.unread);
        return true;
      });
    }

    function renderBadges(task) {
      const badges = [];
      badges.push(`<span class="e10-badge e10-kind">${escapeHtml(KIND_LABELS[task.kind] || task.kind)}</span>`);
      badges.push(`<span class="e10-badge e10-state e10-state-${escapeHtml(task.state)}">${escapeHtml(STATE_LABELS[task.state] || task.state)}</span>`);
      if (task.state === 'interrupted' || task.recoveryState === 'interrupted') {
        badges.push('<span class="e10-badge e10-warn">重启中断 · 未自动重放</span>');
      }
      if (task.recoveryState === 'resumed_readonly') {
        badges.push('<span class="e10-badge e10-info">只读轮询已恢复</span>');
      }
      if (task.remoteState === 'uncertain' || task.remoteState === 'orphaned') {
        badges.push('<span class="e10-badge e10-warn">远端状态待核对</span>');
      }
      if (task.unread) {
        badges.push('<span class="e10-badge e10-unread">未读</span>');
      }
      if (task.claimState === 'unclaimed' && task.state === 'completed') {
        badges.push('<span class="e10-badge e10-info">待认领</span>');
      }
      if (task.claimState === 'claimed') {
        badges.push('<span class="e10-badge e10-muted">已认领</span>');
      }
      return badges.join(' ');
    }

    function renderActions(task) {
      const id = escapeHtml(task.taskId);
      const btns = [];
      if (ACTIVE_STATES.has(task.state)) {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="cancel" data-task-id="${id}">取消</button>`);
      }
      if (task.kind === 'background_process' || task.kind === 'verification' || task.kind === 'background_fetch' || task.kind === 'background_parse') {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="logs" data-task-id="${id}">${expandedLogs.has(task.taskId) ? '收起日志' : '日志'}</button>`);
      }
      if (task.state === 'completed' && task.claimState === 'unclaimed') {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="claim" data-task-id="${id}">认领结果</button>`);
      }
      if (task.remoteState === 'uncertain' || task.remoteState === 'orphaned') {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="recheck" data-task-id="${id}">核对状态</button>`);
      }
      if (task.unread) {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="ack" data-task-id="${id}">已读</button>`);
      }
      if (!ACTIVE_STATES.has(task.state)) {
        btns.push(`<button type="button" class="btn-xs" data-e10-action="dismiss" data-task-id="${id}">归档</button>`);
      }
      return btns.join(' ');
    }

    function render() {
      if (!container || destroyed) return;
      const visible = filteredTasks();
      const filterDefs = [
        ['all', `全部 (${tasks.length})`],
        ['active', `运行中 (${summary.activeCount || 0})`],
        ['interrupted', `已中断 (${summary.interruptedCount || 0})`],
        ['remote', `远端待核对 (${summary.remoteUncertainCount || 0})`],
        ['unread', `未读 (${summary.unreadCount || 0})`],
      ];

      container.innerHTML = `
        <div class="e10-tasks-panel">
          <div class="e10-tasks-toolbar" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px;">
            ${filterDefs.map(([key, label]) => `
              <button type="button" class="btn-xs ${filter === key ? 'active' : ''}" data-e10-filter="${key}">${escapeHtml(label)}</button>
            `).join('')}
            <button type="button" class="btn-xs" data-e10-refresh="1" style="margin-left:auto;">刷新</button>
          </div>
          ${visible.length === 0
            ? '<div class="work-empty">当前没有匹配的后台任务</div>'
            : `<div class="e10-tasks-list" style="display:flex;flex-direction:column;gap:8px;">
              ${visible.map((task) => {
                const logText = expandedLogs.get(task.taskId);
                return `
                  <div class="e10-task-card" data-task-id="${escapeHtml(task.taskId)}" style="border:1px solid var(--border, #333);border-radius:6px;padding:8px;">
                    <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
                      <strong style="font-size:12px;">${escapeHtml(task.title || task.taskId)}</strong>
                      <span style="font-size:11px;opacity:0.7;">${escapeHtml(formatRelativeTime(task.updatedAt || task.createdAt))}</span>
                    </div>
                    <div style="display:flex;flex-wrap:wrap;gap:4px;margin:4px 0;font-size:11px;">${renderBadges(task)}</div>
                    ${task.error ? `<div class="work-card-error" style="font-size:11px;margin:4px 0;">${escapeHtml(task.error)}</div>` : ''}
                    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">${renderActions(task)}</div>
                    ${logText !== undefined ? `<pre style="margin-top:6px;padding:6px;max-height:160px;overflow:auto;font-size:11px;background:rgba(0,0,0,0.2);border-radius:4px;white-space:pre-wrap;">${escapeHtml(logText || '(无日志输出)')}</pre>` : ''}
                  </div>
                `;
              }).join('')}
            </div>`
          }
        </div>
      `;

      container.querySelectorAll('[data-e10-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          filter = btn.dataset.e10Filter || 'all';
          render();
        });
      });
      container.querySelector('[data-e10-refresh]')?.addEventListener('click', () => { refresh(); });
      container.querySelectorAll('[data-e10-action]').forEach((btn) => {
        btn.addEventListener('click', () => handleAction(btn.dataset.e10Action, btn.dataset.taskId));
      });
    }

    async function handleAction(action, taskId) {
      if (!api?.tasks || !taskId) return;
      try {
        if (action === 'cancel') {
          const res = await api.tasks.cancel({ taskId });
          if (!res?.ok) toast(res?.error || '取消任务失败');
          else toast('任务已取消');
        } else if (action === 'logs') {
          if (expandedLogs.has(taskId)) {
            expandedLogs.delete(taskId);
            render();
            return;
          }
          const res = await api.tasks.logs({ taskId });
          expandedLogs.set(taskId, res?.ok ? (res.logs || '') : (res?.error || '读取日志失败'));
          render();
          return;
        } else if (action === 'claim') {
          const res = await api.tasks.claim({ taskId, claimant: 'renderer-ui' });
          if (!res?.ok) toast(res?.error || '认领结果失败');
          else toast(res.alreadyClaimed ? '该结果已被认领' : '已认领任务结果');
        } else if (action === 'recheck') {
          const res = await api.tasks.recheck({ taskId });
          if (!res?.ok) toast(res?.error || '核对远端状态失败');
          else toast('已核对任务状态');
        } else if (action === 'ack') {
          await api.tasks.ack({ taskId });
        } else if (action === 'dismiss') {
          await api.tasks.dismiss({ taskId });
          expandedLogs.delete(taskId);
        }
      } catch (err) {
        toast(err?.message || '操作失败');
      }
      await refresh();
    }

    function mount(el, opts = {}) {
      container = el || null;
      currentProjectPath = typeof opts.projectPath === 'string' ? opts.projectPath : '';
      if (!unsubscribe && api?.tasks?.onEvent) {
        unsubscribe = api.tasks.onEvent(() => {
          if (container && !destroyed) refresh();
        });
      }
      render();
      refresh();
    }

    function destroy() {
      destroyed = true;
      try { unsubscribe?.(); } catch {}
      unsubscribe = null;
      container = null;
      expandedLogs.clear();
    }

    return {
      mount,
      refresh,
      destroy,
      getState: () => ({ filter, tasks: [...tasks], summary: { ...summary } }),
    };
  }

  return { create, escapeHtml, KIND_LABELS, STATE_LABELS };
}));
