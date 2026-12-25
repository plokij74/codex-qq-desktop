# Phase E13：Checkpoint、撤销、脏基线与细粒度应用设计规格（Spec）

- 日期：2026-12-24。
- 状态：E13 设计基准（纯文档设计阶段，尚未实施代码或运行 E13 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、自动应用未确认变更或强制覆盖工作区的许可。
- 对应计划：[E13 实施计划](../plans/2026-12-24-phase-e13-checkpoint-undo-dirty-base-granular-apply.md)。
- 上位规划：[Phase E 产品就绪规划 · E13](../plans/2026-10-15-phase-e-product-readiness.md#e13checkpoint撤销脏基线与细粒度应用)（覆盖缺口 G22、G23）。
- 前置契约：[E2 统一消息与共用任务契约设计](2026-10-15-phase-e2-message-plan-trajectory-design.md)、[E3 权限与 OS 隔离设计](2026-10-16-phase-e3-permissions-os-isolation-secrets-design.md)、[E10 通用后台任务与重启恢复设计](2026-12-15-phase-e10-background-tasks-process-recovery-design.md)、[E12 会话导入、分支、全文检索与运行中压缩设计](2026-12-18-phase-e12-session-import-branch-search-runtime-compact-design.md)、[D5 Worktree 隔离设计](2026-08-10-phase-d5-worktree-isolation-design.md)。
- 静态核对基线：`8f499ed041a4acc061556b03b7c0891b9f2aa327`（含工作区既有 E1–E12 基线）；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E13 验证结果。

## 1. 目标与完成定义

在既有 D5 隔离 worktree（[worktree.js](../../../src/ai/worktree.js)、[worktree-state.js](../../../src/ai/worktree-state.js)、[worktree-ipc.js](../../../src/ai/worktree-ipc.js)）、主 Agent 文件变更执行链（[agent.js](../../../src/ai/agent.js)、[project-fs.js](../../../src/ai/project-fs.js)、[diff.js](../../../src/ai/diff.js)）与 E12 运行检查点（[run-checkpoint-store.js](../../../src/ai/run-checkpoint-store.js)）之上，补齐**全局文件变更 Checkpoint 与安全撤销/恢复（G22）**以及**Dirty Base 安全捕获、逐文件/逐 Hunk 细粒度应用与三方冲突管理（G23）**：

1. **事务级文件变更 Checkpoint 与恢复预览（G22）**：为所有主 Agent 文件变更（`write_file`、`search_replace`、`delete_path`、write-fence、新增显式 `rename_path` 及声明支持的受控二进制文件）与 worktree 应用动作建立统一事务边界（`FileCheckpoint`），通过内容寻址 blob 持久化 `before`/`after` 快照与 SHA-256 指纹；提供恢复前预览（变更清单 + 实时并发冲突检查），支持按事务或单文件安全撤销/重做（`undo` / `redo`）。
2. **保护用户既有改动与识别外部并发修改（G22）**：捕获变更前工作区相对 `HEAD` 的 dirty 状态；撤销/恢复前逐文件复核磁盘实时 SHA-256 与路径安全（拒绝 symlink/越界）；遇到外部并发改写、删除或重命名目标占位时显式标出冲突并默认阻止盲目覆写，提供 `skip`、`three_way_merge` 或用户显式 `force_restore`，**绝不为回滚执行 `git reset --hard` 或强制覆盖整个工作区**。
3. **扩展 D5 支持 Dirty Base 安全捕获与保护暂存区（G23）**：在主工作区存在未提交改动（staged / unstaged / untracked）时，通过临时 `GIT_INDEX_FILE` 构造隔离基线树 `dirtyBaseTree` 与脏文件指纹清单，在不修改主 `.git/index`、不污染 `git stash`、不丢弃原有暂存状态的前提下创建隔离 worktree；`collect()` 仅收集相对 `dirtyBaseTree` 的子 Agent 增量补丁。
4. **逐文件 / 逐 Hunk 选择应用、局部丢弃与局部复验（G23）**：实现零依赖多 Hunk diff 解析与子集 unified patch 重建；支持文本文件按 hunk 精细勾选、二进制与重命名按整文件原子勾选、未选择部分零触碰、原有主 index 零漂移；支持局部丢弃未选条目与用户显式触发的选区局部复验（复用 `verification-manager.js`）。
5. **三方合并冲突管理、应用前后 Fingerprint 核对与失败保留现场（G23）**：应用前复核 `HEAD`、主 index tree 与所有选中文件实时 SHA-256（失配即报 `FINGERPRINT_MISMATCH`）；遇上下文冲突时提供 `base / ours / theirs` 三方合并与逐冲突块人工裁决；应用后二次核验目标文件、未选文件与主 index tree 一致性；任何失败或进程中断保留现场与逆向安全检查点，**绝不盲目重试补丁或自动应用未确认变更**。
6. **受控所有权清理、磁盘配额与敏感文件红线**：Checkpoint 与隔离数据严格标记应用所有权 manifest，清理器与配额 GC **仅**触碰经校验的本应用自有目录；匹配 E3 敏感文件规则的文件绝不明文落盘至持久化 blob，超限/不支持二进制显式标注降级且不假装可撤销。

E13 完成须同时具备：`file-checkpoint-store.js`、`file-checkpoint-undo.js`、`patch-hunk-engine.js`、`worktree-state.js`（v6）与 `worktree.js` / `worktree-ipc.js` 扩展、`agent.js` / `project-fs.js` 事务接入、`settings.js` 配额与开关、白名单 `checkpoint:*` 与细粒度 `worktree:*` IPC、独立 `checkpoint:event` 通道、`e13-checkpoint-apply-ui.js` 及完整离线/隔离 Electron 验收证据。

### 1.1 明确边界（不前移后续阶段）

| 不在本阶段实现 | 归属阶段与原因 |
| --- | --- |
| 多个 `implement` 子 Agent 在独立 worktree 中并行调度与跨分支竞争合并 | E14；E13 先解决单隔离结果的脏基线、细粒度应用与冲突裁决 |
| 跨仓库 PR、fork、多 remote 推送与分支清理 | E19；E13 不改变 PR 推送/远端边界，且绝不自动 `git commit` 或 `git push` |
| 会话级运行检查点（turn 边界与高风险工具副作用核对） | E12（`run-checkpoint-store.js`）；E13 仅新增文件级快照并与 E12 通过 `runCheckpointId` / `sessionId` 双向关联，不破坏 E12 语义 |
| 自动触发验证命令、自动修复闭环或 `full-auto` 自动应用隔离补丁 | E23 / 安全红线；所有撤销、细粒度应用、冲突裁决与局部复验均须用户显式确认 |

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E13 差距 |
| --- | --- | --- |
| [worktree.js](../../../src/ai/worktree.js)（L891、L994、L1258–L1326） | D5 干净基线校验、detached worktree、`result.patch` 整批 `git apply --binary`、应用后 tree 校验 | 创建与 `apply()` 硬要求 `statusIsClean`；无法捕获 dirty base；不支持逐文件/逐 hunk 应用、局部丢弃、三方冲突裁决与局部复验 |
| [worktree-state.js](../../../src/ai/worktree-state.js)（L7、L14–L66） | `MARKER_VERSION = 5`、隔离状态机、PR 状态字段 | 缺少 `MARKER_VERSION = 6` 的 `baseMode`、`dirtyBase` 快照元信息、`itemStates`（逐文件/hunk 账本）与冲突裁决状态 |
| [worktree-ipc.js](../../../src/ai/worktree-ipc.js)、[worktree-result-state.js](../../../src/renderer/worktree-result-state.js) | `projectBindingId` 绑定校验、`worktree:list/get/apply/discard/cleanup` 与前端摘要模型 | 缺少 `worktree:inspectPatch`、`worktree:previewSelection`、`worktree:applySelection`、`worktree:discardSelection`、`worktree:conflictPlan`、`worktree:verifySelection` 及对应前端状态 |
| [agent.js](../../../src/ai/agent.js)（L47、L2437–L2523）、[project-fs.js](../../../src/ai/project-fs.js)（L354–L420） | `write_file` / `search_replace` / `delete_path` / write-fence 写入与 `applied` 列表 | 无事务级 `before`/`after` 快照捕获、无显式 `rename_path` 工具、无受控二进制策略与撤销能力 |
| [diff.js](../../../src/ai/diff.js) | 单段统一 diff（`computeUnifiedDiff`）与截断（`truncateDiff`） | 缺少标准多 hunk 拆分、稳定 `hunkId` 计算、子集 unified patch 重建与行级三方合并（diff3） |
| [run-checkpoint-store.js](../../../src/ai/run-checkpoint-store.js) | E12 会话运行检查点与只读副作用核对 | 仅追踪会话 turn 与 `pendingTool`，无文件内容快照与撤销/重做 |
| [settings.js](../../../src/ai/settings.js)、[main.js](../../../src/main.js)、[preload.js](../../../src/preload.js)、[app.js](../../../src/renderer/app.js) | 既有设置、D5 worktree IPC 与卡片 UI | 缺少 E13 配额/dirty-base 设置、`checkpoint:*` IPC、独立 `checkpoint:event` 通道及 Checkpoint 时间线 / Hunk 选择器 / 三方冲突裁决 UI |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | **事务级 File Checkpoint 边界**：主 Agent 的每次含文件变更的 turn（覆盖 `write_file`、`search_replace`、`delete_path`、`rename_path`、write-fence）以及每次 worktree 细粒度/整批应用，均自动开启并提交一个不可变 `FileCheckpoint`（`fcp_<hex16>`）。事务遵循 WAL 语义：写入前先落盘 `open` 事务与全部目标文件 `before` 快照，写入完成后记录 `after` 快照并原子更新为 `committed`；若中途崩溃重启，遗留 `open` 事务标记为 `aborted_needs_inspect` 并保留现场，绝不自动回滚或丢弃。 |
| FR-02 | **覆盖修改、新建、删除、重命名与声明支持的二进制文件**：在 `project-fs.js` 与 `agent.js` 中补齐受控 `rename_path`（同项目根内原子重命名，经 `verifyPathSandbox` 校验且拒绝覆盖已有目标或 symlink 逃逸）。对二进制文件建立显式声明支持白名单（如 `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.ico`/`.svgz`/`.pdf`/`.wasm`/`.ttf`/`.otf`/`.woff2`）与单文件上限（默认 4 MiB）：满足条件者完整快照原始字节与 SHA-256；超限或未声明二进制类型记录变更元信息但显式标注 `snapshotStatus: 'skipped_oversize' \| 'skipped_unsupported_binary'`，预览与 UI 诚实提示“不可自动还原内容”，绝不假装可撤销。 |
| FR-03 | **敏感文件隔离与零明文泄漏红线**：快照捕获前对目标相对路径与内容执行 E3 敏感文件规则检查（如 `.env`、`.env.*`、`*.pem`、`*.key`、`*.p12`、`id_rsa*`、凭据/密钥目录及 `secret-manager.js` 规则）。命中的文件**严禁**将明文内容复制进 checkpoint blob 池或 dirty-base 快照，标记为 `snapshotStatus: 'skipped_sensitive'` 并在变更清单与 UI 中显式可见；撤销时对敏感文件仅提供跳过（默认）与只读提示，不存储机密副本。 |
| FR-04 | **撤销/恢复预览与外部并发冲突识别**：提供两段式 `checkpoint:previewRestore`（`direction: 'undo' \| 'redo'`, 可选 `entryIds[]`）→ `checkpoint:restore`。预览阶段对每条文件实时计算磁盘 SHA-256、存在性与 `lstat`（拒绝 symlink/越界）：1) 当前哈希与期望态一致（撤销对照 `after.sha256`，重做对照 `before.sha256`）标为 `clean`；2) 不一致归类为 `external_conflict`（细分 `modified_externally` / `deleted_externally` / `created_externally` / `rename_target_occupied`）并生成当前盘态 vs 恢复目标 diff；3) 若原文件变更前为 `preExistingDirty: true`，撤销目标为该文件的 `before` 快照（即用户原有 dirty 态），**绝不**粗暴回退到 `HEAD`。 |
| FR-05 | **安全撤销/重做执行与逆向保护**：`checkpoint:restore` 默认拒绝自动覆盖任何 `external_conflict` 条目，要求用户为每条冲突显式指定处置（`skip` / `three_way_merge` + 裁决结果 / 显式二次确认 `force_restore`）。执行恢复前自动创建一个逆向保护检查点（`source: 'undo_guard'`）以支持反撤销；恢复全程按文件精确写回、删除或还原重命名，**绝不**执行 `git reset --hard` / `git checkout -- .` 或整目录覆盖；若中途遇 IO 错误或路径校验失败立即中止并返回已应用与未应用清单，保留现场不盲目重试。 |
| FR-06 | **D5 Dirty Base 安全捕获与暂存区保护**：当 `worktreeAllowDirtyBase !== false` 且仓库存在未提交改动时，`worktree.create` 允许进入 `baseMode: 'dirty_snapshot'`：1) 校验全部改动与未跟踪路径安全（拒绝 symlink 逃逸与异常 gitlink，跳过 `.codex/` 及 E3 敏感文件并记入 `skippedSensitiveFiles`）；2) 只读获取主 `HEAD` 与主 index tree（`git write-tree`）；3) 在临时 `GIT_INDEX_FILE` 中构建包含当前 tracked 修改与受控非敏感 untracked 文件的 `dirtyBaseTree` 与文件 SHA-256 映射，绝不修改主 `.git/index` 或主 `git stash`；4) 将 `dirtyBaseTree` 检出到 detached worktree 作为隔离基线；5) `collect()` 仅对 `dirtyBaseTree` 与隔离 worktree 最终状态做 diff，确保产出的 `result.patch` 只包含子 Agent 增量改动。 |
| FR-07 | **多 Hunk Diff 解析与逐文件/逐 Hunk 选择应用**：新增 `patch-hunk-engine.js`，支持解析 `result.patch` 为结构化文件段与标准 hunk 列表（含稳定 `fileKey`、`hunkId`、起止行号、上下文与二进制/重命名标记）。提供 `worktree:inspectPatch` 与 `worktree:previewSelection`；调用 `worktree:applySelection` 时，用户可勾选任意文件子集及文本文件内任意 hunk 子集（二进制/重命名/模式变更强制整文件原子勾选），系统构造精确子集 patch 并在项目锁内安全落盘；**未选择的文件与未选择的 hunk 字节零变化，主 `.git/index` 树指纹零变化**。 |
| FR-08 | **局部丢弃与局部复验**：支持 `worktree:discardSelection` 仅丢弃指定文件或 hunk（将其状态置为 `discarded`，保留其余 `pending` 条目供继续审阅；所有条目均已 `applied` 或 `discarded` 时自动转为 `applied_cleanup_pending` 并可安全清理）。支持用户显式点击 `worktree:verifySelection`，在临时隔离副本（当前主树 + 选中子集，不触碰主工作区）或已应用选区上调用既有 `verification-manager.js` 受控 profile 运行复验，返回绑定选区指纹的校验结果，绝不自动静默执行终端命令。 |
| FR-09 | **三方合并冲突管理与人工裁决**：当目标文件自基线/预览后已被用户或外部进程修改导致 hunk 无法干净落盘时，`worktree:conflictPlan` 自动提取 `base`（基线内容）、`ours`（当前主工作区内容）与 `theirs`（隔离补丁应用到 `base` 后的目标内容），执行确定性行级三方合并并输出冲突块列表（`conflictId`、`baseLines`、`oursLines`、`theirsLines`）。用户可在 UI 中逐冲突块选择 `ours` / `theirs` / `both_ours_then_theirs` / `both_theirs_then_ours` / 人工编辑文本，或按整文件取舍；所有冲突块裁决完成后经 fingerprint 复核写入，绝不将 `<<<<<<<` 冲突标记静默留在源码中（除非用户显式编辑确认）。 |
| FR-10 | **应用前后 Fingerprint 核对与失败保留现场**：每次 `applySelection` / `apply` 必须携带预览时颁发的 `expectedFingerprints`（包含 `headSha`、`mainIndexTreeSha` 与所有目标文件实时 `sha256`）。进入项目锁后先二次校验全部指纹，任意一项漂移立即返回 `FINGERPRINT_MISMATCH` 且零写入；写入前创建 `FileCheckpoint`（`source: 'worktree_apply'`）；写入完成后复核：已写文件 SHA-256 符合预期、未选文件 SHA-256 零漂移、主 index tree 零漂移。任一步骤异常或中断即标记 `apply_uncertain`（保留磁盘现场、已建 checkpoint 与错误明细），**严禁自动重试补丁**；`full-auto` 模式下仍强制用户显式确认，绝不自动应用未确认变更。 |
| FR-11 | **受控清理所有权、磁盘配额与保留策略**：Checkpoint 存储根目录与每个 checkpoint 子目录均写入所有权 manifest（`owner: 'codex-qq-desktop'`, `schemaVersion: 1`, `projectKey`），且位于 `.codex/checkpoints/`（自动加入 `.git/info/exclude`）或非 Git 项目的 `userData/file-checkpoints/<projectKey>/`。清理与配额 GC 执行前必须校验路径无 symlink 逃逸且 manifest 归属匹配，**绝不删除任何未知或外部目录**。超出数量/字节/保留天数配额时按最旧非锁定 checkpoint 执行引用计数 blob GC，永不淘汰正在打开的事务或关联未决冲突的 checkpoint。 |
| FR-12 | **设置项、白名单 IPC、独立事件通道与安全 UI**：在 `settings.js` 新增并 clamp 6 项 E13 配置；在 `main.js` / `preload.js` 暴露冻结 `window.codex.checkpoints` 与扩展 `worktree:*` 细粒度方法及独立 `checkpoint:event` 通道（均校验 `projectBindingId` 与发送者身份，不接受 renderer 任意绝对路径）；新增独立前端模块 `src/renderer/e13-checkpoint-apply-ui.js`，纯 `textContent` 安全渲染（零未转义 `innerHTML`）。 |

## 4. 数据模型、持久化与 IPC 契约

### 4.1 FileCheckpoint 存储契约（`.codex/checkpoints/` 或 `userData/file-checkpoints/<projectKey>/`）

目录布局：

```text
<checkpointRoot>/
  manifest.json                  # { owner: "codex-qq-desktop", schemaVersion: 1, projectKey, createdAt }
  index.json                     # 事务元数据索引（原子写入）
  blobs/<sha256[0..1]>/<sha256>  # 内容寻址不可变只读 blob（不含敏感文件）
  tx/<checkpointId>.json         # 单事务完整条目清单（原子写入）
```

单条 `FileCheckpoint`（`tx/<checkpointId>.json`）：

```json
{
  "schemaVersion": 1,
  "checkpointId": "fcp_0123456789abcdef",
  "projectKey": "sha256_canonical_root",
  "sessionId": "sess_1",
  "runId": "run_uuid",
  "runCheckpointId": "chk_0123456789abcdef",
  "source": "agent_turn",
  "state": "committed",
  "label": "Turn 3: 修改 worktree 状态机",
  "pinned": false,
  "createdAt": 1766560000000,
  "committedAt": 1766560001200,
  "restoredFromId": null,
  "entries": [
    {
      "entryId": "fce_01",
      "op": "modify",
      "path": "src/ai/worktree-state.js",
      "oldPath": null,
      "isBinary": false,
      "snapshotStatus": "captured",
      "preExistingDirty": true,
      "before": { "exists": true, "sha256": "hex64_before", "size": 12400, "mode": 33188, "blobRef": "hex64_before" },
      "after": { "exists": true, "sha256": "hex64_after", "size": 12980, "mode": 33188, "blobRef": "hex64_after" }
    }
  ]
}
```

- `source` 枚举：`'agent_turn' | 'worktree_apply' | 'undo_guard' | 'manual'`。
- `state` 状态机：`open` → `committed` | `aborted_needs_inspect`；`committed` → `partial_undone` | `undone` → `committed`（经 `redo`）。
- `snapshotStatus` 枚举：`'captured' | 'skipped_sensitive' | 'skipped_oversize' | 'skipped_unsupported_binary'`。

### 4.2 Worktree Marker Schema v6（兼容 v1–v5，扩展 `src/ai/worktree-state.js`）

`MARKER_VERSION` 升至 `6`（向下兼容读取 `1..5`，旧 marker 自动默认 `baseMode: 'clean'`、`dirtyBase: null`、`itemStates: {}`）：

```json
{
  "version": 6,
  "id": "wt_0123456789abcdef",
  "state": "ready",
  "baseMode": "dirty_snapshot",
  "baseHead": "40_hex_commit_sha",
  "dirtyBase": {
    "headSha": "40_hex_commit_sha",
    "mainIndexTreeSha": "40_hex_tree_sha",
    "dirtyBaseTreeSha": "40_hex_tree_sha",
    "trackedDirtyCount": 2,
    "untrackedCapturedCount": 1,
    "skippedSensitiveFiles": [".env.local"],
    "capturedAt": 1766560100000
  },
  "itemStates": {
    "src/a.js::hunk_1a2b3c4d": { "status": "applied", "appliedAt": 1766560200000, "checkpointId": "fcp_..." },
    "src/a.js::hunk_5e6f7a8b": { "status": "pending" },
    "assets/icon.png": { "status": "discarded", "discardedAt": 1766560210000 }
  },
  "lastApplyFingerprint": {
    "headSha": "40_hex_commit_sha",
    "mainIndexTreeSha": "40_hex_tree_sha",
    "checkedAt": 1766560200000
  }
}
```

- 新增允许迁移：`ready` ↔ `partial_applied` → `applied_cleanup_pending` | `discarded_cleanup_pending` | `conflict` | `apply_uncertain`。

### 4.3 设置项契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增并经 clamp/sanitize 校验（零破坏既有设置）：

```text
fileCheckpointEnabled: true,             // 主 Agent 与 worktree 应用自动建档
fileCheckpointMaxPerProject: 50,         // clamp 10..300
fileCheckpointMaxBytes: 134217728,       // 128 MiB，clamp 16777216..1073741824 (16 MiB..1 GiB)
fileCheckpointMaxFileBytes: 4194304,     // 4 MiB，clamp 262144..16777216 (256 KiB..16 MiB)
fileCheckpointRetentionDays: 30,         // clamp 1..180
worktreeAllowDirtyBase: true             // 允许在脏工作区安全捕获 dirty base
```

### 4.4 白名单 IPC 与独立事件通道（`src/main.js`、`src/ai/worktree-ipc.js`、`src/preload.js`）

全部通道严格校验 `projectBindingId` 与 `sender.id` 归属，拒绝 renderer 传入任意宿主机路径。

#### A. File Checkpoint 命名空间（`window.codex.checkpoints`）

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `checkpoint:list` | `{ projectBindingId, sessionId?, limit? }` | 返回按时间倒序的 `FileCheckpoint` 摘要列表与配额统计（总条数、blob 占用字节、敏感/超限跳过计数） |
| `checkpoint:get` | `{ projectBindingId, checkpointId }` | 返回单事务完整 `entries[]` 元信息与有界文本 diff 预览（不含敏感文件内容） |
| `checkpoint:previewRestore` | `{ projectBindingId, checkpointId, direction: 'undo' \| 'redo', entryIds? }` | 实时核对磁盘 SHA-256 与路径安全，返回 `{ ok, previewToken, cleanEntries, conflictEntries, skippedEntries, mainIndexTreeSha }` |
| `checkpoint:restore` | `{ projectBindingId, checkpointId, previewToken, direction, resolutions?: [{ entryId, action: 'restore' \| 'skip' \| 'merge' \| 'force_restore', mergedContent? }] }` | 校验 `previewToken` 未过期且实时指纹未漂移；先建逆向 `undo_guard` 检查点；执行精确恢复；返回 `{ ok, restoredEntries, skippedEntries, failedEntries, guardCheckpointId }` |
| `checkpoint:delete` | `{ projectBindingId, checkpointId }` | 拒绝删除 `open` 或关联活跃冲突的 checkpoint；校验 manifest 所有权后删除并触发孤儿 blob GC |
| `checkpoint:prune` | `{ projectBindingId, maxKeep?, maxBytes? }` | 按所有权校验与引用计数安全执行配额清理，返回释放条数与字节数 |

#### B. Worktree 细粒度扩展（保留既有 D5 全部通道零破坏）

| IPC 通道 | 参数 | 返回与安全校验 |
| --- | --- | --- |
| `worktree:inspectPatch` | `{ projectBindingId, resultId }` | 解析 `result.patch` 返回结构化 `files[]`、`hunks[]`、已应用/已丢弃状态、当前磁盘实时 `fingerprints` 与 `dirtyBase` 摘要 |
| `worktree:previewSelection` | `{ projectBindingId, resultId, selection: [{ path, mode: 'whole' \| 'hunks', hunkIds? }] }` | 试套选中子集，返回每项预检结果（`clean` / `conflict` / `binary_whole_only` / `already_applied`）与短期 `selectionFingerprint` |
| `worktree:conflictPlan` | `{ projectBindingId, resultId, path }` | 返回指定冲突文件的 `base / ours / theirs` 三方合并冲突块列表（`conflicts[]`）与基准指纹 |
| `worktree:applySelection` | `{ projectBindingId, resultId, selection, expectedFingerprints, conflictResolutions?, workflowRunRef? }` | 项目锁内二次复核指纹（`HEAD` + 主 index tree + 选中文件 SHA-256）→ 建 `FileCheckpoint` → 精确落盘 → 复核未选文件与主 index 零漂移；失败保留现场不重试 |
| `worktree:discardSelection` | `{ projectBindingId, resultId, selection }` | 仅标记选中文件/hunk 为 `discarded`，保护未选条目；全部处置完后转入 `applied_cleanup_pending` |
| `worktree:verifySelection` | `{ projectBindingId, resultId, selection, profileId, expectedProfileFingerprint }` | 显式用户触发；在隔离临时验证副本（基于当前主树 + 选中子集，不触碰主树）运行既有 `verification-manager.js` profile 并返回绑定选区指纹的结果 |

- **独立事件通道 `checkpoint:event`**：推送 `checkpoint-created`、`checkpoint-committed`、`checkpoint-restored`、`checkpoint-pruned`、`worktree-selection-updated`（不混入 `chat:event`）。
- **错误码白名单**：`CHECKPOINT_NOT_FOUND`、`CHECKPOINT_CORRUPT`、`CHECKPOINT_OWNERSHIP_INVALID`、`CHECKPOINT_CONFLICT`、`CHECKPOINT_FINGERPRINT_MISMATCH`、`CHECKPOINT_SENSITIVE_EXCLUDED`、`CHECKPOINT_BINARY_UNSUPPORTED`、`CHECKPOINT_QUOTA_EXCEEDED`、`CHECKPOINT_RESTORE_PARTIAL_FAILED`、`DIRTY_BASE_UNSAFE`、`HUNK_SELECTION_INVALID`、`FINGERPRINT_MISMATCH`、`MAIN_INDEX_DRIFTED`、`CONFLICT_RESOLUTION_INCOMPLETE`。

## 5. 渲染进程 UI 与交互边界

新增独立模块 `src/renderer/e13-checkpoint-apply-ui.js`（避免继续膨胀 `app.js`）：

1. **File Checkpoint 时间线抽屉**：在聊天头部与工程中心提供“变更检查点”入口，按时间倒序展示事务清单（来源标签：`Agent Turn` / `Worktree 应用` / `撤销保护`）、变更类型统计（`+新建 / ~修改 / -删除 / →重命名 / 二进制 / 敏感已跳过`）与配额使用条。
2. **恢复预览与冲突处置弹窗**：点击“撤销”或“重做”先打开两步预览弹窗：无冲突项默认勾选，外部并发修改项以醒目警示块展示“当前磁盘 vs 恢复目标”diff，强制用户逐项选择“跳过 / 三方合并 / 强制恢复（二次确认）”，并显式提示“将自动保存撤销保护点，绝不覆盖未选文件”。
3. **Worktree 细粒度审阅面板**：扩展隔离待审卡片：
   - 若为 `dirty_snapshot`，顶部展示 Dirty Base 徽章（说明已基于当前脏工作区捕获、原有暂存区受保护，并列出被安全跳过的敏感文件名）；
   - 展示文件树 + 每文件可展开的 Hunk 复选框（二进制与重命名项锁定为整文件勾选并标注原因）；
   - 底部操作栏提供“应用已选（N 文件 / M Hunk）”、“丢弃已选”、“对已选运行局部复验”与“整批应用/丢弃”。
4. **三方冲突裁决视图**：当选区含冲突文件时打开并排/三段式裁决器，逐冲突块提供“采用当前工作区（Ours） / 采用隔离补丁（Theirs） / 保留双方 / 手工编辑”按钮，实时显示未决冲突计数，全部裁决后才启用“确认应用”。
5. **安全渲染铁律**：所有文件路径、diff 行、冲突文本、敏感跳过提示与错误信息均通过 `textContent` 与纯 DOM API 构造，严禁未转义 `innerHTML`。

## 6. 验收标准与分层证据

1. **File Checkpoint 全生命周期与安全边界测试**：
   - 覆盖修改、新建、删除、重命名、声明支持二进制（≤ 4 MiB）完整快照与往返校验；
   - 负测断言：超限二进制与未声明二进制类型标注降级且不假装可撤销；`.env` / `*.pem` / 私钥等敏感文件绝不落盘明文到 blob 池；
   - 事务中途模拟中断后重启，遗留 `open` 事务标为 `aborted_needs_inspect` 保留现场；
   - 配额超限时按最旧非锁定 checkpoint 执行引用计数 GC，且外部无有效 manifest 目录或 symlink 目录绝对免疫不被触碰。
2. **撤销/重做与外部并发冲突测试**：
   - 验证普通撤销、单文件部分撤销与通过 `undo_guard` 反撤销（redo）；
   - 验证原有 dirty 改动经 Agent 修改后，撤销精确还原到用户原有 dirty 内容而非 `HEAD`；
   - 验证外部并发修改、外部删除、外部新建占位与重命名目标冲突均触发 `external_conflict`，默认阻止覆写，且逐项 `skip` / `three_way_merge` / `force_restore` 均按预期工作。
3. **Dirty Base 捕获与主暂存区保护测试**：
   - 在同时包含 staged 修改、unstaged 修改、untracked 文件与 `.env` 敏感文件的主仓库中创建隔离 worktree；
   - 断言主 `.git/index` 树哈希、暂存内容、未跟踪文件与 `git stash list` 全程零变化；
   - 断言隔离 worktree 看到用户非敏感 dirty 代码，且 `collect()` 产出的 `result.patch` 仅包含子 Agent 增量改动、不含用户原有 dirty 改动与敏感文件。
4. **逐文件 / 逐 Hunk 选择应用、局部丢弃与局部复验测试**：
   - 单文件含 3 个独立 hunk 时仅勾选 hunk 1 与 hunk 3 应用，断言 hunk 2 原样未改、未选文件字节零变化、主 index tree 零变化；
   - 断言二进制与重命名文件仅允许整文件原子勾选；
   - 断言局部丢弃某文件/hunk 后其余 `pending` 条目仍可继续应用，全部处置完转入待清理态；
   - 断言局部复验仅在用户显式触发时于隔离副本运行，不修改主工作区。
5. **三方合并冲突管理、Fingerprint 防并发与失败保留现场测试**：
   - 预览后由外部进程改写目标文件，调用 `applySelection` 必须返回 `FINGERPRINT_MISMATCH` 且零写入；
   - 构造真实上下文冲突，验证 `conflictPlan` 输出准确冲突块并完成 `ours` / `theirs` / `both` / `custom` 裁决落盘；
   - 模拟写入中途失败，断言进入 `apply_uncertain` / 保留磁盘现场与已建 checkpoint，绝不自动重试；断言 `full-auto` 模式下不会自动应用未确认变更。
6. **跨重启恢复与隔离 Electron 端到端冒烟**：
   - 验证应用重启后 File Checkpoint 索引、未完结事务与 Worktree v6 局部应用状态完整恢复；
   - 运行隔离 Electron 冒烟脚本覆盖“脏工作区建 worktree → 逐 hunk 预览与部分应用 → 冲突三方裁决 → 查看 Checkpoint 时间线 → 外部并发修改触发冲突撤销预览 → 安全撤销与反撤销”全闭环，并落盘验证记录。
