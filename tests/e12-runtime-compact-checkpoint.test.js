'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { groupAtomicTurns, shouldTriggerRuntimeCompact, executeRuntimeCompact } = require('../src/ai/runtime-compact');
const { createRunCheckpointStore, CHECKPOINT_STATUS } = require('../src/ai/run-checkpoint-store');
const { createCompactArchiveStore } = require('../src/ai/compact-archive-store');
const { createRunBudget } = require('../src/ai/run-budget');
const { runAgentLoop } = require('../src/ai/agent');

// Protocol adapters for validating zero orphaned tool_call / tool_result across all 3 protocols
const { normalizeMessages } = require('../src/ai/model-adapters/common');
const openaiChat = require('../src/ai/model-adapters/openai-chat');
const openaiResponses = require('../src/ai/model-adapters/openai-responses');
const anthropicMessages = require('../src/ai/model-adapters/anthropic-messages');

function toAdapterMessages(working) {
  return normalizeMessages(working.map((m) => ({
    role: m.role,
    content: m.content ?? '',
    ...(m.tool_call_id !== undefined ? { toolCallId: m.tool_call_id } : {}),
    ...(m.tool_calls?.length ? {
      toolCalls: m.tool_calls.map((t) => ({
        id: t.id,
        name: t.function?.name,
        argumentsJson: t.function?.arguments,
      })),
    } : {}),
  })));
}

describe('E12 T5: atomic-turn runtime compact & restart run checkpoints', () => {
  const tempDirs = [];
  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e12-rt-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('keeps assistant(tool_calls) + tool results atomic and valid across OpenAI Chat, Responses & Anthropic adapters', async () => {
    const dir = makeTempDir();
    const archiveStore = createCompactArchiveStore({ userDataPath: dir });

    const working = [
      { role: 'system', content: 'SYSTEM_PINNED_PROMPT' },
      { role: 'user', content: '务必不要修改 config.json；请先读取 a.js' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
          { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.js"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true,"content":"A"}' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"ok":true,"content":"B"}' },
      { role: 'assistant', content: '读取完成，下一步检查 c.js' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_3', type: 'function', function: { name: 'read_file', arguments: '{"path":"c.js"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_3', content: '{"ok":true,"content":"C"}' },
      { role: 'user', content: '继续处理 d.js' },
    ];

    const grouped = groupAtomicTurns(working);
    assert.equal(grouped.head.length, 1);
    assert.equal(grouped.head[0].content, 'SYSTEM_PINNED_PROMPT');
    // Groups: [user1], [asst(call_1,call_2), tool1, tool2], [asst_text], [asst(call_3), tool3], [user2]
    assert.equal(grouped.groups.length, 5);
    assert.equal(grouped.groups[1].length, 3);
    assert.equal(grouped.groups[3].length, 2);

    const res = await executeRuntimeCompact({
      working,
      settings: { mode: 'local', runtimeCompactKeepGroups: 2 },
      manual: true,
      archiveStore,
      sessionId: 's_rt_1',
    });

    assert.equal(res.compacted, true);
    assert.equal(res.working[0].role, 'system');
    assert.equal(res.working[0].content, 'SYSTEM_PINNED_PROMPT');
    assert.equal(res.working[1].compact, true);
    assert.ok(res.archiveId);
    assert.ok(res.preservedState.constraints.length >= 1);

    // Remaining kept groups must preserve call_3 + tool(call_3) pair intact
    const tailRoles = res.working.slice(2).map((m) => m.role);
    assert.deepEqual(tailRoles, ['assistant', 'tool', 'user']);

    // Verify all 3 protocol adapters serialize without throwing or orphaning tool calls/results
    const normalized = toAdapterMessages(res.working);
    const chatEncoded = openaiChat.encodeMessages(normalized);
    assert.ok(Array.isArray(chatEncoded) && chatEncoded.some((m) => m.role === 'tool' && m.tool_call_id === 'call_3'));
    const respEncoded = openaiResponses.encodeMessages(normalized);
    assert.ok(Array.isArray(respEncoded) && respEncoded.some((m) => m.type === 'function_call_output' && m.call_id === 'call_3'));
    const anthEncoded = anthropicMessages.encodeMessages(normalized);
    assert.ok(Array.isArray(anthEncoded) && anthEncoded.some((m) =>
      Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'call_3')
    ));
    // Verify call_1 and call_2 were compacted together without leaving orphan tool results
    const serializedAll = JSON.stringify({ chatEncoded, respEncoded, anthEncoded });
    assert.ok(!serializedAll.includes('call_1'));
    assert.ok(!serializedAll.includes('call_2'));
  });

  it('respects AbortSignal and RunBudget and keeps original working intact on failure', async () => {
    const working = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'u3' },
    ];
    const snapshot = JSON.stringify(working);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => executeRuntimeCompact({ working, settings: { mode: 'local', runtimeCompactKeepGroups: 2 }, manual: true, signal: ac.signal }),
      (err) => err.code === 'ABORTED'
    );
    assert.equal(JSON.stringify(working), snapshot);

    const budget = createRunBudget({ limits: { maxSteps: 1, onExceed: 'hard_stop' } });
    budget.recordStep(1);
    await assert.rejects(
      () => executeRuntimeCompact({ working, settings: { mode: 'local', runtimeCompactKeepGroups: 2 }, manual: true, runBudget: budget }),
      (err) => String(err.code || '').startsWith('BUDGET_')
    );
    assert.equal(JSON.stringify(working), snapshot);
  });

  it('transitions high-risk before_execute crash checkpoint to uncertain_side_effect and enforces read-only reconcile before resume', () => {
    const dir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, 'target.js'), 'console.log(1);\n', 'utf8');

    const store = createRunCheckpointStore({ userDataPath: dir });
    store.save({
      sessionId: 's_crash',
      runId: 'run_crash_1',
      status: CHECKPOINT_STATUS.RUNNING,
      turn: 3,
      projectPath: projectDir,
      bindingFingerprint: 'fp_v1',
      summary: '准备修改 target.js',
      pendingTool: {
        tool: 'write_file',
        phase: 'before_execute',
        targetPath: 'target.js',
        argsSummary: 'write target.js',
        highRisk: true,
      },
    });

    // Simulate app restart hydration
    const hydrated = store.hydrateOnStartup();
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].status, CHECKPOINT_STATUS.UNCERTAIN_SIDE_EFFECT);

    // Must block resume before read-only reconciliation
    assert.throws(
      () => store.buildResumeContext('s_crash', { confirmedReconcile: true, currentBindingFingerprint: 'fp_v1' }),
      (err) => err.code === 'CHECKPOINT_RECONCILE_REQUIRED'
    );

    // Perform pure read-only reconciliation
    const { checkpoint, report } = store.reconcile('s_crash', {
      projectPath: projectDir,
      currentBindingFingerprint: 'fp_v1',
    });
    assert.equal(report.readOnly, true);
    assert.equal(report.targetFile.exists, true);
    assert.equal(report.bindingDrifted, false);
    assert.ok(checkpoint.reconciledAt);

    // Still blocks without explicit user confirmation
    assert.throws(
      () => store.buildResumeContext('s_crash', { confirmedReconcile: false, currentBindingFingerprint: 'fp_v1' }),
      (err) => err.code === 'CHECKPOINT_CONFIRM_REQUIRED'
    );

    // Blocks on binding drift
    assert.throws(
      () => store.buildResumeContext('s_crash', { confirmedReconcile: true, currentBindingFingerprint: 'fp_v2' }),
      (err) => err.code === 'CHECKPOINT_BINDING_DRIFT'
    );

    // Succeeds after reconcile + confirmation + matching binding
    const resume = store.buildResumeContext('s_crash', { confirmedReconcile: true, currentBindingFingerprint: 'fp_v1' });
    assert.equal(resume.replayTools, false);
    assert.ok(resume.resumePrompt.includes('不要静默重放'));
  });

  it('queues manual runtime compact to the next safe turn boundary inside runAgentLoop and emits checkpoint callbacks', async () => {
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, 'hello.txt'), 'world', 'utf8');

    const events = [];
    const checkpoints = [];
    let callNum = 0;
    let manualCompactQueued = false;

    const chatFn = async () => {
      callNum++;
      if (callNum === 1) {
        manualCompactQueued = true; // Simulate user clicking compact mid-turn
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }],
        };
      }
      return { role: 'assistant', content: '已完成读取 hello.txt' };
    };

    const runtimeCompactController = {
      async maybeCompact({ working, settings }) {
        if (!manualCompactQueued) return { compacted: false };
        manualCompactQueued = false;
        return executeRuntimeCompact({
          working,
          settings: { ...settings, mode: 'local', runtimeCompactKeepGroups: 2 },
          manual: true,
        });
      },
    };

    const result = await runAgentLoop({
      project: { id: 'p1', name: 'demo', path: projectDir },
      settings: { mode: 'local', agentEnabled: true, maxAgentTurns: 4, permissionMode: 'full-auto', verifyBeforeDone: false },
      messages: [
        { role: 'user', content: '第一轮问题' },
        { role: 'assistant', content: '第一轮回答' },
        { role: 'user', content: '请读取 hello.txt' },
      ],
      chatFn,
      onEvent: (ev) => events.push(ev),
      runtimeCompactController,
      onCheckpoint: (cp) => checkpoints.push(cp),
    });

    assert.ok(result.content.includes('已完成读取 hello.txt'));
    assert.ok(events.some((e) => e.type === 'runtime-compacted'));
    assert.ok(checkpoints.some((c) => c.phase === 'turn_start' && c.turn === 1));
    assert.ok(checkpoints.some((c) => c.phase === 'turn_start' && c.turn === 2));
  });
});
