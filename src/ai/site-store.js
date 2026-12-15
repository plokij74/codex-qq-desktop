'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkUrl } = require('./url-guard');

const SITES_SCHEMA_VERSION = 1;
const MAX_SITES = 200;
const MAX_NAME_LEN = 80;
const MAX_NOTES_LEN = 1000;
const MAX_TAGS = 10;
const MAX_TAG_LEN = 32;

function getSitesPath(userDataPath) {
  return path.join(userDataPath, 'sites.json');
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(10).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (err) {
        if (attempt >= 4 || !['EPERM', 'EBUSY'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      }
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function normalizeTags(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，\s]+/) : []);
  const out = [];
  for (const item of arr) {
    const t = String(item || '').trim().slice(0, MAX_TAG_LEN);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function normalizeLastCheck(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checkedAt = typeof raw.checkedAt === 'string' ? raw.checkedAt : '';
  if (!checkedAt) return null;
  return {
    checkedAt,
    reachable: Boolean(raw.reachable),
    statusCode: Number.isInteger(raw.statusCode) ? raw.statusCode : null,
    latencyMs: Number.isFinite(Number(raw.latencyMs)) ? Math.max(0, Math.round(Number(raw.latencyMs))) : null,
    finalUrl: typeof raw.finalUrl === 'string' ? raw.finalUrl.slice(0, 1000) : '',
    ...(raw.error ? { error: String(raw.error).slice(0, 300) } : {}),
  };
}

function validateSiteInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '站点数据格式无效' };
  }
  const name = String(raw.name || '').trim().slice(0, MAX_NAME_LEN);
  if (!name) return { ok: false, error: '站点名称不能为空' };

  const rawUrl = String(raw.url || '').trim();
  const guard = checkUrl(rawUrl, { allowPrivate: false });
  if (!guard.ok) {
    return { ok: false, error: `站点 URL 不合法：${guard.reason || guard.code}` };
  }

  return {
    ok: true,
    value: {
      name,
      url: guard.url.href,
      tags: normalizeTags(raw.tags),
      notes: String(raw.notes || '').trim().slice(0, MAX_NOTES_LEN),
      enabled: raw.enabled !== false,
    },
  };
}

function readSitesDisk(userDataPath) {
  const file = getSitesPath(userDataPath);
  if (!fs.existsSync(file)) {
    return { version: SITES_SCHEMA_VERSION, sites: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { version: SITES_SCHEMA_VERSION, sites: [] };
  }
  const rawSites = Array.isArray(parsed?.sites) ? parsed.sites : [];
  const sites = [];
  const seenIds = new Set();
  for (const item of rawSites) {
    const v = validateSiteInput(item);
    if (!v.ok) continue;
    const id = /^site_[a-f0-9]{8,32}$/.test(String(item.id || ''))
      ? String(item.id)
      : `site_${crypto.randomBytes(6).toString('hex')}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    sites.push({
      id,
      ...v.value,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
      lastCheck: normalizeLastCheck(item.lastCheck),
    });
    if (sites.length >= MAX_SITES) break;
  }
  return { version: SITES_SCHEMA_VERSION, sites };
}

function saveSitesDisk(userDataPath, sites) {
  writeJsonAtomic(getSitesPath(userDataPath), {
    version: SITES_SCHEMA_VERSION,
    sites,
  });
}

function listSites(userDataPath) {
  const { sites } = readSitesDisk(userDataPath);
  return { ok: true, sites };
}

function createSite(userDataPath, input) {
  const v = validateSiteInput(input);
  if (!v.ok) return { ok: false, error: v.error };
  const { sites } = readSitesDisk(userDataPath);
  if (sites.length >= MAX_SITES) {
    return { ok: false, error: `站点数量已达上限（${MAX_SITES}）` };
  }
  const now = new Date().toISOString();
  const site = {
    id: `site_${crypto.randomBytes(6).toString('hex')}`,
    ...v.value,
    createdAt: now,
    updatedAt: now,
    lastCheck: null,
  };
  sites.push(site);
  saveSitesDisk(userDataPath, sites);
  return { ok: true, site };
}

function updateSite(userDataPath, id, patch) {
  const { sites } = readSitesDisk(userDataPath);
  const idx = sites.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, error: '未找到指定站点' };
  const mergedInput = { ...sites[idx], ...(patch || {}) };
  const v = validateSiteInput(mergedInput);
  if (!v.ok) return { ok: false, error: v.error };
  const urlChanged = sites[idx].url !== v.value.url;
  const updated = {
    ...sites[idx],
    ...v.value,
    updatedAt: new Date().toISOString(),
    lastCheck: urlChanged ? null : sites[idx].lastCheck,
  };
  sites[idx] = updated;
  saveSitesDisk(userDataPath, sites);
  return { ok: true, site: updated };
}

function deleteSite(userDataPath, id) {
  const { sites } = readSitesDisk(userDataPath);
  const next = sites.filter((s) => s.id !== id);
  if (next.length === sites.length) return { ok: false, error: '未找到指定站点' };
  saveSitesDisk(userDataPath, next);
  return { ok: true, deleted: true };
}

function recordSiteCheck(userDataPath, id, checkResult) {
  const { sites } = readSitesDisk(userDataPath);
  const idx = sites.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, error: '未找到指定站点' };
  sites[idx] = {
    ...sites[idx],
    lastCheck: normalizeLastCheck(checkResult),
    updatedAt: new Date().toISOString(),
  };
  saveSitesDisk(userDataPath, sites);
  return { ok: true, site: sites[idx] };
}

function exportSites(userDataPath) {
  const { sites } = readSitesDisk(userDataPath);
  return {
    ok: true,
    version: SITES_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    sites,
  };
}

function importSites(userDataPath, payload, { mode = 'merge' } = {}) {
  const rawList = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.sites) ? payload.sites : null);
  if (!rawList) {
    return { ok: false, error: '导入数据必须包含 sites 数组' };
  }

  const existing = mode === 'replace' ? [] : readSitesDisk(userDataPath).sites;
  const byUrl = new Map(existing.map((s) => [s.url, s]));
  const resultSites = [...existing];
  let added = 0;
  let updated = 0;
  const skipped = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const v = validateSiteInput(rawList[i]);
    if (!v.ok) {
      skipped.push({ index: i, reason: v.error });
      continue;
    }
    const now = new Date().toISOString();
    const prev = byUrl.get(v.value.url);
    if (prev) {
      prev.name = v.value.name;
      prev.tags = v.value.tags;
      prev.notes = v.value.notes;
      prev.enabled = v.value.enabled;
      prev.updatedAt = now;
      updated += 1;
      continue;
    }
    if (resultSites.length >= MAX_SITES) {
      skipped.push({ index: i, reason: `超过最大站点数量限制（${MAX_SITES}）` });
      continue;
    }
    const created = {
      id: `site_${crypto.randomBytes(6).toString('hex')}`,
      ...v.value,
      createdAt: now,
      updatedAt: now,
      lastCheck: null,
    };
    resultSites.push(created);
    byUrl.set(created.url, created);
    added += 1;
  }

  saveSitesDisk(userDataPath, resultSites);
  return {
    ok: true,
    added,
    updated,
    skipped,
    total: resultSites.length,
    sites: resultSites,
  };
}

module.exports = {
  SITES_SCHEMA_VERSION,
  MAX_SITES,
  getSitesPath,
  listSites,
  createSite,
  updateSite,
  deleteSite,
  recordSiteCheck,
  exportSites,
  importSites,
};
