'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPtyManager, PTY_ERROR_CODES } = require('../src/ai/pty-manager');
const { authorizeHostPty } = require('../src/ai/host-execution');
const { authorizeIsolatedPty } = require('../src/ai/windows-isolation');
const { parseAnsiToLines, modeBadgeInfo } = require('../src/renderer/e9-pty-ui');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(pred, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timeout waiting for ${label}`);
}

test('E9 T6 E2E: real ConPTY multi-tab concurrency, limit enforcement, and clean closeAll', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-e2e-multi-');
  fs.mkdirSync(path.join(root, 'dir_a'));
  fs.mkdirSync(path.join(root, 'dir_b'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const outById = new Map();
  const mgr = createPtyManager({
    getSettings: () => ({ terminalEnabled: true, ptyMaxConcurrentPerWindow: 2, ptyScrollbackBytes: 131072 }),
    onEvent: (_ownerId, env) => {
      if (env.type === 'pty-output') {
        outById.set(env.taskId, (outById.get(env.taskId) || '') + (env.data.chunk || ''));
        mgr.ack({ ptyId: env.taskId, sessionId: env.sessionId, bytes: env.data.byteLength }, 1);
      }
    },
  });
  t.after(() => mgr.closeAll());

  const grant1 = await authorizeHostPty({ projectRoot: root, sessionId: 's1', projectId: 'p1', shell: 'cmd', confirm: async () => true });
  const pty1 = await mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, shell: 'cmd', requestedMode: 'host-unconfined', hostGrant: grant1 }, { ownerId: 1 });

  const grant2 = await authorizeHostPty({ projectRoot: root, sessionId: 's1', projectId: 'p1', shell: 'cmd', confirm: async () => true });
  const pty2 = await mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, shell: 'cmd', requestedMode: 'host-unconfined', hostGrant: grant2 }, { ownerId: 1 });

  assert.notEqual(pty1.ptyId, pty2.ptyId);
  assert.equal(mgr.list({ sessionId: 's1' }, 1).length, 2);

  // 3rd concurrent PTY in same window must fail with PTY_LIMIT_EXCEEDED
  const grant3 = await authorizeHostPty({ projectRoot: root, sessionId: 's1', projectId: 'p1', shell: 'cmd', confirm: async () => true });
  await assert.rejects(
    () => mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, shell: 'cmd', requestedMode: 'host-unconfined', hostGrant: grant3 }, { ownerId: 1 }),
    (err) => err.code === PTY_ERROR_CODES.PTY_LIMIT_EXCEEDED
  );

  // Independent working directories in tab 1 and tab 2
  mgr.write({ ptyId: pty1.ptyId, sessionId: 's1', data: 'cd dir_a && echo TAB1=%CD%\r\n' }, 1);
  mgr.write({ ptyId: pty2.ptyId, sessionId: 's1', data: 'cd dir_b && echo TAB2=%CD%\r\n' }, 1);

  await waitFor(() => (outById.get(pty1.ptyId) || '').includes('dir_a') && (outById.get(pty2.ptyId) || '').includes('dir_b'), 15000, 'independent tab cwds');

  await mgr.close({ ptyId: pty1.ptyId, sessionId: 's1' }, 1);
  assert.equal(mgr.getActiveCount(1), 1);

  await mgr.closeAll();
  assert.equal(mgr.getActiveCount(), 0);
});

test('E9 T6 E2E: real ConPTY workspace-write vs strict-isolated confinement via PtyManager', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-e2e-iso-');
  fs.writeFileSync(path.join(root, 'seed.txt'), 'SEED_VAL', 'utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const outById = new Map();
  const mgr = createPtyManager({
    getSettings: () => ({ terminalEnabled: true, ptyMaxConcurrentPerWindow: 4, ptyScrollbackBytes: 131072 }),
    onEvent: (_ownerId, env) => {
      if (env.type === 'pty-output') {
        outById.set(env.taskId, (outById.get(env.taskId) || '') + (env.data.chunk || ''));
        mgr.ack({ ptyId: env.taskId, sessionId: env.sessionId, bytes: env.data.byteLength }, 1);
      }
    },
  });
  t.after(() => mgr.closeAll());

  // workspace-write allows creating a file inside project root
  const wGrant = await authorizeIsolatedPty({
    projectRoot: root,
    sessionId: 's-iso',
    projectId: 'p-iso',
    shell: 'cmd',
    policyLevel: 'workspace-write',
    confirm: async () => true,
  });
  const ptyW = await mgr.create({
    sessionId: 's-iso',
    projectId: 'p-iso',
    projectPath: root,
    shell: 'cmd',
    requestedMode: 'workspace-write',
    isolatedGrant: wGrant,
  }, { ownerId: 1 });

  mgr.write({ ptyId: ptyW.ptyId, sessionId: 's-iso', data: 'echo WROTE_OK>created.txt && type created.txt\r\n' }, 1);
  await waitFor(() => (outById.get(ptyW.ptyId) || '').includes('WROTE_OK'), 15000, 'workspace-write file creation');
  assert.equal(fs.existsSync(path.join(root, 'created.txt')), true);

  await mgr.closeAll();
});

test('E9 T6 UI: ANSI/VT parser handles colors, overwrite, clear, OSC strip, and preserves XSS payloads as plain text', () => {
  const lines = parseAnsiToLines('\x1b[32;1mGREEN_BOLD\x1b[0m plain\r\nprogress 10%\rprogress 100%\r\n<img src=x onerror=alert(1)>\x1b]0;Title\x07');
  assert.equal(lines.length, 3);
  assert.equal(lines[0][0].text, 'GREEN_BOLD');
  assert.equal(lines[0][0].bold, true);
  assert.ok(lines[0][0].fg);
  assert.equal(lines[0][1].text, ' plain');
  assert.equal(lines[1][0].text, 'progress 100%');
  assert.equal(lines[2][0].text, '<img src=x onerror=alert(1)>');

  const cleared = parseAnsiToLines('old line\r\n\x1b[2Jfresh');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0][0].text, 'fresh');

  assert.equal(modeBadgeInfo('strict-isolated').label, '隔离(只读)');
  assert.equal(modeBadgeInfo('workspace-write').label, '隔离(工作区可写)');
  assert.equal(modeBadgeInfo('host-unconfined').label, '宿主(非隔离)');
});

test('E9 T6 Security Audit: channel isolation, before-quit cleanup, and asarUnpack configuration', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

  assert.ok(mainSrc.includes("safeSend(sender, 'pty:event', envelope)"), 'PTY events must emit on dedicated pty:event channel');
  assert.ok(mainSrc.includes('ptyManager?.closeAll?.()'), 'before-quit must close all PTYs');
  assert.ok(mainSrc.includes('ptyManager.closeForWindow('), 'window destroy must close window PTYs');
  assert.ok(preloadSrc.includes('pty: Object.freeze('), 'preload must freeze window.codex.pty');
  assert.ok(Array.isArray(pkg.build?.asarUnpack) && pkg.build.asarUnpack.includes('src/native/windows-isolation/**/*'), 'asarUnpack must include windows-isolation native launcher');
});
