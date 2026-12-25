/**
 * Phase E13: Patch Hunk Engine & 3-Way Merge (G23)
 *
 * Pure-JS, zero-dependency unified git patch parser, file/hunk subset patch
 * builder, and line-level 3-way merge engine for granular worktree apply.
 */
'use strict';

const crypto = require('crypto');

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function unquoteGitPath(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return s.replace(/^a\//, '').replace(/^b\//, '');
}

function parseDiffGitHeaderPaths(line) {
  // diff --git a/foo b/foo OR diff --git "a/foo bar" "b/foo bar"
  const rest = line.slice('diff --git '.length).trim();
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === '\\') { j += 2; continue; }
        if (rest[j] === '"') { j += 1; break; }
        j += 1;
      }
      tokens.push(rest.slice(i, j));
      i = j;
    } else {
      let j = i;
      while (j < rest.length && rest[j] !== ' ') j += 1;
      tokens.push(rest.slice(i, j));
      i = j;
    }
  }
  return {
    oldPath: tokens[0] ? unquoteGitPath(tokens[0]) : '',
    newPath: tokens[1] ? unquoteGitPath(tokens[1]) : '',
  };
}

function computeHunkId(filePath, header, lines) {
  const h = crypto.createHash('sha256');
  h.update(String(filePath || ''));
  h.update('\0');
  h.update(String(header || ''));
  h.update('\0');
  h.update(lines.join('\n'));
  return `h_${h.digest('hex').slice(0, 12)}`;
}

/**
 * Parse a full `git diff --binary` patch into structured file & hunk entries.
 */
function parseGitPatch(patchText) {
  const text = String(patchText || '');
  if (!text.trim()) return [];
  const rawLines = text.split('\n');
  // Preserve exact lines (strip trailing empty element from final newline)
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const sections = [];
  let current = null;
  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current);

  return sections.map((secLines) => {
    const headerPaths = parseDiffGitHeaderPaths(secLines[0]);
    let oldPath = headerPaths.oldPath;
    let newPath = headerPaths.newPath;
    let status = 'M';
    let isBinary = false;
    const headerLines = [];
    const hunks = [];

    let i = 0;
    while (i < secLines.length) {
      const line = secLines[i];
      if (line.startsWith('@@ ')) break;
      headerLines.push(line);
      if (line.startsWith('new file mode ')) status = 'A';
      else if (line.startsWith('deleted file mode ')) status = 'D';
      else if (line.startsWith('rename from ')) {
        status = 'R';
        oldPath = unquoteGitPath(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) {
        status = 'R';
        newPath = unquoteGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
        isBinary = true;
      }
      i += 1;
    }

    const filePath = (status === 'D' ? oldPath : newPath) || newPath || oldPath;

    if (!isBinary) {
      while (i < secLines.length) {
        const line = secLines[i];
        const m = HUNK_HEADER_RE.exec(line);
        if (!m) { i += 1; continue; }
        const oldStart = Number(m[1]);
        const oldCount = m[2] != null ? Number(m[2]) : 1;
        const newStart = Number(m[3]);
        const newCount = m[4] != null ? Number(m[4]) : 1;
        const contextHeader = m[5] || '';
        const bodyLines = [];
        let additions = 0;
        let deletions = 0;
        i += 1;
        while (i < secLines.length && !secLines[i].startsWith('@@ ')) {
          const bl = secLines[i];
          if (bl.startsWith('+') && !bl.startsWith('+++')) additions += 1;
          else if (bl.startsWith('-') && !bl.startsWith('---')) deletions += 1;
          bodyLines.push(bl);
          i += 1;
        }
        const hunkId = computeHunkId(filePath, line, bodyLines);
        hunks.push({
          hunkId,
          header: line,
          oldStart,
          oldCount,
          newStart,
          newCount,
          contextHeader: contextHeader.trim(),
          additions,
          deletions,
          lines: bodyLines,
        });
      }
    }

    const additions = hunks.reduce((s, h) => s + h.additions, 0);
    const deletions = hunks.reduce((s, h) => s + h.deletions, 0);

    return {
      path: filePath,
      oldPath,
      newPath,
      status,
      isBinary,
      headerLines,
      hunks,
      additions,
      deletions,
      rawSection: `${secLines.join('\n')}\n`,
    };
  });
}

function formatHunkHeader(oldStart, oldCount, newStart, newCount, contextHeader) {
  const oldPart = oldCount === 1 ? `${oldStart}` : `${oldStart},${oldCount}`;
  const newPart = newCount === 1 ? `${newStart}` : `${newStart},${newCount}`;
  const suffix = contextHeader ? ` ${contextHeader}` : '';
  return `@@ -${oldPart} +${newPart} @@${suffix}`;
}

/**
 * Rebuild a valid unified patch containing only the selected files and/or hunks.
 * Recalculates newStart offsets when a subset of hunks is selected.
 */
function buildSubsetPatch(parsedFiles, selection = {}) {
  const fileSet = new Set(Array.isArray(selection.files) ? selection.files.map((p) => String(p).replace(/\\/g, '/')) : []);
  const hunksMap = selection.hunks && typeof selection.hunks === 'object' ? selection.hunks : {};
  const chunks = [];
  const selectedFiles = [];
  const selectedHunks = {};

  for (const file of parsedFiles) {
    const wantedHunkIds = Array.isArray(hunksMap[file.path]) ? hunksMap[file.path] : null;
    const wholeFile = fileSet.has(file.path) && (!wantedHunkIds || wantedHunkIds.length === 0);

    if (wantedHunkIds && wantedHunkIds.length > 0) {
      if (file.isBinary || file.hunks.length === 0) {
        return {
          ok: false,
          code: 'HUNK_NOT_SUPPORTED',
          error: `文件 ${file.path} 不支持 Hunk 级部分应用（二进制或纯元信息变更），请按整文件应用`,
        };
      }
      const idSet = new Set(wantedHunkIds);
      const picked = file.hunks.filter((h) => idSet.has(h.hunkId));
      if (picked.length === 0) continue;

      if (picked.length === file.hunks.length) {
        chunks.push(file.rawSection);
      } else {
        let delta = 0;
        const rebuiltHunks = [];
        for (const h of picked) {
          const adjNewStart = h.oldStart === 0 ? h.newStart : Math.max(1, h.oldStart + delta);
          rebuiltHunks.push(formatHunkHeader(h.oldStart, h.oldCount, adjNewStart, h.newCount, h.contextHeader));
          rebuiltHunks.push(...h.lines);
          delta += (h.newCount - h.oldCount);
        }
        chunks.push(`${file.headerLines.join('\n')}\n${rebuiltHunks.join('\n')}\n`);
      }
      selectedFiles.push(file.path);
      selectedHunks[file.path] = picked.map((h) => h.hunkId);
    } else if (wholeFile) {
      chunks.push(file.rawSection);
      selectedFiles.push(file.path);
      if (file.hunks.length > 0) {
        selectedHunks[file.path] = file.hunks.map((h) => h.hunkId);
      }
    }
  }

  return {
    ok: true,
    patchText: chunks.join(''),
    selectedFiles,
    selectedHunks,
  };
}

function splitLinesKeepEol(text) {
  const s = String(text || '');
  const eol = s.includes('\r\n') ? '\r\n' : '\n';
  const normalized = s.replace(/\r\n/g, '\n');
  const endsWithNewline = normalized.endsWith('\n');
  const lines = normalized.length === 0
    ? []
    : (endsWithNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n'));
  return { lines, eol, endsWithNewline };
}

function joinLinesKeepEol(lines, eol, endsWithNewline) {
  if (lines.length === 0) return '';
  return lines.join(eol) + (endsWithNewline ? eol : '');
}

/**
 * Apply parsed hunks directly to baseText (in-memory) to derive target ("theirs") text.
 */
function applyHunksToText(baseText, hunks) {
  const { lines: baseLines, eol, endsWithNewline } = splitLinesKeepEol(baseText);
  const out = [];
  let cursor = 0; // 0-based index into baseLines
  let finalEndsWithNewline = endsWithNewline;

  for (const h of hunks) {
    const startIdx = Math.max(0, h.oldStart === 0 ? 0 : h.oldStart - 1);
    if (startIdx < cursor) {
      return { ok: false, code: 'HUNK_APPLY_FAILED', error: 'Hunk 行范围重叠' };
    }
    while (cursor < startIdx && cursor < baseLines.length) {
      out.push(baseLines[cursor]);
      cursor += 1;
    }
    for (const rawLine of h.lines) {
      if (rawLine.startsWith('\\')) {
        if (rawLine.includes('No newline at end of file')) {
          finalEndsWithNewline = false;
        }
        continue;
      }
      const prefix = rawLine[0];
      const content = rawLine.slice(1);
      if (prefix === ' ') {
        if (cursor >= baseLines.length || baseLines[cursor] !== content) {
          return { ok: false, code: 'HUNK_APPLY_FAILED', error: `上下文行不匹配 (line ${cursor + 1})` };
        }
        out.push(baseLines[cursor]);
        cursor += 1;
      } else if (prefix === '-') {
        if (cursor >= baseLines.length || baseLines[cursor] !== content) {
          return { ok: false, code: 'HUNK_APPLY_FAILED', error: `删除行不匹配 (line ${cursor + 1})` };
        }
        cursor += 1;
      } else if (prefix === '+') {
        out.push(content);
      }
    }
  }
  while (cursor < baseLines.length) {
    out.push(baseLines[cursor]);
    cursor += 1;
  }
  return {
    ok: true,
    text: joinLinesKeepEol(out, eol, finalEndsWithNewline || (baseLines.length === 0 && out.length > 0)),
  };
}

/**
 * Compute LCS-based edit operations from `a` to `b`.
 * Returns array of { baseStart, baseEnd, replacement: string[] } in ascending base order.
 */
function diffLinesToEdits(a, b) {
  const n = a.length;
  const m = b.length;
  // Fast path: identical
  if (n === m && a.every((l, i) => l === b[i])) return [];

  // Guard for very large files: trim common prefix/suffix first
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < (n - prefix) && suffix < (m - prefix) && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;

  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  const ma = midA.length;
  const mb = midB.length;

  if (ma * mb > 2500000) {
    return [{ baseStart: prefix, baseEnd: n - suffix, replacement: midB }];
  }

  // Standard DP LCS table on trimmed middle slice
  const dp = new Uint32Array((ma + 1) * (mb + 1));
  const stride = mb + 1;
  for (let i = ma - 1; i >= 0; i -= 1) {
    for (let j = mb - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
      else dp[i * stride + j] = Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)]);
    }
  }

  const edits = [];
  let i = 0;
  let j = 0;
  while (i < ma || j < mb) {
    if (i < ma && j < mb && midA[i] === midB[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const startI = i;
    const startJ = j;
    while (i < ma || j < mb) {
      if (i < ma && j < mb && midA[i] === midB[j]) break;
      if (i < ma && (j >= mb || dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)])) {
        i += 1;
      } else {
        j += 1;
      }
    }
    edits.push({
      baseStart: prefix + startI,
      baseEnd: prefix + i,
      replacement: midB.slice(startJ, j),
    });
  }
  return edits;
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

/**
 * Line-level 3-way merge of baseText, oursText (current workspace), theirsText (worktree change).
 */
function threeWayMergeText(baseText, oursText, theirsText, {
  oursLabel = 'CURRENT (主工作区)',
  theirsLabel = 'WORKTREE (隔离变更)',
} = {}) {
  const baseInfo = splitLinesKeepEol(baseText);
  const oursInfo = splitLinesKeepEol(oursText);
  const theirsInfo = splitLinesKeepEol(theirsText);

  const base = baseInfo.lines;
  const oursEdits = diffLinesToEdits(base, oursInfo.lines);
  const theirsEdits = diffLinesToEdits(base, theirsInfo.lines);

  const out = [];
  const conflicts = [];
  let cursor = 0;
  let oi = 0;
  let ti = 0;

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const oe = oi < oursEdits.length ? oursEdits[oi] : null;
    const te = ti < theirsEdits.length ? theirsEdits[ti] : null;

    if (oe && (!te || oe.baseEnd < te.baseStart || (oe.baseEnd === te.baseStart && oe.baseStart < te.baseStart))) {
      while (cursor < oe.baseStart) { out.push(base[cursor]); cursor += 1; }
      out.push(...oe.replacement);
      cursor = oe.baseEnd;
      oi += 1;
      continue;
    }

    if (te && (!oe || te.baseEnd < oe.baseStart || (te.baseEnd === oe.baseStart && te.baseStart < oe.baseStart))) {
      while (cursor < te.baseStart) { out.push(base[cursor]); cursor += 1; }
      out.push(...te.replacement);
      cursor = te.baseEnd;
      ti += 1;
      continue;
    }

    // Overlapping region: group all chained overlapping edits from both sides
    let regionStart = Math.min(oe.baseStart, te.baseStart);
    let regionEnd = Math.max(oe.baseEnd, te.baseEnd);
    const groupOurs = [];
    const groupTheirs = [];

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (oi < oursEdits.length && oursEdits[oi].baseStart <= regionEnd) {
        const e = oursEdits[oi];
        groupOurs.push(e);
        if (e.baseEnd > regionEnd) { regionEnd = e.baseEnd; expanded = true; }
        oi += 1;
      }
      while (ti < theirsEdits.length && theirsEdits[ti].baseStart <= regionEnd) {
        const e = theirsEdits[ti];
        groupTheirs.push(e);
        if (e.baseEnd > regionEnd) { regionEnd = e.baseEnd; expanded = true; }
        ti += 1;
      }
    }

    while (cursor < regionStart) { out.push(base[cursor]); cursor += 1; }

    // Reconstruct ours and theirs lines over [regionStart, regionEnd)
    const buildSide = (edits) => {
      const side = [];
      let p = regionStart;
      for (const e of edits) {
        while (p < e.baseStart) { side.push(base[p]); p += 1; }
        side.push(...e.replacement);
        p = e.baseEnd;
      }
      while (p < regionEnd) { side.push(base[p]); p += 1; }
      return side;
    };

    const oursLines = buildSide(groupOurs);
    const theirsLines = buildSide(groupTheirs);
    const baseLines = base.slice(regionStart, regionEnd);

    if (arraysEqual(oursLines, theirsLines)) {
      out.push(...oursLines);
    } else {
      const startLine = out.length + 1;
      out.push(`<<<<<<< ${oursLabel}`);
      out.push(...oursLines);
      out.push('=======');
      out.push(...theirsLines);
      out.push(`>>>>>>> ${theirsLabel}`);
      const endLine = out.length;
      conflicts.push({
        index: conflicts.length,
        startLine,
        endLine,
        baseLines,
        oursLines,
        theirsLines,
      });
    }
    cursor = regionEnd;
  }

  while (cursor < base.length) {
    out.push(base[cursor]);
    cursor += 1;
  }

  const eol = oursInfo.eol || baseInfo.eol || '\n';
  const endsWithNewline = oursInfo.endsWithNewline || theirsInfo.endsWithNewline || baseInfo.endsWithNewline;
  return {
    mergedText: joinLinesKeepEol(out, eol, endsWithNewline),
    hasConflicts: conflicts.length > 0,
    conflictCount: conflicts.length,
    conflicts,
  };
}

/**
 * Resolve conflict markers in mergedText using 'ours', 'theirs', or 'manual'.
 */
function resolveConflictText(mergedText, strategy, manualContent = null) {
  if (strategy === 'manual') {
    const text = String(manualContent ?? '');
    const stillHasMarkers = /^<<<<<<< /m.test(text) && /^=======$/m.test(text) && /^>>>>>>> /m.test(text);
    if (stillHasMarkers) {
      return { ok: false, code: 'CONFLICT_UNRESOLVED', error: '手动编辑内容中仍包含未解决的冲突标记' };
    }
    return { ok: true, text };
  }
  if (strategy !== 'ours' && strategy !== 'theirs') {
    return { ok: false, code: 'INVALID_STRATEGY', error: `不支持的冲突解决策略: ${strategy}` };
  }
  const { lines, eol, endsWithNewline } = splitLinesKeepEol(mergedText);
  const out = [];
  let state = 'normal'; // normal | ours | theirs
  for (const line of lines) {
    if (state === 'normal' && line.startsWith('<<<<<<< ')) {
      state = 'ours';
      continue;
    }
    if (state === 'ours' && line === '=======') {
      state = 'theirs';
      continue;
    }
    if (state === 'theirs' && line.startsWith('>>>>>>> ')) {
      state = 'normal';
      continue;
    }
    if (state === 'normal' || state === strategy) {
      out.push(line);
    }
  }
  return { ok: true, text: joinLinesKeepEol(out, eol, endsWithNewline) };
}

module.exports = {
  parseGitPatch,
  buildSubsetPatch,
  applyHunksToText,
  threeWayMergeText,
  resolveConflictText,
};
