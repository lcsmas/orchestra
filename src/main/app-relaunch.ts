// « Relancer » (#846): the Electron-free decision + effects of relaunchApp, so a rig can run it in a plain node process. The host
// (app-update-host.ts) binds the Electron / systemd ports. Two forms: `exec` (quit, then a detached `sh` execs the installed app — the
// app role and today's in-app host) and `unit-restart` (a daemon under systemd: the supervisor restarts it, nothing is spawned here).
import { decideRelaunchMode, relaunchArgv, relaunchRefusal, type AppUpdateState, type RelaunchRole } from '../shared/app-update.ts';

export interface RelaunchDeps {
  /** The installed app to start ('' = a dev build: nothing to relaunch). */
  target: string;
  pid: number;
  update(): AppUpdateState;
  executable(p: string): boolean;
  role(): RelaunchRole;
  /** The process runs inside a systemd unit (INVOCATION_ID). */
  systemdManaged(): boolean;
  /** #460 `restartHostdUnit` (systemctl --user restart; keepers keep pid + start time). null = not wired. */
  restartUnit(): (() => Promise<{ ok: boolean; error?: string }>) | null;
  /** Start the detached `sh` of the exec form; throws when it cannot. */
  spawnExec(argv: string[]): void;
  quit(): void;
  after(fn: () => void, ms: number): void;
  now(): number;
  log(m: string): void;
}

export type RelaunchResult = { ok: boolean; code?: string; error?: string };
export interface RelaunchOpts { requireUpdate: boolean; quitDelayMs: number; by: string }

export function createRelauncher(d: RelaunchDeps): (o: RelaunchOpts) => RelaunchResult {
  let relaunchingAt = 0;
  return (o) => {
    const mode = decideRelaunchMode({ role: d.role(), systemdManaged: d.systemdManaged() });
    const refusal = relaunchRefusal({ target: d.target, requireUpdate: o.requireUpdate, update: d.update(), executable: !!d.target && d.executable(d.target) });
    if (refusal) {
      d.log(`relaunch refused (${o.by}): ${refusal.code}`);
      return refusal;
    }
    const restart = mode === 'unit-restart' ? d.restartUnit() : null;
    if (mode === 'unit-restart' && !restart) {
      d.log(`relaunch refused (${o.by}): no-unit-control`);
      return { ok: false, code: 'no-unit-control', error: 'le daemon tourne sous systemd mais son unité n’est pas pilotable ici' };
    }
    // a second request while one is under way answers ok without a second restart / relaunch script
    if (relaunchingAt && d.now() - relaunchingAt < 60_000) return { ok: true };
    if (restart) {
      relaunchingAt = d.now();
      d.log(`restarting the daemon unit (${o.by})`);
      d.after(() => {
        restart().then(
          (r) => {
            if (!r.ok) {
              relaunchingAt = 0;
              d.log(`daemon unit restart failed: ${r.error ?? 'unknown'}`);
            }
          },
          (e) => {
            relaunchingAt = 0;
            d.log(`daemon unit restart failed: ${e instanceof Error ? e.message : String(e)}`);
          },
        );
      }, o.quitDelayMs);
      return { ok: true };
    }
    try {
      d.spawnExec(relaunchArgv(d.pid, d.target));
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    relaunchingAt = d.now();
    d.log(`relaunching into ${d.target} (${o.by})`);
    d.after(() => d.quit(), Math.max(0, o.quitDelayMs));
    return { ok: true };
  };
}
