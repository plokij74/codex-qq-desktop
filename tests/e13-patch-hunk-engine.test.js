'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseGitPatch,
  buildSubsetPatch,
  applyHunksToText,
  threeWayMergeText,
  resolveConflictText,
} = require('../src/ai/patch-hunk-engine');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

describe('Phase E13 T3: patch-hunk-engine (parse, subset patch, 3-way merge)', () => {
  it('parses multi-hunk git diff, builds single-hunk subset patch, and applies cleanly via git apply', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-hunk-'));
    try {
      git(dir, ['init']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['config', 'user.name', 'Test']);
      const baseLines = [];
      for (let i = 1; i <= 30; i += 1) baseLines.push(`line ${i}`);
      fs.writeFileSync(path.join(dir, 'sample.txt'), `${baseLines.join('\n')}\n`, 'utf8');
      git(dir, ['add', 'sample.txt']);
      git(dir, ['commit', '-m', 'init']);

      // Edit two distant hunks
      const modLines = baseLines.slice();
      modLines[2] = 'line 3 UPDATED';
      modLines.splice(3, 0, 'line 3.5 ADDED');
      modLines[26] = 'line 26 UPDATED';
      fs.writeFileSync(path.join(dir, 'sample.txt'), `${modLines.join('\n')}\n`, 'utf8');

      const patchText = git(dir, ['diff', '--binary']);
      const parsed = parseGitPatch(patchText);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].path, 'sample.txt');
      assert.equal(parsed[0].hunks.length, 2);

      // Revert working tree to HEAD and apply ONLY the second hunk
      git(dir, ['checkout', '--', 'sample.txt']);
      const secondHunkId = parsed[0].hunks[1].hunkId;
      const subset = buildSubsetPatch(parsed, { hunks: { 'sample.txt': [secondHunkId] } });
      assert.equal(subset.ok, true);
      assert.deepEqual(subset.selectedFiles, ['sample.txt']);
      assert.deepEqual(subset.selectedHunks['sample.txt'], [secondHunkId]);

      const patchFile = path.join(dir, 'subset.patch');
      fs.writeFileSync(patchFile, subset.patchText, 'utf8');
      git(dir, ['apply', '--check', patchFile]);
      git(dir, ['apply', patchFile]);

      const after = fs.readFileSync(path.join(dir, 'sample.txt'), 'utf8');
      assert.equal(after.includes('line 3 UPDATED'), false);
      assert.equal(after.includes('line 3.5 ADDED'), false);
      assert.equal(after.includes('line 26 UPDATED'), true);

      // In-memory applyHunksToText produces identical result for hunk 1
      const baseText = `${baseLines.join('\n')}\n`;
      const mem = applyHunksToText(baseText, [parsed[0].hunks[0]]);
      assert.equal(mem.ok, true);
      assert.equal(mem.text.includes('line 3 UPDATED'), true);
      assert.equal(mem.text.includes('line 26 UPDATED'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects hunk-level selection for binary files with HUNK_NOT_SUPPORTED', () => {
    const fakeBinaryPatch = [
      'diff --git a/img.png b/img.png',
      'index 1111111..2222222 100644',
      'GIT binary patch',
      'literal 4',
      'LcmZQzU|<0R00031',
      '',
    ].join('\n');
    const parsed = parseGitPatch(fakeBinaryPatch);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].isBinary, true);
    const bad = buildSubsetPatch(parsed, { hunks: { 'img.png': ['h_fake'] } });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'HUNK_NOT_SUPPORTED');
    const whole = buildSubsetPatch(parsed, { files: ['img.png'] });
    assert.equal(whole.ok, true);
    assert.deepEqual(whole.selectedFiles, ['img.png']);
  });

  it('performs clean 3-way merge for non-overlapping edits and marks/resolves overlapping conflicts', () => {
    const base = 'a\nb\nc\nd\ne\n';
    const ours = 'A-ours\nb\nc\nd\ne\n';
    const theirs = 'a\nb\nc\nd\nE-theirs\n';

    const clean = threeWayMergeText(base, ours, theirs);
    assert.equal(clean.hasConflicts, false);
    assert.equal(clean.mergedText, 'A-ours\nb\nc\nd\nE-theirs\n');

    // Overlapping conflict on line c
    const oursConflict = 'a\nb\nC-ours\nd\ne\n';
    const theirsConflict = 'a\nb\nC-theirs\nd\ne\n';
    const merged = threeWayMergeText(base, oursConflict, theirsConflict);
    assert.equal(merged.hasConflicts, true);
    assert.equal(merged.conflictCount, 1);
    assert.ok(merged.mergedText.includes('<<<<<<< '));
    assert.ok(merged.mergedText.includes('======='));
    assert.ok(merged.mergedText.includes('>>>>>>> '));

    const keepOurs = resolveConflictText(merged.mergedText, 'ours');
    assert.equal(keepOurs.ok, true);
    assert.equal(keepOurs.text, oursConflict);

    const keepTheirs = resolveConflictText(merged.mergedText, 'theirs');
    assert.equal(keepTheirs.ok, true);
    assert.equal(keepTheirs.text, theirsConflict);

    const badManual = resolveConflictText(merged.mergedText, 'manual', merged.mergedText);
    assert.equal(badManual.ok, false);
    assert.equal(badManual.code, 'CONFLICT_UNRESOLVED');

    const goodManual = resolveConflictText(merged.mergedText, 'manual', 'a\nb\nC-both\nd\ne\n');
    assert.equal(goodManual.ok, true);
    assert.equal(goodManual.text, 'a\nb\nC-both\nd\ne\n');
  });
});
