'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCiWatchStore } = require('../src/ai/ci-watch-store');
const { createCiWatchManager } = require('../src/ai/ci-watch-manager');

function mockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from(String(str), 'utf8'),
    decryptString: (buf) => Buffer.from(buf).toString('utf8'),
  };
}

function makeStubGithub(sha = 'a'.repeat(40)) {
  let pollCalls = 0;
  return {
    get pollCalls() { return pollCalls; },
    async getCiWatchRepository({ projectPath }) {
      return {
        ok: true,
        repository: { repoKey: 'github.com/acme/demo', host: 'github.com', nameWithOwner: 'acme/demo', repoRoot: projectPath },
      };
    },
    async getCiWatchOrigin() {
      return { ok: true, repoKey: 'github.com/acme/demo' };
    },
    async getCiPrStatus({ number }) {
      return {
        ok: true,
        pr: { number, state: 'OPEN', isCrossRepository: false, headRepository: 'acme/demo', headSha: sha, headRefName: 'feat/e10' },
      };
    },
    async getCiRunsForHead({ headSha }) {
      pollCalls++;
      return {
        ok: true,
        truncated: false,
        incomplete: false,
        runs: [{ id: '1001', name: 'ci', headSha, runAttempt: 1, status: 'in_progress', conclusion: '' }],
      };
    },
  };
}

test('T2: CiWatch persists across prepareForShutdown and resumes read-only polling on restoreAtStartup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-ci-watch-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-ci-proj-'));
  try {
    let clock = 1_765_770_000_000;
    const store1 = createCiWatchStore({ userDataPath: dir, safeStorage: mockSafeStorage(true), now: () => clock });
    const gh1 = makeStubGithub();
    const mgr1 = createCiWatchManager({
      githubCli: gh1,
      store: store1,
      now: () => clock,
      canonicalPath: (p) => p,
      projectKey: (p) => `pk:${p}`,
    });

    const started = mgr1.start(projectDir, 42, 30);
    assert.equal(started.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(gh1.pollCalls >= 1);

    mgr1.prepareForShutdown();
    mgr1.close();

    // Restart with a new manager instance 60s later (still before 30m deadline)
    clock += 60_000;
    const store2 = createCiWatchStore({ userDataPath: dir, safeStorage: mockSafeStorage(true), now: () => clock });
    const gh2 = makeStubGithub();
    const events = [];
    const mgr2 = createCiWatchManager({
      githubCli: gh2,
      store: store2,
      now: () => clock,
      canonicalPath: (p) => p,
      projectKey: (p) => `pk:${p}`,
      onEvent: (ev) => events.push(ev),
    });

    const restored = mgr2.restoreAtStartup({ projects: [{ path: projectDir }] });
    assert.equal(restored.ok, true);
    assert.equal(restored.resumed, 1);
    assert.equal(restored.expired, 0);
    assert.ok(events.some((e) => e.reason === 'restored' && e.watchRef === started.watchRef));

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(gh2.pollCalls >= 1);
    mgr2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('T2: CiWatch marks expired watches and removed projects cleanly on restoreAtStartup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-ci-watch-exp-'));
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-ci-proj-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-ci-proj-b-'));
  try {
    let clock = 1_765_770_000_000;
    const store1 = createCiWatchStore({ userDataPath: dir, safeStorage: mockSafeStorage(true), now: () => clock });
    const mgr1 = createCiWatchManager({
      githubCli: makeStubGithub(),
      store: store1,
      now: () => clock,
      canonicalPath: (p) => p,
      projectKey: (p) => `pk:${p}`,
    });
    const wA = mgr1.start(projA, 10, 15);
    const wB = mgr1.start(projB, 11, 60);
    assert.equal(wA.ok, true);
    assert.equal(wB.ok, true);
    mgr1.prepareForShutdown();
    mgr1.close();

    // Advance 20 minutes: projA expired; projB removed from registered projects
    clock += 20 * 60_000;
    const store2 = createCiWatchStore({ userDataPath: dir, safeStorage: mockSafeStorage(true), now: () => clock });
    const mgr2 = createCiWatchManager({
      githubCli: makeStubGithub(),
      store: store2,
      now: () => clock,
      canonicalPath: (p) => p,
      projectKey: (p) => `pk:${p}`,
    });
    const restored = mgr2.restoreAtStartup({ projects: [{ path: projA }] });
    assert.equal(restored.expired, 1);
    assert.equal(restored.removed, 1);
    assert.equal(restored.resumed, 0);
    assert.equal(mgr2.get(projA, wA.watchRef).watch.status, 'expired');
    assert.equal(mgr2.get(projB, wB.watchRef).watch.status, 'stopped');
    assert.equal(mgr2.get(projB, wB.watchRef).watch.reasonCode, 'CI_WATCH_PROJECT_REMOVED');
    mgr2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  }
});
