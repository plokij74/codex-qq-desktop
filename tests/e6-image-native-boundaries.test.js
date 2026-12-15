'use strict';
// Opt-in because the unchanged broker intentionally shares its per-user mutex
// and recovery root with the production executable. Run serially, never beside
// other native tests: CODEX_E6_BOUNDARY_NATIVE=1 node --test <this file>.
// This switch gates TESTS ONLY; no production module reads it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { inspectNativeBuild } = require('../src/ai/native-isolation-build');
const { helperEnvironment } = require('../src/ai/windows-isolation');
const { createAttachmentBudget } = require('../src/ai/attachment-contract');
const { png } = require('./helpers/e6-image-fixture');
const root = path.resolve(__dirname, '..');
const nativeDirectory = path.join(root, 'src/native/windows-isolation');
const decoderPath = path.join(root, 'src/ai/image-decoder.js');
const fixturePath = path.join(__dirname, 'fixtures/e6-image-boundary-worker.cs');
const windows = process.platform === 'win32';
const enabled = windows && process.env.CODEX_E6_BOUNDARY_NATIVE === '1';
const maxBytes = 2 * 1024 * 1024;
const runtimeRoot = path.join(os.tmpdir(), 'codex-e6-image-runtime');
const injectionAnchor = '   stage="inspect";ImageHeader header=ImageInspect(bytes);';
const injection = '   if(ImageBoundaryFixture(bytes))return 0;\n';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function sourceSnapshot() {
  return Object.fromEntries(['Launcher.cs', 'ImageDecoder.cs', 'Launcher.exe', 'Launcher.manifest.json'].map(name => {
    const file = path.join(nativeDirectory, name); return [name, fs.existsSync(file) ? hash(fs.readFileSync(file)) : null];
  }));
}
function instrument(source) {
  assert.equal(source.split(injectionAnchor).length, 2, 'one exact reviewed worker seam required');
  const modified = source.replace(injectionAnchor, injection + injectionAnchor);
  assert.equal(modified.replace(injection, ''), source, 'only the post-verification worker dispatch may change');
  const workerStart = source.indexOf(' static int ImageWorker(bool diagnostic)');
  assert.ok(workerStart > 0, 'worker boundary must be located');
  assert.equal(hash(modified.slice(0, workerStart)), hash(source.slice(0, workerStart)), 'entire production broker is byte-for-byte unchanged');
  return modified;
}
function loadModule(file, overrides, moduleDirectory = path.dirname(file)) {
  const localRequire = createRequire(file), module = { exports: {} };
  const fn = vm.runInThisContext(`(function(require,module,exports,__filename,__dirname){\n${fs.readFileSync(file, 'utf8')}\n})`, { filename: file });
  fn(name => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name), module, module.exports, file, moduleDirectory);
  return module.exports;
}
function frame(bytes) {
  const header = Buffer.alloc(18); header.write('E6IM0001'); header.writeUInt32LE(2, 8); header.writeUInt32LE(bytes.length, 12); header.write('{}', 16);
  return Buffer.concat([header, bytes]);
}
function command(mode) { return Buffer.concat([png().subarray(0, 8), Buffer.from('E6-BOUNDARY-TEST:' + mode)]); }
function parseResult(bytes) {
  assert.ok(bytes.length >= 16); assert.equal(bytes.toString('ascii', 0, 8), 'E6IM0001');
  const m = bytes.readUInt32LE(8), n = bytes.readUInt32LE(12);
  assert.ok(m > 0 && m <= 16384); assert.ok(n <= maxBytes); assert.equal(bytes.length, 16 + m + n);
  return { meta: JSON.parse(bytes.toString('utf8', 16, 16 + m)), bytes: bytes.subarray(16 + m) };
}
function runtimeEntries() { return fs.existsSync(runtimeRoot) ? fs.readdirSync(runtimeRoot).sort() : []; }
function assertPidGone(pid) {
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH', `process ${pid} must have exited before slot reuse`);
}
function childPids(parentPid) {
  assert.ok(Number.isSafeInteger(parentPid) && parentPid > 0);
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const value = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parentPid}' | Where-Object Name -eq 'worker.exe' | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(value.error, undefined); assert.equal(value.status, 0, value.stderr);
  const text = value.stdout.trim(); return text ? [JSON.parse(text)].flat() : [];
}
function assertClean(baseline, pids = []) { assert.deepEqual(runtimeEntries(), baseline, 'no private worker directory or pending journal remains'); pids.forEach(assertPidGone); }
function raw(executable, bytes, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, options.probe ? ['--decode-image', '--probe'] : ['--decode-image'], { windowsHide: true, env: helperEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [], errors = []; let length = 0, failure, workers = [];
    const started = Date.now();
    const observation = options.observeWorker ? setTimeout(() => { try { workers = childPids(child.pid); } catch (error) { failure = error; } }, 1500) : null;
    const watchdog = setTimeout(() => { failure = new Error('test watchdog: broker exceeded cleanup budget'); child.kill(); }, 20000);
    child.on('error', error => { failure = error; }); child.stdin.on('error', () => {});
    child.stdout.on('data', part => { length += part.length; if (length > maxBytes + 16400) { failure = new Error('unbounded broker output'); child.kill(); } else chunks.push(part); });
    child.stderr.on('data', part => errors.push(part));
    child.once('close', status => {
      clearTimeout(watchdog); clearTimeout(observation);
      try { if (failure) throw failure; assert.equal(status, 0); assert.equal(Buffer.concat(errors).length, 0); resolve({ ...parseResult(Buffer.concat(chunks)), pid: child.pid, workers, elapsedMs: Date.now() - started }); } catch (error) { reject(error); }
    });
    child.stdin.end(options.probe ? undefined : frame(bytes));
  });
}
async function listener() {
  let connections = 0;
  const server = net.createServer(socket => { connections++; socket.end(); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => { const socket = net.connect(port, '127.0.0.1'); socket.once('error', reject); socket.once('close', resolve); });
  assert.equal(connections, 1, 'host positive control reaches the same local listener');
  return { port, connections: () => connections, close: () => new Promise(resolve => server.close(resolve)) };
}
function removeOwnedTemp(directory) {
  // Never delete a computed/unverified temp path, a symlink or the shared runtime.
  const resolved = path.resolve(directory), physical = fs.realpathSync.native(directory);
  assert.equal(physical.toLowerCase(), resolved.toLowerCase());
  assert.equal(path.dirname(physical).toLowerCase(), fs.realpathSync.native(os.tmpdir()).toLowerCase());
  assert.match(path.basename(physical), /^codex-e6-boundaries-[A-Za-z0-9]+$/);
  assert.equal(fs.lstatSync(directory).isSymbolicLink(), false);
  fs.rmSync(resolved, { recursive: true, force: false });
}
function compile(directory, port) {
  const launcher = fs.readFileSync(path.join(nativeDirectory, 'Launcher.cs'), 'utf8');
  const decoder = fs.readFileSync(path.join(nativeDirectory, 'ImageDecoder.cs'), 'utf8');
  const projectPath = fixturePath.replaceAll('"', '""');
  const fixture = fs.readFileSync(fixturePath, 'utf8').replace('@@PROJECT_PATH@@', projectPath).replace('const int BoundaryLoopbackPort=0;', `const int BoundaryLoopbackPort=${port};`);
  const sources = { 'Launcher.cs': launcher, 'ImageDecoder.cs': instrument(decoder), 'BoundaryWorker.cs': fixture };
  for (const [name, content] of Object.entries(sources)) fs.writeFileSync(path.join(directory, name), content, { flag: 'wx' });
  const executable = path.join(directory, 'BoundaryFixture.exe');
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/reference:System.Web.Extensions.dll', `/out:${executable}`, ...Object.keys(sources).map(name => path.join(directory, name))], { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(built.error, undefined); assert.equal(built.status, 0, built.stdout + built.stderr);
  return { executable, sourceHashes: Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, hash(source)])), executableHash: hash(fs.readFileSync(executable)) };
}

test('E6 boundary fixture has one test-only worker seam, no broker/security edits', () => {
  instrument(fs.readFileSync(path.join(nativeDirectory, 'ImageDecoder.cs'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(nativeDirectory, 'Launcher.cs'), 'utf8').includes('ImageBoundaryFixture'), false);
});

test('E6 absent native artifact fails closed before spawn with unchanged production JS', { skip: !windows }, async () => {
  let spawnCount = 0;
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'codex-e6-boundaries-'));
  try {
    // Evaluate unchanged build-inspection code against an actually empty isolated
    // tree, rather than deleting/renaming the shared launcher or mocking its result.
    const missingBuild = loadModule(path.join(root, 'src/ai/native-isolation-build.js'), {}, path.join(directory, 'ai'));
    assert.deepEqual(missingBuild.inspectNativeBuild(), { available: false, reason: 'Native launcher has not been built', detail: 'ENOENT' });
    const isolation = loadModule(path.join(root, 'src/ai/windows-isolation.js'), { './native-isolation-build': missingBuild });
    const { decodeImage } = loadModule(decoderPath, { './windows-isolation': isolation, 'node:child_process': { spawn() { spawnCount++; throw new Error('must not spawn'); } } });
    const budget = createAttachmentBudget();
    await budget.withWork({}, async work => { await assert.rejects(decodeImage(png(), { name: 'missing.png', work }), { code: 'ATTACHMENT_IMAGE_DECODER_UNAVAILABLE' }); assert.equal(budget.snapshot().workBytes, 0); });
    assert.equal(spawnCount, 0); assert.equal(budget.snapshot().activeWork, 0);
  } finally { removeOwnedTemp(directory); }
});

test('E6 actual Windows boundary evidence: instrumented build, unchanged broker', { skip: enabled ? false : 'explicit serial CODEX_E6_BOUNDARY_NATIVE=1 required', timeout: 180000 }, async t => {
  const original = sourceSnapshot(), build = inspectNativeBuild();
  assert.equal(build.available, true, build.reason); // Never builds or repairs production.
  const baseline = runtimeEntries(); assert.deepEqual(baseline, [], 'requires an idle clean native runtime; do not race another suite');
  const local = await listener();
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'codex-e6-boundaries-'));
  try {
    const fixture = compile(directory, local.port);
    t.diagnostic(JSON.stringify({ evidence: 'instrumented-test-build; not production artifact', node: process.version, windows: os.release(), production: build, fixture: { sourceHashes: fixture.sourceHashes, executableHash: fixture.executableHash }, seam: 'one dispatch after worker token/job/input verification; broker and Launcher.cs unchanged' }));
    await t.test('same production artifact: probe succeeds, native files unchanged', async () => {
      const value = await raw(build.executablePath, null, { probe: true });
      assert.equal(value.meta.ok, true, JSON.stringify(value.meta)); assert.equal(value.meta.isolated, true); assert.equal(value.meta.cleanupComplete, true);
      assertClean(baseline, [value.pid]); assert.deepEqual(sourceSnapshot(), original);
    });
    await t.test('instrumented worker: actual project/network denial, process and commit limits', async () => {
      assert.ok(fs.readFileSync(fixturePath).length > 0, 'host positive control reads exact project fixture');
      const { meta, pid } = await raw(fixture.executable, command('boundaries'));
      t.diagnostic(JSON.stringify(meta));
      assert.equal(meta.ok, true); assert.equal(meta.isolated, true); assert.equal(meta.cleanupComplete, true); assert.equal(meta.fixture, 'instrumented-worker-boundaries');
      assert.equal(meta.projectFileOpened, false); assert.equal(meta.projectFileError, 5);
      assert.equal(meta.networkConnected, false); assert.equal(meta.networkTimedOut, false, 'timeout is not positive deny evidence'); assert.equal(meta.networkError, 10013); assert.equal(local.connections(), 1);
      assert.equal(meta.maxProcesses, 1); assert.equal(meta.maxProcessMemoryBytes, 268435456); assert.equal(meta.maxJobMemoryBytes, 268435456); assert.equal(meta.jobFlags & 0x2308, 0x2308);
      assert.equal(meta.childSpawned, false); assert.equal(meta.childSpawnError, 1816, 'self-spawn must fail with ERROR_NOT_ENOUGH_QUOTA, not merely inaccessible executable');
      assert.equal(meta.smallCommitSucceeded, true); assert.equal(meta.excessiveCommitSucceeded, false); assert.ok([8, 1455, 1816].includes(meta.excessiveCommitError), 'actual allocation denial code'); assert.equal(meta.allocationsFreed, true);
      assertClean(baseline, [pid, meta.workerPid]);
    });
    await t.test('instrumented worker output byte limit minus one / exact / plus one', async () => {
      for (const length of [maxBytes - 1, maxBytes, maxBytes + 1]) {
        const value = await raw(fixture.executable, command('body:' + length));
        assert.equal(value.meta.cleanupComplete, true); assert.equal(value.meta.isolated, true);
        assert.equal(value.meta.ok, length <= maxBytes); assert.equal(value.bytes.length, length <= maxBytes ? length : 0);
        if (length > maxBytes) assert.equal(value.meta.code, 'ATTACHMENT_IMAGE_INVALID');
        assertClean(baseline, [value.pid]);
      }
    });
    await t.test('raw instrumented hang: independent native ten-second deadline cleans before next admission', async () => {
      // Direct framed protocol only: no decodeImage module, JS deadline, AbortSignal
      // or cancel byte. Closing stdin yields EOF, which the broker does not cancel.
      // The twenty-second test guard is failure-only and never claims cleanup.
      const value = await raw(fixture.executable, command('hang'), { observeWorker: true });
      assert.equal(value.meta.ok, false); assert.equal(value.meta.code, 'ATTACHMENT_IMAGE_DECODE_TIMEOUT');
      assert.equal(value.meta.isolated, true); assert.equal(value.meta.cleanupComplete, true); assert.equal(value.bytes.length, 0);
      assert.equal(value.workers.length, 1, 'one established isolated worker observed before native deadline');
      assert.ok(value.elapsedMs >= 9900 && value.elapsedMs < 15000, 'native ten-second deadline, not fifteen-second broker watchdog or twenty-second test guard');
      assertClean(baseline, [value.pid, ...value.workers]);
      const next = await raw(fixture.executable, png());
      assert.equal(next.meta.ok, true); assert.equal(next.meta.isolated, true); assert.equal(next.meta.cleanupComplete, true); assert.equal(next.meta.width, 2);
      assertClean(baseline, [next.pid]); assert.deepEqual(sourceSnapshot(), original);
      t.diagnostic(JSON.stringify({ mode: 'raw-native-timeout', elapsedMs: value.elapsedMs, workerCountBeforeDeadline: value.workers.length, nativeFailure: value.meta, nextAdmission: 'actual PNG decode succeeded', jsCancellationUsed: false }));
    });
    const children = [];
    const { decodeImage } = loadModule(decoderPath, {
      './windows-isolation': { helperEnvironment, getVerifiedNativeLauncher: () => fixture.executable },
      'node:child_process': { spawn(...args) {
        const child = spawn(...args), output = []; let size = 0;
        child.stdout.on('data', part => { size += part.length; if (size <= maxBytes + 16400) output.push(part); });
        child.once('close', () => { child.boundaryOutput = Buffer.concat(output); });
        children.push(child); return child;
      } },
    });
    function assertBrokerCleanup(child) { const value = parseResult(child.boundaryOutput); assert.equal(value.meta.cleanupComplete, true); assert.equal(value.meta.isolated, true); assert.equal(value.meta.ok, false); return value.meta; }
    async function nextAdmission(work) { const result = await decodeImage(png(), { name: 'next.png', work }); assert.equal(result.width, 2); result.release(); assertClean(baseline, [children.at(-1).pid]); }
    for (const [mode, code] of [['hang', 'ATTACHMENT_IMAGE_DECODE_TIMEOUT'], ['crash', 'ATTACHMENT_IMAGE_DECODER_UNAVAILABLE'], ['overlong', 'ATTACHMENT_IMAGE_INVALID']]) {
      await t.test(`instrumented ${mode}: real broker cleanup, zero ledger, next admission`, async () => {
        const budget = createAttachmentBudget(), started = Date.now();
        await budget.withWork({}, async work => {
          const pending = decodeImage(command(mode), { name: 'fixture.png', work });
          await assert.rejects(decodeImage(png(), { name: 'busy.png', work }), { code: 'ATTACHMENT_WORK_BUSY' });
          await assert.rejects(pending, { code });
          const nativeFailure = assertBrokerCleanup(children.at(-1));
          t.diagnostic(JSON.stringify({ mode, nativeFailure }));
          assert.equal(budget.snapshot().workBytes, 0); assertClean(baseline, [children.at(-1).pid]);
          if (mode === 'hang') assert.ok(Date.now() - started >= 9000, 'production ten-second deadline remains unchanged');
          await nextAdmission(work); assert.equal(budget.snapshot().workBytes, 0);
        });
        assert.equal(budget.snapshot().activeWork, 0);
      });
    }
    await t.test('instrumented established hung worker cancel: BUSY through close then next admission', async () => {
      const budget = createAttachmentBudget(), controller = new AbortController();
      await budget.withWork({}, async work => {
        const pending = decodeImage(command('hang'), { name: 'fixture.png', work, signal: controller.signal });
        const rejected = assert.rejects(pending, { code: 'ABORTED' });
        const broker = children.at(-1);
        // This bounded observation is test readiness, not a claim based on immediate abort.
        await new Promise(resolve => setTimeout(resolve, 1500));
        const workers = childPids(broker.pid);
        controller.abort(); // Always cancel even if readiness assertion fails.
        await assert.rejects(decodeImage(png(), { name: 'busy.png', work }), { code: 'ATTACHMENT_WORK_BUSY' });
        await rejected;
        assertBrokerCleanup(broker);
        assert.equal(workers.length, 1, 'a real worker was present before cancel');
        assertClean(baseline, [broker.pid, ...workers]); assert.equal(budget.snapshot().workBytes, 0);
        await nextAdmission(work); assert.equal(budget.snapshot().workBytes, 0);
      });
      assert.equal(budget.snapshot().activeWork, 0);
    });
    assert.deepEqual(sourceSnapshot(), original, 'no production source/build artifact changed');
  } finally {
    await local.close();
    assert.deepEqual(sourceSnapshot(), original, 'production source/build artifacts remain intact');
    removeOwnedTemp(directory);
  }
});
