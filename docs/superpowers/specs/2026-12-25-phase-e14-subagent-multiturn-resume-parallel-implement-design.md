# Phase E14：子 Agent 多轮通信、续跑与并行实现设计规格（Spec）

- 日期：2026-12-25。
- 状态：E14 设计基准（纯文档设计阶段，尚未实施代码或运行 E14 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、自动合并隔离改动、静默重放中断副作用或突破父级权限上限的许可。
- 对应计划：[E14 实施计划](../plans/2026-12-25-phase-e14-subagent-multiturn-resume-parallel-implement.md)。
- 上位规划：[Phase E 产品就绪规划 · E14](../plans/2026-10-15-phase-e-product-readiness.md#e14子-agent-多轮通信续跑与并行实现)（覆盖缺口 G24）。
- 前置契约：[E10 通用后台任务与重启恢复设计](2026-12-15-phase-e10-background-tasks-process-recovery-design.md)、[E11 用量、缓存、计价、预算与诊断设计](2026-12-15-phase-e11-usage-pricing-budget-diagnostics-design.md)、[E12 会话导入、分支、全文检索与运行中压缩设计](2026-12-18-phase-e12-session-import-branch-search-runtime-compact-design.md)、[E13 Checkpoint、撤销、脏基线与细粒度应用设计](2026-12-24-phase-e13-checkpoint-undo-dirty-base-granular-apply-design.md)、[C4 子 Agent 设计](2026-07-23-phase-c4-subagents-design.md)。
- 静态核对基线：`1178fdbad3e3d163fca176af8375c87f7bf868fb`（含工作区既有 E1–E13 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E14 验证结果。

## 1. 目标与完成定义

在既有 C4 一次性子 Agent（[subagent-runtime.js](../../../src/ai/subagent-runtime.js)、[explore.js](../../../src/ai/providers/explore.js)、[implement.js](../../../src/ai/providers/implement.js)）、E10 通用任务表（[task-contract.js](../../../src/ai/task-contract.js)、[background-task-manager.js](../../../src/ai/background-task-manager.js)）、E11 父子预算（[run-budget.js](../../../src/ai/run-budget.js)）与 E13 细粒度 worktree 应用/Checkpoint（[worktree.js](../../../src/ai/worktree.js)、[worktree-state.js](../../../src/ai/worktree-state.js)、[patch-hunk-engine.js](../../../src/ai/patch-hunk-engine.js)、[file-checkpoint-store.js](../../../src/ai/file-checkpoint-store.js)）之上，补齐**子 Agent 多轮通信、持久化续跑、能力受控下放与多 worktree 并行实现调度（G24）**：

1. **稳定子 Agent 身份、多轮通信与生命周期控制**：为每个 `explore` / `implement` 子 Agent 分配持久化稳定身份（`subagentId: sa_<hex16>`）、独立任务上下文与持久化消息历史；支持父 Agent 与用户向同一子 Agent 发送后续消息（`send_message`）、多轮续跑（`resume`）、暂停（`pause`）、取消（`cancel`）与结果认领（`claim` / `discard`），**同一子 Agent 可持续接续而非每次重建**。
2. **最小必要上下文传递与预算持续归因**：父子间通过受控 `contextPacket` 仅传递显式目标、精选上下文片段、关注路径与脱敏附件引用（E5/E6），**绝不自动复制父会话全部历史或任何凭据/密钥**；跨多轮续跑保持同一 `subagentId` 与 `taskId` 的 E11 成本/步数/工具调用归因，受父级与子级双层预算上限约束。
3. **多 `implement` 独立 worktree 并行调度、冲突识别与有序合并**：移除隔离 `implement` 的单线程串行锁，允许按可配置并发上限在各自独立 detached worktree 中并行运行多个 `implement`（**严禁并行直写主项目目录**）；提供并行批次路径/Hunk 冲突矩阵、候选比较、隔离验证（复用 E13 `verifySelection`）与基于 E13 `applySelection` + `FileCheckpoint` 的有序合并编排。
4. **可配置深度、并发、队列与受控能力下放（Capability Attenuation）**：递归深度（`subagentMaxDepth`，默认 `1`，上限 `3`）、并行度与队列上限均可配置且有硬上限；仅下放显式授予的具体工具、MCP 工具与 Skills，严格取 `requestedGrant ∩ parentAdvertisedCapabilities ∩ kindHardCeiling ∩ policyAllowed` 交集，**子级权限永不高于父级**。
5. **异常与跨重启确定性恢复流程**：将子 Agent 接入 E10 `TASK_KINDS.SUBAGENT`；对崩溃重启、父任务取消级联、结果未认领、恢复时模型/权限/项目配置漂移与 worktree 外部状态不确定均定义明确状态机与人工核对流程，**恢复绝不放大权限或自动重放未确认副作用**。

E14 完成须同时具备：`subagent-store.js`、`subagent-capability-grant.js`、`subagent-merge-planner.js`、`subagent-coordinator.js`、`subagent-ipc.js`、`subagent-runtime.js` / `explore.js` / `implement.js` / `agent.js` / `background-task-manager.js` / `settings.js` 扩展、`main.js` / `preload.js` 白名单 IPC 与独立 `subagent:event` 通道、`e14-subagent-ui.js` 及完整离线与隔离 Electron 验收证据。

### 1.1 明确边界（不前移后续阶段）

| 不在本阶段实现 | 归属阶段与原因 |
| --- | --- |
| 语义向量索引或跨项目记忆自动检索下放 | E15；E14 仅按最小必要显式片段/路径/附件引用传递上下文 |
| MCP OAuth 多账号认证补齐与跨 server 协议扩展 | E16；E14 仅按白名单下放当前父会话已授权且可用的既有 MCP 工具 |
| Skills 可视化编辑器、语义触发与本地包安装 | E17；E14 仅下放父会话已启用且经用户授权的既有 Skills |
| 定时/cron 自动派发子 Agent 或无人值守自动修复闭环 | E18 / E23；E14 所有恢复、冲突裁决、验证与主工作区合并均须显式触发 |
| 跨仓库 PR 自动推送或并行分支自动合并到远端 | E19；E14 合并仅发生在本地主工作区且必须经过 E13 细粒度确认与指纹核对 |

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E14 差距 |
| --- | --- | --- |
| [subagent-runtime.js](../../../src/ai/subagent-runtime.js)（L91–L104、L161–L265、L312–L566） | `explorePools`（1..3 并发）、`withImplementLock`（单线程串行）、E11 `createChildBudget` / `acquireSubagentSlot`、D5/E13 `worktreeManager` 隔离创建与收集 | ID 仅内存自增且运行完即销毁；无消息历史持久化与续跑；`withImplementLock` 阻止多 `implement` 并行；`childSettings` 硬关闭 MCP/Skills 且无能力下放交集校验；无暂停/恢复/未认领/配置漂移处理 |
| [explore.js](../../../src/ai/providers/explore.js)、[implement.js](../../../src/ai/providers/implement.js) | `spawn_explore`、`spawn_explores`、`spawn_implement` 工具定义与 `subagentDepth >= 1` 硬拦截 | 缺少多轮通信、续跑、并行批次、状态查询与控制工具；深度硬编码 `>= 1` 未读取可配置上限；未透传 `contextPacket` 与 `capabilityGrant` |
| [agent.js](../../../src/ai/agent.js)（L495–L539、L764、L1866–L2060） | `boundHostTools` 按 `subagentDepth >= 1` 与 `subagentKind` 过滤工具；`assertBoundToolAllowed` 校验助手工具权限 | 硬编码固定 `EXPLORE_READONLY` / `IMPLEMENT_TOOLS`，无法在父级上限内按 `capabilityGrant` 精细下放具体工具、MCP 工具与 Skills；不支持配置化递归深度提示与拦截 |
| [background-task-manager.js](../../../src/ai/background-task-manager.js)、[task-contract.js](../../../src/ai/task-contract.js) | `TASK_KINDS.SUBAGENT`、`CLAIM_STATES`、`RECOVERY_STATES`、重启标记 `interrupted_no_replay` 与 `claim/recheck` | 尚未接入子 Agent 适配器，子 Agent 运行状态、未认领结果与崩溃恢复未进入统一任务台账 |
| [worktree.js](../../../src/ai/worktree.js)、[worktree-state.js](../../../src/ai/worktree-state.js)（L8 `PENDING_LIMIT = 3`） | E13 `MARKER_VERSION = 6`、Dirty Base 捕获、多 Hunk 审阅、三方冲突裁决、局部复验与 `FileCheckpoint` 联动 | 缺少并行批次元数据关联、跨多 worktree 路径/Hunk 冲突矩阵、候选对比与顺序合并计划；`PENDING_LIMIT` 需与并行 `implement` 上限协调 |
| [settings.js](../../../src/ai/settings.js)（L44、L53、L105）、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js) | `subagentEnabled`、`exploreMaxParallel`、`subagentBudgetDefaults` | 缺少 `implementMaxParallel`、`subagentMaxDepth`、`subagentMaxTotalConcurrent`、`subagentMaxQueueSize`、`subagentRetentionDays` 及 `subagent:*` 白名单 IPC / `subagent:event` / 前端管理面板 |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | **稳定子 Agent 身份、持久化任务上下文与状态机**：新增 `subagent-store.js`，为每个子 Agent 持久化不可变 `subagentId`（`sa_<hex16>`）、`parentSessionId`、`parentRunId`、`parentSubagentId`（可空）、`depth`、`kind`（`explore` \| `implement`）、`taskId`（E10 关联）、`projectBindingId`、独立消息历史（`messages[]`）、受控 `contextPacket`、`capabilityGrant`、`configFingerprint`、累计 `usageSummary`、`worktreeResultId`（如有）与 `claimState`。状态机覆盖：`queued` → `running` → `paused` \| `completed` \| `failed` \| `cancelled` \| `interrupted_needs_resume` \| `config_changed_blocked`；已结束的 `completed` / `paused` / `failed` 子 Agent 可通过多轮续跑回到 `queued` → `running`（`cancelled` 不可直接静默复活，需显式确认恢复）。 |
| FR-02 | **多轮通信、续跑与生命周期控制**：提供工具与 IPC 双入口支持：1) 向已有子 Agent 发送新指令继续同一会话上下文（`sendMessage`），复用原 `subagentId`、历史消息及（对 `implement`）既有未清理 worktree 或基于已收集补丁续作；2) `pause` 在当前 turn/安全检查点暂停并保存完整快照；3) `cancel` 立即中止当前执行并按需级联到其子孙 Agent，对 `implement` 保留 `incomplete: true` 现场收集；4) `resume` 经配置与状态核对后继续执行，绝不从零重建丢弃历史。 |
| FR-03 | **最小必要上下文与附件传递（零全量复制、零凭据泄漏）**：父 Agent 创建或追问子 Agent 时通过 `contextPacket` 显式传入：`goal`、`selectedSnippets[]`（有界文本片段，默认上限 32 KiB）、`focusPaths[]`（经路径沙箱校验的项目内相对路径）与 `attachmentRefs[]`（仅传 E5/E6 受控附件 ID，子 Agent 读取时复用既有 `attachment-projection.js` 与脱敏规则）。严禁默认拷贝父会话完整消息历史，严禁传入 `secret-manager` 凭据、API key、OAuth token 或命中 E3 敏感规则的文件明文。 |
| FR-04 | **跨轮预算延续与准确归因**：同一子 Agent 跨多轮续跑共享同一个子级 `RunBudget` 累计账本（持久化 `consumedTokens`、`consumedCost`、`consumedSteps`、`consumedToolCalls`），并继续向当前父运行与项目账本归因（`attribution.subagentId` + `taskId`）。预算超限时按 `pause_confirm` 转入 `paused`（原因 `BUDGET_EXCEEDED`）等待用户/父级显式放宽后恢复，或按 `hard_stop` 终止；严禁通过续跑绕过父级或子级预算上限。 |
| FR-05 | **多 `implement` 独立 worktree 并行调度与主目录写互斥**：支持 `spawn_implements`（并行批次）与多路独立 `spawn_implement`，受 `implementMaxParallel`（默认 `2`，clamp `1..4`）、全局活跃上限 `subagentMaxTotalConcurrent`（默认 `4`，clamp `1..8`）与队列上限 `subagentMaxQueueSize`（默认 `16`，clamp `4..64`）约束；每个 `implement` 均在独立 detached worktree 中执行（复用 E13 `dirty_snapshot` / `clean` 基线），**任何情况下禁止两个 `implement` 并行直写主项目目录**；超出并发上限的任务进入有界 FIFO 队列并可随时取消。 |
| FR-06 | **并行实现冲突路径识别、候选比较、隔离验证与有序合并**：新增 `subagent-merge-planner.js`：1) 解析批次内多个 `implement` 候选的 `result.patch`（复用 E13 `patch-hunk-engine.js`），计算跨候选路径/Hunk 冲突矩阵（`disjoint` / `same_file_disjoint_hunks` / `overlapping_conflict`）；2) 输出候选比较视图（改动文件数、增删行、冲突状态、隔离验证状态、累计 token/成本与耗时）；3) 支持用户显式触发单候选或多候选组合的隔离验证（复用 E13 `verifySelection` / `verification-manager.js`，零触碰主目录）；4) 支持按用户确认顺序依次通过 E13 `applySelection` + `FileCheckpoint` 合入主工作区，每合入一个候选后自动刷新剩余候选的实时指纹与冲突状态，遇冲突转入 E13 三方裁决，**绝不自动静默合并或互相覆盖**。 |
| FR-07 | **可配置深度、并发队列与受控能力下放（Capability Attenuation）**：递归深度由 `subagentMaxDepth` 控制（默认 `1`，硬上限 `3`）；当 `currentDepth >= effectiveMaxDepth` 时工具列表移除全部 `spawn_*` 工具并在执行层二次硬拦截。新增 `subagent-capability-grant.js`：创建/续跑时可显式声明 `capabilityGrant: { tools?, mcpTools?, skills?, allowSpawn? }`，实际下放集合严格计算为 `requested ∩ parentEffectiveCapabilities ∩ kindHardCeiling ∩ currentPolicy`。`explore` 硬上限只允许只读工具与显式授予的只读 MCP/Skill；`implement` 硬上限只允许隔离 worktree 内读写与显式授予的受控工具，未经宿主审批绝不授予宿主机终端、主目录直写、Git push 或敏感凭据访问。 |
| FR-08 | **崩溃恢复、父任务取消级联与结果未认领治理**：子 Agent 注册为 E10 `TASK_KINDS.SUBAGENT` 任务：1) 进程崩溃重启后，所有曾处于 `running` / `queued` 的子 Agent 标记为 `interrupted_needs_resume`（`recoveryState: 'interrupted_no_replay'`），保留已有消息历史与未完成 worktree 现场，**绝不自动续跑或重放工具调用**；2) 父任务取消或会话关闭时默认级联取消其所有活跃子孙 Agent（保留中断前收集的 `incomplete` worktree 现场）；3) 子 Agent 完成或中断产出均标记 `claimState: 'unclaimed'`，在统一任务中心与子 Agent 面板持久展示，须由父会话或用户显式 `claim` 或 `discard`。 |
| FR-09 | **恢复时配置漂移与外部状态不确定核对**：每个子 Agent 持久化 `configFingerprint`（模型 profile/provider/modelId、有效 `capabilityGrant` 哈希、`projectBindingId`、worktree `baseHead` / `dirtyBaseTreeSha` / `worktreePathExists`）。调用 `resume` 或 `sendMessage` 前强制执行 `preflightResume`：1) 若当前父权限/政策已收缩导致原 `capabilityGrant` 超出新上限 → 进入 `config_changed_blocked`，绝不放大权限，须用户确认按收缩后的新交集继续或终止；2) 若模型绑定变更、项目切换或关联 worktree 已被外部删除/损坏/存在未决外部修改 → 标为 `config_changed_blocked` 或 `external_state_uncertain`，明确展示差异并等待用户选择“核对后降级继续 / 重建隔离基线 / 丢弃”。 |
| FR-10 | **设置项、白名单 IPC、独立事件通道与安全 UI**：在 `settings.js` 新增并 clamp 5 项 E14 配置；在 `main.js` / `preload.js` 暴露冻结 `window.codex.subagents` 与独立 `subagent:event` 通道（均校验 `projectBindingId` 与发送者身份，拒绝 renderer 传入任意宿主机路径或伪造能力授权）；新增独立前端模块 `src/renderer/e14-subagent-ui.js`，纯 `textContent` 安全渲染（零未转义 `innerHTML`）。 |

## 4. 数据模型、持久化与 IPC 契约

### 4.1 子 Agent 持久化记录（`userData/subagents/<projectKey>/`）

目录布局（均经原子写入 + 所有权 manifest 校验，不包含敏感明文凭据）：

```text
<userData>/subagents/<projectKey>/
  manifest.json                  # { owner: "codex-qq-desktop", schemaVersion: 1, projectKey }
  index.json                     # 子 Agent 索引摘要（原子写入）
  agents/<subagentId>.json       # 单子 Agent 完整状态、历史消息、预算累计与配置指纹
  batches/<batchId>.json         # 并行 implement 批次元数据与合并顺序状态
```

单条 `SubagentRecord`（`agents/<subagentId>.json`）：

```json
{
  "schemaVersion": 1,
  "subagentId": "sa_0123456789abcdef",
  "taskId": "subagent_1766647200000_ab12cd",
  "projectBindingId": "proj_bind_1",
  "parentSessionId": "sess_1",
  "parentRunId": "run_uuid",
  "parentSubagentId": null,
  "batchId": "sbatch_0123456789ab",
  "depth": 1,
  "kind": "implement",
  "title": "重构设置页表单校验",
  "state": "completed",
  "recoveryState": "none",
  "claimState": "unclaimed",
  "contextPacket": {
    "goal": "为设置页新增 E14 参数校验",
    "focusPaths": ["src/ai/settings.js"],
    "selectedSnippets": [],
    "attachmentRefs": []
  },
  "capabilityGrant": {
    "tools": ["list_dir", "read_file", "grep", "glob", "write_file", "search_replace"],
    "mcpTools": [],
    "skills": [],
    "allowSpawn": false,
    "effectiveHash": "sha256_grant_hex"
  },
  "configFingerprint": {
    "projectBindingId": "proj_bind_1",
    "modelProfileId": "default",
    "provider": "openai",
    "modelId": "gpt-4.1",
    "grantHash": "sha256_grant_hex",
    "worktreeBaseHead": "40_hex_sha",
    "dirtyBaseTreeSha": "40_hex_sha"
  },
  "budgetState": {
    "consumedTokens": 4200,
    "consumedCost": 0.018,
    "consumedSteps": 4,
    "consumedToolCalls": 9,
    "lastPauseReason": null
  },
  "worktreeResultId": "wt_abcdef123456",
  "messages": [
    { "turn": 1, "role": "user", "content": "...", "ts": 1766647200000 },
    { "turn": 1, "role": "assistant", "content": "...", "ts": 1766647205000 }
  ],
  "lastSummary": "...",
  "lastError": null,
  "createdAt": 1766647200000,
  "updatedAt": 1766647205000
}
```

### 4.2 并行批次与合并计划结构（`subagent-merge-planner.js`）

```json
{
  "batchId": "sbatch_0123456789ab",
  "candidates": [
    {
      "subagentId": "sa_aaa",
      "worktreeResultId": "wt_aaa",
      "state": "ready",
      "files": ["src/a.js", "src/shared.js"],
      "stats": { "files": 2, "additions": 24, "deletions": 5 },
      "verification": { "status": "passed", "profileId": "unit", "checkedAt": 1766647300000 },
      "usage": { "tokens": 4200, "cost": 0.018 }
    }
  ],
  "conflicts": [
    {
      "path": "src/shared.js",
      "severity": "overlapping_conflict",
      "participants": ["sa_aaa", "sa_bbb"],
      "overlappingRanges": [{ "startLine": 40, "endLine": 58 }]
    }
  ],
  "recommendedOrder": ["sa_aaa", "sa_bbb"]
}
```

### 4.3 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增并经 clamp/sanitize 校验（保留既有 `subagentEnabled`、`exploreMaxParallel`、`subagentBudgetDefaults` 零破坏）：

```text
implementMaxParallel: 2,          // 并行 implement worktree 上限，clamp 1..4
subagentMaxDepth: 1,              // 允许的最大子 Agent 嵌套深度，默认 1（不递归），clamp 1..3
subagentMaxTotalConcurrent: 4,    // 单项目活跃子 Agent 总并发槽上限，clamp 1..8
subagentMaxQueueSize: 16,         // 等待队列最大长度，clamp 4..64
subagentRetentionDays: 14         // 已认领/终态子 Agent 历史保留天数，clamp 1..90
```

注：`worktree-state.js` 中 `PENDING_LIMIT` 随 `implementMaxParallel` 协同放宽（默认按 `Math.max(3, implementMaxParallel * 2)`，上限 `8`），避免多并行 `implement` 正常产出时被旧上限 `3` 误拦截。

### 4.4 父 Agent 工具与白名单 IPC 契约

#### A. 父 Agent 工具扩展（[explore.js](../../../src/ai/providers/explore.js)、[implement.js](../../../src/ai/providers/implement.js)）

- 保留既有 `spawn_explore`、`spawn_explores`、`spawn_implement` 兼容签名，扩展可选参数 `contextPacket`（`focusPaths`, `selectedSnippets`, `attachmentRefs`）与 `capabilityGrant`（`tools`, `mcpTools`, `skills`, `allowSpawn`）。
- 新增工具：
  - `spawn_implements`：`{ tasks: [{ goal, title?, maxTurns?, contextPacket?, capabilityGrant? }] }` —— 创建并行 `implement` 批次（每个任务独立 worktree，返回 `batchId` 与有序结果摘要，改动仍为 opaque 待审状态）。
  - `send_subagent_message`：`{ subagentId, message, maxTurns?, contextPacket? }` —— 向既有子 Agent 发送后续消息并继续其上下文。
  - `list_subagents`：`{ sessionId?, state?, unclaimedOnly? }` —— 列出当前会话/项目下的子 Agent 摘要、状态与未认领标记。
  - `control_subagent`：`{ subagentId, action: 'pause' | 'cancel' | 'resume' | 'claim' | 'discard', confirmConfigDrift?: boolean }` —— 受控管理子 Agent 生命周期与结果认领。

#### B. 白名单 IPC（`window.codex.subagents`，`src/ai/subagent-ipc.js` / `src/main.js` / `src/preload.js`）

全部通道校验 `projectBindingId` 与 `sender.id`，拒绝任意宿主机路径与客户端伪造授权：

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `subagent:list` | `{ projectBindingId, sessionId?, batchId?, state?, unclaimedOnly? }` | 返回子 Agent 摘要列表、队列统计、并发槽占用与未认领计数 |
| `subagent:get` | `{ projectBindingId, subagentId }` | 返回完整状态、脱敏消息历史、有效 `capabilityGrant`、累计预算、关联 `worktreeResultId` 与恢复诊断 |
| `subagent:sendMessage` | `{ projectBindingId, subagentId, message, maxTurns?, contextPacket?, confirmConfigDrift? }` | 执行 `preflightResume` 核对配置指纹与权限交集；通过后入队/续跑并返回运行句柄 |
| `subagent:control` | `{ projectBindingId, subagentId, action: 'pause' \| 'cancel' \| 'resume' \| 'claim' \| 'discard', confirmConfigDrift?, budgetOverride? }` | 暂停/取消（含级联）/恢复/认领/丢弃；`resume` 遇配置漂移或外部状态不确定时阻断并返回差异清单 |
| `subagent:batchInspect` | `{ projectBindingId, batchId \| subagentIds[] }` | 返回多 `implement` 候选对比、路径/Hunk 冲突矩阵与建议合并顺序 |
| `subagent:batchVerify` | `{ projectBindingId, subagentId, profileId, expectedProfileFingerprint }` | 用户显式触发对指定候选的隔离验证（复用 E13 `verifySelection`），零触碰主工作区 |
| `subagent:batchApplyStep` | `{ projectBindingId, batchId, subagentId, selection, expectedFingerprints, conflictResolutions? }` | 复用 E13 `worktree:applySelection` + `FileCheckpoint` 合入单个候选，并自动重算同批次其余候选的冲突矩阵与实时指纹 |
| `subagent:prune` | `{ projectBindingId, retentionDays? }` | 仅清理已认领/终态且超期的本应用自有记录，绝不删除 `running`、`queued`、`unclaimed` 或关联未审 worktree 的记录 |

- **独立事件通道 `subagent:event`**：推送 `subagent.created`、`subagent.queued`、`subagent.started`、`subagent.turn`、`subagent.paused`、`subagent.completed`、`subagent.failed`、`subagent.cancelled`、`subagent.interrupted`、`subagent.claimed`、`subagent.batch_updated`（不把内部详情直接塞入会话历史；父聊天仅接收既有摘要级 `SUBAGENT_START` / `SUBAGENT_END`）。
- **错误码白名单**：`SUBAGENT_NOT_FOUND`、`SUBAGENT_DEPTH_EXCEEDED`、`SUBAGENT_QUEUE_FULL`、`SUBAGENT_CAPABILITY_DENIED`、`SUBAGENT_CONFIG_DRIFT`、`SUBAGENT_EXTERNAL_STATE_UNCERTAIN`、`SUBAGENT_BUDGET_PAUSED`、`SUBAGENT_CLAIM_REQUIRED`、`SUBAGENT_STATE_INVALID`、`SUBAGENT_BATCH_CONFLICT`。

## 5. 渲染进程 UI 与交互边界

新增独立模块 `src/renderer/e14-subagent-ui.js`（避免继续膨胀 `app.js`）：

1. **子 Agent 协作抽屉 / 面板**：在聊天头部与任务中心提供“子 Agent”入口，按分组（活跃/排队、待认领、并行批次、历史）展示稳定 ID、角色（`Explore` / `Implement`）、深度徽章、当前状态、累计 token/成本与有效能力胶囊（只读 / 隔离写 / 已授 MCP / 已授 Skill）。
2. **多轮对话与控制详情页**：点击任意子 Agent 查看其独立多轮消息流，底部提供输入框直接发送后续指令继续对话；顶部操作栏提供“暂停 / 恢复 / 取消 / 认领到当前会话 / 丢弃”；若处于 `interrupted_needs_resume` 或 `config_changed_blocked`，顶部醒目展示配置/权限/worktree 差异卡片，强制用户显式确认后再恢复。
3. **并行 Implement 批次比较与合并台**：当存在并行批次（或多个就绪 `implement` 候选）时展示候选对比表（文件数、增删行、验证状态、预算耗时）与路径/Hunk 冲突矩阵（绿色无冲突 / 黄色同文件不同 hunk / 红色重叠冲突）；支持逐候选触发“隔离验证”与“按序合入（跳转到 E13 细粒度/三方冲突确认弹窗）”，每合入一项实时刷新其余候选冲突态。
4. **安全渲染铁律**：所有子 Agent 消息、目标文本、文件路径、能力名称、配置差异与错误文案均通过 `textContent` 与纯 DOM API 渲染，严禁未转义 `innerHTML`。

## 6. 验收标准与分层证据

1. **稳定身份、多轮通信与续跑测试**：
   - 创建 `explore` 与 `implement` 子 Agent 后连续发送多轮后续消息，断言复用同一 `subagentId` 与持久化 `messages[]`（非重建），且 `implement` 在同一隔离上下文中接续修改；
   - 验证 `pause` → `resume` 与 `cancel`（含父任务取消级联到子孙 Agent）按状态机正确流转，并保留 `incomplete` worktree 现场。
2. **最小必要上下文、预算归因与能力下放安全测试**：
   - 验证子 Agent 仅收到 `contextPacket` 中显式传递的片段、路径与脱敏附件引用，父会话无关历史与 `.env`/凭据零泄漏；
   - 验证跨多轮续跑的 token/cost/steps 持续归因至同一 `subagentId` 与父级预算，超限后按 `pause_confirm` 暂停且无法通过续跑绕过上限；
   - 负测断言：`capabilityGrant` 请求超出父级权限、请求 `explore` 写工具、或深度超过 `subagentMaxDepth`（硬上限 3）均被严格拦截并归回交集或返回 `SUBAGENT_CAPABILITY_DENIED` / `SUBAGENT_DEPTH_EXCEEDED`。
3. **多 `implement` 并行 worktree 调度、冲突矩阵与有序合并测试**：
   - 并发启动 2–3 个 `implement` 子 Agent（含超并发上限进入队列），断言各自拥有独立 worktree 且主工作区在并行期间字节零变化、互不覆盖；
   - 构造无冲突文件、同文件不同 hunk 与重叠冲突三类样本，验证 `batchInspect` 冲突矩阵准确；
   - 验证按序合入第 1 个候选后生成 E13 `FileCheckpoint`，且第 2 个候选的指纹与冲突态自动刷新，重叠冲突必须经 E13 三方裁决人工确认才能落盘。
4. **崩溃重启、未认领结果与配置漂移/外部状态不确定测试**：
   - 模拟进程中断后重启加载 `subagent-store` 与 E10 `background-task-manager`，断言活跃子 Agent 标为 `interrupted_needs_resume`（`interrupted_no_replay`），绝不自动重放副作用工具；
   - 断言完成/中断子 Agent 标为 `claimState: 'unclaimed'`，显式 `claim` 后归属状态更新；
   - 恢复前分别撤回父级已授 MCP/Skill、切换模型绑定、删除/污染关联 worktree，断言触发 `config_changed_blocked` / `external_state_uncertain`，确认降级恢复时绝不放大权限。
5. **白名单 IPC 与隔离 Electron 端到端冒烟**：
   - 校验 `subagent:*` 跨项目绑定拒绝、伪造权限拒绝与 `subagent:event` 订阅清理；
   - 运行隔离 Electron 冒烟覆盖“创建并行 implement 批次 → 对单子 Agent 追问续跑 → 查看冲突矩阵并按序通过 E13 细粒度合入 → 模拟重启核对未认领与中断恢复”闭环，并落盘验证记录。
