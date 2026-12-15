'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  listSites,
  createSite,
  updateSite,
  deleteSite,
  recordSiteCheck,
  exportSites,
  importSites,
} = require('../src/ai/site-store');
const { checkSiteUrl } = require('../src/ai/site-check');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e8-sites-'));
}

describe('E8 site-store & site-check', () => {
  it('supports CRUD, persistence, and rejects private/invalid URLs', () => {
    const dir = mkTmp();
    try {
      assert.deepEqual(listSites(dir).sites, []);

      const bad = createSite(dir, { name: 'Local', url: 'http://127.0.0.1:8080' });
      assert.equal(bad.ok, false);

      const created = createSite(dir, {
        name: 'Docs',
        url: 'https://docs.example.com',
        tags: ['docs', 'prod'],
        notes: 'Official docs',
      });
      assert.equal(created.ok, true);
      assert.equal(created.site.lastCheck, null);

      const listed = listSites(dir);
      assert.equal(listed.sites.length, 1);
      assert.equal(listed.sites[0].name, 'Docs');

      const updated = updateSite(dir, created.site.id, { name: 'Docs v2', enabled: false });
      assert.equal(updated.ok, true);
      assert.equal(updated.site.name, 'Docs v2');
      assert.equal(updated.site.enabled, false);

      const del = deleteSite(dir, created.site.id);
      assert.equal(del.ok, true);
      assert.equal(listSites(dir).sites.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('export/import validates every entry and skips invalid URLs', () => {
    const dir = mkTmp();
    try {
      createSite(dir, { name: 'A', url: 'https://a.example.com' });
      const exp = exportSites(dir);
      assert.equal(exp.ok, true);
      assert.equal(exp.sites.length, 1);

      const imp = importSites(dir, {
        sites: [
          { name: 'A Updated', url: 'https://a.example.com', tags: ['updated'] },
          { name: 'B', url: 'https://b.example.com' },
          { name: 'Bad', url: 'http://169.254.169.254/latest' },
        ],
      }, { mode: 'merge' });
      assert.equal(imp.ok, true);
      assert.equal(imp.added, 1);
      assert.equal(imp.updated, 1);
      assert.equal(imp.skipped.length, 1);
      assert.equal(imp.total, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checkSiteUrl falls back from HEAD 405 to GET and blocks SSRF redirect', async () => {
    const methods = [];
    const okRes = await checkSiteUrl('https://docs.example.com', {
      requestFn: async (_url, { method }) => {
        methods.push(method);
        if (method === 'HEAD') return { status: 405, headers: {} };
        return { status: 200, headers: {} };
      },
    });
    assert.equal(okRes.reachable, true);
    assert.equal(okRes.statusCode, 200);
    assert.deepEqual(methods, ['HEAD', 'GET']);

    const ssrf = await checkSiteUrl('https://docs.example.com', {
      requestFn: async () => ({ status: 302, headers: { location: 'http://127.0.0.1/admin' } }),
    });
    assert.equal(ssrf.reachable, false);
    assert.match(ssrf.error, /内网|保留|本机/);

    const dir = mkTmp();
    try {
      const c = createSite(dir, { name: 'Docs', url: 'https://docs.example.com' });
      const rec = recordSiteCheck(dir, c.site.id, okRes);
      assert.equal(rec.ok, true);
      assert.equal(rec.site.lastCheck.statusCode, 200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
