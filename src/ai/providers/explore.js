'use strict';

const { createSubagentRuntime } = require('../subagent-runtime');
const { clampMaxDepth } = require('../subagent-capability-grant');

function getRuntime(ctx, runLoop) {
  if (ctx.extensions?.subagentRuntime) return ctx.extensions.subagentRuntime;
  if (!ctx.extensions) ctx.extensions = {};
  const rt = createSubagentRuntime({ runLoop });
  ctx.extensions.subagentRuntime = rt;
  return rt;
}

function createExploreProvider({ runLoop } = {}) {
  const resolvedRunLoop = typeof runLoop === 'function'
    ? runLoop
    : (...args) => require('../agent').runAgentLoop(...args);

  return {
    id: 'explore',
    isEnabled(ctx) {
      if (ctx.settings?.subagentEnabled === false) return false;
      if (normalizeMode(ctx.agentMode) !== 'agent') return false;
      const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
      if (Number(ctx.subagentDepth || 0) >= maxDepth) return false;
      return true;
    },
    getTools(ctx) {
      const baseTools = [
        {
          type: 'function',
          function: {
            name: 'spawn_explore',
            description: 'Spawn a read-only explore sub-agent for research; returns summary',
            parameters: {
              type: 'object',
              properties: {
                goal: { type: 'string' },
                maxTurns: { type: 'integer' },
                contextPacket: { type: 'object' },
                requestedGrant: { type: 'object' },
              },
              required: ['goal'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'spawn_explores',
            description: 'Spawn multiple read-only explore sub-agents in parallel (limited concurrency); returns ordered results',
            parameters: {
              type: 'object',
              properties: {
                goals: { type: 'array', items: { type: 'string' } },
                maxTurns: { type: 'integer' },
                contextPacket: { type: 'object' },
              },
              required: ['goals'],
            },
          },
        },
      ];
      if (!ctx?.extensions?.subagentCoordinator) return baseTools;
      return [
        ...baseTools,
        {
          type: 'function',
          function: {
            name: 'send_subagent_message',
            description: 'Send a follow-up message to an existing sub-agent to continue multi-turn conversation',
            parameters: {
              type: 'object',
              properties: {
                subagentId: { type: 'string' },
                message: { type: 'string' },
                maxTurns: { type: 'integer' },
              },
              required: ['subagentId', 'message'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'resume_subagent',
            description: 'Resume a paused or interrupted sub-agent (requires explicit confirmation flags if config or worktree drifted)',
            parameters: {
              type: 'object',
              properties: {
                subagentId: { type: 'string' },
                message: { type: 'string' },
                confirmConfigDrift: { type: 'boolean' },
                confirmExternalDrift: { type: 'boolean' },
              },
              required: ['subagentId'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'list_subagents',
            description: 'List persistent sub-agents for the current project/session',
            parameters: {
              type: 'object',
              properties: {
                state: { type: 'string' },
                kind: { type: 'string', enum: ['explore', 'implement'] },
              },
            },
          },
        },
      ];
    },
    async execute(name, args, ctx) {
      const allowedNames = new Set([
        'spawn_explore',
        'spawn_explores',
        'send_subagent_message',
        'resume_subagent',
        'list_subagents',
      ]);
      if (!allowedNames.has(name)) {
        return JSON.stringify({ ok: false, error: '未知工具: ' + name });
      }
      const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
      const coordinator = ctx.extensions?.subagentCoordinator || null;

      if (name === 'list_subagents') {
        if (!coordinator) {
          return JSON.stringify({ ok: true, items: [] });
        }
        const items = coordinator.list({
          sessionId: ctx.sessionKey,
          state: args?.state,
          kind: args?.kind,
        });
        return JSON.stringify({ ok: true, items });
      }
      if (name === 'send_subagent_message') {
        if (!coordinator) {
          return JSON.stringify({ ok: false, code: 'SUBAGENT_COORDINATOR_UNAVAILABLE', error: '当前运行未启用持久化子 Agent 协调器' });
        }
        try {
          const out = await coordinator.sendMessage(ctx, {
            subagentId: args?.subagentId,
            message: args?.message,
            maxTurns: args?.maxTurns,
          });
          return JSON.stringify(out);
        } catch (err) {
          if (err?.code === 'ABORTED') throw err;
          return JSON.stringify({ ok: false, error: err?.message || String(err) });
        }
      }
      if (name === 'resume_subagent') {
        if (!coordinator) {
          return JSON.stringify({ ok: false, code: 'SUBAGENT_COORDINATOR_UNAVAILABLE', error: '当前运行未启用持久化子 Agent 协调器' });
        }
        try {
          const out = await coordinator.resume(ctx, {
            subagentId: args?.subagentId,
            message: args?.message,
            confirmConfigDrift: Boolean(args?.confirmConfigDrift),
            confirmExternalDrift: Boolean(args?.confirmExternalDrift),
          });
          return JSON.stringify(out);
        } catch (err) {
          if (err?.code === 'ABORTED') throw err;
          return JSON.stringify({ ok: false, error: err?.message || String(err) });
        }
      }

      if (Number(ctx.subagentDepth || 0) >= maxDepth) {
        return JSON.stringify({ ok: false, error: '子 Agent 内禁止再次 spawn' });
      }
      const rt = getRuntime(ctx, resolvedRunLoop);
      try {
        if (name === 'spawn_explore') {
          if (coordinator) {
            const out = await coordinator.spawn(ctx, {
              kind: 'explore',
              goal: args?.goal,
              maxTurns: args?.maxTurns,
              contextPacket: args?.contextPacket,
              requestedGrant: args?.requestedGrant,
            });
            return JSON.stringify(out);
          }
          const out = await rt.runExplore(ctx, {
            goal: args?.goal,
            maxTurns: args?.maxTurns,
          });
          return JSON.stringify(out);
        }
        const out = await rt.runExplores(ctx, {
          goals: args?.goals,
          maxTurns: args?.maxTurns,
        });
        return JSON.stringify(out);
      } catch (err) {
        if (err?.code === 'ABORTED') throw err;
        return JSON.stringify({ ok: false, error: err?.message || String(err) });
      }
    },
  };
}

function normalizeMode(m) {
  return m === 'plan' ? 'plan' : 'agent';
}

module.exports = { createExploreProvider };
