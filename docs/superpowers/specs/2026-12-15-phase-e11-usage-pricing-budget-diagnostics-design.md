# Phase E11：用量、缓存计价、预算与诊断设计规格（Spec）

- 日期：2026-12-15。
- 状态：E11 设计基准（纯文档设计阶段，尚未实施代码或运行 E11 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、自动追加预算或外发未脱敏遥测授权。
- 对应计划：[E11 实施计划](../plans/2026-12-15-phase-e11-usage-pricing-budget-diagnostics.md)。
- 上位规划：[Phase E 产品就绪规划 · E11](../plans/2026-10-15-phase-e-product-readiness.md#e11用量缓存计价预算与诊断)（覆盖缺口 G19）。
- 前置契约：[E2 统一消息与共用任务契约设计](2026-10-15-phase-e2-message-plan-trajectory-design.md)、[E4 模型能力与助手设计](2026-10-29-phase-e4-model-capabilities-assistants-design.md)、[E10 通用后台任务与重启恢复设计](2026-12-15-phase-e10-background-tasks-process-recovery-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`（含工作区既有 E6–E10 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E11 验证结果。

## 1. 目标与完成定义

在既有 `usage.js`、`usage-store.js`、`model-usage.js`、`model-operation-budget.js`、`model-diagnostics.js` 与 E10 统一任务控制面之上，补齐**用量归因、细粒度缓存与多模态计价、运行级硬预算与脱敏成本/故障诊断**（G19）：

1. **全维度归因与防重复计量**：将用量账本从会话/模型级扩展为全维度归因（`model` / `modelProfileId` / `providerId` / `assistantId` / `sessionId` / `projectId` / `projectKey` / `taskId` / `subagentId` / `workflowRunRef` / `kind`）；记录请求、重试与回退链路关系（`runId` / `clientRequestId` / `attemptId` / `parentAttemptId` / `retryOfAttemptId` / `attemptIndex` / `fallbackFrom`），坚持以 `attemptId` 为持久幂等主键，确保失败重试、回退或重启恢复绝不重复计量。
2. **细粒度缓存/多模态计价与版本化价格规则**：明确区分正常输入（`regularInputTokens`）、缓存读取（`cachedInputTokens`）、缓存创建（`cacheCreationInputTokens`）、输出（`outputTokens`）、图像/其他模态（`imageCount` / `imageInputTokens` / `audioDurationSec`）及按次工具调用（E8 `web_search`）；价格规则带版本、生效时间与币种，未知单价或未知计数必须如实标示 `costStatus`（`exact` / `estimated` / `incomplete` / `unknown`），绝不把估算/不完整费用冒充精确账单，也绝不跨币种静默混算。
3. **运行级硬预算与显式追加**：建立运行级预算控制器（`maxTokens`、`maxCost`、`maxDurationMs`、`maxCalls`、`maxConcurrency`），在每次模型/付费工具派发前（preflight）与每次完成回报后硬核对；超限时立即暂停或停止（`BUDGET_EXCEEDED`），仅允许用户在暂停态显式一次性追加额度，绝不静默继续或采用无限自动重试绕过预算。
4. **脱敏诊断、缓存命中与可导出故障证据**：提供缓存命中率、缓存节省估算、按维度成本拆解、失败/重试开销占比与预算触发解释；提供可导出的 JSON/Markdown 故障证据包，经 `redactSecrets` + `stripSecrets` + 本机路径脱敏，严格排除 prompt 原文、消息正文、附件原件、工具输出原文、凭据与环境变量。
5. **清晰产品边界**：本阶段计量与诊断的对象是**模型与工具运行成本**，绝不冒充 KV 数据库业务读写成本（后者由 E21 `KV Insight` 交付）。

E11 完成须同时具备：版本化计价引擎（`usage-pricing.js` + `usage.js`）、全维度归因账本 v3（`usage-store.js` + `model-usage.js`）、运行级预算控制器（`run-budget.js` + `model-operation-budget.js` 协同）、Agent/子 Agent/工作流/E10 后台任务/E8 搜索接入、脱敏诊断与证据导出（`usage-diagnostics.js`）、白名单 `usage:*` / `budget:*` IPC 与独立 `budget:event` 通道、独立渲染层 UI（`e11-usage-budget-ui.js`）及完整离线/隔离 Electron 验收证据。

### 1.1 明确边界（不前移后续阶段）

| 不在本阶段实现 | 归属阶段与原因 |
| --- | --- |
| KV 数据库业务读写统计、容量与计费分析 | E21（`KV Insight`）；E11 仅负责模型/工具运行成本 |
| 运行中自动上下文压缩与原文恢复索引 | E12；本阶段仅计量 `compact` 产生的用量并保留上下文比例提示 |
| 子 Agent 跨轮续跑与并行 worktree 调度 | E14；本阶段仅对既有子 Agent 调用进行父子预算共享与归因计量 |
| 周期性定时预算报告、账单推送或站点告警 | E18；本阶段仅提供按需查询与手动导出 |

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E11 差距 |
| --- | --- | --- |
| [usage.js](../../../src/ai/usage.js) | `normalizeModelUsage`、`normalizeImageUsage`、`resolvePricing`（profile > provider+prefix > legacy）、`computeCost`、`aggregate`（`day`/`model`/`kind`/`session`、`attemptId` 去重） | 缺少 `project`/`task`/`subagent`/`workflow`/`provider` 维度聚合；缺少 `regularInputTokens`、缓存命中率、缓存节省拆解；缺少多模态/工具单价与四态 `costStatus` |
| [usage-store.js](../../../src/ai/usage-store.js) | `usage.jsonl` 持久化（v1/v2 兼容）、`attemptId` 持久去重、`pruneRecords`、`clearRecords` | 缺少项目/任务/子 Agent/工作流归因字段、重试/回退链字段、价格版本快照与 `costBreakdown` |
| [model-usage.js](../../../src/ai/model-usage.js) | 按单次物理 attempt 构造 `usage` 事件与基础 `costEstimated` | 未携带归因上下文（项目/任务/子 Agent/工作流）、重试关系、价格版本 ID 与四态 `costStatus` |
| [model-operation-budget.js](../../../src/ai/model-operation-budget.js) | 单次请求上下文窗口与 wire 字节准入检查（`createModelOperationBudget`） | 缺少跨轮运行级预算（token/费用/时长/调用次数/并发）、硬暂停/停止状态机与显式追加机制 |
| [model-diagnostics.js](../../../src/ai/model-diagnostics.js) | 合成模型能力诊断（`text`/`streaming`/`usage`/`nativeTools`） | 无用量/缓存/成本解释与脱敏故障证据包导出 |
| [background-task-store.js](../../../src/ai/background-task-store.js)、[web-search.js](../../../src/ai/web-search.js) | E10 任务预留 `usageRef`；E8 搜索返回 `costEstimate` | 未接入统一用量账本与运行级预算扣减 |
| [settings.js](../../../src/ai/settings.js)、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js) | `usageEnabled`/`usageMaxRecords`/`usagePricing`/`usageCurrency`、`usage:summary`/`usage:clear` | 缺少版本化价格表、运行预算默认项、`usage:breakdown`/`usage:diagnostics`/`usage:exportEvidence`、`budget:*` IPC 与 `budget:event` 通道 |
| [app.js](../../../src/renderer/app.js)、[index.html](../../../src/renderer/index.html) | 顶栏 `usage-bar`、`/usage` 命令、设置页简陋定价文本框 | 缺少多维度用量分析、缓存命中与成本解释面板、预算暂停/追加交互弹窗与脱敏证据导出入口 |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | **全维度归因**：每条用量记录必须支持绑定 `model`、`modelProfileId`、`providerId`、`assistantId`、`sessionId`、`projectId`、`projectKey`、`taskId`（与 E10 `usageRef` 双向可查）、`subagentId`、`workflowRunRef` 与 `kind`（`main`/`compact`/`memory`/`subagent`/`repair`/`audit`/`mcp_sampling`/`model-diagnostic`/`web_search`/`background_parse`）。聚合查询支持按 `day`、`model`、`provider`、`kind`、`session`、`project`、`task`、`subagent`、`workflow` 分组与组合筛选。 |
| FR-02 | **请求/重试/回退关系与防重复计量**：每条记录携带 `runId`、`clientRequestId`、`attemptId`（唯一幂等键）、`parentAttemptId`、`retryOfAttemptId`、`attemptIndex`（从 1 起）、`fallbackFrom`（回退来源 `modelProfileId` 或原因）与 `status`（`completed`/`failed`/`cancelled`）。写入与聚合严格按 `attemptId` 去重；重启恢复或 UI 重放历史事件不得重复累加；诊断视图可单独剥离“重试与失败开销”。 |
| FR-03 | **细粒度模态与缓存计数**：统一拆分并保留 `regularInputTokens`（`= inputTokens - cachedInputTokens - cacheCreationInputTokens`，仅当各项已知且不越界时计算，否则为 `null`）、`cachedInputTokens`、`cacheCreationInputTokens`、`outputTokens`、`imageCount`/`imageInputTokens`/`imageEncodedBytes`、`audioDurationSec`（兼容 E7 预留）、`toolCallCount`（如 E8 `web_search` 按次计量）。绝不把 `base64` 字符数当精确 token 账单。 |
| FR-04 | **版本化价格规则与多币种隔离**：价格规则表包含 `pricingVersion`（单调版本或时间戳指纹）与规则项 `{ ruleId, version, effectiveFrom, currency, providerId?, modelProfileId?, modelPrefix?, inputPerM, cachedInputPerM?, cacheCreationInputPerM?, outputPerM, imagePerUnit?, imageInputPerM?, audioPerMin?, webSearchPerQuery? }`。匹配优先级保持 `modelProfileId` > `providerId + modelPrefix`（最长前缀优先）> `legacy` 无作用域前缀。每条持久化记录固化命中时的 `pricingVersion`、`pricingRuleId` 与 `currency`；不同币种严格分币种汇总，严禁隐式汇率换算或直接相加。 |
| FR-05 | **诚实费用四态口径（`costStatus`）**：计费结果必须返回 `costStatus` 与 `costBreakdown`：`exact`（供应商实报所需全部计数且规则覆盖全部产生维度）；`estimated`（存在估算计数或无专属缓存折扣时按普通输入估算或按用户配置单价估算）；`incomplete`（如含图像/音频等多模态输入但缺少对应计数或单价，仅合计已知部分并标注缺失维度 `missingCostDimensions[]`）；`unknown`（未匹配价格规则或主计数不可用，`cost: null`）。UI 必须以不同视觉标识区分真实精确值、估算值、不完整值与未知值。 |
| FR-06 | **运行级硬预算策略**：支持为单次运行（前台聊天、修复、审计、工作流、后台任务）配置 5 维硬上限：`maxTokens`（累计 `input + output`，含估算值保护）、`maxCost`（限定与预算同币种的累计费用）、`maxDurationMs`（运行墙钟时长）、`maxCalls`（模型与付费工具物理调用次数）、`maxConcurrency`（最大并行模型/子任务数，与 E10 配额取更严值）。配置 `0` 或 `null` 表示该维度不设限；任意维度设为正数即生效。 |
| FR-07 | **预算硬暂停/停止与显式一次性追加**：在每次物理调用派发前（preflight）及每次完成回报后执行预算评估：1) 达到或超过任意启用上限时，立即阻断后续派发，绝不继续执行或触发自动重试；2) 根据 `onExceeded` 策略进入 `paused_budget`（挂起等待用户决策）或 `stopped_budget`（直接终态停止，错误码 `BUDGET_EXCEEDED`）；3) 仅处于 `paused_budget` 时允许用户通过 `budget:grantExtension` 显式追加有限额度（绑定 `runId`/`sessionId`/`ownerId` 与单次增量，如 `+50k tokens` / `+$0.50` / `+5 calls` / `+5min`），追加不修改全局默认设置并记录审计事件；若用户拒绝或超时未响应（默认 5 分钟），转入 `stopped_budget`。 |
| FR-08 | **费用未知时的预算兜底语义**：当运行配置了 `maxCost` 但某次调用的 `costStatus` 为 `unknown` 或 `incomplete` 时：若 `runBudgetStrictCostWhenUnknown === true`，立即以 `BUDGET_COST_UNKNOWN` 触发暂停/停止；默认 `false` 时，不伪造费用为 `0` 宣称“未超支”，而是标记 `costCoverageIncomplete: true` 并在 UI 警示“部分调用费用未知，当前仅由 token/次数/时长预算兜底”。 |
| FR-09 | **跨子 Agent/工作流/E10 后台任务协同**：父运行向子 Agent（`subagent-runtime.js`）或工作流节点派发时，传递共享的 `RunBudgetTracker` 引用（子任务可声明更严子预算，绝不放宽父预算），实时汇总子任务消耗；E10 后台任务记录 `usageRef = runId || taskId`，在后台任务详情与用量面板双向关联对账。 |
| FR-10 | **缓存命中与成本解释诊断**：提供 `usage:diagnostics` 结构化分析：1) 缓存命中率（`cached / totalInput`）、缓存创建占比与相对全额普通输入的缓存节省估算（标注 `exact`/`estimated`）；2) 按模型/供应商/来源/项目/任务的成本与 token 占比；3) 失败与重试/回退消耗的 token 与费用统计；4) 最近一次预算触发原因、各维度利用率与瓶颈解释。 |
| FR-11 | **脱敏故障证据导出**：提供 `usage:exportEvidence`（支持 `json` / `markdown` 格式，限定 `from`/`to`/`sessionId`/`projectKey`/`runId`），导出脱敏诊断包，仅包含白名单元数据：应用/协议版本、脱敏后的 `publicModelSource`、用量与成本拆解记录、重试/错误码轨迹、价格规则版本快照与预算触发快照。**脱敏红线**：所有导出字段经白名单投影 + `redactSecrets` + `stripSecrets` + 本机绝对路径替换（`<project>`/`<userData>`），严禁包含 prompt、消息文本、附件原件、工具输出原文、API Key、OAuth Token、Cookie 或环境变量。 |
| FR-12 | **白名单 IPC、独立事件通道与独立 UI**：扩展 `window.codex.usage` 与新增 `window.codex.budget`（均 `Object.freeze`），新增独立 `budget:event` 推送通道（不混入 `chat:event`）；渲染层新增独立模块 `src/renderer/e11-usage-budget-ui.js`，纯 `textContent` 安全渲染，更新顶栏 `usage-bar` 精确/估算/不完整提示、新增用量与成本诊断视图及预算暂停/追加交互卡片。 |

## 4. 数据模型、持久化与 IPC 契约

### 4.1 用量记录 Schema v3（向下兼容 v1/v2 `usage.jsonl`）

保留现有 `userData/usage.jsonl` 路径与 v1/v2 读取兼容，新增 `schemaVersion: 3` 字段：

```json
{
  "schemaVersion": 3,
  "ts": 1765780000000,
  "session": "sess_1",
  "projectId": "proj_1",
  "projectKey": "sha256_of_canonical_root",
  "taskId": "bg_proc_...",
  "subagentId": "sa_1_ab12",
  "workflowRunRef": "wf_run_...",
  "kind": "main",
  "model": "claude-sonnet-4-5",
  "providerId": "prov_anthropic",
  "modelProfileId": "prof_sonnet",
  "assistantId": "assistant_codex",
  "protocol": "anthropic-messages",
  "runId": "run_uuid",
  "clientRequestId": "req_uuid",
  "attemptId": "att_uuid",
  "parentAttemptId": null,
  "retryOfAttemptId": null,
  "attemptIndex": 1,
  "fallbackFrom": null,
  "status": "completed",
  "finishReason": "stop",
  "durationMs": 2340,
  "source": "actual",
  "in": 12000,
  "regularInputTokens": 2000,
  "cached": 8000,
  "cacheCreationInputTokens": 2000,
  "out": 1500,
  "imageCount": 1,
  "imageInputTokens": 1200,
  "imageUsageSource": "actual",
  "audioDurationSec": null,
  "toolCallCount": 0,
  "est": false,
  "cur": "$",
  "cost": 0.0369,
  "costStatus": "exact",
  "costEstimated": false,
  "missingCostDimensions": [],
  "costBreakdown": {
    "regularInput": 0.006,
    "cacheRead": 0.0024,
    "cacheCreation": 0.0075,
    "output": 0.0225,
    "image": 0,
    "tool": 0
  },
  "pricingVersion": "v2026.12.15-1",
  "pricingRuleId": "rule_sonnet_anthropic",
  "modelSource": { "...": "publicModelSource projection" }
}
```

- **幂等与去重铁律**：主进程为唯一写入者；`appendRecord` 写入前按 `attemptId` 查重（内存 LRU 索引 + 首次读盘构建，避免每次追加全盘重读同时保证重启后仍按磁盘记录去重）；`aggregate` 再次按 `attemptId` 幂等去重。
- **损坏行保护**：单行 JSON 损坏或 schema 校验失败时跳过并累加 `skipped`，绝不中断聊天、压缩或统计查询。

### 4.2 版本化价格规则结构

```json
{
  "pricingVersion": "v2026.12.15-1",
  "rules": [
    {
      "ruleId": "rule_sonnet_anthropic",
      "version": 1,
      "effectiveFrom": "2026-12-01T00:00:00Z",
      "currency": "$",
      "providerId": "prov_anthropic",
      "modelProfileId": "prof_sonnet",
      "modelPrefix": "claude-sonnet",
      "inputPerM": 3.0,
      "cachedInputPerM": 0.3,
      "cacheCreationInputPerM": 3.75,
      "outputPerM": 15.0,
      "imagePerUnit": null,
      "imageInputPerM": null,
      "audioPerMin": null,
      "webSearchPerQuery": null
    }
  ]
}
```

- 兼容旧版 `usagePricing` 数组（无 `ruleId`/`version`/`currency` 时自动补齐 `currency: settings.usageCurrency`、`version: 1`、`ruleId: 'legacy_<idx>'`），不破坏已有用户配置。

### 4.3 运行级预算策略与状态机（`src/ai/run-budget.js`）

```text
BudgetPolicy:
  enabled: boolean
  maxTokens: number | null          // clamp 1000..100000000, null/0=不限
  maxCost: number | null            // clamp 0.0001..10000, null/0=不限
  currency: string                  // 与 maxCost 绑定，默认 settings.usageCurrency
  maxDurationMs: number | null      // clamp 5000..86400000, null/0=不限
  maxCalls: number | null           // clamp 1..500, null/0=不限
  maxConcurrency: number | null     // clamp 1..8, null/0=不限
  onExceeded: 'pause' | 'stop'      // 默认 'pause'（非交互后台任务默认 'stop'）
  strictCostWhenUnknown: boolean    // 默认 false

BudgetState:
  'active' -> 'paused_budget' -> ('active' via explicit grantExtension | 'stopped_budget')
  'active' -> 'stopped_budget'
  'active' -> 'completed'
```

- **单次追加约束**：`grantExtension({ runId, sessionId, addTokens?, addCost?, addDurationMs?, addCalls? })` 必须校验 `ownerId`/`sessionId`/`runId` 完全匹配且当前状态为 `paused_budget`；每次追加须为有限正数且受单次上限保护（防止误输入 `Infinity`）；追加后恢复等待中的执行器继续下一步，并写入预算审计日志（`extensions[]`）。

### 4.4 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增并经 clamp/sanitize 校验（保留既有 `usageEnabled`/`usageMaxRecords`/`usagePricing`/`usageCurrency` 零破坏）：

```text
usagePricingVersion: 'v1',            // 非空短字符串，<=64 字符
runBudgetEnabled: false,              // 默认关闭或按用户配置开启，避免静默打断旧测试
runBudgetMaxTokens: 0,                // 0=不限，否则 clamp 1000..100000000
runBudgetMaxCost: 0,                  // 0=不限，否则 clamp 0.0001..10000
runBudgetMaxDurationMs: 0,            // 0=不限，否则 clamp 5000..86400000
runBudgetMaxCalls: 0,                 // 0=不限，否则 clamp 1..500
runBudgetMaxConcurrency: 0,           // 0=不限，否则 clamp 1..8
runBudgetOnExceeded: 'pause',         // 'pause' | 'stop'
runBudgetStrictCostWhenUnknown: false // 费用未知时是否严格触发 maxCost 熔断
```

### 4.5 白名单 IPC 与独立事件通道（`src/main.js` & `src/preload.js`）

保留既有 `usage:summary` 与 `usage:clear` 签名兼容，新增冻结命名空间 `window.codex.usage` 与 `window.codex.budget`：

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `usage:summary` | `{ from?, to?, groupBy?, projectBindingId?, sessionId?, kind?, providerId?, modelProfileId?, taskId?, workflowRunRef? }` | 兼容旧调用；若传 `projectBindingId` 校验窗口绑定；返回 `{ ok, totals, groups, availability, byCurrency, cacheStats, retryStats, skipped, currency, mixedCurrencies }` |
| `usage:diagnostics` | `{ from?, to?, projectBindingId?, sessionId?, runId?, taskId? }` | 校验归属；返回缓存命中率/节省解释、维度 Top 成本、失败/重试开销、预算触发记录与健康提示 |
| `usage:exportEvidence` | `{ format: 'json' \| 'markdown', from?, to?, projectBindingId?, sessionId?, runId?, saveToFile?: boolean }` | 仅投影脱敏白名单字段并经 `redactSecrets` + 路径脱敏；返回 `{ ok, filename, content, redactedCount, savedPath? }`（若 `saveToFile` 走 Electron 原生保存对话框，不接受 renderer 任意写路径） |
| `usage:clear` | `{}` | 沿用现有语义清空 `usage.jsonl` 并重置内存去重索引 |
| `budget:getRunState` | `{ runId?, sessionId?, projectBindingId? }` | 校验归属；返回当前活跃或最近一次运行的预算进度、状态、已用各维度与追加历史 |
| `budget:grantExtension` | `{ runId, sessionId, addTokens?, addCost?, addDurationMs?, addCalls? }` | 校验 `senderId`/`sessionId`/`runId` 与 `paused_budget` 状态；返回 `{ ok, state }` 或 `BUDGET_EXTENSION_DENIED` / `BUDGET_OWNERSHIP_MISMATCH` |
| `budget:stopRun` | `{ runId, sessionId }` | 校验归属；将 `paused_budget` 转为 `stopped_budget` 并中止对应运行 |

- **独立事件通道 `budget:event`**：事件类型 `budget-updated`、`budget-warning`（达到 80% 阈值，每维度仅提示一次）、`budget-paused`、`budget-extended`、`budget-stopped`。绝不混入 `chat:event`。
- **错误码白名单**：`BUDGET_EXCEEDED`、`BUDGET_COST_UNKNOWN`、`BUDGET_INVALID_POLICY`、`BUDGET_EXTENSION_DENIED`、`BUDGET_RUN_NOT_PAUSED`、`BUDGET_OWNERSHIP_MISMATCH`、`USAGE_PRICING_INVALID`、`USAGE_EXPORT_FAILED`、`USAGE_EXPORT_DENIED`。

## 5. 渲染进程 UI 与交互边界

新增独立模块 `src/renderer/e11-usage-budget-ui.js`（避免继续膨胀 `app.js`）：

1. **顶栏 `usage-bar` 与会话明细增强**：保留紧凑格式，同时明确区分精确（无前缀）、估算（`≈`）、不完整（`部分`）与未知费用（`费用未知`）；点击展开当前会话按来源、缓存命中率与多模态明细。
2. **用量与成本诊断面板**（集成于设置页用量区或工程中心“用量与诊断”标签）：
   - 支持按时间范围（今日/本周/本月/全部）与维度（模型/供应商/项目/任务/子 Agent/工作流/来源）切换聚合；
   - 展示缓存命中率、缓存节省解释、失败/重试消耗占比与多币种分栏提示；
   - 提供“导出脱敏故障证据（JSON / Markdown）”按钮，明确标注“不包含对话原文、附件原件与密钥”。
3. **版本化价格表与运行预算设置**：升级设置页定价配置，支持配置缓存读取/创建单价、图像单价、搜索单价、币种与版本号；新增运行级预算 5 维上限与超限行为（暂停等待追加 / 直接停止）配置。
4. **预算暂停与显式追加交互条**：收到 `budget:event` 的 `budget-paused` 后，在当前会话顶部显示清晰提示条（标明触发维度、已用/上限与费用覆盖状态），提供“一次性追加额度并继续”与“停止运行”两个显式操作按钮；切换会话或窗口不串操作目标。
5. **安全渲染**：全部数据展示均使用 `textContent`，严禁 `innerHTML` 拼接未转义数据。

## 6. 验收标准与分层证据

1. **计价与四态口径单元测试**：
   - 验证普通输入、缓存读取、缓存创建、输出、图像与 `web_search` 按次计费精确对账；
   - 验证版本化价格规则作用域优先级（`modelProfileId` > `providerId + modelPrefix` > `legacy`）；
   - 验证 `exact` / `estimated` / `incomplete` / `unknown` 四态判定及多币种隔离（绝不混加）。
2. **全维度归因与防重复计量测试**：
   - 验证模型、会话、项目、任务（E10 `usageRef`）、子 Agent、工作流与供应商归因聚合；
   - 模拟失败重试、回退与重启恢复，验证同一 `attemptId` 绝不重复计量，重试开销可独立统计；
   - 验证旧版 v1/v2 `usage.jsonl` 向下兼容与损坏行安全跳过。
3. **运行级预算硬熔断与追加测试**：
   - 分别触发 `maxTokens`、`maxCost`、`maxDurationMs`、`maxCalls`、`maxConcurrency` 上限，证明在派发前/回报后真实停止，无额外模型请求外发，无无限自动重试；
   - 验证 `paused_budget` 下用户显式 `budget:grantExtension` 可精确恢复并在新上限处再次熔断；跨会话/跨窗口追加被 `BUDGET_OWNERSHIP_MISMATCH` 拒绝；
   - 验证子 Agent 与工作流共享父级预算池，不突破父预算上限；验证费用未知时的严格/兜底双语义。
4. **脱敏诊断与故障证据导出负测**：
   - 注入含 API Key（`sk-...`）、Bearer Token、Prompt 敏感正文、附件内容与宿主机绝对路径的测试数据，导出 JSON 与 Markdown 证据包，断言**零秘密、零正文、零附件原件、零未脱敏绝对路径泄漏**；
   - 验证缓存命中率、缓存节省估算与失败重试占比数值与账本一致。
5. **隔离 Electron UI 端到端证据**：
   - 在隔离 `userData` 下启动真实 Electron，运行触发预算暂停的模拟任务，验证 UI 显示暂停条、追加额度继续、最终停止、用量诊断按维度对账与导出脱敏证据包闭环。
