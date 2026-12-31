// `orchestra --machine` through the BUILT CLI, against a stand-in `ssh` that runs the far line in a shell here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { remoteCommand, splitMachine } from './remote-machine.ts';
import { addMachine } from '../main/machines-store.ts';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist-electron/cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the flag counts only in front of the command', () => {
  assert.deepEqual(splitMachine(['--machine', 'vps', 'repo', 'list']), { name: 'vps', rest: ['repo', 'list'] });
  assert.deepEqual(splitMachine(['--machine=vps', 'repo', 'list']), { name: 'vps', rest: ['repo', 'list'] });
  assert.equal(splitMachine(['agent', 'send', 'x', '--machine', 'vps']), null);
});

test('every argument arrives as written, whatever it holds', () => {
  const awkward = ['a b', "it's", '$HOME', '; rm -rf x', '`id`', '"q"', '', 'two\nlines'];
  const far = path.join(tmp, 'far');
  fs.mkdirSync(path.join(far, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(far, '.local', 'bin', 'orchestra'), '#!/bin/sh\nprintf "%s\\0" "$ORCHESTRA_HOME" "$@"\n', { mode: 0o755 });
  const r = spawnSync('sh', ['-c', remoteCommand(awkward, '/srv/orch')], { env: { HOME: far, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\0').slice(0, -1), ['/srv/orch', ...awkward]);
});

function setup(): { home: string; ssh: string; seen: string } {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(path.join(home, 'machines.json'))) addMachine(home, 'vps', 'u@h');
  const seen = path.join(tmp, 'ssh-argv');
  const ssh = path.join(tmp, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\necho "$*" > ${seen}\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\necho "far says $(cat)"\necho "oops" >&2\nexit 7\n`, { mode: 0o755 });
  return { home, ssh, seen };
}
const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', input: 'from-stdin', env: { PATH: process.env.PATH ?? '', HOME: tmp, ORCHESTRA_NO_AUTOSTART: '1', ORCHESTRA_WS_ID: 'ws-of-the-caller', ...env }, timeout: 30_000 });

test('the built CLI runs the command over ssh: its input, output and exit code are ours, nothing of the session goes', () => {
  assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const s = setup();
  const r = run(['--machine', 'vps', 'workspace', 'spawn', '--name', 'boucle-x'], { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout, 'far says from-stdin\n');
  assert.equal(r.stderr, 'oops\n');
  const argv = fs.readFileSync(s.seen, 'utf8');
  assert.match(argv, /BatchMode=yes .*-- u@h "\$HOME\/\.local\/bin\/orchestra" 'workspace' 'spawn' '--name' 'boucle-x'$/m);
  assert.ok(!argv.includes('ws-of-the-caller'));
});

test('an unknown machine is refused and names the known ones', () => {
  const s = setup();
  const r = run(['--machine', 'nope', 'repo', 'list'], { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no machine named « nope » \(known: vps\)/);
});
