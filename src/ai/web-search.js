'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { checkUrl, matchDomain } = require('./url-guard');
const { makeSafeLookup, redactSensitive } = require('./network-security');
const { decompressCapped } = require('./web-fetch');

const SEARCH_PROVIDERS = Object.freeze(['tavily', 'brave', 'searxng']);
const TIME_RANGES = new Set(['day', 'week', 'month', 'year']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_CAP = 10;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_QUERY_CHARS = 300;
const MAX_SNIPPET_CHARS = 600;
const MAX_TITLE_CHARS = 200;
const MAX_FILTER_DOMAINS = 10;
const USER_AGENT = 'codex-qq-desktop/E8-search';

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

const AUTH_HEADER_NAMES = new Set([
  'authorization',
  'x-subscription-token',
  'x-api-key',
  'api-key',
]);

const SEARCH_ERROR_CODES = Object.freeze([
  'SEARCH_DISABLED',
  'SEARCH_NOT_CONFIGURED',
  'SEARCH_AUTH_FAILED',
  'SEARCH_RATE_LIMITED',
  'SEARCH_TIMEOUT',
  'SEARCH_ABORTED',
  'SEARCH_NETWORK_ERROR',
  'SEARCH_UPSTREAM_ERROR',
  'SEARCH_INVALID_RESPONSE',
  'SEARCH_POLICY_BLOCKED',
  'INVALID_QUERY',
]);

function scrubSecret(text, secret) {
  let out = String(text || '');
  if (secret && typeof secret === 'string' && secret.length >= 4) {
    out = out.split(secret).join('[redacted]');
  }
  return redactSensitive(out);
}

function fail(code, error, { retryable = false, provider = '', secret = '' } = {}) {
  return {
    ok: false,
    code,
    error: scrubSecret(error || code, secret),
    retryable: Boolean(retryable),
    provider: String(provider || ''),
  };
}

function cleanText(value, maxLen) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

function normalizeSearchQuery(raw) {
  const q = cleanText(raw, MAX_QUERY_CHARS + 1);
  if (!q) return { ok: false, error: '搜索关键词不能为空' };
  if (q.length > MAX_QUERY_CHARS) {
    return { ok: false, error: `搜索关键词不能超过 ${MAX_QUERY_CHARS} 字符` };
  }
  return { ok: true, query: q };
}

function normalizeDomainArray(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const d = String(item || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!d || d.length > 253 || !/^[a-z0-9.-]+$/.test(d)) continue;
    if (!out.includes(d)) out.push(d);
    if (out.length >= MAX_FILTER_DOMAINS) break;
  }
  return out;
}

function validateSearchEndpoint(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, code: 'SEARCH_NOT_CONFIGURED', reason: 'SearXNG 端点未配置' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'SEARCH_POLICY_BLOCKED', reason: '搜索端点 URL 无法解析' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'SEARCH_POLICY_BLOCKED', reason: '搜索端点必须使用 HTTPS 协议' };
  }
  const guard = checkUrl(parsed.href, { allowPrivate: false });
  if (!guard.ok) {
    return { ok: false, code: 'SEARCH_POLICY_BLOCKED', reason: guard.reason || guard.code };
  }
  return { ok: true, url: guard.url };
}

function stripAuthHeaders(headers) {
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!AUTH_HEADER_NAMES.has(String(k).toLowerCase())) {
      next[k] = v;
    }
  }
  return next;
}

function headerValue(headers, name) {
  const wanted = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (String(k).toLowerCase() === wanted) return Array.isArray(v) ? v[0] : v;
  }
  return '';
}

function makeAbortError() {
  const err = new Error('搜索已取消');
  err.code = 'ABORTED';
  return err;
}

function makeTimeoutError() {
  const err = new Error('搜索请求超时');
  err.code = 'TIMEOUT';
  return err;
}

function defaultHttpRequest(urlString, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  signal,
  lookup,
} = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }

    const lib = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let timer = null;
    let timedOut = false;
    let aborted = false;
    let req;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      aborted = true;
      req?.destroy(makeAbortError());
    };

    try {
      req = lib.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
        lookup: lookup || makeSafeLookup(),
      }, (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += buf.length;
          if (received > maxBytes) {
            const keep = buf.length - (received - maxBytes);
            if (keep > 0) chunks.push(buf.slice(0, keep));
            settleResolve({
              status: res.statusCode || 0,
              headers: res.headers || {},
              body: Buffer.concat(chunks),
              truncated: true,
            });
            req.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => settleResolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks),
          truncated: false,
        }));
        res.on('error', settleReject);
      });
    } catch (err) {
      settleReject(err);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      req.destroy(makeTimeoutError());
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      if (timedOut) settleReject(makeTimeoutError());
      else if (aborted) settleReject(makeAbortError());
      else settleReject(err);
    });

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function controlledJsonRequest({
  url,
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  signal,
  requestFn,
  dnsLookup,
  provider,
  secret = '',
}) {
  const doReq = typeof requestFn === 'function' ? requestFn : defaultHttpRequest;
  const lookup = dnsLookup ? makeSafeLookup(dnsLookup) : undefined;
  const deadlineAt = Date.now() + timeoutMs;

  let currentUrl = url;
  let currentMethod = method;
  let currentHeaders = { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate, br', ...headers };
  let currentBody = body;
  let initialOrigin = '';

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) {
      return fail('SEARCH_ABORTED', '搜索已取消', { provider, secret });
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return fail('SEARCH_TIMEOUT', `搜索请求超时（${timeoutMs}ms）`, { retryable: true, provider, secret });
    }

    const guard = checkUrl(currentUrl, { allowPrivate: false });
    if (!guard.ok) {
      return fail('SEARCH_POLICY_BLOCKED', guard.reason || guard.code, { provider, secret });
    }
    if (guard.url.protocol !== 'https:' && !requestFn) {
      return fail('SEARCH_POLICY_BLOCKED', '搜索请求必须使用 HTTPS', { provider, secret });
    }
    if (!initialOrigin) {
      initialOrigin = guard.url.origin;
    } else if (guard.url.origin !== initialOrigin) {
      currentHeaders = stripAuthHeaders(currentHeaders);
    }

    let res;
    try {
      res = await doReq(guard.url.href, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        timeoutMs: remainingMs,
        maxBytes,
        signal,
        lookup,
      });
    } catch (err) {
      if (err?.code === 'ABORTED' || signal?.aborted) {
        return fail('SEARCH_ABORTED', '搜索已取消', { provider, secret });
      }
      if (err?.code === 'TIMEOUT' || err?.message === 'TIMEOUT') {
        return fail('SEARCH_TIMEOUT', `搜索请求超时（${timeoutMs}ms）`, { retryable: true, provider, secret });
      }
      if (err?.code === 'MCP_SSRF_PRIVATE' || err?.code === 'MCP_SSRF_REDIRECT') {
        return fail('SEARCH_POLICY_BLOCKED', err.message, { provider, secret });
      }
      return fail('SEARCH_NETWORK_ERROR', `网络请求失败：${err?.message || err}`, { retryable: true, provider, secret });
    }

    const status = Number(res?.status) || 0;
    const resHeaders = res?.headers || {};
    const location = headerValue(resHeaders, 'location');
    if (REDIRECT_STATUSES.has(status) && location) {
      let nextUrl;
      try {
        nextUrl = new URL(String(location), guard.url).href;
      } catch {
        return fail('SEARCH_POLICY_BLOCKED', '重定向目标 URL 无法解析', { provider, secret });
      }
      if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
      }
      currentUrl = nextUrl;
      continue;
    }

    if (status === 401 || status === 403) {
      return fail('SEARCH_AUTH_FAILED', `搜索供应商鉴权失败（HTTP ${status}）`, { provider, secret });
    }
    if (status === 429) {
      return fail('SEARCH_RATE_LIMITED', '搜索供应商触发限流（HTTP 429），请稍后重试', { retryable: true, provider, secret });
    }
    if (status >= 500) {
      return fail('SEARCH_UPSTREAM_ERROR', `搜索供应商服务异常（HTTP ${status}）`, { retryable: true, provider, secret });
    }
    if (status < 200 || status >= 300) {
      return fail('SEARCH_UPSTREAM_ERROR', `搜索请求失败（HTTP ${status}）`, { provider, secret });
    }

    if (res?.truncated) {
      return fail('SEARCH_INVALID_RESPONSE', `搜索响应超过大小上限（${maxBytes} 字节）`, { provider, secret });
    }

    const decompressed = await decompressCapped(res?.body, headerValue(resHeaders, 'content-encoding'), maxBytes);
    if (decompressed.error || decompressed.truncated) {
      return fail('SEARCH_INVALID_RESPONSE', '搜索响应解压失败或超出大小上限', { provider, secret });
    }

    let data;
    try {
      data = JSON.parse(decompressed.buf.toString('utf8'));
    } catch {
      return fail('SEARCH_INVALID_RESPONSE', '搜索供应商返回了非 JSON 响应', { provider, secret });
    }

    return { ok: true, data };
  }

  return fail('SEARCH_POLICY_BLOCKED', `重定向超过 ${MAX_REDIRECTS} 次，已停止`, { provider, secret });
}

function normalizeResultItem(raw, provider) {
  const rawUrl = String(raw?.url || raw?.link || '').trim();
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const domain = parsed.hostname.toLowerCase();
  const title = cleanText(raw?.title || domain, MAX_TITLE_CHARS);
  const snippet = cleanText(raw?.snippet || raw?.content || raw?.description || '', MAX_SNIPPET_CHARS);
  const publishedAt = raw?.publishedAt || raw?.published_date || raw?.publishedDate || raw?.age || undefined;
  return {
    title,
    url: parsed.href,
    domain,
    snippet,
    ...(publishedAt ? { publishedAt: cleanText(publishedAt, 64) } : {}),
    sourceProvider: provider,
  };
}

function filterResultsByDomains(items, { allowDomains = [], denyDomains = [] } = {}) {
  const kept = [];
  let filteredOutCount = 0;
  for (const item of items) {
    if (denyDomains.some((d) => matchDomain(item.domain, d))) {
      filteredOutCount += 1;
      continue;
    }
    if (allowDomains.length > 0 && !allowDomains.some((d) => matchDomain(item.domain, d))) {
      filteredOutCount += 1;
      continue;
    }
    kept.push(item);
  }
  return { kept, filteredOutCount };
}

async function searchTavily(query, opts) {
  if (!opts.apiKey) {
    return fail('SEARCH_NOT_CONFIGURED', 'Tavily API Key 未配置', { provider: 'tavily' });
  }
  const payload = {
    query,
    max_results: opts.maxResults,
    search_depth: 'basic',
    include_answer: false,
    ...(opts.includeDomains.length ? { include_domains: opts.includeDomains } : {}),
    ...(opts.excludeDomains.length ? { exclude_domains: opts.excludeDomains } : {}),
    ...(opts.timeRange ? { time_range: opts.timeRange } : {}),
  };
  const res = await controlledJsonRequest({
    url: TAVILY_ENDPOINT,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.apiKey}`,
    },
    body: JSON.stringify(payload),
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    signal: opts.signal,
    requestFn: opts.requestFn,
    dnsLookup: opts.dnsLookup,
    provider: 'tavily',
    secret: opts.apiKey,
  });
  if (!res.ok) return res;
  if (!res.data || !Array.isArray(res.data.results)) {
    return fail('SEARCH_INVALID_RESPONSE', 'Tavily 响应缺少 results 数组', { provider: 'tavily', secret: opts.apiKey });
  }
  return {
    ok: true,
    rawItems: res.data.results.map((r) => ({
      title: r?.title,
      url: r?.url,
      snippet: r?.content || r?.snippet,
      publishedAt: r?.published_date,
    })),
  };
}

async function searchBrave(query, opts) {
  if (!opts.apiKey) {
    return fail('SEARCH_NOT_CONFIGURED', 'Brave Search API Key 未配置', { provider: 'brave' });
  }
  const u = new URL(BRAVE_ENDPOINT);
  u.searchParams.set('q', query);
  u.searchParams.set('count', String(opts.maxResults));
  if (opts.timeRange) {
    const map = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
    if (map[opts.timeRange]) u.searchParams.set('freshness', map[opts.timeRange]);
  }
  const res = await controlledJsonRequest({
    url: u.href,
    method: 'GET',
    headers: {
      'X-Subscription-Token': opts.apiKey,
    },
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    signal: opts.signal,
    requestFn: opts.requestFn,
    dnsLookup: opts.dnsLookup,
    provider: 'brave',
    secret: opts.apiKey,
  });
  if (!res.ok) return res;
  const webResults = res.data?.web?.results;
  if (!Array.isArray(webResults)) {
    // Brave may omit `web` when there are zero results
    if (res.data && typeof res.data === 'object' && res.data.type === 'search') {
      return { ok: true, rawItems: [] };
    }
    return fail('SEARCH_INVALID_RESPONSE', 'Brave 响应缺少 web.results 数组', { provider: 'brave', secret: opts.apiKey });
  }
  return {
    ok: true,
    rawItems: webResults.map((r) => ({
      title: r?.title,
      url: r?.url,
      snippet: r?.description,
      publishedAt: r?.page_age || r?.age,
    })),
  };
}

async function searchSearxng(query, opts) {
  const ep = validateSearchEndpoint(opts.endpoint);
  if (!ep.ok) {
    return fail(ep.code, ep.reason, { provider: 'searxng', secret: opts.apiKey });
  }
  const u = new URL(ep.url.href);
  if (!u.pathname || u.pathname === '/') {
    u.pathname = '/search';
  }
  u.searchParams.set('q', query);
  u.searchParams.set('format', 'json');
  if (opts.timeRange) u.searchParams.set('time_range', opts.timeRange);

  const headers = {};
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }
  const res = await controlledJsonRequest({
    url: u.href,
    method: 'GET',
    headers,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    signal: opts.signal,
    requestFn: opts.requestFn,
    dnsLookup: opts.dnsLookup,
    provider: 'searxng',
    secret: opts.apiKey,
  });
  if (!res.ok) return res;
  if (!res.data || !Array.isArray(res.data.results)) {
    return fail('SEARCH_INVALID_RESPONSE', 'SearXNG 响应缺少 results 数组', { provider: 'searxng', secret: opts.apiKey });
  }
  return {
    ok: true,
    rawItems: res.data.results.map((r) => ({
      title: r?.title,
      url: r?.url,
      snippet: r?.content || r?.snippet,
      publishedAt: r?.publishedDate,
    })),
  };
}

/**
 * Execute a controlled keyword web search via the configured provider.
 */
async function searchWeb(params = {}, opts = {}) {
  const provider = SEARCH_PROVIDERS.includes(opts.provider) ? opts.provider : 'tavily';
  const qCheck = normalizeSearchQuery(params.query);
  if (!qCheck.ok) {
    return fail('INVALID_QUERY', qCheck.error, { provider });
  }

  const maxCap = Math.max(1, Math.min(MAX_RESULTS_CAP, Math.floor(Number(opts.maxResults) || DEFAULT_MAX_RESULTS)));
  const reqMax = Number(params.maxResults);
  const maxResults = Number.isFinite(reqMax) && reqMax > 0
    ? Math.max(1, Math.min(maxCap, Math.floor(reqMax)))
    : maxCap;

  const timeoutMs = Math.max(3000, Math.min(30000, Math.floor(Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS)));
  const maxBytes = Math.max(32768, Math.min(2 * 1024 * 1024, Math.floor(Number(opts.maxBytes) || DEFAULT_MAX_BYTES)));
  const timeRange = TIME_RANGES.has(params.timeRange) ? params.timeRange : undefined;
  const includeDomains = normalizeDomainArray(params.includeDomains);
  const excludeDomains = normalizeDomainArray(params.excludeDomains);

  const adapterOpts = {
    apiKey: String(opts.apiKey || '').trim(),
    endpoint: String(opts.endpoint || '').trim(),
    maxResults,
    timeoutMs,
    maxBytes,
    timeRange,
    includeDomains,
    excludeDomains,
    signal: opts.signal,
    requestFn: opts.requestFn,
    dnsLookup: opts.dnsLookup,
  };

  let rawRes;
  if (provider === 'tavily') rawRes = await searchTavily(qCheck.query, adapterOpts);
  else if (provider === 'brave') rawRes = await searchBrave(qCheck.query, adapterOpts);
  else rawRes = await searchSearxng(qCheck.query, adapterOpts);

  if (!rawRes.ok) return rawRes;

  const normalized = [];
  for (const item of rawRes.rawItems) {
    const clean = normalizeResultItem(item, provider);
    if (clean) normalized.push(clean);
  }

  const effectiveAllow = Array.isArray(opts.allowDomains) ? opts.allowDomains : [];
  const effectiveDeny = [
    ...(Array.isArray(opts.denyDomains) ? opts.denyDomains : []),
    ...excludeDomains,
  ];
  const { kept, filteredOutCount } = filterResultsByDomains(normalized, {
    allowDomains: effectiveAllow,
    denyDomains: effectiveDeny,
  });

  const finalResults = kept.slice(0, maxResults);
  const truncated = kept.length > maxResults;
  const costVal = Number(opts.costPerQuery);
  const costEstimate = Number.isFinite(costVal) && costVal >= 0
    ? { amount: costVal, currency: String(opts.currency || '$'), source: 'configured_estimate' }
    : { amount: null, currency: String(opts.currency || '$'), source: 'unavailable' };

  const warnings = [];
  if (finalResults.length === 0) {
    warnings.push(filteredOutCount > 0 ? '所有搜索结果均被域名策略过滤' : '未找到匹配的搜索结果');
  }

  return {
    ok: true,
    untrustedExternalData: true,
    provider,
    query: qCheck.query,
    results: finalResults,
    totalReturned: finalResults.length,
    truncated,
    filteredOutCount,
    warnings,
    costEstimate,
  };
}

module.exports = {
  SEARCH_PROVIDERS,
  SEARCH_ERROR_CODES,
  TAVILY_ENDPOINT,
  BRAVE_ENDPOINT,
  searchWeb,
  validateSearchEndpoint,
  normalizeSearchQuery,
};
