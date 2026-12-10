#!/usr/bin/env node
// #462 (B7) — the removal of the in-app host, as a script that is NEVER run by the ticket's author: it is human/time gated (two waves after #461).
//   node scripts/b7-remove-in-app-host.mjs --check-waves [--ledger <file>]   → exit 0 only when the #461 ledger records two daemon waves
//   node scripts/b7-remove-in-app-host.mjs --apply [--root <repo>] [--ledger <file>]
//     → refuses unless the waves are recorded; takes every host start/register call out of src/main/index.ts, puts the client boot in front of the
//       window, and prints what is LEFT for hand work (items owned by other B tickets that this script cannot name).
// The ledger is read with `gh issue view 461 --comments` unless `--ledger <file>` is given.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeHostCalls, insertClientBoot, twoWavesRecorded } from '../src/shared/in-app-host-removal.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = process.argv.slice(2);
const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : null; };

function ledgerText() {
  const f = opt('--ledger');
  if (f) return fs.readFileSync(f, 'utf8');
  return execFileSync('gh', ['issue', 'view', '461', '--repo', 'lcsmas/orchestra', '--comments'], { encoding: 'utf8', timeout: 60000 });
}

const verdict = twoWavesRecorded(ledgerText());
if (a.includes('--check-waves') || !a.includes('--apply')) {
  console.log(`${verdict.ok ? 'OK' : 'NOT YET'}: ${verdict.reason}`);
  process.exit(verdict.ok ? 0 : 1);
}
if (!verdict.ok) { console.error(`refused: ${verdict.reason}`); process.exit(1); }

const root = path.resolve(opt('--root') ?? REPO);
const entry = path.join(root, 'src/main/index.ts');
const before = fs.readFileSync(entry, 'utf8');
const r = removeHostCalls(before);
fs.writeFileSync(entry, insertClientBoot(r.source));
console.log(`removed ${r.removed.length} host call(s) from src/main/index.ts:`);
for (const c of r.removed) console.log(`  ${c.name} (was line ${c.line})${c.binding ? ` — LEFT BY HAND: \`${c.binding}\` is now a placeholder, its readers are dead code` : ''}`);

// What this script does not name: the removal-list items that live in code another B ticket adds.
const LEFT = [['fleetHost', 'the Settings value + its reads (#456/#461)'], ['hasAttachedUi', 'the platform gate (#458)'], ['second ipcMain registration', 'the in-app copies of the registrars (#457)'], ['ADR 0013 rollback', 'the rollback note in docs/adr + docs/codebase-map/hostd.md']];
const walk = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p); } return out; };
const files = walk(path.join(root, 'src'));
for (const [needle, what] of LEFT.slice(0, 2)) {
  const hits = files.filter((f) => fs.readFileSync(f, 'utf8').includes(needle)).map((f) => path.relative(root, f));
  console.log(`LEFT BY HAND — ${what}: ${hits.length ? hits.join(', ') : 'no occurrence in src'}`);
}
for (const [, what] of LEFT.slice(2)) console.log(`LEFT BY HAND — ${what}`);
