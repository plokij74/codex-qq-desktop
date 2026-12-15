# Phase E8：关键词 Web Search 与真实站点管理设计规格（Spec）

- 日期：2026-12-14。
- 状态：E8 设计基准（纯文档设计阶段，尚未实施代码或运行 E8 测试）。本文需求不等于验收通过，也不授予第三方搜索供应商注册、凭据读取、付费外发或真实网络验收权限。
- 对应计划：[E8 实施计划](../plans/2026-12-14-phase-e8-web-search-sites.md)。
- 上位规划：[Phase E 产品就绪规划 · E8](../plans/2026-10-15-phase-e-product-readiness.md#e8关键词-web-search-与真实站点管理)。
- 前置契约：[E3 权限与 OS 隔离设计](2026-10-16-phase-e3-permissions-os-isolation-secrets-design.md)、[E4 模型能力与助手设计](2026-10-29-phase-e4-model-capabilities-assistants-design.md)、[E5 文本附件与受控存储设计](2026-11-03-phase-e5-text-attachments-controlled-storage-design.md)、[D3 Web Fetch 与 Usage 设计](2026-07-26-phase-d3-web-usage-design.md)。
- 静态核对基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。这是设计时的源码基线，不是 E8 验证结果。

## 1. 目标与完成定义

在既有 `web_fetch`（D3）与网络出站安全基础（E3 `execution-policy.js` / `url-guard.js` / `network-security.js`）之上，补齐**内置关键词 Web Search**（G12）与**真实站点管理**（G13）：

1. **关键词 Web Search**：为 Agent 提供受控的 `web_search` 工具与可配置的搜索供应商适配器，返回结构化结果（标题、规范化 URL、摘要、来源域名、发布时间/引擎元信息），支持后续通过 `web_fetch` 进一步读取；对无结果、限流（429）、鉴权失败、超时与供应商故障清晰报错。
2. **真实站点管理**：移除 `src/renderer/app.js` 中静态写死的 `SITES` 示例数组（`haiker-prod` / `haiker-staging` / `docs`），改为持久化、主进程校验的用户站点管理（增删改、分组/备注、JSON 导入导出、真实手动检查/读取），明确展示“未检测 / 最近一次手动检查结果与时间戳”。

E8 完成须同时具备：关键词搜索适配器与凭据安全管理、统一网络授权与 SSRF/DNS/重定向复验、不可信数据隔离约束、站点持久化 CRUD/导入导出/手动检查闭环、设置与站点 UI、离线与隔离 Electron 测试，以及经用户单独授权的真实搜索/站点检查验收。仅替换文案、隐藏示例或用本地 mock 冒充真实搜索均不算完成。

### 1.1 本期范围与明确取舍

1. **搜索供应商首批范围**：采用独立适配器接口，首批支持三类清晰可验证的 HTTP JSON/API 供应商：
   - `tavily`（Tavily Search API，API Key 认证）
   - `brave`（Brave Web Search API，Subscription Token 认证）
   - `searxng`（自建/显式配置的 SearXNG JSON 端点，可选 Bearer/Header 凭据，必须显式配置合法公网 HTTPS URL，默认拒绝私网/内网地址）
   - 预留适配器接口但不实现未经授权的 HTML 爬虫抓取（如直接抓 Google/Bing 网页触发反爬/风控）。
2. **站点检查定位**：本期仅提供**用户主动触发的手动检查（Manual Check）**与**手动读取（Read via `web_fetch`）**，记录最近一次检查的 HTTP 状态码、最终 URL、标题、耗时、重定向链与检查时间。**禁止**在应用启动时静默抓取，**禁止**将一次手动检查成功宣称为“持续健康（healthy）”。后台周期巡检、连续阈值与告警由 E18 交付。
3. **费用与用量定位**：记录每次 `web_search` 的供应商、请求状态、估算/已知单次成本标记（`unknown` 或用户配置的按次单价），并在设置页展示配置与调用状态；完整跨任务预算/账单对账由 E11 收口。
4. **不前移后续阶段**：不做后台定时巡检与告警（E18）、不做网页全文向量索引（E15）、不做站点跨设备云同步（E25）、不借“站点收藏”绕过内网/SSRF 策略。

## 2. 已有事实与必须修改的差距

| 现有位置 | 已具备 | E8 差距 |
| --- | --- | --- |
| [web provider](../../../src/ai/providers/web.js) | `web_fetch` 工具、本轮 `webCache`、基础系统提示词 | 无 `web_search` 工具、无搜索缓存键、无搜索供应商分派与不可信摘要隔离说明 |
| [web-fetch.js](../../../src/ai/web-fetch.js) | 流式 `maxBytes`、解压上限、`MAX_REDIRECTS=5`、每跳 `checkUrl`、`makeSafeLookup` | 仅面向单页 GET 正文提取；缺少供搜索 API 与站点手动检查复用的受控 HTTP 请求/HEAD+GET 探测能力 |
| [url-guard.js](../../../src/ai/url-guard.js)、[network-security.js](../../../src/ai/network-security.js) | 私网 IPv4/IPv6 硬拦截、危险端口拦截、域名 allow/deny、全量 DNS 校验 | 需确认搜索供应商端点、重定向目标与站点手动检查全部强制走同一套校验，无旁路 `fetch` |
| [execution-policy.js](../../../src/ai/execution-policy.js)、[permission.js](../../../src/ai/permission.js)、[agent.js](../../../src/ai/agent.js) | `web_fetch` 归类为 `network` 风险、受 `webEnabled` 与 `webRequireConfirm` 控制 | 仅硬编码识别 `web_fetch`；未覆盖 `web_search` 的权限归类、审批摘要、出站策略与取消传播 |
| [settings.js](../../../src/ai/settings.js)、[secret-manager.js](../../../src/ai/secret-manager.js) | `webEnabled`、`webAllowDomains`/`webDenyDomains`、`SecretManager` 加密存储 | 缺少搜索供应商配置（provider、endpoint、maxResults、costPerSearch、secretRef）及安全脱敏读写 |
| [app.js](../../../src/renderer/app.js#L26-L30)、[app.js](../../../src/renderer/app.js#L4519-L4523) | 站点视图入口与 E1 止血提示 | 硬编码 3 个静态 `SITES` 示例（含残留 `status: 'healthy'/'degraded'` 字段），无真实持久化存储、无 CRUD、无分组/备注、无导入导出、无真实手动检查 |
| [main.js](../../../src/main.js)、[preload.js](../../../src/preload.js) | 已有设置、附件、MCP 等 IPC 通道 | 缺少站点存储/手动检查/导入导出与搜索供应商连通性测试 IPC |

## 3. 功能需求

| 编号 | 必须满足 |
| --- | --- |
| FR-01 | 在 `web` provider 中新增 `web_search` 工具，接收 `query`、`maxResults`（受控夹紧）、可选 `includeDomains`/`excludeDomains` 与 `timeRange`；返回结构化结果数组（`title`、`url`、`snippet`、`domain`、`publishedAt?`、`sourceProvider`）及 `query`、`totalReturned`、`truncated`、`warnings`。 |
| FR-02 | 实现可插拔搜索适配器（`tavily`、`brave`、`searxng`），均通过主进程受控网络层发请求；无结果返回空数组与明确说明，429 限流/401-403 鉴权失败/5xx/超时/网络中断/响应格式异常返回结构化错误码，不伪造结果或静默回退。 |
| FR-03 | `web_search` 复用 E3/D3 网络授权机制：归属 `network` 风险，受 `webEnabled`、`webSearchEnabled` 与 `webRequireConfirm` 控制；用户拒绝或取消（`AbortSignal`）时零出站请求；审批提示清晰展示查询词、目标搜索供应商与域名限制。 |
| FR-04 | 所有搜索端点、搜索结果后续 `web_fetch`、站点手动检查均强制经过 `url-guard.js` + `network-security.js`（私网 IPv4/IPv6 硬拦、危险端口拦截、DNS 全量解析校验、逐跳重定向复验、字节与超时硬上限）。重定向至内网/保留地址必须立即拒绝。 |
| FR-05 | 搜索摘要、标题与网页正文一律标记为**不可信外部数据**：严禁触发 `@` 文件引用解析、工具调用权限提升、隐式命令执行或覆盖系统/用户指令；系统提示词与返回信封明确声明数据边界，并做控制字符/长度净化。 |
| FR-06 | 搜索供应商 API Key / Token 由主进程 `SecretManager` 受控存储（`webSearchSecretRef`），renderer 仅可见 `apiKeyConfigured: boolean` 与脱敏标识；凭据严禁进入日志、错误信息、工具返回值、导出文件或模型上下文。 |
| FR-07 | 移除静态 `SITES` 示例作为真实站点展示；在主进程 `userData` 下建立版本化 `sites.json` 存储，支持站点增删改（名称、URL、分组、备注）、搜索/按分组筛选与删除确认；清空后重载保持为空，损坏文件自动备份并提示，不静默覆盖。 |
| FR-08 | 支持站点列表版本化 JSON 导入与导出：导出仅包含用户站点配置（不含凭据与本机路径）；导入前严格校验 schema、URL 合法性与数量上限，提供去重/冲突策略（跳过或覆盖），不自动发起任何网络请求。 |
| FR-09 | 站点页支持**手动检查**（验证连通性、HTTP 状态码、最终 URL、重定向次数、标题与耗时）和**问 AI / 读取内容**；检查结果实时来自主进程受控网络请求并持久化为 `lastCheck`（含 `checkedAt`、`ok`、`status`、`finalUrl`、`latencyMs`、`errorCode`、`errorMessage`）。 |
| FR-10 | 站点状态仅展示真实语义：`unchecked`（未检测）、`last_ok`（最近一次手动检查成功 + 时间）、`last_error`（最近一次手动检查失败 + 原因 + 时间）；**严禁**将单次手动检查展示为持续 `healthy`，**严禁**在应用启动或打开站点页时自动抓取。 |
| FR-11 | 收藏站点不等于授予内网访问权限；站点 URL 若指向私网/保留地址或被 `webDenyDomains` 拦截，保存时提示风险或检查时由统一网络策略拒绝，绝不提供绕过 SSRF 防护的开关。 |
| FR-12 | 在设置页提供 Web Search 供应商选择、开关、凭据安全配置/清除、端点设置（SearXNG）、单次最大结果数、可选按次估算成本配置与**手动连通性测试**按钮（明确标注测试将发起一次真实搜索请求）。 |

## 4. 数据、工具与权限契约

### 4.1 设置与搜索凭据契约（`src/ai/settings.js`）

在 `DEFAULT_SETTINGS` 中新增以下字段（全部经 `clampWebSettings` 校验与夹紧）：

```text
webSearchEnabled: false,                  // 独立开关，且需 webEnabled === true 才生效
webSearchProvider: 'tavily',              // 'tavily' | 'brave' | 'searxng'
webSearchEndpoint: '',                    // 仅 searxng 必填（必须为公网 https:// URL）；tavily/brave 固定官方端点
webSearchSecretRef: '',                   // SecretManager 引用，仅主进程持有
webSearchApiKeyConfigured: false,         // 派生只读布尔值，供 renderer 展示
webSearchMaxResults: 5,                   // clamp 1..10
webSearchTimeoutMs: 15000,                // clamp 3000..30000
webSearchCostPerQuery: null,              // null（未知）或非负有限数值（用户自填估算单价）
```

- 写入设置时，明文 `webSearchApiKey` 仅通过专用 IPC 写入 `SecretManager` 后立即清除，不落盘到 `settings.json`。
- 切换供应商或清空凭据时，主进程清理旧 `secretRef` 并同步更新 `webSearchApiKeyConfigured`。

### 4.2 `web_search` 工具契约

工具名：`web_search`（由 `src/ai/providers/web.js` 注册，仅在 `ctx.settings.webEnabled === true && ctx.settings.webSearchEnabled === true` 时暴露）。

入参：
```json
{
  "query": "string (必填，trim 后 1..300 字符)",
  "maxResults": "integer (可选，1..10，默认取设置值且不超过设置上限)",
  "includeDomains": "string[] (可选，最多 10 项)",
  "excludeDomains": "string[] (可选，最多 10 项)",
  "timeRange": "'day' | 'week' | 'month' | 'year' (可选)"
}
```

成功返回（JSON 字符串）：
```json
{
  "ok": true,
  "untrustedExternalData": true,
  "provider": "tavily",
  "query": "...",
  "results": [
    {
      "title": "...",
      "url": "https://...",
      "domain": "example.com",
      "snippet": "...（截断至 <= 600 字符）",
      "publishedAt": "2026-12-01T00:00:00Z"
    }
  ],
  "totalReturned": 3,
  "truncated": false,
  "filteredOutCount": 0,
  "costEstimate": { "amount": null, "currency": "$", "source": "unavailable" }
}
```

- **域名过滤强制生效**：返回结果中若命中 `webDenyDomains` 或不在非空 `webAllowDomains` 内，必须在主进程过滤掉并计入 `filteredOutCount`，避免将禁止域名喂给模型。
- **错误返回**：统一 `{ ok: false, code, error, retryable, provider }`，错误码白名单：
  - `SEARCH_DISABLED`、`SEARCH_NOT_CONFIGURED`、`SEARCH_AUTH_FAILED`、`SEARCH_RATE_LIMITED`、`SEARCH_TIMEOUT`、`SEARCH_ABORTED`、`SEARCH_NETWORK_ERROR`、`SEARCH_UPSTREAM_ERROR`、`SEARCH_INVALID_RESPONSE`、`SEARCH_POLICY_BLOCKED`、`INVALID_QUERY`。
- **本轮缓存**：在 `ctx.extensions.webCache` 中以规范化键 `search:${provider}:${query}:${maxResults}:${domains}` 缓存成功结果，子 Agent 仅在显式允许 `webEnabled` 时复用，默认继承 `subagent-runtime.js` 的 `webEnabled: false` 限制。

### 4.3 真实站点存储契约（`userData/sites.json`）

独立主进程模块 `src/ai/site-store.js` 管理 `sites.json`（原子写入：写临时文件后 rename；损坏时备份为 `sites-corrupted-${Date.now()}.json` 并返回可恢复错误提示）：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-14T10:00:00.000Z",
  "sites": [
    {
      "id": "site_xxx",
      "name": "项目文档",
      "url": "https://docs.example.com",
      "group": "文档",
      "notes": "API 参考手册",
      "createdAt": "2026-12-14T10:00:00.000Z",
      "updatedAt": "2026-12-14T10:00:00.000Z",
      "lastCheck": null
    }
  ]
}
```

`lastCheck` 结构（仅在用户手动触发检查后写入）：
```json
{
  "checkedAt": "2026-12-14T10:05:00.000Z",
  "ok": true,
  "status": 200,
  "finalUrl": "https://docs.example.com/",
  "title": "Documentation",
  "contentType": "text/html",
  "latencyMs": 312,
  "redirectCount": 1,
  "errorCode": null,
  "errorMessage": null
}
```

容量与校验上限：
- 最多 `200` 条站点；`name` 1..80 字符；`url` 必须为合法 `http://` 或 `https://`（<= 2048 字符，禁止内嵌 `user:pass@`）；`group` 0..40 字符；`notes` 0..500 字符。
- 导出格式为 `schemaVersion: 1` 的 JSON（仅导出 `name`、`url`、`group`、`notes`，不包含 `lastCheck` 或本机路径）；导入单文件上限 `512 KiB`。

### 4.4 IPC 契约（`src/main.js` & `src/preload.js`）

新增白名单 IPC（全部经主进程参数校验与错误脱敏）：
- `web-search:test-connection`：手动测试当前已保存的搜索供应商配置（发一次最小查询，返回脱敏连通性结果）。
- `web-search:set-api-key` / `web-search:clear-api-key`：通过 `SecretManager` 写入/清除搜索凭据。
- `sites:list`：读取持久化站点列表及存储状态（正常 / 已备份损坏文件提示）。
- `sites:save`：新增或更新单条站点（校验 URL 与字段上限，不发网络请求）。
- `sites:delete`：删除指定站点。
- `sites:import` / `sites:export`：校验并导入/导出 JSON（支持 `mode: 'skip' | 'overwrite'`）。
- `sites:check`：对指定站点执行一次**手动**受控网络检查，走 `web-fetch.js` 同一 SSRF/DNS/重定向/超时/字节上限链路，写回 `lastCheck` 并返回结果（支持 `AbortSignal` 取消）。

## 5. 安全与不可信数据边界

1. **零旁路出站**：`web_search`、`web_fetch`、`sites:check`、`web-search:test-connection` 全部复用 `url-guard.js` + `network-security.js` 的 `checkUrl` 与 `makeSafeLookup`。禁止直接调用未受保护的全局 `fetch()` 或 `http.request()`。
2. **重定向与 DNS 重绑定防护**：每一跳重定向重新执行 `checkUrl` 与 `makeSafeLookup`；DNS 返回的任意一条记录命中私网/环回/链路本地/元数据网段即整体 fail closed。
3. **凭据隔离**：搜索 API Key 仅在主进程构造请求头时从 `SecretManager` 读取；重定向到不同源（origin 变化）时**剥离** `Authorization` / API Key 请求头，防止凭据泄露。
4. **不可信内容隔离**：搜索结果与站点标题/正文在进入模型前做控制字符清理与长度截断，附带 `untrustedExternalData: true` 与系统提示词边界声明，不参与 `@` 路径展开或工具权限推断。
5. **零自动抓取**：应用启动、切换标签页、保存/导入站点均不触发任何网络请求；只有用户显式点击“检查/测试”或经权限审批的 Agent 工具调用才会出站。

## 6. 验收标准与分层证据

1. **离线单测与集成测试（本地伪造 HTTP/DNS server，零外网）**：
   - 搜索适配器（Tavily / Brave / SearXNG）：正常结果、空结果、429 限流、401 鉴权失败、500、超时、取消、畸形 JSON、响应超字节、域名 allow/deny 过滤。
   - 安全负测：搜索端点或站点 URL 为私网 IP / `.local` / DNS 解析到 `127.0.0.1` / 公网 302 重定向到 `169.254.169.254` 全部被拒绝；拒绝/取消时零出站；重定向跨源不携带 API Key；错误信息与工具输出不含明文 Key。
   - 权限与策略：`webEnabled=false` 或 `webSearchEnabled=false` 时不暴露且拒绝执行；`webRequireConfirm=true` 时触发审批，拒绝不出站。
   - 站点存储与检查：CRUD 持久化、空列表重载仍为空、损坏 JSON 自动备份与提示、导入导出往返与非法导入拒绝、手动检查写入真实 `lastCheck`、启动与打开页面零自动请求。
2. **隔离 Electron UI 证据**：
   - 设置页配置搜索供应商与凭据状态显示（仅显示已配置/未配置，无明文回显）。
   - 站点页无静态 `haiker-prod` 示例，可增删改、分组筛选、导入导出、手动检查并显示“未检测 / 最近检查结果与时间”。
3. **真实外部验收（需用户单独授权与可用凭据）**：
   - 使用至少一个真实搜索供应商执行关键词搜索，验证返回可核验来源并可串联 `web_fetch` 读取。
   - 对真实公网站点执行手动检查，验证状态码/标题/耗时准确；未授权真实外发时，须在验证记录中明确标注“离线/Electron 已通过，真实外部端点待授权”，不将离线 mock 记为 E8 正式完成。
