/**
 * D2 (code-search) regression tests for indexer.js:
 *   - scanProject reports `truncated` when the file cap bites, and does NOT
 *     report it when the whole tree fits. The old walk stopped silently at the
 *     cap, so a project larger than max_files was indexed partially with no hint
 *     (measured on a large project: 2,229 indexable files vs a 2,000 default cap).
 *   - getHeadSha resolves the tree's HEAD, or null outside a git repo.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { scanProject, getHeadSha } from '../src/mcp-server/lib/indexer.js';

let tmp;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsidx-'));
  // Three trivial JS files, each with one function so extraction has something.
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(tmp, `f${i}.js`), `export function fn${i}() { return ${i}; }\n`);
  }
});

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('scanProject cap-hit reporting (D2)', () => {
  it('reports truncated when the file cap bites', () => {
    const r = scanProject(tmp, { maxFiles: 2 });
    assert.equal(r.truncated, true, 'cap of 2 over 3 files should truncate');
    assert.equal(r.files.length, 2, 'should stop at exactly max_files');
    assert.equal(r.filesSeen, 2);
    assert.equal(r.maxFiles, 2);
  });

  it('does NOT report truncated when the whole tree fits', () => {
    const r = scanProject(tmp, { maxFiles: 10 });
    assert.equal(r.truncated, false, 'cap of 10 over 3 files should not truncate');
    assert.equal(r.files.length, 3, 'should index every file');
  });

  it('is exact at the boundary: equal count is not a spurious truncation', () => {
    const r = scanProject(tmp, { maxFiles: 3 });
    // The walk never tries to add a 4th file, so the cap guard never fires.
    assert.equal(r.truncated, false, 'exactly max_files should not over-report a cap hit');
    assert.equal(r.files.length, 3);
  });
});

describe('getHeadSha (D2)', () => {
  it('returns null outside a git repo', () => {
    assert.equal(getHeadSha(tmp), null);
  });

  it('resolves a 40-hex HEAD sha inside this repo', () => {
    const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
    const sha = getHeadSha(repoRoot);
    assert.match(sha, /^[0-9a-f]{40}$/, 'wisdom-store is a git repo; HEAD should be a full sha');
  });
});
