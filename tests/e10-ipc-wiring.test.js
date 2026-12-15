'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

test('T5: DEFAULT_SETTINGS exposes backgroundTasks defaults', () => {
  const { DEFAULT_SETTINGS } = require('../src/ai/settings');
  assert.ok(DEFAULT_SETTINGS.backgroundTasks);
  assert.equal(DEFAULT_SETTINGS.backgroundTasks.maxConcurrent, 4);
  assert.equal(DEFAULT_SETTINGS.backgroundTasks.maxHistory, 300);
  assert.equal(DEFAULT_SETTINGS.backgroundTasks.defaultTimeoutMs, 300000);
  assert.equal(DEFAULT_SETTINGS.backgroundTasks.ciWatchPersistEnabled, true);
});

test('T5: main.js registers all tasks:* IPC channels, powerMonitor, startup restore, and before-quit shutdown', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'src/main.js' }));

  const requiredChannels = [
    'tasks:list',
    'tasks:get',
    'tasks:start',
    'tasks:cancel',
    'tasks:claim',
    'tasks:ack',
    'tasks:dismiss',
    'tasks:recheck',
    'tasks:logs',
    'tasks:summary',
  ];
  for (const ch of requiredChannels) {
    assert.ok(src.includes(`'${ch}'`), `main.js must register IPC channel ${ch}`);
  }
  assert.ok(src.includes("'tasks:event'"), 'main.js must broadcast tasks:event');
  assert.ok(src.includes('getBackgroundTaskManager().restoreAtStartup()'));
  assert.ok(src.includes('backgroundTaskManager?.handleSuspend()'));
  assert.ok(src.includes('backgroundTaskManager?.handleResume()'));
  assert.ok(src.includes('backgroundTaskManager?.shutdown'));
});

test('T5: preload.js exposes frozen window.codex.tasks API with all methods', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/preload.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'src/preload.js' }));

  assert.ok(src.includes('tasks: Object.freeze({'));
  for (const method of ['list:', 'get:', 'start:', 'cancel:', 'claim:', 'ack:', 'dismiss:', 'recheck:', 'logs:', 'summary:', 'onEvent:']) {
    assert.ok(src.includes(method), `preload.js tasks namespace must expose ${method}`);
  }
  assert.ok(src.includes("ipcRenderer.on('tasks:event'"));
});
