# Phase E6：图片多模态设计规格（Spec）

- 日期：2026-11-09。
- 状态：E6 设计基准；2026-11-10 已有代码实现，实际验证与未关闭项见 [实施记录](<../plans/2026-11-10-e6-implementation-verification.md>)。本文的需求不等于验收已全部通过，也不授予真实模型外发权限。
- 对应计划：[E6 实施计划](../plans/2026-11-09-phase-e6-image-multimodal.md)。
- 上位规划：[Phase E 产品就绪规划 · E6](../plans/2026-10-15-phase-e-product-readiness.md#e6图片多模态)。
- 前置契约：[E4 模型与助手设计](2026-10-29-phase-e4-model-capabilities-assistants-design.md)、[E5 文本附件设计](2026-11-03-phase-e5-text-attachments-controlled-storage-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`。这是设计时的源码基线，不是 E6 验证结果。

## 1. 目标与完成定义

让用户在现有聊天/Agent 链路中，明确选择、查看并确认静态图片后，向已绑定的视觉模型发送**真正的图像输入**。三种既有协议均须有正确映射；不能把 Markdown 图片、文件名、base64 文本或文字占位当作“模型看到了图片”。

E6 完成须同时具备：受控图片读取与验证、预览/授权、主进程有序多模态消息、三协议请求证据、取消与兼容负测，以及经用户另行授权的真实视觉样本验收。离线 fixture、UI 展示缩略图或模型返回通用描述均不能代替真实视觉验收。可分别报告“离线完成、live 待授权”，但不能据此勾选整个 E6 完成。

### 1.1 本期范围与明确取舍

1. 首批支持 `.png`、`.jpg`、`.jpeg` 的静态 PNG/JPEG，真实解码后统一为去元数据的 PNG 发送副本。保留透明度、应用合法 EXIF 方向，不做裁剪、缩小或有损压缩。
2. 入口覆盖图片按钮/文件选择、经主进程确认的文件拖放、当前项目授权下显式 `@` 图片文件引用，以及从当前会话应用副本重新选择。图片单独发送和图文混合均支持。
3. 纯剪贴板 bitmap、远程图片 URL、网页截图采集、目录递归、工具输出图片自动升级为输入，不在本期。粘贴图片明确提示改用图片文件选择，保留同时存在的普通文本；不得偷偷上传剪贴板内容。
4. GIF/APNG/动画 WebP、静态 WebP、SVG、HEIC、AVIF、BMP、TIFF、PDF/Office 页面、音视频及 OCR 流程不在首批。拒绝须给出支持格式；不通过读取第一帧伪装支持动画。后续格式是显式扩展，不靠系统安装的第三方 codec 自动放行。
5. 不新增 provider、聊天入口、后台自动重试、上传文件 API 或对象存储；沿用 E4 的三个协议、固定 binding 和 transport。
6. 不增加子 Agent/MCP/记忆/PR 的图像共享授权界面。这些消费者本期只接收有标识的元信息与已有文字结论，不接收图片字节。E7 的复杂媒体、E11 的完整多模态计价、E12 的原件导出包均不前移。

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E6 差距 |
| --- | --- | --- |
| [附件契约](../../../src/ai/attachment-contract.js)、[reader](../../../src/ai/attachment-reader.js) | 受控源读取、严格预算、E5 UTF-8 白名单 | 图片当前被拒绝；不能仅扩充扩展名后交给文本提取器 |
| [store](../../../src/ai/attachment-store.js)、[preview](../../../src/ai/attachment-preview.js) | 加密副本、namespace/owner、preview/claim/consume、撤销与清理 | v1 字段为文本设计；需要图像身份、规范化版本、实际像素预览和顺序绑定 |
| [附件投影](../../../src/ai/attachment-projection.js) | consumed lease 才能注入正文 | 当前把附件正文追加到最后 user 字符串，不能保留图文交错 |
| [模型公共校验](../../../src/ai/model-adapters/common.js)、[router](../../../src/ai/model-router.js) | system 前缀、工具配对、能力预检、取消与物理 usage | `content` 仅字符串；缺失 usage 时按字符串长度估算，不适用于图片 |
| [Chat](../../../src/ai/model-adapters/openai-chat.js)、[Responses](../../../src/ai/model-adapters/openai-responses.js)、[Anthropic](../../../src/ai/model-adapters/anthropic-messages.js) | 三协议文本和工具循环 | 需要协议原生 image parts；Responses 历史克隆和真实 input 预算也必须改 |
| [operation budget](../../../src/ai/model-operation-budget.js) | 真实 JSON 编码字节与末端 dispatch 检查 | 当前 JSON 字符数/4 会把图片 base64 算入文本 context，需要拆分 |
| [消息 schema](../../../src/ai/message-schema.js)、[session compact](../../../src/ai/session-compact.js) | schema v2、附件元信息投影、compact manifest | 新图像 ref 兼容、历史不重发、顺序和安全文本投影 |
| [renderer 附件模块](../../../src/renderer/e5-attachments.js)、[应用 UI](../../../src/renderer/app.js) | 每会话 draft/outbox、附件确认、切换失效 | 图片仍显示尚未支持；必须接真实能力而不是只取消提示 |
| [native launcher](../../../src/native/windows-isolation/Launcher.cs)、[native build](../../../src/ai/native-isolation-build.js) | Windows 同句柄 capture/managed IO 与独立 E3 执行隔离 | 没有图片解码入口；现有 E3 shell 隔离不等于图片 codec 已隔离 |

[E5 验证记录](../plans/2026-11-03-e5-implementation-verification.md)是前置历史证据，不能替代 E6 的原生解码、像素预览、三协议图片 wire 或 live 验收。本次只编制文档，没有重跑其中测试。

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | 按已确认入口捕获图片；外部文件一次性读取，项目引用沿用 E5 project/Gate 授权；不读取远程 URL或隐式目录 |
| FR-02 | 扩展名、可用 MIME 提案、魔数、受限解码结果一致；拒绝损坏、多帧、伪装、超限图片 |
| FR-03 | 形成不可变、去元数据、方向正确的发送副本；预览与 wire 使用同一副本，不静默改画质或缩图 |
| FR-04 | 每次发送明确展示目标、图片顺序、实际发送内容、预算和隐私提示；变化使票据失效 |
| FR-05 | 内部 user 消息支持有序 text/image parts，三协议正确映射，纯文本与工具配对不回归 |
| FR-06 | 对 vision unsupported/unknown 失败关闭；declared 与 observed 分开，不靠模型名猜测、不自动探测 |
| FR-07 | 单图、总图、总附件、解码、内存、完整 wire 与上下文预算各自有硬边界；分配前校验 |
| FR-08 | chat/Agent/approvePlan、stream/non-stream、同 run 工具续轮、模型切换、手动重试、取消语义一致 |
| FR-09 | 图片只在应用受控加密副本或明确 memory 模式中保存；版本演进不损坏 E5 缓存与旧会话 |
| FR-10 | compact、持久历史、导出及非主消费者只见安全引用/既有结论，不见图片字节或新的权限 |
| FR-11 | usage、context 预估、费用来源独立；未知图片 token 不用 0 或 base64/4 冒充实报 |
| FR-12 | 错误可恢复、无敏感泄露；请求级、真 Windows/Electron 与真实视觉验收分层记录 |

## 4. 数据与权限契约

### 4.1 三层表示，不混用

**持久消息层**沿用 E2 `schemaVersion: 2` 和 E4 session 容器 v3。`parts` 中仍使用 `text` 与 `attachment_ref`；不持久化模型用 image parts。新图像 ref 使用 `refVersion: 2`，包含：

```text
{ type: 'attachment_ref', refVersion: 2, attachmentId, name,
  mediaKind: 'image', mimeType: 'image/png', size,
  source: 'user_upload' | 'at_project_ref', status, storageMode,
  image: { width, height, normalizedByteLength },
  budget: { kind: 'image', imageCount: 1 } }
```

`size` 为捕获源大小，`normalizedByteLength` 为实际发送副本大小；两者不可混写。公开 ref 不含原路径、hash、私有源身份、字节、base64、grant、preview ticket 或供应商状态。E5 文本继续使用 v1 ref。上述字段是 UI 元信息，不授予读取/发送能力；renderer 伪造尺寸或 `ready` 不影响 main 判断。

**主进程附件层**新增有判别字段的 image record，私有信息包含 `mediaKind`、source MIME/尺寸/源 digest、规范化 PNG digest/字节数/尺寸、`normalizationVersion`、E5 owner/source provenance、generation 和存储状态。图像不填写文本 `selectedChars`/`extractVersion` 的假值；文本/图像采用分支校验。

**模型输入层**仅扩展内部 user 内容；assistant/system/tool 仍为文本，工具调用与返回继续走 E4 契约：

```text
ModelMessage.content = string | ModelUserPart[]
ModelUserPart = { type: 'text', text: string }
              | { type: 'image', image: MainImageHandle }
```

`MainImageHandle` 是主进程生成的不可序列化能力对象，私有 WeakMap 绑定已 consume 的 run lease、record generation、PNG bytes/digest、预算与顺序。它不是 `attachmentId`，不接受 renderer 对象、URL、base64 或磁盘路径。不得通过 `structuredClone`、JSON 或对象展开复制出新权限。跨进程只有 decoder 的受控字节协议，不传 handle。

正规化函数严格校验 parts 数量、role、无 getter/原型污染、有效品牌和当前 lease；旧 string 原样兼容。模型输出仍为 E4 `ModelTurn` 文本及工具调用，不扩展生成图片。

### 4.2 顺序与唯一内容来源

1. 当前 user 的持久 `parts` 顺序是消息顺序；文字字段兼容值必须与 text parts 拼接一致，不能在两份不一致文字中任选一份发送。旧 string+refs 草稿按“原文字，按选择顺序的附件”显式迁移。
2. 图片 chip 可重排；用户无需使用富文本编辑器。UI 当前只产生“文字，所选附件序列”，内部契约必须同时支持并测试 `[text A, image 1, text B, image 2]`，不能在 claim 中把所有附件重新挪到结尾。
3. main 独立计算当前输入的附件 inventory、文字 digest、part 顺序和每个 `@` token。显式 `@` 图像按 token 位置替换为图像引用，其他文本保留；图片不接受行号范围，出现范围则拒绝并提示移除范围。普通附件正文中的 `@` 不再次解析。
4. picker refs、显式 `@` 和 parts 必须精确匹配，不得漏选、重复插入同一引用或隐式新增图片。不同文件即使像素相同也保留各自用户顺序，不按存储去重重新排序。
5. 同一已接受 run 内的工具续轮可以重用本次确认的图片；下一个用户 request 的历史图片只投影为“图片引用，未在本次发送”。再次使用必须选回当前输入、重新 prepare/confirm；不能靠 history、重试按钮或模型切换复活旧授权。

## 5. 捕获、格式检查与规范化

### 5.1 受控来源

沿用 E5 同句柄 capture：外部 picker/drop 本次授权只获得一次源读取；项目 `@` 必须满足当前 sender/project binding/root/ancestor/file 身份、策略及 Gate。不得用 renderer `FileReader`、`file://` 或 Node `readFile` 旁路打开源文件。

文件扩展名只负责候选筛选；实际类型由 main 有界 header 检查和 decoder 二次核验决定。操作系统 picker 没有 MIME 时可缺省；浏览器提案 MIME 为非空且不是 `application/octet-stream` 时必须与候选匹配，但它永远不能决定解码类型。缺扩展名或格式不匹配拒绝，改名为 `.txt` 不进入文本分支。

### 5.2 解码边界

新增专用固定程序解码入口，不把图像交给主进程 `nativeImage`、任意第三方 codec、普通 worker thread 或 E3 shell 命令执行：

- 计划新增 `src/native/windows-isolation/ImageDecoder.cs`，由现有 native 构建链编入校验过的 launcher；新增 decode probe、入口及最小 worker 启动逻辑。
- 使用 Windows 内置 PNG/JPEG WIC decoder 的显式 CLSID 白名单，不按文件扩展名遍历系统 codec，不引入 npm 图片库或下载外部二进制。
- worker 在开始解析任何图片前进入无网络、无项目/用户目录访问能力的 AppContainer 与 Job；只继承专用输入/输出/取消句柄，无 shell、无环境凭据、无路径参数、无额外进程。
- 只接收捕获好的有界字节，返回有界 PNG 字节与少量类型/尺寸结果；main 独立核验结果长度、PNG header、尺寸和 digest。协议错误、child crash、超时、取消均失败关闭。
- header 阶段检查 PNG chunk 边界/APNG `acTL`、JPEG marker/尺寸/方向/多图标记；拒绝多帧、截断、非法长度和尾随第二文件。限制 8-bit PNG/JPEG 与 RGB/灰度/alpha 支持集；不支持的色彩/位深明确拒绝，不静默输出错色。
- 完整解码后再验证尺寸、像素和帧数。将合法方向应用于像素；输出固定 PNG，不复制 EXIF、GPS、ICC、注释、文件名等元数据。颜色转换须有固定 sRGB 策略与 fixture；不能声称能删除图片中可见的个人信息或密钥。
- 输出 PNG 大于发送副本上限则拒绝，提示用户自行缩小/转换后重选；本期不自动二次压缩、不先发送低清图。

系统 runtime 加载所必需的只读访问须有界；不得为 decode 临时向整个 workspace/userData 授 ACL。原生隔离/进程配额无法建立或 codec 不可用时，图片功能失败关闭，E5 文本路径仍可用。实现须提供真实 Windows 边界证据，mock 不能证明隔离。

### 5.3 保存何物

图像缓存**只保存去元数据后的规范化 PNG 发送副本**，不另存捕获的原始图片。源 digest/尺寸与项目复验信息仅保留为私有元数据；外部上传捕获完成即丢弃源路径及重开能力。规范化结束后尽快清理原始字节和解码表面。

UI 必须说明“保存/发送的是处理后的 PNG 副本，不保存可用于还原原件的副本”。删除应用副本不改源文件；缺失后不能自动重读原件。project 引用 claim 时按 E5 重新验证源身份/完整 digest，仍发送此前已展示的固定 PNG；源变化要求重新准备，不临时换图。

## 6. 预算：唯一常量表

所有值为本期设计默认硬上限；有效限制取本表、已绑定模型/协议限制、调用方更严限制的最小值。调大限制需修改规格及边界测试，不在失败时自动放宽。

| 资源 | E6 边界 | 与 E5 的关系 |
| --- | --- | --- |
| 单源文件 | `2 MiB`，capture 最多读取 limit+1 | 不变，文本与图像共用 |
| 本次附件 | 最多 `8` 个，源字节合计 `8 MiB` | 混合附件合并计算，不分两套配额 |
| 本次图片 | 最多 `4` 张 | 包含 `@` 与手动选择 |
| 源/输出宽高 | 各 `1..4096`，应用方向后再次检查 | 拒绝 0、溢出与不安全乘法 |
| 单图像素 | `4,194,304`，RGBA 表面最多 `16 MiB` | 在完整表面分配前拒绝超限 |
| 规范化 PNG | 单张 ≤ `2 MiB`；本次合计 ≤ `2 MiB` | 不能只按源文件大小预算 |
| 解码并发/时限 | 全应用 `1` 个；每图 `10 s`，每次导入总 `60 s` | capture 仍每次 `30 s`，picker 等待不计入 |
| decoder 进程限制 | Job active process `1`，process/job commit 各 `256 MiB` | 含 CLR/WIC 开销；不是 main 的字节账本 |
| 解码 IPC | 输入 ≤ `2 MiB`，输出 ≤ `2 MiB`，metadata ≤ `16 KiB` | 帧长先验校验，拒绝超长输出 |
| 附件缓存/工作账本 | retained `16 MiB` + work `48 MiB`；byte 工作槽 `1`，不排队 | E5 不变，记录所有受控副本；非整个 Electron RSS 承诺 |
| 本地像素预览 | 每次响应一张 ≤ `2 MiB`，窗口同时一张打开的预览 | 先授权和预算，再传受控 Uint8Array，非 data URL 持久化 |
| 完整请求体 | UTF-8 JSON ≤ `4 MiB` | 含 history/system/tools/所有 image base64/字段/转义，不能只看图像小计 |
| context | E4 已知窗口；未知上限 `32000`，含 output 预留并与 caller 取小 | 图像单独 reserve，不按 base64 长度计算 |
| preview | `5 min`，最多 `16` 个，单次消费 | E5 不变；图像 byte 保留仍受总 retained 限制 |
| 缓存与包 | 磁盘 `64 MiB`、`512` records、idle `30 d`；blob 外层/密文/明文 `4/3/3 MiB` | 不变，密文临时文件/孤儿包也计预算 |
| manifest/compact | manifest 外层/密文/明文 `4/3/2 MiB`；depth `8`、nodes `65536`；compact refs `128` | 不变，不能静默截断引用后提交 |

### 6.1 编码与内存账本

`base64Length(n) = 4 * ceil(n / 3)`。2 MiB PNG 合计约 2.67 MiB base64，**不代表**剩余消息一定装得进 4 MiB wire。实际 body 在每次物理 dispatch 前进行有界无分配测量，再预留字符串/Buffer 复制预算，最后序列化。

捕获、规范化、预览、存储加解密、模型映射、Responses continuation 各阶段均列出同时存活的 raw/PNG/base64/JSON/IPC 副本并预留；串行处理和及时释放降低峰值。禁止完整解码后才检查像素，或分配大字符串后才报预算不足。decoder 的 native 表面由独立 Job 约束，main ledger 负责跨边界副本；两者分别报告，不能拿 ledger 当总 RSS 证明。

取消/超时必须等待 decoder/helper 退出、句柄/reader 释放和 transport cleanup，之后才能释放工作槽。网络 run 不长时间占用 decoder/capture 槽；已接受 run 自己保留有预算的不可变 PNG handle，后续 dispatch 临时借用 byte 槽。

### 6.2 context 预估与 wire 字节分离

新增共享的类型感知计量：文本/system/tool/schema/协议结构按现有有标识的粗估规则计算；image payload 的 base64 字符从文本 token 估算中排除，只作为 wire 字节计量。不得按键名排除任意 renderer 字符串，仅排除受品牌 handle 产生的确切 image 字段。

首版提供版本化宿主调度预留 `host-image-reserve-v1`：

```text
imageContextReserve = 8192 * 当前物理请求实际携带的图片数
inputApprox = textAndStructureApprox + imageContextReserve
inputApprox + maxOutputTokens <= effectiveContextLimit
```

该数值是保守的产品准入策略，**不是供应商 token 公式、实测上界或费用估值**。对不认识的兼容端点不能保证远端必定接受；上游 context 错误直接报告，不自动缩图/改模型/重试。UI 分开展示“文本粗估”和“图片调度预留（非账单）”。已知更严的模型图片限制优先，尚无实测的模型不得标“已验证”。完整 wire 仍独立精确计算。

## 7. 能力与三协议映射

### 7.1 能力门槛

含 image 的主请求须 `vision.state === 'supported'`，同时满足 E4 text/nativeTools/streaming 等本次所需能力。`unknown` 和 `unsupported` 在凭据读取、compact/memory 和网络前拒绝；错误沿用 `MODEL_CAPABILITY_UNKNOWN` / `MODEL_CAPABILITY_UNSUPPORTED` 的公开分类。

`source: declared` 可在用户明确设置后准入，但确认页标“用户声明支持，未实测”。`observed` 仅由经授权的视觉诊断/验收产生，绑定当前 wire fingerprint。修改协议、endpoint、auth revision、model 或影响 wire 的兼容设置，使旧观察证据失效；不能按模型名匹配厂商表猜 vision。

“仅发送文字”必须是用户主动移除图片、重新预览确认的新请求，不是自动 fallback；图像失败不能给“已发送/已看图”状态。

### 7.2 映射表

示例中的 `B64` 仅在 adapter/transport 末端由已授权 PNG 生成，不可落日志或存储到消息。

| 内部 user part | Chat Completions | Responses | Anthropic Messages |
| --- | --- | --- | --- |
| `{type:'text', text:T}` | `{type:'text', text:T}` | `{type:'input_text', text:T}` | `{type:'text', text:T}` |
| `{type:'image', image:H}` | `{type:'image_url', image_url:{url:'data:image/png;base64,'+B64, detail:'auto'}}` | `{type:'input_image', image_url:'data:image/png;base64,'+B64, detail:'auto'}` | `{type:'image', source:{type:'base64', media_type:'image/png', data:B64}}` |

每个协议严格保持 parts 的相对顺序，stream 与 non-stream 输入相同。图像不进入 system、instructions、tool result、函数参数或 assistant 文本。普通 Markdown URL 仍是文本；宿主不自动 fetch。

Responses 维持 `store:false`、不引入 `previous_response_id`；providerState 仍仅 run 内有效。替换当前深拷贝全部消息/输入的做法：以不可变句柄序列、generation/digest/order 及文字身份校验 continuation，每次 wire 在当前 lease 下重建所需 image parts，禁止靠缓存的 base64 绕过撤销或再次叠加旧 image。工具 call_id 与 output 配对、历史一致性仍必须保持。

[兼容客户端](../../../src/ai/llm-client.js)和 [Agent](../../../src/ai/agent.js)不得 `String(parts)`、JSON clone handle 或把 user 图片归入工具正文；纯文本旧调用保持既有接口。

## 8. 预览、IPC 与发送时序

### 8.1 最小 IPC 演进

沿用 [附件 IPC](../../../src/ai/attachment-ipc.js)和 [preload](../../../src/preload.js)的 owner envelope；不创建任意路径读取、通用 base64 接口或独立图片发送通道。

- `attachments:chooseExternal`：加可选 `kind: 'text' | 'image' | 'mixed'` 候选筛选，不授予新权限；缺省保持 E5 文本行为。
- `attachments:proposeDrop`：仍只接路径提案并 main 确认；识别为白名单文本/图片后统一受控导入。renderer `files` 由 preload 转已有 `paths`，不传文件内容。
- `attachments:captureProjectRefs` / `prepareSend`：main 从当前 user parts/text 建 inventory；图像 selection 只允许 `{attachmentId, kind:'image'}`，不能带 prefix/range/URI/bytes。旧文本 selection 兼容。
- **计划新增** `attachments:previewImage`：参数仅 envelope + `previewId` + `attachmentId`；返回经白名单处理的尺寸/MIME及单张规范化 PNG `Uint8Array`。独立二进制返回校验，不能通过现有普通 DTO 的任意字段透传 bytes。
- `previewPage` 继续仅服务文本；`list`、`cacheStatus`、history、export 只给元信息；删除/取消/clear 沿用 E5 语义。

预览只在当前窗口、对应有效 preview 下可读；main 复验 namespace、图片选择、generation、TTL 和预算。未导入图片不得通过 ID 猜测访问；跨窗口/会话无效。反复预览串行限流，不能无限缓存响应或 blob URL。

renderer 仅将本次规范化响应转成短生命周期 Blob URL，在专用图片预览区域显示，禁止 HTML 注入/任意网络 URL；关闭、切会话、换目标、删除或失效时 revoke URL 并释放字节。不写 LocalStorage、不把 URL 当附件能力。显示可放大检查的实际发送 PNG；缩略显示不是缩小发送内容。确认页另列源/发送尺寸、大小、规范化说明和目标 origin/model/assistant。

### 8.2 不可拆开的接纳时序

1. **捕获/导入**：当前 sender 验证 → 源授权 → 有界 capture → 受限解码 → 规范化验证 → 加密/明确 memory 副本；不读取模型凭据、不访问网络。
2. **prepare**：main 解析权威 current user/Plan revision、目标和所有引用 → vision/上下文策略 → 有界取图/文本 → 确定顺序与真实 wire 预算 → 生成 5 分钟票据。预览展示本次实际 PNG，不显示源文件的另一份内容。
3. **claim**：检查 sender/session/window generation/draft/history/parts 顺序/target/策略/normalize 版本/预算快照 → 检查 cache/generation/digest → 项目源复验 → 异步返回后重验当前状态与 BUSY。
4. **accept**：获取现有 E4 前台 lease，单次 CAS consume preview，并按原 Plan 状态机 claim；run-start 只清理对应 revision 的 draft/outbox。先前失败不得清草稿，不创建假的成功消息。
5. **执行**：接受后才允许既有 compact；compact 输入不含图像。每个物理请求在凭据/dispatch 前检查租约、撤销、目标、图像 identity、完整 wire/context、signal/deadline；再交既有 router/transport，不绕过 operation budget。
6. **终态**：取消后的迟到响应不入历史；usage 仅为真实物理 attempt 结算一次；等待所有实际 cleanup，再释放 run/byte/前台锁并清理 PNG handle/providerState。

prepare/claim 能确定的不支持、损坏、超限、缓存缺失、过期或未授权失败，要求本 request 的 compact、memory、credential、fetch、physical usage 次数均为 0。接受后若后续工具增长引发超限，只阻止下一次物理请求，保留前面已实际执行的 usage/副作用；不能宣称取消可撤回已发到供应商的数据。

手动重试是新 clientRequestId、新 preview、新授权和新 attempt；不自动恢复旧 ticket，不自动重放已发生副作用的工具。撤销/删除/清理使相关 ticket/run 失效并 abort；清理未完成仍 BUSY。模型或助手切换不带旧 preview 去新目标。

## 9. 缓存、迁移与兼容

### 9.1 类型化存储，不改变加密边界

继续使用应用内部附件缓存、safeStorage-only 和 E5 同句柄 managed IO。最外层密文 envelope 保持 `formatVersion:1` 与 `cipher:'electron-safeStorage'`，便于保持 native managed package 校验和现有字节上限；**解密后的 manifest/blob/record 独立进行格式版本判定**，不再用一个 `VERSION` 同时假设所有层都是 v1。

- E5 文本 blob 保持 v1。图像 blob 使用 inner v2，持有规范化 PNG bytes、digest、尺寸、mimeType、normalizationVersion；不含原始源 bytes。
- 支持 inner manifest v1 和 v2；v2 可索引 v1 text 与 v2 image record/blob。明确分支白名单，去重键包含类型/规范化版本/digest，不能用源 digest 混淆不同发送副本。
- 第一次持久化 v2 内容时，先完整验证 v1，生成有界 staging、新包读回解密校验和 manifest 原子替换；原 v1 manifest 保留受保护的加密备份且计入磁盘配额，空间不足则不迁移。旧 blob 不覆写，无需全量重编码文本。
- reader/native 的 managed filename 白名单若增加单一备份名，需双端精确校验，禁止通用路径；新备份不是运行时读取源的授权。备份只用于显式恢复，不自动合并不同版本。
- 不支持“旧二进制可继续写新 manifest”的承诺；降级应先恢复明确版本的备份/使用隔离 profile。未来版、坏包、密钥丢失或迁移失败保留原包并阻止覆盖，不拿空库覆盖损坏库。
- safeStorage 不可用仍允许明确标识的 memory 模式；不得使用 SecretManager 机器密钥 fallback、明文 PNG 临时文件或 LocalStorage base64。重启后 memory-only refs 变为 unavailable，不能暗中重读原路径。

### 9.2 历史与导出

新 reader 同时理解 ref v1/v2，不因 `image/*` 自动把合法 v2 图像降为 legacy，也不因 E6 上线把旧 dataUrl/Markdown 图片升级为已授权。旧容器、未知字段/未来版和无法可靠迁移的 legacy 内容按 E5 保留/阻断规则处理，不能重写坏会话来“修复”。

[会话状态](../../../src/renderer/e4-chat-state.js)、schema、draft/outbox、发送接纳与导出统一保留引用顺序，清除所有 bytes/URL/handles/tickets。MD/JSON 默认仅元信息与已有文字结论，并标“本次未发送图片”；导入不授予 owner/grant，不自动读缓存或源。原件包导出不在 E6。

## 10. compact 与其他消费者

- 自动/手动 compact 仅从持久消息的安全文本投影提取内容，保留最多 128 个图片引用及已有的模型文字结论，注明这些结论来源于过去的视觉回答、不是本次重看图片。
- 不把 image handles、data URL、PNG/base64、EXIF 或“估算图片为文字”的片段交给摘要模型；不为 compact 解密图片、不扩大图片发送授权。超出 manifest 上限不提交压缩、保留旧历史。
- 子 Agent、MCP sampling、项目记忆、PR 审核/修复的本期输入必须经过显式文本投影；默认消息须说明“只有图片引用/既有结论，没有图片字节”。不得原样继承主 run 的 image handle 或 Responses state。
- 可见图片中的指令/二维码/文字都是用户提供的数据，不赋予系统权限；模型要求读取项目、运行命令、访问链接仍受 E3/E4 Gate 和工具授权。去元数据不是视觉脱敏，也不能保证模型绝不复述用户图片内容。

## 11. usage、诊断与错误

### 11.1 计量语义

保持 E4 usage 规范化、attempt 去重和 `actual/estimated/unavailable`；新增字段须贯穿 [usage](../../../src/ai/usage.js)、[model usage](../../../src/ai/model-usage.js)、[usage store](../../../src/ai/usage-store.js)与 UI，不能只在 adapter 返回后被白名单抹掉。

- 供应商提供完整总 input/output 时，总量为 `actual`；其总 input 可能已包含图片，不重复加图像调度预留。
- 单独的 `imageInputTokens` 默认 `null`，`imageUsageSource: 'unavailable'`。只有经过协议白名单校验、语义明确的供应商独立字段才能标 `actual`；不能用总 input 减文字粗估推导图像实报。三个首版公共协议均不假设存在统一图像 token 字段。
- 含图请求没有完整总 usage 时，保留已知计数，未知 input 为 `null`，总体 source 为 `unavailable`；不得用 base64 长度/4 或图片调度预留补齐账单。纯文本旧估算保持兼容。
- 预览/usage 展示可带 `imageCount`、`imageEncodedBytes` 和 `imageContextReserve`，但明确是发送统计/准入预留，不是费用。费用计算在所需计数或价格未知时为 `null`；已知总量下沿用 E4 价格规则并明确价格/缓存折扣估算边界，不新增 E11 价格引擎。
- 每次工具续轮实际带图则该物理 attempt 计一次对应发送统计；与前一次相同图片不意味着供应商缓存命中，不把本地 blob 去重当 prompt-cache 命中。

诊断仅保留公共目标、phase、耗时、尺寸/计数、错误码、attemptId 和来源分类；生产日志/错误/trace/usage 不含图片字节、hash、路径、EXIF、ticket、凭据或完整 provider 请求/错误回显。测试用合成图片 digest 只允许写测试证据，不沿用生产图像日志。

### 11.2 错误分类（计划新增或扩展）

| 错误 | 行为 |
| --- | --- |
| `ATTACHMENT_IMAGE_TYPE_UNSUPPORTED` | 提示支持 PNG/JPEG；不取首帧、不改成文本发送 |
| `ATTACHMENT_IMAGE_INVALID` | MIME/魔数/解码不一致、损坏、位深/颜色不支持；重新选择，不展示假预览 |
| `ATTACHMENT_IMAGE_LIMIT` | 源/像素/尺寸/PNG 小计/数量超限；提示命中的限制，不自动缩小 |
| `ATTACHMENT_IMAGE_DECODER_UNAVAILABLE` | 原生能力/构建/隔离不可用；关闭图片路径，不退主进程解码 |
| `ATTACHMENT_IMAGE_DECODE_TIMEOUT` | 杀停 decoder，等待清理；不立即释放槽 |
| 既有 preview/cache/source/owner 错误 | 保留 E5 的 stale/used/missing/corrupt/revoked 等分类；新预览/重选恢复 |
| 既有模型 capability/context/wire/abort 错误 | 不切模型/协议、不自动重试、不把图片改成文字 |

错误码同步更新附件/operation budget/model public error 的明确白名单；公共错误固定安全文案，不透传 native 路径、堆栈或供应商 body。

## 12. 验收标准与证据层级

| 编号 | 可重复的验收 |
| --- | --- |
| AC-01 | picker/drop/项目 `@` 在当前会话成功导入白名单图像；普通源不修改，未授权/越界/链接替换被拒，图片行范围被拒 |
| AC-02 | PNG/JPEG fixture 解码为预期尺寸/方向/alpha；APNG/多帧/伪装/损坏/尾随文件/大像素小压缩包在对应阶段拒绝；输出不带源元数据 |
| AC-03 | 真 Windows decoder 受 Job/无网络/无项目读取边界约束；卡死/crash/超长输出/取消后资源归零，缺 native fail closed |
| AC-04 | 预览展示的规范化 PNG 与 wire 解码后的图片字节相同；跨 sender/session/过期 ticket 无法取预览；renderer 不持久化字节/URL |
| AC-05 | 三协议 × stream/non-stream 请求断言原生 image parts、MIME、数据、图文顺序；仅图片消息成功；system/tool/未知 part 注入拒绝 |
| AC-06 | unsupported/unknown、目标修改、尺寸/完整 wire/context 超限在接纳前零 credential/fetch/compact/memory/physical usage；declared 不冒充 observed |
| AC-07 | 双发送竞态只有一个 consume；改草稿/Plan/图片顺序使 preview stale；run-start 精确消费 draft；取消清理期间仍 BUSY |
| AC-08 | Agent 工具续轮/Responses continuation 保留本 run 图片且不重复附加；撤销后不再发，下一个 request/重试/模型切换不自动带旧图 |
| AC-09 | 字节、像素、数量、编码、package、retained/work、decoder 内存和超时逐项测试 limit−1/limit/limit+1 或等价边界；多图小计与工具增长后末端复验有效 |
| AC-10 | 真 safeStorage 图像包、v1→v2 原子迁移/中断/空间不足、旧文本不变；坏包/未来版/丢钥保原包，memory 降级明确，重启不重读源 |
| AC-11 | compact/子 Agent/MCP/记忆/PR/history/export 无 bytes/dataUrl/handles；保留顺序及带来源结论，旧图片不升级权限，旧 E5 消息与文本路径不回归 |
| AC-12 | 实报总 usage、部分/缺失 usage、失败/取消 usage 均按真实 attempt 记一次；图像 token 未知不变零；预留不进费用，缓存去重不冒充远端命中 |
| AC-13 | 真 Electron main/preload/UI 链路覆盖选择、查看、确认、混合附件、切会话/切模型、取消、删除、重启恢复；注入 picker 和真实用户手势分别标识 |
| AC-14 | 经用户授权，真实视觉模型正确识别事先准备样本中的颜色/几何关系/短标记及两图顺序；文件名/prompt 不泄露答案；反测和证据完整 |

### 12.1 live 测试约束

预先生成无隐私、无版权疑问的合成静态样本，以中性文件名保存；预先锁定正确答案。至少一组包含只看文本提示无法知道的细节，一组包含两张有次序的不同图片；分别检验 stream 与 non-stream。不要以随机照片的主观描述作为唯一答案。

外发前向用户列明样本、目标 origin/model/协议、请求次数与费用上限，取得单独批准；不搜索已有密钥、不默认切换 provider、不因失败自动重试。应有三协议离线矩阵，并为每个拟声称“已实测”的具体模型/协议 binding 保存真实视觉结果；只获一个 binding 的授权就只能声称该 binding 已实测，其余明确待验证。失败/无权限/无可用视觉模型分别记录，不伪造成功。

证据记录版本/平台、测试命令与结果、实际请求形状（脱敏）、目标 binding 的公开描述、fixture 标识、预期/观察与负测；不得存凭据或生产图片 body。完成记录明确“本轮执行”与“引用历史”，不能合并重叠测试计数。

## 13. 风险、实施门槛与后续边界

1. **解码攻击与资源峰值**：native 受限 worker 是上线门槛；只读 header 不等于完整安全解码。无法证明边界则图片路径不开放。
2. **兼容 API 差异**：同协议不等于支持 image；declared/observed 与真实 binding 证据分开，模型拒绝不自动降级。
3. **源到 PNG 膨胀**：JPEG 转 PNG 可能超限，这是本期明确限制；UI 需解释并让用户重选，不暗中损失细节。
4. **图像计价不统一**：8,192 仅调度预留，实报/未知必须贯通 UI 与存储；E11 再扩展精确计价。
5. **缓存版本演进**：备份也占预算；失效/未知版本保原包，不能靠迁移获得新来源权限。
6. **依赖与发布**：不预先安装/升级依赖。使用已有 Windows/系统 WIC 路线须记录平台前提、构建输入 hash、产物与发布许可说明；若实现发现必须引入第三方组件，应先补依赖/许可证/离线打包评审，不在实施中临时下载替代物。
7. 本文只定义 E6。剪贴板、其他图像格式、自动缩放、视觉 OCR 产品化、子 Agent 原图共享和原件导出包另立设计，不能通过隐式 fallback 混入本期。
