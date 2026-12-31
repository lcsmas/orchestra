// The update script, run for real by `sh` against a pretend machine: its own HOME, a stand-in AppImage, `curl`, `uname` and `systemctl`.
// XDG_RUNTIME_DIR is a scratch dir and no session bus is given, so even a real `systemctl` could not reach this computer's services.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { behind, readRelease, updateMachine, updateScript } from './machine-update.ts';
import { HOSTD_UNIT_MARKER } from './hostd-unit.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A stand-in AppImage of a version: it answers as the running host would, from the file the « service » wrote. */
const appImage = (version: string, broken = false): string => `#!/bin/sh
# VERSION=${version}${broken ? ' BROKEN' : ''}
[ -z "$ORCHESTRA_HOME" ] || echo "home=$ORCHESTRA_HOME" >> "$HOME/calls"
[ "$1 $2 $3" = "cli hostd install" ] && { echo installed >> "$HOME/calls"; ${broken ? '' : `printf %s ${version} > "$HOME/daemon-version"; `}exit 0; }
[ -f "$HOME/daemon-version" ] || exit 1
printf '{"kind":"none","running":{"daemon":"%s","window":null}}\\n' "$(cat "$HOME/daemon-version")"
`;
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

interface Far {
  home: string;
  app: string;
  ssh: string;
  calls: () => string;
}
let n = 0;
function machine(opts: { running?: string | null; unit?: boolean; killMode?: string; exec?: string; download?: string; curlFails?: boolean; arch?: string; slow?: boolean; unmarked?: boolean; noCli?: boolean } = {}): Far {
  const root = path.join(tmp, `m${n++}`);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const app = path.join(home, 'orchestra-host', 'Orchestra.AppImage');
  for (const d of [bin, path.dirname(app), path.join(home, '.config/systemd/user'), path.join(root, 'run')]) fs.mkdirSync(d, { recursive: true });
  const running = opts.running === undefined ? '1.0.0' : opts.running;
  if (running) fs.writeFileSync(path.join(home, 'daemon-version'), running);
  if (opts.unit !== false) {
    fs.writeFileSync(app, appImage(running ?? '1.0.0'), { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.config/systemd/user/orchestra-hostd.service'), `${opts.unmarked ? '' : `${HOSTD_UNIT_MARKER}\n`}[Service]\nExecStart="${opts.exec ?? app}" "--ozone-platform=headless"\nKillMode=${opts.killMode ?? 'process'}\n`);
  }
  fs.writeFileSync(path.join(root, 'download'), opts.download ?? appImage('1.1.0'));
  // the CLI the host writes at its start; and a foreign leftover in ~/.local/bin that must play no part
  for (const [dir, body] of [['.orchestra/bin', opts.noCli ? 'echo "unknown command" >&2; exit 2' : `[ -f "$HOME/daemon-version" ] && printf '{"running":{"daemon":"%s"}}' "$(cat "$HOME/daemon-version")"`], ['.local/bin', 'echo "unknown command" >&2; exit 2']]) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.writeFileSync(path.join(home, dir, 'orchestra'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', `echo ${opts.arch ?? 'x86_64'}`);
  stub('curl', opts.curlFails ? 'exit 22' : `${opts.slow ? 'sleep 1; ' : ''}while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) echo "curl $1" >> "$HOME/calls" ;; esac; shift; done; cat ${root}/download > "$out"`);
  // « restart » = the host now runs what the file is. A BROKEN release dies at start until the unit is FAILED (systemd's start limit): every
  // further restart is then refused until `reset-failed`
  stub('systemctl', `echo "systemctl $*" >> "$HOME/calls"
[ -f '${app}.unverified' ] && echo marked >> "$HOME/calls"
case "$*" in *reset-failed*) rm -f "$HOME/unit-failed"; exit 0 ;; esac
[ -f "$HOME/unit-failed" ] && { echo "start request repeated too quickly" >&2; exit 1; }
line="$(grep -m 1 '^# VERSION=' '${app}')"
case "$line" in *1.0.0) [ -f "$HOME/late-once" ] && { rm -f "$HOME/late-once" "$HOME/daemon-version"; exit 0; } ;; esac
case "$line" in *BROKEN*) rm -f "$HOME/daemon-version"; : > "$HOME/unit-failed" ;; *) printf %s "\${line#*=}" > "$HOME/daemon-version" ;; esac`);
  const ssh = path.join(root, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\nexec env -i HOME='${home}' PATH='${bin}:/usr/bin:/bin' XDG_RUNTIME_DIR='${root}/run' sh -c "$1"\n`, { mode: 0o755 });
  return { home, app, ssh, calls: () => (fs.existsSync(path.join(home, 'calls')) ? fs.readFileSync(path.join(home, 'calls'), 'utf8') : '') };
}
const release = (content: string) => async () => ({ x64: sha(content), arm64: sha('other') });
const run = (far: Far, to = '1.1.0', o: { older?: boolean; content?: string; home?: string } = {}) =>
  updateMachine({ name: 'vps', ssh: 'u@h', ...(o.home ? { home: o.home } : {}) }, to, !!o.older, { ssh: far.ssh, release: release(o.content ?? appImage('1.1.0')), waitSeconds: 2, self: null });
const marked = (far: Far): number => far.calls().match(/^marked$/gm)?.length ?? 0;
const leftovers = (far: Far): string[] => fs.readdirSync(path.dirname(far.app)).filter((f) => !['Orchestra.AppImage', 'Orchestra.AppImage.previous', 'Orchestra.AppImage.lock'].includes(f));
const read = (p: string): string => fs.readFileSync(p, 'utf8');

test('it replaces the AppImage the service starts, restarts the service, and keeps the previous file', async () => {
  const far = machine();
  assert.match(await run(far), /updated from v1\.0\.0 to v1\.1\.0/);
  assert.equal(fs.readFileSync(far.app, 'utf8'), appImage('1.1.0'));
  assert.equal(fs.readFileSync(`${far.app}.previous`, 'utf8'), appImage('1.0.0'));
  assert.match(far.calls(), /curl https:\/\/github\.com\/lcsmas\/orchestra\/releases\/download\/v1\.1\.0\/Orchestra-x64\.AppImage\n/);
  assert.match(far.calls(), /systemctl --user restart orchestra-hostd\.service/);
  assert.ok(marked(far) > 0, 'the swap is marked unverified before the host is restarted');
  assert.equal(fs.existsSync(`${far.app}.unverified`), false);
  assert.deepEqual(leftovers(far), []);
});

test('already on that version: nothing is downloaded or restarted', async () => {
  const far = machine({ running: '1.1.0' });
  assert.equal(await run(far), 'already at v1.1.0');
  assert.equal(far.calls(), '');
});

test('a new version that does not answer: the previous one is put back and restarted', async () => {
  const broken = appImage('1.1.0', true);
  const far = machine({ download: broken });
  await assert.rejects(run(far, '1.1.0', { content: broken }), /did not answer .*previous version is back and answers/);
  assert.equal(fs.readFileSync(far.app, 'utf8'), appImage('1.0.0'));
  assert.equal(far.calls().match(/systemctl --user restart/g)!.length, 2);
  assert.equal(far.calls().match(/systemctl --user reset-failed/g)!.length, 2, 'the failed unit is cleared before each restart');
  assert.deepEqual(leftovers(far), []);
  assert.equal(fs.readFileSync(path.join(far.home, 'daemon-version'), 'utf8'), '1.0.0');
});

test('a failed or wrong download changes nothing', async () => {
  for (const [far, why] of [[machine({ curlFails: true }), /download failed/], [machine({ download: 'not what was published' }), /does not match the release checksum/]] as const) {
    await assert.rejects(run(far), why);
    assert.equal(fs.readFileSync(far.app, 'utf8'), appImage('1.0.0'));
    assert.ok(!far.calls().includes('systemctl'));
    assert.deepEqual(leftovers(far), []);
  }
});

test('refused before anything: not an AppImage, a service that would kill the agents, an older version', async () => {
  const extracted = machine({ exec: '/home/u/squashfs-root/orchestra' });
  await assert.rejects(run(extracted), /does not run an AppImage .*squashfs-root/);
  const group = machine({ killMode: 'control-group' });
  await assert.rejects(run(group), /not KillMode=process/);
  const ahead = machine({ running: '1.2.0' });
  await assert.rejects(run(ahead), /runs v1\.2\.0, newer than v1\.1\.0/);
  for (const far of [extracted, group, ahead]) assert.equal(far.calls(), '');
  // named by hand: going back is meant
  assert.match(await run(ahead, '1.1.0', { older: true }), /updated from v1\.2\.0 to v1\.1\.0/);
});

test('a machine with no service yet: the AppImage is put in place and the service installed', async () => {
  const far = machine({ unit: false, running: null });
  assert.match(await run(far), /installed v1\.1\.0/);
  assert.equal(fs.readFileSync(path.join(far.home, 'Applications/orchestra/Orchestra.AppImage'), 'utf8'), appImage('1.1.0'));
  assert.match(far.calls(), /installed\n/);
});

test('only checked values reach the script', () => {
  const digests = { x64: 'a'.repeat(64), arm64: 'b'.repeat(64) };
  for (const bad of ['1.2', "1.2.3'; rm -rf /", '1.2.3\n', 'latest', 'v1.2.3']) assert.throws(() => updateScript({ version: bad, digests, allowOlder: false }), /not a version/, JSON.stringify(bad));
  assert.throws(() => updateScript({ version: '1.2.3', digests: { ...digests, x64: "';x" }, allowOlder: false }), /sha256/);
  assert.throws(() => updateScript({ version: '1.2.3', digests, home: "/a'b", allowOlder: false }), /absolute path/);
  assert.match(updateScript({ version: '1.2.3', digests, home: '/srv/o', allowOlder: false }), /export ORCHESTRA_HOME='\/srv\/o'/);
});

test('the release is read before the machine is touched: unreadable or not built yet is said', async () => {
  const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  await assert.rejects(readRelease('1.0.0', answer({}, 404)), /cannot be read \(GitHub answered 404\)/);
  await assert.rejects(readRelease('1.0.0', answer({ assets: [{ name: 'Orchestra-arm64.AppImage', digest: `sha256:${'a'.repeat(64)}` }] })), /x64 build of v1\.0\.0 is not published yet/);
  assert.deepEqual(await readRelease('1.0.0', answer({ assets: ['x64', 'arm64'].map((a) => ({ name: `Orchestra-${a}.AppImage`, digest: `sha256:${a === 'x64' ? 'c'.repeat(64) : 'd'.repeat(64)}` })) })), { x64: 'c'.repeat(64), arm64: 'd'.repeat(64) });
});

test('which side is behind', () => {
  assert.equal(behind('1.0.0', '1.0.1'), 'machine');
  assert.equal(behind('1.1.0', '1.0.1'), 'app');
  assert.equal(behind('1.0.0', '1.0.0'), null);
});

test('when the previous version does not come back either, it says the host is down', async () => {
  const broken = appImage('1.1.0', true);
  const far = machine({ download: broken });
  fs.writeFileSync(far.app, appImage('1.0.0', true), { mode: 0o755 }); // the running host is fine, its file is not
  await assert.rejects(run(far, '1.1.0', { content: broken }), /the host there is DOWN/);
});

test('a link cut during the download does not stop the update between the swap and its check', async () => {
  const far = machine({ slow: true });
  const cut = `${far.ssh}-cut`;
  fs.writeFileSync(cut, `#!/bin/sh\n'${far.ssh}' "$@" 2>&1 | true\n`, { mode: 0o755 });
  await updateMachine({ name: 'vps', ssh: 'u@h' }, '1.1.0', false, { ssh: cut, release: release(appImage('1.1.0')), waitSeconds: 2, self: null });
  assert.equal(read(far.app), appImage('1.1.0'));
  assert.match(far.calls(), /systemctl --user restart/, 'it went on to restart and check');
  assert.equal(fs.existsSync(`${far.app}.unverified`), false, 'and ended checked');
});

test('a second run while one is going is refused', async () => {
  const far = machine();
  const holder = spawn('flock', [`${far.app}.lock`, 'sleep', '5']);
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(run(far), /already running/);
  assert.equal(far.calls(), '');
  holder.kill();
});

test('a run after an unverified swap never takes the unchecked file as the one to go back to', async () => {
  const broken = appImage('1.1.0', true);
  const far = machine({ download: broken });
  fs.copyFileSync(far.app, `${far.app}.previous`); // the good one
  fs.writeFileSync(far.app, appImage('1.0.5', true), { mode: 0o755 }); // swapped, never checked
  fs.writeFileSync(`${far.app}.unverified`, '');
  await assert.rejects(run(far, '1.1.0', { content: broken }), /previous version is back and answers/);
  assert.equal(read(far.app), appImage('1.0.0'));
  // with the marker, « already at » is not believed: the file on disk may be another one
  const same = machine({ running: '1.1.0' });
  fs.writeFileSync(`${same.app}.unverified`, '');
  assert.match(await run(same), /updated/);
});

test('a host that does not answer: refused unless the version is named, and its file does not replace an older copy', async () => {
  const far = machine({ running: null });
  await assert.rejects(run(far), /does not answer, so its version is unknown/);
  assert.equal(far.calls(), '');
  fs.writeFileSync(`${far.app}.previous`, appImage('0.9.0'), { mode: 0o755 });
  assert.match(await run(far, '1.1.0', { older: true }), /updated to v1\.1\.0/);
  assert.equal(read(`${far.app}.previous`), appImage('0.9.0'));
});

test('a service Orchestra did not write is left alone; an AppImage already there with no service is kept as the previous one', async () => {
  const foreign = machine({ unmarked: true });
  await assert.rejects(run(foreign), /not written by Orchestra/);
  assert.equal(foreign.calls(), '');
  const bare = machine({ unit: false, running: null });
  const there = path.join(bare.home, 'Applications/orchestra/Orchestra.AppImage');
  fs.mkdirSync(path.dirname(there), { recursive: true });
  fs.writeFileSync(there, 'mine');
  assert.match(await run(bare), /installed v1\.1\.0/);
  assert.equal(read(`${there}.previous`), 'mine');
  const dead = appImage('1.1.0', true);
  await assert.rejects(run(machine({ unit: false, running: null, download: dead }), '1.1.0', { content: dead }), /installed but the host does not answer/);
});

test('the machine’s own home and processor are honoured; a destination ssh would read as an option, or this computer, is refused', async () => {
  const far = machine();
  const own = path.join(far.home, 'orch');
  fs.mkdirSync(path.join(own, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(far.home, '.orchestra/bin/orchestra'), path.join(own, 'bin/orchestra'));
  await run(far, '1.1.0', { home: own });
  assert.ok(far.calls().includes(`home=${own}\n`), far.calls());
  const arm = machine({ arch: 'aarch64' });
  await assert.rejects(run(arm), /does not match the release checksum/); // the x64 sum must not do
  await updateMachine({ name: 'vps', ssh: 'u@h' }, '1.1.0', false, { ssh: arm.ssh, release: async () => ({ x64: sha('other'), arm64: sha(appImage('1.1.0')) }), waitSeconds: 2, self: null });
  assert.match(arm.calls(), /Orchestra-arm64\.AppImage/);
  let asked = false;
  await assert.rejects(updateMachine({ name: 'vps', ssh: '-oProxyCommand=x' }, '1.1.0', false, { release: async () => ((asked = true), { x64: sha('a'), arm64: sha('b') }) }), /ssh destination/);
  assert.equal(asked, false);
  const here = machine();
  const mine = read('/etc/machine-id').trim();
  await assert.rejects(updateMachine({ name: 'vps', ssh: 'u@h' }, '1.1.0', false, { ssh: here.ssh, release: release(appImage('1.1.0')), waitSeconds: 2 }), /is this computer/);
  assert.match(updateScript({ version: '1.2.3', digests: { x64: 'a'.repeat(64), arm64: 'b'.repeat(64) }, allowOlder: false, self: mine }), new RegExp(mine));
});

test('wiring: only a version named by hand allows going back', () => {
  const handlers = read(path.join(import.meta.dirname, 'api-handlers.ts'));
  assert.match(handlers, /return updateMachine\(machine, to \|\| platform\.getAppVersion\(\), !!to\);/);
});

test('after « DOWN », the next update still has the good file to go back to', async () => {
  const broken = appImage('1.1.0', true);
  const far = machine({ download: broken });
  fs.writeFileSync(path.join(far.home, 'late-once'), ''); // the old host is not back within the wait, the first time
  await assert.rejects(run(far, '1.1.0', { content: broken }), /the host there is DOWN/);
  assert.equal(read(`${far.app}.previous`), appImage('1.0.0'), 'the way back is not consumed');
  fs.writeFileSync(path.join(far.home, 'daemon-version'), '1.0.0'); // it answers again
  await assert.rejects(run(far, '1.1.0', { content: broken }), /previous version is back and answers/);
  assert.equal(read(far.app), appImage('1.0.0'));
  assert.equal(read(`${far.app}.previous`), appImage('1.0.0'));
});

test('a link given up after too long says the update goes on there', async () => {
  const far = machine({ slow: true });
  await assert.rejects(updateMachine({ name: 'vps', ssh: 'u@h' }, '1.1.0', false, { ssh: far.ssh, release: release(appImage('1.1.0')), timeoutMs: 300, waitSeconds: 2, self: null }), /goes on there/);
});

test('a host that answers while its command line does not is not a success', async () => {
  for (const far of [machine({ noCli: true }), machine({ noCli: true, running: '1.1.0' })]) {
    await assert.rejects(run(far), /(updated to|already at) v1\.1\.0, but its command line does not answer \(.*\.orchestra\/bin\/orchestra\)/);
    assert.equal(fs.existsSync(`${far.app}.unverified`), false, 'the host itself was checked');
  }
});
