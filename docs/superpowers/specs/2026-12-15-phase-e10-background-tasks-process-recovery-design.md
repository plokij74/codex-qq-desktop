# Phase E10：通用后台任务、进程管理与重启恢复设计规格（Spec）

- 日期：2026-12-15。
- 状态：E10 设计基准（纯文档设计阶段，尚未实施代码或运行 E10 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、自动重放历史命令或高权限宿主执行授权。
- 对应计划：[E10 实施计划](../plans/2026-12-15-phase-e10-background-tasks-process-recovery.md)。
- 上位规划：[Phase E 产品就绪规划 · E10](../plans/2026-10-15-phase-e-product-readiness.md#e10通用后台任务进程管理与重启恢复)（覆盖缺口 G17、G18）。
- 前置契约：[E2 统一消息与共用任务契约设计](2026-10-15-phase-e2-message-plan-trajectory-design.md)、[E3 权限与 OS 隔离设计](2026-10-16-phase-e3-permissions-os-isolation-secrets-design.md)、[E9 PTY 交互终端设计](2026-12-14-phase-e9-pty-terminal-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E10 验证结果。

## 1. 目标与完成定义

在既有 E2 共用任务契约（[task-contract.js](../../../src/ai/task-contract.js)）、验证作业（[verification-manager.js](../../../src/ai/verification-manager.js)）、MCP Tasks（[mcp-task-manager.js](../../../src/ai/mcp-task-manager.js)）、CI Watch（[ci-watch-manager.js](../../../src/ai/ci-watch-manager.js)）与 E9 PTY 交互终端（[pty-manager.js](../../../src/ai/pty-manager.js)）之上，补齐**通用后台任务、进程管理与重启恢复**（G17、G18）：

1. **统一后台任务控制面，不重写已有可用后端**：建立主进程 `BackgroundTaskManager`（统一任务注册表、状态聚合、配额、事件信封与认领控制面），通过轻量适配器纳管已有 `VerificationManager`、`McpTaskManager`、`CiWatchManager` 与 `PtyManager`（只读状态投影/关闭协同），**绝不**推倒重写已有可用后端或破坏既有 `engineering:*` / `mcp:*` / `pty:*` 契约。
2. **补齐通用后台执行能力（G17）**：新增可明确后台化的**普通长进程任务**（`background_process`，复用 E3 隔离/宿主确认与 Job Object 进程树回收）与受控**后台抓取/解析作业**（`background_fetch` / `background_parse`，封装 E7/E8 已有安全边界）。前台聊天结束、停止当前回复或切换页面/会话，**不等于**已后台化的任务自动完成、静默取消或消失。
3. **持久化安全元信息、有界结果与 CI 跟踪状态（G18）**：
   - 将 `CiWatchManager` 的跟踪历史、应用内未读状态（`unread`）、`repoKey`、`prNumber`、`headSha`、`deadlineAt` 与有界运行摘要落盘到加密存储（`electron-safeStorage`），不再仅存于内存。
   - 为通用后台任务落盘脱敏后的安全元信息、有界日志尾与有界结果，严格禁止未脱敏凭据或明文回退落盘。
4. **重启核对与安全恢复（禁止盲目重放副作用）**：
   - 重启时先校验任务身份、项目规范路径（`projectKey` / `canonicalProjectRoot`）、配置指纹与资源身份。
   - **严格分离三类恢复语义**：① 历史/未认领结果恢复可见；② 只读监控/远端查询类任务（未过期 CI Watch、MCP Tasks）在身份校验通过后支持安全恢复监控或显式恢复确认；③ 具有本地执行或外部写入副作用的任务（`background_process`、`verification`、`background_parse` 等）重启时一律标记 `interrupted`（`recoveryState: 'interrupted_no_replay'`），**绝不**自动重新执行命令、提交或外发。
5. **可验证取消与异常处置**：
   - 本地进程取消必须经进程树终止与 OS 存活复核后才转入 `cancelled`；未证实终止时返回 `TASK_CANCEL_UNVERIFIED` / `cancel_failed`，绝不假装已取消。
   - 远端任务（MCP/网络抓取）在断网或无响应时，明确标记 `remoteState: 'uncertain'`，绝不用本地状态冒充远端已取消，仅允许显式“复核远端状态”或“本地放弃追踪（abandon）”。
   - 明确处置应用退出（`before-quit`）、系统休眠/唤醒（`powerMonitor`）、并发/磁盘资源不足与孤儿任务。

E10 完成须同时具备：统一 `BackgroundTaskManager` 与适配器、`BackgroundProcessRunner`（真实 Windows 进程 + Job Object 取消验证）、`BackgroundTaskStore` 与 `CiWatchStore` 加密持久化、`powerMonitor` 与 `before-quit` 协同、白名单 `tasks:*` IPC 与独立 `tasks:event` 通道、工程中心统一后台任务面板与未读/认领 UI、真实进程与跨重启/断网/并发/隔离 Electron 验收测试。

### 1.1 明确边界（不前移后续阶段）

| 不在本阶段实现 | 归属阶段与原因 |
| --- | --- |
| 模型/工具成本计价、预算硬熔断与成本诊断报告 | E11；本阶段仅在任务元信息中预留 `usageRef` / `budgetMeta` 结构 |
| 通用 cron 定时调度、周期触发与站点持续健康监测 | E18；本阶段不引入自动周期重跑调度器 |
| 系统托盘常驻、多窗口同步与桌面通知中心 | E24；本阶段仅持久化应用内未读状态并保留既有 `ciWatchSystemNotifications` 开关 |
| 子 Agent 跨轮续跑与并行 worktree 实现调度 | E14；本阶段仅保留单前台聊天租约与显式后台化任务 |

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E10 差距 |
| --- | --- | --- |
| [task-contract.js](../../../src/ai/task-contract.js) | `TASK_KINDS`（含 `BACKGROUND_JOB`、`VERIFICATION`、`PTY_SESSION`）、`TASK_STATES`、`CANCEL_REASONS`、`TaskHandle`、`createTaskEventEnvelope` | 缺少取消中/取消未验证、中断恢复态、远端不确定态与进度/认领字段的扩展约定 |
| [verification-manager.js](../../../src/ai/verification-manager.js) | `electron-safeStorage` 加密持久化、`interrupted` 启动标记、`MAX_GLOBAL_RUNNING=4`、`MAX_OUTPUT_BYTES=64 KiB`、工作区指纹 | 仅服务验证 Profile，未接入统一后台任务控制面、结果认领与统一未读态 |
| [mcp-task-manager.js](../../../src/ai/mcp-task-manager.js) | 持久化 `mcp-tasks.json`、`needsRecovery`、`localDisposition`（`claimed`/`abandoned`/`orphaned`）、配置指纹校验 | 仅限 MCP 面板独立管理，未汇总到统一后台任务视图，远端取消不确定态未统一呈现 |
| [ci-watch-manager.js](../../../src/ai/ci-watch-manager.js) | `suspend()` / `resume()`、host cooldown、稳定窗口、rerun barrier、`unread` 标志 | `records` / `expectations` / `hostCooldowns` 全在内存中，重启后历史、未读与未过期监控全部丢失 |
| [terminal.js](../../../src/ai/terminal.js)、[pty-manager.js](../../../src/ai/pty-manager.js) | 一次性命令 `runTerminal`、`terminateProcessTree`、E3 隔离/宿主 grant、E9 持续交互 PTY | 缺少非交互普通长进程的独立后台作业运行器、持久化记录、进度流、独立取消验证与结果认领 |
| [main.js](../../../src/main.js#L1340-L1386)、[preload.js](../../../src/preload.js) | `restoreAtStartup`、`restoreMcpTasksAtStartup`、`powerMonitor`（仅连 `ciWatches`）、`before-quit` 清理框架 | 无统一 `BackgroundTaskManager` 初始化与恢复编排、无 `tasks:*` IPC 与 `tasks:event` 通道、`powerMonitor` 未统一广播到后台任务 |
| [index.html](../../../src/renderer/index.html)、[app.js](../../../src/renderer/app.js) | 工程中心（`data-view="scheduled"`）已承载验证/CI/PR 面板 | 缺少统一后台任务列表（含普通后台进程、验证、MCP、CI、抓取/解析）、日志查看、验证取消、认领结果与未读角标 |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | **统一任务控制面与适配器**：建立 `BackgroundTaskManager`，为所有纳管任务分配全局唯一 `taskId`（复用或映射底层 `jobRef` / `watchRef` / `taskRef` / `ptyId`），统一暴露 `kind`、`state`、`progress`、`projectId`/`projectKey`、`sessionId`、`ownerId`、`createdAt`、`startedAt`、`finishedAt`、`unread`、`claimState`、`recoveryState`、`remoteState` 与 `capabilities`（`canCancel` / `canClaim` / `canAbandon` / `canResumeWatch` / `canRerunManually`）。 |
| FR-02 | **通用后台进程任务（G17）**：允许用户或经确认的工程入口启动独立后台进程任务（`background_process`），复用 E3 执行策略（`strict-isolated` / `workspace-write` / 经显式确认的 `host-unconfined`）、`verifyPathSandbox`、`buildSanitizedEnv` 与 Job Object / `terminateProcessTree` 进程树管理；支持显式超时（默认 10 分钟，可配 5s..60min）、有界流式日志（主进程 64 KiB 环形缓冲）与脱敏结果摘要；前台聊天结束或切换会话不影响其继续运行。 |
| FR-03 | **受控后台抓取/解析作业封装**：支持将耗时较长的网页读取（E8 `web_fetch` / 站点检查）与复杂文档/OCR 解析（E7 解析任务）以 `background_fetch` / `background_parse` 登记到统一任务控制面，共享并发配额、AbortSignal 取消、进度上报与有界结果认领；绝不绕过 E7/E8 原有安全边界（SSRF、大小限制、worker 隔离）。 |
| FR-04 | **可验证取消与防伪造**：取消本地进程任务时，先进入 `cancelling`，向进程树发送终止信号并执行 OS 级存活复核（最宽 5s 轮询验证进程及子进程退出）；仅在确认进程退出后转入 `cancelled` 并设置 `cancelVerified: true`。若超时仍存活或终止失败，转入 `failed`（`errorCode: 'TASK_CANCEL_UNVERIFIED'`、`cancelVerified: false`）并保留告警，绝不报告“已取消”。 |
| FR-05 | **远端不确定状态诚实呈现**：取消或查询远端任务（MCP Tasks、网络抓取）遇断网、超时或远端拒绝时，保留 `remoteState: 'uncertain'`、`cancelVerified: false` 与结构化原因码，绝不用本地状态冒充远端已取消；提供显式“复核远端状态（recheck）”与“本地放弃追踪（abandon，明确标注不代表远端已停止）”两种操作。 |
| FR-06 | **并发与资源配额**：实施分层并发上限与资源保护：普通后台进程单项目默认最多 `2` 个、全局最多 `4` 个；后台抓取/解析全局最多 `4` 个；总持久化历史条数上限 `300` 条（按完成时间淘汰最旧已读/已认领记录，绝不淘汰活跃或未认领任务）；单任务持久化日志/结果各上限 `64 KiB`。超限时 fail closed 返回 `TASK_QUOTA_EXCEEDED` / `TASK_RESOURCE_EXHAUSTED`。 |
| FR-07 | **CI Watch 持久化与未读状态（G18）**：新增 `CiWatchStore`（`electron-safeStorage` 加密原子写），持久化 CI Watch 历史记录（上限 50 条）、应用内 `unread` 状态、`repo` 元信息（`repoKey`/`host`/`nameWithOwner`/`repoRoot`）、`prNumber`、`headSha`、`headRefName`、`deadlineAt`、`seenAttempts` 与最近运行摘要。`ack` 标记已读即时落盘，重启后未读状态与历史完整保留。 |
| FR-08 | **通用后台任务安全持久化**：新增 `BackgroundTaskStore`（`electron-safeStorage` 加密原子写，带 `STORE_VERSION` 与损坏备份 `.corrupted-${ts}`），持久化所有通用后台任务的安全元信息、脱敏日志尾与有界结果。`safeStorage` 不可用时显式切换为内存模式并向 UI 广播 `storageMode: 'memory-only'` 警示，严禁静默明文落盘。 |
| FR-09 | **重启核对与安全恢复（禁止盲目重放）**：应用启动时执行 `restoreAtStartup()`：1) 校验每个持久化任务的项目规范路径（`canonicalProjectPath`）与配置指纹；2) 所有上次处于 `starting`/`running`/`cancelling` 的本地进程或解析任务，一律转为 `interrupted`（`recoveryState: 'interrupted_no_replay'`），绝不自动重新执行；3) 未过期的只读 CI Watch 在校验 `projectKey` 与 `repoKey` 一致后标记为 `recoveryState: 'resumable_watch'`（支持配置项控制是否自动恢复只读轮询，默认需校验一致且仅执行只读查询，绝不重放 rerun）；已过期的直接标记 `expired`；4) MCP Tasks 复用 `mcp-task-manager.js` 的 `needsRecovery` 与指纹核对；5) 项目已移除或路径失配的任务标记 `orphaned` 并禁止认领到其他项目。 |
| FR-10 | **结果认领（Claim）与跨会话/跨项目隔离**：任务完成后进入 `claimState: 'unclaimed'`（若有结果输出）。调用 `tasks:claim` 必须严格校验 `projectKey`、`sessionId`（若绑定）与 `ownerId` 一致，且保证幂等（首次认领置为 `claimed` 并记录 `claimedAt`/`claimedBySessionId`；重复认领返回既有结果但不重复触发副作用）；跨项目或跨会话认领返回 `TASK_OWNERSHIP_MISMATCH`。 |
| FR-11 | **退出、休眠与孤儿处置**：1) `powerMonitor` `suspend` 暂停所有只读轮询任务并记录 `suspendedAt`；`resume` 后先核对 `deadlineAt` 与本地项目存在性再恢复未过期轮询，不虚构本地进程“已暂停”；2) `before-quit` 有界等待（上限 5s）本地进程任务终止并原子落盘 `interrupted` / `paused_for_restart` 状态，CI Watch 保留未过期监控快照而非全部标为 `stopped` 丢弃；3) 记录进程启动身份（`pid` + `startedAt` + Job 关联），防止重启后因 PID 复用误杀无关系统进程。 |
| FR-12 | **统一 IPC、独立事件通道与脱敏 UI**：暴露白名单 `window.codex.tasks` 与独立 `tasks:event` 通道（不混入 `chat:event`）；在工程中心提供统一“后台任务”面板，按当前项目过滤（可查看全局活跃计数），展示状态/进度/恢复标识/远端不确定告警/未读徽章，提供查看脱敏日志、取消、复核、放弃、认领结果与手动重新发起入口。 |

## 4. 数据模型、持久化与 IPC 契约

### 4.1 任务扩展契约（兼容 E2 `src/ai/task-contract.js`）

严格保留 E2 既有 `TASK_KINDS`、`TASK_STATES`、`CANCEL_REASONS` 与 `TaskHandle` 行为零破坏，新增以下兼容常量与扩展字段：

```text
TASK_KINDS（新增项，保留既有 7 项）:
  BACKGROUND_PROCESS: 'background_process'
  BACKGROUND_FETCH:   'background_fetch'
  BACKGROUND_PARSE:   'background_parse'
  CI_WATCH:           'ci_watch'
  MCP_TASK:           'mcp_task'

// 运行态仍严格映射 E2 TASK_STATES (idle/starting/running/completed/failed/cancelled)，
// 细分语义通过正交子状态字段表达，不破坏 E2 状态机兼容性：
subState:       'normal' | 'cancelling' | 'interrupted' | 'expired' | 'paused_for_restart' | 'suspended'
recoveryState:  'none' | 'interrupted_no_replay' | 'resumable_watch' | 'remote_recheck_required' | 'orphaned'
remoteState:    'local_only' | 'synced' | 'uncertain' | 'abandoned'
claimState:     'not_applicable' | 'unclaimed' | 'claimed'
cancelVerified: null | true | false
```

### 4.2 统一任务记录结构（持久化安全投影）

```json
{
  "version": 1,
  "taskId": "bg_proc_...",
  "kind": "background_process",
  "sourceAdapter": "background_process",
  "sourceRef": "bg_proc_...",
  "title": "运行集成测试",
  "projectId": "proj_1",
  "projectKey": "sha256_of_canonical_root",
  "canonicalProjectRoot": "D:\\workspace\\demo",
  "sessionId": "sess_1",
  "ownerId": "1",
  "state": "completed",
  "subState": "normal",
  "recoveryState": "none",
  "remoteState": "local_only",
  "claimState": "unclaimed",
  "unread": true,
  "cancelVerified": null,
  "executionMode": "strict-isolated",
  "configFingerprint": "sha256_...",
  "progress": { "percent": 100, "phase": "done", "message": "退出码 0" },
  "processMeta": { "pid": 12345, "exitCode": 0, "startedAt": 1765770000000 },
  "logTail": "...(<=64KiB, redacted)",
  "logTruncated": false,
  "resultSummary": { "ok": true, "exitCode": 0, "summary": "...(<=64KiB, redacted)" },
  "resultTruncated": false,
  "errorCode": null,
  "errorMessage": null,
  "usageRef": null,
  "createdAt": 1765770000000,
  "startedAt": 1765770000100,
  "updatedAt": 1765770012000,
  "finishedAt": 1765770012000,
  "claimedAt": null,
  "claimedBySessionId": null
}
```

- **脱敏铁律**：所有写入磁盘的 `title`、`logTail`、`resultSummary`、`errorMessage` 必须经过 `redactSecrets` + `stripSecrets` + 绝对路径脱敏；不保存任何原始环境变量、API Key、OAuth Token 或完整命令行中的敏感参数。
- **存储位置与原子性**：
  - `userData/background-tasks.json`（`BackgroundTaskStore`）：`{ version: 1, cipher: 'electron-safeStorage', payload: '<base64>' }`，采用 `.tmp` + `renameSync` 原子替换；解析/解密失败时备份至 `background-tasks.json.corrupted-${Date.now()}` 并发出损坏恢复事件，绝不静默丢弃。
  - `userData/ci-watches.json`（`CiWatchStore`）：同构加密原子落盘，记录 `watches[]`（最多 50 条）与 `expectations[]`（未过期 rerun barrier）。

### 4.3 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增并经 clamp 校验：

```text
bgTaskMaxConcurrentPerProject: 2,     // clamp 1..4
bgTaskMaxConcurrentGlobal: 4,         // clamp 1..8
bgTaskDefaultTimeoutMs: 600000,       // clamp 5000..3600000 (默认 10 分钟)
bgTaskMaxHistory: 300,                // clamp 50..1000
bgTaskAutoResumeReadonlyWatch: true,  // 重启后是否自动恢复已核对一致的未过期只读 CI Watch（false 时需手动点击恢复）
```

### 4.4 白名单 IPC 与独立事件通道（`src/main.js` & `src/preload.js`）

暴露冻结对象 `window.codex.tasks`：

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `tasks:list` | `{ projectBindingId?, projectId?, sessionId?, kind?, includeHistory?, unreadOnly? }` | 校验窗口绑定与项目归属；返回 `{ ok, tasks, summary: { activeCount, unreadCount, storageMode } }` |
| `tasks:get` | `{ taskId, projectBindingId? }` | 校验归属；返回完整任务详情与脱敏 `logTail` / `resultSummary` |
| `tasks:startProcess` | `{ projectBindingId, sessionId?, title?, command, cwd?, timeoutMs?, requestedMode? }` | 校验 `terminalEnabled`、E3 隔离/宿主确认、`verifyPathSandbox`、并发配额与禁止命令列表；返回 `{ ok, task }` |
| `tasks:cancel` | `{ taskId, projectBindingId?, reason? }` | 校验归属；本地进程执行进程树终止 + OS 存活验证；远端任务返回真实取消结果或 `remoteState: 'uncertain'` |
| `tasks:recheck` | `{ taskId, projectBindingId? }` | 仅对 `remoteState: 'uncertain'` 或 `recoveryState: 'remote_recheck_required'` 执行只读远端核对 |
| `tasks:resumeWatch` | `{ taskId, projectBindingId? }` | 仅对 `recoveryState: 'resumable_watch'` 的只读监控执行身份复验后恢复轮询；严禁用于有副作用的命令任务 |
| `tasks:abandon` | `{ taskId, projectBindingId? }` | 仅本地放弃追踪（标记 `remoteState: 'abandoned'`），向用户明确说明不代表远端已停止 |
| `tasks:claim` | `{ taskId, projectBindingId?, sessionId? }` | 严格校验项目/会话归属与幂等性，返回脱敏结果快照并更新 `claimState: 'claimed'`、`unread: false` |
| `tasks:ackRead` | `{ taskId?, projectBindingId? }` | 标记单条或当前项目已读并即时落盘（同步 `CiWatchManager.ack`） |
| `tasks:clearHistory` | `{ projectBindingId? }` | 仅清理终态且已读/已认领的历史条目，绝不删除活跃或未认领任务 |

- **独立事件通道 `tasks:event`**：使用 `createTaskEventEnvelope`，事件类型：`task-created`、`task-updated`、`task-progress`、`task-log`（16ms/8KiB 合批）、`task-completed`、`task-failed`、`task-cancelled`、`task-cancel-unverified`、`task-restored`、`task-storage-warning`。绝不写入 `chat:event`。
- **错误码白名单**：`TASK_INVALID_PARAMS`、`TASK_NOT_FOUND`、`TASK_OWNERSHIP_MISMATCH`、`TASK_QUOTA_EXCEEDED`、`TASK_RESOURCE_EXHAUSTED`、`TASK_DISABLED`、`TASK_HOST_CONFIRM_REQUIRED`、`TASK_CANCEL_UNVERIFIED`、`TASK_REMOTE_UNCERTAIN`、`TASK_NOT_CLAIMABLE`、`TASK_NOT_RESUMABLE`、`TASK_REPLAY_FORBIDDEN`、`TASK_STORAGE_CORRUPTED`。

## 5. 渲染进程 UI 与交互边界

在工程中心（`data-view="scheduled"`）中新增独立模块 `src/renderer/e10-tasks-ui.js`（避免继续膨胀 `app.js`）：

1. **统一“后台任务”视图与未读角标**：在工程中心顶栏/导航提供“后台任务”标签及未读数角标；默认按当前活跃项目过滤，同时显示“其他项目活跃任务数”提示但不混入操作对象。
2. **状态与风险清晰区分**：
   - 运行中任务展示进度、耗时、执行模式徽章（隔离/宿主）与实时脱敏日志折叠区；
   - 重启中断的任务明确标示“应用重启已中断（未自动重跑）”，仅提供“手动新建重新执行”按钮（走完整确认流程）；
   - 远端不确定任务显示黄色警示徽章“远端状态未确认”，提供“核对远端状态”与“仅本地放弃”两个明确按钮；
   - `storageMode === 'memory-only'` 时在顶部显示持久提示条。
3. **认领与跨会话防串**：点击“认领结果”时携带当前 `projectBindingId` 与 `sessionId`；若归属不匹配，前端禁用或由主进程返回 `TASK_OWNERSHIP_MISMATCH` 并提示切换到原项目/会话。
4. **安全渲染**：全部任务标题、日志与摘要均使用 `textContent`，严禁 `innerHTML` 拼接未转义内容。

## 6. 验收标准与分层证据

1. **统一控制面与适配器测试**：
   - 验证 `VerificationManager`、`McpTaskManager`、`CiWatchManager`、`PtyManager` 均通过适配器投影到 `tasks:list`，原有全部测试零回归。
2. **真实进程后台任务与可验证取消（G17）**：
   - 启动真实后台进程（含派生孙进程），在前台模拟聊天结束/切换页面后进程持续运行并正常完成；
   - 执行 `tasks:cancel` 终止进程树并通过 OS 进程存活探测确认全部父子进程退出，`cancelVerified === true`；
   - 注入不可终止/超时场景负测，验证返回 `TASK_CANCEL_UNVERIFIED` 且不伪装为 `cancelled`；
   - 验证隔离模式越界拒绝、宿主模式未确认拒绝、并发超限返回 `TASK_QUOTA_EXCEEDED`、超 64 KiB 日志有界截断且敏感环境变量脱敏。
3. **CI Watch 持久化与重启安全恢复（G18）**：
   - 重启 `CiWatchManager` + `CiWatchStore` 实例后，历史记录、`unread` 状态、未过期只读监控完整恢复；项目 `repoKey` 变化时拒绝恢复并标为错误/孤儿；
   - 重启 `BackgroundTaskManager` + `BackgroundTaskStore` 实例后：
     - 运行中的 `background_process` 变为 `interrupted`（`recoveryState: 'interrupted_no_replay'`），确认**零进程被自动重新启动**；
     - 已完成未认领任务保留安全结果，认领幂等且跨会话/跨项目认领返回 `TASK_OWNERSHIP_MISMATCH`；
     - 损坏存储文件自动备份并上报 `TASK_STORAGE_CORRUPTED`；`safeStorage` 不可用时降级为 `memory-only` 且不写明文文件。
4. **断网/远端不确定与休眠恢复测试**：
   - 模拟断网时取消 MCP Task 或抓取任务，验证 `remoteState === 'uncertain'`、`cancelVerified === false`，绝不显示远端已取消；恢复连接后 `tasks:recheck` 能收敛真实远端状态；
   - 模拟 `powerMonitor` `suspend` → `resume`，验证只读轮询暂停与唤醒后按 `deadlineAt` 正确恢复或过期。
5. **隔离 Electron UI 端到端证据**：
   - 在隔离 `userData` 下启动真实 Electron，创建后台进程任务、切换项目/聊天、关闭并重启应用，验证中断任务不重跑、已完成任务可认领且不串会话、CI 跟踪未读态持久化、应用退出无孤儿进程残留。
