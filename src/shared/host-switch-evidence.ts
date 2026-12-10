// #461 — the go / no-go on promoting the daemon to default host, computed MECHANICALLY from raw records
// (docs/evidence/461-host-switch.jsonl) written by scripts/host-switch-evidence.mjs. Pure.
// GO needs: the 4 composed rigs green under BOTH roles (#847 HOST_ROLE), one real wave with run id + wall time + réveils +
// `orchestra bus-status` before AND after, and one rollback after which the app is host again with every keeper's (pid, start time) unchanged.
// A missing record is PENDING, never a go; a red / mismatching one is NO-GO.
import { parseKeeperArgv } from './resource-monitor.ts';
import { parseProcIdentity } from './resources.ts';

export type HostRole = 'app' | 'hostd';
export const COMPOSED_RIGS = ['canary:pause', 'test:relance', 'test:vague', 'test:composed-night'] as const;
export const HOST_ROLES: readonly HostRole[] = ['app', 'hostd'];

export interface KeeperId { wsId: string; pid: number; startTicks: number }

export type Rec =
  | { kind: 'rig'; rig: string; role: HostRole; ok: boolean; line: string }
  | { kind: 'wave'; runId: string; chosenBy: string; host: string; wallSec: number; reveils: number; busStatusBefore: string; busStatusAfter: string }
  | { kind: 'rollback'; command: string; hostBefore: string; keepersBefore: KeeperId[]; keepersAfter: KeeperId[]; hostAfter: 'app' | 'daemon' | 'none' };

export type Verdict = 'GO' | 'NO-GO' | 'PENDING';
export interface Judgement { verdict: Verdict; rigs: Verdict; wave: Verdict; rollback: Verdict; reasons: string[] }

/** A malformed record field reads as empty, never throws (the verdict must name the gap, not crash). */
const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '');
const worst = (...vs: Verdict[]): Verdict => (vs.includes('NO-GO') ? 'NO-GO' : vs.includes('PENDING') ? 'PENDING' : 'GO');

/** The LAST record per (rig, role) counts — a re-run supersedes an earlier red. */
function judgeRigs(recs: Rec[], reasons: string[]): Verdict {
  const last = new Map<string, Extract<Rec, { kind: 'rig' }>>();
  for (const r of recs) if (r.kind === 'rig') last.set(`${r.rig}|${r.role}`, r);
  let v: Verdict = 'GO';
  for (const rig of COMPOSED_RIGS) for (const role of HOST_ROLES) {
    const r = last.get(`${rig}|${role}`);
    if (!r) { reasons.push(`rig ${rig} has no result line for role ${role}`); v = worst(v, 'PENDING'); continue; }
    if (!r.ok || !r.line.trim()) { reasons.push(`rig ${rig} under role ${role} is ${r.ok ? 'recorded without a result line' : 'RED'}`); v = worst(v, 'NO-GO'); }
  }
  return v;
}

function judgeWave(recs: Rec[], reasons: string[]): Verdict {
  const w = [...recs].reverse().find((r): r is Extract<Rec, { kind: 'wave' }> => r.kind === 'wave');
  if (!w) { reasons.push('no real wave recorded'); return 'PENDING'; }
  const miss: string[] = [];
  if (!str(w.runId)) miss.push('run id');
  if (!str(w.chosenBy)) miss.push('who chose the wave');
  if (!(w.wallSec > 0)) miss.push('wall time');
  if (!Number.isInteger(w.reveils) || w.reveils < 0) miss.push('réveil count');
  if (!str(w.busStatusBefore)) miss.push('bus-status before');
  if (!str(w.busStatusAfter)) miss.push('bus-status after');
  if (miss.length) { reasons.push(`wave ${str(w.runId) || '?'} lacks: ${miss.join(', ')}`); return 'NO-GO'; }
  if (w.host !== 'daemon') { reasons.push(`wave ${w.runId} ran with host "${str(w.host)}", not the daemon`); return 'NO-GO'; }
  return 'GO';
}

/** Same keepers = the same set of workspaces, each with the same pid AND the same start time (a reused pid has another start time). */
export function sameKeepers(before: KeeperId[], after: KeeperId[]): string[] {
  const by = (ks: KeeperId[]) => { const m = new Map<string, string[]>(); for (const k of ks) m.set(k.wsId, [...(m.get(k.wsId) ?? []), `${k.pid}@${k.startTicks}`].sort()); return m; };
  const a = by(after);
  const diffs: string[] = [];
  for (const [ws, ids] of by(before)) {
    const now = a.get(ws);
    if (!now) diffs.push(`keeper ${ws} (${ids.join(',')}) is gone`);
    else if (now.join(',') !== ids.join(',')) diffs.push(`keeper ${ws} was pid ${ids.join(',')}, is pid ${now.join(',')}`);
  }
  return diffs;
}

function judgeRollback(recs: Rec[], reasons: string[]): Verdict {
  const r = [...recs].reverse().find((x): x is Extract<Rec, { kind: 'rollback' }> => x.kind === 'rollback');
  if (!r) { reasons.push('rollback not tried'); return 'PENDING'; }
  const bad: string[] = [];
  if (r.hostBefore !== 'daemon') bad.push(`host before the rollback is "${str(r.hostBefore)}", not the daemon (nothing was rolled back)`);
  if (!Array.isArray(r.keepersBefore) || !Array.isArray(r.keepersAfter)) return (reasons.push('rollback: keeper snapshots are malformed'), 'NO-GO');
  if (r.keepersBefore.length === 0) bad.push('no keeper was snapshotted before the rollback (nothing proves they survived)');
  bad.push(...sameKeepers(r.keepersBefore, r.keepersAfter));
  if (r.hostAfter !== 'app') bad.push(`host after the rollback is "${r.hostAfter}", not the app`);
  if (bad.length) { reasons.push(`rollback: ${bad.join('; ')}`); return 'NO-GO'; }
  return 'GO';
}

export function judgeHostSwitch(recs: Rec[]): Judgement {
  const reasons: string[] = [];
  const rigs = judgeRigs(recs, reasons);
  const wave = judgeWave(recs, reasons);
  const rollback = judgeRollback(recs, reasons);
  return { verdict: worst(rigs, wave, rollback), rigs, wave, rollback, reasons };
}

export function parseRecords(text: string): Rec[] {
  return text.split('\n').filter((l) => l.trim()).map((l, i) => {
    try { return JSON.parse(l) as Rec; } catch { throw new Error(`record ${i + 1}: not JSON`); }
  });
}

/** Keeper daemons of one home read from a /proc tree: (workspace, pid, start time). `pidPathFor` = the home's keeper pid-file path rule. */
export function readKeeperIdentities(procRoot: string, pidPathFor: (wsId: string) => string, fsx: { readdir: (p: string) => string[]; read: (p: string) => string }): KeeperId[] {
  const out: KeeperId[] = [];
  for (const name of fsx.readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const argv = fsx.read(`${procRoot}/${name}/cmdline`).split('\0').filter((a) => a.length > 0);
      const wsId = parseKeeperArgv(argv, pidPathFor);
      if (!wsId) continue;
      const id = parseProcIdentity(fsx.read(`${procRoot}/${name}/stat`));
      if (id && id.startTicks !== undefined) out.push({ wsId, pid: id.pid, startTicks: id.startTicks });
    } catch { /* exited mid-scan */ }
  }
  return out.sort((x, y) => x.wsId.localeCompare(y.wsId));
}
