'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadSettings, saveSettings, getSettingsPath, resolveWebSearchApiKey } = require('../src/ai/settings');
const { createPermissionGate, riskForTool } = require('../src/ai/permission');
const { evaluateToolExecution, ExecutionPolicyLevel } = require('../src/ai/execution-policy');
const { createWebProvider } = require('../src/ai/providers/web');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e8-int-'));
}

describe('E8 web_search settings, permission, policy, and provider integration', () => {
  it('stores webSearchApiKey in SecretManager and never writes plaintext to settings.json', () => {
    const dir = mkTmp();
    try {
      const saved = saveSettings(dir, {
        webSearchEnabled: true,
        webSearchProvider: 'tavily',
        webSearchApiKey: 'tvly-secret-token-xyz',
      });
      assert.equal(saved.webSearchEnabled, true);
      assert.equal(saved.webSearchApiKeyConfigured, true);
      assert.equal(saved.webSearchApiKey, undefined);

      const rawDisk = fs.readFileSync(getSettingsPath(dir), 'utf8');
      assert.doesNotMatch(rawDisk, /tvly-secret-token-xyz/);

      const loaded = loadSettings(dir);
      assert.equal(loaded.webSearchApiKeyConfigured, true);
      assert.equal(resolveWebSearchApiKey(dir), 'tvly-secret-token-xyz');

      const cleared = saveSettings(dir, { clearWebSearchApiKey: true });
      assert.equal(cleared.webSearchApiKeyConfigured, false);
      assert.equal(resolveWebSearchApiKey(dir), '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates web_search in permission.js and blocks private SearXNG in execution-policy.js', async () => {
    assert.equal(riskForTool('web_search'), 'network');

    const disabledGate = createPermissionGate({
      permissionMode: 'full-auto',
      webSearchEnabled: false,
      webSearchRequireConfirm: false,
    });
    const denied = await disabledGate.authorize({ tool: 'web_search', sessionKey: 's1' });
    assert.equal(denied.allowed, false);

    let prompted = 0;
    const confirmGate = createPermissionGate({
      permissionMode: 'full-auto',
      webSearchEnabled: true,
      webSearchRequireConfirm: true,
      onApprovalNeeded: async ({ approvalId }) => {
        prompted += 1;
        confirmGate.resolveApproval(approvalId, 'allow_session');
      },
    });
    const first = await confirmGate.authorize({ tool: 'web_search', scope: 'web_search', sessionKey: 's2' });
    const second = await confirmGate.authorize({ tool: 'web_search', scope: 'web_search', sessionKey: 's2' });
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);
    assert.equal(prompted, 1);

    const blocked = evaluateToolExecution('web_search', { query: 'hi' }, {
      policyLevel: ExecutionPolicyLevel.STRICT_ISOLATED,
      webSearchProvider: 'searxng',
      webSearchEndpoint: 'http://127.0.0.1:8080/search',
    });
    assert.equal(blocked.allowed, false);
  });

  it('registers and executes web_search in providers/web.js only when enabled', async () => {
    let calledWith = null;
    const provider = createWebProvider({
      resolveSearchApiKey: () => 'tvly-key',
      searchImpl: async (params, opts) => {
        calledWith = { params, opts };
        return { ok: true, untrustedExternalData: true, provider: opts.provider, query: params.query, results: [], totalReturned: 0 };
      },
    });

    assert.equal(provider.isEnabled({ settings: { webEnabled: false, webSearchEnabled: false } }), false);
    assert.equal(provider.isEnabled({ settings: { webEnabled: false, webSearchEnabled: true } }), true);

    const tools = provider.getTools({ settings: { webEnabled: false, webSearchEnabled: true, webSearchMaxResults: 4 } });
    assert.deepEqual(tools.map((t) => t.function.name), ['web_search']);

    const out = JSON.parse(await provider.execute('web_search', { query: 'electron' }, {
      settings: { webSearchEnabled: true, webSearchProvider: 'tavily', webSearchMaxResults: 4 },
    }));
    assert.equal(out.ok, true);
    assert.equal(calledWith.opts.apiKey, 'tvly-key');
  });
});
