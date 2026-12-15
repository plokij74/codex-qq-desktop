'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { checkUrl } = require('./url-guard');
const { makeSafeLookup } = require('./network-security');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 10000;
const USER_AGENT = 'codex-qq-desktop/E8-site-check';

function defaultProbeRequest(urlString, { method = 'HEAD', timeoutMs = DEFAULT_TIMEOUT_MS, signal, lookup } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const lib = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let timer = null;
    let timedOut = false;
    let req;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(val);
    };
    const onAbort = () => {
      const err = new Error('检查已取消');
      err.code = 'ABORTED';
      req?.destroy(err);
    };

    try {
      req = lib.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          'User-Agent': USER_AGENT,
          ...(method === 'GET' ? { Range: 'bytes=0-0' } : {}),
        },
        lookup: lookup || makeSafeLookup(),
      }, (res) => {
        res.resume();
        done(resolve, {
          status: res.statusCode || 0,
          headers: res.headers || {},
        });
        req.destroy();
      });
    } catch (err) {
      done(reject, err);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error('请求超时');
      err.code = 'TIMEOUT';
      req.destroy(err);
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      if (timedOut) {
        const e = new Error('请求超时');
        e.code = 'TIMEOUT';
        done(reject, e);
      } else {
        done(reject, err);
      }
    });

    req.end();
  });
}

async function checkSiteUrl(rawUrl, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, requestFn, dnsLookup } = {}) {
  const startedAt = Date.now();
  const checkedAt = new Date(startedAt).toISOString();
  const doReq = typeof requestFn === 'function' ? requestFn : defaultProbeRequest;
  const lookup = dnsLookup ? makeSafeLookup(dnsLookup) : undefined;
  const budgetMs = Math.max(2000, Math.min(30000, Math.floor(Number(timeoutMs) || DEFAULT_TIMEOUT_MS)));
  const deadlineAt = startedAt + budgetMs;

  let currentUrl = String(rawUrl || '').trim();
  let method = 'HEAD';
  let triedGetFallback = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const guard = checkUrl(currentUrl, { allowPrivate: false });
    if (!guard.ok) {
      return {
        checkedAt,
        reachable: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        finalUrl: currentUrl,
        error: guard.reason || guard.code,
      };
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return {
        checkedAt,
        reachable: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        finalUrl: guard.url.href,
        error: `检查超时（${budgetMs}ms）`,
      };
    }

    let res;
    try {
      res = await doReq(guard.url.href, { method, timeoutMs: remainingMs, signal, lookup });
    } catch (err) {
      return {
        checkedAt,
        reachable: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        finalUrl: guard.url.href,
        error: String(err?.message || err),
      };
    }

    const status = Number(res?.status) || 0;
    const loc = res?.headers?.location || res?.headers?.Location;
    if (REDIRECT_STATUSES.has(status) && loc) {
      try {
        currentUrl = new URL(String(loc), guard.url).href;
      } catch {
        return {
          checkedAt,
          reachable: false,
          statusCode: status,
          latencyMs: Date.now() - startedAt,
          finalUrl: guard.url.href,
          error: '重定向目标 URL 无效',
        };
      }
      continue;
    }

    if ((status === 405 || status === 501) && method === 'HEAD' && !triedGetFallback) {
      method = 'GET';
      triedGetFallback = true;
      hop -= 1;
      continue;
    }

    const reachable = status >= 200 && status < 400;
    return {
      checkedAt,
      reachable,
      statusCode: status || null,
      latencyMs: Date.now() - startedAt,
      finalUrl: guard.url.href,
      ...(reachable ? {} : { error: `HTTP ${status}` }),
    };
  }

  return {
    checkedAt,
    reachable: false,
    statusCode: null,
    latencyMs: Date.now() - startedAt,
    finalUrl: currentUrl,
    error: `重定向超过 ${MAX_REDIRECTS} 次`,
  };
}

module.exports = { checkSiteUrl };
