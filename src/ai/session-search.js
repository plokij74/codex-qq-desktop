/**
 * Full-Text Session & Compact Archive Search Engine (Phase E12: G20)
 *
 * Searches across:
 * 1) Active session message text (parts[type=text] & content)
 * 2) Plan text (parts[type=plan], planTitle, planMarkdown)
 * 3) Sanitized execution trajectory summaries (tool, argsSummary, result, fileChanges)
 * 4) Attachment reference names & provenance metadata
 * 5) Compact archive original messages (source: 'compact_archive', with archiveId)
 *
 * Pure, deterministic, zero-dependency, bounded query/output.
 */
'use strict';

const { PART_TYPES } = require('./message-schema');

const SEARCH_LIMITS = Object.freeze({
  MAX_QUERY_CHARS: 256,
  MAX_QUERY_TERMS: 12,
  DEFAULT_LIMIT: 100,
  MAX_LIMIT: 200,
  MAX_TEXT_SCAN_CHARS: 32768,
  SNIPPET_RADIUS: 48,
  SNIPPET_MAX_CHARS: 180,
});

const ALL_SOURCE_TYPES = new Set(['text', 'plan', 'trajectory', 'attachment', 'compact_archive']);

function tokenizeQuery(rawQuery) {
  const trimmed = String(rawQuery || '').slice(0, SEARCH_LIMITS.MAX_QUERY_CHARS).trim();
  if (!trimmed) return [];
  const parts = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return [...new Set(parts)].slice(0, SEARCH_LIMITS.MAX_QUERY_TERMS);
}

/**
 * Check if all terms appear in `text` (case-insensitive) and extract
 * a bounded snippet with highlight `matchRanges` relative to the snippet.
 */
function matchAndBuildSnippet(rawText, terms) {
  if (!rawText || typeof rawText !== 'string' || !terms.length) return null;
  const text = rawText.length > SEARCH_LIMITS.MAX_TEXT_SCAN_CHARS
    ? rawText.slice(0, SEARCH_LIMITS.MAX_TEXT_SCAN_CHARS)
    : rawText;
  const lower = text.toLowerCase();

  let firstIdx = -1;
  let totalMatches = 0;

  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx === -1) return null;
    if (firstIdx === -1 || idx < firstIdx) firstIdx = idx;
    totalMatches++;
  }

  const start = Math.max(0, firstIdx - SEARCH_LIMITS.SNIPPET_RADIUS);
  const end = Math.min(text.length, start + SEARCH_LIMITS.SNIPPET_MAX_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const slice = text.slice(start, end).replace(/\s+/g, ' ');
  const snippet = `${prefix}${slice}${suffix}`;
  const snippetLower = snippet.toLowerCase();

  const matchRanges = [];
  for (const term of terms) {
    let pos = 0;
    while (pos < snippetLower.length && matchRanges.length < 24) {
      const found = snippetLower.indexOf(term, pos);
      if (found === -1) break;
      matchRanges.push([found, found + term.length]);
      pos = found + term.length;
    }
  }
  matchRanges.sort((a, b) => a[0] - b[0]);

  return {
    snippet,
    matchRanges,
    score: totalMatches * 10 + (firstIdx < 32 ? 3 : 0),
  };
}

function extractMessageCandidates(msg) {
  const candidates = [];
  if (!msg || typeof msg !== 'object') return candidates;

  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  const textChunks = [];
  const planChunks = [];
  const attChunks = [];

  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === PART_TYPES.TEXT && typeof p.text === 'string' && p.text.trim()) {
      textChunks.push(p.text);
    } else if (p.type === PART_TYPES.PLAN) {
      const combined = [p.title, p.markdown].filter(Boolean).join('\n');
      if (combined.trim()) planChunks.push(combined);
    } else if (p.type === PART_TYPES.ATTACHMENT_REF) {
      const prov = p.provenance && typeof p.provenance === 'object'
        ? [p.provenance.containerName, p.provenance.entryPath, p.provenance.pageRange].filter(Boolean).join(' ')
        : '';
      const line = [p.name, p.mimeType, p.format, prov].filter(Boolean).join(' ');
      if (line.trim()) attChunks.push(line);
    }
  }

  if (!textChunks.length && typeof msg.content === 'string' && msg.content.trim()) {
    textChunks.push(msg.content);
  }
  if (!planChunks.length && (msg.planTitle || msg.planMarkdown)) {
    planChunks.push([msg.planTitle, msg.planMarkdown].filter(Boolean).join('\n'));
  }

  if (textChunks.length) {
    candidates.push({ partType: 'text', text: textChunks.join('\n') });
  }
  if (planChunks.length) {
    candidates.push({ partType: 'plan', text: planChunks.join('\n') });
  }
  if (attChunks.length) {
    candidates.push({ partType: 'attachment', text: attChunks.join(' | ') });
  }

  const trajChunks = [];
  if (msg.tool || msg.toolSummary) {
    trajChunks.push([msg.tool, msg.toolSummary].filter(Boolean).join(': '));
  }
  if (Array.isArray(msg.trajectory)) {
    for (const t of msg.trajectory) {
      if (!t || typeof t !== 'object') continue;
      const line = [t.kind, t.tool, t.path, t.argsSummary, t.result].filter(Boolean).join(' ');
      if (line.trim()) trajChunks.push(line);
    }
  }
  if (Array.isArray(msg.fileChanges)) {
    for (const fc of msg.fileChanges) {
      if (fc && fc.path) trajChunks.push(String(fc.path));
    }
  }
  if (trajChunks.length) {
    candidates.push({ partType: 'trajectory', text: trajChunks.join('\n') });
  }

  return candidates;
}

/**
 * Search across active sessions and optional compact archives.
 *
 * @param {object} opts
 * @param {Array} opts.sessions
 * @param {object} [opts.archivesBySession] - Map/object of sessionId -> Array<archiveRecord>
 * @param {string} opts.query
 * @param {object} [opts.filters] - { sessionId?, projectId?, role?, sourceTypes?, from?, to? }
 * @param {boolean} [opts.includeArchives=true]
 * @param {number} [opts.limit=100]
 */
function searchSessions({
  sessions = [],
  archivesBySession = null,
  query = '',
  filters = {},
  includeArchives = true,
  limit = SEARCH_LIMITS.DEFAULT_LIMIT,
} = {}) {
  const terms = tokenizeQuery(query);
  if (!terms.length) {
    return { total: 0, truncated: false, hits: [] };
  }

  const safeLimit = Math.max(1, Math.min(SEARCH_LIMITS.MAX_LIMIT, Number.isFinite(limit) ? Math.floor(limit) : SEARCH_LIMITS.DEFAULT_LIMIT));
  const f = filters && typeof filters === 'object' ? filters : {};
  const filterSessionId = typeof f.sessionId === 'string' && f.sessionId.trim() ? f.sessionId.trim() : null;
  const filterProjectId = typeof f.projectId === 'string' && f.projectId.trim() ? f.projectId.trim() : null;
  const filterRole = typeof f.role === 'string' && f.role.trim() ? f.role.trim() : null;
  const filterFrom = Number.isFinite(f.from) ? f.from : null;
  const filterTo = Number.isFinite(f.to) ? f.to : null;
  const allowedSources = Array.isArray(f.sourceTypes) && f.sourceTypes.length
    ? new Set(f.sourceTypes.filter((s) => ALL_SOURCE_TYPES.has(s)))
    : ALL_SOURCE_TYPES;

  const sessionMap = new Map();
  const hits = [];

  for (const session of (Array.isArray(sessions) ? sessions : [])) {
    if (!session || typeof session !== 'object') continue;
    const sessionId = String(session.id || '');
    if (!sessionId) continue;
    sessionMap.set(sessionId, session);

    if (filterSessionId && sessionId !== filterSessionId) continue;
    if (filterProjectId && session.projectId !== filterProjectId) continue;

    const sessionTitle = String(session.title || '未命名会话');
    const messages = Array.isArray(session.messages) ? session.messages : [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || '');
      if (filterRole && role !== filterRole) continue;
      const ts = Number.isFinite(msg.createdAt) ? msg.createdAt : (Number.isFinite(session.updatedAt) ? session.updatedAt : 0);
      if (filterFrom !== null && ts < filterFrom) continue;
      if (filterTo !== null && ts > filterTo) continue;

      const candidates = extractMessageCandidates(msg);
      for (const c of candidates) {
        if (!allowedSources.has(c.partType)) continue;
        const matched = matchAndBuildSnippet(c.text, terms);
        if (!matched) continue;
        hits.push({
          sessionId,
          sessionTitle,
          messageId: String(msg.id || `idx_${i}`),
          source: 'active',
          archiveId: null,
          originalMessageId: null,
          partType: c.partType,
          role,
          snippet: matched.snippet,
          matchRanges: matched.matchRanges,
          timestamp: ts,
          score: matched.score + (c.partType === 'text' ? 5 : 2),
        });
      }
    }
  }

  if (includeArchives && allowedSources.has('compact_archive') && archivesBySession && typeof archivesBySession === 'object') {
    const entries = archivesBySession instanceof Map
      ? [...archivesBySession.entries()]
      : Object.entries(archivesBySession);

    for (const [sessionId, archiveList] of entries) {
      if (filterSessionId && sessionId !== filterSessionId) continue;
      const session = sessionMap.get(sessionId);
      if (filterProjectId && (!session || session.projectId !== filterProjectId)) continue;
      const sessionTitle = session ? String(session.title || '未命名会话') : sessionId;

      for (const archive of (Array.isArray(archiveList) ? archiveList : [])) {
        if (!archive || typeof archive !== 'object') continue;
        const archiveId = String(archive.archiveId || '');
        const origMsgs = Array.isArray(archive.originalMessages) ? archive.originalMessages : [];
        for (let i = 0; i < origMsgs.length; i++) {
          const msg = origMsgs[i];
          if (!msg || typeof msg !== 'object') continue;
          const role = String(msg.role || '');
          if (filterRole && role !== filterRole) continue;
          const ts = Number.isFinite(msg.createdAt) ? msg.createdAt : (Number.isFinite(archive.createdAt) ? archive.createdAt : 0);
          if (filterFrom !== null && ts < filterFrom) continue;
          if (filterTo !== null && ts > filterTo) continue;

          const candidates = extractMessageCandidates(msg);
          for (const c of candidates) {
            const matched = matchAndBuildSnippet(c.text, terms);
            if (!matched) continue;
            hits.push({
              sessionId,
              sessionTitle,
              messageId: String(archive.summaryMessageId || archiveId),
              source: 'compact_archive',
              archiveId,
              originalMessageId: String(msg.id || `arch_${i}`),
              partType: c.partType,
              role,
              snippet: matched.snippet,
              matchRanges: matched.matchRanges,
              timestamp: ts,
              score: matched.score,
            });
            break; // One best hit per archived message
          }
        }
      }
    }
  }

  hits.sort((a, b) => (b.score - a.score) || (b.timestamp - a.timestamp));
  const total = hits.length;
  const truncated = total > safeLimit;

  return {
    total,
    truncated,
    hits: hits.slice(0, safeLimit).map(({ score: _score, ...rest }) => rest),
  };
}

module.exports = {
  SEARCH_LIMITS,
  tokenizeQuery,
  searchSessions,
};
