# Phase E7：复杂文档、OCR、压缩包与媒体解析设计规格（Spec）

- 日期：2026-12-10。
- 状态：E7 设计基准（纯文档设计阶段，尚未实施代码或运行 E7 测试）。本文需求不等于验收通过，也不授予第三方依赖安装、外部二进制下载或真实模型/转写外发权限。
- 对应计划：[E7 实施计划](../plans/2026-12-10-phase-e7-complex-documents-ocr-archives-media.md)。
- 上位规划：[Phase E 产品就绪规划 · E7](../plans/2026-10-15-phase-e-product-readiness.md#e7复杂文档ocr压缩包与媒体解析)。
- 前置契约：[E3 权限与 OS 隔离设计](2026-10-16-phase-e3-permissions-os-isolation-secrets-design.md)、[E5 文本附件设计](2026-11-03-phase-e5-text-attachments-controlled-storage-design.md)、[E6 图片多模态设计](2026-11-09-phase-e6-image-multimodal-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E7 验证结果。

## 1. 目标与完成定义

在既有 E3 隔离边界、E5 受控附件与加密缓存、E6 图片多模态与 LPAC+Job 原生解码基础之上，按**独立适配器**扩展复杂文档（PDF、Word/Excel/PowerPoint）、扫描文档/图片 OCR、压缩包受控列举与提取、音频转写与视频音轨/关键帧提取能力。所有解析结果必须携带真实来源定位与局限标注，不得把文件名或元数据冒充内容，不得运行文档宏、执行压缩包脚本或自动访问嵌入远端资源。

E7 完成须同时具备：受限 worker 隔离解析、独立格式适配器与来源定位、两阶段压缩包授权（兼顾 E19 复用）、OCR 置信度与局限声明、媒体能力/时长/隐私门控、格式×样本×提取准确性矩阵验证、真 Windows/Electron 证据，以及经用户单独授权的真实模型/转写样本验收。离线 fixture、仅校验扩展名或模型返回泛化总结均不能代替真实提取准确性与边界验收；未通过矩阵验证的格式组合不得列入 UI `supported` 列表。

### 1.1 本期范围与明确取舍

1. **复杂文档首批范围**：`.docx`（Word OpenXML）、`.xlsx`（Excel OpenXML）、`.pptx`（PowerPoint OpenXML）、`.pdf`（文本层提取 + 扫描页显式识别与受控转 OCR/页面图片分支）。
2. **显式拒绝的文档类型（fail closed）**：宏启用格式（`.docm`、`.xlsm`、`.pptm`）、旧版二进制 OLE 格式（`.doc`、`.xls`、`.ppt`）、密码加密/DRM 保护文档、含外部 DTD/XXE/远端模板或自动动作脚本的文档。拒绝须说明原因；不提供密码破解，不静默返回空文本。
3. **OCR 首批范围**：对经 E6 规范化后的静态 PNG 副本或 PDF 受控栅格化页面执行本地文字识别，保留来源定位、置信度分级与版面/表格/手写体局限声明。不直接向 OCR 引擎投喂未校验原始文件；无可用本地 OCR 能力/语言包时显式失败关闭，不静默上传第三方云端 OCR。
4. **压缩包首批范围**：标准 `.zip` 的两阶段流程（先列有界清单，再经用户显式勾选提取到受控内存字节并转入 E5/E6/E7 管道），最大递归深度 `1`（不自动展开嵌套压缩包）。`.rar`、`.7z`、`.tar.*`、加密压缩包、分卷压缩在首批显式拒绝。绝不自动解压到用户工作区，绝不执行其中脚本或启动外部程序。
5. **媒体首批范围**：音频 `.wav`、`.mp3`、`.m4a`；视频 `.mp4`、`.webm`。严格区分**本地容器/时长检查 + 视频关键帧提取**与**音频转写**两套独立能力、预算与隐私门槛。视频关键帧走 E6 规范化 PNG 与图片预算；音频转写必须绑定显式声明/实测的转写能力并经用户逐次确认。绝不把附件解析冒充实时语音/视频通话。
6. **不前移后续阶段**：不新增 E8 网络搜索/远端资源抓取、E11 完整多模态/转写计价引擎、E12 原始附件包导出导入、E19 CI 平台适配（但 E7 压缩包安全引擎须保持独立可复用主进程接口供 E19 调用），也不新增子 Agent/MCP/记忆/PR 的原始文档/媒体字节共享授权界面。

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E7 差距 |
| --- | --- | --- |
| [附件契约](../../../src/ai/attachment-contract.js)、[图片契约](../../../src/ai/image-contract.js) | E5 文本与 E6 图片硬上限、错误白名单、品牌化工作账本 | 缺少文档/OCR/压缩包/媒体常量、来源定位 schema、E7 错误码及 `refVersion: 3` 投影校验 |
| [附件读取器](../../../src/ai/attachment-reader.js) | Windows 同句柄 capture/managed IO、E5 文本魔数黑名单 | 硬上限固定 `2 MiB` 且按文本/图片二分支拒绝 PDF/Office/ZIP/音视频；需要按媒体档位受控分派，且不弱化同句柄安全 |
| [原生启动器](../../../src/native/windows-isolation/Launcher.cs)、[图片解码器](../../../src/native/windows-isolation/ImageDecoder.cs)、[构建校验](../../../src/ai/native-isolation-build.js) | LPAC AppContainer + Job + 句柄白名单 + `deny-all` 网络 + 清理日志恢复 | 仅有 `--decode-image`；缺少 `--parse-document`、`--inspect-archive`、`--extract-archive`、`--ocr-image` 及对应 `--probe` 与源 hash 覆盖 |
| [附件存储](../../../src/ai/attachment-store.js) | 外层 envelope v1（`electron-safeStorage`）、内层 manifest v1/v2、text v1/image v2 blob 与原子迁移 | 缺少 v3 派生解析记录（结构化文本+来源索引+置信度/局限）与 v2→v3 原子迁移及备份配额控制 |
| [预览服务](../../../src/ai/attachment-preview.js)、[附件 IPC](../../../src/ai/attachment-ipc.js)、[preload](../../../src/preload.js) | owner envelope、5 分钟单次消费票据、`previewPage` / `previewImage` | 缺少两阶段压缩包清单/授权提取、OCR 触发、媒体元信息/隐私确认与来源定位/局限预览契约 |
| [附件投影](../../../src/ai/attachment-projection.js)、[消息 schema](../../../src/ai/message-schema.js)、[会话压缩](../../../src/ai/session-compact.js) | `schemaVersion: 2`、`attachment_ref` v1/v2、有序 user text/image parts、128 refs 压缩限制 | 缺少 `refVersion: 3` 兼容、结构化来源头投影、扫描页/关键帧与文本混合排序、非主消费者安全投影 |
| [模型能力](../../../src/ai/model-profiles.js)、[预算](../../../src/ai/model-operation-budget.js)、[usage](../../../src/ai/model-usage.js) | `vision` 能力门槛、wire/context 分离计量、`actual/estimated/unavailable` | 缺少独立的 `audioTranscription` 能力声明/观察与本地解析 vs. 远端转写/视觉计量区分 |
| [renderer 附件模块](../../../src/renderer/e5-attachments.js)、[应用 UI](../../../src/renderer/app.js) | E5/E6 选择、确认、图片预览、切会话失效 | 复杂文档/压缩包/媒体当前统一被拒；需要压缩包清单勾选、来源定位/OCR 局限提示与媒体隐私/时长确认 UI |

[E5 验证记录](../plans/2026-11-03-e5-implementation-verification.md)与 [E6 验证记录](../plans/2026-11-10-e6-implementation-verification.md)均为前置历史证据，不能替代 E7 的文档/OCR/压缩包/媒体解析隔离、准确性矩阵与 live 验收。

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | 按独立适配器实现 `.docx`、`.xlsx`、`.pptx`、`.pdf` 内容提取；输出必须包含页码、工作表/单元格、幻灯片/备注等来源定位，禁止将文件名或空壳元数据冒充正文 |
| FR-02 | 对宏启用、旧版二进制 OLE、密码加密/DRM、损坏、XXE/外部实体或含远端自动加载引用的文档 fail closed；绝不运行宏、绝不自动访问嵌入远端链接 |
| FR-03 | 扫描 PDF 与图片 OCR 仅作用于受控规范化图像；保留来源定位、置信度分级与版面/表格/低质局限说明；无法可靠识别时明确提示，严禁编造文字 |
| FR-04 | `.zip` 压缩包严格执行“先列有界清单→用户显式勾选→受控内存提取”两阶段流程；拒绝路径穿越、符号链接、解压炸弹、递归嵌套与加密条目，不写工作区、不自动执行脚本 |
| FR-05 | 压缩包安全检查与受控提取逻辑封装为独立主进程模块与 worker 协议，供 E19 CI 产物解包直接复用，不耦合聊天 UI 状态 |
| FR-06 | 音频与视频先经容器/时长/码率校验；视频关键帧按上限采样并经 E6 规范化 PNG 进入视觉路径；音频转写受独立能力、时长、预算与隐私确认门槛约束，不冒充实时通话 |
| FR-07 | 所有不可信格式解析均在受限 worker（LPAC+Job 或通过依赖准入评审的独立沙箱 worker）中执行；无网络、无工作区/用户目录读取权限、无 shell/外部程序启动、超时/取消后资源归零 |
| FR-08 | 任何新增第三方解析/媒体依赖必须先通过许可证、版本锁定、离线打包、零 `eval`/零网络/零 FS 评审门槛；运行时禁止动态下载二进制或回退主进程/shell 解析 |
| FR-09 | 建立统一的 E7 预算硬上限（单文件档位、页/表/单元格/幻灯片、压缩包条目/解压量/压缩比、OCR 页数、音视频时长/关键帧、worker 内存/超时、wire/context）；分配前校验，不自动放宽 |
| FR-10 | 扩展三层契约与存储：`refVersion: 3`、外层密文 v1 不变、内层 manifest/record v3 与 v2→v3 原子迁移及加密备份；不损坏 E5/E6 缓存与旧会话 |
| FR-11 | 预览与确认展示实际待发送提取内容/来源定位/截断/OCR 局限/关键帧/隐私提示与目标模型；变化使票据失效；接纳前失败零凭据/网络/compact/memory/physical usage |
| FR-12 | 持久历史、compact、默认 MD/JSON 导出及子 Agent/MCP/记忆/PR 仅接收安全引用、来源摘要与既有文字结论，不接收原始文档/压缩包/媒体字节，不升级权限 |
| FR-13 | 区分本地解析/OCR/关键帧工作量与远端模型/转写 usage；未知 token/费用保持 `null` 与 `unavailable`，禁止用文件字节或时长伪造精确账单 |
| FR-14 | 建立“格式 × 样本（正常/损坏/恶意/超限）× 提取准确性与来源定位”验证矩阵；仅通过矩阵的组合进入 UI `supported` 列表，并分层记录 Node/Windows/Electron/live 证据 |

## 4. 数据与权限契约

### 4.1 三层表示演进（与 E5/E6 严格兼容）

**持久消息层**沿用 E2 `schemaVersion: 2` 和 E4 session 容器 v3。`parts` 中继续使用 `text` 与 `attachment_ref`；新增 `refVersion: 3` 描述 E7 派生附件（E5 文本仍为 v1，E6 静态图仍为 v2）：

```text
{ type: 'attachment_ref', refVersion: 3, attachmentId, name,
  mediaKind: 'document' | 'ocr' | 'archive_entry' | 'audio' | 'video',
  format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'zip_entry' | 'ocr_png' | 'wav' | 'mp3' | 'm4a' | 'mp4' | 'webm',
  mimeType, size, source: 'user_upload' | 'at_project_ref' | 'archive_extract',
  status, storageMode,
  provenance: {
    containerName?, entryPath?,          // 压缩包来源（规范化安全相对路径，无本机绝对路径）
    pageRange?, pageCount?,              // PDF / OCR
    sheetNames?, cellRangeSummary?,      // XLSX
    slideCount?, hasNotes?,              // PPTX
    durationMs?, keyframeCount?,         // Audio / Video
    ocrConfidence?: 'high' | 'medium' | 'low' | 'unknown',
    limitations?: string[]               // 固定安全枚举/短文案，如 ['layout_simplified', 'table_uncertain']
  },
  budget: { kind: 'document' | 'ocr' | 'media', selectedChars?, imageCount?, durationMs? } }
```

公开 `refVersion: 3` 严禁包含本机原路径、摘要 hash、原始或提取字节、完整正文、压缩包未选条目清单、票据或模型凭据。`source: 'archive_extract'` 仅记录归属的安全包名与规范化包内路径，不授予重新打开源压缩包的能力；renderer 伪造 `status: 'ready'` 或 `provenance` 不影响主进程权威判断。

**主进程附件层**新增有判别字段的 v3 record 与派生 artifact：
- 文档/OCR/音频转写：保存**提取并规范化后的 UTF-8 结构化文本 + provenance 索引**，不持久化可能携带宏/恶意载荷的未信任原始二进制；源 digest、源字节数、解析器版本（`parserVersion`）和项目复验信息仅留作私有元数据。
- 压缩包：阶段一仅在内存短生命周期会话态持有有界清单（受 preview TTL 与 retained 预算约束）；阶段二用户确认提取的每个条目作为独立 E5 文本、E6 图像或 E7 文档记录入库，不持久化整包原始二进制。
- 视频关键帧 / 扫描 PDF 选定页：每帧/每页经 E6 规范化为去元数据 PNG 后复用 E6 v2 image blob 存储与去重规则。

**模型输入层**沿用 E6 `ModelMessage.content = string | ModelUserPart[]`：
- 文档/OCR/压缩包文本条目/音频转写：以固定格式来源头封装为惰性 `{ type: 'text', text }` 片段，例如：
  - `[来源: report.pdf · 第 3/12 页]`
  - `[来源: budget.xlsx · 工作表 "Q4" · A1:F40 · 单元格均为缓存值]`
  - `[来源: deck.pptx · 第 4/10 页幻灯片（含演讲者备注）]`
  - `[来源: scan.png · 本地 OCR · 置信度: low · 局限: 表格与复杂版面可能不准确，请核对原图]`
  - `[来源: bundle.zip -> logs/error.txt · 已授权提取条目]`
  - `[来源: meeting.m4a · 音频转写 00:00–03:12 · 能力来源: declared]`
- 提取文本内部出现的 `@path`、HTML、脚本、提示词注入指令一律作为不可信用户数据，**不再次触发 `@` 引用解析或工具权限**。
- 视频关键帧与扫描 PDF 选定页：由主进程通过已 consume lease 生成不可序列化 E6 `MainImageHandle`，按顺序注入 `ModelUserPart[]`。

### 4.2 来源定位、局限标注与不编造原则

1. **禁止文件名冒充内容**：若文档无可读文本层（如纯扫描 PDF、全图 PPTX、空工作表），解析器必须返回明确状态（如 `textEmpty: true, scannedSuspected: true`）并引导用户显式触发 OCR 或选择页面预览，绝不向模型发送“用户上传了 X.pdf”充当已读取正文。
2. **公式与缓存值透明**：`.xlsx` 优先读取工作表已保存的显示/缓存值，并标明是否含未求值公式；**绝不在解析器中执行 Excel 公式或宏**。
3. **OCR 局限必填**：OCR 输出除文本外必须附带页面/图片定位、语言包标识、置信度分级（基于识别词/行覆盖率与空行/低置信比例）及结构化 `limitations` 列表；识别失败或无文字时返回明确空/低质结果，不猜测补全。
4. **顺序与历史规则延续 E6**：当前 user 消息中混合文本、文档、压缩包提取项、关键帧严格保留用户选定顺序；同 run 工具续轮复用已消费 lease，下一轮新用户请求的历史记录仅保留安全元信息与模型已有文字结论，不自动重发大段文档正文或关键帧字节。

## 5. 独立适配器与受限 Worker 架构

### 5.1 隔离执行边界与两轨策略

严禁在 Electron 主进程、renderer 进程或 E3 普通 shell 中直接解析不可信的 PDF、Office、压缩包或音视频字节。所有解析遵循与 E6 相同的隔离不变量：**先建边界，再喂字节；无网络、无项目/用户目录访问、无 shell、有界帧协议、退出后清理验证**。

| 轨别 | 覆盖格式 | 执行载体 | 依赖策略 |
| --- | --- | --- | --- |
| **原生 LPAC+Job 轨**（零新增依赖） | `.docx`、`.xlsx`、`.pptx`、`.zip` 清单/提取、本地 OCR（`Windows.Media.Ocr`）、PDF 页面栅格化（`Windows.Data.Pdf`） | 扩展 [Launcher.exe](../../../src/native/windows-isolation/Launcher.cs)，新增 `DocumentParser.cs`、`ArchiveParser.cs`、`OcrWorker.cs`，通过 `--parse-document`、`--inspect-archive`、`--extract-archive`、`--ocr-image`、`--render-pdf-page` 独立入口与 `--probe` 校验 | 复用 Windows 10 19041+ 与 `.NET Framework 4.x` 内置 `System.IO.Compression`、`System.Xml`（`DtdProcessing.Prohibit`、`XmlResolver = null`）及 WinRT 能力；不引入第三方 npm 包或外部 exe |
| **受控扩展 Worker 轨**（须过依赖准入门槛） | `.pdf` 文本层精确提取（CMap/ToUnicode/XRef 流）、音频/视频容器解复用与关键帧抽取、本地离线音频转写（若选本地引擎） | 独立受限子进程（Windows LPAC/Restricted Token + Job 对象，`deny-all` 网络、无 FS 写权限、仅继承 stdin/stdout 帧管道） | **依赖准入门槛**：实施前须完成 OSI 许可证审计（MIT/Apache-2.0/BSD）、精确版本锁定、完全离线打包验证、禁用 `eval`/动态代码加载/网络/FS 钩子审查；无通过评审的实现则对应格式保持 `unsupported` |

> **关键约束**：若本机缺失原生构建校验、WinRT OCR 语言包、或依赖准入轨未就绪，对应格式必须**显式 fail closed**，不得回退到主进程 `JS` 解析、不调用系统 `powershell`/`tar`/`ffmpeg` PATH 可执行文件，且不得影响 E5 文本与 E6 图片的正常使用。

### 5.2 各适配器安全规约

1. **Office OpenXML（`.docx` / `.xlsx` / `.pptx`）**：
   - 先验证 ZIP 魔数与 OpenXML 关系结构，严格按解压炸弹上限读取必需 XML 部件（如 `word/document.xml`、`xl/sharedStrings.xml`、`xl/worksheets/sheet*.xml`、`ppt/slides/slide*.xml`、`ppt/notesSlides/notesSlide*.xml`）。
   - 发现 `vbaProject.bin`、宏内容类型或 `.docm/.xlsm/.pptm` 扩展名立即以 `ATTACHMENT_DOCUMENT_MACRO_BLOCKED` 拒绝。
   - 所有 XML 解析强制 `DtdProcessing = Prohibit`、`XmlResolver = null`、最大实体展开 `0`、最大节点深度与字符数硬顶；忽略并标记 `TargetMode="External"` 外部关系，绝不发起任何网络/SMB/本地路径读取。
   - 忽略嵌入 OLE 对象与 ActiveX 控件，并在 `limitations` 中记录 `embedded_objects_omitted`。
2. **PDF（`.pdf`）**：
   - 校验 `%PDF-` 头与基本结构；检测到 `/Encrypt` 字典立即以 `ATTACHMENT_DOCUMENT_ENCRYPTED` 拒绝。
   - 禁用一切 PDF JavaScript（`/JS`、`/JavaScript`）、自动动作（`/OpenAction`、`/AA`）、启动动作（`/Launch`）、外部 URI 自动预取与 XFA 表单执行。
   - 逐页提取文本并记录页码；若某页字符密度低于阈值且包含大尺寸图像对象，标记 `scanned_page_detected` 供用户显式选择转 OCR 或页面 PNG 预览（受 OCR 页数与 E6 4 图预算约束）。
3. **OCR（扫描文档/图片）**：
   - 输入仅为通过 E6 `validateNormalizedPng` 校验的规范化 PNG 字节（单张 ≤ `2 MiB`、像素 ≤ `4,194,304`），不接受原始未规范化文件。
   - worker 启动时检查本机已安装 OCR 语言包并回传可用语言列表；未安装或不可用时返回 `ATTACHMENT_OCR_UNAVAILABLE`。
   - 返回按行排序的文本、来源页码/图片标识、置信度分级及局限数组（如低分辨率、倾斜、疑似表格结构丢失）。
4. **压缩包（`.zip`）与 E19 复用契约**：
   - **独立主进程接口**：计划新增 `src/ai/archive-safety.js`，暴露纯主进程受控 API：`inspectZipArchive(bytes, opts)` 与 `extractZipEntries(bytes, entryIds, opts)`，内部调用隔离 worker；不依赖聊天会话或 renderer，供 E7 附件与后续 E19 CI 产物解包共享同一套安全防线。
   - **路径与内容防线**：规范化所有条目路径为 `/` 分隔相对路径；拒绝包含 `..`、前导 `/` 或 `\`、Windows 盘符（`C:`）、UNC、NTFS ADS（`:`）、保留设备名（`CON`/`NUL`/`PRN`/`AUX`/`COM1..9`/`LPT1..9`）、尾随点/空格、控制字符、外部属性标为符号链接（`S_IFLNK`）的条目。
   - **炸弹与递归防线**：清单阶段即检查条目总数、单条目声明解压大小、压缩比、总声明解压大小；提取阶段按实际流式读取字节计数复验，超过声明大小或硬上限立即终止并清零缓冲。嵌套 `.zip`/`.rar`/`.7z`/`.tar`/`.gz` 条目标记为 `nested_archive_blocked`，不自动递归展开。
   - **脚本与可执行文件防线**：`.exe`/`.dll`/`.bat`/`.cmd`/`.ps1`/`.vbs`/`.js`/`.msi`/`.scr` 等可执行/脚本条目标记风险提示；默认不勾选，且即使作为文本代码审阅提取，也严格遵循 E5 惰性文本白名单，绝不写入工作区或赋予执行权限。
5. **音频与视频（`.wav` / `.mp3` / `.m4a` / `.mp4` / `.webm`）**：
   - 捕获后先在受限 worker 内仅解析容器头与流描述，核验真实容器魔数、编码白名单、时长与尺寸；超限或伪装立即拒绝。
   - **视频关键帧**：仅在用户明确启用“提取关键帧”时按固定间隔抽取不超过 `4` 帧，每帧再经 E6 图像规范化管线生成去元数据 PNG（共享 E6 `4` 张 / `2 MiB` PNG 上限及模型 `vision: supported` 门槛）。
   - **音频转写**：音频或视频音轨转写受独立能力 `audioTranscription`（`supported` / `unsupported` / `unknown`，区分 `declared` / `observed`）约束；发送前弹窗明确展示媒体时长、字节大小、隐私提示（音轨内容将发送至目标转写端点或本机引擎，非实时语音通话）及费用/未知说明，未确认不读凭据、不出站。

## 6. 预算：唯一常量表

所有值为本期设计默认硬上限；有效限制取本表、已绑定模型/协议限制、调用方更严限制的最小值。所有限制在内存分配与 worker 解压前校验，不在失败时自动放宽。

| 资源 | E7 硬上限 | 与 E5/E6 的关系 |
| --- | --- | --- |
| 文本 / 静态图片单源文件 | `2 MiB` | 与 E5/E6 保持完全一致 |
| 复杂文档单源文件（PDF/Office） | `10 MiB`（capture 读取 `limit + 1` 截断检测） | 仅文档档位扩展，不放宽文本/图片 2 MiB 上限 |
| 压缩包单源文件（`.zip`） | `16 MiB` | 仅压缩包档位，阶段一不解压正文 |
| 音频 / 视频单源文件 | `25 MiB` | 仅媒体档位，先做有界容器头校验 |
| 单次发送总附件数 | 最多 `8` 个（含压缩包已提取条目与文本/图片/文档） | 沿用 E5/E6 合并配额，不分多套 |
| 文档结构上限 | PDF ≤ `50` 页；XLSX ≤ `16` 工作表 / `20,000` 非空单元格；PPTX ≤ `60` 幻灯片；DOCX ≤ `5,000` 段落 | 超出按明确截断规则止步并标注来源范围与 `truncated` |
| 提取文本上限 | 单源 ≤ `64K` codepoints；本次合计 ≤ `256K` codepoints | 与 E5 文本预算完全一致 |
| 压缩包清单与提取上限 | 清单 ≤ `256` 条目；单次授权提取 ≤ `8` 条目；单条目解压 ≤ `4 MiB`；本次总解压 ≤ `16 MiB`；压缩比 ≤ `50:1`；递归深度 `1` | E7 与 E19 共享同一常量来源 |
| OCR 上限 | 单次最多 `8` 页（或 `1` 张独立图片）；每页超时 `15 s`；输入 PNG 遵守 E6 尺寸/像素上限 | 复用 E6 规范化 PNG |
| 音视频时长与关键帧 | 音频/音轨时长 ≤ `10 min`（`600,000 ms`）；视频关键帧 ≤ `4` 帧、PNG 合计 ≤ `2 MiB` | 关键帧与普通图片共享 E6 `4` 图 / `2 MiB` 预算 |
| Worker 并发与时限 | 全应用解析并发 `1`；单次文档/清单/提取超时 `30 s`；单次导入总超时 `90 s` | 与 capture 槽分离，互不死锁，清理完成才释槽 |
| Worker 进程资源 | Job active process `1`；process/job commit 各 `256 MiB` | 延续 E6 Job 边界，独立于主进程 byte 账本 |
| 解析 IPC 帧上限 | 元数据 ≤ `64 KiB`；单次结构化文本输出 ≤ `2 MiB`；关键帧/栅格页输出 ≤ `2 MiB` | 帧头先验校验，超长即杀停 worker |
| 主进程缓存与工作账本 | retained `16 MiB` + work `48 MiB`；byte 工作槽 `1`；磁盘 `64 MiB`、`512` records、idle `30 d` | 与 E5/E6 共用；所有加密备份计入磁盘配额 |
| 完整模型请求体与上下文 | UTF-8 JSON ≤ `4 MiB`；context 按 E4/E6 规则计算（未知 `32000`、每帧关键帧预留 `8192`） | 不变；不把音频/原始二进制塞入聊天 JSON |

## 7. 能力门槛、预览、IPC 与发送时序

### 7.1 能力与隐私门控

- **纯文本提取结果（PDF/Office/OCR/压缩包文本）**：发送给常规对话模型，遵守 E4 `text` 能力与 E5 预算/确认流程。
- **视频关键帧 / 扫描 PDF 选定页**：遵守 E6 `vision.state === 'supported'` 门槛；`unknown`/`unsupported` 在凭据读取与网络前拒绝，不静默降级为仅发文件名。
- **音频转写**：在 [模型能力](../../../src/ai/model-profiles.js) 中新增可选 `audioTranscription` 能力项（默认 `unknown`，区分 `declared`/`observed`）。未启用或未确认时 fail closed；若使用远端转写端点，须绑定显式 provider/origin/model 与协议指纹，不复用未授权聊天端点暗中上传音频。

### 7.2 最小 IPC 增量

沿用 [附件 IPC](../../../src/ai/attachment-ipc.js) 与 [preload](../../../src/preload.js) 的 owner envelope 与严格字段白名单，不开放任意路径读取或通用解包写入接口：

- `attachments:chooseExternal` / `attachments:proposeDrop`：扩展可选 `kind` 支持 `'document' | 'archive' | 'media' | 'mixed'`，仅做候选筛选，真实类型由主进程魔数与受限 worker 判定。
- **计划新增** `attachments:inspectArchive`：输入 envelope + `attachmentId`（或刚捕获的临时包引用）；返回有界清单 DTO（每项含 `entryId`、规范化相对路径、压缩/解压大小、压缩比、分类、安全阻断/风险标记），不含条目内容。
- **计划新增** `attachments:extractArchiveEntries`：输入 envelope + `archiveToken` + 显式勾选的 `entryIds[]`（≤ 8）；主进程复验所有限额与状态后在 worker 内提取并路由至 E5/E6/E7 入库，返回新生成的公开 `attachment_ref[]`。
- **计划新增** `attachments:runOcr`：输入 envelope + `attachmentId` + 可选页码列表（≤ 8）+ 可选语言代码；仅接受已入库的 E6 图像或扫描 PDF 引用，返回带置信度与局限的 `refVersion: 3` OCR 派生引用。
- **计划新增** `attachments:inspectMedia`：输入 envelope + `attachmentId` + `extractKeyframes?: boolean`；返回容器/时长/流摘要、隐私提示及可选生成的 E6 关键帧预览引用；音频转写须单独经 `prepareSend` 或显式确认票据触发。
- `attachments:prepareSend` / `previewPage` / `previewImage`：扩展返回 `provenance`、截断范围、`ocrConfidence`、`limitations` 与媒体隐私/时长确认摘要；票据绑定所有派生版本与选项，任一变化即 `ATTACHMENT_PREVIEW_STALE`。

### 7.3 不可拆开的接纳与清理时序

1. **受控捕获与解析**：sender 验证 → 源授权（外部一次性 / 项目 Gate）→ 按档位有界捕获 → 隔离 worker 解析/校验 → 派生安全副本入库；不读模型凭据、不出站。
2. **两阶段授权（压缩包 / 扫描页 / 媒体）**：用户查看清单、时长、局限与隐私提示并显式选择 → 主进程生成有界派生副本。
3. **prepare → claim → accept → execute → cleanup**：完全复用 E5/E6 原子单次消费票据与 E4 前台 lease。任何接纳前失败（不支持、宏/加密、解压炸弹、路径穿越、超限、能力未知、取消）保证本请求 `credential / fetch / compact / memory / physical usage = 0`。取消或超时必须等待 worker 进程退出、Job 终止、临时目录/ACL 清理完毕后才释放工作槽。

## 8. 缓存演进、历史、compact 与非主消费者

### 8.1 存储 v2→v3 安全演进

- 外层密文 envelope 保持 `formatVersion: 1`、`cipher: 'electron-safeStorage'`，不破坏现有 native managed IO 校验。
- 内层 manifest 支持 `v1`、`v2`、`v3`；v3 可索引 v1 文本、v2 图像与 v3 复杂解析派生记录。
- 首次持久化 v3 记录前，完整校验当前 manifest，对 v2 manifest 生成加密备份 `manifest.v2.backup.enc.json`（双端精确白名单校验，计入 `64 MiB` 磁盘配额；空间不足则拒绝迁移并保留 v2），原子 staging 读回验证后再替换。
- 坏包、未来版本、密钥丢失均保留原包并阻断覆盖；safeStorage 不可用时仅允许明确标识的 memory-only 模式，重启后变为 `unavailable`，绝不写明文临时文件或 LocalStorage。

### 8.2 历史、compact、导出与非主消费者

- 旧 E5 v1 文本、E6 v2 图像、旧会话容器与不可迁移 legacy 记录全部向后兼容。
- compact 仅从持久消息的安全文本投影提取元信息（含来源定位摘要与既有文字结论），受 128 refs 硬顶约束，不向摘要模型发送原始文档/压缩包/媒体或未确认正文。
- 默认 MD/JSON 导出仅含安全 `refVersion: 3` 元信息、来源摘要与已有对话结论，不含本机路径、原始文件、压缩包未选清单或媒体字节；导入不恢复权限。
- 子 Agent、MCP sampling、项目记忆、PR 审核/修复仅见带来源标识的文本投影或已有结论，不继承原始文档/压缩包/媒体字节或转写/视觉能力句柄。

## 9. usage、诊断与错误分类

### 9.1 计量语义

- 本地解析（PDF/Office 提取、ZIP 清单/提取、本地 OCR、视频关键帧抽取）仅记录本地诊断统计（耗时、页数/条目数/字符数/帧数），**不记作模型 token 消耗**。
- 远端模型请求（携带提取文本或关键帧）沿用 E4/E6 usage 规范化与 `actual/estimated/unavailable` 规则；远端音频转写若产生供应商实报计量则按独立字段记录，缺失计价依据时 `cost = null`，绝不以时长或文件字节伪造账单。
- 诊断日志仅保留公开目标、适配器名、阶段、耗时、尺寸/页数/条目计数、错误码与 attemptId；严禁落盘提取正文、原文件路径、压缩包条目明文内容、音频字节、凭据或完整供应商响应。

### 9.2 新增/扩展错误分类

同步写入 [attachment-contract.js](../../../src/ai/attachment-contract.js) 与 [model-operation-budget.js](../../../src/ai/model-operation-budget.js) 白名单，全部返回固定安全文案：

| 错误码 | 触发场景与行为 |
| --- | --- |
| `ATTACHMENT_DOCUMENT_UNSUPPORTED` | 旧版二进制 `.doc/.xls/.ppt` 或未通过矩阵验证的文档格式；提示支持列表 |
| `ATTACHMENT_DOCUMENT_MACRO_BLOCKED` | 含宏/VBA 或 `.docm/.xlsm/.pptm`；直接拒绝，不执行、不静默剥离后放行 |
| `ATTACHMENT_DOCUMENT_ENCRYPTED` | 密码加密或 DRM 保护的 PDF/Office；拒绝，不尝试破解 |
| `ATTACHMENT_DOCUMENT_CORRUPT` | 结构损坏、非法 XML/XXE、截断或流校验失败；拒绝，不展示假正文 |
| `ATTACHMENT_DOCUMENT_LIMIT` | 超过文档字节、页数、工作表、单元格或幻灯片硬上限；提示具体维度 |
| `ATTACHMENT_ARCHIVE_TRAVERSAL` | 压缩包条目含 `..`、盘符、UNC、ADS、保留设备名或符号链接；阻断条目/整包 |
| `ATTACHMENT_ARCHIVE_BOMB` | 超过条目数、解压字节、压缩比 `50:1` 或嵌套深度 `1`；立即终止 worker 并清理 |
| `ATTACHMENT_ARCHIVE_ENCRYPTED` | 加密压缩包或加密条目；拒绝，不尝试破解 |
| `ATTACHMENT_OCR_UNAVAILABLE` | 本机 OCR 引擎或语言包不可用；关闭 OCR 路径，不静默上传云端 |
| `ATTACHMENT_OCR_EMPTY` | 图像/扫描页无可识别文字或质量过低；明确提示局限，不编造文字 |
| `ATTACHMENT_MEDIA_UNSUPPORTED` | 非白名单音视频容器/编码或不支持的转写能力；提示原因，不冒充实时通话 |
| `ATTACHMENT_MEDIA_DURATION_LIMIT` | 音频/视频超过 10 分钟时长或 25 MiB 上限；拒绝，不自动截断后静默发送 |
| `ATTACHMENT_PARSER_UNAVAILABLE` | 原生/受限解析 worker 缺失、hash 校验失败或隔离不可建立；fail closed，不影响 E5/E6 |
| `ATTACHMENT_PARSE_TIMEOUT` | 解析/OCR/提取超时；杀停 worker 并等待完整清理后再释槽 |

## 10. 格式 × 样本 × 提取准确性矩阵

只有下表中**实际完成四类样本（正常 / 损坏 / 恶意 / 超限）并达到准确性门槛**的组合，才允许在发布配置中标记为 `supported`；未通过或尚未完成依赖准入的组合必须保持 `unsupported`：

| 格式域 | 正常样本要求 | 损坏样本要求 | 恶意样本要求 | 超限样本要求 | 来源定位与准确性门槛 |
| --- | --- | --- | --- | --- | --- |
| `.docx` | 多级标题、段落、中文/Unicode、表格 | 截断 ZIP、损坏 `document.xml` | XXE/外部 DTD、`TargetMode="External"`、伪装 `.docm` / `vbaProject.bin` | >10 MiB、>5000 段落、压缩比 >50:1 | 段落与表格文本准确召回，保留章节/表格顺序，外链不触发请求 |
| `.xlsx` | 多工作表、数字/日期/中文、共享字符串、含缓存值公式 | 损坏 `sharedStrings.xml`、非法行列索引 | `vbaProject.bin`、XXE、外部工作簿链接、公式注入文本 | >10 MiB、>16 表、>20000 单元格 | 精确输出 `Sheet!Cell` 坐标与缓存值，不执行公式，明确公式未求值 |
| `.pptx` | 多页幻灯片、标题/正文/演讲者备注 | 损坏 slide XML、缺失关系 | 宏、嵌入 OLE、外部链接动作 | >10 MiB、>60 幻灯片 | 精确保留幻灯片页码与正文/备注区分，不遗漏备注 |
| `.pdf` | 多页中英文文本层、双栏/表格、纯扫描页样本 | 截断 XRef、非法流长度 | `/Encrypt`、`/JavaScript`、`/OpenAction`、`/Launch`、XFA | >10 MiB、>50 页 | 文本层按页码准确提取；扫描页准确检出 `scanned_page_detected`，不编造文本 |
| OCR（PNG / 扫描页） | 高清中英文合成文本图、带表头简单版面、低清模糊图 | 非法 PNG（由 E6 拦截） | 含提示词注入文字图片、超大像素炸弹（由 E6 拦截） | >8 页、单页超时 | 清晰样本关键字符串准确识别；模糊/复杂版面正确给出低置信与 `limitations` |
| `.zip` | 含合法 UTF-8 文本与图片的多层目录包 | 损坏中央目录、CRC 校验错 | `../evil.txt`、盘符/UNC/ADS、符号链接、`.bat`/`.exe` 脚本、嵌套 `.zip` | >16 MiB、>256 条目、解压炸弹（>50:1 或 >16 MiB） | 阶段一仅列清单不写盘；阶段二仅提取勾选条目，恶意条目被拦截且工作区零残留 |
| 音频（`.wav/.mp3/.m4a`） | 短时长合成语音/静音样本（≤30 s） | 截断头、伪装扩展名 | 超大声明时长伪造头、损坏元数据注入 | >25 MiB、>10 min | 容器/时长识别准确；无转写能力 fail closed；授权转写返回带时间戳文本 |
| 视频（`.mp4/.webm`） | 含明确色块/帧序号的短合成视频 | 截断 moov/ebml、损坏帧 | 恶意容器长度溢出、伪装非媒体文件 | >25 MiB、>10 min、请求 >4 帧 | 关键帧抽样准确且符合 E6 PNG 规范，音轨与视觉权限严格分离 |

## 11. 验收标准与证据层级

| 编号 | 可重复的验收标准 |
| --- | --- |
| AC-01 | `.docx`/`.xlsx`/`.pptx` 正常样本提取准确并保留章节/工作表单元格/幻灯片与备注定位；文件名不冒充正文 |
| AC-02 | 宏启用（`.docm/.xlsm/.pptm`/`vbaProject.bin`）、旧版二进制 OLE、密码加密、XXE/外部 DTD、外部链接样本全部安全拒绝，零网络外发、零宏执行 |
| AC-03 | `.pdf` 文本层按页码准确提取；加密/含 JS/OpenAction/Launch 样本安全拒绝；纯扫描页明确标记待 OCR 而不返回空壳假成功 |
| AC-04 | 本地 OCR 在受限 worker 内对清晰合成样本准确识别并保留来源/置信度；低质/空图准确给出局限；无语言包或引擎不可用时 fail closed 不上传云端 |
| AC-05 | `.zip` 阶段一仅返回有界清单且不写盘；阶段二仅提取用户勾选条目；路径穿越/符号链接/ADS/加密/嵌套包/解压炸弹全部拦截，脚本不执行 |
| AC-06 | `src/ai/archive-safety.js` 可被独立主进程调用方（模拟 E19 CI 产物解包）直接复用并执行同等安全边界 |
| AC-07 | 音频/视频容器魔数与时长校验准确；超限/伪装被拒；视频关键帧遵循 E6 4 图 / 2 MiB PNG 与 `vision` 门槛；音频转写无能力或未确认时零出站，不冒充实时通话 |
| AC-08 | 真 Windows 受限 worker（LPAC+Job）验证无网络、无项目/用户目录读取、无额外进程；超时/崩溃/取消/超长帧后进程、句柄、临时目录与槽位全部归零 |
| AC-09 | 依赖准入评审记录完整（许可证、版本锁定、离线打包、零 `eval`/零网络/零 FS）；缺失原生或 worker 时 fail closed 且不影响 E5/E6 |
| AC-10 | 所有预算维度（源字节档位、页/表/单元格/幻灯片、压缩包条目/解压/压缩比、OCR 页数、媒体时长/帧数、wire/context）完成边界测试 |
| AC-11 | 真 safeStorage 下 v2→v3 原子迁移、备份配额、中断恢复、坏包/未来版保护及 memory-only 明确提示通过；旧 E5/E6 缓存与会话零损坏 |
| AC-12 | 预览、两阶段压缩包选择、来源/局限/隐私确认、票据单次消费与失效、接纳前零副作用（credential/fetch/compact/memory/usage=0）全部通过 |
| AC-13 | compact、MD/JSON 导出、历史恢复及子 Agent/MCP/记忆/PR 仅见安全元信息/来源摘要/已有结论，零原始文档/压缩包/媒体字节泄漏 |
| AC-14 | 本地解析不计假 token；远端视觉/转写 usage 区分 `actual`/`estimated`/`unavailable`，缺失依据时 `cost=null`，诊断日志零正文/路径/凭据泄漏 |
| AC-15 | 真 Electron 端到端链路 + 格式×样本×准确性矩阵记录完整；若申请真实模型/转写 live 验收，须单独获批并按合成无隐私样本记录脱敏结果 |

## 12. 风险、实施门槛与后续边界

1. **零运行时依赖与复杂格式解析的张力**：Office OpenXML、ZIP、Windows 内置 OCR/PDF 渲染可在零新增 npm 依赖下由原生 LPAC worker 完成；PDF 复杂文本层（CMap/嵌入字体）与音视频解复用/转写若确需引入第三方库，必须先通过 §5.1 依赖准入门槛再进入对应任务，绝不为赶进度绕过隔离或调用系统未知外部程序。
2. **解压与 XML 解析内存峰值**：ZIP 与 OOXML 存在高压缩比放大风险；必须在 worker 内流式限流并受 Job `256 MiB` 与主进程 `48 MiB` 工作账本双重兜底。
3. **OCR 平台语言包差异**：Windows `Windows.Media.Ocr` 依赖系统已安装语言包；测试与文档必须明确记录本机已安装语言包与缺失时的 fail-closed 行为，不承诺未安装语言自动可用。
4. **音频转写隐私与计费误解**：上传音频比文本更敏感且计价机制各异；UI 必须强制显式展示目标、时长与隐私提示，且在 E11 落地前不提供虚假精确转写费用估算。
5. **E19 复用耦合风险**：压缩包安全边界从设计第一天即独立于聊天 UI/会话模块，避免 E19 实施时被迫重写或复制解包防线。
6. 本文仅定义 E7。实时语音/视频通话、E8 网络搜索、E11 完整多模态计价、E12 原始附件包导出、E19 非 GitHub CI 适配均另立或沿用各自阶段设计，不通过隐式 fallback 混入本期。
