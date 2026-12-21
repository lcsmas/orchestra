import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bus from './bus.ts';
import { loadDatabaseCtor } from './bus-binding.ts';
// @ts-expect-error — plain .mjs gate script
import { verdict, selfTest } from '../../scripts/check-bus-single-migrator.mjs';

// ISSUE #459 criteria 1–3 + 5 — only the lock holder migrates the bus. Criteria 1/2 drive the BUILT CLI (`orchestra send`,
// the entry point that opens the bus) against a real bus file and compare `PRAGMA user_version` + a hash of `sqlite_master`
// before and after. Criterion 3 runs the grep gate on the real tree. Criterion 5: each claim has its must-FAIL arm.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO, 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

interface Cli {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(home: string, cli: string = CLI): Cli {
  const env: Record<string, string> = { ...process.env, ORCHESTRA_HOME: home, HOME: home, ORCHESTRA_WS_ID: 'tester-459', ORCHESTRA_RUN_ID: 'run-459' };
  try {
    const stdout = execFileSync(process.execPath, [cli, 'bus', 'send', '--type', 'status', 'body-459'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

/** The two reads of the criterion: `user_version` and a hash of `sqlite_master`. Readonly handle — reading must not touch. */
function snapshot(file: string): { userVersion: number; masterHash: string } {
  const db = new (loadDatabaseCtor())(file, { readonly: true });
  try {
    const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
    return { userVersion: Number(db.pragma('user_version', { simple: true })), masterHash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
  } finally {
    db.close();
  }
}

function home(t: { after: (fn: () => void) => void }): string {
  const h = mkdtempSync(path.join(os.tmpdir(), 'orch-459-'));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}

/** A bus at `version` exactly: migrations 1..version applied by hand, the way an older build left it. */
function olderBus(file: string, version: number): void {
  const db = new (loadDatabaseCtor())(file);
  try {
    db.pragma('journal_mode = WAL');
    for (let v = 1; v <= version; v++) db.exec(`${bus.MIGRATIONS[v]}; PRAGMA user_version = ${v}`);
  } finally {
    db.close();
  }
}

test('1. CLI against a NEWER schema refuses and changes nothing (user_version + sqlite_master hash identical)', needsBuild, (t) => {
  const h = home(t);
  const file = path.join(h, 'bus.sqlite');
  const db = bus.openBus(file);
  db.pragma(`user_version = ${bus.SCHEMA_VERSION + 1}`);
  db.close();
  const before = snapshot(file);
  assert.equal(before.userVersion, bus.SCHEMA_VERSION + 1);
  const r = runCli(h);
  assert.notEqual(r.code, 0, `the CLI must refuse: ${r.stdout}`);
  assert.match(r.stderr, /is newer than this build supports/, r.stderr);
  assert.deepEqual(snapshot(file), before);
});

test('2. CLI against an OLDER schema does not migrate it (same two reads) and says to start Orchestra', needsBuild, (t) => {
  const h = home(t);
  const file = path.join(h, 'bus.sqlite');
  olderBus(file, bus.SCHEMA_VERSION - 3);
  const before = snapshot(file);
  assert.equal(before.userVersion, bus.SCHEMA_VERSION - 3);
  const r = runCli(h);
  assert.notEqual(r.code, 0, `the CLI must refuse: ${r.stdout}`);
  assert.match(r.stderr, /start Orchestra/, r.stderr);
  assert.match(r.stderr, new RegExp(`v${bus.SCHEMA_VERSION - 3} is older than this build's v${bus.SCHEMA_VERSION}`), r.stderr);
  assert.deepEqual(snapshot(file), before);
});

test('2b. CLI against NO bus file refuses without creating one', needsBuild, (t) => {
  const h = home(t);
  const r = runCli(h);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /start Orchestra/, r.stderr);
  assert.equal(existsSync(path.join(h, 'bus.sqlite')), false, 'the CLI created a bus file');
});

test('2c. the CLI still works against a current-schema bus (the refusal is not blanket)', needsBuild, (t) => {
  const h = home(t);
  bus.openBus(path.join(h, 'bus.sqlite')).close();
  const r = runCli(h);
  assert.doesNotMatch(r.stderr, /start Orchestra|newer than this build/, r.stderr);
  // positive proof the bus really opened: the send reached the runs-row gate (unknown run refused by the verb, not by the open)
  assert.match(r.stderr, /has no row in the bus 'runs' table/, r.stderr);
});

test('3. grep gate: the non-test callers of openBus/migrate/initBus are only the lock holder boot', () => {
  const v = verdict(REPO);
  assert.equal(v.clean, true, v.problems.join('; '));
  assert.deepEqual([...new Set(v.hits.map((h: { file: string }) => h.file))].sort(), ['src/main/bus.ts', 'src/main/host-services.ts']);
  const s = selfTest(REPO);
  assert.equal(s.ok, true, s.why);
});

// ── 5. must-FAIL arms ───────────────────────────────────────────────────────
test('5a. must-FAIL: the snapshot DOES change when the bus is migrated (a migrating CLI would fail tests 1/2)', (t) => {
  const h = home(t);
  const file = path.join(h, 'bus.sqlite');
  olderBus(file, bus.SCHEMA_VERSION - 3);
  const before = snapshot(file);
  bus.openBus(file).close(); // what the CLI did before #459
  const after = snapshot(file);
  assert.notEqual(after.userVersion, before.userVersion);
  assert.notEqual(after.masterHash, before.masterHash);
});

/** Scenario 1 / 2 as booleans against ANY cli bundle: true = the criterion holds. */
function holdsNewer(cli: string, h: string): boolean {
  const file = path.join(h, 'bus.sqlite');
  const db = bus.openBus(file);
  db.pragma(`user_version = ${bus.SCHEMA_VERSION + 1}`);
  db.close();
  const before = snapshot(file);
  const r = runCli(h, cli);
  const after = snapshot(file);
  return r.code !== 0 && /newer than this build supports/.test(r.stderr) && before.userVersion === after.userVersion && before.masterHash === after.masterHash;
}
function holdsOlder(cli: string, h: string): boolean {
  const file = path.join(h, 'bus.sqlite');
  olderBus(file, bus.SCHEMA_VERSION - 3);
  const before = snapshot(file);
  const r = runCli(h, cli);
  const after = snapshot(file);
  return r.code !== 0 && /start Orchestra/.test(r.stderr) && before.userVersion === after.userVersion && before.masterHash === after.masterHash;
}

/** Build the CLI from a mutated COPY of src/ (the real tree is never touched) and return the bundle path. */
function buildMutant(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orch-459-mut-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(REPO, 'src'), path.join(root, 'src'), { recursive: true });
  for (const f of ['vite.cli.config.ts', 'package.json', 'tsconfig.json']) if (existsSync(path.join(REPO, f))) cpSync(path.join(REPO, f), path.join(root, f));
  symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
  return root;
}
function mutate(root: string, rel: string, from: string, to: string): void {
  const f = path.join(root, rel);
  const src = readFileSync(f, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing in ${rel}: ${from}`);
  writeFileSync(f, src.replace(from, to));
}
function build(root: string): string {
  execFileSync(path.join(REPO, 'node_modules', '.bin', 'vite'), ['build', '--config', 'vite.cli.config.ts'], { cwd: root, stdio: 'pipe', timeout: 120_000 });
  return path.join(root, 'dist-electron', 'cli.js');
}

test('5d. must-FAIL: the CLI wired back to the MIGRATING open (openBus) turns criterion 2 RED, the real build holds it', needsBuild, (t) => {
  assert.equal(holdsOlder(CLI, home(t)), true, 'control: the real build must satisfy criterion 2');
  const root = buildMutant(t);
  mutate(root, 'src/cli/index.ts', 'bus.openBusNoMigrate(file, { busyTimeoutMs })', 'bus.openBus(file, { busyTimeoutMs })');
  assert.equal(holdsOlder(build(root), home(t)), false, 'a CLI that migrates must be caught by criterion 2');
});

test('5e. must-FAIL: openBusNoMigrate without its newer-schema refusal turns criterion 1 RED', needsBuild, (t) => {
  assert.equal(holdsNewer(CLI, home(t)), true, 'control: the real build must satisfy criterion 1');
  const root = buildMutant(t);
  mutate(root, 'src/main/bus.ts', '  if (current > SCHEMA_VERSION) throw new Error(newerSchemaMessage(current));\n  if (current < SCHEMA_VERSION) {', '  if (current < SCHEMA_VERSION) {');
  mutate(root, 'src/main/bus.ts', '  if (now !== SCHEMA_VERSION) {', '  if (now < SCHEMA_VERSION) {');
  assert.equal(holdsNewer(build(root), home(t)), false, 'a CLI that opens a newer schema must be caught by criterion 1');
});

test('5b. must-FAIL: openBusNoMigrate in-process refuses older/newer and leaves the file byte-identical in the two reads', (t) => {
  const h = home(t);
  const file = path.join(h, 'bus.sqlite');
  olderBus(file, bus.SCHEMA_VERSION - 1);
  const before = snapshot(file);
  assert.throws(() => bus.openBusNoMigrate(file), /start Orchestra/);
  assert.deepEqual(snapshot(file), before);
});

test('5c. must-FAIL: the grep gate goes DIRTY on an injected CLI-side openBus / migrate / initBus caller', () => {
  const s = selfTest(REPO); // injects each probe into a throwaway copy of src/ and requires DIRTY
  assert.equal(s.ok, true, s.why);
  assert.match(s.why, /injected openBus \/ migrate \/ initBus caller → DIRTY/);
});
