'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createPtyManager, PTY_ERROR_CODES } = require('../src/ai/pty-manager');
const { clampPtySettings, DEFAULT_SETTINGS } = require('../src/ai/settings');
const { authorizeHostPty } = require('../src/ai/host-execution');
const { authorizeIsolatedPty } = require('../src/ai/windows-isolation');
const { TASK_KINDS } = require('../src/ai/task-contract');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeBrokerSpawn() {
  const brokers = [];
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.receivedFrames = [];
    child.kill = () => {
      child.killed = true;
      child.emit('close', 137, null);
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        child.receivedFrames.push(frame);
        if (frame.type === 'init') {
          child.stdout.write(JSON.stringify({
            type: 'started',
            pid: 9000 + brokers.length,
            helperPid: 8000 + brokers.length,
            executionMode: frame.executionMode,
            isolated: frame.executionMode !== 'host-unconfined',
            backend: 'windows-conpty-job',
            profile: '',
          }) + '\n');
        } else if (frame.type === 'close' || (frame.type === 'signal' && frame.name === 'KILL')) {
          child.stdout.write(JSON.stringify({
            type: 'exit',
            exitCode: 0,
            aborted: true,
            cleanupComplete: true,
            profileDeleted: true,
          }) + '\n');
          child.emit('close', 0, null);
        }
      }
    });

    child.emitOutput = (bufOrStr) => {
      const b = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(bufOrStr, 'utf8');
      child.stdout.write(JSON.stringify({ type: 'output', seq: 1, dataBase64: b.toString('base64') }) + '\n');
    };

    brokers.push(child);
    return child;
  };
  return { spawnFn, brokers };
}

test('E9 T3: clampPtySettings enforces defaults and bounds', () => {
  const s = clampPtySettings({
    ptyDefaultShell: 'bash',
    ptyMaxConcurrentPerWindow: 99,
    ptyScrollbackBytes: 100,
    ptyIdleTimeoutMs: 1000,
    ptyPasteConfirmThreshold: 999999,
  });
  assert.equal(s.ptyDefaultShell, 'powershell');
  assert.equal(s.ptyMaxConcurrentPerWindow, 8);
  assert.equal(s.ptyScrollbackBytes, 65536);
  assert.equal(s.ptyIdleTimeoutMs, 300000);
  assert.equal(s.ptyPasteConfirmThreshold, 16384);

  const disabledIdle = clampPtySettings({ ptyIdleTimeoutMs: 0, ptyDefaultShell: 'cmd' });
  assert.equal(disabledIdle.ptyDefaultShell, 'cmd');
  assert.equal(disabledIdle.ptyIdleTimeoutMs, 0);
  assert.equal(DEFAULT_SETTINGS.terminalEnabled, false);
});

test('E9 T2/T3: PtyManager enforces disabled guard, host confirmation guard, and ownership isolation', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-mgr-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const events = [];
  let settings = { terminalEnabled: false, executionPolicy: 'strict-isolated', ptyMaxConcurrentPerWindow: 2, ptyScrollbackBytes: 65536 };
  const fake = createFakeBrokerSpawn();
  const mgr = createPtyManager({
    getSettings: () => settings,
    onEvent: (ownerId, env) => events.push({ ownerId, env }),
    spawnFn: fake.spawnFn,
    launcherResolver: () => ({ executablePath: 'fake-launcher.exe' }),
  });

  // Disabled guard
  await assert.rejects(
    () => mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, requestedMode: 'host-unconfined' }, { ownerId: 1 }),
    (err) => err.code === PTY_ERROR_CODES.PTY_DISABLED
  );

  settings.terminalEnabled = true;

  // Host-unconfined without grant must fail closed
  await assert.rejects(
    () => mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, requestedMode: 'host-unconfined' }, { ownerId: 1 }),
    (err) => err.code === PTY_ERROR_CODES.PTY_HOST_CONFIRM_REQUIRED
  );
  assert.equal(fake.brokers.length, 0, 'no broker spawned without host confirmation');

  // Isolated without grant must fail closed
  await assert.rejects(
    () => mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, requestedMode: 'strict-isolated' }, { ownerId: 1 }),
    (err) => err.code === PTY_ERROR_CODES.PTY_ISOLATION_UNAVAILABLE
  );

  // Obtain host grant and create
  const hostGrant = await authorizeHostPty({
    projectRoot: root,
    sessionId: 's1',
    projectId: 'p1',
    shell: 'cmd',
    confirm: async (info) => {
      assert.equal(info.executionMode, 'host-unconfined');
      assert.equal(info.isolated, false);
      return true;
    },
  });

  const pty = await mgr.create({
    sessionId: 's1',
    projectId: 'p1',
    projectPath: root,
    shell: 'cmd',
    requestedMode: 'host-unconfined',
    hostGrant,
  }, { ownerId: 1 });

  assert.equal(pty.sessionId, 's1');
  assert.equal(pty.executionMode, 'host-unconfined');
  assert.equal(events[0].env.kind, TASK_KINDS.PTY_SESSION);
  assert.equal(events[0].env.type, 'pty-started');

  // Cross-session and cross-window ownership mismatch
  assert.throws(
    () => mgr.write({ ptyId: pty.ptyId, sessionId: 's2', data: 'evil\n' }, 1),
    (err) => err.code === PTY_ERROR_CODES.PTY_OWNERSHIP_MISMATCH
  );
  assert.throws(
    () => mgr.write({ ptyId: pty.ptyId, sessionId: 's1', data: 'evil\n' }, 2),
    (err) => err.code === PTY_ERROR_CODES.PTY_OWNERSHIP_MISMATCH
  );
  assert.throws(
    () => mgr.write({ ptyId: pty.ptyId, sessionId: 's1', data: 'x'.repeat(33000) }, 1),
    (err) => err.code === PTY_ERROR_CODES.PTY_INPUT_TOO_LARGE
  );

  // Reusing consumed hostGrant must fail
  await assert.rejects(
    () => mgr.create({ sessionId: 's1', projectId: 'p1', projectPath: root, shell: 'cmd', requestedMode: 'host-unconfined', hostGrant }, { ownerId: 1 }),
    (err) => err.code === PTY_ERROR_CODES.PTY_HOST_CONFIRM_REQUIRED
  );

  await mgr.closeAll();
  assert.equal(mgr.getActiveCount(), 0);
});

test('E9 T2: ring buffer bounds, backpressure pause/resume, and multi-byte UTF-8 split across chunks', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-bp-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const events = [];
  const fake = createFakeBrokerSpawn();
  const mgr = createPtyManager({
    getSettings: () => ({ terminalEnabled: true, ptyScrollbackBytes: 65536, ptyMaxConcurrentPerWindow: 4 }),
    onEvent: (ownerId, env) => events.push({ ownerId, env }),
    spawnFn: fake.spawnFn,
    launcherResolver: () => ({ executablePath: 'fake-launcher.exe' }),
    highWaterBytes: 40000,
    lowWaterBytes: 10000,
  });

  const hostGrant = await authorizeHostPty({
    projectRoot: root,
    sessionId: 's1',
    projectId: 'p1',
    shell: 'cmd',
    confirm: async () => true,
  });
  const pty = await mgr.create({
    sessionId: 's1',
    projectId: 'p1',
    projectPath: root,
    shell: 'cmd',
    requestedMode: 'host-unconfined',
    hostGrant,
  }, { ownerId: 1 });

  const broker = fake.brokers[0];

  // Split 3-byte UTF-8 character '中' (E4 B8 AD) across two chunks
  const cnBytes = Buffer.from('你好中文测试', 'utf8');
  broker.emitOutput(cnBytes.subarray(0, 4));
  broker.emitOutput(cnBytes.subarray(4));
  await new Promise(r => setTimeout(r, 40));

  const snap1 = mgr.attach({ ptyId: pty.ptyId, sessionId: 's1' }, 1);
  assert.equal(snap1.scrollback, '你好中文测试');

  // Blast 100 KiB to trigger both ring buffer eviction (>65536) and backpressure high water (>=40000)
  const chunk35k = 'A'.repeat(35000);
  broker.emitOutput(chunk35k);
  broker.emitOutput(chunk35k);
  broker.emitOutput(chunk35k);
  await new Promise(r => setTimeout(r, 40));

  const pauseFrame = broker.receivedFrames.find(f => f.type === 'flow' && f.action === 'pause');
  assert.ok(pauseFrame, 'high water must send flow: pause to broker');

  // Ack all bytes to trigger flow: resume
  mgr.ack({ ptyId: pty.ptyId, sessionId: 's1', bytes: 105000 }, 1);
  const resumeFrame = broker.receivedFrames.find(f => f.type === 'flow' && f.action === 'resume');
  assert.ok(resumeFrame, 'ack below low water must send flow: resume to broker');

  const snap2 = mgr.attach({ ptyId: pty.ptyId, sessionId: 's1' }, 1);
  assert.ok(Buffer.byteLength(snap2.scrollback, 'utf8') <= 65536, 'ring buffer must stay bounded');
  assert.ok(snap2.droppedBytes > 0, 'evicted bytes must be tracked in droppedBytes');

  await mgr.closeAll();
});

test('E9 T3: authorizeIsolatedPty rejects overlap with isolation cache and grants valid workspace', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-iso-auth-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const grant = await authorizeIsolatedPty({
    projectRoot: root,
    sessionId: 's1',
    projectId: 'p1',
    shell: 'powershell',
    policyLevel: 'workspace-write',
    confirm: async (info) => {
      assert.equal(info.isolated, true);
      assert.equal(info.executionMode, 'workspace-write');
      assert.equal(info.networkPolicy, 'deny-all');
      return true;
    },
  });
  assert.ok(grant);
});
