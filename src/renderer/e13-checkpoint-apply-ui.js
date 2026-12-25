'use strict';

(function expose(factory) {
  const api = Object.freeze(factory());
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.defineProperty(window, 'E13CheckpointApplyUi', { value: api, configurable: false });
}(function createModule() {
  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(ts) {
    if (!ts) return '-';
    try { return new Date(ts).toLocaleString(); } catch { return String(ts); }
  }

  function sourceLabel(src) {
    return ({
      agent_turn: 'Agent 对话',
      worktree_apply: 'Worktree 应用',
      undo_guard: '撤回保护',
      manual: '手动',
    })[src] || src || '未知';
  }

  function stateLabel(st) {
    return ({
      open: '进行中',
      committed: '已提交',
      aborted_needs_inspect: '中断待核对',
      undone: '已撤回',
      redone: '已重做',
    })[st] || st || '';
  }

  function create({
    document,
    api,
    getActiveProjectBindingId,
    getActiveSession,
    refreshWorktreeList,
    toast = () => {},
  } = {}) {
    let offEvent = null;
    let activeView = null;

    function getModalEls() {
      return {
        modal: document?.getElementById('e13-modal'),
        title: document?.getElementById('e13-modal-title'),
        body: document?.getElementById('e13-modal-body'),
        actions: document?.getElementById('e13-modal-actions'),
      };
    }

    function closeModal() {
      const { modal } = getModalEls();
      if (modal) modal.classList.add('hidden');
      activeView = null;
    }

    function openModal(titleText, bodyHtml, buttons = []) {
      const { modal, title, body, actions } = getModalEls();
      if (!modal || !title || !body || !actions) return null;
      title.textContent = titleText;
      body.innerHTML = bodyHtml;
      actions.innerHTML = '';
      for (const btn of buttons) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = btn.primary ? 'btn-primary' : 'btn-secondary';
        el.textContent = btn.label;
        if (btn.disabled) el.disabled = true;
        el.addEventListener('click', btn.onClick);
        actions.appendChild(el);
      }
      modal.classList.remove('hidden');
      return body;
    }

    async function ensureBindingId() {
      const token = await getActiveProjectBindingId?.();
      if (!token) {
        toast('当前会话未绑定有效项目目录');
        return '';
      }
      return token;
    }

    async function openRestoreConfirm(checkpointId, direction = 'undo') {
      const projectBindingId = await ensureBindingId();
      if (!projectBindingId || !api?.checkpoints?.previewRestore) return;
      const preview = await api.checkpoints.previewRestore({ projectBindingId, checkpointId, direction });
      if (!preview?.ok) {
        toast(preview?.error || '预检检查点失败');
        return;
      }
      const dirText = direction === 'redo' ? '重做' : '撤回';
      const warningsHtml = (preview.warnings || []).map((w) => `<div class="e13-warn">⚠ ${esc(w)}</div>`).join('');
      const conflictsHtml = preview.hasConflicts
        ? `<div class="e13-conflict-box">
             <div><strong>检测到 ${(preview.conflicts || []).length} 个外部修改冲突：</strong></div>
             <label class="e13-check"><input type="checkbox" id="e13-force-overwrite" /> 强制覆盖外部修改（系统会先自动创建撤回保护点）</label>
           </div>`
        : '';
      const rowsHtml = (preview.entries || []).map((entry) => {
        const disabled = !entry.restorable;
        const badge = entry.conflict ? '<span class="e13-tag is-error">外部冲突</span>'
          : !entry.restorable ? `<span class="e13-tag">${esc(entry.reason || '不可恢复')}</span>`
          : entry.preExistingDirty ? '<span class="e13-tag is-warn">原脏文件</span>' : '<span class="e13-tag is-ok">可恢复</span>';
        return `<label class="e13-row">
          <input type="checkbox" class="e13-restore-file" value="${esc(entry.path)}" ${disabled ? 'disabled' : 'checked'} />
          <span class="e13-op">${esc(entry.op)}</span>
          <span class="e13-path">${esc(entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path)}</span>
          ${badge}
        </label>`;
      }).join('');

      const body = openModal(
        `确认${dirText}检查点 ${checkpointId.slice(0, 14)}`,
        `${warningsHtml}${conflictsHtml}<div class="e13-list">${rowsHtml || '<div class="muted">没有可恢复的文件记录</div>'}</div>`,
        [
          { label: '返回列表', onClick: () => openCheckpointPanel(checkpointId) },
          {
            label: `确认${dirText}`,
            primary: true,
            disabled: !preview.canRestore,
            onClick: async () => {
              const selectedFiles = [...body.querySelectorAll('.e13-restore-file:checked')].map((el) => el.value);
              const force = Boolean(body.querySelector('#e13-force-overwrite')?.checked);
              if (!selectedFiles.length) { toast('请至少选择一个文件'); return; }
              const method = direction === 'redo' ? api.checkpoints.redo : api.checkpoints.undo;
              const session = getActiveSession?.();
              const res = await method({
                projectBindingId,
                checkpointId,
                files: selectedFiles,
                force,
                confirmed: true,
                sessionId: session?.id || '',
              });
              if (!res?.ok) {
                toast(res?.error || `${dirText}失败`);
                return;
              }
              toast(`${dirText}完成：恢复 ${(res.restored || []).length} 个文件`);
              await openCheckpointPanel(checkpointId);
            },
          },
        ]
      );
      activeView = { kind: 'confirm', checkpointId, direction };
    }

    async function openCheckpointPanel(highlightId = '') {
      const projectBindingId = await ensureBindingId();
      if (!projectBindingId || !api?.checkpoints?.list) return;
      const res = await api.checkpoints.list({ projectBindingId, limit: 100 });
      if (!res?.ok) {
        toast(res?.error || '读取文件检查点失败');
        return;
      }
      const items = res.checkpoints || [];
      const rowsHtml = items.length ? items.map((cp) => {
        const hi = highlightId && cp.checkpointId === highlightId ? ' is-highlight' : '';
        return `<div class="e13-cp-card${hi}" data-cp-id="${esc(cp.checkpointId)}">
          <div class="e13-cp-head">
            <strong>${esc(cp.label || cp.checkpointId)}</strong>
            <span class="e13-tag">${esc(sourceLabel(cp.source))}</span>
            <span class="e13-tag">${esc(stateLabel(cp.state))}</span>
            ${cp.pinned ? '<span class="e13-tag is-ok">已固定</span>' : ''}
          </div>
          <div class="muted e13-cp-meta">${esc(formatTime(cp.createdAt))} · ${cp.entryCount || 0} 个文件变更 · ${esc(cp.checkpointId)}</div>
          <div class="e13-cp-actions">
            <button type="button" class="btn-secondary" data-e13-undo="${esc(cp.checkpointId)}">预览并撤回</button>
            <button type="button" class="btn-secondary" data-e13-redo="${esc(cp.checkpointId)}">重做</button>
            <button type="button" class="btn-secondary" data-e13-pin="${esc(cp.checkpointId)}" data-pinned="${cp.pinned ? '1' : '0'}">${cp.pinned ? '取消固定' : '固定'}</button>
          </div>
        </div>`;
      }).join('') : '<div class="muted">当前项目还没有文件检查点。Agent 修改文件或应用 Worktree 补丁时会自动创建。</div>';

      const body = openModal('文件检查点与撤回时间线', `<div class="e13-cp-list">${rowsHtml}</div>`, [
        {
          label: '清理过期检查点',
          onClick: async () => {
            const pruned = await api.checkpoints.prune({ projectBindingId });
            if (!pruned?.ok) toast(pruned?.error || '清理失败');
            else toast(`已清理 ${pruned.removedCheckpoints || 0} 个过期检查点`);
            await openCheckpointPanel(highlightId);
          },
        },
        { label: '关闭', primary: true, onClick: closeModal },
      ]);
      activeView = { kind: 'checkpoints', highlightId };
      if (!body) return;
      body.querySelectorAll('[data-e13-undo]').forEach((btn) => btn.addEventListener('click', () => openRestoreConfirm(btn.dataset.e13Undo, 'undo')));
      body.querySelectorAll('[data-e13-redo]').forEach((btn) => btn.addEventListener('click', () => openRestoreConfirm(btn.dataset.e13Redo, 'redo')));
      body.querySelectorAll('[data-e13-pin]').forEach((btn) => btn.addEventListener('click', async () => {
        const pinned = btn.dataset.pinned !== '1';
        const r = await api.checkpoints.pin({ projectBindingId, checkpointId: btn.dataset.e13Pin, pinned });
        if (!r?.ok) toast(r?.error || '操作失败');
        await openCheckpointPanel(highlightId);
      }));
    }

    async function openGranularApplyModal(session, ref) {
      const projectBindingId = await ensureBindingId();
      if (!projectBindingId || !api?.inspectWorktreePatch) return;
      const inspected = await api.inspectWorktreePatch({ projectBindingId, resultId: ref.id });
      if (!inspected?.ok) {
        toast(inspected?.error || '解析隔离补丁失败');
        return;
      }
      const appliedFiles = new Set(inspected.appliedFiles || []);
      const discardedFiles = new Set(inspected.discardedFiles || []);
      const conflictByPath = new Map((inspected.conflictFiles || []).map((c) => [c.path, c]));
      const appliedHunks = inspected.appliedHunks || {};
      const discardedHunks = inspected.discardedHunks || {};

      const headerHtml = `<div class="e13-wt-banner">
        <span>状态：<strong>${esc(inspected.state)}</strong></span>
        ${inspected.baseDirty ? '<span class="e13-tag is-warn">基于脏工作区快照</span>' : ''}
        ${inspected.partialVerifyStatus && inspected.partialVerifyStatus !== 'none'
          ? `<span class="e13-tag ${inspected.partialVerifyStatus === 'passed' ? 'is-ok' : 'is-error'}">局部验证：${esc(inspected.partialVerifyStatus)}</span>`
          : ''}
      </div>`;

      const filesHtml = (inspected.files || []).map((file) => {
        const isApplied = appliedFiles.has(file.path);
        const isDiscarded = discardedFiles.has(file.path);
        const conflict = conflictByPath.get(file.path);
        const settled = isApplied || isDiscarded;
        const statusTag = conflict && conflict.status !== 'resolved'
          ? '<span class="e13-tag is-error">存在冲突</span>'
          : isApplied ? '<span class="e13-tag is-ok">已应用</span>'
          : isDiscarded ? '<span class="e13-tag">已丢弃</span>'
          : '<span class="e13-tag">待处理</span>';

        const conflictActions = conflict && conflict.status !== 'resolved'
          ? `<div class="e13-conflict-actions">
               <button type="button" class="btn-secondary" data-e13-resolve="${esc(file.path)}" data-strategy="ours">保留主工作区 (ours)</button>
               <button type="button" class="btn-secondary" data-e13-resolve="${esc(file.path)}" data-strategy="theirs">采用隔离改动 (theirs)</button>
             </div>`
          : '';

        const hunksHtml = !file.isBinary && (file.hunks || []).length
          ? `<div class="e13-hunks">${file.hunks.map((h) => {
              const hApp = (appliedHunks[file.path] || []).includes(h.hunkId);
              const hDisc = (discardedHunks[file.path] || []).includes(h.hunkId);
              const hSettled = settled || hApp || hDisc;
              return `<div class="e13-hunk">
                <label class="e13-check">
                  <input type="checkbox" class="e13-hunk-cb" data-file="${esc(file.path)}" value="${esc(h.hunkId)}" ${hSettled ? 'disabled' : 'checked'} />
                  <code>${esc(h.header)}</code>
                  ${hApp ? '<span class="e13-tag is-ok">已应用</span>' : hDisc ? '<span class="e13-tag">已丢弃</span>' : ''}
                </label>
                <pre class="e13-hunk-code">${esc((h.lines || []).slice(0, 14).join('\n'))}</pre>
              </div>`;
            }).join('')}</div>`
          : (file.isBinary ? '<div class="muted">二进制文件仅支持整文件选择，不支持 Hunk 级拆分。</div>' : '');

        return `<details class="e13-file-block" open>
          <summary>
            <input type="checkbox" class="e13-file-cb" value="${esc(file.path)}" ${settled ? 'disabled' : 'checked'} />
            <strong>${esc(file.path)}</strong>
            ${statusTag}
          </summary>
          ${conflictActions}
          ${hunksHtml}
        </details>`;
      }).join('');

      const collectSelection = (rootEl) => {
        const files = [];
        const hunks = {};
        for (const f of inspected.files || []) {
          const fcb = rootEl.querySelector(`.e13-file-cb[value="${CSS.escape(f.path)}"]`);
          const hCbs = [...rootEl.querySelectorAll(`.e13-hunk-cb[data-file="${CSS.escape(f.path)}"]:not(:disabled)`)];
          if (!hCbs.length) {
            if (fcb && !fcb.disabled && fcb.checked) files.push(f.path);
          } else {
            const checkedIds = hCbs.filter((cb) => cb.checked).map((cb) => cb.value);
            if (checkedIds.length === hCbs.length && fcb?.checked) files.push(f.path);
            else if (checkedIds.length > 0) hunks[f.path] = checkedIds;
          }
        }
        return { files, hunks };
      };

      const body = openModal(`逐文件 / Hunk 审阅 · ${ref.id.slice(0, 12)}`, `${headerHtml}<div class="e13-wt-files">${filesHtml}</div>`, [
        { label: '关闭', onClick: closeModal },
        ...(inspected.state === 'partially_applied' ? [{
          label: '运行局部验证',
          onClick: async () => {
            const v = await api.verifyWorktreePartial({ projectBindingId, resultId: ref.id });
            if (!v?.ok) toast(v?.error || '局部验证失败');
            else toast(`局部验证完成：${v.partialVerifyStatus}`);
            await refreshWorktreeList?.(session);
            await openGranularApplyModal(session, ref);
          },
        }] : []),
        {
          label: '丢弃选中项',
          onClick: async () => {
            const sel = collectSelection(body);
            if (!sel.files.length && !Object.keys(sel.hunks).length) { toast('请先选择要丢弃的文件或 Hunk'); return; }
            const r = await api.discardWorktreePartial({ projectBindingId, resultId: ref.id, files: sel.files, hunks: sel.hunks });
            if (!r?.ok) { toast(r?.error || '丢弃失败'); return; }
            toast('已丢弃选中变更');
            await refreshWorktreeList?.(session);
            closeModal();
          },
        },
        {
          label: '确认应用选中项 (3-way)',
          primary: true,
          onClick: async () => {
            const sel = collectSelection(body);
            if (!sel.files.length && !Object.keys(sel.hunks).length) { toast('请先选择要应用的文件或 Hunk'); return; }
            const r = await api.applyWorktreePartial({
              projectBindingId,
              resultId: ref.id,
              files: sel.files,
              hunks: sel.hunks,
              strategy: '3way',
              confirmed: true,
            });
            if (!r?.ok) { toast(r?.error || '局部应用失败'); return; }
            if (r.hasConflicts) toast(`已写入冲突标记，请在弹窗内或编辑器解决冲突`);
            else toast(`局部应用完成${r.checkpointId ? '（已自动创建撤回点）' : ''}`);
            await refreshWorktreeList?.(session);
            await openGranularApplyModal(session, { ...ref, ...(r.result || {}) });
          },
        },
      ]);
      activeView = { kind: 'granular', resultId: ref.id };
      if (!body) return;
      body.querySelectorAll('[data-e13-resolve]').forEach((btn) => btn.addEventListener('click', async () => {
        const filePath = btn.dataset.e13Resolve;
        const strategy = btn.dataset.strategy;
        const r = await api.resolveWorktreeConflict({
          projectBindingId,
          resultId: ref.id,
          filePath,
          strategy,
          confirmed: true,
        });
        if (!r?.ok) { toast(r?.error || '解决冲突失败'); return; }
        toast(`已解决冲突：${filePath} (${strategy})`);
        await refreshWorktreeList?.(session);
        await openGranularApplyModal(session, { ...ref, ...(r.result || {}) });
      }));
    }

    if (api?.checkpoints?.onEvent) {
      offEvent = api.checkpoints.onEvent((detail) => {
        if (!detail) return;
        if (detail.type === 'checkpoint:committed' && activeView?.kind === 'checkpoints') {
          openCheckpointPanel(activeView.highlightId).catch(() => {});
        }
      });
    }

    return {
      openCheckpointPanel,
      openRestoreConfirm,
      openGranularApplyModal,
      closeModal,
      destroy() {
        try { offEvent?.(); } catch { /* ignore */ }
        offEvent = null;
      },
    };
  }

  return { create };
}));
