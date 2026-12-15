# Phase E9：PTY 交互终端设计规格（Spec）

- 日期：2026-12-14。
- 状态：E9 设计基准（纯文档设计阶段，尚未实施代码或运行 E9 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、高权限宿主终端自动启用或生产环境执行权限。
- 对应计划：[E9 实施计划](../plans/2026-12-14-phase-e9-pty-terminal.md)。
- 上位规划：[Phase E 产品就绪规划 · E9](../plans/2026-10-15-phase-e-product-readiness.md#e9pty-交互终端)。
- 前置契约：[E2 统一消息与共用任务契约设计](2026-10-15-phase-e2-message-plan-trajectory-design.md)、[E3 权限与 OS 隔离设计](2026-10-16-phase-e3-permissions-os-isolation-secrets-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E9 验证结果。

## 1. 目标与完成定义

在既有一次性命令工具 `run_terminal`（[terminal.js](../../../src/ai/terminal.js)）、E2 共用任务契约（[task-contract.js](../../../src/ai/task-contract.js)）与 E3 OS 隔离/宿主确认基础（[windows-isolation.js](../../../src/ai/windows-isolation.js)、[host-execution.js](../../../src/ai/host-execution.js)、[os-isolation.js](../../../src/ai/os-isolation.js)）之上，补齐**真实 PTY 交互终端**（G16）：

1. **保留一次性命令工具**：完整保留 `run_terminal` 工具及 `terminal:run` / `terminal:stop` / `terminal:clear` 兼容链路，不破坏现有 Agent 工具调用与回归测试。
2. **新增真正 PTY 交互终端**：提供持续 shell、实时 stdin、动态窗口尺寸（`cols` × `rows`）、ANSI/VT 输出流、`Ctrl+C` 交互中断、真实退出码、会话关闭与进程树强制回收；**绝不**将原有非交互 `spawn` 简单包装成终端 UI 充当 PTY。
3. **会话/项目严格归属与状态持续**：每个 PTY 实例绑定唯一 `ptyId`（复用 E2 `TaskHandle` 的 `taskId`，`kind: 'pty_session'`）、`sessionId`、`projectId`、`canonicalProjectRoot` 与窗口 `senderId`。持续 shell 的 `cwd` 和进程状态在会话内持续保留；切换页面、会话或项目时不丢输出，也绝不把输入误送到其他会话/项目的进程。
4. **隔离模式与宿主模式明确区分**：延续 E3 原则，严禁将所有终端自动置于高权限宿主模式。隔离模式与宿主模式在授权、环境、UI 徽章与错误码上彻底分离。
5. **秘密保护与有界背压**：交互密码与秘密输入绝不进入模型上下文、会话历史或普通日志；输出有界，背压、多行粘贴确认、空闲超时与长命令行为全部明确。

E9 完成须同时具备：Windows 原生 ConPTY Broker 与探针、主进程 `PtyManager` 与 E2 `TaskHandle` 集成、双模式安全确认与秘密隔离、独立 `pty:event` IPC、渲染端多标签交互终端 UI、真实 Windows 进程级集成测试（交互式程序、resize、Ctrl+C、退出码、中文/ANSI、切换项目、关闭应用清理）以及隔离 Electron UI 与打包路径验证。

### 1.1 Native 技术路线与明确取舍

1. **零运行时 npm 依赖的 Windows ConPTY 原生后端**：
   - 沿用仓库现有 `src/native/windows-isolation/Launcher.exe` 体系（由 [build-windows-isolation.cjs](../../../scripts/build-windows-isolation.cjs) 调用系统 Framework64 `csc.exe` 编译，[native-isolation-build.js](../../../src/ai/native-isolation-build.js) 强制校验 `Launcher.manifest.json` 源码与产物 SHA-256，且 [package.json](../../../package.json) 已配置 `asarUnpack: ["src/native/windows-isolation/**/*"]`）。
   - 新增 `src/native/windows-isolation/PtyBroker.cs`（`partial class Launcher`），直接 P/Invoke Windows 10 19041+ 原生 **ConPTY API**（`CreatePseudoConsole`、`ResizePseudoConsole`、`ClosePseudoConsole`、`PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016`）与 **Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）。
   - 该路线避免引入 `node-pty` 带来的 C++ node-gyp 编译工具链、Electron ABI 重建和打包漂移风险，同时可直接复用 `Launcher.cs` 中已验证的 AppContainer SID、ACL 隔离与 Job Object 进程树回收逻辑。
2. **平台边界**：
   - Windows 10 build >= 19041 为首要支持与验证平台（`powershell.exe` 默认、`cmd.exe` 可选）。
   - 非 Windows 平台在未提供并验证原生 POSIX PTY 后端前，明确返回 `PTY_PLATFORM_UNSUPPORTED`，绝不静默降级为非交互 `spawn` 管道伪装成功。
3. **不前移后续阶段**：
   - E9 不等待 E10 完整交付，但严格使用 E2 `TaskHandle`（`TASK_KINDS.PTY_SESSION`）与 `createTaskEventEnvelope`，以便 E10 直接收口通用后台任务面板与重启恢复。
   - 不做重启后自动重放终端命令或自动复活旧 shell（重启只呈现历史关闭状态，避免重放副作用）；不做跨设备终端共享（E25）；不将 PTY 直接暴露为无确认的 Agent 自动写入工具。

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E9 差距 |
| --- | --- | --- |
| [terminal.js](../../../src/ai/terminal.js) | `runTerminal`、`isBlockedCommand`、`assertInsideProject`、隔离/宿主 grant 消费、超时与 `terminateProcessTree` | 仅一次性 `-NonInteractive` 命令执行；无持续 shell、无实时 stdin、无 ConPTY resize/ANSI |
| [Launcher.cs](../../../src/native/windows-isolation/Launcher.cs)、[native-isolation-build.js](../../../src/ai/native-isolation-build.js) | AppContainer、Job Object、`STARTUPINFOEX`、`UpdateProcThreadAttribute`、SHA-256 清单校验、`asarUnpack` | 缺少 ConPTY 伪终端创建/缩放/关闭、双向帧协议与 `--pty --probe` 能力探针 |
| [task-contract.js](../../../src/ai/task-contract.js) | 已预置 `TASK_KINDS.PTY_SESSION`、`TASK_STATES`、`CANCEL_REASONS`、`TaskHandle`、`createTaskEventEnvelope` | 尚无 PTY 管理器实例化与状态流转接入 |
| [windows-isolation.js](../../../src/ai/windows-isolation.js)、[host-execution.js](../../../src/ai/host-execution.js)、[execution-policy.js](../../../src/ai/execution-policy.js) | E3 一次性命令隔离授权与宿主一次性确认 | 缺少面向交互式长会话 PTY 的隔离/宿主双模式授权与生命周期绑定（不能沿用 60s 命令单次执行模型） |
| [settings.js](../../../src/ai/settings.js) | `executionPolicy`、`terminalEnabled`、`terminalRequireConfirm`、`terminalTimeoutMs` | 缺少 PTY 默认 shell、单窗口并发上限、回滚缓冲上限、空闲超时与粘贴确认阈值配置 |
| [main.js](../../../src/main.js#L2266-L2420)、[preload.js](../../../src/preload.js#L127-L129) | 单实例 `manualTerm`、`terminal:run`/`stop`/`clear`、`before-quit` 清理框架 | 无多实例 `PtyManager`、无 `pty:*` IPC、无独立 `pty:event` 通道、`before-quit` 未清理 PTY 进程树 |
| [index.html](../../../src/renderer/index.html#L119-L132)、[app.js](../../../src/renderer/app.js#L176-L575) | 折叠式 `#terminal-panel`（单行输入 + 纯文本输出） | 缺少交互终端多标签视图、ANSI 渲染、动态 resize、多行粘贴确认、密码输入开关与模式徽章 |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | 通过 Windows 原生 ConPTY（`Launcher.exe --pty`）启动真实持续 shell（支持 `powershell` 与 `cmd`），配置 UTF-8 编码（ConPTY VT + `chcp 65001` / PowerShell UTF-8 OutputEncoding），支持持续工作目录与环境变量状态以及交互式子程序（如 Node REPL、确认提示、交互菜单）。 |
| FR-02 | 支持实时写入 stdin（含普通按键、回车、方向键/控制字符）、动态窗口缩放 `ResizePseudoConsole(cols, rows)`（夹紧 `cols: 20..300`、`rows: 5..120`）、发送 `Ctrl+C`（`\x03` 中断当前前台命令而不杀外层 shell）及强制终止（Kill 整个 Job Object 进程树）。 |
| FR-03 | 每个 PTY 实例通过 E2 `TaskHandle(kind: 'pty_session')` 管理生命周期，并绑定 `ptyId`、`sessionId`、`projectId`、`canonicalProjectRoot`、`cwd` 与 `webContents.id`。切换页面、会话或项目时主进程保持进程存活与有界缓冲，不丢输出，严禁跨会话/跨项目/跨窗口路由 stdin 或控制信号。 |
| FR-04 | 创建 PTY 时必须明确执行模式并在 UI 持久展示徽章：`strict-isolated` / `workspace-write`（AppContainer + Job Object + `deny-all` 网络 + 工作区受限 ACL）或 `host-unconfined`（宿主非隔离）。**严禁**默认或静默进入宿主模式；选择 `host-unconfined` 必须经过独立显式确认，且始终应用 `buildSanitizedEnv` 最小环境变量白名单。 |
| FR-05 | PTY 数据流走独立 `pty:event` 通道（与 `chat:event` 彻底隔离），输入与输出绝不自动进入模型上下文、会话消息、compact、导出或普通诊断日志。提供“秘密输入模式（Password/Secret Mode）”：开启时前端不回显明文、不进本地输入历史、不记录输入字节；用户若显式将选中终端片段发送到聊天框，必须经 `redactSecrets` 脱敏与长度截断。 |
| FR-06 | 输出有界与双向背压：主进程按每会话 `512 KiB`（可配上限）环形缓冲保存最近输出，超出时丢弃最旧区块并累计 `droppedBytes`；主进程 → 渲染进程采用 `16 ms` / `32 KiB` 合批推送 + 渲染端 `pty:ack` 水位背压（未确认字节达到 `256 KiB` 高水位向 Broker 发送 `flow: pause`，回落至 `64 KiB` 低水位发送 `flow: resume`）。 |
| FR-07 | 多行或超长粘贴保护：向 PTY 粘贴内容包含换行符（`\r` / `\n`）或长度超过阈值（默认 `1024` 字符）时，弹出显式确认框展示待粘贴内容预览与行数，仅在用户确认后写入 stdin，防止剪贴板多行命令注入。 |
| FR-08 | 长命令、空闲超时与并发配额：交互 PTY 不沿用一次性命令 60s 强制终止；支持可选空闲超时（默认 `0` 关闭，可配 `5..120` 分钟，仅在无 I/O 超时后提示并安全关闭）与并发上限（单窗口默认最多 `4` 个、全局最多 `8` 个活跃 PTY）。 |
| FR-09 | 退出码与进程树清理：捕获真实退出码并推进 `TaskHandle` 至 `completed` / `cancelled` / `failed`；标签关闭、会话显式关闭或应用 `before-quit` 时关闭 ConPTY 句柄并终止 Job Object 进程树（含所有孙进程），清理 AppContainer 临时 profile 与 ACL，验证无残留进程。 |
| FR-10 | 保留一次性命令模式：在 `#terminal-panel` 中保留原有“单次命令”入口或模式切换，同时默认提供“交互终端（PTY）”体验（多标签、模式徽章、新建/重启/`Ctrl+C`/强制终止/清空、轻量零依赖 ANSI SGR 渲染与回滚视图、`ResizeObserver` 自动 resize、秘密输入开关）。 |
| FR-11 | Native 构建与打包验证：`native-isolation-build.js` 将 `PtyBroker.cs` 纳入 `sourcePaths` 与 SHA-256 清单；`scripts/build-windows-isolation.cjs` 新增 `ptyProbe(executable)` 校验 `Launcher.exe --pty --probe`；验证 `package.json` 的 `asarUnpack` 路径可正常解析与执行。 |
| FR-12 | 统一结构化错误码与脱敏：所有 `pty:*` IPC 与事件均返回白名单错误码，错误信息经 `redactSecrets` 脱敏，不泄漏宿主机敏感环境变量或凭据。 |

## 4. 数据、协议、权限与 IPC 契约

### 4.1 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增以下字段（全部经 `clampTerminalSettings` 夹紧与校验）：

```text
ptyDefaultShell: 'powershell',          // 'powershell' | 'cmd'
ptyMaxConcurrentPerWindow: 4,           // clamp 1..8
ptyScrollbackBytes: 524288,             // clamp 65536..2097152 (默认 512 KiB)
ptyIdleTimeoutMs: 0,                    // 0（禁用）或 clamp 300000..7200000 (5..120 分钟)
ptyPasteConfirmThreshold: 1024,         // clamp 128..16384 字符
```

- 复用现有 `terminalEnabled`（默认 `false`）：当 `terminalEnabled !== true` 时，禁止创建任何 PTY，返回 `PTY_DISABLED`。
- 复用现有 `executionPolicy`（`strict-isolated` | `workspace-write` | `host-unconfined`）：新建 PTY 默认遵循当前策略；若当前策略为 `host-unconfined` 或用户显式选择宿主模式，每次创建仍需独立确认，不持久化“永久免确认宿主终端”。

### 4.2 Native ConPTY Broker 协议（`Launcher.exe --pty`）

1. **能力探针（`Launcher.exe --pty --probe`）**：
   - 沿用 E5/E6/E7 固定二进制帧头约定：8 字节魔数 `E9PT0001` + 4 字节 JSON 长度（LE）+ 4 字节保留位（0）+ UTF-8 JSON 载荷。
   - 返回：`{ version: 1, mode: 'pty', probe: true, ok: true, backend: 'windows-conpty-job', supportsIsolation: true, shells: ['powershell', 'cmd'], minCols: 20, maxCols: 300, minRows: 5, maxRows: 120, cleanupComplete: true }`。
2. **交互运行模式（`Launcher.exe --pty`）**：
   - 通过 `stdin` / `stdout` 传输按换行分隔的 UTF-8 JSONL 帧（`stderr` 仅保留脱敏诊断，单帧上限 `64 KiB`）。
   - **Host → Broker 帧**：
     - `{"type":"init","executionMode":"strict-isolated"|"workspace-write"|"host-unconfined","shell":"powershell"|"cmd","root":"...","cwd":"...","rootObject":"dev:ino","cwdObject":"dev:ino","cols":100,"rows":28,"cache":"...","temp":"...","env":{...}}`
     - `{"type":"input","dataBase64":"..."}`（单帧解码后上限 `32 KiB`）
     - `{"type":"resize","cols":120,"rows":36}`
     - `{"type":"signal","name":"SIGINT"|"KILL"}`（`SIGINT` 向 ConPTY 输入管道写入 `0x03`；`KILL` 直接调用 `TerminateJobObject` 并关闭 ConPTY）
     - `{"type":"flow","action":"pause"|"resume"}`（暂停/恢复 ConPTY 输出管道读取线程，实现真实内核级背压）
     - `{"type":"close"}`（优雅关闭 ConPTY 并等待退出，超时 3s 后强制 `TerminateJobObject`）
   - **Broker → Host 帧**：
     - `{"type":"started","pid":12345,"helperPid":12340,"executionMode":"...","isolated":true,"backend":"windows-conpty-job","profile":"CodexE3Exec...."}`
     - `{"type":"output","seq":1,"dataBase64":"..."}`（UTF-8 字节流）
     - `{"type":"exit","exitCode":0,"aborted":false,"cleanupComplete":true,"profileDeleted":true}`
     - `{"type":"error","code":"...","message":"..."}`

### 4.3 权限与双模式执行边界

| 执行模式 | 底层机制 | 网络策略 | 文件系统边界 | 授权要求 |
| --- | --- | --- | --- | --- |
| `strict-isolated` | ConPTY + AppContainer（无能力 SID）+ Job Object | `deny-all` | 项目根目录只读 ACL（`verifyPathSandbox` + 对象身份复验） | 需 `terminalEnabled === true` 且经本次隔离终端创建确认 |
| `workspace-write` | ConPTY + AppContainer（无能力 SID）+ Job Object | `deny-all` | 项目根目录可写 ACL，项目外拒绝 | 需 `terminalEnabled === true` 且经本次工作区写入隔离确认 |
| `host-unconfined` | ConPTY + Job Object（无 AppContainer） | 宿主网络 | 宿主权限（`cwd` 仍校验位于项目内） | 必须弹出独立高风险确认框，明确警示“非隔离宿主终端，可访问项目外文件与网络”；不可默认开启或静默降级进入 |

- **环境变量最小化**：两种模式均通过 `buildSanitizedEnv` 构造子进程环境，默认剥离所有匹配 `SENSITIVE_KEY_PATTERN` 的宿主变量及危险加载器变量（`NODE_OPTIONS`、`LD_PRELOAD` 等）；隔离模式下额外屏蔽宿主用户配置目录敏感变量。
- **AppContainer 崩溃恢复**：若隔离 PTY 进程异常中断导致未能就地清理 ACL/Profile，复用 `windows-isolation.js` 既有 `recoverNativeIsolation()` 凭 journal 回收残留 ACL 与一次性 Profile。

### 4.4 E2 共用任务契约映射与 IPC（`src/main.js` & `src/preload.js`）

1. **E2 `TaskHandle` 映射**：
   - 每个 PTY 会话创建 `new TaskHandle({ kind: TASK_KINDS.PTY_SESSION, sessionId, projectId, ownerId: sender.id })`。
   - `ptyId === taskHandle.taskId`；启动中 `starting` → 收到 `started` 帧转 `running` → 正常退出转 `completed` / 异常退出或协议失败转 `failed` / 用户关闭或 `before-quit` 转 `cancelled`（附带 `CANCEL_REASONS.USER_REQUEST` / `SESSION_CLOSED` / `TIMEOUT` / `SYSTEM_SHUTDOWN`）。
2. **白名单 IPC（`window.codex.pty`）**：
   - `pty:create({ sessionId, projectId, projectPath, cwd?, shell?, cols?, rows?, requestedMode? })` → 校验权限、路径、并发配额与执行模式确认后启动，返回 `{ ok, pty }`（含 `ptyId`、`sessionId`、`projectId`、`cwd`、`shell`、`executionMode`、`isolated`、`cols`、`rows`、`state`）。
   - `pty:list({ sessionId?, projectId? })` → 返回当前窗口归属的 PTY 摘要列表（不含未脱敏敏感内容）。
   - `pty:attach({ ptyId, sessionId })` → 校验归属后返回当前状态与有界缓冲快照（`scrollback`、`droppedBytes`、`seq`），用于切换页面/会话回来无损恢复显示。
   - `pty:write({ ptyId, sessionId, data, secretMode? })` → 校验归属与单次大小上限（`32 KiB`）后写入 stdin；`secretMode: true` 时主进程绝不将 `data` 写入任何调试/诊断缓冲。
   - `pty:resize({ ptyId, sessionId, cols, rows })` → 夹紧并调用 `ResizePseudoConsole`。
   - `pty:signal({ ptyId, sessionId, signal: 'ctrl_c' | 'kill' })` → 发送中断或强制终止进程树。
   - `pty:close({ ptyId, sessionId })` → 关闭 PTY 并回收进程树与缓冲。
   - `pty:ack({ ptyId, sessionId, bytes })` → 渲染端确认已消费输出字节数，驱动背压水位恢复。
3. **独立事件通道 `pty:event`**：
   - 使用 `createTaskEventEnvelope({ taskId: ptyId, kind: TASK_KINDS.PTY_SESSION, sessionId, projectId, type, data })`。
   - 事件类型：`pty-started`、`pty-output`（`{ seq, chunk, byteLength, droppedBytes }`）、`pty-state`（`{ state, paused }`）、`pty-exit`（`{ exitCode, signal, reason, cleanupComplete }`）、`pty-error`（`{ code, error }`）。
   - **通道隔离红线**：`pty:event` 绝不进入 `chat:event`，从而天然隔离于聊天消息持久化、模型上下文构造与用量统计。
4. **错误码白名单**：
   - `PTY_DISABLED`、`PTY_PLATFORM_UNSUPPORTED`、`PTY_ISOLATION_UNAVAILABLE`、`PTY_HOST_CONFIRM_REQUIRED`、`PTY_LIMIT_EXCEEDED`、`PTY_INVALID_PARAMS`、`PTY_NOT_FOUND`、`PTY_OWNERSHIP_MISMATCH`、`PTY_ALREADY_EXITED`、`PTY_INPUT_TOO_LARGE`、`PTY_NATIVE_PROTOCOL_ERROR`。

## 5. 渲染进程 UI 与交互边界

在 [src/renderer/index.html](../../../src/renderer/index.html) 既有 `#terminal-panel` 内演进（独立模块 `src/renderer/e9-pty-ui.js`，避免继续膨胀 `app.js`）：

1. **双模式切换**：面板顶部提供“交互终端（PTY）”与“单次命令”切换；原有单次命令逻辑保持完整可用。
2. **多标签与归属过滤**：仅展示当前活跃 `sessionId` / `projectId` 归属的 PTY 标签（同时显示后台其他会话活跃 PTY 计数，不混入当前输入目标）；切换会话或项目时调用 `pty:attach` 恢复目标会话终端输出，不丢失切换期间产生的输出。
3. **执行模式持久徽章**：每个 PTY 标签与顶栏明确展示 `隔离(只读)` / `隔离(工作区可写)` / `宿主(非隔离)` 徽章，颜色与文案清晰区分。
4. **轻量零依赖 ANSI 渲染**：内置轻量 ANSI/VT 解析器，支持 SGR 16/256 色、粗体/下划线/反色、`\r` 覆盖行、清屏（`ESC[2J`）与基本擦除行（`ESC[K`），并明确标注不支持全屏 curses TUI（如复杂 vim 网格）的当前边界；严禁使用 `innerHTML` 拼接未转义终端文本（统一使用 `textContent` + 安全样式 span，杜绝 XSS）。
5. **键盘、粘贴与秘密输入**：
   - 终端聚焦时支持直接按键输入（含 `Ctrl+C` 发送 `\x03`、选区存在时 `Ctrl+C` 复制、上下键历史/补全直通 shell）。
   - 粘贴事件拦截：含换行符或长度超 `ptyPasteConfirmThreshold` 时弹出模态确认框（展示总行数、字符数与截断预览，用户点击“确认粘贴”后才调用 `pty:write`）。
   - 提供“秘密输入模式”开关按钮：开启后本地输入框/状态栏隐藏回显、跳过本地历史、写入时标记 `secretMode: true`。
   - 监听 `ResizeObserver`（去抖 `80ms`）按实际等宽字符宽高计算 `cols` / `rows` 并调用 `pty:resize`。

## 6. 验收标准与分层证据

1. **Windows 真实 ConPTY 进程测试（零 mock `spawn` 替代）**：
   - **Native 探针**：`npm run build:native` 输出并校验 `e9.pty` 探针字段与 `Launcher.manifest.json` 完整性。
   - **持续 shell 状态**：在同一 PTY 中先执行 `cd` / 设置环境变量，再执行后续命令，验证工作目录与变量持续保持。
   - **交互式程序**：在 PTY 中启动真实交互式 Node 脚本（读取 `process.stdin` 多轮问答），分次通过 `pty:write` 发送输入，验证实时收到对应交互输出。
   - **动态 resize**：在 PTY 中运行读取 `process.stdout.columns` / `rows` 与监听 `resize` 事件的真实进程，调用 `pty:resize`，验证终端内观测到新的行列尺寸。
   - **Ctrl+C 与退出码**：在 PTY 中运行长循环脚本，发送 `ctrl_c` 中断前台脚本并验证外层 shell 仍可继续响应命令；分别验证正常 `exit 0` 与非零 `exit 42` 退出码准确回传。
   - **中文 UTF-8 与 ANSI**：输出中文字符（含多字节跨 chunk 边界）与 ANSI 彩色控制序列，验证无乱码、无半个多字节字符损坏。
   - **有界输出与背压**：在 PTY 中制造远超 `512 KiB` 的连续输出，验证主进程内存有界、`droppedBytes` 计数准确、高低水位 `pause`/`resume` 触发且终端恢复后仍可正常关闭。
   - **隔离模式与宿主模式负测**：隔离模式下尝试读取项目外文件或出站网络被 OS 真实拒绝；宿主模式未确认时拒绝创建且零进程启动；环境变量中不包含宿主敏感密钥。
   - **会话/项目归属隔离**：创建两个不同 `sessionId` / `projectId` 的 PTY，验证向错误会话/窗口写入或发送信号返回 `PTY_OWNERSHIP_MISMATCH`，切换回来通过 `pty:attach` 可完整看到切换期间的输出。
   - **秘密输入与模型隔离**：验证 `pty:event` 不进入 `chat:event` 或会话存储；秘密输入模式下明文不进入诊断/错误日志。
   - **关闭与应用退出进程树回收**：在 PTY 中派生子进程（如 `node -e "setInterval(()=>{},1000)"`），执行 `pty:close` 或模拟 `before-quit` 调用 `ptyManager.closeAll()`，通过 OS 进程查询验证父子进程全部终止、无孤儿残留。
2. **隔离 Electron UI 端到端证据**：
   - 在隔离 `userData` 下启动真实 Electron，验证设置页开启终端、创建 PTY、执行交互命令、切换项目/会话不丢输出不串输入、触发多行粘贴确认框、切换秘密输入模式、展示执行模式徽章以及关闭窗口/应用后无残留进程。
3. **打包路径验证**：
   - 验证 `native-isolation-build.js` 在 `.asar` → `.asar.unpacked` 路径映射下能正确定位并校验 `Launcher.exe` 与 `Launcher.manifest.json`。
