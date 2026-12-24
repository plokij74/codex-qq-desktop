/**
 * Atomic-Turn Runtime Compact Engine (Phase E12: G21)
 *
 * Performs mid-run context compaction ONLY at safe turn consistency boundaries.
 * Splits `working` messages into indivisible atomic turn groups:
 *   - working[0] (system prompt) is always pinned as head and never compacted.
 *   - Any `assistant` message with `tool_calls` + all immediately following `tool`
 *     messages whose `tool_call_id` matches (or text-compat `【工具 ... 结果】` user replies)
 *     form ONE indivisible atomic group.
 *
 * Guarantees compatibility with OpenAI Chat, OpenAI Responses, and Anthropic Messages
 * protocol adapters (zero orphaned `tool_result` or dangling `tool_call`).
 */
'use strict';

const {
  approxTokensFromMessages,
  serializeOlderTranscript,
  extractPreservedState,
  generateCompactSummary,
} = require('./session-compact');

const RUNTIME_COMPACT_LIMITS = Object.freeze({
  MIN_THRESHOLD_RATIO: 0.5,
  MAX_THRESHOLD_RATIO: 0.95,
  DEFAULT_THRESHOLD_RATIO: 0.8,
  MIN_KEEP_GROUPS: 2,
  MAX_KEEP_GROUPS: 12,
  DEFAULT_KEEP_GROUPS: 4,
  DEFAULT_CONTEXT_TOKENS: 24000,
});

function isTextCompatToolResult(msg) {
  return Boolean(
    msg
    && msg.role === 'user'
    && typeof msg.content === 'string'
    && msg.content.startsWith('【工具 ')
    && msg.content.includes(' 结果】')
  );
}

/**
 * Partition `working` array into:
 * - `head`: `[working[0]]` if `working[0]?.role === 'system'`, else `[]`
 * - `groups`: Array<Array<Message>> where each group is an atomic turn unit.
 */
function groupAtomicTurns(working) {
  const list = Array.isArray(working) ? working : [];
  if (!list.length) return { head: [], groups: [] };

  let startIdx = 0;
  const head = [];
  if (list[0] && list[0].role === 'system') {
    head.push(list[0]);
    startIdx = 1;
  }

  const groups = [];
  let i = startIdx;
  while (i < list.length) {
    const msg = list[i];
    if (!msg || typeof msg !== 'object') {
      i++;
      continue;
    }

    // Native tool_calls assistant message: absorb all contiguous tool results matching its call IDs
    const toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length
      ? msg.tool_calls
      : (Array.isArray(msg.toolCalls) && msg.toolCalls.length ? msg.toolCalls : null);

    if (msg.role === 'assistant' && toolCalls) {
      const expectedIds = new Set(toolCalls.map((tc) => String(tc?.id || '')).filter(Boolean));
      const group = [msg];
      let j = i + 1;
      while (j < list.length) {
        const next = list[j];
        if (next && next.role === 'tool') {
          const cid = String(next.tool_call_id || next.toolCallId || '');
          if (!expectedIds.size || expectedIds.has(cid)) {
            group.push(next);
            j++;
            continue;
          }
        }
        if (isTextCompatToolResult(next)) {
          group.push(next);
          j++;
          continue;
        }
        break;
      }
      groups.push(group);
      i = j;
      continue;
    }

    // Text-compat assistant tool call followed by 【工具 ... 结果】 user messages
    if (msg.role === 'assistant' && i + 1 < list.length && isTextCompatToolResult(list[i + 1])) {
      const group = [msg];
      let j = i + 1;
      while (j < list.length && isTextCompatToolResult(list[j])) {
        group.push(list[j]);
        j++;
      }
      groups.push(group);
      i = j;
      continue;
    }

    // Orphaned tool message (defensive): attach to previous group if any so we never leave it at a boundary
    if (msg.role === 'tool' && groups.length > 0) {
      groups[groups.length - 1].push(msg);
      i++;
      continue;
    }

    groups.push([msg]);
    i++;
  }

  return { head, groups };
}

/**
 * Evaluate whether runtime compact should run at the current turn boundary.
 */
function shouldTriggerRuntimeCompact({
  working,
  settings = {},
  manualRequested = false,
  keepGroups,
  contextWindowTokens,
} = {}) {
  const { head, groups } = groupAtomicTurns(working);
  const effectiveKeep = Math.max(
    RUNTIME_COMPACT_LIMITS.MIN_KEEP_GROUPS,
    Math.min(
      RUNTIME_COMPACT_LIMITS.MAX_KEEP_GROUPS,
      Number.isFinite(keepGroups) ? Math.floor(keepGroups) : (Number(settings.runtimeCompactKeepGroups) || RUNTIME_COMPACT_LIMITS.DEFAULT_KEEP_GROUPS)
    )
  );

  if (groups.length <= effectiveKeep) {
    return { needed: false, reason: 'too_few_groups', head, groups, olderGroups: [], keepGroups: groups, approxTokens: approxTokensFromMessages(working) };
  }

  const olderGroups = groups.slice(0, groups.length - effectiveKeep);
  const keptGroups = groups.slice(groups.length - effectiveKeep);
  const olderMessages = olderGroups.flat();

  // If older is just a single existing runtime summary, skip unless there is more
  if (olderMessages.length === 1 && olderMessages[0]?.compact === true) {
    return { needed: false, reason: 'already_compacted', head, groups, olderGroups: [], keepGroups: groups, approxTokens: approxTokensFromMessages(working) };
  }

  const approxTokens = approxTokensFromMessages(working);
  const maxContext = Number.isFinite(contextWindowTokens) && contextWindowTokens > 0
    ? contextWindowTokens
    : (Number(settings.compactMaxApproxTokens) || RUNTIME_COMPACT_LIMITS.DEFAULT_CONTEXT_TOKENS);
  const ratio = Math.max(
    RUNTIME_COMPACT_LIMITS.MIN_THRESHOLD_RATIO,
    Math.min(
      RUNTIME_COMPACT_LIMITS.MAX_THRESHOLD_RATIO,
      Number(settings.runtimeCompactThresholdRatio) || RUNTIME_COMPACT_LIMITS.DEFAULT_THRESHOLD_RATIO
    )
  );
  const thresholdTokens = Math.floor(maxContext * ratio);

  if (manualRequested) {
    return {
      needed: true,
      mode: 'runtime_manual',
      reason: 'manual_requested',
      head,
      groups,
      olderGroups,
      keepGroups: keptGroups,
      olderMessages,
      approxTokens,
      thresholdTokens,
    };
  }

  if (settings.runtimeAutoCompact === true && approxTokens >= thresholdTokens) {
    return {
      needed: true,
      mode: 'runtime_auto',
      reason: 'threshold_exceeded',
      head,
      groups,
      olderGroups,
      keepGroups: keptGroups,
      olderMessages,
      approxTokens,
      thresholdTokens,
    };
  }

  return {
    needed: false,
    reason: 'under_threshold',
    head,
    groups,
    olderGroups: [],
    keepGroups: groups,
    approxTokens,
    thresholdTokens,
  };
}

function formatPreservedStateBlock(preservedState) {
  if (!preservedState || typeof preservedState !== 'object') return '';
  const lines = [];
  if (preservedState.activePlan) {
    lines.push(`- 活跃计划：${preservedState.activePlan.title} (${preservedState.activePlan.status})`);
  }
  if (Array.isArray(preservedState.editedFiles) && preservedState.editedFiles.length) {
    lines.push(`- 已修改文件：${preservedState.editedFiles.slice(0, 15).join(', ')}`);
  }
  if (Array.isArray(preservedState.rejectedApprovals) && preservedState.rejectedApprovals.length) {
    lines.push(`- 已拒绝授权：${preservedState.rejectedApprovals.map((r) => `${r.tool}(${r.reason})`).join('; ')}`);
  }
  if (Array.isArray(preservedState.openTasks) && preservedState.openTasks.length) {
    lines.push(`- 关联后台任务：${preservedState.openTasks.map((t) => `${t.taskId}:${t.status}`).join(', ')}`);
  }
  if (Array.isArray(preservedState.constraints) && preservedState.constraints.length) {
    lines.push(`- 用户约束：${preservedState.constraints.slice(0, 5).join(' | ')}`);
  }
  if (Array.isArray(preservedState.attachmentManifest) && preservedState.attachmentManifest.length) {
    lines.push(`- 历史附件清单：${preservedState.attachmentManifest.map((a) => a.name).join(', ')}`);
  }
  return lines.length ? `\n\n【保留关键状态】\n${lines.join('\n')}` : '';
}

/**
 * Execute runtime compaction at a safe turn boundary.
 * Never mutates the caller's `working` array in-place on failure or abort.
 */
async function executeRuntimeCompact({
  working,
  settings = {},
  modelBinding = null,
  chatFn,
  signal,
  runBudget = null,
  archiveStore = null,
  sessionId = null,
  extraState = {},
  manual = false,
  keepGroups,
  contextWindowTokens,
  onUsage,
} = {}) {
  const plan = shouldTriggerRuntimeCompact({
    working,
    settings,
    manualRequested: manual,
    keepGroups,
    contextWindowTokens,
  });
  if (!plan.needed) {
    return { compacted: false, reason: plan.reason, working };
  }

  if (signal?.aborted) {
    const err = new Error('已停止');
    err.code = 'ABORTED';
    throw err;
  }

  if (runBudget) {
    await runBudget.checkPreflightOrWait({ stepDelta: 1 });
  }

  const olderMessages = plan.olderMessages;
  const transcript = serializeOlderTranscript(olderMessages);
  const preservedState = extractPreservedState(olderMessages, extraState);

  const summaryText = await generateCompactSummary({
    transcript,
    settings,
    modelBinding,
    chatFn,
    signal,
    onUsage,
  });

  if (signal?.aborted) {
    const err = new Error('已停止');
    err.code = 'ABORTED';
    throw err;
  }

  let archiveId = null;
  if (archiveStore && sessionId) {
    const saved = archiveStore.saveArchive({
      sessionId,
      compactMode: plan.mode,
      summary: summaryText,
      originalMessages: olderMessages,
      preservedState,
    });
    archiveId = saved.archiveId;
  }

  const stateBlock = formatPreservedStateBlock(preservedState);
  const summaryMessage = {
    role: 'assistant',
    content: `【运行中压缩摘要 · 已折叠 ${olderMessages.length} 条历史消息】\n${summaryText}${stateBlock}`,
    compact: true,
    compactMode: plan.mode,
    compactAt: Date.now(),
    compactedCount: olderMessages.length,
    ...(archiveId ? { compactArchiveId: archiveId } : {}),
    preservedState,
  };

  const nextWorking = [
    ...plan.head,
    summaryMessage,
    ...plan.keepGroups.flat(),
  ];

  return {
    compacted: true,
    mode: plan.mode,
    archiveId,
    compactedCount: olderMessages.length,
    preservedState,
    approxTokensBefore: plan.approxTokens,
    approxTokensAfter: approxTokensFromMessages(nextWorking),
    summaryMessage,
    working: nextWorking,
  };
}

module.exports = {
  RUNTIME_COMPACT_LIMITS,
  groupAtomicTurns,
  shouldTriggerRuntimeCompact,
  executeRuntimeCompact,
};
