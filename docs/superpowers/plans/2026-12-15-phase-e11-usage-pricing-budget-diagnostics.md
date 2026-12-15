# Phase E11：用量、缓存计价、预算与诊断实施计划（Plan）

- 日期：2026-12-15。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E11 总阶段保持未完成）。
- 设计依据：[E11 Spec](../specs/2026-12-15-phase-e11-usage-pricing-budget-diagnostics-design.md)。所有归因字段、计价四态、运行预算状态机、脱敏证据导出、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E11](2026-10-15-phase-e-product-readiness.md#e11用量缓存计价预算与诊断)（缺口 G19）；前置 E2（统一消息与任务契约）、E4（模型能力与物理 attempt 用量）与 E10（通用后台任务与 `usageRef`）；为 E12 运行中压缩、E14 子 Agent 续跑、E18 定时调度与 E23 有界自动修复提供统一成本与预算底座。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`（含工作区既有 E6–E10 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或外部真实计费端点调用授权。

## 1. 固定范围与实施原则

1. **零破坏既有计量兼容**：保留 `usage.jsonl` v1/v2 读取兼容与现有 `usage:summary` / `usage:clear` 契约，增量演进为 `schemaVersion: 3`，不丢失历史记录。
2. **零新增运行时 npm 依赖**：价格规则引擎、运行预算状态机、缓存/重试诊断与 JSON/Markdown 证据导出全部基于 Node 标准库与既有 `redactSecrets` / `stripSecrets` 实现。
3. **诚实计价与防重红线**：真实用量与估算/不完整/未知四态严格分离，跨币种绝不混算；基于 `attemptId` 持久幂等去重，回退、重试与重启恢复绝不重复计量。
4. **预算硬停止且禁止无限自动重试**：预算检查放在主进程权威路径（`model-operation-budget` / `run-budget`），超限即阻断派发；仅允许用户显式一次性追加额度，不自动放宽全局预算。
5. **诊断证据严格脱敏**：故障证据导出采用白名单字段投影 + 秘密与路径脱敏，绝不将 prompt 原文、消息正文、附件原件、工具输出原文或任何凭据写入导出包。
6. **业务边界清晰**：本阶段仅计量模型/工具运行成本，不混入 E21 `KV Insight` 的数据库业务读写成本。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与既有 usage/model/E10 测试基线（`tests/usage*.test.js`、`tests/e4-*.test.js`、`tests/e6-*.test.js`、`tests/e10-*.test.js`），确认 [usage.js](../../../src/ai/usage.js)、[usage-store.js](../../../src/ai/usage-store.js)、[model-usage.js](../../../src/ai/model-usage.js)、[model-operation-budget.js](../../../src/ai/model-operation-budget.js) 与 [background-task-manager.js](../../../src/ai/background-task-manager.js) 当前签名无意外偏移。
- 复核 [main.js](../../../src/main.js) 中 `persistUsageEvent`、`boundModelChat`、`usage:summary`、`usage:clear` 以及 [agent.js](../../../src/ai/agent.js)、[subagent-runtime.js](../../../src/ai/subagent-runtime.js)、[workflow-manager.js](../../../src/ai/workflow-manager.js) 中的调用与事件上报点。

### 2.2 任务依赖图

```text
T1 版本化价格引擎与细粒度缓存/多模态四态计价（usage-pricing.js + usage.js）
 ├─ T2 用量账本 v3 全维度归因与防重聚合（usage-store.js + model-usage.js）
 └─ T3 运行级预算控制器与硬暂停/显式追加状态机（run-budget.js + model-operation-budget.js）
     └─ T4 主链路接入（agent.js / subagent-runtime.js / workflow-manager.js / background-task-manager.js / web-search.js）
         └─ T5 脱敏诊断与故障证据导出器（usage-diagnostics.js）
             └─ T6 设置项、白名单 IPC、独立 budget:event 通道与 Preload 暴露（settings.js / main.js / preload.js）
                 └─ T7 渲染层用量/预算/诊断 UI（e11-usage-budget-ui.js）与端到端/隔离 Electron 验收归档
```

各任务遵循 `RED → 最小实现 → GREEN`；按模块边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 实现 `usage-pricing.js` 并扩展 `usage.js`，支持版本化价格规则、缓存/多模态/按次工具拆解与四态 `costStatus` | 前置核对 |
| T2 | 升级 `usage-store.js`（schema v3 兼容 v1/v2、高效 `attemptId` 去重）与 `model-usage.js`（全维度归因与重试链） | T1 |
| T3 | 实现 `run-budget.js` 并与 `model-operation-budget.js` 协同，覆盖 5 维硬预算、`paused_budget`/`stopped_budget` 与一次性显式追加 | T1 |
| T4 | 将归因上下文与 `RunBudgetTracker` 接入 `agent.js`、`subagent-runtime.js`、`workflow-manager.js`、`background-task-manager.js` 与 `web-search.js` | T2、T3 |
| T5 | 实现 `usage-diagnostics.js`，提供缓存命中/节省解释、重试开销分析与严格脱敏的 JSON/Markdown 故障证据导出 | T2、T3 |
| T6 | 更新 `settings.js`、`main.js`、`preload.js`，注册 `usage:*` / `budget:*` 白名单 IPC 与独立 `budget:event` 通道 | T4、T5 |
| T7 | 新增 `e11-usage-budget-ui.js` 并接入前端，完成全链路离线与隔离 Electron 冒烟验收及验证记录归档 | T6 |

## 3. 分任务实施

### T1：版本化价格引擎与细粒度缓存/多模态四态计价

**计划新增**：`src/ai/usage-pricing.js`；`tests/e11-usage-pricing.test.js`。

**修改已有**：[usage.js](../../../src/ai/usage.js)（接入 `usage-pricing.js`，补齐 `regularInputTokens`、`costStatus`、`costBreakdown`、`missingCostDimensions`、多币种分栏与多维度 `aggregate`）。

- **RED**：
  - 含 `cachedInputTokens` 与 `cacheCreationInputTokens` 的记录未正确拆分 `regularInputTokens` 或发生重复计费；
  - 含 `imageCount > 0` 但无图像计数/单价时仍标为 `exact` 而非 `incomplete`；
  - 未匹配价格规则或 `source === 'unavailable'` 时返回 `0` 费用而非 `cost: null, costStatus: 'unknown'`；
  - 价格规则优先级（`modelProfileId` > `providerId + modelPrefix` > `legacy`）或 `version`/`currency` 校验被绕过；
  - 多币种记录在 `aggregate` 中被静默相加。
- **最小实现**：
  - 在 `usage-pricing.js` 实现版本化规则归一化（兼容旧数组）、作用域匹配与细分计价（普通输入、缓存读取、缓存创建、输出、图像、音频、按次工具），输出 `{ cost, costStatus, costBreakdown, missingCostDimensions, pricingVersion, pricingRuleId, currency }`；
  - 在 `usage.js` 扩展 `aggregate` 支持 `project`/`task`/`subagent`/`workflow`/`provider` 分组、`byCurrency` 分栏、`cacheStats` 与 `retryStats`。
- **GREEN**：`tests/e11-usage-pricing.test.js` 与既有 `tests/usage*.test.js` 全绿。

### T2：用量账本 v3 全维度归因与防重复计量

**计划新增**：`tests/e11-usage-attribution.test.js`。

**修改已有**：[usage-store.js](../../../src/ai/usage-store.js)（支持 `schemaVersion: 3` 归因字段与重试/回退链字段，保留 v1/v2 兼容与按文件维度的 `attemptId` 索引加速去重）、[model-usage.js](../../../src/ai/model-usage.js)（注入归因上下文 `projectId`/`projectKey`/`taskId`/`subagentId`/`workflowRunRef`、重试关系与版本化计价结果）。

- **RED**：
  - v1/v2 历史 `usage.jsonl` 记录在升级后读取失败或丢失字段；
  - 同一 `attemptId` 在失败重试、回退或进程重启后再次上报导致重复写入或重复聚合；
  - `retryOfAttemptId`/`attemptIndex`/`fallbackFrom` 丢失，无法区分首次请求与重试开销；
  - 损坏 JSON 行导致整份账本读取崩溃而非跳过并计数 `skipped`。
- **最小实现**：
  - 在 `usage-store.js` 实现 `schemaVersion: 3` 归一化与校验，维护按路径的 `attemptId` Set 缓存（首次加载从磁盘水合，`clearRecords`/`pruneRecords` 同步更新）；
  - 在 `model-usage.js` 扩展 `buildModelUsageEvent` 接收可选 `attribution` 与 `attemptRelation`，生成完整 v3 事件结构。
- **GREEN**：`tests/e11-usage-attribution.test.js` 与既有 `tests/e4-*.test.js`、`tests/e6-*.test.js` 用量测试全绿。

### T3：运行级预算控制器与硬暂停/显式追加状态机

**计划新增**：`src/ai/run-budget.js`；`tests/e11-run-budget.test.js`。

**修改已有**：[model-operation-budget.js](../../../src/ai/model-operation-budget.js)（允许挂载可选 `runBudget` 钩子，在 `checkModelOperationBudget` 阶段执行运行级预算 preflight，并在 `onDispatch` 同步并发计数）。

- **RED**：
  - 运行达到 `maxTokens`、`maxCost`、`maxDurationMs`、`maxCalls` 或 `maxConcurrency` 后仍放行下一次模型调用；
  - 超限后系统自动重试绕过预算，或未抛出 `BUDGET_EXCEEDED`；
  - `onExceeded: 'pause'` 下未进入 `paused_budget` 挂起等待，或非 `paused_budget` 状态允许调用 `grantExtension`；
  - 跨会话/跨窗口调用 `grantExtension` 未被 `BUDGET_OWNERSHIP_MISMATCH` 拒绝，或追加额度污染全局默认设置；
  - `maxCost` 启用但调用费用为 `unknown` 时，未按 `strictCostWhenUnknown` 正确熔断或标记 `costCoverageIncomplete: true`；
  - 子运行声明的子预算试图放宽父运行剩余预算。
- **最小实现**：
  - 实现 `createRunBudgetTracker(policy, ownerMeta)`：支持 5 维上限追踪、80% 单次预警、`preflightCheck()`、`recordAttempt(usageEvent)`、并发槽位 `acquireSlot()/releaseSlot()`、`pauseAndWait()`、`grantExtension(delta, actor)`、`stop(reason)` 与 `deriveChildBudget(subPolicy)`（取父子更严上限并同步回父账本）。
- **GREEN**：`tests/e11-run-budget.test.js` 全绿。

### T4：主链路与 E8/E10/子 Agent/工作流协同接入

**计划新增**：`tests/e11-budget-integration.test.js`。

**修改已有**：[agent.js](../../../src/ai/agent.js)、[subagent-runtime.js](../../../src/ai/subagent-runtime.js)、[workflow-manager.js](../../../src/ai/workflow-manager.js)、[background-task-manager.js](../../../src/ai/background-task-manager.js)、[web-search.js](../../../src/ai/web-search.js)。

- **RED**：
  - Agent 主循环遇 `BUDGET_EXCEEDED` 时继续执行下一轮或触发工具回退重试；
  - 子 Agent 并发调用突破父运行 `maxCalls`/`maxTokens`/`maxConcurrency` 或未归因到 `subagentId` 与父 `runId`；
  - 工作流节点或 E10 后台任务执行完毕后无法通过 `workflowRunRef` / `taskId`（`usageRef`）在用量账本中对账；
  - E8 `web_search` 的按次估算成本未以 `kind: 'web_search'` 写入用量账本并计入运行预算。
- **最小实现**：
  - 在主运行启动时创建 `RunBudgetTracker`，将归因上下文与 `runBudget` 透传给 `boundModelChat`、`agent.js`、`subagent-runtime.js` 与 `web-search.js`；
  - 在 `background-task-manager.js` 与 `workflow-manager.js` 绑定 `usageRef` / `workflowRunRef`，确保后台任务与工作流成本可按任务/工作流维度对账。
- **GREEN**：`tests/e11-budget-integration.test.js` 与关联回归测试全绿。

### T5：脱敏诊断与故障证据导出器

**计划新增**：`src/ai/usage-diagnostics.js`；`tests/e11-usage-diagnostics.test.js`。

- **RED**：
  - 缓存命中率或缓存节省金额计算错误（如把 `cacheCreation` 误算为缓存命中，或分母为 0 产生 `NaN`）；
  - 导出的 JSON 或 Markdown 故障证据包中出现 prompt 原文、消息内容、附件正文、`sk-...` / `Bearer ...` 密钥、Cookie 或未脱敏宿主机绝对路径；
  - 无法在诊断报告中区分正常调用开销与失败/重试/回退开销；
  - 导出记录数超限导致内存或输出无界膨胀。
- **最小实现**：
  - 实现 `buildUsageDiagnostics({ records, budgetSnapshots, pricingConfig })`：计算缓存命中率、缓存节省估算、维度 Top 成本、失败/重试开销占比与预算触发说明；
  - 实现 `exportDiagnosticEvidence({ format, diagnostics, records, projectRoots, userDataPath, maxRecords })`：严格白名单字段投影 + `redactSecrets` + `stripSecrets` + 路径脱敏，输出有界 JSON 或 Markdown 证据文本。
- **GREEN**：`tests/e11-usage-diagnostics.test.js`（含密钥/正文/路径泄漏负测）全绿。

### T6：设置项、主进程 IPC / 独立事件通道与 Preload 暴露

**修改已有**：[settings.js](../../../src/ai/settings.js)、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js)。

**计划新增**：`tests/e11-ipc-settings.test.js`。

- **RED**：
  - 新增 `runBudget*` / `usagePricingVersion` 设置项未夹紧或保存重载丢失；
  - `usage:summary` 在传入 `projectBindingId` 时未校验窗口归属；
  - `budget:event` 错误混入 `chat:event`；
  - `usage:exportEvidence` 允许 renderer 指定任意绝对写入路径而非走主进程保存对话框或返回受控文本；
  - `budget:grantExtension` 缺少归属与暂停态校验。
- **最小实现**：
  - 在 `settings.js` 新增并夹紧 `runBudget*` 与扩展 `sanitizePricing`（保留旧格式兼容，支持版本/币种/多模态单价）；
  - 在 `main.js` 注册 `usage:diagnostics`、`usage:exportEvidence`、`budget:getRunState`、`budget:grantExtension`、`budget:stopRun`，扩展 `usage:summary`，并通过独立 `budget:event` 推送预算状态变更；
  - 在 `preload.js` 暴露冻结的 `window.codex.usage`（保留既有 `usageSummary`/`usageClear` 兼容别名）与 `window.codex.budget`（含 `onEvent` 取消订阅）。
- **GREEN**：`tests/e11-ipc-settings.test.js` 全绿。

### T7：渲染进程用量/预算/诊断 UI 与端到端验收归档

**计划新增**：`src/renderer/e11-usage-budget-ui.js`；`tests/e11-e2e.test.js`；`scripts/e11-electron-usage-budget-smoke.cjs`。

**修改已有**：[index.html](../../../src/renderer/index.html)（预留用量诊断面板容器与会话预算暂停提示条）、[app.js](../../../src/renderer/app.js)（接入 `e11-usage-budget-ui.js`，升级 `usage-bar` 四态显示与 `/usage` 详情）、[styles.css](../../../src/renderer/styles.css)（四态徽章、缓存命中条、预算暂停/追加操作条与诊断表格样式）。

- **RED / 检查项**：
  - 估算/不完整/未知费用在 UI 上显示为无标识精确数字；
  - 预算暂停提示条在切换会话后仍可误操作其他会话的运行；
  - 渲染用量明细、模型名称或诊断字段时存在未转义 `innerHTML` 风险；
  - 隔离 Electron 冒烟未覆盖“触发预算暂停 → 追加额度继续 → 再次触顶停止 → 导出脱敏证据包”完整闭环。
- **最小实现**：
  - 实现 `e11-usage-budget-ui.js`：订阅 `window.codex.budget.onEvent`，纯 `textContent` 渲染多维度聚合表、缓存命中与成本解释卡片、价格版本/预算表单、预算暂停与一次性追加操作条及脱敏证据导出入口；
  - 补齐 `tests/e11-e2e.test.js` 与 `scripts/e11-electron-usage-budget-smoke.cjs`。
- **关联回归与归档**：
  - 运行 E11 全套专项与关联回归（`tests/usage*.test.js`、`tests/e2-*.test.js`、`tests/e4-*.test.js`、`tests/e6-*.test.js`、`tests/e8-*.test.js`、`tests/e10-*.test.js`）；
  - 输出 `docs/superpowers/plans/<date>-e11-implementation-verification.md`，如实记录通过项、证据路径与剩余边界。

## 4. 风险与回退边界

1. **费用未知导致预算误判风险**：若供应商不返回 usage 或用户未配置单价，绝不能将费用静默折算为 `0` 制造“预算充裕”假象。必须通过 `costStatus: 'unknown' | 'incomplete'` + `costCoverageIncomplete` 显式警示，并提供 `runBudgetStrictCostWhenUnknown` 严格模式供高敏场景启用。
2. **多币种混算失真风险**：不同供应商可能分别使用 `$`、`¥`、`€`。聚合与预算判定严禁跨币种直接相加或内置猜测汇率；预算 `maxCost` 仅对同币种记录生效，其他币种单独列出并标记。
3. **故障证据导出隐私泄漏风险**：成本诊断往往用于反馈排障，最容易在错误堆栈、请求体或路径中夹带敏感信息。必须坚持**白名单字段投影优先于黑名单过滤**，只导出结构化计数、错误码、价格版本与 `publicModelSource`，再叠加密钥与路径脱敏。
4. **`usage.jsonl` 高频去重性能退化风险**：现有 `appendRecord` 每次写入全盘 `readRecords` 查重，在 5000–50000 条记录下会显著拖慢高频工具/子 Agent 循环。T2 必须引入按文件路径缓存的 `attemptId` 内存索引（启动水合、`prune`/`clear` 同步刷新），保持重启持久去重的同时消除 O(N) 磁盘重读瓶颈。
5. **与后续阶段边界清晰**：本阶段不实现 E21 `KV Insight` 数据库读写成本、E12 运行中自动压缩、E14 子 Agent 续跑或 E18 定时账单推送；所有文案严格区分“模型/工具运行成本”与业务数据库成本。
