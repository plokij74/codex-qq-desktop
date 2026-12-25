# Phase E14：子 Agent 多轮通信、续跑与并行实现实施计划（Plan）

- 日期：2026-12-25。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E14 总阶段保持未完成）。
- 设计依据：[E14 Spec](../specs/2026-12-25-phase-e14-subagent-multiturn-resume-parallel-implement-design.md)。所有子 Agent 持久化记录、能力下放交集规则、最小必要上下文包、多 worktree 并行调度与合并计划、恢复配置漂移核对、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E14](2026-10-15-phase-e-product-readiness.md#e14子-agent-多轮通信续跑与并行实现)（缺口 G24）；前置 E10（通用后台任务与重启恢复）、E11（父子预算与成本归因）、E12（会话压缩/运行检查点）与 E13（File Checkpoint、Dirty Base 与细粒度 worktree 应用）；为 E23 有界自动修复闭环与复杂多任务工程协作提供可续跑、可并行且安全可控的子 Agent 编排底座。
- 静态基线：`1178fdbad3e3d163fca176af8375c87f7bf868fb`（含工作区既有 E1–E13 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或外部真实仓库推送授权。

## 1. 固定范围与实施原则

1. **零新增运行时 npm 依赖**：子 Agent 持久化存储、能力下放交集校验、有界并发调度队列、跨 worktree 路径/Hunk 冲突矩阵与恢复指纹核对全部基于 Node 标准库与仓库既有 E10/E11/E13 模块实现。
2. **绝不并行直写主目录、绝不自动合入未确认改动**：多个 `implement` 子 Agent 必须各自运行在独立 detached worktree 中；所有主工作区落盘均复用 E13 `applySelection` + `FileCheckpoint` + 三方冲突裁决，每次合并前复核实时指纹。
3. **权限单调递减与零凭据泄漏**：子 Agent 有效能力严格为 `requested ∩ parentEffective ∩ kindHardCeiling ∩ currentPolicy`；父子上下文仅通过显式 `contextPacket` 传递必要片段、路径与脱敏附件引用，绝不拷贝父全量历史或任何密钥/凭据。
4. **恢复不放大权限、不自动重放副作用**：重启后原活跃子 Agent 标为 `interrupted_needs_resume`（`interrupted_no_replay`）；恢复前强制核对模型、权限、项目与 worktree 配置指纹，发生漂移或外部状态不确定时阻断自动续跑并要求人工确认。
5. **保持既有 C4 工具兼容**：保留 `spawn_explore`、`spawn_explores`、`spawn_implement` 既有调用语义与返回结构兼容，在此之上叠加多轮通信、续跑与并行批次能力。
6. **清晰阶段边界**：本阶段不实现 E15 语义检索、不实现 E16 MCP OAuth 补齐、不实现 E17 Skills 编辑器、不实现 E18 定时调度或 E19 跨仓库 PR 自动推送。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与既有测试基线（`tests/subagent*.test.js`、`tests/worktree*.test.js`、`tests/e10-*.test.js`、`tests/e11-*.test.js`、`tests/e13-*.test.js`），确认 [subagent-runtime.js](../../../src/ai/subagent-runtime.js)、[explore.js](../../../src/ai/providers/explore.js)、[implement.js](../../../src/ai/providers/implement.js)、[agent.js](../../../src/ai/agent.js)、[background-task-manager.js](../../../src/ai/background-task-manager.js)、[worktree.js](../../../src/ai/worktree.js) 与 [worktree-state.js](../../../src/ai/worktree-state.js) 当前签名无偏移。
- 复核 [main.js](../../../src/main.js) 中项目绑定守卫（`projectBindingId`）、`tasks:*` / `worktree:*` 注册点与 [preload.js](../../../src/preload.js) 冻结命名空间模式。

### 2.2 任务依赖图

```text
T1 持久化子 Agent 存储、状态机、设置项与最小必要上下文/能力下放守卫
   (subagent-store.js / subagent-capability-grant.js / settings.js / worktree-state.js)
 ├─ T2 多轮通信、续跑协调器、跨轮预算延续、并发队列与配置漂移预检
 │   (subagent-coordinator.js / subagent-runtime.js / agent.js)
 └─ T3 并行 Implement 冲突矩阵、候选比较、隔离验证与有序合并计划器
     (subagent-merge-planner.js / worktree.js)
       └─ T4 父 Agent 工具扩展与 E10 后台任务/重启恢复/未认领治理接入
           (providers/explore.js / providers/implement.js / background-task-manager.js)
             └─ T5 白名单 IPC（subagent:*）、独立 subagent:event 通道与 Preload
                 (subagent-ipc.js / main.js / preload.js)
                   └─ T6 独立前端 UI（e14-subagent-ui.js）与离线/隔离 Electron 验收归档
                       (e14-subagent-ui.js / index.html / app.js / styles.css)
```

各任务遵循 `RED → 最小实现 → GREEN`；按模块边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 新增 `subagent-store.js` 与 `subagent-capability-grant.js`，扩展 `settings.js`（5 项配置）与 `worktree-state.js` 协同 `PENDING_LIMIT`，实现稳定 ID、原子持久化、最小上下文投影与严格能力交集校验 | 前置核对 |
| T2 | 新增 `subagent-coordinator.js`，改造 `subagent-runtime.js` 与 `agent.js`，实现多轮续跑、暂停/取消级联、可配置深度/并发队列、跨轮 E11 预算延续与 `preflightResume` 配置漂移/外部状态核对 | T1 |
| T3 | 新增 `subagent-merge-planner.js`，基于 E13 `patch-hunk-engine.js` / `worktree.js` 实现多 `implement` 路径/Hunk 冲突矩阵、候选比较、隔离验证与按序合入指纹刷新 | T1 |
| T4 | 扩展 `explore.js` / `implement.js` 工具集（`spawn_implements`、`send_subagent_message`、`list_subagents`、`control_subagent`）并接入 E10 `background-task-manager.js`（`TASK_KINDS.SUBAGENT`、未认领与崩溃恢复） | T2、T3 |
| T5 | 新增 `subagent-ipc.js`，更新 `main.js` 与 `preload.js`，注册白名单 `subagent:*` IPC、独立 `subagent:event` 通道与冻结 `window.codex.subagents` | T4 |
| T6 | 新增 `e14-subagent-ui.js` 并接入前端，完成全链路离线与隔离 Electron 冒烟验收及验证记录归档 | T5 |

## 3. 分任务实施

### T1：持久化子 Agent 存储、能力下放守卫与配置项

**计划新增**：`src/ai/subagent-store.js`、`src/ai/subagent-capability-grant.js`；`tests/e14-subagent-store-grant.test.js`。

**修改已有**：[settings.js](../../../src/ai/settings.js)（新增并 clamp `implementMaxParallel`、`subagentMaxDepth`、`subagentMaxTotalConcurrent`、`subagentMaxQueueSize`、`subagentRetentionDays`）、[worktree-state.js](../../../src/ai/worktree-state.js)（将 `PENDING_LIMIT` 与 `implementMaxParallel` 协同，上限 `8`）。

- **RED**：
  - 子 Agent 持久化记录在异常写入或重启后损坏，或缺少本应用所有权 manifest 校验；
  - `contextPacket` 透传了敏感路径（`.env` / `*.pem`）、越界路径或超限文本片段，或混入凭据字段；
  - `capabilityGrant` 请求超出父级能力上限、为 `explore` 申请写工具、或为 `implement` 申请宿主机终端时未被截断/拒绝；
  - `subagentMaxDepth` 超出硬上限 `3` 或非法配置值未被 clamp。
- **最小实现**：
  - 在 `subagent-store.js` 实现按 `projectKey` 隔离的原子存储（`manifest.json` + `index.json` + `agents/<id>.json` + `batches/<batchId>.json`）、状态迁移校验、`claimState` 管理、崩溃重启归一化（`running`/`queued` → `interrupted_needs_resume`）与安全过期清理；
  - 在 `subagent-capability-grant.js` 实现 `buildContextPacket`（路径沙箱 + E3 敏感过滤 + 附件引用白名单 + 字节上限）与 `resolveCapabilityGrant`（严格四重交集 + 确定性 `effectiveHash`）；
  - 更新 `settings.js` 与 `worktree-state.js`。
- **GREEN**：`tests/e14-subagent-store-grant.test.js` 与既有 `tests/settings*.test.js`、`tests/worktree-state*.test.js` 全绿。

### T2：多轮通信、续跑协调器、并发队列与配置漂移预检

**计划新增**：`src/ai/subagent-coordinator.js`；`tests/e14-subagent-coordinator.test.js`。

**修改已有**：[subagent-runtime.js](../../../src/ai/subagent-runtime.js)（移除隔离 `implement` 单线程 `withImplementLock`，改为通过协调器执行多路独立 worktree 并行与有界队列，保留主目录写互斥）、[agent.js](../../../src/ai/agent.js)（`boundHostTools` 与 `runAgentLoop` 支持按 `capabilityGrant` 精细下放允许的工具/MCP/Skills 与配置化 `subagentMaxDepth`）。

- **RED**：
  - 向同一 `subagentId` 发送第 2 轮消息时新建了新 ID 或丢失首轮 `messages[]`；
  - 跨多轮续跑未累加子级 `RunBudget` 消耗，或预算超限后仍可通过 `sendMessage` / `resume` 绕过；
  - 并发启动超过 `implementMaxParallel` 或 `subagentMaxTotalConcurrent` 的子 Agent 时未进入 FIFO 队列，或队列满时未返回 `SUBAGENT_QUEUE_FULL`；
  - 递归深度达到 `subagentMaxDepth` 时工具表仍暴露 `spawn_*` 或执行层未返回 `SUBAGENT_DEPTH_EXCEEDED`；
  - 父运行取消时子孙 Agent 未收到级联取消信号，或未对运行中 `implement` 保留 `incomplete: true` worktree 现场；
  - 恢复前撤回父级 MCP/Skill、更换模型绑定或删除关联 worktree 时，`preflightResume` 未阻断并返回 `SUBAGENT_CONFIG_DRIFT` / `SUBAGENT_EXTERNAL_STATE_UNCERTAIN`。
- **最小实现**：
  - 在 `subagent-coordinator.js` 实现稳定并发池（按 `exploreMaxParallel`、`implementMaxParallel`、`subagentMaxTotalConcurrent`、`subagentMaxQueueSize` 联合调度）、`spawn` / `sendMessage` / `pause` / `cancel`（含父子级联）/ `resume`、`preflightResume` 配置与 worktree 外部状态核对、跨轮 `RunBudget` 恢复与累计归因；
  - 在 `subagent-runtime.js` 与 `agent.js` 接入 `capabilityGrant` 过滤、可配置深度上限与持久化消息续跑。
- **GREEN**：`tests/e14-subagent-coordinator.test.js` 与既有 `tests/subagent*.test.js`、`tests/agent*.test.js`、`tests/e11-*.test.js` 全绿。

### T3：并行 Implement 冲突矩阵、候选比较、隔离验证与有序合并

**计划新增**：`src/ai/subagent-merge-planner.js`；`tests/e14-subagent-merge-planner.test.js`。

**修改已有**：[worktree.js](../../../src/ai/worktree.js)（按需暴露批次元数据透传与复用 `inspectPatch` / `verifySelection` / `applySelection`，保持 E13 既有契约零破坏）。

- **RED**：
  - 同一批次 2–3 个并行 `implement` 修改无冲突文件、同文件不同 hunk 与重叠行区间时，冲突矩阵分类错误或漏报重叠冲突；
  - 合并第 1 个候选到主工作区后，未生成 E13 `FileCheckpoint`，或第 2 个候选的实时指纹与冲突状态未刷新导致盲目覆盖；
  - 触发候选隔离验证时触碰了主工作区文件或未经显式触发自动运行。
- **最小实现**：
  - 在 `subagent-merge-planner.js` 复用 E13 `patch-hunk-engine.js` 解析各候选 `result.patch`，实现 `inspectBatch`（候选指标汇总 + 路径/Hunk 冲突矩阵 + 建议合并顺序）、`verifyCandidate`（转发 E13 `verifySelection`）与 `applyBatchStep`（经 E13 `applySelection` 安全落盘并重算剩余候选冲突与实时指纹）。
- **GREEN**：`tests/e14-subagent-merge-planner.test.js` 与既有 `tests/e13-*.test.js` 全绿。

### T4：父 Agent 工具扩展与 E10 后台任务/恢复治理接入

**计划新增**：`tests/e14-subagent-tools-recovery.test.js`。

**修改已有**：[explore.js](../../../src/ai/providers/explore.js)、[implement.js](../../../src/ai/providers/implement.js)（保留旧工具兼容，新增 `spawn_implements`、`send_subagent_message`、`list_subagents`、`control_subagent` 与深度配置校验）、[background-task-manager.js](../../../src/ai/background-task-manager.js)（接入 `TASK_KINDS.SUBAGENT` 适配器，支持列表投影、未认领计数、`claim` / `cancel` / `recheck` 与重启后 `interrupted_no_replay` 恢复展示）。

- **RED**：
  - 父 Agent 无法通过工具向既有子 Agent 发送消息、列出未认领子 Agent 或启动并行 `implement` 批次；
  - 进程模拟重启后，E10 任务中心看不到 `TASK_KINDS.SUBAGENT` 的 `interrupted_no_replay` 项或 `unclaimed` 结果；
  - 重启加载时自动重放了未完成的子 Agent 工具调用。
- **最小实现**：
  - 扩展 `explore.js` 与 `implement.js` 工具声明和执行路由；
  - 在 `background-task-manager.js` 注册 `subagent` 适配器并打通 `claim` / `dismiss` / `cancel` / `recheck` 与事件同步。
- **GREEN**：`tests/e14-subagent-tools-recovery.test.js` 与既有 `tests/e10-*.test.js`、`tests/subagent*.test.js` 全绿。

### T5：白名单 IPC（`subagent:*`）、独立事件通道与 Preload

**计划新增**：`src/ai/subagent-ipc.js`；`tests/e14-subagent-ipc.test.js`。

**修改已有**：[main.js](../../../src/main.js)（初始化按项目隔离的 `SubagentStore` / `SubagentCoordinator`，注册 `subagent:*` 白名单处理器并广播独立 `subagent:event`）、[preload.js](../../../src/preload.js)（暴露冻结 `window.codex.subagents` 含 `onEvent` 取消订阅）。

- **RED**：
  - 跨项目 `projectBindingId` 越权访问或控制其他项目的子 Agent 未被拒绝；
  - renderer 传入伪造权限、非法状态动作或任意宿主机路径未被白名单拦截；
  - `subagent:event` 混入主会话 `chat:event` 污染聊天消息流，或取消订阅后仍泄露监听。
- **最小实现**：
  - 在 `subagent-ipc.js` 实现全部 `subagent:*` 处理器与错误码映射；
  - 在 `main.js` 接线并广播 `subagent:event`；在 `preload.js` 冻结导出 `window.codex.subagents`。
- **GREEN**：`tests/e14-subagent-ipc.test.js` 与既有 `tests/e10-*.test.js`、`tests/e13-ipc-settings.test.js` 全绿。

### T6：前端协作 UI（`e14-subagent-ui.js`）与隔离 Electron 验收归档

**计划新增**：`src/renderer/e14-subagent-ui.js`；`tests/e14-subagent-ui.test.js`；`docs/superpowers/plans/2026-12-25-e14-implementation-verification.md`（实际验证完成后落盘）。

**修改已有**：[index.html](../../../src/renderer/index.html)、[app.js](../../../src/renderer/app.js)（最小接线：头部“子 Agent”入口、`subagent:event` 订阅、跳转到 E13 细粒度/冲突确认弹窗）、[styles.css](../../../src/renderer/styles.css)。

- **RED**：
  - UI 使用未转义 `innerHTML` 渲染子 Agent 消息、文件路径或配置差异；
  - 未认领子 Agent 或配置漂移阻断态在 UI 中不可见，或允许绕过确认直接恢复/合入；
  - 隔离 Electron 冒烟未覆盖并行批次对比、多轮追问、按序 E13 合入与重启恢复核对。
- **最小实现**：
  - 在 `e14-subagent-ui.js` 以纯 DOM API / `textContent` 实现子 Agent 协作抽屉、多轮对话详情、配置漂移确认卡片与并行 `implement` 冲突矩阵/合并台；
  - 跑全量离线单测、集成测试与隔离 `userData` Electron 冒烟测试，并将真实命令、退出码与结果归档至验证文档，同步更新 [Phase E 产品就绪规划](2026-10-15-phase-e-product-readiness.md)。
- **GREEN**：所有新增 `tests/e14-*.test.js`、既有回归测试集与隔离 Electron 冒烟全部通过且证据落盘。

## 4. 风险与防回退红线

| 风险 | 缓解与硬性红线 |
| --- | --- |
| 多个并行 `implement` 竞争修改同一主工作区 | 强制所有 `implement` 在各自独立 detached worktree 运行；任何合并均经主目录项目锁 + E13 `applySelection` 顺序落盘并刷新其余候选指纹 |
| 递归深度或子 Agent 并发失控导致成本爆炸 | `subagentMaxDepth` 默认 `1`（硬上限 `3`）、总活跃并发槽与 FIFO 队列均设硬上限；子级跨轮共享父子 `RunBudget`，超限即暂停/停止 |
| 能力下放或续跑导致权限提权 / 凭据泄露 | `resolveCapabilityGrant` 严格取四重交集且受角色硬上限约束；恢复前强制校验 `configFingerprint`，权限收缩时绝不放宽；`contextPacket` 过滤 E3 敏感文件与凭据 |
| 崩溃重启后自动重放产生重复副作用 | 接入 E10 `interrupted_no_replay` 语义，重启后一律转 `interrupted_needs_resume`，须用户显式核对后才允许恢复 |
| 既有 C4 子 Agent 与 E10/E11/E13 契约回归 | 保持 `spawn_explore` / `spawn_explores` / `spawn_implement` 兼容；每阶段运行 `tests/subagent*.test.js`、`tests/e10-*.test.js`、`tests/e11-*.test.js`、`tests/e13-*.test.js` 回归 |

## 5. 完成判定

仅当以下条件全部满足并形成可核查证据时，方可宣称 E14 实施完成：

1. T1–T6 全部交付模块、IPC 与前端 UI 落地且零新增运行时 npm 依赖。
2. `tests/e14-*.test.js` 覆盖多轮通信续跑、最小上下文与能力下放交集、多 `implement` 并行 worktree 冲突矩阵与有序 E13 合入、跨轮预算归因、崩溃重启 `interrupted_no_replay`、未认领治理及配置漂移/外部状态不确定阻断，全部通过。
3. 既有 `tests/subagent*.test.js`、`tests/e10-*.test.js`、`tests/e11-*.test.js`、`tests/e12-*.test.js`、`tests/e13-*.test.js` 与 `tests/worktree*.test.js` 回归零破坏。
4. 隔离 Electron 冒烟通过，真实验证记录已落盘并同步更新 [Phase E 产品就绪规划](2026-10-15-phase-e-product-readiness.md)。
5. **与后续阶段边界清晰**：E14 不提前引入 E15 语义检索、E16 MCP OAuth 补齐、E17 Skills 编辑市场、E18 定时调度或 E19 跨仓库自动 PR，且绝不自动应用未确认隔离补丁。
