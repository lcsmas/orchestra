// #456 criteria 6 + 7 — the hostd rig is classified in .github/ci-rigs.json (a class + `paths`), and EVERY claim of the ticket has a must-FAIL arm that
// the rig file really contains and that names the instrument it must turn RED. Reads the repo's own rig list through the product's validator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRigFile, requiredRigIds, validateRigs } from './ci-rigs.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rigSrc = fs.readFileSync(path.join(root, 'scripts/hostd-rig/run.mjs'), 'utf8');

test('6. test:hostd is classified in .github/ci-rigs.json with a class and `paths`, and the whole list still validates', () => {
  const file = readRigFile(root);
  const rig = file.rigs.find((r) => r.id === 'test:hostd');
  assert.ok(rig, 'test:hostd is in .github/ci-rigs.json');
  assert.ok(rig.class === 'RUNS_IN_CI' || rig.class === 'LOCAL_ONLY');
  if (rig.class === 'LOCAL_ONLY') assert.ok(rig.reason && rig.reason.length > 10, 'LOCAL_ONLY carries a reason');
  assert.ok(Array.isArray(rig.paths) && rig.paths.length > 0, 'it declares `paths`');
  for (const p of ['scripts/hostd-rig/run.mjs', 'scripts/hostd-rig/mutants.mjs']) assert.ok(rig.paths.includes(p), `paths lists ${p}`);
  assert.ok(rig.paths.some((p) => /hostd|@bundle:app/.test(p)), 'a change to the daemon\'s own sources selects the rig');
  assert.deepEqual(validateRigs(file, requiredRigIds(root).ids), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:hostd'] !== undefined, true, 'the package.json script exists');
});

test('6 must-FAIL: an unclassified test:hostd is reported by name', () => {
  const file = readRigFile(root);
  const without = { ...file, rigs: file.rigs.filter((r) => r.id !== 'test:hostd') };
  const problems = validateRigs(without, requiredRigIds(root).ids);
  assert.ok(problems.some((p) => /test:hostd/.test(p)), JSON.stringify(problems));
});

test('7. every claim has a must-FAIL arm in the rig, and each is wired to the SAME instrument as its positive arm', () => {
  const claims: Array<{ claim: string; positive: string; mustFail: string; redWhen: RegExp }> = [
    { claim: 'keepers survive and are served by the next daemon (sameKeeper)', positive: "arm('keeper'", mustFail: "arm('mf-keeper-respawn'", redWhen: /sameKeeper === false/ },
    { claim: 'a second host exits, socket/inode/pointer unchanged', positive: "arm('secondhost'", mustFail: "arm('mf-secondhost-unguarded'", redWhen: /!\(r\.exited && r\.unchanged\)/ },
    { claim: 'a live listener is never unlinked', positive: "arm('liveprobe'", mustFail: "arm('mf-liveprobe-unguarded'", redWhen: /!r\.liveRefused/ },
    { claim: 'fleetHost decides the role (app ⇒ nobody woken)', positive: "arm('fleethost'", mustFail: "arm('mf-fleethost-ignored'", redWhen: /woke !== null/ },
  ];
  for (const c of claims) {
    assert.ok(rigSrc.includes(c.positive), `positive arm for: ${c.claim}`);
    assert.ok(rigSrc.includes(c.mustFail), `must-FAIL arm for: ${c.claim}`);
    const body = rigSrc.slice(rigSrc.indexOf(c.mustFail), rigSrc.indexOf(c.mustFail) + 700);
    assert.ok(c.redWhen.test(body), `the must-FAIL arm for "${c.claim}" passes only when its instrument reads RED`);
  }
  // the wake claim's red arm is the fleethost-ignored one run the other way round: "woken" must be measurable at all (mf-fleethost-ignored); the unit-level arms live in the three test files
  for (const f of ['socket-probe.test.ts', 'fleet-host.test.ts']) {
    assert.match(fs.readFileSync(path.join(root, 'src/shared', f), 'utf8'), /MUST-FAIL arm/, `${f} carries its must-FAIL arm`);
  }
});

test('7 must-FAIL: the build-level mutants name anchors that exist in the product source (a renamed guard turns the arm VOID, not green)', () => {
  const hostd = fs.readFileSync(path.join(root, 'src/main/hostd.ts'), 'utf8');
  const probe = fs.readFileSync(path.join(root, 'src/shared/socket-probe.ts'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
  assert.match(index, /!r \|\| r\.role !== 'host'\) exitBeforeReady\(r \? `another host is already running/);
  assert.match(hostd, /!== 'dead'/);
  assert.match(probe, /verdict === 'live' \|\| verdict === 'unknown'/);
});

test('open point 5 (#844): the sidecars start once, inside the shared host list — the daemon is the host, so it never calls them a second time', () => {
  const code = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n');
  const sites = (src: string) => (src.match(/startHostSidecars\(/g) ?? []).length;
  // must-FAIL: a daemon that ran the list AND its own pair would show 2 start sites — the count is the instrument (#844: the list calls the composer, the composer starts each sidecar once)
  assert.equal(sites(code('src/main/host-services.ts')) + sites(code('src/main/hostd.ts')) + sites(code('src/main/index.ts')), 1, 'exactly one start site reachable from the daemon');
  assert.equal((code('src/main/host-sidecars.ts').match(/startSlackBotHost\(\)/g) ?? []).length, 1, 'the composer starts Slack once');
});

test('open point 6 (#845): the list the daemon runs starts the dead-loop reaper right after the bus opens, the hooks server (host ops, /noagent/start), and the Pause trap deps + trap (Reprise resume turn)', () => {
  const code = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n');
  const s = code('src/main/host-services.ts');
  const at = (needle: string) => { const i = s.indexOf(needle); assert.ok(i > 0, `${needle} is in the host list`); return i; };
  const bus = at('initBus()'), reaper = at('startFanoutLoopReaper()'), hooks = at('await startHooksServer()'), deps = at('buildPauseTrapDeps()'), trap = at('startPauseTrap(');
  assert.ok(bus < reaper && reaper < hooks, 'bus → reaper → hooks server');
  assert.ok(deps < trap, 'trap deps registered before the trap starts');
  assert.ok(bus < trap, 'the trap starts after the bus opens');
  const idx = code('src/main/index.ts');
  assert.ok(idx.slice(idx.indexOf('async function bootWindowless')).includes('await startHostServices()'), 'the daemon runs that list');
});
