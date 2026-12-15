# Phase E6：实现与验证记录

**状态：本轮无真实模型外发的本地验证已完成。修复后的完整串行回归为 2197 pass / 0 fail / 1 skip；追加边界 12/12、原生隔离故障 11/11、真实 DPAPI 存储 15/15 及完整 Electron 应用冷重启均通过。真实视觉验收未授权/未执行，E6 总阶段仍未关闭；各层证据与限制见第 3–5 节。**

实施日期：2026-11-09 至 2026-11-10。工作区基线 `bb7d3d8d78d4d2db333962d858868fecf3d79e5c`，改动未提交 Git。环境：Windows、Node `22.22.0`、npm `11.16.0`、Electron `33.2.1`。

依据：[E6 Spec](<../specs/2026-11-09-phase-e6-image-multimodal-design.md>)、[E6 Plan](<2026-11-09-phase-e6-image-multimodal.md>)、[上位 E6 规划](<2026-10-15-phase-e-product-readiness.md#e6图片多模态>)。以下区分实现、fixture、真实本机运行和真实模型证据，不以其中一层替代另一层。

## 1. 已实现范围

| 任务 | 实现与边界 |
| --- | --- |
| T1 图像契约 | [image-contract](<../../../src/ai/image-contract.js>)、[attachment-contract](<../../../src/ai/attachment-contract.js>)：PNG 结构/CRC/尺寸二次校验、公开 image ref v2 白名单；image handle 为已 consume run 的主进程 WeakMap 品牌，序列化、复制或伪造 DTO 不能授能。 |
| T2 受限解码 | [ImageDecoder](<../../../src/native/windows-isolation/ImageDecoder.cs>)、[decoder bridge](<../../../src/ai/image-decoder.js>)：显式系统 WIC PNG/JPEG codec、独立 LPAC/无网络能力 token、Job 单进程/256 MiB、10 秒解码上限；子进程仅收受限字节帧，无源/项目路径授权。保留方向及 alpha，输出去元数据 PNG；不在主进程降级解码。 |
| T3 存储兼容 | [attachment-store](<../../../src/ai/attachment-store.js>)、[reader](<../../../src/ai/attachment-reader.js>)：outer envelope v1 不变，manifest v2 可混合 text blob v1/image blob v2；保存规范化 PNG，源身份/摘要私有。首次迁移先保留并回验原 v1 密文备份且计入配额；坏包、未来版、失钥、备份冲突不覆盖、不自动恢复。 |
| T4 预览和授权 | [preview service](<../../../src/ai/attachment-preview.js>)、[IPC](<../../../src/ai/attachment-ipc.js>)：owner/session/ticket/generation 授权预览，typed selection、图像数量/小计、来源复验、单次 claim/consume、取消等待 cleanup；外部源只捕获一次，项目 `@` 在 claim 复验源身份/hash。 |
| T5 三协议请求 | [projection](<../../../src/ai/attachment-projection.js>)、[common adapter](<../../../src/ai/model-adapters/common.js>)、[Chat](<../../../src/ai/model-adapters/openai-chat.js>)、[Responses](<../../../src/ai/model-adapters/openai-responses.js>)、[Anthropic](<../../../src/ai/model-adapters/anthropic-messages.js>)：有序 text/image 原生 parts、仅图片消息、旧 string 兼容；Responses `store:false`，同 run 状态保 handle 身份而不保存 base64 请求副本。 |
| T6 主流程与 UI | [main](<../../../src/main.js>)、[Agent](<../../../src/ai/agent.js>)、[preload](<../../../src/preload.js>)、[renderer](<../../../src/renderer/app.js>)、[UI helper](<../../../src/renderer/e5-attachments.js>)：图片按钮、文件拖放提案、项目引用、重新选择、顺序调整、原始 PNG 查看及隐私确认；单 Blob URL，图片加载/查看后才允许确认，关闭时撤销。 |
| T7 非发送投影 | [message schema](<../../../src/ai/message-schema.js>)、[renderer state](<../../../src/renderer/e4-chat-state.js>)：历史/持久化/compact/export/其他消费者只保 ref metadata 与已有文本结论；legacy 图片不恢复授权，下一个请求不自动重发旧图。 |
| T8 预算与 usage | [router](<../../../src/ai/model-router.js>)、[operation budget](<../../../src/ai/model-operation-budget.js>)、[transport](<../../../src/ai/model-adapters/transport.js>)、[model usage](<../../../src/ai/model-usage.js>)、[usage store](<../../../src/ai/usage-store.js>)：metadata-only 预检共用三协议 body builder；完整 wire 先计量/预留再 base64，dispatch 复验。实报/未知分项贯通事件、存储和 UI，不把 base64 或调度预留计为账单。 |
| T9 验证与记录 | [三协议 smoke](<../../../scripts/e6-electron-images-smoke.cjs>)、[生命周期 smoke](<../../../scripts/e6-electron-lifecycle-smoke.cjs>)、[DPAPI 存储 smoke](<../../../scripts/e6-electron-storage-smoke.cjs>)、[contract 边界](<../../../tests/e6-image-contract-boundaries.test.js>)、[native 故障边界](<../../../tests/e6-image-native-boundaries.test.js>)及下列测试。真实端点未外发，证据层次与剩余项见第 4–5 节。 |

### 固定限制与决策

- 首批仅静态 PNG/JPEG（8-bit）；拒绝动画、多帧、损坏、格式不符和不支持的颜色/位深。不支持远程 URL、纯剪贴板 bitmap、其他图片格式、OCR 或自动缩图。
- 保留 E5 原件每个 `2 MiB`、最多 `8` 文件/合计 `8 MiB`、retained `16 MiB`/work `48 MiB`、完整 wire `4 MiB`。图像最多 `4` 张，各及合计规范化 PNG `2 MiB`，宽高至多 `4096`、像素至多 `4,194,304`；整次导入 deadline `60 s`。
- 每图 `8192` token 仅为 context 调度预留，不是实际视觉 token。缺少提供商图片分项时 `imageInputTokens=null`、`imageUsageSource=unavailable`；部分 usage 保留已知值，未知总量/费用不伪造为零或精确值。
- 准入前对当前消息、确认图像、固定 system prompt 和已知 Agent 工具 schema 做完整协议请求计量；claim 再做一遍。预检没有图像 capability、base64、凭据读取或 provider 启动。
- 显式附件 run 不自动加载项目/记忆/Skills 系统片段。原有显式工具/Gate 保留；MCP 在 provider 启动后才发现的动态 schema 仍由实际 dispatch 的完整预算守卫检查，**不声称其已包含于预览时的已知输入**。工具续轮增长也逐次复验。
- renderer 的 PNG 预览复制按单 owner 保留预算计至 ticket cleanup；模型和持久消息不获得浏览器 Blob URL。撤销不能追回已物理发送的请求，只能 abort/阻止后续 dispatch。

## 2. 已执行定向验证

各轮有重叠，不能相加当成不同测试总数；较早轮次不冒充最终完整轮次。

| 层次/命令 | 实际结果 | 证据边界 |
| --- | --- | --- |
| `node --test tests/e6-image-contract.test.js tests/e6-image-preview.test.js tests/e6-image-store.test.js tests/e6-image-renderer.test.js` | `50/50`，0 fail/skip/cancel | contract/preview/store/renderer；store 加密替身不等于真 DPAPI。 |
| E6 wire/usage/main + E4 router/usage + E5 router + legacy usage/store | `158/158`，0 fail | E6 子集为 `59`（wire 25、usage 22、main 12）；main 保存发送前原始 preview budget，与实际 wire bytes 比较，不发送后重新 prepare。 |
| `node --test tests/e6-image-native.test.js`（补 JPEG 前） | `7/7`，0 skip，独立轮次 `37112.6564 ms` | 真 Windows LPAC/WIC/Job probe、普通 worker 直启拒绝、RGBA 像素、PNG 去元数据、**PNG eXIf** 1–8、损坏拒绝、取消等 native close 后预算归零及下一次准入；此轮不含 JPEG 正向样本。 |
| 2026-11-10 错误映射修正后：`node --test tests/e6-image-contract.test.js tests/e6-image-main.test.js` | `15/15`，0 fail/skip/cancel，`1005.5546 ms` | `MODEL_CONTEXT_LIMIT` / `MODEL_LIMIT_EXCEEDED` 固定安全文案，不再误报附件引用无效；不得透出 provider body。 |
| E6 全套 + 原全量失败的 E3 native / E4 audit 串行复验（JPEG 补测前） | **`146/146`**，0 fail/skip/cancel，`83304.5897 ms` | [定向日志](<../../../.dsh-work/e6-final-targeted-2026-11-10.log>)；包含前述重叠测试，不与其他轮次累加。 |
| 最后收尾：native 8 项（含 JPEG）+ 6 个修复后的旧 fixture 文件 | **`65/65`**，0 fail/skip/cancel，`74170.6055 ms` | [收尾日志](<../../../.dsh-work/e6-closeout-2026-11-10.log>)；native **8/8**，包括 PNG 与 JPEG 的方向/像素测试，以及取消后再次准入。 |
| 实际 Electron 三协议 smoke | `status=passed` | 真应用 main/preload/renderer/native/safeStorage，离线合成 fetch；详见第 4 节。 |
| 追加 contract/import 边界 | 最终 **`12/12`**，0 fail/skip/cancel，`581.7224 ms` | [边界测试](<../../../tests/e6-image-contract-boundaries.test.js>)、[最终日志](<../../../.dsh-work/e6-contract-boundaries-extended-2026-11-10.log>)：宽高、像素乘积、单/累计 PNG bytes、图片数量及 parts 数量的 limit−1/limit/limit+1；3/4/5 张导入与失败批次全部释放。补测外部/项目导入：模拟计时器在 59999 ms 未 abort、60000 ms abort，decoder cleanup 完成前持续 BUSY，完成后账本归零。此前 `10/10` 是同套子集，不累加。合成 IDAT/受控 timer 不代表真实 WIC 解码或墙钟时长证据。 |

补充 JPEG 正向样本使用 6 色 `3×2` 合成 JPEG（预生成测试常量，无新增运行时依赖）：先与独立 Pillow 解码像素以每通道 ±2 的容差比较，再验证 native 解码像素经过 EXIF 1–8 仅做位置变换、PNG CRC/维度正确且私有 metadata 不保留。首次含该测试的 native 轮次 `7/8`，一次 `ATTACHMENT_IMAGE_DECODE_TIMEOUT`；未提高 10 秒限制、未添加降级/重试。单项复验 `1/1`，`17890.437 ms`（9 次受限解码的总时长），见[JPEG 复验](<../../../.dsh-work/e6-jpeg-recheck-2026-11-10.log>)，首次失败保留在[native 首轮补测](<../../../.dsh-work/e6-native-final-2026-11-10.log>)；不据单次复验归因超时根因。

新增测试：[contract](<../../../tests/e6-image-contract.test.js>)、[preview](<../../../tests/e6-image-preview.test.js>)、[store](<../../../tests/e6-image-store.test.js>)、[renderer](<../../../tests/e6-image-renderer.test.js>)、[wire](<../../../tests/e6-image-wire.test.js>)、[usage](<../../../tests/e6-image-compat-usage.test.js>)、[main](<../../../tests/e6-image-main.test.js>)、[native](<../../../tests/e6-image-native.test.js>)。旧 E5 native integrity fixture 纳入新增 C# 构建输入；preload/renderer 旧断言按真实图片能力更新。

## 3. 完整回归

2026-11-10 已执行 `npm test`（包含真实 native build/probe），退出码 `1`：**2197 tests / 2183 pass / 13 fail / 1 skip / 0 cancelled**，耗时 `534592.705 ms`。原始日志：[全量记录](<../../../.dsh-work/e6-full-test-2026-11-10.log>)。这是修复旧 fixture 前的一轮结果，**不是全量通过**；suite 的汇总 `not ok` 不另计为叶子测试失败。

| 失败分类 | 后续处理/证据 |
| --- | --- |
| 4 个旧 renderer/Plan fixture | [E1 文案](<../../../tests/e1-false-display-stop.test.js>)、[E1 Plan](<../../../tests/e1-plan-approval-gap.test.js>)、[E2 行为](<../../../tests/e2-behavior.test.js>)、[E4 session lifecycle](<../../../tests/e4-renderer-session-lifecycle.test.js>) 与 HEAD 对比确认旧测试前置/断言已落后；仅更新 fixture 和断言，不改业务。四文件定向 `29/29` 通过，保留未接纳不能出气泡、绑定/重试与仅删除指定会话等检查。 |
| E3 native + E4 audit 两项 | 全量中分别出现 `Native child did not produce its fixture: boundary.json` 与清理 hook 的 `EBUSY`；代码不改。连同全部 E6 的串行复验 **146/146，0 fail/skip/cancel**，`83304.5897 ms`，见[定向日志](<../../../.dsh-work/e6-final-targeted-2026-11-10.log>)。说明这两项未复现，不推断已证明环境根因。 |
| 2 个旧源码正则断言 | [engineering UI](<../../../tests/renderer-engineering-ui.test.js>) 仍要求直接字面量 `approvePlan({...})`；[web usage](<../../../tests/renderer-web-usage.test.js>) 不接受现有 `operationBudget` 参数。与 HEAD 核对为旧断言；现在检查完整 binding→snapshot→prepare→单次 approve，以及预算转发和 usage exactly-once 链，未改业务或删除安全检查。两文件定向 **28/28** 通过。 |
| D14/D16/D18/D19 共 5 项本地 Git 测试 | [remote CI delivery](<../../../tests/remote-ci-delivery.test.js>)、[PR review delivery](<../../../tests/pr-review-delivery.test.js>)（2 项）、[audit repair delivery](<../../../tests/pr-audit-repair-delivery.test.js>)、[recheck snapshot](<../../../tests/pr-audit-recheck-snapshot.test.js>)；错误分别涉及 `git config`、`git show-ref`、隔离基线、缺少 `originKind`、`PR_AUDIT_INCOMPLETE`。仅在其自有临时仓库中串行重验，未修改生产 Git 路径、放宽超时或触发真实远端 push；四文件 **10/10**，0 fail/skip/cancel，`272189.5192 ms`，见[Git 复验日志](<../../../.dsh-work/e6-git-recheck-2026-11-10.log>)。5 项原失败在本轮未复现；没有证明环境/并发根因。 |

原 13 项失败均已分类并复验：6 项旧 fixture/源码断言已修复，另 7 项在串行定向运行中未复现。

用户要求继续验证后，已重新执行真实 `npm run build:native`，随后 `node --test --test-concurrency=1 tests/**/*.test.js`，退出码 **0**：**2198 tests / 2197 pass / 0 fail / 1 skip / 0 cancelled**，`1107926.7097 ms`。见[修复后的完整串行回归](<../../../.dsh-work/e6-verification-full-serial-2026-11-10.log>)。它覆盖启动时发现的完整测试集；后补的边界/故障注入测试另列，不混入该统计。采用串行文件调度避免共享 native runtime 与本地 Git 测试同时争用，但未证明原失败的全部根因，也不把此结果冒充默认并发 `npm test` 已通过。

唯一跳过的是 [E3 默认系统 DNS / .NET DNS probe](<../../../tests/e3-native-dns.test.js#L82>)：它要求显式 `E3_RUN_SYSTEM_DNS_PROBE=1`，本轮未开启。受控 DNS 接收端测试已运行；不将该 skip 隐去或改成通过。

## 4. 真实 Windows / Electron 证据

### Native 构建与平台

[构建脚本](<../../../scripts/build-windows-isolation.cjs>)和[完整性检查](<../../../src/ai/native-isolation-build.js>)对 [Launcher](<../../../src/native/windows-isolation/Launcher.cs>) 与 [ImageDecoder](<../../../src/native/windows-isolation/ImageDecoder.cs>) 的名称及内容一起 hash，并验证可执行文件 hash。平台要求 Windows 10 build `19041+`、x64 系统 Framework64 C# 编译器和系统 WIC。未安装 npm codec/第三方 decoder，未新增第三方许可证或下载运行时；Windows 系统组件的部署许可不因本文改变。已有 asar-unpack/native 发布路线继续使用，**本次未执行安装包发布验收**。

2026-11-10 `npm test` 的 pretest 构建/probe成功，manifest version `1`：

- source hash：`8e99c172fdfd2a671a1cec935d41ab8f96f9ea993a45e293343f50e761fb8edd`
- executable hash：`aff6b6d1e9b15b54ce0473cee9381fac878674ec38d0da3757765beb31607292`
- decoder probe：`windows-wic-lpac-job`，`maxProcesses=1`，`jobMemoryBytes=268435456`，`timeoutMs=10000`。不是对所有异常/攻击场景的穷尽证明。

### 追加原生隔离与故障注入

[独立边界测试](<../../../tests/e6-image-native-boundaries.test.js>)与 [worker 测试 fixture](<../../../tests/fixtures/e6-image-boundary-worker.cs>)用现有系统编译器在独立临时目录编译。生产 broker、安全设置、清理逻辑保持逐字不变，仅在 worker 已验证 token/Job/输入后插入测试分支；**这是实际 Windows 下的 instrumented test build 证据，不冒充原生产二进制带有故障接口**。生产源、exe 和 manifest 的前后 hash 一致，没有新增生产环境变量旁路。

显式 `CODEX_E6_BOUNDARY_NATIVE=1` 的最终运行：**11/11，通过、0 skip/fail，约 53.289 秒**，见[结构化证据](<../../../.dsh-work/e6-native-boundaries-evidence-2026-11-10.json>)。此前 `10/10`、约 `43.10` 秒为未加入独立 native deadline 的同套子集，不累加：

- 主动项目文件读取被拒 `Win32=5`；宿主正控可连接的 IPv4 loopback 被 worker 拒绝 `WSA=10013`，不是超时猜测，接收端未收到额外连接。不扩大为已逐项主动测试所有地址族/协议。
- Job 查询为 `ActiveProcessLimit=1`、进程/Job commit 各 `268435456` bytes；自启第二进程被拒 `1816`。`16 MiB` commit 并触碰成功，额外 `256 MiB` commit 被拒 `1455`。这是等价资源边界：运行时本身占用 commit，两个相同的内存 cap 未独立隔离归因。
- 输出 body `2 MiB−1` / `2 MiB` 接受，`+1` 拒绝；实际 hang/crash/超长输出/cancel 后 broker 报 cleanupComplete，已观察 PID 消失、临时 runtime 清空、JS `workBytes/activeWork=0`，下一次 decode 成功。活动/取消等待 close 期间保持 BUSY。不冒充所有 OS handle/profile registry 的穷举审计。
- JS bridge hang 用例由 JS 10 秒 deadline 首先取消、native 返回 `ABORTED`。另加 raw protocol hang 用例，不使用 JS decoder/AbortSignal/cancel byte：观察到一个实际 worker，`10629 ms` 后独立 native 10 秒 deadline 返回 `ATTACHMENT_IMAGE_DECODE_TIMEOUT`，`isolated/cleanupComplete=true`、body 为零，PID/runtime 清空，下一次 raw PNG 解码成功。它证明独立解码时限，**不冒充 15 秒 incomplete-input watchdog 的单独实证**。缺产物以隔离模块环境验证 fail closed，未删除生产 exe。

首轮只因测试源码 seam 注释匹配错误，在编译/原生执行前失败；修正测试断言后重跑通过，无业务修复。每个故障均等待真实 close/cleanup，不放宽时间或内存预算。

### 实际 Electron 三协议 smoke

已核验 2026-11-09 结果：[结果 JSON](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-electron-vGXyPP/result.json>)、[Chat 预览](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-electron-vGXyPP/chat-preview.png>)、[Responses 预览](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-electron-vGXyPP/responses-preview.png>)、[Anthropic 预览](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-electron-vGXyPP/anthropic-preview.png>)。

- Electron `33.2.1`，`safeStorage=true`，实际加载仓库 renderer，没有替代 Web 服务器。
- 每个协议 1 次离线请求，wire 分别 `452 / 397 / 455` bytes。规范化 PNG 为 `24×16`、`111` bytes，预览与 wire 解码 SHA-256 均为 `aacf7d69c3a9f3c7bf428e7fdeb07c3a11f142fbac648b3d600061894aa92791`。
- Responses 覆盖纯图片消息并断言 `store:false`；三者历史仅 image ref v2，无 raw bytes/data URL/handle/Blob URL。
- 捕获后替换源为 canary，发送仍为已确认应用副本。原源未被应用改写。完成后 UI 清空本次 draft、关闭预览并结束 run。
- 真 native capture/解码、加密包读回、IPC 与 UI 没有 mock；仅 `.invalid` 模型响应和 native picker/确认决策是合成替身。Chromium HTTP 被阻断，不回落真实端点。
- `liveEndpointEvidence=false`，不能据此声称模型真的识别图像，也不是人工 OS 选择/拖放手势证明。临时证据可能被 OS 清理，本记录保留已核验结论。
- 首次启动因继承 `ELECTRON_RUN_AS_NODE=1` 报 `E6_REQUIRES_ACTUAL_ELECTRON`；只在重试子进程环境清除该变量后成功。以 `result.json` 状态为准，不能只看 Windows GUI 进程 exit code。

### 追加实际 Electron 生命周期验证

[生命周期脚本](<../../../scripts/e6-electron-lifecycle-smoke.cjs>)在实际 Electron `33.2.1`、`safeStorage=true` 下执行，等待进程退出码 `0`，且[结果 JSON](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-cu9wY8/result.json>)为 `passed`：

- 混合文本 + PNG 实际预览与发送，检查 Blob 实际字节 hash 等于 ticket PNG；两次点击/Enter/重复确认只产生一次 `chat:send`、run-start 和本次 draft consume。
- 打开预览后切会话/模型，票据失效、实际 Blob URL 撤销、各会话 draft 保留，未发送模型请求。
- 已接纳的离线 fetch 保持 pending，再经实际 Stop 路径 abort；较新 draft 保留，清理完成后下一次文本请求成功，历史图像不重放。
- 实际移除附件/会话右键删除，其他会话和源文件不变，main 取消已观察到。
- renderer reload 后仅 metadata 持久化，冷 draft 不自动 restore/preview/send、不能直接发送；显式 native 确认后从加密副本恢复同一 PNG，不重开已替换的外部源。

共 `3` 次固定 `.invalid` 合成请求（混合 `1` 图、取消 `1` 图、后续 `0` 图），没有真实模型外发。此轮 **仅 renderer reload，不是完整应用重启**；OS 对话框决策仍为合成。首次脚本在会话切换后过早再次 prepare，实际返回 `ATTACHMENT_WORK_BUSY`；改为等待公开 `workBytes/activeWork` 归零后通过，未改业务或放松忙碌拒绝。

### 追加完整应用进程冷重启

执行 `node scripts/e6-electron-lifecycle-smoke.cjs --restart`，Node 仅作协调器：seed 进程执行完整生命周期并调用实际 `app.quit`/main cleanup，等待退出后才启动全新的 main/preload/renderer。两进程 PID 分别为 `26592`、`26796`，均退出码 `0`、无 timeout。[协调结果](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-2X8r4l/restart-result.json>)、[seed 结果](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-2X8r4l/seed-result.json>)和[冷启动结果](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-2X8r4l/verify-result.json>)均为 `passed`。

第二进程 `safeStorage=true`，验证：

- 草稿与图片元数据保留，但没有自动 restore/preview/send；未重新授权的冷发送被拦截。
- 明确点击恢复并经实际 native dialog handler（合成同意决策）后，恢复同一 `111` bytes、`24×16` PNG，SHA-256 `aacf7d69c3a9f3c7bf428e7fdeb07c3a11f142fbac648b3d600061894aa92791`；源替换 canary 保持，未重新打开源 picker。
- 取消预览后清理结束；`requests=[]`、没有 run-start、无 renderer errors/被拦截网络请求。此阶段没有重复发送图片。

这次是**完整应用进程重启**，而不是前一项 renderer reload。仍非真人 OS picker 手势、非非正常断电恢复、非真实视觉模型结果。[冷启动元数据截图](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-2X8r4l/app-restart-cold-metadata.png>)与[显式恢复后实际像素截图](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-lifecycle-2X8r4l/app-restart-restored-pixels.png>)保存在测试自有临时目录。

### 追加真实 DPAPI 迁移与存储冷重启

[存储验证脚本](<../../../scripts/e6-electron-storage-smoke.cjs>)以 `node scripts/e6-electron-storage-smoke.cjs` 启动两个独立的实际 Electron `33.2.1` 进程，顺序等待退出。首轮即退出码 `0`，**15/15 检查通过**（prepare 14 + cold restart 1），见[完整结果](<C:/Users/Administrator/AppData/Local/Temp/codex-e6-storage-t5zM9C/report.json>)与[执行日志](<../../../.dsh-work/e6-electron-storage-smoke-2026-11-10.log>)。使用实际 Windows DPAPI、生产 store 和 native managed I/O；仅在脚本自有临时目录操作合成数据，不触及用户缓存。

- 真 capture/规范化将 `87` bytes 源转换为 `95` bytes、`3×2` PNG，SHA-256 `698790a9530d889f78b5594d7b3f21c8b733154bed06ff031365e77b3cae0414`。公开 size 仍为源的 `87` bytes，不伪造文本字符字段。
- v1 → mixed v2：outer 仍为 1、text blob 1、image blob 2、manifest 2。原 manifest 与备份均为 `1844` bytes、密文 SHA-256 `a9312064440526cd8dbf03be7a1dbbe0275a1f122607937cf59f365d8eb55726`；原 text 密文 `524` bytes 不变。总 disk `6704` bytes 包含备份。
- 在真实 backup read、stage readback/decrypt 后，以及 backup/manifest publish 前四个 checkpoint 注入 `ABORTED`：各自保留原 v1/text，清掉本次 staging/new image，work/disk reservation 归零，随后重试成功。
- 配额占用 `67107840 = 64 MiB−1024` bytes 时返回 `ATTACHMENT_CACHE_LIMIT`，没有写 backup/new blob，原文件 hash/bytes 全部不变。
- future/corrupt manifest、不同真实密文的冲突 backup、future backup、坏旧 blob、注入解密不可用，均完整保留磁盘快照并明确降级 `memory/durable=false`；加密不可用时无 managed I/O，重开无伪持久记录。
- 第二个 Electron 进程在源已替换成非 PNG 后重新打开 mixed cache：text/image 内容与 backup/text 密文不变，源 grant/capture 调用数 `0`。最终 work/reservedDisk/activeWork 归零，close 后 retained 归零；两个进程均无网络请求。

**证据边界：**中断是实际 I/O checkpoint 的受控异常，不是突然断电/kill 的持久性实证；失钥与加密不可用是实际 singleton API 的临时故障注入，不破坏 Windows 用户密钥。小合成样本不覆盖接近上限的所有 DPAPI envelope，未执行破坏性人工恢复流程。这是存储冷重启证据，与上文应用 UI 的完整进程重启证据分别记录，不相互替代。

## 5. AC 对照与未关闭项

| 验收 | 当前证据/状态 |
| --- | --- |
| AC-01 | picker 真链路通过；drop、项目 `@`、图片行范围拒绝与授权由 unit/main 测试覆盖。真人 OS 手势未验。 |
| AC-02 | 真 WIC PNG/RGBA、PNG eXIf 1–8；后补 JPEG 合成色块、EXIF 1–8 和私有 metadata 去除正测。补测首轮一次超时，单项及最后 native 8/8 复验通过，详见第 2 节；严格白名单，不声明支持全部 PNG/JPEG 变体。 |
| AC-03 | 生产 artifact token/Job/WIC probe、普通进程直启拒绝、实际取消清理通过；新增独立 instrumented worker **11/11**：主动项目读取/IPv4 loopback/子进程拒绝、Job 内存等价边界、hang/crash/超长输出/cancel 清理、独立 native 10 秒 deadline 及下一次准入。15 秒 incomplete-input watchdog、所有网络协议/OS 句柄穷举未声称实测，证据层级见第 4 节。 |
| AC-04 | 真 Electron PNG hash=wire hash；unit 覆盖 owner/stale/过期/撤销与不持久化。 |
| AC-05 | 三协议 × stream/non-stream、原生 parts、顺序、纯图片、角色/伪造注入负测通过。 |
| AC-06 | 已知 vision/context/wire/schema 超限与票据变更在准入前拒绝，测试验证零 credential/fetch/events；动态 MCP schema 边界见第 1 节。声明 supported 不转 observed。 |
| AC-07 | unit/main 覆盖单次票据、顺序/内容/owner stale、撤销、取消等 cleanup；追加实际 Electron 切会话/模型、双发送与取消后继续发送通过。真人 Plan revision/所有竞争排列仍非本轮证据。 |
| AC-08 | Responses continuation/原生 Agent typed parts 与撤销负测通过，不在 history 恢复旧 handle；并非所有真实提供商工具续轮均已实测。 |
| AC-09 | 追加 contract/import **12/12** 覆盖精确像素乘积 `4194303 / 4194304 / 4194305`、单/总 PNG bytes、3/4/5 张、parts 数及外部/项目 60000 ms deadline 与 cleanup；真实 instrumented worker 输出 2 MiB±1、单进程/256 MiB 等价边界和 hang 超时通过。结合既有 package/retained/work/wire/context/store 测试；不把结构样本或模拟计时器当作真实 WIC/墙钟证据；独立 native 10 秒解码 deadline 已用实际 hung worker 验证，15 秒 incomplete-input watchdog 不在本轮实证内。 |
| AC-10 | unit 之外，新增两个实际 Electron 进程/真实 DPAPI + native I/O **15/15**：mixed v2/备份原密文、四 checkpoint 中断与重试、配额、future/corrupt/冲突 backup、注入失钥/memory、冷重启无源读取通过。受控异常不等于断电/kill；没有破坏 Windows 密钥或实施人工恢复，边界详见第 4 节。 |
| AC-11 | metadata-only 投影/历史兼容与不授能由 schema、consumer、renderer、wire 回归验证；无向子 Agent/MCP/记忆/PR 自动开放原图的新能力。 |
| AC-12 | actual/zero/partial/missing/error/cancel usage、单 attempt、公开存储字段与未知费用通过；未验证真实提供商账单。 |
| AC-13 | 真 Electron 三协议链路、混合文件、切会话/模型、双发送、取消后继续、移除/删除、renderer reload 均通过；追加两个独立完整应用进程顺序退出/启动后，冷 metadata、阻止自动发送、显式恢复同 PNG、取消清理通过。picker/consent 为脚本注入，不冒充真人手势。 |
| AC-14 | **未授权、未执行**真实视觉外发。没有读取真实模型凭据、切 provider、自动 retry 或扩大 observed 声明。 |

本轮已补齐约定的本地回归、故障/资源、DPAPI 与应用生命周期证据，追加验证未发现需要修改生产代码的新缺陷。表内的故障注入方式、非穷举范围不应被写成实际断电/失钥或所有平台均已通过。剩余正式验收重点为 **AC-14 真实视觉模型**、真人 OS 手势与安装包发布检查；总规划 E6 保持未完成。真实视觉验收须先确定公开 binding、合成样本、请求次数/费用上限和 stream/non-stream 方案，再单独授权。没有必要为已授权的本地代码开发重复请求许可。

## 6. 交付纪律

- 不安装/升级依赖，不改安全产品、不解除隔离，不提交 Git；不删除用户源文件、已有工作区临时内容或旧缓存容器。
- 本轮实现不包括 E7 文档/OCR、E11 全面计价或 E12 原件导出；不以 fallback 混入范围。
- 测试日志仅本地保存；完整结果、剩余项和已知失败按当次运行记录，不覆盖前置 E4/E5 未关闭事项。
- 最终 `git diff --check` 通过（仅既有 LF→CRLF 警告）；本记录、Plan、Spec 的 183 个本地链接目标检查通过。
