'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveCapabilityGrant,
  isGrantSubset,
  buildContextPacket,
  computeConfigFingerprint,
  diffConfigFingerprint,
} = require('../src/ai/subagent-capability-grant');
const {
  SUBAGENT_STATES,
  createSubagentStore,
} = require('../src/ai/subagent-store');
const { DEFAULT_SETTINGS, loadSettings, saveSettings } = require('../src/ai/settings');
const { PENDING_LIMIT, resolvePendingLimit } = require('../src/ai/worktree-state');

function makeTempDir(prefix = 'e14-t1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('E14 T1: subagent-capability-grant', () => {
  it('enforces strict intersection of requested, parent, role ceiling, and policy', () => {
    const parentCapabilities = {
      tools: new Set(['list_dir', 'read_file', 'grep', 'write_file', 'run_terminal', 'spawn_explore']),
      mcpTools: new Set(['mcp_docs_search']),
      skills: new Set(['code-review']),
    };

    // Allowed explore grant
    const ok = resolveCapabilityGrant({
      kind: 'explore',
      requested: {
        tools: ['read_file', 'grep'],
        mcpTools: ['mcp_docs_search'],
        skills: ['code-review'],
        allowSpawn: true,
      },
      parentCapabilities,
      currentDepth: 1,
      maxDepth: 2,
      policy: { mcpEnabled: true, skillsEnabled: true, subagentEnabled: true },
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.grant.tools, ['grep', 'read_file']);
    assert.deepEqual(ok.grant.mcpTools, ['mcp_docs_search']);
    assert.deepEqual(ok.grant.skills, ['code-review']);
    assert.equal(ok.grant.allowSpawn, true);
    assert.ok(ok.grant.effectiveHash.length === 64);

    // Denied: explore requesting write_file
    const deniedWrite = resolveCapabilityGrant({
      kind: 'explore',
      requested: { tools: ['read_file', 'write_file'] },
      parentCapabilities,
      currentDepth: 1,
      maxDepth: 2,
    });
    assert.equal(deniedWrite.ok, false);
    assert.equal(deniedWrite.code, 'SUBAGENT_CAPABILITY_DENIED');
    assert.ok(deniedWrite.denied.some((d) => d.name === 'write_file' && d.reason === 'exceeds_kind_ceiling'));

    // Denied: implement requesting run_terminal
    const deniedTerm = resolveCapabilityGrant({
      kind: 'implement',
      requested: { tools: ['write_file', 'run_terminal'] },
      parentCapabilities,
      currentDepth: 1,
      maxDepth: 2,
    });
    assert.equal(deniedTerm.ok, false);
    assert.ok(deniedTerm.denied.some((d) => d.name === 'run_terminal' && d.reason === 'forbidden_for_subagent'));

    // Denied: depth limit reached
    const deniedSpawn = resolveCapabilityGrant({
      kind: 'explore',
      requested: { allowSpawn: true },
      parentCapabilities,
      currentDepth: 3,
      maxDepth: 99, // clamped to 3
    });
    assert.equal(deniedSpawn.ok, false);
    assert.ok(deniedSpawn.denied.some((d) => d.name === 'allowSpawn' && d.reason === 'depth_limit_reached'));

    // Denied: requesting MCP tool parent does not hold
    const deniedMcp = resolveCapabilityGrant({
      kind: 'explore',
      requested: { mcpTools: ['mcp_secret_admin'] },
      parentCapabilities,
      policy: { mcpEnabled: true },
    });
    assert.equal(deniedMcp.ok, false);
    assert.ok(deniedMcp.denied.some((d) => d.name === 'mcp_secret_admin' && d.reason === 'not_in_parent_mcp_capabilities'));
  });

  it('detects privilege shrinkage via isGrantSubset and diffConfigFingerprint', () => {
    const savedGrant = { kind: 'explore', tools: ['read_file', 'grep'], mcpTools: ['mcp_docs_search'], skills: [], allowSpawn: false };
    const shrunkGrant = { kind: 'explore', tools: ['read_file', 'grep'], mcpTools: [], skills: [], allowSpawn: false };
    assert.equal(isGrantSubset(savedGrant, shrunkGrant), false);
    assert.equal(isGrantSubset(shrunkGrant, savedGrant), true);

    const fp1 = computeConfigFingerprint({
      projectBindingId: 'proj_1',
      modelBinding: { modelProfileId: 'p1', providerId: 'openai', model: 'gpt-4.1' },
      capabilityGrant: savedGrant,
      worktreeInfo: { baseHead: 'a'.repeat(40) },
    });
    const fp2 = computeConfigFingerprint({
      projectBindingId: 'proj_1',
      modelBinding: { modelProfileId: 'p1', providerId: 'openai', model: 'gpt-4.1' },
      capabilityGrant: shrunkGrant,
      worktreeInfo: { baseHead: 'b'.repeat(40) },
    });
    const drifts = diffConfigFingerprint(fp1, fp2, savedGrant, shrunkGrant);
    assert.ok(drifts.some((d) => d.field === 'capabilityGrant' && d.severity === 'privilege_shrunk'));
    assert.ok(drifts.some((d) => d.field === 'worktreeBaseHead' && d.severity === 'external_uncertain'));
  });

  it('sanitizes contextPacket: excludes sensitive files, traversal paths, and redacts secrets', () => {
    const projectRoot = makeTempDir('e14-proj-');
    try {
      const pkt = buildContextPacket({
        projectRoot,
        goal: '分析认证流程，token=sk-1234567890abcdefghijklmnop',
        rawPacket: {
          focusPaths: ['src/app.js', '.env', '../outside.js', '.git/config', 'keys/prod.pem'],
          selectedSnippets: [
            { label: '.env.production', content: 'SECRET=abc' },
            { label: 'src/app.js', content: 'const api = "ok"; // Authorization: Bearer sk-1234567890abcdefghijklmnop' },
          ],
          attachmentRefs: ['att_valid_01', '../../../bad'],
        },
      });
      assert.deepEqual(pkt.focusPaths, ['src/app.js']);
      assert.equal(pkt.selectedSnippets.length, 1);
      assert.equal(pkt.selectedSnippets[0].label, 'src/app.js');
      assert.ok(!pkt.selectedSnippets[0].content.includes('sk-1234567890abcdefghijklmnop'));
      assert.deepEqual(pkt.attachmentRefs, ['att_valid_01']);
      assert.ok(pkt.skipped.some((s) => s.value === '.env' && s.reason === 'sensitive_path_excluded'));
      assert.ok(pkt.skipped.some((s) => s.value === '../outside.js' && s.reason === 'unsafe_path'));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('E14 T1: subagent-store, settings & worktree pending limit', () => {
  it('persists agents atomically, hydrates crashes as interrupted_no_replay, and prunes safely', () => {
    const userData = makeTempDir('e14-ud-');
    let clock = 1_766_647_200_000;
    try {
      const store = createSubagentStore({
        projectRoot: 'D:/fake/project-a',
        userDataPath: userData,
        now: () => clock,
      });

      const a1 = store.createAgent({
        kind: 'implement',
        parentSessionId: 'sess_1',
        state: SUBAGENT_STATES.RUNNING,
        contextPacket: { goal: '实现功能 A' },
      });
      assert.match(a1.subagentId, /^sa_[a-f0-9]{16}$/);

      // Simulate restart hydration
      const store2 = createSubagentStore({
        projectRoot: 'D:/fake/project-a',
        userDataPath: userData,
        now: () => clock + 1000,
      });
      const hydrated = store2.hydrateOnStartup();
      assert.deepEqual(hydrated.interruptedIds, [a1.subagentId]);
      const reloaded = store2.getAgent(a1.subagentId);
      assert.equal(reloaded.state, SUBAGENT_STATES.INTERRUPTED_NEEDS_RESUME);
      assert.equal(reloaded.recoveryState, 'interrupted_no_replay');
      assert.equal(reloaded.claimState, 'unclaimed');

      // Completed + claimed old agent should be pruned; unclaimed/interrupted must survive
      const a2 = store2.createAgent({
        kind: 'explore',
        parentSessionId: 'sess_1',
        state: SUBAGENT_STATES.COMPLETED,
        claimState: 'claimed',
      });
      clock += 30 * 24 * 60 * 60 * 1000; // +30 days
      const pruned = store2.prune({ retentionDays: 14 });
      assert.deepEqual(pruned.prunedIds, [a2.subagentId]);
      assert.ok(store2.getAgent(a1.subagentId), 'interrupted/unclaimed agent must not be pruned');
      assert.equal(store2.getAgent(a2.subagentId), null);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('clamps E14 settings and coordinates worktree PENDING_LIMIT', () => {
    const ud = makeTempDir('e14-settings-');
    try {
      saveSettings(ud, {
        ...DEFAULT_SETTINGS,
        implementMaxParallel: 99,
        subagentMaxDepth: 9,
        subagentMaxTotalConcurrent: 50,
        subagentMaxQueueSize: 1,
        subagentRetentionDays: 365,
      });
      const loaded = loadSettings(ud);
      assert.equal(loaded.implementMaxParallel, 4);
      assert.equal(loaded.subagentMaxDepth, 3);
      assert.equal(loaded.subagentMaxTotalConcurrent, 8);
      assert.equal(loaded.subagentMaxQueueSize, 4);
      assert.equal(loaded.subagentRetentionDays, 90);

      assert.equal(resolvePendingLimit(1), PENDING_LIMIT);
      assert.equal(resolvePendingLimit(2), 4);
      assert.equal(resolvePendingLimit(4), 8);
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });
});
