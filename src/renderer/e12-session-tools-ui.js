(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.E12SessionToolsUi = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatLineageBadge(lineage) {
    if (!lineage || typeof lineage !== 'object') return '';
    const map = {
      import: '导入会话',
      duplicate: '会话副本',
      branch: '消息分支',
      archive_restore: '归档恢复',
    };
    const label = map[lineage.kind];
    if (!label) return '';
    const ref = lineage.parentMessageId
      ? ` · 起点 ${String(lineage.parentMessageId).slice(0, 14)}`
      : (lineage.parentSessionId ? ` · 来源 ${String(lineage.parentSessionId).slice(0, 14)}` : '');
    return `${label}${ref}`;
  }

  function formatSearchHitMeta(hit) {
    if (!hit || typeof hit !== 'object') return '';
    const sourceLabel = hit.source === 'compact_archive' ? '压缩归档' : '当前消息';
    const roleLabel = hit.role === 'user' ? '用户' : (hit.role === 'assistant' ? '助手' : (hit.role || '消息'));
    const timeLabel = Number.isFinite(hit.timestamp) && hit.timestamp > 0
      ? new Date(hit.timestamp).toLocaleString('zh-CN', { hour12: false })
      : '';
    return [sourceLabel, roleLabel, hit.partType || 'text', timeLabel].filter(Boolean).join(' · ');
  }

  function formatCheckpointBanner(cp) {
    if (!cp || typeof cp !== 'object') return null;
    if (cp.status !== 'interrupted' && cp.status !== 'uncertain_side_effect') return null;
    const isUncertain = cp.status === 'uncertain_side_effect';
    const reconciled = Boolean(cp.reconciledAt && cp.reconcileReport);
    const toolName = cp.pendingTool?.tool ? `（工具 ${cp.pendingTool.tool}）` : '';
    const text = isUncertain
      ? (reconciled
          ? `上次运行在高危操作前中断${toolName}，已完成只读核对；请确认核对结果后再续跑。`
          : `上次运行在高危操作前中断${toolName}，存在不确定副作用；请先执行只读核对，严禁自动重放。`)
      : `上次运行在第 ${cp.turn || 0} 轮意外中断，可先只读核对工作区状态或直接填入续跑提示。`;
    return {
      status: cp.status,
      isUncertain,
      reconciled,
      canResumeDirectly: !isUncertain || reconciled,
      text,
      reconcileSummary: reconciled
        ? (cp.reconcileReport?.git?.available
            ? (cp.reconcileReport.git.dirty ? `Git 改动 ${cp.reconcileReport.git.entries?.length || 0} 项` : 'Git 工作区干净')
            : '非 Git 目录或未检测到改动')
        : '',
    };
  }

  function buildImportPreviewModel(preview) {
    if (!preview || typeof preview !== 'object') return null;
    const summary = preview.sessionSummary || {};
    const conflicts = preview.conflicts || {};
    const att = preview.attachmentsSummary || {};
    const conflictText = conflicts.hasIdConflict
      ? (conflicts.conflictingSessionActive
          ? '存在同 ID 冲突且目标会话正在运行（禁止覆盖，仅可复制为新会话或跳过）'
          : '存在同 ID 会话冲突，默认复制为新会话，也可选择覆盖或跳过')
      : (conflicts.hasContentDuplicate ? '检测到相同内容指纹的已有会话' : '无冲突');
    return {
      previewId: preview.previewId || '',
      title: summary.title || '未命名会话',
      version: preview.version || 1,
      attachmentMode: preview.attachmentMode || 'metadata_only',
      messageCount: Number(summary.messageCount) || 0,
      compactSummaryCount: Number(summary.compactSummaryCount) || 0,
      conflictText,
      canReplace: Boolean(conflicts.hasIdConflict && !conflicts.conflictingSessionActive),
      hasConflict: Boolean(conflicts.hasIdConflict || conflicts.hasContentDuplicate),
      bundleItemCount: Number(att.bundleItemCount) || 0,
      unavailableAttachmentCount: Number(att.unavailableAttachmentCount) || 0,
      warnings: Array.isArray(preview.warnings) ? preview.warnings : [],
    };
  }

  function create({
    document: doc,
    api,
    getSessions = () => [],
    getActiveSession = () => null,
    getProject = () => null,
    getCurrentBindingFingerprint = () => '',
    switchSession = () => {},
    upsertImportedSession = () => {},
    addBranchedSession = () => {},
    replaceSessionMessages = () => {},
    fillComposer = () => {},
    isSessionRunning = () => false,
    toast = () => {},
  } = {}) {
    const sessionsApi = api?.sessions;
    const checkpointsBySession = new Map();
    let unsubEvent = null;

    function getModalEls() {
      if (!doc) return null;
      const modal = doc.getElementById('e12-modal');
      if (!modal) return null;
      return {
        modal,
        title: doc.getElementById('e12-modal-title'),
        body: doc.getElementById('e12-modal-body'),
        actions: doc.getElementById('e12-modal-actions'),
      };
    }

    function closeModal() {
      const els = getModalEls();
      if (!els) return;
      els.modal.classList.add('hidden');
      if (els.body) els.body.innerHTML = '';
      if (els.actions) els.actions.innerHTML = '';
    }

    function openModal(titleText, bodyHtml, actionsHtml) {
      const els = getModalEls();
      if (!els) return null;
      if (els.title) els.title.textContent = titleText;
      if (els.body) els.body.innerHTML = bodyHtml;
      if (els.actions) els.actions.innerHTML = actionsHtml;
      els.modal.classList.remove('hidden');
      return els;
    }

    function renderLineageBadge(session) {
      const el = doc?.getElementById('e12-lineage-badge');
      if (!el) return;
      const text = formatLineageBadge(session?.lineage);
      if (!text) {
        el.textContent = '';
        el.classList.add('hidden');
        return;
      }
      el.textContent = text;
      el.classList.remove('hidden');
    }

    function renderCheckpointBanner(session) {
      const el = doc?.getElementById('e12-checkpoint-banner');
      if (!el) return;
      const cp = session?.id ? checkpointsBySession.get(session.id) : null;
      const view = formatCheckpointBanner(cp);
      if (!view) {
        el.innerHTML = '';
        el.classList.add('hidden');
        return;
      }
      el.classList.remove('hidden');
      el.classList.toggle('is-uncertain', view.isUncertain);
      el.innerHTML =
        `<div class="e12-banner-text">${escapeHtml(view.text)}${view.reconcileSummary ? ` <span class="muted">(${escapeHtml(view.reconcileSummary)})</span>` : ''}</div>` +
        `<div class="e12-banner-actions">` +
        `<button type="button" class="mini-btn" data-e12-cp="reconcile">只读核对</button>` +
        `<button type="button" class="mini-btn" data-e12-cp="resume" ${view.canResumeDirectly ? '' : 'disabled'}>填入续跑提示</button>` +
        `<button type="button" class="mini-btn" data-e12-cp="dismiss">忽略</button>` +
        `</div>`;

      el.querySelector('[data-e12-cp="reconcile"]')?.addEventListener('click', () => {
        reconcileActiveCheckpoint(session).catch((e) => toast(e?.message || String(e)));
      });
      el.querySelector('[data-e12-cp="resume"]')?.addEventListener('click', () => {
        resumeActiveCheckpoint(session).catch((e) => toast(e?.message || String(e)));
      });
      el.querySelector('[data-e12-cp="dismiss"]')?.addEventListener('click', () => {
        dismissActiveCheckpoint(session).catch((e) => toast(e?.message || String(e)));
      });
    }

    async function refreshCheckpoints() {
      if (!sessionsApi?.listCheckpoints) return;
      const res = await sessionsApi.listCheckpoints();
      if (!res?.ok || !Array.isArray(res.checkpoints)) return;
      checkpointsBySession.clear();
      for (const cp of res.checkpoints) {
        if (cp?.sessionId) checkpointsBySession.set(cp.sessionId, cp);
      }
      renderCheckpointBanner(getActiveSession());
    }

    async function reconcileActiveCheckpoint(session) {
      if (!sessionsApi?.reconcileCheckpoint || !session?.id) return;
      const proj = getProject(session);
      const res = await sessionsApi.reconcileCheckpoint({
        sessionId: session.id,
        projectPath: proj?.path || '',
        currentBindingFingerprint: getCurrentBindingFingerprint(session) || '',
      });
      if (!res?.ok) {
        toast('核对失败：' + (res?.error || '未知错误'));
        return;
      }
      checkpointsBySession.set(session.id, res.checkpoint);
      renderCheckpointBanner(session);
      toast(res.report?.bindingDrifted ? '核对完成：检测到项目或模型绑定已变化' : '只读核对完成（未修改任何文件）');
    }

    async function resumeActiveCheckpoint(session) {
      if (!sessionsApi?.resumeCheckpoint || !session?.id) return;
      const cp = checkpointsBySession.get(session.id);
      const confirmedReconcile = Boolean(cp?.reconciledAt);
      const res = await sessionsApi.resumeCheckpoint({
        sessionId: session.id,
        confirmedReconcile,
        currentBindingFingerprint: getCurrentBindingFingerprint(session) || '',
      });
      if (!res?.ok) {
        toast(res?.error || '无法生成续跑上下文');
        return;
      }
      fillComposer(res.resumePrompt || '');
      toast('已将续跑上下文填入输入框，请确认后手动发送（不会自动重放高危工具）');
    }

    async function dismissActiveCheckpoint(session) {
      if (!sessionsApi?.dismissCheckpoint || !session?.id) return;
      const res = await sessionsApi.dismissCheckpoint({ sessionId: session.id });
      if (res?.ok) {
        checkpointsBySession.delete(session.id);
        renderCheckpointBanner(session);
        toast('已忽略该中断检查点');
      }
    }

    async function openExportBundleConfirm(session) {
      if (!sessionsApi?.export || !session) return;
      const els = openModal(
        '导出会话与附件包（需确认）',
        `<p>将导出脱敏后的会话 v2 JSON 及应用管理的文本/图片副本（上限 32 项 / 16 MiB，不读取外部本机原路径）。</p>` +
        `<label class="e12-check-row"><input type="checkbox" id="e12-bundle-confirm-chk" /> 我确认导出包内可能包含会话附件副本，并妥善保管导出文件。</label>`,
        `<button type="button" class="btn-secondary" id="e12-modal-cancel">取消</button>` +
        `<button type="button" class="btn-primary" id="e12-bundle-export-go" disabled>确认导出附件包</button>`
      );
      if (!els) return;
      const chk = doc.getElementById('e12-bundle-confirm-chk');
      const go = doc.getElementById('e12-bundle-export-go');
      doc.getElementById('e12-modal-cancel')?.addEventListener('click', closeModal);
      chk?.addEventListener('change', () => { if (go) go.disabled = !chk.checked; });
      go?.addEventListener('click', async () => {
        go.disabled = true;
        const res = await sessionsApi.export({
          format: 'bundle',
          includeAttachmentsConfirmed: true,
          session: JSON.parse(JSON.stringify(session)),
        });
        closeModal();
        if (res?.canceled) return;
        if (!res?.ok) { toast('导出附件包失败：' + (res?.error || '未知错误')); return; }
        toast(`已导出附件包：${res.path}`);
      });
    }

    async function openImportFlow() {
      if (!sessionsApi?.importPreview || !sessionsApi?.importCommit) return;
      const existingSessions = getSessions().map((s) => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        identityType: s.identityType,
        contentFingerprint: s.contentFingerprint || null,
        active: isSessionRunning(s.id),
      }));
      const preview = await sessionsApi.importPreview({ existingSessions });
      if (preview?.canceled) return;
      if (!preview?.ok) {
        toast('导入预览失败：' + (preview?.error || '文件无效'));
        return;
      }
      const model = buildImportPreviewModel(preview);
      const warnHtml = model.warnings.length
        ? `<ul class="e12-warn-list">${model.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`
        : '';
      const els = openModal(
        '导入会话预览（零权限恢复）',
        `<div class="e12-kv"><strong>标题：</strong>${escapeHtml(model.title)}</div>` +
        `<div class="e12-kv"><strong>版本 / 模式：</strong>v${model.version} · ${escapeHtml(model.attachmentMode)}</div>` +
        `<div class="e12-kv"><strong>消息数：</strong>${model.messageCount}（含摘要 ${model.compactSummaryCount}）</div>` +
        `<div class="e12-kv"><strong>附件包：</strong>可恢复 ${model.bundleItemCount} 项，降级/仅元信息 ${model.unavailableAttachmentCount} 项</div>` +
        `<div class="e12-kv"><strong>冲突检测：</strong>${escapeHtml(model.conflictText)}</div>` +
        `<label class="field"><span>冲突处理策略</span><select id="e12-import-strategy">` +
        `<option value="copy_new_id" selected>复制为新会话（推荐）</option>` +
        `<option value="skip">若冲突则跳过</option>` +
        (model.canReplace ? `<option value="replace">覆盖同 ID 会话</option>` : '') +
        `</select></label>` +
        (model.bundleItemCount > 0 ? `<label class="e12-check-row"><input type="checkbox" id="e12-import-restore-att" checked /> 恢复附件包到新隔离命名空间</label>` : '') +
        warnHtml,
        `<button type="button" class="btn-secondary" id="e12-modal-cancel">取消</button>` +
        `<button type="button" class="btn-primary" id="e12-import-commit-go">确认导入</button>`
      );
      if (!els) return;
      doc.getElementById('e12-modal-cancel')?.addEventListener('click', closeModal);
      doc.getElementById('e12-import-commit-go')?.addEventListener('click', async () => {
        const strategy = doc.getElementById('e12-import-strategy')?.value || 'copy_new_id';
        const restoreAtt = doc.getElementById('e12-import-restore-att')
          ? doc.getElementById('e12-import-restore-att').checked
          : true;
        const committed = await sessionsApi.importCommit({
          previewId: model.previewId,
          conflictStrategy: strategy,
          restoreAttachments: restoreAtt,
        });
        closeModal();
        if (!committed?.ok) {
          toast('导入失败：' + (committed?.error || '未知错误'));
          return;
        }
        if (committed.skipped) {
          toast('已按策略跳过冲突会话');
          return;
        }
        if (committed.session) {
          upsertImportedSession(committed.session, committed.replacedSessionId || null);
          switchSession(committed.session.id);
          toast(`已导入会话「${committed.session.title}」（零权限，未绑定目录）`);
        }
      });
    }

    async function duplicateSession(session) {
      if (!sessionsApi?.duplicate || !session) return;
      const res = await sessionsApi.duplicate({ session: JSON.parse(JSON.stringify(session)) });
      if (!res?.ok || !res.session) {
        toast('复制会话失败：' + (res?.error || '未知错误'));
        return;
      }
      addBranchedSession(res.session);
      switchSession(res.session.id);
      toast(`已复制会话：${res.session.title}`);
    }

    async function branchFromMessage(session, messageId) {
      if (!sessionsApi?.branch || !session || !messageId) return;
      const res = await sessionsApi.branch({
        session: JSON.parse(JSON.stringify(session)),
        branchAtMessageId: messageId,
      });
      if (!res?.ok || !res.session) {
        toast('创建分支失败：' + (res?.error || '未知错误'));
        return;
      }
      addBranchedSession(res.session);
      switchSession(res.session.id);
      toast(`已从此消息创建分支：${res.session.title}`);
    }

    async function openArchivePanel(session, focusArchiveId) {
      if (!sessionsApi?.listCompactArchives || !session?.id) return;
      const listRes = await sessionsApi.listCompactArchives({ sessionId: session.id });
      if (!listRes?.ok) {
        toast('读取归档失败：' + (listRes?.error || '未知错误'));
        return;
      }
      const archives = Array.isArray(listRes.archives) ? listRes.archives : [];
      const rowsHtml = archives.length
        ? archives.map((a) => {
            const activeCls = focusArchiveId && focusArchiveId === a.archiveId ? ' is-highlight' : '';
            const ts = a.createdAt ? new Date(a.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
            return `<div class="e12-archive-row${activeCls}" data-archive-id="${escapeHtml(a.archiveId)}">` +
              `<div class="e12-archive-head"><strong>${escapeHtml(a.compactMode || 'manual')}</strong> · ${a.messageCount || 0} 条原始消息 · <span class="muted">${escapeHtml(ts)}</span></div>` +
              `<div class="e12-archive-summary">${escapeHtml(String(a.summaryPreview || a.summary || '').slice(0, 180))}</div>` +
              `<div class="e12-archive-ops">` +
              `<button type="button" class="mini-btn" data-restore-mode="branch_restore" data-aid="${escapeHtml(a.archiveId)}">恢复为新分支（安全）</button>` +
              `<button type="button" class="mini-btn" data-restore-mode="replace_if_idle" data-aid="${escapeHtml(a.archiveId)}">空闲时原地恢复</button>` +
              `</div></div>`;
          }).join('')
        : '<p class="muted">当前会话暂无压缩归档。</p>';

      const els = openModal(
        `压缩归档 · ${session.title || ''}`,
        `<div class="e12-archive-list">${rowsHtml}</div>`,
        `<button type="button" class="btn-secondary" id="e12-modal-cancel">关闭</button>`
      );
      if (!els) return;
      doc.getElementById('e12-modal-cancel')?.addEventListener('click', closeModal);
      els.body.querySelectorAll('[data-restore-mode]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const aid = btn.getAttribute('data-aid');
          const mode = btn.getAttribute('data-restore-mode');
          const res = await sessionsApi.restoreCompactArchive({
            session: JSON.parse(JSON.stringify(session)),
            archiveId: aid,
            mode,
          });
          if (!res?.ok) {
            toast('归档恢复失败：' + (res?.error || '未知错误'));
            return;
          }
          closeModal();
          if (res.mode === 'branch_restore' && res.session) {
            addBranchedSession(res.session);
            switchSession(res.session.id);
            toast(`已从归档恢复新分支（${res.restoredCount} 条消息）`);
          } else if (res.mode === 'replace_if_idle' && Array.isArray(res.messages)) {
            replaceSessionMessages(session.id, res.messages);
            toast(`已在空闲状态原地恢复 ${res.restoredCount} 条消息`);
          }
        });
      });
    }

    function openSearchPanel(initialQuery = '') {
      if (!sessionsApi?.search) return;
      const els = openModal(
        '全文搜索（含压缩归档）',
        `<div class="e12-search-bar">` +
        `<input type="search" id="e12-search-input" placeholder="输入关键词（多词按 AND 匹配）..." value="${escapeHtml(initialQuery)}" />` +
        `<select id="e12-search-role"><option value="">全部角色</option><option value="user">用户</option><option value="assistant">助手</option></select>` +
        `<label class="e12-check-inline"><input type="checkbox" id="e12-search-archives" checked /> 包含压缩归档</label>` +
        `<button type="button" class="btn-primary" id="e12-search-run">搜索</button>` +
        `</div><div id="e12-search-results" class="e12-search-results"><p class="muted">输入关键词后点击搜索。</p></div>`,
        `<button type="button" class="btn-secondary" id="e12-modal-cancel">关闭</button>`
      );
      if (!els) return;
      doc.getElementById('e12-modal-cancel')?.addEventListener('click', closeModal);
      const input = doc.getElementById('e12-search-input');
      const roleSel = doc.getElementById('e12-search-role');
      const archChk = doc.getElementById('e12-search-archives');
      const resultsEl = doc.getElementById('e12-search-results');

      async function runSearch() {
        const q = String(input?.value || '').trim();
        if (!q) {
          if (resultsEl) resultsEl.innerHTML = '<p class="muted">请输入关键词。</p>';
          return;
        }
        const res = await sessionsApi.search({
          sessions: JSON.parse(JSON.stringify(getSessions())),
          query: q,
          includeArchives: archChk ? archChk.checked : true,
          filters: roleSel?.value ? { role: roleSel.value } : {},
          limit: 50,
        });
        if (!res?.ok) {
          if (resultsEl) resultsEl.innerHTML = `<p class="muted">搜索失败：${escapeHtml(res?.error || '')}</p>`;
          return;
        }
        const hits = Array.isArray(res.hits) ? res.hits : [];
        if (!hits.length) {
          if (resultsEl) resultsEl.innerHTML = '<p class="muted">未找到匹配结果。</p>';
          return;
        }
        resultsEl.innerHTML = hits.map((h, i) => (
          `<button type="button" class="e12-search-hit" data-hit-idx="${i}">` +
          `<div class="e12-hit-head"><strong>${escapeHtml(h.sessionTitle || h.sessionId)}</strong> <span class="muted">${escapeHtml(formatSearchHitMeta(h))}</span></div>` +
          `<div class="e12-hit-snippet">${escapeHtml(h.snippet || '')}</div>` +
          `</button>`
        )).join('');
        resultsEl.querySelectorAll('[data-hit-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const hit = hits[Number(btn.getAttribute('data-hit-idx'))];
            if (!hit) return;
            closeModal();
            switchSession(hit.sessionId);
            if (hit.source === 'compact_archive' && hit.archiveId) {
              const target = getSessions().find((s) => s.id === hit.sessionId);
              if (target) openArchivePanel(target, hit.archiveId).catch(() => {});
            } else if (hit.messageId && doc) {
              setTimeout(() => {
                const msgEl = doc.querySelector(`[data-msg-id="${hit.messageId.replace(/"/g, '')}"]`);
                msgEl?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
              }, 30);
            }
          });
        });
      }

      doc.getElementById('e12-search-run')?.addEventListener('click', () => runSearch().catch(() => {}));
      input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch().catch(() => {}); });
      input?.focus();
      if (initialQuery) runSearch().catch(() => {});
    }

    async function queueRuntimeCompact(session) {
      if (!sessionsApi?.requestRuntimeCompact || !session?.id) return false;
      const res = await sessionsApi.requestRuntimeCompact({ sessionId: session.id });
      if (!res?.ok) {
        toast('运行中压缩排队失败：' + (res?.error || '未知错误'));
        return false;
      }
      toast(res.message || '已排队运行中压缩，将在下一个安全轮次边界执行');
      return true;
    }

    function bindStaticButtons() {
      if (!doc) return;
      doc.getElementById('btn-import-session')?.addEventListener('click', () => {
        openImportFlow().catch((e) => toast(e?.message || String(e)));
      });
      doc.getElementById('btn-export-bundle')?.addEventListener('click', () => {
        openExportBundleConfirm(getActiveSession()).catch((e) => toast(e?.message || String(e)));
      });
      doc.getElementById('btn-fulltext-search')?.addEventListener('click', () => openSearchPanel(''));
      doc.getElementById('btn-compact-archives')?.addEventListener('click', () => {
        openArchivePanel(getActiveSession()).catch((e) => toast(e?.message || String(e)));
      });
      doc.getElementById('e12-modal')?.addEventListener('click', (e) => {
        if (e.target?.id === 'e12-modal') closeModal();
      });
    }

    if (sessionsApi?.onEvent) {
      unsubEvent = sessionsApi.onEvent((ev) => {
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'runtime-compacted') {
          toast(`运行中安全压缩完成：已折叠 ${ev.compactedCount || 0} 条历史消息并归档`);
        } else if (ev.type === 'checkpoint-updated' || ev.type === 'checkpoint-reconciled' || ev.type === 'checkpoint-dismissed') {
          refreshCheckpoints().catch(() => {});
        }
      });
    }

    bindStaticButtons();
    refreshCheckpoints().catch(() => {});

    return {
      onSessionChanged(session) {
        renderLineageBadge(session);
        renderCheckpointBanner(session);
      },
      duplicateSession,
      branchFromMessage,
      openArchivePanel,
      openSearchPanel,
      openImportFlow,
      openExportBundleConfirm,
      queueRuntimeCompact,
      refreshCheckpoints,
      closeModal,
      destroy() {
        if (typeof unsubEvent === 'function') { unsubEvent(); unsubEvent = null; }
      },
    };
  }

  return {
    formatLineageBadge,
    formatSearchHitMeta,
    formatCheckpointBanner,
    buildImportPreviewModel,
    create,
  };
});
