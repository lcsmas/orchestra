// #723 — the SNAPSHOT of the base tree: files from `git ls-tree -r --name-only <sha>`, line counts from `git show <sha>:<path>`, pinned to the sha. Mutants: scripts/e2e-fanout-plan.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countLines, headShaOf, snapshotTree } from './fanout-plan-tree.ts';
import { FanoutStateError } from './fanout-state.ts';

function repo(t: { after: (fn: () => void) => void }, files: Record<string, string>): { dir: string; sha: string; git: (...a: string[]) => string } {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'plan-tree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { dir, sha: git('rev-parse', 'HEAD'), git };
}

test('countLines: newline-terminated lines, +1 for a last line with no newline, 0 for an empty file', () => {
  for (const [text, n] of [['', 0], ['a', 1], ['a\n', 1], ['a\nb', 2], ['a\nb\n', 2], ['\n', 1], ['\n\n', 2], ['a\n\nb', 3]] as const) assert.equal(countLines(Buffer.from(text)), n, JSON.stringify(text));
});

test('snapshotTree: every file of the commit (any layout), the directories above them, and the line counts at THAT commit', (t) => {
  const r = repo(t, { 'app/src/main/kotlin/A.kt': 'a\nb\nc', 'Cargo.toml': '', 'docs/with space/x.md': 'x\n' });
  const tree = snapshotTree([{ repo: 'o/r', path: r.dir, sha: r.sha }]);
  assert.equal(tree.has('app/src/main/kotlin/A.kt'), true);
  assert.equal(tree.has('docs/with space/x.md'), true);
  assert.equal(tree.has('app/src/main/kotlin'), false, 'a directory is no file');
  assert.equal(tree.hasDir('app/src/main/kotlin'), true);
  assert.equal(tree.hasDir('app/src/nope'), false);
  assert.equal(tree.hasDir(''), true);
  assert.equal(tree.lineCount('app/src/main/kotlin/A.kt'), 3);
  assert.equal(tree.lineCount('Cargo.toml'), 0);
  assert.equal(tree.lineCount('nope.kt'), null);
});

test('snapshotTree is pinned to the sha: later commits and a dirty working tree change nothing', (t) => {
  const r = repo(t, { 'a.kt': 'a\nb\n' });
  fs.writeFileSync(path.join(r.dir, 'a.kt'), 'a\nb\nc\nd\n'); fs.writeFileSync(path.join(r.dir, 'later.kt'), 'x');
  r.git('add', '-A'); r.git('commit', '-q', '-m', 'later');
  const tree = snapshotTree([{ repo: 'o/r', path: r.dir, sha: r.sha }]);
  assert.equal(tree.has('later.kt'), false);
  assert.equal(tree.lineCount('a.kt'), 2);
  assert.equal(headShaOf(r.dir) !== r.sha, true);
});

test('snapshotTree: two repositories are one tree (a path of either); a base that cannot be read is an ERROR, never an empty tree', (t) => {
  const a = repo(t, { 'one/a.kt': 'x\n' }), b = repo(t, { 'two/b.kt': 'y\ny\n' });
  const tree = snapshotTree([{ repo: 'o/a', path: a.dir, sha: a.sha }, { repo: 'o/b', path: b.dir, sha: b.sha }]);
  assert.deepEqual([tree.has('one/a.kt'), tree.has('two/b.kt'), tree.lineCount('two/b.kt')], [true, true, 2]);
  assert.throws(() => snapshotTree([{ repo: 'o/a', path: a.dir, sha: '0'.repeat(40) }]), (e) => e instanceof FanoutStateError && /could not read the base tree of o\/a at 000000000000/.test(e.message));
  assert.throws(() => snapshotTree([{ repo: 'o/x', path: path.join(a.dir, 'nope'), sha: a.sha }]), FanoutStateError);
});

test('headShaOf: the commit a checkout is at; null for a directory that is no git checkout', (t) => {
  const r = repo(t, { 'a.kt': '' });
  assert.equal(headShaOf(r.dir), r.sha);
  assert.equal(headShaOf(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'not-git-'))), null);
});
