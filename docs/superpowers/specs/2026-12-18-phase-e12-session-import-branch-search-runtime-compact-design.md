# Phase E12：会话导入、分支、全文检索与运行中压缩设计规格（Spec）

- 日期：2026-12-18。
- 状态：E12 设计基准（纯文档设计阶段，尚未实施代码或运行 E12 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、自动重放中断副作用或将导入内容视为可执行授权的许可。
- 对应计划：[E12 实施计划](../plans/2026-12-18-phase-e12-session-import-branch-search-runtime-compact.md)。
- 上位规划：[Phase E 产品就绪规划 · E12](../plans/2026-10-15-phase-e-product-readiness.md#e12会话导入分支全文检索与运行中压缩)（覆盖缺口 G20、G21）。
- 前置契约：[E2 统一消息与共用任务契约设计](2026-10-15-phase-e2-message-plan-trajectory-design.md)、[E5 文本附件与受控存储设计](2026-11-03-phase-e5-text-attachments-controlled-storage-design.md)、[E6 图片多模态设计](2026-11-09-phase-e6-image-multimodal-design.md)、[E10 通用后台任务与重启恢复设计](2026-12-15-phase-e10-background-tasks-process-recovery-design.md)、[E11 用量、缓存计价、预算与诊断设计](2026-12-15-phase-e11-usage-pricing-budget-diagnostics-design.md)。
- 静态核对基线：`097661a6c54f0e1484008c05a4aca62bfaa00ae2`（含工作区既有 E1–E11 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E12 验证结果。

## 1. 目标与完成定义

在既有 `session-export.js`、`session-compact.js`、`message-schema.js`、`attachment-store.js`、`agent.js`、`e4-chat-state.js` 与 E10/E11 控制面之上，补齐**版本化会话导入与受控附件包、会话复制与分支、正文与归档全文检索、一致性边界运行中压缩与归档恢复、以及重启续会话分流与副作用核对**（G20、G21）：

1. **版本化导出/导入与受控附件包**：保留 Markdown 与默认纯元信息 JSON 导出（不泄漏原件、绝对路径或凭据），新增显式用户确认的受控附件包导出（`bundle`）以及两段式导入（`importPreview` → `importCommit`）；覆盖格式校验、预览、去重/冲突处置与附件降级；**绝不执行导入内容，绝不恢复旧权限、旧计划批准或外部资源能力**。
2. **会话复制与任意消息点分支**：支持整会话复制（`duplicate`）和从任意消息截断分支（`branch`），写入不可变谱系信息（`lineage`），独立克隆受控附件命名空间，不继承运行态、权限缓存或未决计划授权。
3. **正文与归档全文检索与来源定位**：保留左侧栏标题/项目快速筛选并明确标注其范围；新增独立全文检索能力，覆盖活跃消息正文、计划正文、脱敏执行轨迹摘要、附件名称/来源定位及**压缩前归档原文**，支持组合筛选并直接跳转高亮目标消息或定位压缩归档原文。
4. **一致性边界上的运行中自动/手动压缩与归档恢复**：在长 Agent 运行的 turn 一致性边界执行自动或手动压缩，按原子 turn 组（`assistant(tool_calls)` + 全部对应 `tool` 结果）切割以防拆坏 OpenAI Chat / OpenAI Responses / Anthropic Messages 三协议；通过确定性结构化 `preservedState` 保留计划、约束、工具配对结论、审批/拒绝依据、附件来源与未完成任务；同时持久化脱敏的压缩前归档索引，支持只读查看与受控恢复（默认恢复为新分支），**展开或恢复历史绝不重新执行历史工具**。
5. **重启续会话分流与不确定副作用核对**：在安全边界与高风险工具前后记录轻量运行检查点；应用重启后区分“重新对话”与“核对并恢复检查点”；遇到崩溃时状态不确定的写文件/终端/Git/远端工具调用，强制先执行只读现场核对并经用户确认，**绝不直接发送下一步或盲目重放副作用**。

E12 完成须同时具备：v2 导出/两段式导入与受控附件包（`session-export.js` + `session-import.js` + `attachment-store.js` 克隆/导出支持）、会话分支（`session-branch.js`）、全文检索引擎（`session-search.js`）、压缩归档存储（`compact-archive-store.js`）、运行中压缩与检查点（`runtime-compact.js` + `run-checkpoint-store.js` + `agent.js` 接入）、白名单 `session:*` IPC 与独立 `session:event` 通道、独立前端 UI（`e12-session-tools-ui.js`）及完整离线/隔离 Electron 验收证据。

### 1.1 明确边界（不前移后续阶段）

| 不在本阶段实现 | 归属阶段与原因 |
| --- | --- |
| 全局文件变更 Checkpoint、撤销/恢复、脏基线与逐 hunk 应用 | E13；E12 的运行检查点仅追踪会话执行边界与副作用核对账本，不创建文件回滚快照 |
| 子 Agent 多轮续跑与多 worktree 并行实现 | E14；E12 仅在压缩状态中保留未完成子任务引用 |
| 语义向量索引、LSP 符号索引与语义记忆召回 | E15；E12 提供确定性词法/子串全文检索，不假装语义搜索 |
| 账号、云同步与跨设备会话/草稿同步 | E25；E12 仅做本机离线文件导入导出 |

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E12 差距 |
| --- | --- | --- |
| [session-export.js](../../../src/ai/session-export.js) | `version: 1` JSON 与 Markdown 导出；默认附件仅元信息；`stripSecrets` + `redactSecrets` | 缺少 `version: 2` 导出、显式附件包导出、版本化导入解析/校验/预览与冲突策略 |
| [attachment-store.js](../../../src/ai/attachment-store.js)、[attachment-ipc.js](../../../src/ai/attachment-ipc.js) | 主进程受控 DPAPI 加密/内存副本、namespace 隔离、E5/E6/E7 校验与预算 | 缺少分支所需的 `cloneNamespaceRecords` 与受控附件包读/写接口（不重读宿主原件） |
| [session-compact.js](../../../src/ai/session-compact.js) | 空闲手动/发送前自动压缩（`planCompact`/`applyCompact`/`generateCompactArtifacts`）、提取 `attachmentManifest` | 破坏性替换 `plan.older`，无压缩前归档索引与恢复；不按原子 turn 组保护 `tool_call`/`tool_result` 配对；无结构化 `preservedState` |
| [agent.js](../../../src/ai/agent.js)、[main.js](../../../src/main.js) | `for (let turn = 1; ...)` 循环；仅在发送前执行 `autoCompact`；无运行中压缩 | 缺少 turn 边界上的运行中自动/手动压缩；缺少运行检查点落盘与重启副作用核对机制 |
| [e4-chat-state.js](../../../src/renderer/e4-chat-state.js)、[app.js](../../../src/renderer/app.js)、[index.html](../../../src/renderer/index.html) | `codex-qq-state-v3` 持久化；侧栏 `matchQuery(s.title)` 仅筛标题/项目；运行中禁用 `/compact` | 缺少导入弹窗、会话复制/消息分支、独立正文与归档全文检索、运行中压缩触发、归档查看/恢复抽屉与重启检查点分流提示 |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | **版本化导出与受控附件包**：保留 `md` 与默认 `json`（升级至 `version: 2`，默认 `attachmentMode: 'metadata_only'`，延续 E5 隐私红线：不含原件、不含本机绝对路径、递归剥离密钥）；新增显式 `bundle` 导出（`version: 2`, `attachmentMode: 'embedded_bundle'`），必须在导出前提示用户确认将包含当前会话已选附件的应用副本内容；仅从主进程 `attachmentStore` 读取状态为 `ready` 的受控副本（文本/规范化 PNG/E7 提取文本），绝不重读宿主机原始文件；受硬上限保护（单包 ≤ 32 个附件、原始字节合计 ≤ 16 MiB、每项记录 `sha256` 校验值）。 |
| FR-02 | **两段式导入校验与零权限恢复**：提供 `session:importPreview` → 用户确认 → `session:importCommit`。向下兼容 `version: 1` 与 `version: 2`（含 `metadata_only` 与 `embedded_bundle`）。强制边界校验：文件 ≤ 24 MiB、JSON 节点数与深度有界、拒绝 `__proto__`/`prototype`/`constructor` 与任何内部授权字段（`grant`/`ticket`/`previewId`/`storagePath`/`localAbsPath`/`apiKey`）；全量消息经 `message-schema.js` 归一化与 `stripSecrets`。**安全铁律**：导入绝不执行脚本/命令/工具/Hook；所有 `proposed`/`executing` 计划强制降级为 `expired`；历史审批记录为只读；`projectId` 默认解绑；`demo-contact` 永不升级为 `ai`。 |
| FR-03 | **导入去重、冲突处置与附件降级**：基于规范化会话结构计算稳定 `contentFingerprint`，预览返回目标会话摘要、消息数、附件清单（有效/缺失/损坏/超限）及冲突检测结果（同 `id` 或同 `contentFingerprint`）。支持三种显式策略：`copy_new_id`（默认，分配新 `sessionId` 并写 `lineage.kind = 'import'`）、`skip`、`replace`（若目标会话存在活跃前台运行、未决计划或关联 PTY，必须拒绝覆盖返回 `SESSION_IMPORT_CONFLICT`）。附件包逐项复验 `sha256`、MIME/格式白名单与 E5/E6/E7 上限；有效项写入新会话独立 `namespaceRef` 并原子重写消息中的 `attachmentId`；缺失、损坏或超限项不阻断导入，保留为 `missing` / `corrupt` / `unsupported` 并显式标注。 |
| FR-04 | **会话复制与任意消息分支**：支持整会话复制（`mode: 'duplicate'`）和从指定消息截断分支（`mode: 'branch'`, 含 `branchAtMessageId` 及之前消息）。新会话分配新 `sessionId` 并记录不可变 `lineage: { kind, parentSessionId, parentMessageId, branchedAt }`；不继承活跃运行态、权限缓存、草稿预览票据或待批准计划（`proposed`/`executing` 降级 `expired`）；截断范围内的 `attachment_ref` 通过主进程 `cloneNamespaceRecords` 独立克隆到新 `namespaceRef`（复用去重 blob，不重读宿主机原件；删除分支不影响原会话附件）。 |
| FR-05 | **正文与归档全文检索及来源定位**：明确保留左侧栏标题/项目快速筛选并标明其范围，绝不冒充全文检索。新增独立全文检索 `session:search`，覆盖：1) 活跃会话消息正文（`parts[type=text]`）与计划正文（`parts[type=plan]`）；2) 脱敏执行轨迹摘要（工具名、`argsSummary`、`file_change` 路径、`verify` 摘要）；3) 附件引用名称与 E7 来源定位元信息；4) 压缩前归档原文（标注 `source: 'compact_archive'` 与 `archiveId`）。支持多词 AND、按 `sessionId`/`projectId`/`role`/`sourceType` 与时间区间筛选；返回有界命中列表（默认最多 100 条）与精确 `locator`，点击可直接跳转高亮消息或打开对应压缩归档定位原消息。 |
| FR-06 | **一致性边界上的运行中自动/手动压缩**：在 `agent.js` 的 turn 循环中支持两种运行中压缩触发：1) `runtimeAutoCompact` 开启时，在下一轮 `callModelTurn` 派发前估算上下文达到 `contextLimit * runtimeCompactThresholdRatio`（或超出消息数上限）时自动触发；2) 运行期间用户通过 `session:requestRuntimeCompact` 手动请求，主进程在活跃 lease 上置位 `compactRequested` 并推送 `compact-queued`，待当前正在执行的模型请求或工具调用组全部完成并到达安全 turn 边界后执行。绝不在 `tool_calls` 执行中途、等待审批期间或流式输出未收尾时截断上下文。压缩摘要调用走 `boundModelChat`、`kind: 'compact'`，受 E11 `RunBudgetTracker` 与 `AbortSignal` 统一约束。 |
| FR-07 | **协议无损原子分组**：压缩切割时将 `working[1..]` 划分为不可分割的原子组：凡包含 `tool_calls` 的 `assistant` 消息必须与其全部对应 `tool_call_id` 的 `role: 'tool'` 消息（以及文本工具协议下的工具结果消息）处于同一原子组；永远保留 `working[0]`（系统提示词、项目指令、模式与权限约束）不被压缩；切割点只允许落在原子组边界，确保 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三协议下绝不产生孤立 `tool_result` 或缺失结果的 `tool_call`。 |
| FR-08 | **结构化运行状态保留清单（`preservedState`）**：每次压缩（含运行中与空闲压缩）前由确定性提取器生成 `preservedState` 并固化进摘要消息与后续模型上下文：1) 当前/最新计划（`planId`/`title`/`status`/步骤概要，只读）；2) 用户明确约束与安全边界（`agentMode`/`executionPolicy`/显式禁令）；3) 工具调用与文件改动摘要（已改路径、验证结果 `verifySucceeded`/`verifyLastFailed`、关键工具结论）；4) 审批依据与拒绝记录（防止压缩后模型重复请求已被拒工具）；5) 附件来源清单（仅元信息，严禁把图片 base64 喂给文本摘要）；6) 未完成任务（待办项、E10 后台任务 `taskId`、`workflowRunRef`）。 |
| FR-09 | **压缩前原文归档与受控恢复**：每次压缩在替换消息前，将压缩前的完整 `older` 窗口、切割元信息与 `preservedState` 经 `stripSecrets` + `redactSecrets` 脱敏后原子写入 `userData/compact-archives/<sessionId>.json`（不存附件原件字节；受单会话条数与全局字节上限约束，按最旧 FIFO 淘汰），生成 `archiveId`（`cmp_<hex>`）并写入摘要消息的 `compactArchiveId`。提供 `session:archive:list` / `get` / `restore` / `delete`；恢复支持 `branch_restore`（默认推荐：恢复到新分支会话，不破坏当前会话）与 `replace_if_idle`（仅当会话空闲且未产生不可逆分叉时原地恢复）。**硬红线**：查看或恢复归档绝不重新执行历史工具、绝不恢复旧计划或权限授权。 |
| FR-10 | **重启运行检查点与副作用核对分流**：主进程在安全 turn 边界及高风险工具执行前后原子落盘轻量运行检查点 `userData/run-checkpoints.json`（记录 `checkpointId`/`runId`/`sessionId`/`turn`/`bindingFingerprint`/`sideEffectLedger[]`/`pendingBackgroundTaskIds[]`/`compactArchiveIds[]`）；正常结束自动清理。应用重启后，遗留 `running` 转为 `interrupted`；若 `sideEffectLedger` 存在处于 `before_execute` 的写文件/终端/Git/远端工具条目，则转为 `uncertain_side_effect` 并将该条目记为 `unknown_on_crash`。用户打开该会话时明确提供两条路径：1) **重新对话**（`session:checkpoint:dismiss`，放弃旧检查点开启新对话）；2) **核对并恢复检查点**（`session:checkpoint:reconcile` → 确认 → `session:checkpoint:resume`）。处于 `uncertain_side_effect` 时，未完成只读核对（核对 `git status`/`diff` 指纹、目标文件哈希、E10 后台任务状态）并获用户确认前，**严禁直接恢复或发送下一步**；恢复时仅注入核对后的进度摘要继续未完成步骤，绝不自动重放不确定工具或复用旧审批授权。 |
| FR-11 | **白名单 IPC、独立事件通道与设置项**：扩展 `settings.js`（新增运行中压缩与归档配额设置项并 clamp）；在 `main.js` 注册 `session:*` 白名单 IPC 并校验窗口/会话归属；新增独立 `session:event` 通道推送 `compact-queued`/`runtime-compacted`/`archive-created`/`checkpoint-updated`/`checkpoint-interrupted`；在 `preload.js` 暴露冻结命名空间 `window.codex.sessions`（保留 `compactSession`/`exportSession` 兼容别名）。导入导出文件读写严格通过主进程原生 `dialog.showOpenDialog` / `showSaveDialog`，不接受 renderer 任意绝对路径。 |
| FR-12 | **独立渲染层 UI 与安全渲染**：新增独立模块 `src/renderer/e12-session-tools-ui.js`，纯 `textContent` 安全渲染（零未转义 `innerHTML`），提供导出菜单（MD/JSON/含附件包）、两步导入预览与冲突处置弹窗、会话/消息分支入口、独立全文检索面板与高亮定位、运行中压缩按钮与压缩归档抽屉、重启检查点“重新对话 vs 核对并恢复”提示条。 |

## 4. 数据模型、持久化与 IPC 契约

### 4.1 会话导出/导入包 Schema v2

```json
{
  "version": 2,
  "format": "codex-qq-session",
  "exportedAt": "2026-12-18T08:00:00.000Z",
  "attachmentMode": "metadata_only",
  "attachmentPolicy": "附件仅导出元信息（metadata）...",
  "contentFingerprint": "sha256_hex",
  "session": {
    "id": "sess_1",
    "title": "会话标题",
    "kind": "task",
    "peer": "codex",
    "identityType": "ai",
    "assistantId": "assistant_codex",
    "modelProfileId": null,
    "agentMode": "agent",
    "pinned": false,
    "createdAt": 1765780000000,
    "updatedAt": 1765780050000,
    "lineage": {
      "kind": "branch",
      "parentSessionId": "sess_0",
      "parentMessageId": "msg_12",
      "branchedAt": 1765780000000
    },
    "messages": []
  },
  "attachmentBundle": {
    "bundleVersion": 1,
    "items": [
      {
        "attachmentId": "att_0123456789abcdef0123456789abcdef",
        "refVersion": 1,
        "mediaKind": "text",
        "format": null,
        "name": "notes.md",
        "mimeType": "text/markdown",
        "source": "user_upload",
        "rawByteLength": 1024,
        "sha256": "hex64",
        "provenance": null,
        "image": null,
        "dataBase64": "..."
      }
    ],
    "omitted": [
      {
        "attachmentId": "att_...",
        "name": "expired.txt",
        "reason": "expired"
      }
    ]
  }
}
```

- `attachmentMode: 'metadata_only'` 时省略 `attachmentBundle`；`attachmentMode: 'embedded_bundle'` 时仅在用户显式确认后包含 `attachmentBundle`。
- 兼容读取 `version: 1` 旧导出文件（自动补齐 `attachmentMode: 'metadata_only'`、`lineage: null` 并重算 `contentFingerprint`）。

### 4.2 压缩归档存储（`userData/compact-archives/<sessionId>.json`）

```json
{
  "schemaVersion": 1,
  "sessionId": "sess_1",
  "updatedAt": 1765780100000,
  "archives": [
    {
      "archiveId": "cmp_0123456789abcdef0123456789abcdef",
      "sessionId": "sess_1",
      "runId": "run_uuid",
      "mode": "runtime_auto",
      "createdAt": 1765780100000,
      "summaryMessageId": "msg_summary_1",
      "compactedCount": 14,
      "approxTokensBefore": 31200,
      "approxTokensAfter": 4200,
      "preservedState": {
        "plan": { "planId": "plan_1", "title": "实施计划", "status": "approved", "steps": [] },
        "constraints": ["agentMode=agent", "executionPolicy=strict-isolated"],
        "toolOutcomes": [{ "tool": "search_replace", "path": "src/a.js", "ok": true, "summary": "..." }],
        "approvals": [{ "tool": "run_terminal", "decision": "rejected", "reason": "..." }],
        "attachments": [],
        "openTasks": [{ "taskId": "bg_...", "status": "running" }]
      },
      "messages": []
    }
  ]
}
```

- 写入前全量经 `stripSecrets` + `redactSecrets`；严禁存储附件原始字节或 `base64`。
- 采用临时文件 + 原子替换写入；单会话默认保留 ≤ 30 条、全局归档总字节默认 ≤ 20 MiB（按最旧记录淘汰并保留淘汰计数提示）。

### 4.3 运行检查点存储（`userData/run-checkpoints.json`）

```json
{
  "schemaVersion": 1,
  "updatedAt": 1765780200000,
  "checkpoints": [
    {
      "checkpointId": "chk_0123456789abcdef0123456789abcdef",
      "runId": "run_uuid",
      "sessionId": "sess_1",
      "projectId": "proj_1",
      "projectKey": "sha256_canonical_root",
      "canonicalProjectRoot": "<redacted_or_bound_root>",
      "agentMode": "agent",
      "assistantId": "assistant_codex",
      "modelProfileId": "prof_1",
      "bindingFingerprint": "sha256_binding",
      "turn": 4,
      "status": "uncertain_side_effect",
      "lastUserMessageId": "msg_u_1",
      "compactArchiveIds": ["cmp_..."],
      "pendingBackgroundTaskIds": ["bg_..."],
      "sideEffectLedger": [
        {
          "callId": "call_1",
          "tool": "run_terminal",
          "risk": "exec",
          "targetSummary": "npm test",
          "phase": "unknown_on_crash",
          "recordedAt": 1765780195000
        }
      ],
      "reconcileReport": null,
      "updatedAt": 1765780200000
    }
  ]
}
```

- 检查点状态机：`running` → `completed`（自动清理） | `interrupted`（重启无不确定副作用） | `uncertain_side_effect`（重启发现 `before_execute` 高风险工具） → `reconciled`（只读核对完成） → `resumed` / `dismissed`。

### 4.4 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增并经 clamp/sanitize 校验（保留既有 `autoCompact`/`compactKeepMessages`/`compactMaxMessages`/`compactMaxApproxTokens` 零破坏）：

```text
runtimeAutoCompact: false,               // 默认关；开启后允许运行中 turn 边界自动压缩
runtimeCompactThresholdRatio: 0.78,      // clamp 0.5..0.95
runtimeCompactKeepGroups: 4,             // clamp 2..20，保留最近完整原子 turn 组数
compactArchiveMaxPerSession: 30,         // clamp 5..200
compactArchiveMaxBytes: 20971520         // clamp 1048576..104857600 (1 MiB..100 MiB)
```

### 4.5 白名单 IPC 与独立事件通道（`src/main.js` & `src/preload.js`）

保留既有 `session:compact` 与 `session:export` 兼容别名，新增冻结命名空间 `window.codex.sessions`：

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `session:export` | `{ session, format: 'md' \| 'json' \| 'bundle', includeAttachmentsConfirm?: boolean, attachmentSessionBindingId? }` | `bundle` 必须 `includeAttachmentsConfirm === true` 并校验附件会话绑定；走主进程原生保存对话框，不接受 renderer 路径 |
| `session:importPreview` | `{ existingSessionsMeta?: [{ id, title, contentFingerprint, active }] }` | 主进程弹出原生打开对话框（限 `.json`、≤ 24 MiB），解析校验并签发短期 `previewId`（5 分钟 TTL、绑定 `senderId`）；返回 `{ ok, previewId, version, attachmentMode, sessionSummary, conflicts, attachmentsSummary, warnings }` |
| `session:importCommit` | `{ previewId, conflictStrategy: 'copy_new_id' \| 'skip' \| 'replace', importAttachments?: boolean }` | 校验 `previewId` 归属/未过期/未消费；消费后生成安全归一化会话与新 `namespaceRef`（若含附件）；返回 `{ ok, action, session, namespaceRef?, importedAttachments?, degradedAttachments? }` |
| `session:branch` | `{ session, mode: 'duplicate' \| 'branch', branchAtMessageId?, title?, attachmentSessionBindingId? }` | 校验消息存在性与归属；返回 `{ ok, session, namespaceRef?, clonedAttachments?, degradedAttachments? }` |
| `session:search` | `{ sessions, query, filters?: { sessionId?, projectId?, role?, sourceTypes?, from?, to? }, includeArchives?: boolean, limit? }` | 合并活跃会话与主进程归档原文执行有界检索；返回 `{ ok, total, truncated, hits: [{ sessionId, sessionTitle, messageId, source, archiveId?, originalMessageId?, partType, role, snippet, matchRanges, timestamp }] }` |
| `session:requestRuntimeCompact` | `{ sessionId, runId }` | 校验活跃前台 lease 归属；在 lease 上置位 `compactRequested` 并推送 `compact-queued`；返回 `{ ok, queued: true }` 或 `COMPACT_BOUNDARY_BUSY` |
| `session:archive:list` | `{ sessionId }` | 返回该会话归档元数据列表（不含完整原消息体，按时间倒序） |
| `session:archive:get` | `{ sessionId, archiveId }` | 只读返回归档详情、完整脱敏原始消息与 `preservedState` |
| `session:archive:restore` | `{ sessionId, archiveId, mode: 'branch_restore' \| 'replace_if_idle', currentSession }` | `replace_if_idle` 必须校验会话空闲且未产生新分叉；返回恢复后的新分支或替换消息数组，绝不执行任何历史工具 |
| `session:archive:delete` | `{ sessionId, archiveId }` | 删除指定归档记录并更新容量索引 |
| `session:checkpoint:list` | `{ sessionId? }` | 返回中断/待核对检查点列表 |
| `session:checkpoint:reconcile` | `{ checkpointId, projectBindingId? }` | 对 `uncertain_side_effect` 或 `interrupted` 检查点执行**纯只读核对**（`git status`/`diff` 摘要、目标文件存在性/哈希、E10 后台任务状态、绑定一致性），更新为 `reconciled` 并返回 `reconcileReport` |
| `session:checkpoint:dismiss` | `{ checkpointId }` | 标记放弃检查点，允许用户直接开启新一轮普通对话 |
| `session:checkpoint:resume` | `{ checkpointId, confirmedReconcile?: boolean }` | 若曾为 `uncertain_side_effect`，必须已 `reconciled` 且 `confirmedReconcile === true` 且项目绑定未漂移；返回供新运行注入的只读进度恢复上下文（不自动重放副作用工具、不继承旧授权） |

- **独立事件通道 `session:event`**：推送 `compact-queued`、`runtime-compacted`、`archive-created`、`checkpoint-updated`、`checkpoint-interrupted`。
- **错误码白名单**：`SESSION_IMPORT_INVALID`、`SESSION_IMPORT_LIMIT`、`SESSION_IMPORT_CONFLICT`、`SESSION_IMPORT_PREVIEW_EXPIRED`、`SESSION_BUNDLE_CORRUPT`、`SESSION_BRANCH_INVALID`、`SESSION_SEARCH_INVALID`、`COMPACT_BOUNDARY_BUSY`、`COMPACT_ARCHIVE_NOT_FOUND`、`COMPACT_ARCHIVE_RESTORE_DENIED`、`CHECKPOINT_NOT_FOUND`、`CHECKPOINT_RECONCILE_REQUIRED`、`CHECKPOINT_BINDING_CHANGED`。

## 5. 渲染进程 UI 与交互边界

新增独立模块 `src/renderer/e12-session-tools-ui.js`（避免继续膨胀 `app.js`）：

1. **导出与两步导入弹窗**：会话头部“导出”扩展为下拉/菜单（Markdown / JSON 仅元信息 / JSON 含附件包-需确认）；侧栏新增“导入会话”按钮，打开两步预览弹窗展示会话元信息、冲突检测、策略单选（新建副本/跳过/覆盖）及附件状态清单（有效/缺失/损坏）。
2. **会话复制与消息分支**：侧栏会话右键菜单新增“复制会话”；每条消息气泡操作条新增“从此处分支”按钮；分支会话在标题副标显示可点击的来源谱系徽章（`分支自：<父会话>`）。
3. **独立正文全文检索面板**：左侧栏搜索框明确标注“筛选标题 / 项目”；旁设“全文搜索”入口打开独立检索面板（支持关键词、会话/项目/角色/来源类型/含压缩归档筛选）；点击命中项切换会话、滚动并短时高亮目标消息，或自动打开归档抽屉定位归档原文。
4. **运行中压缩与归档抽屉**：长运行期间允许点击“在安全边界压缩”（显示“已排队，将在本轮工具完成后压缩”），不再一刀切禁用；每条压缩摘要气泡显示“查看压缩前原文（N 条）”与“恢复到新分支”入口，侧抽屉以只读模式展示归档原文与结构化 `preservedState`（标明“只读历史，不会重新执行工具”）。
5. **重启检查点分流提示条**：进入含未处理检查点的会话时，顶部显示分流横幅，清晰区分“重新对话（忽略中断点）”与“核对并恢复检查点”；遇到 `uncertain_side_effect` 时先展示只读核对报告（文件变化、Git 状态、后台任务状态），勾选确认后方可启用恢复按钮。
6. **安全渲染**：所有导入文本、搜索片段、归档原文与核对结果均使用 `textContent` 渲染（高亮片段通过拆分文本节点 + `<mark>` 元素构造），严禁 `innerHTML` 拼接未转义数据。

## 6. 验收标准与分层证据

1. **导出/导入往返与安全负测**：
   - 验证 `v1`、`v2 (metadata_only)`、`v2 (embedded_bundle)` 导出→导入往返一致；
   - 验证坏 JSON、超限文件、原型污染键、篡改 `sha256` 附件、缺失附件、冲突策略（copy/skip/replace 及活跃会话拒绝覆盖）；
   - 负测断言：导入含 `proposed` 计划、审批记录、`sk-...` 密钥、本机路径、脚本标签和 `demo-contact` 的文件后，零执行、计划降级 `expired`、零密钥/路径泄漏、零权限恢复。
2. **会话复制与消息分支测试**：
   - 验证全量复制与任意消息点截断分支、不可变 `lineage`、分支不继承旧计划审批或活跃任务、独立克隆附件命名空间且删除分支不破坏原会话附件。
3. **正文与归档全文检索测试**：
   - 验证匹配正文、计划、轨迹摘要、附件名称与压缩前归档原文；验证与标题筛选语义分离、组合过滤、结果上限截断及精确 `locator` 返回。
4. **一致性边界运行中压缩与归档恢复测试**：
   - 在多轮工具调用运行中触发自动与手动运行中压缩，断言压缩仅发生在 turn 边界，且 OpenAI Chat / Responses / Anthropic 三协议请求体中 `tool_call` 与 `tool_result` 严格配对无孤立项；
   - 断言 `preservedState` 保留计划、约束、审批/拒绝记录、附件清单与未完成任务；验证压缩受 E11 预算与取消控制；
   - 验证归档原子落盘、容量/条数淘汰、只读查看、`branch_restore` 与 `replace_if_idle` 恢复，且恢复绝不触发历史工具重放或权限恢复。
5. **重启续会话与不确定副作用核对测试**：
   - 模拟正常中断（`interrupted`）与高风险工具执行中崩溃（`uncertain_side_effect`），验证重启后未核对前 `checkpoint:resume` 被 `CHECKPOINT_RECONCILE_REQUIRED` 阻断；
   - 验证只读核对正确识别 `git status`/目标文件变化/E10 后台任务状态；验证“重新对话（dismiss）”与“核对后恢复（resume）”双路径互不干扰且不重放旧工具。
6. **隔离 Electron 端到端冒烟证据**：
   - 在隔离 `userData` 下启动真实 Electron，完整走通“导出含附件包 → 导入预览与冲突处理 → 消息点分支 → 全文搜索跳转与归档定位 → 运行中压缩与查看/恢复归档 → 模拟重启副作用核对与分流”闭环。
