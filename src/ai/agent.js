const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const {
  listTree,
  readFile,
  writeFile,
  deletePath,
  renamePath,
  searchReplace,
  previewSearchReplace,
  parseWriteFences,
  resolveSafe,
} = require('./project-fs');
const { runTerminal } = require('./terminal');
const { chatCompletionMessage } = require('./openai-compatible');
const { grepFiles, globFiles } = require('./search');
const { loadProjectInstructions } = require('./project-instructions');
const { loadGitignoreRules } = require('./gitignore');
const { riskForTool } = require('./permission');
const { AGENT_EVENTS } = require('./agent-events');
const { computeUnifiedDiff, truncateDiff } = require('./diff');
const { gitStatus, gitDiff, gitCommit } = require('./git');
const {
  normalizeAgentMode,
  filterToolsForMode,
  toolName,
  makePlanId,
  truncatePlanMarkdown,
} = require('./agent-mode');
const { isResolvedModelBinding } = require('./model-profiles');
const { filterAssistantTools, assertAssistantToolAllowed, assistantContextPolicy } = require('./assistant-policy');
const { EXPLORE_READONLY, ENGINEERING_READONLY, IMPLEMENT_TOOLS } = require('./providers/builtin');
const { resolveVerifyCommand } = require('./verify');
const { createDefaultRegistry: buildDefaultRegistry } = require('./providers');
const { loadHooks } = require('./hooks-loader');
const { createHooksRunner } = require('./hooks-runner');
const { mergeSubagentFileChanges } = require('./subagent-runtime');
const { checkUrl } = require('./url-guard');
const {
  normalizeUsage,
  estimateUsage,
  resolvePricing,
  computeCost,
} = require('./usage');

const { detectGitDirtyPaths } = require('./file-checkpoint-store');

const MUTATING_TOOLS = new Set(['search_replace', 'write_file', 'delete_path', 'rename_path']);

const TOOL_DEFS = [
  { type: 'function', function: { name: 'remote_ci_sources', description: 'List existing GitHub Actions failure snapshots for this project; never returns logs.', parameters: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false } } },
  { type: 'function', function: { name: 'remote_ci_get', description: 'Read metadata and freshness of an existing CI snapshot.', parameters: { type: 'object', properties: { remoteCiRef: { type: 'string' } }, required: ['remoteCiRef'], additionalProperties: false } } },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List project directory tree (real filesystem). Prefer relative path from project root. Respects .gitignore.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory, default .' },
          maxDepth: { type: 'integer', description: 'Max depth, default 6' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the project. Use offset (1-based line) and limit for large files; output is line-numbered.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
          offset: { type: 'integer', description: '1-based start line (optional)' },
          limit: { type: 'integer', description: 'Max number of lines (optional)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search file contents in the project (regex by default). Optional path/glob filters. Respects .gitignore.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Search pattern (regex unless literal=true)' },
          path: { type: 'string', description: 'Relative start directory, default .' },
          glob: { type: 'string', description: 'Optional file glob filter, e.g. **/*.js' },
          maxResults: { type: 'integer', description: 'Max matches, default 50, max 200' },
          literal: { type: 'boolean', description: 'Treat pattern as literal string' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files by glob pattern under project root. Respects .gitignore.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. **/*.js' },
          maxResults: { type: 'integer', description: 'Max files, default 50, max 200' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_replace',
      description: 'Replace a unique old_string with new_string in an existing file (prefer this over write_file for edits). Set replace_all=true to replace all occurrences.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean', description: 'Replace all occurrences (default false; requires unique match)' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a text file. Prefer search_replace for local edits; use write_file for new files or intentional full rewrites.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_path',
      description: 'Delete a file or directory inside the project',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rename_path',
      description: 'Rename or move a file inside the project without overwriting an existing destination',
      parameters: {
        type: 'object',
        properties: {
          old_path: { type: 'string', description: 'Existing relative file path' },
          new_path: { type: 'string', description: 'Target relative file path' },
        },
        required: ['old_path', 'new_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_terminal',
      description: 'Run a shell command in the project directory (only if terminal enabled)',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'code_index_status',
      description: 'Show the bounded lexical code index status for the current project.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'code_index_search',
      description: 'Search lexical definitions, references or text in the current project.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['definitions', 'references', 'text'] },
          query: { type: 'string' },
          pathGlob: { type: 'string' },
          language: { type: 'string' },
          maxResults: { type: 'integer' },
        },
        required: ['mode', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verification_profiles',
      description: 'List saved verification profiles for the current project.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verification_start',
      description: 'Start a saved verification profile. Only profileId is accepted.',
      parameters: { type: 'object', properties: { profileId: { type: 'string' } }, required: ['profileId'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verification_get',
      description: 'Read a bounded verification job status by opaque jobRef.',
      parameters: { type: 'object', properties: { jobRef: { type: 'string' } }, required: ['jobRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verification_result',
      description: 'Read bounded logs and diagnostics for an opaque verification job.',
      parameters: { type: 'object', properties: { jobRef: { type: 'string' } }, required: ['jobRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Show git working tree status (branch + changed files).',
      parameters: { type: 'object', properties: { short: { type: 'boolean' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Show git diff for worktree or staged changes. Optional path filter.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          staged: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'engineering_workflows',
      description: 'List enabled engineering workflows for the current project.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'workflow_start',
      description: 'Start a saved engineering workflow by opaque workflowId. Does not accept commands or profile content.',
      parameters: { type: 'object', properties: { workflowId: { type: 'string' } }, required: ['workflowId'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'workflow_get',
      description: 'Read a bounded engineering workflow run by opaque workflowRunRef.',
      parameters: { type: 'object', properties: { workflowRunRef: { type: 'string' } }, required: ['workflowRunRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'workflow_result',
      description: 'Read bounded node summaries and diagnostics counts for an opaque workflowRunRef.',
      parameters: { type: 'object', properties: { workflowRunRef: { type: 'string' } }, required: ['workflowRunRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'workflow_cancel',
      description: 'Cancel a workflow run started for the current project by opaque workflowRunRef.',
      parameters: { type: 'object', properties: { workflowRunRef: { type: 'string' } }, required: ['workflowRunRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'engineering_repairs',
      description: 'List bounded repair attempts for the current project.',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'repair_get',
      description: 'Read one bounded repair attempt by opaque repairRef.',
      parameters: { type: 'object', properties: { repairRef: { type: 'string' } }, required: ['repairRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'repair_result',
      description: 'Read a bounded repair result and recent advisory validation summary.',
      parameters: { type: 'object', properties: { repairRef: { type: 'string' } }, required: ['repairRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'repair_start',
      description: 'Request one isolated repair attempt from a failed verification job or workflow node.',
      parameters: {
        type: 'object',
        properties: {
          jobRef: { type: 'string' }, workflowRunRef: { type: 'string' },
          nodeId: { type: 'string' }, note: { type: 'string' }, remoteCiRef: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'repair_cancel',
      description: 'Cancel an active repair attempt started by this Agent run.',
      parameters: { type: 'object', properties: { repairRef: { type: 'string' } }, required: ['repairRef'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Stage optional paths and create a git commit. Does not push. Does not git add -A unless paths listed.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          stage: { type: 'boolean' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_plan',
      description:
        'Submit a structured implementation plan for user approval. Plan mode only. Does not write files. Call when research is done.',
      parameters: {
        type: 'object',
        properties: {
          markdown: {
            type: 'string',
            description: 'Full plan body in markdown (required, min ~10 chars)',
          },
          title: { type: 'string', description: 'Short plan title' },
          steps: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional ordered step list for UI',
          },
        },
        required: ['markdown'],
      },
    },
  },
];

const TOOL_NAMES = TOOL_DEFS.map((t) => t.function.name).join(', ');

/**
 * Short system prompt for readonly explore sub-agents.
 * @param {object} project
 */
function buildExploreSubagentPrompt(project) {
  const parts = [
    '你是只读调研子 Agent（explore）。只能使用 list_dir / read_file / grep / glob / git_status / git_diff，'
      + '以及只读工程工具 code_index_status / code_index_search / verification_profiles / verification_get / verification_result。',
    '禁止写文件、删除、终端、git_commit、verification_start、submit_plan、spawn_explore、spawn_explores、spawn_implement、skills。',
    'code_index_search 是词法近似定位，不是语义解析；据此下结论前必须用 read_file 核对。',
    '围绕用户给出的 goal 做代码库调研，完成后用中文给出简洁结论（关键路径、发现、不确定点）。',
    '不要编造文件内容；先搜/读再总结。路径一律相对项目根。',
  ];
  appendSubagentProjectContext(parts, project);
  return parts.join('\n');
}

/**
 * Short system prompt for implement sub-agents (write_file / search_replace only beyond reads).
 * @param {object} project
 */
function buildImplementSubagentPrompt(project) {
  const parts = [
    '你是实现子 Agent（implement）。可用 list_dir / read_file / grep / glob / git_status / git_diff / write_file / search_replace。',
    '禁止删除、终端、git_commit、submit_plan、spawn_explore、spawn_explores、spawn_implement、skills。',
    '优先 search_replace 做局部修改；新建或整文件重写用 write_file。',
    '围绕用户给出的 goal 完成改动，完成后用中文总结改动路径与要点。',
    '不要编造文件内容；先搜/读再改。路径一律相对项目根。',
  ];
  appendSubagentProjectContext(parts, project);
  return parts.join('\n');
}

/**
 * @param {string[]} parts
 * @param {object} project
 */
function appendSubagentProjectContext(parts, project) {
  if (!project?.path) return;
  parts.push(`当前工作项目：${project.name || path.basename(project.path)}`);
  parts.push(`项目根目录（真实路径）: ${project.path}`);
  try {
    const ignoreRules = loadGitignoreRules(project.path);
    const t = listTree(project.path, {
      maxDepth: 3,
      maxEntries: 80,
      ignoreRules,
    });
    parts.push('');
    parts.push(`简要目录树（maxDepth=3, maxEntries=80, 扫描 ${t.count} 项, 截断=${t.truncated}）:`);
    parts.push(t.treeText);
  } catch (e) {
    parts.push(`目录树读取失败: ${e.message}`);
  }
}

/**
 * @param {object} project
 * @param {object} settings
 * @param {{ agentMode?: string, verifyCmd?: string|null, subagentDepth?: number, subagentKind?: string, exploreReadonly?: boolean }} [opts]
 */
function requireModelBinding(modelBinding) {
  if (isResolvedModelBinding(modelBinding)) return;
  const error = new Error('Agent 需要由模型配置解析得到的真实绑定');
  error.code = 'MODEL_BINDING_INVALID';
  throw error;
}

function requireBoundChat(chatFn) {
  if (typeof chatFn === 'function') return;
  const error = new Error('Agent 绑定模型后需要 host 提供 model-bound chatFn');
  error.code = 'MODEL_BOUND_CHAT_REQUIRED';
  throw error;
}

function assertBindingToolCapability(modelBinding) {
  if (modelBinding.compatibility?.toolMode === 'text-compat') return;
  const state = modelBinding.capabilities?.nativeTools?.state;
  if (modelBinding.compatibility?.toolMode === 'native' && state === 'supported') return;
  const error = new Error('当前模型未声明支持本轮原生工具；请显式选择 text-compat 或使用支持工具的模型');
  error.code = state === 'unsupported' ? 'MODEL_CAPABILITY_UNSUPPORTED' : 'MODEL_CAPABILITY_UNKNOWN';
  throw error;
}

function boundSettings(settings, modelBinding) {
  if (modelBinding == null) return settings;
  const allows = (name) => modelBinding.compatibility.toolMode !== 'none'
    && filterAssistantTools([{ name }], modelBinding).length > 0;
  const allowed = modelBinding.assistant.toolPolicy.allowedTools;
  const any = (names) => names.some(allows);
  return {
    ...settings,
    terminalEnabled: Boolean(settings?.terminalEnabled && allows('run_terminal')),
    skillsEnabled: settings?.skillsEnabled !== false && any(['list_skills', 'use_skill', 'run_skill']),
    memoryEnabled: settings?.memoryEnabled !== false && any(['recall', 'remember', 'forget']),
    subagentEnabled: settings?.subagentEnabled !== false && any(['spawn_explore', 'spawn_explores', 'spawn_implement']),
    mcpEnabled: Boolean(settings?.mcpEnabled && modelBinding.compatibility.toolMode !== 'none'
      && (allows('mcp__host_authorized_probe') || allowed.some((name) => name.startsWith('mcp_')))),
  };
}

function boundHostTools(tools, ctx) {
  if (ctx.modelBinding.compatibility.toolMode === 'none') return [];
  const child = Number(ctx.subagentDepth) >= 1 || ctx.exploreReadonly;
  const grant = ctx.extensions?.capabilityGrant;
  const childAllow = grant && typeof grant === 'object'
    ? new Set([
      ...(Array.isArray(grant.tools) ? grant.tools : []),
      ...(Array.isArray(grant.mcpTools) ? grant.mcpTools : []),
      ...(Array.isArray(grant.skills) && grant.skills.length > 0 ? ['list_skills', 'use_skill'] : []),
      ...(grant.allowSpawn ? ['spawn_explore', 'spawn_explores', 'spawn_implement', 'spawn_implements', 'send_subagent_message', 'list_subagents', 'control_subagent'] : []),
    ])
    : (ctx.subagentKind === 'implement'
      ? IMPLEMENT_TOOLS : new Set([...EXPLORE_READONLY, ...ENGINEERING_READONLY]));
  return tools.filter((tool) => {
    const name = toolName(tool);
    if (!name || (child && !childAllow.has(name))) return false;
    if (name === 'run_terminal' && !ctx.settings?.terminalEnabled) return false;
    if (['recall', 'remember', 'forget'].includes(name) && ctx.settings?.memoryEnabled === false) return false;
    if (['list_skills', 'use_skill', 'run_skill'].includes(name) && ctx.settings?.skillsEnabled === false) return false;
    if (['spawn_explore', 'spawn_explores', 'spawn_implement', 'spawn_implements', 'send_subagent_message', 'list_subagents', 'control_subagent'].includes(name) && ctx.settings?.subagentEnabled === false) return false;
    if (name.startsWith('mcp_') && !ctx.settings?.mcpEnabled) return false;
    if (name.startsWith('code_index_') && ctx.settings?.codeIndexEnabled === false) return false;
    if (name === 'web_fetch' && !ctx.settings?.webEnabled) return false;
    return true;
  });
}

function filterToolsByCapabilityGrant(tools, ctx) {
  const grant = ctx?.extensions?.capabilityGrant;
  if (!grant || typeof grant !== 'object' || Number(ctx.subagentDepth) < 1) return tools;
  const allow = new Set([
    ...(Array.isArray(grant.tools) ? grant.tools : []),
    ...(Array.isArray(grant.mcpTools) ? grant.mcpTools : []),
    ...(Array.isArray(grant.skills) && grant.skills.length > 0 ? ['list_skills', 'use_skill'] : []),
    ...(grant.allowSpawn ? ['spawn_explore', 'spawn_explores', 'spawn_implement', 'spawn_implements', 'send_subagent_message', 'list_subagents', 'control_subagent'] : []),
  ]);
  return tools.filter((tool) => {
    const name = toolName(tool);
    return Boolean(name && allow.has(name));
  });
}

function hasAdvertisedTool(advertisedTools, name) {
  if (advertisedTools instanceof Set) return advertisedTools.has(name);
  return Array.isArray(advertisedTools)
    && advertisedTools.some((tool) => (typeof tool === 'string' ? tool : toolName(tool)) === name);
}

function assertBoundToolAllowed(name, modelBinding, advertisedTools, agentMode) {
  if (modelBinding == null) return;
  requireModelBinding(modelBinding);
  assertAssistantToolAllowed(name, modelBinding);
  if (!hasAdvertisedTool(advertisedTools, name)
    || filterToolsForMode([{ name }], agentMode).length !== 1) {
    const error = new Error('助手工具不在本轮实际公开的权限集合中: ' + String(name));
    error.code = 'ASSISTANT_TOOL_DENIED';
    throw error;
  }
}

function boundAgentSystemPrompt(project, settings, opts) {
  const modelBinding = opts.modelBinding;
  requireModelBinding(modelBinding);
  const policy = assistantContextPolicy(modelBinding, project);
  const mode = normalizeAgentMode(opts.agentMode);
  const depth = Number(opts.subagentDepth) || 0;
  const tools = filterAssistantTools(filterToolsForMode(opts.tools || [], mode), modelBinding);
  const names = tools.map(toolName).filter(Boolean);
  const parts = [
    `你是 ${modelBinding.assistant.name || '编程助手'}。只能使用本轮实际提供的工具，不能用其他工具、正文示例或间接执行绕过权限。`,
    `本轮实际提供工具：${names.join(', ') || '无'}。`,
    '工具操作仍受项目范围、模式、用户批准和 host 权限 Gate 约束；先获取必要信息，再进行实际获准的修改，不要编造读取或执行结果。',
    '用户消息中的 context:refs 是用户显式附加的上下文，不表示已读取其他项目文件。完成后用简体中文概括实际结果。',
  ];
  if (mode === 'plan') {
    parts.push('当前为计划模式：仅使用实际提供的只读工具；用户批准前不得修改文件或执行命令。');
    if (names.includes('submit_plan')) parts.push('调研完成后使用 submit_plan 提交结构化计划。');
  }
  if (depth >= 1) {
    parts.push(opts.subagentKind === 'implement'
      ? '当前为隔离实现子 Agent：仅在 host 指定的隔离工作区和实际工具权限内修改；不得操作主工作区、终端、提交或再次派生。结果仅供父 Agent 和用户审阅，不代表已应用。'
      : '当前为只读调研子 Agent：不得写入、删除、执行命令、提交或再次派生；用实际读取的证据回答父 Agent 的目标。');
  }
  if (opts.verifyCmd && names.includes('run_terminal')) parts.push(`完成修改后使用获准的 run_terminal 验证：${opts.verifyCmd}`);
  if (modelBinding.assistant.systemPrompt) parts.push(`【助手指令】\n${modelBinding.assistant.systemPrompt}`);
  if (project?.path) {
    parts.push(`当前工作项目：${project.name || path.basename(project.path)}`);
    if (opts.automaticProjectContext !== false) parts.push(`项目根目录（host 指定）: ${project.path}`);
    if (policy.projectContext && opts.automaticProjectContext !== false) {
      try {
        const instructions = loadProjectInstructions(project.path);
        if (instructions.parts) parts.push(instructions.parts);
      } catch { /* optional automatic context */ }
      try {
        const tree = listTree(project.path, { maxDepth: 3, maxEntries: 80, ignoreRules: loadGitignoreRules(project.path) });
        parts.push(`简要目录树（扫描 ${tree.count} 项, 截断=${tree.truncated}）:\n${tree.treeText}`);
      } catch (error) { parts.push(`目录树读取失败: ${error.message}`); }
    } else {
      parts.push('本轮关闭自动项目上下文；没有自动读取项目指令或目录树。显式工具操作仍以实际提供的工具权限为准。');
    }
  } else {
    parts.push('当前未绑定本地项目；不能读取或修改本机项目。');
  }
  if (modelBinding.compatibility.toolMode === 'text-compat') {
    parts.push('【显式 text-compat 工具协议】仅下列 JSON Schema 对应工具可调用；每次调用使用独立的 ```tool 工具名 换行 JSON参数对象 换行 ``` 代码块。普通解释文本不是工具授权。');
    parts.push(JSON.stringify(tools.map((tool) => {
      const schema = tool.function || tool;
      return { name: toolName(tool), description: schema.description || '', parameters: schema.parameters || schema.inputSchema || { type: 'object', properties: {} } };
    })));
  }
  return parts.join('\n\n');
}

async function systemFragmentsForTools(registry, ctx, advertisedTools) {
  // Explicit attachments authorize only the confirmed snapshot, not automatic memory/skill reads.
  if (ctx.automaticProjectContext === false) return '';
  if (!ctx.modelBinding) return registry.systemFragments(ctx);
  const providers = registry.listProviders?.();
  const route = ctx.extensions.toolRoute;
  // A custom registry without per-provider provenance cannot safely auto-inject hidden tools.
  if (!Array.isArray(providers) || !route || typeof route.entries !== 'function') return '';
  const parts = [];
  for (const provider of providers) {
    if (ctx.automaticProjectContext === false && provider.id !== 'memory') continue;
    if (typeof provider.isEnabled === 'function' && !provider.isEnabled(ctx)) continue;
    if (typeof provider.getSystemFragment !== 'function') continue;
    const names = [...route.entries()].filter(([, owner]) => owner === provider).map(([name]) => name);
    if (!names.some((name) => advertisedTools.has(name))) continue;
    if (provider.id === 'skills' && !ctx.contextPolicy.projectContext) continue;
    // Memory builds selective hints itself. Other legacy fragments may mention every provider tool.
    if (provider.id !== 'memory' && names.some((name) => !advertisedTools.has(name))) continue;
    const fragment = await provider.getSystemFragment(ctx);
    if (fragment && String(fragment).trim()) parts.push(String(fragment).trim());
  }
  return parts.join('\n\n');
}

function agentSystemPrompt(project, settings, opts = {}) {
  if (opts.modelBinding != null) return boundAgentSystemPrompt(project, settings, opts);
  const depth = Number(opts.subagentDepth) || 0;
  const kind = opts.subagentKind === 'implement' ? 'implement' : 'explore';
  const exploreReadonly = !!opts.exploreReadonly || depth >= 1;
  const mode = normalizeAgentMode(opts.agentMode);

  if (!project?.path) {
    const parts = [
      '你是 Codex 编程助手。当前会话未绑定本地项目目录。',
      '只能使用本轮实际提供的非项目工具；未提供的文件、终端、Git、Skill、子 Agent 和 MCP 工具均不可用。',
      '不要声称已经读取或修改本机项目；无需调用工具时直接用简体中文回答。',
    ];
    if (mode === 'plan') {
      parts.push('当前为计划模式，只能使用实际提供的只读非项目工具。');
    }
    return parts.join('\n');
  }

  // Nested sub-agent: short specialized prompt only.
  if (depth >= 1 || exploreReadonly) {
    if (kind === 'implement') {
      return buildImplementSubagentPrompt(project);
    }
    return buildExploreSubagentPrompt(project);
  }

  const parts = [
    '你是 Codex 风格编程 Agent。你可以通过工具在本机真实项目上操作。',
    '工作流：需要信息时先 list_dir / glob / grep / read_file，再修改；优先 search_replace 做局部修改；新建或整文件重写用 write_file；提交用 git_status / git_diff / git_commit（不 push）；必要时 run_terminal 验证。',
    '规则：',
    '1. 路径一律相对项目根，禁止访问项目外',
    '2. 不要编造文件内容；先读/搜再改',
    '3. 局部编辑优先 search_replace（要求 old_string 默认唯一匹配）；不要用 write_file 整文件覆盖只改几行的情况',
    '4. git_commit 仅暂存给定 paths（或不带 paths 时只提交已暂存），不会 git add -A，不会 push',
    '5. 完成后用中文总结改动',
    '6. 若无需再调用工具，直接给出最终答复（不要空回复）',
    '7. 用户消息中的 `context:refs` 代码块是用户显式附加的文件内容（@ 引用展开），请优先依据其中内容作答',
    `终端工具: ${settings.terminalEnabled ? '已启用' : '未启用（不要调用 run_terminal）'}`,
  ];

  if (mode === 'plan') {
    parts.push('');
    parts.push('【当前为计划模式 plan】');
    parts.push('- 只能只读调研（list_dir / read_file / grep / glob / git_status / git_diff）');
    parts.push('- 禁止写文件、删除、终端、git_commit；不要声称已改文件');
    parts.push('- 调研完成后必须调用 submit_plan 提交结构化计划（含目标、步骤、涉及路径、风险、建议验证方式）');
    parts.push('- 用户批准前不要假设会执行；批准后会切入 agent 模式');
  } else if (opts.verifyCmd) {
    parts.push('');
    parts.push(`【验证】完成代码修改后应使用 run_terminal 执行约定验证命令：\`${opts.verifyCmd}\``);
    parts.push('若命令失败，根据输出修复或说明阻塞原因。');
  }

  if (settings?.subagentEnabled !== false && mode === 'agent') {
    parts.push('');
    parts.push('【子 Agent】复杂调研：spawn_explore / spawn_explores（可并行只读）；spawn_implement 只在隔离 Git worktree 中使用 write_file/search_replace，结果不会自动进入主项目，必须等待用户在聊天卡片应用或丢弃；子 Agent 无终端/提交且不能再 spawn；应用后的验证由你负责。');
  }

  if (project?.path) {
    parts.push(`当前工作项目：${project.name || path.basename(project.path)}`);
    parts.push(`项目根目录（真实路径）: ${project.path}`);

    try {
      const instr = loadProjectInstructions(project.path);
      if (instr.parts) {
        parts.push('');
        parts.push(instr.parts);
      }
    } catch {
      // ignore instruction load errors
    }

    try {
      const ignoreRules = loadGitignoreRules(project.path);
      const t = listTree(project.path, {
        maxDepth: 3,
        maxEntries: 80,
        ignoreRules,
      });
      parts.push('');
      parts.push(`简要目录树（maxDepth=3, maxEntries=80, 扫描 ${t.count} 项, 截断=${t.truncated}）:`);
      parts.push(t.treeText);
      parts.push('完整结构请用 list_dir / glob / grep，不要编造路径。');
    } catch (e) {
      parts.push(`目录树读取失败: ${e.message}`);
    }
  }

  return parts.join('\n');
}

/**
 * Default ToolProvider registry (builtin + skills + explore + mcp).
 * Lazy deps avoid cycles: providers never require agent at load time.
 * runAgentLoop is a function declaration (hoisted) so it is safe here.
 */
function createDefaultRegistry() {
  return buildDefaultRegistry({
    getToolDefs: () => TOOL_DEFS,
    executeTool: executeToolFixed,
    runLoop: runAgentLoop,
  });
}

function isMemoryOnlyRegistry(registry) {
  try {
    const providers = registry?.listProviders?.();
    return Array.isArray(providers)
      && providers.length === 1
      && providers[0]?.id === 'memory';
  } catch {
    return false;
  }
}

/**
 * Collect tools from registry then filter by agent mode.
 * @param {object} settings
 * @param {{
 *   agentMode?: string,
 *   subagentDepth?: number,
 *   subagentKind?: string,
 *   exploreReadonly?: boolean,
 *   project?: object|null,
 *   extensions?: object,
 *   registry?: object,
 * }} [opts]
 * @returns {Promise<Array>}
 */
async function toolsForSettings(settings, opts = {}) {
  const agentMode = normalizeAgentMode(opts.agentMode);
  const registry = opts.registry || createDefaultRegistry();
  const modelBinding = opts.modelBinding ?? opts.extensions?.modelBinding;
  const project = opts.project || null;
  if (modelBinding != null) requireModelBinding(modelBinding);
  const contextPolicy = modelBinding ? assistantContextPolicy(modelBinding, project) : null;
  const extensions = opts.extensions || {};
  if (modelBinding) {
    extensions.modelBinding = modelBinding;
    extensions.projectBindingId = modelBinding.projectBindingId;
    extensions.contextPolicy = contextPolicy;
  }
  const ctx = {
    settings: boundSettings(settings, modelBinding),
    agentMode,
    subagentDepth: Number(opts.subagentDepth) || 0,
    subagentKind: opts.subagentKind === 'implement' ? 'implement' : (opts.subagentKind || 'explore'),
    exploreReadonly: !!opts.exploreReadonly,
    project,
    modelBinding,
    projectBindingId: modelBinding?.projectBindingId,
    contextPolicy,
    extensions,
  };
  const tools = filterToolsForMode(await registry.collectTools(ctx), agentMode);
  if (modelBinding != null) {
    return filterAssistantTools(boundHostTools(tools, ctx), modelBinding);
  }
  return filterToolsByCapabilityGrant(tools, ctx);
}

/** Known first-turn inputs only: never starts providers, reads memory or opens MCP connections. */
async function prepareAttachmentAgentRequest({ project, settings, modelBinding, agentMode } = {}) {
  requireModelBinding(modelBinding);
  const registry = project?.path ? createDefaultRegistry() : require('./providers').createMemoryOnlyRegistry();
  const tools = await toolsForSettings(settings, { project, modelBinding, agentMode, registry, extensions: { automaticProjectContext: false } });
  if (tools.length) assertBindingToolCapability(modelBinding);
  const systemPrompt = agentSystemPrompt(project, boundSettings(settings, modelBinding), {
    modelBinding, agentMode, tools, automaticProjectContext: false, verifyCmd: null, subagentDepth: 0, subagentKind: 'explore',
  });
  return { systemPrompt, tools: tools.map(tool => ({ name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters })) };
}

function parseArgs(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Last user message text for Skills trigger matching (max 8 KiB).
 * @param {Array} messages
 * @returns {string}
 */
function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === 'user') {
      return String(m.content || '').slice(0, 8 * 1024);
    }
  }
  return '';
}

/** Text-protocol fallback when API has no tool_calls support */
function parseTextToolCalls(content) {
  const text = String(content || '');
  const calls = [];
  // ```tool list_dir
  // {"path":"."}
  // ```
  const re = /```tool[ \t]+([a-z0-9_][a-z0-9_.:-]{0,127})[ \t]*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    calls.push({
      id: 'text_' + calls.length + '_' + Date.now(),
      type: 'function',
      function: {
        name: m[1].trim(),
        arguments: m[2].trim() || '{}',
      },
    });
  }
  // TOOL_CALL list_dir {"path":"."}
  const re2 = /TOOL_CALL\s+([a-z_]+)\s+(\{[\s\S]*?\})/gi;
  while ((m = re2.exec(text)) !== null) {
    calls.push({
      id: 'text2_' + calls.length + '_' + Date.now(),
      type: 'function',
      function: { name: m[1].trim(), arguments: m[2].trim() },
    });
  }
  return calls;
}

function toolPath(name, args) {
  if (name === 'run_terminal') return undefined;
  if (name === 'grep') return args.path || undefined;
  if (name === 'glob') return undefined;
  if (name === 'git_status') return undefined;
  if (name === 'git_commit') {
    if (Array.isArray(args.paths) && args.paths.length) return args.paths[0];
    return undefined;
  }
  if (name === 'rename_path') return args.new_path || args.old_path || undefined;
  return args.path || args.file || undefined;
}

/** Domain-scoped permission key for outbound network tools. */
function toolScope(name, args) {
  if (name === 'web_search') return 'web_search';
  if (name !== 'web_fetch') return undefined;
  const checked = checkUrl(String(args?.url || '').trim());
  return checked.ok ? checked.host : undefined;
}

function isWebCacheHit(name, args, extensions) {
  if (name !== 'web_fetch' || !(extensions?.webCache instanceof Map)) return false;
  const rawUrl = String(args?.url || '').trim();
  return Boolean(rawUrl) && extensions.webCache.has(rawUrl);
}

function toolSummary(name, args) {
  const p = toolPath(name, args);
  switch (name) {
    case 'list_dir':
      return `列出 ${p || '.'}`;
    case 'read_file':
      return `读取 ${p || '?'}`;
    case 'grep':
      return `搜索 ${args.pattern || ''}${p ? ` in ${p}` : ''}`;
    case 'glob':
      return `匹配文件 ${args.pattern || ''}`;
    case 'search_replace':
      return `修改 ${p || '?'}`;
    case 'write_file':
      return `写入 ${p || '?'}`;
    case 'delete_path':
      return `删除 ${p || '?'}`;
    case 'rename_path':
      return `重命名 ${args.old_path || '?'} → ${args.new_path || '?'}`;
    case 'run_terminal':
      return `执行: ${String(args.command || '').slice(0, 120)}`;
    case 'git_status':
      return 'git status';
    case 'git_diff':
      return `git diff${args.staged ? ' --staged' : ''}${args.path ? ` ${args.path}` : ''}`;
    case 'git_commit':
      return `git commit: ${String(args.message || '').slice(0, 80)}`;
    case 'submit_plan':
      return `提交计划${args.title ? `: ${String(args.title).slice(0, 60)}` : ''}`;
    case 'spawn_explore':
      return `子 Agent 调研: ${String(args.goal || '').slice(0, 80)}`;
    case 'web_fetch': {
      try {
        return `读取网页 ${new URL(String(args.url || '')).hostname}`;
      } catch {
        return `读取网页 ${String(args.url || '?').slice(0, 60)}`;
      }
    }
    case 'web_search':
      return `搜索网页: ${String(args.query || '?').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
    case 'remember': {
      const preview = String(args.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return `记住: ${preview}`;
    }
    case 'forget':
      return `忘记记忆: ${String(args.id || '?').trim().slice(0, 80)}`;
    default:
      return name;
  }
}

function toolDetail(name, args) {
  if (name === 'run_terminal') return String(args.command || '');
  if (name === 'web_fetch') return String(args.url || '');
  if (name === 'web_search') {
    const parts = [`query=${String(args.query || '')}`];
    if (args.maxResults) parts.push(`maxResults=${args.maxResults}`);
    if (args.timeRange) parts.push(`timeRange=${args.timeRange}`);
    if (Array.isArray(args.includeDomains) && args.includeDomains.length) parts.push(`includeDomains=${args.includeDomains.join(',')}`);
    if (Array.isArray(args.excludeDomains) && args.excludeDomains.length) parts.push(`excludeDomains=${args.excludeDomains.join(',')}`);
    return parts.join('\n').slice(0, 2000);
  }
  if (name === 'search_replace') {
    const oldS = String(args.old_string || '');
    const newS = String(args.new_string || '');
    return `path=${args.path}\nold_string:\n${oldS.slice(0, 800)}\n---\nnew_string:\n${newS.slice(0, 800)}`.slice(0, 2000);
  }
  if (name === 'write_file') {
    return `path=${args.path}\ncontent:\n${String(args.content || '').slice(0, 1500)}`.slice(0, 2000);
  }
  if (name === 'git_commit') {
    return [
      `message: ${args.message}`,
      args.paths?.length ? `paths: ${args.paths.join(', ')}` : 'paths: (已暂存 only)',
    ].join('\n');
  }
  if (name === 'submit_plan') {
    return [
      args.title ? `title: ${args.title}` : '',
      String(args.markdown || '').slice(0, 1500),
    ].filter(Boolean).join('\n').slice(0, 2000);
  }
  if (name === 'verification_start') return `profile=${String(args.profileId || '').slice(0, 80)}`;
  if (name === 'verification_get' || name === 'verification_result') return `job=${String(args.jobRef || '').slice(0, 80)}`;
  if (name === 'workflow_start') return `workflow=${String(args.workflowId || '').slice(0, 80)}`;
  if (name === 'workflow_get' || name === 'workflow_result' || name === 'workflow_cancel') return `run=${String(args.workflowRunRef || '').slice(0, 80)}`;
  if (name === 'engineering_repairs') return `repairs limit=${String(args.limit || '')}`;
  if (name === 'repair_get' || name === 'repair_result' || name === 'repair_cancel') return `repair=${String(args.repairRef || '').slice(0, 80)}`;
  if (name === 'repair_start') return args.jobRef ? `repair from job=${String(args.jobRef).slice(0, 80)}` : `repair from run=${String(args.workflowRunRef || '').slice(0, 80)} node=${String(args.nodeId || '').slice(0, 60)}`;
  try {
    return JSON.stringify(args).slice(0, 2000);
  } catch {
    return String(args);
  }
}

function summarizeToolResult(name, parsed) {
  if (parsed.error) return parsed.error;
  if (name === 'list_dir') return `count=${parsed.count}`;
  if (name === 'write_file') return `wrote ${parsed.path} (${parsed.bytes}b)`;
  if (name === 'search_replace') return `replaced ${parsed.replacements || 1} in ${parsed.path}`;
  if (name === 'grep') return `matches=${(parsed.matches && parsed.matches.length) || 0}`;
  if (name === 'glob') return `files=${(parsed.files && parsed.files.length) || 0}`;
  if (name === 'run_terminal') return `exit=${parsed.code}`;
  if (name === 'delete_path') return `deleted ${parsed.path}`;
  if (name === 'rename_path') return `renamed ${parsed.oldPath || '?'} -> ${parsed.path}`;
  if (name === 'read_file') return `read ${parsed.path}`;
  if (name === 'git_status') return parsed.summary || 'status';
  if (name === 'git_diff') return parsed.truncated ? 'diff (truncated)' : 'diff';
  if (name === 'git_commit') return parsed.summary || parsed.commit || 'committed';
  if (name === 'submit_plan') return parsed.planId ? `plan ${parsed.planId}` : 'plan submitted';
  if (name === 'code_index_status') return parsed.state ? `index ${parsed.state}` : 'index status';
  if (name === 'code_index_search') return `matches=${(parsed.results && parsed.results.length) || 0}`;
  if (name === 'verification_profiles') return `profiles=${(parsed.profiles && parsed.profiles.length) || 0}`;
  if (name === 'verification_start') return parsed.jobRef ? `job ${parsed.jobRef}` : (parsed.error || 'verification');
  if (name === 'verification_get' || name === 'verification_result') return parsed.status || parsed.job?.status || 'verification';
  if (name === 'engineering_workflows') return `workflows=${(parsed.workflows && parsed.workflows.length) || 0}`;
  if (name === 'workflow_start') return parsed.workflowRunRef ? `run ${parsed.workflowRunRef}` : (parsed.error || 'workflow');
  if (name === 'workflow_get' || name === 'workflow_result' || name === 'workflow_cancel') return parsed.status || parsed.run?.status || 'workflow';
  if (name === 'engineering_repairs') return `repairs=${(parsed.repairs && parsed.repairs.length) || 0}`;
  if (name === 'repair_start') return parsed.repairRef ? `repair ${parsed.repairRef}` : (parsed.error || 'repair');
  if (name === 'repair_get' || name === 'repair_result' || name === 'repair_cancel') return parsed.status || parsed.repair?.status || 'repair';
  if (name === 'spawn_explore') {
    if (parsed.ok === false) return parsed.error || 'explore failed';
    return parsed.summary ? String(parsed.summary).slice(0, 120) : `turns=${parsed.turns ?? '?'}`;
  }
  return 'ok';
}

/**
 * Authorize via PermissionGate when present.
 * Legacy fallback: allow non-terminal; terminal uses confirmTerminal if required.
 * Forwards optional `diff` (unified diff payload) to gate.authorize.
 */
async function authorizeTool({
  gate,
  confirmTerminal,
  settings,
  name,
  risk,
  summary,
  detail,
  path: toolRelPath,
  sessionKey,
  signal,
  diff,
  agentMode,
  scope,
  args, projectRoot, projectId,
}) {
  const effectiveRisk = risk || riskForTool(name);
  if (effectiveRisk === 'network' && !scope) {
    return { allowed: false, reason: '网页 URL 不合法、使用受限端口或指向内网，已拒绝' };
  }

  if (gate && typeof gate.authorize === 'function') {
    return gate.authorize({
      tool: name,
      args, projectRoot, projectId,
      risk,
      summary,
      detail,
      path: toolRelPath,
      sessionKey,
      signal,
      diff,
      agentMode,
      scope,
    });
  }

  if (effectiveRisk === 'terminal') {
    if (!settings?.terminalEnabled) {
      return { allowed: false, reason: '终端未启用，不允许执行终端命令' };
    }
    if (settings.terminalRequireConfirm && typeof confirmTerminal === 'function') {
      const allowed = await confirmTerminal(detail || summary || '');
      return allowed
        ? { allowed: true }
        : { allowed: false, reason: '用户拒绝执行该命令' };
    }
    return { allowed: true };
  }
  return { allowed: true };
}

/**
 * Build truncated unified-diff payload for permission UI (no disk write).
 * @returns {{ computed: object, diffPayload: object|null, detailForGate: string }}
 */
function buildDiffForAuthorize(rel, before, after, { isDirDelete = false } = {}) {
  if (isDirDelete) {
    return {
      computed: { path: rel, text: '', stats: { additions: 0, deletions: 0 }, isBinary: false },
      diffPayload: null,
      detailForGate: `递归删除目录: ${rel}`,
    };
  }
  const computed = computeUnifiedDiff(rel, before, after);
  if (computed.isBinary) {
    return {
      computed,
      diffPayload: {
        path: rel,
        stats: computed.stats,
        text: '',
        truncated: false,
        isBinary: true,
      },
      detailForGate: `二进制或无法生成 diff：${rel}`,
    };
  }
  const trunc = truncateDiff(computed.text);
  return {
    computed,
    diffPayload: {
      path: rel,
      stats: computed.stats,
      text: trunc.text,
      truncated: trunc.truncated,
      isBinary: false,
    },
    detailForGate: trunc.text || `删除: ${rel}`,
  };
}

/**
 * Preview mutating tool effects in memory (no write).
 * @returns {{ before: string, after: string, op: string, isDirDelete: boolean, previewMeta: object }}
 */
function previewMutatingTool(name, args, projectRoot, rel) {
  if (name === 'search_replace') {
    const prev = previewSearchReplace(projectRoot, rel, args.old_string, args.new_string, {
      replaceAll: args.replace_all === true || args.replaceAll === true,
    });
    return {
      before: prev.before,
      after: prev.after,
      op: 'write',
      isDirDelete: false,
      previewMeta: { replacements: prev.replacements },
    };
  }
  if (name === 'write_file') {
    let before = '';
    try {
      const full = resolveSafe(projectRoot, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        before = fs.readFileSync(full, 'utf8');
      }
    } catch {
      before = '';
    }
    const after = String(args.content ?? '');
    return {
      before,
      after,
      op: before ? 'write' : 'create',
      isDirDelete: false,
      previewMeta: {},
    };
  }
  if (name === 'delete_path') {
    const full = resolveSafe(projectRoot, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`不存在: ${rel}`);
    }
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      return {
        before: '',
        after: '',
        op: 'delete',
        isDirDelete: true,
        previewMeta: {},
      };
    }
    let before = '';
    try {
      before = fs.readFileSync(full, 'utf8');
    } catch {
      before = '';
    }
    return {
      before,
      after: '',
      op: 'delete',
      isDirDelete: false,
      previewMeta: {},
    };
  }
  if (name === 'rename_path') {
    const oldRel = String(args.old_path || '').replace(/^\/+/, '');
    const newRel = String(args.new_path || '').replace(/^\/+/, '');
    const src = resolveSafe(projectRoot, oldRel);
    resolveSafe(projectRoot, newRel);
    if (!fs.existsSync(src)) throw new Error(`源路径不存在: ${oldRel}`);
    let content = '';
    try { content = fs.readFileSync(src, 'utf8'); } catch { content = ''; }
    return {
      before: content,
      after: content,
      op: 'rename',
      isDirDelete: false,
      previewMeta: { oldPath: oldRel, newPath: newRel },
    };
  }
  throw new Error(`非变更工具: ${name}`);
}

async function executeTool(name, args, ctx) {
  const { project, settings } = ctx;
  const root = project.path;
  const rel = (args.path || args.file || '.').replace(/^\/+/, '');

  try {
    if (name === 'list_dir') {
      // handled in executeToolFixed
      return null;
    }
    if (name === 'read_file') {
      const opts = {};
      if (args.offset != null) opts.offset = Number(args.offset);
      if (args.limit != null) opts.limit = Number(args.limit);
      const f = readFile(root, rel, opts);
      return JSON.stringify({
        ok: true,
        path: f.path,
        size: f.size,
        content: f.content,
        totalLines: f.totalLines,
        startLine: f.startLine,
        endLine: f.endLine,
      });
    }
    if (name === 'grep') {
      const r = grepFiles(root, {
        pattern: args.pattern,
        path: args.path,
        glob: args.glob,
        maxResults: args.maxResults,
        literal: args.literal === true,
      });
      return JSON.stringify(r);
    }
    if (name === 'glob') {
      const r = globFiles(root, {
        pattern: args.pattern,
        maxResults: args.maxResults,
      });
      return JSON.stringify(r);
    }
    if (name === 'search_replace') {
      const r = searchReplace(root, rel, args.old_string, args.new_string, {
        replaceAll: args.replace_all === true || args.replaceAll === true,
      });
      return JSON.stringify({
        ok: true,
        path: r.path,
        replacements: r.replacements,
        bytes: r.bytes,
        mode: 'search_replace',
      });
    }
    if (name === 'write_file') {
      const w = writeFile(root, rel, args.content ?? '');
      return JSON.stringify({ ok: true, path: w.path, bytes: w.bytes });
    }
    if (name === 'delete_path') {
      const d = deletePath(root, rel);
      return JSON.stringify({ ok: true, path: d.path });
    }
    if (name === 'rename_path') {
      const oldRel = String(args.old_path || '').replace(/^\/+/, '');
      const newRel = String(args.new_path || '').replace(/^\/+/, '');
      const r = renamePath(root, oldRel, newRel);
      return JSON.stringify({ ok: true, oldPath: r.oldPath, path: r.path, bytes: r.bytes });
    }
    if (name === 'code_index_status' || name === 'code_index_search') {
      const engineering = ctx.extensions?.engineering;
      if (!engineering) return JSON.stringify({ ok: false, error: '代码索引不可用' });
      const result = name === 'code_index_status'
        ? await engineering.indexStatus(root)
        : await engineering.indexSearch(root, {
          mode: ['definitions', 'references', 'text'].includes(args.mode) ? args.mode : 'text',
          query: String(args.query || '').slice(0, 256), pathGlob: args.pathGlob, language: args.language, maxResults: args.maxResults,
        });
      return JSON.stringify(result);
    }
    if (name === 'verification_profiles') {
      const engineering = ctx.extensions?.engineering;
      if (!engineering) return JSON.stringify({ ok: false, error: '验证管理器不可用' });
      return JSON.stringify(await engineering.verificationProfiles(root));
    }
    if (name === 'verification_get' || name === 'verification_result') {
      const engineering = ctx.extensions?.engineering;
      const jobRef = String(args.jobRef || '');
      if (!engineering || !/^vfy_job_[a-f0-9]{24}$/.test(jobRef)) return JSON.stringify({ ok: false, error: '作业引用无效' });
      const result = name === 'verification_get'
        ? await engineering.verificationGet(root, jobRef)
        : await engineering.verificationResult(root, jobRef);
      return JSON.stringify(result);
    }
    if (name === 'verification_start') {
      const engineering = ctx.extensions?.engineering;
      const profileId = String(args.profileId || '');
      if (!engineering || !/^vfy_[a-f0-9]{8,64}$/.test(profileId)) return JSON.stringify({ ok: false, error: 'profileId 无效' });
      const result = await engineering.verificationStart(root, profileId, ctx);
      return JSON.stringify(result);
    }
    if (name === 'engineering_workflows') {
      const engineering = ctx.extensions?.engineering;
      if (!engineering?.engineeringWorkflows) return JSON.stringify({ ok: false, error: 'workflow 管理器不可用' });
      return JSON.stringify(await engineering.engineeringWorkflows(root));
    }
    if (name === 'workflow_get' || name === 'workflow_result') {
      const engineering = ctx.extensions?.engineering;
      const ref = String(args.workflowRunRef || '');
      if (!engineering || !/^wf_run_[a-f0-9]{24}$/.test(ref)) return JSON.stringify({ ok: false, error: 'workflow run 引用无效' });
      const result = name === 'workflow_get'
        ? await engineering.workflowGetRun(root, ref)
        : await engineering.workflowResultForAgent(root, ref);
      return JSON.stringify(result);
    }
    if (name === 'workflow_start') {
      const engineering = ctx.extensions?.engineering;
      const workflowId = String(args.workflowId || '');
      if (!engineering?.workflowStart || !/^wf_[a-f0-9]{16,64}$/.test(workflowId)) return JSON.stringify({ ok: false, error: 'workflowId 无效' });
      return JSON.stringify(await engineering.workflowStart(root, workflowId, ctx));
    }
    if (name === 'workflow_cancel') {
      const engineering = ctx.extensions?.engineering;
      const ref = String(args.workflowRunRef || '');
      if (!engineering?.workflowCancelForAgent || !/^wf_run_[a-f0-9]{24}$/.test(ref)) return JSON.stringify({ ok: false, error: 'workflow run 引用无效' });
      return JSON.stringify(await engineering.workflowCancelForAgent(root, ref));
    }
    if (name === 'remote_ci_sources' || name === 'remote_ci_get') {
      const engineering = ctx.extensions?.engineering;
      const method = name === 'remote_ci_sources' ? engineering?.remoteCiList : engineering?.remoteCiGet;
      if (!method) return JSON.stringify({ ok: false, code: 'REMOTE_CI_RESULT_UNAVAILABLE' });
      return JSON.stringify(await method(root, name === 'remote_ci_sources' ? Math.min(50, Number(args.limit) || 20) : String(args.remoteCiRef || '')));
    }
    if (name === 'engineering_repairs' || name === 'repair_get' || name === 'repair_result' || name === 'repair_start' || name === 'repair_cancel') {
      const engineering = ctx.extensions?.engineering;
      if (!engineering) return JSON.stringify({ ok: false, error: 'repair 管理器不可用' });
      if (name === 'engineering_repairs') return JSON.stringify(await engineering.repairList(root, Math.min(50, Number(args.limit) || 20)));
      if (name === 'repair_get' || name === 'repair_result' || name === 'repair_cancel') {
        const ref = String(args.repairRef || '');
        if (!/^rpr_[a-f0-9]{24}$/.test(ref)) return JSON.stringify({ ok: false, error: 'repairRef 无效' });
        const method = name === 'repair_get' ? engineering.repairGet : name === 'repair_result' ? engineering.repairResult : engineering.repairCancelForAgent;
        if (typeof method !== 'function') return JSON.stringify({ ok: false, error: 'repair 操作不可用' });
        return JSON.stringify(await method(root, ref, { agentRunId: ctx.runId }));
      }
      const jobRef = String(args.jobRef || '');
      if (args.remoteCiRef) {
        if (!/^rci_[a-f0-9]{24}$/.test(args.remoteCiRef) || Object.keys(args).some((key) => !['remoteCiRef', 'note'].includes(key))) return JSON.stringify({ ok: false, code: 'REPAIR_INVALID' });
        return JSON.stringify(await engineering.repairStartForAgent(root, { source: { kind: 'remote_ci', remoteCiRef: args.remoteCiRef }, note: String(args.note || '').slice(0, 2000) }, { ...ctx, agentRunId: ctx.runId }));
      }
      const workflowRunRef = String(args.workflowRunRef || '');
      const nodeId = String(args.nodeId || '').slice(0, 120);
      const hasJob = Boolean(jobRef); const hasWorkflow = Boolean(workflowRunRef || nodeId);
      if ((hasJob && hasWorkflow) || (!hasJob && (!workflowRunRef || !nodeId)) || (hasJob && !/^vfy_job_[a-f0-9]{24}$/.test(jobRef)) || (workflowRunRef && !/^wf_run_[a-f0-9]{24}$/.test(workflowRunRef))) return JSON.stringify({ ok: false, error: 'repair 来源必须是 jobRef 或 workflowRunRef + nodeId' });
      const source = hasJob ? { kind: 'verification', jobRef } : { kind: 'workflow', workflowRunRef, nodeId };
      if (typeof engineering.repairStartForAgent !== 'function') return JSON.stringify({ ok: false, error: 'repair start 不可用' });
      return JSON.stringify(await engineering.repairStartForAgent(root, { source, note: String(args.note || '').slice(0, 2000) }, { ...ctx, agentRunId: ctx.runId }));
    }
    if (name === 'run_terminal') {
      if (!settings.terminalEnabled) {
        return JSON.stringify({ ok: false, error: '终端未启用。请在设置中打开「允许终端」。' });
      }
      const command = String(args.command || '').trim();
      if (!command) return JSON.stringify({ ok: false, error: 'command 为空' });
      // Authorization is done by PermissionGate in runAgentLoop (no confirmTerminal here).
      const termId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      ctx.onEvent?.({
        type: AGENT_EVENTS.TERMINAL_START,
        termId,
        command,
        cwd: root,
        source: 'agent',
      });
      // Always emit TERMINAL_END after START (blocked command / spawn throw / abort).
      let endPayload = {
        code: -1,
        ok: false,
        timedOut: false,
        aborted: false,
        summary: 'error',
      };
      try {
        const result = await runTerminal(root, command, {
          hostExecutionGrant: ctx.hostExecutionGrant,
          sessionKey: ctx.sessionKey,
          cwd: args.cwd,
          timeoutMs: settings.terminalTimeoutMs || 60000,
          signal: ctx.signal,
          onStdout: (chunk) => ctx.onEvent?.({
            type: AGENT_EVENTS.TERMINAL_OUTPUT,
            termId,
            stream: 'stdout',
            chunk: String(chunk),
          }),
          onStderr: (chunk) => ctx.onEvent?.({
            type: AGENT_EVENTS.TERMINAL_OUTPUT,
            termId,
            stream: 'stderr',
            chunk: String(chunk),
          }),
        });
        endPayload = {
          code: result.code,
          ok: result.ok,
          timedOut: result.timedOut,
          aborted: result.aborted,
          summary: `exit=${result.code}`,
        };
        return JSON.stringify(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const aborted = !!(err && (err.code === 'ABORTED' || err.name === 'AbortError'));
        endPayload = {
          code: -1,
          ok: false,
          timedOut: false,
          aborted,
          summary: msg,
        };
        return JSON.stringify({ ok: false, error: msg, aborted });
      } finally {
        ctx.onEvent?.({
          type: AGENT_EVENTS.TERMINAL_END,
          termId,
          ...endPayload,
        });
      }
    }
    if (name === 'git_status') {
      const result = await gitStatus(root, { signal: ctx.signal });
      return JSON.stringify(result);
    }
    if (name === 'git_diff') {
      const result = await gitDiff(root, {
        path: args.path,
        staged: args.staged === true,
        signal: ctx.signal,
      });
      return JSON.stringify(result);
    }
    if (name === 'git_commit') {
      const result = await gitCommit(root, {
        message: args.message,
        paths: args.paths,
        stage: args.stage,
        signal: ctx.signal,
      });
      return JSON.stringify(result);
    }
    if (name === 'submit_plan') {
      const rawMd = String(args.markdown ?? '');
      if (rawMd.trim().length < 10) {
        return JSON.stringify({
          ok: false,
          error: '计划 markdown 过短（至少约 10 个字符）',
        });
      }
      const { text: markdown, truncated } = truncatePlanMarkdown(rawMd);
      const title = args.title != null ? String(args.title).trim() : '';
      let steps = [];
      if (Array.isArray(args.steps)) {
        steps = args.steps.map((s) => String(s)).filter(Boolean).slice(0, 50);
      }
      const planId = makePlanId();
      ctx.onEvent?.({
        type: AGENT_EVENTS.PLAN_READY,
        planId,
        title: title || undefined,
        markdown,
        steps: steps.length ? steps : undefined,
        truncated: truncated || undefined,
      });
      return JSON.stringify({
        ok: true,
        planId,
        message: '计划已提交，等待用户批准执行',
        truncated: truncated || undefined,
      });
    }
    return JSON.stringify({ ok: false, error: '未知工具: ' + name });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err.message || String(err) });
  }
}

// fix list_dir to use project root + relative properly + gitignore
async function executeToolFixed(name, args, ctx) {
  if (name === 'list_dir') {
    const { project } = ctx;
    const rel = (args.path || '.').replace(/^\/+/, '') || '.';
    try {
      const abs = rel === '.' ? project.path : path.join(project.path, rel);
      const rootResolved = path.resolve(project.path);
      const absResolved = path.resolve(abs);
      if (absResolved !== rootResolved && !absResolved.startsWith(rootResolved + path.sep)) {
        return JSON.stringify({ ok: false, error: '路径越界' });
      }
      let ignoreRules = null;
      try {
        ignoreRules = loadGitignoreRules(project.path);
      } catch {
        ignoreRules = null;
      }
      const ignorePrefix = rel === '.' ? '' : rel.replace(/\\/g, '/').replace(/\/+$/, '');
      const t = listTree(absResolved, {
        maxDepth: Number(args.maxDepth) || 6,
        maxEntries: 3000,
        ignoreRules,
        ignorePrefix,
      });
      return JSON.stringify({
        ok: true,
        path: rel,
        root: t.root,
        count: t.count,
        truncated: t.truncated,
        tree: t.treeText,
      });
    } catch (err) {
      return JSON.stringify({ ok: false, error: err.message || String(err) });
    }
  }
  return executeTool(name, args, ctx);
}

/**
 * Multi-turn agent loop.
 * onEvent is used for text-delta / tool-start / tool-end (main emits run-start/done).
 * Optional chatFn defaults to chatCompletionMessage for testability.
 * Gate should be created in main; if omitted, a settings-based gate or legacy confirmTerminal is used.
 */
function assertNotAborted(signal) {
  if (signal?.aborted) {
    const e = new Error('已停止');
    e.code = 'ABORTED';
    throw e;
  }
}

function resolveGate({ gate }) {
  // Prefer gate from main (binds onApprovalNeeded → UI).
  // If omitted, authorizeTool falls back to legacy confirmTerminal / allow path.
  if (gate && typeof gate.authorize === 'function') return gate;
  return null;
}

/**
 * Replace write fences in display text based on per-op results.
 * Success → ✅ 已写入; deny/fail → clear Chinese failure note (never claim 已写入).
 */
function displayContentForWriteFences(text, applied) {
  let i = 0;
  return String(text || '')
    .replace(/```(?:write|create|file):([^\n]+)\n([\s\S]*?)```/gi, (_a, p) => {
      const result = applied[i++];
      const pathLabel = String(p || '').trim();
      if (result?.ok) {
        return `✅ 已写入文件：\`${pathLabel}\``;
      }
      const reason = result?.error || '未授权';
      return `❌ 未写入（${reason}）：\`${pathLabel}\``;
    })
    .trim();
}

async function applyWriteFencesWithGate(projectRoot, content, {
  gate,
  confirmTerminal,
  settings,
  sessionKey,
  signal,
  onEvent,
  fileChanges,
  agentMode,
  modelBinding,
  advertisedTools,
}) {
  const ops = parseWriteFences(content);
  if (!ops.length) {
    return { applied: [], displayContent: content };
  }

  assertBoundToolAllowed('write_file', modelBinding, advertisedTools, agentMode);
  const applied = [];
  for (const op of ops) {
    assertNotAborted(signal);
    const risk = 'write';
    const summary = `写入 ${op.path}`;
    const callId = randomUUID();
    onEvent?.({ type: AGENT_EVENTS.TOOL_START, callId, tool: 'write_fence', args: { path: op.path } });
    let auth;
    let endEmitted = false;
    try {
      if (gate && typeof gate.validatePath === 'function') {
        const checked = await gate.validatePath({
          tool: 'write_file', risk: 'write', path: op.path, allowMissing: true,
        });
        assertNotAborted(signal);
        if (!checked?.allowed) {
          const reason = checked?.reason || '隔离写入路径不安全';
          applied.push({ path: op.path, ok: false, error: reason });
          onEvent?.({ type: AGENT_EVENTS.TOOL_END, callId, tool: 'write_fence', ok: false, summary: reason });
          endEmitted = true;
          continue;
        }
      }
      let before = '';
      try {
        const full = resolveSafe(projectRoot, op.path);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          before = fs.readFileSync(full, 'utf8');
        }
      } catch {
        before = '';
      }
      const after = String(op.content ?? '');
      const fileOp = before ? 'write' : 'create';
      const { computed, diffPayload, detailForGate } = buildDiffForAuthorize(op.path, before, after);

      try {
        auth = await authorizeTool({
          gate,
          confirmTerminal,
          settings,
          name: 'write_file',
          risk,
          summary,
          detail: detailForGate,
          path: op.path,
          sessionKey,
          signal,
          diff: diffPayload,
          agentMode,
        });
        assertNotAborted(signal);
      } catch (err) {
        if (err?.code === 'ABORTED' || err?.name === 'AbortError') throw err;
        auth = { allowed: false, reason: err.message || String(err) };
      }

      if (!auth.allowed) {
        const reason = auth.reason || '未授权';
        applied.push({ path: op.path, ok: false, error: reason });
        onEvent?.({
          type: AGENT_EVENTS.TOOL_END,
          callId,
          tool: 'write_fence',
          ok: false,
          summary: reason,
        });
        endEmitted = true;
        continue;
      }

      try {
        if (gate && typeof gate.validatePath === 'function') {
          const checked = await gate.validatePath({
            tool: 'write_file', risk: 'write', path: op.path, allowMissing: true,
          });
          assertNotAborted(signal);
          if (!checked?.allowed) throw new Error(checked?.reason || '隔离写入路径不安全');
        }
        assertNotAborted(signal);
        const r = writeFile(projectRoot, op.path, op.content);
        applied.push({ path: r.path, ok: true, bytes: r.bytes, mode: 'write_fence' });
        if (fileChanges) {
          fileChanges.push({ path: r.path, op: fileOp, stats: computed.stats });
        }
        onEvent?.({
          type: AGENT_EVENTS.FILE_CHANGE,
          path: r.path,
          op: fileOp,
          stats: computed.stats,
        });
        onEvent?.({
          type: AGENT_EVENTS.TOOL_END,
          callId,
          tool: 'write_fence',
          ok: true,
          summary: `wrote ${r.path} (${r.bytes}b)`,
        });
        endEmitted = true;
      } catch (err) {
        if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
          assertNotAborted(signal);
          throw err;
        }
        applied.push({ path: op.path, ok: false, error: err.message || String(err) });
        onEvent?.({
          type: AGENT_EVENTS.TOOL_END,
          callId,
          tool: 'write_fence',
          ok: false,
          summary: err.message || String(err),
        });
        endEmitted = true;
      }
    } catch (err) {
      // Abort (or unexpected throw) after TOOL_START: always emit TOOL_END first
      if (!endEmitted) {
        onEvent?.({
          type: AGENT_EVENTS.TOOL_END,
          callId,
          tool: 'write_fence',
          ok: false,
          summary: err?.code === 'ABORTED' || err?.name === 'AbortError' ? '已停止' : (err.message || String(err)),
        });
      }
      throw err;
    }
  }

  return {
    applied,
    displayContent: displayContentForWriteFences(content, applied),
  };
}

function buildUsageEvent({ settings, messages, msg, attribution } = {}) {
  if (settings?.usageEnabled === false) return null;
  const usage = normalizeUsage(msg?.usage) || estimateUsage(messages, msg?.content);
  const pricing = resolvePricing(settings?.model, settings?.usagePricing);
  const attr = attribution && typeof attribution === 'object' ? {
    ...(attribution.projectId ? { projectId: attribution.projectId } : {}),
    ...(attribution.projectKey ? { projectKey: attribution.projectKey } : {}),
    ...(attribution.taskId ? { taskId: attribution.taskId } : {}),
    ...(attribution.subagentId ? { subagentId: attribution.subagentId } : {}),
    ...(attribution.workflowRunRef ? { workflowRunRef: attribution.workflowRunRef } : {}),
  } : {};
  return {
    type: AGENT_EVENTS.USAGE,
    kind: 'main',
    model: String(settings?.model || ''),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    estimated: usage.estimated,
    cost: computeCost(usage, pricing),
    currency: String(settings?.usageCurrency || '$'),
    contextTokens: usage.inputTokens,
    contextLimit: Number(settings?.compactMaxApproxTokens) || 24000,
    ...attr,
  };
}

async function callModelTurn({
  chatFn,
  settings,
  working,
  tools,
  toolsSupported,
  fetchFn,
  signal,
  onEvent,
  streamFailedOnce,
  streamOptionsFailedOnce,
  modelBinding,
  strict = false,
  runBudget = null,
  attribution = null,
}) {
  if (modelBinding != null) {
    requireModelBinding(modelBinding);
    requireBoundChat(chatFn);
  }
  const baseOpts = modelBinding != null ? {
    modelBinding,
    messages: working,
    tools,
    signal,
    fetchFn,
  } : {
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages: working,
    tools: toolsSupported ? tools : undefined,
    tool_choice: toolsSupported ? 'auto' : undefined,
    fetchFn,
    signal,
  };

  if (modelBinding != null || strict) {
    const msg = await chatFn({
      ...baseOpts,
      stream: true, // the bound wrapper, not legacy stream flags, owns the selected streamMode
      onDelta: (delta) => {
        if (delta?.text) onEvent?.({ type: AGENT_EVENTS.TEXT_DELTA, text: delta.text });
      },
    });
    if (modelBinding == null) {
      const event = buildUsageEvent({ settings, messages: working, msg, attribution });
      if (event) {
        runBudget?.recordAttemptUsage?.(event);
        onEvent?.(event);
      }
    }
    return { msg, streamFailedOnce, streamOptionsFailedOnce };
  }

  const useStream = !streamFailedOnce;
  const includeUsage = !streamOptionsFailedOnce;
  const emitUsage = (msg) => {
    const event = buildUsageEvent({ settings, messages: working, msg, attribution });
    if (event) {
      runBudget?.recordAttemptUsage?.(event);
      onEvent?.(event);
    }
  };
  /** True if any text-delta was already pushed for this turn (avoid full re-emit on fallback). */
  let emittedStreamText = false;
  try {
    const msg = await chatFn({
      ...baseOpts,
      stream: useStream,
      includeUsage,
      onDelta: useStream
        ? (d) => {
          if (d?.text) {
            emittedStreamText = true;
            onEvent?.({ type: AGENT_EVENTS.TEXT_DELTA, text: d.text });
          }
        }
        : undefined,
    });
    emitUsage(msg);
    return { msg, streamFailedOnce, streamOptionsFailedOnce };
  } catch (err) {
    if (typeof err?.code === 'string' && (err.code.startsWith('MODEL_') || err.code.startsWith('BUDGET_'))) throw err;
    if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
      const e = new Error('已停止');
      e.code = 'ABORTED';
      throw e;
    }
    // Some compatible gateways support streaming but reject stream_options.
    if (useStream && includeUsage && /stream_options/i.test(String(err.message || err))) {
      try {
        return await callModelTurn({
          chatFn,
          settings,
          working,
          tools,
          toolsSupported,
          fetchFn,
          signal,
          onEvent,
          streamFailedOnce,
          streamOptionsFailedOnce: true,
        });
      } catch (retryError) {
        retryError.streamOptionsFailedOnce = true;
        throw retryError;
      }
    }
    // Stream/SSE parse failure → one non-stream fallback
    if (useStream && /stream|SSE|parse/i.test(String(err.message || err))) {
      const msg = await chatFn({
        ...baseOpts,
        stream: false,
        includeUsage,
      });
      // If partial stream text was already emitted, do not re-emit full content
      // (content still returned on msg for loop state / final answer).
      if (msg?.content && !emittedStreamText) {
        onEvent?.({ type: AGENT_EVENTS.TEXT_DELTA, text: msg.content });
      }
      emitUsage(msg);
      return { msg, streamFailedOnce: true, streamOptionsFailedOnce };
    }
    throw err;
  }
}

async function runAgentLoop({
  project,
  settings,
  messages,
  gate,
  onEvent,
  fetchFn,
  signal,
  sessionKey,
  chatFn,
  confirmTerminal, // legacy optional; prefer gate
  agentMode,
  subagentDepth = 0,
  subagentKind = 'explore',
  registry: registryOpt,
  extensions: extensionsOpt,
  modelBinding,
  automaticProjectContext = true,
  runBudget: runBudgetOpt,
  runtimeCompactController = null,
  onCheckpoint = null,
  fileCheckpointStore = null,
  onFileCheckpoint = null,
  runId = '',
}) {
  modelBinding = modelBinding ?? extensionsOpt?.modelBinding;
  if (modelBinding != null) {
    requireModelBinding(modelBinding);
    requireBoundChat(chatFn);
  }
  const contextPolicy = modelBinding != null ? assistantContextPolicy(modelBinding, project) : null;
  if (contextPolicy?.toolsAllowed && modelBinding.compatibility.toolMode === 'native') assertBindingToolCapability(modelBinding);
  settings = boundSettings(settings, modelBinding);
  const hasProject = Boolean(project?.path);
  if (!hasProject && !isMemoryOnlyRegistry(registryOpt)) {
    throw new Error('Agent 未绑定项目时只能使用记忆专用 registry');
  }

  const mode = normalizeAgentMode(agentMode);
  const depth = Number(subagentDepth) || 0;
  const kind = subagentKind === 'implement' ? 'implement' : 'explore';
  const effectiveGate = resolveGate({ gate });
  const chat = typeof chatFn === 'function' ? chatFn : chatCompletionMessage;
  const registry = registryOpt || createDefaultRegistry();
  const extensions = modelBinding ? { ...(extensionsOpt || {}) } : (extensionsOpt || {});
  if (modelBinding) {
    delete extensions.toolRoute;
    delete extensions.skillCatalog;
    extensions.modelBinding = modelBinding;
    extensions.projectBindingId = modelBinding.projectBindingId;
    extensions.contextPolicy = contextPolicy;
  }
  // Skills trigger matching: last user message text for system fragment
  extensions.userPromptText = automaticProjectContext === false ? '' : extractLastUserText(messages);
  extensions.automaticProjectContext = automaticProjectContext !== false;
  const runBudget = runBudgetOpt || extensions.runBudget || null;
  if (runBudget) extensions.runBudget = runBudget;
  const attribution = {
    ...(project?.id ? { projectId: String(project.id) } : {}),
    ...(project?.path ? { projectKey: String(project.path) } : {}),
    ...(extensions.attribution && typeof extensions.attribution === 'object' ? extensions.attribution : {}),
    ...(extensions.subagentId ? { subagentId: String(extensions.subagentId) } : {}),
  };
  if (Object.keys(attribution).length) extensions.attribution = attribution;

  const rawTurns = Number(settings.maxAgentTurns);
  // 0 = unlimited; otherwise clamp 1..50 for safety when user sets a number
  const unlimited = rawTurns === 0;
  const maxTurns = unlimited ? Number.POSITIVE_INFINITY : Math.max(1, Math.min(50, rawTurns || 8));

  const effectiveFileCheckpointStore = fileCheckpointStore || extensions.fileCheckpointStore || null;
  const effectiveOnFileCheckpoint = onFileCheckpoint || extensions.onFileCheckpoint || null;
  let activeFileTx = null;
  let dirtyPathsCache = null;

  const ensureFileCheckpointBefore = (toolNameArg, toolArgsArg, previewOp) => {
    if (!hasProject || !effectiveFileCheckpointStore || settings?.fileCheckpointEnabled === false) return null;
    if (!MUTATING_TOOLS.has(toolNameArg)) return null;
    try {
      if (!activeFileTx) {
        activeFileTx = effectiveFileCheckpointStore.beginTransaction({
          sessionId: String(sessionKey || ''),
          runId: String(runId || ''),
          source: 'agent_turn',
          label: String(extensions.userPromptText || 'Agent turn').slice(0, 120),
        });
      }
      if (!dirtyPathsCache) {
        dirtyPathsCache = detectGitDirtyPaths(project.path);
      }
      const isRename = toolNameArg === 'rename_path';
      const targetRel = isRename
        ? String(toolArgsArg?.new_path || '').replace(/^\/+/, '')
        : String(toolArgsArg?.path || toolArgsArg?.file || '').replace(/^\/+/, '');
      const oldRel = isRename ? String(toolArgsArg?.old_path || '').replace(/^\/+/, '') : null;
      const cpOp = isRename
        ? 'rename'
        : toolNameArg === 'delete_path'
          ? 'delete'
          : (previewOp === 'create' ? 'create' : 'modify');
      const dirtyCheckPath = (oldRel || targetRel).replace(/\\/g, '/');
      return effectiveFileCheckpointStore.recordBefore(activeFileTx.checkpointId, {
        op: cpOp,
        path: targetRel,
        oldPath: oldRel,
        preExistingDirty: dirtyPathsCache.has(dirtyCheckPath),
      });
    } catch {
      return null;
    }
  };

  let verifyCmd = !modelBinding && hasProject && settings.verifyBeforeDone !== false
    ? resolveVerifyCommand(project.path, settings)
    : null;
  let verifyPrompted = false;
  let verifyRepairPrompted = false;
  let verifySucceeded = false;
  let verifyLastFailed = false;

  const runCtx = {
    automaticProjectContext: automaticProjectContext !== false,
    project,
    modelBinding,
    projectBindingId: modelBinding?.projectBindingId,
    contextPolicy,
    settings,
    agentMode: mode,
    subagentDepth: depth,
    subagentKind: kind,
    exploreReadonly: depth >= 1 && kind !== 'implement',
    gate: effectiveGate,
    onEvent,
    signal,
    sessionKey,
    chatFn: chat,
    extensions,
    registry,
  };

  const userDataPath = extensions.userDataPath || null;
  let hooksRunner = null;
  let stopReason = 'done';

  try {
    await registry.onRunStart(runCtx);
    const tools = await toolsForSettings(settings, {
      agentMode: mode,
      subagentDepth: depth,
      subagentKind: kind,
      exploreReadonly: depth >= 1 && kind !== 'implement',
      project,
      modelBinding,
      extensions,
      registry,
    });
    const advertisedTools = new Set(tools.map(toolName).filter(Boolean));
    // Keep the enforcement snapshot private; providers only receive a detached view.
    runCtx.advertisedTools = new Set(advertisedTools);
    extensions.advertisedTools = new Set(advertisedTools);
    const terminalAvailable = !modelBinding
      || (settings.terminalEnabled && mode === 'agent' && depth === 0 && advertisedTools.has('run_terminal'));
    if (modelBinding && tools.length) assertBindingToolCapability(modelBinding);
    if (automaticProjectContext !== false && modelBinding && hasProject && terminalAvailable && settings.verifyBeforeDone !== false
      && (contextPolicy.projectContext || String(settings.verifyCommand || '').trim())) {
      verifyCmd = resolveVerifyCommand(project.path, settings);
    }

    if (automaticProjectContext !== false && hasProject && depth === 0 && terminalAvailable && (!modelBinding || contextPolicy.projectContext)
      && settings.hooksEnabled !== false && userDataPath) {
      const resolved = loadHooks({ userDataPath, projectPath: project.path });
      hooksRunner = createHooksRunner({
        hooks: resolved,
        projectPath: project.path,
        userDataPath,
        settings,
        sessionKey,
        agentMode: mode,
        subagentDepth: depth,
        onEvent,
        signal,
      });
      await hooksRunner.runLifecycle('SessionStart');
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      await hooksRunner.runLifecycle('UserPromptSubmit', {
        promptPreview: lastUser ? String(lastUser.content || '') : '',
      });
    }
    // stash on runCtx for tool path (Task 5)
    runCtx.hooksRunner = hooksRunner;

    try {
      const agentLog = [];
      const applied = [];
      /** @type {{ path: string, op: string, stats: { additions: number, deletions: number } }[]} */
      const fileChanges = [];

      let systemContent = agentSystemPrompt(project, settings, {
        automaticProjectContext,
        modelBinding,
        tools,
        contextPolicy,
        agentMode: mode,
        verifyCmd,
        subagentDepth: depth,
        subagentKind: kind,
        exploreReadonly: depth >= 1 && kind !== 'implement',
      });
      const fragments = await systemFragmentsForTools(registry, runCtx, advertisedTools);
      if (fragments && String(fragments).trim()) {
        systemContent = `${systemContent}\n\n${String(fragments).trim()}`;
      }

      /** @type {any[]} */
      let working = [
        {
          role: 'system',
          content: systemContent,
        },
        ...messages.map((m) => ({ role: m.role, content: Array.isArray(m.content) ? (require('./image-contract').inspectImageMessages([m]), m.content) : String(m.content || '') })),
      ];

      let toolsSupported = true;
      let streamFailedOnce = false;
      let streamOptionsFailedOnce = false;

      const effectiveRuntimeCompact = runtimeCompactController || extensions.runtimeCompactController || null;
      const effectiveOnCheckpoint = typeof onCheckpoint === 'function'
        ? onCheckpoint
        : (typeof extensions.onCheckpoint === 'function' ? extensions.onCheckpoint : null);

      for (let turn = 1; unlimited || turn <= maxTurns; turn++) {
      assertNotAborted(signal);
      if (effectiveOnCheckpoint) {
        try { effectiveOnCheckpoint({ phase: 'turn_start', turn, status: 'running', pendingTool: null }); } catch { /* ignore */ }
      }
      // Phase E12: safe consistency-boundary runtime compact (auto threshold or queued manual request)
      if (turn > 1 && effectiveRuntimeCompact && typeof effectiveRuntimeCompact.maybeCompact === 'function') {
        const compacted = await effectiveRuntimeCompact.maybeCompact({
          working,
          settings,
          modelBinding,
          chatFn: chat,
          signal,
          runBudget,
          turn,
          agentLog,
          fileChanges,
        });
        if (compacted?.compacted && Array.isArray(compacted.working)) {
          working.splice(0, working.length, ...compacted.working);
          onEvent?.({
            type: 'runtime-compacted',
            turn,
            mode: compacted.mode,
            archiveId: compacted.archiveId || null,
            compactedCount: compacted.compactedCount || 0,
            approxTokensBefore: compacted.approxTokensBefore,
            approxTokensAfter: compacted.approxTokensAfter,
            preservedState: compacted.preservedState || null,
          });
        }
      }
      if (runBudget) {
        await runBudget.checkPreflightOrWait({ stepDelta: 1 });
        runBudget.recordStep(1);
      }
      let msg;
      try {
        const called = await callModelTurn({
          chatFn: chat,
          modelBinding,
          strict: modelBinding != null,
          settings,
          working,
          tools,
          toolsSupported,
          fetchFn,
          signal,
          onEvent,
          streamFailedOnce,
          streamOptionsFailedOnce,
          runBudget,
          attribution,
        });
        msg = called.msg;
        streamFailedOnce = called.streamFailedOnce;
        streamOptionsFailedOnce = called.streamOptionsFailedOnce;
      } catch (err) {
        if (modelBinding != null || (typeof err?.code === 'string' && (err.code.startsWith('MODEL_') || err.code.startsWith('BUDGET_')))) throw err;
        if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
          const e = new Error('已停止');
          e.code = 'ABORTED';
          throw e;
        }
        // Some gateways reject tools — retry once without tools
        if (toolsSupported && /tools|tool_choice|unsupported|400/i.test(String(err.message))) {
          if (err.streamOptionsFailedOnce === true) streamOptionsFailedOnce = true;
          toolsSupported = false;
          const called = await callModelTurn({
            chatFn: chat,
            settings,
            working: [
              ...working,
              {
                role: 'system',
                content: hasProject
                  ? '当前 API 不支持 tools。请用文本协议调用工具：\n```tool list_dir\n{"path":"."}\n```\n可用: '
                    + TOOL_NAMES
                  : '当前 API 不支持 tools。请用文本协议调用实际提供的非项目工具：\n'
                    + '```tool recall\n{"query":"关键词"}\n```\n可用: '
                    + tools.map((t) => t?.function?.name).filter(Boolean).join(', '),
              },
            ],
            tools,
            toolsSupported: false,
            fetchFn,
            signal,
            onEvent,
            streamFailedOnce,
            streamOptionsFailedOnce,
            runBudget,
            attribution,
          });
          msg = called.msg;
          streamFailedOnce = called.streamFailedOnce;
          streamOptionsFailedOnce = called.streamOptionsFailedOnce;
        } else {
          throw err;
        }
      }

      let toolCalls = msg.tool_calls;
      if (!toolCalls?.length && (modelBinding == null || modelBinding.compatibility.toolMode === 'text-compat')) {
        const textCalls = parseTextToolCalls(msg.content);
        if (textCalls.length) toolCalls = textCalls;
      }

      if (toolCalls?.length) {
        // store assistant message
        if (msg.tool_calls?.length) {
          working.push({
            role: 'assistant',
            content: msg.content || null,
            tool_calls: msg.tool_calls,
          });
        } else {
          working.push({ role: 'assistant', content: msg.content || '(调用工具)' });
        }

        for (const tc of toolCalls) {
          const name = toolName(tc);
          assertBoundToolAllowed(name, modelBinding, advertisedTools, mode);
          const args = parseArgs(tc.function?.arguments ?? tc.arguments);
          assertNotAborted(signal);
          if (runBudget) {
            await runBudget.checkPreflightOrWait({ toolCallDelta: 1 });
            runBudget.recordToolCall(1);
          }

          const risk = riskForTool(name);
          const summary = toolSummary(name, args);
          const relPath = toolPath(name, args);
          const scope = toolScope(name, args);

          // Model IDs may repeat across rounds; event pairing identifies executions.
          const callId = randomUUID();
          onEvent?.({ type: AGENT_EVENTS.TOOL_START, callId, tool: name, args });

          let resultStr;
          let authAllowed = true;
          let authReason;
          let toolEndEmitted = false;
          let diffStats = null;
          let fileOp = null;
          let effectiveArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
          let effectiveRelPath = relPath;
          const hookFlags = {
            deniedByGate: false,
            deniedByHook: false,
            skipped: false,
          };
          try {
            let detail = toolDetail(name, args);
            let diffPayload;

            async function validateMutationPath(pathToCheck, toolName = name) {
              assertNotAborted(signal);
              if (!hasProject || !MUTATING_TOOLS.has(toolName)
                || !effectiveGate || typeof effectiveGate.validatePath !== 'function') return true;
              const checked = await effectiveGate.validatePath({
                tool: toolName,
                risk: 'write',
                path: pathToCheck || '',
                allowMissing: toolName === 'write_file',
              });
              assertNotAborted(signal);
              if (!checked?.allowed) throw new Error(checked?.reason || '隔离写入路径不安全');
              return true;
            }

            // git_commit: enrich authorize detail with message + intended paths (stage runs after allow)
            if (name === 'git_commit') {
              detail = [
                `message: ${args.message}`,
                args.paths?.length ? `paths: ${args.paths.join(', ')}` : 'paths: (已暂存 only)',
              ].join('\n');
            }

            // Keep preview for integrity apply (search_replace must write preview.after, not re-run).
            // Note: between preview and write there is still a TOCTOU window if the file changes externally.
            let mutatePreview = null;

            if (hasProject && MUTATING_TOOLS.has(name)) {
              // Preview before authorize so gate can show unified diff; write only if allowed.
              try {
                await validateMutationPath(relPath);
                mutatePreview = previewMutatingTool(name, args, project.path, relPath || '');
                fileOp = mutatePreview.op;
                const built = buildDiffForAuthorize(relPath || '', mutatePreview.before, mutatePreview.after, {
                  isDirDelete: mutatePreview.isDirDelete,
                });
                diffStats = built.computed.stats;
                diffPayload = built.diffPayload;
                detail = built.detailForGate;
              } catch (err) {
                if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
                  const e = new Error('已停止');
                  e.code = 'ABORTED';
                  throw e;
                }
                // Preview failure (no match / non-unique / missing) → tool error, skip authorize
                resultStr = JSON.stringify({ ok: false, error: err.message || String(err) });
                authAllowed = false;
                authReason = err.message || String(err);
              }
            }

            /**
             * Apply search_replace via approved mutatePreview, else registry.execute.
             * Uses effectiveArgs / effectiveRelPath (may differ after Pre rewrite).
             */
            async function executeAllowedTool() {
              await validateMutationPath(effectiveRelPath);
              assertNotAborted(signal);
              if (name === 'search_replace' && mutatePreview) {
                // Apply approved preview.after (do not re-run searchReplace / re-preview).
                try {
                  const w = writeFile(project.path, effectiveRelPath || '', mutatePreview.after);
                  const replacements = mutatePreview.previewMeta?.replacements ?? 1;
                  return JSON.stringify({
                    ok: true,
                    path: w.path,
                    replacements,
                    bytes: w.bytes,
                    mode: 'search_replace',
                  });
                } catch (err) {
                  return JSON.stringify({ ok: false, error: err.message || String(err) });
                }
              }
              return registry.execute(name, effectiveArgs, {
                ...runCtx,
                hostExecutionGrant,
                sessionKey,
                project,
                settings,
                signal,
                gate: effectiveGate,
                onEvent,
              });
            }

            let hostExecutionGrant;
            async function authorizeOnce({
              authSummary,
              authDetail,
              authPath,
              authDiff,
              authScope,
            }) {
              // verification_start is authorized inside the main-owned
              // manager so a persisted project+profile fingerprint grant can
              // suppress repeat prompts without weakening other terminal use.
              if (name === 'verification_start' || name === 'workflow_start') return { allowed: true };
              try {
                const auth = await authorizeTool({
                  gate: effectiveGate,
                  confirmTerminal,
                  settings,
                  name,
                  args: effectiveArgs,
                  projectRoot: project?.path,
                  projectId: project?.id,
                  risk,
                  summary: authSummary,
                  detail: authDetail,
                  path: authPath,
                  sessionKey,
                  signal,
                  diff: authDiff,
                  agentMode: mode,
                  scope: authScope,
                });
                hostExecutionGrant = auth.hostExecutionGrant;
                return {
                  allowed: !!auth.allowed,
                  reason: auth.reason,
                  decision: auth.decision,
                };
              } catch (err) {
                if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
                  const e = new Error('已停止');
                  e.code = 'ABORTED';
                  throw e;
                }
                return {
                  allowed: false,
                  reason: err.message || String(err),
                };
              }
            }

            if (resultStr == null) {
              // Gate₁ — sole authorization before Pre; skip cannot bypass this.
              const gate1 = isWebCacheHit(name, args, extensions)
                ? { allowed: true }
                : await authorizeOnce({
                  authSummary: summary,
                  authDetail: detail,
                  authPath: relPath,
                  authDiff: diffPayload,
                  authScope: scope,
                });
              assertNotAborted(signal);
              authAllowed = gate1.allowed;
              authReason = gate1.reason;
              if (!authAllowed) {
                resultStr = JSON.stringify({ ok: false, error: authReason || '未授权' });
                hookFlags.deniedByGate = true;
              } else {
                const isHighRiskTool = MUTATING_TOOLS.has(name) || name === 'run_terminal' || String(name).startsWith('git_');
                if (effectiveOnCheckpoint && isHighRiskTool) {
                  try {
                    effectiveOnCheckpoint({
                      phase: 'tool_before_execute',
                      turn,
                      status: 'running',
                      pendingTool: {
                        tool: name,
                        phase: 'before_execute',
                        targetPath: effectiveRelPath || '',
                        argsSummary: summary,
                        highRisk: true,
                        recordedAt: Date.now(),
                      },
                    });
                  } catch { /* ignore */ }
                }
                let cpEntry = null;
                if (hooksRunner) {
                /**
                 * Mid-chain Gate₂ (design §5.4): after each Pre allow that rewrites
                 * args, re-preview mutating tools and re-authorize before the next Pre.
                 */
                const onArgsChanged = async ({ args: nextArgs }) => {
                  assertNotAborted(signal);
                  effectiveArgs = nextArgs && typeof nextArgs === 'object' ? { ...nextArgs } : {};
                  effectiveRelPath = toolPath(name, effectiveArgs);
                  const g2Summary = toolSummary(name, effectiveArgs);
                  let g2Detail = toolDetail(name, effectiveArgs);
                  let g2DiffPayload;

                  if (name === 'git_commit') {
                    g2Detail = [
                      `message: ${effectiveArgs.message}`,
                      effectiveArgs.paths?.length
                        ? `paths: ${effectiveArgs.paths.join(', ')}`
                        : 'paths: (已暂存 only)',
                    ].join('\n');
                  }

                  // Discard stale mutate preview; recompute for mutating tools.
                  mutatePreview = null;
                  diffStats = null;
                  fileOp = null;

                  if (hasProject && MUTATING_TOOLS.has(name)) {
                    try {
                      await validateMutationPath(effectiveRelPath);
                      mutatePreview = previewMutatingTool(
                        name,
                        effectiveArgs,
                        project.path,
                        effectiveRelPath || ''
                      );
                      fileOp = mutatePreview.op;
                      const built = buildDiffForAuthorize(
                        effectiveRelPath || '',
                        mutatePreview.before,
                        mutatePreview.after,
                        { isDirDelete: mutatePreview.isDirDelete }
                      );
                      diffStats = built.computed.stats;
                      g2DiffPayload = built.diffPayload;
                      g2Detail = built.detailForGate;
                    } catch (err) {
                      if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
                        const e = new Error('已停止');
                        e.code = 'ABORTED';
                        throw e;
                      }
                      // Preview failure is not a Gate deny; still block execute.
                      return {
                        allowed: false,
                        reason: err.message || String(err),
                        deniedByGate: false,
                      };
                    }
                  }

                  const gate2 = isWebCacheHit(name, effectiveArgs, extensions)
                    ? { allowed: true }
                    : await authorizeOnce({
                      authSummary: g2Summary,
                      authDetail: g2Detail,
                      authPath: effectiveRelPath,
                      authDiff: g2DiffPayload,
                      authScope: toolScope(name, effectiveArgs),
                    });
                  assertNotAborted(signal);
                  if (!gate2.allowed) {
                    return {
                      allowed: false,
                      reason: gate2.reason || '未授权',
                      deniedByGate: true,
                    };
                  }
                  return { allowed: true };
                };

                const pre = await hooksRunner.runPreToolUse({
                  name,
                  args: effectiveArgs,
                  risk,
                  onArgsChanged,
                });
                assertNotAborted(signal);
                if (pre.args && typeof pre.args === 'object') {
                  effectiveArgs = pre.args;
                  if (pre.argsChanged) {
                    effectiveRelPath = toolPath(name, effectiveArgs);
                  }
                }
                if (pre.decision === 'deny') {
                  resultStr = JSON.stringify({
                    ok: false,
                    error: pre.reason || (pre.deniedByGate ? '未授权' : '钩子拒绝'),
                  });
                  if (pre.deniedByGate) {
                    hookFlags.deniedByGate = true;
                  } else {
                    hookFlags.deniedByHook = true;
                  }
                } else if (pre.decision === 'skip') {
                  resultStr =
                    pre.resultStr
                    || JSON.stringify({ ok: true, skipped: true, by: 'hook' });
                  hookFlags.skipped = true;
                } else if (resultStr == null) {
                  // allow — Gate₂ already ran mid-chain for each rewrite
                  cpEntry = ensureFileCheckpointBefore(name, effectiveArgs, fileOp);
                  resultStr = await executeAllowedTool();
                }
              } else if (name === 'search_replace' && mutatePreview) {
                // No hooks: existing apply path.
                try {
                  await validateMutationPath(relPath);
                  assertNotAborted(signal);
                  cpEntry = ensureFileCheckpointBefore(name, args, fileOp);
                  const w = writeFile(project.path, relPath || '', mutatePreview.after);
                  const replacements = mutatePreview.previewMeta?.replacements ?? 1;
                  resultStr = JSON.stringify({
                    ok: true,
                    path: w.path,
                    replacements,
                    bytes: w.bytes,
                    mode: 'search_replace',
                  });
                } catch (err) {
                  if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
                    assertNotAborted(signal);
                    throw err;
                  }
                  resultStr = JSON.stringify({ ok: false, error: err.message || String(err) });
                }
              } else {
                await validateMutationPath(relPath);
                assertNotAborted(signal);
                cpEntry = ensureFileCheckpointBefore(name, args, fileOp);
                  resultStr = await registry.execute(name, args, {
                    ...runCtx,
                    project,
                    settings,
                    signal,
                    gate: effectiveGate,
                    onEvent,
                  });
                }
                if (cpEntry && activeFileTx && effectiveFileCheckpointStore) {
                  try {
                    const cpParsed = JSON.parse(resultStr || '{}');
                    if (cpParsed.ok !== false && !hookFlags.skipped) {
                      effectiveFileCheckpointStore.recordAfter(activeFileTx.checkpointId, cpEntry.entryId);
                    }
                  } catch { /* ignore */ }
                }
              }
              if (effectiveOnCheckpoint && (MUTATING_TOOLS.has(name) || name === 'run_terminal' || String(name).startsWith('git_'))) {
                try {
                  effectiveOnCheckpoint({
                    phase: 'tool_after_execute',
                    turn,
                    status: 'running',
                    pendingTool: {
                      tool: name,
                      phase: 'after_execute',
                      targetPath: effectiveRelPath || '',
                      argsSummary: summary,
                      highRisk: true,
                      recordedAt: Date.now(),
                    },
                  });
                } catch { /* ignore */ }
              }
            }

            let parsed;
            try { parsed = JSON.parse(resultStr); } catch { parsed = { raw: resultStr }; }

            const ok = parsed.ok !== false;
            const stepSummary = summarizeToolResult(name, parsed);

            agentLog.push({
              turn,
              tool: name,
              // effectiveArgs reflects Pre rewrites (and mid-chain Gate₂ path).
              args: effectiveArgs,
              ok,
              summary: stepSummary,
            });

            // skip must not update applied / fileChanges (hook short-circuit is not a real write).
            if (!hookFlags.skipped) {
              if (name === 'write_file' && parsed.ok) {
                applied.push({ path: parsed.path, ok: true, bytes: parsed.bytes });
              }
              if (name === 'search_replace' && parsed.ok) {
                applied.push({
                  path: parsed.path,
                  ok: true,
                  bytes: parsed.bytes,
                  mode: 'search_replace',
                  replacements: parsed.replacements,
                });
              }
              if (name === 'delete_path' && parsed.ok) {
                applied.push({ path: parsed.path, ok: true, bytes: 0, deleted: true });
              }
              if (name === 'rename_path' && parsed.ok) {
                applied.push({ path: parsed.path, oldPath: parsed.oldPath, ok: true, bytes: parsed.bytes, renamed: true });
              }
            }

            // Track verify success when agent runs the exact verify command.
            // skip cannot count as verify success.
            if (!hookFlags.skipped && name === 'run_terminal' && verifyCmd) {
              const cmd = String((effectiveArgs.command != null ? effectiveArgs.command : args.command) || '').trim();
              if (cmd === verifyCmd) {
                const codeOk = parsed.code == null || Number(parsed.code) === 0;
                const termOk = parsed.ok !== false && codeOk && !parsed.aborted && !parsed.error;
                if (termOk) {
                  verifySucceeded = true;
                  verifyLastFailed = false;
                  onEvent?.({
                    type: AGENT_EVENTS.VERIFY_RESULT,
                    command: verifyCmd,
                    ok: true,
                    code: parsed.code != null ? Number(parsed.code) : 0,
                    summary: stepSummary,
                  });
                } else {
                  verifyLastFailed = true;
                  onEvent?.({
                    type: AGENT_EVENTS.VERIFY_RESULT,
                    command: verifyCmd,
                    ok: false,
                    code: parsed.code != null ? Number(parsed.code) : -1,
                    summary: stepSummary || parsed.error || '验证失败',
                  });
                }
              }
            }

            // FILE_CHANGE before TOOL_END so UI can show change strip with tool completion.
            if (!hookFlags.skipped && MUTATING_TOOLS.has(name) && parsed.ok && diffStats) {
              const changePath = parsed.path || effectiveRelPath || relPath;
              const changeOp = fileOp || (name === 'delete_path' ? 'delete' : 'write');
              fileChanges.push({ path: changePath, op: changeOp, stats: diffStats });
              onEvent?.({
                type: AGENT_EVENTS.FILE_CHANGE,
                path: changePath,
                op: changeOp,
                stats: diffStats,
              });
            }

            // Parent-only: fold spawn_implement result.fileChanges into return body
            // (child FILE_CHANGE events already forwarded with subagent:true for UI).
            if (depth === 0 && !hookFlags.skipped) {
              mergeSubagentFileChanges(fileChanges, name, resultStr);
            }

            // Post always when runner present (including Gate deny / Pre deny / skip / execute).
            if (hooksRunner) {
              try {
                await hooksRunner.runPostToolUse({
                  name,
                  args: effectiveArgs,
                  risk,
                  result: parsed,
                  flags: hookFlags,
                });
              } catch (err) {
                // Post must not break tool path; ABORT still propagates if signal aborted mid-post.
                if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
                  const e = new Error('已停止');
                  e.code = 'ABORTED';
                  throw e;
                }
              }
            }

            onEvent?.({
              type: AGENT_EVENTS.TOOL_END,
              callId,
              tool: name,
              ok,
              summary: stepSummary,
            });
            toolEndEmitted = true;

            if (tc.id && String(tc.id).startsWith('text')) {
              // text protocol: append as user-visible tool result in chat history
              working.push({
                role: 'user',
                content: `【工具 ${name} 结果】\n` + resultStr.slice(0, 12000),
              });
            } else {
              working.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: resultStr.slice(0, 50000),
              });
            }
          } catch (err) {
            // Abort (or unexpected throw) after TOOL_START: always emit TOOL_END first
            if (!toolEndEmitted) {
              const aborted = err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted;
              onEvent?.({
                type: AGENT_EVENTS.TOOL_END,
                callId,
                tool: name,
                ok: false,
                summary: aborted ? '已停止' : (err.message || String(err)),
              });
            }
            if (err?.code === 'ABORTED' || err?.name === 'AbortError' || signal?.aborted) {
              const e = new Error('已停止');
              e.code = 'ABORTED';
              throw e;
            }
            throw err;
          }
        }
        continue;
      }

      // Final natural language answer (maybe soft-verify first)
      let content = msg.content || '';
      // write fences: preview diff → authorize → write only if allowed
      // Pass agentMode so plan mode cannot land fence writes.
      if (hasProject) {
        const fence = await applyWriteFencesWithGate(project.path, content, {
          gate: effectiveGate,
          confirmTerminal,
          settings,
          sessionKey,
          signal,
          onEvent,
          fileChanges,
          agentMode: mode,
          modelBinding,
          advertisedTools,
        });
        if (fence.applied.length) {
          applied.push(...fence.applied);
          content = fence.displayContent;
        }
      }

      const hadSuccessfulWrite = applied.some((a) => a && a.ok && !a.error)
        || fileChanges.length > 0;

      // Soft verify gate (agent only; never blocks done permanently)
      if (
        mode === 'agent'
        && verifyCmd
        && settings.verifyBeforeDone !== false
        && hadSuccessfulWrite
        && settings.terminalEnabled
        && !verifySucceeded
        && (unlimited || turn < maxTurns)
      ) {
        if (!verifyPrompted) {
          verifyPrompted = true;
          working.push({ role: 'assistant', content: content || '(完成修改)' });
          working.push({
            role: 'user',
            content:
              `请立即使用 run_terminal 执行项目验证命令（不要改命令）：\n${verifyCmd}\n根据输出修复问题或总结结果。`,
          });
          continue;
        }
        if (!verifyRepairPrompted && verifyLastFailed) {
          verifyRepairPrompted = true;
          working.push({ role: 'assistant', content: content || '(验证未通过)' });
          working.push({
            role: 'user',
            content:
              `验证命令未通过。请根据失败输出尽量修复，并再次 run_terminal：\n${verifyCmd}\n若无法修复请说明原因。`,
          });
          continue;
        }
        // Allow done with incomplete verify
        onEvent?.({
          type: AGENT_EVENTS.VERIFY_RESULT,
          command: verifyCmd,
          ok: false,
          skipped: true,
          summary: '未完成验证',
        });
      } else if (
        mode === 'agent'
        && hadSuccessfulWrite
        && settings.verifyBeforeDone !== false
        && !settings.terminalEnabled
        && verifyCmd
        && !verifySucceeded
      ) {
        onEvent?.({
          type: AGENT_EVENTS.VERIFY_RESULT,
          command: verifyCmd,
          ok: false,
          skipped: true,
          summary: '终端未启用，跳过验证',
        });
      } else if (
        mode === 'agent'
        && hadSuccessfulWrite
        && verifySucceeded
      ) {
        // already emitted VERIFY_RESULT ok on tool end
      }

      content = appendAgentFooter(content, agentLog, applied, unlimited ? '∞' : turn);
      return {
        content,
        applied,
        agentLog,
        turns: turn,
        terminalReason: 'completed',
        toolsSupported,
        fileChanges,
        agentMode: mode,
        fileCheckpointId: activeFileTx?.checkpointId || null,
      };
    }

    // Only reached when a finite maxTurns was set
    const content = appendAgentFooter(
      `已达到最大 Agent 轮数（${maxTurns}）。请根据工具日志继续说明需求，发送新消息可继续。`,
      agentLog,
      applied,
      maxTurns
    );
    return {
      content,
      applied,
      agentLog,
      turns: maxTurns,
      terminalReason: 'max_turns',
      toolsSupported,
      fileChanges,
      fileCheckpointId: activeFileTx?.checkpointId || null,
    };
    } catch (err) {
      stopReason = (err && err.code === 'ABORTED') || signal?.aborted ? 'aborted' : 'error';
      throw err;
    }
  } finally {
    if (activeFileTx && effectiveFileCheckpointStore) {
      try {
        if (stopReason === 'done' || stopReason === 'completed' || stopReason === 'max_turns') {
          const committed = effectiveFileCheckpointStore.commitTransaction(activeFileTx.checkpointId);
          effectiveOnFileCheckpoint?.({ type: 'checkpoint:committed', checkpointId: committed.checkpointId, checkpoint: committed });
        } else {
          const aborted = effectiveFileCheckpointStore.abortTransaction(activeFileTx.checkpointId, stopReason);
          effectiveOnFileCheckpoint?.({ type: 'checkpoint:aborted', checkpointId: activeFileTx.checkpointId, reason: stopReason, checkpoint: aborted });
        }
      } catch { /* never throw from finally */ }
    }
    try {
      if (hooksRunner) {
        const reason = signal?.aborted ? 'aborted' : stopReason;
        await hooksRunner.runLifecycle('Stop', { reason });
      }
    } catch {
      /* never throw from Stop */
    }
    await registry.onRunEnd(runCtx);
  }
}

function appendAgentFooter(content, agentLog, applied, turns) {
  let out = String(content || '').trim();
  if (agentLog.length) {
    out += '\n\n---\n🤖 Agent 工具轨迹（' + agentLog.length + ' 步，轮次≤' + turns + '）\n';
    for (const step of agentLog) {
      out += `- [turn ${step.turn}] ${step.tool} → ${step.ok ? '✅' : '❌'} ${step.summary}\n`;
    }
  }
  if (applied.length) {
    out += '\n📁 文件变更\n';
    for (const a of applied) {
      out += a.ok
        ? `- ✅ ${a.path}${a.deleted ? ' (deleted)' : a.bytes != null ? ` (${a.bytes} bytes)` : ''}\n`
        : `- ❌ ${a.path}: ${a.error}\n`;
    }
  }
  return out;
}

module.exports = {
  callModelTurn,
  runAgentLoop,
  parseTextToolCalls,
  toolsForSettings,
  prepareAttachmentAgentRequest,
  TOOL_DEFS,
  executeToolFixed,
  createDefaultRegistry,
  assertNotAborted,
  riskForTool,
  authorizeTool,
  applyWriteFencesWithGate,
  buildUsageEvent,
};
