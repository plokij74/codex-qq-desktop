# Phase E12：会话导入、分支、全文检索与运行中压缩实施计划（Plan）

- 日期：2026-12-18。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E12 总阶段保持未完成）。
- 设计依据：[E12 Spec](../specs/2026-12-18-phase-e12-session-import-branch-search-runtime-compact-design.md)。所有导出/导入 Schema、附件包上限、分支谱系、全文检索定位、原子 turn 组运行中压缩、归档恢复、重启检查点核对、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E12](2026-10-15-phase-e-product-readiness.md#e12会话导入分支全文检索与运行中压缩)（缺口 G20、G21）；前置 E2（统一消息与任务契约）、E5/E6（受控附件与图片多模态）、E10（通用后台任务与重启恢复）与 E11（运行级预算与用量计量）；为 E13 Checkpoint/撤销、E14 子 Agent 续跑、E20 跨报告问题库、E24 多窗口与 E25 云同步提供可携带、可分支、可查证与可安全恢复的会话底座。
- 静态基线：`097661a6c54f0e1484008c05a4aca62bfaa00ae2`（含工作区既有 E1–E11 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或外部真实模型端点调用授权。

## 1. 固定范围与实施原则

1. **零新增运行时 npm 依赖**：JSON/附件包打包校验、分支克隆、全文检索、原子组运行中压缩、归档存储与检查点核对全部基于 Node 标准库与既有模块实现。
2. **零执行与零权限恢复红线**：导入会话、分支复制、展开/恢复压缩归档与重启检查点恢复，绝不执行其中任何脚本/命令/工具，绝不恢复旧计划批准、旧权限缓存或外部资源访问权。
3. **协议无损与原子边界**：运行中压缩只在 turn 一致性边界执行，严格按原子 turn 组（`assistant(tool_calls)` + 全部对应工具结果）切割，保证三协议下绝不出现孤立 `tool_result` 或缺失结果的 `tool_call`。
4. **附件隐私与受控副本红线**：默认导出维持仅元信息；显式附件包导出与分支克隆仅操作 `attachmentStore` 中 `ready` 的应用自有副本，绝不重读宿主机原始文件。
5. **不确定副作用先核对再续跑**：重启遇到崩溃时处于 `before_execute` 的写文件/终端/Git/远端工具，强制只读核对现场并由用户确认，绝不静默重放或直接发送下一步。
6. **清晰阶段边界**：本阶段不实现 E13 文件回滚 Checkpoint/hunk 应用、E14 子 Agent 续跑、E15 语义向量检索或 E25 云同步。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与既有测试基线（`tests/session-compact.test.js`、`tests/session-export.test.js`、`tests/e2-*.test.js`、`tests/e5-*.test.js`、`tests/e6-*.test.js`、`tests/e10-*.test.js`、`tests/e11-*.test.js`），确认 [session-export.js](../../../src/ai/session-export.js)、[session-compact.js](../../../src/ai/session-compact.js)、[attachment-store.js](../../../src/ai/attachment-store.js)、[message-schema.js](../../../src/ai/message-schema.js) 与 [agent.js](../../../src/ai/agent.js) 当前签名无偏移。
- 复核 [main.js](../../../src/main.js) 中 `session:compact`、`session:export`、`compactAcceptedHistory`、`startForegroundModelRun` 以及 [app.js](../../../src/renderer/app.js) 中 `requestCompact`、`renderLeftDynamic`、`STORAGE_KEY` 的调用点。

### 2.2 任务依赖图

```text
T1 导出 v2 + 两段式 JSON/附件包导入与冲突处理（session-export.js / session-import.js / attachment-store.js）
 ├─ T2 会话复制、任意消息分支与谱系/附件拷贝（session-branch.js / e4-chat-state.js）
 └─ T3 正文与归档全文检索与来源定位引擎（session-search.js）
T4 压缩前归档存储与恢复索引（compact-archive-store.js / session-compact.js / message-schema.js）
 └─ T5 一致性边界运行中压缩与重启运行检查点（runtime-compact.js / run-checkpoint-store.js / agent.js）
     └─ T6 设置项、白名单 IPC、session:event 与 Preload 暴露（settings.js / main.js / preload.js）
         └─ T7 独立前端 UI（e12-session-tools-ui.js）与离线/隔离 Electron 端到端验收归档
```

各任务遵循 `RED → 最小实现 → GREEN`；按模块边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 升级 `session-export.js`（v2 + 受控 `bundle`）、新增 `session-import.js`（两段式校验/预览/提交与冲突处理）、扩展 `attachment-store.js` 受控读写/克隆 | 前置核对 |
| T2 | 新增 `session-branch.js` 并扩展 `e4-chat-state.js` 谱系字段，支持整会话复制与任意消息点分支及独立附件命名空间克隆 | T1 |
| T3 | 新增 `session-search.js`，支持活跃消息/计划/轨迹/附件名/压缩归档全文检索、组合筛选与精确 `locator` | T1（T4 完成后联动归档源） |
| T4 | 新增 `compact-archive-store.js`，扩展 `session-compact.js` 与 `message-schema.js`，实现压缩前脱敏归档、只读查看与受控恢复 | 前置核对 |
| T5 | 新增 `runtime-compact.js` 与 `run-checkpoint-store.js`，接入 `agent.js`，实现原子 turn 组运行中自动/手动压缩、`preservedState` 与重启副作用核对 | T4 |
| T6 | 更新 `settings.js`、`main.js`、`preload.js`，注册 `session:*` 白名单 IPC、独立 `session:event` 与冻结 `window.codex.sessions` | T1、T2、T3、T5 |
| T7 | 新增 `e12-session-tools-ui.js` 并接入前端，完成全链路离线与隔离 Electron 冒烟验收及验证记录归档 | T6 |

## 3. 分任务实施

### T1：版本化导出 v2、受控附件包与两段式导入

**计划新增**：`src/ai/session-import.js`；`tests/e12-session-import-export.test.js`。

**修改已有**：[session-export.js](../../../src/ai/session-export.js)（支持 `version: 2`、`contentFingerprint` 与显式受控 `exportSessionBundle`）、[attachment-store.js](../../../src/ai/attachment-store.js)（新增受控 `exportNamespaceAttachments`、`importBundleAttachments` 与 `cloneNamespaceRecords`，仅访问应用自有副本）。

- **RED**：
  - `version: 1` 与 `version: 2` 导出→导入往返后丢失消息、计划文本、轨迹或附件引用；
  - 坏 JSON、超 24 MiB 文件、含 `__proto__`/`grant`/`ticket`/`apiKey` 字段的导入包未被拒绝或脱敏；
  - 导入的 `proposed`/`executing` 计划未降级为 `expired`，或 `demo-contact` 被升级为 `ai`；
  - 冲突策略（`copy_new_id`/`skip`/`replace`）未按预期生效，或允许 `replace` 覆盖正在运行的活跃会话；
  - 附件包中某项 `sha256` 被篡改、缺失或超限时导致整份会话导入崩溃，而非安全降级为 `corrupt`/`missing`/`unsupported`。
- **最小实现**：
  - 在 `session-export.js` 输出 `version: 2` JSON 与可选 `attachmentBundle`（硬限 ≤ 32 项、≤ 16 MiB 原始字节，全量经 `stripSecrets` + `redactSecrets`）；
  - 在 `session-import.js` 实现有界解析、Schema 校验、指纹计算、短期 `previewId` 签发（5 分钟 TTL + `senderId` 绑定）、冲突检测与安全提交；
  - 在 `attachment-store.js` 实现基于受控 blob 的导出、导入校验与命名空间克隆，不触碰宿主机原文件。
- **GREEN**：`tests/e12-session-import-export.test.js` 与既有 `tests/session-export.test.js`、`tests/e5-*.test.js` 全绿。

### T2：会话复制与任意消息点分支

**计划新增**：`src/ai/session-branch.js`；`tests/e12-session-branch.test.js`。

**修改已有**：[e4-chat-state.js](../../../src/renderer/e4-chat-state.js)（在 `normalizeSession` 中安全保留不可变 `lineage` 字段，拒绝伪造授权字段）。

- **RED**：
  - 从中间消息 `branchAtMessageId` 分支后仍包含该消息之后的记录，或传入不存在的消息 ID 未报 `SESSION_BRANCH_INVALID`；
  - 分支会话继承了原会话的 `proposed`/`executing` 计划、未发送草稿预览票据或活跃运行状态；
  - 分支后删除新分支附件导致原会话附件失效（命名空间未隔离）。
- **最小实现**：
  - 在 `session-branch.js` 实现 `createBranchedSession({ session, mode, branchAtMessageId, title, cloneAttachments })`，截断消息、降级旧计划、写入 `lineage`、调用 `attachmentStore.cloneNamespaceRecords` 独立克隆附件并重写消息内 `attachmentId`。
- **GREEN**：`tests/e12-session-branch.test.js` 与既有 `tests/e4-*.test.js` 全绿。

### T3：正文与压缩归档全文检索引擎

**计划新增**：`src/ai/session-search.js`；`tests/e12-session-search.test.js`。

- **RED**：
  - 仅匹配标题而无法命中消息正文、计划正文、脱敏轨迹摘要、附件名称或压缩前归档原文；
  - 多关键词查询、按 `sessionId`/`projectId`/`role`/`sourceTypes`/时间区间过滤结果不准确；
  - 命中结果缺少可定位的 `locator`（`sessionId`/`messageId`/`source`/`archiveId`/`originalMessageId`/`matchRanges`）；
  - 超大历史或过长查询未做有界截断导致性能退化或内存膨胀。
- **最小实现**：
  - 实现 `searchSessions({ sessions, archivesBySession, query, filters, includeArchives, limit })`：确定性规范化多词 AND 匹配、提取上下文窗口 `snippet` 与 `matchRanges`、合并活跃消息与压缩归档结果并按相关度/时间排序截断（默认上限 100 条）。
- **GREEN**：`tests/e12-session-search.test.js` 全绿。

### T4：压缩前归档存储与受控恢复索引

**计划新增**：`src/ai/compact-archive-store.js`；`tests/e12-compact-archive.test.js`。

**修改已有**：[session-compact.js](../../../src/ai/session-compact.js)（引入确定性 `extractPreservedState` 并在 `applyCompact` 中关联 `compactArchiveId`、`compactMode` 与 `preservedState`）、[message-schema.js](../../../src/ai/message-schema.js)（在 `createMessageV2`/`normalizeMessage`/`projectToStorageJson` 中保留 `compactArchiveId`/`compactMode`/`preservedState`）。

- **RED**：
  - 压缩后原 `older` 消息彻底丢失，无法按 `archiveId` 查看原文或 `preservedState`；
  - 归档文件中残留 `sk-...` 密钥、Bearer Token 或附件原始 base64；
  - 超过单会话条数或全局字节上限时未按最旧记录淘汰；
  - 在会话繁忙或已有新分叉时允许 `replace_if_idle` 破坏性覆盖；
  - 恢复归档后将旧计划保持为 `proposed` 或触发工具执行。
- **最小实现**：
  - 实现 `createCompactArchiveStore({ userDataPath, maxPerSession, maxBytes })`：原子写入 `compact-archives/<sessionId>.json`、全量脱敏、FIFO 配额淘汰、`list`/`get`/`delete` 与 `planArchiveRestore`（`branch_restore` 默认、`replace_if_idle` 严格守卫且所有旧计划降级 `expired`）。
- **GREEN**：`tests/e12-compact-archive.test.js` 与既有 `tests/session-compact.test.js` 全绿。

### T5：一致性边界运行中压缩与重启运行检查点

**计划新增**：`src/ai/runtime-compact.js`、`src/ai/run-checkpoint-store.js`；`tests/e12-runtime-compact-checkpoint.test.js`。

**修改已有**：[agent.js](../../../src/ai/agent.js)（在 `for (let turn = 1; ...)` 的安全 turn 边界接入 `runtime-compact` 评估与执行，并在 turn 边界与高风险工具执行前后上报运行检查点事件）。

- **RED**：
  - 运行中压缩拆断了 `assistant(tool_calls)` 与对应 `role: 'tool'`（或文本工具结果）的配对，导致 OpenAI Chat / Responses / Anthropic 协议校验失败；
  - 压缩丢弃了 `working[0]` 系统指令、未完成计划、审批拒绝记录、附件清单或关联 E10 后台任务；
  - 手动请求运行中压缩在工具执行中途强行截断，而非排队至下一个安全 turn 边界；
  - 运行中压缩绕过 E11 `RunBudgetTracker` 或忽略 `AbortSignal`；
  - 高风险写文件/终端工具执行中崩溃重启后，检查点未标为 `uncertain_side_effect`，或未核对前允许 `resume` 直接发送下一步。
- **最小实现**：
  - 在 `runtime-compact.js` 实现 `groupAtomicTurns(working)`、`shouldTriggerRuntimeCompact(...)` 与 `executeRuntimeCompact(...)`（复用 `generateCompactSummary`、`boundModelChat`、`extractPreservedState` 与 `compactArchiveStore`）；
  - 在 `run-checkpoint-store.js` 实现原子检查点持久化、启动状态降级（`running` → `interrupted` / `uncertain_side_effect`）、纯只读核对器 `reconcileCheckpoint`（核对 Git/目标文件/E10 任务/绑定指纹）与受控恢复上下文生成；
  - 在 `agent.js` turn 边界接入上述钩子，发射 `runtime-compacted` 与检查点更新回调。
- **GREEN**：`tests/e12-runtime-compact-checkpoint.test.js` 与既有 `tests/e4-*.test.js`、`tests/e11-*.test.js` 全绿。

### T6：设置项、主进程白名单 IPC / `session:event` 与 Preload 暴露

**修改已有**：[settings.js](../../../src/ai/settings.js)、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js)。

**计划新增**：`tests/e12-ipc-settings.test.js`。

- **RED**：
  - 新增 `runtimeAutoCompact`/`runtimeCompactThresholdRatio`/`runtimeCompactKeepGroups`/`compactArchiveMax*` 未夹紧或重载丢失；
  - `session:importCommit` 接受过期、已消费或跨窗口的 `previewId`；
  - `session:export (bundle)` 未经显式确认即打包附件，或接受 renderer 传入的宿主机写入路径；
  - `session:requestRuntimeCompact` 未校验活跃 lease 归属；
  - `session:checkpoint:resume` 在未完成只读核对或项目绑定漂移时仍放行；
  - `session:event` 错误混入 `chat:event`。
- **最小实现**：
  - 在 `settings.js` 新增并 clamp 5 项 E12 设置；
  - 在 `main.js` 注册全部 `session:*` 处理器（文件读写走原生 dialog，归属与状态守卫完备），在启动时水合 `run-checkpoint-store` 并将遗留运行标记为中断/不确定，经 `session:event` 推送事件；
  - 在 `preload.js` 暴露冻结命名空间 `window.codex.sessions`（含 `onEvent` 取消订阅），保留 `compactSession`/`exportSession` 兼容别名。
- **GREEN**：`tests/e12-ipc-settings.test.js` 全绿。

### T7：渲染层 UI（`e12-session-tools-ui.js`）与端到端验收归档

**计划新增**：`src/renderer/e12-session-tools-ui.js`；`tests/e12-e2e.test.js`；`scripts/e12-electron-session-lifecycle-smoke.cjs`。

**修改已有**：[index.html](../../../src/renderer/index.html)（预留导入弹窗、全文搜索面板、归档查看抽屉与检查点分流横幅容器）、[app.js](../../../src/renderer/app.js)（接入 `e12-session-tools-ui.js`，区分侧栏标题筛选与全文搜索，允许运行中请求边界压缩，接入消息分支与检查点分流）、[styles.css](../../../src/renderer/styles.css)（导入预览表、搜索高亮、归档抽屉、分支谱系徽章与检查点分流横幅样式）。

- **RED / 检查项**：
  - 侧栏标题筛选仍被标为全文检索，或点击全文搜索结果无法定位/高亮目标消息与归档原文；
  - 渲染导入内容、搜索片段、归档原文或核对报告时存在未转义 `innerHTML`；
  - 运行中点击压缩仍被旧 guard 一刀切拒绝，或归档恢复按钮未标明“不重放工具”；
  - 隔离 Electron 冒烟未覆盖“导出含附件包 → 导入预览与冲突处理 → 消息分支 → 全文搜索与归档定位 → 运行中压缩与查看/恢复归档 → 重启副作用核对与分流”完整闭环。
- **最小实现**：
  - 实现 `e12-session-tools-ui.js`：订阅 `window.codex.sessions.onEvent`，纯 `textContent` 与 DOM 节点构建全部 UI 交互；
  - 补齐 `tests/e12-e2e.test.js` 与 `scripts/e12-electron-session-lifecycle-smoke.cjs`。
- **关联回归与归档**：
  - 运行 E12 全套专项与关联回归（`tests/session-*.test.js`、`tests/e2-*.test.js`、`tests/e5-*.test.js`、`tests/e6-*.test.js`、`tests/e10-*.test.js`、`tests/e11-*.test.js`）；
  - 输出 `docs/superpowers/plans/<date>-e12-implementation-verification.md`，如实记录通过项、证据路径与剩余边界。

## 4. 风险与回退边界

1. **三协议工具配对断裂风险**：不同模型协议（OpenAI Chat / Responses / Anthropic Messages）对 `tool_call` 与 `tool_result` 的相邻性校验极严。T5 必须以 `groupAtomicTurns` 作为唯一切割入口，并用三协议 adapter 真实序列化测试验证任何切割点均不产生非法消息序列。
2. **附件包导入膨胀与恶意输入风险**：外部导入的 JSON 可能包含超大 base64、深度嵌套或伪造内部字段。T1 必须先校验文件字节上限与有界 JSON 节点/深度，拒绝原型污染键，再逐项复验 `sha256` 与 E5/E6/E7 规则，单附件失败安全降级而非破坏整个会话。
3. **运行中压缩与预算/取消竞态风险**：压缩调用本身消耗 token 与时间。T5 必须让运行中压缩共用当前 `RunBudgetTracker` 与 `AbortSignal`；若压缩被取消或失败，原 `working` 数组保持完整不损坏，本轮按明确错误或跳过策略安全收尾。
4. **重启检查点误重放副作用风险**：崩溃发生时无法从本地日志断定外部命令或文件写入是否已落地。T5/T6 必须坚持“存在 `before_execute` 即标 `uncertain_side_effect` → 强制只读核对 → 用户显式确认 → 仅继续未完成步骤”四步门禁，绝不提供一键盲目重放。
5. **与后续阶段边界清晰**：E12 的运行检查点不做文件回滚快照（归 E13）；全文检索不做语义向量召回（归 E15）；导入导出不做云端多设备同步（归 E25）。
