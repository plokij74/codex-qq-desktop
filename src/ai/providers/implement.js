'use strict';

const { createSubagentRuntime } = require('../subagent-runtime');
const { clampMaxDepth } = require('../subagent-capability-grant');

function getRuntime(ctx, runLoop) {
  if (ctx.extensions?.subagentRuntime) return ctx.extensions.subagentRuntime;
  if (!ctx.extensions) ctx.extensions = {};
  const rt = createSubagentRuntime({ runLoop, worktreeManager: ctx.extensions?.worktreeManager });
  ctx.extensions.subagentRuntime = rt;
  return rt;
}

function createImplementProvider({ runLoop } = {}) {
  const resolvedRunLoop = typeof runLoop === 'function'
    ? runLoop
    : (...args) => require('../agent').runAgentLoop(...args);

  return {
    id: 'implement',
    isEnabled(ctx) {
      if (ctx.settings?.subagentEnabled === false) return false;
      if (normalizeMode(ctx.agentMode) !== 'agent') return false;
      const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
      if (Number(ctx.subagentDepth || 0) >= maxDepth) return false;
      return true;
    },
    getTools() {
      return [
        {
          type: 'function',
          function: {
            name: 'spawn_implement',
            description: 'Spawn an implement sub-agent in a dedicated Git worktree; it may edit files via write_file/search_replace only and returns an opaque result summary for user review',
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
            name: 'spawn_implements',
            description: 'Spawn multiple implement sub-agents in parallel across isolated Git worktrees (bounded by implementMaxParallel); returns ordered results and batchId',
            parameters: {
              type: 'object',
              properties: {
                goals: { type: 'array', items: { type: 'string' } },
                maxTurns: { type: 'integer' },
                maxParallel: { type: 'integer' },
                contextPacket: { type: 'object' },
              },
              required: ['goals'],
            },
          },
        },
      ];
    },
    async execute(name, args, ctx) {
      if (name !== 'spawn_implement' && name !== 'spawn_implements') {
        return JSON.stringify({ ok: false, error: '未知工具: ' + name });
      }
      const maxDepth = clampMaxDepth(ctx.settings?.subagentMaxDepth);
      if (Number(ctx.subagentDepth || 0) >= maxDepth) {
        return JSON.stringify({ ok: false, error: '子 Agent 内禁止再次 spawn' });
      }
      const coordinator = ctx.extensions?.subagentCoordinator || null;
      const rt = getRuntime(ctx, resolvedRunLoop);
      try {
        if (name === 'spawn_implements') {
          if (coordinator) {
            const out = await coordinator.runImplements(ctx, {
              goals: args?.goals,
              maxTurns: args?.maxTurns,
              maxParallel: args?.maxParallel,
              contextPacket: args?.contextPacket,
            });
            return JSON.stringify(out);
          }
          const out = await rt.runImplements(ctx, {
            goals: args?.goals,
            maxTurns: args?.maxTurns,
            maxParallel: args?.maxParallel,
          });
          return JSON.stringify(out);
        }
        if (coordinator) {
          const out = await coordinator.spawn(ctx, {
            kind: 'implement',
            goal: args?.goal,
            maxTurns: args?.maxTurns,
            contextPacket: args?.contextPacket,
            requestedGrant: args?.requestedGrant,
          });
          return JSON.stringify(out);
        }
        const out = await rt.runImplement(ctx, {
          goal: args?.goal,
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

module.exports = { createImplementProvider };
