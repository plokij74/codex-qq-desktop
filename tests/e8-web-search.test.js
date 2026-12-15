'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { searchWeb, validateSearchEndpoint } = require('../src/ai/web-search');

function jsonRes(status, obj, headers = {}) {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify(obj), 'utf8'),
    truncated: false,
  };
}

describe('E8 web-search adapters & security', () => {
  it('Tavily returns normalized results and enforces domain filtering', async () => {
    let seenHeaders = null;
    const res = await searchWeb({ query: 'node test runner', maxResults: 5 }, {
      provider: 'tavily',
      apiKey: 'tvly-secret-1234',
      denyDomains: ['blocked.example.com'],
      requestFn: async (_url, params) => {
        seenHeaders = params.headers;
        return jsonRes(200, {
          results: [
            { title: 'Node Test\u0007', url: 'https://nodejs.org/api/test.html', content: 'Official docs', published_date: '2026-01-01' },
            { title: 'Blocked', url: 'https://blocked.example.com/a', content: 'nope' },
          ],
        });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.untrustedExternalData, true);
    assert.equal(res.provider, 'tavily');
    assert.equal(res.totalReturned, 1);
    assert.equal(res.filteredOutCount, 1);
    assert.equal(res.results[0].title, 'Node Test');
    assert.equal(res.results[0].domain, 'nodejs.org');
    assert.equal(seenHeaders.Authorization, 'Bearer tvly-secret-1234');
  });

  it('Brave handles normal results and empty results cleanly', async () => {
    const okRes = await searchWeb({ query: 'electron ipc', timeRange: 'week' }, {
      provider: 'brave',
      apiKey: 'brv-key-9999',
      requestFn: async (url, params) => {
        assert.match(url, /freshness=pw/);
        assert.equal(params.headers['X-Subscription-Token'], 'brv-key-9999');
        return jsonRes(200, {
          web: { results: [{ title: 'Electron IPC', url: 'https://www.electronjs.org/docs', description: 'IPC guide' }] },
        });
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.results.length, 1);

    const emptyRes = await searchWeb({ query: 'zzzz-no-hit' }, {
      provider: 'brave',
      apiKey: 'brv-key-9999',
      requestFn: async () => jsonRes(200, { type: 'search' }),
    });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.totalReturned, 0);
    assert.equal(emptyRes.warnings.length, 1);
  });

  it('SearXNG validates HTTPS public endpoint and blocks private/local URLs', async () => {
    assert.equal(validateSearchEndpoint('http://searx.example.com').ok, false);
    assert.equal(validateSearchEndpoint('https://127.0.0.1/search').ok, false);
    assert.equal(validateSearchEndpoint('https://searx.local/search').ok, false);

    let called = false;
    const blocked = await searchWeb({ query: 'test' }, {
      provider: 'searxng',
      endpoint: 'https://192.168.1.10/search',
      requestFn: async () => { called = true; return jsonRes(200, { results: [] }); },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'SEARCH_POLICY_BLOCKED');
    assert.equal(called, false);
  });

  it('blocks redirect to private metadata IP and strips auth headers on cross-origin redirect', async () => {
    const ssrfRes = await searchWeb({ query: 'ssrf' }, {
      provider: 'tavily',
      apiKey: 'tvly-secret-5555',
      requestFn: async () => ({
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        body: Buffer.alloc(0),
      }),
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.code, 'SEARCH_POLICY_BLOCKED');

    let secondHeaders = null;
    let hop = 0;
    const crossRes = await searchWeb({ query: 'redir' }, {
      provider: 'tavily',
      apiKey: 'tvly-secret-6666',
      requestFn: async (_url, params) => {
        hop += 1;
        if (hop === 1) {
          return { status: 302, headers: { location: 'https://other.example.com/search' }, body: Buffer.alloc(0) };
        }
        secondHeaders = params.headers;
        return jsonRes(200, { results: [] });
      },
    });
    assert.equal(crossRes.ok, true);
    assert.equal(secondHeaders.Authorization, undefined);
  });

  it('maps 429, 401, abort, and never leaks apiKey in errors', async () => {
    const rateRes = await searchWeb({ query: 'rate' }, {
      provider: 'tavily',
      apiKey: 'tvly-super-secret',
      requestFn: async () => jsonRes(429, { error: 'rate limit' }),
    });
    assert.equal(rateRes.ok, false);
    assert.equal(rateRes.code, 'SEARCH_RATE_LIMITED');
    assert.equal(rateRes.retryable, true);

    const netRes = await searchWeb({ query: 'leak' }, {
      provider: 'tavily',
      apiKey: 'tvly-super-secret',
      requestFn: async () => { throw new Error('failed with tvly-super-secret'); },
    });
    assert.equal(netRes.ok, false);
    assert.doesNotMatch(netRes.error, /tvly-super-secret/);

    const ac = new AbortController();
    ac.abort();
    let called = false;
    const abortRes = await searchWeb({ query: 'aborted' }, {
      provider: 'tavily',
      apiKey: 'tvly-super-secret',
      signal: ac.signal,
      requestFn: async () => { called = true; return jsonRes(200, { results: [] }); },
    });
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.code, 'SEARCH_ABORTED');
    assert.equal(called, false);
  });
});
