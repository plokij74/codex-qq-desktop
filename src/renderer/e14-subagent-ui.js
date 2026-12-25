'use strict';

(function expose(factory) {
  const api = Object.freeze(factory());
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.defineProperty(window, 'E14SubagentUi', { value: api, configurable: false });
}(function createModule() {
  const STATE_LABELS = Object.freeze({
    queued: '排队中',
    running: '运行中',
    paused: '已暂停',
    interrupted_needs_resume: '中断待恢复',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
  });

  function stateLabel(st) {
    return STATE_LABELS[st] || st || '未知';
  }

  function formatTime(ts) {
    if (!ts) return '-';
    try { return new Date(ts).toLocaleString(); } catch { return String(ts); }
  }

  function el(doc, tag, opts = {}, children = []) {
    const node = doc.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.text != null) node.textContent = String(opts.text);
    if (opts.type) node.type = opts.type;
    if (opts.placeholder) node.placeholder = opts.placeholder;
    if (opts.title) node.title = opts.title;
    if (opts.value != null) node.value = String(opts.value);
    if (opts.disabled) node.disabled = true;
    if (opts.onClick) node.addEventListener('click', opts.onClick);
    for (const child of children) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function create({
    document: doc,
    api,
    getActiveProjectPath,
    getActiveSession,
    toast = () => {},
  } = {}) {
    const subagentsApi = api?.subagents || null;
    let isOpen = false;
    let selectedSubagentId = null;
    let selectedBatchId = null;
    let activeTab = 'agents'; // 'agents' | 'batches'
    let unsubscribe = null;

    function getModalEls() {
      return {
        modal: doc?.getElementById?.('e14-modal') || null,
        title: doc?.getElementById?.('e14-modal-title') || null,
        body: doc?.getElementById?.('e14-modal-body') || null,
        actions: doc?.getElementById?.('e14-modal-actions') || null,
      };
    }

    function currentContext() {
      const session = typeof getActiveSession === 'function' ? getActiveSession() : null;
      const projectPath = typeof getActiveProjectPath === 'function' ? getActiveProjectPath() : '';
      return {
        sessionId: session?.id || '',
        projectPath: String(projectPath || ''),
      };
    }

    function close() {
      const { modal } = getModalEls();
      isOpen = false;
      if (modal) modal.classList.add('hidden');
    }

    async function renderAgentsTab(container) {
      const ctx = currentContext();
      const res = await subagentsApi.list({ projectPath: ctx.projectPath });
      const items = Array.isArray(res?.items) ? res.items : [];

      if (items.length === 0) {
        container.appendChild(el(doc, 'div', { className: 'e14-empty', text: '暂无持久化子 Agent 记录。' }));
        return;
      }

      const listEl = el(doc, 'div', { className: 'e14-list' });
      for (const item of items) {
        const isSelected = item.subagentId === selectedSubagentId;
        const badgeText = `${item.kind === 'implement' ? 'Implement' : 'Explore'} · ${stateLabel(item.state)}`;
        const metaText = `轮次 ${item.turnCount || 0} · 更新 ${formatTime(item.updatedAt)}${item.claimState === 'unclaimed' ? ' · 未认领' : ''}`;
        const row = el(doc, 'div', {
          className: `e14-item${isSelected ? ' is-selected' : ''}`,
          onClick: () => {
            selectedSubagentId = item.subagentId;
            refresh().catch((e) => toast(e?.message || String(e)));
          },
        }, [
          el(doc, 'div', { className: 'e14-item-title', text: item.title || item.subagentId }),
          el(doc, 'div', { className: 'e14-item-meta', text: `${badgeText} · ${metaText}` }),
        ]);
        listEl.appendChild(row);
      }
      container.appendChild(listEl);

      if (selectedSubagentId) {
        await renderAgentDetail(container, selectedSubagentId);
      }
    }

    async function renderAgentDetail(container, subagentId) {
      const ctx = currentContext();
      const res = await subagentsApi.get({ projectPath: ctx.projectPath, subagentId });
      if (!res?.ok || !res.record) return;
      const rec = res.record;

      const detail = el(doc, 'div', { className: 'e14-detail' });
      detail.appendChild(el(doc, 'h4', { text: `${rec.title || rec.subagentId} (${stateLabel(rec.state)})` }));
      detail.appendChild(el(doc, 'div', {
        className: 'e14-meta',
        text: `ID: ${rec.subagentId} · 深度: ${rec.depth || 1} · 累计 Tokens: ${rec.cumulativeBudget?.tokens || 0}`,
      }));

      // Action buttons
      const btnBar = el(doc, 'div', { className: 'e14-actions' });
      if (rec.state === 'running' || rec.state === 'queued') {
        btnBar.appendChild(el(doc, 'button', {
          type: 'button',
          className: 'ghost-btn',
          text: '暂停',
          onClick: async () => {
            await subagentsApi.pause({ projectPath: ctx.projectPath, subagentId });
            toast('已请求暂停子 Agent');
            await refresh();
          },
        }));
        btnBar.appendChild(el(doc, 'button', {
          type: 'button',
          className: 'ghost-btn',
          text: '取消',
          onClick: async () => {
            await subagentsApi.cancel({ projectPath: ctx.projectPath, subagentId });
            toast('已取消子 Agent');
            await refresh();
          },
        }));
      }
      if (rec.state === 'paused' || rec.state === 'interrupted_needs_resume') {
        btnBar.appendChild(el(doc, 'button', {
          type: 'button',
          className: 'primary-btn',
          text: '恢复运行',
          onClick: async () => {
            const pre = await subagentsApi.preflightResume({
              projectPath: ctx.projectPath,
              sessionId: ctx.sessionId,
              subagentId,
            });
            let confirmConfigDrift = false;
            let confirmExternalDrift = false;
            if (pre?.configDrift?.drifted || pre?.externalDrift?.drifted) {
              const reasons = [];
              if (pre.configDrift?.drifted) reasons.push(`配置变更: ${(pre.configDrift.changedKeys || []).join(', ')}`);
              if (pre.externalDrift?.drifted) reasons.push(`外部状态变更: ${pre.externalDrift.reason || 'worktree 漂移'}`);
              const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
                ? window.confirm(`检测到漂移，确认继续恢复？\n${reasons.join('\n')}`)
                : false;
              if (!ok) return;
              confirmConfigDrift = Boolean(pre.configDrift?.drifted);
              confirmExternalDrift = Boolean(pre.externalDrift?.drifted);
            }
            const out = await subagentsApi.resume({
              projectPath: ctx.projectPath,
              sessionId: ctx.sessionId,
              subagentId,
              confirmConfigDrift,
              confirmExternalDrift,
            });
            toast(out?.ok ? '子 Agent 已恢复完成' : (out?.error || '恢复失败'));
            await refresh();
          },
        }));
      }
      if (rec.claimState === 'unclaimed') {
        btnBar.appendChild(el(doc, 'button', {
          type: 'button',
          className: 'ghost-btn',
          text: '认领结果',
          onClick: async () => {
            await subagentsApi.claim({ projectPath: ctx.projectPath, subagentId, action: 'claim' });
            toast('已认领子 Agent 结果');
            await refresh();
          },
        }));
        btnBar.appendChild(el(doc, 'button', {
          type: 'button',
          className: 'ghost-btn',
          text: '丢弃',
          onClick: async () => {
            await subagentsApi.claim({ projectPath: ctx.projectPath, subagentId, action: 'discard' });
            toast('已丢弃中断的子 Agent');
            await refresh();
          },
        }));
      }
      detail.appendChild(btnBar);

      // Message transcript
      const transcript = el(doc, 'div', { className: 'e14-transcript' });
      for (const msg of (rec.messages || []).slice(-12)) {
        transcript.appendChild(el(doc, 'div', {
          className: `e14-msg e14-msg-${msg.role === 'user' ? 'user' : 'assistant'}`,
          text: `[${msg.role}] ${String(msg.content || '').slice(0, 600)}`,
        }));
      }
      detail.appendChild(transcript);

      // Follow-up input (when not running/cancelled)
      if (rec.state === 'completed' || rec.state === 'paused' || rec.state === 'failed') {
        const input = el(doc, 'input', {
          type: 'text',
          className: 'e14-followup-input',
          placeholder: '向该子 Agent 发送追问或补充指令…',
        });
        const sendBtn = el(doc, 'button', {
          type: 'button',
          className: 'primary-btn',
          text: '发送追问',
          onClick: async () => {
            const text = String(input.value || '').trim();
            if (!text) return;
            sendBtn.disabled = true;
            try {
              const out = await subagentsApi.sendMessage({
                projectPath: ctx.projectPath,
                sessionId: ctx.sessionId,
                subagentId,
                message: text,
              });
              toast(out?.ok ? '追问已完成' : (out?.error || '追问失败'));
              await refresh();
            } finally {
              sendBtn.disabled = false;
            }
          },
        });
        detail.appendChild(el(doc, 'div', { className: 'e14-followup-row' }, [input, sendBtn]));
      }

      container.appendChild(detail);
    }

    async function renderBatchesTab(container) {
      const ctx = currentContext();
      const res = await subagentsApi.listBatches({ projectPath: ctx.projectPath });
      const batches = Array.isArray(res?.batches) ? res.batches : [];
      if (batches.length === 0) {
        container.appendChild(el(doc, 'div', { className: 'e14-empty', text: '暂无并行 Implement 批次。' }));
        return;
      }

      const listEl = el(doc, 'div', { className: 'e14-list' });
      for (const batch of batches) {
        const row = el(doc, 'div', {
          className: `e14-item${batch.batchId === selectedBatchId ? ' is-selected' : ''}`,
          onClick: () => {
            selectedBatchId = batch.batchId;
            refresh().catch((e) => toast(e?.message || String(e)));
          },
        }, [
          el(doc, 'div', { className: 'e14-item-title', text: `批次 ${batch.batchId}` }),
          el(doc, 'div', { className: 'e14-item-meta', text: `成员 ${(batch.subagentIds || []).length} 个 · 更新 ${formatTime(batch.updatedAt)}` }),
        ]);
        listEl.appendChild(row);
      }
      container.appendChild(listEl);

      if (selectedBatchId) {
        const plan = await subagentsApi.mergePlan({ projectPath: ctx.projectPath, batchId: selectedBatchId });
        if (plan?.ok) {
          const panel = el(doc, 'div', { className: 'e14-detail' });
          panel.appendChild(el(doc, 'h4', {
            text: plan.hasConflicts
              ? `冲突矩阵：发现 ${plan.overlappingFiles.length} 个重叠文件`
              : '冲突矩阵：无文件重叠，可顺序安全应用',
          }));
          for (const row of (plan.conflictMatrix || [])) {
            panel.appendChild(el(doc, 'div', {
              className: `e14-matrix-row${row.status === 'overlap' ? ' is-conflict' : ''}`,
              text: `${row.path} → ${row.subagentIds.join(', ')} (${row.status === 'overlap' ? '重叠' : '独立'})`,
            }));
          }
          if (plan.recommendedOrder?.length > 0) {
            panel.appendChild(el(doc, 'button', {
              type: 'button',
              className: 'primary-btn',
              text: `按推荐顺序应用 (${plan.recommendedOrder.length} 项)`,
              onClick: async () => {
                const applied = await subagentsApi.applyMergePlan({
                  projectPath: ctx.projectPath,
                  sessionId: ctx.sessionId,
                  batchId: selectedBatchId,
                  order: plan.recommendedOrder,
                });
                toast(applied?.ok ? '批次改动已按序应用' : `在 ${applied?.haltReason || '冲突'} 处安全停止`);
                await refresh();
              },
            }));
          }
          container.appendChild(panel);
        }
      }
    }

    async function refresh() {
      if (!isOpen || !subagentsApi) return;
      const { title, body, actions } = getModalEls();
      if (!body || !actions) return;
      if (title) title.textContent = '子 Agent 与并行合并';
      clearNode(body);
      clearNode(actions);

      const tabs = el(doc, 'div', { className: 'e14-tabs' }, [
        el(doc, 'button', {
          type: 'button',
          className: activeTab === 'agents' ? 'primary-btn' : 'ghost-btn',
          text: '子 Agent 列表',
          onClick: () => { activeTab = 'agents'; refresh().catch(() => {}); },
        }),
        el(doc, 'button', {
          type: 'button',
          className: activeTab === 'batches' ? 'primary-btn' : 'ghost-btn',
          text: '并行合并计划',
          onClick: () => { activeTab = 'batches'; refresh().catch(() => {}); },
        }),
      ]);
      body.appendChild(tabs);

      if (activeTab === 'agents') {
        await renderAgentsTab(body);
      } else {
        await renderBatchesTab(body);
      }

      actions.appendChild(el(doc, 'button', {
        type: 'button',
        className: 'ghost-btn',
        text: '刷新',
        onClick: () => refresh().catch((e) => toast(e?.message || String(e))),
      }));
      actions.appendChild(el(doc, 'button', {
        type: 'button',
        className: 'ghost-btn',
        text: '关闭',
        onClick: close,
      }));
    }

    async function openSubagentPanel({ subagentId = null, tab = 'agents' } = {}) {
      if (!subagentsApi) {
        toast('当前环境未启用子 Agent 面板');
        return;
      }
      const { modal } = getModalEls();
      if (!modal) return;
      isOpen = true;
      activeTab = tab;
      if (subagentId) selectedSubagentId = subagentId;
      modal.classList.remove('hidden');
      await refresh();
    }

    if (subagentsApi?.onEvent) {
      unsubscribe = subagentsApi.onEvent(() => {
        if (isOpen) refresh().catch(() => {});
      });
    }

    return {
      openSubagentPanel,
      refresh,
      close,
      dispose() {
        if (typeof unsubscribe === 'function') unsubscribe();
        unsubscribe = null;
      },
    };
  }

  return {
    STATE_LABELS,
    stateLabel,
    create,
  };
}));
