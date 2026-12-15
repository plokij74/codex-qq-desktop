'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { inspectNativeBuild } = require('../src/ai/native-isolation-build');

function inspectObjectIdentity(value) {
  const stat = fs.statSync(value, { bigint: true });
  return `${stat.dev.toString()}:${stat.ino.toString()}`;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8', windowsHide: true });
  return typeof res.stdout === 'string' && res.stdout.includes(String(pid));
}

function startBroker(initPayload) {
  const build = inspectNativeBuild();
  assert.equal(build.available, true, 'Native launcher must be built');
  const child = spawn(build.executablePath, ['--pty'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  let stdoutBuf = '';
  let rawText = '';
  const frames = [];
  const waiters = [];

  function notify() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred()) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve();
      }
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame.type === 'output' && frame.dataBase64) {
        rawText += Buffer.from(frame.dataBase64, 'base64').toString('utf8');
      }
      notify();
    }
  });

  const send = (obj) => {
    child.stdin.write(JSON.stringify(obj) + '\n');
  };

  const waitFor = (pred, timeoutMs = 15000, label = 'condition') => new Promise((resolve, reject) => {
    if (pred()) return resolve();
    const timer = setTimeout(() => {
      const idx = waiters.findIndex(w => w.timer === timer);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error(`Timeout waiting for ${label}. Frames=${JSON.stringify(frames.filter(f => f.type !== 'output'))}, textTail=${JSON.stringify(rawText.slice(-400))}`));
    }, timeoutMs);
    waiters.push({ pred, resolve, timer });
  });

  send({ type: 'init', ...initPayload });

  return {
    child,
    frames,
    getText: () => rawText,
    send,
    writeInput: (str) => send({ type: 'input', dataBase64: Buffer.from(str, 'utf8').toString('base64') }),
    resize: (cols, rows) => send({ type: 'resize', cols, rows }),
    signal: (name) => send({ type: 'signal', name }),
    flow: (action) => send({ type: 'flow', action }),
    close: () => send({ type: 'close' }),
    waitFor,
    waitStarted: () => waitFor(() => frames.some(f => f.type === 'started' || f.type === 'exit' || f.type === 'error'), 15000, 'started'),
    waitExit: () => waitFor(() => frames.some(f => f.type === 'exit'), 15000, 'exit'),
  };
}

test('E9 native ConPTY host-unconfined: persistent shell state, UTF-8 Chinese, ANSI, and exit code', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-pty-host-');
  const sub = path.join(root, 'sub_dir');
  fs.mkdirSync(sub);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const broker = startBroker({
    executionMode: 'host-unconfined',
    shell: 'cmd',
    root,
    cwd: root,
    cols: 100,
    rows: 28,
    env: { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || 'C:\\Windows' },
  });
  t.after(() => { try { broker.child.kill(); } catch {} });

  await broker.waitStarted();
  const started = broker.frames.find(f => f.type === 'started');
  assert.ok(started, 'should emit started frame');
  assert.equal(started.isolated, false);
  assert.equal(started.backend, 'windows-conpty-job');

  broker.writeInput('cd sub_dir\r\n');
  broker.writeInput('set E9_VAR=PERSIST_OK\r\n');
  broker.writeInput('echo CWD=%CD% VAR=%E9_VAR% CN=你好世界\r\n');
  await broker.waitFor(() => broker.getText().includes('VAR=PERSIST_OK') && broker.getText().includes('CN=你好世界') && broker.getText().includes('sub_dir'), 15000, 'persistent state and Chinese output');

  broker.writeInput('exit 42\r\n');
  await broker.waitExit();
  const exitFrame = broker.frames.find(f => f.type === 'exit');
  assert.equal(exitFrame.exitCode, 42);
  assert.equal(exitFrame.cleanupComplete, true);
});

test('E9 native ConPTY host-unconfined: interactive Node program, dynamic resize, Ctrl+C, and grandchild cleanup', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-pty-inter-');
  const scriptPath = path.join(root, 'interactive.js');
  fs.writeFileSync(scriptPath, [
    'const readline = require("readline");',
    'const { spawn } = require("child_process");',
    'console.log("READY:" + process.stdout.columns + "x" + process.stdout.rows);',
    'process.stdout.on("resize", () => console.log("RESIZED:" + process.stdout.columns + "x" + process.stdout.rows));',
    'const rl = readline.createInterface({ input: process.stdin, output: process.stdout });',
    'rl.on("SIGINT", () => { console.log("GOT_SIGINT"); rl.close(); process.exit(130); });',
    'rl.on("line", (line) => {',
    '  const trimmed = line.trim();',
    '  if (trimmed === "PING") console.log("PONG_OK");',
    '  else if (trimmed === "SPIN") {',
    '    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });',
    '    console.log("GRANDCHILD:" + child.pid);',
    '  }',
    '});',
  ].join('\n'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const broker = startBroker({
    executionMode: 'host-unconfined',
    shell: 'cmd',
    root,
    cwd: root,
    cols: 80,
    rows: 24,
    env: { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || 'C:\\Windows' },
  });
  t.after(() => { try { broker.child.kill(); } catch {} });

  await broker.waitStarted();
  broker.writeInput(`"${process.execPath}" "${scriptPath}"\r\n`);
  await broker.waitFor(() => broker.getText().includes('READY:80x24'), 15000, 'interactive READY:80x24');

  // Dynamic resize
  broker.resize(132, 40);
  await broker.waitFor(() => broker.getText().includes('RESIZED:132x40'), 15000, 'RESIZED:132x40');

  // Interactive stdin
  broker.writeInput('PING\r\n');
  await broker.waitFor(() => broker.getText().includes('PONG_OK'), 15000, 'PONG_OK');

  // Spawn grandchild process then test Ctrl+C returns to shell, or KILL cleans up entire job tree
  broker.writeInput('SPIN\r\n');
  await broker.waitFor(() => /GRANDCHILD:(\d+)/.test(broker.getText()), 15000, 'GRANDCHILD pid');
  const match = broker.getText().match(/GRANDCHILD:(\d+)/);
  const grandchildPid = Number(match[1]);
  assert.ok(grandchildPid > 0, 'grandchild pid should be positive');
  assert.equal(isPidAlive(grandchildPid), true, 'grandchild should be alive before close');

  // Send Ctrl+C to interrupt foreground node process while keeping outer shell alive
  broker.signal('SIGINT');
  await broker.waitFor(() => broker.getText().includes('GOT_SIGINT'), 10000, 'GOT_SIGINT');
  await new Promise(r => setTimeout(r, 300));
  broker.writeInput('echo AFTER_CTRL_C_ALIVE\r\n');
  await broker.waitFor(() => broker.getText().includes('AFTER_CTRL_C_ALIVE'), 15000, 'shell alive after Ctrl+C');

  // Close broker -> Job Object KILL_ON_JOB_CLOSE must terminate grandchild too
  broker.close();
  await broker.waitExit();
  await new Promise(r => setTimeout(r, 300));
  assert.equal(isPidAlive(grandchildPid), false, 'grandchild process must be terminated by Job Object on PTY close');
});

test('E9 native ConPTY strict-isolated: AppContainer confinement and cleanup', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = makeTempDir('e9-pty-iso-root-');
  const cache = makeTempDir('e9-pty-iso-cache-');
  const temp = path.join(cache, 'run-temp');
  const outsideFile = path.join(os.tmpdir(), `e9-outside-${Date.now()}.txt`);
  fs.writeFileSync(path.join(root, 'inside.txt'), 'INSIDE_OK', 'utf8');
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  });

  const rootId = inspectObjectIdentity(root);
  const broker = startBroker({
    executionMode: 'strict-isolated',
    shell: 'cmd',
    root,
    cwd: root,
    rootObject: rootId,
    cwdObject: rootId,
    cache,
    temp,
    cols: 100,
    rows: 28,
    env: { SAFE_VAR: 'HELLO_ISO', OPENAI_API_KEY: 'sk-should-be-stripped' },
  });
  t.after(() => { try { broker.child.kill(); } catch {} });

  await broker.waitStarted();
  const started = broker.frames.find(f => f.type === 'started');
  if (!started) {
    const err = broker.frames.find(f => f.type === 'error');
    assert.fail(`Isolated ConPTY failed to start: ${JSON.stringify(err)}`);
  }
  assert.equal(started.isolated, true);
  assert.equal(started.executionMode, 'strict-isolated');

  // Inside read succeeds, secret env stripped, outside read denied
  broker.writeInput('type inside.txt\r\n');
  broker.writeInput('echo SAFE=%SAFE_VAR% KEY=%OPENAI_API_KEY%\r\n');
  broker.writeInput(`type "${outsideFile}" 2>&1 || echo OUTSIDE_DENIED\r\n`);
  await broker.waitFor(() => broker.getText().includes('INSIDE_OK') && broker.getText().includes('SAFE=HELLO_ISO') && broker.getText().includes('OUTSIDE_DENIED'), 15000, 'isolated checks');
  assert.equal(broker.getText().includes('OUTSIDE_SECRET'), false, 'must not read outside file in strict-isolated');
  assert.equal(broker.getText().includes('sk-should-be-stripped'), false, 'must not expose stripped secret env');

  broker.writeInput('exit 0\r\n');
  await broker.waitExit();
  const exitFrame = broker.frames.find(f => f.type === 'exit');
  assert.equal(exitFrame.cleanupComplete, true);
  assert.equal(exitFrame.profileDeleted, true);
});
