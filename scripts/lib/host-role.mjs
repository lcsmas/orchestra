// #847 (B11, epic #448) — the HOST ROLE a composed rig runs under: `HOST_ROLE=app|hostd` (+ `HOST_CLIENT=none|attached` for the daemon). ONE reader of the env, ONE result-line format, ONE completeness rule,
// the daemon launcher + its liveness witness. Shared by canary:pause, test:vague, test:relance, test:composed-night; plain ESM (no TS import) so a rig runs with no loader flag.
// A rig asked for a role it cannot start says VOID (exit 3) — never PASS: a green line of a role that did not run is the failure this file exists to prevent.
// The daemon's entry names are the FROZEN ones of #456 (v1): `ORCHESTRA_ROLE=hostd`, Settings value `fleetHost: 'daemon'` (store.json), `runHostd` of src/main/hostd.ts.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** The four composed rigs, by their `.github/ci-rigs.json` id. */
export const COMPOSED_RIGS = ['canary:pause', 'test:vague', 'test:relance', 'test:composed-night'];
/** The runs a complete record holds per rig: the app, the daemon alone, the daemon with an app attached. */
export const ROLE_RUNS = [{ role: 'app', client: 'n/a' }, { role: 'hostd', client: 'none' }, { role: 'hostd', client: 'attached' }];
export const VOID_EXIT = 3;

export function parseHostRole(raw) {
  const v = (raw ?? '').trim();
  if (v === '' || v === 'app') return 'app';
  if (v === 'hostd') return 'hostd';
  throw new Error(`HOST_ROLE=${JSON.stringify(raw)} — expected app | hostd`);
}
export function parseHostClient(raw, role) {
  const v = (raw ?? '').trim();
  if (role === 'app') {
    if (v !== '' && v !== 'n/a') throw new Error(`HOST_CLIENT=${JSON.stringify(raw)} only means something under HOST_ROLE=hostd`);
    return 'n/a';
  }
  if (v === '' || v === 'none') return 'none';
  if (v === 'attached') return 'attached';
  throw new Error(`HOST_CLIENT=${JSON.stringify(raw)} — expected none | attached`);
}
/** `{ role, client }` of this process's env; an unusable value is a usage error (exit 2), never a silent `app`. */
export function roleFromEnv(env = process.env) {
  try {
    const role = parseHostRole(env.HOST_ROLE);
    return { role, client: parseHostClient(env.HOST_CLIENT, role) };
  } catch (e) {
    console.error(`usage: ${e.message}`);
    process.exit(2);
  }
}

const LINE_RE = /^HOST-ROLE rig=(\S+) role=(app|hostd) client=(none|attached|n\/a) verdict=(PASS|FAIL|VOID)(?: why=(.*))?$/;
export function formatRoleLine({ rig, role, client, verdict, why = '' }) {
  return `HOST-ROLE rig=${rig} role=${role} client=${client} verdict=${verdict}${why ? ` why=${String(why).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`;
}
export function parseRoleLine(line) {
  const m = LINE_RE.exec(String(line).trim());
  return m ? { rig: m[1], role: m[2], client: m[3], verdict: m[4], why: m[5] ?? '' } : null;
}
/** The runs of ROLE_RUNS with no PASS line for `rig` (a FAIL / VOID line does not count: the record says what ran green). */
export function missingRoleRuns(lines, rig) {
  return ROLE_RUNS.filter((r) => !lines.some((l) => l.rig === rig && l.role === r.role && l.client === r.client && l.verdict === 'PASS')).map((r) => `${r.role}/${r.client}`);
}
/** Print the rig's result line for its role; with `HOST_ROLE_RECORD=<file>` also append it (the record of both roles). */
export function emitRoleLine(l) {
  // a run through the TEST stand-in entry (HOST_ROLE_ENTRY, scripts/host-role/standin-hostd.ts) is never the daemon's record: its rig id carries `+standin`, so `missingRoleRuns` never counts it
  const line = formatRoleLine(process.env.HOST_ROLE_ENTRY ? { ...l, rig: `${l.rig}+standin` } : l);
  console.log(line);
  if (process.env.HOST_ROLE_RECORD) {
    try { fs.appendFileSync(process.env.HOST_ROLE_RECORD, `${line}\n`); } catch { /* the printed line stays the record */ }
  }
  return line;
}
/** A role the rig cannot start: print VOID and exit 3 (the exit code every rig of this repo gives « nothing ran »). */
export function voidExit(rig, role, client, why) {
  emitRoleLine({ rig, role, client, verdict: 'VOID', why });
  process.exit(VOID_EXIT);
}

// ── the daemon's identity + its witness ──
/** `/proc/<pid>/stat` field 22 (clock ticks since boot): a reused pid has another one. null = no such process. */
export function startTicksOf(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[19]);
  } catch { return null; }
}
export function identityOf(pid) {
  const startTicks = startTicksOf(pid);
  return startTicks === null ? null : { pid, startTicks };
}
/** The socket the hooks server of `home` published in its pointer file (`<home>/sock`), or null. */
export function pointerSocket(home) {
  try { return fs.readFileSync(path.join(home, 'sock'), 'utf8').trim() || null; } catch { return null; }
}
export function socketAnswers(sock, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!sock) return resolve(false);
    const s = net.connect(sock);
    const done = (ok) => { clearTimeout(t); s.destroy(); resolve(ok); };
    const t = setTimeout(() => done(false), timeoutMs);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}
/** The verdict of « the daemon is the host, still »: the SAME process (pid + start ticks) and its socket answers. */
export function daemonVerdict(started, now, answers) {
  if (!started) return { ok: false, why: 'no daemon identity was recorded at start' };
  if (!now) return { ok: false, why: `daemon pid ${started.pid} is gone` };
  if (now.pid !== started.pid || now.startTicks !== started.startTicks) return { ok: false, why: `daemon pid ${started.pid}@${started.startTicks} replaced by ${now.pid}@${now.startTicks}` };
  if (!answers) return { ok: false, why: `daemon pid ${started.pid} is alive but its socket does not answer` };
  return { ok: true, why: `daemon pid ${started.pid}@${started.startTicks} answers` };
}
/** Read the witness of `daemon` ({ identity, home }) now. */
export async function witness(daemon) {
  return daemonVerdict(daemon.identity, identityOf(daemon.identity?.pid ?? -1), await socketAnswers(pointerSocket(daemon.home)));
}

// ── starting the daemon ──
/** Settings value `fleetHost` (#456): which host runs, read at start by both roles. Merged into the scratch store file; the rest of it is kept. */
export function seedFleetHost(storeFile, value) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch { /* a fresh store */ }
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  fs.writeFileSync(storeFile, JSON.stringify({ ...data, fleetHost: value }, null, 2));
}
export class HostdAbsent extends Error {}

/**
 * IN-PROCESS daemon (the headless rigs): this process BECOMES the hostd of `home` — `ORCHESTRA_ROLE=hostd`, then `runHostd()` of the tree under test (takes the host lock, runs the start list with no window).
 * The caller seeds `fleetHost: 'daemon'` (`seedFleetHost`) BEFORE `store.load()` — the Settings value is read at start. Throws HostdAbsent when the tree has no daemon entry (#456 not on it): the caller says VOID.
 */
export async function enterHostdInProcess({ repo, home, handOver = false }) {
  const entry = process.env.HOST_ROLE_ENTRY ? path.resolve(process.env.HOST_ROLE_ENTRY) : path.join(repo, 'src', 'main', 'hostd.ts');   // HOST_ROLE_ENTRY: the tests' stand-in only
  if (!fs.existsSync(entry)) throw new HostdAbsent(`${entry} is absent — the tree has no daemon role (#456)`);
  process.env.ORCHESTRA_ROLE = 'hostd';
  const mod = await import(entry);
  if (typeof mod.runHostd !== 'function') throw new HostdAbsent(`${entry} exports no runHostd (frozen interface #456 v1): the daemon is the Electron main's bootWindowless, which a node-hosted rig cannot enter (open point on 456)`);
  await mod.runHostd();
  const identity = identityOf(process.pid);
  const answers = await waitFor(async () => socketAnswers(pointerSocket(home)), 15_000);
  if (!answers) throw new Error(`runHostd() returned but the socket of ${home} does not answer`);
  // handOver: the rig re-seats the services it MEASURES with instrumented ones (fake memory source, fake Docker, a recording delivery seam): the daemon's production copies are stopped (the lock stays ours), the rig starts its own
  if (handOver) { const hs = await import(path.join(repo, 'src', 'main', 'host-services.ts')); hs.stopHostServices(); }
  return { identity, home, inProcess: true };
}

/**
 * OUT-OF-PROCESS daemon (the packaged-app rig): `bin` (the packaged binary) with `ORCHESTRA_ROLE=hostd` on the scratch `home`; resolves once the socket of its pointer file answers.
 * `stop(sig)` signals it (identity re-read first: never a recycled pid).
 */
export async function startHostdChild({ bin, args = [], env, home, storeFile, logFile, readyMs = 90_000 }) {
  seedFleetHost(storeFile, 'daemon');
  const out = fs.openSync(logFile, 'w');
  const child = spawn(bin, args, { cwd: home, env: { ...env, ORCHESTRA_ROLE: 'hostd', ORCHESTRA_HOME: home }, stdio: ['ignore', out, out] });
  const identity = identityOf(child.pid);
  const ready = await waitFor(async () => socketAnswers(pointerSocket(home)), readyMs);
  if (!ready) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } throw new Error(`the daemon (pid ${child.pid}) never answered on the socket of ${home} within ${readyMs} ms — see ${logFile}`); }
  return {
    child, identity, home,
    stop(sig = 'SIGKILL') {
      const now = identityOf(child.pid);
      if (!now || now.startTicks !== identity.startTicks) return false;
      process.kill(child.pid, sig);
      return true;
    },
  };
}

/** Polls `pred` until true or `ms`; never throws (a throw reads false). */
export async function waitFor(pred, ms, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await pred()) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

/** The must-FAIL arm's lever: `HOST_ROLE_STOP_AT_MS=<ms>` stops the IN-PROCESS daemon that long after `arm()` (SIGTERM = a clean daemon stop; the rig must then read RED, never PASS). Only under `hostd`. */
export function armStopAt(role, env = process.env) {
  const ms = Number(env.HOST_ROLE_STOP_AT_MS ?? 0);
  if (role !== 'hostd' || !(ms > 0)) return null;
  process.once('SIGTERM', () => process.exit(143)); // a signal death runs no 'exit' hook: exit by hand so every rig's own end-of-run guard speaks
  return setTimeout(() => { console.log(`HOST-ROLE-INJECT stopping the daemon (SIGTERM to pid ${process.pid}) at +${ms} ms`); process.kill(process.pid, 'SIGTERM'); }, ms);
}
