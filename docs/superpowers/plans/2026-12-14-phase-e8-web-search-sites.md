# Phase E8：关键词 Web Search 与真实站点管理实施计划（Plan）

- 日期：2026-12-14。
- 状态：设计计划定稿（纯文档阶段，尚未开始代码实施或执行测试；E8 总阶段保持未完成）。
- 设计依据：[E8 Spec](../specs/2026-12-14-phase-e8-web-search-sites-design.md)。所有工具契约、存储 schema、安全边界与验收口径以 Spec 为唯一来源。
- 上位阶段：[产品就绪规划 · E8](2026-10-15-phase-e-product-readiness.md#e8关键词-web-search-与真实站点管理)；前置 E3、E4、E5，网络防护复用 D3/E3，站点持久化结构预留给 E18 持续监控扩展。
- 静态基线：`bb7d3d8d78d4d2db333962d858868fecf3d79e5c`；Windows、Node `v22.22.0`、npm `11.16.0`、Electron `33.2.1`、零运行时 npm 依赖。
- 本计划不包含工期承诺、第三方依赖引入、Git 提交或真实外部搜索/凭据外发授权。

## 1. 固定范围与实施原则

1. 零新增运行时 npm 依赖：全部基于 Node 内置 `http`/`https`/`url`/`fs`/`crypto` 与既有 `url-guard.js`、`network-security.js`、`web-fetch.js`、`secret-manager.js` 实现。
2. 统一出站安全通道：`web_search`、搜索连通性测试、站点手动检查全部走同一套受控 HTTP 请求、DNS 校验、逐跳重定向复验、字节与超时硬上限，禁止任何旁路 `fetch`。
3. 凭据零明文落盘：搜索 API Key 仅存 `SecretManager`，跨源重定向剥离认证头，日志/错误/工具输出/导出文件均不含明文凭据。
4. 彻底清除静态假站点：移除 `app.js` 中静态 `SITES` 示例数组，改为 `userData/sites.json` 持久化，状态仅表达“未检测 / 最近一次手动检查结果与时间”，绝不启动自动抓取或伪造 `healthy`。
5. 仅修改 E8 必需位置；前置 E4–E7 历史记录不回写，不提前实现 E18 后台定时巡检。

## 2. 开工检查与任务依赖

### 2.1 开工前检查

- 核对当前工作区 `HEAD` 与现有 `tests/web-fetch.test.js`、`tests/url-guard.test.js`、`tests/permission.test.js` 基线状态。
- 复核 [web-fetch.js](../../../src/ai/web-fetch.js)、[network-security.js](../../../src/ai/network-security.js)、[execution-policy.js](../../../src/ai/execution-policy.js) 与 [settings.js](../../../src/ai/settings.js) 的当前导出接口，确认无破坏性签名变更。
- 确认所有离线测试使用本地 `127.0.0.1` 测试桩 + 注入 `requestFn`/`dnsLookup`（或显式测试用回调），不依赖外网。

### 2.2 任务依赖图

```text
T1 受控搜索适配器与出站安全封装 (web-search.js)
 ├─ T2 权限/策略/设置/SecretManager 接入 ──┐
 │                                         ├─ T3 web provider 集成 web_search 工具
 └─ T4 真实站点存储与手动检查 (site-store.js / site-check.js)
                                           │
                                           ├─ T5 主进程 IPC 与 preload 暴露
                                           ├─ T6 渲染进程 UI（设置页 Web Search + 真实站点页）
                                           └─ T7 回归、隔离 Electron 与验证记录
```

各任务遵循 `RED → 最小实现 → GREEN`；按边界组织测试文件，不堆砌零散小文件。

| Task | 交付门槛 | 直接依赖 |
| --- | --- | --- |
| T1 | `web-search.js` 实现 Tavily/Brave/SearXNG 适配器、跨源去凭据、域名过滤与统一错误码 | 前置核对 |
| T2 | `settings.js`、`permission.js`、`execution-policy.js`、`agent.js` 覆盖 `web_search` 与安全凭据 | T1 |
| T3 | `providers/web.js` 暴露 `web_search`、缓存、取消与不可信数据提示词 | T1、T2 |
| T4 | `site-store.js`（CRUD/损坏备份/导入导出）与 `site-check.js`（受控手动检查）落地 | 前置核对 |
| T5 | `main.js`、`preload.js` 暴露 `web-search:*` 与 `sites:*` IPC，参数校验与错误脱敏 | T2、T4 |
| T6 | 站点页替换为真实 CRUD/分组/导入导出/手动检查；设置页增加 Web Search 配置与测试 | T5 |
| T7 | 全量关联测试、隔离 Electron 证据、真实外部验收边界记录 | T3、T6 |

## 3. 分任务实施

### T1：受控搜索适配器与出站安全封装

**修改已有**：[web-fetch.js](../../../src/ai/web-fetch.js)（如需要，抽取受控请求/重定向辅助函数供复用，保持 `fetchUrl` 行为零回归）。

**计划新增**：`src/ai/web-search.js`；`tests/e8-web-search.test.js`。

- **RED**：
  - Tavily / Brave / SearXNG 正常返回未规范化为统一 `{ title, url, domain, snippet, publishedAt }`；
  - 无结果、429、401/403、500、超时、取消、畸形 JSON、超字节响应未映射为白名单错误码；
  - SearXNG 配置私网 IP / `.local` / DNS 解析到内网地址 / 302 重定向到 `169.254.169.254` 未被拦截；
  - 跨源重定向仍携带 `Authorization` / API Key；
  - 结果中命中 `webDenyDomains` 或不在 `webAllowDomains` 的条目未被过滤；
  - 错误信息中泄漏明文 API Key。
- **最小实现**：实现 `searchWeb(params, opts)` 及三个独立适配器；强制通过 `checkUrl` + `makeSafeLookup` + 流式 `maxBytes` + `AbortSignal`；重定向跨源时剥离认证头；结果摘要截断与控制字符清理。
- **GREEN**：全部正反单测通过；原有 `tests/web-fetch.test.js` 零回归。

### T2：设置、SecretManager、权限与执行策略接入

**修改已有**：[settings.js](../../../src/ai/settings.js)、[permission.js](../../../src/ai/permission.js)、[execution-policy.js](../../../src/ai/execution-policy.js)、[agent.js](../../../src/ai/agent.js)。

**计划新增**：在 `tests/e8-web-search.test.js` 中覆盖策略与权限用例（或新增 `tests/e8-web-policy.test.js`）。

- **RED**：
  - `webSearchEnabled` 等新设置项未正确夹紧或非法 provider 未回退；
  - `webSearchApiKey` 被写入 `settings.json` 明文；
  - `web_search` 未归类为 `network` 风险或绕过 `webEnabled` / `webRequireConfirm` 审批；
  - `execution-policy.js` 未对 `web_search` 的自定义端点（SearXNG）做同等级出站校验。
- **最小实现**：扩展 `DEFAULT_SETTINGS` 与 `clampWebSettings`；接入 `SecretManager` 读写/清理 `webSearchSecretRef`；在 `permission.js`、`execution-policy.js`、`agent.js` 中将 `web_search` 与 `web_fetch` 纳入统一 `network` 风险与审批摘要。
- **GREEN**：拒绝审批时零出站；取消信号立即中止；`settings.json` 持久化不含明文 Key。

### T3：`web` Provider 集成 `web_search`

**修改已有**：[src/ai/providers/web.js](../../../src/ai/providers/web.js)。

- **RED**：
  - `webEnabled=true` 且 `webSearchEnabled=false` 时仍暴露 `web_search`；
  - `webSearchEnabled=true` 但 `webEnabled=false` 时错误暴露工具；
  - 返回值缺少 `untrustedExternalData: true` 或系统提示词未强调搜索摘要为不可信数据；
  - 同一轮重复相同查询未命中 `webCache`。
- **最小实现**：在 `createWebProvider` 中按开关条件注册 `web_search`，复用 `ctx.extensions.webCache` 缓存成功结果，透传 `ctx.signal` 与域名策略，更新 `getSystemFragment`。
- **GREEN**：`web_search` → `web_fetch` 串联测试通过；子 Agent 默认 `webEnabled: false` 不越权。

### T4：真实站点存储与手动检查后端

**计划新增**：`src/ai/site-store.js`（原子读写 `sites.json`、CRUD、损坏备份、版本化 JSON 导入导出校验）；`src/ai/site-check.js`（复用 `fetchUrl` 的手动检查封装，提取状态码、最终 URL、标题、耗时、重定向次数与错误码）；`tests/e8-sites.test.js`。

- **RED**：
  - 站点列表清空后重载又恢复默认示例；
  - `sites.json` 损坏时被静默覆盖而非备份为 `sites-corrupted-*.json`；
  - 导入超大文件、非法 URL、内嵌凭据 URL（`https://u:p@host`）或超 200 条记录未被拒绝；
  - 站点手动检查绕过 SSRF/DNS/重定向复验；
  - 检查失败时误将 `lastCheck.ok` 标为 `true` 或伪造 `healthy`。
- **最小实现**：实现 `SiteStore` 与 `checkSite(site, opts)`；导出不含 `lastCheck` 与本机路径；导入支持 `skip`/`overwrite` 冲突策略且零网络请求。
- **GREEN**：CRUD、空态、损坏备份、导入导出往返、SSRF 重定向拦截与手动检查持久化全部通过。

### T5：主进程 IPC 与 Preload 暴露

**修改已有**：[src/main.js](../../../src/main.js)、[src/preload.js](../../../src/preload.js)。

- **RED**：
  - 未校验的 renderer 参数导致主进程异常或写入非法站点；
  - `web-search:test-connection` 泄漏明文 API Key 或未走受控网络层；
  - `sites:check` 不支持取消或未持久化 `lastCheck`。
- **最小实现**：注册 `web-search:test-connection`、`web-search:set-api-key`、`web-search:clear-api-key`、`sites:list`、`sites:save`、`sites:delete`、`sites:import`、`sites:export`、`sites:check`；所有错误经 `redactSensitive` 脱敏。
- **GREEN**：IPC 契约与错误脱敏测试通过。

### T6：渲染进程 UI（设置页 Web Search + 真实站点页）

**修改已有**：[src/renderer/app.js](../../../src/renderer/app.js)、[src/renderer/index.html](../../../src/renderer/index.html)（仅必要容器/样式）。

**计划新增**：`src/renderer/e8-sites-ui.js`（可选独立模块，避免继续膨胀 `app.js`）。

- **RED / 检查项**：
  - 站点页仍显示静态 `haiker-prod` / `haiker-staging` / `docs`；
  - 打开站点页或启动应用时触发了自动网络请求；
  - 单次手动检查成功被展示为“持续健康 / healthy”；
  - 设置页回显明文 API Key。
- **最小实现**：
  - 移除 `app.js` 中静态 `SITES` 常量；
  - 站点页实现：新增/编辑弹窗或表单（名称、URL、分组、备注）、分组筛选与关键字过滤、导入/导出 JSON、单条“手动检查”按钮（显示进行中/可取消）、“复制 URL”、“问 AI”、删除确认；状态徽章严格显示“未检测 / 最近检查成功（时间·状态码·耗时）/ 最近检查失败（时间·原因）”；
  - 设置页 Web 区块增加：启用 Web Search 开关、供应商选择（Tavily / Brave / SearXNG）、SearXNG 端点输入、API Key 设置/清除（仅显示已配置状态）、最大结果数、可选按次估算单价与“测试连接”按钮。
- **GREEN**：交互闭环、空态、错误态、脱敏显示与零启动自动抓取全部验证通过。

### T7：回归、隔离 Electron 验证与验证记录

- 运行 E8 新增测试及关联回归：`tests/e8-web-search.test.js`、`tests/e8-sites.test.js`、`tests/web-fetch.test.js`、`tests/url-guard.test.js`、`tests/permission.test.js`、`tests/e1-false-display-stop.test.js`。
- 在隔离 `userData` 下启动真实 Electron，验证设置页与站点页端到端操作与重启持久化。
- 若用户未单独授权真实外部搜索凭据与真实公网请求，在 `docs/superpowers/plans/<date>-e8-implementation-verification.md` 中如实记录离线/Electron 证据与待授权的真实外部验收边界，保持 E8 总阶段未勾选完成，直到真实外部验收通过。

## 4. 风险与回退边界

1. **搜索供应商 API 变更风险**：各供应商封装为独立适配器函数，响应解析严格做字段存在性与类型校验，异常返回 `SEARCH_INVALID_RESPONSE`，不影响 `web_fetch` 或其他供应商。
2. **SearXNG 自建端点滥用风险**：默认严格禁止私网/环回地址；不提供“允许内网”捷径，避免成为 SSRF 跳板。
3. **E1 止血回归测试兼容性**：移除静态 `SITES` 后，须同步核对 `tests/e1-false-display-stop.test.js` 中对站点页的断言，确保新真实站点页继续满足“无虚假健康/无静态示例”的红线，不弱化断言。
