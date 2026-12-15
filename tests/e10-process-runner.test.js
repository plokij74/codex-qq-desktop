'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createBackgroundProcessRunner } = require('../src/ai/background-process-runner');

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e10-proc-proj-'));
}

test('T3: startProcess fails closed with OS_ISOLATION_UNAVAILABLE when no grant or host confirm provided', async () => {
  const proj = makeTempProject();
  try {
    const runner = createBackgroundProcessRunner();
    const run = runner.startProcess({ projectRoot: proj, command: 'echo hello', sessionKey: 's1' });
    await assert.rejects(() => run.done, (err) => err && err.code === 'OS_ISOLATION_UNAVAILABLE');
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('T3: startProcess runs real process with host confirmation, captures redacted output, and verifies real cancellation', async () => {
  const proj = makeTempProject();
  try {
    const runner = createBackgroundProcessRunner({ cancelGraceMs: 2500 });
    const cmd = process.platform === 'win32'
      ? 'Write-Output "Bearer tok_secret_123"; Start-Sleep -Seconds 20'
      : 'echo "Bearer tok_secret_123"; sleep 20';

    let spawnedPid = null;
    const run = runner.startProcess({
      projectRoot: proj,
      command: cmd,
      sessionKey: 's-cancel',
      confirmHostExecution: async () => true,
      onStarted: ({ pid }) => { spawnedPid = pid; },
    });

    // Wait briefly for child to spawn
    const waitStart = Date.now();
    while (!spawnedPid && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(spawnedPid > 0, 'child process should have spawned');

    const cancelRes = await run.cancel();
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.cancelVerified, true);

    const finalRes = await run.done;
    assert.equal(finalRes.cancelled, true);
    assert.equal(finalRes.cancelVerified, true);
    assert.ok(!finalRes.logTail.includes('tok_secret_123'));
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('T3: startProcess returns TASK_CANCEL_UNVERIFIED if stubborn process does not exit within grace window', async () => {
  const proj = makeTempProject();
  try {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 999999;
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = new EventEmitter();

    const runner = createBackgroundProcessRunner({
      cancelGraceMs: 120,
      spawn: () => fakeChild,
      terminateProcessTree: () => {},
      isPidAlive: () => true,
    });

    const run = runner.startProcess({
      projectRoot: proj,
      command: 'echo stubborn',
      sessionKey: 's-stubborn',
      confirmHostExecution: async () => true,
    });
    await new Promise((r) => setTimeout(r, 20));
    const cancelRes = await run.cancel();
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.code, 'TASK_CANCEL_UNVERIFIED');
    assert.equal(cancelRes.cancelVerified, false);

    // Clean up fakeChild so done promise resolves
    fakeChild.emit('close', -1);
    await run.done;
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('T3: startFetch and startParse wrap web-fetch and sandboxed document parsing cleanly', async () => {
  const proj = makeTempProject();
  try {
    const docPath = path.join(proj, 'notes.html');
    fs.writeFileSync(docPath, '<html><head><title>E10 Doc</title></head><body><h1>Hello</h1><p>Bearer secret_xyz</p></body></html>', 'utf8');

    const runner = createBackgroundProcessRunner({
      fetchUrl: async (url) => ({
        ok: true,
        url,
        status: 200,
        contentType: 'text/html',
        title: 'Mock Page',
        text: 'Content with api_key=sk-1234567890abcdef',
        bytes: 120,
        truncated: false,
      }),
    });

    const fetchRun = runner.startFetch({ url: 'https://example.com/e10' });
    const fetchRes = await fetchRun.done;
    assert.equal(fetchRes.ok, true);
    assert.equal(fetchRes.resultSummary.title, 'Mock Page');
    assert.ok(!fetchRes.resultSummary.excerpt.includes('sk-1234567890abcdef'));

    const parseRun = runner.startParse({ projectRoot: proj, filePath: 'notes.html' });
    const parseRes = await parseRun.done;
    assert.equal(parseRes.ok, true);
    assert.equal(parseRes.resultSummary.title, 'E10 Doc');
    assert.ok(parseRes.resultSummary.excerpt.includes('Hello'));
    assert.ok(!parseRes.resultSummary.excerpt.includes('secret_xyz'));
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
