# Phase E6：图片多模态实施计划（Plan）

- 日期：2026-11-09。
- 状态（2026-11-10）：代码已实施，已有定向离线、Windows decoder、实际 Electron 三协议链路证据；完整回归及未关闭验收见 [E6 实现与验证记录](<2026-11-10-e6-implementation-verification.md>)。真实视觉外发未授权/未执行，E6 总阶段不勾完成。
- 设计依据：[E6 Spec](../specs/2026-11-09-phase-e6-image-multimodal-design.md)。预算、数据契约与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E6](2026-10-15-phase-e-product-readiness.md#e6图片多模态)；前置 E4、E5，安全约束继承 E3。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`。
- 本计划不包含工期承诺、依赖升级、Git 提交或模型外发授权。日期仅标识文档版本。

## 1. 固定范围与实施原则

1. 首批 PNG/JPEG 静态图片，受控捕获后规范化为去元数据、方向正确的 PNG；不缩小、不裁剪、不做有损压缩。源文件、尺寸或规范化副本超限即明确拒绝。
2. 支持 picker、确认后的文件拖放、当前项目显式 `@` 图片、当前会话副本重新选择；纯剪贴板 bitmap/远程 URL/其他图像格式/复杂文档/OCR 不在本期。
3. 扩展现有 E5 store/preview/IPC/lease，不再建平行的“图片上传服务”；沿用现有 E4 foreground lease/router/transport，不增加 provider 或自动 fallback。
4. 只在当前已接受主 run 内产生主进程 image handle。持久消息保存 ref，不保存 byte/URL/handle；默认下一个 request 不重发历史图片。
5. 三协议必须输出原生 image parts；所有 context 估算与 usage 路径排除 base64 文本假账单。图片调度预留与实报 token、费用分离。
6. 解码必须先建立专用原生边界，再处理不可信图片；mock 不能代替真实 Windows/Electron 验收。不引入未评审的 npm codec 或临时下载解码器。
7. 仅修改 E6 必需位置。前置历史记录不回写成新结果，E4/E5 原有未关闭验收不因 E6 文档或离线结果自动变为完成。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 读取工作区约束，确认实际 HEAD、dirty 文件和平台；已有 `.dsh-work/` 等用户/会话产物不得清理或纳入本阶段提交。
- 复核 [E4 设计](../specs/2026-10-29-phase-e4-model-capabilities-assistants-design.md)、[E5 设计](../specs/2026-11-03-phase-e5-text-attachments-controlled-storage-design.md)和 [E5 实施证据](2026-11-03-e5-implementation-verification.md)。确认 E5 capture/safeStorage/lease 的必要能力在本机可用；缺失时如实阻断相应 E6 验收。
- 确认 [现有 native 构建入口](../../../scripts/build-windows-isolation.cjs)及 [构建校验模块](../../../src/ai/native-isolation-build.js)；不要将 E3 的 shell 执行隔离误认为已提供图片解码隔离。
- 建立匿名合成图片 fixture 与预期值，禁止从用户项目/聊天中挖取私人图片充当测试样本。
- 本阶段未要求安装、升级依赖或新建 worktree；如实现确需新增依赖，应先评审许可证、原生打包、离线使用和版本锁定，再调整设计。

### 2.2 任务图

```text
T1 契约与预算
 ├─ T2 受控图片解码 ─ T3 存储与版本兼容 ─ T4 预览/票据
 └─ T5 有序投影与三协议 ─────────────────┘
                  T4 + T5 ─ T6 主流程与 UI
                  T3 + T5 ─ T7 历史/compact/消费者
                  T1 + T5 ─ T8 usage/诊断
                  T2..T8 ─ T9 集成、live 与验收记录
```

任务按依赖完成，不以“先隐藏不支持入口”代替后端实现。T5 可用主进程测试工厂构建 handle 做离线测试，但生产 handle 只能来自已 consume 的附件 run。各任务采用 RED → 最小实现 → GREEN；不要求为每个小分支新增测试文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | 类型、预算、错误与公开 DTO 契约落定 | 前置核对 |
| T2 | 白名单图像规范化与受限 worker 证据 | T1 |
| T3 | image blob/ref、v1/v2 安全迁移与恢复 | T1、T2 |
| T4 | 实际像素预览、顺序绑定、单次消费与失效 | T3 |
| T5 | 主进程有序 parts、三协议与逐次 wire/context 检查 | T1 |
| T6 | UI 到已接受主 run 的完整发送/取消闭环 | T4、T5 |
| T7 | 历史、compact、其他消费者无字节越权 | T3、T5 |
| T8 | usage/费用/诊断端到端真实语义 | T1、T5 |
| T9 | 分层证据与最终范围核对 | T2–T8 |

## 3. 分任务实施

### T1：类型、预算、公开投影与错误契约

**修改已有**：[attachment contract](../../../src/ai/attachment-contract.js)、[message schema](../../../src/ai/message-schema.js)、[model operation budget](../../../src/ai/model-operation-budget.js)、[model common](../../../src/ai/model-adapters/common.js)。

**计划新增**：`src/ai/image-contract.js`（图像分支常量、主进程 handle 品牌与类型感知计量公共规则）；`tests/e6-image-contract.test.js`；`tests/helpers/e6-image-fixtures.js`（无隐私合成样本和预期值）。避免创建重复的 E5 全局预算对象。

- **RED**：合法 image ref v2 被旧 normalize 降级；user parts 被拒/转字符串；伪造 handle、非 user 图片、getter/原型污染、重复 refs；图片 token 被计成 base64/4；混合附件可绕过总配额。
- **最小实现**：遵照 Spec §4/§6 定义 text/image 分支、旧文本兼容、主进程品牌与生命周期。统一常量、错误白名单，区分 wire bytes、text approximation、image reserve 和 provider usage。公开 ref 仅保留白名单信息。
- **GREEN**：限值与序列化边界；ref 的 `ready`/尺寸不能授能；handle 无法通过 JSON/clone 重建；旧文本接口不变。测试工厂不经 preload、生产 IPC 或可被 renderer 调用的全局对象暴露。
- **完成门槛**：常量无重复或冲突；未知类型/版本 fail closed；Spec 的预算在主进程有唯一来源。

### T2：受控捕获、WIC 规范化与解码清理

**修改已有**：[attachment reader](../../../src/ai/attachment-reader.js)、[native launcher](../../../src/native/windows-isolation/Launcher.cs)、[native build](../../../src/ai/native-isolation-build.js)、[native build script](../../../scripts/build-windows-isolation.cjs)。

**计划新增**：`src/ai/image-decoder.js`（主进程受控 worker bridge）；`src/native/windows-isolation/ImageDecoder.cs`；`tests/e6-image-native.test.js`。构建产物仍沿现有打包规则，源码列表、hash 与 probe 必须覆盖新输入，不手写伪造构建 manifest。

- **RED**：PNG/JPEG 仍被 E5 文本路径拒绝；伪装 `.txt`/错误 MIME、APNG/多帧、截断/尾随内容、小文件大像素、非法尺寸乘法；worker 无隔离/多余句柄/网络或项目文件可访问；卡死、取消或输出越界不释放。
- **最小实现**：捕获完成后按可信检查结果分派，不改弱现有 same-handle IO。decoder 只收有界 bytes，不收源路径；显式内置 WIC PNG/JPEG codec、帧/位深/颜色校验、方向与 sRGB 策略、去元数据 PNG。worker 在解码前进入专用 AppContainer/Job，单进程/内存/时限/输出限制，父进程只接受严格 framed 结果。
- **GREEN**：正确尺寸/方向/透明度与像素结果；EXIF/GPS/ICC/注释不进入输出；源文件不变。以真实 Windows 验证网络/项目访问拒绝、Job kill/parent death/timeout/异常输出及句柄退出；无原生组件时明确 fail closed，不退 main 解码。
- **完成门槛**：列出 worker 实际权限、继承句柄、预算与清理证据；对“进程内存上限”与“受控 byte 账本”分别验证。E5 capture probe/managed probe 与 E3 执行测试保持兼容。未证明原生边界不得开放 UI 图片发送。

### T3：图像副本存储、版本演进与恢复

**修改已有**：[attachment store](../../../src/ai/attachment-store.js)、[attachment contract](../../../src/ai/attachment-contract.js)、[message schema](../../../src/ai/message-schema.js)；如增加唯一加密备份名称，同步修改 [reader](../../../src/ai/attachment-reader.js)和 [native launcher](../../../src/native/windows-isolation/Launcher.cs)的精确名称白名单。

**复用/扩展已有测试**：[E5 store 测试](../../../tests/e5-attachment-store.test.js)、[E5 message schema 测试](../../../tests/e5-message-schema.test.js)；图像版本专项集中于计划新增的 `tests/e6-image-lifecycle.test.js`。

- **RED**：v2 image record/blob 被旧 VERSION 检查拒绝；错误类型去重合并；源 raw 被当 PNG 保存；未知/坏 manifest 被覆盖；迁移中断丢 v1；磁盘备份绕过配额；无 safeStorage 明文降级。
- **最小实现**：外层 envelope v1 不变，inner manifest/blob/record 分版本；v1 文本不重编码，v2 图像只保存规范化 PNG。私有 provenance 与公开 DTO 分离，去重包含类型/规范化版本/digest。原子 staging→读回验证→commit，v1 manifest 加密备份计预算；不足则不迁移。
- **GREEN**：真 safeStorage 和 mock 故障注入分别记录；round-trip、重启、missing/corrupt/expired/deleted、密钥不可用、future version、迁移中断/空间不足/并发取消。原始外部文件路径不持久化；project source 授权不因重启复活。
- **完成门槛**：已有文本记录/namespace 可继续读取；坏包/未知版本保原包，明示 memory-only；清理只删除受控应用副本，删除/clear 会使活动引用失效，不触碰源文件。

### T4：实际图片预览、票据与精确顺序

**修改已有**：[attachment preview](../../../src/ai/attachment-preview.js)、[attachment IPC](../../../src/ai/attachment-ipc.js)、[preload](../../../src/preload.js)及 [main 附件接入](../../../src/main.js)。

**测试**：扩展 [E5 preview](../../../tests/e5-attachment-preview.test.js)、[E5 IPC](../../../tests/e5-attachment-ipc.test.js)、[E5 preload](../../../tests/e5-attachments-preload.test.js)，图像生命周期集中于计划新增 `tests/e6-image-lifecycle.test.js`。

- **RED**：跨会话/窗口通过 ID 取图；过期/已用 preview 可取 bytes；reorder/模型切换后还能 consume；claim 把交错 parts 全部移到末尾；`@image:L1-L2` 被当文本范围；预览来源与将发送图像不一致。
- **最小实现**：最小扩展 kind/typed selection，并增加单用途 `attachments:previewImage`。main 解析 current user/Plan 的权威 inventory，精确绑定 parts 顺序、目标、源/PNG digest、normalizationVersion、预算、draft/history/Plan revision。previewImage 独立二进制白名单和严格预算，不扩展普通 DTO 为任意 bytes 接口。
- **GREEN**：预览 PNG 与待发送副本一致；预览 TTL/16 槽/retained 限制；源变更/缓存删除/授权撤销的失效传播；双 claim 只接受一次，cancel/close 直到资源实际释放才退槽。每个接纳前失败断言 credential/fetch/compact/memory/usage 全为零。
- **完成门槛**：无新“按路径读图片”IPC；外部源 capture 后不能重开；项目 claim 仍走身份和完整 digest 复验。普通 metadata API 不返回字节。

### T5：有序多模态投影、三协议与逐次预算

**修改已有**：[attachment projection](../../../src/ai/attachment-projection.js)、[common](../../../src/ai/model-adapters/common.js)、[router](../../../src/ai/model-router.js)、[operation budget](../../../src/ai/model-operation-budget.js)、[Chat adapter](../../../src/ai/model-adapters/openai-chat.js)、[Responses adapter](../../../src/ai/model-adapters/openai-responses.js)、[Anthropic adapter](../../../src/ai/model-adapters/anthropic-messages.js)、[transport](../../../src/ai/model-adapters/transport.js)、[LLM client](../../../src/ai/llm-client.js)。

**计划新增**：`tests/e6-image-wire.test.js`，复用 [E4 router 测试](../../../tests/e4-model-router.test.js)和 [E5 router 测试](../../../tests/e5-attachments-router.test.js)的 transport/stream helpers。

- **RED**：合法 user image parts 失败；数据变为 text/base64/Markdown；顺序改变；未知/unsupported vision 仍读 credential；Responses clone 破坏品牌或旧 input 绕过撤销；wire 小计合格但加 tools/history 后越界。
- **最小实现**：从 consumed lease 生成 immutable image handle，纯文本仍 string；实现 Spec §7 的三种映射并保持工具配对。统一类型感知 context reserve 与精确 wire 预算，覆盖 prepare 与每个物理 dispatch，包含动态 tools/system、Responses continuation。
- **GREEN**：三协议 × stream/non-stream，纯图片、两图交错文本、混合文本附件；解码 wire base64 对比已确认 PNG fixture；不存在 URL fetch、上传 API、自动协议切换。工具续轮不重复追加、不丢图；撤销/终态/新 request 后 handle/state 不可用。
- **完成门槛**：原生 image parts 在最终 fetch body 中可断言，不仅在中间 DTO 出现；不把 image 放进 system/tool/assistant；已确认图像 base64 只在末端有界产生，无持久化/日志副本。

### T6：主流程、图片 UI 与接纳/取消闭环

**修改已有**：[main](../../../src/main.js)、[Agent](../../../src/ai/agent.js)、[renderer 附件模块](../../../src/renderer/e5-attachments.js)、[renderer app](../../../src/renderer/app.js)、[会话状态](../../../src/renderer/e4-chat-state.js)；按实际需要局部修改现有页面样式，不重构聊天布局。

**测试**：复用 [E5 renderer](../../../tests/e5-attachments-renderer.test.js)、[E5 session compatibility](../../../tests/e5-attachments-session-compat.test.js)、[E4 main IPC](../../../tests/e4-main-model-ipc.test.js)，在计划新增 `tests/e6-image-lifecycle.test.js` 中补图片接纳竞态。

- **RED**：图片按钮只 toast；pending image 在切会话后串入另一草稿；pure-image 不能发送；declared 冒充 observed；预览 Blob URL 泄露；未接纳即清 draft；取消后前台提前空闲；Plan 旧 revision 带图执行。
- **最小实现**：图片按钮接 picker；附件 chip 显示源/发送大小、方向规范化、storageMode、目标与能力来源；顺序可调整。图片预览只生成一个短命 Blob URL，明确“非自动视觉脱敏”。main 将 E6 接入原 claim→foreground→consume→run-start→router→cleanup 链路，不设第二套锁。
- **GREEN**：图片/文字混合、单图无文字、drop 确认拒绝、纯 bitmap paste 提示、切会话/切模型/重排/重试/Plan 批准、重复发送、窗口关闭、native 与网络取消。提前失败不清草稿；新 revision 草稿不被迟到 run-start 清除；删除只改应用副本。
- **完成门槛**：本 run 内所有工具续轮保留权限与预算检查；下 request 历史默认不带图。“仅文字发送”必须移除图片并重新确认，不是静默降级。

### T7：历史、compact、导出与其他消费者隐私

**修改已有**：[message schema](../../../src/ai/message-schema.js)、[session compact](../../../src/ai/session-compact.js)、[renderer session state](../../../src/renderer/e4-chat-state.js)、[subagent runtime](../../../src/ai/subagent-runtime.js)及实际调用主投影的消费者。先在明确调用点修复，不全仓重构所有消息处理。

**计划新增**：`tests/e6-image-compat-usage.test.js`；扩展 [E5 projection](../../../tests/e5-attachment-projection.test.js)、[E5 session compatibility](../../../tests/e5-attachments-session-compat.test.js)、[E4 consumers](../../../tests/e4-model-consumers.test.js)。

- **RED**：compact transcript/记忆/PR/MCP/子 Agent 收到 image bytes/handle；v2 ref 被误标 legacy；旧 dataUrl 因 E6 自动恢复；storage/export 丢顺序或带票据；compact 超 128 refs 仍提交。
- **最小实现**：显式文字/元信息投影，与主 run 图像投影分离；保留已有视觉结论及来源说明。E2 v2/E4 v3 加性扩展；未知版与不确定旧容器保留/阻断，恢复只建立受控副本 owner，不授予新发送授权。
- **GREEN**：所有列举消费者的最终输入做泄漏负断言；持久化、MD/JSON、恢复/导入不读图/源；旧 E5 文本/draft/outbox/不可迁移 legacy 兼容；128 refs 边界与失败不提交。
- **完成门槛**：非主消费者只见“未发送图片、仅引用/已有结论”，无绕过 projection 的 providerState；不新增跨 Agent 图片共享授权能力。

### T8：usage、费用与安全诊断

**修改已有**：[common usage normalize](../../../src/ai/model-adapters/common.js)、[model usage](../../../src/ai/model-usage.js)、[usage](../../../src/ai/usage.js)、[usage store](../../../src/ai/usage-store.js)、[operation budget](../../../src/ai/model-operation-budget.js)、[model errors](../../../src/ai/model-errors.js)、[renderer app](../../../src/renderer/app.js)。按需将经授权的视觉观察写入 [模型能力](../../../src/ai/model-profiles.js)既有 observed 路径，不能从普通 renderer 声明注入 observed。

**测试**：计划新增 `tests/e6-image-compat-usage.test.js`，扩展 [E4 usage](../../../tests/e4-model-usage.test.js)、[E4 errors/usage](../../../tests/e4-model-errors-usage.test.js)。

- **RED**：无 usage 的图像请求用字符串/4生成精确 input；预留计入费用；总 input 重复加图像 token；未知值变 0；stream cancel 双记 attempt；公共错误回显 body/路径/票据。
- **最小实现**：按 Spec §11 贯通新白名单字段及 null 语义；完整供应商总量仍 actual，图像分项未知，缺失总量不做 base64 估值。调度预留/发送统计/账单三者分栏；缺少计价依据则 cost=null。新增 image 错误码进入附件与模型错误映射。
- **GREEN**：actual/partial/missing/error/cancel/usage-disabled、工具续轮、配置变更及存储 round-trip；未知图像 token 不与 actual 总量重复计算。本地副本去重不记供应商缓存命中。诊断仅安全尺寸/计数/目标/错误/attempt。
- **完成门槛**：UI 不显示未经依据的图像精确 token/费用；生产诊断无 raw request/PNG/hash/EXIF/source path/credential。

### T9：分层验证、真实视觉验收与收尾记录

**计划新增**：`scripts/e6-electron-images-smoke.cjs`、`docs/superpowers/plans/2026-11-09-e6-implementation-verification.md`。验证记录在实施发生后创建，不预填成功。

**届时更新已有**：[README](../../../README.md)、[Phase E 总规划](2026-10-15-phase-e-product-readiness.md)的 E6 状态/证据链接；本轮文档阶段只增加 spec/plan 索引，不勾选完成。

- **RED/负例**：通过 fixture 的路径仍未连接真 main/preload；live 文件名/prompt 泄露答案；UI 仅展示图片但 fetch 是文本；只有 mocked picker 却记录“真实手势通过”；重叠测试数量被相加夸大。
- **最小实现**：建立明确分层的 Electron harness，使用合成样本和 `.invalid` mock endpoint 验证真实 IPC/解码/存储/UI/transport 组合；真实手势另行验收。先完成离线正反测，再单独请求真实视觉外发授权。
- **GREEN**：执行下节范围匹配的测试。live 记录事先锁定样本答案、两图顺序、stream/non-stream、目标 binding、请求数/费用上限、观察与失败；无授权就记“未执行”，不换 provider 寻找可用密钥。
- **完成门槛**：所有 AC 有证据或明确未关闭原因；前置/离线/Windows/Electron/live 分开。没有 live 视觉成功时只记录离线完成，E6 总阶段仍未完成。

## 4. 验证执行与命令模板

以下命令仅在对应文件已实现后运行。小步修改先跑目标测试，再按实际触及边界扩展；不因纯文档变更执行编译/全量测试。

### 4.1 Node 定向测试

```powershell
# T1/T5：计划新增的契约与 wire 测试 + 已有兼容测试
node --test tests/e6-image-contract.test.js tests/e6-image-contract-boundaries.test.js tests/e6-image-wire.test.js tests/e4-model-router.test.js tests/e5-attachments-router.test.js

# T3/T4/T6：实际按 preview/store/main/renderer 拆分生命周期测试
node --test tests/e6-image-preview.test.js tests/e6-image-store.test.js tests/e6-image-main.test.js tests/e6-image-renderer.test.js tests/e5-attachment-store.test.js tests/e5-attachment-preview.test.js tests/e5-attachment-ipc.test.js tests/e5-attachments-preload.test.js tests/e5-attachments-renderer.test.js tests/e4-main-model-ipc.test.js

# T7/T8：投影、历史、消费者与计量
node --test tests/e6-image-compat-usage.test.js tests/e5-attachment-projection.test.js tests/e5-message-schema.test.js tests/e5-attachments-session-compat.test.js tests/e4-model-consumers.test.js tests/e4-model-usage.test.js tests/e4-model-errors-usage.test.js
```

不得在文件尚未新增时把“找不到测试文件”记录成测试失败或跳过通过。Node 直接运行不触发 `pretest`；涉及 native 的测试要求先完成相应构建/probe。

### 4.2 真 Windows / Electron

```powershell
# 会生成/更新受控 native 构建产物；仅在实施和具备 Windows 工具链时执行
npm run build:native
node --test tests/e6-image-native.test.js tests/e5-attachment-native.test.js

# 实际 Electron，不是 Node；仅在此 shell 暂时清除继承的 Node 模式
$previousElectronMode = $env:ELECTRON_RUN_AS_NODE
try {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $electron = (Resolve-Path .\node_modules\electron\dist\electron.exe).Path
  $smoke = Start-Process -FilePath $electron -ArgumentList 'scripts/e6-electron-images-smoke.cjs' -Wait -PassThru
  if ($smoke.ExitCode -ne 0) { throw "Electron smoke process failed: $($smoke.ExitCode)" }
} finally {
  $env:ELECTRON_RUN_AS_NODE = $previousElectronMode
}
# 必须检查脚本输出目录的 result.json status，不能只凭 Windows GUI 进程 exit code

# 追加独立 instrumented worker 故障/资源边界；不要与其他 native/Electron 测试并发
$previousBoundaryMode = $env:CODEX_E6_BOUNDARY_NATIVE
try {
  $env:CODEX_E6_BOUNDARY_NATIVE = '1'
  node --test --test-concurrency=1 tests/e6-image-native-boundaries.test.js
  if ($LASTEXITCODE -ne 0) { throw 'E6 native boundary verification failed' }
} finally {
  $env:CODEX_E6_BOUNDARY_NATIVE = $previousBoundaryMode
}

# Node 仅作协调器，内部顺序启动两个实际 Electron 进程，验证 DPAPI/迁移/冷存储恢复
node scripts/e6-electron-storage-smoke.cjs

# 先执行完整 UI 生命周期，再关闭 app 并启动第二个实际 Electron 进程验证冷恢复
node scripts/e6-electron-lifecycle-smoke.cjs --restart
```

测试需分别记录真实 WIC/AppContainer/Job、safeStorage、Electron main/preload/renderer 与 mock fetch 的边界；`.invalid` 端点禁止回落到真实网络。原生 smoke 必须能够验证缺组件/版本错/hash 错的失败关闭，以及 cleanup 后无遗留进程/句柄/byte 预留。

E6 触及统一消息、router、存储和 native 构建，最终合入前应安排一次完整回归 `npm test`；它会执行 `pretest` 重建 native，不能当只读检查。记录当次完整结果、超时/skip/已知失败原因，不用局部通过覆盖全量失败，不将历史 E4/E5 的结果充当本次全量证据。是否另跑打包由 native 发布规则或实测失败决定，不默认安装/升级或执行无关发布。

### 4.3 真实视觉测试（单独授权）

1. 展示中性命名的合成 PNG/JPEG 样本及预期验证项目；答案保存在测试侧，不放入请求文字/文件名。
2. 明示拟发送的样本、origin/model/协议、最多请求次数、费用上限和 stream/non-stream 方案，请用户批准。未批准不读取凭据、不发请求。
3. 对已授权 binding 发送预先锁定的细节题和两图顺序题，核对具体颜色/位置/几何关系/短标记，不以“收到图片”“这是一张图”等泛答判成功。
4. 仅对通过的 binding 记录 observed；三协议离线成功不代表所有兼容端点视觉成功。未授权的协议/模型保留“未实测”，不自动跨 provider 补齐。
5. 失败后停止该轮并记录，不无上限重试。证据中只放合成样本标识和脱敏结果，不记录凭据或生产图片 body。

## 5. FR → Task → AC 追踪

| Spec 需求 | 实施任务 | 验收 |
| --- | --- | --- |
| FR-01 受控入口 | T2、T4、T6 | AC-01、AC-07、AC-13 |
| FR-02 格式与解码 | T1、T2 | AC-02、AC-03、AC-09 |
| FR-03 固定发送副本 | T2、T3、T4 | AC-02、AC-04、AC-10 |
| FR-04 预览授权 | T4、T6 | AC-04、AC-06、AC-07 |
| FR-05 有序原生 parts | T1、T5 | AC-05、AC-08 |
| FR-06 能力门槛 | T4、T5、T8 | AC-06、AC-14 |
| FR-07 多维预算 | T1–T5 | AC-03、AC-06、AC-09 |
| FR-08 生命周期 | T4、T5、T6 | AC-07、AC-08、AC-13 |
| FR-09 存储兼容 | T3、T7 | AC-10、AC-11 |
| FR-10 消费者隐私 | T5、T7 | AC-08、AC-11 |
| FR-11 usage 真相 | T5、T8 | AC-12 |
| FR-12 错误与证据 | T2、T4、T8、T9 | AC-03、AC-06、AC-12、AC-13、AC-14 |

## 6. 最终完成清单

- [ ] Spec 的格式、数量、像素、尺寸、编码、完整请求、context、内存、存储与时限边界均有正反例。
- [ ] 三协议 × stream/non-stream 最终请求含正确 image parts，图文顺序/工具续轮/Responses 状态一致。
- [ ] 未授权、不支持、超限、损坏、缓存缺失等接纳前拒绝无凭据/网络/compact/memory/usage 副作用。
- [ ] PNG 预览与实际发送字节一致；取消、撤销、模型切换、Plan revision 与双发送竞态不破坏单次授权。
- [ ] 真 Windows 原生隔离与 cleanup、真 safeStorage、真 Electron 组合链路有独立证据。
- [ ] v1/v2 缓存与旧会话安全兼容，memory 模式明确；历史/导出/compact/其他消费者不泄漏或自动重发图片。
- [ ] 图像调度预留、供应商实报、未知分项和费用来源在事件/存储/UI 一致。
- [ ] 真实视觉验收获得独立授权并通过；未实测目标如实列出，没有扩大 observed 声明。
- [ ] 新增依赖/平台/构建/许可证如有变更已记录；没有未经授权的依赖升级、外发或 Git 提交。
- [ ] 实施记录区分历史与当次结果，列出完整回归与未关闭项；符合上位完成门槛后才更新 E6 状态。

## 7. 历史文档交付与后续实施

2026-11-09 初次交付仅包含本 Plan、配套 Spec 和上位 E6 索引，当时没有实施或运行测试。随后按用户要求开展代码开发；2026-11-09 至 2026-11-10 的实际变更、分层测试、完整回归及尚未关闭的 AC 见 [E6 实现与验证记录](<2026-11-10-e6-implementation-verification.md>)。历史文档状态不再代表当前工作区，但原计划清单也不能当成已运行的证据。
