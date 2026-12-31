// ADR 0021 — `orchestra machine update <name>`: put a Remote machine's host on a released version, over SSH. The whole work is ONE shell script run
// there, so it does not depend on what that machine already runs. It replaces the AppImage its systemd unit starts, restarts the unit
// (KillMode=process: keepers and loops keep running) and puts the previous file back when the new host does not answer; a cut link, a second run
// or a build that exhausts the unit's start limit cannot leave an unchecked file behind. Nothing is automatic. Pure node.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { hostCliWord, machineProblem, type Machine } from '../shared/machines.ts';
import { compareVersions } from '../shared/app-update.ts';
import { SSH_OPTS } from './machine-tunnel.ts';

const REPO = 'lcsmas/orchestra';
export const VERSION_RE = /^\d+\.\d+\.\d+$/;

export interface ReleaseDigests {
  x64: string;
  arm64: string;
}

/** The checksums of a release's two AppImages, read HERE before the other machine is touched. */
export async function readRelease(version: string, get: typeof fetch = fetch): Promise<ReleaseDigests> {
  const res = await get(`https://api.github.com/repos/${REPO}/releases/tags/v${version}`, { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`the release v${version} cannot be read (GitHub answered ${res.status})`);
  const assets = ((await res.json()) as { assets?: Array<{ name?: string; digest?: string }> }).assets ?? [];
  const of = (arch: string): string => {
    const digest = assets.find((a) => a.name === `Orchestra-${arch}.AppImage`)?.digest?.replace(/^sha256:/, '');
    if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`the ${arch} build of v${version} is not published yet — try again in a few minutes`);
    return digest;
  };
  return { x64: of('x64'), arm64: of('arm64') };
}

export interface UpdateScript {
  version: string;
  digests: ReleaseDigests;
  /** `ORCHESTRA_HOME` there, when not the default. */
  home?: string;
  /** The version was named by hand: going back to an older one, or installing over a host that does not answer, is meant. */
  allowOlder: boolean;
  /** How long the new host may take to answer before the previous one is put back. */
  waitSeconds?: number;
  /** This computer's `/etc/machine-id`: an entry that leads back here is refused. */
  self?: string | null;
}

/**
 * The script fed to `sh -s` on the other machine. Every value put into it is checked here. What makes it safe to be cut:
 * it is one function, parsed whole before it runs; a lost link (HUP, a broken output pipe) does not stop it between the swap and the check;
 * a lock refuses a second run; `.previous` is never overwritten while a swap is unverified (`.unverified`, written before the swap).
 */
export function updateScript(p: UpdateScript): string {
  if (!VERSION_RE.test(p.version)) throw new Error(`« ${p.version} » is not a version (x.y.z)`);
  for (const d of [p.digests.x64, p.digests.arm64]) if (!/^[0-9a-f]{64}$/.test(d)) throw new Error('not a sha256 digest');
  if (p.home && machineProblem({ name: 'm', ssh: 'h', home: p.home })) throw new Error('the remote Orchestra home is not a plain absolute path');
  if (p.self && !/^[0-9a-f]{32}$/.test(p.self)) throw new Error('not a machine id');
  const wait = Math.max(1, Math.round(p.waitSeconds ?? 90));
  return `set -eu
main() {
trap '' HUP PIPE
ver='${p.version}'
${p.home ? `export ORCHESTRA_HOME='${p.home}'\n` : ''}export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
cli=${hostCliWord(p.home)}
say() { echo "$1" 2>/dev/null || :; }
die() { echo "$2" >&2 || :; exit "$1"; }
${p.self ? `[ "$(cat /etc/machine-id 2>/dev/null)" != '${p.self}' ] || die 3 "that machine is this computer: nothing was changed"\n` : ''}case "$(uname -m)" in
  x86_64) arch=x64; want='${p.digests.x64}' ;;
  aarch64|arm64) arch=arm64; want='${p.digests.arm64}' ;;
  *) die 3 "unsupported processor: $(uname -m)" ;;
esac
unit="$HOME/.config/systemd/user/orchestra-hostd.service"
app="$HOME/Applications/orchestra/Orchestra.AppImage"
if [ -f "$unit" ]; then
  grep -q '^# managed by .orchestra hostd install' "$unit" || die 3 "the service there was not written by Orchestra: left untouched"
  app="$(sed -n 's/^ExecStart="\\([^"]*\\)".*/\\1/p' "$unit" | head -n 1)"
  case "$app" in
    *.AppImage) ;;
    *) die 3 "the host there does not run an AppImage (ExecStart: \${app:-unreadable}): update it the way it was installed" ;;
  esac
  case "$app" in *'\\'*|*'%'*|*'$'*) die 3 "the AppImage path there holds characters this command does not handle: $app" ;; esac
  # without it a restart would take every agent session and loop down with the host
  grep -q '^KillMode=process$' "$unit" || die 3 "the service there is not KillMode=process: a restart would stop its agents. Run 'orchestra hostd install' there first"
fi
mkdir -p "$(dirname "$app")"
exec 9>"$app.lock"
flock -n 9 || die 3 "an update is already running there"
running() { [ -x "$app" ] && ORCHESTRA_NO_AUTOSTART=1 timeout 20 "$app" cli app update --json 9>&- 2>/dev/null | sed -n 's/.*"daemon":"\\([0-9.]*\\)".*/\\1/p' | head -n 1 || true; }
# $1 = the version expected, empty = any. Judged on the clock: one check may itself take long
answers() {
  end=$(($(date +%s) + ${wait}))
  while :; do
    got="$(running)"
    if [ -n "$1" ]; then [ "$got" != "$1" ] || return 0; else [ -z "$got" ] || return 0; fi
    [ "$(date +%s)" -lt "$end" ] || return 1
    sleep 1
  done
}
# a build that dies at start uses up the unit's start limit: without reset-failed the next restart is refused
restart() {
  systemctl --user reset-failed orchestra-hostd.service 9>&- 2>/dev/null || :
  systemctl --user restart orchestra-hostd.service 9>&- || :
}
# what \`orchestra --machine\` will run there: a host that answers while its CLI does not is not a success
check_cli() {
  end=$(($(date +%s) + ${wait}))
  while ! ORCHESTRA_NO_AUTOSTART=1 timeout 20 "$cli" app update --json 9>&- 2>/dev/null | grep -q '"daemon"'; do
    [ "$(date +%s)" -lt "$end" ] || die 7 "$1, but its command line does not answer ($cli): 'orchestra --machine' will not work there"
    sleep 1
  done
}
cur="$(running)"
marker="$app.unverified"
if [ "$cur" = "$ver" ] && [ ! -f "$marker" ]; then check_cli "already at v$ver"; say "already at v$ver"; exit 0; fi
${p.allowOlder ? '' : `[ ! -f "$unit" ] || [ -n "$cur" ] || die 3 "the host there does not answer, so its version is unknown: name the version (--to $ver) to install it anyway"
if [ -n "$cur" ] && [ "$cur" != "$ver" ] && [ "$(printf '%s\\n%s\\n' "$cur" "$ver" | sort -V | tail -n 1)" = "$cur" ]; then die 3 "that machine runs v$cur, newer than v$ver: update THIS computer, or name the version with --to $ver"; fi
`}new="$(mktemp "$app.XXXXXX")"
trap 'rm -f "$new"' EXIT
say "downloading v$ver ($arch)…"
curl -fsSL --retry 3 --connect-timeout 20 -o "$new" "https://github.com/${REPO}/releases/download/v$ver/Orchestra-$arch.AppImage" 9>&- || die 4 "the download failed; nothing was changed"
[ "$(sha256sum "$new" | cut -d ' ' -f 1)" = "$want" ] || die 4 "the downloaded file does not match the release checksum; nothing was changed"
chmod 755 "$new"
# the copy to go back to: the file of a host that answers. An unverified or silent one never replaces an older copy
if [ -f "$app" ] && [ ! -f "$marker" ] && { [ -n "$cur" ] || [ ! -f "$app.previous" ]; }; then
  rm -f "$app.previous"
  ln "$app" "$app.previous" 2>/dev/null || cp -p "$app" "$app.previous" || die 3 "cannot keep a copy of the current version; nothing was changed"
fi
if [ ! -f "$unit" ]; then
  mv -f "$new" "$app"
  say "installing the host service…"
  "$app" cli hostd install 9>&- || die 5 "the AppImage is at $app but the service could not be installed"
  answers "$ver" || die 6 "v$ver is installed but the host does not answer (see 'journalctl --user -u orchestra-hostd' there)"
  check_cli "v$ver is installed"
  say "installed v$ver"
  exit 0
fi
: > "$marker"
mv -f "$new" "$app"
say "restarting the host (its agents and loops keep running)…"
restart
if answers "$ver"; then rm -f "$marker"; check_cli "updated to v$ver"; say "updated \${cur:+from v$cur }to v$ver"; exit 0; fi
[ -f "$app.previous" ] || die 6 "v$ver does not answer and there is no previous file to go back to: the host there is DOWN"
back="$app.back"
rm -f "$back"
ln "$app.previous" "$back" 2>/dev/null || cp -p "$app.previous" "$back"
mv -f "$back" "$app"
restart
if answers "$cur"; then rm -f "$marker"; die 6 "v$ver did not answer within ${wait} s: the previous version is back and answers (see 'journalctl --user -u orchestra-hostd' there)"; fi
die 6 "v$ver did not answer; the previous file was put back but the host there is DOWN: run 'systemctl --user status orchestra-hostd' on it"
}
main </dev/null
`;
}

export interface UpdateDeps {
  ssh?: string;
  release?: (version: string) => Promise<ReleaseDigests>;
  timeoutMs?: number;
  waitSeconds?: number;
  self?: string | null;
}

const ownMachineId = (): string | null => {
  try {
    return fs.readFileSync('/etc/machine-id', 'utf8').trim() || null;
  } catch {
    return null;
  }
};

/** Update `machine` to `version`. Resolves with what the script said; rejects with its last words. */
export async function updateMachine(machine: Machine, version: string, allowOlder: boolean, deps: UpdateDeps = {}): Promise<string> {
  const problem = machineProblem(machine);
  if (problem) throw new Error(problem);
  if (!VERSION_RE.test(version)) throw new Error(`« ${version} » is not a released version (x.y.z)`);
  const digests = await (deps.release ?? readRelease)(version);
  const script = updateScript({ version, digests, home: machine.home, allowOlder, waitSeconds: deps.waitSeconds, self: deps.self === undefined ? ownMachineId() : deps.self });
  const ssh = deps.ssh ?? (process.env.ORCHESTRA_SSH || 'ssh');
  const child = spawn(ssh, [...SSH_OPTS, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', machine.ssh, 'sh -s'], { stdio: ['pipe', 'pipe', 'pipe'], timeout: deps.timeoutMs ?? 20 * 60_000 });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err = `${err}${d}`.slice(-4000)));
  child.stdin.on('error', () => {});
  child.stdin.end(script);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (code === 0 && !child.killed) return out.trim();
  // our ssh gone = the script there goes on by itself and ends checked or rolled back
  const why = child.killed ? 'the link was given up after too long; the update goes on there: run this again in a few minutes to see its state' : err.trim().split('\n').pop() || `ssh ended (${code})`;
  throw new Error(`${machine.name}: ${why}`);
}

/** Which side is behind, for the banner: the machine, this computer, or neither. */
export const behind = (machineVersion: string, appVersion: string): 'machine' | 'app' | null => {
  const c = compareVersions(machineVersion, appVersion);
  return c === null || c === 0 ? null : c < 0 ? 'machine' : 'app';
};
