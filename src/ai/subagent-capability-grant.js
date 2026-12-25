/**
 * Phase E14: Subagent Capability Attenuation & Minimal Context Packet Guard
 *
 * Enforces monotonic privilege attenuation:
 *   effective = requested ∩ parentEffective ∩ kindHardCeiling ∩ currentPolicy
 * and ensures parent→child context packets never leak full history, secrets,
 * or sensitive files.
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const { verifyPathSandbox } = require('./os-isolation');
const { isSensitiveRelPath } = require('./file-checkpoint-store');
const { stripSecrets } = require('./message-schema');

const EXPLORE_HARD_TOOLS = Object.freeze(new Set([
  'list_dir',
  'read_file',
  'grep',
  'glob',
  'git_status',
  'git_diff',
  'git_log',
  'code_index_search',
  'code_index_outline',
  'code_index_status',
]));

const IMPLEMENT_HARD_TOOLS = Object.freeze(new Set([
  'list_dir',
  'read_file',
  'grep',
  'glob',
  'git_status',
  'git_diff',
  'write_file',
  'search_replace',
]));

const SPAWN_TOOLS = Object.freeze(new Set([
  'spawn_explore',
  'spawn_explores',
  'spawn_implement',
  'spawn_implements',
  'send_subagent_message',
  'list_subagents',
  'control_subagent',
]));

// Tools that are NEVER allowed to be delegated to subagents without host-only boundaries
const FORBIDDEN_SUBAGENT_TOOLS = Object.freeze(new Set([
  'run_terminal',
  'git_commit',
  'delete_path',
  'submit_plan',
  'verification_start',
  'web_fetch',
  'web_search',
  'remember',
  'forget',
]));

const CONTEXT_SNIPPETS_MAX_BYTES = 32 * 1024;
const CONTEXT_SNIPPETS_MAX_COUNT = 16;
const CONTEXT_PATHS_MAX_COUNT = 32;
const CONTEXT_ATTACHMENTS_MAX_COUNT = 12;
const ATTACHMENT_ID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function uniqueStrings(list, max = 64) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out.sort();
}

function defaultParentCapabilities(parentCapabilities = {}) {
  const src = parentCapabilities && typeof parentCapabilities === 'object' ? parentCapabilities : {};
  const tools = src.tools instanceof Set
    ? new Set(src.tools)
    : Array.isArray(src.tools)
      ? new Set(src.tools.map((t) => String(t || '').trim()).filter(Boolean))
      : null;
  const mcpTools = src.mcpTools instanceof Set
    ? new Set(src.mcpTools)
    : Array.isArray(src.mcpTools)
      ? new Set(src.mcpTools.map((t) => String(t || '').trim()).filter(Boolean))
      : new Set();
  const skills = src.skills instanceof Set
    ? new Set(src.skills)
    : Array.isArray(src.skills)
      ? new Set(src.skills.map((t) => String(t || '').trim()).filter(Boolean))
      : new Set();
  return { tools, mcpTools, skills };
}

function clampMaxDepth(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(3, Math.floor(n)));
}

function computeGrantHash(grant) {
  const canonical = JSON.stringify({
    kind: grant.kind,
    tools: [...(grant.tools || [])].sort(),
    mcpTools: [...(grant.mcpTools || [])].sort(),
    skills: [...(grant.skills || [])].sort(),
    allowSpawn: grant.allowSpawn === true,
  });
  return sha256Hex(canonical);
}

/**
 * Resolve effective subagent capability grant as strict intersection:
 *   requested ∩ parentEffective ∩ kindHardCeiling ∩ currentPolicy
 */
function resolveCapabilityGrant({
  kind = 'explore',
  requested = null,
  parentCapabilities = null,
  currentDepth = 1,
  maxDepth = 1,
  policy = {},
  strict = true,
} = {}) {
  const normalizedKind = kind === 'implement' ? 'implement' : 'explore';
  const hardTools = normalizedKind === 'implement' ? IMPLEMENT_HARD_TOOLS : EXPLORE_HARD_TOOLS;
  const effMaxDepth = clampMaxDepth(maxDepth);
  const depth = Math.max(1, Math.floor(Number(currentDepth) || 1));
  const parent = defaultParentCapabilities(parentCapabilities);
  const pol = policy && typeof policy === 'object' ? policy : {};
  const req = requested && typeof requested === 'object' ? requested : {};

  const denied = [];

  // 1. Base tools
  const requestedTools = Array.isArray(req.tools) && req.tools.length > 0
    ? uniqueStrings(req.tools, 64)
    : [...hardTools].sort();

  const effectiveTools = [];
  for (const tool of requestedTools) {
    if (FORBIDDEN_SUBAGENT_TOOLS.has(tool)) {
      denied.push({ kind: 'tool', name: tool, reason: 'forbidden_for_subagent' });
      continue;
    }
    if (!hardTools.has(tool)) {
      denied.push({ kind: 'tool', name: tool, reason: 'exceeds_kind_ceiling' });
      continue;
    }
    if (parent.tools && !parent.tools.has(tool)) {
      denied.push({ kind: 'tool', name: tool, reason: 'not_in_parent_capabilities' });
      continue;
    }
    if (pol.deniedTools instanceof Set && pol.deniedTools.has(tool)) {
      denied.push({ kind: 'tool', name: tool, reason: 'denied_by_policy' });
      continue;
    }
    effectiveTools.push(tool);
  }

  // 2. MCP tools (explicit opt-in only)
  const requestedMcp = uniqueStrings(req.mcpTools, 32);
  const effectiveMcp = [];
  for (const mcpTool of requestedMcp) {
    if (!mcpTool.startsWith('mcp_')) {
      denied.push({ kind: 'mcp', name: mcpTool, reason: 'invalid_mcp_tool_name' });
      continue;
    }
    if (pol.mcpEnabled === false) {
      denied.push({ kind: 'mcp', name: mcpTool, reason: 'mcp_disabled_by_policy' });
      continue;
    }
    if (!parent.mcpTools.has(mcpTool)) {
      denied.push({ kind: 'mcp', name: mcpTool, reason: 'not_in_parent_mcp_capabilities' });
      continue;
    }
    effectiveMcp.push(mcpTool);
  }

  // 3. Skills (explicit opt-in only)
  const requestedSkills = uniqueStrings(req.skills, 16);
  const effectiveSkills = [];
  for (const skillName of requestedSkills) {
    if (pol.skillsEnabled === false) {
      denied.push({ kind: 'skill', name: skillName, reason: 'skills_disabled_by_policy' });
      continue;
    }
    if (!parent.skills.has(skillName)) {
      denied.push({ kind: 'skill', name: skillName, reason: 'not_in_parent_skills' });
      continue;
    }
    effectiveSkills.push(skillName);
  }

  // 4. Nested spawn permission
  let allowSpawn = false;
  if (req.allowSpawn === true) {
    if (depth >= effMaxDepth) {
      denied.push({ kind: 'spawn', name: 'allowSpawn', reason: 'depth_limit_reached' });
    } else if (pol.subagentEnabled === false) {
      denied.push({ kind: 'spawn', name: 'allowSpawn', reason: 'subagent_disabled_by_policy' });
    } else if (parent.tools && !parent.tools.has('spawn_explore') && !parent.tools.has('spawn_implement')) {
      denied.push({ kind: 'spawn', name: 'allowSpawn', reason: 'parent_cannot_spawn' });
    } else {
      allowSpawn = true;
    }
  }

  // Only fail in strict mode when the caller EXPLICITLY requested capabilities that were denied
  const explicitRequestDenied = strict && denied.length > 0 && (
    Array.isArray(req.tools) || Array.isArray(req.mcpTools) || Array.isArray(req.skills) || req.allowSpawn === true
  );

  const grant = {
    kind: normalizedKind,
    tools: effectiveTools.sort(),
    mcpTools: effectiveMcp.sort(),
    skills: effectiveSkills.sort(),
    allowSpawn,
  };
  grant.effectiveHash = computeGrantHash(grant);

  if (explicitRequestDenied) {
    return {
      ok: false,
      code: 'SUBAGENT_CAPABILITY_DENIED',
      error: `子 Agent 请求的能力超出父级或角色上限: ${denied.map((d) => `${d.name}(${d.reason})`).join(', ')}`,
      denied,
      grant,
    };
  }

  return {
    ok: true,
    grant,
    denied,
  };
}

/**
 * Check whether savedGrant is still a subset of currentGrant (no privilege escalation).
 */
function isGrantSubset(savedGrant, currentGrant) {
  if (!savedGrant || !currentGrant) return false;
  const curTools = new Set(currentGrant.tools || []);
  const curMcp = new Set(currentGrant.mcpTools || []);
  const curSkills = new Set(currentGrant.skills || []);
  for (const t of (savedGrant.tools || [])) {
    if (!curTools.has(t)) return false;
  }
  for (const m of (savedGrant.mcpTools || [])) {
    if (!curMcp.has(m)) return false;
  }
  for (const s of (savedGrant.skills || [])) {
    if (!curSkills.has(s)) return false;
  }
  if (savedGrant.allowSpawn === true && currentGrant.allowSpawn !== true) return false;
  return true;
}

/**
 * Build a minimal, secret-free, path-validated parent→child context packet.
 */
function buildContextPacket({
  projectRoot,
  goal,
  rawPacket = null,
  maxSnippetBytes = CONTEXT_SNIPPETS_MAX_BYTES,
} = {}) {
  const pkt = rawPacket && typeof rawPacket === 'object' ? rawPacket : {};
  const cleanGoal = String(stripSecrets(String(goal || pkt.goal || '').trim())).slice(0, 4000);
  const skipped = [];

  // 1. Focus paths: must stay inside projectRoot and must NOT match E3 sensitive files
  const focusPaths = [];
  const seenPaths = new Set();
  for (const rawPath of (Array.isArray(pkt.focusPaths) ? pkt.focusPaths : [])) {
    if (focusPaths.length >= CONTEXT_PATHS_MAX_COUNT) break;
    const rel = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || seenPaths.has(rel)) continue;
    if (rel === '.git' || rel.startsWith('.git/') || rel.includes('..')) {
      skipped.push({ kind: 'path', value: rel, reason: 'unsafe_path' });
      continue;
    }
    if (isSensitiveRelPath(rel)) {
      skipped.push({ kind: 'path', value: rel, reason: 'sensitive_path_excluded' });
      continue;
    }
    if (projectRoot) {
      try {
        const candidate = path.resolve(projectRoot, rel);
        const check = verifyPathSandbox(projectRoot, candidate, { allowMissing: true });
        if (!check || check.ok === false) {
          skipped.push({ kind: 'path', value: rel, reason: 'sandbox_denied' });
          continue;
        }
      } catch {
        skipped.push({ kind: 'path', value: rel, reason: 'sandbox_denied' });
        continue;
      }
    }
    seenPaths.add(rel);
    focusPaths.push(rel);
  }

  // 2. Selected snippets: bounded bytes & secret-stripped
  const selectedSnippets = [];
  let usedBytes = 0;
  const byteCap = Math.max(1024, Math.min(CONTEXT_SNIPPETS_MAX_BYTES, Number(maxSnippetBytes) || CONTEXT_SNIPPETS_MAX_BYTES));
  for (const rawSnippet of (Array.isArray(pkt.selectedSnippets) ? pkt.selectedSnippets : [])) {
    if (selectedSnippets.length >= CONTEXT_SNIPPETS_MAX_COUNT) break;
    const label = rawSnippet && typeof rawSnippet === 'object'
      ? String(rawSnippet.label || rawSnippet.path || '').trim().slice(0, 160)
      : '';
    if (label && isSensitiveRelPath(label)) {
      skipped.push({ kind: 'snippet', value: label, reason: 'sensitive_path_excluded' });
      continue;
    }
    const rawText = rawSnippet && typeof rawSnippet === 'object'
      ? String(rawSnippet.content ?? rawSnippet.text ?? '')
      : String(rawSnippet || '');
    const sanitized = String(stripSecrets(rawText)).trim();
    if (!sanitized) continue;
    const bytes = Buffer.byteLength(sanitized, 'utf8');
    if (usedBytes + bytes > byteCap) {
      const remain = byteCap - usedBytes;
      if (remain >= 128) {
        const truncated = sanitized.slice(0, Math.floor(remain / 2));
        selectedSnippets.push({ label, content: truncated, truncated: true });
        usedBytes = byteCap;
      }
      skipped.push({ kind: 'snippet', value: label || '(inline)', reason: 'snippet_budget_exceeded' });
      break;
    }
    usedBytes += bytes;
    selectedSnippets.push({ label, content: sanitized, truncated: false });
  }

  // 3. Controlled attachment references only (opaque IDs, never raw credentials)
  const attachmentRefs = [];
  const seenAtt = new Set();
  for (const rawRef of (Array.isArray(pkt.attachmentRefs) ? pkt.attachmentRefs : [])) {
    if (attachmentRefs.length >= CONTEXT_ATTACHMENTS_MAX_COUNT) break;
    const id = typeof rawRef === 'string'
      ? rawRef.trim()
      : String(rawRef?.id || rawRef?.attachmentId || '').trim();
    if (!id || seenAtt.has(id)) continue;
    if (!ATTACHMENT_ID_RE.test(id)) {
      skipped.push({ kind: 'attachment', value: id.slice(0, 40), reason: 'invalid_attachment_ref' });
      continue;
    }
    seenAtt.add(id);
    attachmentRefs.push(id);
  }

  return {
    goal: cleanGoal,
    focusPaths,
    selectedSnippets,
    attachmentRefs,
    skipped,
  };
}

function formatContextPacketMessage(packet) {
  if (!packet || typeof packet !== 'object') return '';
  const parts = [];
  if (packet.goal) parts.push(packet.goal);
  if (Array.isArray(packet.focusPaths) && packet.focusPaths.length > 0) {
    parts.push(`关注路径:\n${packet.focusPaths.map((p) => `- ${p}`).join('\n')}`);
  }
  if (Array.isArray(packet.selectedSnippets) && packet.selectedSnippets.length > 0) {
    const blocks = packet.selectedSnippets.map((s, idx) => {
      const header = s.label ? `[片段 ${idx + 1}: ${s.label}]` : `[片段 ${idx + 1}]`;
      return `${header}\n${s.content}`;
    });
    parts.push(`上下文片段:\n${blocks.join('\n\n')}`);
  }
  if (Array.isArray(packet.attachmentRefs) && packet.attachmentRefs.length > 0) {
    parts.push(`关联附件引用: ${packet.attachmentRefs.join(', ')}`);
  }
  return parts.join('\n\n');
}

function computeConfigFingerprint({
  projectBindingId = null,
  modelBinding = null,
  capabilityGrant = null,
  worktreeInfo = null,
} = {}) {
  return {
    projectBindingId: projectBindingId ? String(projectBindingId) : null,
    modelProfileId: modelBinding?.modelProfileId ? String(modelBinding.modelProfileId) : (modelBinding?.profileId ? String(modelBinding.profileId) : null),
    provider: modelBinding?.providerId ? String(modelBinding.providerId) : (modelBinding?.provider ? String(modelBinding.provider) : null),
    modelId: modelBinding?.model ? String(modelBinding.model) : (modelBinding?.modelId ? String(modelBinding.modelId) : null),
    grantHash: capabilityGrant?.effectiveHash || (capabilityGrant ? computeGrantHash(capabilityGrant) : null),
    worktreeBaseHead: worktreeInfo?.baseHead ? String(worktreeInfo.baseHead) : null,
    dirtyBaseTreeSha: worktreeInfo?.dirtyBaseTreeSha ? String(worktreeInfo.dirtyBaseTreeSha) : null,
  };
}

function diffConfigFingerprint(saved, current, savedGrant, currentGrant) {
  const drifts = [];
  const s = saved && typeof saved === 'object' ? saved : {};
  const c = current && typeof current === 'object' ? current : {};
  if (s.projectBindingId && c.projectBindingId && s.projectBindingId !== c.projectBindingId) {
    drifts.push({ field: 'projectBindingId', before: s.projectBindingId, after: c.projectBindingId, severity: 'blocking' });
  }
  if (s.modelProfileId && c.modelProfileId && s.modelProfileId !== c.modelProfileId) {
    drifts.push({ field: 'modelProfileId', before: s.modelProfileId, after: c.modelProfileId, severity: 'confirm' });
  }
  if (s.modelId && c.modelId && s.modelId !== c.modelId) {
    drifts.push({ field: 'modelId', before: s.modelId, after: c.modelId, severity: 'confirm' });
  }
  if (s.grantHash && c.grantHash && s.grantHash !== c.grantHash) {
    const shrunk = savedGrant && currentGrant ? !isGrantSubset(savedGrant, currentGrant) : true;
    drifts.push({
      field: 'capabilityGrant',
      before: s.grantHash,
      after: c.grantHash,
      severity: shrunk ? 'privilege_shrunk' : 'confirm',
    });
  }
  if (s.worktreeBaseHead && c.worktreeBaseHead && s.worktreeBaseHead !== c.worktreeBaseHead) {
    drifts.push({ field: 'worktreeBaseHead', before: s.worktreeBaseHead, after: c.worktreeBaseHead, severity: 'external_uncertain' });
  }
  if (s.dirtyBaseTreeSha && c.dirtyBaseTreeSha && s.dirtyBaseTreeSha !== c.dirtyBaseTreeSha) {
    drifts.push({ field: 'dirtyBaseTreeSha', before: s.dirtyBaseTreeSha, after: c.dirtyBaseTreeSha, severity: 'external_uncertain' });
  }
  return drifts;
}

module.exports = {
  EXPLORE_HARD_TOOLS,
  IMPLEMENT_HARD_TOOLS,
  SPAWN_TOOLS,
  FORBIDDEN_SUBAGENT_TOOLS,
  CONTEXT_SNIPPETS_MAX_BYTES,
  clampMaxDepth,
  computeGrantHash,
  resolveCapabilityGrant,
  isGrantSubset,
  buildContextPacket,
  formatContextPacketMessage,
  computeConfigFingerprint,
  diffConfigFingerprint,
};
