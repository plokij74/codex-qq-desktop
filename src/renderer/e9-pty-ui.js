(function (root) {
  'use strict';

  const ANSI_FG_COLORS = {
    30: '#1f2328', 31: '#cf222e', 32: '#1a7f37', 33: '#9a6700',
    34: '#0969da', 35: '#8250df', 36: '#1b7c83', 37: '#d0d7de',
    90: '#6e7781', 91: '#ff6b6b', 92: '#3fb950', 93: '#d29922',
    94: '#58a6ff', 95: '#bc8cff', 96: '#39c5cf', 97: '#f0f6fc',
  };

  const ANSI_BG_COLORS = {
    40: '#1f2328', 41: '#5c1b20', 42: '#123d22', 43: '#4a3500',
    44: '#0c2d6b', 45: '#3d1f66', 46: '#103c42', 47: '#57606a',
    100: '#30363d', 101: '#8e242c', 102: '#1f6f3c', 103: '#735100',
    104: '#1d4ed8', 105: '#6d28d9', 106: '#0e7490', 107: '#8b949e',
  };

  /**
   * Lightweight, XSS-safe ANSI/VT parser.
   * Supports SGR 16/bright colors, bold/underline/inverse, \r line overwrite,
   * ESC[2J clear screen, and ESC[K erase to EOL. Strips OSC/other CSI safely.
   * Returns an array of lines, each an array of { text, fg, bg, bold, underline, inverse }.
   */
  function parseAnsiToLines(rawText) {
    const text = String(rawText || '');
    const lines = [[]];
    let curLine = 0;
    let style = { fg: '', bg: '', bold: false, underline: false, inverse: false };

    function pushSegment(str) {
      if (!str) return;
      const line = lines[curLine];
      const prev = line[line.length - 1];
      if (
        prev &&
        prev.fg === style.fg &&
        prev.bg === style.bg &&
        prev.bold === style.bold &&
        prev.underline === style.underline &&
        prev.inverse === style.inverse
      ) {
        prev.text += str;
      } else {
        line.push({ text: str, ...style });
      }
    }

    let i = 0;
    let plainStart = 0;
    const flushPlain = (end) => {
      if (end > plainStart) pushSegment(text.slice(plainStart, end));
    };

    while (i < text.length) {
      const ch = text[i];
      if (ch === '\x1b') {
        flushPlain(i);
        const next = text[i + 1];
        if (next === '[') {
          // CSI sequence: ESC [ params finalByte
          let j = i + 2;
          while (j < text.length && !((text.charCodeAt(j) >= 0x40 && text.charCodeAt(j) <= 0x7e))) j++;
          if (j < text.length) {
            const params = text.slice(i + 2, j);
            const cmd = text[j];
            if (cmd === 'm') {
              const codes = params === '' ? [0] : params.split(';').map((n) => Number(n));
              for (const code of codes) {
                if (code === 0 || Number.isNaN(code)) {
                  style = { fg: '', bg: '', bold: false, underline: false, inverse: false };
                } else if (code === 1) style.bold = true;
                else if (code === 4) style.underline = true;
                else if (code === 7) style.inverse = true;
                else if (code === 22) style.bold = false;
                else if (code === 24) style.underline = false;
                else if (code === 27) style.inverse = false;
                else if (code === 39) style.fg = '';
                else if (code === 49) style.bg = '';
                else if (ANSI_FG_COLORS[code]) style.fg = ANSI_FG_COLORS[code];
                else if (ANSI_BG_COLORS[code]) style.bg = ANSI_BG_COLORS[code];
              }
            } else if (cmd === 'J' && (params === '2' || params === '3')) {
              lines.length = 0;
              lines.push([]);
              curLine = 0;
            } else if (cmd === 'K') {
              // Erase to EOL: no-op when appending at line end.
            }
            i = j + 1;
            plainStart = i;
            continue;
          }
        } else if (next === ']') {
          // OSC sequence: ESC ] ... BEL or ESC \
          let j = i + 2;
          while (j < text.length) {
            if (text[j] === '\x07') { j++; break; }
            if (text[j] === '\x1b' && text[j + 1] === '\\') { j += 2; break; }
            j++;
          }
          i = j;
          plainStart = i;
          continue;
        }
        i += 2;
        plainStart = i;
        continue;
      }
      if (ch === '\r') {
        flushPlain(i);
        if (text[i + 1] === '\n') {
          lines.push([]);
          curLine = lines.length - 1;
          i += 2;
        } else {
          // Carriage return overwrites current line
          lines[curLine] = [];
          i += 1;
        }
        plainStart = i;
        continue;
      }
      if (ch === '\n') {
        flushPlain(i);
        lines.push([]);
        curLine = lines.length - 1;
        i += 1;
        plainStart = i;
        continue;
      }
      if (ch === '\x08') {
        flushPlain(i);
        const line = lines[curLine];
        while (line.length > 0) {
          const last = line[line.length - 1];
          if (last.text.length > 1) {
            last.text = last.text.slice(0, -1);
            break;
          }
          line.pop();
          if (last.text.length === 1) break;
        }
        i += 1;
        plainStart = i;
        continue;
      }
      i += 1;
    }
    flushPlain(text.length);
    return lines;
  }

  function modeBadgeInfo(executionMode) {
    if (executionMode === 'host-unconfined') {
      return { label: '宿主(非隔离)', cls: 'pty-badge-host' };
    }
    if (executionMode === 'workspace-write') {
      return { label: '隔离(工作区可写)', cls: 'pty-badge-write' };
    }
    return { label: '隔离(只读)', cls: 'pty-badge-isolated' };
  }

  function create(opts) {
    const doc = opts.document || root.document;
    const api = opts.api?.pty;
    const getSession = opts.getSession;
    const getProject = opts.getProject;
    const getPasteThreshold = typeof opts.getPasteThreshold === 'function' ? opts.getPasteThreshold : () => 1024;
    const insertToComposer = typeof opts.insertToComposer === 'function' ? opts.insertToComposer : () => {};
    const toast = typeof opts.toast === 'function' ? opts.toast : () => {};

    const panel = doc.getElementById('terminal-panel');
    const ptyBody = doc.getElementById('pty-terminal-body');
    const oneshotBody = doc.getElementById('oneshot-terminal-body');
    const btnModePty = doc.getElementById('btn-term-mode-pty');
    const btnModeOneshot = doc.getElementById('btn-term-mode-oneshot');
    const tabBar = doc.getElementById('pty-tab-bar');
    const otherBadge = doc.getElementById('pty-other-count');
    const modeSelect = doc.getElementById('pty-mode-select');
    const shellSelect = doc.getElementById('pty-shell-select');
    const activeBadge = doc.getElementById('pty-active-badge');
    const screenEl = doc.getElementById('pty-screen');
    const inputEl = doc.getElementById('pty-input');
    const btnNew = doc.getElementById('btn-pty-new');
    const btnCtrlC = doc.getElementById('btn-pty-ctrlc');
    const btnKill = doc.getElementById('btn-pty-kill');
    const btnClear = doc.getElementById('btn-pty-clear');
    const btnSecret = doc.getElementById('btn-pty-secret');
    const btnQuote = doc.getElementById('btn-pty-quote');
    const btnSend = doc.getElementById('btn-pty-send');
    const statusText = doc.getElementById('pty-status-text');
    const pasteModal = doc.getElementById('pty-paste-modal');
    const pasteMeta = doc.getElementById('pty-paste-meta');
    const pastePreview = doc.getElementById('pty-paste-preview');
    const pasteCancel = doc.getElementById('pty-paste-cancel');
    const pasteConfirm = doc.getElementById('pty-paste-confirm');

    if (!panel || !ptyBody || !screenEl) return null;

    let panelMode = 'pty'; // 'pty' | 'oneshot'
    let secretMode = false;
    let activePtyId = '';
    /** @type {Map<string, { meta: object, buffer: string, droppedBytes: number }>} */
    const ptys = new Map();
    let pendingPaste = null;
    let resizeTimer = null;

    function currentContext() {
      const session = getSession ? getSession() : null;
      const project = getProject ? getProject(session) : null;
      return {
        sessionId: session?.id || '',
        projectId: project?.id || session?.projectId || '',
        projectPath: project?.path || '',
      };
    }

    function ptysForCurrentSession() {
      const { sessionId } = currentContext();
      return [...ptys.values()].filter((item) => item.meta.sessionId === sessionId);
    }

    function setPanelMode(mode) {
      panelMode = mode === 'oneshot' ? 'oneshot' : 'pty';
      ptyBody.classList.toggle('hidden', panelMode !== 'pty');
      if (oneshotBody) oneshotBody.classList.toggle('hidden', panelMode !== 'oneshot');
      btnModePty?.classList.toggle('active', panelMode === 'pty');
      btnModeOneshot?.classList.toggle('active', panelMode === 'oneshot');
      if (panelMode === 'pty') scheduleResize();
    }

    function setSecretMode(enabled) {
      secretMode = Boolean(enabled);
      btnSecret?.classList.toggle('active', secretMode);
      if (btnSecret) btnSecret.textContent = secretMode ? '秘密输入: 开' : '秘密输入';
      if (inputEl) {
        inputEl.type = secretMode ? 'password' : 'text';
        inputEl.placeholder = secretMode
          ? '秘密输入模式：不回显、不进历史，Enter 发送…'
          : '输入命令或交互文本，Enter 发送（Ctrl+C 中断）…';
      }
    }

    function renderScreen() {
      screenEl.textContent = '';
      const active = activePtyId ? ptys.get(activePtyId) : null;
      const ctx = currentContext();
      if (!active || active.meta.sessionId !== ctx.sessionId) {
        const empty = doc.createElement('div');
        empty.className = 'pty-empty-hint';
        empty.textContent = ctx.projectPath
          ? '当前会话尚未打开交互终端。点击「新建 PTY」启动持续 Shell（默认隔离模式，不自动进入模型上下文）。'
          : '请先绑定项目目录后再启动交互终端。';
        screenEl.appendChild(empty);
        if (activeBadge) {
          activeBadge.className = 'pty-badge hidden';
          activeBadge.textContent = '';
        }
        if (statusText) statusText.textContent = '未连接';
        return;
      }

      const badge = modeBadgeInfo(active.meta.executionMode);
      if (activeBadge) {
        activeBadge.className = `pty-badge ${badge.cls}`;
        activeBadge.textContent = badge.label;
      }
      if (statusText) {
        const stateLabel = active.meta.state === 'running'
          ? (active.meta.paused ? '运行中(背压暂停)' : '运行中')
          : active.meta.state === 'completed'
            ? `已退出(${active.meta.exitCode ?? 0})`
            : active.meta.state === 'cancelled'
              ? '已终止'
              : active.meta.state;
        const dropNote = active.droppedBytes > 0 ? ` · 已裁剪 ${Math.round(active.droppedBytes / 1024)} KiB` : '';
        statusText.textContent = `${active.meta.shell} · ${active.meta.cols}×${active.meta.rows} · ${stateLabel}${dropNote}`;
      }

      const lines = parseAnsiToLines(active.buffer);
      const frag = doc.createDocumentFragment();
      for (const runs of lines) {
        const lineEl = doc.createElement('div');
        lineEl.className = 'pty-line';
        if (!runs.length) {
          lineEl.textContent = '\u00a0';
        } else {
          for (const run of runs) {
            const span = doc.createElement('span');
            span.textContent = run.text;
            if (run.fg) span.style.color = run.fg;
            if (run.bg) span.style.backgroundColor = run.bg;
            if (run.bold) span.style.fontWeight = '700';
            if (run.underline) span.style.textDecoration = 'underline';
            if (run.inverse) {
              span.style.backgroundColor = run.fg || '#e6edf3';
              span.style.color = run.bg || '#0d1117';
            }
            lineEl.appendChild(span);
          }
        }
        frag.appendChild(lineEl);
      }
      screenEl.appendChild(frag);
      screenEl.scrollTop = screenEl.scrollHeight;
    }

    function renderTabs() {
      if (!tabBar) return;
      const ctx = currentContext();
      const mine = ptysForCurrentSession();
      const others = [...ptys.values()].filter((item) => item.meta.sessionId !== ctx.sessionId && item.meta.state === 'running').length;

      if (otherBadge) {
        otherBadge.classList.toggle('hidden', others === 0);
        otherBadge.textContent = others > 0 ? `其他会话活跃 PTY: ${others}` : '';
      }

      if (!mine.some((m) => m.meta.ptyId === activePtyId)) {
        activePtyId = mine[0]?.meta.ptyId || '';
      }

      tabBar.textContent = '';
      mine.forEach((item, idx) => {
        const tab = doc.createElement('div');
        tab.className = `pty-tab ${item.meta.ptyId === activePtyId ? 'active' : ''}`;
        tab.dataset.ptyId = item.meta.ptyId;

        const title = doc.createElement('span');
        const badge = modeBadgeInfo(item.meta.executionMode);
        title.textContent = `${item.meta.shell} #${idx + 1} [${badge.label}]`;
        tab.appendChild(title);

        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'pty-tab-close';
        closeBtn.title = '关闭此 PTY';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          closePty(item.meta.ptyId);
        });
        tab.appendChild(closeBtn);

        tab.addEventListener('click', () => {
          activePtyId = item.meta.ptyId;
          attachAndRender(activePtyId);
        });
        tabBar.appendChild(tab);
      });

      renderScreen();
    }

    function measureColsRows() {
      const width = screenEl.clientWidth || 720;
      const height = screenEl.clientHeight || 220;
      const cols = Math.max(20, Math.min(300, Math.floor((width - 16) / 7.8)));
      const rows = Math.max(5, Math.min(120, Math.floor((height - 12) / 18)));
      return { cols, rows };
    }

    function scheduleResize() {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (!api || !activePtyId || panel.classList.contains('collapsed') || panelMode !== 'pty') return;
        const active = ptys.get(activePtyId);
        const ctx = currentContext();
        if (!active || active.meta.sessionId !== ctx.sessionId || active.meta.state !== 'running') return;
        const { cols, rows } = measureColsRows();
        if (cols === active.meta.cols && rows === active.meta.rows) return;
        api.resize({ ptyId: activePtyId, sessionId: ctx.sessionId, cols, rows }).then((res) => {
          if (res?.ok) {
            active.meta.cols = res.cols;
            active.meta.rows = res.rows;
            renderScreen();
          }
        }).catch(() => {});
      }, 80);
    }

    async function attachAndRender(ptyId) {
      const ctx = currentContext();
      if (!api || !ptyId) {
        renderTabs();
        return;
      }
      const res = await api.attach({ ptyId, sessionId: ctx.sessionId }).catch(() => null);
      if (res?.ok && res.pty) {
        ptys.set(ptyId, {
          meta: res.pty,
          buffer: res.scrollback || '',
          droppedBytes: res.droppedBytes || 0,
        });
      }
      renderTabs();
      scheduleResize();
    }

    async function refreshForSession() {
      if (!api) return;
      const res = await api.list({}).catch(() => null);
      if (res?.ok && Array.isArray(res.items)) {
        const liveIds = new Set();
        for (const meta of res.items) {
          liveIds.add(meta.ptyId);
          const prev = ptys.get(meta.ptyId);
          ptys.set(meta.ptyId, {
            meta,
            buffer: prev ? prev.buffer : '',
            droppedBytes: meta.droppedBytes || 0,
          });
        }
        for (const id of [...ptys.keys()]) {
          if (!liveIds.has(id)) ptys.delete(id);
        }
      }
      const mine = ptysForCurrentSession();
      if (mine.length > 0) {
        if (!mine.some((m) => m.meta.ptyId === activePtyId)) {
          activePtyId = mine[0].meta.ptyId;
        }
        await attachAndRender(activePtyId);
      } else {
        activePtyId = '';
        renderTabs();
      }
    }

    async function createNewPty() {
      if (!api) return toast('PTY 后端未连接');
      const ctx = currentContext();
      if (!ctx.sessionId || !ctx.projectId || !ctx.projectPath) {
        return toast('请先选择绑定了本地目录的项目会话');
      }
      const { cols, rows } = measureColsRows();
      const requestedMode = modeSelect?.value || undefined;
      const shell = shellSelect?.value || undefined;
      const res = await api.create({
        sessionId: ctx.sessionId,
        projectId: ctx.projectId,
        projectPath: ctx.projectPath,
        shell,
        requestedMode,
        cols,
        rows,
      });
      if (!res?.ok) {
        return toast(res?.error || '启动交互终端失败');
      }
      ptys.set(res.pty.ptyId, { meta: res.pty, buffer: '', droppedBytes: 0 });
      activePtyId = res.pty.ptyId;
      renderTabs();
      inputEl?.focus();
    }

    async function writeToActive(data) {
      if (!api || !activePtyId) return toast('请先新建一个交互终端');
      const ctx = currentContext();
      const active = ptys.get(activePtyId);
      if (!active || active.meta.sessionId !== ctx.sessionId) {
        return toast('当前终端不属于此会话，已阻止误发输入');
      }
      const res = await api.write({
        ptyId: activePtyId,
        sessionId: ctx.sessionId,
        data,
        secretMode,
      });
      if (!res?.ok) toast(res?.error || '写入 PTY 失败');
    }

    function needsPasteConfirmation(text) {
      const str = String(text || '');
      const threshold = getPasteThreshold();
      return /[\r\n]/.test(str) || str.length > threshold;
    }

    function requestPaste(text) {
      if (!text) return;
      if (!needsPasteConfirmation(text) || !pasteModal) {
        writeToActive(text).catch(() => {});
        return;
      }
      const lines = text.split(/\r\n|\r|\n/).length;
      pendingPaste = text;
      if (pasteMeta) pasteMeta.textContent = `即将向当前交互终端粘贴 ${lines} 行、共 ${text.length} 字符（包含换行或超过长度阈值）：`;
      if (pastePreview) pastePreview.textContent = text.slice(0, 1200) + (text.length > 1200 ? '\n…（已截断预览）' : '');
      pasteModal.classList.remove('hidden');
    }

    async function closePty(ptyId) {
      if (!api || !ptyId) return;
      const item = ptys.get(ptyId);
      const res = await api.close({ ptyId, sessionId: item?.meta.sessionId }).catch(() => null);
      if (res?.ok) {
        ptys.delete(ptyId);
        if (activePtyId === ptyId) activePtyId = '';
        renderTabs();
      } else if (res?.error) {
        toast(res.error);
      }
    }

    // Event bindings
    btnModePty?.addEventListener('click', () => setPanelMode('pty'));
    btnModeOneshot?.addEventListener('click', () => setPanelMode('oneshot'));
    btnNew?.addEventListener('click', () => createNewPty().catch((e) => toast(e?.message || String(e))));
    btnCtrlC?.addEventListener('click', () => {
      if (!api || !activePtyId) return;
      const ctx = currentContext();
      api.signal({ ptyId: activePtyId, sessionId: ctx.sessionId, signal: 'ctrl_c' }).catch(() => {});
    });
    btnKill?.addEventListener('click', () => {
      if (!api || !activePtyId) return;
      const ctx = currentContext();
      api.signal({ ptyId: activePtyId, sessionId: ctx.sessionId, signal: 'kill' }).catch(() => {});
    });
    btnClear?.addEventListener('click', () => {
      const active = activePtyId ? ptys.get(activePtyId) : null;
      if (active) {
        active.buffer = '';
        renderScreen();
      }
    });
    btnSecret?.addEventListener('click', () => setSecretMode(!secretMode));
    btnQuote?.addEventListener('click', async () => {
      const sel = root.getSelection?.()?.toString() || '';
      const active = activePtyId ? ptys.get(activePtyId) : null;
      const raw = sel.trim() || (active ? active.buffer.slice(-2000) : '');
      if (!raw) return toast('没有可引用的终端输出');
      const res = api?.redact ? await api.redact(raw).catch(() => null) : { ok: true, text: raw };
      const safeText = res?.ok ? res.text : raw;
      insertToComposer(`\n\`\`\`text\n${safeText}\n\`\`\`\n`);
      toast('已脱敏并插入到聊天输入框（未自动发送）');
    });

    const sendLine = () => {
      if (!inputEl) return;
      const text = inputEl.value;
      inputEl.value = '';
      writeToActive(text + '\r\n').catch(() => {});
    };
    btnSend?.addEventListener('click', sendLine);
    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendLine();
      } else if (e.ctrlKey && (e.key === 'c' || e.key === 'C')) {
        const hasSel = inputEl.selectionStart !== inputEl.selectionEnd;
        if (!hasSel && activePtyId) {
          e.preventDefault();
          api?.signal({ ptyId: activePtyId, sessionId: currentContext().sessionId, signal: 'ctrl_c' }).catch(() => {});
        }
      }
    });
    inputEl?.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') || '';
      if (needsPasteConfirmation(text)) {
        e.preventDefault();
        requestPaste(text);
      }
    });

    screenEl.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') || '';
      if (!text) return;
      e.preventDefault();
      requestPaste(text);
    });
    screenEl.addEventListener('keydown', (e) => {
      if (!activePtyId) return;
      if (e.ctrlKey && (e.key === 'c' || e.key === 'C')) {
        if (root.getSelection?.()?.toString()) return; // allow copy
        e.preventDefault();
        api?.signal({ ptyId: activePtyId, sessionId: currentContext().sessionId, signal: 'ctrl_c' }).catch(() => {});
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); writeToActive('\r'); return; }
      if (e.key === 'Backspace') { e.preventDefault(); writeToActive('\x7f'); return; }
      if (e.key === 'Tab') { e.preventDefault(); writeToActive('\t'); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); writeToActive('\x1b[A'); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); writeToActive('\x1b[B'); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); writeToActive('\x1b[C'); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); writeToActive('\x1b[D'); return; }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        writeToActive(e.key);
      }
    });

    pasteCancel?.addEventListener('click', () => {
      pendingPaste = null;
      pasteModal?.classList.add('hidden');
    });
    pasteConfirm?.addEventListener('click', () => {
      const text = pendingPaste;
      pendingPaste = null;
      pasteModal?.classList.add('hidden');
      if (text) writeToActive(text).catch(() => {});
    });

    if (typeof root.ResizeObserver === 'function') {
      const ro = new root.ResizeObserver(() => scheduleResize());
      ro.observe(screenEl);
    }

    // Subscribe to independent pty:event channel (never chat:event)
    let unsubscribe = null;
    if (api?.onEvent) {
      unsubscribe = api.onEvent((env) => {
        if (!env || !env.taskId) return;
        const ptyId = env.taskId;
        const item = ptys.get(ptyId);
        if (env.type === 'pty-started' && env.data) {
          ptys.set(ptyId, { meta: env.data, buffer: item ? item.buffer : '', droppedBytes: 0 });
          renderTabs();
        } else if (env.type === 'pty-output' && env.data) {
          if (item) {
            item.buffer += env.data.chunk || '';
            if (item.buffer.length > 600000) item.buffer = item.buffer.slice(-524288);
            item.droppedBytes = env.data.droppedBytes || item.droppedBytes;
            if (ptyId === activePtyId && item.meta.sessionId === currentContext().sessionId) {
              renderScreen();
            }
          }
          if (env.data.byteLength > 0) {
            api.ack({ ptyId, sessionId: env.sessionId, bytes: env.data.byteLength }).catch(() => {});
          }
        } else if (env.type === 'pty-state' && item && env.data) {
          item.meta.state = env.data.state || item.meta.state;
          item.meta.paused = Boolean(env.data.paused);
          if (ptyId === activePtyId) renderScreen();
        } else if (env.type === 'pty-exit' && item && env.data) {
          item.meta.state = env.data.reason ? 'cancelled' : 'completed';
          item.meta.exitCode = env.data.exitCode;
          item.meta.paused = false;
          renderTabs();
        } else if (env.type === 'pty-error' && env.data?.error) {
          toast(`PTY 错误: ${env.data.error}`);
        }
      });
    }

    setPanelMode('pty');
    setSecretMode(false);

    return {
      refreshForSession,
      setPanelMode,
      createNewPty,
      destroy: () => { if (unsubscribe) unsubscribe(); },
    };
  }

  const exported = { create, parseAnsiToLines, modeBadgeInfo };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.E9PtyUi = exported;
  }
})(typeof window !== 'undefined' ? window : globalThis);
