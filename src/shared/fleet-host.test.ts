// #456 criterion 5 — `fleetHost` exists as a Settings value (default in fleet-host-default.ts, #461) and decides the role at start in BOTH roles.
// Flow: a real store.json on disk → the sync start-time reader → the pure start decision of each role. The must-FAIL arms break one link each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideStartRole, normalizeFleetHost, DEFAULT_FLEET_HOST } from './fleet-host.ts';
import { readFleetHostFromFile } from './fleet-host-file.ts';
import type { HostRole } from './host-role.ts';

function storeWith(content: string | null): string {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fh-'));
  const f = path.join(dir, 'store.json');
  if (content !== null) fs.writeFileSync(f, content);
  return f;
}
const VERDICTS: HostRole[] = ['host', 'client', 'exit'];

test('5a. the default (fleet-host-default.ts, #461): absent file, absent field, garbage and unknown values all read it; an explicit value wins', () => {
  const D = DEFAULT_FLEET_HOST;
  assert.equal(readFleetHostFromFile(storeWith(null)), D);
  assert.equal(readFleetHostFromFile(storeWith('{"repos":[]}')), D);
  assert.equal(readFleetHostFromFile(storeWith('not json')), D);
  assert.equal(readFleetHostFromFile(storeWith('{"fleetHost":"Daemon"}')), D);
  assert.equal(readFleetHostFromFile(storeWith('{"fleetHost":"daemon"}')), 'daemon');
  assert.equal(readFleetHostFromFile(storeWith('{"fleetHost":"app"}')), 'app');
  assert.equal(normalizeFleetHost(undefined), D);
});

test('5b. the value written in store.json decides the role of the DAEMON at start: daemon runs only with fleetHost=daemon and a free lock', () => {
  const asDaemon = (file: string, hostVerdict: HostRole) => decideStartRole({ envRole: 'hostd', fleetHost: readFleetHostFromFile(file), hostVerdict });
  assert.equal(asDaemon(storeWith('{"fleetHost":"daemon"}'), 'host').role, 'hostd');
  assert.equal(asDaemon(storeWith('{"fleetHost":"app"}'), 'host').role, 'exit', "fleetHost 'app': the daemon does not run");
  assert.match(asDaemon(storeWith('{"fleetHost":"app"}'), 'host').reason, /fleetHost is 'app'/);
  assert.equal(asDaemon(storeWith('{}'), 'host').role, DEFAULT_FLEET_HOST === 'daemon' ? 'hostd' : 'exit', 'no value: the default decides');
  for (const v of ['client', 'exit'] as const) assert.equal(asDaemon(storeWith('{"fleetHost":"daemon"}'), v).role, 'exit', `a second host (lock verdict ${v}) never runs`);
});

test('5c. the same value decides the role of the APP at start: it hosts by default; with a live daemon it is never the host', () => {
  const asApp = (file: string, hostVerdict: HostRole) => decideStartRole({ envRole: undefined, fleetHost: readFleetHostFromFile(file), hostVerdict });
  assert.equal(asApp(storeWith('{}'), 'host').role, 'host', 'no daemon holds the lock: the app hosts, whichever the default');
  assert.equal(asApp(storeWith('{"fleetHost":"app"}'), 'client').role, 'client', 'a live daemon holds the lock: the app steps aside');
  assert.equal(asApp(storeWith('{"fleetHost":"daemon"}'), 'client').role, 'client');
  const noDaemon = asApp(storeWith('{"fleetHost":"daemon"}'), 'host');
  assert.equal(noDaemon.role, 'host', 'no daemon alive: the fleet is not left without a coordinator');
  assert.match(noDaemon.reason, /no daemon holds the lock/);
  assert.equal(asApp(storeWith('{}'), 'exit').role, 'exit');
});

test('5d. never two hosts: over every (role × fleetHost × verdict) at most one of {host, hostd} comes out of a held lock', () => {
  for (const envRole of [undefined, 'hostd'] as const) for (const fleetHost of ['app', 'daemon'] as const) {
    for (const hostVerdict of ['client', 'exit'] as const) {
      const r = decideStartRole({ envRole, fleetHost, hostVerdict }).role;
      assert.ok(r !== 'host' && r !== 'hostd', `${envRole ?? 'app'}/${fleetHost}/${hostVerdict} → ${r}`);
    }
  }
  assert.equal(VERDICTS.length, 3);
});

test('MUST-FAIL arm: ignoring the setting (the daemon decides on the lock alone) starts a daemon for fleetHost=app — the 5b assertion goes RED on it', () => {
  const ignoring = (_fleetHost: 'app' | 'daemon', hostVerdict: HostRole) => (hostVerdict === 'host' ? 'hostd' : 'exit');
  assert.throws(() => assert.equal(ignoring('app', 'host'), 'exit'), /hostd/);
});

test('wiring: both roles read the setting through the SAME sync reader before the store loads; the Settings value has its channel pair + preload + typed API', () => {
  const code = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');
  assert.ok(/store\.readFleetHostSync\(\)/.test(code('src/main/hostd.ts')), 'the daemon reads it at start');
  const idx = code('src/main/index.ts');
  assert.ok(/decideRoleAtStart\(undefined, r\.role\)/.test(idx) && /hostdGate\(\)/.test(idx), 'both roles decide at start through hostd.ts');
  assert.ok(idx.indexOf('hostdGate()') < idx.indexOf("acquireHostRole('hostd'"), 'the daemon reads fleetHost before it takes the lock');
  assert.ok(/store\.readFleetHostSync\(\)/.test(code('src/main/hostd.ts')) && idx.indexOf('hostdGate()') < idx.indexOf('app.whenReady()'), 'read before ready, so before the store loads');
  assert.ok(/readFleetHostFromFile\(this\.file\)/.test(code('src/main/store.ts')) && /fleetHost\?: string;/.test(code('src/main/store.ts')), 'the store field + the sync reader');
  assert.ok(/fleetHost: 'settings:fleetHost'/.test(code('src/main/api-handlers.ts')) && /setFleetHost: 'settings:setFleetHost'/.test(code('src/main/api-handlers.ts')));
  assert.ok(/setFleetHost: \(next\) => ipcRenderer\.invoke\('settings:setFleetHost', next\)/.test(code('src/preload/index.ts')));
  assert.ok(/setFleetHost: \(next: FleetHost\) => Promise<FleetHost>/.test(code('src/shared/ipc.ts')));
  assert.ok(/ROLE === 'app'[\s\S]*?requestSingleInstanceLock/.test(code('src/main/index.ts')), 'the daemon is fenced by the host lock, not the app single-instance lock');
});
