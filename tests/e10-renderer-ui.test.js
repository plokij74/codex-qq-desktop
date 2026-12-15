'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const E10TasksUi = require('../src/renderer/e10-tasks-ui');

function createMockContainer() {
  let html = '';
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
}

test('T6: E10TasksUi escapes HTML, renders recovery/remote badges, and unsubscribes on destroy', async () => {
  let unsubscribed = false;
  let eventCb = null;
  const mockApi = {
    tasks: {
      list: async () => ({
        ok: true,
        tasks: [
          {
            taskId: 't-1',
            kind: 'background_process',
            title: '<script>alert(1)</script>build',
            state: 'interrupted',
            recoveryState: 'interrupted',
            remoteState: 'none',
            claimState: 'unclaimed',
            unread: true,
            createdAt: Date.now() - 5000,
            updatedAt: Date.now() - 5000,
            error: '应用重启导致本地后台进程中断（未自动重放）',
          },
          {
            taskId: 'mcp:remote-1',
            kind: 'mcp_task',
            title: 'MCP Remote Job',
            state: 'running',
            recoveryState: 'remote_uncertain',
            remoteState: 'uncertain',
            claimState: 'unclaimed',
            unread: false,
            createdAt: Date.now() - 2000,
            updatedAt: Date.now() - 2000,
          },
        ],
      }),
      summary: async () => ({
        ok: true,
        activeCount: 1,
        unreadCount: 1,
        interruptedCount: 1,
        remoteUncertainCount: 1,
        totalCount: 2,
      }),
      onEvent: (cb) => {
        eventCb = cb;
        return () => { unsubscribed = true; };
      },
    },
  };

  const container = createMockContainer();
  const ui = E10TasksUi.create({ api: mockApi });
  ui.mount(container, { projectPath: 'D:\\repo' });

  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!container.innerHTML.includes('<script>alert(1)</script>'), 'XSS payload must be escaped');
  assert.ok(container.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;build'));
  assert.ok(container.innerHTML.includes('重启中断 · 未自动重放'));
  assert.ok(container.innerHTML.includes('远端状态待核对'));
  assert.ok(container.innerHTML.includes('核对状态'));
  assert.equal(typeof eventCb, 'function');

  ui.destroy();
  assert.equal(unsubscribed, true);
});

test('T6: index.html and app.js load and wire E10TasksUi cleanly', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');

  assert.ok(html.includes('<script src="e10-tasks-ui.js"></script>'));
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'src/renderer/app.js' }));
  assert.ok(appJs.includes('window.E10TasksUi?.create?.('));
  assert.ok(appJs.includes('engineering-bg-tasks'));
  assert.ok(appJs.includes('e10TasksUi?.destroy?.()'));
});
