// #903 — criterion 2 (the roles + mutants driver) and the mutant mechanics. Drives the REAL driver (scripts/e2e-cli-surface-roles.mjs) over a scratch tree whose rig
// (scripts/e2e-cli-grammar.mjs) is a tiny stand-in reading the same four guard modules the product has — the real composed rig of #904 is run by `pnpm run test:cli-surface-roles`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MUTANTS, neuter } from './mutants.mjs';
import { cleanVerdict, mutantVerdict } from '../e2e-cli-surface-roles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(HERE, '..', 'e2e-cli-surface-roles.mjs');

const GUARDS = {
  'src/main/cli-self-approval.ts': 'export function refuseSelfApproval(callerWs: string, targetWs: string): string | null {\n  return callerWs === targetWs ? "self-approval refused" : null;\n}\n',
  'src/shared/cli-secret-args.ts': 'export const refuseArgvSecret = (entry: unknown, argv: string[]): string | null => {\n  return argv.includes("--api-key") ? "pass it on stdin: --stdin" : null;\n};\n',
  'src/main/call-journal.ts': 'export const journal: string[] = [];\nexport function appendCallJournal(line: string): void {\n  journal.push(line);\n}\n',
  'src/shared/cli-verb-routes.ts': 'export function renamedVerbMessage(old: string): string {\n  return `unknown command: ${old}\\nrenamed: use orchestra workspace ${old}`;\n}\n',
};
// the stand-in rig: one process, each clause asserted on the guard modules (strip-types), the HOST-ROLE line printed like lib/host-role.mjs's emitRoleLine
const RIG = `
import path from 'node:path';
const TREE = path.resolve(process.env.CLI_GRAMMAR_TREE ?? process.cwd());
const role = process.env.HOST_ROLE ?? 'app';
const { refuseSelfApproval } = await import(TREE + '/src/main/cli-self-approval.ts');
const { refuseArgvSecret } = await import(TREE + '/src/shared/cli-secret-args.ts');
const { journal, appendCallJournal } = await import(TREE + '/src/main/call-journal.ts');
const { renamedVerbMessage } = await import(TREE + '/src/shared/cli-verb-routes.ts');
const clauses = {
  self_approval: () => refuseSelfApproval('a', 'a') !== null && refuseSelfApproval('a', 'b') === null,
  argv_secret: () => refuseArgvSecret({}, ['--api-key', 'sk']) !== null,
  journal: () => { appendCallJournal('x'); return journal.length === 1; },
  old_name_refused: () => /renamed: use orchestra workspace spawn/.test(renamedVerbMessage('spawn')),
};
let red = 0;
for (const [id, f] of Object.entries(clauses)) { const ok = f(); if (!ok) red++; console.log('CLAUSE ' + id + (ok ? ' PASS' : ' FAIL')); }
console.log('HOST-ROLE rig=cli-grammar role=' + role + ' client=' + (role === 'app' ? 'n/a' : 'none') + ' verdict=' + (red ? 'FAIL' : 'PASS'));
process.exit(red ? 1 : 0);
`;
function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-surface-'));
  for (const [f, body] of Object.entries(GUARDS)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), body); }
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'e2e-cli-grammar.mjs'), RIG);
  fs.writeFileSync(path.join(root, 'scripts', '.r2-register.mjs'), '');
  // a stand-in `vite` (the CLI-side mutant builds a bundle from its tree): writes dist-electron/cli.js
  fs.writeFileSync(path.join(root, 'vite.cli.config.ts'), '');
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', '.bin', 'vite'), '#!/bin/sh\nmkdir -p dist-electron && echo // > dist-electron/cli.js\n', { mode: 0o755 });
  return root;
}
const drive = (root, args) => spawnSync('node', ['--experimental-strip-types', '--no-warnings', DRIVER, ...args], { env: { ...process.env, CLI_SURFACE_ROOT: root }, encoding: 'utf8' });
// the rig child needs strip-types too
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --experimental-strip-types --no-warnings`.trim();

test('criterion 2 — the rig is PASS under HOST_ROLE=app and HOST_ROLE=hostd, and each of the 4 mutants turns it red (self-approval, argv secret, journal, old-name message)', () => {
  const root = scratch();
  const r = drive(root, []);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\[clean\] role=app PASS/);
  assert.match(r.stdout, /\[clean\] role=hostd PASS/);
  for (const m of MUTANTS) for (const role of ['app', 'hostd']) assert.match(r.stdout, new RegExp(`\\[mutant ${m.id}\\] role=${role} KILLED`), r.stdout);
  assert.match(r.stdout, /cli-surface-roles: CLEAN/);
  // every mutated file is back byte-exact
  for (const [f, body] of Object.entries(GUARDS)) assert.equal(fs.readFileSync(path.join(root, f), 'utf8'), body);
});

test('criterion 2 — a mutant that no clause notices SURVIVES and the driver exits 1 (the proof is not vacuous)', () => {
  const root = scratch();
  // a rig that never checks the old-name refusal: the mutant must read SURVIVED
  const rig = fs.readFileSync(path.join(root, 'scripts', 'e2e-cli-grammar.mjs'), 'utf8').replace(/  old_name_refused:.*\n/, '');
  fs.writeFileSync(path.join(root, 'scripts', 'e2e-cli-grammar.mjs'), rig);
  const r = drive(root, ['--roles', 'app', '--mutants', 'old-name-message']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /\[mutant old-name-message\] role=app SURVIVED/);
});

test('criterion 2 — a role that cannot start reads VOID (exit 3), never PASS', () => {
  const root = scratch();
  fs.writeFileSync(path.join(root, 'scripts', 'e2e-cli-grammar.mjs'), "console.log('HOST-ROLE rig=cli-surface role=hostd client=none verdict=VOID why=no daemon'); process.exit(3);");
  const r = drive(root, ['--roles', 'hostd', '--mutants', 'none']);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /\[clean\] role=hostd VOID/);
});

test('verdicts — exit 0 without a PASS line is not PASS; a crash or another clause red is not KILLED', () => {
  assert.equal(cleanVerdict({ code: 0, roleLine: null, red: [] }), 'FAIL');
  assert.equal(mutantVerdict(MUTANTS[0], { code: 1, roleLine: null, red: ['journal'] }), 'SURVIVED');
  const fail = { verdict: 'FAIL' };
  assert.equal(mutantVerdict(MUTANTS[0], { code: 1, roleLine: fail, red: ['self_approval'] }), 'KILLED');
  assert.equal(mutantVerdict(MUTANTS[0], { code: 1, roleLine: fail, red: ['journal'] }), 'SURVIVED');
  assert.equal(mutantVerdict(MUTANTS[2], { code: 1, roleLine: fail, red: ['inbox', 'journal'] }), 'KILLED', 'a clause reading the journal delta follows the journal clause');
  assert.equal(mutantVerdict(MUTANTS[0], { code: 1, roleLine: null, red: ['self_approval'] }), 'SURVIVED', 'a rig that crashed before its verdict is no kill');
});

test('neuter — refuses a name that is absent or ambiguous (stale mutant), keeps the rest of the file', () => {
  const src = 'export function a() { return 1; }\nexport function b() { return 2; }\n';
  assert.equal(neuter(src, 'a', 'return 9;'), 'export function a() { return 9; }\nexport function b() { return 2; }\n');
  assert.throws(() => neuter(src, 'zzz', 'return;'), /REFUSED as stale/);
  assert.throws(() => neuter(src + 'export function a() {}\n', 'a', 'return;'), /REFUSED as stale/);
});
