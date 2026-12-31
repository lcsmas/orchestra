// ADR 0021 — `orchestra machine update <name>`: put a Remote machine's host on a released version, over SSH. The whole work is ONE shell script run
// there, so it does not depend on what that machine already runs. It replaces the AppImage its systemd unit starts, restarts the unit
// (KillMode=process: keepers and loops keep running) and puts the previous file back when the new host does not answer. Nothing is automatic. Pure node.
import { spawn } from 'node:child_process';
import { machineProblem, type Machine } from '../shared/machines.ts';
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
  /** The version was named by hand: going back to an older one is meant. */
  allowOlder: boolean;
  /** How long the new host may take to answer before the previous one is put back. */
  waitSeconds?: number;
}

/** The script fed to `sh -s` on the other machine. Every value put into it is checked here. */
export function updateScript(p: UpdateScript): string {
  if (!VERSION_RE.test(p.version)) throw new Error(`« ${p.version} » is not a version (x.y.z)`);
  for (const d of [p.digests.x64, p.digests.arm64]) if (!/^[0-9a-f]{64}$/.test(d)) throw new Error('not a sha256 digest');
  if (p.home && machineProblem({ name: 'm', ssh: 'h', home: p.home })) throw new Error('the remote Orchestra home is not a plain absolute path');
  const wait = Math.max(1, Math.round(p.waitSeconds ?? 90));
  return `set -eu
ver='${p.version}'
${p.home ? `export ORCHESTRA_HOME='${p.home}'\n` : ''}export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
die() { echo "$2" >&2; exit "$1"; }
case "$(uname -m)" in
  x86_64) arch=x64; want='${p.digests.x64}' ;;
  aarch64|arm64) arch=arm64; want='${p.digests.arm64}' ;;
  *) die 3 "unsupported processor: $(uname -m)" ;;
esac
unit="$HOME/.config/systemd/user/orchestra-hostd.service"
app="$HOME/Applications/orchestra/Orchestra.AppImage"
if [ -f "$unit" ]; then
  app="$(sed -n 's/^ExecStart="\\([^"]*\\)".*/\\1/p' "$unit" | head -n 1)"
  case "$app" in
    *.AppImage) ;;
    *) die 3 "the host there does not run an AppImage (ExecStart: \${app:-unreadable}): update it the way it was installed" ;;
  esac
  case "$app" in *'\\'*|*'%'*|*'$'*) die 3 "the AppImage path there holds characters this command does not handle: $app" ;; esac
  # without it a restart would take every agent session and loop down with the host
  grep -q '^KillMode=process$' "$unit" || die 3 "the service there is not KillMode=process: a restart would stop its agents. Run 'orchestra hostd install' there first"
fi
running() { [ -x "$app" ] && ORCHESTRA_NO_AUTOSTART=1 timeout 60 "$app" cli app update --json 2>/dev/null | sed -n 's/.*"daemon":"\\([0-9.]*\\)".*/\\1/p' | head -n 1 || true; }
cur="$(running)"
if [ "$cur" = "$ver" ]; then echo "already at v$ver"; exit 0; fi
${p.allowOlder ? '' : `if [ -n "$cur" ] && [ "$(printf '%s\\n%s\\n' "$cur" "$ver" | sort -V | tail -n 1)" = "$cur" ]; then die 3 "that machine runs v$cur, newer than v$ver: update THIS computer, or name the version with --to $ver"; fi
`}mkdir -p "$(dirname "$app")"
new="$(mktemp "$app.XXXXXX")"
trap 'rm -f "$new"' EXIT
echo "downloading v$ver ($arch)…"
curl -fsSL --retry 3 --connect-timeout 20 -o "$new" "https://github.com/${REPO}/releases/download/v$ver/Orchestra-$arch.AppImage" || die 4 "the download failed; nothing was changed"
[ "$(sha256sum "$new" | cut -d ' ' -f 1)" = "$want" ] || die 4 "the downloaded file does not match the release checksum; nothing was changed"
chmod 755 "$new"
if [ ! -f "$unit" ]; then
  mv -f "$new" "$app"
  echo "installing the host service…"
  "$app" cli hostd install || die 5 "the AppImage is at $app but the service could not be installed"
  echo "installed v$ver"
  exit 0
fi
ln -f "$app" "$app.previous" 2>/dev/null || cp -p "$app" "$app.previous" 2>/dev/null || true
mv -f "$new" "$app"
echo "restarting the host (its agents and loops keep running)…"
systemctl --user restart orchestra-hostd.service || true
i=0
while [ "$i" -lt ${wait} ]; do
  if [ "$(running)" = "$ver" ]; then echo "updated \${cur:+from v$cur }to v$ver"; exit 0; fi
  sleep 1
  i=$((i + 1))
done
[ -f "$app.previous" ] || die 6 "v$ver does not answer and there is no previous file to go back to"
mv -f "$app.previous" "$app"
systemctl --user restart orchestra-hostd.service || true
die 6 "v$ver did not answer within ${wait} s: the previous version is back (see 'journalctl --user -u orchestra-hostd' there)"
`;
}

export interface UpdateDeps {
  ssh?: string;
  release?: (version: string) => Promise<ReleaseDigests>;
  timeoutMs?: number;
  waitSeconds?: number;
}

/** Update `machine` to `version`. Resolves with what the script said; rejects with its last words. */
export async function updateMachine(machine: Machine, version: string, allowOlder: boolean, deps: UpdateDeps = {}): Promise<string> {
  const problem = machineProblem(machine);
  if (problem) throw new Error(problem);
  if (!VERSION_RE.test(version)) throw new Error(`« ${version} » is not a released version (x.y.z)`);
  const digests = await (deps.release ?? readRelease)(version);
  const script = updateScript({ version, digests, home: machine.home, allowOlder, waitSeconds: deps.waitSeconds });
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
  if (code === 0) return out.trim();
  throw new Error(`${machine.name}: ${err.trim().split('\n').pop() || (code === null ? 'the update took too long' : `ssh ended (${code})`)}`);
}

/** Which side is behind, for the banner: the machine, this computer, or neither. */
export const behind = (machineVersion: string, appVersion: string): 'machine' | 'app' | null => {
  const c = compareVersions(machineVersion, appVersion);
  return c === null || c === 0 ? null : c < 0 ? 'machine' : 'app';
};
