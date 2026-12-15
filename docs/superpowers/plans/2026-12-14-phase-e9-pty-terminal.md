# Phase E9：PTY 交互终端实施计划（Plan）

- 日期：2026-12-14。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E9 总阶段保持未完成）。
- 设计依据：[E9 Spec](../specs/2026-12-14-phase-e9-pty-terminal-design.md)。所有 Native 协议、执行模式边界、任务契约、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E9](2026-10-15-phase-e-product-readiness.md#e9pty-交互终端)；前置 E2（共用 `TASK_KINDS.PTY_SESSION` / `TaskHandle` / 事件信封）与 E3（Windows 原生隔离与宿主显式确认）；为 E10 通用后台任务收口预留统一任务接口。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或自动提权授权。

## 1. 固定范围与实施原则

1. **零新增运行时 npm 依赖**：沿用既有 C# Native Launcher（`src/native/windows-isolation/Launcher.exe`，`csc.exe` 编译，`asarUnpack` 打包），新增 `PtyBroker.cs` 直接调用 Windows 10 19041+ 原生 ConPTY 与 Job Object API；不引入 `node-pty` 或前端重型终端依赖。
2. **保留一次性命令兼容**：[terminal.js](../../../src/ai/terminal.js) 的 `runTerminal` 与既有 `terminal:run` / `terminal:stop` / `terminal:clear` 保持零回归；E9 新增并行 PTY 体系（`pty-manager.js`、`pty:*` IPC、`pty:event`）。
3. **隔离与宿主严格分离**：绝不默认开启或静默降级为宿主模式；`strict-isolated` / `workspace-write` 走 AppContainer + Job Object + `deny-all` 网络，`host-unconfined` 必须每次显式确认，两者均执行 `verifyPathSandbox` 与 `buildSanitizedEnv`。
4. **秘密与模型上下文隔离**：`pty:event` 独立于 `chat:event`，PTY I/O 绝不自动进入模型、会话历史、compact 或日志；支持秘密输入模式与多行粘贴确认。
5. **真实进程验收**：所有 PTY 核心验收均运行真实 Windows ConPTY 子进程，绝不用 mock `spawn` 管道替代。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与现有 `npm run build:native` 输出，确认 `csc.exe` 与 E3/E5/E6/E7 既有探针正常通过。
- 复核 [task-contract.js](../../../src/ai/task-contract.js)、[windows-isolation.js](../../../src/ai/windows-isolation.js)、[host-execution.js](../../../src/ai/host-execution.js)、[os-isolation.js](../../../src/ai/os-isolation.js) 与 [main.js](../../../src/main.js#L1353-L1380)（`before-quit`）的当前接口，确保无破坏性签名变更。
- 确认测试环境 Windows 版本 build >= 19041，具备 ConPTY 支持。

### 2.2 任务依赖图

```text
T1 Native ConPTY Broker (PtyBroker.cs) + build/probe 集成
 └─ T2 主进程 PtyManager、E2 TaskHandle、背压与环形缓冲 (pty-manager.js)
     ├─ T3 设置项、隔离/宿主双模式确认与执行策略接入
     └─ T4 主进程 IPC、before-quit 进程树回收与 preload 暴露
         └─ T5 渲染进程 PTY 多标签交互 UI 与轻量 ANSI 渲染
             └─ T6 真实 ConPTY 集成测试、安全负测与隔离 Electron 验收
                 └─ T7 回归、打包路径核验与验证记录归档
```

各任务遵循 `RED → 最小实现 → GREEN`；按边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | `PtyBroker.cs` 实现 ConPTY + Job Object + AppContainer 双向帧协议与 `--pty --probe`，接入构建校验 | 前置核对 |
| T2 | `src/ai/pty-manager.js` 实现多会话管理、E2 `TaskHandle`、归属校验、512 KiB 环形缓冲与背压 | T1 |
| T3 | `settings.js`、`windows-isolation.js`、`host-execution.js`、`execution-policy.js` 接入双模式 PTY 授权 | T2 |
| T4 | `main.js`、`preload.js` 暴露 `pty:*` IPC 与独立 `pty:event`，`before-quit` 接入 `ptyManager.closeAll()` | T2、T3 |
| T5 | `e9-pty-ui.js`、`index.html`、`app.js` 实现交互终端多标签、ANSI 渲染、resize、粘贴确认与秘密输入模式 | T4 |
| T6 | 补齐真实 ConPTY 进程集成测试、越界/跨会话/背压/清理负测与隔离 Electron UI 冒烟脚本 | T5 |
| T7 | 关联回归通过、`asarUnpack` 路径核验通过、输出验证记录并保持诚实状态口径 | T6 |

## 3. 分任务实施

### T1：Native ConPTY Broker 与构建探针集成

**计划新增**：`src/native/windows-isolation/PtyBroker.cs`；`tests/e9-pty-native.test.js`。

**修改已有**：[Launcher.cs](../../../src/native/windows-isolation/Launcher.cs)（在 `Main` 中分发 `--pty` 与 `--pty --probe`）、[native-isolation-build.js](../../../src/ai/native-isolation-build.js)（将 `PtyBroker.cs` 加入 `sourcePaths`）、[scripts/build-windows-isolation.cjs](../../../scripts/build-windows-isolation.cjs)（新增 `ptyProbe` 校验 `E9PT0001` 帧）。

- **RED**：
  - `Launcher.exe --pty --probe` 未返回 `E9PT0001` 合法能力帧；
  - 启动 `Launcher.exe --pty` 无法创建真实 ConPTY 并输出 `started` 帧；
  - 写入 `input` / `resize` / `signal(SIGINT)` / `flow(pause|resume)` / `close` 帧无响应或协议崩溃；
  - 派生的孙进程在 `KILL` / `close` 后仍存活（未绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）；
  - 隔离模式下未应用 AppContainer SID 与工作区 ACL，或退出后未清理临时 Profile。
- **最小实现**：
  - 在 `PtyBroker.cs` 中 P/Invoke `CreatePseudoConsole`、`ResizePseudoConsole`、`ClosePseudoConsole`（`PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016`）与 Job Object；
  - 支持 `strict-isolated` / `workspace-write`（复用 `Launcher.cs` AppContainer SID、pinned handle ACL 与 journal 清理）与 `host-unconfined`（仅 ConPTY + Job Object）；
  - 启动 `powershell.exe` / `cmd.exe` 时初始化 UTF-8 输出编码，实现输出线程 `ManualResetEventSlim` 暂停/恢复以支持 `flow: pause/resume`；
  - `Launcher.manifest.json` 重新生成并由 `build-windows-isolation.cjs` 自动验证探针。
- **GREEN**：`npm run build:native` 成功输出 `e9` 探针信息；`tests/e9-pty-native.test.js` 真实 ConPTY 进程测试（交互、resize、Ctrl+C、中文/ANSI、退出码、孙进程回收）全部通过。

### T2：主进程 `PtyManager`、E2 `TaskHandle`、环形缓冲与背压

**计划新增**：`src/ai/pty-manager.js`；`tests/e9-pty-manager.test.js`。

- **RED**：
  - PTY 未绑定 E2 `TaskHandle(kind: 'pty_session')` 或非法状态转换未拦截；
  - 跨 `sessionId` / `projectId` / `senderId` 写入 stdin 或发送信号未被 `PTY_OWNERSHIP_MISMATCH` 拒绝；
  - 超过 `ptyScrollbackBytes`（512 KiB）时内存无界增长而非丢弃旧块并累计 `droppedBytes`；
  - 高流量输出未合批（16ms / 32 KiB）或未在达到 `256 KiB` 高水位时向 Broker 发送 `flow: pause`、在 `pty:ack` 回落至 `64 KiB` 后发送 `flow: resume`；
  - 单窗口/全局并发超过上限未返回 `PTY_LIMIT_EXCEEDED`；
  - 多字节 UTF-8 字符跨 chunk 切分产生乱码（未使用 `StringDecoder('utf8')`）。
- **最小实现**：
  - 实现 `createPtyManager(opts)`：`create`、`list`、`attach`、`write`、`resize`、`signal`、`ack`、`close`、`closeForWindow`、`closeAll`；
  - 使用 `StringDecoder('utf8')` 保证多字节中文字符安全拼接；
  - 集成空闲超时定时器（可选）与进程退出后的资源/缓冲回收；
  - 所有事件经 `createTaskEventEnvelope` 封装，错误信息经 `redactSecrets` 脱敏，`secretMode: true` 的写入数据绝不落入任何日志或调试缓存。
- **GREEN**：`tests/e9-pty-manager.test.js` 全部通过（含归属隔离、背压水位、环形缓冲、并发上限、多字节中文与 `closeAll` 清理）。

### T3：设置项、隔离/宿主双模式确认与执行策略接入

**修改已有**：[settings.js](../../../src/ai/settings.js)、[windows-isolation.js](../../../src/ai/windows-isolation.js)、[host-execution.js](../../../src/ai/host-execution.js)、[execution-policy.js](../../../src/ai/execution-policy.js)。

- **RED**：
  - `ptyDefaultShell`、`ptyMaxConcurrentPerWindow`、`ptyScrollbackBytes`、`ptyIdleTimeoutMs`、`ptyPasteConfirmThreshold` 未正确夹紧；
  - `terminalEnabled === false` 时仍允许创建 PTY；
  - `host-unconfined` PTY 未要求独立显式确认或静默从隔离模式降级进入宿主模式；
  - 隔离模式在项目根目录越界（路径穿越/symlink/ADS）或与隔离缓存目录重叠时未 fail closed；
  - 宿主 PTY 进程继承了宿主 `process.env` 中的 `API_KEY` / `TOKEN` 等敏感变量。
- **最小实现**：
  - 在 `settings.js` 新增并夹紧 PTY 配置项；
  - 在 `windows-isolation.js` / `host-execution.js` 新增面向交互 PTY 的单次创建授权函数（`authorizeIsolatedPty` / `authorizeHostPty`），校验项目物理路径、会话绑定与用户确认，绝不接受 renderer 布尔值伪造授权；
  - 统一使用 `buildSanitizedEnv` 净化子进程环境变量。
- **GREEN**：策略与双模式授权负测全部通过；原有 `tests/e3-*.test.js` 与 `tests/terminal.test.js` 零回归。

### T4：主进程 IPC、`before-quit` 清理与 Preload 暴露

**修改已有**：[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js)。

- **RED**：
  - renderer 传入非法 `cols`/`rows`/超长 `data`（> 32 KiB）或伪造 `sessionId` 未在主进程被拒绝；
  - `pty:event` 错误进入 `chat:event` 或会话消息历史；
  - 应用 `before-quit` 或窗口 `closed` 时活跃 PTY 与子进程树未被清理。
- **最小实现**：
  - 在 `main.js` 实例化 `ptyManager`，注册 `pty:create`、`pty:list`、`pty:attach`、`pty:write`、`pty:resize`、`pty:signal`、`pty:close`、`pty:ack`；
  - 推送独立事件通道 `pty:event`；
  - 在 `BrowserWindow` 关闭回调中调用 `ptyManager.closeForWindow(senderId)`，在 `app.on('before-quit')` 的 `Promise.allSettled` 中加入 `ptyManager.closeAll()`；
  - 在 `preload.js` 暴露冻结的白名单 `window.codex.pty` 对象（含 `onEvent` 订阅与取消订阅函数）。
- **GREEN**：IPC 契约、通道隔离、参数校验与退出清理测试通过。

### T5：渲染进程 PTY 交互终端 UI 与轻量 ANSI 渲染

**计划新增**：`src/renderer/e9-pty-ui.js`。

**修改已有**：[index.html](../../../src/renderer/index.html)（升级 `#terminal-panel` 内部结构与多行粘贴确认模态框）、[app.js](../../../src/renderer/app.js)（接入 `e9-pty-ui.js`，在切换会话/项目时通知终端刷新归属视图，保留原单次命令模式）、[styles.css](../../../src/renderer/styles.css)（终端标签、执行模式徽章、ANSI 颜色类与秘密模式样式）。

- **RED / 检查项**：
  - 切换会话或项目后终端仍把输入发给旧会话 PTY，或丢失切换期间的新输出；
  - 粘贴多行命令或超长文本未弹出确认直接执行；
  - 终端输出中的 HTML 字符（`<img onerror=...>`）被当作 HTML 解析而非安全文本；
  - 秘密输入模式下输入内容仍以明文回显或存入本地历史；
  - 隔离模式与宿主模式缺少清晰视觉区分。
- **最小实现**：
  - 实现轻量 ANSI SGR/清屏/行覆写解析器（纯 DOM `textContent` + CSS class，零 `innerHTML`）；
  - 实现多标签栏（按当前 `sessionId`/`projectId` 过滤）、执行模式徽章、`Ctrl+C`/强制终止/重启/清空按钮；
  - 实现 `ResizeObserver`（80ms 防抖）同步 `pty:resize`；
  - 实现多行/超长粘贴确认弹窗、秘密输入模式切换与输出消费后的 `pty:ack` 上报；
  - 显式提供“复制选中”和“脱敏后引用到聊天框”按钮（经主进程/本地脱敏并明确标注来源，绝不自动注入模型）。
- **GREEN**：UI 交互、归属切换、粘贴拦截、秘密模式、XSS 安全与单次命令兼容全部通过。

### T6：真实 ConPTY 端到端集成测试与隔离 Electron 验收

**计划新增**：`tests/e9-pty-e2e.test.js`；`scripts/e9-electron-pty-smoke.cjs`。

- 覆盖真实 Windows 进程全链路：
  - 交互式 Node REPL / 问答脚本多轮交互；
  - 动态 resize 后子进程观测到新 `columns`/`rows`；
  - `Ctrl+C` 中断死循环但保留外层 shell；
  - 中文 UTF-8 多字节跨块 + ANSI 序列；
  - 连续高流量输出背压与有界缓冲；
  - 隔离模式越界读/写/联网被 OS 拒绝、宿主模式未确认拒绝；
  - 切换会话/项目不串输入不丢输出；
  - 派生孙进程在 `close` / `before-quit` 后全部终止；
  - `scripts/e9-electron-pty-smoke.cjs` 在隔离 `userData` 下启动真实 Electron 验证 UI 与主进程闭环。

### T7：回归、打包核验与验证记录归档

- 运行 E9 专项及关联回归：
  - `tests/e9-pty-native.test.js`、`tests/e9-pty-manager.test.js`、`tests/e9-pty-e2e.test.js`
  - `tests/terminal.test.js`、`tests/e2-*.test.js`、`tests/e3-*.test.js`
- 运行 `scripts/e9-electron-pty-smoke.cjs` 采集隔离 Electron 证据。
- 核验 `package.json` 的 `asarUnpack: ["src/native/windows-isolation/**/*"]` 与 `native-isolation-build.js` 解包路径解析逻辑（如执行真实打包验证须记录产物与环境，未执行时明确标注边界）。
- 输出 `docs/superpowers/plans/<date>-e9-implementation-verification.md`，如实记录通过项、证据路径与剩余边界。

## 4. 风险与回退边界

1. **AppContainer 下 ConPTY 兼容性风险**：Windows 某些版本下 AppContainer 子进程继承 ConPTY 伪终端句柄对 `STARTUPINFOEX` 属性列表与安全描述符敏感。T1 须第一时间用真实 AppContainer + ConPTY 进程探针验证；若特定 Windows 版本存在已知限制，必须在隔离模式下 fail closed 返回 `PTY_ISOLATION_UNAVAILABLE`，**绝不**静默回退为 `host-unconfined`。
2. **ANSI/VT 渲染能力边界**：零依赖轻量 ANSI 渲染器覆盖 SGR 颜色、基本清屏、`\r` 覆盖与回滚日志，不承诺完整全屏 curses TUI（如复杂 vim 网格布局）；Spec 与 UI 提示均须诚实说明，避免误导用户。
3. **高流量输出导致的 IPC 阻塞**：必须同时落实主进程 16ms/32KiB 合批、512 KiB 环形缓冲截断与 Broker 级 `flow: pause/resume` 三层保护，避免仅靠前端丢帧导致主进程内存飙升。
4. **应用强制关闭与孤儿进程**：`before-quit` 设置有界清理超时（如 5s），确保 Job Object 句柄关闭即可由内核回收全部子进程；隔离模式残留 ACL 借助 `recoverNativeIsolation()` 兜底。
