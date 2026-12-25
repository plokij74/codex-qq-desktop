# Phase E13：Checkpoint、撤销、脏基线与细粒度应用实施计划（Plan）

- 日期：2026-12-24。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E13 总阶段保持未完成）。
- 设计依据：[E13 Spec](../specs/2026-12-24-phase-e13-checkpoint-undo-dirty-base-granular-apply-design.md)。所有 File Checkpoint 数据结构、敏感/二进制策略、撤销并发冲突规则、Dirty Base 捕获、多 Hunk 解析与三方合并、Fingerprint 核对、IPC 与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E13](2026-10-15-phase-e-product-readiness.md#e13checkpoint撤销脏基线与细粒度应用)（缺口 G22、G23）；前置 E2（统一消息与任务契约）、E3（权限与 OS 隔离）、E10（通用后台任务与恢复）与 E12（会话分支/运行中压缩与运行检查点）；为 E14 多 worktree 并行实现、E19 跨仓库 PR 协作与 E23 有界自动修复闭环提供安全可回滚、可细粒度应用的文件变更底座。
- 静态基线：`8f499ed041a4acc061556b03b7c0891b9f2aa327`（含工作区既有 E1–E12 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方运行时 npm 依赖引入、Git 提交或外部真实仓库推送授权。

## 1. 固定范围与实施原则

1. **零新增运行时 npm 依赖**：内容寻址 File Checkpoint、多 Hunk unified patch 解析与子集重建、行级三方合并（diff3）、Dirty Base 临时索引捕获与 Fingerprint 核对全部基于 Node 标准库、既有 Git CLI 封装与仓库既有模块实现。
2. **绝不丢失用户代码与绝不破坏主暂存区**：撤销与细粒度应用均先核对实时 SHA-256 与主 index tree；有外部并发修改时默认阻止覆写并展示冲突；严禁以 `git reset --hard` / `git checkout -- .` / `git stash` 污染主仓库状态。
3. **清理严格限定自有所有权**：Checkpoint 与隔离数据的清理与配额 GC 必须同时通过路径沙箱校验（拒绝 symlink/重解析点）与本应用 manifest 归属校验，绝不触碰外部目录。
4. **敏感文件零明文副本与二进制显式边界**：命中 E3 敏感规则的文件绝不复制明文进持久化 blob 或 dirty base 快照；二进制文件按声明支持列表与大小上限处理，细粒度应用按整文件原子勾选，超限/不支持项诚实降级。
5. **失败保留现场、未确认绝不自动应用**：应用/撤销中途异常或重启中断一律保留现场与逆向安全检查点，不盲目重试补丁；`full-auto` 模式下仍必须由用户显式确认。
6. **清晰阶段边界**：本阶段不实现 E14 多 worktree 并行调度、不实现 E19 跨仓库/多 remote PR、不替代 E12 会话级 `run-checkpoint-store.js`。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与既有测试基线（`tests/worktree*.test.js`、`tests/diff.test.js`、`tests/e3-*.test.js`、`tests/e12-*.test.js`），确认 [worktree.js](../../../src/ai/worktree.js)、[worktree-state.js](../../../src/ai/worktree-state.js)、[worktree-ipc.js](../../../src/ai/worktree-ipc.js)、[project-fs.js](../../../src/ai/project-fs.js)、[agent.js](../../../src/ai/agent.js) 与 [diff.js](../../../src/ai/diff.js) 当前签名无偏移。
- 复核 [main.js](../../../src/main.js) 中 `worktree:*` 注册点、项目绑定守卫（`projectBindingId`）与 [app.js](../../../src/renderer/app.js) 中 `worktreeAction` / `renderWorktreeResultCards` 的调用链。

### 2.2 任务依赖图

```text
T1 文件变更 Checkpoint 存储、内容寻址 Blob、敏感/二进制策略、rename_path 与配额 GC
   (file-checkpoint-store.js / settings.js / project-fs.js)
 ├─ T2 两段式撤销/重做、外部并发冲突检测与 Agent 写工具事务接入
 │   (file-checkpoint-undo.js / agent.js)
 └─ T3 多 Hunk Unified Diff 解析、子集 Patch 构造与三方合并引擎
     (patch-hunk-engine.js / diff.js)
       └─ T4 Worktree Marker v6 + Dirty Base 安全捕获（保护主 index）
           (worktree-state.js / worktree.js)
             └─ T5 逐文件/逐 Hunk 应用、局部丢弃、三方冲突裁决、Fingerprint 核对与局部复验
                 (worktree.js / worktree-ipc.js / worktree-result-state.js)
                   └─ T6 白名单 IPC（checkpoint:* + worktree 扩展）、checkpoint:event 与 Preload
                       (main.js / preload.js)
                         └─ T7 独立前端 UI（e13-checkpoint-apply-ui.js）与离线/隔离 Electron 验收归档
                             (e13-checkpoint-apply-ui.js / index.html / app.js / styles.css)
```

各任务遵循 `RED → 最小实现 → GREEN`；按模块边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 新增 `file-checkpoint-store.js`，扩展 `settings.js` 配额与 `project-fs.js` 的 `renamePath`，实现 WAL 事务、内容寻址 blob、敏感/二进制策略与所有权安全 GC | 前置核对 |
| T2 | 新增 `file-checkpoint-undo.js` 并接入 `agent.js`，实现修改/新建/删除/重命名自动建档、两段式撤销/重做预览、外部并发冲突检测与逆向 `undo_guard` | T1 |
| T3 | 新增 `patch-hunk-engine.js`（并按需复用 `diff.js`），实现多 Hunk 解析、稳定 `hunkId`、子集 unified patch 重建与行级三方合并（diff3） | 前置核对 |
| T4 | 升级 `worktree-state.js` 至 `MARKER_VERSION = 6`，扩展 `worktree.js` 支持 Dirty Base 临时索引捕获（保护主 index 与敏感文件跳过）与增量 `collect()` | T3 |
| T5 | 扩展 `worktree.js`、`worktree-ipc.js`、`worktree-result-state.js`，实现逐文件/逐 hunk 应用、局部丢弃、三方冲突裁决、应用前后 Fingerprint 核对、局部复验与 `FileCheckpoint` 联动 | T2、T4 |
| T6 | 更新 `main.js`、`preload.js`，注册白名单 `checkpoint:*` 与细粒度 `worktree:*` IPC、独立 `checkpoint:event` 通道与冻结 `window.codex.checkpoints` | T5 |
| T7 | 新增 `e13-checkpoint-apply-ui.js` 并接入前端，完成全链路离线与隔离 Electron 冒烟验收及验证记录归档 | T6 |

## 3. 分任务实施

### T1：File Checkpoint 存储、内容寻址 Blob、敏感/二进制策略与配额 GC

**计划新增**：`src/ai/file-checkpoint-store.js`；`tests/e13-file-checkpoint-store.test.js`。

**修改已有**：[settings.js](../../../src/ai/settings.js)（新增并 clamp 6 项 E13 配置）、[project-fs.js](../../../src/ai/project-fs.js)（新增受沙箱约束的 `renamePath(projectRoot, oldRelPath, newRelPath)`，拒绝越界、symlink 与静默覆盖已有目标）。

- **RED**：
  - 事务 `open` 未提交时重启未标记为 `aborted_needs_inspect`，或发生崩溃导致索引 JSON 损坏；
  - `.env` / `*.pem` / 私钥文件被明文复制进 checkpoint blob 池；
  - 超过 `fileCheckpointMaxFileBytes` 或未声明支持的二进制文件未标注 `skipped_oversize` / `skipped_unsupported_binary`；
  - 超过数量/字节/保留天数配额时淘汰了 `open` 事务，或误删无有效 `owner: 'codex-qq-desktop'` manifest 的外部目录/symlink 目录；
  - `renamePath` 允许跨根路径逃逸或覆盖已有目标文件。
- **最小实现**：
  - 在 `file-checkpoint-store.js` 实现 `createFileCheckpointStore({ projectRoot, userDataPath, isGitRepo, settings })`：自动维护 `.git/info/exclude`（Git 项目）或 `userData/file-checkpoints/<projectKey>/`（非 Git 项目）、manifest 所有权校验、SHA-256 内容寻址 blob、WAL 事务（`beginTransaction` / `recordBefore` / `recordAfter` / `commitTransaction` / `abortTransaction`）、敏感/二进制判定与引用计数 GC；
  - 在 `settings.js` 新增并 clamp `fileCheckpointEnabled`、`fileCheckpointMaxPerProject`、`fileCheckpointMaxBytes`、`fileCheckpointMaxFileBytes`、`fileCheckpointRetentionDays`、`worktreeAllowDirtyBase`；
  - 在 `project-fs.js` 实现 `renamePath`。
- **GREEN**：`tests/e13-file-checkpoint-store.test.js` 与既有 `tests/e3-*.test.js`、`tests/settings*.test.js` 全绿。

### T2：两段式撤销/重做、外部并发冲突检测与 Agent 写工具接入

**计划新增**：`src/ai/file-checkpoint-undo.js`；`tests/e13-file-checkpoint-undo.test.js`。

**修改已有**：[agent.js](../../../src/ai/agent.js)（注册 `rename_path` 工具；在 `write_file`、`search_replace`、`delete_path`、`rename_path` 与 `applyWriteFencesWithGate` 执行前后接入 `FileCheckpoint` 事务，并关联 E12 `runCheckpointId` / `sessionId`）。

- **RED**：
  - 主 Agent 执行修改/新建/删除/重命名后未生成包含 `before`/`after` 指纹与 `preExistingDirty` 的 `FileCheckpoint`；
  - 用户原有 dirty 文件被 Agent 修改后，执行撤销错误回退到 `HEAD` 而非还原到用户原有 dirty 内容；
  - 目标文件被外部进程并发修改、删除或新建占位后，`previewRestore` 未标为 `external_conflict`，或 `restore` 未经显式裁决直接覆盖用户新改动；
  - 撤销前未生成 `undo_guard` 检查点导致无法反撤销（redo）；
  - 恢复中途遇写入异常未立即停止保留现场。
- **最小实现**：
  - 在 `file-checkpoint-undo.js` 实现 `previewRestore`（实时磁盘 SHA-256 + `lstat` 校验、并发冲突分类与 diff 预览、签发短期 `previewToken`）与 `executeRestore`（复核 `previewToken` 与指纹、创建 `undo_guard`、按 `restore` / `skip` / `merge` / `force_restore` 精确写回、遇错即停并返回明细）；
  - 在 `agent.js` 接入 turn 级文件事务并在 `MUTATING_TOOLS` 与工具定义中补齐受控 `rename_path`。
- **GREEN**：`tests/e13-file-checkpoint-undo.test.js` 与既有 `tests/e12-*.test.js`、`tests/agent*.test.js` 全绿。

### T3：多 Hunk Unified Diff 解析、子集 Patch 构造与三方合并引擎

**计划新增**：`src/ai/patch-hunk-engine.js`；`tests/e13-patch-hunk-engine.test.js`。

**修改已有**：[diff.js](../../../src/ai/diff.js)（按需导出复用行切分/LCS 辅助函数，保持既有 `computeUnifiedDiff` / `truncateDiff` 签名零破坏）。

- **RED**：
  - 含多文件、多 hunk、新建/删除、重命名与 `GIT binary patch` 的补丁无法正确拆分为稳定 `fileKey` 与 `hunkId`；
  - 单文件 3 个 hunk 中仅选 hunk 1 与 hunk 3 重建子集 patch 时，后续 hunk 行偏移计算错误或误改 hunk 2；
  - 允许对二进制或重命名文件做半文件 hunk 拆分（未强制整文件原子粒）；
  - `threeWayMerge(base, ours, theirs)` 在无冲突并发编辑时误报冲突，或在真实重叠修改时漏报冲突块/裁决输出错误。
- **最小实现**：
  - 在 `patch-hunk-engine.js` 实现 `parseUnifiedPatch`、`buildSelectivePatch`、`applyHunkSelectionToText` 与 `threeWayMerge` / `resolveConflicts`（支持 `ours`、`theirs`、`both_ours_then_theirs`、`both_theirs_then_ours`、`custom_text`，并校验无未决冲突）。
- **GREEN**：`tests/e13-patch-hunk-engine.test.js` 与既有 `tests/diff.test.js` 全绿。

### T4：Worktree Marker v6 与 Dirty Base 安全捕获

**计划新增**：`tests/e13-worktree-dirty-base.test.js`。

**修改已有**：[worktree-state.js](../../../src/ai/worktree-state.js)（升级 `MARKER_VERSION = 6`，兼容读取 v1–v5，新增 `baseMode`、`dirtyBase`、`itemStates`、`lastApplyFingerprint` 与 `partial_applied` 状态迁移）、[worktree.js](../../../src/ai/worktree.js)（支持 `baseMode: 'dirty_snapshot'` 捕获、`dirtyBaseTree` 检出与基于 `dirtyBaseTree` 的增量 `collect()`）。

- **RED**：
  - 存在 staged + unstaged + untracked 改动的主仓库在 `worktreeAllowDirtyBase: true` 时仍报 `DIRTY_BASE` 拒绝创建；
  - 捕获 dirty base 过程修改了主 `.git/index` 或写入了主 `git stash`；
  - 主工作区内的 `.env` / 私钥敏感文件被复制进了隔离 worktree 或未记录到 `skippedSensitiveFiles`；
  - `collect()` 生成的 `result.patch` 混入了用户原有 dirty 改动而非仅包含子 Agent 增量改动；
  - 旧版 v1–v5 marker 读取失败。
- **最小实现**：
  - 在 `worktree-state.js` 扩展 v6 marker 校验与迁移表；
  - 在 `worktree.js` 使用临时 `GIT_INDEX_FILE` 构造 `dirtyBaseTree` 与脏文件 SHA-256 清单，创建 detached worktree 后将 `dirtyBaseTree` 检出为隔离基线提交/树，并在 `collect()` 中相对 `dirtyBaseTree` 生成纯增量补丁与 `expectedTree`。
- **GREEN**：`tests/e13-worktree-dirty-base.test.js` 与既有 `tests/worktree*.test.js` 全绿。

### T5：逐文件/逐 Hunk 应用、局部丢弃、三方冲突裁决、Fingerprint 核对与局部复验

**计划新增**：`tests/e13-worktree-granular-apply.test.js`。

**修改已有**：[worktree.js](../../../src/ai/worktree.js)（新增 `inspectPatch`、`previewSelection`、`conflictPlan`、`applySelection`、`discardSelection`、`verifySelection`）、[worktree-ipc.js](../../../src/ai/worktree-ipc.js)（接入新处理器并复用 `projectBindingId`、项目锁与工作流门禁）、[worktree-result-state.js](../../../src/renderer/worktree-result-state.js)（同步 `baseMode`、`dirtyBase`、`itemStates` 与 `partial_applied` 状态）。

- **RED**：
  - 仅勾选单文件部分 hunk 应用时改动了未勾选 hunk、未勾选文件或导致主 index tree 漂移；
  - 预览后外部并发改写目标文件，调用 `applySelection` 未报 `FINGERPRINT_MISMATCH` 仍强行覆写；
  - 冲突文件无法通过 `conflictPlan` 产出三方冲突块，或存在未决冲突块时仍允许落盘；
  - 应用后未创建对应 `FileCheckpoint`（无法通过 E13 撤销），或中途失败时未保留现场而是重试补丁；
  - 局部丢弃后误删整个 worktree 导致剩余 `pending` 项丢失；
  - `verifySelection` 修改了主工作区或未经用户显式触发自动执行。
- **最小实现**：
  - 在 `worktree.js` 串接 `patch-hunk-engine.js` 与 `file-checkpoint-store.js`：应用前在项目锁内复核 `HEAD` / 主 index tree / 选中文件 SHA-256 → 建 `FileCheckpoint` → 精确写入选中子集或三方裁决结果 → 应用后复核目标/未选文件与主 index tree → 更新 `itemStates`；
  - 实现 `discardSelection` 与隔离临时副本上的 `verifySelection`（复用 `verification-manager.js`）；
  - 在 `worktree-ipc.js` 与 `worktree-result-state.js` 暴露并归一化完整状态。
- **GREEN**：`tests/e13-worktree-granular-apply.test.js` 与既有 `tests/worktree*.test.js` 全绿。

### T6：白名单 IPC（`checkpoint:*` + `worktree:*` 扩展）、`checkpoint:event` 与 Preload

**计划新增**：`tests/e13-ipc-settings.test.js`。

**修改已有**：[main.js](../../../src/main.js)（初始化按项目隔离的 `FileCheckpointStore`、注册 `checkpoint:*` 与新增 `worktree:*` 白名单处理器、广播独立 `checkpoint:event`）、[preload.js](../../../src/preload.js)（暴露冻结 `window.codex.checkpoints` 含 `onEvent` 取消订阅，并扩展 `window.codex` worktree 细粒度方法）。

- **RED**：
  - 未经 `projectBindingId` 校验或跨窗口 `sender.id` 调用 `checkpoint:*` / `worktree:applySelection` 被放行；
  - IPC 接受 renderer 传入的任意绝对路径；
  - `checkpoint:event` 错误混入 `chat:event`；
  - `full-auto` 模式下存在绕过用户确认自动应用 worktree 选区的路径；
  - 新增 6 项 E13 设置项未夹紧或重载丢失。
- **最小实现**：
  - 在 `main.js` 完整注册所有白名单处理器并在启动/项目切换时水合未完结 `open` 事务为 `aborted_needs_inspect`；
  - 在 `preload.js` 冻结暴露新 API。
- **GREEN**：`tests/e13-ipc-settings.test.js` 全绿。

### T7：独立前端 UI（`e13-checkpoint-apply-ui.js`）与端到端验收归档

**计划新增**：`src/renderer/e13-checkpoint-apply-ui.js`；`tests/e13-e2e.test.js`；`scripts/e13-electron-checkpoint-apply-smoke.cjs`。

**修改已有**：[index.html](../../../src/renderer/index.html)（预留 Checkpoint 抽屉、恢复预览弹窗、Hunk 选择器与三方冲突裁决弹窗容器）、[app.js](../../../src/renderer/app.js)（接入 `e13-checkpoint-apply-ui.js`，扩展隔离卡片入口与会话头 Checkpoint 按钮）、[styles.css](../../../src/renderer/styles.css)（Checkpoint 时间线、Hunk 勾选与三方冲突裁决样式）。

- **RED / 检查项**：
  - 渲染文件路径、diff 行、冲突文本或敏感跳过提示时存在未转义 `innerHTML`；
  - 撤销存在外部并发冲突时未明确展示冲突差异或默认允许一键盲目覆盖；
  - Worktree 卡片未展示 Dirty Base 状态与暂存区保护说明，或无法逐 hunk 勾选、局部丢弃与三方裁决；
  - 隔离 Electron 冒烟未覆盖“脏工作区建 worktree → 逐 hunk 应用与局部丢弃 → 三方冲突裁决 → Checkpoint 撤销冲突预览与安全撤销/反撤销 → 重启恢复”完整闭环。
- **最小实现**：
  - 实现 `e13-checkpoint-apply-ui.js`：订阅 `window.codex.checkpoints.onEvent`，纯 `textContent` 构建全部交互；
  - 补齐 `tests/e13-e2e.test.js` 与 `scripts/e13-electron-checkpoint-apply-smoke.cjs`。
- **关联回归与归档**：
  - 运行 E13 全套专项与关联回归（`tests/worktree*.test.js`、`tests/diff.test.js`、`tests/e2-*.test.js`、`tests/e3-*.test.js`、`tests/e10-*.test.js`、`tests/e12-*.test.js`）；
  - 输出 `docs/superpowers/plans/<date>-e13-implementation-verification.md`，如实记录通过项、证据路径与剩余边界。

## 4. 风险与回退边界

1. **Dirty Base 临时索引与大仓库/CRLF 兼容性风险**：Windows 仓库常含 `core.autocrlf`、路径大小写与大量未跟踪构建产物。T4 必须严格遵循 `.gitignore`（排除 ignored 大目录与 `.codex/`）、使用 `--literal-pathspecs` 与统一 `core.quotePath=true`、显式跳过 E3 敏感文件并校验主 `.git/index` 前后 `write-tree` 零漂移。
2. **部分 Hunk 应用行号偏移与上下文失配风险**：同一文件多次局部应用后，剩余 hunk 的原始行号会相对当前工作区偏移。T3/T5 必须以 `base` 文本与当前盘态做上下文锚定与三方合并回退，并在无法唯一锚定时进入冲突裁决而非强行模糊应用。
3. **撤销与外部编辑器并发写入竞态风险**：用户可能在 IDE 中同时保存文件。T2/T5 必须在预览阶段签发带实时 SHA-256 的 token，并在项目锁内写入前再次核验；任一字节变化即拒绝覆写返回 `CHECKPOINT_FINGERPRINT_MISMATCH` / `FINGERPRINT_MISMATCH`。
4. **磁盘配额膨胀与误删风险**：频繁写入大文件可能快速占满磁盘。T1 必须执行单文件 4 MiB 上限、内容寻址去重、总字节与条数 FIFO 引用计数 GC，并在每次删除前校验路径沙箱与本应用 manifest 所有权。
5. **与后续阶段边界清晰**：E13 不提前引入 E14 并行多 worktree 调度、不改动 E19 跨仓库 PR 策略、不静默自动执行验证或自动应用未确认补丁。
