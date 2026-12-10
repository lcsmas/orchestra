// #461 — one test per acceptance criterion. Each drives scripts/host-switch-evidence.mjs (the recorder + judge the switch runs on)
// through its CLI, the way the operator does; criterion 3 reads REAL keeper-shaped processes from /proc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPOSED_RIGS } from './host-switch-evidence.ts';
import { normalizeFleetHost, FLEET_HOSTS } from './fleet-host.ts';
import { DEFAULT_FLEET_HOST } from './fleet-host-default.ts';
import { readFleetHostFromFile } from './fleet-host-file.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/host-switch-evidence.mjs');

function sandbox(): { dir: string; evidence: string; run: (...a: string[]) => { code: number; out: string } } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hse-'));
  const evidence = path.join(dir, 'evidence.jsonl');
  const run = (...a: string[]) => {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', SCRIPT, ...a], { env: { ...process.env, EVIDENCE: evidence, ORCHESTRA_HOME: dir }, encoding: 'utf8' });
    return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  return { dir, evidence, run };
}

test('1. the 4 composed rigs pass with the daemon as host: GO only with a green result line for BOTH roles of each rig', () => {
  const s = sandbox();
  assert.equal(s.run('judge').code, 2, 'no record at all is PENDING, never a go');
  for (const rig of COMPOSED_RIGS) for (const role of ['app', 'hostd']) {
    if (rig === 'test:vague' && role === 'hostd') continue; // one missing line
    assert.equal(s.run('rig', rig, role, 'ok', `${rig} ${role}: PASS`).code, 0);
  }
  const missing = s.run('judge');
  assert.equal(missing.code, 2);
  assert.match(missing.out, /test:vague has no result line for role hostd/);
  s.run('rig', 'test:vague', 'hostd', 'red', 'vague: DIRTY (1)');
  const red = s.run('judge');
  assert.equal(red.code, 1, 'a red daemon-role line is NO-GO');
  assert.match(red.out, /test:vague under role hostd is RED/);
  s.run('rig', 'test:vague', 'hostd', 'ok', 'vague: CLEAN'); // a re-run supersedes the red
  const rigsOnly = s.run('judge');
  assert.match(rigsOnly.out, /rigs GO/);
  assert.match(rigsOnly.out, /wave PENDING/, 'rigs alone never make a GO: the wave and the rollback are still owed');
});

test('2. one real small wave: GO only when run id, wall time, réveils and bus-status before AND after are on record', () => {
  const s = sandbox();
  const before = path.join(s.dir, 'before.txt'); const after = path.join(s.dir, 'after.txt');
  fs.writeFileSync(before, 'run: r1\nwake: 0 pending\n'); fs.writeFileSync(after, '');
  assert.equal(s.run('wave', 'r1', 'lucas', 'daemon', '5400', '3', before, after).code, 0);
  const noAfter = s.run('judge');
  assert.match(noAfter.out, /wave NO-GO/);
  assert.match(noAfter.out, /lacks: bus-status after/);
  fs.writeFileSync(after, 'run: r1\nwake: 3 fired\n');
  assert.equal(s.run('wave', 'r1', 'lucas', 'daemon', '5400', '3', before, after).code, 0);
  assert.match(s.run('judge').out, /wave GO/);
  assert.match(fs.readFileSync(s.evidence, 'utf8'), /"reveils":3/);
  assert.match(fs.readFileSync(s.evidence, 'utf8'), /"runId":"r1"/);
  s.run('wave', 'r2', 'lucas', 'app', '60', '1', before, after);
  assert.match(s.run('judge').out, /ran with host "app", not the daemon/, 'a wave on the app host proves nothing about the daemon');
  s.run('wave', '', 'lucas', 'daemon', '0', '0', before, after);
  assert.match(s.run('judge').out, /wave NO-GO[\s\S]*lacks: run id, wall time/, 'the LAST wave record counts: an empty run id / zero wall time is refused');
});

test('3. rollback: the app is host again with the same keepers (pid + start time) — read from real /proc keeper processes', async (t) => {
  if (process.platform !== 'linux') return t.skip('/proc only');
  const s = sandbox();
  fs.mkdirSync(path.join(s.dir, 'keepers'));
  const keeperJs = path.join(s.dir, 'keeper.js');
  fs.writeFileSync(keeperJs, 'setInterval(() => {}, 1000);\n');
  const launch = (ws: string) => spawn(process.execPath, [keeperJs, ws, path.join(s.dir, `${ws}.sock`), path.join(s.dir, 'keepers', `${ws}.pid`), path.join(s.dir, `${ws}.log`)], { stdio: 'ignore' });
  const kids = [launch('wsA'), launch('wsB')];
  t.after(() => { for (const k of kids) k.kill('SIGKILL'); });
  await new Promise((r) => setTimeout(r, 400));
  const snap = (name: string) => { const r = s.run('keepers'); assert.equal(r.code, 0, r.out); const f = path.join(s.dir, name); fs.writeFileSync(f, r.out); return { f, ids: JSON.parse(r.out) as Array<{ wsId: string; pid: number; startTicks: number }> }; };
  const before = snap('before.json');
  assert.deepEqual(before.ids.map((k) => k.wsId), ['wsA', 'wsB'], 'the scan finds both keepers of THIS home');
  assert.deepEqual(before.ids.map((k) => k.pid).sort(), kids.map((k) => k.pid!).sort());
  // the rollback leaves the keepers alone: same snapshot after
  const after = snap('after.json');
  assert.equal(s.run('rollback', 'systemctl --user stop orchestra-hostd', 'daemon', before.f, after.f, 'app').code, 0);
  const ok = s.run('judge');
  assert.match(ok.out, /rollback GO/);
  // a keeper replaced during the rollback (same workspace, new pid) is NO-GO, and so is a host that is not the app
  kids[0].kill('SIGKILL'); await new Promise((r) => setTimeout(r, 200)); kids[0] = launch('wsA'); await new Promise((r) => setTimeout(r, 400));
  const replaced = snap('replaced.json');
  s.run('rollback', 'systemctl --user stop orchestra-hostd', 'daemon', before.f, replaced.f, 'app');
  const bad = s.run('judge');
  assert.equal(bad.code, 1);
  assert.match(bad.out, /keeper wsA was pid \d+@\d+, is pid \d+@\d+/);
  s.run('rollback', 'systemctl --user stop orchestra-hostd', 'daemon', before.f, after.f, 'none');
  assert.match(s.run('judge').out, /host after the rollback is "none"/);
  s.run('rollback', 'systemctl --user stop orchestra-hostd', 'app', before.f, after.f, 'app');
  assert.match(s.run('judge').out, /host before the rollback is "app", not the daemon/, 'a drill started on the app rolled nothing back');
});

test('4. the default flips in a separate commit: one file, one line, nothing else in that commit', () => {
  // The flip is one exported constant in its own file, and every reader goes through the normalizer.
  const file = path.join(ROOT, 'src/shared/fleet-host-default.ts');
  const code = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  assert.equal(code.length, 1, 'the default is ONE code line, so its flip is a one-line diff');
  assert.ok(FLEET_HOSTS.includes(DEFAULT_FLEET_HOST));
  assert.equal(normalizeFleetHost(undefined), DEFAULT_FLEET_HOST);
  assert.equal(normalizeFleetHost('nonsense'), DEFAULT_FLEET_HOST);
  assert.equal(normalizeFleetHost('app'), 'app');
  assert.equal(normalizeFleetHost('daemon'), 'daemon');
  // The gate: the daemon is the default ONLY on a head whose committed evidence the judge reads GO (a PENDING head cannot carry the flip).
  if (DEFAULT_FLEET_HOST === 'daemon') {
    const j = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', SCRIPT, 'judge'], { cwd: ROOT, env: { ...process.env, EVIDENCE: path.join(ROOT, 'docs/evidence/461-host-switch.jsonl') }, encoding: 'utf8' });
    assert.equal(j.status, 0, `the default is 'daemon' but the judge does not read GO: ${j.stdout}${j.stderr}`);
  }
  const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  if (git('rev-parse', '--is-shallow-repository') === 'true') return; // CI suite checkout is depth 1: the history half runs wherever the history is
  const commits = git('log', '--format=%H', '--', 'src/shared/fleet-host-default.ts').split('\n').filter(Boolean);
  assert.ok(commits.length >= 1, 'the default file has a history');
  if (DEFAULT_FLEET_HOST === 'daemon') {
    assert.ok(commits.length >= 2, 'the default is "daemon", so it was flipped AFTER the file was created (two commits at least)');
    const flip = commits[0];
    const files = git('show', '--format=', '--name-only', flip).split('\n').filter(Boolean);
    assert.deepEqual(files, ['src/shared/fleet-host-default.ts'], 'the flip commit touches ONLY the default file');
    const stat = git('show', '--format=', '--numstat', flip).split('\t');
    assert.deepEqual(stat.slice(0, 2), ['1', '1'], 'one line added, one removed');
  }
});

test('4b. `orchestra hostd status` reads the effective fleetHost through the same normalizer as both roles', async () => {
  const { readFleetHost } = await import('../cli/ensure-hostd.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hse-fh-'));
  const env = { ORCHESTRA_HOME: dir } as NodeJS.ProcessEnv;
  const { appStoreFile } = await import('../cli/store-file.ts');
  const file = appStoreFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const [content, want] of [[null, DEFAULT_FLEET_HOST], ['{}', DEFAULT_FLEET_HOST], ['{"fleetHost":"nonsense"}', DEFAULT_FLEET_HOST], ['{"fleetHost":"app"}', 'app'], ['{"fleetHost":"daemon"}', 'daemon']] as const) {
    if (content === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, content);
    assert.equal(readFleetHost(env), want, `store ${content}`);
    assert.equal(readFleetHost(env), readFleetHostFromFile(file), 'the CLI and both roles agree');
  }
});
