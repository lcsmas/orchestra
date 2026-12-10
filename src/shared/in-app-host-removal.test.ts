// #462 (B7) — criteria tests 1 and 3 + the enumeration of the app entry's boot calls (a new start*/register* cannot stay in the window path unclassified).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootCallsIn, classifyBootCall, hostCallsIn, removeHostCalls, twoWavesRecorded } from './in-app-host-removal.ts';

const REPO = path.resolve(import.meta.dirname, '../..');
const GATE = path.join(REPO, 'scripts/check-no-app-host-start.mjs');
const REMOVE = path.join(REPO, 'scripts/b7-remove-in-app-host.mjs');
const ENTRY = fs.readFileSync(path.join(REPO, 'src/main/index.ts'), 'utf8');
const WAVE = (n: number) => `Daemon wave: run ${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)} · wall 1h20 · réveils 14 · bus-status before/after attached`;
const mkTmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** A repo copy holding the REAL app entry, + a fake `gh` on PATH that prints a #461 ledger. */
function scratch(ledger: string) {
  const dir = mkTmp('b7-');
  fs.mkdirSync(path.join(dir, 'src/main'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'src/main/index.ts'), path.join(dir, 'src/main/index.ts'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'ledger.txt'), ledger);
  fs.writeFileSync(path.join(dir, 'bin/gh'), `#!/bin/sh\n[ "$1 $2 $3" = "issue view 461" ] || { echo "unexpected gh $*" >&2; exit 2; }\ncat "${dir}/ledger.txt"\n`, { mode: 0o755 });
  return { dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } };
}
const run = (script: string, args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 120000 });

test('criterion 1: the removal launches only when the #461 ledger records two daemon waves (read through gh, as the product does)', () => {
  const one = scratch(`## Ledger\n${WAVE(1)}\n${WAVE(1)}\nsome comment`);
  const before = fs.readFileSync(path.join(one.dir, 'src/main/index.ts'), 'utf8');
  const refused = run(REMOVE, ['--apply', '--root', one.dir], one.env);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /1 daemon wave\(s\) recorded/);
  assert.equal(fs.readFileSync(path.join(one.dir, 'src/main/index.ts'), 'utf8'), before, 'a refused removal leaves the entry byte-identical');

  const two = scratch(`${WAVE(1)}\n\n${WAVE(2)}\n`);
  assert.equal(run(REMOVE, ['--check-waves'], two.env).status, 0);
  const applied = run(REMOVE, ['--apply', '--root', two.dir], two.env);
  assert.equal(applied.status, 0, applied.stderr);
  assert.notEqual(fs.readFileSync(path.join(two.dir, 'src/main/index.ts'), 'utf8'), before);
  assert.deepEqual(twoWavesRecorded(`${WAVE(1)}\n${WAVE(2)}`).runs.length, 2);
});

test('criterion 3: the grep gate is DIRTY on the app entry that hosts, CLEAN after the removal; the removed entry still typechecks', () => {
  const { dir, env } = scratch(`${WAVE(1)}\n${WAVE(2)}\n`);
  const dirty = run(GATE, ['--root', dir], env);
  assert.equal(dirty.status, 1, 'the gate must be able to FAIL on a host that starts in the app');
  assert.match(dirty.stdout, /startBusWake/);
  assert.match(dirty.stdout, /startHooksServer/);
  const applied = run(REMOVE, ['--apply', '--root', dir], env);
  assert.equal(applied.status, 0, applied.stderr);
  const clean = run(GATE, ['--root', dir], env);
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /CLEAN/);
  const after = fs.readFileSync(path.join(dir, 'src/main/index.ts'), 'utf8');
  assert.equal(hostCallsIn(after).length, 0);
  assert.match(after, /const hostBoot = await bootAppAsClient\(createAppClientPorts\(\)\);\s*await createMainWindow\(\);\s*if \(hostBoot\.kind === 'prompt'\) \{ log\.warn\(hostBoot\.line\); platform\.notify/, 'the client boot replaces the host in front of the window and the one-line prompt is shown');
  for (const keep of ['initPlatform', 'initBrowserPanels', 'initBrowserProfiles', 'initVoice', 'registerBlocNavigationIpc']) assert.ok(after.includes(`${keep}(`), `${keep} stays in the app`);
  // the whole app, with only the entry rewritten, still typechecks
  const full = mkTmp('b7-tsc-');
  fs.cpSync(path.join(REPO, 'src'), path.join(full, 'src'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tsconfig.json'), path.join(full, 'tsconfig.json'));
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(full, 'package.json'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(full, 'node_modules'));
  assert.equal(run(REMOVE, ['--apply', '--root', full, '--ledger', path.join(dir, 'ledger.txt')], env).status, 0);
  const tsc = spawnSync(path.join(REPO, 'node_modules/.bin/tsc'), ['--noEmit', '-p', full], { encoding: 'utf8', timeout: 300000 });
  assert.equal(tsc.status, 0, tsc.stdout.slice(0, 2000));
});

test('enumeration: every start/register/init/push call of the app entry is classified host or client', () => {
  const calls = bootCallsIn(ENTRY);
  assert.ok(calls.length > 40, 'the scan sees the entry');
  assert.deepEqual(calls.filter((c) => c.cls === 'unknown').map((c) => `${c.name}:${c.line}`), []);
  assert.equal(classifyBootCall('startSomethingNew'), 'host', 'a new start* is host by default');
});

test('the codemod takes a guarded, chained, multi-line host call whole and keeps the code around it', () => {
  const src = `import { startA, startB, keepMe } from './x';\nfunction go() {\n  initPlatform(1);\n  if (ok) await startA().catch((e) => log(e));\n  try { startB({\n    a: 1,\n  }); } catch (e) { log(e); }\n  keepMe();\n}\n`;
  const r = removeHostCalls(src);
  assert.deepEqual(r.removed.map((x) => x.name), ['startA', 'startB']);
  assert.match(r.source, /import \{ keepMe \} from '.\/x';/);
  assert.match(r.source, /initPlatform\(1\);/);
  assert.match(r.source, /keepMe\(\);/);
  assert.equal(hostCallsIn(r.source).length, 0);
});

test('masking: a regex literal, a comment and a string never hide or fake a host call', () => {
  const src = "s.replace(/'/g, 'x');\nstartBusWake();\nconst q = 'it';\n// startFake();\nconst t = `startFake() ${1}`;\nconst r = /\\/\\//.test(u);\nstartHooksServer();\n";
  assert.deepEqual(hostCallsIn(src).map((c) => c.name), ['startBusWake', 'startHooksServer']);
  const kept = removeHostCalls('// the hook server\n// must be ready first\nawait startHooksServer();\nkeep();\n').source;
  assert.match(kept, /\/\/ must be ready first/);
});

test('twoWavesRecorded: one wave, a repeated run id and prose do not count', () => {
  assert.equal(twoWavesRecorded(WAVE(1)).ok, false);
  assert.equal(twoWavesRecorded(`${WAVE(1)}\n${WAVE(1)}`).ok, false);
  assert.equal(twoWavesRecorded('we ran two daemon waves, trust me').ok, false);
  assert.equal(twoWavesRecorded(`${WAVE(1)}\n${WAVE(3)}`).ok, true);
});
