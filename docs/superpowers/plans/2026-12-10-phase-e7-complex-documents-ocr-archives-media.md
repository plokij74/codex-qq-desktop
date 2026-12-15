# Phase E7：复杂文档、OCR、压缩包与媒体解析实施计划（Plan）

- 日期：2026-12-10。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E7 总阶段保持未完成）。
- 设计依据：[E7 Spec](../specs/2026-12-10-phase-e7-complex-documents-ocr-archives-media-design.md)。所有预算硬上限、数据契约、格式矩阵与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E7](2026-10-15-phase-e-product-readiness.md#e7复杂文档ocr压缩包与媒体解析)；前置 E3、E5、E6，安全隔离继承 E3/E6，压缩包安全模块预留给 E19 复用。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、未经评审的依赖安装、Git 提交或模型/转写外发授权。

## 1. 固定范围与实施原则

1. 独立适配器实现 `.docx`、`.xlsx`、`.pptx`、`.pdf`、本地 OCR、`.zip` 两阶段解包、音视频（`.wav`/`.mp3`/`.m4a`/`.mp4`/`.webm`）解析；所有结果带来源定位与局限标注，绝不把文件名冒充正文。
2. 宏启用 Office、旧版二进制 OLE、加密/DRM 文档与压缩包、`.rar`/`.7z`/`.tar.*`、嵌套压缩包自动展开、实时语音/视频通话均不在首批，统一 fail closed。
3. 复用现有 E5/E6 附件存储、preview 单次消费票据、IPC owner envelope、E6 `MainImageHandle` 与 Windows LPAC+Job 隔离框架；不新建平行上传/文件存储服务。
4. 先建受限 worker 隔离边界与依赖准入评审，再实现具体格式解析；绝不在主进程、renderer 或 E3 shell 中直接解析不可信文档、压缩包或媒体。
5. 压缩包清单与受控提取逻辑独立封装于 `src/ai/archive-safety.js`，与聊天 UI 解耦，确保 E19 CI 产物解包可直接复用。
6. 只有通过“格式 × 样本（正常/损坏/恶意/超限）× 提取准确性”矩阵验证的格式组合才允许在 UI 标记 `supported`；未通过或未完成依赖准入的组合保持 `unsupported`。
7. 仅修改 E7 必需位置；前置 E4/E5/E6 历史验证记录不回写，前置未关闭项不因 E7 离线测试变为完成。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD`、dirty 文件与平台版本（Windows 10 build 19041+）；已有 `.dsh-work/` 等工作产物不得误清理或混入提交。
- 复核 [E5 实施验证](2026-11-03-e5-implementation-verification.md) 与 [E6 实施验证](2026-11-10-e6-implementation-verification.md)，确认原生 `Launcher.exe` 构建链、E5 capture/managed IO 与 E6 LPAC+Job 图片解码在本机可用。
- 检查本机 Windows OCR 已安装语言包与 WinRT 可用性，如实记录环境前提。
- 准备**完全合成、无隐私、无版权风险**的测试样本工厂（覆盖正常/损坏/恶意/超限四类样本），禁止从用户本机或真实项目抽取私人文档/音视频作测试数据。
- 若进入 T5（PDF 文本层）或 T7（音视频解复用/本地转写）需要引入第三方离线依赖，必须先完成 Spec §5.1 依赖准入评审并获用户明确许可，再修改 `package.json`。

### 2.2 任务依赖图

```text
T1 契约/预算/错误/refV3
 └─ T2 受限 Worker 框架与依赖准入
     ├─ T3 Office 适配器 (.docx/.xlsx/.pptx) ─────────┐
     ├─ T4 压缩包两阶段适配器 (.zip + E19 复用) ──────┤
     ├─ T5 PDF 适配器 ─┬─ T6 OCR 适配器 ──────────────┼─ T8 存储 v3 / IPC / 预览 / UI
     └─ T7 媒体适配器 (音视频元数据/关键帧/转写门控) ──┘        │
                                                              ├─ T9 历史/compact/消费者/usage
                                                              └─ T10 矩阵验收、Electron/live 与记录
```

各任务遵循 `RED → 最小实现 → GREEN`；按边界组织测试文件，不为每个小分支堆砌零散测试文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | E7 统一常量、错误白名单、`refVersion: 3` 与来源定位 Schema 落定 | 前置核对 |
| T2 | 扩展 LPAC+Job 解析 worker、构建 hash/probe 校验与依赖准入门槛落地 | T1 |
| T3 | `.docx`/`.xlsx`/`.pptx` 提取与来源定位；宏/XXE/外链/超限安全拦截 | T1、T2 |
| T4 | `.zip` 清单/授权提取、穿越/炸弹/脚本拦截与 `archive-safety.js` E19 复用接口 | T1、T2 |
| T5 | `.pdf` 文本层按页提取、加密/动作拒绝与扫描页检出 | T1、T2 |
| T6 | 受控图片/扫描 PDF 页本地 OCR、置信度与局限标注、无语言包 fail closed | T1、T2、T5 |
| T7 | 音视频容器/时长检查、视频关键帧→E6 PNG、音频转写独立能力/隐私门控 | T1、T2 |
| T8 | v2→v3 原子存储迁移、新增 IPC、两阶段压缩包与局限/隐私确认 UI 闭环 | T3–T7 |
| T9 | 历史/compact/导出/非主消费者隐私负测、usage/诊断真相端到端一致 | T1、T8 |
| T10 | 格式×样本×准确性矩阵、真 Windows/Electron/live 分层验证与验证记录 | T2–T9 |

## 3. 分任务实施

### T1：E7 契约、预算常量、错误白名单与 `refVersion: 3`

**修改已有**：[attachment-contract.js](../../../src/ai/attachment-contract.js)、[message-schema.js](../../../src/ai/message-schema.js)、[model-operation-budget.js](../../../src/ai/model-operation-budget.js)、[model-profiles.js](../../../src/ai/model-profiles.js)（新增可选 `audioTranscription` 能力字段）。

**计划新增**：`src/ai/document-contract.js`（E7 文档/OCR/压缩包/媒体唯一硬上限常量、`provenance` 与 `limitations` 白名单校验、安全来源头格式化）；`tests/e7-contract.test.js`；`tests/helpers/e7-fixtures.js`（合成正常/损坏/恶意/超限样本生成器）。

- **RED**：`refVersion: 3` 被旧 schema 降级或放行非法字段；伪造 `provenance`/`ready` 获得发送能力；文档/压缩包/媒体档位上限绕过单次 8 附件总配额；新错误码未被 `publicAttachmentError` 与 `model-operation-budget` 识别；`audioTranscription` 未知时被误判可用。
- **最小实现**：严格按 Spec §4/§6/§9 定义常量、错误码、公开 `refVersion: 3` 白名单和来源头格式化；保持 E5 v1 文本与 E6 v2 图像契约零破坏。
- **GREEN**：全量边界值（limit−1 / limit / limit+1）、原型污染/getter 负测、旧 v1/v2 ref 回归、公开错误不泄露路径/正文/堆栈。
- **完成门槛**：主进程存在唯一预算常量来源；所有未知格式/版本/能力均 fail closed。

### T2：受限 Worker 隔离框架、Native Probe 与依赖准入

**修改已有**：[Launcher.cs](../../../src/native/windows-isolation/Launcher.cs)、[native-isolation-build.js](../../../src/ai/native-isolation-build.js)、[build-windows-isolation.cjs](../../../scripts/build-windows-isolation.cjs)、[attachment-reader.js](../../../src/ai/attachment-reader.js)（按媒体档位有界 capture，不弱化同句柄安全）。

**计划新增**：`src/ai/isolated-parser-worker.js`（主进程统一帧协议、工作槽/超时/取消/清理封装）；`src/native/windows-isolation/ParserBroker.cs`（复用 E6 LPAC+Job 隔离模型，支持 `--parse-document`、`--inspect-archive`、`--extract-archive`、`--ocr-image`、`--probe`）；`tests/e7-worker-isolation.test.js`。

- **RED**：worker 可访问网络或项目/用户目录；超时/崩溃/超长帧后残留进程、临时目录或槽位未释放；缺失或篡改 native manifest 时静默回退主进程解析；`2 MiB` 文本/图片上限被文档档位误放宽。
- **最小实现**：复用 E6 LPAC AppContainer + Job（`active=1`、`256 MiB`、无网络、句柄白名单、清理日志恢复）建立通用解析 broker 与 `--probe` 自检；更新源 hash 列表与构建脚本。同步固化第三方依赖准入检查清单（供 T5/T7 评审使用）。
- **GREEN**：真 Windows 下验证网络拒绝、目录读取拒绝、超时强杀与清理归零、篡改 hash fail closed；确认 E3/E5/E6 原有 probe 与测试不回归。
- **完成门槛**：真实 Windows 隔离边界证据成立前，不开放任何 E7 UI 入口。

### T3：Office OpenXML 适配器（`.docx` / `.xlsx` / `.pptx`）

**修改已有**：[native-isolation-build.js](../../../src/ai/native-isolation-build.js)（纳入新 C# 源）。

**计划新增**：`src/native/windows-isolation/OfficeParser.cs`（在 LPAC worker 内使用 `System.IO.Compression` + 禁用 DTD/Resolver 的 `XmlReader` 提取内容与来源定位）；`src/ai/adapters/office-adapter.js`；`tests/e7-office-adapter.test.js`。

- **RED**：`.docx`/`.xlsx`/`.pptx` 提取丢失章节/工作表单元格/幻灯片与备注定位；`.docm/.xlsm/.pptm` 或含 `vbaProject.bin` 未被 `ATTACHMENT_DOCUMENT_MACRO_BLOCKED` 拦截；XXE/外部 DTD/远端关系触发读取或未拒绝；旧版 `.doc/.xls/.ppt` 或加密 Office 未 fail closed；超大单元格/段落未在分配前截断或拒绝。
- **最小实现**：实现三个格式独立提取器，输出结构化文本 + 来源定位 + 截断/嵌入对象忽略标记；强制 `DtdProcessing.Prohibit`、`XmlResolver = null`、流式解压字节上限与压缩比检查；不执行公式/宏。
- **GREEN**：四类合成样本（正常/损坏/恶意/超限）全过；校验中文/Unicode、多表多页、缓存值公式标注、零外部请求与零工作区写入。
- **完成门槛**：Office 三个格式全部满足 Spec §10 准确性与安全门槛。

### T4：压缩包两阶段适配器（`.zip` 与 E19 复用安全接口）

**修改已有**：[native-isolation-build.js](../../../src/ai/native-isolation-build.js)。

**计划新增**：`src/native/windows-isolation/ArchiveParser.cs`；`src/ai/archive-safety.js`（独立主进程安全契约模块，供 E7 与 E19 共用）；`tests/e7-archive-safety.test.js`。

- **RED**：清单阶段提前解压或写工作区；`../`、盘符、UNC、ADS、保留设备名、符号链接未被拦截；解压炸弹（声明小实际大或压缩比 >50:1）导致内存飙升；嵌套 `.zip` 自动展开；加密条目未报错；脚本条目被自动执行或落盘。
- **最小实现**：阶段一 `inspectZipArchive` 仅解析中央目录与头信息，返回规范化安全清单与风险/阻断标记；阶段二 `extractZipEntries` 严格按白名单 `entryIds` 与流式计数上限提取到受控内存缓冲，移交 E5/E6/E7 路由。
- **GREEN**：覆盖正常包、损坏 CRC 包、穿越/符号链接/ADS/嵌套/加密/脚本恶意包、超条目/超解压/炸弹包；新增独立非聊天调用测试验证 E19 可直接复用 `archive-safety.js`。
- **完成门槛**：压缩包安全边界与聊天 UI 零耦合，拒绝样本工作区零污染。

### T5：PDF 适配器（文本层提取与扫描页检出）

**计划新增**：`src/ai/adapters/pdf-adapter.js`；隔离 PDF 解析 worker 入口（须先通过 Spec §5.1 依赖准入评审；若含 WinRT `Windows.Data.Pdf` 页面栅格化则编入原生 LPAC worker）；`tests/e7-pdf-adapter.test.js`。

- **RED**：PDF 文本提取无页码定位或把文件名当内容；加密 PDF 未以 `ATTACHMENT_DOCUMENT_ENCRYPTED` 拒绝；含 `/JavaScript`/`/OpenAction`/`/Launch`/XFA 样本被执行或引发异常；纯扫描 PDF 静默返回空成功而非 `scanned_page_detected`；超 50 页或 10 MiB 未拦截。
- **最小实现**：在受限无网络/无 FS worker 内逐页提取文本与页码，禁用一切脚本/动作/外部资源；检出扫描页并输出受控页面元信息，供用户显式选择转 OCR 或页面 PNG（复用 E6 预算）。
- **GREEN**：正常多页中英文 PDF、扫描 PDF、损坏 XRef PDF、加密/恶意动作 PDF、超限 PDF 全过；依赖评审记录完整。
- **完成门槛**：PDF 文本层与扫描页分支均通过 Spec §10 矩阵验收；若依赖评审未获批则 PDF 保持 `unsupported` 且测试明确断言 fail closed。

### T6：OCR 适配器（扫描文档与图片本地识别）

**修改已有**：[native-isolation-build.js](../../../src/ai/native-isolation-build.js)。

**计划新增**：`src/native/windows-isolation/OcrWorker.cs`（LPAC worker 内调用 Windows 内置 `Windows.Media.Ocr`）；`src/ai/adapters/ocr-adapter.js`；`tests/e7-ocr-adapter.test.js`。

- **RED**：未规范化原始图片直接进入 OCR；OCR 输出缺少页码/图片定位、置信度分级或 `limitations`；空白/极模糊图片编造文字；本机无 OCR 语言包时静默失败或试图联网上传；超 8 页或单页 15 s 超时不终止。
- **最小实现**：仅接收 E6 `validateNormalizedPng` 校验后的 PNG 字节；在 LPAC worker 内检查已安装语言包并执行识别，计算行级覆盖率与置信度分级，附带固定版面/表格局限说明。
- **GREEN**：高清合成中英文图、低质模糊图、空白图、提示词注入文字图（确认为惰性数据不获权限）、无语言包/超时负测全过。
- **完成门槛**：OCR 来源、置信度与局限在主进程到 UI 全链路贯通。

### T7：媒体适配器（音视频校验、关键帧与音频转写门控）

**计划新增**：`src/ai/adapters/media-adapter.js`；受限媒体检查/抽帧 worker 入口（遵循 §5.1 依赖准入评审）；`tests/e7-media-adapter.test.js`。

- **RED**：非白名单容器或伪装扩展名通过；超 10 min 或 25 MiB 音视频未被拒绝；视频关键帧绕过 E6 4 图 / 2 MiB PNG 预算或 `vision` 门槛；未配置 `audioTranscription` 能力或未确认隐私提示时发起转写请求或把文件名冒充转写结果；UI 将附件转写表述为实时语音/视频通话。
- **最小实现**：先在受限 worker 内完成容器/编码/时长校验；视频关键帧经 E6 规范化管线生成受控 PNG；音频转写强制校验 `audioTranscription.state === 'supported'`、目标 binding、时长预算与显式隐私确认票据。
- **GREEN**：合成 `.wav/.mp3/.m4a/.mp4/.webm` 正常/损坏/伪装/超限样本、关键帧与普通图片共享 4 图上限、未授权转写零凭据/零出站负测全过。
- **完成门槛**：关键帧与转写两条路径能力/预算/隐私完全隔离且无越权。

### T8：存储 v2→v3 迁移、IPC 扩展与 UI 闭环

**修改已有**：[attachment-store.js](../../../src/ai/attachment-store.js)、[attachment-preview.js](../../../src/ai/attachment-preview.js)、[attachment-ipc.js](../../../src/ai/attachment-ipc.js)、[attachment-projection.js](../../../src/ai/attachment-projection.js)、[preload.js](../../../src/preload.js)、[main.js](../../../src/main.js)、[e5-attachments.js](../../../src/renderer/e5-attachments.js)、[app.js](../../../src/renderer/app.js)、[e4-chat-state.js](../../../src/renderer/e4-chat-state.js)（按需局部调整样式）。

**测试**：扩展现有 [E5 store](../../../tests/e5-attachment-store.test.js)、[E5 preview](../../../tests/e5-attachment-preview.test.js)、[E5 IPC](../../../tests/e5-attachment-ipc.test.js)、[E5 preload](../../../tests/e5-attachments-preload.test.js)，新增 `tests/e7-storage-ipc-ui.test.js`。

- **RED**：v2→v3 迁移覆盖损坏旧库或备份绕过 64 MiB 配额；未勾选压缩包条目被偷偷发送；修改压缩包勾选/OCR 选项/目标模型后旧票据仍可 consume；提取文本中的 `@path` 触发二次项目读取；接纳前拒绝产生凭据/网络/compact/usage 副作用。
- **最小实现**：实现外层 v1 + 内层 v3 manifest/record 与 `manifest.v2.backup.enc.json` 原子迁移；新增 Spec §7.2 的四个受控 IPC 通道；在确认面板展示来源定位、截断、OCR 置信度/局限、压缩包清单勾选框及媒体时长/隐私提示；未通过矩阵验证的格式在 UI 保持明确禁用/不支持提示。
- **GREEN**：真 safeStorage 迁移与故障注入、两阶段压缩包勾选、混合附件（文本+文档+图+关键帧）顺序一致、切会话/切模型/取消/删除清理与重启恢复全过。
- **完成门槛**：主进程权威校验闭合，renderer 无法绕过清单授权、能力门槛或预算上限。

### T9：历史、compact、非主消费者隐私与 usage/诊断真相

**修改已有**：[message-schema.js](../../../src/ai/message-schema.js)、[session-compact.js](../../../src/ai/session-compact.js)、[session-export.js](../../../src/ai/session-export.js)、[subagent-runtime.js](../../../src/ai/subagent-runtime.js)、[model-usage.js](../../../src/ai/model-usage.js)、[usage.js](../../../src/ai/usage.js)、[usage-store.js](../../../src/ai/usage-store.js)、[model-errors.js](../../../src/ai/model-errors.js)。

**计划新增**：`tests/e7-compat-privacy-usage.test.js`。

- **RED**：compact/导出/子 Agent/MCP/记忆/PR 收到文档原始字节、未选压缩包清单、音视频字节或本机路径；本地解析/OCR 产生虚假模型 token；远端转写缺失计价依据时计算假费用或把未知变 0；诊断日志记录提取正文或路径。
- **最小实现**：为 `refVersion: 3` 提供统一安全文本/元信息投影；分离本地解析统计与模型/转写 usage；同步错误码映射与脱敏诊断字段白名单。
- **GREEN**：所有非主消费者泄漏负测、旧 E5/E6 会话兼容、actual/estimated/unavailable/cancel 计量与存储 round-trip 全过。
- **完成门槛**：全链路无隐私越权、无虚假账单、无旧数据损坏。

### T10：格式矩阵、分层真机验证与收尾记录

**计划新增**（仅在代码实施后创建，不预填成功）：`scripts/e7-electron-documents-smoke.cjs`、`docs/superpowers/plans/2026-12-10-e7-implementation-verification.md`。

**届时更新已有**：[README.md](../../../README.md)、[Phase E 总规划](2026-10-15-phase-e-product-readiness.md) 的 E7 状态与证据链接；本轮纯文档阶段不勾选完成。

- **RED/负例**：以离线 mock 代替真 Windows LPAC/safeStorage/Electron 验收；未通过恶意/超限样本的格式提前列入 `supported`；live 样本文件名或提示词泄露答案；合并重叠测试计数。
- **最小实现**：建立真 Electron smoke 验证文档/压缩包/OCR/媒体离线端到端闭环与冷重启恢复；整理完整“格式 × 样本 × 准确性”实测矩阵；若需验证真实模型/转写端点，先列明合成无隐私样本、目标 binding、请求次数与费用上限并取得用户单独批准。
- **GREEN**：按第 4 节执行分层测试并运行一次完整串行回归 `npm test`，如实记录通过/失败/skip 与未关闭项。
- **完成门槛**：所有 AC-01～AC-15 均有对应层级实证或明确未关闭原因；未通过 live 验收前仅记录离线完成，不勾选 E7 总阶段完成。

## 4. 验证执行与命令模板

以下命令仅在对应实现文件落盘后执行；本轮纯文档变更不执行构建或测试。

### 4.1 Node 定向测试

```powershell
# T1/T3/T4/T5/T6/T7：契约与独立适配器测试
node --test tests/e7-contract.test.js tests/e7-office-adapter.test.js tests/e7-archive-safety.test.js tests/e7-pdf-adapter.test.js tests/e7-ocr-adapter.test.js tests/e7-media-adapter.test.js

# T8/T9：存储迁移、IPC/预览、兼容、隐私与 usage + E5/E6 回归
node --test tests/e7-storage-ipc-ui.test.js tests/e7-compat-privacy-usage.test.js tests/e5-attachment-store.test.js tests/e5-attachment-preview.test.js tests/e5-attachment-ipc.test.js tests/e6-image-compat-usage.test.js
```

### 4.2 真 Windows 原生隔离与 Electron 验证

```powershell
# 重建并探针校验原生隔离启动器（仅在实施且具备 Windows 工具链时执行）
npm run build:native
node --test --test-concurrency=1 tests/e7-worker-isolation.test.js tests/e6-image-native.test.js tests/e5-attachment-native.test.js

# 实际 Electron 端到端 smoke（清除继承的 ELECTRON_RUN_AS_NODE）
$previousElectronMode = $env:ELECTRON_RUN_AS_NODE
try {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $electron = (Resolve-Path .\node_modules\electron\dist\electron.exe).Path
  $smoke = Start-Process -FilePath $electron -ArgumentList 'scripts/e7-electron-documents-smoke.cjs' -Wait -PassThru
  if ($smoke.ExitCode -ne 0) { throw "Electron E7 smoke failed: $($smoke.ExitCode)" }
} finally {
  $env:ELECTRON_RUN_AS_NODE = $previousElectronMode
}
# 必须核对输出目录 result.json 的 status 与矩阵字段，不能仅凭进程退出码判成功
```

合入前须运行一次完整回归 `npm test`（会触发 `pretest` 重建 native），如实记录本轮结果，不以历史 E5/E6 计数替代。

### 4.3 真实模型 / 转写 Live 验证（单独授权）

1. 预先使用合成无隐私样本（如含特定表格数值的 `.xlsx`、多页合成 `.pdf`、清晰合成 OCR 图、含色块编号的短合成视频、短合成音频），中性文件名且答案保存在测试侧。
2. 外发前向用户明示样本清单、目标 origin/model/协议、最大请求次数与费用上限并取得单独批准；未批准不读凭据、不出站。
3. 核对模型回答是否准确引用来源定位与样本细节，而非泛化描述；未获授权的格式/协议明确标记“未实测”。

## 5. FR → Task → AC 追踪

| Spec 需求 | 实施任务 | 验收标准 |
| --- | --- | --- |
| FR-01 Office/PDF 独立提取与定位 | T1、T3、T5 | AC-01、AC-03、AC-15 |
| FR-02 宏/OLE/加密/XXE/外链拒绝 | T2、T3、T5 | AC-02、AC-03 |
| FR-03 OCR 定位/置信度/局限 | T1、T6、T8 | AC-04、AC-12 |
| FR-04 压缩包两阶段与安全防线 | T4、T8 | AC-05、AC-12 |
| FR-05 E19 可复用压缩包模块 | T4 | AC-06 |
| FR-06 媒体校验/关键帧/转写门控 | T1、T7、T8 | AC-07、AC-12 |
| FR-07 受限 Worker 隔离与清理 | T2、T3–T7 | AC-08 |
| FR-08 依赖安全与许可证准入 | T2、T5、T7 | AC-09 |
| FR-09 唯一硬预算与前验 | T1–T8 | AC-10 |
| FR-10 三层契约与 v2→v3 迁移 | T1、T8 | AC-11 |
| FR-11 预览确认与接纳前零副作用 | T8 | AC-12 |
| FR-12 compact/导出/非主消费者隐私 | T9 | AC-13 |
| FR-13 usage 与脱敏诊断真相 | T9 | AC-14 |
| FR-14 格式×样本×准确性矩阵 | T10 | AC-15 |

## 6. 最终完成清单

- [ ] `.docx`/`.xlsx`/`.pptx`/`.pdf`、OCR、`.zip`、音视频均具备正常/损坏/恶意/超限四类合成样本及真实提取准确性证据。
- [ ] 宏、旧版 OLE、加密文件、XXE/外链、压缩包路径穿越/符号链接/炸弹/嵌套/脚本执行全部 fail closed 且工作区零污染。
- [ ] `src/ai/archive-safety.js` 独立通过非聊天主进程复用测试（满足 E19 复用前提）。
- [ ] 真 Windows 受限 worker（LPAC+Job）无网络/无项目读取/超时清理证据成立；新增第三方依赖（如有）均已完成许可证与离线打包准入评审。
- [ ] 视频关键帧严格共享 E6 4 图 / 2 MiB PNG 与 `vision` 门槛；音频转写受独立能力/时长/隐私确认门控，不冒充实时通话。
- [ ] v2→v3 加密存储迁移、备份配额与旧 E5/E6 会话零损坏通过真 safeStorage 验证。
- [ ] 接纳前拒绝保持凭据/网络/compact/memory/physical usage 全为零；compact/导出/非主消费者零字节泄漏。
- [ ] 本地解析不伪造 token；远端视觉/转写 usage 与诊断日志脱敏一致。
- [ ] 仅通过矩阵验证的格式组合列入 UI `supported` 列表；分层验证记录与未关闭项如实归档后才更新总规划 E7 状态。
