// #930 — the ticket's OWN patch before / after a head move: the pure comparison (`comparePatches`) and the LIVE git port's `patchCompare` on real repositories (a clean merge of the target keeps the patch, a resolved conflict / new code changes it).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { comparePatches, patchId, INTERDIFF_MAX } from './fanout-own-patch.ts';
import { createLiveGit } from './fanout-loop-live-git.ts';

const diffOf = (file: string, hunks: Array<{ at: number; minus?: string[]; plus?: string[] }>, idx = 'aaa1111..bbb2222 100644'): string =>
  [`diff --git a/${file} b/${file}`, `index ${idx}`, `--- a/${file}`, `+++ b/${file}`, ...hunks.flatMap((h) => [`@@ -${h.at},${h.minus?.length ?? 0} +${h.at},${h.plus?.length ?? 0} @@ fn()`, ...(h.minus ?? []).map((l) => `-${l}`), ...(h.plus ?? []).map((l) => `+${l}`)])].join('\n') + '\n';

test('the same lines at other line numbers, other blob ids and another function context are the SAME patch', () => {
  const a = diffOf('src/a.ts', [{ at: 10, minus: ['old'], plus: ['new'] }], 'aaa1111..bbb2222 100644');
  const b = diffOf('src/a.ts', [{ at: 42, minus: ['old'], plus: ['new'] }], 'ccc3333..ddd4444 100644').replace('fn()', 'other()');
  assert.equal(patchId(a), patchId(b));
  const c = comparePatches(a, b);
  assert.equal(c.same, true);
  assert.equal(c.interdiff, '');
});

test('a changed line, a new file or a different path is a DIFFERENT patch and the interdiff names exactly what moved', () => {
  const a = diffOf('src/a.ts', [{ at: 10, minus: ['old'], plus: ['new'] }]);
  const edited = diffOf('src/a.ts', [{ at: 10, minus: ['old'], plus: ['newer'] }]);
  const c = comparePatches(a, edited);
  assert.equal(c.same, false);
  assert.match(c.interdiff, /=== src\/a\.ts/);
  assert.match(c.interdiff, /^< \+new$/m, 'the approved patch added `new`, the new one no longer does');
  assert.match(c.interdiff, /^> \+newer$/m);
  assert.doesNotMatch(c.interdiff, /-old/, 'a line both patches share is not part of the interdiff');
  const more = a + diffOf('src/b.ts', [{ at: 1, plus: ['added'] }]);
  const d = comparePatches(a, more);
  assert.equal(d.same, false);
  assert.match(d.interdiff, /=== src\/b\.ts/);
  assert.match(d.interdiff, /^> \+added$/m);
  assert.equal(comparePatches(a, diffOf('src/moved.ts', [{ at: 10, minus: ['old'], plus: ['new'] }])).same, false, 'the same lines in another file are another patch');
});

test('an interdiff is cut at INTERDIFF_MAX and says how much is missing', () => {
  const big = diffOf('src/a.ts', [{ at: 1, plus: Array.from({ length: 4000 }, (_, k) => `line number ${k} of a very long addition`) }]);
  const c = comparePatches(diffOf('src/a.ts', [{ at: 1, plus: ['x'] }]), big);
  assert.ok(c.interdiff.length <= INTERDIFF_MAX + 200, `cut (${c.interdiff.length})`);
  assert.match(c.interdiff, /cut at \d+ characters; \d+ more changed line/);
});

// ── the live port, on real repositories
const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();
const repo = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'own-patch-')); made.push(d); sh(d, 'init', '-q', '-b', 'main'); return d; };
const write = (d: string, f: string, body: string): void => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), body); };
const commit = (d: string, msg: string): string => { sh(d, 'add', '-A'); sh(d, 'commit', '-q', '-m', msg); return sh(d, 'rev-parse', 'HEAD'); };
const portOf = (d: string) => createLiveGit({ fetch: false, git: async (args) => { try { return { code: 0, stdout: execFileSync('git', args, { cwd: d, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }), stderr: '' }; } catch (e) { const x = e as { status?: number; stdout?: string; stderr?: string }; return { code: x.status ?? 1, stdout: x.stdout ?? '', stderr: x.stderr ?? '' }; } } });
const LINES = Array.from({ length: 40 }, (_, k) => `line ${k}`).join('\n') + '\n';

test('live port: a CLEAN merge of the target into the ticket branch keeps its own patch — the interdiff is empty', async () => {
  const d = repo();
  write(d, 'src/shared.ts', LINES); write(d, 'src/other.ts', 'export const o = 1;\n');
  commit(d, 'base');
  sh(d, 'checkout', '-q', '-b', 'ticket');
  write(d, 'src/shared.ts', LINES.replace('line 30', 'line 30 CHANGED BY THE TICKET'));
  const a = commit(d, 'ticket work');
  sh(d, 'checkout', '-q', 'main');
  write(d, 'src/shared.ts', LINES.replace('line 2\n', 'line 2 changed upstream\n')); // far from the ticket's lines: git merges it clean
  write(d, 'src/other.ts', 'export const o = 2;\n');
  commit(d, 'upstream');
  sh(d, 'checkout', '-q', 'ticket');
  sh(d, 'merge', '-q', '--no-ff', '-m', 'sync', 'main');
  const b = sh(d, 'rev-parse', 'HEAD');
  assert.notEqual(a, b);
  const r = await portOf(d).patchCompare!(a, b, 'main');
  assert.ok(r, 'git answered');
  assert.equal(r!.same, true);
  assert.equal(r!.interdiff, '');
});

test('live port: a head that adds code, or a conflict resolved by hand, is a DIFFERENT patch with a non-empty interdiff', async () => {
  const d = repo();
  write(d, 'src/shared.ts', LINES);
  commit(d, 'base');
  sh(d, 'checkout', '-q', '-b', 'ticket');
  write(d, 'src/shared.ts', LINES.replace('line 30', 'line 30 CHANGED BY THE TICKET'));
  const a = commit(d, 'ticket work');
  sh(d, 'checkout', '-q', 'main');
  write(d, 'src/shared.ts', LINES.replace('line 30', 'line 30 CHANGED UPSTREAM TOO'));
  commit(d, 'upstream touches the same line');
  sh(d, 'checkout', '-q', 'ticket');
  try { sh(d, 'merge', '-q', '--no-ff', '-m', 'sync', 'main'); } catch { /* the conflict is the point */ }
  write(d, 'src/shared.ts', LINES.replace('line 30', 'line 30 RESOLVED BY HAND'));
  commit(d, 'sync, conflict resolved');
  const b = sh(d, 'rev-parse', 'HEAD');
  const r = await portOf(d).patchCompare!(a, b, 'main');
  assert.equal(r!.same, false);
  assert.match(r!.interdiff, /=== src\/shared\.ts/);
  assert.match(r!.interdiff, /^< \+line 30 CHANGED BY THE TICKET$/m);
  assert.match(r!.interdiff, /^> \+line 30 RESOLVED BY HAND$/m);
  const more = (() => { write(d, 'src/new.ts', 'export const n = 1;\n'); return commit(d, 'more code'); })();
  const r2 = await portOf(d).patchCompare!(b, more, 'main');
  assert.equal(r2!.same, false);
  assert.match(r2!.interdiff, /=== src\/new\.ts/);
});

test('live port: an unreadable head, or no common ancestor, is UNKNOWN (null) — never « same »', async () => {
  const d = repo();
  write(d, 'a.txt', 'a\n');
  const base = commit(d, 'base');
  assert.equal(await portOf(d).patchCompare!(base, 'f'.repeat(40), 'main'), null);
  sh(d, 'checkout', '-q', '--orphan', 'island');
  write(d, 'b.txt', 'b\n');
  const island = commit(d, 'unrelated history');
  assert.equal(await portOf(d).patchCompare!(base, island, 'main'), null);
});
