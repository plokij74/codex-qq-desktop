# Phase E10：通用后台任务、进程管理与重启恢复实施计划（Plan）

- 日期：2026-12-15。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E10 总阶段保持未完成）。
- 设计依据：[E10 Spec](../specs/2026-12-15-phase-e10-background-tasks-process-recovery-design.md)。所有任务扩展字段、持久化格式、恢复边界、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E10](2026-10-15-phase-e-product-readiness.md#e10通用后台任务进程管理与重启恢复)（缺口 G17、G18）；前置 E2（共用任务契约）、E3（OS 隔离与宿主确认）与 E9（PTY 交互终端）；为 E11 用量预算、E12 会话恢复、E14 子 Agent 续跑与 E18 持久调度提供统一任务基础设施。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或自动重放历史命令授权。

## 1. 固定范围与实施原则

1. **零重写已有后端**：保留 [verification-manager.js](../../../src/ai/verification-manager.js)、[mcp-task-manager.js](../../../src/ai/mcp-task-manager.js)、[ci-watch-manager.js](../../../src/ai/ci-watch-manager.js) 与 [pty-manager.js](../../../src/ai/pty-manager.js) 的既有执行逻辑与测试，通过轻量适配器接入统一的 `BackgroundTaskManager`。
2. **零新增运行时 npm 依赖**：加密落盘统一复用 Electron `safeStorage` + 原子 `.tmp` 重命名模式；进程树回收复用 E3/E9 既有 Windows Job Object / `terminateProcessTree` 机制。
3. **重启绝不盲目重放副作用**：本地进程/命令/写入型任务重启一律转为 `interrupted`（`interrupted_no_replay`）；仅已校验项目与配置指纹一致的只读监控（未过期 CI Watch、MCP Tasks 状态查询）支持安全恢复。
4. **取消必须可验证，远端不确定必须诚实**：本地进程取消后必须经 OS 存活复核才标记 `cancelled`；远端取消失败或断网明确标为 `remoteState: 'uncertain'`，绝不用本地状态冒充远端已取消。
5. **归属隔离与脱敏落盘**：任务列表、日志、取消与认领全部按 `projectKey`/`sessionId`/`ownerId` 强校验；持久化数据全部脱敏且有界，`safeStorage` 不可用时降级为内存模式，严禁静默明文落盘。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与 E2/E3/E9 关联测试基线，确认 [task-contract.js](../../../src/ai/task-contract.js)、[verification-manager.js](../../../src/ai/verification-manager.js)、[mcp-task-manager.js](../../../src/ai/mcp-task-manager.js)、[ci-watch-manager.js](../../../src/ai/ci-watch-manager.js) 与 [engineering-ipc.js](../../../src/ai/engineering-ipc.js) 当前接口无意外偏移。
- 复核 [main.js](../../../src/main.js#L1340-L1386) 中的启动恢复顺序（`restoreAtStartup`、`restoreMcpTasksAtStartup`）、`powerMonitor` 钩子与 `before-quit` 清理顺序，明确 `BackgroundTaskManager` 的接入位置。

### 2.2 任务依赖图

```text
T1 扩展 task-contract.js + BackgroundTaskStore 加密存储
 ├─ T2 CiWatchStore 持久化与 CiWatchManager 恢复/未读落盘
 └─ T3 BackgroundProcessRunner（E3 隔离/宿主 + Job Object 可验证取消 + 抓取/解析封装）
     └─ T4 BackgroundTaskManager 统一控制面与已有后端适配器（Verification/MCP/CI/PTY）
         └─ T5 设置项、main.js IPC/powerMonitor/before-quit 与 preload.js 暴露
             └─ T6 渲染进程统一后台任务面板 UI（e10-tasks-ui.js）
                 └─ T7 真实进程/重启/断网/孤儿集成测试、隔离 Electron 验收与记录归档
```

各任务遵循 `RED → 最小实现 → GREEN`；按模块边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 兼容扩展 `task-contract.js`，实现 `background-task-store.js` 加密原子存储、损坏备份与内存降级 | 前置核对 |
| T2 | 实现 `ci-watch-store.js` 并接入 `ci-watch-manager.js`，持久化历史、未读与未过期只读监控快照 | T1 |
| T3 | 实现 `background-process-runner.js`，支持 E3 双模式后台进程、有界日志、OS 存活复核取消与抓取/解析封装 | T1 |
| T4 | 实现 `background-task-manager.js`，统一配额、归属/幂等认领、启动安全恢复与四大后端适配器 | T1、T2、T3 |
| T5 | 更新 `settings.js`、`main.js`、`preload.js`、`engineering-ipc.js`，接入 `tasks:*` IPC、`tasks:event`、`powerMonitor` 与 `before-quit` | T4 |
| T6 | 新增 `e10-tasks-ui.js` 并接入工程中心视图，展示任务列表、日志、未读角标、远端不确定与认领交互 | T5 |
| T7 | 补齐跨重启、真实进程取消、断网远端不确定、休眠与隔离 Electron 冒烟测试，输出验证记录 | T6 |

## 3. 分任务实施

### T1：任务契约兼容扩展与 `BackgroundTaskStore` 加密存储

**计划新增**：`src/ai/background-task-store.js`；`tests/e10-task-store.test.js`。

**修改已有**：[task-contract.js](../../../src/ai/task-contract.js)（增量追加 `TASK_KINDS` 项与 `TASK_SUB_STATES` / `RECOVERY_STATES` / `REMOTE_STATES` / `CLAIM_STATES` 常量，不修改既有 `TaskHandle` 状态转换与签名）。

- **RED**：
  - 既有 E2 `task-contract` 测试出现破坏或缺失新状态常量；
  - 持久化记录未脱敏（包含 `sk-...`、`Bearer ...` 或宿主机无关绝对路径）；
  - 超过 64 KiB 的日志或结果未截断；超过 `bgTaskMaxHistory` 时错误淘汰活跃或未认领任务；
  - `safeStorage` 不可用时静默写入明文文件而非进入 `memory-only` 模式；
  - 存储文件损坏时未备份至 `.corrupted-${ts}` 并抛出/上报 `TASK_STORAGE_CORRUPTED`。
- **最小实现**：
  - 在 `background-task-store.js` 实现加密原子读写（`.tmp` + `renameSync`）、记录归一化、脱敏截断、按终态+已读/已认领优先裁剪与损坏备份。
- **GREEN**：`tests/e10-task-store.test.js` 与既有 `tests/e2-*.test.js` 全绿。

### T2：`CiWatchStore` 持久化与 `CiWatchManager` 重启恢复（G18）

**计划新增**：`src/ai/ci-watch-store.js`；`tests/e10-ci-watch-persistence.test.js`。

**修改已有**：[ci-watch-manager.js](../../../src/ai/ci-watch-manager.js)（注入可选 `store`、变更/完成/`ack` 时落盘、新增 `restoreAtStartup()`、区分 `close({ forRestart: true })` 与显式用户 `stop`）。

- **RED**：
  - 重启后 `CiWatchManager` 历史记录与 `unread: true` 状态丢失；
  - 应用正常退出时未过期的 CI Watch 被误标为 `stopped` 导致重启无法恢复只读监控；
  - 重启时项目路径已删除或 `repoKey` 变更仍盲目恢复轮询；
  - 已过期的 CI Watch 重启后仍发起网络轮询而非直接标记 `expired`；
  - 重启后未过期的 `expectations`（rerun barrier）丢失导致误判旧 CI 结果为新结果。
- **最小实现**：
  - 实现 `CiWatchStore`（与 `BackgroundTaskStore` 同构的 `safeStorage` 加密原子写）；
  - 在 `CiWatchManager` 中持久化 `records`（上限 50）与 `expectations`，`close({ forRestart: true })` 保留活跃 watch 快照为 `paused_for_restart`；
  - `restoreAtStartup({ autoResume })` 校验 `canonicalPath`、`projectKey`、`deadlineAt`；未过期且身份一致者按配置恢复只读轮询或等待手动恢复（首次轮询继续执行已有 `getCiWatchOrigin` 核对 `repoKey`）。
- **GREEN**：`tests/e10-ci-watch-persistence.test.js` 与既有 CI Watch 测试全部通过。

### T3：`BackgroundProcessRunner` 与受控抓取/解析后台封装（G17）

**计划新增**：`src/ai/background-process-runner.js`；`tests/e10-process-runner.test.js`。

- **RED**：
  - 启动后台进程绕过 `terminalEnabled`、E3 隔离/宿主确认、`verifyPathSandbox` 或 `buildSanitizedEnv`；
  - 后台进程派生孙进程后执行取消，孙进程仍存活或未做 OS 存活探测就返回 `cancelled`；
  - 进程取消超时未退出时伪装为 `cancelled` 而非返回 `TASK_CANCEL_UNVERIFIED`；
  - 大量输出导致内存无界增长（未限制 64 KiB 环形缓冲）或日志含未脱敏凭据；
  - 后台抓取/解析作业无法通过统一 `AbortSignal` 取消或未传递进度事件。
- **最小实现**：
  - 复用 `terminal.js` / `windows-isolation.js` / `host-execution.js` 的执行与权限校验能力，以独立后台进程模型启动非交互长进程（绑定 Job Object / `terminateProcessTree`），记录 `pid` 与启动时间；
  - 实现可验证取消流程：`cancelling` → 终止进程树 → 轮询 OS 存活探测（`process.kill(pid, 0)` + 进程树退出回调，上限 5s）→ 确认退出转 `cancelled`（`cancelVerified: true`），否则转 `failed`（`TASK_CANCEL_UNVERIFIED`、`cancelVerified: false`）；
  - 提供 `runBackgroundOperation({ kind: 'background_fetch' | 'background_parse', executor, signal, onProgress })` 包装器，统一接入控制面配额、取消与有界结果。
- **GREEN**：`tests/e10-process-runner.test.js`（真实 Windows 子进程/孙进程测试）全部通过。

### T4：`BackgroundTaskManager` 统一控制面与后端适配器

**计划新增**：`src/ai/background-task-manager.js`；`tests/e10-task-manager.test.js`。

- **RED**：
  - `VerificationManager`、`McpTaskManager`、`CiWatchManager`、`PtyManager` 的任务未在统一列表中出现或状态映射不一致；
  - 单项目/全局并发超限未返回 `TASK_QUOTA_EXCEEDED`；
  - 跨项目或跨会话调用 `cancel` / `claim` / `get` 未被 `TASK_OWNERSHIP_MISMATCH` 拒绝；
  - 重复调用 `claim` 导致重复状态变更或报错而非幂等返回；
  - 重启 `restoreAtStartup()` 自动重新执行了上次 `running` 的 `background_process`（违反禁止重放红线）；
  - 远端 MCP 任务断网取消失败时被本地错误标记为 `cancelled` 而非 `remoteState: 'uncertain'`。
- **最小实现**：
  - 实现 `createBackgroundTaskManager(options)`：统一管理通用后台任务实例、持久化同步、并发配额、事件合批（16ms/8KiB）、`restoreAtStartup`、`suspend`/`resume`、`closeAllForQuit`、`list`/`get`/`startProcess`/`cancel`/`recheck`/`resumeWatch`/`abandon`/`claim`/`ackRead`/`clearHistory`；
  - 编写轻量适配器桥接 `VerificationManager`、`McpTaskManager`、`CiWatchManager` 与 `PtyManager`（订阅其事件并映射为标准 `tasks:event` 信封，保留原管理器权威）。
- **GREEN**：`tests/e10-task-manager.test.js` 全部通过（含跨重启、配额、归属、幂等认领、远端不确定与休眠恢复）。

### T5：设置项、主进程 IPC / 生命周期接入与 Preload 暴露

**修改已有**：[settings.js](../../../src/ai/settings.js)、[engineering-ipc.js](../../../src/ai/engineering-ipc.js)、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js)。

- **RED**：
  - 新增后台任务设置项未夹紧或丢失默认值；
  - `tasks:event` 错误混入 `chat:event`；
  - `powerMonitor` `suspend`/`resume` 未联动 `backgroundTaskManager`；
  - `before-quit` 未有界等待后台进程终止并落盘恢复快照，或未将 `forRestart: true` 传递给 `ciWatchManager.close`。
- **最小实现**：
  - 在 `settings.js` 新增并夹紧 `bgTask*` 配置项；
  - 在 `main.js` 实例化 `backgroundTaskManager`、`backgroundTaskStore`、`ciWatchStore`，注册全部 `tasks:*` 白名单 IPC 并推送 `tasks:event`；
  - 在启动流程串联 `restoreAtStartup()`，在 `powerMonitor` 串联 `suspend()`/`resume()`，在 `before-quit` 串联有界 `closeAllForQuit()`；
  - 在 `preload.js` 暴露冻结的 `window.codex.tasks` 对象（含 `onEvent` 取消订阅）。
- **GREEN**：IPC 参数校验、通道隔离、设置夹紧与生命周期钩子测试通过。

### T6：渲染进程统一后台任务面板 UI

**计划新增**：`src/renderer/e10-tasks-ui.js`。

**修改已有**：[index.html](../../../src/renderer/index.html)（在工程中心视图内预留后台任务容器与未读角标）、[app.js](../../../src/renderer/app.js)（接入 `e10-tasks-ui.js`，在切换项目/会话时刷新过滤并同步未读角标）、[styles.css](../../../src/renderer/styles.css)（任务状态徽章、不确定告警条、日志折叠区与认领按钮样式）。

- **RED / 检查项**：
  - 切换项目或会话时列表混入其他项目可操作任务或认领串会话；
  - 重启中断任务出现“继续运行”误导文案而非明确提示“应用重启已中断（未自动重跑）”；
  - 远端不确定状态与已确认取消视觉无法区分；
  - 任务日志/标题中的 HTML 字符未转义（存在 XSS 风险）。
- **最小实现**：
  - 实现 `e10-tasks-ui.js`：订阅 `window.codex.tasks.onEvent`，纯 `textContent` 安全渲染列表、进度、模式徽章、脱敏日志、未读角标，提供新建后台进程表单、取消、复核远端、本地放弃、恢复只读监控、认领结果与标记已读操作。
- **GREEN**：UI 状态渲染、归属切换、XSS 防护与未读同步验证通过。

### T7：真实进程/重启/断网端到端测试、隔离 Electron 验收与归档

**计划新增**：`tests/e10-tasks-e2e.test.js`；`scripts/e10-electron-tasks-smoke.cjs`。

- **覆盖场景**：
  - 真实 Windows 后台进程运行、前台聊天结束不中断、进程树取消与 OS 存活验证；
  - 模拟崩溃/重启：进程任务转 `interrupted_no_replay` 且零自动重放，已完成任务可幂等认领，跨会话认领拒绝；
  - CI Watch 持久化：重启后历史、未读角标、未过期监控快照完整恢复，`repoKey` 变更时拒绝恢复；
  - 断网/远端异常：MCP/抓取取消返回 `remoteState: 'uncertain'`，恢复后 `recheck` 收敛；
  - 休眠/唤醒与 `before-quit` 无孤儿进程残留；
  - 隔离 `userData` 下运行 `scripts/e10-electron-tasks-smoke.cjs` 验证 Electron 端到端闭环。
- **关联回归**：
  - 运行 E10 专项及关联回归（`tests/e2-*.test.js`、`tests/e3-*.test.js`、`tests/e9-*.test.js`、`tests/verification*.test.js`、`tests/ci-watch*.test.js`、`tests/mcp-task*.test.js`）；
  - 输出 `docs/superpowers/plans/<date>-e10-implementation-verification.md`，如实记录通过项、证据路径与剩余边界。

## 4. 风险与回退边界

1. **双源状态同步漂移风险**：`BackgroundTaskManager` 纳管 `VerificationManager`、`McpTaskManager`、`CiWatchManager` 时，若试图把它们的内部状态复制到第二份可变真源，极易产生状态分叉。必须坚持**适配器只投影+委托控制**原则：已有后端各自保有执行真源，统一控制面仅维护通用后台任务自有存储与统一视图聚合。
2. **重启后 PID 复用误杀风险**：操作系统会复用已退出进程的 PID。重启恢复流程绝不能仅凭持久化记录中的裸 `pid` 执行 `taskkill`；进程树回收以运行期 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）为第一防线，重启后若需报告孤儿必须核对进程启动时间/命令行身份，无法确认时只告警不盲杀。
3. **`before-quit` 阻塞应用退出风险**：进程树终止与原子落盘必须设明确总超时（5s）；超时后记录 `cancelVerified: false` / `interrupted` 并释放退出锁，避免应用卡死无法关闭。
4. **未验证能力的诚实口径**：本阶段不实现 cron 定时触发（E18）、完整成本计价（E11）与系统托盘常驻（E24）；任何跨重启的自动恢复仅限只读核对，绝不在文案或状态中暗示“中断命令已自动续跑”。
