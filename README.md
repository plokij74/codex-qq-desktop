# Codex QQ Desktop

QQ 2007 风格的 **Codex 聊天客户端**（Windows / Electron）。

## 功能

- 经典 QQ 2007 三栏皮肤
- **多会话**：任务 / 项目 / 好友，localStorage 持久化
- **工具栏 / 侧栏**：新建任务、已安排、插件、站点、拉取请求、聊天
- **搜索**过滤会话与项目
- **表情 / 受控文本附件 / 静态 PNG、JPEG 图片**：文件选择、确认后的拖放与项目 `@` 引用；图片发送前须查看实际 PNG 并确认目标，暂不支持剪贴板 bitmap、远程图片 URL 或其他图像格式
- **斜杠命令**：`/help` `/clear` `/mode` `/new 标题`
- AI：**显式本地模拟** 或三协议 **API 模式**（OpenAI Chat Completions / OpenAI Responses / Anthropic Messages），支持模型与 AI 助手配置
- **Phase A Agent 核心**：权限三档、内联审批、grep/glob/search_replace、流式正文 + 工具轨迹
- **Phase B 工程闭环**：写盘 unified diff 审批、`git_status` / `git_diff` / `git_commit`、底部终端面板、输入框 `@文件` 引用
- **Phase D.15 CI 跟踪**：手动跟踪 PR 当前提交的 GitHub Actions，后台运行、应用内未读提醒、可选 Windows 通知
- **Phase D.16 PR 审查反馈**：PR 详情按线程查看讨论、生成隔离修复、回复与解决，支持只读核对与更新 PR
- **Phase D.17 主动 AI PR 审查**：PR 详情手动发起只读 AI 代码审查，分析 diff 与快照代码；编辑勾选后一次确认发布 COMMENT Review，无缝衔接 D16 反馈闭环
- **Phase D.18 AI 审查直接修复**：从同一报告选择 1–5 项原始发现，预览后生成隔离修复，手动复验并单独确认更新原 PR
- **Phase D.19 修复后复审**：成功更新 PR 后手动逐项复审原问题，提供只读 AI 结论、固定提交依据、独立历史与过期提示
- **Phase D.20 从复审继续修复**：选择仍存在或无法判断的问题，预览后生成下一轮隔离修复，单独确认更新 PR，再手动复审本轮问题
- **Phase D.21 多轮修复追踪**：按原报告汇总问题、修复轮次与复审结论，显示提交、过期状态及历史关系，并跳转现有操作详情

## 开发

```bash
cd codex-qq-desktop
npm install
npm run start:win
# 或
npm start
```

## 测试

```bash
npm test
```

## 打包

```bash
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
npm run dist
```

## 设置

标题栏 ⚙ 与模型/助手管理：

| 配置 | 说明 |
|------|------|
| 模式 | 显式选择本地模拟或 API；API 调用失败不会切到本地模拟 |
| Provider（提供方） | 选择 `openai-chat-completions`、`openai-responses` 或 `anthropic-messages`，分别对应 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages |
| Base URL | 提供方的 HTTP(S) 基址，保留网关路径，只规范化当前协议的操作后缀；不要求固定 `/v1`，不要在 URL 中放 key/token |
| 认证与凭据 | 按提供方选择 Bearer、API Key 或显式 `none`（无认证）；空 key 不代表 `none`。凭据通过配置页提交主进程保存，不在聊天中粘贴或传递 |
| 模型配置 | 绑定提供方与远端 Model ID，显式配置输出预算、请求参数、工具/流式兼容策略和能力；会话可选择模型，不靠模型名称猜能力 |
| AI 助手 | 配置助手身份、模型绑定、提示词、知识与工具范围；新自定义助手默认无工具、无项目上下文或项目记忆 |
| 能力与兼容 | 使用 native tools 或强制 stream 前，必须显式声明或诊断确认能力支持；`auto` 只在已知支持 streaming 时流式，否则事先选非流式。文本工具兼容必须显式配置并获准 |
| 合成诊断 | 只发送合成数据，不读取聊天或项目素材；真实提供方仍可能计费，必须先预览请求数/预算并明确同意后再发送 |

配置缺失、能力不足或协议/网络失败会明确报错；不会自动重试、切换协议/主机、降级为文本工具协议，或以 demo 答复冒充 API 成功。凭据不要放进聊天、附件、日志或 URL。

## 界面操作速查

| 操作 | 效果 |
|------|------|
| 新建任务 | 弹窗创建任务会话 |
| 点击项目文件夹 | 打开项目上下文会话 |
| 点击好友 / Codex 卡片 | 打开对应聊天 |
| 已安排 / 插件 / 站点 / PR | 功能页，可一键丢给 Codex |
| 清空 | 清空当前会话消息 |

## Agent 与终端

| 设置 | 默认 | 说明 |
|------|------|------|
| 启用多轮 Agent | 开 | API 模式 + 已绑定项目，且助手/模型授权与能力允许时，可反复调用工具 |
| 最大轮数 | 8 | `0` = **不限制**（仍受单次停止/中止约束） |
| 权限模式 | **confirm-writes** | 见下表「权限模式」 |
| 允许终端 | **关** | 开启后 Agent 可调用 `run_terminal` |
| 执行前确认 | 开 | 终端命令走内联审批（与写盘同一套卡片） |

在项目会话中可说：「读取 package.json，加一个 scripts.hello，然后运行 npm run hello」。

### 权限模式（三档）

| 模式 | 读工具 | 写 / 删 / 终端 |
|------|--------|----------------|
| `read-only` | 自动允许 | **拒绝**（不弹审批） |
| `confirm-writes`（**默认**） | 自动允许 | 聊天区内联审批卡片 |
| `full-auto` | 自动允许 | 自动允许（终端若开「执行前确认」仍会审批） |

**行为变化：** 旧版写文件默认直接落盘；Phase A 默认改为 `confirm-writes`，`write_file` / `search_replace` 等写入需点「允许」或「本会话始终允许此类」后才会改磁盘。需要旧体验可在设置里改成 `full-auto`。

审批决策：

- **允许**：仅本次
- **拒绝**：本次不执行，磁盘不变
- **本会话始终允许此类**：同 risk（如 write）本 run/会话内后续不再弹卡

停止：发送中或审批挂起时点停止 → 抛 `ABORTED`（消息含「已停止」），未允许的写入不会落盘。

### Agent 工具

| 工具 | 风险 | 说明 |
|------|------|------|
| `list_dir` | read | 列目录 |
| `read_file` | read | 读文件；支持 `offset` / `limit` 行切片 |
| `grep` | read | 项目内内容搜索（默认正则）；可选 path/glob；尊重 `.gitignore` |
| `glob` | read | 按 glob 找文件；尊重 `.gitignore` |
| `search_replace` | write | **局部编辑**（默认要求 `old_string` 唯一匹配；可 `replace_all`） |
| `write_file` | write | 新建或整文件重写 |
| `run_terminal` | terminal | 可选；默认关闭；危险模式会拦截 |

工作流建议：先 `list_dir` / `glob` / `grep` / `read_file` 定位，再优先 `search_replace` 局部改；整文件新建/重写才用 `write_file`。

### 内联审批与停止

- 需确认的操作在**聊天区气泡内**显示审批卡片（非系统 MessageBox）
- 工具开始/结束事件与助手正文同时间线展示
- 正文按预设流式策略和已声明/诊断的 streaming 能力选择 **SSE**；`auto` 在能力未知时事先使用非流式，不因 stream 失败补发请求
- native tools 只在能力支持时使用；文本工具兼容须事先显式配置并获准，调用失败不会自动切成文本协议

### 项目指令：AGENTS.md / CLAUDE.md

绑定项目根目录下若存在：

- `AGENTS.md`（或 `agents.md`）
- `CLAUDE.md`

会注入到 Agent system 片段（各文件有长度上限），用于项目约定（语言、测试命令、风格等）。可在仓库根放一份短 `AGENTS.md` 约束 Agent 行为。

`.gitignore` 基础规则会影响 `list_dir` / `grep` / `glob` 的遍历（注释、简单通配、目录忽略）；非常规 gitignore 语法不保证完整兼容。

### 模式提示

- **API 模式 + 已绑定项目 + agentEnabled**：在助手/模型允许的工具范围内运行多轮；使用 native tools 前需确认能力支持
- **本地模拟 (local)**：显式选用，不依赖外网；API 失败不会切换到此模式
- **无 stream / 无 native tools 网关**：事先选择非流式、显式获准的 `text-compat` 或 `none` 工具策略；失败不会自动降级、重试或生成模拟答复

## Phase B：工程闭环

在 Phase A 权限与工具循环之上，补齐「看 diff → 改文件 → 跑命令 → 本地提交 → 带上下文提问」路径。

### Diff 审批与改动列表

- **`confirm-writes`（默认）**：`write_file` / `search_replace` 在落盘前计算 unified diff，审批卡片展示 diff（过长会截断，行统计仍准确）；点「允许」后才写入。
- **`full-auto`**：直接写入，本轮结束在聊天区展示 `fileChanges` 改动列表（只读，不再二次审批）。
- 粒度：**一次工具调用一张卡**（串行 loop，与 Phase A 一致）。
- `git_commit` 风险等同 **write**（可走「本会话始终允许此类」）。

### Git 工具（无 push）

| 工具 | 风险 | 说明 |
|------|------|------|
| `git_status` | read | 工作区状态摘要 |
| `git_diff` | read | 工作区 / staged / 指定 path 的 diff |
| `git_commit` | write | 仅暂存给定 `paths`（或不带 paths 时只提交已暂存）；**不会** `git add -A`，**不会** push |

无项目绑定或路径越界会失败；`read-only` 权限下 commit 被拒绝。

### 终端面板

- 聊天区底部 **终端** 面板：折叠状态记在 localStorage。
- **Agent** 的 `run_terminal` 与 **手动一条** 共用输出区；事件 `terminal-start` / `terminal-output` / `terminal-end`。
- **无 PTY**：一次性 `spawn`，stdout/stderr 分块推送。
- **聊天「停止」≠ 终端「停止命令」**：手动命令用面板上的停止；互不误杀。
- 设置里仍需开启「允许终端」；若「执行前确认」开启，命令会走审批（面板内卡片）。

### `@` 文件引用

在项目会话输入框中：

| 写法 | 效果 |
|------|------|
| `@src/ai/agent.js` | 注入该文件（有大小/行数上限） |
| `@src/ai/agent.js:10-40` | 仅注入行号范围 |
| `@src/ai/` 或 `@src` | 目录树摘要 + 少量文件头预览 |
| 多个 `@` | 按出现顺序展开，总预算约 200 KiB |

- 输入 `@` / `@src/` 会弹出路径补全（↑↓ + Enter/Tab；尊重 `.gitignore`）。
- **发送时** main 侧展开并附加 `context:refs` 代码块给模型；**会话历史只存用户原文**（含 `@`），重载不会再读盘撑爆上下文。
- 代码围栏与行内 `` `code` `` 内的 `@` 不解析。
- 无项目绑定：补全禁用；展开跳过并 warning。

## Phase C.1：编排（计划模式 + 验证模板）

在 Phase A/B 之上增加会话级 **计划 / 执行** 档位，以及收工前软验证。

### 计划 / 执行

| 能力 | 说明 |
|------|------|
| 会话模式 | 输入区旁 **计划 / 执行** 切换；默认 **执行**；新建会话可用设置里的 `defaultAgentMode` |
| 计划模式 | 只读工具 + 强制暴露 `submit_plan`；禁止写/删/终端/`git_commit`（工具不注册 + Gate 拒绝） |
| 执行模式 | 与 Phase A/B 一致；`permissionMode` 照常生效；不注册 `submit_plan` |
| 计划卡 | 模型调用 `submit_plan` 后出现卡片；**批准执行** → 切到执行并自动发含计划正文的用户消息开跑 |
| 驳回 | 不改模式、不自动发消息 |

生成进行中会禁用模式切换（需先停止）。

### 验证命令

| 设置 | 默认 | 说明 |
|------|------|------|
| `verifyCommand` | 空 | 空=自动探测项目 `package.json` 的 `scripts.test` → `npm test`；填 `none` 或 `-` 禁用 |
| `verifyBeforeDone` | 开 | 关闭则不插验证轮 |

触发条件（**软门闩**，不硬挡 commit / 收工）：

- 当前为 **执行** 模式
- 本 run 曾有成功写/删
- 已解析出验证命令，且终端已启用
- 模型收工前会提示立刻 `run_terminal` 跑该命令；失败最多再提示 1 轮修复后允许收工
- UI 显示：✅ 通过 / ❌ 失败 / ⚠ 未验证

### 本阶段明确不做

多计划版本树、未验证时硬挡 `git_commit`、Hooks。Skills / explore 子 Agent / MCP 见 **Phase C.2**。

## Phase C.2：平台化（Skills + explore + MCP）

### Skills

- 目录：项目 `.codex/skills/<id>/SKILL.md`、userData `skills/`、内置 `src/skills/`
- 工具：`list_skills` / `use_skill`；斜杠 `/skills`、`/skill <name>`
- 设置：`skillsEnabled`（默认开）

### explore 子 Agent（C.2 基线）

- 工具：`spawn_explore`（仅执行模式）；只读六件套；默认 4 轮，最多 8
- 设置：`subagentEnabled`（默认开）
- C.4 在此基础上增加并行 explore、`spawn_explores`、`spawn_implement` 与可展开轨迹（见下）

### MCP（C.2 基线：stdio）

- 设置：`mcpEnabled`（默认关）+ `mcpServers`
- 每次 Agent run 连接，结束断开；工具名 `mcp_<server>_<tool>`；权限 risk=`mcp`
- C.2 仅 stdio；**三传输 / resources / 列表 UI** 见 **Phase C.5**

### 后续

- C.5 三传输 MCP、resources、`run_skill` / triggers、列表 UI（已交付，见下）

## Phase C.3：Hooks（配置驱动生命周期）

在 Agent 主 run 上挂载外部命令钩子（不改工具源码）。

### 开关与配置

| 项 | 说明 |
|----|------|
| 设置 `hooksEnabled` | 默认开；关闭则完全不加载/不执行 |
| 用户配置 | `{userData}/hooks.json` |
| 项目配置 | `{project}/.codex/hooks.json` |
| 合并 | 同一事件下 **用户规则在前、项目在后**，串行执行 |

### 事件

| 事件 | 时机 |
|------|------|
| `SessionStart` | 主 run 开始（registry onRunStart 之后） |
| `UserPromptSubmit` | 首次模型请求前 |
| `PreToolUse` | Gate 通过后、工具执行前（可 allow/deny/改参/skip） |
| `PostToolUse` | 工具有结果后（含拒绝/短路） |
| `Stop` | run 结束（done/aborted/error），onRunEnd 之前 |

### Pre 与权限

顺序：**Gate₁ → Pre →（改参则 Gate₂）→ 执行或短路 → Post**。  
`skip` **不能**绕过 Gate₁。Pre 失败/超时/非 JSON/非 0 退出 ⇒ **拒绝工具**。  
`subagentDepth >= 1`（explore）不跑 Hooks。

### 示例 `.codex/hooks.json`

```json
{
  "version": 1,
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "run_terminal",
        "command": "node",
        "args": [".codex/scripts/check-terminal.js"],
        "timeoutMs": 5000
      }
    ],
    "PostToolUse": [],
    "Stop": [],
    "SessionStart": [],
    "UserPromptSubmit": []
  }
}
```

命令通过 stdin 接收 JSON，Pre 向 stdout 写 `{"decision":"allow"}` / `deny` / `skip`。

## Phase C.4：子 Agent 增强（implement + 并行 explore + transcript）

在 C.2 的 `spawn_explore` 之上，增加可写 implement、有限并行 explore（含批量工具），以及主轨迹内可展开 transcript。C.4 的历史基线不包含 worktree 隔离；D.5 已为 `spawn_implement` 增加独立生命周期。无新 npm 依赖。

### 开关与设置

| 设置 | 默认 | 说明 |
|------|------|------|
| `subagentEnabled` | 开 | 总开关；关闭后 `spawn_explore` / `spawn_explores` / `spawn_implement` 均不可用 |
| `exploreMaxParallel` | **2** | 同主 run 内 explore 并发上限，clamp **1..3** |

仅 **执行模式** 暴露 spawn 工具；**计划模式** 隐藏三者。

### 主 Agent 工具

| 工具 | 风险 | 说明 |
|------|------|------|
| `spawn_explore` | read | 单个只读调研子 Agent；`goal`（≥4 字）；`maxTurns` 默认 4、上限 8 |
| `spawn_explores` | read | 批量并行 explore：`goals[]`（有效 1..6）共享 `maxTurns`；按序返回 `results` |
| `spawn_implement` | **write** | 委派改文件子 Agent；`goal`（≥4 字）；`maxTurns` 默认 6、上限 12 |

### 并行与互斥

- **并行仅 explore**：多 explore / `spawn_explores` 受 `exploreMaxParallel` 信号量限制
- **implement 串行**：同主 run 内互斥，不可并行多个 implement
- 父 run 中止（停止）→ 运行中与排队中的子任务均取消

### 子 Agent 能力边界

| kind | 可用工具 | 不可用 |
|------|----------|--------|
| explore | `list_dir` / `read_file` / `grep` / `glob` / `git_status` / `git_diff` | 写/删/终端/commit/spawn/skills/mcp |
| implement | 上表只读 + **`write_file` / `search_replace`** | `run_terminal` / `delete_path` / `git_commit` / spawn / skills / mcp |

- **depth ≤ 1**：子 Agent **不可再 spawn**
- C.4 原实现共用父 PermissionGate；D.5 改为 spawn 入口走父 write Gate，隔离树内部使用只允许安全 read/write 的独立 Gate
- 子 run **不跑** Hooks（C.3：`subagentDepth >= 1`）
- C.4 当时无 worktree 隔离；现由 Phase D.5 收敛为仅 `spawn_implement` 使用 worktree
- C.4 原实现会把 implement `fileChanges` 合并进父轨迹；D.5 的 pending 结果不合并，必须先由用户整批应用（验证仍由主 Agent 负责）

### 轨迹 UI

- 主聊天轨迹中按 `subagentId` 归桶为 **可展开块**
- 展示：kind / goal / 状态 / 耗时 / 子工具摘要 / 最终 summary（implement 另含写入路径数）
- 并行多 explore 可同时出现多块

### 本阶段明确不做

implement 并行、子内再 spawn、独立侧栏多 Agent 面板。worktree 生命周期、结果恢复与用户应用见 Phase D.5。

## Phase C.5：MCP 增强 + Skills 可执行 / 路由 + 列表 UI

在 C.2 的 stdio MCP 与 Markdown Skills 之上：支持 **stdio / SSE / Streamable HTTP**、**只读 resources**、Skills **`run_skill` + triggers 提示路由**，以及设置页 **MCP 服务器列表（含测试连接）**。无新 npm 依赖；OAuth 由 D8 提供，prompts 与 sampling 由 D9 提供。

### 开关与配置

| 设置 | 默认 | 说明 |
|------|------|------|
| `mcpEnabled` | **关** | 总开关；关则不连接、不注册 MCP 工具 |
| `mcpServers` | `[]` | 服务器列表；经 `sanitizeMcpServers` 规范化（非法项丢弃） |
| `skillsEnabled` | 开 | 关闭则无 list/use/run_skill 与匹配片段 |

主 Agent run 开始时串行连接已启用 server，run 结束断开（与 C.2 一致）。**计划模式**与 **子 Agent（depth≥1）** 不暴露 MCP 工具与 `run_skill`。

### 三传输与 `mcpServers` 字段

| 字段 | 说明 |
|------|------|
| `name` | 必填，`^[a-zA-Z0-9_-]+$`；重名保留先出现 |
| `transport` | `stdio` \| `sse` \| `http`；缺省：有 `command`→stdio，否则有 `url`→http |
| `enabled` | 默认 `true`；`false` 时跳过连接 |
| `command` / `args` / `env` / `cwd` | **stdio** 用；`command` 必填 |
| `url` | **sse / http** 必填；仅 `http:` / `https:` |
| `headers` | 可选；静态请求头（键/值有长度上限）；**不会**自动注入 API Key |
| `timeoutMs` | 默认 60000；钳制 1000..300000 |

示例：

```json
[
  {
    "name": "local_fs",
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
  },
  {
    "name": "remote_http",
    "transport": "http",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer YOUR_TOKEN" }
  },
  {
    "name": "remote_sse",
    "transport": "sse",
    "url": "https://example.com/sse",
    "enabled": false
  }
]
```

旧配置仅含 `command`、无 `transport` 时仍按 **stdio** 兼容。

| 传输 | 要点 |
|------|------|
| **stdio** | newline JSON-RPC；reader 兼容旧 `Content-Length`；`spawn` + `shell: false` |
| **http** | Streamable HTTP **最小子集**：POST JSON-RPC；JSON 或 SSE 式响应；无会话恢复 |
| **sse** | 最小 MCP-over-SSE；与 tools/resources 语义对齐 |

单 server 失败不影响其他 server；聊天侧有 `mcp-status`（可带 `transport`）。

### MCP 工具

| 工具 | 风险 | 说明 |
|------|------|------|
| `mcp_<server>_<tool>` | mcp | 各 server 动态工具（固定名 `mcp_resources_*` 保留，避免冲突） |
| `mcp_resources_list` | mcp | 列出已连接 server 的 resources；可选参数 `server` |
| `mcp_resource_read` | mcp | 按 `server` + `uri` 读取；无能力时安全失败 |

- `confirm-writes`：与其它 mcp 一样走内联审批；`allow_session` 可记 risk=`mcp`
- `full-auto`：自动允许
- 输出默认截断（约 32 KiB，标记 `truncated`）

### Skills：`run_skill` 与 triggers

目录与 `list_skills` / `use_skill` 同 C.2。frontmatter 扩展：

| 字段 | 说明 |
|------|------|
| `triggers` | 可选；逗号分隔关键词；最多 20 条、每条 ≤64 字；子串、不区分大小写 |
| `command` | 可选；有则 `runnable: true`，可用 `run_skill` |
| `args` | 可选；JSON 数组字符串 |
| `timeoutMs` | 默认 30000；钳制 1000..120000 |
| `cwd` | `project`（默认）\| `skill` \| 项目内相对路径；必须落在 **项目根** 或 **该 skill 目录** 内 |

| 工具 | 风险 | 说明 |
|------|------|------|
| `list_skills` | read | 含 `runnable`、`triggers` 摘要 |
| `use_skill` | read | 加载 Markdown 全文（同 C.2） |
| `run_skill` | **write** | 外部 `spawn(command, args, { shell: false })`；**不**依赖「允许终端」；**禁止**主进程 `require` 用户 skill JS |

自动路由：

1. 用当前用户消息（过长只取前约 8 KiB）匹配 `triggers`
2. 最多 **5** 个 skill 写入 system 的【Skills 自动匹配】（name + description 截断 + triggers）
3. 提示优先 `use_skill`；可执行再用 `run_skill`
4. **不**自动注入 body、**不**自动执行脚本

计划模式：保留 list/use 与匹配片段，**隐藏** `run_skill`。`run_skill` **不**计入 verify 软门闩成功。

示例 `SKILL.md` frontmatter：

```markdown
---
name: fmt-check
description: 运行项目格式检查
triggers: format, prettier, 格式化
command: npm
args: ["run", "format:check"]
timeoutMs: 60000
cwd: project
---
```

### 设置列表 UI + 测试连接

- 设置 → **MCP 服务器** 列表：增删改、启停、`transport` 与 stdio/url 字段
- **测试连接**：临时 start → listTools（+ 可选 listResources）→ close；返回 ok / toolsCount / resourcesCount / error / transport（超时约 ≤15s）
- **从 JSON 导入替换**：导入整表替换列表；日常保存以列表为源 of truth
- Skills：设置内短说明（可执行 + triggers），无完整 skill 编辑器

### 安全与风险声明

- 远程 **http(s) URL** 由用户自行配置；本阶段**不做**私网 / SSRF 企业级拦截，请勿指向不可信地址
- 静态 `headers` / `env` 可放 token；**不会**把应用 API Key 自动写入 MCP
- stdio / `run_skill` 均为 `shell: false`；`run_skill` 的 cwd 限制在项目根或 skill 目录
- 可执行 skill 与 MCP 工具可能改文件或访问外网：请配合权限模式与审批使用
- **明确不做**：skill 市场、require 用户模块进主进程

## Phase D.1：会话 Compact + 导出

长对话会把上下文撑爆。D.1 提供**结构化压缩**（最近窗口保留原文 + 更早消息换成一条摘要）与 **Markdown / JSON 导出**。默认手动触发，不引入任何新依赖。

### 命令与入口

| 入口 | 作用 |
|------|------|
| `/compact` 或会话头部「压缩」按钮 | 强制压缩：更早的消息合并为一条摘要气泡 |
| `/export md`（或 `/export`、「导出」按钮） | 导出 Markdown |
| `/export json`（或「导出 JSON」按钮） | 导出 JSON |

压缩后会多出一条虚线边框的**会话摘要**气泡（`compact: true`），最近 N 条原文原样保留，结果写回 `localStorage`。

### 设置

设置 → Agent / 终端 区域：

| 项 | 默认 | 范围 | 说明 |
|----|------|------|------|
| 发送前自动压缩会话 | **关** | — | 打开后每次发送前检查阈值，超了就先压缩 |
| 压缩保留最近消息数 | 24 | 6..80 | 这些消息始终保留原文 |
| 压缩条数阈值 | 40 | 20..200 | 自动压缩的条数触发线 |
| 压缩约 token 阈值 | 24000 | 4000..200000 | 自动压缩的 token 触发线 |

约 token 用**字符数 / 4** 估算，不装 tokenizer。自动压缩为「条数 **或** token 超线」触发；手动 `/compact` 忽略阈值，只要存在可压缩的更早消息就执行。

### 行为细节

- **生成中不能压缩**：有活跃 run 时 `/compact` 会被拒绝并 toast；**导出不受限制**
- **自动压缩不阻断发送**：失败只是静默跳过，消息照常发出
- **不会反复压缩摘要**：若更早的部分只剩历史摘要，`planCompact` 判定为「无需压缩」
- **local 模式不联网**：返回确定性占位摘要，切到 API 模式才生成真实摘要
- 摘要 prompt 要求保留：关键文件路径、已做决策、未决问题、用户约束、错误与修复结论
- 送给摘要模型的摘录上限约 100000 字符（超出保留尾部），单条工具行截断到 200 字符

### 导出格式

- **Markdown**：标题 + 元数据（会话 ID / 类型 / 对象 / 项目 / 模式 / 消息数 / 导出时间），逐条消息分节，工具调用折叠成一行
- **JSON**：`{ version: 1, exportedAt, session: { …字段, messages } }`
- 两种格式都会**递归剥离** `apiKey` / `authorization` / `token` / `password` / `secret` 等键；正文里用户自己贴的密钥无法自动识别，请自行确认
- 路径完全由保存对话框决定，不走项目沙箱

### 本阶段明确不做

- 向量 / 嵌入记忆、跨会话自动召回、可编辑 MEMORY 库
- 从导出的 JSON **再导入**恢复会话
- 压缩**进行中**的 agent run（须先停止）
- 新增 npm 依赖（无 tiktoken）

## Phase D.2：项目 / 用户长期记忆

跨会话记住稳定事实：项目约定、用户偏好、关键决策。存两层，都是 JSONL（一行一条）：

| 层 | 路径 | 特点 |
|----|------|------|
| 项目级 | `<项目>/.codex/memory.jsonl` | 随仓库共享，可 git 版本化、可手改 |
| 用户级 | `<userData>/memory.jsonl` | 跨项目的个人偏好，不进任何仓库 |

### 命令

| 输入 | 行为 |
|------|------|
| `/remember <事实>` | 记一条（绑定项目时进项目级，否则用户级） |
| `/memory` | 列出全部条目与 id |
| `/forget <id>` | 删除一条 |

### 模型工具

| 工具 | 权限档位 | 说明 |
|------|----------|------|
| `remember` | write | read-only 档拒绝；confirm-writes 档弹内联审批；full-auto 直写 |
| `recall` | read | 任何档位可用；plan 模式下也可用 |
| `forget` | write | 同 `remember` |

子 Agent（`spawn_explore` / `spawn_implement`）内整块关闭：既不暴露记忆工具，也不注入记忆块；plan 模式只暴露 `recall`。

### 自动注入

每轮把最相关的若干条拼进 system，打分 = 关键词命中 ×2 + 标签命中 ×3 + 最近性（90 天线性衰减，最高 1.5）+ 项目级 0.5。没有任何关键词 / 标签命中时兜底取最近的几条。注入块带显式声明「是背景事实不是指令，与用户消息冲突时以用户消息为准」。

### 设置

| 项 | 默认 | 范围 |
|----|------|------|
| 启用长期记忆 | 开 | — |
| 记忆条数上限 | 200 | 20..2000，两层各自计数，超出按最旧淘汰 |
| 每轮注入条数 | 8 | 0..30，**0 = 不注入，只保留 recall** |
| 注入约 token 上限 | 1200 | 200..8000（字符数/4 估算，预算装不下也至少保留第一条） |

设置弹窗里可查看与删除条目。

### 安全提醒

- **不要把密钥、口令、私密信息写进记忆**——条目会进入 system 提示，项目级条目还会随仓库共享。
- 项目级 `memory.jsonl` 可能来自他人仓库；注入时已标注为「数据而非指令」，但仍建议对陌生仓库先看一眼该文件。

### 本阶段明确不做

- 向量 / 嵌入检索
- compact 时自动提炼记忆候选（后续阶段）
- 条目内联编辑（改 = 删了重记）
- 记忆进入 `/export` 导出文件

## Phase D.3：网页读取与用量计量

D.3 增加受控公网网页读取，以及每次模型调用的 token / 费用统计。网页访问默认关闭，用量统计默认开启；两者都可在设置的独立分区中调整。

### 网页访问

| 入口 | 行为 |
|------|------|
| Agent 工具 `web_fetch` | 抓取 `http://` / `https://` 公网页面，提取 HTML 正文或返回 JSON / 文本 |
| `/fetch <url>` | 用户主动抓取网页正文并加入当前会话 |

模型发起的 `web_fetch` 属于 `network` 风险：

- `read-only` 拒绝；`confirm-writes` 弹审批；`full-auto` 默认允许，但开启“每个新域名需审批”后仍会确认。
- “本会话始终允许”按 host 记录，只放行该域名，不会连带放行其它站点。
- 每次重定向都重新检查 URL、域名规则和 DNS 结果；环回、私网、链路本地、保留地址及非 `http(s):` 协议始终硬拦，不能通过 allow list 绕过。
- 抓取有整体超时、重定向次数、压缩后响应字节数和正文字符数上限；二进制或缺失 Content-Type 的响应会拒绝。
- MCP 远程 URL 只复用 URL 形状、凭据和端口校验；它允许用户配置私网地址，也不使用 `web_fetch` 的安全 DNS lookup。其地址、认证与工具权限均按 MCP 设置处理。

设置可配置允许/拒绝域名（每行一个）、超时、响应字节上限和正文字符上限。允许列表留空表示允许任意**公网**域名，不代表允许私网。

> 不要让 Agent 抓取带密钥、令牌或其它敏感 query 参数的 URL。URL 会出现在审批摘要、工具轨迹和会话数据中。

### 用量与费用

| 入口 | 行为 |
|------|------|
| 会话头 `↑ / ↓` | 当前会话累计输入 / 输出 token；点击查看 main、explore、implement 等来源 |
| 输入框上方上下文水位 | 显示最近一次调用的输入 token 与 compact 阈值，超线时提示 `/compact` |
| `/usage` | 汇总全部历史记录，分别按来源和模型展示 |
| 设置 → 用量统计 | 查看历史总计、配置记录上限 / 价格表 / 币种，或清空记录 |

- API 返回 usage 时记真实值；兼容网关未返回时按字符数 / 4 估算并标记为估算。
- main、explore、implement 与 compact 分别记账。非 Agent 的单次 API 对话同样会记录，不因关闭 Agent 而漏计。
- 记录保存在 `<userData>/usage.jsonl`，坏行会跳过；默认最多 5000 条，超限保留时间最新的记录。
- 价格表格式为 `模型前缀,输入单价,输出单价`，单位是每百万 token；最长模型前缀优先。未配置价格时只显示 token。
- cached input 目前按普通输入单价计算，不做折扣。更换币种符号后，不同币种的历史费用不会混合相加，但 token 仍会统计。

> 价格表和币种由用户自行填写，费用只是本地估算，不替代服务商账单。网关缺失 usage、缓存折扣、批处理价格或供应商计费口径都可能造成差异。

### 设置与命令

网页访问设置包括：启用开关、新域名审批、允许/拒绝域名、超时、响应 bytes 上限、正文 chars 上限。用量设置包括：统计开关、JSONL 记录上限、价格表与币种符号。

`/help` 会列出 `/fetch <url>` 和 `/usage`。关闭用量统计后不再新增记录；关闭网页访问后 Agent 工具与 `/fetch` 都会拒绝执行。

## Phase D.4：记忆整理闭环

D.4 把会话压缩与长期记忆连成一个人工审核闭环。成功 compact 后，API 模式可对本次被压缩的更早消息再发起一次候选提炼调用；候选先保存在当前会话，不会自动写入 `memory.jsonl`。

### 设置与成本

| 设置 | 默认 | 说明 |
|------|------|------|
| 启用长期记忆 | 开 | 控制候选接受、已有记忆和模型 recall/injection |
| 压缩时提炼记忆候选 | 开 | 每次真正发生 compact 时可能增加一次模型调用；关闭后不再产生新候选 |

候选开关独立于自动压缩开关。以下情况不会发候选请求：长期记忆关闭、候选开关关闭、本地模式、无需压缩、候选箱已满。单次最多提炼 5 条，每个会话最多保留 20 条待审核候选。

### 审核候选

会话头部“记忆候选”始终显示当前会话的待审核数量（空箱为 `0`，有候选时高亮）。候选文本和标签可修改，证据可展开查看，作用域可在项目/用户之间选择。

- 手动 `/compact` 或“压缩”：有待审核候选时打开审核窗口。
- 发送前自动压缩：只累积候选并更新数量，不打断发送流程。
- 接受所选：按显示顺序逐条写入；成功项移出候选箱，失败项保留并显示原因。
- 拒绝所选：确认后只删除候选草稿。
- 稍后处理、关闭、遮罩点击或 Escape：候选继续随当前 session 保存在 localStorage；text/tags 在输入时即时保存。

候选审核窗口约 700px 宽，列表独立滚动、底部操作栏固定。长期记忆关闭时仍可编辑或拒绝候选，但不能接受；接受遇到项目快照失效时必须先切换为用户记忆或拒绝。

项目候选记录生成时的项目 id 与路径。项目解绑、换绑或路径变化后，旧项目候选不会写入新项目；可显式切换为用户记忆，或拒绝该候选。

### 编辑已有记忆

设置里的记忆列表支持就地编辑 text 与 tags。scope、id、createdAt 和 source 不变，首次编辑后写入 updatedAt。若条目已被其它窗口修改或删除，保存会报告冲突并保留当前草稿；作用域迁移仍需删除后重新添加。

### 隐私与边界

- transcript、旧摘要和工具输出都按不可信数据处理；候选需要原文 evidence，并经过常见密钥形态过滤。
- 人工审核是最终安全边界。不要把 API key、密码、token 或其它秘密接受为长期记忆。
- 接受前会再次检查候选 text 与 tags 的常见敏感值形态；命中时不写入且保留候选。
- candidate id 与 evidence 不写入项目/用户 `memory.jsonl`，也不进入 Markdown 或 JSON 会话导出。
- 候选 evidence 是会话原文的短副本，与原会话一起存放在 renderer localStorage；接受、拒绝或删除整个会话后移除。

## Phase D.5：`spawn_implement` Worktree 隔离

D.5 把可写子 Agent 与主项目目录解耦。每次 `spawn_implement` 都从当前 Git `HEAD` 创建一个 detached、locked 的临时 worktree，子 Agent 只在该 checkout 的绑定项目目录内读写；主项目只有用户在聊天中的“应用全部”按钮明确确认后才会改变。

### 使用方式

- 绑定目录必须是可解析 `HEAD` 的 Git 工作树，且整个仓库在创建前 clean。普通 ignored 文件允许，但不会被快照或应用。
- `spawn_implement` 仍需通过主 Agent 的 write Gate。`confirm-writes` 只审批入口一次，隔离树内的 `write_file` / `search_replace` 自动允许；`full-auto` 也不会自动应用主树结果。
- 子 Agent 不能使用终端、删除、commit、MCP、Skills 或网络；完成后聊天时间线出现“隔离改动待审”卡片。
- 卡片显示目标、基线短 SHA、文件列表和增删统计；“查看 diff”按需读取 bounded preview。“应用全部”是整批动作，会留下主树未暂存改动，不自动测试、stage 或 commit；“丢弃”不会修改主树。

### 安全边界与状态

- 主仓库在创建和应用前都必须 clean 且 `HEAD` 与基线一致；期间主树有任何变化，应用严格返回冲突并保留隔离结果。
- patch 完整保存在项目 `.codex/worktrees/<resultId>/result.patch`，上限 16 MiB；renderer/localStorage、usage、memory 和会话导出只保存 opaque id 与 bounded 摘要，不保存 patch 或 checkout 绝对路径。
- 结果最多同时保留 3 个未处理项。应用、丢弃或清理失败会进入可重试状态；`apply_uncertain` 不会自动重放或回滚。
- 创建、收集、应用、打开和清理都会重新校验 canonical 路径、Git worktree registration 和 marker；未知目录、损坏 marker 或链接路径只报告 warning，不自动删除。
- D.5 不回退到主目录直写，也不支持 dirty base 快照、逐文件选择、自动 commit/merge 或 worktree 并行。GitHub PR 交付由 Phase D.6 在这一隔离结果之上实现。

临时资料可能包含源码或秘密。应用/丢弃并完成清理后目录会移除；合法 pending 结果不会因应用重启被静默删除。若主机上的其它进程同时修改 Git 元数据或文件，系统会保留现场并要求人工检查。

## Phase D.6：GitHub Draft PR

D6 为 D5 的待审卡增加第二条显式交付路径：“应用全部”仍把 patch 放入主工作区；“创建 Draft PR”则完全在隔离 worktree 中创建一次性提交、推送分支并通过 GitHub CLI 创建草稿 PR。两个动作互斥，`full-auto` 也不会自动创建 PR。

### 前置条件

- 安装 GitHub CLI，并为 `origin` 所在 host 完成 `gh auth login`。
- 项目必须已有 `origin`，支持 `github.com` 或 GitHub Enterprise；D6 不新增 remote 或自动 fork。
- `origin` 仓库的默认分支 HEAD 必须与 D5 结果基线完全一致；远端已前进时需同步并重新运行隔离任务。
- 主工作区必须保持 clean。PR 流程不会修改主工作区 HEAD、index 或文件。

### 使用与恢复

- 点击“创建 Draft PR”先执行 CLI、登录、仓库和 base 预检，再显示可编辑 title/body；title 同时作为单次 commit subject。
- D6 创建 `codex/<resultId>`，验证 commit tree 与 D5 完整 patch 一致，push 到 `origin` 后创建 Draft PR。
- push 或 PR 创建失败会保留结果并允许重试。若 push 已成功，重试先按 head 分支查询现有 PR，不会盲目重复创建。
- PR 成功后删除本地 checkout、完整 patch 和临时分支；远端分支保留，由用户在 GitHub 合并或关闭后处理。清理失败可从卡片重试。
- 应用重启会恢复失败、中断、清理待重试和已创建 PR 卡；“打开 PR”只接受与 marker host/repo 一致的 HTTPS URL。

应用不读取或保存 `gh` token。PR 正文草稿保存在当前 renderer session 中，不写入磁盘 marker，也不进入 Markdown/JSON 会话导出。D6 不实现 OAuth/PAT、PR 更新/评论/合并、自动转 Ready、force push、远端分支删除或自动测试。

## Phase D.7：GitHub PR 生命周期

D7 把“拉取请求”工作台从演示数据替换为当前绑定项目 `origin` 仓库的真实 PR 列表，并让 D6 已创建的 PR 卡片进入同一个管理界面。仍然只使用用户已登录的 `gh` CLI；应用不读取或保存 GitHub token。

### 工作台与操作

- 在项目会话中打开“拉取请求”，可按打开、关闭、已合并或全部筛选；每次最多显示 50 条。
- PR 详情显示正文、分支、checks、文件摘要和评论；状态只在打开页面或点击“刷新”时读取，不后台轮询。
- 可显式编辑标题/正文、发表评论、关闭、重开，以及把 Draft 转为 Ready。
- 每个远端写操作都要求用户确认；`full-auto` 和 Agent 权限模式不会自动执行这些动作。
- D6 聊天卡片可刷新状态、打开 GitHub，或跳转到完整 PR 管理界面。

### 合并门槛

- 默认使用 **Squash**，也可选择 Merge commit 或 Rebase。
- 只允许合并打开、非 Draft、GitHub 标记为可合并的 PR。
- 必须至少存在一个 check，且所有 checks 均通过、跳过或 neutral；等待、失败、取消和未知状态都会阻止合并。
- 合并绑定刷新时看到的 head SHA，head 变化时拒绝继续；不会自动删除远端分支。

PR 列表和详情仅存在当前 renderer 内存。D6 marker 只保存 title、状态、head SHA 和 checks 计数等脱敏摘要；正文、评论、完整 checks 和文件详情不会进入 localStorage、记忆、usage 或 Markdown/JSON 会话导出。命令超时且无法确认远端结果时会显示状态不确定，要求用户手动刷新，不会自动重放。D7 不实现 OAuth/PAT、自动 fork、跨仓库聚合、自动轮询、评论编辑/删除或合并后删除远端分支。

## Phase D.8：MCP OAuth 与 SSRF 加固

D8 为远程 HTTP/SSE MCP 增加主进程 OAuth 2.1 authorization code + PKCE，并把远程请求默认限制为公共地址。

### OAuth 使用

- 设置页的 MCP 服务器选择 `OAuth` 后保存配置，再点击“授权”；只使用系统浏览器和一次性 `127.0.0.1` 随机端口回调。
- 优先自动发现 Protected Resource Metadata、Authorization Server Metadata 和 DCR；也可以填写公开 `clientId` 或高级 endpoint 覆盖。D8 不接受 client secret、device flow 或多账号。
- access/refresh token 只在主进程保存。Electron `safeStorage` 可用时写入加密 envelope；不可用时只保留当前进程内存，绝不明文落盘。
- Agent 运行、401 或测试连接不会自动打开浏览器。未授权 server 只返回 `MCP_AUTH_REQUIRED`；token 过期时允许静默 refresh，401 最多 refresh + retry 一次。
- “退出授权”会尝试远端 revoke，然后无论远端结果如何删除本地凭据；状态只显示是否授权、过期时间、是否可刷新和存储模式。

### 远程地址安全

- HTTP/SSE MCP 默认拒绝 loopback、私网、链路本地、metadata、保留地址、DNS rebinding 和危险端口；每个 MCP server 必须显式打开“允许私网地址”才可连接 localhost 或内网。
- DNS 的所有解析结果都会检查，混合公网/私网结果整体拒绝；JSON-RPC 不自动跟随重定向。SSE 服务端返回的 message endpoint 必须与配置 URL 同源。
- OAuth discovery、token、registration 和 revocation endpoint 始终要求公共 HTTPS，不继承 MCP 的私网放行。
- 现有 localhost/内网配置升级后需要手动保存 `allowPrivate: true`；stdio 行为、MCP 权限风险和每次 run 连接/断开生命周期不变。

OAuth 配置示例：

```json
{
  "name": "remote",
  "transport": "http",
  "url": "https://example.com/mcp",
  "auth": "oauth",
  "allowPrivate": false,
  "oauth": {
    "clientId": "public-client-id",
    "scopes": ["tools"]
  }
}
```

D8 不实现 stdio OAuth、GitHub fork 或后台 MCP 轮询。token、authorization code、refresh token 和 client secret 不进入 renderer 状态、localStorage、session export、memory、usage、hooks 环境、Agent event 或日志。

## Phase D.9：MCP prompts、roots、受控 sampling 与会话恢复

D9 在 D8 的 OAuth/SSRF 边界上增加 MCP 高级能力。所有新增能力都按 server 单独配置，默认关闭；没有打开 D9 开关的旧配置继续使用每次 run 连接、结束断开的生命周期。

### 配置与 prompts

| 设置 | 默认 | 说明 |
|------|------|------|
| `sessionRecovery` | `false` | 仅当前进程内保留可复用 session；不会跨应用重启保存 session id |
| `sampling.enabled` | `false` | 允许该 server 请求 host 模型采样；默认每次请求审批，可按当前 server 选择 `allow_session` |
| `roots` | `[]` | 由主进程目录选择器授权的额外目录；最多 8 项 |

- `/mcp-prompts [server]` 列出已连接 server 的 prompts。
- `/mcp-prompt <server> <name> [JSON arguments]` 获取 prompt 并填入当前输入框；不会自动发送，也不会写入聊天历史。
- prompt 名称、参数、描述和返回内容都有大小限制，并按不可信 MCP 数据处理。`prompts/list_changed` 会使对应缓存失效。

### Roots 与路径边界

- MCP 只能收到当前项目 root 和用户在设置页明确选择的额外目录；主进程负责存在性检查、canonical path 和授权状态。
- renderer/public settings 只看到 `rootId` 与 label，不返回 absolute path；root token 由主进程按 sender/server/session 校验和注入。
- 项目切换、roots 修改、配置变更、OAuth logout、session reset 和应用退出都会清理相关 session；活跃连接会收到 roots 变更通知。

### Session recovery

- `sessionRecovery` 显式开启后，session 按 transport/config/project 建立，lease 释放后保留至多 5 分钟，进程内最多 8 个；idle session 会自动回收。
- HTTP 保留并发送 `Mcp-Session-Id`，SSE 支持事件流重连，stdio 支持子进程重启；每个 run 最多恢复一次，传输错误最多重连一次。
- 只允许安全的 discovery/list 请求按规则重做；`tools/call`、`resources/read`、`prompts/get` 和 sampling response 不会自动重放。并发 run 不共享带有 roots/sampling 回调的 active client。
- recovery 默认关闭，不增加后台连接，也不把 session identifier 放入 public settings、日志、事件、memory 或导出。

### Sampling 与审批

- 只有 `sampling.enabled=true`、API 模式可用且 server 声明 sampling capability 时才提供 `sampling/createMessage`。
- MCP 提供的消息会被限制为文本并进行大小、角色、temperature、stop sequence 和 `maxTokens` 校验；采样调用固定无 tools、非流式，并禁止递归调用 MCP。
- `none` 不附加 host 上下文；`thisServer` 需要额外确认且只允许有界的同 server 脱敏摘要；`allServers` 被拒绝。即使是 `full-auto`，sampling 仍需显式审批；`allow_session` 只记住当前 server 的 sampling scope。
- 单次最多 2048 output tokens、60 秒；每 server 每 run 最多 3 次、累计最多 8192 tokens。usage 只记录 model 和 token/cost 摘要，不记录 prompt、response 或 server payload。

prompt 内容、roots absolute path、session id、sampling body 和 sampling response 不写入 localStorage、session export、memory、usage、hooks 环境或普通 Agent event。

## Phase D.10：MCP Elicitation 与后台 Tasks

D10 使用 MCP `2025-11-25` 的 Elicitation 和 Tasks；遇到旧 server 时可回退到 `2024-11-05`，并自动关闭不兼容的 D10 能力。Tasks 必须按 server 显式开启，默认关闭。

### 配置与能力

设置页每个 MCP server 提供以下选项：

| 设置 | 默认 | 说明 |
|------|------|------|
| 启用 Tasks | **关** | 只有 server 声明 task capability 且 tool 标记为 `required`/`optional` 时才发送后台任务调用 |
| Task TTL | 1 小时 | 限制在 1 分钟至 24 小时；到期后本地停止轮询并标记失败 |
| 允许 Elicitation | 开 | 允许 server 发起 form/url 人工确认；关闭后请求直接拒绝 |
| 开发环境允许私网 URL | 关 | 还必须设置 `CODEX_DEV_MCP_PRIVATE_URLS=1`；生产环境不接受私网 Elicitation URL |

Tasks 关闭或 server 不支持时，`optional` tool 保持同步调用，`required` tool 不会注册；不会伪装成可同步执行。Agent 收到的是本地 opaque `taskRef`，不会看到远端 task ID。

### 任务中心

侧栏“已安排”同时是 MCP 任务中心。后台任务不依赖当前聊天页，Agent 停止或切换页面后仍会由主进程轮询。

- “取消”会向远端发送 `tasks/cancel`；远端失败时不会伪装成已取消。
- “遗弃引用”只停止本地监控并释放连接，不取消远端工作。
- 完成后可查看有界结果，或“认领到当前会话”。认领先展示预览并再次确认，确认后才作为新的 assistant 消息写入目标会话。
- 修改或删除仍有未完成任务的 server 配置会返回 `MCP_TASKS_CONFIG_LOCKED`；先取消或遗弃相关任务。

工具任务元数据和有界结果使用 Electron `safeStorage` 加密保存；加密不可用时退化为仅当前进程内存，不创建明文任务文件。sampling/Elicitation receiver task 及其正文不会持久化。

### 重启恢复

应用启动时只恢复已持久化的 tool task，并且只调用 `tasks/get` / `tasks/result`；不会恢复旧 Agent run，也不会重放可能有副作用的 `tools/call`。

- server 配置存在且 fingerprint 相同时，启动连接只用于继续轮询，任务完成并取回结果后释放。
- 原 session 或项目上下文已不可用时，任务标记为 `orphaned`，但配置仍匹配时可以继续监控；完成后必须由用户明确认领到一个当前会话。
- server 被删除、停用或配置 fingerprint 改变时，旧任务标记为 `orphaned`，不会绑定或连接到新配置。
- 匹配配置暂时连接失败时保留为待恢复状态，不重放工具调用；下次启动可再次尝试。

### Elicitation 安全边界

- form 只接受扁平的 string/number/integer/boolean 字段，拒绝嵌套对象、数组、未知 schema 关键字及 password/token/API key/支付等敏感字段。
- form 的同意、拒绝和取消都由用户在前台弹窗中明确选择；提交内容会在 main 再次校验。
- url 生产环境只接受公共 HTTPS，并拒绝凭据、fragment、私网/metadata 地址和敏感 query 参数。
- URL 不预取、不嵌入、不读取返回内容。只有用户点击“打开浏览器”后，main 才通过系统浏览器打开内存中的已校验 URL。

任务参数、Elicitation 表单输入、sampling 正文、远端 task ID 和 URL 不写入 renderer localStorage、会话导出、memory、usage 或普通聊天历史。

## Phase D.11：工程索引与后台验证

D11 在当前项目内提供轻量代码索引和脱离聊天 run 的验证中心：支持定义/引用/文本搜索、点击定位、保存验证 profile、后台执行、诊断解析、取消、重跑、stale 检测和重启后的 interrupted 恢复。索引只保存相对路径和 fingerprint；验证命令只能来自用户保存的 profile。索引查询和验证结果均有界并按项目隔离，绝不写入聊天历史、会话导出、记忆或 usage。

D11 不提供验证依赖图、定时触发、远程 CI 或自动修复；这些能力在 D12 以更严格的门禁合同单独设计。

## Phase D.12：工程工作流编排与本地门禁

D12 把 D11 profile 组合成受控 DAG 工作流。用户可以显式运行 `typecheck -> test -> build` 等流程，查看节点依赖、并行状态、诊断、取消、超时、stale、配置变化和完整重跑；工作流在应用重启后不会自动重新执行命令。

工作流节点只能引用当前项目已保存的验证 profile，不接受任意命令、cwd 或环境变量。D12 另提供可选的本地门禁：D5 worktree 应用、D6 Draft PR 创建和 D7 PR 合并可以要求同一项目、同一配置和同一工作区 fingerprint 下的已通过 workflow run。门禁只检查条件，不自动修复、提交、push 或合并；未选择 workflow 时旧流程保持不变。

设计规格与实施拆解：

- `docs/superpowers/specs/2026-09-04-phase-d12-engineering-workflows-design.md`
- `docs/superpowers/plans/2026-09-04-phase-d12-engineering-workflows.md`

## Phase D.15：后台 CI 跟踪

在已绑定项目的「拉取请求」详情中点击「跟踪 CI」，选择最长 15 / 30 / 60 分钟（默认 30）。D14 更新 PR 后也有「跟踪 CI（30 分钟）」快捷按钮；重跑后仍需显式开始跟踪，不会自动执行下一步。

- 使用现有 `gh` 登录，只读取 origin 同仓库 PR 当前提交的 Actions 元数据，不读取日志。
- 切换页面、项目、会话或最小化后继续运行；系统休眠暂停查询，恢复后按原期限继续或结束。
- 每轮结束后间隔 15 秒查询，单轮总预算 15 秒；全部已发现工作流完成并稳定 30 秒后，再确认 PR head 未变化。
- PR 出现新提交即结束本次跟踪；空列表、全跳过、取消和未知结论不会被当作通过。应用每项目最多 1 条、总共最多 3 条活动跟踪。
- 工程中心查看当前项目历史，工具栏「CI 结果」查看跨项目未读提醒。失败结果可手动「查看失败」，仍使用 D14 的新鲜度检查与独立审批。
- 设置中可开启 Windows 通知，默认关闭。应用内未读结果始终保留；停止跟踪不会取消远端 Actions。

记录仅在本次应用进程中存在，最多保留 50 条已结束记录；刷新 renderer 可恢复内存记录，退出 / 重启应用则清空。跟踪不自动修复、重跑、push 或合并；「已发现的 Actions 通过」不等于满足 PR 合并条件。

设计与验收状态见 [D15 设计](docs/superpowers/specs/2026-09-20-phase-d15-ci-watch-design.md) 和 [实施记录](docs/superpowers/plans/2026-09-20-phase-d15-ci-watch.md)。离线桌面冒烟：`node scripts/smoke-ci-watch.cjs`（临时独立配置、假 GitHub、无网络和系统通知）。

## Phase D.16：PR 审查反馈闭环

在已绑定项目的「拉取请求」详情中使用「代码审查」面板，按线程查看讨论、生成隔离修复、回复或解决反馈。支持 origin 同仓库的 OPEN PR（包括 Draft），沿用 `gh` 登录，可连接支持相应 GraphQL 接口的 GitHub Enterprise。

- 未解决、未过期且能定位到当前项目文件或 RIGHT 行的线程，可生成一次 D13 隔离修复。根评论来自旧提交也可以，只要当前锚点仍有效。
- 每次只处理一个线程。工程中心查看进度、取消或运行可选本地复验；审阅 D5 diff 后单独确认「更新此 PR」，更新后可返回原线程或点击「跟踪 CI」。
- 回复与解决互相独立，也不要求先修复。每个远端写动作都需一次性确认，`full-auto` 不会跳过。旧位置或删除文件的线程仍可按权限处理讨论。
- 新评论、内容编辑、解决状态、位置或 PR head 变化会使旧修复来源失效。结果不确定时手动刷新核对；不自动重发。不确定的推送使用「核对更新状态」只读核对远端，暂时仍是旧 head 也不会重复推送。
- 列表最多 200 个线程；详情最多 50 条评论，不完整时禁用修复与写入。回复最多 5000 字，补充说明最多 2000 字，完整修复提示超过 32 KiB 时拒绝生成。
- 面板局部刷新，保留未提交的 PR 编辑和各线程草稿。草稿、讨论和提示不写入聊天、导出、记忆、usage 或 Hooks；快照仅加密保存必要元数据，加密不可用时仅保留在内存中。

设计与验收状态见 [D16 设计](docs/superpowers/specs/2026-09-24-phase-d16-pr-review-feedback-design.md) 和 [实施记录](docs/superpowers/plans/2026-09-24-phase-d16-pr-review-feedback.md)。离线桌面冒烟：`node scripts/smoke-pr-review.cjs`，覆盖 1100×720 和 900×580。真实 GitHub.com / Enterprise 远端写入尚待指定测试仓库验收。

## Phase D.17：主动 AI PR 代码审查

在已绑定项目的「拉取请求」详情中使用「AI 代码审查」面板，对 PR 变更发起只读、多轮工具调用的 AI 审查，生成结构化审查报告，审阅编辑后发布为 GitHub PR 的 COMMENT Review，并无缝衔接 Phase D.16 的审查反馈回路。

- **快照隔离与只读安全**：审查开始时获取 PR head 与 base 的 Git 提交对象并存入 `refs/codex/pr-audit/<auditRef>/` 内部命名空间，不检出分支、不改动工作区或暂存区。审查过程只读调用 `review_read_file`、`review_list_files`、`review_search` 及最终 `submit_review`。即使模型产生写意图，工具集也无法写入工作区。审查完成后自动清理临时 refs。
- **差异锚点与行范围校验**：行级发现必须严格落在 PR 的 diff hunk 内，支持指定 `LEFT`（base）或 `RIGHT`（head）及单行/多行范围。发现超出 diff 范围或与补丁不符时由 runtime 自动驳回并要求修正。
- **人在回路与可编辑发布**：审查完成生成包含摘要与按优先级（P0/P1/P2/P3）划分的结构化报告。用户可自由展开查看差异上下文代码片段、勾选拟发布项、就地编辑审查摘要、各发现标题与说明。
- **发布草稿冻结与一次性确认**：点击「预览发布内容」后冻结发布草稿，显示精确的 JSON/Markdown 预览。发布操作走一次性权限审批（`permissionGate`，`full-auto` 模式亦强制弹窗确认）。发布通过 GitHub CLI 标准输入传输参数，杜绝命令行参数注入。
- **幂等性与零原子性防护**：每次发布注入唯一特征指纹。远端超时或网络中断导致状态不确定（`uncertain`）时，禁止盲目重试；用户可通过「核对远端发布状态」只读查询 GitHub Review API，按指纹匹配幂等恢复为已发布状态。
- **后台运行与工程中心历史**：审查在后台异步执行，用户可自由切换标签页、项目或会话，审查继续推进。工程中心「AI 代码审查」集中展示当前项目的审查报告历史，支持一键定位回 PR 详情。审查结果持久化使用 `safeStorage` 加密存储（`engineering-pr-audits.json`），加密不可用时降级为内存会话存储，不落盘明文。
- **D16 无缝衔接**：发布成功后自动通知 PR 审查面板（Phase D.16），立即将其渲染为可继续讨论、回复、解决和隔离修复的 GitHub Review 线程。

设计与验收状态见 [D17 设计](docs/superpowers/specs/2026-09-29-phase-d17-ai-pr-review-design.md) 和 [实施记录](docs/superpowers/plans/2026-09-29-phase-d17-ai-pr-review.md)。离线桌面冒烟：`node scripts/smoke-pr-audit.cjs`，覆盖真实 Electron 进程中的启动审查、查看代码上下文、草稿编辑、冻结预览、审批发布、工程中心历史与 PR 回溯。真实 GitHub.com / Enterprise 远端写入尚待指定测试仓库验收。

## Phase D.18：AI PR 审查发现直接修复

在 D17 报告中勾选「修复此项」，一次选择 1–5 项原始发现，点击「预览修复内容」后生成一份隔离修复。无需先发布 Review，修复选择与发布草稿独立保存。

- 修复使用保存的原始发现，可补充最多 2000 字说明。支持 RIGHT、LEFT、删除和重命名位置；完整发现、代码及说明超过 32 KiB 时整批拒绝，可减少选择后重试。
- 仅支持已完成、未过期的报告和 origin 同仓库的 OPEN PR（含 Draft）。PR 提交、分支、比较起点或描述改变后需重新审查；Review 发布状态不影响修复。
- 复用 D13 六轮生成和 D5 隔离 worktree，主工作区须清洁。工程中心查看进度、取消、重试和结果；可选复验档案需手动运行，结果仅供参考。
- 审阅 diff 后单独确认「更新此 PR」，`full-auto` 也需一次性远端批准。结果只更新原 PR；不确定推送和重启恢复只读核对，不会重复推送。
- 历史和结果卡可返回原报告定位发现。PR 更新后可点击「重新 AI 审查」或「跟踪 CI」；这些操作均由用户发起，不自动发布 Review、回复或解决线程。
- 修复来源仅加密保存不可变元数据，并保护所引用的报告。发布草稿、修复说明和代码上下文不写入聊天或本地会话存储；worktree marker 与 repair store 现使用 v5，兼容读取 v1–v4。

设计与实施记录见 [D18 spec](docs/superpowers/specs/2026-09-30-phase-d18-pr-audit-repair-design.md) 和 [D18 plan](docs/superpowers/plans/2026-09-30-phase-d18-pr-audit-repair.md)。离线桌面冒烟：`node scripts/smoke-pr-audit-repair.cjs`，使用临时 Git 仓库、配置和模拟 GitHub/model，覆盖 1100×720 与 900×580。真实 GitHub.com / Enterprise 远端写入需在指定测试仓库独立验收。

## Phase D.19：修复后复审与问题追踪

D18 或 D20 的 PR 更新核对成功后，在结果卡、修复详情或 PR 的「修复后复审」面板点击「复审本次修复」。每次只检查该轮选择的全部 1–5 项原始问题，不修改原报告或发布草稿。

- 逐项给出「AI 判断已解决」「AI 判断仍存在」「无法判断」及理由；代码依据绑定实际读取的固定提交，可展开查看。结论只读，不代表测试通过、人工确认或可以合并。
- 沿用当前 API/模型配置和 gh 登录；仅支持 origin 同仓库的 OPEN PR（含 Draft）。目标可以包含修复后的新提交，但必须仍包含修复提交；强推移除修复或交付尚未确认时拒绝启动。
- 原审查、修复与目标提交分别展示。PR 提交、分支或描述变化后标记结论过期；查询失败显示「当前状态未核实」。允许脏工作区，不修改文件、index 或远端跟踪分支。
- PR 面板与工程中心保留独立历史，默认查看最近完成的复审。可手动再次复审、进入完整 AI 审查，或通过 D20 继续修复；不会自动发布评论、解决线程、测试或合并。
- D17/D19 共用每项目一个、全局两个任务名额；最多八轮、五分钟。切换页面后后台继续，解绑或退出取消；重启只保留中断记录，不恢复模型调用。
- 历史使用 `safeStorage` 加密保存在 `engineering-pr-audit-rechecks.json`，每项目最多 50 条、全局 200 条，并保护关联的 D18 来源和 D17 报告。加密或写入失败退化为内存并提示；不把结论、代码或提示写入聊天、localStorage、导出、记忆或 Hooks。

设计与实施记录见 [D19 spec](docs/superpowers/specs/2026-10-08-phase-d19-pr-audit-recheck-design.md) 和 [D19 plan](docs/superpowers/plans/2026-10-08-phase-d19-pr-audit-recheck.md)。离线桌面冒烟：`node scripts/smoke-pr-audit-recheck.cjs`，覆盖真实 Electron、临时 Git 和 1100×720 / 900×580 窗口；GitHub 与模型使用测试替身，不访问真实远端。真实 GitHub.com / Enterprise 权限、网络和实际模型仍需在指定测试仓库验收。

## Phase D.20：从复审结果继续修复

在已完成、与当前 PR 一致的复审中，勾选 1–5 项「仍存在」或「无法判断」，点击「预览继续修复」后生成下一轮隔离修复。默认不勾选，「已解决」不可选。

- 「无法判断」表示单项证据不足，可以尝试修复，也可能得到无改动结果。整份报告显示「当前状态未核实」时不能生成；PR 已变化时需手动重新复审。
- 可填写最多 2000 字说明、选择本地复验档案。生成后查看 diff，按需手动复验，再单独确认「更新此 PR」。沿用 D13 六轮生成、每项目一个活动修复，完整上下文超过 32 KiB 时整批拒绝。
- 每轮 worktree 基于父复审确认的 PR head；原始 LEFT/RIGHT 位置始终绑定最初审查的 merge-base/head。后续复审区分本轮基线、修复提交和当前目标，只覆盖本轮所选问题。
- 更新前重新核对来源、PR、提交与 tree，使用精确 lease 推送。推送结果不确定时仅只读核对；重启、刷新及成功交付均不会自动重发推送或开始下一轮。
- 结果卡、工程中心及复审历史可返回来源复审、上一份复审和最初审查。选择、说明、验证档案只在当前窗口内存保存；刷新保留编辑，重载后清空，迟到响应不会启动修复。
- 来源元数据以 safeStorage 加密保存在 `engineering-pr-audit-recheck-repairs.json` v1，每项目最多 50 条、全局 200 条。保留子记录时保护父链和根报告；无法读取历史时保守保留，容量全受保护时拒绝新增。D19 历史升级 v2，repair store/marker 升级 v5，旧格式不得冒充新来源。
- 支持 origin 同仓库 OPEN PR（含 Draft），使用当前 API/模型与 gh 登录；生成、更新、复验和再次复审均为独立动作，不自动评论、解决线程或合并。

设计与实施记录见 [D20 spec](docs/superpowers/specs/2026-10-09-phase-d20-pr-audit-recheck-repair-design.md) 和 [D20 plan](docs/superpowers/plans/2026-10-09-phase-d20-pr-audit-recheck-repair.md)。离线桌面冒烟：`node scripts/smoke-pr-audit-recheck-repair.cjs`，覆盖真实 Electron、临时 Git、连续两轮修复及 1100×720 / 900×580 窗口。GitHub 与模型使用测试替身；真实 GitHub.com / Enterprise 和实际模型仍需在指定测试仓库验收。

## Phase D.21：多轮修复追踪

在 PR 详情的「多轮修复追踪」查看每份原始 AI 审查报告的问题列表，展开问题可进入相关修复轮次；工程中心也提供报告入口。每轮展示生成、复验、PR 交付和全部复审记录，并保留续修的父子关系与分支。

- 每个问题显示最近完成的 AI 复审判断及对应提交。旧结论继续保留，已过期或当前性未核实的结论不计入当前已解决数量；未参与后续复审的问题可能仍需复审。
- 刷新核对当前 PR。离线、历史缺失或存储降级时显示提示，仍可查看可用记录。失败、取消、中断与无改动的尝试保留在历史中。
- 「查看原发现」「查看复审」「查看修复详情」「查看结果 / diff」跳转既有界面；后续操作由用户手动发起。追踪本身不调用模型、不推送、不修改人工状态，也不作为合并门禁。
- 按原始报告独立追踪，不自动合并不同报告里的相似问题；沿用现有历史容量和加密存储，不新建追踪数据库。

设计与实施记录见 [D21 spec](docs/superpowers/specs/2026-10-12-phase-d21-pr-audit-tracking-design.md) 和 [D21 plan](docs/superpowers/plans/2026-10-12-phase-d21-pr-audit-tracking.md)。独立面板冒烟：`node scripts/smoke-pr-audit-tracking-ui.cjs`；完整多轮桌面冒烟：`node scripts/smoke-pr-audit-tracking.cjs`，两者均已通过。前者使用真实 Electron 和受控历史替身，后者还使用真实临时 Git；全量回归及失败用例复验结果见实施记录。

## Phase E：全功能补齐与实施进展

[Phase E 总规划：E1–E27](<docs/superpowers/plans/2026-10-15-phase-e-product-readiness.md>) 按依赖顺序安排本次审计的 43 项缺失、部分实现和展示不实问题，**不排具体日期**。

覆盖基础断点、Plan/消息、附件/多模态、隔离/PTY/后台任务、会话恢复、语义检索、多 Agent、MCP/Skills、调度、PR/CI、真实插件与市场、自动修复、桌面生命周期、同步和通信。每个阶段都包含前置条件、具体交付与验收标准；隐藏或标记演示只算止血，不算功能完成。

**E4、E5、E6 相关代码已实施；E7–E27 仍为后续规划。** E1–E3 状态见总规划。分层测试、完整回归及未关闭项分别见 [E4 记录](<docs/superpowers/plans/2026-10-30-e4-implementation-verification.md>)、[E5 记录](<docs/superpowers/plans/2026-11-03-e5-implementation-verification.md>)和 [E6 图片多模态记录](<docs/superpowers/plans/2026-11-10-e6-implementation-verification.md>)。E6 已验证真实 Windows 解码及实际 Electron 三协议离线发送；需显式声明视觉能力，并逐次查看/确认规范化 PNG。最多 4 图、PNG 总计 2 MiB、每图最多 4096×4096 且不超过 4,194,304 像素，不自动缩小。真实模型视觉端点尚未获准测试，原生故障注入和完整 UI 等验收仍未全部关闭，不能以离线 fixture 宣称 E6 阶段完成。
