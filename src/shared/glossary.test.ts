// ADR 0020 — scripts/check-glossary.mjs: the page is generated, anchors resolve, no new identifier uses a banned word, the debt only shrinks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — plain .mjs script
import { bannedIn, render } from '../../scripts/check-glossary.mjs';
import { GLOSSARY, type GlossaryTerm } from './glossary.ts';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/check-glossary.mjs');
const TERMS: GlossaryTerm[] = [{ section: 'Bus', name: 'Wake', french: 'Réveil', definition: 'A turn.', code: 'src/a.ts#wake', banned: ['reveil'], offScreen: ['sonnerie'] }];

function run(t: { after: (fn: () => void) => void }, o: { source?: string; debt?: string[]; md?: string; file?: string } = {}, ...args: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (f: string, c: string): void => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
  put('src/shared/glossary.ts', `export const GLOSSARY = ${JSON.stringify(TERMS)};\n`);
  put(o.file ?? 'src/a.ts', o.source ?? 'export function wake() {}\n');
  put('scripts/glossary-debt.json', JSON.stringify(o.debt ?? []));
  put('GLOSSARY.md', o.md ?? render(TERMS));
  const r = spawnSync(process.execPath, [script, '--root', dir, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, read: (f: string) => fs.readFileSync(path.join(dir, f), 'utf8') };
}

test('a tree that agrees with its glossary passes', (t) => {
  const r = run(t);
  assert.equal(r.status, 0, r.out);
});

test('a stale page, a dead anchor and a new banned identifier each fail', (t) => {
  assert.match(run(t, { md: 'old\n' }).out, /GLOSSARY\.md: not what/);
  assert.match(run(t, { source: 'export function other() {}\n' }).out, /« Wake » points at src\/a\.ts#wake/);
  const named = run(t, { source: 'export function wake() {}\nconst sweepReveilNow = 1;\n' });
  assert.equal(named.status, 1);
  assert.match(named.out, /src\/a\.ts:2: `sweepReveilNow` uses « reveil » — the glossary's word is « Wake »/);
});

test('a text with a wrong French word fails and names the word the app shows; a comment and a longer word pass', (t) => {
  const r = run(t, { source: "export function wake() {}\nconst a = 'La sonnerie part';\n" });
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/a\.ts:2: a text says « sonnerie » — the app says « Réveil »/);
  assert.equal(run(t, { source: "export function wake() {} // la sonnerie\nconst a = 'sonneries';\n" }).status, 0);
});

test('a listed old name passes; once it is gone the list must shrink, and --write shrinks it without ever adding', (t) => {
  const both = 'export function wake() {}\nconst reveilOne = 1;\n';
  assert.equal(run(t, { source: both, debt: ['reveilOne'] }).status, 0);
  assert.match(run(t, { debt: ['reveilOne'] }).out, /1 name\(s\) no longer in src/);
  const paid = run(t, { debt: ['reveilOne'] }, '--write');
  assert.equal(paid.status, 0, paid.out);
  assert.deepEqual(JSON.parse(paid.read('scripts/glossary-debt.json')), []);
  const added = run(t, { source: both }, '--write');
  assert.equal(added.status, 1);
  assert.deepEqual(JSON.parse(added.read('scripts/glossary-debt.json')), []);
});

test('banned words match whole words only', () => {
  assert.ok(bannedIn('MemberLot', GLOSSARY));
  assert.ok(bannedIn('my-fil-lie.ts', GLOSSARY));
  for (const ok of ['slot', 'BranchSlotOptions', 'BrowserProfile', 'profileOf', 'fileText']) assert.equal(bannedIn(ok, GLOSSARY), null, ok);
});
