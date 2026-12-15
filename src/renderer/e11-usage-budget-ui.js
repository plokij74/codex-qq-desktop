(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.E11UsageBudgetUi = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const GROUP_OPTIONS = [
    { value: 'model', label: '按模型' },
    { value: 'project', label: '按项目' },
    { value: 'task', label: '按任务' },
    { value: 'subagent', label: '按子 Agent' },
    { value: 'workflow', label: '按工作流' },
    { value: 'day', label: '按天' },
    { value: 'kind', label: '按类型' },
  ];

  function fmtNum(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return v.toLocaleString('en-US');
  }

  function fmtPct(ratio) {
    const v = Number(ratio);
    if (!Number.isFinite(v)) return '0.0%';
    return `${(v * 100).toFixed(1)}%`;
  }

  function fmtCost(cost, cur = '$') {
    if (cost === null || cost === undefined || !Number.isFinite(Number(cost))) return 'unknown';
    return `${cur}${Number(cost).toFixed(4)}`;
  }

  function formatBudgetBanner(snap) {
    if (!snap || typeof snap !== 'object') return '';
    const c = snap.consumed || {};
    const l = snap.limits || {};
    const parts = [];
    if (l.maxTokens) parts.push(`tokens ${fmtNum(c.tokens)}/${fmtNum(l.maxTokens)}`);
    if (l.maxCost) parts.push(`cost ${fmtCost(c.cost, c.currency || '$')}/${fmtCost(l.maxCost, c.currency || '$')}`);
    if (l.maxSteps) parts.push(`steps ${c.steps || 0}/${l.maxSteps}`);
    if (l.maxToolCalls) parts.push(`tools ${c.toolCalls || 0}/${l.maxToolCalls}`);
    if (l.maxDurationMs) parts.push(`time ${Math.round((c.durationMs || 0) / 1000)}s/${Math.round(l.maxDurationMs / 1000)}s`);
    return `[${snap.scope || 'run'}:${snap.scopeId || snap.budgetId || ''}] ${snap.status || 'active'}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
  }

  function formatDiagnosticsSummary(report) {
    if (!report || typeof report !== 'object') return '暂无诊断数据';
    const cache = report.cacheEfficiency || {};
    const retry = report.retryAnalysis || {};
    const flags = Array.isArray(report.healthFlags) ? report.healthFlags.length : 0;
    return [
      `记录 ${fmtNum(report.recordCount || 0)} 条`,
      `缓存命中率 ${fmtPct(cache.hitRate || 0)}`,
      `重试 ${fmtNum(retry.retryAttempts || 0)} 次 (${fmtPct(retry.retryRate || 0)})`,
      `告警 ${flags} 项`,
    ].join(' · ');
  }

  function triggerDownload(doc, filename, content, mime) {
    if (!doc || typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return false;
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = filename;
    doc.body?.appendChild?.(a);
    a.click();
    a.remove?.();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  function create({ document: docOpt, api, toast } = {}) {
    const doc = docOpt || (typeof document !== 'undefined' ? document : null);
    let container = null;
    let groupBy = 'model';
    let lastSummary = null;
    let lastReport = null;
    let budgets = [];
    let unsubBudget = null;
    let destroyed = false;

    function notify(msg) {
      if (typeof toast === 'function') toast(msg);
    }

    function el(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    async function handleExport(format) {
      if (!api?.usageExport) return;
      const res = await api.usageExport({ format });
      if (!res?.ok) {
        notify(res?.error || '导出失败');
        return;
      }
      const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
      const ok = triggerDownload(doc, res.filename || `usage-evidence.${format}`, res.content || '', mime);
      notify(ok ? `已导出脱敏证据包 (${res.recordCount || 0} 条)` : `已生成脱敏证据包 (${res.recordCount || 0} 条)`);
    }

    async function handleBudgetOverride(snap) {
      if (!api?.budgetOverride || !snap?.budgetId) return;
      const l = snap.limits || {};
      const patch = {
        budgetId: snap.budgetId,
        reason: 'renderer_user_override',
        ...(l.maxTokens ? { addTokens: Math.max(1000, Math.round(l.maxTokens * 0.5)) } : {}),
        ...(l.maxCost ? { addCost: Math.max(0.1, Math.round(l.maxCost * 0.5 * 1e4) / 1e4) } : {}),
        ...(l.maxSteps ? { addSteps: Math.max(2, Math.round(l.maxSteps * 0.5)) } : {}),
        ...(l.maxToolCalls ? { addToolCalls: Math.max(4, Math.round(l.maxToolCalls * 0.5)) } : {}),
        ...(l.maxDurationMs ? { addDurationMs: Math.max(30000, Math.round(l.maxDurationMs * 0.5)) } : {}),
      };
      const res = await api.budgetOverride(patch);
      if (!res?.ok) notify(res?.error || '追加预算失败');
      else {
        notify('已追加 50% 预算并恢复运行');
        await refresh();
      }
    }

    async function handleBudgetAbort(snap) {
      if (!api?.budgetAbort || !snap?.budgetId) return;
      const res = await api.budgetAbort({ budgetId: snap.budgetId, reason: 'renderer_user_aborted' });
      if (!res?.ok) notify(res?.error || '中止预算失败');
      else {
        notify('已中止预算关联任务');
        await refresh();
      }
    }

    function render() {
      if (!container || !doc || destroyed) return;
      container.textContent = '';

      const wrap = el('div', 'e11-panel');

      // Toolbar: groupBy selector + refresh + redacted export buttons
      const bar = el('div', 'e11-toolbar');
      const select = el('select', 'e11-select');
      select.setAttribute('aria-label', '用量归因分组维度');
      for (const opt of GROUP_OPTIONS) {
        const o = el('option', '', opt.label);
        o.value = opt.value;
        if (opt.value === groupBy) o.selected = true;
        select.appendChild(o);
      }
      select.addEventListener('change', () => {
        groupBy = select.value;
        void refresh();
      });
      bar.appendChild(select);

      const btnRefresh = el('button', 'ghost-btn e11-btn', '刷新诊断');
      btnRefresh.type = 'button';
      btnRefresh.addEventListener('click', () => { void refresh(); });
      bar.appendChild(btnRefresh);

      const btnJson = el('button', 'ghost-btn e11-btn', '导出脱敏 JSON');
      btnJson.type = 'button';
      btnJson.addEventListener('click', () => { void handleExport('json'); });
      bar.appendChild(btnJson);

      const btnCsv = el('button', 'ghost-btn e11-btn', '导出脱敏 CSV');
      btnCsv.type = 'button';
      btnCsv.addEventListener('click', () => { void handleExport('csv'); });
      bar.appendChild(btnCsv);
      wrap.appendChild(bar);

      // Diagnostics summary line
      const diagBox = el('div', 'e11-diag-summary', formatDiagnosticsSummary(lastReport));
      wrap.appendChild(diagBox);

      // Health flags
      const flags = Array.isArray(lastReport?.healthFlags) ? lastReport.healthFlags : [];
      if (flags.length) {
        const flagList = el('ul', 'e11-flag-list');
        for (const f of flags) {
          flagList.appendChild(el('li', `e11-flag e11-flag-${f.severity || 'info'}`, f.message || f.code));
        }
        wrap.appendChild(flagList);
      }

      // Grouped attribution breakdown (top 8)
      const groups = Array.isArray(lastSummary?.groups) ? lastSummary.groups.slice(0, 8) : [];
      if (groups.length) {
        const list = el('div', 'e11-group-list');
        for (const g of groups) {
          const key = g.key || g.model || g.day || g.kind || '(unknown)';
          const row = el('div', 'e11-group-row');
          row.appendChild(el('span', 'e11-group-key', key));
          row.appendChild(el(
            'span',
            'e11-group-val',
            `${fmtNum((g.inputTokens || 0) + (g.outputTokens || 0))} tok · ${fmtCost(g.cost, lastSummary.currency || '$')}`,
          ));
          list.appendChild(row);
        }
        wrap.appendChild(list);
      }

      // Active budgets
      if (budgets.length) {
        const bWrap = el('div', 'e11-budgets');
        bWrap.appendChild(el('div', 'e11-subtitle', '运行预算（5 维限额）'));
        for (const snap of budgets) {
          const item = el('div', `e11-budget-item e11-budget-${snap.status || 'active'}`);
          item.appendChild(el('span', 'e11-budget-text', formatBudgetBanner(snap)));
          if (snap.status === 'paused') {
            const actions = el('span', 'e11-budget-actions');
            const btnCont = el('button', 'ghost-btn e11-btn', '追加 +50% 并继续');
            btnCont.type = 'button';
            btnCont.addEventListener('click', () => { void handleBudgetOverride(snap); });
            const btnStop = el('button', 'ghost-btn e11-btn', '中止');
            btnStop.type = 'button';
            btnStop.addEventListener('click', () => { void handleBudgetAbort(snap); });
            actions.appendChild(btnCont);
            actions.appendChild(btnStop);
            item.appendChild(actions);
          }
          bWrap.appendChild(item);
        }
        wrap.appendChild(bWrap);
      }

      container.appendChild(wrap);
    }

    async function refresh() {
      if (destroyed) return;
      try {
        if (api?.usageSummary) {
          const res = await api.usageSummary({ groupBy });
          if (res?.ok) lastSummary = res;
        }
        if (api?.usageDiagnostics) {
          const res = await api.usageDiagnostics({});
          if (res?.ok) lastReport = res.report;
        }
        if (api?.budgetList) {
          const res = await api.budgetList({});
          if (res?.ok && Array.isArray(res.budgets)) budgets = res.budgets;
        }
      } catch { /* keep last known snapshot */ }
      render();
    }

    function mount(elContainer) {
      container = elContainer || null;
      if (!unsubBudget && typeof api?.onBudgetEvent === 'function') {
        unsubBudget = api.onBudgetEvent((ev) => {
          if (ev?.snapshot) {
            const idx = budgets.findIndex((b) => b.budgetId === ev.snapshot.budgetId);
            if (idx >= 0) budgets[idx] = ev.snapshot;
            else budgets.push(ev.snapshot);
            render();
          } else {
            void refresh();
          }
        });
      }
      render();
      void refresh();
    }

    function destroy() {
      destroyed = true;
      if (typeof unsubBudget === 'function') {
        try { unsubBudget(); } catch {}
        unsubBudget = null;
      }
      container = null;
    }

    return { mount, refresh, destroy, getState: () => ({ groupBy, lastSummary, lastReport, budgets }) };
  }

  return {
    GROUP_OPTIONS,
    formatBudgetBanner,
    formatDiagnosticsSummary,
    create,
  };
});
