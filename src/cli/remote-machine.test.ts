// `orchestra --machine` through the BUILT CLI, against a stand-in `ssh` that runs the far line in a shell here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { machineRefusal, remoteCommand, splitMachine } from './remote-machine.ts';
import { addMachine } from '../main/machines-store.ts';
import { COMMANDS } from './help.ts';
import { CLI_REGISTRY } from '../shared/cli-registry.ts';
import { VERB_ROUTES } from '../shared/cli-verb-routes.ts';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist-electron/cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the flag is honoured wherever it stands, or refused; it is never left to a verb', () => {
  const want = { name: 'vps', rest: ['hostd', 'stop'] };
  for (const argv of [['--machine', 'vps', 'hostd', 'stop'], ['--machine=vps', 'hostd', 'stop'], ['hostd', '--machine', 'vps', 'stop'], ['hostd', 'stop', '--machine', 'vps'], ['hostd', 'stop', '--machine=vps']]) {
    assert.deepEqual(splitMachine(argv), want, argv.join(' '));
  }
  assert.equal(splitMachine(['hostd', 'stop']), null);
  assert.equal(splitMachine(['bus', 'send', 'x', 'say --machine vps in words']), null, 'inside a text it is text');
  for (const bad of [['hostd', 'stop', '--machine'], ['hostd', 'stop', '--machine='], ['hostd', 'stop', '--machine', '--help'], ['hostd', 'stop', '-machine', 'vps'], ['hostd', 'stop', '--machines=vps'],
    ['hostd', 'stop', '—machine', 'vps'], ['hostd', 'stop', '--Machine', 'vps'], ['hostd', 'stop', '---machine', 'vps'], ['hostd', 'stop', '--mach', 'vps'], ['hostd', 'stop', '--machin=vps'], ['--machine', 'a', 'hostd', 'stop', '--machine', 'b'], ['bus', 'send', '--', '--machine', 'vps']]) {
    assert.throws(() => splitMachine(bad), /Nothing was run/, bad.join(' '));
  }
});

test('every argument arrives as written, whatever it holds', () => {
  const awkward = ['a b', "it's", '$HOME', '; rm -rf x', '`id`', '"q"', '', 'two\nlines'];
  const far = path.join(tmp, 'far');
  const cliAt = (dir: string, body: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'orchestra'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const said = 'printf "%s\\0" "$ORCHESTRA_HOME" "$@"';
  // a foreign `orchestra` where a user's commands live, and on PATH: never the one that runs
  cliAt(path.join(far, '.local', 'bin'), 'echo "unknown command" >&2; exit 2');
  const home = path.join(far, 'orch');
  cliAt(path.join(home, 'bin'), said);
  cliAt(path.join(far, '.orchestra', 'bin'), said);
  const env = { HOME: far, PATH: `${path.join(far, '.local', 'bin')}:/usr/bin:/bin` };
  for (const [command, expected] of [[remoteCommand(awkward, home), home], [remoteCommand(awkward), '']] as const) {
    const r = spawnSync('sh', ['-c', command], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\0').slice(0, -1), [expected, ...awkward], command.slice(0, 60));
  }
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
const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [cli, ...args], { cwd: tmp, encoding: 'utf8', input: 'from-stdin', env: { PATH: process.env.PATH ?? '', HOME: tmp, ORCHESTRA_NO_AUTOSTART: '1', ORCHESTRA_WS_ID: 'ws-of-the-caller', ...env }, timeout: 30_000 });

test('the built CLI runs the command over ssh: its input, output and exit code are ours, nothing of the session goes', () => {
  assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const s = setup();
  const r = run(['--machine', 'vps', 'workspace', 'spawn', '--name', 'boucle-x'], { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout, 'far says from-stdin\n');
  assert.equal(r.stderr, 'oops\n');
  const argv = fs.readFileSync(s.seen, 'utf8');
  assert.match(argv, /BatchMode=yes .*-- u@h "\$\{ORCHESTRA_HOME:-\$HOME\/\.orchestra\}\/bin\/orchestra" 'workspace' 'spawn' '--name' 'boucle-x'$/m);
  assert.ok(!argv.includes('ws-of-the-caller'));
});

test('an unknown machine is refused and names the known ones', () => {
  const s = setup();
  const r = run(['--machine', 'nope', 'repo', 'list'], { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no machine named « nope » \(known: vps\)/);
});

/** Every spelling of the grammar: the registry's verbs, the routed verbs, the hand-written commands, the daemon's own. */
function grammar(): string[][] {
  const words = new Set<string>([
    ...CLI_REGISTRY.map((e) => `${e.noun} ${e.verb}`),
    ...Object.values(VERB_ROUTES).map((r) => `${r.noun} ${r.verb}`),
    ...COMMANDS.map((c) => c.name),
    ...['print-unit', 'install', 'uninstall', 'start', 'stop', 'restart', 'status', 'run'].map((v) => `hostd ${v}`),
    'log calls',
  ]);
  return [...words].filter((w) => !w.includes('*')).map((w) => w.split(' '));
}

test('EVERY verb of the grammar, with the flag after it, goes to the machine and does nothing here', async () => {
  const s = setup();
  const far = path.join(tmp, 'ssh-echo');
  fs.writeFileSync(far, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\nprintf %s "$1"\n', { mode: 0o755 });
  // a « service manager » that only notes it was called: no verb of this test can reach the real one
  const bin = path.join(tmp, 'bin');
  const touched = path.join(tmp, 'touched-here');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['systemctl', 'loginctl']) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "$0 $*" >> ${touched}\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: tmp, XDG_RUNTIME_DIR: tmp, ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: far, ORCHESTRA_NO_AUTOSTART: '1' };
  const verbs = grammar();
  assert.ok(verbs.length > 200, `only ${verbs.length} verbs found`);
  for (const known of ['hostd stop', 'hostd restart', 'workspace delete', 'agent send', 'machine remove', 'app relaunch']) assert.ok(verbs.some((v) => v.join(' ') === known), known);
  const one = (argv: string[]) =>
    new Promise<string | null>((resolve) => {
      const child = spawn(process.execPath, [cli, ...argv, '--machine', 'vps', 'tail'], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve(code === 0 && out === remoteCommand([...argv, 'tail']) ? null : `${argv.join(' ')}: rc=${code} out=${out.slice(0, 80)} err=${err.slice(0, 80)}`));
    });
  const wrong: string[] = [];
  const queue = [...verbs];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let v = queue.shift(); v; v = queue.shift()) {
      const bad = await one(v);
      if (bad) wrong.push(bad);
    }
  }));
  assert.deepEqual(wrong, []);
  assert.equal(fs.existsSync(touched), false, fs.existsSync(touched) ? fs.readFileSync(touched, 'utf8') : '');
});

test('a mistyped flag runs nothing, here or there; a hostd verb refuses an argument it would ignore', () => {
  const s = setup();
  const bin = path.join(tmp, 'bin2');
  const touched = path.join(tmp, 'touched-here-2');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['systemctl', 'loginctl']) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "$0 $*" >> ${touched}\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_RUNTIME_DIR: tmp, ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh };
  fs.rmSync(s.seen, { force: true });
  for (const argv of [['hostd', 'stop', '--machines', 'vps'], ['hostd', 'stop', '--machine'], ['hostd', 'stop', 'vps'], ['hostd', 'restart', '--host', 'vps']]) {
    const r = run(argv, env);
    assert.notEqual(r.status, 0, argv.join(' '));
    assert.match(r.stderr, /Nothing was (run|done)/, argv.join(' '));
  }
  assert.equal(fs.existsSync(touched), false);
  assert.equal(fs.existsSync(s.seen), false, 'ssh was not called either');
});

test('ssh gets the machine’s own home, no agent or display forwarding, and notices a dead link', () => {
  const s = setup();
  addMachine(s.home, 'elsewhere', 'u@e', '/srv/orch');
  const r = run(['repo', 'list', '--machine', 'elsewhere'], { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh });
  assert.equal(r.status, 7, r.stderr);
  const argv = fs.readFileSync(s.seen, 'utf8');
  for (const must of ['-a -x', 'BatchMode=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', `-- u@e ORCHESTRA_HOME='/srv/orch' '/srv/orch/bin/orchestra' 'repo' 'list'`]) assert.ok(argv.includes(must), `${must} in ${argv}`);
});

test('the CLI itself refuses another machine to a fleet worker, whatever stands before the flag; a human and a coordinator pass', () => {
  const s = setup();
  const wt = (role: string | null): string => {
    const dir = path.join(tmp, `wt-${role}`);
    fs.mkdirSync(path.join(dir, '.orchestra'), { recursive: true });
    if (role) fs.writeFileSync(path.join(dir, '.orchestra', 'role'), `${role}\n`);
    return dir;
  };
  fs.rmSync(s.seen, { force: true });
  for (const argv of [['gate', 'resolve', '3', 'yes, do it', '--machine', 'vps'], ['workspace', 'spawn', '--task', 'a "b" c', '--machine=vps'], ['machine', 'update', 'vps']]) {
    for (const role of ['implementer', 'reviewer', 'verifier', 'scribe']) {
      const r = run(argv, { ORCHESTRA_HOME: s.home, ORCHESTRA_SSH: s.ssh, ORCHESTRA_WORKTREE: wt(role) });
      assert.equal(r.status, 1, `${role}: ${argv.join(' ')}`);
      assert.match(r.stderr, new RegExp(`a ${role} does not act on another machine.*Nothing was run`), argv.join(' '));
    }
  }
  assert.equal(fs.existsSync(s.seen), false, 'ssh was never called');
  for (const role of ['coordinator', null]) assert.equal(machineRefusal(['repo', 'list', '--machine', 'vps'], { ORCHESTRA_WORKTREE: wt(role) }), null, String(role));
  assert.equal(machineRefusal(['repo', 'list'], { ORCHESTRA_WORKTREE: wt('implementer') }), null, 'nothing of another machine in it');
  assert.equal(machineRefusal(['machine', 'update', '--help'], { ORCHESTRA_WORKTREE: wt('implementer') }), null, 'asking for help reaches nothing');
  assert.match(machineRefusal(['repo', 'list', '--help', '--machine', 'vps'], { ORCHESTRA_WORKTREE: wt('implementer') }) ?? '', /implementer/, 'help asked OF another machine does reach it');
  // no ORCHESTRA_WORKTREE: the current directory, as the role guard reads it
  assert.match(machineRefusal(['repo', 'list', '--machine', 'vps'], {}, wt('implementer')) ?? '', /implementer/);
});
