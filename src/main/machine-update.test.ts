// The update script, run for real by `sh` against a pretend machine: its own HOME, a stand-in AppImage, `curl`, `uname` and `systemctl`.
// XDG_RUNTIME_DIR is a scratch dir and no session bus is given, so even a real `systemctl` could not reach this computer's services.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { behind, readRelease, updateMachine, updateScript } from './machine-update.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A stand-in AppImage of a version: it answers as the running host would, from the file the « service » wrote. */
const appImage = (version: string, broken = false): string => `#!/bin/sh
# VERSION=${version}${broken ? ' BROKEN' : ''}
[ "$1 $2 $3" = "cli hostd install" ] && { echo installed >> "$HOME/calls"; exit 0; }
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
function machine(opts: { running?: string | null; unit?: boolean; killMode?: string; exec?: string; download?: string; curlFails?: boolean } = {}): Far {
  const root = path.join(tmp, `m${n++}`);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const app = path.join(home, 'orchestra-host', 'Orchestra.AppImage');
  for (const d of [bin, path.dirname(app), path.join(home, '.config/systemd/user'), path.join(root, 'run')]) fs.mkdirSync(d, { recursive: true });
  const running = opts.running === undefined ? '1.0.0' : opts.running;
  if (running) fs.writeFileSync(path.join(home, 'daemon-version'), running);
  if (opts.unit !== false) {
    fs.writeFileSync(app, appImage(running ?? '1.0.0'), { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.config/systemd/user/orchestra-hostd.service'), `[Service]\nExecStart="${opts.exec ?? app}" "--ozone-platform=headless"\nKillMode=${opts.killMode ?? 'process'}\n`);
  }
  fs.writeFileSync(path.join(root, 'download'), opts.download ?? appImage('1.1.0'));
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', 'echo x86_64');
  stub('curl', opts.curlFails ? 'exit 22' : `while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) echo "curl $1" >> "$HOME/calls" ;; esac; shift; done; cat ${root}/download > "$out"`);
  // « restart » = the host now runs what the file is; a BROKEN release never answers
  stub('systemctl', `echo "systemctl $*" >> "$HOME/calls"; line="$(grep -m 1 '^# VERSION=' '${app}')"; case "$line" in *BROKEN*) rm -f "$HOME/daemon-version" ;; *) printf %s "\${line#*=}" > "$HOME/daemon-version" ;; esac`);
  const ssh = path.join(root, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\nexec env -i HOME='${home}' PATH='${bin}:/usr/bin:/bin' XDG_RUNTIME_DIR='${root}/run' sh -c "$1"\n`, { mode: 0o755 });
  return { home, app, ssh, calls: () => (fs.existsSync(path.join(home, 'calls')) ? fs.readFileSync(path.join(home, 'calls'), 'utf8') : '') };
}
const release = (content: string) => async () => ({ x64: sha(content), arm64: sha('other') });
const run = (far: Far, to = '1.1.0', o: { older?: boolean; content?: string } = {}) =>
  updateMachine({ name: 'vps', ssh: 'u@h' }, to, !!o.older, { ssh: far.ssh, release: release(o.content ?? appImage('1.1.0')), waitSeconds: 2 });
const leftovers = (far: Far): string[] => fs.readdirSync(path.dirname(far.app)).filter((f) => f !== 'Orchestra.AppImage' && f !== 'Orchestra.AppImage.previous');

test('it replaces the AppImage the service starts, restarts the service, and keeps the previous file', async () => {
  const far = machine();
  assert.match(await run(far), /updated from v1\.0\.0 to v1\.1\.0/);
  assert.equal(fs.readFileSync(far.app, 'utf8'), appImage('1.1.0'));
  assert.equal(fs.readFileSync(`${far.app}.previous`, 'utf8'), appImage('1.0.0'));
  assert.match(far.calls(), /curl https:\/\/github\.com\/lcsmas\/orchestra\/releases\/download\/v1\.1\.0\/Orchestra-x64\.AppImage\n/);
  assert.match(far.calls(), /systemctl --user restart orchestra-hostd\.service/);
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
  await assert.rejects(run(far, '1.1.0', { content: broken }), /did not answer .*previous version is back/);
  assert.equal(fs.readFileSync(far.app, 'utf8'), appImage('1.0.0'));
  assert.equal(far.calls().match(/systemctl --user restart/g)!.length, 2);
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
